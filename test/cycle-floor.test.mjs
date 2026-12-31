import assert from 'node:assert/strict';
import test from 'node:test';
import { hashEmailSha256 } from '../packages/core/src/account.mjs';
import { createApp } from '../packages/server-core/src/index.mjs';
import { createSqliteAdapter } from '../packages/server-node/src/db-sqlite.mjs';

const hour = 3_600_000;
const start = Date.UTC(2026, 11, 25, 10);
const resetAt = start + 48 * hour;
const email = 'manager@example.test';
const emailHash = hashEmailSha256(email);

async function fixture(t, firstReset = resetAt) {
  const db = createSqliteAdapter(':memory:');
  t.after(() => db.close());
  let now = start;
  const app = createApp({ db, adminKey: 'fixture', nowFn: () => now });
  const request = async (path, body, token) => {
    const res = await app(new Request('http://localhost/api/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : { 'X-Admin-Key': 'fixture' }) },
      body: JSON.stringify(body),
    }));
    const json = await res.json();
    assert.ok(res.ok, JSON.stringify(json));
    return json;
  };
  const { token, member } = await request('admin/members', { name: 'Manager', email, role: 'manager' });
  const sync = (minute, steps, remainingFraction, deviceId = 'desktop', claude = null, hourMs = start) => {
    now = start + Math.round(minute * 60_000);
    const weeks = Math.max(0, Math.floor((now - firstReset) / (168 * hour)) + 1);
    const resetTime = new Date(firstReset + weeks * 168 * hour).toISOString();
    const buckets = [];
    if (steps) buckets.push({ hourMs, source: 'cli', model: 'Gemini 4 Neon', inputTokens: steps * 100_000, steps });
    if (claude?.steps) buckets.push({ hourMs: start, source: 'cli', model: 'Claude Opus 5.5',
      inputTokens: claude.steps * 100_000, steps: claude.steps });
    return request('sync', {
      deviceId, syncedAt: now, usageThroughAt: now, lookbackDays: 31,
      odometer: { dbFiles: 1, allTimeSteps: 200 + Math.floor(minute * 60), allTimeTokens: 200_000_000 },
      account: { emailHash },
      buckets,
      subscriptionQuota: { emailHash, planTier: 'Google AI Ultra', observedAt: now, buckets: {
        'gemini-weekly': { remainingFraction, resetTime },
        ...(claude && { '3p-weekly': { remainingFraction: claude.remainingFraction, resetTime } }),
        'gemini-5h': { remainingFraction: 0.8, resetTime: new Date(start + 4 * hour).toISOString() },
      } },
    }, token);
  };
  return {
    sync,
    board: (period = '7d', source = 'all') => request('board?period=' + period + '&source=' + source),
    overview: () => request('admin/overview'),
    detail: (period = '7d') => request('board/member/' + member.id + '?period=' + period),
    db,
    mark: minute => request('admin/quota/cycle-floor', {
      pool: 'gemini-weekly', floorAt: minute == null ? null : start + Math.round(minute * 60_000),
    }),
  };
}

test('#60: a same-hour cumulative update must not bring pre-reset usage back into a weekly pool', async t => {
  const { sync, board, mark, overview, db, detail } = await fixture(t);
  await sync(5, 100, 0.4);
  await sync(15, null, 1);
  await sync(20, 102, 0.98);
  await sync(25, 105, 0.96);
  const result = await board();
  const pool = result.members[0].subscriptionUsage.gemini;
  assert.equal(pool.cycleFloorAt, start + 15 * 60_000);
  assert.equal(pool.memberSteps, 5);
  assert.equal(pool.memberTokens, 500_000);
  assert.equal(result.members[0].steps, 105);
  assert.equal(result.summary.quotaWindows.find(w => w.pool === 'gemini-5h').steps, 105);
  const admin = await overview();
  const current = admin.quotaHistory.periods.current.pools.gemini;
  // Live board & auditDiagnostics stay isolated to the post-reset segment (5 steps since cycleFloorAt),
  // while weekly snapshot history banks the pre-reset 100 steps alongside the 5 post-reset steps (segmentCount = 2).
  assert.equal(current.segmentCount, 2);
  assert.equal(current.totalSteps, 105);
  assert.equal(current.totalTokens, 10_500_000);
  assert.equal(admin.auditDiagnostics.pools.find(p => p.key === 'gemini').reportedUsd, pool.memberUsd);
  assert.equal(current.cycleStartMs, resetAt - 168 * hour);
  const member = await detail();
  assert.equal(member.quota.subscription.gemini.memberSteps, 5);
  assert.equal(member.quota.subscription.gemini.memberUsd, pool.memberUsd);
  assert.doesNotMatch(JSON.stringify([result, admin, member]), /quota_checkpoints/);
  const raw = await db.get('SELECT quota_checkpoints FROM usage_buckets');
  assert.equal(raw.quota_checkpoints.split('\n').length, 2);
  await sync(26, 105, 0.96);
  assert.equal((await db.get('SELECT quota_checkpoints FROM usage_buckets')).quota_checkpoints, raw.quota_checkpoints);
  await mark(null);
  assert.equal((await board()).members[0].subscriptionUsage.gemini.memberSteps, 105);
});

test('#62: cycle leaderboard, trend and member totals follow each weekly pool without altering monthly caps', async t => {
  const { sync, board, detail, mark } = await fixture(t);
  await sync(5, 100, 0.4, 'desktop', { steps: 50, remainingFraction: 0.5 });
  await sync(15, 0, 1, 'desktop', { steps: 0, remainingFraction: 0.5 });
  await sync(20, 102, 0.98, 'desktop', { steps: 57, remainingFraction: 0.47 });
  await sync(25, 0, 0.98, 'desktop', { steps: 0, remainingFraction: 1 });
  await sync(30, 105, 0.96, 'desktop', { steps: 60, remainingFraction: 0.96 });
  const cycle = await board('cycle');
  assert.equal(cycle.windowStartMs, start + 15 * 60_000);
  assert.deepEqual(cycle.window.poolStarts, { gemini: start + 15 * 60_000, thirdParty: start + 25 * 60_000 });
  assert.equal(cycle.summary.totalSteps, 8);
  assert.equal(cycle.members[0].steps, 8);
  assert.equal(cycle.dailyTrend.length, 1);
  assert.equal(cycle.dailyTrend[0].steps, 8);
  assert.equal(cycle.hourly.at(-1).steps, 8);
  assert.equal((await board('cycle', 'desktop')).summary.totalSteps, 0);
  const person = await detail('cycle');
  assert.equal(person.periodSteps, 8);
  assert.equal(person.periodUsd, cycle.summary.totalUsd);
  assert.equal(person.quota.period.sharePct, 100);
  const today = await detail('today');
  assert.equal(today.periodSteps, 165);
  assert.deepEqual(person.caps, today.caps);
  assert.deepEqual(person.lock, today.lock);
  await mark(22);
  assert.equal((await board('cycle')).summary.totalSteps, 6);
  await mark(null);
  assert.equal((await board('cycle')).summary.totalSteps, 108);
});

test('#62: an official weekly rollover at 10:15 splits the same hour on the board and in quota allocation', async t => {
  const boundary = start + 15 * 60_000;
  const { sync, board, detail, overview } = await fixture(t, boundary);
  const monthly = await board('cycle');
  assert.equal(monthly.window.fromDate, '2026-12-01');
  assert.equal(monthly.window.poolStarts, undefined);
  await sync(5, 100, 0.4);
  await sync(20, 105, 0.98);
  const cycle = await board('cycle');
  assert.equal(cycle.window.startMs, boundary);
  assert.equal(cycle.summary.totalSteps, 5);
  assert.equal(cycle.members[0].subscriptionUsage.gemini.memberSteps, 5);
  assert.equal((await detail('cycle')).periodSteps, 5);
  assert.equal((await board('today')).summary.totalSteps, 105);
  const admin = await overview();
  assert.equal(admin.quotaHistory.periods.current.pools.gemini.totalSteps, 5);
  assert.equal(admin.auditDiagnostics.pools.find(p => p.key === 'gemini').reportedUsd, cycle.summary.totalUsd);
});

test('#62: late backfill keeps the observation exactly at a weekly rollover in the new week', async t => {
  const { sync, board, overview } = await fixture(t, start + 15 * 60_000);
  await sync(5, 100, 0.4);
  await sync(15, 105, 0.98);
  assert.equal((await board('cycle')).summary.totalSteps, 5);
  assert.equal((await overview()).quotaHistory.periods.previous.pools.gemini.totalSteps, 100);
  await sync(168 * 60 + 16, 0, 1);
  await sync(168 * 60 + 20, 111, 1);
  const history = (await overview()).quotaHistory.periods;
  assert.equal(history.previous.pools.gemini.totalSteps, 11);
  assert.equal(history.current.pools.gemini.totalSteps, 0);
});

test('#60: manual mid-hour reset uses each device’s last observed counters at the selected time', async t => {
  const { sync, board, mark } = await fixture(t);
  await sync(4, 10, 0.8);
  await sync(6, 20, 0.8, 'notebook');
  await sync(12, 12, 0.78);
  await sync(25, 30, 0.75, 'notebook');
  await sync(30, 15, 0.72);
  await mark(15);
  assert.equal((await board()).members[0].subscriptionUsage.gemini.memberSteps, 13);
  await mark(10);
  assert.equal((await board()).members[0].subscriptionUsage.gemini.memberSteps, 15);
  await mark(null);
  assert.equal((await board()).members[0].subscriptionUsage.gemini.memberSteps, 45);
});

test('#60: independent pool resets survive a weekly rollover and late backfill', async t => {
  const { sync, overview, board } = await fixture(t);
  const both = (minute, gemini, claude, gRemaining, cRemaining) =>
    sync(minute, gemini, gRemaining, 'desktop', { steps: claude, remainingFraction: cRemaining });
  const totals = async period => {
    const { gemini, thirdParty } = (await overview()).quotaHistory.periods[period].pools;
    return [gemini.totalSteps, thirdParty.totalSteps];
  };
  await both(5, 100, 50, 0.4, 0.5);
  await both(15, 0, 0, 1, 0.5);
  await both(20, 102, 57, 0.98, 0.47);
  await both(25, 0, 0, 0.98, 1);
  await both(30, 105, 60, 0.96, 0.96);
  const member = (await board()).members[0];
  assert.equal(member.steps, 165);
  assert.equal(member.subscriptionUsage.gemini.memberSteps, 5);
  assert.equal(member.subscriptionUsage.thirdParty.memberSteps, 3);
  // Live board isolates post-reset usage (5, 3); weekly snapshots accumulate banked + post-reset segments
  // and reconcile late backfills against the final segment without losing banked pre-reset usage.
  assert.deepEqual(await totals('current'), [105, 60]);
  await both(54 * 60, 0, 0, 1, 1);
  assert.deepEqual(await totals('previous'), [105, 60]);
  await both(54 * 60 + 15, 107, 64, 1, 1);
  assert.deepEqual(await totals('previous'), [107, 64]);
});

test('#60: a reset after 130 of 135 syncs counts exactly five new steps on the board', async t => {
  const { sync, board, mark, overview, detail } = await fixture(t);
  for (let n = 1; n <= 130; n++) await sync(n / 3, n, 0.4);
  await sync(130 / 3 + 0.1, null, 1);
  for (let n = 131; n <= 135; n++) await sync(n / 3, n, 0.98);
  const result = await board();
  const pool = result.members[0].subscriptionUsage.gemini;
  assert.equal(pool.memberSteps, 5);
  assert.equal(pool.memberTokens, 500_000);
  assert.equal(result.members[0].steps, 135);
  assert.equal((await overview()).quotaHistory.periods.current.pools.gemini.totalSteps, 135);
  assert.equal((await overview()).quotaHistory.periods.current.pools.gemini.segmentCount, 2);
  assert.equal((await detail()).quota.subscription.gemini.memberSteps, 5);
  await mark(130 / 3);
  assert.equal((await board()).members[0].subscriptionUsage.gemini.memberSteps, 5);
  await mark(1);
  assert.equal((await board()).members[0].subscriptionUsage.gemini.memberSteps, 132);
  await mark(null);
  assert.equal((await board()).members[0].subscriptionUsage.gemini.memberSteps, 135);
});

test('#78: history keeps the completed segment even before the first new request and follows a cleared floor', async t => {
  const { sync, overview, mark } = await fixture(t);
  const history = async () => (await overview()).quotaHistory.periods.current.pools.gemini;
  await sync(5, 100, 0.4);
  await sync(15, null, 1);
  assert.equal((await history()).totalSteps, 100);
  await sync(20, 102, 0.98);
  await mark(null);
  assert.equal((await history()).totalSteps, 102);
  assert.equal((await history()).segmentCount, 1);
});

test('#78: correcting a manual floor never banks the same steps twice', async t => {
  const { sync, overview, mark } = await fixture(t);
  await sync(4, 10, 0.8);
  await sync(12, 12, 0.78);
  await sync(30, 15, 0.72);
  for (const minute of [15, 10, 20, 20, null]) {
    await mark(minute);
    const pool = (await overview()).quotaHistory.periods.current.pools.gemini;
    assert.equal(pool.totalSteps, 15, String(minute));
    assert.equal(pool.totalTokens, 1_500_000);
    assert.equal(pool.segmentCount, minute === null ? 1 : 2);
  }
});

test('#78: a growing hourly counter reported together with a refill keeps the whole week exactly once', async t => {
  const { sync, board, overview } = await fixture(t);
  await sync(5, 100, 0.4);
  await sync(15, 102, 1);
  await sync(20, 105, 0.98);
  assert.equal((await board()).members[0].subscriptionUsage.gemini.memberSteps, 3);
  const weekly = (await overview()).quotaHistory.periods.current.pools.gemini;
  assert.equal(weekly.totalSteps, 105);
  assert.equal(weekly.segmentCount, 2);
});

test('#78: a refill on an exact hour excludes its initial reading from later backfills after a weekly rollover', async t => {
  const { sync, overview, board } = await fixture(t);
  await sync(55, 100, 0.4);
  const nextHour = (minute, steps, remaining) => sync(minute, steps, remaining, 'desktop', null, start + hour);
  await nextHour(60, 2, 1);
  await nextHour(65, 5, 0.98);
  assert.equal((await board()).members[0].subscriptionUsage.gemini.memberSteps, 3);
  assert.equal((await overview()).quotaHistory.periods.current.pools.gemini.totalSteps, 105);
  await nextHour(54 * 60, 0, 1);
  await nextHour(54 * 60 + 10, 7, 1);
  assert.equal((await overview()).quotaHistory.periods.previous.pools.gemini.totalSteps, 107);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createSqliteAdapter } from '../packages/server-node/src/db-sqlite.mjs';
import { createApp } from '../packages/server-core/src/index.mjs';
import { ensureSchema } from '../packages/server-core/src/schema.mjs';
import { invalidateWeeklyBaselines, recordCoveredWatermarks, recordPoolChanges } from '../packages/server-core/src/usage-coverage.mjs';
import { computeSubscriptionQuotaAllocation } from '../packages/server-core/src/stats/quota-reconcile.mjs';
import { evaluateMemberLockState } from '../packages/server-core/src/stats/caps-lock.mjs';
import { syncServerPricingCache } from '../packages/server-core/src/stats/pricing-format.mjs';

const hour = 3_600_000;
const week = 168 * hour;
const reset = Date.UTC(2026, 11, 14, 0, 45);
const members = ['A', 'B', 'C'].map(id => ({ id, name: id }));
const quota = (observedAt, end, pct) => ({
  configured: true, observedAt, planTier: 'Google AI Ultra', source: 'agy-family-statusline',
  gemini: { weeklyPct: pct, weeklyResetAt: end }, thirdParty: { weeklyPct: pct, weeklyResetAt: end },
});
const previous = quota(reset - hour, reset, 20);
const current = quota(reset + 8 * hour, reset + week, 84);
const rows = db => db.all('SELECT * FROM quota_pool_changes ORDER BY pool DESC');

function allocate(q, changes, amounts, options = {}) {
  const now = q.observedAt;
  const devices = members.map(({ id }, i) => ({
    member_id: id, device_id: id, last_seen_at: now, through_at: amounts[i] == null ? now - hour : now,
  }));
  const buckets = amounts.flatMap((usd, i) => ['Gemini 4 Carbon', 'Claude Opus 5.5'].map((model, j) => ({
    member_id: members[i].id, device_id: members[i].id, model, steps: 10,
    bucket_hour_ms: Math.floor(now / hour) * hour, input_tokens: usd * 250_000 / (j + 1),
  })));
  return computeSubscriptionQuotaAllocation({ masterSubscriptionQuota: q, devices, changes, buckets, membersRaw: members, now, ...options });
}

async function save(db, q, changes, amounts) {
  const { quotaWindows } = allocate(q, changes, amounts);
  await recordCoveredWatermarks(db, { members, masterSubscriptionQuota: q, summary: { quotaWindows } }, { changes });
}

test('#64: a second device catching up cannot unlock a still-over-quota sole Claude reporter', () => {
  const observedAt = current.observedAt;
  const now = observedAt + 10_000;
  const settings = { overQuotaAction: 'auto-lock', autoLockRequireFullSync: false };
  const devices = members.map(({ id }) => ({ member_id: id, device_id: id, through_at: now, last_seen_at: now }));
  const bucket = { member_id: 'A', device_id: 'A', model: 'Claude Opus 5.5', steps: 177,
    bucket_hour_ms: Math.floor(observedAt / hour) * hour, input_tokens: 4_964_125 };
  function assess(throughAt, buckets = [bucket], dropSnapshots = []) {
    const allocation = computeSubscriptionQuotaAllocation({
      masterSubscriptionQuota: { ...quota(observedAt, reset + week, 53), gemini: { weeklyPct: 100, weeklyResetAt: reset + week } },
      membersRaw: members, buckets, settings, now, dropSnapshots,
      devices: [...devices, { member_id: 'A', device_id: 'A2', through_at: throughAt, last_seen_at: now }],
    });
    const subscriptionUsage = allocation.byMemberId.get('A');
    const lock = evaluateMemberLockState({ member: members[0], quotaMode: 'subscription', subscriptionUsage, settings, now });
    return { pool: subscriptionUsage.thirdParty, lock };
  }
  const offline = assess(observedAt - 20 * 60_000);
  assert.equal(offline.pool.pendingReason, 'coverage');
  assert.deepEqual(offline.lock.lockedPools, ['thirdParty']);
  const covered = assess(now);
  assert.equal(covered.pool.memberUsd, 19.8565);
  assert.equal(covered.pool.quotaUsedPct, 141);
  assert.equal(covered.pool.unattributedPct, 0);
  assert.equal(covered.pool.pendingReason, null);
  assert.deepEqual(covered.lock.lockedPools, ['thirdParty']);
  const backfill = assess(now, [bucket, { ...bucket, member_id: 'B', device_id: 'B' }]);
  assert.equal(backfill.lock.locked, false);
  assert.equal(backfill.pool.quotaUsedPct, 70.5);
  const gap = assess(now, [bucket], [{
    id: `unattr:thirdParty:${observedAt - 3 * hour}:${observedAt - 2 * hour}`,
    mode: 'unattributed', pool: 'thirdParty', detected_at: observedAt - 2 * hour, remaining_pct: 60, drop_pct: 10,
  }]);
  assert.equal(gap.pool.unattributedPct, 10);
  assert.equal(gap.lock.locked, false);
  assert.equal(gap.lock.deferReason, 'unattributed');
});

test('#35: only a trusted adjacent weekly sample can explain missing coverage', async t => {
  const db = createSqliteAdapter();
  t.after(() => db.raw.close());
  await ensureSchema(db);
  await recordPoolChanges(db, null, previous);
  await save(db, previous, await rows(db), [320, 320, 320]);
  await recordPoolChanges(db, previous, current);
  const changes = await rows(db);
  const partial = allocate(current, changes, [36, 18]);
  const a = partial.byMemberId.get('A');
  assert.equal(a.gemini.memberPoolPct, 5);
  for (const pool of Object.values(partial.pools)) {
    assert.equal(pool.coveredPct, null);
    assert.equal(pool.pendingCoveragePct, 8.5);
    assert.equal(pool.attributedConsumedPct + pool.pendingCoveragePct + pool.unattributedPct, 16);
    assert.ok(!('baseline_json' in pool));
  }
  assert.notEqual(changes[0].baseline_json, changes[1].baseline_json);
  const pending = (q, row, amounts = [36, 18], options) =>
    allocate(q, [row], amounts, options).pools.gemini.pendingCoveragePct;
  const [row] = changes;
  assert.equal(pending(current, {}, [1]), 0);
  assert.equal(pending(current, { ...row, baseline_json: '{' }), 0);
  assert.equal(pending({ ...current, planTier: 'Google AI Pro' }, row), 0);
  assert.equal(pending(current, row, [36, 18], { membersRaw: members.slice(0, 2).concat({ id: 'D' }) }), 0);
  for (const [delay, expected] of [[-15 * 60_000, 8.5], [-60 * 60_000, 8.5], [-75 * 60_000, 8.5], [-75 * 60_000 - 1, 0], [2 * hour, 8.5], [week - 180000, 0]]) {
    const end = reset + week + delay;
    assert.equal(pending(quota(end - week + 8 * hour, end, 84), { ...row, reset_at: end, observed_at: end - week + 8 * hour }), expected);
  }
  const watermark = { ...row, covered_at: reset + hour, covered_pct: 96, covered_usd: 72 };
  assert.equal(pending(current, watermark), 7.8);
  assert.equal(pending(current, { ...watermark, covered_pct: 95, covered_usd: 90 }), 4.3);
  assert.equal(pending(current, row, [120]), 0);
  assert.equal(pending(current, row, [0]), 0);
  assert.equal(pending(current, row, []), 16);
  const overlap = allocate(current, changes, [36, 18], { dropSnapshots: [{
    id: `unattr:gemini:${reset + hour}:${reset + 2 * hour}`, pool: 'gemini', mode: 'unattributed',
    drop_pct: 4, remaining_pct: 84, detected_at: reset + 2 * hour,
  }] }).pools.gemini;
  assert.deepEqual([overlap.unattributedPct, overlap.pendingCoveragePct, overlap.attributedConsumedPct], [4, 4.5, 7.5]);
  const late = allocate(current, changes, [36, 18, 138]);
  assert.equal(late.byMemberId.get('A').gemini.memberPoolPct, 3);
  for (const pool of Object.values(late.pools)) assert.equal(pool.pendingCoveragePct, 0);
  await save(db, current, changes, [36, 18, 138]);
  const stable = await rows(db);
  await save(db, previous, changes, [320, 320, 320]);
  await save(db, current, stable, [36, 18, 138]);
  assert.deepEqual(await rows(db), stable);
});

test('#35: a resetless full watermark only carries costs in the included hours', () => {
  const row = { pool: 'gemini-weekly', reset_at: reset + week, observed_at: current.observedAt,
    remaining_pct: 84, covered_pct: 100, covered_usd: 162 };
  const start = Math.floor(reset / hour) * hour;
  const pending = covered_at => allocate(current, [{ ...row, covered_at }], [36, 18]).pools.gemini.pendingCoveragePct;
  assert.equal(pending(start - 1), 0);
  assert.equal(pending(start), 16);
});

test('#35: old schemas still advance and clear watermarks without backfilling a rate', async t => {
  for (const version of [11, 18]) {
    const db = createSqliteAdapter();
    t.after(() => db.raw.close());
    const apply = file => db.raw.exec(readFileSync(new URL('../packages/worker/migrations/' + file, import.meta.url), 'utf8'));
    apply('0011_usage_coverage.sql');
    if (version === 18) apply('0018_pool_covered_watermark.sql');
    const statements = [];
    await invalidateWeeklyBaselines(db, statements, reset);
    assert.deepEqual(statements, []);
    await recordPoolChanges(db, null, previous);
    await save(db, previous, await rows(db), [320, 320, 320]);
    if (version === 18) assert.equal((await rows(db))[0].covered_usd, 2880);
    await recordPoolChanges(db, previous, current);
    if (version === 18) assert.equal((await rows(db))[0].covered_usd, null);
    await ensureSchema(db);
    await ensureSchema(db);
    assert.equal((await rows(db))[0].baseline_json, null);
  }
});

async function weeklyFamily(t, nowFn) {
  const db = createSqliteAdapter();
  t.after(() => db.close());
  const base = 'https://weekly.example.test';
  const app = createApp({ db, adminKey: 'fixture', publicBaseUrl: base, nowFn,
    fetchFn: async () => { throw new Error('Unexpected network request'); } });
  async function request(path, method = 'GET', body, token, status = 200) {
    const res = await app(new Request(base + '/api/' + path, {
      method, body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : { 'X-Admin-Key': 'fixture' }) },
    }));
    const data = await res.json();
    assert.equal(res.status, status, JSON.stringify(data.error));
    return data;
  }
  await request('admin/settings', 'PATCH', { minClientVersion: '0.7.12', overQuotaAction: 'auto-lock' });
  const people = [];
  for (const name of ['Alice', 'Bob', 'Carol']) {
    people.push(await request('admin/members', 'POST', { name, role: name === 'Bob' ? 'manager' : 'member', quotaPct: people.length ? 46 : 8 }, null, 201));
  }
  const [a, b, c] = people;
  const sync = (person, usd, q, blocked = false) => request('sync', 'POST', {
    deviceId: 'fixture-device', client: { version: blocked ? '0.7.10' : '0.7.16' },
    syncedAt: nowFn(), usageThroughAt: nowFn(), lookbackDays: 14,
    odometer: { dbFiles: 1, allTimeSteps: 100, allTimeTokens: 200_000_000 },
    buckets: [{ source: 'cli', hourMs: Math.floor(nowFn() / hour) * hour, model: 'Gemini 4 Carbon', inputTokens: usd * 250_000, steps: 10 }],
    subscriptionQuota: q && { planTier: q.planTier, observedAt: nowFn(), geminiWeeklyPct: q.gemini.weeklyPct, geminiWeeklyResetAt: q.gemini.weeklyResetAt },
  }, person.token, blocked ? 426 : 200);

  return { db, request, sync, a, b, c };
}

test('#35: version rejection leaves the estimate provisional until a successful backfill', async t => {
  let now = previous.observedAt;
  const { db, request, sync, a, b, c } = await weeklyFamily(t, () => now);
  await sync(a, 320);
  await sync(c, 320);
  await sync(b, 320, previous);
  assert.equal(JSON.parse((await rows(db))[0].baseline_json).usdPerPct, 36);
  // A stale plan replay used to inflate Alice's next allocation to 10.7 and lock her at 8%.
  await recordPoolChanges(db, null, { ...previous, observedAt: now - 1, planTier: 'Google AI Pro' });
  now = current.observedAt;
  await sync(a, 36);
  await sync(b, 18, current);
  await sync(c, 138, null, true);
  const board = await request('board');
  const alice = board.members.find(m => m.id === a.member.id);
  assert.equal(alice.subscriptionUsage.gemini.memberPoolPct, 5);
  assert.equal(alice.lock.locked, false);
  const detail = await request('board/member/' + a.member.id);
  assert.deepEqual(detail.quota.subscription.gemini, alice.subscriptionUsage.gemini);
  assert.doesNotMatch(JSON.stringify([board, detail]), /baseline_json|usdPerPct/);
  await request('admin/members/' + a.member.id, 'PATCH', { quotaPct: 4 });
  const lock = async () => (await request('board')).members.find(m => m.id === a.member.id).lock;
  assert.equal((await lock()).locked, true);
  await request('admin/settings', 'PATCH', { autoLockRequireFullSync: true });
  assert.equal((await lock()).deferred, true);
  await sync(c, 138);
  const final = (await request('board/member/' + a.member.id)).quota.subscription.gemini;
  assert.equal(final.pendingCoveragePct, 0);
  assert.equal(final.memberPoolPct, 3);

  // A pricing or membership change followed by a reversal must not resurrect a prior estimate.
  for (const [path, edit, reverse] of [
    ['admin/settings', { customPricing: { 'gemini-4-carbon': { input: 8, output: 20 } } }, { customPricing: null }],
    ['admin/members/' + c.member.id, { active: false }, { active: true }],
  ]) {
    now += 1000;
    const newer = quota(now, reset + week, path === 'admin/settings' ? 83 : 82);
    await recordPoolChanges(db, current, newer);
    const saved = await rows(db);
    await request(path, 'PATCH', edit);
    await request(path, 'PATCH', reverse);
    const invalidated = await rows(db);
    assert.equal(JSON.parse(invalidated[0].baseline_json).invalidatedAt, now);
    await save(db, newer, saved, [36, 18, 138]);
    const [covered] = await rows(db);
    assert.equal(covered.baseline_json, invalidated[0].baseline_json);
    assert.equal(covered.covered_at, now);
    assert.equal(covered.covered_pct, newer.gemini.weeklyPct);
    assert.equal(covered.covered_usd, 576);
    await save(db, newer, invalidated, [36, 18, 138]);
    assert.equal((await rows(db))[0].baseline_json, invalidated[0].baseline_json);
  }
});

test('a mid-cycle reset with a late peer holds back unexplained weekly consumption until backfill', async t => {
  let now = current.observedAt;
  const end = current.gemini.weeklyResetAt;
  const { db, request, sync, a, b, c } = await weeklyFamily(t, () => now);
  await sync(a, 30);
  await sync(c, 35);
  await sync(b, 50, quota(now, end, 40));
  // The first post-reset reading is already at 90%. No 100% checkpoint exists.
  const floor = now;
  now += hour;
  await sync(a, 1);
  await sync(b, 0, quota(now, end, 90));

  const [change] = await rows(db);
  assert.equal(change.cycle_floor_at, floor);
  assert.equal(change.covered_pct, null);
  const board = await request('board');
  const alice = board.members.find(m => m.id === a.member.id);
  const pool = alice.subscriptionUsage.gemini;
  assert.deepEqual(pool.pendingMembers, ['Carol']);
  assert.equal(pool.pendingReason, 'coverage');
  assert.equal(pool.memberUsd, 3); // $1 Carbon at the board's 3x quota weight.
  assert.equal(pool.memberPoolPct, 7.1);
  assert.equal(pool.pendingCoveragePct, 2.9);
  assert.equal(pool.unattributedPct, 0);
  assert.equal(alice.lock.locked, false);
  assert.deepEqual((await request('board/member/' + a.member.id)).quota.subscription.gemini, pool);

  await sync(c, 9);
  const final = await request('board');
  const settled = final.members.find(m => m.id === a.member.id).subscriptionUsage.gemini;
  assert.equal(settled.memberSteps, pool.memberSteps);
  assert.equal(settled.memberPoolPct, 1);
  assert.equal(settled.provisional, false);
  assert.equal(settled.pendingCoveragePct, 0);
  assert.equal(final.members.find(m => m.id === c.member.id).subscriptionUsage.gemini.memberPoolPct, 9);
});

test('post-reset coverage is scoped to the affected pool and never counts a drop twice', () => {
  const q = quota(current.observedAt, current.gemini.weeklyResetAt, 90);
  const row = { pool: 'gemini-weekly', reset_at: q.gemini.weeklyResetAt, remaining_pct: 90,
    observed_at: q.observedAt, cycle_floor_at: q.observedAt - 4 * hour };
  const snap = { pool: 'gemini', detected_at: q.observedAt - 2 * hour, remaining_pct: 90, drop_pct: 4 };
  const { pools } = allocate(q, [row], [0.5], { dropSnapshots: [
    { ...snap, mode: 'acute', drop_pct: 10, reported_usd: 0 },
    { ...snap, mode: 'unattributed' },
  ] });
  const g = pools.gemini;
  assert.deepEqual([g.attributedConsumedPct, g.pendingCoveragePct, g.unattributedPct], [3.6, 2.4, 4]);
  assert.equal(pools.thirdParty.pendingCoveragePct, 0);
  const claude = allocate(q, [{ ...row, pool: '3p-weekly' }], [1]).pools.thirdParty;
  assert.equal(claude.pendingCoveragePct, 5.4); // $0.50 reported, $0.108 per point.
  assert.equal(allocate(q, [row], [0]).pools.gemini.pendingCoveragePct, 0); // unpriced steps
  assert.equal(allocate({ ...q, source: 'manual' }, [row], [1]).pools.gemini.pendingCoveragePct, 0);
  assert.equal(allocate(q, [row], [1], { settings: { unlimitedQuotaPools: ['gemini'] } }).pools.gemini.pendingCoveragePct, 0);
  const geminiOnly = { ...q, thirdParty: { ...q.thirdParty, weeklyPct: 100 } };
  const heavy = allocate(geminiOnly, [row], [12], { quotasMap: new Map([['A', { quotaPct: 8 }]]) }).byMemberId.get('A');
  assert.equal(heavy.gemini.attributedConsumedPct, 10);
  assert.equal(heavy.gemini.pendingCoveragePct, 0);
  assert.ok(evaluateMemberLockState({ member: members[0], quotaMode: 'subscription', subscriptionUsage: heavy,
    settings: { overQuotaAction: 'auto-lock' }, now: q.observedAt }).lockedPools.includes('gemini'));

  const devices = [...members.map(({ id }) => ({ member_id: id, device_id: id, through_at: q.observedAt })),
    { member_id: 'A', device_id: 'A2', through_at: q.observedAt - hour }];
  for (const membersRaw of [members, members.slice(0, 1)]) {
    const ownDevice = allocate(q, [row], [1], { membersRaw, devices }).pools.gemini;
    assert.equal(ownDevice.reason, 'coverage');
    assert.equal(ownDevice.pendingCoveragePct, 0);
  }
});

test('#35: preserve the last trusted rate across idle and small drops, never across a plan switch', async t => {
  const db = createSqliteAdapter();
  t.after(() => db.close());
  await ensureSchema(db);
  await recordPoolChanges(db, null, previous);
  await save(db, previous, await rows(db), [320, 320, 320]);
  const trusted = (await rows(db))[0].baseline_json;
  const idle = quota(reset + hour, null, 100);
  const small = quota(reset + 4 * hour, reset + week + 3 * hour, 96);
  const manual = { ...small, observedAt: reset + 5 * hour, source: 'manual',
    gemini: { ...small.gemini, weeklyPct: 90 } };
  for (const [before, after] of [[previous, idle], [idle, small], [small, manual]]) {
    await recordPoolChanges(db, before, after);
    await save(db, after, await rows(db), [8, 8, 8]);
    assert.equal((await rows(db))[0].baseline_json, trusted);
  }
  const pro = { ...manual, planTier: 'Google AI Pro', observedAt: reset + 6 * hour };
  await recordPoolChanges(db, manual, pro);
  await recordPoolChanges(db, pro, { ...manual, observedAt: reset + 7 * hour });
  for (const row of await rows(db)) assert.ok(JSON.parse(row.baseline_json).invalidatedAt);
});

test('#35: a delayed tier change cannot erase newer samples or invalidate a different window', async t => {
  const db = createSqliteAdapter();
  t.after(() => db.close());
  await ensureSchema(db);
  await recordPoolChanges(db, null, previous);
  await save(db, previous, await rows(db), [320, 320, 320]);
  const trusted = await rows(db);
  const at = previous.observedAt;
  const pro = { ...previous, planTier: 'Google AI Pro' };
  for (const observedAt of [at - 1, at]) {
    await recordPoolChanges(db, null, { ...pro, observedAt });
    assert.deepEqual(await rows(db), trusted);
  }

  // Only the Gemini window has a new observation. The other pool must keep its own clock.
  const partial = { ...pro, observedAt: at + 10, windowObservedAt: { '3p-weekly': at - 1 } };
  await recordPoolChanges(db, previous, partial);
  const [gemini, thirdParty] = await rows(db);
  assert.equal(JSON.parse(gemini.baseline_json).invalidatedAt, at + 10);
  assert.equal(gemini.observed_at, at);
  assert.deepEqual(thirdParty, trusted[1]);
  await recordPoolChanges(db, previous, { ...partial, observedAt: at + 5 });
  assert.deepEqual(await rows(db), [gemini, thirdParty]);
});

test('#35: a queued rebound loses to newer coverage, while a fresh rebound invalidates only its pool', async t => {
  const db = createSqliteAdapter();
  t.after(() => db.close());
  await ensureSchema(db);
  const initial = quota(previous.observedAt - 2000, reset, 30);
  await recordPoolChanges(db, null, initial);
  await save(db, initial, await rows(db), [280, 280, 280]);
  const rise = { ...initial, observedAt: initial.observedAt + 1000, gemini: { ...initial.gemini, weeklyPct: 40 } };
  let delayed;
  await recordPoolChanges({ all: db.all, batch: statements => { delayed = () => db.batch(statements); } }, initial, rise);
  await recordPoolChanges(db, initial, previous);
  await save(db, previous, await rows(db), [320, 320, 320]);
  const trusted = await rows(db);
  await delayed();
  assert.deepEqual(await rows(db), trusted);
  const rebound = { ...previous, gemini: rise.gemini };
  await recordPoolChanges(db, previous, rebound);
  const [replayed] = await rows(db);
  assert.equal(replayed.remaining_pct, 40);
  assert.deepEqual([replayed.observed_at, replayed.reset_at], [previous.observedAt, reset]);
  assert.deepEqual([replayed.covered_pct, replayed.covered_at, replayed.covered_usd], [null, null, null]);
  assert.equal(replayed.baseline_json, trusted[0].baseline_json);
  await recordPoolChanges(db, rebound, { ...rebound, observedAt: previous.observedAt + 1,
    gemini: { ...rebound.gemini, weeklyPct: 50 } });
  const [gemini, thirdParty] = await rows(db);
  assert.equal(gemini.remaining_pct, 50);
  assert.equal(JSON.parse(gemini.baseline_json).invalidatedAt, previous.observedAt + 1);
  assert.deepEqual(thirdParty, trusted[1]);
  await recordPoolChanges(db, rebound, current);
  const member = allocate(current, await rows(db), [36, 18]).byMemberId.get('A');
  assert.equal(member.gemini.memberPoolPct, 10.7);
  assert.equal(member.thirdParty.memberPoolPct, 5);
});

test('#35: invalidation rechecks the covered time and the original sample at write time', async t => {
  const db = createSqliteAdapter();
  t.after(() => db.close());
  await ensureSchema(db);
  await recordPoolChanges(db, null, previous);
  await save(db, previous, await rows(db), [320, 320, 320]);
  const at = previous.observedAt + 100;
  const pro = { ...previous, planTier: 'Google AI Pro', observedAt: at };
  let delayed;
  await recordPoolChanges({ all: db.all, batch: statements => { delayed = () => db.batch(statements); } }, previous, pro);
  // One peer advances coverage without changing the price, the other receives an admin reset.
  await db.run("UPDATE quota_pool_changes SET covered_at = ? WHERE pool = 'gemini-weekly'", [at]);
  await db.run("UPDATE quota_pool_changes SET baseline_json = ? WHERE pool = '3p-weekly'", [JSON.stringify({ invalidatedAt: at + 1 })]);
  const newer = await rows(db);
  await delayed();
  assert.deepEqual(await rows(db), newer);
});

for (const event of ['later drop', 'admin invalidation']) {
  test(`#35: ${event} blocks stale rate learning but preserves the #30 coverage checkpoint`, async t => {
    const db = createSqliteAdapter();
    t.after(() => db.close());
    await ensureSchema(db);
    const t1 = quota(reset - 2 * hour, reset, 80);
    const t2 = quota(reset - hour, reset, 70);
    await recordPoolChanges(db, null, t1);
    const snapshot = await rows(db);
    if (event === 'later drop') {
      await recordPoolChanges(db, t1, t2);
    } else {
      const statements = [];
      await invalidateWeeklyBaselines(db, statements, t2.observedAt);
      await db.batch(statements);
      // An older observation must not roll back the admin's invalidation time.
      await recordPoolChanges(db, t1, { ...t1, observedAt: t1.observedAt + 1000, planTier: 'Google AI Pro' });
    }
    await save(db, t1, snapshot, [80, 80, 80]);
    const [row] = await rows(db);
    assert.deepEqual([row.covered_pct, row.covered_at, row.covered_usd], [80, t1.observedAt, 720]);
    if (event === 'later drop') {
      assert.equal(row.baseline_json, null);
      assert.equal(allocate(t2, await rows(db), [120, 120]).pools.gemini.pendingCoveragePct, 10);
      await save(db, t2, await rows(db), [120, 120, 120]);
      const newer = await rows(db);
      assert.equal(newer[0].covered_pct, 70);
      assert.equal(JSON.parse(newer[0].baseline_json).usdPerPct, 36);
      await save(db, t1, snapshot, [80, 80, 80]);
      assert.deepEqual(await rows(db), newer);
    } else {
      assert.deepEqual(JSON.parse(row.baseline_json), { invalidatedAt: t2.observedAt });
    }
  });
}

for (const delayed of [false, true]) {
  test(`#35: admin price writes in ${delayed ? 'reverse' : 'request'} order reject an in-flight old rate`, async t => {
    const start = previous.observedAt;
    let now = start;
    const { db, request, sync, a, b, c } = await weeklyFamily(t, () => now);
    const price = input => request('admin/settings', 'PATCH', { customPricing: { 'gemini-4-carbon': { input, output: 20 } } });
    await sync(a, 319);
    await sync(c, 319);
    await sync(b, 319, quota(start, reset, 21));

    // Pause one matching batch after the route has captured its clock and settings.
    function holdBatch(fragment) {
      const batch = db.batch;
      const entered = Promise.withResolvers();
      const release = Promise.withResolvers();
      db.batch = async statements => {
        if (statements.some(s => s.sql.includes(fragment))) {
          db.batch = batch;
          entered.resolve();
          await release.promise;
        }
        return batch(statements);
      };
      return { entered: entered.promise, resume: release.resolve };
    }

    now = start + 2000;
    const adminGate = delayed && holdBatch('SET baseline_json');
    const firstEdit = delayed && price(2);
    if (delayed) await adminGate.entered;
    now = start + 3000;
    await sync(a, 320);
    await sync(c, 320);
    const syncGate = holdBatch('subscription_quotas');
    const inFlight = sync(b, 320, previous);
    await syncGate.entered;
    now = start + 5000;
    await price(8);
    if (delayed) {
      adminGate.resume();
      await firstEdit;
    } else {
      now = start + 6000;
      await price(2);
    }
    syncGate.resume();
    await inFlight;
    const [row] = await rows(db);
    assert.deepEqual([row.covered_pct, row.covered_at, row.covered_usd], [20, start + 3000, 2880]);

    // Both schedules end at the same price. Neither may use the obsolete $36 rate.
    const lastEdit = now;
    const pricing = await db.get("SELECT value FROM settings WHERE key = 'customPricing'");
    assert.equal(JSON.parse(pricing.value)['gemini-4-carbon'].input, 2);
    now = current.observedAt;
    await sync(a, 36);
    await sync(b, 18, current);
    const alice = (await request('board')).members.find(m => m.id === a.member.id);
    assert.deepEqual([alice.subscriptionUsage.gemini.memberPoolPct, alice.lock.locked], [10.7, true]);
    assert.deepEqual(JSON.parse(row.baseline_json), { invalidatedAt: lastEdit });
    await sync(c, 138);
    assert.equal(JSON.parse((await rows(db))[0].baseline_json).usdPerPct, 18);
  });
}

test('#35: admin invalidation discards samples and ignores malformed or non-time markers', async t => {
  const db = createSqliteAdapter();
  t.after(() => db.close());
  await ensureSchema(db);
  await recordPoolChanges(db, null, previous);
  const stmts = [];
  await invalidateWeeklyBaselines(db, stmts, reset);
  for (const value of [null, '{', '{}', 'null', ...[null, false, String(reset + 1), reset + 0.5, [], {}, 9e15].map(invalidatedAt =>
    JSON.stringify({ invalidatedAt, usdPerPct: 12 }))]) {
    await db.run('UPDATE quota_pool_changes SET baseline_json = ?', [value]);
    await db.batch(stmts);
    for (const row of await rows(db)) assert.deepEqual(JSON.parse(row.baseline_json), { invalidatedAt: reset });
  }
  await db.run('UPDATE quota_pool_changes SET baseline_json = ?', [JSON.stringify({ invalidatedAt: reset + 1, usdPerPct: 12 })]);
  await db.batch(stmts);
  for (const row of await rows(db)) assert.deepEqual(JSON.parse(row.baseline_json), { invalidatedAt: reset + 1 });
});

for (const [scenario, pct, concurrent] of [
  ['delayed rebound', 50, false], ['weekly reset', 100, false],
  ['concurrent rebound', 50, true], ['concurrent tier change and drop', 20, true],
]) {
  test(`#35: admin invalidation does not block #30 pool changes during ${scenario}`, async t => {
    const db = createSqliteAdapter();
    t.after(() => db.close());
    await ensureSchema(db);
    const t0 = reset - (pct === 100 ? 3 * 60_000 : hour);
    const initial = quota(t0, reset, 30);
    await recordPoolChanges(db, null, initial);
    await save(db, initial, await rows(db), [280, 280, 280]);
    const before = await rows(db);
    const at = t0 + (concurrent ? 6 : 3) * 60_000;
    const end = pct === 100 ? reset + week : reset;
    const next = quota(at, end, pct);
    if (pct !== 50) next.planTier = 'Google AI Pro';
    const stmts = [];
    await invalidateWeeklyBaselines(db, stmts, t0 + 5 * 60_000);
    await db.batch(stmts);
    // Simulate an admin write committed after the observation read but before its batch.
    await recordPoolChanges(concurrent ? { all: async () => before, batch: db.batch } : db, initial, next);
    const [row] = await rows(db);
    assert.deepEqual([row.remaining_pct, row.observed_at, row.reset_at], [pct, at, end]);
    assert.deepEqual([row.covered_pct, row.covered_at, row.covered_usd],
      pct === 20 ? [30, t0, 2520] : [null, null, null]);
    assert.deepEqual(JSON.parse(row.baseline_json), { invalidatedAt: Math.max(t0 + 5 * 60_000, at) });
  });
}

test('#35 refinement: resetless 100% idle watermark in reset hour never carries prior-week spend', async t => {
  const db = createSqliteAdapter();
  t.after(() => db.close());
  await ensureSchema(db);
  await recordPoolChanges(db, null, previous);
  await save(db, previous, await rows(db), [320, 320, 320]);

  // Idle resetless 100% reading at 00:50 UTC (same clock hour as 00:45 UTC reset):
  // prior-hour Week-1 buckets (`reset - hour`) are excluded by `assessQuotaWindows` (`usd === 0`),
  // and even same-hour synthetic buckets without `updated_at` never pollute `covered_usd`.
  const idleAt = reset + 5 * 60_000;
  const idleQuota = quota(idleAt, null, 100);
  await recordPoolChanges(db, previous, idleQuota);
  const idleChanges = await rows(db);
  const priorHourAlloc = computeSubscriptionQuotaAllocation({
    masterSubscriptionQuota: idleQuota,
    devices: members.map(({ id }) => ({ member_id: id, device_id: id, last_seen_at: idleAt, through_at: idleAt })),
    changes: idleChanges,
    buckets: members.map(({ id }) => ({
      member_id: id, device_id: id, model: 'Gemini 4 Carbon', steps: 10,
      bucket_hour_ms: Math.floor((reset - hour) / hour) * hour, input_tokens: 320 * 250_000,
    })),
    membersRaw: members,
    now: idleAt,
  });
  assert.equal(priorHourAlloc.quotaWindows.find(w => w.pool === 'gemini-weekly').usd, 0);
  const idleAlloc = computeSubscriptionQuotaAllocation({
    masterSubscriptionQuota: idleQuota,
    devices: members.map(({ id }) => ({ member_id: id, device_id: id, last_seen_at: idleAt, through_at: idleAt })),
    changes: idleChanges,
    buckets: members.map(({ id }) => ({
      member_id: id, device_id: id, model: 'Gemini 4 Carbon', steps: 10,
      bucket_hour_ms: Math.floor(idleAt / hour) * hour, input_tokens: 320 * 250_000,
    })),
    membersRaw: members,
    now: idleAt,
  });
  assert.equal(idleAlloc.quotaWindows.find(w => w.pool === 'gemini-weekly').usd, 2880);
  await recordCoveredWatermarks(
    db,
    { members, masterSubscriptionQuota: idleQuota, summary: { quotaWindows: idleAlloc.quotaWindows } },
    { changes: idleChanges },
  );
  const [afterIdle] = await rows(db);
  assert.equal(afterIdle.covered_pct, 100);
  assert.equal(afterIdle.covered_usd, 0);

  // Even a pre-upgrade poisoned resetless row (covered_usd = 960) heals to 0 on first Week-2 drop.
  await db.run("UPDATE quota_pool_changes SET covered_usd = 960 WHERE pool = 'gemini-weekly'");
  const dropAt = reset + 10 * 60_000;
  const firstDrop = quota(dropAt, reset + week, 50);
  await recordPoolChanges(db, idleQuota, firstDrop);
  const afterDropRows = await rows(db);
  assert.equal(afterDropRows[0].covered_pct, 100);
  assert.equal(afterDropRows[0].covered_usd, 0);

  // Member A burns $360 in Week 2 while C is offline: cannot bypass provisional attribution.
  const alloc = allocate(firstDrop, afterDropRows, [360, 0]);
  assert.equal(alloc.pools.gemini.pendingCoveragePct, 0);
  assert.equal(alloc.byMemberId.get('A').gemini.memberPoolPct, 50);
});

test('#35 refinement: acute drop snapshot is suppressed under synthetic prior-cycle waterline during coverage lag', async t => {
  const db = createSqliteAdapter();
  t.after(() => db.close());
  await ensureSchema(db);
  await recordPoolChanges(db, null, previous);
  await save(db, previous, await rows(db), [320, 320, 320]);
  await recordPoolChanges(db, previous, current);
  const changes = await rows(db);
  const res = allocate(current, changes, [36, 18], {
    dropSnapshots: [{
      id: `acute:gemini:${reset + hour}:${reset + 2 * hour}`,
      pool: 'gemini',
      mode: 'acute',
      drop_pct: 12,
      remaining_pct: 84,
      reported_usd: 0,
      detected_at: reset + 2 * hour,
    }],
  }).pools.gemini;
  assert.equal(res.unattributedPct, 0);
  assert.equal(res.unattributedSuspected, false);
  assert.equal(res.pendingCoveragePct, 8.5);
  assert.equal(res.attributedConsumedPct, 7.5);
});

test('#35 refinement: concurrent earlier coverage sample does not block a newer rebound invalidation', async t => {
  const db = createSqliteAdapter();
  t.after(() => db.close());
  await ensureSchema(db);
  const t1 = previous.observedAt - 3000;
  const t15 = previous.observedAt - 2000;
  const t2 = previous.observedAt;
  const q1 = quota(t1, reset, 30);
  const q15 = quota(t15, reset, 25);
  const q2Rebound = { ...q15, observedAt: t2, gemini: { ...q15.gemini, weeklyPct: 40 } };

  await recordPoolChanges(db, null, q1);
  await save(db, q1, await rows(db), [280, 280, 280]);
  const snapshotBeforeRebound = await rows(db);

  // T1.5 advances coverage and updates baseline_json before T2's rebound commits.
  await recordPoolChanges(db, q1, q15);
  await save(db, q15, await rows(db), [300, 300, 300]);
  const sampleAtT15 = JSON.parse((await rows(db))[0].baseline_json);
  assert.equal(sampleAtT15.usdPerPct, 36);

  // T2 rebound read `snapshotBeforeRebound` earlier; it must still invalidate sampleAtT15.
  await recordPoolChanges({ all: async () => snapshotBeforeRebound, batch: db.batch }, q1, q2Rebound);
  const [afterRebound] = await rows(db);
  assert.equal(afterRebound.remaining_pct, 40);
  assert.deepEqual(JSON.parse(afterRebound.baseline_json), { invalidatedAt: t2 });
});

test('#35 refinement: pricingCache rate change and #34 fork re-baseline invalidate weekly baselines', async t => {
  let now = previous.observedAt;
  const { db, sync, a, b, c } = await weeklyFamily(t, () => now);
  await sync(a, 320);
  await sync(c, 320);
  await sync(b, 320, previous);
  assert.equal(JSON.parse((await rows(db))[0].baseline_json).usdPerPct, 36);

  // 1) Remote pricingCache update with changed model rates invalidates baseline; unchanged refresh does not.
  now += 2000;
  const ratesBody = JSON.stringify({
    google: {
      models: {
        'gemini-4-carbon': { cost: { input: 8, output: 20, cache_read: 0.8 } },
        'gemini-4-hydrogen': { cost: { input: 2.5, output: 15, cache_read: 0.25 } },
        'gemini-3-pro': { cost: { input: 2, output: 12, cache_read: 0.2 } },
        'gemini-3-flash': { cost: { input: 0.5, output: 3, cache_read: 0.05 } },
        'claude-opus-5-5': { cost: { input: 5, output: 25, cache_read: 0.5 } },
      },
    },
  });
  const res1 = await syncServerPricingCache(db, {
    source: 'models.dev',
    force: true,
    now,
    fetchFn: async () => new Response(ratesBody, { status: 200 }),
  });
  assert.equal(res1.updated, true);
  assert.deepEqual(JSON.parse((await rows(db))[0].baseline_json), { invalidatedAt: now });

  // Re-learn baseline at new pricing, then verify a 304/unchanged pricing sync preserves it.
  now += 5000;
  const nextDrop = quota(now, reset, 15);
  await sync(a, 340);
  await sync(c, 340);
  await sync(b, 340, nextDrop);
  const learnedBefore304 = (await rows(db))[0].baseline_json;
  assert.ok(JSON.parse(learnedBefore304).usdPerPct > 0);
  now += 2000;
  const res2 = await syncServerPricingCache(db, {
    source: 'models.dev',
    force: true,
    now,
    fetchFn: async () => new Response(ratesBody, { status: 200 }),
  });
  assert.equal(res2.updated, true);
  assert.equal((await rows(db))[0].baseline_json, learnedBefore304);

  // 2) Retroactive #34 native fork re-baseline invalidates baseline learned on inflated buckets.
  now += 5000;
  const bucketHour = Math.floor(previous.observedAt / hour) * hour;
  // Seed client_version < 0.7.15 on device so #34 one-time native fork correction triggers on 0.7.16 sync.
  await db.run(
    "UPDATE member_devices SET client_version = '0.7.14' WHERE member_id = ? AND device_id = 'fixture-device'",
    [a.member.id],
  );
  await db.run(
    "UPDATE usage_buckets SET source = 'desktop', steps = 100, input_tokens = 80000000 WHERE member_id = ? AND device_id = 'fixture-device'",
    [a.member.id],
  );
  await db.run(
    "UPDATE device_odometers SET max_db_files = 10, max_all_time_steps = 100, max_all_time_tokens = 80000000 WHERE member_id = ? AND device_id = 'fixture-device'",
    [a.member.id],
  );
  const db2App = createApp({
    db,
    adminKey: 'fixture',
    publicBaseUrl: 'https://weekly.example.test',
    nowFn: () => now,
    fetchFn: async () => { throw new Error('Unexpected network request'); },
  });
  const syncRes = await db2App(new Request('https://weekly.example.test/api/sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + a.token },
    body: JSON.stringify({
      deviceId: 'fixture-device',
      client: { version: '0.7.16' },
      syncedAt: now,
      usageThroughAt: now,
      lookbackDays: 14,
      odometer: { dbFiles: 10, allTimeSteps: 10, allTimeTokens: 8_000_000 },
      nativeForks: {
        removedSteps: 90,
        removedTokens: 72_000_000,
        affected: 1,
        complete: true,
      },
      buckets: [{
        source: 'desktop',
        hourMs: bucketHour,
        model: 'Gemini 4 Carbon',
        inputTokens: 8_000_000,
        steps: 10,
        forkCopies: [72_000_000, 0, 0, 0, 90],
      }],
    }),
  }));
  assert.equal(syncRes.status, 200);
  assert.deepEqual(JSON.parse((await rows(db))[0].baseline_json), { invalidatedAt: now });
});

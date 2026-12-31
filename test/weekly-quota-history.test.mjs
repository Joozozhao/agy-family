import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { createSqliteAdapter } from '../packages/server-node/src/db-sqlite.mjs';
import {
  computeInverseQuotaAllocation,
  computeMonthlyPoolShares,
  createApp,
  pruneStaleRecords,
} from '../packages/server-core/src/index.mjs';
import { renderDashboardHtml, renderDashboardJs } from '../packages/server-core/src/ui.mjs';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;

function sumValues(obj) {
  return Math.round(Object.values(obj).reduce((s, v) => s + Number(v || 0), 0) * 10) / 10;
}

test('computeInverseQuotaAllocation: mean-reversion carryover with 5% floor, 0% preservation, and exact 100.0% sum', () => {
  // 1. Standard 3-member pool: exact two-week parity (used + next = 60% for everyone)
  const r1 = computeInverseQuotaAllocation([
    { id: 'a', usedPct: 50 },
    { id: 'b', usedPct: 20 },
    { id: 'c', usedPct: 10 },
  ]);
  assert.deepEqual(r1, { a: 10, b: 40, c: 50 });
  assert.equal(sumValues(r1), 100);

  // 2. 5-member group with one heavy user hitting the 5% floor
  const r2 = computeInverseQuotaAllocation([
    { id: 'joozo', usedPct: 36 },
    { id: 'sakura', usedPct: 4 },
    { id: 'yao', usedPct: 20 },
    { id: 'fang', usedPct: 15 },
    { id: 'claire', usedPct: 5 },
  ]);
  assert.equal(r2.joozo, 5);
  assert.equal(sumValues(r2), 100);
  assert.ok(r2.joozo < r2.yao && r2.yao < r2.fang && r2.fang < r2.claire && r2.claire < r2.sakura);
  assert.deepEqual(r2, { joozo: 5, sakura: 30.8, yao: 14.7, fang: 19.7, claire: 29.8 });

  // 3. Extreme heavy user hitting 5% floor preserves exact parity for remaining members (15+40 = 0+55 = 55)
  const r3 = computeInverseQuotaAllocation([
    { id: 'a', usedPct: 75 },
    { id: 'b', usedPct: 15 },
    { id: 'c', usedPct: 0 },
  ]);
  assert.deepEqual(r3, { a: 5, b: 40, c: 55 });
  assert.equal(sumValues(r3), 100);

  // 4. Multiple heavy users hitting 5% floor simultaneously
  const r4 = computeInverseQuotaAllocation([
    { id: 'a', usedPct: 50 },
    { id: 'b', usedPct: 45 },
    { id: 'c', usedPct: 0 },
    { id: 'd', usedPct: 0 },
  ]);
  assert.deepEqual(r4, { a: 5, b: 5, c: 45, d: 45 });
  assert.equal(sumValues(r4), 100);

  // 5. Light week (pool only used 6% total) makes only a gentle 4% adjustment
  const r5 = computeInverseQuotaAllocation([
    { id: 'a', usedPct: 6 },
    { id: 'b', usedPct: 0 },
    { id: 'c', usedPct: 0 },
  ]);
  assert.equal(sumValues(r5), 100);
  assert.equal(r5.a, 29.3);
  assert.ok(r5.b >= 35.3 && r5.c >= 35.3);

  // 6. Explicitly 0% web-only members stay 0% and do not receive redistributed share
  const r6 = computeInverseQuotaAllocation([
    { id: 'a', usedPct: 60, excludedZero: false },
    { id: 'b', usedPct: 20, excludedZero: false },
    { id: 'web', usedPct: 0, excludedZero: true },
  ]);
  assert.deepEqual(r6, { a: 30, b: 70, web: 0 });
  assert.equal(sumValues(r6), 100);

  // 7. Single participating member + web-only 0% member -> 100% / 0%
  const r7 = computeInverseQuotaAllocation([
    { id: 'solo', usedPct: 40, excludedZero: false },
    { id: 'web', usedPct: 0, excludedZero: true },
  ]);
  assert.deepEqual(r7, { solo: 100, web: 0 });

  // 8. All-zero usage produces exact equal split
  const r8 = computeInverseQuotaAllocation([
    { id: 'a', usedPct: 0 },
    { id: 'b', usedPct: 0 },
    { id: 'c', usedPct: 0 },
  ]);
  assert.deepEqual(r8, { a: 33.4, b: 33.3, c: 33.3 });
  assert.equal(sumValues(r8), 100);
});

test('weekly_pool_snapshots: records pre-reset dual-pool usage, seals on reset/jitter, reconciles late Sunday backfill, and saves via batch quotas API', async (t) => {
  const db = createSqliteAdapter(':memory:');
  t.after(() => db.close());

  const reset1 = Date.UTC(2026, 11, 21, 0, 0, 0); // Monday 00:00 UTC
  let now = reset1 - 6 * HOUR_MS; // Sunday 18:00 UTC (6 hours before reset)
  const base = 'https://weekly-hist.example.test';
  const app = createApp({
    db,
    adminKey: 'hist-admin',
    publicBaseUrl: base,
    nowFn: () => now,
    fetchFn: async () => {
      throw new Error('Unexpected network request');
    },
  });

  const api = async (path, { method = 'GET', body, token, expectStatus = 200 } = {}) => {
    const res = await app(
      new Request(`${base}${path}`, {
        method,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : { 'X-Admin-Key': 'hist-admin' }),
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      }),
    );
    const data = await res.json();
    assert.equal(res.status, expectStatus, `${method} ${path}: ${JSON.stringify(data)}`);
    return data;
  };

  // Create 4 active members: Alice (manager), Bob, Carol, and WebOnly (0%)
  const alice = await api('/api/admin/members', {
    method: 'POST',
    body: { name: 'Alice', role: 'manager', quotaPct: 33.4 },
    expectStatus: 201,
  });
  const bob = await api('/api/admin/members', {
    method: 'POST',
    body: { name: 'Bob', quotaPct: 33.3 },
    expectStatus: 201,
  });
  const carol = await api('/api/admin/members', {
    method: 'POST',
    body: { name: 'Carol', quotaPct: 33.3 },
    expectStatus: 201,
  });
  const webOnly = await api('/api/admin/members', {
    method: 'POST',
    body: { name: 'WebOnly', quotaPct: 0 },
    expectStatus: 201,
  });

  const syncMember = (member, buckets, subQuota = null, syncedAt = now) =>
    api('/api/sync', {
      method: 'POST',
      token: member.token,
      body: {
        deviceId: `dev_${member.member.id}`,
        client: { kind: 'cli', version: '0.7.22', platform: 'darwin' },
        syncedAt,
        usageThroughAt: syncedAt,
        lookbackDays: 14,
        odometer: { dbFiles: 5, allTimeSteps: 100, allTimeTokens: 50_000_000 },
        buckets,
        ...(subQuota ? { subscriptionQuota: subQuota } : {}),
      },
    });

  const sunHour = Math.floor(now / HOUR_MS) * HOUR_MS;
  // Week 1 usage:
  // - Gemini: Alice heavy (600k), Bob light (100k), Carol will backfill Sunday 300k AFTER reset!
  // - Claude: Alice light (100k), Bob heavy (700k), Carol medium (200k)
  await syncMember(alice, [
    { hourMs: sunHour, source: 'cli', model: 'Gemini 4 Hydrogen', inputTokens: 600_000, outputTokens: 0, steps: 20 },
    { hourMs: sunHour, source: 'cli', model: 'Claude Sonnet 4.6', inputTokens: 100_000, outputTokens: 0, steps: 5 },
  ], {
    planTier: 'Google AI Ultra',
    observedAt: now,
    geminiWeeklyPct: 20, // 80% consumed
    geminiWeeklyResetAt: reset1,
    thirdPartyWeeklyPct: 30, // 70% consumed
    thirdPartyWeeklyResetAt: reset1,
  });
  await syncMember(bob, [
    { hourMs: sunHour, source: 'cli', model: 'Gemini 4 Hydrogen', inputTokens: 100_000, outputTokens: 0, steps: 5 },
    { hourMs: sunHour, source: 'cli', model: 'Claude Sonnet 4.6', inputTokens: 700_000, outputTokens: 0, steps: 25 },
  ]);
  await syncMember(carol, [
    { hourMs: sunHour, source: 'cli', model: 'Claude Sonnet 4.6', inputTokens: 200_000, outputTokens: 0, steps: 8 },
  ]);

  // Verify pre-reset snapshots were recorded (unsealed) for both pools
  const preSnaps = await db.all('SELECT * FROM weekly_pool_snapshots ORDER BY pool ASC');
  assert.equal(preSnaps.length, 2);
  assert.equal(preSnaps[0].pool, 'gemini');
  assert.equal(preSnaps[0].sealed_at, null);
  assert.equal(preSnaps[0].consumed_pct, 80);
  assert.equal(preSnaps[1].pool, 'thirdParty');
  assert.equal(preSnaps[1].sealed_at, null);
  assert.equal(preSnaps[1].consumed_pct, 70);

  // Upstream resetAt jitter (+4 min) within the same week updates in place without creating duplicate rows
  now += 5 * 60_000;
  await syncMember(alice, [], {
    planTier: 'Google AI Ultra',
    observedAt: now,
    geminiWeeklyPct: 20,
    geminiWeeklyResetAt: reset1 + 4 * 60_000,
    thirdPartyWeeklyPct: 30,
    thirdPartyWeeklyResetAt: reset1 + 4 * 60_000,
  });
  const snapsAfterJitter = await db.all('SELECT * FROM weekly_pool_snapshots ORDER BY pool ASC');
  assert.equal(snapsAfterJitter.length, 2, 'resetAt jitter within +/-10m must not create duplicate snapshot rows');

  // Advance clock into Week 2 (Monday 09:00 UTC, 9 hours AFTER reset1)
  now = reset1 + 9 * HOUR_MS;
  const monHour = Math.floor(now / HOUR_MS) * HOUR_MS;
  // Master reports Week 2 reset (100% remaining, next reset = reset1 + WEEK_MS)
  await syncMember(alice, [], {
    planTier: 'Google AI Ultra',
    observedAt: now,
    geminiWeeklyPct: 100,
    geminiWeeklyResetAt: reset1 + WEEK_MS,
    thirdPartyWeeklyPct: 100,
    thirdPartyWeeklyResetAt: reset1 + WEEK_MS,
  });

  // Verify Week 1 snapshots are sealed with Week 1's pre-reset consumed_pct intact!
  const sealedSnaps = await db.all(
    'SELECT * FROM weekly_pool_snapshots WHERE cycle_reset_at = ? ORDER BY pool ASC',
    [reset1],
  );
  assert.equal(sealedSnaps.length, 2);
  assert.ok(sealedSnaps[0].sealed_at != null, 'Week 1 gemini snapshot must be sealed after reset');
  assert.equal(sealedSnaps[0].consumed_pct, 80, 'Week 1 gemini consumed_pct must remain 80% after Week 2 reset');
  assert.ok(sealedSnaps[1].sealed_at != null, 'Week 1 thirdParty snapshot must be sealed after reset');
  assert.equal(sealedSnaps[1].consumed_pct, 70, 'Week 1 thirdParty consumed_pct must remain 70% after Week 2 reset');

  // Carol opens her laptop on Monday 09:00 and backfills her pre-reset Sunday Gemini usage (300k)
  // PLUS new post-reset Monday Gemini usage (500k) — Monday usage must NOT leak into Week 1!
  await syncMember(carol, [
    { hourMs: sunHour, source: 'cli', model: 'Gemini 4 Hydrogen', inputTokens: 300_000, outputTokens: 0, steps: 12 },
    { hourMs: monHour, source: 'cli', model: 'Gemini 4 Hydrogen', inputTokens: 500_000, outputTokens: 0, steps: 15 },
  ]);

  // Fetch GET /api/admin/overview and inspect quotaHistory
  const overview = await api('/api/admin/overview');
  const qh = overview.quotaHistory;
  assert.ok(qh, 'overview must include quotaHistory');
  assert.equal(qh.defaultPeriod, 'previous');
  assert.equal(qh.periods.previous.available, true);
  assert.equal(qh.periods.previous.kind, 'snapshot');

  // Check Gemini pool Week 1 reconciliation: Alice 600k (60%), Bob 100k (10%), Carol 300k (30%) of 80% consumed
  // -> poolUsedPct: Alice 48%, Bob 8%, Carol 24% (Carol's 500k Monday bucket excluded!)
  const prevGem = qh.periods.previous.pools.gemini;
  assert.equal(prevGem.available, true);
  assert.equal(prevGem.kind, 'snapshot');
  assert.equal(prevGem.byMember[alice.member.id].poolUsedPct, 48);
  assert.equal(prevGem.byMember[bob.member.id].poolUsedPct, 8);
  assert.equal(prevGem.byMember[carol.member.id].poolUsedPct, 24);
  assert.equal(prevGem.byMember[webOnly.member.id].poolUsedPct, 0);

  // Suggested inverse quotas for Gemini: avg = 80/3 = 26.67%
  // Alice: 33.33 + (26.67 - 48) = 12.0%, Bob: 33.33 + (26.67 - 8) = 52.0%, Carol: 33.33 + (26.67 - 24) = 36.0%, WebOnly: 0%
  assert.equal(prevGem.suggestedQuotas[alice.member.id], 12);
  assert.equal(prevGem.suggestedQuotas[bob.member.id], 52);
  assert.equal(prevGem.suggestedQuotas[carol.member.id], 36);
  assert.equal(prevGem.suggestedQuotas[webOnly.member.id], 0);
  assert.equal(sumValues(prevGem.suggestedQuotas), 100);

  // Check Claude pool Week 1: Alice 100k (10% -> 7%), Bob 700k (70% -> 49%), Carol 200k (20% -> 14%) of 70% consumed
  // -> avg = 23.33%; Alice: 33.33 + 16.33 = 49.7%, Bob: 33.33 - 25.67 = 7.7%, Carol: 33.33 + 9.33 = 42.7%
  const prev3p = qh.periods.previous.pools.thirdParty;
  assert.equal(prev3p.available, true);
  assert.equal(prev3p.byMember[alice.member.id].poolUsedPct, 7);
  assert.equal(prev3p.byMember[bob.member.id].poolUsedPct, 49);
  assert.equal(prev3p.byMember[carol.member.id].poolUsedPct, 14);
  assert.equal(prev3p.suggestedQuotas[webOnly.member.id], 0);
  assert.equal(sumValues(prev3p.suggestedQuotas), 100);
  assert.ok(prev3p.suggestedQuotas[bob.member.id] < prev3p.suggestedQuotas[carol.member.id]);
  assert.ok(prev3p.suggestedQuotas[carol.member.id] < prev3p.suggestedQuotas[alice.member.id]);

  // Combined total suggested quotas also sum to exact 100% and keep WebOnly at 0%
  const prevTot = qh.periods.previous.total;
  assert.equal(prevTot.available, true);
  assert.equal(prevTot.suggestedQuotas[webOnly.member.id], 0);
  assert.equal(sumValues(prevTot.suggestedQuotas), 100);

  // Apply all 3 scopes simultaneously via PUT /api/admin/members/quotas (simulating one-click Save All)
  const activeMembers = [alice.member, bob.member, carol.member, webOnly.member];
  const saveRes = await api('/api/admin/members/quotas', {
    method: 'PUT',
    body: {
      items: activeMembers.map((m) => ({
        id: m.id,
        quotaPct: prevTot.suggestedQuotas[m.id],
        quotaPctGemini: prevGem.suggestedQuotas[m.id],
        quotaPct3p: prev3p.suggestedQuotas[m.id],
      })),
    },
  });
  assert.equal(saveRes.ok, true);
  assert.deepEqual(saveRes.pinnedSums, { total: 100, gemini: 100, thirdParty: 100 });

  // Prune seals expired unsealed rows and cleans >180d ancient rows while preserving recent sealed rows
  await db.run(
    `INSERT INTO weekly_pool_snapshots (
       pool, cycle_reset_at, cycle_start_ms, plan_tier, remaining_pct, consumed_pct,
       attributed_consumed_pct, unattributed_pct, total_usd, total_tokens, total_steps,
       member_shares_json, observed_at, sealed_at, updated_at
     ) VALUES ('gemini', ?, ?, '', 50, 50, 50, 0, 10, 1000, 1, '[]', ?, NULL, ?)`,
    [now - 200 * DAY_MS, now - 207 * DAY_MS, now - 200 * DAY_MS, now - 200 * DAY_MS],
  );
  await pruneStaleRecords(db, { now });
  const remainingSnaps = await db.all('SELECT cycle_reset_at FROM weekly_pool_snapshots');
  assert.ok(remainingSnaps.every((r) => r.cycle_reset_at > now - 180 * DAY_MS));
  assert.ok(remainingSnaps.some((r) => r.cycle_reset_at === reset1));
});

test('weekly_pool_snapshots: Day-1 upgrade fallback derives previous week shares from historical usage_buckets when no snapshot exists yet', async (t) => {
  const db = createSqliteAdapter(':memory:');
  t.after(() => db.close());

  const monNow = Date.UTC(2026, 11, 21, 10, 0, 0); // Monday 10:00 UTC
  const app = createApp({
    db,
    adminKey: 'day1-key',
    publicBaseUrl: 'https://day1.example.test',
    nowFn: () => monNow,
  });
  const api = async (path, { method = 'GET', body, token, expectStatus = 200 } = {}) => {
    const res = await app(
      new Request(`https://day1.example.test${path}`, {
        method,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : { 'X-Admin-Key': 'day1-key' }),
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      }),
    );
    const data = await res.json();
    assert.equal(res.status, expectStatus, `${method} ${path}: ${JSON.stringify(data)}`);
    return data;
  };

  const a = await api('/api/admin/members', { method: 'POST', body: { name: 'A', role: 'manager' }, expectStatus: 201 });
  const b = await api('/api/admin/members', { method: 'POST', body: { name: 'B' }, expectStatus: 201 });

  // Insert last week's usage buckets (4 days ago, strictly before local Monday 00:00)
  const lastThuHour = Math.floor((monNow - 4 * DAY_MS) / HOUR_MS) * HOUR_MS;
  await api('/api/sync', {
    method: 'POST',
    token: a.token,
    body: {
      deviceId: 'dev_a',
      buckets: [{ hourMs: lastThuHour, source: 'cli', model: 'Gemini 4 Hydrogen', inputTokens: 800_000, steps: 10 }],
    },
  });
  await api('/api/sync', {
    method: 'POST',
    token: b.token,
    body: {
      deviceId: 'dev_b',
      buckets: [{ hourMs: lastThuHour, source: 'cli', model: 'Gemini 4 Hydrogen', inputTokens: 200_000, steps: 5 }],
    },
  });

  const ov = await api('/api/admin/overview');
  assert.equal(ov.quotaHistory.defaultPeriod, 'previous');
  assert.equal(ov.quotaHistory.periods.previous.available, true);
  assert.equal(ov.quotaHistory.periods.previous.kind, 'buckets_7d');
  assert.equal(ov.quotaHistory.periods.previous.pools.gemini.isRelativeOnly, true);
  assert.equal(ov.quotaHistory.periods.previous.pools.gemini.remainingPct, null);
  const sug = ov.quotaHistory.periods.previous.pools.gemini.suggestedQuotas;
  assert.equal(sumValues(sug), 100);
  // 800k + 200k Hydrogen = $1.50 against $6.00 conservative weekly Gemini floor (25% est pool impact):
  // A est 20%, B est 5% -> gentle carryover 42.5% / 57.5% rather than fabricating 100% pool exhaustion.
  assert.equal(sug[a.member.id], 42.5);
  assert.equal(sug[b.member.id], 57.5);
});

test('dashboard HTML/JS bundle includes historyBatchQuotaBtn, compiles cleanly, and runs serialized computeInverseQuotaAllocation identically', () => {
  const html = renderDashboardHtml({ boardTitle: 'Weekly History UI Test' });
  const js = renderDashboardJs();

  assert.ok(html.includes('historyBatchQuotaBtn'));
  assert.ok(html.includes('根据历史使用分配比例'));
  assert.ok(html.includes('equalBatchQuotaBtn'));
  assert.ok(html.includes('data-hist-period'));
  assert.ok(html.includes('quota-batch-hist-tag'));
  assert.ok(html.includes('data-tab="snapshots"'));
  assert.ok(html.includes('id="pane-snapshots"'));
  assert.ok(html.includes('历史用量快照'));
  assert.ok(html.includes('renderWeeklySnapshotsPanel'));
  assert.ok(html.includes('data-snap-apply'));
  assert.ok(html.includes('jumpSnapshotsTabBtn'));

  for (const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
    new vm.Script(m[1]);
  }
  new vm.Script(js);

  // Extract and execute the serialized computeInverseQuotaAllocation directly from the browser bundle
  const fnMatch = js.match(/const computeInverseQuotaAllocation = (function computeInverseQuotaAllocation[\s\S]*?\n\});/);
  assert.ok(fnMatch, 'Serialized computeInverseQuotaAllocation must be present in dashboard JS bundle');
  const browserFn = vm.runInNewContext(`(${fnMatch[1]})`);
  const sample = [
    { id: 'u1', usedPct: 55, excludedZero: false },
    { id: 'u2', usedPct: 15, excludedZero: false },
    { id: 'u3', usedPct: 10, excludedZero: false },
    { id: 'u4', usedPct: 0, excludedZero: true },
  ];
  assert.deepEqual({ ...browserFn(sample, 5) }, computeInverseQuotaAllocation(sample, 5));
});

test('dashboard separates current readings from earlier refresh failures and uses board time for cutoffs (#68, #16)', () => {
  const js = renderDashboardJs();
  const names = ['fmtBoardTime', 'usageStartHour', 'usageStartHint', 'boardDateTimeValue',
    'quotaReadings', 'quotaTierLabel', 'showQuotaRefresh'];
  const source = names.map(name => js.match(new RegExp('^function ' + name + '\\([\\s\\S]*?^\\}', 'm'))[0]).join('\n');
  const now = Date.UTC(2026, 11, 27, 11, 21);
  const box = {};
  const quota = {
    planTier: 'Antigravity Starter Quota', planTierReference: { source: 'member', observedAt: now },
    observedAt: now, gemini: { weeklyPct: 95.8 }, thirdParty: { fiveHourPct: 19 },
    windowVerified: { 'gemini-weekly': false, '3p-5h': true }, windowSource: { '3p-5h': 'manual' },
  };
  const ctx = vm.createContext({
    lang: 'zh', boardTzOffsetMin: 480, panelQuota: quota, quotaRefreshTimer: null, clearTimeout,
    fmtAgo: () => '54 分钟前', document: { getElementById: id => id === 'quotaRefreshState' ? box : {} },
  });
  vm.runInContext(source, ctx);
  assert.equal(ctx.quotaTierLabel(quota), '套餐待核验');
  const expired = { state: 'expired', updatedAt: now - 54 * 60_000 };
  ctx.showQuotaRefresh(expired);
  assert.match(box.textContent, /请确认主号/);
  quota.windowSource['3p-5h'] = 'agy-usage';
  ctx.showQuotaRefresh(expired);
  assert.match(box.textContent, /历史刷新请求已过期.*Gemini 周池.*Gemini 5 小时.*Claude 周池/);
  assert.doesNotMatch(box.textContent, /请确认主号|Claude 5 小时/);
  quota.windowStale = { '3p-5h': true };
  ctx.showQuotaRefresh(expired);
  assert.match(box.textContent, /请确认主号/);
  const valueAsNumber = Date.UTC(2026, 11, 27, 23, 46);
  for (const [tzMin, time] of [[480, '23:00'], [330, '23:30'], [0, '23:00']]) {
    const ms = ctx.boardDateTimeValue({ valueAsNumber, dataset: { tzMin: String(tzMin) } });
    assert.ok(ctx.usageStartHint(ms, tzMin).includes('12/27 ' + time));
  }
});

test('weekly_pool_snapshots: early full reset (100% with null resetAt) seals active pre-reset snapshot', async (t) => {
  const db = createSqliteAdapter(':memory:');
  t.after(() => db.close());

  const reset1 = Date.UTC(2026, 11, 21, 0, 0, 0);
  let now = reset1 - 12 * HOUR_MS;
  const app = createApp({
    db,
    adminKey: 'early-key',
    publicBaseUrl: 'https://early.example.test',
    nowFn: () => now,
  });
  const api = async (path, { method = 'GET', body, token, expectStatus = 200 } = {}) => {
    const res = await app(
      new Request(`https://early.example.test${path}`, {
        method,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : { 'X-Admin-Key': 'early-key' }),
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      }),
    );
    const data = await res.json();
    assert.equal(res.status, expectStatus, `${method} ${path}: ${JSON.stringify(data)}`);
    return data;
  };

  const a = await api('/api/admin/members', { method: 'POST', body: { name: 'A', role: 'manager' }, expectStatus: 201 });
  const b = await api('/api/admin/members', { method: 'POST', body: { name: 'B' }, expectStatus: 201 });
  const h = Math.floor(now / HOUR_MS) * HOUR_MS;

  await api('/api/sync', {
    method: 'POST',
    token: a.token,
    body: {
      deviceId: 'dev_a',
      syncedAt: now,
      usageThroughAt: now,
      lookbackDays: 14,
      odometer: { dbFiles: 1, allTimeSteps: 10, allTimeTokens: 1_000_000 },
      buckets: [{ hourMs: h, source: 'cli', model: 'Gemini 4 Hydrogen', inputTokens: 700_000, steps: 10 }],
      subscriptionQuota: {
        planTier: 'Google AI Pro',
        observedAt: now,
        geminiWeeklyPct: 40,
        geminiWeeklyResetAt: reset1,
      },
    },
  });
  await api('/api/sync', {
    method: 'POST',
    token: b.token,
    body: {
      deviceId: 'dev_b',
      syncedAt: now,
      usageThroughAt: now,
      lookbackDays: 14,
      odometer: { dbFiles: 1, allTimeSteps: 10, allTimeTokens: 500_000 },
      buckets: [{ hourMs: h, source: 'cli', model: 'Gemini 4 Hydrogen', inputTokens: 300_000, steps: 5 }],
    },
  });

  // Google resets early to 100% with resetAt: null (10 minutes later, still before scheduled reset1)
  now += 10 * 60_000;
  await api('/api/sync', {
    method: 'POST',
    token: a.token,
    body: {
      deviceId: 'dev_a',
      syncedAt: now,
      usageThroughAt: now,
      lookbackDays: 14,
      odometer: { dbFiles: 1, allTimeSteps: 10, allTimeTokens: 1_000_000 },
      buckets: [],
      subscriptionQuota: {
        planTier: 'Google AI Pro',
        observedAt: now,
        geminiWeeklyPct: 100,
        geminiWeeklyResetAt: null,
      },
    },
  });

  const snap = await db.get("SELECT * FROM weekly_pool_snapshots WHERE pool = 'gemini' AND cycle_reset_at = ?", [reset1]);
  assert.ok(snap, 'Pre-reset snapshot must exist');
  assert.ok(snap.sealed_at != null, 'Early full reset must seal the outgoing pre-reset snapshot');
  assert.equal(snap.consumed_pct, 60, 'Sealed snapshot must preserve pre-reset 60% consumed');
});

test('quotaHistory.episodes: returns live current week, multi-week sealed snapshots, and older pre-snapshot 7d bucket weeks without overlap', async (t) => {
  const db = createSqliteAdapter(':memory:');
  t.after(() => db.close());

  const resetW1 = Date.UTC(2026, 11, 14, 0, 0, 0); // Week 1 reset
  const resetW2 = resetW1 + WEEK_MS;               // Week 2 reset (Dec 21 00:00)
  const resetW3 = resetW2 + WEEK_MS;               // Week 3 reset (Dec 28 00:00)
  let now = resetW2 + 10 * HOUR_MS;                // Week 3 in progress (Dec 21 10:00)

  const app = createApp({
    db,
    adminKey: 'ep-admin',
    publicBaseUrl: 'https://ep.example.test',
    nowFn: () => now,
  });
  const api = async (path, { method = 'GET', body, token, expectStatus = 200 } = {}) => {
    const res = await app(
      new Request(`https://ep.example.test${path}`, {
        method,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : { 'X-Admin-Key': 'ep-admin' }),
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      }),
    );
    const data = await res.json();
    assert.equal(res.status, expectStatus, `${method} ${path}: ${JSON.stringify(data)}`);
    return data;
  };

  const a = await api('/api/admin/members', { method: 'POST', body: { name: 'Alpha', role: 'manager', color: '#f54e00' }, expectStatus: 201 });
  const b = await api('/api/admin/members', { method: 'POST', body: { name: 'Beta', color: '#1f8a65' }, expectStatus: 201 });

  // Seed sealed Week 2 (gemini + thirdParty within 2h -> paired into 1 episode) and sealed Week 1 (gemini only)
  const w2GemShares = JSON.stringify([
    { id: a.member.id, name: 'Alpha', quotaPct: 50, isAutoQuota: true, poolUsedPct: 54, usageSharePct: 75, usd: 18, tokens: 600_000, steps: 20 },
    { id: b.member.id, name: 'Beta', quotaPct: 50, isAutoQuota: true, poolUsedPct: 18, usageSharePct: 25, usd: 6, tokens: 200_000, steps: 8 },
  ]);
  const w2TpShares = JSON.stringify([
    { id: a.member.id, name: 'Alpha', quotaPct: 50, isAutoQuota: true, poolUsedPct: 12, usageSharePct: 20, usd: 4, tokens: 100_000, steps: 4 },
    { id: b.member.id, name: 'Beta', quotaPct: 50, isAutoQuota: true, poolUsedPct: 48, usageSharePct: 80, usd: 16, tokens: 400_000, steps: 16 },
  ]);
  const w1GemShares = JSON.stringify([
    { id: a.member.id, name: 'Alpha', quotaPct: 50, isAutoQuota: true, poolUsedPct: 20, usageSharePct: 40, usd: 8, tokens: 200_000, steps: 6 },
    { id: b.member.id, name: 'Beta', quotaPct: 50, isAutoQuota: true, poolUsedPct: 30, usageSharePct: 60, usd: 12, tokens: 300_000, steps: 10 },
  ]);
  await db.run(
    `INSERT INTO weekly_pool_snapshots (pool, cycle_reset_at, cycle_start_ms, plan_tier, remaining_pct, consumed_pct, attributed_consumed_pct, unattributed_pct, total_usd, total_tokens, total_steps, member_shares_json, observed_at, sealed_at, updated_at)
     VALUES ('gemini', ?, ?, 'Google AI Ultra', 28, 72, 72, 0, 24, 800000, 28, ?, ?, ?, ?)`,
    [resetW2, resetW1, w2GemShares, resetW2 - HOUR_MS, resetW2, resetW2],
  );
  await db.run(
    `INSERT INTO weekly_pool_snapshots (pool, cycle_reset_at, cycle_start_ms, plan_tier, remaining_pct, consumed_pct, attributed_consumed_pct, unattributed_pct, total_usd, total_tokens, total_steps, member_shares_json, observed_at, sealed_at, updated_at)
     VALUES ('thirdParty', ?, ?, 'Google AI Ultra', 40, 60, 60, 0, 20, 500000, 20, ?, ?, ?, ?)`,
    [resetW2 + 2 * HOUR_MS, resetW1 + 2 * HOUR_MS, w2TpShares, resetW2, resetW2 + 2 * HOUR_MS, resetW2 + 2 * HOUR_MS],
  );
  await db.run(
    `INSERT INTO weekly_pool_snapshots (pool, cycle_reset_at, cycle_start_ms, plan_tier, remaining_pct, consumed_pct, attributed_consumed_pct, unattributed_pct, total_usd, total_tokens, total_steps, member_shares_json, observed_at, sealed_at, updated_at)
     VALUES ('gemini', ?, ?, 'Google AI Ultra', 50, 50, 50, 0, 20, 500000, 16, ?, ?, ?, ?)`,
    [resetW1, resetW1 - WEEK_MS, w1GemShares, resetW1 - HOUR_MS, resetW1, resetW1],
  );

  // Seed pre-snapshot Week 0 usage_buckets (3 weeks before resetW2) + Week 2 overlapping bucket (must NOT create duplicate bk episode!)
  const w0Hour = resetW1 - WEEK_MS - 2 * DAY_MS;
  await db.run(
    `INSERT INTO usage_buckets (member_id, device_id, bucket_hour_ms, source, model, input_tokens, output_tokens, cache_read_tokens, thinking_tokens, steps, est_usd, updated_at)
     VALUES (?, 'dev_a', ?, 'cli', 'Gemini 4 Hydrogen', 400000, 0, 0, 0, 10, 1.0, ?)`,
    [a.member.id, w0Hour, w0Hour],
  );
  await db.run(
    `INSERT INTO usage_buckets (member_id, device_id, bucket_hour_ms, source, model, input_tokens, output_tokens, cache_read_tokens, thinking_tokens, steps, est_usd, updated_at)
     VALUES (?, 'dev_b', ?, 'cli', 'Gemini 4 Hydrogen', 100000, 0, 0, 0, 3, 0.25, ?)`,
    [b.member.id, w0Hour, w0Hour],
  );

  // Sync live Week 3 usage so 'current' episode also appears
  const curHour = Math.floor(now / HOUR_MS) * HOUR_MS;
  await api('/api/sync', {
    method: 'POST',
    token: a.token,
    body: {
      deviceId: 'dev_a',
      syncedAt: now,
      usageThroughAt: now,
      lookbackDays: 14,
      odometer: { dbFiles: 2, allTimeSteps: 30, allTimeTokens: 2_000_000 },
      buckets: [{ hourMs: curHour, source: 'cli', model: 'Gemini 4 Hydrogen', inputTokens: 300_000, steps: 9 }],
      subscriptionQuota: {
        planTier: 'Google AI Ultra',
        observedAt: now,
        geminiWeeklyPct: 85,
        geminiWeeklyResetAt: resetW3,
      },
    },
  });

  const ov = await api('/api/admin/overview');
  const eps = ov.quotaHistory?.episodes;
  assert.ok(Array.isArray(eps), 'quotaHistory.episodes must be an array');
  assert.equal(eps.length, 3, `Expected 3 episodes (current + W2 + W1 without 84d bucket table scan), got ${eps.map((e) => e.id).join(', ')}`);

  // Episode 0: live current cycle
  assert.equal(eps[0].id, 'current');
  assert.equal(eps[0].isCurrent, true);
  assert.equal(eps[0].pools.gemini.available, true);
  assert.equal(eps[0].pools.gemini.members[0].id, a.member.id);
  assert.equal(eps[0].pools.gemini.members[0].color, '#f54e00');

  // Episode 1: sealed Week 2 with paired Gemini + Claude pools
  assert.equal(eps[1].kind, 'snapshot');
  assert.equal(eps[1].pools.gemini.available, true);
  assert.equal(eps[1].pools.thirdParty.available, true);
  assert.equal(eps[1].pools.gemini.members[0].id, a.member.id);
  assert.equal(eps[1].pools.gemini.members[0].poolUsedPct, 54);
  assert.equal(eps[1].pools.thirdParty.members[0].id, b.member.id);
  assert.equal(eps[1].pools.thirdParty.members[0].poolUsedPct, 48);
  assert.equal(sumValues(eps[1].pools.gemini.suggestedQuotas), 100);
  assert.equal(sumValues(eps[1].pools.thirdParty.suggestedQuotas), 100);

  // Episode 2: sealed Week 1 (Gemini only)
  assert.equal(eps[2].kind, 'snapshot');
  assert.equal(eps[2].pools.gemini.available, true);
  assert.equal(eps[2].pools.thirdParty.available, false);
  assert.equal(eps[2].pools.gemini.members[0].id, b.member.id);
  assert.equal(eps[2].pools.gemini.members[0].poolUsedPct, 30);
});

test('weekly_pool_snapshots hardening: defers clock seal on tolerated future reset jitter, isolates #30 offline pendingCoveragePct on tiny backfill, decouples #50 Carbon 3x display USD, and treats post-cycle newcomers neutrally', async (t) => {
  const db = createSqliteAdapter(':memory:');
  t.after(() => db.close());

  const reset1 = Date.UTC(2026, 11, 21, 0, 0, 0);
  let now = reset1 - 2 * HOUR_MS;
  const app = createApp({
    db,
    adminKey: 'harden-key',
    publicBaseUrl: 'https://harden.example.test',
    nowFn: () => now,
  });
  const api = async (path, { method = 'GET', body, token, expectStatus = 200 } = {}) => {
    const res = await app(
      new Request(`https://harden.example.test${path}`, {
        method,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : { 'X-Admin-Key': 'harden-key' }),
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      }),
    );
    const data = await res.json();
    assert.equal(res.status, expectStatus, `${method} ${path}: ${JSON.stringify(data)}`);
    return data;
  };

  const alice = await api('/api/admin/members', { method: 'POST', body: { name: 'Alice', role: 'manager' }, expectStatus: 201 });
  const bob = await api('/api/admin/members', { method: 'POST', body: { name: 'Bob' }, expectStatus: 201 });
  const carol = await api('/api/admin/members', { method: 'POST', body: { name: 'Carol' }, expectStatus: 201 });

  const h1 = Math.floor(now / HOUR_MS) * HOUR_MS;
  // 1. All 3 devices register full coverage at 90% remaining (10% consumed):
  // Alice uses 250k output tokens of Gemini 4 Carbon ($20/M -> $5.00 real display USD, $15.00 3x quota weight).
  // Bob uses 666,667 output tokens of Gemini 4 Hydrogen ($7.5/M -> $5.00 real display USD, $5.00 1x quota weight).
  // Weight ratio = 15 : 5 (75% : 25% of 10% consumed -> Alice 7.5%, Bob 2.5%), while real display USD = $5 + $5 = $10.00!
  await api('/api/sync', {
    method: 'POST',
    token: alice.token,
    body: {
      deviceId: 'dev_alice',
      syncedAt: now,
      usageThroughAt: now,
      lookbackDays: 14,
      odometer: { dbFiles: 1, allTimeSteps: 10, allTimeTokens: 250_000 },
      buckets: [{ hourMs: h1, source: 'cli', model: 'Gemini 4 Carbon', outputTokens: 250_000, steps: 10 }],
      subscriptionQuota: {
        planTier: 'Google AI Ultra',
        observedAt: now,
        geminiWeeklyPct: 90,
        geminiWeeklyResetAt: reset1,
      },
    },
  });
  await api('/api/sync', {
    method: 'POST',
    token: bob.token,
    body: {
      deviceId: 'dev_bob',
      syncedAt: now,
      usageThroughAt: now,
      lookbackDays: 14,
      odometer: { dbFiles: 1, allTimeSteps: 10, allTimeTokens: 666_667 },
      buckets: [{ hourMs: h1, source: 'cli', model: 'Gemini 4 Hydrogen', outputTokens: 666_667, steps: 10 }],
    },
  });
  await api('/api/sync', {
    method: 'POST',
    token: carol.token,
    body: {
      deviceId: 'dev_carol',
      syncedAt: now,
      usageThroughAt: now,
      lookbackDays: 14,
      odometer: { dbFiles: 1, allTimeSteps: 1, allTimeTokens: 0 },
      buckets: [],
    },
  });

  // Verify #50 decoupling: snapshot stores real display USD ($10.00), NOT 3x quota-weight USD ($20.00),
  // while poolUsedPct honors Carbon's 3x pool weight (Alice 7.5% vs Bob 2.5%).
  let snap = await db.get("SELECT * FROM weekly_pool_snapshots WHERE pool = 'gemini'");
  assert.equal(snap.total_usd, 10);
  assert.equal(snap.total_weight_usd, 20);
  const preShares = JSON.parse(snap.member_shares_json);
  assert.equal(preShares.find((s) => s.id === alice.member.id).poolUsedPct, 7.5);
  assert.equal(preShares.find((s) => s.id === alice.member.id).usd, 5);
  assert.equal(preShares.find((s) => s.id === bob.member.id).poolUsedPct, 2.5);

  // 2. Codex P2 jitter boundary + #30 offline pendingCoveragePct:
  // Clock advances to `reset1 + 2m` (past original `reset1`), BUT upstream reports jittered `reset1 + 6m` (still live!)
  // AND pool drops from 90% -> 20% (80% consumed) while Carol is OFFLINE!
  now = reset1 + 2 * 60_000;
  await api('/api/sync', {
    method: 'POST',
    token: alice.token,
    body: {
      deviceId: 'dev_alice',
      syncedAt: now,
      usageThroughAt: now,
      lookbackDays: 14,
      odometer: { dbFiles: 1, allTimeSteps: 10, allTimeTokens: 250_000 },
      buckets: [],
      subscriptionQuota: {
        planTier: 'Google AI Ultra',
        observedAt: now,
        geminiWeeklyPct: 20,
        geminiWeeklyResetAt: reset1 + 6 * 60_000,
      },
    },
  });
  await api('/api/sync', {
    method: 'POST',
    token: bob.token,
    body: {
      deviceId: 'dev_bob',
      syncedAt: now,
      usageThroughAt: now,
      lookbackDays: 14,
      odometer: { dbFiles: 1, allTimeSteps: 10, allTimeTokens: 666_667 },
      buckets: [],
    },
  });

  snap = await db.get("SELECT * FROM weekly_pool_snapshots WHERE pool = 'gemini'");
  assert.equal(snap.sealed_at, null, 'Must defer clock sealing while tolerated reset1 + 6m is still in the future');
  assert.equal(snap.consumed_pct, 80, 'Must keep updating active cycle during tolerated future reset jitter');
  assert.ok(snap.pending_coverage_pct >= 65, `Expected #30 pending_coverage_pct >= 65 while Carol is offline, got ${snap.pending_coverage_pct}`);

  // Cron pruneStaleRecords & GET /api/admin/overview during tolerated drift [reset1, reset1 + 6m)
  // must NOT prematurely seal or misclassify the active cycle as `periods.previous`!
  await pruneStaleRecords(db, { now });
  const ovDuringJitter = await api('/api/admin/overview');
  assert.equal(ovDuringJitter.quotaHistory.periods.previous.pools.gemini.kind, null);
  assert.equal(
    ovDuringJitter.quotaHistory.episodes.filter((e) => e.kind === 'snapshot').length,
    0,
    'Active tolerated-drift cycle must not duplicate as a sealed snapshot episode',
  );
  snap = await db.get("SELECT * FROM weekly_pool_snapshots WHERE pool = 'gemini'");
  assert.equal(snap.sealed_at, null, 'pruneStaleRecords must not seal an active cycle within 2h drift window');

  // 3. Advance into Week 2 (after reset1 + 6m) and seal Week 1
  now = reset1 + 6 * HOUR_MS;
  await api('/api/sync', {
    method: 'POST',
    token: alice.token,
    body: {
      deviceId: 'dev_alice',
      syncedAt: now,
      usageThroughAt: now,
      lookbackDays: 14,
      odometer: { dbFiles: 1, allTimeSteps: 10, allTimeTokens: 250_000 },
      buckets: [],
      subscriptionQuota: {
        planTier: 'Google AI Ultra',
        observedAt: now,
        geminiWeeklyPct: 100,
        geminiWeeklyResetAt: reset1 + WEEK_MS,
      },
    },
  });

  // Editing quotaMultipliers in Week 2 must NOT falsely trigger hasLateBackfill on Week 1's sealed snapshot
  await api('/api/admin/settings', {
    method: 'PATCH',
    body: { quotaMultipliers: { 'gemini-4-carbon': 5 } },
  });
  let ov = await api('/api/admin/overview');
  assert.equal(ov.quotaHistory.periods.previous.pools.gemini.totalUsd, 10);
  assert.equal(ov.quotaHistory.periods.previous.pools.gemini.byMember[alice.member.id].poolUsedPct, 7.5);

  // Bob backfills 1 tiny pre-reset step (1,000 input tokens = $0.0015) while Carol is STILL offline:
  // #30 pendingCoveragePct (~70%) must stay isolated and NOT be dumped onto Alice & Bob!
  await api('/api/sync', {
    method: 'POST',
    token: bob.token,
    body: {
      deviceId: 'dev_bob',
      syncedAt: now,
      usageThroughAt: now,
      lookbackDays: 14,
      odometer: { dbFiles: 1, allTimeSteps: 11, allTimeTokens: 667_667 },
      buckets: [
        { hourMs: h1, source: 'cli', model: 'Gemini 4 Hydrogen', inputTokens: 1_000, outputTokens: 666_667, steps: 11 },
      ],
    },
  });

  ov = await api('/api/admin/overview');
  const prevGemWhileCarolOffline = ov.quotaHistory.periods.previous.pools.gemini;
  assert.ok(
    prevGemWhileCarolOffline.attributedConsumedPct < 15,
    `Tiny $0.0015 backfill while Carol is still offline must not unlock 70% pendingCoveragePct (got ${prevGemWhileCarolOffline.attributedConsumedPct}%)`,
  );
  assert.ok(
    prevGemWhileCarolOffline.byMember[alice.member.id].poolUsedPct < 12,
    `Alice must not be blamed for offline Carol's 70% burn (got ${prevGemWhileCarolOffline.byMember[alice.member.id].poolUsedPct}%)`,
  );

  // Even after Carol wakes up in Week 2 with 0 Week-1 usage (`usageThroughAt = now > reset1`),
  // the $0-spend 90% -> 20% (-70%) acute drop snapshot transitions cleanly to unattributed (#29)
  // rather than dumping 70% onto Alice & Bob's pre-drop $20 spend!
  await api('/api/sync', {
    method: 'POST',
    token: carol.token,
    body: {
      deviceId: 'dev_carol',
      syncedAt: now,
      usageThroughAt: now,
      lookbackDays: 14,
      odometer: { dbFiles: 1, allTimeSteps: 1, allTimeTokens: 0 },
      buckets: [],
    },
  });
  ov = await api('/api/admin/overview');
  const prevGemAfterCarolZeroCatchup = ov.quotaHistory.periods.previous.pools.gemini;
  assert.ok(
    prevGemAfterCarolZeroCatchup.attributedConsumedPct < 15,
    `Zero-usage catchup after a $0 acute drop must keep the 70% drop unattributed (got ${prevGemAfterCarolZeroCatchup.attributedConsumedPct}%)`,
  );
  assert.ok(
    prevGemAfterCarolZeroCatchup.byMember[alice.member.id].poolUsedPct < 12,
    `Alice must stay ~7.5% after Carol's 0-usage catchup on an unattributed drop (got ${prevGemAfterCarolZeroCatchup.byMember[alice.member.id].poolUsedPct}%)`,
  );

  // 4. Add newcomer Dave in Week 2 (`created_at = now > reset1`): Dave gets neutral baseline share, not windfall saver bonus
  const dave = await api('/api/admin/members', { method: 'POST', body: { name: 'Dave' }, expectStatus: 201 });
  ov = await api('/api/admin/overview');
  const gemAfterDave = ov.quotaHistory.periods.previous.pools.gemini;
  assert.equal(gemAfterDave.byMember[dave.member.id].neutral, true);
  assert.equal(sumValues(gemAfterDave.suggestedQuotas), 100);
  // Carol (veteran with 0% usage in Week 1) conserved quota and must receive strictly more than newcomer Dave (~25%)
  assert.ok(
    gemAfterDave.suggestedQuotas[carol.member.id] > gemAfterDave.suggestedQuotas[dave.member.id],
    `Veteran saver Carol (${gemAfterDave.suggestedQuotas[carol.member.id]}%) should receive more than post-cycle newcomer Dave (${gemAfterDave.suggestedQuotas[dave.member.id]}%)`,
  );
  assert.equal(gemAfterDave.suggestedQuotas[dave.member.id], 25);
  assert.equal(gemAfterDave.totalWeightUsd, 20.0015);
  assert.equal(gemAfterDave.byMember[alice.member.id].weightUsd, 15);
});

test('computeMonthlyPoolShares: balances Gemini & Claude capacity/scarcity across multi-week months, handles idle-Gemini weeks, and serializes identically into browser JS', () => {
  const activeMembers = [
    { id: 'yao', name: '姚同学', color: '#3b7dd8', active: true },
    { id: 'fang', name: '方木', color: '#8b5cf6', active: true },
    { id: 'sakura', name: '樱川', color: '#f54e00', active: true },
    { id: 'joozo', name: 'Joozo', color: '#1f8a65', active: true },
    { id: 'claire', name: 'Claire', color: '#0891b2', active: true },
    { id: 'web0', name: 'WebOnly', color: '#94a3b8', active: true, quota_pct: 0, is_auto_quota: false },
  ];

  // Build two December 2026 episodes (including a Dec 28 - Jan 4 boundary cycle whose midpoint Dec 31 lands in 2026-12)
  // plus one November 2026 sealed episode where Gemini was nearly idle (2%) and Claude was 80% used.
  const mkPool = (consumedPct, rows) => ({
    available: true,
    kind: 'snapshot',
    isRelativeOnly: false,
    consumedPct,
    attributedConsumedPct: consumedPct,
    members: rows,
    byMember: Object.fromEntries(rows.map((r) => [r.id, r])),
  });

  const decEpLive = {
    id: 'current',
    isCurrent: true,
    kind: 'current',
    planTier: 'Google AI Ultra',
    windowStartMs: Date.UTC(2026, 11, 28, 0, 0, 0),
    windowEndMs: Date.UTC(2027, 0, 4, 0, 0, 0), // midpoint Dec 31 12:00 UTC -> 2026-12
    pools: {
      gemini: mkPool(39.7, [
        { id: 'yao', name: '姚同学', poolUsedPct: 14.9, usd: 112.7, weightUsd: 112.7, tokens: 356_210_000, steps: 1270, active: true },
        { id: 'fang', name: '方木', poolUsedPct: 9.2, usd: 80.0, weightUsd: 80.0, tokens: 300_000_000, steps: 1200, active: true },
        { id: 'joozo', name: 'Joozo', poolUsedPct: 6.1, usd: 18.0, weightUsd: 36.0, tokens: 40_000_000, steps: 200, active: true },
        { id: 'claire', name: 'Claire', poolUsedPct: 6.0, usd: 2.0, weightUsd: 2.0, tokens: 45_000_000, steps: 120, active: true },
        { id: 'sakura', name: '樱川', poolUsedPct: 3.5, usd: 36.5, weightUsd: 36.5, tokens: 26_550_000, steps: 183, active: true },
      ]),
      thirdParty: mkPool(100, [
        { id: 'claire', name: 'Claire', poolUsedPct: 40.0, usd: 12.67, weightUsd: 12.67, tokens: 10_070_000, steps: 76, active: true },
        { id: 'fang', name: '方木', poolUsedPct: 39.8, usd: 16.72, weightUsd: 16.72, tokens: 34_140_000, steps: 262, active: true },
        { id: 'joozo', name: 'Joozo', poolUsedPct: 20.2, usd: 7.38, weightUsd: 7.38, tokens: 10_680_000, steps: 56, active: true },
      ]),
    },
    total: { available: true },
  };

  const decEpPrev = {
    id: 'snap:dec14',
    isCurrent: false,
    kind: 'snapshot',
    planTier: 'Google AI Ultra',
    windowStartMs: Date.UTC(2026, 11, 7, 0, 0, 0),
    windowEndMs: Date.UTC(2026, 11, 14, 0, 0, 0),
    pools: {
      gemini: mkPool(39.7, [
        { id: 'yao', name: '姚同学', poolUsedPct: 14.9, usd: 112.7, weightUsd: 112.7, tokens: 356_210_000, steps: 1270, active: true },
        { id: 'fang', name: '方木', poolUsedPct: 9.2, usd: 80.0, weightUsd: 80.0, tokens: 300_000_000, steps: 1200, active: true },
        { id: 'joozo', name: 'Joozo', poolUsedPct: 6.1, usd: 18.0, weightUsd: 36.0, tokens: 40_000_000, steps: 200, active: true },
        { id: 'claire', name: 'Claire', poolUsedPct: 6.0, usd: 2.0, weightUsd: 2.0, tokens: 45_000_000, steps: 120, active: true },
        { id: 'sakura', name: '樱川', poolUsedPct: 3.5, usd: 36.5, weightUsd: 36.5, tokens: 26_550_000, steps: 183, active: true },
      ]),
      thirdParty: mkPool(100, [
        { id: 'claire', name: 'Claire', poolUsedPct: 40.0, usd: 12.67, weightUsd: 12.67, tokens: 10_070_000, steps: 76, active: true },
        { id: 'fang', name: '方木', poolUsedPct: 39.8, usd: 16.72, weightUsd: 16.72, tokens: 34_140_000, steps: 262, active: true },
        { id: 'joozo', name: 'Joozo', poolUsedPct: 20.2, usd: 7.38, weightUsd: 7.38, tokens: 10_680_000, steps: 56, active: true },
      ]),
    },
    total: { available: true },
  };

  // November episode: Gemini nearly idle (2% by yao), Claude heavily used (80% by claire), plus retired member old_tom
  const novEp = {
    id: 'snap:nov23',
    isCurrent: false,
    kind: 'snapshot',
    planTier: 'Google AI Ultra',
    windowStartMs: Date.UTC(2026, 10, 16, 0, 0, 0),
    windowEndMs: Date.UTC(2026, 10, 23, 0, 0, 0),
    pools: {
      gemini: mkPool(2, [
        { id: 'yao', name: '姚同学', poolUsedPct: 2, usd: 12, weightUsd: 12, tokens: 20_000_000, steps: 80, active: true },
        { id: 'sakura', name: '樱川', poolUsedPct: 0, usd: 0, weightUsd: 0, tokens: 0, steps: 0, active: true, neutral: true },
      ]),
      thirdParty: mkPool(90, [
        { id: 'claire', name: 'Claire', poolUsedPct: 80, usd: 25, weightUsd: 25, tokens: 30_000_000, steps: 150, active: true },
        { id: 'old_tom', name: 'OldTom', poolUsedPct: 10, usd: 3, weightUsd: 3, tokens: 4_000_000, steps: 20, active: false },
        { id: 'sakura', name: '樱川', poolUsedPct: 0, usd: 0, weightUsd: 0, tokens: 0, steps: 0, active: true, neutral: true },
      ]),
    },
    total: { available: true },
  };

  const episodes = [decEpLive, decEpPrev, novEp];

  // 1. Default K = 6 (G:C = 6:1, ~85.7% : 14.3% full-pool equivalence)
  const resK6 = computeMonthlyPoolShares(episodes, {
    mode: 'ratio',
    geminiWeight: 6,
    timezoneOffsetMin: 480,
    activeMembers,
    monthlyPlanCost: 250,
  });
  assert.equal(resK6.fullPoolGeminiSharePct, 85.7);
  assert.equal(resK6.fullPoolClaudeSharePct, 14.3);
  assert.equal(resK6.months.length, 2);
  assert.equal(resK6.months[0].monthKey, '2026-12');
  assert.equal(resK6.months[0].cycleCount, 2);
  assert.equal(resK6.months[0].hasCurrent, true);
  assert.equal(resK6.months[0].geminiPoolConsumedPct, 79.4);
  assert.equal(resK6.months[0].claudePoolConsumedPct, 200);

  const decById = Object.fromEntries(resK6.months[0].members.map((m) => [m.id, m]));
  const decSum = Math.round(resK6.months[0].members.reduce((s, m) => s + m.combinedSharePct, 0) * 10) / 10;
  assert.equal(decSum, 100);
  assert.equal(decById.yao.geminiUsedPct, 29.8);
  assert.equal(decById.claire.claudeUsedPct, 80);
  assert.equal(decById.web0.combinedSharePct, 0);
  assert.equal(decById.web0.isZeroQuota, true);
  // Under K = 6: fang (28.1%) > yao (26.4%) > claire (22.5%) > joozo (16.8%) > sakura (6.2%)
  assert.deepEqual(
    {
      fang: decById.fang.combinedSharePct,
      yao: decById.yao.combinedSharePct,
      claire: decById.claire.combinedSharePct,
      joozo: decById.joozo.combinedSharePct,
      sakura: decById.sakura.combinedSharePct,
    },
    { fang: 28.1, yao: 26.4, claire: 22.5, joozo: 16.8, sakura: 6.2 },
  );
  const planSplitSum = Math.round(resK6.months[0].members.reduce((s, m) => s + (m.planCostShare || 0), 0) * 100) / 100;
  assert.ok(Math.abs(planSplitSum - 250) <= 0.05);

  // Compare with naive 1:1 (K = 1), where Claire (32.9%) would unfairly jump ahead of heavy Gemini user Yao (10.7%)
  const resK1 = computeMonthlyPoolShares(episodes, { mode: 'ratio', geminiWeight: 1, activeMembers });
  const decK1 = Object.fromEntries(resK1.months[0].members.map((m) => [m.id, m]));
  assert.ok(decK1.claire.combinedSharePct > decK1.yao.combinedSharePct * 3);
  assert.ok(decById.yao.combinedSharePct > decById.claire.combinedSharePct);

  // 2. Weighted USD mode honors quota-weighted USD (Joozo's 2x Carbon weightUsd = 86.76 vs display usd = 50.76)
  const resUsd = computeMonthlyPoolShares(episodes, { mode: 'weight_usd', activeMembers });
  const decUsd = Object.fromEntries(resUsd.months[0].members.map((m) => [m.id, m]));
  assert.equal(
    Math.round(resUsd.months[0].members.reduce((s, m) => s + m.combinedSharePct, 0) * 10) / 10,
    100,
  );
  assert.ok(decUsd.joozo.combinedSharePct > decUsd.claire.combinedSharePct * 2);

  // 3. November idle-Gemini check: Yao used 2% G (score 12), Claire 80% C (score 80), OldTom 10% C (score 10) -> total 102
  // Yao gets 11.8% (NOT 85%!), retired OldTom is preserved (9.8%), and post-Nov newcomer Sakura (neutral: true) is omitted
  const nov = resK6.months[1];
  assert.equal(nov.monthKey, '2026-11');
  const novById = Object.fromEntries(nov.members.map((m) => [m.id, m]));
  assert.equal(Math.round(nov.members.reduce((s, m) => s + m.combinedSharePct, 0) * 10) / 10, 100);
  assert.equal(novById.yao.combinedSharePct, 11.8);
  assert.equal(novById.claire.combinedSharePct, 78.4);
  assert.equal(novById.old_tom.combinedSharePct, 9.8);
  assert.equal(novById.old_tom.active, false);
  assert.equal(novById.sakura, undefined, 'Post-month newcomer marked neutral across all November pools should be omitted');

  // 3b. Paid billing day (`billingDay: 16`): groups Nov 16-23 and Dec 7-14 into [11/16, 12/16),
  // while Dec 28 - Jan 4 belongs to [12/16, 01/16).
  const resDay16 = computeMonthlyPoolShares(episodes, {
    mode: 'ratio',
    geminiWeight: 6,
    billingDay: 16,
    timezoneOffsetMin: 480,
    activeMembers,
  });
  assert.equal(resDay16.billingDay, 16);
  assert.equal(resDay16.months.length, 2);
  assert.equal(resDay16.months[0].monthKey, '2026-12-16');
  assert.equal(resDay16.months[0].cycleCount, 1);
  assert.equal(resDay16.months[1].monthKey, '2026-11-16');
  assert.equal(resDay16.months[1].cycleCount, 2);

  // 4. Verify dashboard HTML/JS bundle includes monthly UI controls, zero text-overflow: ellipsis, and identical serialized function
  const html = renderDashboardHtml({ boardTitle: 'Monthly Share UI Test' });
  const js = renderDashboardJs();
  assert.doesNotMatch(html, /text-overflow\s*:\s*ellipsis/i);
  assert.ok(html.includes('id="adminSnapshotsViewTabs"'));
  assert.ok(html.includes('id="adminMonthlyWeightBar"'));
  assert.ok(js.includes('data-snap-view'));
  assert.ok(js.includes('data-mo-preset'));
  assert.ok(js.includes('monthlyCustomKInput'));
  assert.ok(js.includes('monthlyBillingDayInput'));
  assert.ok(js.includes('fmtBillingCycleWindow'));
  assert.ok(!js.includes('ep.planTier ? \'<span class="mq-tier-pill">'));
  assert.ok(!js.includes('mo.planTier ? \'<span class="mq-tier-pill">'));

  for (const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
    new vm.Script(m[1]);
  }
  new vm.Script(js);

  const fnMatch = js.match(/const computeMonthlyPoolShares = (function computeMonthlyPoolShares[\s\S]*?\n\});/);
  assert.ok(fnMatch, 'Serialized computeMonthlyPoolShares must be present in dashboard JS bundle');
  const browserMonthlyFn = vm.runInNewContext(`(${fnMatch[1]})`);
  const browserOut = JSON.parse(
    JSON.stringify(
      browserMonthlyFn(episodes, {
        mode: 'ratio',
        geminiWeight: 6,
        timezoneOffsetMin: 480,
        activeMembers,
        monthlyPlanCost: 250,
      }),
    ),
  );
  assert.deepEqual(browserOut, JSON.parse(JSON.stringify(resK6)));
});

test('weekly_pool_snapshots: mid-cycle resets under the same cycle_reset_at bank prior segments and accumulate totals without overwriting or double-counting', async (t) => {
  const { recordWeeklyPoolSnapshots } = await import('../packages/server-core/src/weekly-snapshots.mjs');
  const db = createSqliteAdapter(':memory:');
  t.after(() => db.close());

  const { ensureSchemaVersioned } = await import('../packages/server-core/src/schema.mjs');
  await ensureSchemaVersioned(db);

  const resetAt = Date.UTC(2026, 11, 30, 1, 25, 34); // 12/30 09:25 CST
  const start1 = Date.UTC(2026, 11, 23, 1, 25, 34);  // 12/23 09:25 CST
  const start2 = Date.UTC(2026, 11, 28, 18, 43, 53); // 12/29 02:43 CST (mid-cycle reset #1)
  const start3 = Date.UTC(2026, 11, 29, 12, 0, 0);   // 12/29 20:00 CST (mid-cycle reset #2)

  const mkBoard = ({ cycleStartMs, remainingPct, consumedPct, observedAt, alice, bob }) => ({
    summary: {
      quotaMode: 'subscription',
      subscriptionPools: {
        gemini: {
          available: true,
          resetAt,
          cycleStartMs,
          remainingPct,
          consumedPct,
          attributedConsumedPct: consumedPct,
          unattributedPct: 0,
          pendingCoveragePct: 0,
          observedAt,
        },
      },
    },
    masterSubscriptionQuota: { planTier: 'Google AI Ultra', windowVerified: { 'gemini-weekly': true } },
    members: [
      { id: 'alice', name: 'Alice', quotaPct: 50, subscriptionUsage: { gemini: alice } },
      { id: 'bob', name: 'Bob', quotaPct: 50, subscriptionUsage: { gemini: bob } },
    ],
  });

  // Segment 1: Alice 40%, Bob 20% (total 60%, $600, 600M tokens, 3000 steps)
  await recordWeeklyPoolSnapshots(db, mkBoard({
    cycleStartMs: start1,
    remainingPct: 40,
    consumedPct: 60,
    observedAt: start1 + 2 * DAY_MS,
    alice: { memberUsd: 400, memberDisplayUsd: 400, memberTokens: 400_000_000, memberSteps: 2000, memberPoolPct: 40, quotaPct: 50 },
    bob: { memberUsd: 200, memberDisplayUsd: 200, memberTokens: 200_000_000, memberSteps: 1000, memberPoolPct: 20, quotaPct: 50 },
  }), { now: start1 + 2 * DAY_MS });

  // Segment 2 (mid-cycle reset #1): live segment grows across two syncs — must bank seg1 ONCE and never double-count
  await recordWeeklyPoolSnapshots(db, mkBoard({
    cycleStartMs: start2,
    remainingPct: 90,
    consumedPct: 10,
    observedAt: start2 + HOUR_MS,
    alice: { memberUsd: 50, memberDisplayUsd: 50, memberTokens: 50_000_000, memberSteps: 250, memberPoolPct: 5, quotaPct: 50 },
    bob: { memberUsd: 50, memberDisplayUsd: 50, memberTokens: 50_000_000, memberSteps: 250, memberPoolPct: 5, quotaPct: 50 },
  }), { now: start2 + HOUR_MS });

  await recordWeeklyPoolSnapshots(db, mkBoard({
    cycleStartMs: start2,
    remainingPct: 75,
    consumedPct: 25,
    observedAt: start2 + 3 * HOUR_MS,
    alice: { memberUsd: 100, memberDisplayUsd: 100, memberTokens: 100_000_000, memberSteps: 500, memberPoolPct: 10, quotaPct: 50 },
    bob: { memberUsd: 150, memberDisplayUsd: 150, memberTokens: 150_000_000, memberSteps: 750, memberPoolPct: 15, quotaPct: 50 },
  }), { now: start2 + 3 * HOUR_MS });

  let snap = await db.get("SELECT * FROM weekly_pool_snapshots WHERE pool = 'gemini'");
  assert.equal(snap.cycle_start_ms, start1, 'Must keep original earliest cycle_start_ms');
  assert.equal(snap.remaining_pct, 75);
  assert.equal(snap.consumed_pct, 85); // 60 + 25
  assert.equal(snap.total_usd, 850);   // 600 + 250
  assert.equal(snap.total_tokens, 850_000_000);
  assert.equal(snap.total_steps, 4250);

  // Segment 3 (mid-cycle reset #2): banks seg2 and adds seg3 (20%, $200)
  await recordWeeklyPoolSnapshots(db, mkBoard({
    cycleStartMs: start3,
    remainingPct: 80,
    consumedPct: 20,
    observedAt: start3 + 2 * HOUR_MS,
    alice: { memberUsd: 200, memberDisplayUsd: 200, memberTokens: 200_000_000, memberSteps: 1000, memberPoolPct: 20, quotaPct: 50 },
    bob: { memberUsd: 0, memberDisplayUsd: 0, memberTokens: 0, memberSteps: 0, memberPoolPct: 0, quotaPct: 50 },
  }), { now: start3 + 2 * HOUR_MS });

  snap = await db.get("SELECT * FROM weekly_pool_snapshots WHERE pool = 'gemini'");
  assert.equal(snap.cycle_start_ms, start1);
  assert.equal(snap.remaining_pct, 80);
  assert.equal(snap.consumed_pct, 105); // 60 + 25 + 20
  assert.equal(snap.total_usd, 1050);   // 600 + 250 + 200
  assert.equal(snap.total_tokens, 1_050_000_000);
  assert.equal(snap.total_steps, 5250);
  const shares = JSON.parse(snap.member_shares_json);
  assert.equal(shares.find((s) => s.id === 'alice').poolUsedPct, 70); // 40 + 10 + 20
  assert.equal(shares.find((s) => s.id === 'bob').poolUsedPct, 35);   // 20 + 15 + 0
  assert.equal(JSON.parse(snap.segments_json).banked.length, 2);

  // Verify buildAdminQuotaHistory exposes segmentCount = 3 on both live & sealed pools,
  // normalizes inverse suggestedQuotas per pool (not 3x inflated), and computeMonthlyPoolShares scales to Ultra 20x
  const { buildAdminQuotaHistory } = await import('../packages/server-core/src/weekly-snapshots.mjs');
  const activeMembers = [
    { id: 'alice', name: 'Alice', active: 1, quota_pct: 50, created_at: start1 - DAY_MS },
    { id: 'bob', name: 'Bob', active: 1, quota_pct: 50, created_at: start1 - DAY_MS },
  ];
  const liveHist = buildAdminQuotaHistory({
    snapshotRows: [snap],
    activeMembers,
    board: mkBoard({
      cycleStartMs: start3,
      remainingPct: 80,
      consumedPct: 20,
      observedAt: start3 + 2 * HOUR_MS,
      alice: { memberUsd: 200, memberDisplayUsd: 200, memberTokens: 200_000_000, memberSteps: 1000, memberPoolPct: 20, quotaPct: 50 },
      bob: { memberUsd: 0, memberDisplayUsd: 0, memberTokens: 0, memberSteps: 0, memberPoolPct: 0, quotaPct: 50 },
    }),
    now: start3 + 2 * HOUR_MS,
  });
  assert.equal(liveHist.periods.current.pools.gemini.segmentCount, 3);
  assert.equal(liveHist.periods.current.pools.gemini.consumedPct, 105);
  assert.equal(liveHist.periods.current.pools.gemini.byMember.alice.poolUsedPct, 70);
  // Normalized per-pool usage: Alice 70/3 = 23.33%, Bob 35/3 = 11.67% -> avg 17.5% -> Alice ~44.2%, Bob ~55.8%
  assert.equal(liveHist.periods.current.pools.gemini.suggestedQuotas.alice, 44.2);
  assert.equal(liveHist.periods.current.pools.gemini.suggestedQuotas.bob, 55.8);

  const monthlyX = computeMonthlyPoolShares(liveHist.episodes, {
    mode: 'ratio',
    geminiWeight: 6,
    timezoneOffsetMin: 480,
    activeMembers,
  });
  assert.equal(monthlyX.months[0].planScale, 20);
  assert.equal(monthlyX.months[0].geminiPoolSegments, 3);
  assert.equal(monthlyX.months[0].geminiCapacityX, 60);    // 3 * 20x
  assert.equal(monthlyX.months[0].geminiPoolConsumedX, 21); // 105% of 20x = 21x
  const aliceMo = monthlyX.months[0].members.find((m) => m.id === 'alice');
  const bobMo = monthlyX.months[0].members.find((m) => m.id === 'bob');
  assert.equal(aliceMo.geminiUsedX, 14); // 70% of 20x = 14x
  assert.equal(bobMo.geminiUsedX, 7);    // 35% of 20x = 7x

  const js = renderDashboardJs();
  assert.ok(js.includes('function resolvePlanPoolScale'));
  assert.ok(js.includes('function fmtPoolX'));
  new vm.Script(js);
});

test('weekly_pool_snapshots: mid-cycle resets under the same cycle_reset_at bank prior segments and accumulate totals without overwriting or double-counting', async (t) => {
  const { recordWeeklyPoolSnapshots } = await import('../packages/server-core/src/weekly-snapshots.mjs');
  const db = createSqliteAdapter(':memory:');
  t.after(() => db.close());

  const { ensureSchemaVersioned } = await import('../packages/server-core/src/schema.mjs');
  await ensureSchemaVersioned(db);

  const resetAt = Date.UTC(2026, 11, 30, 1, 25, 34); // 12/30 09:25 CST
  const start1 = Date.UTC(2026, 11, 23, 1, 25, 34);  // 12/23 09:25 CST
  const start2 = Date.UTC(2026, 11, 28, 18, 43, 53); // 12/29 02:43 CST (mid-cycle reset #1)
  const start3 = Date.UTC(2026, 11, 29, 12, 0, 0);   // 12/29 20:00 CST (mid-cycle reset #2)

  const mkBoard = ({ cycleStartMs, remainingPct, consumedPct, observedAt, alice, bob }) => ({
    summary: {
      quotaMode: 'subscription',
      subscriptionPools: {
        gemini: {
          available: true,
          resetAt,
          cycleStartMs,
          remainingPct,
          consumedPct,
          attributedConsumedPct: consumedPct,
          unattributedPct: 0,
          pendingCoveragePct: 0,
          observedAt,
        },
      },
    },
    masterSubscriptionQuota: { planTier: 'Google AI Ultra', windowVerified: { 'gemini-weekly': true } },
    members: [
      { id: 'alice', name: 'Alice', quotaPct: 50, subscriptionUsage: { gemini: alice } },
      { id: 'bob', name: 'Bob', quotaPct: 50, subscriptionUsage: { gemini: bob } },
    ],
  });

  // Segment 1: Alice 40%, Bob 20% (total 60%, $600, 600M tokens, 3000 steps)
  await recordWeeklyPoolSnapshots(db, mkBoard({
    cycleStartMs: start1,
    remainingPct: 40,
    consumedPct: 60,
    observedAt: start1 + 2 * DAY_MS,
    alice: { memberUsd: 400, memberDisplayUsd: 400, memberTokens: 400_000_000, memberSteps: 2000, memberPoolPct: 40, quotaPct: 50 },
    bob: { memberUsd: 200, memberDisplayUsd: 200, memberTokens: 200_000_000, memberSteps: 1000, memberPoolPct: 20, quotaPct: 50 },
  }), { now: start1 + 2 * DAY_MS });

  // Segment 2 (mid-cycle reset #1): live segment grows across two syncs — must bank seg1 ONCE and never double-count
  await recordWeeklyPoolSnapshots(db, mkBoard({
    cycleStartMs: start2,
    remainingPct: 90,
    consumedPct: 10,
    observedAt: start2 + HOUR_MS,
    alice: { memberUsd: 50, memberDisplayUsd: 50, memberTokens: 50_000_000, memberSteps: 250, memberPoolPct: 5, quotaPct: 50 },
    bob: { memberUsd: 50, memberDisplayUsd: 50, memberTokens: 50_000_000, memberSteps: 250, memberPoolPct: 5, quotaPct: 50 },
  }), { now: start2 + HOUR_MS });

  await recordWeeklyPoolSnapshots(db, mkBoard({
    cycleStartMs: start2,
    remainingPct: 75,
    consumedPct: 25,
    observedAt: start2 + 3 * HOUR_MS,
    alice: { memberUsd: 100, memberDisplayUsd: 100, memberTokens: 100_000_000, memberSteps: 500, memberPoolPct: 10, quotaPct: 50 },
    bob: { memberUsd: 150, memberDisplayUsd: 150, memberTokens: 150_000_000, memberSteps: 750, memberPoolPct: 15, quotaPct: 50 },
  }), { now: start2 + 3 * HOUR_MS });

  let snap = await db.get("SELECT * FROM weekly_pool_snapshots WHERE pool = 'gemini'");
  assert.equal(snap.cycle_start_ms, start1, 'Must keep original earliest cycle_start_ms');
  assert.equal(snap.remaining_pct, 75);
  assert.equal(snap.consumed_pct, 85); // 60 + 25
  assert.equal(snap.total_usd, 850);   // 600 + 250
  assert.equal(snap.total_tokens, 850_000_000);
  assert.equal(snap.total_steps, 4250);

  // Segment 3 (mid-cycle reset #2): banks seg2 and adds seg3 (20%, $200)
  await recordWeeklyPoolSnapshots(db, mkBoard({
    cycleStartMs: start3,
    remainingPct: 80,
    consumedPct: 20,
    observedAt: start3 + 2 * HOUR_MS,
    alice: { memberUsd: 200, memberDisplayUsd: 200, memberTokens: 200_000_000, memberSteps: 1000, memberPoolPct: 20, quotaPct: 50 },
    bob: { memberUsd: 0, memberDisplayUsd: 0, memberTokens: 0, memberSteps: 0, memberPoolPct: 0, quotaPct: 50 },
  }), { now: start3 + 2 * HOUR_MS });

  snap = await db.get("SELECT * FROM weekly_pool_snapshots WHERE pool = 'gemini'");
  assert.equal(snap.cycle_start_ms, start1);
  assert.equal(snap.remaining_pct, 80);
  assert.equal(snap.consumed_pct, 105); // 60 + 25 + 20
  assert.equal(snap.total_usd, 1050);   // 600 + 250 + 200
  assert.equal(snap.total_tokens, 1_050_000_000);
  assert.equal(snap.total_steps, 5250);
  const shares = JSON.parse(snap.member_shares_json);
  assert.equal(shares.find((s) => s.id === 'alice').poolUsedPct, 70); // 40 + 10 + 20
  assert.equal(shares.find((s) => s.id === 'bob').poolUsedPct, 35);   // 20 + 15 + 0
  assert.equal(JSON.parse(snap.segments_json).banked.length, 2);

  // Verify buildAdminQuotaHistory exposes segmentCount = 3 on live & sealed pools,
  // normalizes inverse suggestedQuotas per pool (not 3x inflated), and dashboard JS compiles cleanly
  const { buildAdminQuotaHistory } = await import('../packages/server-core/src/weekly-snapshots.mjs');
  const activeMembers = [
    { id: 'alice', name: 'Alice', active: 1, quota_pct: 50, created_at: start1 - DAY_MS },
    { id: 'bob', name: 'Bob', active: 1, quota_pct: 50, created_at: start1 - DAY_MS },
  ];
  const liveHist = buildAdminQuotaHistory({
    snapshotRows: [snap],
    activeMembers,
    board: mkBoard({
      cycleStartMs: start3,
      remainingPct: 80,
      consumedPct: 20,
      observedAt: start3 + 2 * HOUR_MS,
      alice: { memberUsd: 200, memberDisplayUsd: 200, memberTokens: 200_000_000, memberSteps: 1000, memberPoolPct: 20, quotaPct: 50 },
      bob: { memberUsd: 0, memberDisplayUsd: 0, memberTokens: 0, memberSteps: 0, memberPoolPct: 0, quotaPct: 50 },
    }),
    now: start3 + 2 * HOUR_MS,
  });
  assert.equal(liveHist.periods.current.pools.gemini.segmentCount, 3);
  assert.equal(liveHist.periods.current.pools.gemini.consumedPct, 105);
  assert.equal(liveHist.periods.current.pools.gemini.byMember.alice.poolUsedPct, 70);
  // Normalized per-pool usage: Alice 70/3 = 23.33%, Bob 35/3 = 11.67% -> avg 17.5% -> Alice ~44.2%, Bob ~55.8%
  assert.equal(liveHist.periods.current.pools.gemini.suggestedQuotas.alice, 44.2);
  assert.equal(liveHist.periods.current.pools.gemini.suggestedQuotas.bob, 55.8);

  const sealedHist = buildAdminQuotaHistory({
    snapshotRows: [{ ...snap, sealed_at: resetAt }],
    activeMembers,
    now: resetAt + HOUR_MS,
  });
  assert.equal(sealedHist.periods.previous.pools.gemini.segmentCount, 3);
  assert.equal(sealedHist.periods.previous.pools.gemini.consumedPct, 105);
  assert.equal(sealedHist.periods.previous.pools.gemini.suggestedQuotas.alice, 44.2);
  assert.equal(sealedHist.periods.previous.pools.gemini.suggestedQuotas.bob, 55.8);

  const js = renderDashboardJs();
  assert.ok(js.includes('function resolvePlanPoolScale'));
  assert.ok(js.includes('function fmtPoolX'));
  new vm.Script(js);
});

test('#78: the browser and server normalize multi-round quota drafts on the same basis', () => {
  const js = renderDashboardJs();
  const name = 'applyInverseHistoryToBatchDraft';
  const src = js.match(/^function applyInverseHistoryToBatchDraft\([\s\S]*?^\}/m)[0];
  const draft = {};
  const apply = vm.runInNewContext(src + '\n' + name, {
    computeInverseQuotaAllocation, draftEffectiveScopePin: () => 50, getScopeMeta: () => ({}),
    setBatchNotice: () => {}, setBatchRawVal: (id, value) => { draft[id] = Number(value); },
  });
  const active = [{ id: 'alice' }, { id: 'bob' }];
  const gemini = { available: true, segmentCount: 3, byMember: { alice: { poolUsedPct: 70 }, bob: { poolUsedPct: 35 } } };
  apply({ active, targetScope: 'gemini', histData: { available: true, pools: { gemini } } });
  assert.deepEqual(draft, { alice: 44.2, bob: 55.8 });
  const format = vm.runInNewContext(js.match(/^function resolvePlanPoolScale\([\s\S]*?^}/m)[0] +
    '\n' + js.match(/^function fmtPoolX\([\s\S]*?^}/m)[0] + '\n({ resolvePlanPoolScale, fmtPoolX })');
  assert.equal(format.fmtPoolX(200, format.resolvePlanPoolScale('Google AI Ultra')), '40x');
  assert.equal(format.fmtPoolX(20, format.resolvePlanPoolScale('Google AI Pro')), '1x');
  assert.equal(format.resolvePlanPoolScale('Unknown'), null);
});

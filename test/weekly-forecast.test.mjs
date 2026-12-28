import assert from 'node:assert/strict';
import test from 'node:test';
import { computeSubscriptionQuotaAllocation } from '../packages/server-core/src/stats/quota-reconcile.mjs';
import { weeklyForecast } from '../packages/server-core/src/stats/weekly-forecast.mjs';
import { day, hour, issueBoard } from './fixtures/issue-board.mjs';

const now = Date.UTC(2026, 11, 28, 12, 30);
const membersRaw = [{ id: 'A' }, { id: 'B' }];
const device = (id, through_at = now) => ({ member_id: id, device_id: id, through_at, last_seen_at: now });
const bucket = (model, millions, at = now - 12 * hour) => ({
  member_id: 'A', device_id: 'A', model, steps: 10, input_tokens: millions * 1e6,
  bucket_hour_ms: Math.floor(at / hour) * hour, updated_at: at,
});
function allocate({ quota, ...rest } = {}) {
  return computeSubscriptionQuotaAllocation({
    now, membersRaw, devices: [device('A'), device('B')],
    masterSubscriptionQuota: {
      configured: true, observedAt: now, source: 'agy-usage',
      gemini: { weeklyPct: 60, weeklyResetAt: now + 5 * day },
      thirdParty: { weeklyPct: 80, weeklyResetAt: now + 3 * day },
      ...quota,
    },
    buckets: [bucket('Gemini 4 Carbon', 10), bucket('Claude Opus 5.5', 5)],
    ...rest,
  });
}

test('#63: independent weekly forecasts keep reference cost, quota weight and raw tokens distinct', () => {
  const { pools, byMemberId } = allocate();
  const g = pools.gemini.forecast;
  assert.equal(g.startAt, now - 2 * day);
  assert.equal(g.observedAt, now);
  assert.equal(g.dailyPct, 20);
  assert.equal(g.exhaustionAt, now + 3 * day);
  assert.equal(g.aheadMs, 2 * day);
  assert.equal(g.coveragePct, 100);
  assert.deepEqual(g.capacity, { referenceUsdPerPct: 1, weightedUsdPerPct: 3,
    referenceUsd: 100, weightedUsd: 300, tokens: 25_000_000 });
  assert.equal(pools.thirdParty.forecast.dailyPct, 5);
  assert.equal(pools.thirdParty.forecast.projectedPct, 35);
  assert.equal(pools.thirdParty.forecast.exhaustionAt, null);
  assert.equal(pools.thirdParty.forecast.capacity.weightedUsd, 100);
  assert.equal(byMemberId.get('A').gemini.memberPoolPct, 40);
  assert.deepEqual(byMemberId.get('A').gemini.budget, { remainingPct: 10, dailyPct: 2, dailyWeightedUsd: 6 });
});

test('#63: no capacity from stale, unverified, recently reset or incomplete samples', () => {
  for (const [opts, reason] of [
    [{ quota: { windowStale: { 'gemini-weekly': true } } }, 'stale-quota'],
    [{ quota: { windowVerified: { 'gemini-weekly': false } } }, 'unverified-quota'],
    [{ quota: { observedAt: now - 3 * hour } }, 'stale-quota'],
    [{ quota: { gemini: { weeklyPct: 99, weeklyResetAt: now + day } } }, 'small-sample'],
    [{ quota: { gemini: { weeklyPct: 65, weeklyResetAt: now + 7 * day - hour } } }, 'small-sample'],
    [{ quota: { gemini: { weeklyPct: 68 } } }, 'unknown-reset'],
    [{ devices: [device('A'), device('B', now - hour)] }, 'coverage'],
    [{ buckets: [] }, 'no-matching-usage'],
    [{ quota: { planTier: 'Google AI Ultra' }, buckets: [bucket('Gemini 4 Neon', 0.1)] }, 'low-report-rate'],
  ]) {
    const { pools, byMemberId } = allocate(opts);
    assert.equal(pools.gemini.forecast.capacity, null, reason);
    assert.equal(pools.gemini.forecast.reason, reason);
    assert.equal(byMemberId.get('A').gemini.budget, null);
    if (['stale-quota','unverified-quota','unknown-reset','small-sample'].includes(reason)) {
      assert.equal(pools.gemini.forecast.dailyPct, null, reason);
      assert.equal(pools.gemini.forecast.exhaustionAt, null, reason);
    }
  }
});

test('#63: uncovered consumption is excluded from the cost denominator but still consumes the weekly pool', () => {
  const drop = { id: 'unattr:gemini:' + (now - 7 * hour) + ':' + (now - 6 * hour),
    pool: 'gemini', mode: 'unattributed', detected_at: now - 6 * hour, remaining_pct: 64, drop_pct: 8 };
  const { pools, byMemberId } = allocate({ dropSnapshots: [drop] });
  assert.equal(pools.gemini.unattributedPct, 8);
  assert.equal(pools.gemini.forecast.coveragePct, 80);
  assert.equal(pools.gemini.forecast.capacity.referenceUsd, 125);
  assert.equal(pools.gemini.forecast.capacity.weightedUsd, 375);
  assert.equal(pools.gemini.forecast.capacity.tokens, 31_250_000);
  assert.equal(pools.gemini.forecast.dailyPct, 20);
  assert.equal(byMemberId.get('A').gemini.budget, null);
});

test('#63: a mid-cycle floor starts a new sample without changing the reset deadline', () => {
  const start = now - day;
  const { pools } = allocate({
    changes: [{ pool: 'gemini-weekly', cycle_floor_at: start, remaining_pct: 60, reset_at: now + 5 * day, observed_at: now }],
    buckets: [bucket('Gemini 4 Neon', 250, start - hour), bucket('Gemini 4 Carbon', 10)],
  });
  assert.equal(pools.gemini.forecast.startAt, start);
  assert.equal(pools.gemini.forecast.dailyPct, 40);
  assert.equal(pools.gemini.forecast.exhaustionAt, now + 1.5 * day);
  assert.equal(pools.gemini.forecast.capacity.referenceUsd, 100);
});

test('#63: display rounding and absent previous timestamps cannot turn an uncertain sample into capacity', () => {
  const sample = {
    now, info: { pool: 'gemini-weekly', resetAt: now + day, cycleFloorAt: null, previousAt: null },
    totals: { usd: 90, displayUsd: 30, tokens: 30e6 }, quota: { observedAt: now },
    meta: { consumed: 99.8, attributedConsumedPct: 79.8, unattributedPct: 20 },
  };
  const low = weeklyForecast(sample);
  assert.equal(low.reason, 'low-coverage');
  assert.ok(low.coveragePct < 80);
  assert.equal(low.capacity, null);
  const rebound = weeklyForecast({ ...sample, info: { ...sample.info, dropPct: -5 } });
  assert.equal(rebound.reason, 'rebound');
  assert.equal(rebound.dailyPct, null);
});

test('#63: same-hour usage after the reading and an unmarked rebound must not inflate implied capacity', () => {
  const delayed = allocate({ quota: { observedAt: now - 25 * 60_000 }, buckets: [bucket('Gemini 4 Neon', 10, now)] });
  assert.equal(delayed.pools.gemini.forecast.capacity, null);
  const rebound = allocate({ changes: [{ pool: 'gemini-weekly', previous_pct: 50, remaining_pct: 60,
    reset_at: now + 5 * day, observed_at: now, previous_at: now - day }] });
  assert.equal(rebound.pools.gemini.forecast.capacity, null);
  assert.equal(rebound.pools.gemini.forecast.exhaustionAt, null);
});

test('#63: hourly filters never substitute daily chart totals for weekly consumption', async t => {
  const { api, sync, add, now } = issueBoard(t);
  const member = await add('Member');
  await sync(member, { buckets: [
    { hourMs: now() - day, model: 'Gemini 4 Carbon', source: 'cli', steps: 120, inputTokens: 10_000_000 },
    { hourMs: now() - 3 * day, model: 'Gemini 4 Neon', source: 'cli', steps: 20, inputTokens: 20_000_000 },
  ] });
  await api('admin/master-quota', { method: 'POST', body: {
    observedAt: now(), source: 'agy-usage', emailHash: 'a'.repeat(64), geminiWeeklyPct: 60, geminiWeeklyResetAt: now() + 5 * day,
  } });
  const today = await api('board?period=today');
  const month = await api('board?period=30d');
  assert.equal(today.summary.totalSteps, 0);
  assert.equal(month.summary.totalSteps, 140);
  assert.deepEqual(today.summary.subscriptionPools.gemini.forecast, month.summary.subscriptionPools.gemini.forecast);
  assert.equal(today.summary.subscriptionPools.gemini.forecast.capacity.referenceUsd, 100);
});

test('#63: the collapsed forecast and expanded breakdown distinguish early exhaustion and usage through reset', async () => {
  const { renderDashboardJs } = await import('../packages/server-core/src/ui.mjs');
  const { runInNewContext } = await import('node:vm');
  const js = renderDashboardJs();
  const src = ['fmtBoardTime', 'fmtResetCountdown', 'weeklyForecastView'].map(name =>
    js.match(new RegExp('^function ' + name + '\\([\\s\\S]*?^\\}', 'm'))?.[0]).join('\n');
  const { pools } = allocate();
  for (const lang of ['zh', 'en']) {
    const view = runInNewContext(src + '\nweeklyForecastView', {
      lang, boardTzOffsetMin: 480, esc: String, fmtTok: String, fmtUsd: n => '$' + n,
    });
    const result = view(pools, now);
    assert.match(result.summary, /Gemini.*3d/);
    assert.match(result.summary, /Claude.*35%/);
    assert.match(result.body, /\$100/);
    assert.match(result.body, /\$300/);
    assert.match(result.body, /25000000/);
    assert.match(result.body, /12\/26 20:30/);
    const pending = view(allocate({ devices: [device('A')] }).pools, now);
    assert.doesNotMatch(pending.body, /\$[\d.]+/);
    assert.match(pending.body, lang === 'zh' ? /等待设备/ : /Awaiting/);
    assert.doesNotMatch(pending.body, /NaN|Infinity|undefined/);
  }
});

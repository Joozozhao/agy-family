import assert from 'node:assert/strict';
import test from 'node:test';
import { computeCycleInfo, getPeriodWindow } from '../packages/server-core/src/stats/caps-lock.mjs';
import { issueBoard, day, hour } from './fixtures/issue-board.mjs';

test('#78: the configured monthly day clamps separately in leap, short and long months', async t => {
  for (const [year, days] of [[2027, 28], [2028, 29]]) {
    for (const tz of [480, 0, -420]) {
      const opts = { cycleResetDay: 31, timezoneOffsetMin: tz };
      const start = Date.UTC(year, 1, days) - tz * 60_000;
      const previous = computeCycleInfo({ ...opts, now: start - 1 });
      assert.equal(previous.cycleStartMs, Date.UTC(year, 0, 31) - tz * 60_000);
      assert.equal(previous.nextResetMs, start);
      assert.equal(previous.nextResetLabel, '2/' + days);
      const next = computeCycleInfo({ ...opts, now: start });
      assert.equal(next.cycleStartMs, start);
      assert.equal(next.nextResetMs, Date.UTC(year, 2, 31) - tz * 60_000);
      assert.equal(getPeriodWindow('cycle', { ...opts, now: start }).startMs, start);
    }
  }
  const { api, configure } = issueBoard(t);
  for (const cycleResetDay of [0, 32, 7.5, 'oops', true]) {
    await api('admin/settings', { method: 'PATCH', body: { cycleResetDay }, status: 400 });
  }
  assert.equal((await configure({ cycleResetDay: 31 })).settings.cycleResetDay, 31);
});

const plan = { billingEnabled: true, monthlyPlanCost: 600, monthlyPlanCurrency: 'CNY', cycleResetDay: 19, timezoneOffsetMin: 480 };
const bucket = (at, inputTokens, source = 'cli', model = 'Gemini 4 Neon') =>
  ({ hourMs: Math.floor(at / hour) * hour, model, source, steps: 1, inputTokens });
const cents = bill => bill.members.reduce((sum, row) => sum + row.amountMinor, 0);

test('#75: the optional six-person estimate ignores every analysis filter, while the old estimate still follows it', async t => {
  const { api, configure, sync, add, now } = issueBoard(t);
  await configure({ ...plan, billingEnabled: false });
  const before = await api('board');
  assert.ok(!before.billing);
  await api('admin/settings', { method: 'PATCH', body: { billingEnabled: 'false' }, status: 400 });
  assert.equal((await configure(plan)).settings.billingEnabled, true);
  for (let i = 1; i <= 6; i++) {
    const member = await add('M' + i);
    await sync(member, { buckets: [bucket(now(), i === 6 ? 2_000_000 : 1_000_000, i === 6 ? 'desktop' : 'cli')] });
  }
  const reference = (await api('board?period=30d')).billing;
  assert.equal(reference.startMs, Date.UTC(2026, 11, 18, 16));
  assert.equal(reference.endMs, Date.UTC(2027, 0, 18, 16));
  assert.equal(reference.totalMinor, 60000);
  assert.equal(reference.currency, 'CNY');
  assert.equal(reference.members.find(m => m.name === 'M6').amountMinor, 17143);
  assert.equal(cents(reference), 60000);
  for (const query of ['period=30d&source=cli', 'period=today', 'period=cycle&source=desktop',
    'period=custom&from=2026-11-01&to=2026-11-01&source=t3code']) {
    const board = await api('board?' + query);
    assert.deepEqual(board.billing, reference);
    if (query.endsWith('=cli')) assert.equal(board.members.find(m => m.name === 'M6').estPlanSplit, 0);
  }
  assert.doesNotMatch(JSON.stringify(reference), /device-first|email|token|last_seen|quota_checkpoints/i);
});

test('#75: tiny weights, equal remainders and zero usage respect minor units and a stable ID tie-break', async t => {
  const { api, configure, sync, add, now } = issueBoard(t);
  await configure({ ...plan, monthlyPlanCost: 100 });
  const members = [await add('C'), await add('B'), await add('A')];
  const empty = (await api('board')).billing;
  assert.equal(empty.hasUsage, false);
  assert.equal(cents(empty), 0);
  assert.equal(empty.pendingMembers, 3);
  for (const m of members) await sync(m, { buckets: [bucket(now(), 1)] });
  const bill = (await api('board')).billing;
  assert.equal(bill.hasUsage, true);
  assert.ok(bill.members.every(m => m.weightUsd > 0 && m.weightUsd < 0.0001));
  const sorted = [...bill.members].sort((a, b) => a.id < b.id ? -1 : 1);
  assert.deepEqual(sorted.map(m => m.amountMinor), [3334, 3333, 3333]);
  assert.deepEqual(sorted.map(m => m.sharePct), [33.34, 33.33, 33.33]);
  assert.equal(bill.pendingMembers, 0);
  await configure({ monthlyPlanCurrency: 'JPY' });
  const yen = (await api('board')).billing;
  assert.equal(yen.minorDigits, 0);
  assert.equal(cents(yen), 100);
  assert.equal(yen.members.find(m => m.id === sorted[0].id).amountMinor, 34);
});

test('#75: a live device without usage coverage is pending, and prices ignore quota multipliers', async t => {
  const { api, configure, sync, add, now } = issueBoard(t);
  await configure({ ...plan, customPricing: {
    'Gemini 4 Neon': { input: 1, output: 2 }, 'Claude Opus 5.5': { input: 2, output: 3 },
  }, quotaMultipliers: { 'Gemini 4 Neon': 5 } });
  const a = await add('A');
  const b = await add('B');
  await sync(a, { buckets: [bucket(now(), 1_000_000, 'cli')] });
  await sync(a, { deviceId: 'uncovered-pc', usageThroughAt: null, incompleteSync: true });
  await sync(b, { buckets: [bucket(now(), 1_000_000, 'desktop', 'Claude Opus 5.5')] });
  const board = await api('board');
  assert.equal(board.members.find(m => m.name === 'A').online, true);
  const first = board.billing.members.find(m => m.name === 'A');
  assert.equal(first.pendingDevices, 1);
  assert.equal(first.amountMinor, 20000);
  assert.equal(board.billing.pendingMembers, 1);
  await sync(a, { deviceId: 'uncovered-pc', buckets: [bucket(now() - day, 1_000_000, 'cli')] });
  const fresh = (await api('board')).billing;
  assert.equal(fresh.pendingMembers, 0);
  assert.equal(fresh.members.find(m => m.name === 'A').amountMinor, 30000);
});

async function endedPeriod(t) {
  const fixture = issueBoard(t);
  const { api, configure, add, sync, now, advance } = fixture;
  await configure({ ...plan, cycleResetDay: 29 });
  const a = await add('=Alice');
  const b = await add('Bob');
  const at = now();
  await sync(a, { buckets: [bucket(at, 1_000_000)] });
  await sync(b, { buckets: [bucket(at, 1_000_000, 'desktop')] });
  const open = (await api('board')).billing;
  advance(open.endMs - at);
  const confirm = (preview, status) => api('admin/billing/confirm', { method: 'POST',
    body: { startMs: preview.statement.startMs, revision: preview.revision, totalMinor: 42 }, status });
  return { ...fixture, a, b, at, open, confirm };
}

test('#75: event-time rollover, late uploads, stale previews and concurrent confirmation', async t => {
  const { api, db, a, b, sync, at, open, now, advance, confirm } = await endedPeriod(t);
  assert.equal((await api('board')).billing.hasUsage, false);
  const before = await api('admin/billing');
  assert.equal(before.status, 'pending');
  assert.equal(before.statement.startMs, open.startMs);
  assert.equal(before.statement.endMs, now());
  assert.equal(before.statement.pendingMembers, 2);
  assert.equal(before.statement.members.find(m => m.name === 'Bob').amountMinor, 30000);
  advance(hour);
  await sync(b, { buckets: [bucket(at, 3_000_000, 'desktop'), bucket(open.endMs, 2_000_000)] });
  await confirm(before, 409);
  const preview = await api('admin/billing');
  assert.equal(preview.statement.members.find(m => m.name === 'Bob').amountMinor, 45000);
  assert.equal(preview.statement.pendingMembers, 1);
  assert.equal((await api('board')).billing.members.find(m => m.name === 'Bob').amountMinor, 60000);
  const [first, second] = await Promise.all([confirm(preview), confirm(preview)]);
  assert.equal(first.status, 'confirmed');
  assert.equal(first.confirmedAt, now());
  assert.equal(first.needsReview, false);
  assert.deepEqual(first.statement, preview.statement);
  assert.deepEqual(first.statement, second.statement);
  assert.equal((await db.get('SELECT count(*) AS n FROM billing_statements')).n, 1);
  const saved = await db.get('SELECT * FROM billing_statements');
  assert.doesNotMatch(JSON.stringify(saved), /device-first|email|token|conversation|prompt/i);
  advance(day);
  await sync(a, { buckets: [bucket(at, 5_000_000)] });
  const late = await api('admin/billing');
  assert.deepEqual(late.statement, first.statement);
  assert.equal(late.needsReview, true);
  assert.equal(late.periods.find(p => p.startMs === open.startMs).needsReview, true);
  assert.deepEqual((await confirm(preview)).statement, first.statement);
  assert.equal((await api('board')).billing.members.find(m => m.id === a.member.id).amountMinor, 0);
  assert.deepEqual(await db.get('SELECT * FROM billing_statements'), saved);
});

test('#75: only admins can close eligible periods, and frozen exports survive repricing, deletion and disabling', async t => {
  const { api, a, open, configure, confirm, advance } = await endedPeriod(t);
  const path = 'admin/billing?startMs=' + open.startMs;
  const csv = 'admin/billing/export.csv?startMs=' + open.startMs;
  for (const endpoint of [path, csv, 'admin/billing/confirm']) {
    const res = await api(endpoint, { raw: true, token: a.token, method: endpoint.endsWith('confirm') ? 'POST' : 'GET' });
    assert.ok([401, 403].includes(res.status));
  }
  assert.equal((await api(csv, { raw: true })).status, 404);
  await api('admin/billing/confirm', { method: 'POST', body: { startMs: open.endMs }, status: 400 });
  const preview = await api(path);
  await confirm({ ...preview, revision: 'forged' }, 409);
  const frozen = await confirm(preview);
  const readCsv = async () => {
    const result = await api(csv, { raw: true });
    assert.equal(result.status, 200);
    assert.match(result.headers.get('content-type'), /^text\/csv/);
    assert.equal(result.headers.get('access-control-allow-origin'), null);
    return result.text();
  };
  const original = await readCsv();
  assert.match(original, /'=Alice/);
  assert.match(original, /300\.00/);
  assert.match(original, /CNY/);
  advance(10 * day);
  await configure({ monthlyPlanCost: 1000, monthlyPlanCurrency: 'JPY', customPricing: { 'Gemini 4 Neon': { input: 500, output: 500 } } });
  assert.equal((await api(path)).needsReview, false);
  await api('admin/members/' + a.member.id, { method: 'DELETE' });
  await configure({ billingEnabled: false });
  const later = await api(path);
  assert.deepEqual(later.statement, frozen.statement);
  assert.equal(later.confirmedAt, frozen.confirmedAt);
  assert.equal(await readCsv(), original);
});

test('#75: empty, active and overlapping periods cannot be billed twice after a day change', async t => {
  const { api, configure, confirm, open, advance, sync, a, now } = await endedPeriod(t);
  await confirm(await api('admin/billing'));
  await configure({ cycleResetDay: 28 });
  const changed = await api('admin/billing');
  assert.ok(changed.periods.every(p => p.status === 'confirmed' || p.endMs <= open.startMs || p.startMs >= open.endMs));
  await api('admin/billing/confirm', { method: 'POST', body: { startMs: open.startMs - day }, status: 400 });
  await configure({ cycleResetDay: 29 });
  advance(32 * day);
  const empty = await api('admin/billing');
  assert.equal(empty.statement.hasUsage, false);
  await confirm(empty, 409);
  await sync(a, { buckets: [bucket(now() - 7 * day, 100_000)] });
  const withData = await api('admin/billing');
  await confirm(withData);
  assert.equal((await api('admin/billing')).periods.filter(p => p.status === 'confirmed').length, 2);
});

test('#75: dashboard and admin show exclusive dates, exact amounts, pending coverage and a safe frozen view', async () => {
  const { renderDashboardJs, renderDashboardHtml } = await import('../packages/server-core/src/ui.mjs');
  const { runInNewContext } = await import('node:vm');
  const html = renderDashboardHtml();
  for (const id of ['billingEstimate', 'pane-billing', 'billingEnabled', 'billingPeriod', 'billingConfirm', 'billingExport']) {
    assert.ok(html.includes('id="' + id + '"'), id);
  }
  const js = renderDashboardJs();
  const src = ['billingDate', 'billingRange', 'billingMoney', 'billingBreakdown'].map(name =>
    js.match(new RegExp('^function ' + name + '\\([\\s\\S]*?^\\}', 'm'))?.[0]).join('\n');
  const bill = { startMs: Date.UTC(2026, 11, 18, 16), endMs: Date.UTC(2027, 0, 18, 16),
    timezoneOffsetMin: 480, totalMinor: 60000, minorDigits: 2, currency: 'CNY', hasUsage: true, pendingMembers: 1,
    members: [{ name: '<img src="x">', sharePct: 28.571428, amountMinor: 17143, devices: 2, pendingDevices: 1, weightUsd: 1 }] };
  for (const lang of ['zh', 'en']) {
    const ui = runInNewContext(src + '\n({billingBreakdown, billingRange})', {
      lang, esc: value => String(value).replaceAll('<', '&lt;'), fmtMoney: n => '¥' + n.toFixed(2), fmtBoardTime: String,
    });
    assert.match(ui.billingRange(bill), /2026-12-19.*2027-01-19.*(不含|exclusive)/);
    const rows = ui.billingBreakdown(bill);
    assert.match(rows, /¥171\.43/);
    assert.match(rows, /28\.57%/);
    assert.match(rows, /待同步|pending/i);
    assert.doesNotMatch(rows, /<img/);
    assert.match(ui.billingBreakdown({ ...bill, hasUsage: false }), /暂无用量，未分摊|No usage/i);
  }
});

test('#75: a fresh through-time stays reported for a sync interval, but prior-period data never counts as current coverage', async t => {
  const { api, configure, sync, add, advance, now } = issueBoard(t);
  await configure({ ...plan, syncIntervalSeconds: 180 });
  const a = await add('Alice');
  await sync(a, { buckets: [bucket(now(), 1_000_000)] });
  const pending = async () => (await api('board')).billing.pendingMembers;
  advance(1);
  assert.equal(await pending(), 0);
  advance(180_000);
  assert.equal(await pending(), 1);
  const { billing } = await api('board');
  advance(billing.endMs - now() - 10_000);
  await sync(a);
  assert.equal(await pending(), 0);
  advance(10_000);
  assert.equal(await pending(), 1);
  assert.equal((await api('admin/billing')).statement.pendingMembers, 1);
});

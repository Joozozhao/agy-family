import test from 'node:test';
import assert from 'node:assert/strict';
import { issueBoard } from './fixtures/issue-board.mjs';

test('#68: diagnostics distinguish a scan, its upload, a previous policy receipt and a real pre-invocation check', async t => {
  const { sync, add, api, now, advance } = issueBoard(t);
  const member = await add('Alice');
  const at = now();
  const diagnostics = {
    trigger: 'stop', preInvocationAt: at - 60_000, policyReceivedAt: at - 120_000,
    path: '/private/not-for-the-board', secret: 'never-on-the-board', uploadedAt: at + 999, quotaAt: at,
  };
  advance(15_000);
  await sync(member, { syncedAt: at, usageThroughAt: at, diagnostics });
  const expected = { trigger: 'stop', collectedAt: at, uploadedAt: now(), preInvocationAt: at - 60_000,
    policyReceivedAt: at - 120_000, quotaAt: null };
  advance(45_000);
  await sync(member, { incompleteSync: true, usageThroughAt: undefined, diagnostics: { trigger: 'manual' } });
  const dev = (await api('admin/overview')).members[0].devices[0];
  assert.equal(dev.lastSeenAt, now());
  assert.equal(dev.usageThroughAt, at);
  assert.deepEqual(dev.diagnostics, expected);
  const detail = await api('board/member/' + member.member.id);
  assert.deepEqual(detail.devices[0].diagnostics, expected);
  assert.equal(JSON.stringify(detail).includes('never-on-the-board'), false);
  assert.equal(JSON.stringify(detail).includes('/private'), false);
  await sync(member, { deviceId: 'legacy' });
  const old = (await api('admin/overview')).members[0].devices.find(d => d.deviceId === 'legacy');
  assert.equal(old.diagnostics.trigger, null);
  assert.equal(old.diagnostics.preInvocationAt, null);
  assert.equal(old.diagnostics.policyReceivedAt, null);
});

test('#68: delayed, unrecognized or future signals cannot replace confirmed device activity', async t => {
  const { sync, add, api, now, advance } = issueBoard(t);
  const member = await add('Owner', { role: 'manager' });
  const first = now();
  await sync(member, {
    diagnostics: { trigger: 'watch', preInvocationAt: first - 5, policyReceivedAt: first - 10 },
    subscriptionQuota: { observedAt: first - 20, geminiWeeklyPct: 85 },
  });
  advance(40_000);
  await sync(member, { syncedAt: first - 100, usageThroughAt: first - 100, diagnostics: { trigger: 'manual' } });
  const read = async () => (await api('admin/overview')).members[0].devices[0].diagnostics;
  assert.deepEqual(await read(), { trigger: 'watch', preInvocationAt: first - 5, policyReceivedAt: first - 10,
    collectedAt: first, uploadedAt: first, quotaAt: first - 20 });
  await sync(member, { diagnostics: { trigger: '../private.txt', preInvocationAt: now() + 1, policyReceivedAt: 'private' } });
  assert.deepEqual(await read(), { trigger: null, preInvocationAt: first - 5, policyReceivedAt: first - 10,
    collectedAt: now(), uploadedAt: now(), quotaAt: first - 20 });
});

test('#68: the dashboard labels historical checks, never infers policy receipt from online presence', async () => {
  const { renderDashboardJs } = await import('../packages/server-core/src/ui.mjs');
  const { runInNewContext } = await import('node:vm');
  const js = renderDashboardJs();
  const src = ['fmtBoardTime', 'renderDeviceActivity'].map(name =>
    js.match(new RegExp('^function ' + name + '\\([\\s\\S]*?^\\}', 'm'))?.[0]).join('\n');
  for (const lang of ['zh', 'en']) {
    const render = runInNewContext(src + '\nrenderDeviceActivity', { lang, boardTzOffsetMin: 480, esc: String });
    const html = render({ lastSeenAt: Date.now(), online: true });
    assert.match(html, lang === 'zh' ? /请求前检查.*未知/ : /Pre-invocation check.*Unknown/);
    const known = render({ diagnostics: { trigger: 'stop', collectedAt: Date.UTC(2026, 11, 28, 2, 30) } });
    assert.match(known, /Stop/);
    assert.match(known, /12\/28 10:30/);
  }
});

test('#68: manual values and missing timestamps do not create new verified reading times', async t => {
  const { sync, add, api, now, advance } = issueBoard(t);
  const owner = await add('Owner', { role: 'manager' });
  const read = async () => (await api('admin/overview')).members[0].devices[0].diagnostics.quotaAt;
  for (const fields of [{}, { observedAt: -1 }, { observedAt: now(), source: 'manual' }]) {
    advance(60_000);
    await sync(owner, { subscriptionQuota: { geminiWeeklyPct: 85, ...fields } });
    assert.equal(await read(), null);
  }
  const observedAt = now() - 10_000;
  await sync(owner, { subscriptionQuota: { source: 'agy-usage', observedAt, geminiWeeklyPct: 82 } });
  assert.equal(await read(), observedAt);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { doesLockApplyToModel, handlePreInvocation } from '../packages/cli/src/hook.mjs';
import { writeLockStateFromSyncResult } from '../packages/cli/src/client-state.mjs';
import { evaluateMemberLockState } from '../packages/server-core/src/stats.mjs';
import { hour, issueBoard } from './fixtures/issue-board.mjs';

async function setup(t, { balances = true } = {}) {
  const app = issueBoard(t);
  const { api, add, now } = app;
  const alice = await add('Alice', { quotaPct: 50 });
  await add('Bob', { quotaPct: 50 });
  const patch = (body, status = 200) => api('admin/members/' + alice.member.id, { method: 'PATCH', body, status });
  const status = () => api('member/status', { token: alice.token });
  const gemini = now() + hour;
  const thirdParty = now() + 3 * hour;
  if (balances) await api('admin/master-quota', { method: 'POST', body: {
    observedAt: now(), geminiWeeklyPct: 85, geminiWeeklyResetAt: gemini,
    thirdPartyWeeklyPct: 53, thirdPartyWeeklyResetAt: thirdParty,
  } });
  return { ...app, alice, patch, status, gemini, thirdParty };
}

test('#67: both devices receive only the selected pool until its own weekly reset, then resume automatic policy', async t => {
  const { patch, status, now, advance, api, sync, alice, thirdParty } = await setup(t);
  const saved = await patch({ lockMode: 'locked', lockPool: 'thirdParty', lockUntilReset: true, lockReason: '本轮暂停' });
  assert.equal(saved.lockUntil, thirdParty);
  for (const deviceId of ['first-device', 'second-device']) {
    const { member } = await sync(alice, { deviceId });
    assert.equal(member.lock.source, 'manual');
    assert.deepEqual(member.lock.lockedPools, ['thirdParty']);
    assert.equal(member.lock.until, thirdParty);
    assert.equal(member.lock.reason, '本轮暂停');
    assert.equal(doesLockApplyToModel(member.lock, 'Gemini 4 Neon', now()), false);
    assert.equal(doesLockApplyToModel(member.lock, 'Claude Opus 5.5', now()), true);
    assert.equal(doesLockApplyToModel(member.lock, 'auto', now()), true);
    assert.equal(doesLockApplyToModel(member.lock, 'Claude Opus 5.5', thirdParty), false);
  }
  advance(2 * hour);
  assert.deepEqual((await status()).lock.lockedPools, ['thirdParty']);
  const detail = await api('board/member/' + alice.member.id);
  assert.deepEqual(detail.lock.lockedPools, ['thirdParty']);
  assert.equal((await api('board')).members.find(m => m.id === alice.member.id).lock.until, thirdParty);
  const admin = (await api('admin/overview')).members.find(m => m.id === alice.member.id);
  assert.equal(admin.lock_pool, 'thirdParty');
  assert.equal(admin.quota_pct, 50);
  advance(hour);
  assert.equal((await status()).lock.mode, 'auto');
  assert.equal((await status()).lock.locked, false);
});

test('#67: unavailable or changed reset times never become a permanent lock; expired pauses stay expired on edit', async t => {
  const { patch, status, advance, gemini, now } = await setup(t);
  const pause = { lockMode: 'locked', lockPool: 'gemini', lockUntilReset: true };
  await patch({ lockPool: 'gemini' }, 400);
  await patch({ lockMode: 'locked', lockPool: 'gemini', expectedResetAt: gemini }, 400);
  await patch({ ...pause, lockPool: 'anything' }, 400);
  await patch({ ...pause, lockUntil: gemini }, 400);
  await patch({ ...pause, lockPool: 'all' }, 400);
  await patch({ ...pause, expectedResetAt: gemini + 1000 }, 409);
  assert.equal((await status()).lock.locked, false);
  await patch({ ...pause, expectedResetAt: gemini });
  await patch({ lockPool: 'thirdParty' }, 400);
  assert.deepEqual((await status()).lock.lockedPools, ['gemini']);
  assert.equal((await patch({ name: 'New name' })).lockUntil, gemini);
  advance(gemini - now());
  await patch({ name: 'Renamed again' });
  assert.equal((await status()).lock.mode, 'auto');
  const noReset = await setup(t, { balances: false });
  await noReset.patch(pause, 400);
  assert.equal((await noReset.status()).lock.locked, false);
  await noReset.patch({ ...pause, lockUntilReset: false });
  assert.deepEqual((await noReset.status()).lock.lockedPools, ['gemini']);
  assert.equal((await noReset.status()).lock.until, null);
  await noReset.patch({ lockMode: 'auto' });
  assert.equal((await noReset.status()).lock.locked, false);
  await noReset.patch({ lockMode: 'locked' });
  assert.equal((await noReset.status()).lock.lockedPools, undefined);
});

test('#67: a scope change must not silently turn a timed pause into a permanent one', async () => {
  const { renderDashboardJs } = await import('../packages/server-core/src/ui.mjs');
  const { runInNewContext } = await import('node:vm');
  const js = renderDashboardJs();
  const src = js.match(/^function manualExpiryChoices\([\s\S]*?^\}/m)?.[0];
  assert.ok(src);
  const choices = runInNewContext(src + '\nmanualExpiryChoices', { lang: 'zh', fmtBoardTime: String });
  const keys = (...args) => Array.from(choices(...args), item => item[0]);
  assert.deepEqual(keys('manual', false, 0), ['manual']);
  assert.deepEqual(keys('manual', true, 0), ['manual', 'reset']);
  assert.deepEqual(keys('reset', false, 0), ['', 'manual']);
  assert.deepEqual(keys('keep', true, 0), ['', 'manual', 'reset']);
  assert.deepEqual(keys('keep', true, 125), ['keep', 'manual', 'reset']);
});

test('#67: a manual pool pause cannot exempt a member from an independent automatic restriction', () => {
  const now = Date.UTC(2026, 11, 28, 12);
  const input = {
    now, quotaMode: 'subscription', quotaPct: 50,
    settings: { overQuotaAction: 'auto-lock' },
    member: { role: 'member', lock_mode: 'locked', lock_pool: 'thirdParty', lock_until: now + hour },
    subscriptionUsage: {
      gemini: { status: 'over', quotaPct: 50, available: true, resetAt: now + 2 * hour },
      thirdParty: { status: 'ok', quotaPct: 50, available: true, resetAt: now + hour },
    },
  };
  const both = evaluateMemberLockState(input);
  assert.equal(doesLockApplyToModel(both, 'Gemini 4 Neon', now), true);
  assert.equal(doesLockApplyToModel(both, 'Claude Opus 5.5', now), true);
  assert.equal(doesLockApplyToModel(both, 'Gemini 4 Neon', now + hour), true);
  assert.equal(doesLockApplyToModel(both, 'Claude Opus 5.5', now + hour), false);
  const after = evaluateMemberLockState({ ...input, now: now + hour });
  assert.equal(after.source, 'auto-quota');
  assert.deepEqual(after.lockedPools, ['gemini']);
});

test('#67: a Claude-only manual pause excludes allowed Gemini from both alert thresholds and totals', async t => {
  const { api, patch, sync, alice, now, advance } = await setup(t);
  await patch({ lockMode: 'locked', lockPool: 'thirdParty', lockReason: '休息一下' });
  advance(4 * 60_000);
  const bucket = (model, steps) => ({ hourMs: Math.floor(now() / hour) * hour, source: 'cli', model, steps, inputTokens: steps * 10000 });
  const alerts = async () => (await api('admin/overview')).integrityEvents.filter(e => e.kind === 'lock.bypassed');
  await sync(alice, { buckets: [bucket('Gemini 4 Neon', 50)] });
  assert.equal((await alerts()).length, 0);
  advance(4 * 60_000);
  await sync(alice, { buckets: [bucket('Gemini 4 Neon', 100), bucket('Claude Opus 5.5', 6)] });
  const [alert] = await alerts();
  assert.match(alert.summary, /Claude.*\+6 轮/);
});

test('#67: pause summary shows scope, reason and the selected reset in board time', async () => {
  const { renderDashboardJs } = await import('../packages/server-core/src/ui.mjs');
  const { runInNewContext } = await import('node:vm');
  const js = renderDashboardJs();
  const src = ['fmtBoardTime', 'manualLockSummary'].map(name =>
    js.match(new RegExp('^function ' + name + '\\([\\s\\S]*?^\\}', 'm'))?.[0]).join('\n');
  for (const lang of ['zh', 'en']) {
    const summary = runInNewContext(src + '\nmanualLockSummary', { lang, boardTzOffsetMin: 480 });
    const text = summary({ manualPool: 'thirdParty', reason: 'test-pause', until: Date.UTC(2026, 11, 28, 2, 30) });
    assert.match(text, /Claude/);
    assert.match(text, /test-pause/);
    assert.match(text, /12\/28 10:30/);
    assert.match(summary({}), lang === 'zh' ? /全部.*手动解除/ : /All.*released/);
  }
});

test('#67: an open detail panel refreshes after a scope change even when usage and lock status are unchanged', async () => {
  const { renderDashboardJs } = await import('../packages/server-core/src/ui.mjs');
  const { runInNewContext } = await import('node:vm');
  const src = renderDashboardJs().match(/^function computeMemberDetailFp\([\s\S]*?^\}/m)[0];
  const fingerprint = runInNewContext(src + '\ncomputeMemberDetailFp');
  const get = (pool, reason) => fingerprint({ members: [{ id: 'A', lock: { locked: true, manualPool: pool, reason } }] }, 'A');
  assert.notEqual(get('gemini', 'x'), get('thirdParty', 'x'));
  assert.notEqual(get('gemini', 'x'), get('gemini', 'y'));
});

test('#67: a cached manual pause and a second automatic lock show separate scopes to the client', async t => {
  const home = mkdtempSync(join(tmpdir(), 'agy-both-pools-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, '.config', 'agy-family');
  mkdirSync(dir, { recursive: true });
  const cfg = { url: 'https://board.test', token: 'test', memberId: 'A' };
  writeFileSync(join(dir, 'client.json'), JSON.stringify(cfg));
  const now = Date.UTC(2026, 11, 28, 12);
  const lock = { locked: true, source: 'manual', reason: '本轮暂停', manualPool: 'thirdParty',
    lockedPools: ['gemini', 'thirdParty'], until: now + hour,
    automaticLock: { locked: true, source: 'auto-quota', lockedPools: ['gemini'], until: now + 2 * hour } };
  writeLockStateFromSyncResult({ syncedAt: now, member: { id: 'A', lock } }, { home, cfg, now });
  const payload = { invocationNum: 0, modelName: 'Gemini 4 Neon', lastUserInput: 'test',
    transcriptPath: join(home, '.gemini', 'antigravity', 'brain', 'paused', 'transcript.jsonl') };
  const fire = at => handlePreInvocation(payload, { home, now: at, fetchFn: async () => { throw Error('offline'); } });
  const blocked = await fire(now + 1);
  const text = blocked.injectSteps[0].errorMessage.userMessage;
  assert.match(text, /手动锁定 Claude 池.*本轮暂停/);
  assert.match(text, /Gemini.*自动/);
  assert.doesNotMatch(text, /仍有可用额度/);
  // A retry crossing the manual expiry must show the remaining policy immediately (#71).
  assert.match((await fire(now + hour - 5000)).injectSteps[0].errorMessage.userMessage, /手动锁定/);
  const changed = await fire(now + hour);
  assert.equal(changed.terminationBehavior, 'terminate');
  assert.match(changed.injectSteps?.[0]?.errorMessage?.userMessage || '', /Claude 池仍有可用额度/);
  assert.deepEqual(await fire(now + hour + 1), { terminationBehavior: 'terminate' });
});

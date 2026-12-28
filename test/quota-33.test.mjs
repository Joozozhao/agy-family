import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyAccountAttributionFilter,
  detectLocalActiveAccountHash,
  hashEmailSha256,
  writeActiveAccountCache,
  extractLocalSubscriptionQuota,
  ingestStatusLineQuotaPayload,
  writeMasterConfig,
  fetchPersonalCloudCodeQuota,
  mapCloudCodeQuotaSummary,
} from '../packages/core/src/index.mjs';

const now = Date.UTC(2026, 11, 15, 12, 0);
const later = now + 15 * 60_000;
const family = 'family@example.invalid';
const personal = 'personal@example.invalid';
const familyHash = hashEmailSha256(family);
const personalHash = hashEmailSha256(personal);
const windows = ['gemini-5h', 'gemini-weekly', '3p-5h', '3p-weekly'];

function tempHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'agy-33-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

async function identify(home, { hintEmail = '', legacy = true } = {}) {
  writeActiveAccountCache(personalHash, { home, slot: 'cli', source: 'statusline', now: now - 1000 });
  // 仅占位供 Windows 路径检查。注入函数代替子进程，旧槽为家庭号，新槽为个人号。
  writeFileSync(join(home, 'powershell.exe'), '');
  return detectLocalActiveAccountHash({
    home,
    now,
    platform: 'win32',
    clientKind: 'cli',
    expectedEmailHash: familyHash,
    hintEmail,
    env: { SystemRoot: home, PATH: home },
    freshSystemCredential: true,
    execFileSyncFn(_bin, args) {
      if (args.join(' ').includes('gemini:antigravity-unified')) {
        return JSON.stringify({ id_token_email: personal, unified: true });
      }
      return legacy ? JSON.stringify({ id_token_email: family }) : '';
    },
  });
}

function attribute(active, inputs, ledger = null) {
  return applyAccountAttributionFilter(
    [
      {
        hourMs: now,
        source: 'cli',
        model: 'gemini-3.1-pro',
        inputTokens: inputs,
        steps: 1,
      },
    ],
    { expectedEmailHash: familyHash, activeEmailHash: active.emailHash, activeBySource: active.bySource, ledger, now },
  );
}

test('CLI 当前会话明确提供个人号时，家庭组不计入该用量', async (t) => {
  const current = await identify(tempHome(t), { hintEmail: personal });
  assert.equal(attribute(current, 50).buckets.length, 0);
});
test('没有旧槽时，刚刚报告的个人号不计入家庭组', async (t) => {
  const current = await identify(tempHome(t), { legacy: false });
  assert.equal(attribute(current, 50).buckets.length, 0);
});
test('刚刚报告的个人号与旧槽家庭号冲突时，不能把个人用量归入家庭组', async (t) => {
  const current = await identify(tempHome(t));
  assert.equal(attribute(current, 50).buckets.length, 0, '旧槽覆盖了新会话，家庭组收到个人用量');
  assert.notEqual(current.strictBySource.cli, familyHash, '锁定判断也不能采用过时的家庭号');
});
test('同一小时家庭号→个人号→家庭号，不在切回时补记个人号的增量', async (t) => {
  const a = { emailHash: familyHash, bySource: { cli: familyHash } };
  const b = await identify(tempHome(t));
  const first = attribute(a, 100);
  const second = attribute(b, 150, first.nextLedger);
  const third = attribute(a, 170, second.nextLedger);
  assert.equal(third.buckets[0]?.inputTokens, 120, '应只计家庭号 100 + 20');
});
test('模型列表显示 100% 但摘要遭拒时，不能生成可用于分摊的额度', async () => {
  const result = await fetchPersonalCloudCodeQuota({
    accessToken: 'synthetic-test-only',
    env: {},
    platform: 'win32',
    fetchFn: async (url) => {
      if (url.endsWith(':loadCodeAssist')) return Response.json({ cloudaicompanionProject: 'test-project' });
      if (url.endsWith(':fetchAvailableModels'))
        return Response.json({ models: { gemini: { quotaInfo: { remainingFraction: 1 } } } });
      if (url.endsWith(':retrieveUserQuotaSummary'))
        return Response.json({ error: { message: 'SUBSCRIPTION_REQUIRED (#3501)' } }, { status: 403 });
      throw Error('测试期间不允许额外请求');
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.buckets, null);
});
test('明确给出四个窗口、均为 100% 且无 reset_time 时，应保留合法读数', () => {
  const grouped = { groups: [{ buckets: windows.map((id) => ({ id, remaining_fraction: 1 })) }] };
  const result = mapCloudCodeQuotaSummary(grouped);
  for (const id of windows) assert.equal(result[id]?.remaining_fraction, 1);
});

function makeFixture(t) {
  const home = tempHome(t);
  writeMasterConfig({ emailHash: familyHash, boundAt: now }, { home });
  const emit = (quota, time, email = family) => ingestStatusLineQuotaPayload({ email, quota }, { home, now: time });
  const read = () => extractLocalSubscriptionQuota({ home, now: later });
  const full = Object.fromEntries(windows.map((id) => [id, { remaining_fraction: 0.5 }]));
  return { emit, read, full };
}
test('只有邮箱未知或个人号的额度时，绑定主号不可采用', (t) => {
  const { emit, read, full } = makeFixture(t);
  emit(full, now, '');
  emit(full, now, personal);
  assert.equal(read(), null);
});
test('空额度响应不能把历史缓存标记为刚采集成功', (t) => {
  const { emit, read, full } = makeFixture(t);
  assert.ok(emit(full, now).captured);
  const second = emit({}, later);
  assert.equal(second.captured, false, '这次没有新增有效窗口');
  assert.equal(read()?.observedAt, now);
});
test('只更新 Gemini 时，Claude 旧窗口不得冒用新的采集时间', (t) => {
  const { emit, read, full } = makeFixture(t);
  emit(full, now);
  emit({ 'gemini-5h': { remaining_fraction: 0.42 } }, later);
  const payload = read();
  assert.equal(payload?.buckets?.['gemini-5h']?.remainingFraction, 0.42);
  const old = payload.buckets['3p-weekly'];
  if (old) assert.equal(old.observedAt ?? payload.observedAt, now, '发送旧值时要携带原观察时间，否则省略该窗口');
});

test('#66: small same-account quota rebounds refresh only verified windows and keep their low water', t => {
  const home = tempHome(t);
  const resetAt = now + 3 * 3_600_000;
  const old = now - 127 * 60_000;
  const sample = (remainingFraction, observedAt, end = resetAt) => ({ remainingFraction, observedAt, resetAt: end });
  const emit = (time, quota, source = 'agy-family-statusline', email = family) =>
    ingestStatusLineQuotaPayload({ email, quota }, { home, now: time, source, fastNonBlocking: true });
  const read = time => extractLocalSubscriptionQuota({ home, now: time, expectedEmailHash: familyHash }).buckets;
  emit(old, {
    'gemini-weekly': sample(0.9764, old), 'gemini-5h': sample(0.9525, old), '3p-weekly': sample(0.5, old),
  });
  const fresh = emit(now, { 'gemini-weekly': sample(0.989, now), 'gemini-5h': sample(0.9561, now) });
  assert.equal(fresh.captured, true);
  const buckets = read(now);
  assert.equal(buckets['gemini-weekly'].remainingFraction, 0.9764);
  assert.equal(buckets['gemini-weekly'].observedAt, now);
  assert.equal(buckets['gemini-5h'].remainingFraction, 0.9525);
  assert.equal(buckets['gemini-5h'].observedAt, now);
  assert.equal(buckets['3p-weekly'].observedAt, old);
  for (const [fraction, time, source] of [[0.99, old], [0.99, now], [1, later], [0.99, later, 'manual']]) {
    assert.equal(emit(later, { 'gemini-weekly': sample(fraction, time) }, source).captured, false);
  }
  emit(later, { 'gemini-weekly': sample(0.99, later) }, 'agy-family-statusline', personal);
  assert.equal(read(later)['gemini-weekly'].observedAt, now);
  emit(later, { 'gemini-weekly': sample(1, later, resetAt + 7 * 86400000) });
  assert.equal(read(later)['gemini-weekly'].remainingFraction, 1);
  assert.equal(read(later)['gemini-weekly'].observedAt, later);
});

test('account hints follow live CLI switches, ignoring future and expired evidence', async (t) => {
  const { readLocalActiveEmailHint } = await import('../packages/core/src/quota.mjs');
  const home = tempHome(t);
  writeFileSync(join(home, 'powershell.exe'), '');
  const hint = (at) =>
    readLocalActiveEmailHint({
      home,
      platform: 'win32',
      now: at,
      env: { SystemRoot: home, PATH: home },
      execFileSyncFn: () => JSON.stringify({ id_token_email: family }),
    });
  writeActiveAccountCache(personalHash, { home, slot: 'cli', now, source: 'statusline' });
  assert.equal(hint(now + 1000).emailHash, personalHash);
  assert.equal(hint(now - 1000).emailHash, familyHash);
  assert.equal(hint(now + 25 * 3600_000).emailHash, familyHash);
});

test('master status explains a missing agy and still shows bound account, hooks and cached quota', (t) => {
  const home = tempHome(t);
  writeMasterConfig({ emailHash: familyHash, maskedEmail: 'fa***@example.invalid' }, { home });
  ingestStatusLineQuotaPayload({ email: family, quota: { 'gemini-weekly': { remaining_fraction: 0.63 } } }, { home });
  const cli = fileURLToPath(new URL('../packages/cli/bin/agy-family.mjs', import.meta.url));
  const preload = new URL('./fixtures/isolated-cli.mjs', import.meta.url).href;
  const result = spawnSync(process.execPath, ['--import', preload, cli, 'master', 'status'], {
    env: { ...process.env, AGY_TEST_PROFILE: home, HOME: home, USERPROFILE: home, GEMINI_HOME: join(home, '.gemini') },
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Official agy.*agy-not-found.*AGY_BIN/);
  assert.match(result.stdout, /Bound Account.*fa\*\*\*@example\.invalid/);
  assert.match(result.stdout, /IDE Stop/);
  assert.match(result.stdout, /gemini-weekly.*63%/);
});

test('IDE-managed agy and the Windows installer work without PATH or a plaintext login file', async (t) => {
  const { resolveAgyCliBinary } = await import('../packages/core/src/quota.mjs');
  const home = tempHome(t);
  const env = { LOCALAPPDATA: join(home, 'Local AppData'), PATH: '' };
  const options = { home, env, platform: 'win32' };
  const binary = (dir, name) => {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, name);
    writeFileSync(file, '', { mode: 0o755 });
    return file;
  };
  const launcher = binary(join(home, '.local', 'bin'), 'agy.cmd');
  const { shouldAutoProbeQuota } = await import('../packages/core/src/index.mjs');
  binary(home, 'powershell.exe');
  env.PATH = home;
  assert.equal(resolveAgyCliBinary(options), null, 'Windows OAuth and usage must not use a command shell');
  assert.equal(shouldAutoProbeQuota({ ...options, loginHash: familyHash }).agyBin, launcher);
  const installed = binary(join(env.LOCALAPPDATA, 'agy', 'bin'), 'agy.exe');
  assert.equal(resolveAgyCliBinary(options), installed);
  const managed = binary(join(home, '.gemini', 'bin'), 'agy.exe');
  assert.equal(resolveAgyCliBinary(options), managed);
  const unix = binary(join(home, '.gemini', 'bin'), 'agy');
  assert.equal(resolveAgyCliBinary({ ...options, platform: 'darwin' }), unix);
  assert.equal(resolveAgyCliBinary({ ...options, env: { ...env, AGY_BIN: installed } }), installed);
});

function fakeOfficialAgy(t, { before = family, after = before, version = '1.5.31', result, loginOk = true } = {}) {
  const home = tempHome(t);
  const dir = join(home, '.gemini', 'bin');
  mkdirSync(dir, { recursive: true });
  const platform = 'win32';
  writeFileSync(join(dir, 'agy.exe'), 'placeholder');
  const calls = [];
  let checked = false;
  return {
    home,
    platform,
    env: { PATH: '' },
    calls,
    expectedEmailHash: familyHash,
    run: async (_exe, args) => {
      const cmd = args.join(' ');
      calls.push(cmd);
      if (cmd === '--version') return { stdout: version };
      if (cmd === 'login --status') {
        const email = checked ? after : before;
        checked = true;
        if (!loginOk) throw new Error('sign-in required: confidential-oauth-url');
        return { stdout: 'Signed in as ' + email + ' (Google OAuth).' };
      }
      if (cmd === 'usage --json')
        return {
          stdout: JSON.stringify(
            result || {
              status: 'SUCCESS',
              num_turns: 0,
              command: {
                name: 'usage',
                data: {
                  groups: [
                    {
                      buckets: [
                        { id: 'gemini-weekly', remaining_fraction: 0.77, reset_time: '2026-12-17T00:00:00Z' },
                        { id: 'gemini-5h', remaining_fraction: 0 },
                      ],
                    },
                    {
                      buckets: [
                        { id: '3p-5h', remaining_fraction: 1 },
                        { id: '3p-weekly', remaining_fraction: 0.34 },
                      ],
                    },
                    { buckets: [{ id: 'gemini-argon-wtu-weekly', remaining_fraction: 0.02 }] },
                  ],
                },
              },
              response: 'private-output',
            },
          ),
        };
      throw Error('unexpected command');
    },
  };
}

test('official agy quota verifies both sides of a read and preserves zero, 100%, and reset time', async (t) => {
  const { refreshOfficialQuota } = await import('../packages/core/src/index.mjs');
  const opts = fakeOfficialAgy(t);
  const result = await refreshOfficialQuota(opts);
  assert.equal(result.captured, true);
  const q = extractLocalSubscriptionQuota(opts);
  assert.deepEqual(Object.keys(q.buckets).sort(), [...windows].sort());
  assert.equal(q.buckets['gemini-5h'].remainingFraction, 0);
  assert.equal(q.buckets['3p-5h'].remainingFraction, 1);
  assert.equal(q.buckets['gemini-weekly'].resetTime, '2026-12-17T00:00:00.000Z');
  assert.equal(q.buckets['3p-weekly'].source, 'agy-usage');
  assert.equal(JSON.stringify(q).includes('private-output'), false);
  assert.equal(JSON.stringify(q).includes(family), false);
  assert.deepEqual(opts.calls, ['--version', 'login --status', 'usage --json', 'login --status']);
});

test('refuse ambiguous, disabled, failed or switched official reads without mutating a bound quota', async (t) => {
  const { refreshOfficialQuota } = await import('../packages/core/src/index.mjs');
  for (const [data, reason] of [
    [{ before: personal }, 'account-mismatch'],
    [{ after: personal }, 'account-changed'],
    [{ before: 'display-name' }, 'email-unknown'],
    [{ loginOk: false }, 'no-cli-login'],
    [{ version: '1.5.15' }, 'old-version'],
    [{ version: '1.5.25' }, 'identity-unsupported'],
    [{ version: 'foo' }, 'unknown-version'],
    [{ result: { status: 'ERROR', message: '#3501' } }, 'subscription-required'],
    [{ result: { status: 'SUCCESS', command: { name: 'other', data: { groups: [] } } } }, 'invalid-response'],
    [{ result: { groups: [{ buckets: [{ id: '3p-5h', remaining_fraction: 1, disabled: true }] }] } }, 'empty-quota'],
    [{ result: { groups: [{ buckets: [{ id: '3p-5h', remaining_fraction: 1.5 }] }] } }, 'empty-quota'],
    [
      { result: { groups: [{ buckets: [{ id: 'gemini-5h', remaining_fraction: 0.9 }] }], email: personal } },
      'account-changed',
    ],
  ]) {
    const opts = fakeOfficialAgy(t, data);
    const res = await refreshOfficialQuota(opts);
    assert.deepEqual(res, { captured: false, reason, quota: null });
    assert.equal(extractLocalSubscriptionQuota(opts), null);
    assert.ok(!opts.calls.some((c) => c.includes('-p')));
  }
});

test('an IDE turn can sample an authenticated statusLine once, without polling usage or requiring a token file', async (t) => {
  const { refreshSubscriptionQuota } = await import('../packages/core/src/index.mjs');
  const opts = fakeOfficialAgy(t);
  opts.platform = 'darwin';
  const dir = join(opts.home, '.gemini', 'bin');
  for (const name of ['agy', 'python3']) writeFileSync(join(dir, name), 'stub', { mode: 0o755 });
  opts.env.PATH = dir;
  opts.env.PYTHON3_BIN = join(dir, 'python3');
  let probes = 0;
  opts.automatic = true;
  opts.probeRunner = async () => {
    probes++;
    return { email: family, quota: { '3p-weekly': { remaining_fraction: 0.46 } } };
  };
  assert.equal((await refreshSubscriptionQuota(opts)).captured, true);
  assert.equal((await refreshSubscriptionQuota(opts)).reason, 'cache-fresh');
  assert.equal(probes, 1);
  assert.ok(!opts.calls.includes('usage --json'));
  assert.equal(extractLocalSubscriptionQuota(opts).buckets['3p-weekly'].remainingFraction, 0.46);
});
test('a mismatched terminal probe cannot overwrite or claim a successful bound refresh', async (t) => {
  const { probeLiveQuotaViaAgyCli } = await import('../packages/core/src/index.mjs');
  const opts = fakeOfficialAgy(t);
  writeFileSync(join(opts.home, 'powershell.exe'), 'stub');
  opts.env.PATH = opts.home;
  const result = await probeLiveQuotaViaAgyCli({
    ...opts,
    force: true,
    probeRunner: async () => ({ email: personal, quota: { 'gemini-weekly': { remaining_fraction: 1 } } }),
  });
  assert.equal(result.reason, 'account-mismatch');
  assert.equal(result.captured, false);
  assert.equal(extractLocalSubscriptionQuota(opts), null);
});

test('official login identifies a switched CLI account even if quota cannot be read', async (t) => {
  const { refreshOfficialQuota, readRecentCliSession } = await import('../packages/core/src/index.mjs');
  const opts = fakeOfficialAgy(t, { before: personal });
  assert.equal((await refreshOfficialQuota(opts)).reason, 'account-mismatch');
  assert.equal(readRecentCliSession(opts)?.emailHash, personalHash);
  assert.equal(opts.calls.includes('usage --json'), false);
  assert.equal(extractLocalSubscriptionQuota(opts), null);
});

test('a statusLine from an ongoing CLI session outranks a separate login check', async (t) => {
  const { readOfficialAgyLogin, readRecentCliSession } = await import('../packages/core/src/index.mjs');
  const opts = fakeOfficialAgy(t);
  writeActiveAccountCache(personalHash, { home: opts.home, slot: 'cli', source: 'statusline' });
  assert.equal((await readOfficialAgyLogin(opts)).emailHash, familyHash);
  assert.equal(readRecentCliSession(opts).emailHash, personalHash);
});

test('agy subprocesses run outside the project without the board key or session variables', async (t) => {
  const { refreshOfficialQuota } = await import('../packages/core/src/index.mjs');
  const opts = fakeOfficialAgy(t);
  opts.env.AGY_FAMILY_ADMIN_KEY = 'private-test-key';
  opts.env.AGY_FAMILY_SYNC_CLAIMED = '1';
  const calls = [];
  const res = await refreshOfficialQuota({
    ...opts,
    run(bin, args, settings) {
      calls.push(settings);
      return opts.run(bin, args);
    },
  });
  assert.equal(res.captured, true);
  for (const settings of calls) {
    assert.notEqual(settings.cwd, process.cwd());
    assert.equal(settings.env.AGY_FAMILY_ADMIN_KEY, undefined);
    assert.equal(settings.env.AGY_FAMILY_SYNC_CLAIMED, undefined);
    assert.equal(settings.shell, false);
    assert.equal(settings.env.USERPROFILE, opts.home);
  }
});

test('an older managed agy may supply a self-identifying statusLine after an IDE turn', async (t) => {
  const { refreshSubscriptionQuota } = await import('../packages/core/src/index.mjs');
  const opts = fakeOfficialAgy(t, { version: '1.5.25' });
  writeActiveAccountCache(familyHash, { home: opts.home, slot: 'cli', source: 'statusline' });
  writeFileSync(join(opts.home, 'powershell.exe'), 'stub');
  opts.env.PATH = opts.home;
  const result = await refreshSubscriptionQuota({
    ...opts,
    automatic: true,
    probeRunner: async () => ({ email: family, quota: { '3p-5h': { remaining_fraction: 0.54 } } }),
  });
  assert.equal(result.captured, true);
  assert.deepEqual(opts.calls, ['--version']);
});

test('quota data without an owner cannot replace the active CLI account', async (t) => {
  const { readRecentCliSession } = await import('../packages/core/src/index.mjs');
  const home = tempHome(t);
  writeActiveAccountCache(personalHash, { home, slot: 'cli', source: 'hook' });
  ingestStatusLineQuotaPayload({ quota: { 'gemini-weekly': { remaining_fraction: 1 } } }, { home });
  assert.equal(readRecentCliSession({ home }).emailHash, personalHash);
  assert.equal(extractLocalSubscriptionQuota({ home, expectedEmailHash: familyHash }), null);
});

test('only explicit interactive login delegates OAuth to the official program', async (t) => {
  const { loginWithAgy } = await import('../packages/core/src/index.mjs');
  const opts = fakeOfficialAgy(t);
  const calls = [];
  const res = await loginWithAgy({
    ...opts,
    interactiveRun: async (exe, args, settings) => {
      calls.push({ exe, args, settings });
      return 0;
    },
  });
  assert.equal(res.emailHash, familyHash);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['login']);
  assert.equal(calls[0].settings.stdio, 'inherit');
  assert.equal(calls[0].settings.shell, false);
  assert.equal(calls[0].settings.env.BROWSER, undefined);
  assert.deepEqual(opts.calls, ['--version', 'login --status']);
});

test('the onboarding picker can show a confirmed official session with no other login files', async (t) => {
  const { discoverLocalAccountCandidates } = await import('../packages/cli/src/prompt.mjs');
  const home = tempHome(t);
  const list = await discoverLocalAccountCandidates({ home, officialEmail: family });
  assert.equal(list[0]?.email, family);
  assert.equal(list[0]?.isActive, true);
  assert.match(list[0]?.sourceLabel, /CLI/);
});

test('a bad fraction, a disabled window or a future cache cannot invent a balance', (t) => {
  const home = tempHome(t);
  const emit = (entry) =>
    ingestStatusLineQuotaPayload(
      {
        email: family,
        quota: { 'gemini-5h': entry },
      },
      { home, now },
    );
  for (const value of [null, [], false, ' ', -0.1, 1.03, 100, 101]) {
    assert.equal(emit({ remaining_fraction: value }).captured, false);
  }
  assert.equal(emit({ remaining_fraction: 0, disabled: true }).captured, false);
  assert.equal(emit({ remaining_fraction: 0.7, resetAt: 1e23 }).captured, true);
  assert.equal(extractLocalSubscriptionQuota({ home, now: now - 3600_000, expectedEmailHash: familyHash }), null);
});

test('a verified agy-bar window can fill a partial older Claude pool without rolling Gemini back', async (t) => {
  const { hashAgyBarAccountKey } = await import('../packages/core/src/index.mjs');
  const home = tempHome(t);
  const refresh = (time, quota) => ingestStatusLineQuotaPayload({ email: family, quota }, { home, now: time });
  refresh(now, { '3p-weekly': { remaining_fraction: 0.49 } });
  refresh(later, { 'gemini-weekly': { remaining_fraction: 0.83 } });
  const dir = join(home, '.gemini', 'config', 'agy-bar');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'quota-cache.json'),
    JSON.stringify({
      accounts: {
        [hashAgyBarAccountKey(family)]: {
          updatedAt: now + 1000,
          buckets: { 'gemini-weekly': { remainingFraction: 0.91 }, '3p-weekly': { remainingFraction: 0.39 } },
        },
      },
    }),
  );
  const quota = extractLocalSubscriptionQuota({ home, now: later, expectedEmailHash: familyHash });
  assert.equal(quota.buckets['gemini-weekly'].remainingFraction, 0.83);
  assert.equal(quota.buckets['gemini-weekly'].source, 'agy-family-statusline');
  assert.equal(quota.buckets['3p-weekly'].remainingFraction, 0.39);
  assert.equal(quota.buckets['3p-weekly'].source, 'agy-bar-cache');
  assert.equal(quota.observedAt, later);
});

test('a CLI hash alone cannot forge a quota owner or send a bound master to an unbound member', async (t) => {
  const { buildSyncPayload, ingestActiveStatusLine } = await import('../packages/core/src/index.mjs');
  const home = tempHome(t);
  writeMasterConfig({ emailHash: familyHash }, { home });
  const quota = { '3p-weekly': { remaining_fraction: 0.33 } };
  const unverified = ingestActiveStatusLine({ emailHash: familyHash, quota }, { home, now });
  assert.equal(unverified.captured, false);
  ingestStatusLineQuotaPayload({ email: family, quota }, { home, now });
  const { payload } = await buildSyncPayload({ home, roots: [], now, deviceId: 'other-board', expectedEmailHash: '' });
  assert.equal(payload.subscriptionQuota, undefined);
});

test(
  'IDE capture on macOS uses the built-in terminal helper without asking for Python tools',
  { skip: process.platform !== 'darwin' },
  async (t) => {
    const { existsSync } = await import('node:fs');
    if (!existsSync('/usr/bin/expect')) return t.skip('System expect not installed');
    const { shouldAutoProbeQuota } = await import('../packages/core/src/index.mjs');
    const home = tempHome(t);
    const bin = join(home, '.gemini', 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'agy'), '', { mode: 0o755 });
    const decision = shouldAutoProbeQuota({ home, platform: 'darwin', env: { PATH: '' }, loginHash: familyHash });
    assert.equal(decision.shouldProbe, true);
    assert.equal(decision.expectBin, '/usr/bin/expect');
    assert.equal(decision.python3Bin, null);
  },
);

test('an active CLI is left alone when an IDE turn ends while the agent is working', async (t) => {
  const { ingestActiveStatusLine, refreshSubscriptionQuota } = await import('../packages/core/src/index.mjs');
  const opts = fakeOfficialAgy(t);
  const recent = Date.now();
  ingestActiveStatusLine({ email: family, agent_state: 'working' }, { home: opts.home, now: recent });
  const res = await refreshSubscriptionQuota({ ...opts, automatic: true, now: recent + 5 });
  assert.equal(res.reason, 'cli-busy');
  assert.deepEqual(opts.calls, []);
});

test('automatic capture ignores invalid or conflicting account evidence during a probe', async (t) => {
  const { refreshSubscriptionQuota } = await import('../packages/core/src/index.mjs');
  const opts = fakeOfficialAgy(t);
  writeFileSync(join(opts.home, 'powershell.exe'), 'stub');
  opts.env.PATH = opts.home;
  const result = await refreshSubscriptionQuota({
    ...opts,
    automatic: true,
    now: Date.now(),
    probeRunner: async () => {
      writeActiveAccountCache(personalHash, { home: opts.home, slot: 'cli', source: 'statusline' });
      return { email: family, quota: { '3p-5h': { remaining_fraction: 0.54 } } };
    },
  });
  assert.equal(result.captured, false);
  assert.equal(result.reason, 'account-changed');
  assert.equal(extractLocalSubscriptionQuota(opts), null);
});

test('a cached CLI sign-in still outranks the legacy Windows slot after the next scheduled sync', async (t) => {
  const home = tempHome(t);
  writeActiveAccountCache(personalHash, { home, slot: 'cli', source: 'statusline', now });
  writeFileSync(join(home, 'powershell.exe'), '');
  const options = {
    home,
    platform: 'win32',
    now: later,
    env: { SystemRoot: home, PATH: home },
    execFileSyncFn: () => JSON.stringify({ id_token_email: family }),
  };
  const previous = await detectLocalActiveAccountHash({ ...options, expectedEmailHash: familyHash });
  assert.equal(attribute(previous, 100).buckets.length, 0);
  const { readLocalActiveEmailHint } = await import('../packages/core/src/index.mjs');
  assert.equal(readLocalActiveEmailHint(options).emailHash, personalHash);
  writeActiveAccountCache(familyHash, { home, slot: 'cli', source: 'agy-login', now: later });
  assert.equal((await detectLocalActiveAccountHash(options)).bySource.cli, familyHash);
});

test('a new Gemini-only statusLine does not prevent a stale Claude observation from refreshing', async (t) => {
  const { refreshSubscriptionQuota } = await import('../packages/core/src/index.mjs');
  const opts = fakeOfficialAgy(t);
  writeFileSync(join(opts.home, 'powershell.exe'), 'stub');
  opts.env.PATH = opts.home;
  const current = Date.now();
  const ingest = (id, time) =>
    ingestStatusLineQuotaPayload(
      {
        email: family,
        quota: { [id]: { remaining_fraction: 0.7 } },
      },
      { home: opts.home, now: time },
    );
  ingest('3p-weekly', current - 30 * 60_000);
  ingest('gemini-weekly', current - 60_000);
  const result = await refreshSubscriptionQuota({
    ...opts,
    automatic: true,
    probeRunner: async () => ({ email: family, quota: { '3p-weekly': { remaining_fraction: 0.65 } } }),
  });
  assert.equal(result.captured, true);
  assert.equal(extractLocalSubscriptionQuota(opts).buckets['3p-weekly'].remainingFraction, 0.65);
});

test('unbound seats skip live quota queries with an actionable result', async (t) => {
  const { requestQuota } = await import('../packages/cli/src/quota-refresh.mjs');
  const home = tempHome(t);
  const oldBin = process.env.AGY_BIN;
  process.env.AGY_BIN = join(home, 'missing-binary');
  t.after(() => {
    if (oldBin === undefined) delete process.env.AGY_BIN;
    else process.env.AGY_BIN = oldBin;
  });
  const result = await requestQuota({ home, expectedEmailHash: '', quiet: true });
  assert.equal(result.reason, 'account-unbound');
  assert.equal(result.captured, false);
});

test('mixed success and failure output cannot refresh quota', async (t) => {
  const { refreshOfficialQuota } = await import('../packages/core/src/index.mjs');
  const groups = [{ buckets: [{ id: 'gemini-weekly', remaining_fraction: 1 }] }];
  const opts = fakeOfficialAgy(t, { result: { error: { message: 'SUBSCRIPTION_REQUIRED (#3501)' }, groups } });
  const result = await refreshOfficialQuota(opts);
  assert.equal(result.captured, false);
  assert.equal(result.reason, 'subscription-required');
  assert.equal(extractLocalSubscriptionQuota(opts), null);
});

test('signed-out and ambiguous current clients never launch an interactive fallback automatically', async (t) => {
  const { refreshSubscriptionQuota } = await import('../packages/core/src/index.mjs');
  for (const [message, reason] of [
    ['Not signed in. Run agy login.', 'no-cli-login'],
    ['Signed in with a Gemini API key.', 'email-unknown'],
    [
      'Signed in as family@example.invalid (Google OAuth).\nSigned in as second@example.invalid (Google OAuth).',
      'email-unknown',
    ],
  ]) {
    const opts = fakeOfficialAgy(t);
    writeActiveAccountCache(familyHash, { home: opts.home, slot: 'cli', source: 'statusline' });
    writeFileSync(join(opts.home, 'powershell.exe'), 'stub');
    opts.env.PATH = opts.home;
    const res = await refreshSubscriptionQuota({
      ...opts,
      automatic: true,
      run: (exe, args) => (args[0] === 'login' ? { stdout: message } : opts.run(exe, args)),
      probeRunner: async () => ({ email: family, quota: { 'gemini-weekly': { remaining_fraction: 0.42 } } }),
    });
    assert.equal(res.reason, reason);
    assert.equal(res.captured, false);
    assert.equal(extractLocalSubscriptionQuota(opts), null);
  }
});

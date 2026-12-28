import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { adminApiRequest } from '../packages/cli/src/host.mjs';
import { inspectPendingSyncQueue, readLastSyncError } from '../packages/cli/src/pending-sync.mjs';
import { hashEmailSha256, writeActiveAccountCache } from '../packages/core/src/account.mjs';
import { readAcpProfiles } from '../packages/core/src/acp-profiles.mjs';
import { startNodeServer } from '../packages/server-node/src/server.mjs';
import { makeStepMetadata } from './fixtures/usage.mjs';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../packages/cli/bin/agy-family.mjs', import.meta.url));
const isolated = new URL('./fixtures/isolated-cli.mjs', import.meta.url).href;
const win = process.platform === 'win32';

function fixtureEnv(home, origin) {
  // The shell hook and its detached worker must both inherit the loopback-only
  // fixture. Allow just the real queue worker through its native probe guard.
  const preload = join(home, 'isolated-t3.mjs');
  writeFileSync(preload, `
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    import { basename } from 'node:path';
    const spawn = cp.spawn;
    await import(${JSON.stringify(isolated)});
    const blocked = cp.spawn;
    cp.spawn = (exe, args, opts) => {
      if (exe !== process.execPath || args[0] !== ${JSON.stringify(cli)} || args[1] !== 'drain-pending') return blocked();
      const env = opts.env || process.env;
      if (env.NODE_OPTIONS !== process.env.NODE_OPTIONS || env.HOME !== process.env.AGY_TEST_PROFILE) return blocked();
      if (env.GEMINI_HOME || env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE || env.AGY_ACP_FORCE_FILE_STORAGE || env.SSH_CONNECTION) return blocked();
      // Windows keeps a process's working directory locked until it exits.
      if (basename(opts.cwd || process.cwd()) === 'agy-family-sync') return blocked();
      return spawn(exe, args, opts);
    };
    syncBuiltinESMExports();
  `);
  return {
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, PATH: '',
    ...(win ? { SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec } : {}),
    AGY_TEST_PROFILE: home, AGY_TEST_BOARD_ORIGIN: origin, NODE_OPTIONS: '--import=' + pathToFileURL(preload).href,
    GEMINI_HOME: join(home, '.gemini'), T3CODE_HOME: join(home, 't3'), ORCA_USER_DATA_PATH: join(home, 'orca'),
  };
}

function addStep(profile, input) {
  const conversations = join(profile, 'conversations');
  mkdirSync(conversations, { recursive: true });
  const db = new DatabaseSync(join(conversations, 'session.db'));
  try {
    db.exec('CREATE TABLE IF NOT EXISTS steps (step_type INTEGER, status INTEGER, metadata BLOB)');
    db.prepare('INSERT INTO steps VALUES (15, 3, ?)').run(makeStepMetadata({ tsMs: Date.now(), input }));
  } finally {
    db.close();
  }
}

const readJson = file => JSON.parse(readFileSync(file, 'utf8'));

async function runHook(command, opts, payload) {
  const proc = win ? run(opts.env.ComSpec, ['/d', '/c', command], opts) : run('/bin/sh', ['-c', command], opts);
  proc.child.stdin.end(JSON.stringify(payload));
  assert.deepEqual(JSON.parse((await proc).stdout), {});
}

const transcriptPath = profile => join(profile, 'brain', 'session', '.system_generated', 'logs', 'transcript.jsonl');

function checkNativeLogin(home, hash) {
  const cache = readJson(join(home, '.config', 'agy-family', 'active-account.json'));
  assert.equal(cache.emailHash, hash);
  assert.equal(cache.cli.emailHash, hash);
}

async function waitForUpload(home) {
  // Even an intentionally excluded source should complete its queued scan.
  const schedule = join(home, '.config', 'agy-family', 'sync-schedule.json');
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    assert.equal(readLastSyncError({ home }), null);
    if (existsSync(schedule) && readJson(schedule).lastCompletedAt && !inspectPendingSyncQueue({ home })) return;
    await sleep(40);
  }
  assert.fail('Stop did not complete its queued upload');
}

async function setupBoard(t) {
  const home = mkdtempSync(join(tmpdir(), 'agf-acp-stop-'));
  // On Windows a worker may still hold the profile open. A failing cleanup
  // must never skip closing the listener and keep the test process alive.
  let server;
  t.after(async () => {
    try {
      await server?.close();
    } finally {
      // Unlike rmSync in Node 22, async rm retries an initial EBUSY on the
      // directory itself while the detached worker releases its cwd.
      await rm(home, { recursive: true, force: true, maxRetries: 8 });
    }
  });
  server = await startNodeServer({
    dbPath: ':memory:', host: '127.0.0.1', port: 0, adminKey: 'fixture', publicBaseUrl: '', trustProxy: false,
    envDefaults: { disableUpdateCheck: true },
  });
  const url = 'http://127.0.0.1:' + server.port;
  const email = 'family@example.test';
  const { member, inviteUri } = await adminApiRequest({
    url, adminKey: 'fixture', path: '/api/admin/members', method: 'POST', body: { name: 'Member', email, usageSince: null },
  });
  const usage = () => server.db.all(
    'SELECT source, SUM(input_tokens) AS tokens, SUM(steps) AS steps FROM usage_buckets WHERE member_id = ? GROUP BY source',
    [member.id],
  );
  const env = fixtureEnv(home, url);
  const opts = { env, cwd: home, timeout: 15_000, windowsHide: true };
  return { home, env, email, inviteUri, opts, usage };
}

test('T3 Code Stop uploads the verified ACP delta without changing the native login and respects hook off', async (t) => {
  const { home, env, email, inviteUri, opts, usage } = await setupBoard(t);
  const tokens = async () => (await usage()).find(row => row.source === 't3code')?.tokens || 0;
  const slot = join(env.T3CODE_HOME, 'userdata', 'providers', 'antigravity', 'a'.repeat(64));
  const acp = join(slot, 'antigravity-acp');
  addStep(acp, 123);
  writeFileSync(join(acp, 'antigravity-oauth-token'), JSON.stringify({ id_token_email: email }));
  await run(process.execPath, [cli, 'join', inviteUri], opts);
  assert.equal(await tokens(), 123);

  const plugin = join(slot, 'config', 'plugins', 'agy-family-sync');
  const hooksFile = join(plugin, 'hooks.json');
  assert.equal(readJson(join(plugin, 'plugin.json')).name, 'agy-family-sync');
  const hooks = readJson(hooksFile);
  assert.deepEqual(Object.keys(hooks), ['agy-family-sync']);
  const events = hooks['agy-family-sync'];
  assert.deepEqual(Object.keys(events), ['Stop']);
  assert.equal(events.Stop.length, 1);
  const { command } = events.Stop[0];
  const usesLauncher = win && command.endsWith('.cmd');
  if (usesLauncher) assert.ok(existsSync(command), 'Windows Stop launcher must exist before hook off');
  if (!win) assert.match(command, /hook-run t3-stop$/);
  const stopOptions = {
    ...opts,
    env: { ...env, T3CODE_HOME: undefined, GEMINI_HOME: slot, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1', SSH_CONNECTION: '127.0.0.1 0 127.0.0.1 0' },
  };
  const stop = async (cwd = home) => {
    // A Windows uninstall also removes the .cmd, so replay its cached invocation directly.
    const payload = { cwd, email, transcriptPath: transcriptPath(acp) };
    if (!usesLauncher || existsSync(command)) return runHook(command, stopOptions, payload);
    const proc = run(process.execPath, [cli, 'hook-run', 't3-stop'], stopOptions);
    proc.child.stdin.end(JSON.stringify(payload));
    assert.deepEqual(JSON.parse((await proc).stdout), {});
  };

  const state = join(home, '.config', 'agy-family');
  const native = hashEmailSha256('native-personal@example.test');
  writeActiveAccountCache(native, { home, source: 'hook', slot: 'cli' });
  // Forget the join's throttle timestamp without bypassing the real Stop queue.
  const schedule = join(state, 'sync-schedule.json');
  rmSync(schedule, { force: true });
  addStep(acp, 222);
  await stop(join(home, 't3-antigravity-text-ephemeral'));
  assert.equal(existsSync(join(state, 'pending-sync.db')), false, 'ephemeral helpers must not enqueue a sync');
  checkNativeLogin(home, native);
  await stop();
  await waitForUpload(home);
  assert.equal(await tokens(), 345);
  assert.equal(inspectPendingSyncQueue({ home }), null);
  assert.equal(readJson(join(state, 'last-payload.json')).syncMode, 'delta');
  checkNativeLogin(home, native);

  await run(process.execPath, [cli, 'hook', 'off'], opts);
  assert.equal(existsSync(hooksFile), false);
  if (usesLauncher) assert.equal(existsSync(command), false);
  rmSync(schedule, { force: true });
  addStep(acp, 444);
  await stop();
  assert.equal(inspectPendingSyncQueue({ home }), null);
  assert.equal(await tokens(), 345);
  checkNativeLogin(home, native);
});

async function nativeAcp(t, personalLogin = false) {
  const { home, env, email, inviteUri, opts, usage } = await setupBoard(t);
  // Plain agy acp inherits the daemon user's home, with no isolated T3 profile.
  delete env.GEMINI_HOME;
  delete env.ORCA_USER_DATA_PATH;
  const native = join(home, '.gemini', 'antigravity-cli');
  const login = personalLogin ? 'native-personal@example.test' : email;
  mkdirSync(native, { recursive: true });
  writeFileSync(join(native, 'antigravity-oauth-token'), JSON.stringify({ id_token_email: login }));
  const invoke = (...args) => run(process.execPath, [cli, ...args], opts);
  await invoke('join', inviteUri);
  const config = join(home, '.gemini', 'config');
  const hooks = readJson(join(config, 'hooks.json'))['agy-family'];
  const state = join(home, '.config', 'agy-family');
  const schedule = join(state, 'sync-schedule.json');
  async function trigger(event, profile, extra = {}) {
    const { command } = hooks[event][0];
    const hookOpts = { ...opts, cwd: config };
    if (event === 'Stop') rmSync(schedule, { force: true });
    await runHook(command, hookOpts, { cwd: home, transcriptPath: transcriptPath(profile), ...extra });
    if (event === 'Stop') await waitForUpload(home);
  }
  const totals = async () => (await usage()).map(({ source, tokens, steps }) => [source, tokens, steps]);
  return { home, native, email, login, invoke, trigger, totals, opts };
}

test('Paseo default agy acp uses the native Stop and counts a CLI turn exactly once', async t => {
  const { native, trigger, totals } = await nativeAcp(t);
  addStep(native, 234);
  await trigger('Stop', native);
  assert.deepEqual(await totals(), [['cli', 234, 1]]);
  await trigger('Stop', native);
  assert.deepEqual(await totals(), [['cli', 234, 1]]);
});

test('Orca native hooks preserve a separate CLI login and only count a bound slot after opt-in', async t => {
  const { home, email, login, invoke, trigger, totals } = await nativeAcp(t, true);
  const slot = join(home, '.orca', 'agy-sessions', 'b'.repeat(32));
  addStep(slot, 456);
  writeFileSync(join(slot, 'antigravity-oauth-token'), JSON.stringify({ id_token_email: email }));
  const nativeHash = hashEmailSha256(login);
  writeActiveAccountCache(nativeHash, { home, source: 'hook', slot: 'cli' });
  await trigger('PreInvocation', slot, { email, invocationNum: 0, lastUserInput: 'fixture' });
  checkNativeLogin(home, nativeHash);
  await trigger('Stop', slot, { email });
  checkNativeLogin(home, nativeHash);
  assert.deepEqual(await totals(), []);

  const unknown = join(home, '.orca', 'agy-sessions', 'c'.repeat(32));
  addStep(unknown, 900);
  addStep(join(home, '.gemini', 'antigravity-acp'), 444);
  await invoke('trust-hosted', 'orca', '--group', '1');
  assert.match((await invoke('trust-hosted', 'status')).stdout, /trustHostedSources: orca/);
  await trigger('Stop', slot, { email });
  checkNativeLogin(home, nativeHash);
  assert.deepEqual(await totals(), [['orca', 456, 1]]);
});

test('custom ACP profile syncs its selected data directory once and removal preserves the session', async t => {
  const { home, native, email, login, invoke, totals, opts } = await nativeAcp(t, true);
  const gemini = join(home, 'custom gemini');
  const data = join(gemini, 'isolated-data');
  const plugin = join(gemini, 'config', 'plugins', 'agy-family-sync');
  const state = join(home, '.config', 'agy-family');
  const nativeHash = hashEmailSha256(login);
  writeActiveAccountCache(nativeHash, { home, source: 'hook', slot: 'cli' });
  mkdirSync(data, { recursive: true });
  const token = join(data, 'antigravity-oauth-token');
  writeFileSync(token, JSON.stringify({ id_token_email: email }));
  await invoke('acp', 'add', gemini, '--app-data-dir', 'isolated-data');
  assert.equal(readAcpProfiles(home).length, 1);
  const events = readJson(join(plugin, 'hooks.json'))['agy-family-sync'];
  assert.deepEqual(Object.keys(events), ['Stop']);
  const { command } = events.Stop[0];
  if (!win) assert.match(command, /hook-run acp-stop$/);

  // The CLI is signed in to a different account. The hook's email must not
  // reassign its new usage to the ACP account.
  addStep(native, 700);
  addStep(data, 310);
  // This is the same profile, but --app-data-dir selected a different store.
  const sibling = join(gemini, 'antigravity-cli');
  addStep(sibling, 610);
  writeFileSync(join(sibling, 'antigravity-oauth-token'), JSON.stringify({ id_token_email: email }));
  const session = join(data, 'conversations', 'session.db');
  const original = readFileSync(session);
  const hookOpts = {
    ...opts, cwd: plugin,
    env: { ...opts.env, GEMINI_HOME: gemini, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1', AGY_ACP_FORCE_FILE_STORAGE: '1' },
  };
  for (let turn = 0; turn < 2; turn++) {
    rmSync(join(state, 'sync-schedule.json'), { force: true });
    await runHook(command, hookOpts, { email, cwd: home, transcriptPath: transcriptPath(data) });
    await waitForUpload(home);
    checkNativeLogin(home, nativeHash);
    assert.deepEqual(await totals(), [['acp', 310, 1]]);
  }
  assert.deepEqual(readJson(join(state, 'last-payload.json')).buckets, []);
  await invoke('acp', 'remove', gemini);
  assert.deepEqual(readAcpProfiles(home), []);
  assert.equal(existsSync(plugin), false);
  rmSync(join(state, 'sync-schedule.json'), { force: true });
  await runHook(command, { ...hookOpts, cwd: gemini }, { email, cwd: home, transcriptPath: transcriptPath(data) });
  assert.equal(inspectPendingSyncQueue({ home }), null);
  assert.equal(existsSync(join(state, 'sync-schedule.json')), false);
  // Another active profile must not authorize a stale hook without GEMINI_HOME.
  const other = join(home, 'second-profile');
  mkdirSync(other);
  await invoke('acp', 'add', other);
  const stale = { ...opts, cwd: gemini, env: { ...opts.env, ANTIGRAVITY_HOME: data } };
  await runHook(command, stale, { email, cwd: home, transcriptPath: transcriptPath(data) });
  assert.equal(inspectPendingSyncQueue({ home }), null);
  assert.equal(existsSync(join(state, 'sync-schedule.json')), false);
  assert.deepEqual(await totals(), [['acp', 310, 1]]);
  assert.deepEqual(readFileSync(session), original);
  assert.equal(readJson(token).id_token_email, email);
  assert.ok(existsSync(join(home, '.gemini', 'config', 'hooks.json')));
});

test('sync discovers new T3 profiles only with hooks enabled and diagnoses unverified usage locally', async t => {
  const { home, env, inviteUri, opts } = await setupBoard(t);
  const invoke = async (...args) => (await run(process.execPath, [cli, ...args], opts)).stdout;
  const parent = join(env.T3CODE_HOME, 'userdata', 'providers', 'antigravity');
  const profile = (name) => {
    const root = join(parent, name.repeat(64));
    const dir = join(root, 'antigravity-acp', 'conversations');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'unverified.db'), '');
    return join(root, 'config', 'plugins', 'agy-family-sync');
  };
  const first = profile('a');
  await invoke('join', inviteUri, '--no-hook');
  await invoke('sync', '--no-probe');
  assert.ok(!existsSync(first));
  await invoke('hook', 'on');
  assert.ok(existsSync(first));
  const second = profile('b');
  await invoke('sync', '--dry-run', '--no-probe');
  assert.match(await invoke('hook', 'status'), /1\/2 profiles/);
  const doctor = async () => JSON.parse(await invoke('doctor', '--offline', '--json'));
  const before = await doctor();
  assert.ok(before.warnings.some(w => w.includes('T3 Code') && w.includes('未核实')));
  assert.equal(before.checks.find(c => c.id === 't3code').installed, 1);
  assert.ok(!existsSync(second), 'preview and diagnostics should not install plugins');
  await invoke('sync', '--no-probe');
  assert.ok(existsSync(second));
  assert.equal((await doctor()).checks.find(c => c.id === 't3code').installed, 2);
  const payload = JSON.parse(readFileSync(join(home, '.config', 'agy-family', 'last-payload.json'), 'utf8'));
  assert.equal(payload.skippedHostedSources, undefined);
  assert.equal(payload.buckets.length, 0);
  await invoke('leave', '--all');
  assert.ok(!existsSync(first) && !existsSync(second));
});

test('ACP registrations are local, honor --no-hook and preserve an existing registration after invalid input', async t => {
  const { home, invoke, email } = await nativeAcp(t);
  const profile = join(home, 'another profile');
  const data = join(profile, 'antigravity-cli');
  addStep(data, 218);
  writeFileSync(join(data, 'antigravity-oauth-token'), JSON.stringify({ id_token_email: email }));
  const plugin = join(profile, 'config', 'plugins', 'agy-family-sync');
  await invoke('acp', 'add', profile, '--no-hook');
  await invoke('hook', 'on');
  assert.equal(existsSync(plugin), false);
  assert.match((await invoke('acp', 'list')).stdout, /another profile.*scan only/);
  const preview = JSON.parse((await invoke('sync', '--dry-run', '--no-probe')).stdout);
  assert.deepEqual(preview.buckets.map(b => [b.source, b.inputTokens]), [['acp', 218]]);
  assert.equal(JSON.stringify(preview).includes('another profile'), false);
  await assert.rejects(invoke('acp', 'add', 'relative/path'));
  await assert.rejects(invoke('acp', 'add', profile, '--bad-option'));
  await assert.rejects(invoke('acp', 'remove', join(profile, 'not-registered')));
  assert.equal(readAcpProfiles(home)[0].noHook, true);
  await invoke('acp', 'add', profile);
  assert.ok(existsSync(plugin));
  await invoke('hook', 'off');
  assert.ok(!existsSync(plugin));
  await invoke('sync', '--no-probe');
  assert.ok(!existsSync(plugin));
  await invoke('hook', 'on');
  assert.ok(existsSync(plugin));
  await invoke('uninstall');
  assert.ok(!existsSync(plugin));
  assert.deepEqual(readAcpProfiles(home), []);
  assert.ok(existsSync(join(data, 'conversations', 'session.db')));
});

test('#68: a CLI join, a checked Stop and a manual sync expose distinct signals without any Hook input', async t => {
  const { home, email, native, invoke, trigger } = await nativeAcp(t);
  const latest = () => readJson(join(home, '.config', 'agy-family', 'last-payload.json')).diagnostics;
  assert.equal(latest().trigger, 'join');
  assert.equal(latest().preInvocationAt, null);
  await trigger('PreInvocation', native, { invocationNum: 0, email, lastUserInput: 'private fixture prompt' });
  addStep(native, 321);
  await trigger('Stop', native);
  const stop = latest();
  assert.equal(stop.trigger, 'stop');
  assert.ok(stop.preInvocationAt > 0 && stop.policyReceivedAt > 0);
  assert.deepEqual(Object.keys(stop).sort(), ['policyReceivedAt', 'preInvocationAt', 'trigger']);
  await invoke('sync', '--no-probe');
  assert.equal(latest().trigger, 'manual');
  assert.equal(latest().preInvocationAt, stop.preInvocationAt);
  const doctor = JSON.parse((await invoke('doctor', '--offline', '--json')).stdout);
  const signals = doctor.checks.find(c => c.id === 'memberships').memberships[0].diagnostics;
  assert.equal(signals.trigger, 'manual');
  assert.equal(signals.preInvocationAt, stop.preInvocationAt);
  assert.ok(signals.collectedAt && signals.uploadedAt && signals.policyReceivedAt);
  assert.doesNotMatch(JSON.stringify(signals), /fixture prompt|@|[\/\\]/);
});

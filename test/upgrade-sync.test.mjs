import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { joinFamilyBoard, readClientMemberships } from '../packages/cli/src/client-state.mjs';
import { adminApiRequest } from '../packages/cli/src/host.mjs';
import { cancelPendingSync, drainPendingSync, inspectPendingSyncQueue, readLastSyncError, recordLastSyncError, wakePendingSync } from '../packages/cli/src/pending-sync.mjs';
import { startNodeServer } from '../packages/server-node/src/server.mjs';
import { noteAutoSyncCompleted } from '../packages/core/src/sync-interval.mjs';
import { makeStepMetadata } from './fixtures/usage.mjs';
import { issueBoard } from './fixtures/issue-board.mjs';

function fixture(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'agy-upgrade-')));
  t.after(() => rm(home, { force: true, recursive: true, maxRetries: 6 }));
  const packages = join(home, 'install', 'packages');
  mkdirSync(packages, { recursive: true });
  for (const name of ['cli', 'core']) {
    cpSync(new URL('../packages/' + name, import.meta.url), join(packages, name), { recursive: true });
  }
  const install = version => {
    writeFileSync(join(home, 'install', 'package.json'), JSON.stringify({ version }));
    writeFileSync(join(packages, 'core', 'src', 'version.mjs'),
      "export const AGY_FAMILY_VERSION = '" + version + "';\nexport const RECENT_CLIENT_VERSIONS = [];\n");
  };
  install('0.6.55');
  const cliPath = join(packages, 'cli', 'bin', 'agy-family.mjs');
  const workerModule = pathToFileURL(join(packages, 'cli', 'src', 'pending-sync.mjs')).href;
  return { home, cliPath, install, workerModule };
}

test('#74: a new Stop or startup recovery takes over a live older worker and drains its turn exactly once', async t => {
  const { home, cliPath, workerModule } = fixture(t);
  const old = await import(workerModule);
  for (const enqueue of [false, true]) {
    const workers = [];
    const cfg = { id: 'primary', url: 'https://board.test', token: 'fixture' };
    const options = { home, cliPath, cfg, spawnFn(_exe, args) {
      workers.push(args[2]);
      return { pid: process.pid, unref() {} };
    } };
    old.wakePendingSync({ ...options, enqueue: true });
    assert.equal(inspectPendingSyncQueue({ home }).workerAlive, true);
    wakePendingSync({ ...options, enqueue });
    wakePendingSync(options);
    old.wakePendingSync(options);
    assert.equal(workers.length, 2, 'exactly one replacement process');
    const uploads = [];
    const drain = (worker, version) => ({ home, worker, getConfig: () => cfg, now: () => enqueue ? 500_000 : 100_000,
      sync: async () => { uploads.push(version); return { usageSyncComplete: true }; } });
    await old.drainPendingSync(drain(workers[0], 'old'));
    await drainPendingSync(drain(workers[1], 'current'));
    assert.deepEqual(uploads, ['current']);
    assert.equal(inspectPendingSyncQueue({ home }), null);
  }
});

async function cliFixture(t) {
  const f = fixture(t);
  const { home, cliPath } = f;
  const server = await startNodeServer({ host: '127.0.0.1', port: 0, dbPath: ':memory:', adminKey: 'fixture',
    envDefaults: { disableUpdateCheck: true } });
  t.after(async () => { cancelPendingSync(home); await server.close(); });
  const url = 'http://127.0.0.1:' + server.port;
  const admin = (path, body) => adminApiRequest({ url, adminKey: 'fixture', path: '/api/admin/' + path,
    method: body ? 'POST' : 'GET', body });
  const email = 'member@example.test';
  const dir = join(home, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(home, '.gemini', 'jetski-standalone-oauth-token'), JSON.stringify({ id_token_email: email }));
  const db = new DatabaseSync(join(dir, 'test.db'));
  try {
    db.exec('CREATE TABLE steps (step_type INTEGER, status INTEGER, metadata BLOB)');
    db.prepare('INSERT INTO steps VALUES(15,3,?)').run(makeStepMetadata({ tsMs: Date.now() - 1000 }));
  } finally { db.close(); }
  const { inviteUri } = await admin('members', { name: 'Alice', email, usageSince: null });
  await joinFamilyBoard(inviteUri, { home });
  const [cfg] = readClientMemberships(home).memberships;
  const env = {
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, PATH: '',
    ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec } : {}),
    AGY_TEST_PROFILE: home, AGY_TEST_BOARD_ORIGIN: url,
    NODE_OPTIONS: '--import=' + new URL('./fixtures/upgrade-cli.mjs', import.meta.url).href,
  };
  const run = (...args) => promisify(execFile)(process.execPath, [cliPath, ...args], { cwd: home, env, timeout: 15_000 });
  return { ...f, cfg, run, overview: () => admin('overview') };
}

async function waitFor(check) {
  const until = Date.now() + 10_000;
  do {
    if (await check()) return;
    await delay(40);
  } while (Date.now() < until);
  assert.fail('timed out waiting for the upgraded CLI');
}

test('#74: the hook refresh invoked by an older updater takes over queued work without another Stop', async t => {
  const { home, cfg, cliPath, workerModule, run, install, overview } = await cliFixture(t);
  await run('hook', 'on');
  const old = await import(workerModule);
  old.wakePendingSync({ home, cfg, cliPath, enqueue: true, spawnFn: () => ({ pid: process.pid, unref() {} }) });
  install('0.7.31');
  await run('hook', 'on');
  assert.notEqual(inspectPendingSyncQueue({ home })?.pid, process.pid);
  assert.notEqual(inspectPendingSyncQueue({ home })?.pid, null, 'the replacement must start');
  await waitFor(() => !inspectPendingSyncQueue({ home }));
  const { members: [member], integrityEvents } = await overview();
  assert.equal(member.versionReports[0].version, '0.7.31');
  assert.equal(integrityEvents.filter(e => e.kind === 'version.downgrade').length, 0);
});

test('#74: manual --no-probe sync retires the older lease even after a direct npm install, preview is read-only', async t => {
  const { home, cfg, cliPath, workerModule, run, install } = await cliFixture(t);
  await run('hook', 'on');
  const old = await import(workerModule);
  old.wakePendingSync({ home, cfg, cliPath, enqueue: true, spawnFn: () => ({ pid: process.pid, unref() {} }) });
  install('0.7.31');
  await run('sync', '--no-probe', '--dry-run');
  assert.equal(inspectPendingSyncQueue({ home })?.pid, process.pid);
  await run('sync', '--no-probe', '--group', '1');
  assert.notEqual(inspectPendingSyncQueue({ home })?.pid, process.pid);
  assert.notEqual(inspectPendingSyncQueue({ home })?.pid, null);
  await run('hook', 'off');
  assert.equal(inspectPendingSyncQueue({ home }), null);
});

test('#74: a sleeping worker notices a package replacement before uploading and preserves the due turn', async t => {
  const { home, cliPath, workerModule, install } = fixture(t);
  const old = await import(workerModule);
  const cfg = { id: 'primary', url: 'https://board.test', token: 'fixture' };
  const launches = [];
  const spawnFn = (_exe, args) => {
    launches.push(args);
    return { pid: process.pid, unref() {} };
  };
  let clock = 100_000;
  noteAutoSyncCompleted({ home, now: clock });
  old.wakePendingSync({ home, cfg, cliPath, enqueue: true, spawnFn });
  const uploads = [];
  const options = { home, cliPath, spawnFn, getConfig: () => cfg, now: () => clock,
    wait: async ms => {
      clock += ms;
      install('0.7.31');
      assert.ok(clock < 500_000, 'upgraded job must eventually run');
    } };
  await old.drainPendingSync({ ...options, worker: launches[0][2], sync: async () => {
    uploads.push('stale');
    return { usageSyncComplete: true };
  } });
  assert.deepEqual(uploads, []);
  assert.equal(launches.length, 2);
  assert.equal(launches[1][3], 'primary');
  await drainPendingSync({ ...options, cliPath: '', worker: launches[1][2], sync: async () => {
    uploads.push(clock);
    return { usageSyncComplete: true };
  } });
  assert.deepEqual(uploads, [280_000]);
  assert.equal(inspectPendingSyncQueue({ home }), null);
});

test('#74: sync --watch uses the replacement CLI at the next tick and preserves its trigger', async t => {
  const { run, install, overview } = await cliFixture(t);
  const watcher = run('sync', '--watch', '--no-probe', '--group', '1');
  const stopped = watcher.catch(err => err);
  let output = '';
  watcher.child.stdout.on('data', chunk => { output += chunk; });
  try {
    await waitFor(() => output.includes('Watching local usage every 180s'));
    assert.equal((await overview()).members[0].versionReports[0].version, '0.6.55');
    install('0.7.31');
    await waitFor(() => output.split('✓ Synced').length >= 3);
    const { members: [member] } = await overview();
    assert.equal(member.versionReports[0].version, '0.7.31');
    assert.equal(member.devices[0].diagnostics.trigger, 'watch');
  } finally {
    watcher.child.kill();
    await stopped;
  }
});

test('#74: a late older upload cannot replace the confirmed version or its receipt time, other devices stay independent', async t => {
  const { add, sync, api, advance, now } = issueBoard(t);
  const member = await add('Alice');
  const submit = (version, deviceId = 'pc-aaaa') => sync(member, {
    deviceId, client: { kind: 'cli', version }, incompleteSync: false, diagnostics: { trigger: 'manual' },
  });
  await submit('0.7.30');
  advance(1000);
  await submit('0.7.31');
  const confirmed = now();
  advance(180_000);
  await submit('0.7.30');
  const overview = await api('admin/overview');
  const [alice] = overview.members;
  assert.equal(alice.devices[0].clientVersion, '0.7.31');
  assert.equal(alice.last_client_version, '0.7.31');
  assert.equal(alice.versionReports[0].version, '0.7.31');
  assert.equal(alice.versionReports[0].observedAt, confirmed);
  assert.equal(overview.integrityEvents.filter(e => e.kind === 'version.downgrade').length, 1, 'manual downgrade still warns');
  advance(1000);
  await submit('0.7.28', 'other-bbbb');
  const [updated] = (await api('admin/overview')).members;
  assert.equal(updated.last_client_version, '0.7.28');
  assert.equal(updated.versionReports.find(r => r.suffix === 'bbbb').version, '0.7.28');
  assert.equal(updated.versionReports.find(r => r.suffix === 'aaaa').version, '0.7.31');
});

test('#74: a single delayed background report after a newer manual receipt is informational, a repeat still warns', async t => {
  for (const trigger of ['stop', 'retry', 'watch']) {
    const { add, sync, api, advance, now } = issueBoard(t);
    const member = await add('Alice');
    const send = (version, trigger) => sync(member, {
      client: { kind: 'cli', version }, incompleteSync: false, diagnostics: { trigger },
    });
    await send('0.7.30', 'stop');
    advance(5000);
    await send('0.7.31', 'manual');
    const confirmedAt = now();
    advance(180_100);
    assert.equal((await send('0.7.30', trigger)).ok, true);
    const { members: [alice], integrityEvents } = await api('admin/overview');
    assert.equal(alice.last_client_version, '0.7.31');
    assert.equal(alice.versionReports[0].version, '0.7.31');
    assert.equal(alice.versionReports[0].observedAt, confirmedAt);
    assert.deepEqual(integrityEvents.map(e => [e.kind, e.severity]), [['version.overlap', 'info']]);
    assert.equal((await api('board?period=7d')).members[0].integrityFlags7d, 0);
    advance(1000);
    await send('0.7.30', trigger);
    const next = await api('admin/overview');
    assert.equal(next.integrityEvents.filter(e => e.kind === 'version.downgrade' && e.severity === 'warn').length, 1);
  }
});

test('#74: a reported background trigger cannot excuse an out-of-window, cross-kind or legacy downgrade', async t => {
  for (const [version, kind, age, previous] of [
    ['0.7.30', 'cli', 211_000, 'manual'],
    ['0.7.30', 'extension', 5000, 'manual'],
    ['0.7.28', 'cli', 5000, 'manual'],
    ['0.7.30', 'cli', 5000, 'stop'],
  ]) {
    const { add, sync, api, advance } = issueBoard(t);
    const member = await add('Alice');
    await sync(member, { client: { kind: 'cli', version: '0.7.31' }, diagnostics: { trigger: previous } });
    advance(age);
    const old = { client: { kind, version }, diagnostics: { trigger: 'stop' } };
    await sync(member, old);
    advance(1000);
    await sync(member, old);
    assert.deepEqual((await api('admin/overview')).integrityEvents.map(e => [e.kind, e.severity]),
      [['version.downgrade', 'warn']], version + ' / ' + kind + ' / ' + age);
  }
});

test('#74: a late error from an invalidated worker cannot poison a recoverable turn after a failed launch', async t => {
  const { home, cliPath, workerModule } = fixture(t);
  const old = await import(workerModule);
  const cfg = { url: 'https://board.test', token: 'fixture' };
  let worker;
  const options = { home, cliPath, cfg, spawnFn: (_exe, args) => {
    worker = args[2];
    return { pid: process.pid, unref() {} };
  } };
  old.wakePendingSync({ ...options, enqueue: true });
  await old.drainPendingSync({ home, worker, getConfig: () => cfg, sync: async () => {
    wakePendingSync({ ...options, spawnFn: () => { throw new Error('launch failed'); } });
    throw new Error('stale upload failed');
  } });
  assert.equal(readLastSyncError({ home }), null);
  assert.equal(inspectPendingSyncQueue({ home }).workerAlive, false);
  assert.equal(inspectPendingSyncQueue({ home }).failures, 0);
  wakePendingSync(options);
  await drainPendingSync({ home, worker, getConfig: () => cfg,
    wait: async () => { throw new Error('unexpected additional retry interval'); },
    now: () => Date.now() + 200_000,
    sync: async () => ({ usageSyncComplete: true }) });
  assert.equal(inspectPendingSyncQueue({ home }), null);
});

test('#74: a partially replaced installation waits for matching runtime files before starting a successor', async t => {
  const { home, cliPath, workerModule, install } = fixture(t);
  const old = await import(workerModule);
  const cfg = { url: 'https://board.test', token: 'fixture' };
  const workers = [];
  const spawnFn = (_exe, args) => {
    workers.push(args[2]);
    return { pid: process.pid, unref() {} };
  };
  old.wakePendingSync({ home, cliPath, cfg, spawnFn, enqueue: true });
  writeFileSync(join(home, 'install', 'package.json'), JSON.stringify({ version: '0.7.31' }));
  let waits = 0;
  await old.drainPendingSync({ home, cliPath, worker: workers[0], getConfig: () => cfg, spawnFn,
    sync: () => assert.fail('no outdated payload'),
    wait: async () => {
      assert.equal(workers.length, 1);
      assert.equal(++waits, 1);
      install('0.7.31');
    } });
  assert.equal(waits, 1);
  assert.equal(workers.length, 2);
});

test('#77: a new proxy takes over a live retry, keeps the queued turn and never logs proxy credentials', async t => {
  const { home, cliPath } = fixture(t);
  const cfg = { url: 'https://board.test', token: 'fixture' };
  const workers = [];
  const launch = (port, enqueue) => wakePendingSync({ home, cfg, cliPath, enqueue,
    env: { HTTPS_PROXY: 'http://fixture:proxy-password@127.0.0.1:' + port, NODE_USE_ENV_PROXY: '1' },
    spawnFn(_exe, args, opts) {
      assert.doesNotMatch(args.join(' '), /proxy-password|127\.0\.0\.1/);
      workers.push({ token: args[2], proxy: opts.env.HTTPS_PROXY });
      return { pid: process.pid, unref() {} };
    } });
  let now = 500_000;
  const options = { home, getConfig: () => cfg, now: () => now };
  launch(11201, true);
  launch(11201, true);
  assert.equal(workers.length, 1);
  await drainPendingSync({ ...options, worker: workers[0].token, sync: async () => {
    const cause = Object.assign(new Error('connect ECONNREFUSED http://u:proxy-password@127.0.0.1:11201'), { code: 'ECONNREFUSED' });
    throw new TypeError('fetch failed', { cause });
  }, wait: async () => {
    const failure = readLastSyncError({ home });
    assert.equal(failure.code, 'ECONNREFUSED');
    assert.match(failure.message, /ECONNREFUSED/);
    assert.doesNotMatch(failure.message, /proxy-password|127\.0\.0\.1/);
    launch(11201, false);
    assert.equal(workers.length, 1);
    launch(11202, false);
    launch(11202, true);
    assert.equal(workers.length, 2);
    assert.match(workers[1].proxy, /:11202$/);
    now += 200_000;
  } });
  let uploads = 0;
  await drainPendingSync({ ...options, worker: workers[1].token, sync: async () => {
    uploads++;
    return { usageSyncComplete: true };
  } });
  assert.equal(uploads, 1);
  assert.equal(inspectPendingSyncQueue({ home }), null);
  assert.equal(readLastSyncError({ home }), null);
});

test('#77: a Stop can replace a stale proxy before failure and the old ACK cannot erase it', async t => {
  const { home, cliPath } = fixture(t);
  const cfg = { url: 'https://board.test', token: 'fixture' };
  const workers = [];
  const stop = env => wakePendingSync({ home, cliPath, cfg, enqueue: true, env, spawnFn(_exe, args) {
    workers.push(args[2]);
    return { pid: process.pid, unref() {} };
  } });
  const env = { http_proxy: 'http://localhost:1234', NODE_USE_ENV_PROXY: '1' };
  stop(env);
  await drainPendingSync({ home, worker: workers[0], getConfig: () => cfg, sync: async () => {
    stop({ ...env, no_proxy: 'board.test' });
    assert.equal(workers.length, 2);
    return { usageSyncComplete: true };
  }, wait: async () => assert.fail('old worker did not release the queue') });
  assert.equal(inspectPendingSyncQueue({ home }).workerAlive, true);
  stop({ ...env, NODE_USE_ENV_PROXY: '0' });
  stop({ ...env, http_proxy: 'http://localhost:5678', NODE_USE_ENV_PROXY: '0' });
  assert.equal(workers.length, 3, 'changing an explicitly disabled proxy is a no-op');
});

test('#77: nested fetch diagnostics keep useful error codes while omitting untrusted cause text', t => {
  const { home } = fixture(t);
  for (const code of ['ENOTFOUND', 'UND_ERR_CONNECT_TIMEOUT', 'CERT_HAS_EXPIRED']) {
    const nested = Object.assign(new Error('private-host Bearer very.secret'), { code });
    const error = new TypeError('fetch failed', { cause: new AggregateError([nested], 'private-host') });
    recordLastSyncError({ home, error });
    const saved = readLastSyncError({ home });
    assert.equal(saved.code, code);
    assert.ok(saved.message.includes(code));
    assert.doesNotMatch(saved.message, /private-host|very.secret/);
  }
  recordLastSyncError({ home, error: Object.assign(new Error('request failed'), { status: 503 }) });
  assert.equal(readLastSyncError({ home }).code, 'HTTP_503');
});

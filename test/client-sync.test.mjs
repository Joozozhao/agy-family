import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { fetchBoardSummary, fetchMemberLockStatus, pushSyncPayload, requestWebLoginTicket, fetchMemberIdentity, pushMasterQuotaToServer,
  hashEmailSha256, diffSyncBuckets, encodeInviteUri, HOUR_MS } from '../packages/core/src/index.mjs';
import { adminApiRequest, savedBoardCredentials, upsertHostEntry } from '../packages/cli/src/host.mjs';
import { clientConfigDir, joinFamilyBoard, pushClientSync, writeLockStateFromSyncResult } from '../packages/cli/src/client-state.mjs';
import { startNodeServer } from '../packages/server-node/src/server.mjs';
import { makeStepMetadata } from './fixtures/usage.mjs';

const runNode = promisify(execFile);
const cli = fileURLToPath(new URL('../packages/cli/bin/agy-family.mjs', import.meta.url));
const preload = new URL('./fixtures/isolated-cli.mjs', import.meta.url).href;
function safeRmDir(dir) {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    setImmediate(() => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
    });
  }
}
function profile(t) {
  const home = mkdtempSync(join(tmpdir(), 'agf-client-'));
  t.after(() => safeRmDir(home));
  mkdirSync(clientConfigDir(home), { recursive: true });
  return home;
}
function runCli(home, origin, args, input = '') {
  const run = runNode(process.execPath, ['--import', preload, cli, ...args], {
    env: { ...process.env, ORCA_USER_DATA_PATH: join(home, 'orca'), T3CODE_HOME: join(home, '.t3'),
      GEMINI_HOME: join(home, '.gemini'), USERPROFILE: home, AGY_TEST_PROFILE: home, AGY_TEST_BOARD_ORIGIN: origin, AGY_FAMILY_ADMIN_KEY: 'ambient-test' },
  });
  run.child.stdin.end(input);
  return run;
}

test('#71: concurrent hook-run processes suppress only repeated desktop messages and keep prompts private', async (t) => {
  const home = profile(t);
  const dir = clientConfigDir(home);
  const cfg = { url: 'https://board.test', memberId: 'A', token: 'fixture' };
  writeFileSync(join(dir, 'client.json'), JSON.stringify(cfg));
  const lock = { locked: true, source: 'auto-quota', lockedPools: ['gemini'] };
  writeLockStateFromSyncResult({ syncedAt: Date.now(), member: { id: cfg.memberId, lock } }, { home, cfg });
  const payload = {
    invocationNum: 0, modelName: 'Gemini 4 Neon', lastUserInput: 'private queued text',
    conversationId: 'private-thread-71', transcriptPath: join(home, '.gemini', 'antigravity', 'brain', 'private-thread-71', 'transcript.jsonl'),
  };
  const fire = async changes => {
    const { stdout } = await runCli(home, '', ['hook-run', 'pre-invocation'], JSON.stringify({ ...payload, ...changes }));
    return JSON.parse(stdout);
  };
  const burst = await Promise.all(Array.from({ length: 4 }, (_, i) => fire({ initialNumSteps: i })));
  assert.ok(burst.every(r => r.terminationBehavior === 'terminate'));
  assert.equal(burst.filter(r => r.injectSteps?.length).length, 1);
  assert.match((await fire({ conversationId: 'other-thread' })).injectSteps[0].errorMessage.userMessage, /Gemini/);
  assert.match((await fire({ lastUserInput: 'another request' })).injectSteps[0].errorMessage.userMessage, /Gemini/);
  assert.deepEqual(await fire({ modelName: 'Claude Opus' }), {});
  assert.deepEqual(await fire({}), { terminationBehavior: 'terminate' });
  for (const file of readdirSync(dir, { withFileTypes: true })) {
    if (!file.isFile()) continue;
    const data = readFileSync(join(dir, file.name));
    for (const secret of [payload.lastUserInput, payload.conversationId, payload.transcriptPath]) {
      assert.equal(data.includes(secret), false, 'no raw hook input in ' + file.name);
    }
  }
});

test('login help is shared by members and managers and never starts sign-in', async (t) => {
  const home = profile(t);
  const { stdout } = await runCli(home, '', ['--help']);
  assert.match(stdout.split('Join a Family Group')[0], /agy-family login\s+.*optional/i);
  assert.doesNotMatch(stdout, /agy-family master login/);
  for (const args of [['login', '--help'], ['master', 'login', '-h']]) {
    const help = await runCli(home, '', args);
    assert.match(help.stdout, /agy-family login/);
  }
});

test('login and the original manager alias use the same local sign-in without binding a board',
  { skip: process.platform === 'win32' }, async (t) => {
    const home = profile(t);
    const agy = join(home, 'agy');
    const log = join(home, 'calls');
    writeFileSync(agy, `#!/bin/sh
echo "$*" >> "${log}"
case "$*" in
  --version) echo 1.5.31 ;;
  login) test "$AGY_CLI_FORCE_FILE_TOKEN_STORAGE" = 1 && touch "$HOME/signed-in" ;;
  "login --status")
    if [ ! -f "$HOME/signed-in" ]; then echo 'Error: not signed in' >&2; exit 1; fi
    if [ "$HOME" = "${home}" ]; then echo 'Signed in as personal@example.test (Google OAuth).'; exit 0; fi
    echo 'Signed in as member@example.test (Google OAuth).' ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
    for (const args of [['login'], ['master', 'login']]) {
      const { stdout } = await runNode(process.execPath, [cli, ...args], {
        env: { HOME: home, AGY_BIN: agy, PATH: '/usr/bin:/bin' },
      });
      assert.match(stdout, /me\*\*\*@example\.test/);
      assert.doesNotMatch(stdout, /member@example\.test/);
    }
    const calls = readFileSync(log, 'utf8').trim().split('\n');
    assert.equal(calls.filter(line => line === 'login').length, 2);
    assert.equal(existsSync(join(home, 'signed-in')), false);
    for (const name of ['master.json', 'client.json', 'host.json', 'active-account.json']) {
      assert.equal(existsSync(join(clientConfigDir(home), name)), false);
    }
    const local = (...args) => runNode(process.execPath, [cli, ...args], {
      env: { HOME: home, AGY_BIN: agy, PATH: '/usr/bin:/bin' },
    });
    writeFileSync(join(home, 'signed-in'), 'default');
    await local('master', 'bind', '--yes', '--no-hook');
    const master = JSON.parse(readFileSync(join(clientConfigDir(home), 'master.json'), 'utf8'));
    assert.equal(master.emailHash, hashEmailSha256('member@example.test'));
    assert.match((await local('master','status','--no-probe')).stdout, /Independent.*me\*\*\*@example.test/);
    await local('master','unlink');
    assert.match((await local('login','--status')).stdout, /No independent/);
    assert.ok(existsSync(join(home,'signed-in')));
    rmSync(join(home, 'signed-in'));
    assert.match((await local('master', 'status')).stdout, /Official agy.*no-cli-login.*agy-family login/);
    assert.equal(existsSync(join(home, 'signed-in')), false);
  });

test('multiple saved quota accounts require an explicit binding or logout target', {
  skip: process.platform === 'win32',
}, async t => {
  const home = profile(t);
  const agy = join(home, 'agy');
  const selected = join(home, 'selected');
  writeFileSync(agy, `#!/bin/sh
case "$*" in
  --version) echo 1.5.30 ;;
  login) test "$AGY_CLI_FORCE_FILE_TOKEN_STORAGE" = 1 && cp "${selected}" "$HOME/identity" ;;
  "login --status")
    if [ ! -f "$HOME/identity" ]; then echo 'Error: not signed in' >&2; exit 1; fi
    echo "Signed in as $(cat "$HOME/identity") (Google OAuth)." ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  const local = (...args) => runNode(process.execPath, [cli, ...args], {
    env: { HOME: home, AGY_BIN: agy, PATH: '/usr/bin:/bin' },
  });
  for (const email of ['owner@example.test', 'member@example.test']) {
    writeFileSync(selected, email);
    await local('login');
  }
  const states = (await local('login', '--status')).stdout;
  assert.match(states, /ow\*\*\*@example.test · verified/);
  assert.match(states, /me\*\*\*@example.test · verified/);
  assert.doesNotMatch(states, /owner@|member@/);
  await assert.rejects(local('master', 'bind', '--yes', '--no-hook'), /Multiple quota sign-ins/);
  await assert.rejects(local('logout'), /Multiple sign-ins/);
  await local('logout', '--email', 'MEMBER@example.test');
  const remaining = (await local('master', 'status')).stdout;
  assert.match(remaining, /Independent.*ow\*\*\*@example.test · verified/);
  assert.doesNotMatch(remaining, /me\*\*\*|no-cli-login/);
  await local('logout', '--all');
  assert.equal(existsSync(join(clientConfigDir(home), 'quota-profiles')), false);
  assert.match((await local('login', '--status')).stdout, /No independent/);
  writeFileSync(join(home, 'identity'), 'personal@example.test');
  await local('login');
  await local('uninstall');
  assert.equal(existsSync(join(clientConfigDir(home), 'quota-profiles')), false);
  assert.equal(existsSync(join(clientConfigDir(home), 'quota-profiles.lock.db')), false);
  assert.equal(readFileSync(join(home, 'identity'), 'utf8'), 'personal@example.test');
});

// This local server records only fixture requests. All boards share an origin but
// have different base paths, including one that differs only in path case.
test('CLI credentials follow the complete selected board URL and explicit keys work', async (t) => {
  const home = profile(t);
  const requests = [];
  const server = createServer((req, res) => {
    requests.push({ path: req.url, headers: req.headers });
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify({
        ok: true,
        summary: {},
        members: [],
        scope: 'member',
        ticket: 'agt_0123456789abcdef0123456789abcdef',
      }),
    );
  });
  await new Promise((ready) => server.listen(0, '127.0.0.1', ready));
  t.after(() => new Promise((done) => { server.closeAllConnections?.(); server.close(done); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const a = `${origin}/team`, b = `${origin}/Team`, other = `${origin}/other`;
  const hosts = { active: 'a', hosts: [{ id: 'a', url: `${a}/`, adminKey: 'a-key' }, { id: 'b', url: b, adminKey: 'b-key' }] };
  writeFileSync(join(clientConfigDir(home), 'hosts.json'), JSON.stringify(hosts));
  writeFileSync(join(clientConfigDir(home), 'client.json'), JSON.stringify({ url: `${a}/`, token: 'member-a', viewKey: 'view-a' }));
  for (const args of [['invite', 'New'], ['open', '--link'], ['open', '--joined', '--link'], ['master', 'set'], ['status']]) {
    await assert.rejects(runCli(home, origin, [...args, '--url', other]));
  }
  assert.equal(requests.length, 0);
  await runCli(home, origin, ['status', '--group', 'b']);
  await runCli(home, origin, ['open', '--link', '--url', `${b}/`]);
  await runCli(home, origin, ['master', 'set', '--url', b, '--gemini-5h', '50']);
  for (const r of requests) {
    assert.ok(r.path.startsWith('/Team/'));
    assert.equal(r.headers['x-admin-key'], 'b-key');
    assert.equal(r.headers.authorization, undefined);
    assert.equal(r.headers['x-view-key'], undefined);
    assert.equal(r.path.includes('view-a'), false);
  }
  await runCli(home, origin, ['status', '--url', a]);
  assert.equal(requests.at(-1).headers.authorization, 'Bearer member-a');
  assert.equal(requests.at(-1).headers['x-view-key'], 'view-a');
  await runCli(home, origin, ['invite', 'New', '--url', other, '--admin-key', 'explicit', '--json']);
  assert.equal(requests.at(-1).headers['x-admin-key'], 'explicit');
  await runCli(home, origin, ['status', '--url', other, '--view-key', 'view-other']);
  assert.equal(requests.at(-1).headers['x-view-key'], 'view-other');
  assert.equal(requests.at(-1).headers.authorization, undefined);
  upsertHostEntry({ id: 'b', url: other }, { home });
  assert.equal(savedBoardCredentials(other, { home }).adminKey, '');
});

test('board API clients disallow redirects on every authenticated request', async () => {
  let calls = 0;
  const fetchFn = async (_url, options) => {
    calls++;
    assert.equal(options.redirect, 'error');
    return Response.json({
      authenticated: true,
      memberId: 'member',
      expectedEmailHash: null,
      ok: true,
      acceptedBuckets: 0,
      ticket: 'agt_0123456789abcdef0123456789abcdef',
    });
  };
  const opts = { url: 'https://board.test/group', token: 'fixture-member', adminKey: 'fixture-admin', fetchFn };
  await adminApiRequest({ ...opts, path: '/api/admin/overview' });
  await pushMasterQuotaToServer({ ...opts, quota: {} });
  await fetchBoardSummary(opts);
  await requestWebLoginTicket(opts);
  await fetchMemberIdentity(opts);
  await fetchMemberLockStatus(opts);
  await pushSyncPayload({ ...opts, payload: { buckets: [] } });
  assert.equal(calls, 7);
});

test('both join commands preserve private offsets across token rotations and reset them for another member', async (t) => {
  const home = profile(t);
  const server = await startNodeServer({ dbPath: ':memory:', port: 0, host: '127.0.0.1', adminKey: 'test' });
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.port}`;
  const admin = (path, body) => adminApiRequest({ url: origin, adminKey: 'test', path: `/api/admin/members${path}`, method: 'POST', body });
  const email = 'family@example.test';
  const first = await admin('', { name: 'Alice', email, usageSince: null });
  const dir = join(home, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(dir, { recursive: true });
  const active = (addr) => writeFileSync(join(home, '.gemini', 'jetski-standalone-oauth-token'), JSON.stringify({ id_token_email: addr }));
  const tsMs = Date.now() - 60_000;
  const db = new DatabaseSync(join(dir, 'usage.db'));
  t.after(() => db.close());
  db.exec('CREATE TABLE steps (step_type INTEGER, status INTEGER, metadata BLOB)');
  const add = (input) => db.prepare('INSERT INTO steps VALUES (15, 3, ?)').run(makeStepMetadata({ tsMs, input }));
  const total = async (id) => (await server.db.get('SELECT SUM(input_tokens) AS n FROM usage_buckets WHERE member_id = ?', [id])).n;
  const joinViaHook = async (invite) => {
    const input = '\uFEFF' + JSON.stringify({ lastUserInput: `/family join ${invite}`, invocationNum: 0 });
    const { stdout } = await runCli(home, origin, ['hook-run', 'pre-invocation'], input);
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.terminationBehavior, 'terminate');
    assert.match(parsed.injectSteps[0].errorMessage.userMessage, /已加入家庭组/);
  };
  active(email);
  add(100);
  await runCli(home, origin, ['join', first.inviteUri, '--no-hook']);
  assert.equal(await total(first.member.id), 100);
  active('private@example.test');
  add(200);
  await runCli(home, origin, ['sync', '--no-probe']);
  active(email);
  const rotate = () => admin(`/${first.member.id}/rotate`);
  // Both legacy formats omit the member ID and the bound account hash. A
  // different display name must not affect the persisted attribution ledger.
  const second = await rotate();
  await runCli(home, origin, ['join', origin, second.token, '--no-hook']);
  assert.equal(await total(first.member.id), 100);
  const third = await rotate();
  await joinViaHook(encodeInviteUri({ url: origin, token: third.token, memberName: 'Old name' }));
  assert.equal(await total(first.member.id), 100);
  await assert.rejects(runCli(home, origin, ['join', first.inviteUri, '--no-hook']));
  const cfg = JSON.parse(readFileSync(join(clientConfigDir(home), 'client.json')));
  assert.equal(cfg.token, third.token);
  assert.equal(cfg.expectedEmailHash, hashEmailSha256(email));
  assert.equal(cfg.memberId, first.member.id);
  const different = await admin('', { name: 'Alice', email, usageSince: null });
  await joinViaHook(different.inviteUri);
  assert.equal(await total(different.member.id), 300);
  assert.equal(await total(first.member.id), 100);
});

test('legacy board verifies binding with a metadata-only heartbeat before the join scan', async () => {
  const calls = [];
  const expectedEmailHash = hashEmailSha256('family@example.test');
  const identity = await fetchMemberIdentity({ url: 'https://board.test', token: 'fixture', deviceId: 'device', fetchFn: async (url, opts) => {
    calls.push(new URL(url).pathname);
    if (url.endsWith('/me')) return Response.json({ authenticated: true, memberId: 'm', memberName: 'M' });
    const payload = JSON.parse(opts.body);
    assert.match(payload.client.version, /^\d+\.\d+\.\d+$/);
    assert.deepEqual(payload, { deviceId: 'device', client: { kind: 'cli', version: payload.client.version }, incompleteSync: true, buckets: [] });
    return Response.json({ ok: true, acceptedBuckets: 0, member: { id: 'm', expectedEmailHash } });
  } });
  assert.deepEqual(calls, ['/api/auth/me', '/api/sync']);
  assert.equal(identity.expectedEmailHash, expectedEmailHash);
});

test('batch checkpoints survive a partial sync and retry only outstanding buckets, including snapshot metadata once', async (t) => {
  const home = profile(t);
  const cfg = { url: 'https://board.test', token: 'test' };
  const buckets = Array.from({ length: 1004 }, (_, i) => ({ hourMs: i * HOUR_MS, source: 'cli', model: 'Test', inputTokens: i, steps: 1 }));
  const diff = diffSyncBuckets(buckets);
  const payload = { syncMode: 'full', buckets, client: { kind: 'cli' }, deviceId: 'device', account: { status: 'unbound' },
    odometer: { allTimeSteps: 1004 }, subscriptionQuota: { observedAt: 1 } };
  const sent = [];
  const fetchFn = async (_url, opts) => {
    const body = JSON.parse(opts.body);
    sent.push(body);
    if (sent.length === 2) return Response.json({ error: 'untrusted command', minClientVersion: '3.0.0; bad' }, { status: 426 });
    return Response.json({ ok: true, acceptedBuckets: body.buckets.length, integrityBlocked: 1,
      member: { id: 'm', count: sent.length }, masterQuotaUpdated: Boolean(body.subscriptionQuota) });
  };
  const checkpoint = () => JSON.parse(readFileSync(join(clientConfigDir(home), 'synced-hashes.json')));
  await assert.rejects(pushClientSync({ cfg, home, payload, nextSyncedHashes: diff.nextSyncedHashes, fetchFn }), err => {
    assert.equal(err.status, 426);
    assert.match(err.message, /agy-family --version.*agy-family update.*agy-family sync/);
    assert.doesNotMatch(err.message, /bad|untrusted/);
    return true;
  });
  assert.deepEqual(sent.map((b) => b.buckets.length), [1000, 4]);
  assert.deepEqual(checkpoint(), diffSyncBuckets(buckets.slice(0, 1000)).nextSyncedHashes);
  assert.equal(sent[0].odometer, undefined);
  assert.equal(sent[0].subscriptionQuota, undefined);
  const pending = diffSyncBuckets(buckets, checkpoint());
  await pushClientSync({ cfg, home, payload: { ...payload, buckets: pending.buckets, syncMode: 'delta' }, nextSyncedHashes: pending.nextSyncedHashes, fetchFn });
  assert.equal(sent[2].buckets.length, 4);
  assert.deepEqual(sent[2].odometer, payload.odometer);
  assert.deepEqual(sent[2].subscriptionQuota, payload.subscriptionQuota);
  assert.deepEqual(checkpoint(), diff.nextSyncedHashes);
  const result = await pushSyncPayload({ ...cfg, payload, fetchFn });
  assert.equal(result.acceptedBuckets, 1004);
  assert.equal(result.integrityBlocked, 2);
  assert.equal(result.masterQuotaUpdated, true);
  assert.equal(result.member.count, sent.length);
  assert.ok(sent.every((body) => body.deviceId === 'device' && body.client.kind === 'cli' && body.account.status === 'unbound'));
  const partial = (reply) => pushClientSync({
    cfg, home, payload: { ...payload, buckets: buckets.slice(0, 2) },
    nextSyncedHashes: diffSyncBuckets(buckets.slice(0, 2)).nextSyncedHashes,
    fetchFn: async () => Response.json({ ok: true, ...reply }),
  });
  assert.equal((await partial({ acceptedBuckets: 0, pausedByAccountMismatch: true })).pausedByAccountMismatch, true);
  assert.deepEqual(checkpoint(), diff.nextSyncedHashes);
  await assert.rejects(partial({ acceptedBuckets: 3 }), /acknowledgement/);
  assert.deepEqual(checkpoint(), diff.nextSyncedHashes);
  await partial({ acceptedBuckets: 1 }); // Legacy response identifies no individual bucket.
  assert.deepEqual(checkpoint(), {});
  await partial({ acceptedBuckets: 1, acceptedBucketIndexes: [1] });
  assert.deepEqual(checkpoint(), diffSyncBuckets([buckets[1]]).nextSyncedHashes);
});

test('a 1004-bucket first sync reaches the SQLite board and remains idempotent', async (t) => {
  const server = await startNodeServer({ dbPath: ':memory:', port: 0, host: '127.0.0.1', adminKey: 'fixture' });
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.port}`;
  const { token } = await adminApiRequest({ url, adminKey: 'fixture', path: '/api/admin/members', method: 'POST', body: { name: 'Manager', role: 'manager', usageSince: null } });
  const now = Date.now();
  const endHour = Math.floor(now / HOUR_MS) * HOUR_MS;
  const buckets = Array.from({ length: 1004 }, (_, i) => ({
    hourMs: endHour - (250 - Math.floor(i / 4)) * HOUR_MS,
    source: i % 4 < 2 ? 'cli' : 'desktop', model: i % 2 ? 'Claude Sonnet 4.6' : 'Gemini 4 Neon', inputTokens: 100, steps: 1,
  }));
  const opts = { url, token, payload: { deviceId: 'device', buckets, odometer: { allTimeSteps: 1004 },
    subscriptionQuota: { observedAt: now, planTier: 'Google AI Pro', buckets: { 'gemini-weekly': { remainingFraction: 0.8 } } } } };
  for (let pass = 0; pass < 2; pass++) {
    const result = await pushSyncPayload(opts);
    assert.equal(result.acceptedBuckets, 1004);
    assert.equal(result.integrityBlocked, 0);
    assert.equal(result.masterSubscriptionQuota.gemini.weeklyPct, 80);
    assert.equal((await server.db.get('SELECT SUM(steps) AS steps FROM usage_buckets')).steps, 1004);
  }
  let confirmed;
  const mixed = await pushSyncPayload({ url, token, payload: { deviceId: 'device', buckets: [null, buckets[0]] },
    onBatchAccepted: (batch) => { confirmed = batch; } });
  assert.equal(mixed.acceptedBuckets, 1);
  assert.deepEqual(confirmed, [buckets[0]]);
  const heartbeat = await pushSyncPayload({ ...opts, payload: { deviceId: 'device', buckets: [] } });
  assert.equal(heartbeat.acceptedBuckets, 0);
  assert.equal(heartbeat.member.name, 'Manager');
});

test('a different board or changed family account starts a fresh attribution ledger', async (t) => {
  const home = profile(t);
  const dir = clientConfigDir(home);
  const ledger = join(dir, 'account-ledger.json');
  const family = hashEmailSha256('family@example.test');
  let expectedEmailHash = family;
  const joinAt = (board, opts = {}) => joinFamilyBoard(encodeInviteUri({ url: board, token: 'fixture' }), { home, ...opts,
    fetchFn: async () => Response.json({ authenticated: true, memberId: 'm1', memberName: 'Member', expectedEmailHash }) });
  const first = 'https://board.test/team', second = 'https://board.test/Team';
  await joinAt(first);
  writeFileSync(ledger, JSON.stringify({ expectedEmailHash: family, initialized: true }));
  await joinAt(`${first}/`);
  assert.equal(existsSync(ledger), true);
  // Joining a different board with the same bound email refuses silent overwrite without forceReplace.
  await assert.rejects(joinAt(second), { code: 'MEMBERSHIP_CONFLICT' });
  assert.equal(existsSync(ledger), true);
  await joinAt(second, { forceReplace: true });
  assert.equal(existsSync(ledger), false);
  writeFileSync(ledger, JSON.stringify({ expectedEmailHash: family, initialized: true }));
  expectedEmailHash = hashEmailSha256('changed@example.test');
  await joinAt(second);
  assert.equal(existsSync(ledger), false);
});

test('CLI and hook confirm binding before first hosted sync, preserve native coverage, and avoid redundant /auth/me once bound', async (t) => {
  const requests = [];
  const expectedEmail = 'fixture@family.example';
  const expectedEmailHash = hashEmailSha256(expectedEmail);
  const makeJwt = (email) =>
    `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({ email, email_verified: true })).toString('base64url')}.sig`;
  let available = true;
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    const body = parts.length ? JSON.parse(Buffer.concat(parts)) : null;
    requests.push({ path: req.url, body });
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/auth/me') {
      res.statusCode = available ? 200 : 503;
      res.end(JSON.stringify({ authenticated: true, memberId: 'fixture', expectedEmailHash }));
    } else {
      res.end(JSON.stringify({ ok: true, acceptedBuckets: body?.buckets?.length || 0 }));
    }
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => new Promise((done) => { server.closeAllConnections?.(); server.close(done); }));
  const origin = 'http://127.0.0.1:' + server.address().port;
  async function check(hook, parentAlias) {
    const home = profile(t);
    const cfg = { url: origin, memberId: 'fixture', token: crypto.randomUUID(), expectedEmailHash: '' };
    writeFileSync(join(clientConfigDir(home), 'client.json'), JSON.stringify(cfg));
    // Place a verified native login token so the bound member reaches `verified` status.
    mkdirSync(join(home, '.gemini'), { recursive: true });
    writeFileSync(
      join(home, '.gemini', 'jetski-standalone-oauth-token'),
      JSON.stringify({ id_token: makeJwt(expectedEmail) }),
    );
    const slot = join(home, parentAlias ? 'other-orca-profile' : 'orca', 'agy-sessions', 'c'.repeat(32));
    const hostedDir = join(slot, 'conversations');
    for (const dir of [hostedDir, join(home, '.gemini', 'antigravity', 'conversations')]) {
      mkdirSync(dir, { recursive: true });
      const db = new DatabaseSync(join(dir, 'sample.db'));
      db.exec('CREATE TABLE steps (step_type INTEGER, status INTEGER, metadata BLOB)');
      const add = db.prepare('INSERT INTO steps VALUES (15, 3, ?)');
      for (let i = 0; i < (dir === hostedDir ? 8 : 1); i++) add.run(makeStepMetadata({ tsMs: Date.now() }));
      db.close();
    }
    const native = join(home, '.gemini', 'antigravity-cli');
    if (parentAlias) {
      symlinkSync(slot, native, 'junction');
    } else {
      mkdirSync(native, { recursive: true });
      symlinkSync(hostedDir, join(native, 'conversations'), 'junction');
    }

    // Fail closed if /api/auth/me is unreachable while client is still unbound with local hosted DBs.
    available = false;
    requests.length = 0;
    await assert.rejects(runCli(home, origin, ['sync', '--no-probe']));
    assert.deepEqual(requests.map((r) => r.path), ['/api/auth/me']);
    available = true;

    // Once /api/auth/me succeeds, client learns the binding before scanning: unverified Orca DB is skipped,
    // native desktop DB + odometer + usageThroughAt still sync cleanly so coverage and drain-pending never stall.
    requests.length = 0;
    const out = hook
      ? await runCli(home, origin, ['hook-run', 'pre-invocation'], JSON.stringify({ lastUserInput: '/family sync', invocationNum: 0 }))
      : await runCli(home, origin, ['sync', '--no-probe']);
    const usage = requests.filter((r) => r.path === '/api/sync');
    assert.equal(requests[0].path, '/api/auth/me');
    assert.equal(usage.length, 1);
    assert.deepEqual(usage[0].body.buckets.map((b) => [b.source, b.steps]), [['desktop', 1]]);
    assert.equal(usage[0].body.odometer.dbFiles, 1);
    assert.equal(usage[0].body.odometer.allTimeSteps, 1);
    assert.equal(typeof usage[0].body.usageThroughAt, 'number');
    if (!hook) {
      assert.match(out.stdout, /Skipped 1 unverified hosted DB\(s\) \(orca\)/);
      assert.match(out.stdout, /trust-hosted on/);
    }

    // Subsequent syncs on an already-bound client do not waste an extra /api/auth/me round-trip.
    // Turning trust-hosted on explicitly opts Orca in; turning it off excludes Orca again; --trust-hosted works one-shot.
    available = false;
    requests.length = 0;
    await runCli(home, origin, ['trust-hosted', 'on']);
    await runCli(home, origin, ['sync', '--no-probe', '--full']);
    await runCli(home, origin, ['trust-hosted', 'off']);
    await runCli(home, origin, ['sync', '--no-probe', '--full']);
    await runCli(home, origin, ['sync', '--no-probe', '--full', '--trust-hosted']);
    assert.deepEqual(requests.map((r) => r.path), ['/api/sync', '/api/sync', '/api/sync']);
    assert.deepEqual(requests[0].body.buckets.map((b) => b.source).sort(), ['desktop', 'orca']);
    assert.deepEqual(requests[1].body.buckets.map((b) => b.source), ['desktop']);
    assert.deepEqual(requests[2].body.buckets.map((b) => b.source).sort(), ['desktop', 'orca']);
    available = true;
  }
  for (const hook of [false, true]) {
    await check(hook, false);
    await check(hook, true);
  }

  // Verify `trust-hosted` CLI toggle persists cleanly to client.json.
  const toggleHome = profile(t);
  writeFileSync(join(clientConfigDir(toggleHome), 'client.json'), JSON.stringify({ url: origin, token: 't' }));
  const onOut = await runCli(toggleHome, origin, ['trust-hosted', 'on']);
  assert.match(onOut.stdout, /Enabled trustHostedSources/);
  assert.equal(JSON.parse(readFileSync(join(clientConfigDir(toggleHome), 'client.json'), 'utf8')).trustHostedSources, true);
  const offOut = await runCli(toggleHome, origin, ['trust-hosted', 'off']);
  assert.match(offOut.stdout, /Disabled trustHostedSources/);
  assert.equal(JSON.parse(readFileSync(join(clientConfigDir(toggleHome), 'client.json'), 'utf8')).trustHostedSources, false);
});

for (const renamed of [false, true]) {
  test('v3 migration preserves billed steps and session watermark, renamed fork = ' + renamed, async (t) => {
    const home = profile(t);
    const key = crypto.randomUUID();
    const server = await startNodeServer({ dbPath: ':memory:', port: 0, host: '127.0.0.1', adminKey: key });
    t.after(() => server.close());
    const url = 'http://127.0.0.1:' + server.port;
    const member = await adminApiRequest({ url, adminKey: key, path: '/api/admin/members', method: 'POST', body: { name: 'Fixture' } });
    await joinFamilyBoard(member.inviteUri, { home });
    const cliDir = join(home, '.gemini', 'antigravity-cli', 'conversations');
    const orcaDir = join(home, 'orca', 'agy-sessions', 'c'.repeat(32), 'conversations');
    const forkDir = join(home, 'orca', 'agy-sessions', 'd'.repeat(32), 'conversations');
    for (const dir of [cliDir, orcaDir, forkDir]) mkdirSync(dir, { recursive: true });
    const original = join(cliDir, 'original.db');
    const moved = join(orcaDir, 'original.db');
    const fork = join(forkDir, 'fork.db');
    const now = Date.now() - 60_000;
    function append(file, tsMs, repeats = 1) {
      const db = new DatabaseSync(file);
      db.exec('CREATE TABLE IF NOT EXISTS steps (step_type INTEGER, status INTEGER, metadata BLOB)');
      const insert = db.prepare('INSERT INTO steps VALUES (15, 3, ?)');
      for (let i = 0; i < repeats; i++) insert.run(makeStepMetadata({ tsMs, input: 100 }));
      db.close();
    }
    async function syncAndCheck(cliSteps, orcaSteps, flags = []) {
      await runCli(home, url, ['sync', '--no-probe', ...flags]);
      const rows = await server.db.all('SELECT source, SUM(steps) AS steps FROM usage_buckets GROUP BY source');
      const totals = Object.fromEntries(rows.map((row) => [row.source, row.steps]));
      assert.equal(totals.cli, cliSteps);
      assert.equal(totals.orca || 0, orcaSteps);
    }
    append(original, now, 8);
    await syncAndCheck(8, 0);
    const payload = () => JSON.parse(readFileSync(join(clientConfigDir(home), 'last-payload.json'), 'utf8'));
    const baseline = payload().sessionWatermarks[0];
    assert.equal(baseline.steps, 8);

    // Simulate a v3 cache immediately before the move and an explicit full rescan.
    const path = join(clientConfigDir(home), 'scan-cache.json');
    const cache = JSON.parse(readFileSync(path, 'utf8'));
    delete cache[original].fingerprints;
    delete cache[original].session;
    cache[original].v = 3;
    writeFileSync(path, JSON.stringify(cache));
    renameSync(original, moved);
    const survivor = renamed ? join(orcaDir, 'renamed.db') : moved;
    if (renamed) {
      copyFileSync(moved, survivor);
      rmSync(moved);
    }
    append(survivor, now + 1);
    await syncAndCheck(8, 1, ['--full']);

    // A fork has a new DB name and no migration marker. Only its new turn is billable.
    const [continued] = payload().sessionWatermarks;
    assert.equal(continued.id, baseline.id);
    assert.equal(continued.steps, 9);
    copyFileSync(survivor, fork);
    append(fork, now + 2, 8);
    await syncAndCheck(8, 9);
    const forkMark = payload().sessionWatermarks.find((mark) => mark.id !== baseline.id);
    assert.equal(forkMark.steps, 8);

    // Rename the fork while its parent remains active. Only the missing fork can
    // own the new turns; inherited parent steps keep their existing watermark.
    const relocated = join(forkDir, 'relocated.db');
    renameSync(fork, relocated);
    for (const steps of [9, 10]) {
      append(relocated, now + steps);
      await syncAndCheck(8, steps + 1);
      const marks = payload().sessionWatermarks.map(({ id, steps }) => [id, steps]);
      assert.deepEqual(Object.fromEntries(marks), { [baseline.id]: 9, [forkMark.id]: steps });
    }
    rmSync(survivor);
    await syncAndCheck(8, 11, ['--full']);
    await syncAndCheck(8, 11);
    assert.ok(payload().sessionWatermarks.some((mark) => mark.id === baseline.id && mark.steps === 9));
    const events = await server.db.get("SELECT COUNT(*) AS n FROM integrity_events WHERE kind = 'session.wipe'");
    assert.equal(events.n, 0);
  });
}

test('manual CLI preserves an unacknowledged SQLite bucket beyond the next scan window', async t => {
  const home = profile(t);
  const server = await startNodeServer({ dbPath: ':memory:', port: 0, host: '127.0.0.1', adminKey: 'fixture' });
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.port;
  const admin = { url, adminKey: 'fixture' };
  const member = await adminApiRequest({ ...admin, path: '/api/admin/members', method: 'POST', body: { name: 'Fixture', usageSince: null } });
  await joinFamilyBoard(member.inviteUri, { home });
  const dir = join(home, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(dir, { recursive: true });
  const usage = new DatabaseSync(join(dir, 'fixture.db'));
  usage.exec('CREATE TABLE steps (step_type INTEGER, status INTEGER, metadata BLOB)');
  usage.prepare('INSERT INTO steps VALUES (15,3,?)').run(makeStepMetadata({ tsMs: Date.now() - 30 * 24 * HOUR_MS, input: 100 }));
  usage.close();
  const setFloor = v => adminApiRequest({ ...admin, path: '/api/admin/settings', method: 'PATCH', body: { minClientVersion: v } });
  await setFloor('9.0.0');
  await assert.rejects(runCli(home, url, ['sync', '--no-probe']), /agy-family update/);
  assert.equal((await server.db.get('SELECT COUNT(*) AS n FROM usage_buckets')).n, 0);
  await setFloor('0.1.0');
  await runCli(home, url, ['sync', '--no-probe', '--days', '7']);
  assert.equal((await server.db.get('SELECT SUM(steps) AS n FROM usage_buckets')).n, 1);
  assert.ok(!existsSync(join(clientConfigDir(home), 'pending-buckets.json')));
});

test('saved usage stays scoped to the original binding, member and device', async t => {
  const binding = hashEmailSha256('fixture@example.test');
  const original = { url: 'https://board.test', token: 'fixture', memberId: 'one', expectedEmailHash: binding };
  const deviceId = 'device-one';
  const bucket = { hourMs: 123, model: 'fixture', steps: 1, source: 'cli' };
  const verified = { status: 'verified', emailHash: binding };
  for (const change of ['account', 'device', 'member', 'binding']) {
    const home = profile(t);
    await assert.rejects(pushClientSync({ home, cfg: original, nextSyncedHashes: {}, payload: {
      deviceId, account: verified, buckets: [bucket],
    }, fetchFn: async () => new Response('', { status: 426 }) }));
    const cfg = { ...original };
    const payload = { deviceId, account: verified, buckets: [] };
    if (change === 'device') payload.deviceId = 'device-two';
    if (change === 'member') cfg.memberId = 'two';
    if (change === 'binding') cfg.expectedEmailHash = hashEmailSha256('other@example.test');
    if (change === 'account') payload.account = { status: 'mismatch' };
    const capture = async (_, opts) => {
      const request = JSON.parse(opts.body);
      assert.equal(request.buckets.length, 0);
      if (change === 'account') assert.equal(request.incompleteSync, true);
      return Response.json({ ok: true, acceptedBuckets: 0 });
    };
    await pushClientSync({ home, cfg, payload, nextSyncedHashes: {}, fetchFn: capture });
    if (change === 'account') {
      let sent;
      await pushClientSync({ home, cfg, payload: { ...payload, account: verified }, nextSyncedHashes: {},
        fetchFn: async (_, opts) => {
          sent = JSON.parse(opts.body).buckets;
          return Response.json({ ok: true, acceptedBuckets: sent.length });
        } });
      assert.deepEqual(sent, [bucket]);
    }
  }
});

test('bound upgrade excludes old Orca retries and replay floors while preserving partial native ACKs', async t => {
  for (const legacy of [false, true]) {
    const home = profile(t);
    const dir = clientConfigDir(home);
    const hash = hashEmailSha256('fixture@family.test');
    const cfg = { url: 'https://board.test', token: 'fixture', syncScope: 'scope', memberId: 'one', joinedAt: 1, expectedEmailHash: hash };
    const hourMs = Date.now();
    const account = { status: 'verified', emailHash: hash };
    const buckets = ['orca', 'cli', 'desktop'].map(source => ({ hourMs, source, model: 'fixture', inputTokens: 101, steps: 1 }));
    const scope = JSON.stringify(['scope', 'one', 'device', hash]);
    const save = (name, value) => writeFileSync(join(dir, name + '.json'), JSON.stringify(value));
    const payload = { deviceId: 'device', account, buckets: [] };
    if (legacy) {
      save('last-payload', { ...payload, syncedAt: 5, buckets });
      save('last-result', { blockedByMinVersion: true, versionBlockedAt: 6 });
    } else {
      save('pending-buckets', { scope, buckets });
    }
    save('replay-totals', { scope, buckets: { [`${hourMs}|orca|fixture`]: { bucket: buckets[0], rows: null } } });
    for (const expected of [['cli', 'desktop'], ['desktop'], []]) {
      await pushClientSync({ home, cfg, payload, nextSyncedHashes: {}, fetchFn: async (_, opts) => {
        assert.deepEqual(JSON.parse(opts.body).buckets.map(b => b.source), expected);
        return Response.json({ ok: true, acceptedBuckets: expected.length ? 1 : 0, acceptedBucketIndexes: expected.length ? [0] : [] });
      } });
    }
    const replay = JSON.parse(readFileSync(join(dir, 'replay-totals.json'), 'utf8'));
    assert.deepEqual(Object.keys(replay.buckets).sort(), [`${hourMs}|cli|fixture`, `${hourMs}|desktop|fixture`]);
  }

  // With trustHostedSources explicitly enabled, Orca retries ARE preserved for single-account opt-in devices.
  const optInHome = profile(t);
  const optInDir = clientConfigDir(optInHome);
  const hash = hashEmailSha256('fixture@family.test');
  const hourMs = Date.now();
  const optInCfg = { url: 'https://board.test', token: 'fixture', syncScope: 'scope', memberId: 'one', joinedAt: 1, expectedEmailHash: hash, trustHostedSources: true };
  const scope = JSON.stringify(['scope', 'one', 'device', hash]);
  const orcaBucket = { hourMs, source: 'orca', model: 'fixture', inputTokens: 101, steps: 1 };
  writeFileSync(join(optInDir, 'pending-buckets.json'), JSON.stringify({ scope, buckets: [orcaBucket] }));
  let sentSources = [];
  await pushClientSync({
    home: optInHome,
    cfg: optInCfg,
    payload: { deviceId: 'device', account: { status: 'verified', emailHash: hash }, buckets: [] },
    nextSyncedHashes: {},
    fetchFn: async (_, opts) => {
      sentSources = JSON.parse(opts.body).buckets.map((b) => b.source);
      return Response.json({ ok: true, acceptedBuckets: 1, acceptedBucketIndexes: [0] });
    },
  });
  assert.deepEqual(sentSources, ['orca'], 'explicit trustHostedSources=true preserves pending Orca retries');
});

test('legacy unbound hosted usage cannot replay after binding to the same active email', async t => {
  const home = profile(t);
  const dir = clientConfigDir(home);
  const hash = hashEmailSha256('fixture@family.test');
  const cfg = { url: 'https://board.test', token: 'fixture', memberId: 'one', joinedAt: 1, expectedEmailHash: hash };
  const previous = { deviceId: 'device', syncedAt: 5, account: { status: 'unbound', emailHash: hash },
    buckets: [{ hourMs: Date.now(), source: 'orca', model: 'fixture', inputTokens: 101, steps: 1 }] };
  writeFileSync(join(dir, 'last-payload.json'), JSON.stringify(previous));
  writeFileSync(join(dir, 'last-result.json'), JSON.stringify({ blockedByMinVersion: true, versionBlockedAt: 6 }));
  const payload = { ...previous, account: { status: 'verified', emailHash: hash }, buckets: [] };
  await pushClientSync({ home, cfg, payload, nextSyncedHashes: {}, fetchFn: async (_, opts) => {
    assert.deepEqual(JSON.parse(opts.body).buckets, []);
    return Response.json({ ok: true, acceptedBuckets: 0 });
  } });
});

for (const variant of ['after recovery', 'before recovery', 'renamed restore', 'dry-run preview', 'legacy lower bound']) {
  test('manual replay with ' + variant, async t => {
    const home = profile(t);
    const server = await startNodeServer({ dbPath: ':memory:', port: 0, host: '127.0.0.1', adminKey: 'fixture' });
    t.after(() => server.close());
    const url = 'http://127.0.0.1:' + server.port;
    const admin = { url, adminKey: 'fixture' };
    const member = await adminApiRequest({ ...admin, path: '/api/admin/members', method: 'POST', body: { name: 'Fixture', usageSince: null } });
    await joinFamilyBoard(member.inviteUri, { home });
    const dir = join(home, '.gemini', 'antigravity-cli', 'conversations');
    mkdirSync(dir, { recursive: true });
    const now = Date.now() - 60000;
    function session(name, rows) {
      const sqlite = new DatabaseSync(join(dir, name));
      sqlite.exec('CREATE TABLE steps (step_type INTEGER, status INTEGER, metadata BLOB)');
      for (const [tsMs, input] of rows) sqlite.prepare('INSERT INTO steps VALUES (15,3,?)').run(makeStepMetadata({ tsMs, input }));
      sqlite.close();
    }
    session('keep.db', [[now - 401 * 24 * HOUR_MS, 99], [now, 103]]);
    session('pruned.db', [[now, 207]]);
    const floor = v => adminApiRequest({ ...admin, path: '/api/admin/settings', method: 'PATCH', body: { minClientVersion: v } });
    await floor('9.0.0');
    await assert.rejects(runCli(home, url, ['sync', '--no-probe', '--days', '500']), /agy-family update/);
    const state = clientConfigDir(home);
    const basisPath = join(state, 'replay-totals.json');
    const receipts = JSON.parse(readFileSync(basisPath));
    assert.equal(Object.keys(receipts.buckets).length, 1, 'no digests retained for the expired bucket');
    assert.equal(Object.keys(Object.values(receipts.buckets)[0].rows).length, 2);
    if (variant === 'after recovery') {
      // Simulate a previously retained receipt crossing the server's acceptance horizon.
      receipts.buckets[(now - 401 * 24 * HOUR_MS) + '|cli|expired'] = Object.values(receipts.buckets)[0];
      writeFileSync(basisPath, JSON.stringify(receipts));
    }
    renameSync(join(dir, 'pruned.db'), join(home, 'saved.db'));
    if (variant === 'before recovery' || variant === 'legacy lower bound') session('increment.db', [[now, 5]]);
    if (variant === 'legacy lower bound') rmSync(basisPath); // Aggregate-only interrupted/old client.
    if (variant === 'dry-run preview') {
      const files = () => Object.fromEntries(readdirSync(state).map(name => [name, readFileSync(join(state, name)).toString('base64')]));
      const before = files();
      await runCli(home, url, ['sync', '--dry-run']);
      assert.deepEqual(files(), before);
    }
    await floor('0.1.0');
    const restored = await runCli(home, url, ['sync', '--no-probe']);
    assert.match(restored.stderr, /1 个小时桶.*400 天.*未能补传/);
    assert.deepEqual({ ...await server.db.get('SELECT SUM(input_tokens) AS input, SUM(steps) AS steps FROM usage_buckets') }, variant === 'before recovery' ? { input: 315, steps: 3 } : { input: 310, steps: 2 });
    assert.equal(existsSync(join(state, 'pending-buckets.json')), false);
    const archived = JSON.parse(readFileSync(join(state, 'expired-buckets.json')));
    assert.deepEqual(archived.buckets.map(b => b.inputTokens), [99]);
    await runCli(home, url, ['sync', '--no-probe', '--days', '500']);
    const last = JSON.parse(readFileSync(join(state, 'last-payload.json')));
    assert.ok(last.buckets.every(b => b.hourMs > now - 400 * 24 * HOUR_MS));
    const result = JSON.parse(readFileSync(join(state, 'last-result.json')));
    assert.equal(result.expiredBucketCount, 1);
    assert.equal(result.usageSyncComplete, true);

    // Each command uses a new CLI process. The server already owns 310 while the scan sees 103.
    if (variant === 'legacy lower bound') {
      assert.match(restored.stderr, /只能确认累计用量下限/);
      assert.equal(result.lowerBoundBucketCount, 1);
      assert.equal(Object.values(JSON.parse(readFileSync(basisPath)).buckets)[0].rows, null);
      return;
    }
    assert.equal(result.lowerBoundBucketCount, 0);
    assert.equal(Object.keys(JSON.parse(readFileSync(basisPath)).buckets).length, 1);
    if (variant !== 'before recovery') session('increment.db', [[now, 5]]);
    const totals = () => server.db.get('SELECT SUM(input_tokens) AS input, SUM(steps) AS steps FROM usage_buckets');
    const check = async (input, steps, flags = []) => {
      await runCli(home, url, ['sync', '--no-probe', ...flags]);
      assert.deepEqual({ ...await totals() }, { input, steps });
      const ack = JSON.parse(readFileSync(join(state, 'last-result.json')));
      assert.equal(ack.integrityBlocked, 0);
      assert.equal(ack.usageSyncComplete, true);
      assert.equal(existsSync(join(state, 'pending-buckets.json')), false);
    };
    await check(315, 3);
    await check(315, 3, ['--full']);
    const restoredName = variant === 'renamed restore' ? 'renamed.db' : 'pruned.db';
    renameSync(join(home, 'saved.db'), join(dir, restoredName));
    await check(315, 3);
    for (const name of ['keep.db', 'increment.db', restoredName]) rmSync(join(dir, name));
    session('another-hour.db', [[now - 3 * HOUR_MS, 400]]);
    await check(715, 4);
    await check(715, 4, ['--full']);

    // A separate member on this same machine has no claim to the replay adjustment.
    const other = await adminApiRequest({ ...admin, path: '/api/admin/members', method: 'POST', body: { name: 'Other', usageSince: null } });
    await joinFamilyBoard(other.inviteUri, { home });
    assert.equal(existsSync(basisPath), false);
    session('new-member.db', [[now, 5]]);
    await runCli(home, url, ['sync', '--no-probe']);
    const otherHour = await server.db.get('SELECT input_tokens,steps FROM usage_buckets WHERE member_id=? AND bucket_hour_ms=?',
      [other.member.id, Math.floor(now / HOUR_MS) * HOUR_MS]);
    assert.deepEqual({ ...otherHour }, { input_tokens: 5, steps: 1 });
    assert.equal(existsSync(basisPath), false, 'ordinary successful uploads have no recovery digest file');
  });
}

test('unchanged retry removes scoped step evidence after a complete ACK', async t => {
  const home = profile(t);
  const key = 'a'.repeat(22);
  const now = Date.now();
  const hourMs = Math.floor(now / HOUR_MS) * HOUR_MS;
  const bucket = { hourMs, source: 'cli', model: 'fixture', steps: 2, inputTokens: 20, outputTokens: 0, cacheReadTokens: 0, thinkingTokens: 0, estUsd: 0 };
  const cfg = { url: 'https://board.test', token: 'fixture', memberId: 'member' };
  const payload = { buckets: [bucket], deviceId: 'device', account: { status: 'unbound' } };
  const scan = { visitCountedSteps(visit) {
    const entry = { ts: now, model: 'fixture', source: 'cli', input: 10 };
    visit(entry, null, null, key);
    visit(entry, null, null, key);
  } };
  const options = { home, cfg, payload, scan, nextSyncedHashes: diffSyncBuckets([bucket]).nextSyncedHashes };
  const basisPath = join(clientConfigDir(home), 'replay-totals.json');
  await assert.rejects(pushClientSync({ ...options, fetchFn: async () => new Response('', { status: 426 }) }));
  const records = Object.values(JSON.parse(readFileSync(basisPath)).buckets);
  assert.deepEqual(records[0].rows[key], [2, 10, 0, 0, 0]);
  await pushClientSync({ ...options, fetchFn: async () => Response.json({ ok: true, acceptedBuckets: 1 }) });
  assert.equal(existsSync(basisPath), false);
});

test('new member first CLI join narrows scan by usage_since so pre-join local conversations never upload (#16)', async (t) => {
  const home = profile(t);
  const server = await startNodeServer({ dbPath: ':memory:', port: 0, host: '127.0.0.1', adminKey: 'fixture' });
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.port}`;

  // Seed local CLI conversation DB with both 10-day-old history and a current-hour turn.
  const convDir = join(home, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(convDir, { recursive: true });
  const now = Date.now();
  const curHourStart = Math.floor(now / HOUR_MS) * HOUR_MS;
  const recentTs = Math.max(curHourStart + 1000, now - 5000);
  const oldTs = now - 10 * 24 * HOUR_MS;
  const db = new DatabaseSync(join(convDir, 'history.db'));
  t.after(() => db.close());
  db.exec('CREATE TABLE steps (step_type INTEGER, status INTEGER, metadata BLOB)');
  db.prepare('INSERT INTO steps VALUES (15, 3, ?)').run(makeStepMetadata({ tsMs: oldTs, input: 1000 }));
  db.prepare('INSERT INTO steps VALUES (15, 3, ?)').run(makeStepMetadata({ tsMs: recentTs, input: 250 }));

  const email = 'newbie@example.test';
  writeFileSync(join(home, '.gemini', 'jetski-standalone-oauth-token'), JSON.stringify({ id_token_email: email }));
  const created = await adminApiRequest({
    url: origin,
    adminKey: 'fixture',
    path: '/api/admin/members',
    method: 'POST',
    body: { name: 'Newbie', email, usageSince: 'now' },
  });
  assert.ok(Number(created.member.usageSince) > 0);

  await runCli(home, origin, ['join', created.inviteUri, '--no-hook']);

  const sentPayload = JSON.parse(readFileSync(join(clientConfigDir(home), 'last-payload.json'), 'utf8'));
  assert.equal(sentPayload.buckets.length, 1, 'client must narrow scan to usage_since and skip 10-day-old buckets');
  assert.equal(sentPayload.buckets[0].inputTokens, 250);
  const stored = await server.db.get('SELECT SUM(input_tokens) AS n, COUNT(*) AS c FROM usage_buckets WHERE member_id = ?', [created.member.id]);
  assert.equal(stored.c, 1);
  assert.equal(stored.n, 250);
});

test('multi-group client (#17): distinct bound emails coexist with isolated ledgers, split same-hour usage accurately without cross-board leaks, enforce conflict guard, and support ls/sync/leave', async (t) => {
  const home = profile(t);
  const serverA = await startNodeServer({ dbPath: ':memory:', port: 0, host: '127.0.0.1', adminKey: 'admA', envDefaults: { boardTitle: 'Family Alpha' } });
  const serverB = await startNodeServer({ dbPath: ':memory:', port: 0, host: '127.0.0.1', adminKey: 'admB', envDefaults: { boardTitle: 'Family Beta' } });
  const serverC = await startNodeServer({ dbPath: ':memory:', port: 0, host: '127.0.0.1', adminKey: 'admC', envDefaults: { boardTitle: 'Family Unbound' } });
  t.after(() => Promise.all([serverA.close(), serverB.close(), serverC.close()]));

  const urlA = `http://127.0.0.1:${serverA.port}`;
  const urlB = `http://127.0.0.1:${serverB.port}`;
  const urlC = `http://127.0.0.1:${serverC.port}`;

  const emailA = 'alice.alpha@example.test';
  const emailB = 'alice.beta@example.test';

  const memA = await adminApiRequest({ url: urlA, adminKey: 'admA', path: '/api/admin/members', method: 'POST', body: { name: 'AliceA', email: emailA, usageSince: null } });
  const memB = await adminApiRequest({ url: urlB, adminKey: 'admB', path: '/api/admin/members', method: 'POST', body: { name: 'AliceB', email: emailB, usageSince: null } });
  const memBDupEmail = await adminApiRequest({ url: urlB, adminKey: 'admB', path: '/api/admin/members', method: 'POST', body: { name: 'AliceDup', email: emailA, usageSince: null } });
  const memCUnbound = await adminApiRequest({ url: urlC, adminKey: 'admC', path: '/api/admin/members', method: 'POST', body: { name: 'AliceUnbound', usageSince: null } });

  const convDir = join(home, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(convDir, { recursive: true });
  const now = Date.now();
  const curHourStart = Math.floor(now / HOUR_MS) * HOUR_MS;
  const tsMs = Math.max(curHourStart + 1000, now - 5000);
  const db = new DatabaseSync(join(convDir, 'multi.db'));
  t.after(() => db.close());
  db.exec('CREATE TABLE steps (step_type INTEGER, status INTEGER, metadata BLOB)');
  const addStep = (input) => db.prepare('INSERT INTO steps VALUES (15, 3, ?)').run(makeStepMetadata({ tsMs, input }));
  const setActive = (addr) => writeFileSync(join(home, '.gemini', 'jetski-standalone-oauth-token'), JSON.stringify({ id_token_email: addr }));
  const sumBoard = async (srv, memberId) => Number((await srv.db.get('SELECT SUM(input_tokens) AS n FROM usage_buckets WHERE member_id = ?', [memberId]))?.n || 0);

  // 1. Active = emailA, consume 100 tokens, join Board Alpha
  setActive(emailA);
  addStep(100);
  await runCli(home, urlA, ['join', memA.inviteUri, '--no-hook']);
  assert.equal(await sumBoard(serverA, memA.member.id), 100);

  // 2. Conflict guard: joining an unbound board or a different board with the SAME email refuses silent overwrite!
  await assert.rejects(runCli(home, urlC, ['join', memCUnbound.inviteUri, '--no-hook']), /--force/);
  await assert.rejects(runCli(home, urlB, ['join', memBDupEmail.inviteUri, '--no-hook']), /--force/);
  const cfgAfterRejected = JSON.parse(readFileSync(join(clientConfigDir(home), 'client.json'), 'utf8'));
  assert.equal(cfgAfterRejected.memberships.length, 1, 'rejected joins must never overwrite existing membership');

  // 3. Join Board Beta (distinct bound emailB) while still signed into emailA -> appends cleanly without clobbering Alpha!
  await runCli(home, urlB, ['join', memB.inviteUri, '--no-hook']);
  const cfgBoth = JSON.parse(readFileSync(join(clientConfigDir(home), 'client.json'), 'utf8'));
  assert.equal(cfgBoth.memberships.length, 2);
  assert.equal(cfgBoth.memberships[0].stateDir, '');
  assert.match(cfgBoth.memberships[1].stateDir, /^memberships\//);
  assert.equal(await sumBoard(serverA, memA.member.id), 100);
  assert.equal(await sumBoard(serverB, memB.member.id), 0, 'emailA usage must not leak into Board Beta');
  // Board Beta must NEVER receive emailA's raw email hash (opaque mismatch sentinel only).
  const betaMemberRow = await serverB.db.get('SELECT last_email_hash, last_account_status FROM members WHERE id = ?', [memB.member.id]);
  assert.equal(betaMemberRow.last_account_status, 'mismatch');
  assert.notEqual(betaMemberRow.last_email_hash, hashEmailSha256(emailA));

  const allowed = `${urlA},${urlB},${urlC}`;
  // 4. Switch to emailB in the SAME hour, add 200 tokens (local total = 300), sync all groups
  setActive(emailB);
  addStep(200);
  await runCli(home, allowed, ['sync', '--no-probe']);
  assert.equal(await sumBoard(serverA, memA.member.id), 100, 'Board Alpha excludes emailB turns');
  assert.equal(await sumBoard(serverB, memB.member.id), 200, 'Board Beta attributes only emailB delta (200)');

  // 5. Switch back to emailA in the SAME hour, add 50 tokens (local total = 350), sync all groups
  setActive(emailA);
  addStep(50);
  await runCli(home, allowed, ['sync', '--no-probe']);
  assert.equal(await sumBoard(serverA, memA.member.id), 150, 'Board Alpha attributes 100 + 50 = 150');
  assert.equal(await sumBoard(serverB, memB.member.id), 200, 'Board Beta keeps 200 (150 + 200 === 350 local total)');

  // 6. `agy-family ls --offline --json` lists both joined groups with live match state
  const lsOut = await runCli(home, urlA, ['ls', '--offline', '--json']);
  const lsJson = JSON.parse(lsOut.stdout);
  assert.equal(lsJson.joinedGroups.length, 2);
  assert.equal(lsJson.joinedGroups[0].accountMatch, 'matched');
  assert.equal(lsJson.joinedGroups[1].accountMatch, 'mismatch');

  // 7. `agy-family leave` without selector refuses ambiguous removal; `leave 2` removes only Board Beta
  // Also verify family-quota-auth.json surgically removes ONLY Beta's OAuth entry while preserving Alpha's!
  writeFileSync(
    join(clientConfigDir(home), 'family-quota-auth.json'),
    JSON.stringify({
      accounts: {
        [hashEmailSha256(emailA)]: { accessToken: 'tokA', refreshToken: 'refA' },
        [hashEmailSha256(emailB)]: { accessToken: 'tokB', refreshToken: 'refB' },
      },
    }),
  );
  await assert.rejects(runCli(home, urlA, ['leave']), /--all/);
  const betaDir = join(clientConfigDir(home), cfgBoth.memberships[1].stateDir);
  assert.equal(existsSync(betaDir), true);
  await runCli(home, urlA, ['leave', '2']);
  assert.equal(existsSync(betaDir), false, 'leaving group 2 removes its isolated state directory');
  const quotaAuthAfter = JSON.parse(readFileSync(join(clientConfigDir(home), 'family-quota-auth.json'), 'utf8'));
  assert.ok(quotaAuthAfter.accounts[hashEmailSha256(emailA)], 'remaining group A quota auth must survive leaving group B');
  assert.equal(quotaAuthAfter.accounts[hashEmailSha256(emailB)], undefined, 'departed group B quota auth must be pruned');
  const cfgRemaining = JSON.parse(readFileSync(join(clientConfigDir(home), 'client.json'), 'utf8'));
  assert.equal(cfgRemaining.memberships.length, 1);
  assert.equal(cfgRemaining.memberships[0].url, urlA);

  // 8. `savedBoardCredentials` prefers explicitly selected `client` over `clients` array on same-board multi-seat
  const seat1 = { url: urlA, token: 'tok-seat-1', viewKey: 'vk-1' };
  const seat2 = { url: urlA, token: 'tok-seat-2', viewKey: 'vk-2' };
  const pickedSeat2 = savedBoardCredentials(urlA, { client: seat2, clients: [seat1, seat2], home });
  assert.equal(pickedSeat2.token, 'tok-seat-2');
  assert.equal(pickedSeat2.viewKey, 'vk-2');
});

test('multi-group Stop + real drain-pending drains BOTH primary and secondary boards even when activeId points to secondary (P0 regression)', async (t) => {
  const { handleStop, installAntigravityIntegration } = await import('../packages/cli/src/hook.mjs');
  const { rememberServerSyncInterval } = await import('../packages/core/src/index.mjs');
  const home = profile(t);
  const serverA = await startNodeServer({ dbPath: ':memory:', port: 0, host: '127.0.0.1', adminKey: 'admA', envDefaults: { boardTitle: 'Drain Alpha' } });
  const serverB = await startNodeServer({ dbPath: ':memory:', port: 0, host: '127.0.0.1', adminKey: 'admB', envDefaults: { boardTitle: 'Drain Beta' } });
  t.after(() => Promise.all([serverA.close(), serverB.close()]));

  const urlA = `http://127.0.0.1:${serverA.port}`;
  const urlB = `http://127.0.0.1:${serverB.port}`;
  const allowed = `${urlA},${urlB}`;
  const emailA = 'drain.alpha@example.test';
  const emailB = 'drain.beta@example.test';

  const memA = await adminApiRequest({ url: urlA, adminKey: 'admA', path: '/api/admin/members', method: 'POST', body: { name: 'Alpha', email: emailA, usageSince: null } });
  const memB = await adminApiRequest({ url: urlB, adminKey: 'admB', path: '/api/admin/members', method: 'POST', body: { name: 'Beta', email: emailB, usageSince: null } });

  const convDir = join(home, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(convDir, { recursive: true });
  const now = Date.now();
  const curHourStart = Math.floor(now / HOUR_MS) * HOUR_MS;
  const tsMs = Math.max(curHourStart + 1000, now - 5000);
  const db = new DatabaseSync(join(convDir, 'drain.db'));
  t.after(() => db.close());
  db.exec('CREATE TABLE steps (step_type INTEGER, status INTEGER, metadata BLOB)');
  const addStep = (input) => db.prepare('INSERT INTO steps VALUES (15, 3, ?)').run(makeStepMetadata({ tsMs, input }));
  const setActive = (addr) => writeFileSync(join(home, '.gemini', 'jetski-standalone-oauth-token'), JSON.stringify({ id_token_email: addr }));
  const sumBoard = async (srv, memberId) => Number((await srv.db.get('SELECT SUM(input_tokens) AS n FROM usage_buckets WHERE member_id = ?', [memberId]))?.n || 0);

  // Join A (primary) then B (secondary -> sets activeId = B!)
  setActive(emailA);
  addStep(100);
  await runCli(home, allowed, ['join', memA.inviteUri, '--no-hook']);
  await runCli(home, allowed, ['join', memB.inviteUri, '--no-hook']);

  const clientCfg = JSON.parse(readFileSync(join(clientConfigDir(home), 'client.json'), 'utf8'));
  assert.equal(clientCfg.memberships.length, 2);
  assert.notEqual(clientCfg.activeId, 'primary', 'activeId points to secondary group B after joining B');

  // Install hook & make sync intervals elapsed so drain-pending runs immediately without waiting
  installAntigravityIntegration({ home, executable: process.execPath, cliPath: cli });
  const pastTs = Date.now() - 300_000;
  rememberServerSyncInterval({ home, stateDir: clientConfigDir(home), intervalSeconds: 15, now: pastTs });
  rememberServerSyncInterval({ home, stateDir: join(clientConfigDir(home), clientCfg.memberships[1].stateDir), intervalSeconds: 15, now: pastTs });
  writeFileSync(join(clientConfigDir(home), 'sync-schedule.json'), JSON.stringify({ intervalSeconds: 15, intervalSource: 'server', lastCompletedAt: pastTs }));
  writeFileSync(join(clientConfigDir(home), clientCfg.memberships[1].stateDir, 'sync-schedule.json'), JSON.stringify({ intervalSeconds: 15, intervalSource: 'server', lastCompletedAt: pastTs }));

  // Switch to emailB, spend 200 tokens, trigger handleStop -> run REAL `drain-pending` for BOTH spawned workers
  setActive(emailB);
  addStep(200);
  const spawnedArgs = [];
  handleStop({
    home,
    executable: process.execPath,
    cliPath: cli,
    spawnFn: (_exe, args) => {
      spawnedArgs.push(args);
      return { pid: 999999, unref() {}, on() {} };
    },
  });
  assert.equal(spawnedArgs.length, 2);
  for (const args of spawnedArgs) {
    await runCli(home, allowed, args.slice(1));
  }
  assert.equal(await sumBoard(serverA, memA.member.id), 100, 'primary group A drained and recorded emailB delta as excluded');
  assert.equal(await sumBoard(serverB, memB.member.id), 200, 'secondary group B drained and uploaded emailB delta');

  // Switch back to emailA, spend 40 tokens, trigger Stop + drain BOTH -> verify zero cross-board bleed (A=140, B=200)!
  setActive(emailA);
  addStep(40);
  writeFileSync(join(clientConfigDir(home), 'sync-schedule.json'), JSON.stringify({ intervalSeconds: 15, intervalSource: 'server', lastCompletedAt: pastTs }));
  writeFileSync(join(clientConfigDir(home), clientCfg.memberships[1].stateDir, 'sync-schedule.json'), JSON.stringify({ intervalSeconds: 15, intervalSource: 'server', lastCompletedAt: pastTs }));
  const spawned2 = [];
  handleStop({
    home,
    executable: process.execPath,
    cliPath: cli,
    spawnFn: (_exe, args) => {
      spawned2.push(args);
      return { pid: 999999, unref() {}, on() {} };
    },
  });
  // Also test legacy 3-arg drain-pending (omitting args[2]) still drains primary when activeId === B!
  await runCli(home, allowed, ['drain-pending', spawned2[0][2]]);
  await runCli(home, allowed, spawned2[1].slice(1));
  assert.equal(await sumBoard(serverA, memA.member.id), 140, 'primary group A got 100 + 40 = 140 with zero bleed from B');
  assert.equal(await sumBoard(serverB, memB.member.id), 200, 'secondary group B stayed at 200');
});

test('clearing usage_since to null backfills historical buckets on normal delta sync even after an intervening mismatch sync (P1 #5 regression)', async (t) => {
  const home = profile(t);
  const server = await startNodeServer({ dbPath: ':memory:', port: 0, host: '127.0.0.1', adminKey: 'fixture' });
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.port}`;

  const convDir = join(home, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(convDir, { recursive: true });
  const now = Date.now();
  const curHourStart = Math.floor(now / HOUR_MS) * HOUR_MS;
  const recentTs = Math.max(curHourStart + 1000, now - 5000);
  const oldTs = now - 3 * 24 * HOUR_MS;
  const db = new DatabaseSync(join(convDir, 'backfill.db'));
  t.after(() => db.close());
  db.exec('CREATE TABLE steps (step_type INTEGER, status INTEGER, metadata BLOB)');
  db.prepare('INSERT INTO steps VALUES (15, 3, ?)').run(makeStepMetadata({ tsMs: oldTs, input: 600 }));
  db.prepare('INSERT INTO steps VALUES (15, 3, ?)').run(makeStepMetadata({ tsMs: recentTs, input: 150 }));

  const familyEmail = 'member.backfill@example.test';
  const setActive = (addr) => writeFileSync(join(home, '.gemini', 'jetski-standalone-oauth-token'), JSON.stringify({ id_token_email: addr }));
  setActive(familyEmail);

  const created = await adminApiRequest({
    url: origin,
    adminKey: 'fixture',
    path: '/api/admin/members',
    method: 'POST',
    body: { name: 'Backfiller', email: familyEmail, usageSince: 'now' },
  });
  await runCli(home, origin, ['join', created.inviteUri, '--no-hook']);
  let sum = Number((await server.db.get('SELECT SUM(input_tokens) AS n FROM usage_buckets WHERE member_id = ?', [created.member.id]))?.n || 0);
  assert.equal(sum, 150, 'initial sync skips 3-day-old bucket due to usage_since');

  // Admin clears usageSince -> null; member first syncs while on a personal account (mismatch)
  await adminApiRequest({
    url: origin,
    adminKey: 'fixture',
    path: `/api/admin/members/${created.member.id}`,
    method: 'PATCH',
    body: { usageSince: null },
  });
  setActive('personal@example.test');
  await runCli(home, origin, ['sync', '--no-probe']);

  // Member switches back to family account and runs normal delta sync (NO --full!) -> 600 must backfill!
  setActive(familyEmail);
  await runCli(home, origin, ['sync', '--no-probe']);
  sum = Number((await server.db.get('SELECT SUM(input_tokens) AS n FROM usage_buckets WHERE member_id = ?', [created.member.id]))?.n || 0);
  assert.equal(sum, 750, 'clearing usage_since backfills 600 + 150 = 750 without --full or mismatch zero-out');
});

test('v0.7.11 audit #1: pushClientSync handles !canReplay (unknown account) cleanly without crashing, poisoning pending-buckets.json, or corrupting synced-hashes/expired-buckets', async (t) => {
  const { pushClientSync, readJsonSafe, clientConfigDir } = await import('../packages/cli/src/client-state.mjs');
  const { bucketKey, bucketFingerprint, hashEmailSha256 } = await import('../packages/core/src/index.mjs');
  const home = mkdtempSync(join(tmpdir(), 'agf-audit1-replay-'));
  t.after(() => safeRmDir(home));
  const dir = clientConfigDir(home);
  mkdirSync(dir, { recursive: true });

  const boundHash = hashEmailSha256('bound@example.test');
  const cfg = { url: 'https://audit1.test', token: 'tok_a1', memberId: 'mem_a1', expectedEmailHash: boundHash };
  const now = Date.now();
  const h = Math.floor(now / 3_600_000) * 3_600_000;
  const b1 = { hourMs: h, source: 'cli', model: 'Gemini 4 Neon', inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0, thinkingTokens: 0, steps: 1, estUsd: 0.01 };
  const b2 = { hourMs: h - 3_600_000, source: 'cli', model: 'Gemini 4 Neon', inputTokens: 2000, outputTokens: 300, cacheReadTokens: 0, thinkingTokens: 0, steps: 2, estUsd: 0.02 };

  // 1. Unknown account (`!canReplay`) with pending.size === 0 and 2 fresh buckets: must NOT throw TypeError,
  //    must NOT write unverified buckets into pending-buckets.json, and must NOT drop usageThroughAt.
  let seenBody = null;
  const res = await pushClientSync({
    cfg,
    home,
    payload: {
      deviceId: 'dev_a1',
      syncedAt: now,
      usageThroughAt: now,
      lookbackDays: 31,
      account: { status: 'unknown', emailHash: null },
      buckets: [b1, b2],
    },
    nextSyncedHashes: { [bucketKey(b1)]: bucketFingerprint(b1), [bucketKey(b2)]: bucketFingerprint(b2) },
    attributedHashes: { [bucketKey(b1)]: bucketFingerprint(b1), [bucketKey(b2)]: bucketFingerprint(b2) },
    scan: null,
    fetchFn: async (_url, init) => {
      seenBody = JSON.parse(init.body);
      return new Response(
        JSON.stringify({ ok: true, acceptedBuckets: 1, acceptedBucketIndexes: [0], syncedAt: now }),
        { status: 200 },
      );
    },
  });
  assert.equal(res.acceptedBuckets, 1);
  assert.equal(seenBody.usageThroughAt, now, 'without prior verified pending buckets, !canReplay must not force deferred');
  assert.equal(readJsonSafe(join(dir, 'pending-buckets.json')), null, 'unverified buckets must NOT be checkpointed into pending-buckets.json');
  const savedHashes = readJsonSafe(join(dir, 'synced-hashes.json')) || {};
  assert.ok(savedHashes[bucketKey(b1)], 'accepted b1 is recorded');
  assert.equal(savedHashes[bucketKey(b2)], undefined, 'unaccepted b2 must NOT be falsely marked synced in synced-hashes.json');

  // 2. Terminal expired bucket under !canReplay stores the actual bucket (never null/undefined) in expired-buckets.json
  const ancient = { ...b1, hourMs: now - 500 * 86_400_000 };
  await pushClientSync({
    cfg,
    home,
    payload: {
      deviceId: 'dev_a1',
      syncedAt: now,
      lookbackDays: 31,
      account: { status: 'unknown', emailHash: null },
      buckets: [ancient],
    },
    nextSyncedHashes: { [bucketKey(ancient)]: bucketFingerprint(ancient) },
    attributedHashes: {},
    scan: null,
    fetchFn: async () => new Response(JSON.stringify({ ok: true, acceptedBuckets: 0, acceptedBucketIndexes: [], syncedAt: now }), { status: 200 }),
  });
  const expiredSaved = readJsonSafe(join(dir, 'expired-buckets.json'));
  assert.equal(expiredSaved.buckets.length, 1);
  assert.equal(expiredSaved.buckets[0].hourMs, ancient.hourMs, 'expired archive must store valid bucket object, never null');

  // 3. When a prior verified failure left a non-retained basis in replay-totals.json & pending-buckets.json,
  //    a later !canReplay sync that ACKs the identical bucket MUST clean up bases[key] too (no 400-day orphan).
  const b3 = { hourMs: h - 2 * 3_600_000, source: 'cli', model: 'Gemini 4 Neon', inputTokens: 3000, outputTokens: 400, cacheReadTokens: 0, thinkingTokens: 0, steps: 3, estUsd: 0.03 };
  await assert.rejects(() =>
    pushClientSync({
      cfg,
      home,
      payload: {
        deviceId: 'dev_a1',
        syncedAt: now,
        usageThroughAt: now,
        lookbackDays: 31,
        account: { status: 'verified', emailHash: boundHash },
        buckets: [b3],
      },
      nextSyncedHashes: { [bucketKey(b3)]: bucketFingerprint(b3) },
      attributedHashes: { [bucketKey(b3)]: bucketFingerprint(b3) },
      scan: null,
      fetchFn: async () => new Response('down', { status: 503 }),
    }),
  );
  assert.ok(readJsonSafe(join(dir, 'replay-totals.json'))?.buckets?.[bucketKey(b3)], 'failed verified sync records replay basis');
  const ackUnknown = await pushClientSync({
    cfg,
    home,
    payload: {
      deviceId: 'dev_a1',
      syncedAt: now + 60_000,
      usageThroughAt: now + 60_000,
      lookbackDays: 31,
      account: { status: 'unknown', emailHash: null },
      buckets: [b3],
    },
    nextSyncedHashes: { [bucketKey(b3)]: bucketFingerprint(b3) },
    attributedHashes: {},
    scan: null,
    fetchFn: async () => new Response(JSON.stringify({ ok: true, acceptedBuckets: 1, acceptedBucketIndexes: [0], syncedAt: now + 60_000 }), { status: 200 }),
  });
  assert.equal(ackUnknown.lowerBoundBucketCount, 0, 'ACK under !canReplay must clear non-retained replay-totals basis');
  assert.equal(readJsonSafe(join(dir, 'replay-totals.json')), null, 'replay-totals.json must not be orphaned after identical pending ACK');
});

test(
  'master refresh uses the managed binary and never reports a failed refresh as a fresh upload',
  { skip: process.platform === 'win32' },
  async (t) => {
    const home = profile(t);
    const dir = join(home, '.gemini', 'bin');
    mkdirSync(dir, { recursive: true });
    const agy = join(dir, 'agy');
    const fake = (answer) =>
      writeFileSync(
        agy,
        `#!/usr/bin/env node
const args=process.argv.slice(2).join(' ');
if (args==='--version') console.log('1.5.30');
else if (args==='login --status') console.log('Signed in as master@example.test (Google OAuth).');
else if (args==='usage --json') console.log(JSON.stringify(${JSON.stringify(answer)}));
else process.exit(1);
`,
        { mode: 0o755 },
      );
    const server = await startNodeServer({ dbPath: ':memory:', port: 0, host: '127.0.0.1', adminKey: 'test' });
    t.after(() => server.close());
    const origin = 'http://127.0.0.1:' + server.port;
    upsertHostEntry({ id: 'demo', url: origin, adminKey: 'test' }, { home });
    const overview = () => adminApiRequest({ url: origin, adminKey: 'test', path: '/api/admin/overview' });
    const exec = (...args) =>
      runNode(process.execPath, ['--import', preload, cli, ...args], {
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          AGY_TEST_PROFILE: home,
          AGY_TEST_BOARD_ORIGIN: origin,
          AGY_BIN: agy,
        },
      });
    fake({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              buckets: [
                { id: 'gemini-weekly', remaining_fraction: 0.73 },
                { id: '3p-weekly', remaining_fraction: 0.42 },
              ],
            },
          ],
        },
      },
    });
    await exec('master', 'bind', '--yes');
    const first = (await overview()).masterSubscriptionQuota;
    assert.equal(first.gemini.weeklyPct, 73);
    assert.equal(first.thirdParty.weeklyPct, 42);
    assert.equal(existsSync(join(clientConfigDir(home), 'family-quota-auth.json')), false);
    const config = JSON.parse(readFileSync(join(clientConfigDir(home), 'master.json'), 'utf8'));
    assert.equal(config.emailHash, hashEmailSha256('master@example.test'));
    fake({ status: 'ERROR', message: 'SUBSCRIPTION_REQUIRED (#3501) raw-private-string' });
    await assert.rejects(exec('master', 'sync', '--refresh'), (err) => {
      assert.match(err.stderr, /subscription-required/);
      assert.doesNotMatch(err.stdout + err.stderr, /raw-private-string|✓ Synced/);
      return true;
    });
    assert.equal((await overview()).masterSubscriptionQuota.observedAt, first.observedAt);
    const reuse = await exec('master', 'sync', '--no-probe');
    assert.match(reuse.stdout, /cache/i);
    assert.equal((await overview()).quotaRefresh.reason, 'subscription-required');
    await adminApiRequest({
      url: origin,
      adminKey: 'test',
      path: '/api/admin/master-quota/refresh',
      method: 'POST',
      body: { action: 'request' },
    });
    await exec('sync', '--no-probe');
    assert.equal((await overview()).quotaRefresh.state, 'pending');
    fake({ status: 'SUCCESS', groups: [{ buckets: [{ id: 'gemini-weekly', remaining_fraction: 0.58 }] }] });
    await exec('sync');
    const after = await overview();
    assert.equal(after.quotaRefresh.state, 'captured');
    assert.equal(after.masterSubscriptionQuota.gemini.weeklyPct, 58);
    assert.equal(after.masterSubscriptionQuota.thirdParty.weeklyPct, 42);
    assert.equal(after.masterSubscriptionQuota.windowObservedAt['3p-weekly'], first.windowObservedAt['3p-weekly']);
  },
);

test(
  'manager with a member seat reuses one query and uploads usage without stale quota on failure',
  { skip: process.platform === 'win32' },
  async (t) => {
    const home = profile(t);
    const dir = join(home, '.gemini', 'bin');
    mkdirSync(dir, { recursive: true });
    const email = 'shared@example.test';
    const calls = join(home, 'calls.txt');
    const agy = join(dir, 'agy');
    writeFileSync(
      agy,
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2).join(' ');
if (args === '--version') console.log('1.5.30');
else if (args === 'login --status') console.log('Signed in as shared@example.test (Google OAuth).');
else if (args === 'usage --json') {
  fs.appendFileSync(${JSON.stringify(calls)}, 'query\\n');
  console.log(JSON.stringify(fs.existsSync(${JSON.stringify(join(home, 'failed'))})
    ? {status:'ERROR', message:'PERMISSION_DENIED'}
    : {groups:[{buckets:[{id:'gemini-weekly', remaining_fraction:0.62}]}]}));
} else process.exit(1);
`,
      { mode: 0o755 },
    );
    const server = await startNodeServer({ dbPath: ':memory:', port: 0, host: '127.0.0.1', adminKey: 'demo' });
    t.after(() => server.close());
    const origin = 'http://127.0.0.1:' + server.port;
    upsertHostEntry({ id: 'demo', url: origin, adminKey: 'demo' }, { home });
    const member = await adminApiRequest({
      url: origin,
      adminKey: 'demo',
      path: '/api/admin/members',
      method: 'POST',
      body: { name: 'Manager', email, role: 'manager', usageSince: null },
    });
    await runCli(home, origin, ['join', member.inviteUri, '--no-hook']);
    await runCli(home, origin, ['sync', '--refresh-quota']);
    const memberStatus = await runCli(home, origin, ['master', 'status', '--no-probe']);
    assert.match(memberStatus.stdout, /gemini-weekly.*62%.*agy-usage/);
    assert.doesNotMatch(memberStatus.stdout, /shared@example\.test/);
    await runCli(home, origin, ['master', 'bind', '--yes', '--no-hook']);
    const readPayload = () => JSON.parse(readFileSync(join(clientConfigDir(home), 'last-payload.json'), 'utf8'));
    assert.equal(existsSync(join(home, '.gemini', 'config', 'hooks.json')), false);
    const count = () => readFileSync(calls, 'utf8').trim().split('\n').length;
    const initial = count();
    await runCli(home, origin, ['sync', '--refresh-quota']);
    assert.equal(count(), initial + 1);
    assert.equal(readPayload().subscriptionQuota.buckets['gemini-weekly'].remainingFraction, 0.62);
    const before = readPayload().syncedAt;
    writeFileSync(join(home, 'failed'), '');
    await assert.rejects(runCli(home, origin, ['sync', '--refresh-quota']), (err) => {
      assert.equal(err.code, 1);
      assert.match(err.stderr, /forbidden/);
      return true;
    });
    assert.equal(count(), initial + 2);
    assert.ok(readPayload().syncedAt > before);
    assert.equal(readPayload().subscriptionQuota, undefined);
    const check = await runCli(home, origin, ['master', 'status']);
    assert.match(check.stdout, /forbidden/);
    assert.match(check.stdout, /gemini-weekly.*agy-usage/);
    assert.match(check.stdout, /1\.5\.30/);
  },
);

for (const independent of [false, true]) test(
  independent
    ? 'IDE Stop uses the saved manager profile through a real terminal while the personal account is busy'
    : 'IDE Stop reaches the board through a real terminal and a managed agy with no login files',
  { skip: process.platform === 'win32', timeout: 30_000 },
  async (t) => {
    const { handleStop, inspectAntigravityIntegration } = await import('../packages/cli/src/hook.mjs');
    const { ingestActiveStatusLine, readRecentCliSession, listQuotaProfiles } = await import('../packages/core/src/index.mjs');
    const { dirname } = await import('node:path');
    const home = join(profile(t), 'IDE user');
    const bin = join(home, '.gemini', 'bin');
    mkdirSync(bin, { recursive: true });
    const calls = join(home, 'calls.txt');
    const email = 'manager@example.test';
    const exe = join(bin, 'agy');
    writeFileSync(
      exe,
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const other = ${independent};
const path = require('node:path');
const saved = path.join(process.env.HOME, 'oauth-test');
const isolated = process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE === '1' &&
  process.env.HOME !== ${JSON.stringify(home)} && process.env.USERPROFILE === process.env.HOME &&
  process.env.GEMINI_HOME === path.join(process.env.HOME, '.gemini');
fs.appendFileSync(${JSON.stringify(calls)}, args[0] + '\\n');
if (process.env.AGY_FAMILY_ADMIN_KEY) process.exit(10);
if (args[0] === '--version') console.log('1.5.31');
else if (args.join(' ') === 'login') {
  if (!isolated) process.exit(14);
  fs.writeFileSync(saved, 'manager@example.test');
} else if (args.join(' ') === 'login --status') {
  if (isolated && !fs.existsSync(saved)) { console.error('Error: not signed in'); process.exit(1); }
  const email = isolated ? fs.readFileSync(saved, 'utf8') : other ? 'personal@example.test' : 'manager@example.test';
  console.log('Signed in as ' + email + ' (Google OAuth).');
}
else if (args[0] === '--settings') {
  if (other && (!isolated || !fs.existsSync(saved))) process.exit(15);
  if (!process.stdin.isTTY || !process.stdout.isTTY || args.length !== 2) process.exit(11);
  const { command } = JSON.parse(fs.readFileSync(args[1], 'utf8')).statusLine;
  const quota = Object.fromEntries(['gemini-5h', 'gemini-weekly', '3p-5h', '3p-weekly']
    .map((id, index) => [id, { remaining_fraction: [0.83, 0.73, 0.63, 0.53][index] }]));
  const input = JSON.stringify({ email: 'manager@example.test', quota, plan_tier: 'Pro', transcript_path: 'private' });
  require('node:child_process').execSync(command, { input });
  setTimeout(() => process.exit(0), 3000);
} else process.exit(12);
`,
      { mode: 0o755 },
    );
    const env = {
      HOME: home,
      PATH: dirname(process.execPath) + ':/usr/bin:/bin',
      AGY_FAMILY_ADMIN_KEY: 'fixture-only',
      LANG: 'en_US.UTF-8',
    };
    await runNode(process.execPath, [cli, 'master', 'bind', '--email', email], { env });
    assert.equal(inspectAntigravityIntegration({ home }).hookEnabled, true);
    if (independent) {
      await runNode(process.execPath, [cli, 'login'], { env });
      ingestActiveStatusLine({ email: 'personal@example.test', agent_state: 'working' }, { home });
      writeFileSync(calls, '');
    }
    const server = await startNodeServer({ dbPath: ':memory:', port: 0, host: '127.0.0.1', adminKey: 'demo' });
    t.after(() => server.close());
    const url = 'http://127.0.0.1:' + server.port;
    upsertHostEntry({ id: 'demo', url, adminKey: 'demo' }, { home });
    let sync;
    handleStop({
      home,
      cliPath: cli,
      spawnFn(executable, args) {
        sync = runNode(executable, args, { env, timeout: 20_000 });
        return { unref() {} };
      },
    });
    assert.ok(sync);
    await sync;
    const { masterSubscriptionQuota: q } = await adminApiRequest({
      url,
      adminKey: 'demo',
      path: '/api/admin/overview',
    });
    assert.deepEqual(
      [q.gemini.fiveHourPct, q.gemini.weeklyPct, q.thirdParty.fiveHourPct, q.thirdParty.weeklyPct],
      [83, 73, 63, 53],
    );
    assert.equal(q.windowSource['3p-weekly'], independent ? 'agy-profile-statusline' : 'agy-family-statusline');
    assert.equal(JSON.stringify(q).includes('private'), false);
    if (independent) {
      assert.equal(readRecentCliSession({ home }).emailHash, hashEmailSha256('personal@example.test'));
      await runNode(process.execPath, [cli, 'master', 'sync', '--quiet', '--after-turn'], { env });
      assert.equal(listQuotaProfiles({ home }).length, 1);
    }
    assert.deepEqual(readFileSync(calls, 'utf8').trim().split('\n'), ['--version', 'login', '--settings']);
    await runNode(process.execPath, [cli, 'master', 'unlink'], { env });
    assert.deepEqual(listQuotaProfiles({ home }), []);
    assert.equal(inspectAntigravityIntegration({ home }).hookEnabled, false);
  },
);

test('a linked manager can refresh the saved owner quota across CLI processes while the active account is personal',
  { skip: process.platform === 'win32' }, async t => {
    const home = profile(t);
    const bin = join(home, '.gemini', 'bin');
    mkdirSync(bin, { recursive: true });
    const agy = join(bin, 'agy');
    const active = join(home, 'identity');
    const chosen = join(home, 'choose');
    const readings = join(home, 'readings');
    const owner = 'owner@example.test';
    const personal = 'personal@example.test';
    writeFileSync(active, owner);
    writeFileSync(chosen, owner);
    writeFileSync(agy, `#!/bin/sh
case "$*" in
  --version) echo 1.5.30 ;;
  login)
    test "$AGY_CLI_FORCE_FILE_TOKEN_STORAGE" = 1 || exit 4
    cp "${chosen}" "$HOME/identity" ;;
  "login --status")
    if [ ! -f "$HOME/identity" ]; then echo 'Error: not signed in' >&2; exit 1; fi
    echo "Signed in as $(cat "$HOME/identity") (Google OAuth)." ;;
  "usage --json")
    if [ "$AGY_CLI_FORCE_FILE_TOKEN_STORAGE" = 1 ]; then value=0.23; else value=0.95; fi
    echo "$value" >> "${readings}"
    echo '{"groups":[{"buckets":[{"id":"gemini-weekly","remaining_fraction":'$value'},{"id":"3p-weekly","remaining_fraction":0.76}]}]}' ;;
  *) exit 9 ;;
esac
`, { mode: 0o755 });
    const server = await startNodeServer({ dbPath: ':memory:', port: 0, host: '127.0.0.1', adminKey: 'fixture' });
    t.after(() => server.close());
    const url = 'http://127.0.0.1:' + server.port;
    const admin = { url, adminKey: 'fixture' };
    upsertHostEntry({ ...admin, id: 'manager' }, { home });
    const seat = await adminApiRequest({
      ...admin, path: '/api/admin/members', method: 'POST', body: { name: 'Owner', email: owner, role: 'manager' },
    });
    await joinFamilyBoard(seat.inviteUri, { home });
    const exec = (...args) => runNode(process.execPath, [cli, ...args], {
      env: { HOME: home, AGY_BIN: agy, PATH: '/usr/bin:/bin' },
    });
    await exec('master', 'bind', '--yes', '--no-hook');
    writeFileSync(active, personal);
    await exec('login');
    assert.equal(readFileSync(active,'utf8'), personal);
    const status = await exec('login', '--status');
    assert.match(status.stdout, /ow\*\*\*@example.test/);
    assert.doesNotMatch(status.stdout, /owner@example|personal@example/);
    await runCli(home, url, ['sync', '--refresh-quota']);
    const payload = JSON.parse(readFileSync(join(clientConfigDir(home), 'last-payload.json'), 'utf8'));
    assert.equal(payload.account.status, 'mismatch');
    assert.equal(payload.subscriptionQuota.emailHash, hashEmailSha256(owner));
    assert.equal(payload.subscriptionQuota.buckets['gemini-weekly'].remainingFraction, 0.23);
    assert.doesNotMatch(JSON.stringify(payload), /personal@example|owner@example|quota-profiles|session-[a-f0-9]{32}/);
    const overview = () => adminApiRequest({ ...admin, path: '/api/admin/overview' });
    const q = (await overview()).masterSubscriptionQuota;
    assert.equal(q.gemini.weeklyPct, 23);
    assert.equal(q.thirdParty.weeklyPct, 76);
    assert.equal(q.windowSource['gemini-weekly'], 'agy-profile-usage');
    const history = () => readFileSync(readings, 'utf8').trim().split('\n');
    assert.deepEqual(history(), ['0.95', '0.23']);
    await adminApiRequest({
      ...admin, path: '/api/admin/master-quota/refresh', method: 'POST', body: { action: 'request' },
    });
    await runCli(home, url, ['sync']);
    const refreshed = await overview();
    assert.equal(refreshed.quotaRefresh.state, 'captured');
    assert.equal(refreshed.masterSubscriptionQuota.windowSource['3p-weekly'], 'agy-profile-usage');
    assert.ok(refreshed.masterSubscriptionQuota.observedAt > q.observedAt);
    await runCli(home, url, ['sync']);
    assert.deepEqual(history(), ['0.95', '0.23', '0.23']);
    writeFileSync(chosen, personal);
    await assert.rejects(exec('login'), /account-mismatch/);
    await exec('master', 'sync');
    await exec('logout');
    assert.equal(readFileSync(active,'utf8'), personal);
    await assert.rejects(exec('master','sync'), /account-mismatch/);
    assert.equal((await overview()).masterSubscriptionQuota.gemini.weeklyPct, 23);
    assert.deepEqual(history(), ['0.95', '0.23', '0.23', '0.23']);
  });

test('#52: throttled Stop stages step-digest watermarks locally, recovers use-and-delete turns without double-counting, and bypasses throttle on local chat deletion/shrinkage', async (t) => {
  const { drainPendingSync } = await import('../packages/cli/src/pending-sync.mjs');
  const { installAntigravityIntegration, handleStop } = await import('../packages/cli/src/hook.mjs');
  const {
    evaluateLocalTamperBaseline,
    getRootMembership,
    MIN_REGRESSION_FORCE_SYNC_COOLDOWN_MS,
    readJsonSafe,
    resolveMembershipStateDir,
    stageLocalTurnSnapshot,
  } = await import('../packages/cli/src/client-state.mjs');

  // 1. Unit check: single-session step shrinkage & 15s anti-flood cooldown state machine
  const base0 = evaluateLocalTamperBaseline({
    prevBaseline: null,
    baselineScope: 'scope-52',
    odometer: { dbFiles: 3, allTimeSteps: 40, allTimeTokens: 80_000 },
    sessionWatermarks: [{ id: 'aabbccddeeff', steps: 20, tokens: 50_000, lastTsMs: 1_000_000 }],
    now: 1_000_000,
  });
  assert.equal(base0.regressionDetected, false);
  assert.equal(base0.forceImmediate, false);

  // Shrinking a single session from 20 -> 5 steps triggers immediate forced sync even if aggregate odometer grew!
  const shrunk = evaluateLocalTamperBaseline({
    prevBaseline: base0.nextBaseline,
    baselineScope: 'scope-52',
    odometer: { dbFiles: 4, allTimeSteps: 45, allTimeTokens: 90_000 },
    sessionWatermarks: [{ id: 'aabbccddeeff', steps: 5, tokens: 12_000, lastTsMs: 1_001_000 }],
    now: 1_001_000,
  });
  assert.equal(shrunk.regressionDetected, true);
  assert.equal(shrunk.forceImmediate, true);

  // Simulate pushClientSync completing the forced sync at t = 1_002_000, then another deletion 3s later (< 15s cooldown)
  const postSyncBase = { ...shrunk.nextBaseline, pendingForceSync: false, lastForcedAt: 1_002_000 };
  const withinCooldown = evaluateLocalTamperBaseline({
    prevBaseline: postSyncBase,
    baselineScope: 'scope-52',
    odometer: { dbFiles: 3, allTimeSteps: 40, allTimeTokens: 80_000 },
    sessionWatermarks: [],
    now: 1_005_000,
  });
  assert.equal(withinCooldown.regressionDetected, true);
  assert.equal(withinCooldown.forceImmediate, false, 'must respect 15s anti-flood cooldown');
  assert.equal(withinCooldown.nextBaseline.pendingForceSync, true, 'must latch pendingForceSync across cooldown');

  const afterCooldown = evaluateLocalTamperBaseline({
    prevBaseline: withinCooldown.nextBaseline,
    baselineScope: 'scope-52',
    odometer: { dbFiles: 3, allTimeSteps: 40, allTimeTokens: 80_000 },
    sessionWatermarks: [],
    now: 1_002_000 + MIN_REGRESSION_FORCE_SYNC_COOLDOWN_MS + 100,
  });
  assert.equal(afterCooldown.forceImmediate, true, 'latched regression flushes as soon as 15s cooldown expires');

  // 2. Full end-to-end client + server test: 300s syncIntervalSeconds, use-and-delete inside throttle window!
  const home = profile(t);
  const server = await startNodeServer({ dbPath: ':memory:', port: 0, host: '127.0.0.1', adminKey: 'fixture' });
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.port}`;

  await adminApiRequest({
    url: origin,
    adminKey: 'fixture',
    path: '/api/admin/settings',
    method: 'PATCH',
    body: { syncIntervalSeconds: 300 },
  });

  const convDir = join(home, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(convDir, { recursive: true });
  const now = Date.now();
  const curHourStart = Math.floor(now / HOUR_MS) * HOUR_MS;
  const tStep1 = Math.max(curHourStart + 1000, now - 20_000);
  const tStep2 = tStep1 + 2000;
  const tStep3 = tStep1 + 4000;

  const writeChatDb = (filePath, rows) => {
    const d = new DatabaseSync(filePath);
    d.exec('CREATE TABLE steps (step_type INTEGER, status INTEGER, metadata BLOB)');
    for (const r of rows) {
      d.prepare('INSERT INTO steps VALUES (15, 3, ?)').run(makeStepMetadata(r));
    }
    d.close();
  };

  const db1Path = join(convDir, 'chat-1.db');
  writeChatDb(db1Path, [{ tsMs: tStep1, input: 100_000, output: 10_000 }]);

  const familyEmail = 'member52@example.test';
  writeFileSync(join(home, '.gemini', 'jetski-standalone-oauth-token'), JSON.stringify({ id_token_email: familyEmail }));

  const created = await adminApiRequest({
    url: origin,
    adminKey: 'fixture',
    path: '/api/admin/members',
    method: 'POST',
    body: { name: 'Member52', email: familyEmail, usageSince: null },
  });
  await runCli(home, origin, ['join', created.inviteUri, '--no-hook']);

  const readServerTokens = async () =>
    Number((await server.db.get('SELECT SUM(input_tokens) AS n FROM usage_buckets WHERE member_id = ?', [created.member.id]))?.n || 0);
  assert.equal(await readServerTokens(), 100_000);

  // Install hook & spawn tracker so we drive `drainPendingSync` deterministically
  const workers = [];
  const hookOpts = {
    home,
    cliPath: cli,
    spawnFn(_exe, args) {
      if (args[1] === 'drain-pending') workers.push(args[2]);
      return { pid: process.pid, unref() {}, on() {} };
    },
  };
  installAntigravityIntegration(hookOpts);
  const stateDir = resolveMembershipStateDir(home, getRootMembership(home));

  // Turn 2 finishes 10s into the 300s throttle window (+500,000 input tokens in chat-2.db)
  const db2Path = join(convDir, 'chat-2.db');
  writeChatDb(db2Path, [
    { tsMs: tStep2, input: 300_000, output: 20_000 },
    { tsMs: tStep2 + 500, input: 200_000, output: 15_000 },
  ]);
  handleStop(hookOpts);
  assert.equal(workers.length, 1);

  // While throttled, stageLocalTurnSnapshot locks chat-2.db's 500,000 tokens + step digests locally with 0 HTTP uploads
  const stage1 = await stageLocalTurnSnapshot({ cfg: getRootMembership(home), home });
  assert.equal(stage1.staged, true);
  assert.equal(stage1.regressionDetected, false);
  assert.equal(stage1.forceImmediate, false);
  const stagedPending = readJsonSafe(join(stateDir, 'pending-buckets.json'));
  assert.equal(stagedPending?.stagedOnly, true, 'normal throttled staging marks stagedOnly=true to avoid extra /auth/me');
  assert.equal(stagedPending?.buckets?.[0]?.inputTokens, 600_000);
  assert.equal(await readServerTokens(), 100_000, 'server still at 100k during quiet throttle window');

  // Member IMMEDIATELY deletes chat-2.db inside the 300s throttle window ("use-and-delete" attempt!)
  const savedDb2Bytes = readFileSync(db2Path);
  rmSync(db2Path, { force: true });

  // Run REAL `drain-pending` CLI while 280+ seconds STILL remain on the 300s syncIntervalSeconds schedule!
  // It must detect the deletion via `stage`, bypass the remaining 280s throttle immediately, and upload all 600,000 tokens!
  await runCli(home, origin, ['drain-pending', workers[0]]);
  assert.equal(
    await readServerTokens(),
    600_000,
    'throttled turn tokens (100k + 500k deleted chat) must be immediately flushed despite chat-2.db deletion!',
  );
  const tamperEvents = await server.db.all(
    "SELECT kind, summary FROM integrity_events WHERE member_id = ? AND kind LIKE 'odometer.%'",
    [created.member.id],
  );
  // Note: server odometer was 1 DB / 1 step before Turn 2 and is still 1 DB / 1 step after chat-2.db was created & deleted between syncs,
  // proving client-side local baseline caught a between-sync deletion that server odometer alone could never have seen!
  assert.equal(tamperEvents.length, 0);

  // Add Turn 3 (+50,000 tokens in chat-3.db) AND restore chat-2.db later: step-digest union must produce 650,000 (never 1,150,000!)
  const db3Path = join(convDir, 'chat-3.db');
  writeChatDb(db3Path, [{ tsMs: tStep3, input: 50_000, output: 5_000 }]);
  await runCli(home, origin, ['sync', '--no-probe']);
  assert.equal(await readServerTokens(), 650_000, 'subsequent turn in same hour adds +50k on top of retained 600k');

  writeFileSync(db2Path, savedDb2Bytes);
  await runCli(home, origin, ['sync', '--no-probe']);
  assert.equal(await readServerTokens(), 650_000, 'restoring deleted chat-2.db must never double-count its 500k tokens');

  // 3. P1-1 & P1-2 guards:
  //    - Stale `agy-login` CLI identity in active-account.json must NOT poison account-ledger.json or stage CLI turns prematurely
  //    - `blockedByMinVersion` suppresses `forceImmediate` so 426-gated clients never loop unthrottled on Stop
  const { writeActiveAccountCache, hashEmailSha256 } = await import('../packages/core/src/index.mjs');
  rmSync(join(home, '.gemini', 'jetski-standalone-oauth-token'), { force: true });
  writeActiveAccountCache(hashEmailSha256('stale-other@example.test'), {
    home,
    slot: 'cli',
    source: 'agy-login',
    now: Date.now(),
  });
  const ledgerBefore = readJsonSafe(join(stateDir, 'account-ledger.json'));
  const db4Path = join(convDir, 'chat-4.db');
  writeChatDb(db4Path, [{ tsMs: tStep3 + 1000, input: 77_000, output: 1_000 }]);
  const staleStage = await stageLocalTurnSnapshot({ cfg: getRootMembership(home), home });
  assert.equal(staleStage.staged, false, 'must not stage CLI turn when active-account.json has mismatch/stale agy-login');
  assert.deepEqual(
    readJsonSafe(join(stateDir, 'account-ledger.json')),
    ledgerBefore,
    'must not poison account-ledger.json excluded totals before runSyncOnce refreshes live CLI login',
  );
});

test('#58: updating a standalone collector must not install an IDE hook', async t => {
  const home = profile(t);
  const stub = new URL('./fixtures/update-stub.mjs', import.meta.url).href;
  const update = (...extra) => runNode(process.execPath, ['--import', stub, cli, 'update', ...extra], {
    env: { ...process.env, AGY_TEST_PROFILE: home, HOME: home, USERPROFILE: home },
  });
  await runCli(home, '', ['master', 'bind', '--email', 'collector@example.test', '--no-hook', '--no-probe']);
  assert.doesNotMatch((await update()).stdout, /fixture: hook on/);
  await runCli(home, '', ['hook', 'on']);
  assert.match((await update()).stdout, /fixture: hook on/);
  assert.doesNotMatch((await update('--no-hook')).stdout, /fixture: hook on/);
});

test('#54: doctor distinguishes concurrent family and personal sessions without exposing source emails or hashes', async t => {
  const { runFamilyDoctor, formatDoctorReport } = await import('../packages/cli/src/doctor.mjs');
  const { writeActiveAccountCache } = await import('../packages/core/src/account.mjs');
  const { writeClientMemberships } = await import('../packages/cli/src/client-state.mjs');
  const home = profile(t);
  const now = Date.now();
  const expectedEmailHash = hashEmailSha256('family54@example.test');
  const other = hashEmailSha256('private54@example.test');
  writeClientMemberships(home, { activeId: 'primary', memberships: [
    { id: 'primary', url: 'https://example.test', token: 'fixture-private', expectedEmailHash, memberId: 'm1' },
  ] });
  writeActiveAccountCache(expectedEmailHash, { home, slot: 'desktop', source: 'hook', now });
  writeActiveAccountCache(other, { home, slot: 'cli', source: 'statusline', now });
  const report = await runFamilyDoctor({ home, offline: true, now });
  const [member] = report.checks.find(c => c.id === 'memberships').memberships;
  assert.deepEqual(member.accountBySource, { desktopApp: 'matched', ide: 'unknown', cli: 'mismatch' });
  assert.equal(member.accountStatus, 'mixed');
  assert.match(formatDoctorReport(report), /桌面端.*匹配.*IDE.*待确认.*CLI.*非绑定/);
  const raw = JSON.stringify(report);
  for (const item of [expectedEmailHash, other, 'family54@', 'private54@', 'fixture-private']) assert.equal(raw.includes(item), false);
});

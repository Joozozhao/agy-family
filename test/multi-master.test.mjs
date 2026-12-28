import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  adminApiRequest,
  hostConfigPath,
  hostsRegistryPath,
  readHostsRegistry,
  upsertHostEntry,
} from '../packages/cli/src/host.mjs';
import { clientConfigDir, joinFamilyBoard, removeClientMembership } from '../packages/cli/src/client-state.mjs';
import { handleStop } from '../packages/cli/src/hook.mjs';
import {
  hashEmailSha256,
  ingestStatusLineQuotaPayload,
  listQuotaProfiles,
  localQuotaCachePath,
  masterConfigPath,
} from '../packages/core/src/index.mjs';
import { startNodeServer } from '../packages/server-node/src/server.mjs';

const execFileAsync = promisify(execFile);
const CLI = fileURLToPath(new URL('../packages/cli/bin/agy-family.mjs', import.meta.url));

async function waitFor(fn, { timeoutMs = 5000, intervalMs = 25, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

const EMAIL_X = 'master-x@example.test';
const EMAIL_Y = 'master-y@example.test';
const EMAIL_MEM_Y = 'member-y@example.test';
const EMAIL_P = 'personal@example.test';
const HASH_X = hashEmailSha256(EMAIL_X);
const HASH_Y = hashEmailSha256(EMAIL_Y);

function makeDevice(t, name = 'dev') {
  const home = mkdtempSync(join(tmpdir(), `agf-mm-${name}-`));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const binDir = join(home, '.gemini', 'bin');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(clientConfigDir(home), { recursive: true });
  writeFileSync(join(clientConfigDir(home), 'pricing-cache.json'), JSON.stringify({ fetchedAt: Date.now(), source: 'fixture', rates: {} }));

  const activeFile = join(home, 'identity');
  const chosenFile = join(home, 'choose-login');
  const delayFlag = join(home, 'delay-usage-ms');
  const startedFlag = join(home, 'usage-started');
  const releaseFlag = join(home, 'usage-release');
  writeFileSync(activeFile, EMAIL_P);
  writeFileSync(chosenFile, EMAIL_X);

  const agy = join(binDir, 'agy');
  writeFileSync(
    agy,
    `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2).join(' ');
const idFile = path.join(process.env.HOME, 'identity');
if (args === '--version') {
  console.log('1.5.31');
} else if (args === 'login') {
  if (process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE !== '1') process.exit(4);
  fs.copyFileSync(${JSON.stringify(chosenFile)}, idFile);
} else if (args === 'login --status') {
  if (!fs.existsSync(idFile)) {
    console.error('Error: not signed in');
    process.exit(1);
  }
  console.log('Signed in as ' + fs.readFileSync(idFile, 'utf8').trim() + ' (Google OAuth).');
} else if (args === 'usage --json') {
  if (!fs.existsSync(idFile)) process.exit(2);
  if (fs.existsSync(${JSON.stringify(delayFlag)})) {
    fs.writeFileSync(${JSON.stringify(startedFlag)}, '1');
    const deadline = Date.now() + Number(fs.readFileSync(${JSON.stringify(delayFlag)}, 'utf8') || 5000);
    while (Date.now() < deadline && !fs.existsSync(${JSON.stringify(releaseFlag)})) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  const email = fs.readFileSync(idFile, 'utf8').trim();
  const map = {
    ${JSON.stringify(EMAIL_X)}: [0.81, 0.71, 0.82, 0.72],
    ${JSON.stringify(EMAIL_Y)}: [0.34, 0.24, 0.35, 0.25],
    ${JSON.stringify(EMAIL_P)}: [0.99, 0.99, 0.99, 0.99],
  };
  const [g5, gw, c5, cw] = map[email] || [0.5, 0.5, 0.5, 0.5];
  console.log(JSON.stringify({
    status: 'SUCCESS',
    groups: [{
      buckets: [
        { id: 'gemini-5h', remaining_fraction: g5 },
        { id: 'gemini-weekly', remaining_fraction: gw },
        { id: '3p-5h', remaining_fraction: c5 },
        { id: '3p-weekly', remaining_fraction: cw },
      ],
    }],
  }));
} else {
  process.exit(9);
}
`,
    { mode: 0o755 },
  );

  const env = {
    HOME: home,
    USERPROFILE: home,
    GEMINI_HOME: join(home, '.gemini'),
    ORCA_USER_DATA_PATH: join(home, 'orca'),
    T3CODE_HOME: join(home, '.t3'),
    AGY_BIN: agy,
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
    LANG: 'en_US.UTF-8',
  };

  async function cli(args, { input = '', allowFail = false, timeout = 15_000, extraEnv = null } = {}) {
    const childEnv = extraEnv ? { ...env, ...extraEnv } : env;
    try {
      const p = execFileAsync(process.execPath, [CLI, ...args], { env: childEnv, timeout });
      if (p.child.stdin) p.child.stdin.end(input);
      const res = await p;
      return { ok: true, code: 0, stdout: res.stdout, stderr: res.stderr };
    } catch (err) {
      if (allowFail) {
        return { ok: false, code: err.code ?? 1, stdout: err.stdout || '', stderr: err.stderr || '' };
      }
      throw err;
    }
  }

  return {
    home,
    env,
    delayFlag,
    startedFlag,
    releaseFlag,
    setActive: (email) => writeFileSync(activeFile, email),
    setChosenLogin: (email) => writeFileSync(chosenFile, email),
    cli,
    spawnCli: (args) => {
      const p = execFileAsync(process.execPath, [CLI, ...args], { env, timeout: 15_000 });
      if (p.child.stdin) p.child.stdin.end('');
      return p;
    },
  };
}

async function startBoard(t, title, adminKey) {
  const s = await startNodeServer({
    dbPath: ':memory:',
    port: 0,
    host: '127.0.0.1',
    adminKey,
    envDefaults: { boardTitle: title },
  });
  t.after(() => s.close());
  const url = `http://127.0.0.1:${s.port}`;
  return {
    url,
    adminKey,
    overview: () => adminApiRequest({ url, adminKey, path: '/api/admin/overview' }),
    addMember: (body) =>
      adminApiRequest({ url, adminKey, path: '/api/admin/members', method: 'POST', body }),
    requestRefresh: () =>
      adminApiRequest({ url, adminKey, path: '/api/admin/master-quota/refresh', method: 'POST', body: { action: 'request' } }),
  };
}

test('multi-master: host link disambiguates colliding hostname without --name and guards same --name with different URL', { skip: process.platform === 'win32' }, async (t) => {
  const dev = makeDevice(t, 'link');
  const bx = await startBoard(t, 'Family X', 'fixture-key-x');
  const by = await startBoard(t, 'Family Y', 'fixture-key-y');

  await dev.cli(['host', 'link', '--url', bx.url, '--admin-key', bx.adminKey, '--title', 'Antigravity 家庭组']);
  const second = await dev.cli(['host', 'link', '--url', by.url, '--admin-key', by.adminKey, '--title', 'Antigravity 家庭组']);
  assert.match(second.stdout, /已被其他看板占用|自动保存为/);
  const reg = readHostsRegistry({ home: dev.home });
  assert.equal(reg.hosts.length, 2);
  assert.notEqual(reg.hosts[0].id, reg.hosts[1].id);

  // Ambiguous selector matching both default titles reports candidates rather than plain not-found
  const amb = await dev.cli(['master', 'status', '--group', 'Antigravity', '--no-probe'], { allowFail: true });
  assert.equal(amb.ok, false);
  assert.match(amb.stderr, /匹配到多个|multiple/i);
  assert.match(amb.stderr, new RegExp(reg.hosts[0].id));
  assert.match(amb.stderr, new RegExp(reg.hosts[1].id));

  // Explicit --name pointing to a different URL requires --force
  const bz = await startBoard(t, 'Family Z', 'fixture-key-z');
  const noForce = await dev.cli(['host', 'link', '--name', reg.hosts[0].id, '--url', bz.url, '--admin-key', bz.adminKey], { allowFail: true });
  assert.equal(noForce.ok, false);
  assert.match(noForce.stderr, /--force/);
  assert.equal(readHostsRegistry({ home: dev.home }).hosts.find((h) => h.id === reg.hosts[0].id).url, bx.url);

  // Bind master X to first board, then replace with --force -> old board master binding removed
  await dev.cli(['master', 'bind', '--group', reg.hosts[0].id, '--email', EMAIL_X, '--no-hook']);
  await dev.cli(['host', 'link', '--name', reg.hosts[0].id, '--url', bz.url, '--admin-key', bz.adminKey, '--force']);
  const updated = readHostsRegistry({ home: dev.home });
  assert.equal(updated.hosts.find((h) => h.id === reg.hosts[0].id).url, bz.url);
  assert.equal(existsSync(masterConfigPath(dev.home)), false);

  // Forced replacement onto an already-registered URL is rejected (no duplicate URLs)
  const dupUrl = await dev.cli(['host', 'link', '--name', reg.hosts[0].id, '--url', by.url, '--admin-key', by.adminKey, '--force'], { allowFail: true });
  assert.equal(dupUrl.ok, false);
  const afterDupUrl = readHostsRegistry({ home: dev.home }).hosts;
  assert.equal(afterDupUrl.filter((h) => h.url === by.url).length, 1);
  assert.equal(afterDupUrl.find((h) => h.id === reg.hosts[0].id).url, bz.url);
});

test('multi-master: dual bindings coexist, manual sync defaults to active bound board only, and --all syncs both', { skip: process.platform === 'win32' }, async (t) => {
  const devA = makeDevice(t, 'devA');
  const devB = makeDevice(t, 'devB');
  const bx = await startBoard(t, 'Family X', 'fixture-key-x');
  const by = await startBoard(t, 'Family Y', 'fixture-key-y');
  const byUnbound = await startBoard(t, 'Family Y Unbound', 'fixture-key-yu');

  await bx.addMember({ name: 'Owner X', email: EMAIL_X, role: 'manager' });
  await by.addMember({ name: 'Owner Y', email: EMAIL_Y, role: 'manager' });

  await devA.cli(['host', 'link', '--name', 'board-x', '--url', bx.url, '--admin-key', bx.adminKey]);
  await devA.cli(['host', 'link', '--name', 'board-y', '--url', by.url, '--admin-key', by.adminKey]);
  await devA.cli(['host', 'link', '--name', 'board-y-unbound', '--url', byUnbound.url, '--admin-key', byUnbound.adminKey]);

  // Bind X to board-x while active host is board-y-unbound -> top-level compatibility mirror MUST NOT expose X
  await devA.cli(['master', 'bind', '--group', 'board-x', '--email', EMAIL_X, '--no-hook']);
  const rawMirrorCheck = JSON.parse(readFileSync(masterConfigPath(devA.home), 'utf8'));
  assert.equal(rawMirrorCheck.emailHash, undefined);
  assert.equal(rawMirrorCheck.activeKey, byUnbound.url);
  // Manager mismatch on bound board-y rejected immediately before writing or claiming; duplicate email on unbound board requires --force
  const mismatchBind = await devA.cli(['master', 'bind', '--group', 'board-y', '--email', EMAIL_X, '--no-hook'], { allowFail: true });
  assert.equal(mismatchBind.ok, false);
  assert.match(mismatchBind.stderr, /differs from/);
  const dup = await devA.cli(['master', 'bind', '--group', 'board-y-unbound', '--email', EMAIL_X, '--no-hook'], { allowFail: true });
  assert.equal(dup.ok, false);
  assert.match(dup.stderr, /--force/);

  // Before binding Y, devA (active=board-y-unbound) must refuse manual master sync and NOT pollute unbound board
  await devA.cli(['host', 'use', 'board-y-unbound']);
  const syncUnbound = await devA.cli(['master', 'sync', '--no-probe'], { allowFail: true });
  assert.equal(syncUnbound.ok, false);
  assert.equal((await byUnbound.overview()).masterSubscriptionQuota?.configured ?? false, false);

  // Dual-device: board-y requests refresh; devA (bound only to X, active=board-y) must NOT claim it; devB (bound to Y) succeeds
  await devB.cli(['host', 'link', '--name', 'board-y', '--url', by.url, '--admin-key', by.adminKey]);
  devB.setActive(EMAIL_Y);
  await devB.cli(['master', 'bind', '--email', EMAIL_Y, '--no-hook']);
  await by.requestRefresh();
  await devA.cli(['host', 'use', 'board-y']);
  await devA.cli(['sync'], { allowFail: true });
  assert.equal((await by.overview()).quotaRefresh.state, 'pending');
  await devB.cli(['sync']);
  assert.equal((await by.overview()).quotaRefresh.state, 'captured');
  assert.equal((await by.overview()).masterSubscriptionQuota.gemini.weeklyPct, 24);

  // Bind Y to board-y on devA; both coexist; login allows both X and Y, rejects P
  await devA.cli(['master', 'bind', '--group', 'board-y', '--email', EMAIL_Y, '--no-hook']);
  const rawMaster = JSON.parse(readFileSync(masterConfigPath(devA.home), 'utf8'));
  assert.equal(rawMaster.version, 2);
  assert.equal(rawMaster.bindings.length, 2);

  devA.setActive(EMAIL_P);
  devA.setChosenLogin(EMAIL_X);
  await devA.cli(['login']);
  devA.setChosenLogin(EMAIL_Y);
  await devA.cli(['login']);
  devA.setChosenLogin(EMAIL_P);
  const badLogin = await devA.cli(['login'], { allowFail: true });
  assert.equal(badLogin.ok, false);

  // Manual master sync defaults to active host only (board-y) and hints --all
  await devA.cli(['host', 'use', 'board-y']);
  const oneSync = await devA.cli(['master', 'sync']);
  assert.match(oneSync.stdout, /--all/);
  assert.equal((await by.overview()).masterSubscriptionQuota.gemini.weeklyPct, 24);
  assert.equal((await bx.overview()).masterSubscriptionQuota?.configured ?? false, false);

  // Explicit --all syncs both
  await devA.cli(['master', 'sync', '--all']);
  assert.equal((await bx.overview()).masterSubscriptionQuota.gemini.weeklyPct, 71);
  assert.equal((await by.overview()).masterSubscriptionQuota.gemini.weeklyPct, 24);
  assert.equal((await byUnbound.overview()).masterSubscriptionQuota?.configured ?? false, false);

  // master status --group aligns binding, cache, and live board; disambiguates identical maskedEmail
  const statusX = await devA.cli(['master', 'status', '--group', 'board-x', '--no-probe']);
  assert.match(statusX.stdout, /71%/);
  assert.doesNotMatch(statusX.stdout, /24%/);
  assert.match(statusX.stdout, new RegExp(`#${HASH_X.slice(0, 6)}`));

  // ls --json includes per-host masterBinding and does not leak plaintext email
  const lsOut = await devA.cli(['ls', '--offline', '--json']);
  assert.doesNotMatch(lsOut.stdout, /master-x@example|master-y@example/);
  const lsJson = JSON.parse(lsOut.stdout);
  const hx = lsJson.hosted.find((h) => h.id === 'board-x');
  const hy = lsJson.hosted.find((h) => h.id === 'board-y');
  assert.ok(hx.masterBinding?.maskedEmail);
  assert.ok(hy.masterBinding?.maskedEmail);
  assert.notEqual(hx.masterBinding.maskedEmail, hy.masterBinding.maskedEmail);

  // sync --group supports master-only hosted board and asserts actual remote refresh transition (only board-x captured)
  await bx.requestRefresh();
  await by.requestRefresh();
  const sgx = await devA.cli(['sync', '--group', 'board-x']);
  assert.equal(sgx.ok, true);
  assert.equal((await bx.overview()).quotaRefresh.state, 'captured');
  assert.equal((await by.overview()).quotaRefresh.state, 'pending');

  // --force migration to a bound board whose manager is Y MUST reject BEFORE mutating bindings or claiming pending refresh
  const failMove = await devA.cli(['master', 'bind', '--group', 'board-y', '--email', EMAIL_X, '--force', '--no-hook'], { allowFail: true });
  assert.equal(failMove.ok, false);
  const preservedMaster = JSON.parse(readFileSync(masterConfigPath(devA.home), 'utf8'));
  assert.equal(preservedMaster.bindings.length, 2);
  assert.ok(preservedMaster.bindings.some((b) => b.url === bx.url && b.emailHash === HASH_X));
  assert.ok(preservedMaster.bindings.some((b) => b.url === by.url && b.emailHash === HASH_Y));
  assert.equal((await by.overview()).quotaRefresh.state, 'pending');

  // --force move to unbound board succeeds once verified
  await devA.cli(['master', 'bind', '--group', 'board-y-unbound', '--email', EMAIL_X, '--force', '--no-hook']);
  const movedMaster = JSON.parse(readFileSync(masterConfigPath(devA.home), 'utf8'));
  assert.equal(movedMaster.bindings.length, 2);
  assert.ok(movedMaster.bindings.some((b) => b.url === byUnbound.url && b.emailHash === HASH_X));
  assert.ok(movedMaster.bindings.some((b) => b.url === by.url && b.emailHash === HASH_Y));
  assert.equal(movedMaster.bindings.some((b) => b.url === bx.url), false);
});

test('multi-master: host unlink and master unlink preserve shared quota auth and prevent orphan resurrection', { skip: process.platform === 'win32' }, async (t) => {
  const dev = makeDevice(t, 'unlink');
  const bx = await startBoard(t, 'Family X', 'fixture-key-x');
  const by = await startBoard(t, 'Family Y', 'fixture-key-y');
  const seatX = await bx.addMember({ name: 'Owner X', email: EMAIL_X, role: 'manager' });
  await by.addMember({ name: 'Owner Y', email: EMAIL_Y, role: 'manager' });

  await dev.cli(['host', 'link', '--name', 'board-x', '--url', bx.url, '--admin-key', bx.adminKey]);
  await dev.cli(['host', 'link', '--name', 'board-y', '--url', by.url, '--admin-key', by.adminKey]);
  await dev.cli(['master', 'bind', '--group', 'board-x', '--email', EMAIL_X]);
  await dev.cli(['master', 'bind', '--group', 'board-y', '--email', EMAIL_Y]);
  await joinFamilyBoard(seatX.inviteUri, { home: dev.home });

  dev.setActive(EMAIL_P);
  dev.setChosenLogin(EMAIL_X);
  await dev.cli(['login']);
  dev.setChosenLogin(EMAIL_Y);
  await dev.cli(['login']);

  ingestStatusLineQuotaPayload({ email: EMAIL_X, quota: { 'gemini-weekly': { remaining_fraction: 0.71 } } }, { home: dev.home });
  ingestStatusLineQuotaPayload({ email: EMAIL_Y, quota: { 'gemini-weekly': { remaining_fraction: 0.24 } } }, { home: dev.home });

  // master unlink without selector refuses when 2 bindings exist
  const ambUnlink = await dev.cli(['master', 'unlink'], { allowFail: true });
  assert.equal(ambUnlink.ok, false);

  // Successful `master unlink --group board-y` (active host is board-y) removes Y, keeps X, AND leaves top-level mirror empty (never promotes X!)
  await dev.cli(['host', 'use', 'board-y']);
  const muY = await dev.cli(['master', 'unlink', '--group', 'board-y']);
  assert.match(muY.stdout, /removed/);
  const afterMuY = JSON.parse(readFileSync(masterConfigPath(dev.home), 'utf8'));
  assert.equal(afterMuY.bindings.length, 1);
  assert.equal(afterMuY.bindings[0].url, bx.url);
  assert.equal(afterMuY.emailHash, undefined);
  assert.equal(afterMuY.activeKey, by.url);
  // Re-bind Y and re-login Y for the subsequent host unlink checks
  await dev.cli(['master', 'bind', '--group', 'board-y', '--email', EMAIL_Y]);
  dev.setChosenLogin(EMAIL_Y);
  await dev.cli(['login']);
  ingestStatusLineQuotaPayload({ email: EMAIL_Y, quota: { 'gemini-weekly': { remaining_fraction: 0.24 } } }, { home: dev.home });

  // leave X membership while X is still a master binding -> keeps X quota profile
  removeClientMembership(dev.home, '1');
  assert.ok(listQuotaProfiles({ home: dev.home }).some((p) => p.emailHash === HASH_X));

  // Re-join X membership, then host unlink board-x -> removes board-x master binding, keeps X quota profile & Y binding/cache
  await joinFamilyBoard(seatX.inviteUri, { home: dev.home });
  const hu = await dev.cli(['host', 'unlink', 'board-x']);
  assert.match(hu.stdout, /主号|master binding/i);
  assert.ok(listQuotaProfiles({ home: dev.home }).some((p) => p.emailHash === HASH_X));
  const rawAfter = JSON.parse(readFileSync(masterConfigPath(dev.home), 'utf8'));
  assert.equal(rawAfter.bindings.length, 1);
  assert.equal(rawAfter.bindings[0].url, by.url);
  assert.equal(existsSync(localQuotaCachePath(dev.home)), true);

  // Re-link same URL board-x -> old master binding must NOT resurrect
  await dev.cli(['host', 'link', '--name', 'board-x', '--url', bx.url, '--admin-key', bx.adminKey]);
  const resync = await dev.cli(['master', 'sync', '--group', 'board-x', '--no-probe'], { allowFail: true });
  assert.equal(resync.ok, false);

  // Now leave X membership, re-bind X, and host unlink board-x with zero remaining references -> X profile pruned, Y preserved
  removeClientMembership(dev.home, '1');
  await dev.cli(['master', 'bind', '--group', 'board-x', '--email', EMAIL_X, '--no-hook']);
  await dev.cli(['host', 'unlink', 'board-x']);
  assert.equal(listQuotaProfiles({ home: dev.home }).some((p) => p.emailHash === HASH_X), false);
  assert.equal(listQuotaProfiles({ home: dev.home }).some((p) => p.emailHash === HASH_Y), true);
  const cacheAfter = JSON.parse(readFileSync(localQuotaCachePath(dev.home), 'utf8'));
  assert.equal(cacheAfter.accounts[HASH_X], undefined);
  assert.ok(cacheAfter.accounts[HASH_Y]);
});

test('multi-master: handleStop, drain-pending, and statusline route strictly by URL with independent throttles', { skip: process.platform === 'win32' }, async (t) => {
  const dev = makeDevice(t, 'hooks');
  const bx = await startBoard(t, 'Family X', 'fixture-key-x');
  const by = await startBoard(t, 'Family Y', 'fixture-key-y');
  const byUnbound = await startBoard(t, 'Family Y Unbound', 'fixture-key-yu');
  const seatX = await bx.addMember({ name: 'Owner X', email: EMAIL_X, role: 'manager' });
  await by.addMember({ name: 'Owner Y', email: EMAIL_Y, role: 'manager' });

  await dev.cli(['host', 'link', '--name', 'board-x', '--url', bx.url, '--admin-key', bx.adminKey]);
  await dev.cli(['host', 'link', '--name', 'board-y', '--url', by.url, '--admin-key', by.adminKey]);
  await dev.cli(['host', 'link', '--name', 'board-y-unbound', '--url', byUnbound.url, '--admin-key', byUnbound.adminKey]);
  await dev.cli(['master', 'bind', '--group', 'board-x', '--email', EMAIL_X]);
  await dev.cli(['master', 'bind', '--group', 'board-y', '--email', EMAIL_Y]);
  await joinFamilyBoard(seatX.inviteUri, { home: dev.home });

  // Switch active host to unbound board
  await dev.cli(['host', 'use', 'board-y-unbound']);

  // handleStop wakes drain-pending for joined X AND master sync --url <by.url> for unjoined master-only Y
  const spawned = [];
  handleStop({
    home: dev.home,
    cliPath: CLI,
    spawnFn(_exe, args) {
      spawned.push(args.slice(1));
      return { pid: 99997, unref() {} };
    },
  });
  assert.ok(spawned.some((a) => a[0] === 'drain-pending'));
  assert.ok(spawned.some((a) => a[0] === 'master' && a[1] === 'sync' && a.includes('--url') && a.includes(by.url) && a.includes('--after-turn')));
  assert.equal(spawned.some((a) => a.includes(byUnbound.url)), false);

  // statusline for X and Y in quick succession: routes to X and Y respectively, does NOT throttle each other, does NOT pollute board-y-unbound
  await dev.cli(['hook-run', 'statusline'], {
    input: JSON.stringify({ email: EMAIL_X, plan_tier: 'Pro', quota: { 'gemini-weekly': { remaining_fraction: 0.77 } } }),
  });
  await dev.cli(['hook-run', 'statusline'], {
    input: JSON.stringify({ email: EMAIL_Y, plan_tier: 'Pro', quota: { 'gemini-weekly': { remaining_fraction: 0.22 } } }),
  });
  await waitFor(
    async () =>
      (await bx.overview()).masterSubscriptionQuota?.gemini?.weeklyPct === 77 &&
      (await by.overview()).masterSubscriptionQuota?.gemini?.weeklyPct === 22,
    { timeoutMs: 5000, label: 'statusline master updates' },
  );
  assert.equal((await byUnbound.overview()).masterSubscriptionQuota?.configured ?? false, false);

  // Stale detached callback for an unlinked URL exits 0 silently under --quiet without touching other boards
  const bz = await startBoard(t, 'Family Z', 'fixture-key-z');
  const stale = await dev.cli(['master', 'sync', '--url', bz.url, '--quiet', '--after-turn'], { allowFail: true });
  assert.equal(stale.ok, true);
  assert.equal((await bz.overview()).masterSubscriptionQuota?.configured ?? false, false);

  // Drain worker spawned for board-x only claims/syncs board-x's master refresh, leaving board-y pending
  {
    const devDrain = makeDevice(t, 'drain');
    mkdirSync(join(devDrain.home, '.gemini', 'antigravity-cli', 'conversations'), { recursive: true });
    const dx = await startBoard(t, 'Drain X', 'fixture-key-dx');
    const dy = await startBoard(t, 'Drain Y', 'fixture-key-dy');
    const dSeat = await dx.addMember({ name: 'Owner X', email: EMAIL_X, role: 'manager' });
    await dy.addMember({ name: 'Owner Y', email: EMAIL_Y, role: 'manager' });
    upsertHostEntry({ id: 'board-x', url: dx.url, adminKey: dx.adminKey }, { home: devDrain.home });
    upsertHostEntry({ id: 'board-y', url: dy.url, adminKey: dy.adminKey }, { home: devDrain.home });
    await devDrain.cli(['master', 'bind', '--group', 'board-x', '--email', EMAIL_X]);
    await devDrain.cli(['master', 'bind', '--group', 'board-y', '--email', EMAIL_Y]);
    await joinFamilyBoard(dSeat.inviteUri, { home: devDrain.home });
    devDrain.setActive(EMAIL_X);
    await dx.requestRefresh();
    await dy.requestRefresh();
    const drainSpawned = [];
    handleStop({
      home: devDrain.home,
      cliPath: CLI,
      spawnFn(_exe, args) {
        drainSpawned.push(args.slice(1));
        return { pid: 99996, unref() {} };
      },
    });
    const drainArgs = drainSpawned.find((a) => a[0] === 'drain-pending');
    assert.ok(drainArgs);
    const drainProc = devDrain.cli(drainArgs, { allowFail: true, timeout: 6000 });
    await waitFor(async () => (await dx.overview()).quotaRefresh.state === 'captured', {
      timeoutMs: 5000,
      label: 'drain-pending to capture board-x refresh',
    });
    assert.equal((await dy.overview()).quotaRefresh.state, 'pending');
    const drainRes = await drainProc;
    assert.equal(drainRes.ok, true);
  }
});

test('multi-master: legacy v1 migration handles 1->2 pin, 2->1 unlink without auto-retargeting, 1->0->1 no-resurrection, and 0->1->2 freeze', { skip: process.platform === 'win32' }, async (t) => {
  // 1) v1 + 1 host -> 2 hosts pins legacy to original sole host
  {
    const dev = makeDevice(t, 'mig1');
    const bx = await startBoard(t, 'Family X', 'fixture-key-x');
    const by = await startBoard(t, 'Family Y', 'fixture-key-y');
    upsertHostEntry({ id: 'board-x', url: bx.url, adminKey: bx.adminKey }, { home: dev.home });
    writeFileSync(masterConfigPath(dev.home), JSON.stringify({ emailHash: HASH_X, maskedEmail: 'ma***@example.test', boundAt: 1000 }));
    const linked = await dev.cli(['host', 'link', '--name', 'board-y', '--url', by.url, '--admin-key', by.adminKey]);
    assert.match(linked.stdout, /固定|pinned|board-x/i);
    const raw = JSON.parse(readFileSync(masterConfigPath(dev.home), 'utf8'));
    assert.equal(raw.bindings.length, 1);
    assert.equal(raw.bindings[0].url, bx.url);
    assert.equal(raw.emailHash, undefined);
  }

  // 2) v1 + 2 hosts -> unlink board-x leaves 1 host (board-y), MUST NOT auto-retarget X to board-y
  {
    const dev = makeDevice(t, 'mig2');
    const bx = await startBoard(t, 'Family X', 'fixture-key-x');
    const by = await startBoard(t, 'Family Y Unbound', 'fixture-key-y');
    upsertHostEntry({ id: 'board-x', url: bx.url, adminKey: bx.adminKey }, { home: dev.home });
    upsertHostEntry({ id: 'board-y', url: by.url, adminKey: by.adminKey }, { home: dev.home });
    // Even if user is joined as regular member on board-y with EMAIL_X, do NOT auto-infer master from membership
    const seat = await by.addMember({ name: 'Mem', email: EMAIL_X, role: 'member' });
    await joinFamilyBoard(seat.inviteUri, { home: dev.home });
    writeFileSync(masterConfigPath(dev.home), JSON.stringify({ emailHash: HASH_X, maskedEmail: 'ma***@example.test', boundAt: 1000 }));
    ingestStatusLineQuotaPayload({ email: EMAIL_X, quota: { 'gemini-weekly': { remaining_fraction: 0.71 } } }, { home: dev.home });

    await dev.cli(['host', 'unlink', 'board-x']);
    assert.equal(readHostsRegistry({ home: dev.home }).hosts.length, 1);
    const raw = JSON.parse(readFileSync(masterConfigPath(dev.home), 'utf8'));
    assert.equal(raw.bindings[0].ambiguous, true);
    assert.equal(raw.emailHash, undefined);

    const syncY = await dev.cli(['master', 'sync', '--no-probe'], { allowFail: true });
    assert.equal(syncY.ok, false);
    assert.equal((await by.overview()).masterSubscriptionQuota?.configured ?? false, false);

  // Explicitly assigning same email resolves ambiguous entry without --force; clearing with `master unlink legacy` removes it
    await dev.cli(['master', 'unlink', 'legacy']);
    assert.equal(existsSync(masterConfigPath(dev.home)), false);
  }

  // 2b) ambiguous legacy entry for X can be resolved onto board-y via explicit master bind --email X (no --force needed)
  {
    const dev = makeDevice(t, 'mig2b');
    const by = await startBoard(t, 'Family Y', 'fixture-key-y');
    upsertHostEntry({ id: 'board-y', url: by.url, adminKey: by.adminKey }, { home: dev.home });
    writeFileSync(
      masterConfigPath(dev.home),
      JSON.stringify({ version: 2, bindings: [{ emailHash: HASH_X, maskedEmail: 'ma***@example.test', ambiguous: true, boundAt: 1000 }] }),
    );
    await dev.cli(['master', 'bind', '--group', 'board-y', '--email', EMAIL_X, '--no-hook']);
    const raw = JSON.parse(readFileSync(masterConfigPath(dev.home), 'utf8'));
    assert.equal(raw.bindings.length, 1);
    assert.equal(raw.bindings[0].url, by.url);
    assert.equal(raw.bindings[0].ambiguous, undefined);
  }

  // 3) v1 + 1 host -> unlink -> link new host -> does NOT resurrect X onto new host
  {
    const dev = makeDevice(t, 'mig3');
    const bx = await startBoard(t, 'Family X', 'fixture-key-x');
    const by = await startBoard(t, 'Family Y', 'fixture-key-y');
    upsertHostEntry({ id: 'board-x', url: bx.url, adminKey: bx.adminKey }, { home: dev.home });
    writeFileSync(masterConfigPath(dev.home), JSON.stringify({ emailHash: HASH_X, maskedEmail: 'ma***@example.test', boundAt: 1000 }));
    await dev.cli(['host', 'unlink', 'board-x']);
    assert.equal(existsSync(masterConfigPath(dev.home)), false);
    await dev.cli(['host', 'link', '--name', 'board-y', '--url', by.url, '--admin-key', by.adminKey]);
    assert.equal(existsSync(masterConfigPath(dev.home)), false);
  }

  // 4) 0 hosts bind -> link 1 -> link 2 without syncing -> freezes to ambiguous
  {
    const dev = makeDevice(t, 'mig4');
    const bx = await startBoard(t, 'Family X', 'fixture-key-x');
    const by = await startBoard(t, 'Family Y', 'fixture-key-y');
    await dev.cli(['master', 'bind', '--email', EMAIL_X, '--no-hook']);
    await dev.cli(['host', 'link', '--name', 'board-x', '--url', bx.url, '--admin-key', bx.adminKey]);
    await dev.cli(['host', 'link', '--name', 'board-y', '--url', by.url, '--admin-key', by.adminKey]);
    const raw = JSON.parse(readFileSync(masterConfigPath(dev.home), 'utf8'));
    assert.equal(raw.bindings[0].ambiguous, true);
    assert.equal(raw.emailHash, undefined);
  }

  // 5) v1 single-board implicit binding MUST NOT match a different --url override, and IS removable by `master unlink --group board-x`
  {
    const dev = makeDevice(t, 'mig5');
    const bx = await startBoard(t, 'Family X', 'fixture-key-x');
    const by = await startBoard(t, 'Family Y Unbound', 'fixture-key-y');
    upsertHostEntry({ id: 'board-x', url: bx.url, adminKey: bx.adminKey }, { home: dev.home });
    writeFileSync(masterConfigPath(dev.home), JSON.stringify({ emailHash: HASH_X, maskedEmail: 'ma***@example.test', boundAt: 1000 }));
    ingestStatusLineQuotaPayload({ email: EMAIL_X, quota: { 'gemini-weekly': { remaining_fraction: 0.71 } } }, { home: dev.home });

    const crossOverride = await dev.cli(['master', 'sync', '--url', by.url, '--admin-key', by.adminKey, '--no-probe'], { allowFail: true });
    assert.equal(crossOverride.ok, false);
    assert.equal((await by.overview()).masterSubscriptionQuota?.configured ?? false, false);

    const unlinkV1 = await dev.cli(['master', 'unlink', '--group', 'board-x']);
    assert.match(unlinkV1.stdout, /removed/);
    assert.equal(existsSync(masterConfigPath(dev.home)), false);
  }
});

test('multi-master: crash recovery (stale host.json / stale master.json mirror) and concurrent host use / unlink TOCTOU', { skip: process.platform === 'win32' }, async (t) => {
  // Crash scenario A: hosts.json already removed board-x, stale host.json still contains board-x -> must NOT resurrect board-x
  {
    const dev = makeDevice(t, 'crashA');
    const bx = await startBoard(t, 'Family X', 'fixture-key-x');
    const by = await startBoard(t, 'Family Y', 'fixture-key-y');
    writeFileSync(hostsRegistryPath(dev.home), JSON.stringify({ version: 1, active: 'board-y', hosts: [{ id: 'board-y', url: by.url, adminKey: by.adminKey }] }));
    writeFileSync(hostConfigPath(dev.home), JSON.stringify({ id: 'board-x', url: bx.url, adminKey: bx.adminKey }));
    const reg = readHostsRegistry({ home: dev.home });
    assert.deepEqual(reg.hosts.map((h) => h.id), ['board-y']);
  }

  // Crash scenario B: hosts.json switched to board-y, stale master.json v2 top-level still mirrors X -> must NOT push X to board-y
  {
    const dev = makeDevice(t, 'crashB');
    const bx = await startBoard(t, 'Family X', 'fixture-key-x');
    const by = await startBoard(t, 'Family Y Unbound', 'fixture-key-y');
    writeFileSync(hostsRegistryPath(dev.home), JSON.stringify({ version: 1, active: 'board-y', hosts: [
      { id: 'board-x', url: bx.url, adminKey: bx.adminKey },
      { id: 'board-y', url: by.url, adminKey: by.adminKey },
    ] }));
    writeFileSync(masterConfigPath(dev.home), JSON.stringify({
      emailHash: HASH_X,
      url: bx.url,
      version: 2,
      activeKey: bx.url,
      bindings: [{ url: bx.url, hostId: 'board-x', emailHash: HASH_X, maskedEmail: 'ma***@example.test', boundAt: 1000 }],
    }));
    ingestStatusLineQuotaPayload({ email: EMAIL_X, quota: { 'gemini-weekly': { remaining_fraction: 0.71 } } }, { home: dev.home });
    const res = await dev.cli(['master', 'sync', '--no-probe'], { allowFail: true });
    assert.equal(res.ok, false);
    assert.equal((await by.overview()).masterSubscriptionQuota?.configured ?? false, false);
  }

  // Concurrency / TOCTOU: master sync on board-x blocked in agy while user runs `host use board-y` -> board-x still succeeds
  {
    const dev = makeDevice(t, 'toctou-use');
    const bx = await startBoard(t, 'Family X', 'fixture-key-x');
    const by = await startBoard(t, 'Family Y', 'fixture-key-y');
    await bx.addMember({ name: 'Owner X', email: EMAIL_X, role: 'manager' });
    await dev.cli(['host', 'link', '--name', 'board-x', '--url', bx.url, '--admin-key', bx.adminKey]);
    await dev.cli(['host', 'link', '--name', 'board-y', '--url', by.url, '--admin-key', by.adminKey]);
    dev.setActive(EMAIL_X);
    await dev.cli(['master', 'bind', '--group', 'board-x', '--email', EMAIL_X, '--no-hook']);

    writeFileSync(dev.delayFlag, '5000');
    const inflight = dev.spawnCli(['master', 'sync', '--group', 'board-x']);
    await waitFor(() => existsSync(dev.startedFlag), { timeoutMs: 5000, label: 'agy usage start (use)' });
    await dev.cli(['host', 'use', 'board-y']);
    writeFileSync(dev.releaseFlag, '1');
    await inflight;
    assert.equal((await bx.overview()).masterSubscriptionQuota?.gemini?.weeklyPct, 71);
    assert.equal((await by.overview()).masterSubscriptionQuota?.configured ?? false, false);
  }

  // Concurrency / TOCTOU: master sync on board-x blocked in agy while user runs `host unlink board-x` -> aborts without uploading AND does not resurrect quota-cache.json
  {
    const dev = makeDevice(t, 'toctou-unlink');
    const bx = await startBoard(t, 'Family X', 'fixture-key-x');
    await dev.cli(['host', 'link', '--name', 'board-x', '--url', bx.url, '--admin-key', bx.adminKey]);
    await dev.cli(['master', 'bind', '--group', 'board-x', '--email', EMAIL_X, '--no-hook']);
    dev.setActive(EMAIL_X);

    writeFileSync(dev.delayFlag, '5000');
    const inflight = dev.spawnCli(['master', 'sync', '--group', 'board-x']).catch((e) => e);
    await waitFor(() => existsSync(dev.startedFlag), { timeoutMs: 5000, label: 'agy usage start (unlink)' });
    await dev.cli(['host', 'unlink', 'board-x']);
    writeFileSync(dev.releaseFlag, '1');
    const outcome = await inflight;
    assert.ok(outcome instanceof Error);
    assert.equal((await bx.overview()).masterSubscriptionQuota?.configured ?? false, false);
    const cacheResurrected =
      existsSync(localQuotaCachePath(dev.home)) &&
      Boolean(JSON.parse(readFileSync(localQuotaCachePath(dev.home), 'utf8')).accounts?.[HASH_X]);
    assert.equal(cacheResurrected, false);
  }

  // Concurrency / bind-unlink race: pausing overview of master bind while `host unlink board-x` runs aborts before writing master.json or sending any refresh/quota
  {
    const dev = makeDevice(t, 'bind-unlink');
    dev.setActive(EMAIL_X);
    let arrived;
    let release;
    const started = new Promise((r) => { arrived = r; });
    const blocked = new Promise((r) => { release = r; });
    const calls = [];
    const server = createServer(async (req, res) => {
      calls.push(req.url);
      if (req.url.endsWith('/overview')) {
        arrived();
        await blocked;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    t.after(() => server.close());
    const url = `http://127.0.0.1:${server.address().port}`;
    upsertHostEntry({ id: 'board-x', url, adminKey: 'fixture-key-x' }, { home: dev.home });

    const bindPromise = dev.cli(['master', 'bind', '--group', 'board-x', '--email', EMAIL_X, '--no-hook'], { allowFail: true });
    await started;
    await dev.cli(['host', 'unlink', 'board-x']);
    release();
    const res = await bindPromise;
    assert.equal(res.ok, false);
    assert.equal(readHostsRegistry({ home: dev.home }).hosts.length, 0);
    assert.equal(existsSync(masterConfigPath(dev.home)), false);
    assert.deepEqual(calls, ['/api/admin/overview']);
  }

  // Concurrent switching: 5 parallel host use / master bind operations keep valid consistent JSON including master.json top-level mirror
  {
    const dev = makeDevice(t, 'concurrent');
    const bx = await startBoard(t, 'Family X', 'fixture-key-x');
    const by = await startBoard(t, 'Family Y', 'fixture-key-y');
    await dev.cli(['host', 'link', '--name', 'board-x', '--url', bx.url, '--admin-key', bx.adminKey]);
    await dev.cli(['host', 'link', '--name', 'board-y', '--url', by.url, '--admin-key', by.adminKey]);
    await Promise.all([
      dev.cli(['master', 'bind', '--group', 'board-x', '--email', EMAIL_X, '--no-hook']),
      dev.cli(['master', 'bind', '--group', 'board-y', '--email', EMAIL_Y, '--no-hook']),
      dev.cli(['host', 'use', 'board-x']),
      dev.cli(['host', 'use', 'board-y']),
      dev.cli(['host', 'use', 'board-x']),
    ]);
    const hReg = readHostsRegistry({ home: dev.home });
    assert.equal(hReg.hosts.length, 2);
    const mRaw = JSON.parse(readFileSync(masterConfigPath(dev.home), 'utf8'));
    assert.equal(mRaw.version, 2);
    assert.equal(mRaw.bindings.length, 2);
    const activeHost = hReg.hosts.find((h) => h.id === hReg.active);
    const hMirror = JSON.parse(readFileSync(hostConfigPath(dev.home), 'utf8'));
    assert.equal(hMirror.url, activeHost.url);
    assert.equal(mRaw.activeKey, activeHost.url);
    const expectedMirror = mRaw.bindings.find((b) => b.url === activeHost.url);
    assert.equal(mRaw.emailHash, expectedMirror?.emailHash);

    // uninstall cleans per-host runtime state dir while preserving hosts.json unless --purge-hosts
    mkdirSync(join(clientConfigDir(dev.home), 'hosts', 'board-x_00000000'), { recursive: true });
    await dev.cli(['uninstall']);
    assert.equal(existsSync(join(clientConfigDir(dev.home), 'hosts')), false);
    assert.equal(existsSync(hostsRegistryPath(dev.home)), true);
  }

  // Forced migration when overview fails (500) and server rejects master-quota (409) leaves both bindings & pending untouched
  {
    const dev = makeDevice(t, 'force-500');
    const bx = await startBoard(t, 'Family X', 'fixture-key-x');
    const calls = [];
    const server = createServer((req, res) => {
      calls.push(req.url);
      if (req.url.endsWith('/overview')) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'temporary' }));
        return;
      }
      if (req.url.endsWith('/master-quota')) {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Master account mismatch', code: 'MASTER_ACCOUNT_MISMATCH' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    t.after(() => server.close());
    const yUrl = `http://127.0.0.1:${server.address().port}`;
    upsertHostEntry({ id: 'board-x', url: bx.url, adminKey: bx.adminKey }, { home: dev.home });
    upsertHostEntry({ id: 'board-y', url: yUrl, adminKey: 'fixture-key-y' }, { home: dev.home });
    await dev.cli(['master', 'bind', '--group', 'board-x', '--email', EMAIL_X, '--no-hook']);
    await dev.cli(['master', 'bind', '--group', 'board-y', '--email', EMAIL_Y, '--no-hook']);
    dev.setActive(EMAIL_X);
    ingestStatusLineQuotaPayload({ email: EMAIL_X, quota: { 'gemini-weekly': { remaining_fraction: 0.71 } } }, { home: dev.home });

    calls.length = 0;
    const r = await dev.cli(['master', 'bind', '--group', 'board-y', '--email', EMAIL_X, '--force', '--no-hook'], { allowFail: true });
    assert.equal(r.ok, false);
    const raw = JSON.parse(readFileSync(masterConfigPath(dev.home), 'utf8'));
    assert.equal(raw.bindings.length, 2);
    assert.ok(raw.bindings.some((b) => b.url === bx.url && b.emailHash === HASH_X));
    assert.ok(raw.bindings.some((b) => b.url === yUrl && b.emailHash === HASH_Y));
    assert.equal(calls.some((u) => u.includes('/refresh')), false);
  }
});

test('multi-master: cross-board selector ambiguity rejects and lists candidates, while explicit URL targets one board', { skip: process.platform === 'win32' }, async (t) => {
  const dev = makeDevice(t, 'selector');
  const bx = await startBoard(t, 'Family X', 'fixture-key-x');
  const by = await startBoard(t, 'Family Y', 'fixture-key-y');
  const seat = await bx.addMember({ name: 'board-y', email: EMAIL_X, role: 'manager' });
  await by.addMember({ name: 'Owner Y', email: EMAIL_Y, role: 'manager' });
  upsertHostEntry({ id: 'board-x', url: bx.url, adminKey: bx.adminKey }, { home: dev.home });
  upsertHostEntry({ id: 'board-y', url: by.url, adminKey: by.adminKey }, { home: dev.home });
  await dev.cli(['master', 'bind', '--group', 'board-x', '--email', EMAIL_X, '--no-hook']);
  await dev.cli(['master', 'bind', '--group', 'board-y', '--email', EMAIL_Y, '--no-hook']);
  await joinFamilyBoard(seat.inviteUri, { home: dev.home });

  dev.setActive(EMAIL_Y);
  await bx.requestRefresh();
  await by.requestRefresh();

  const amb = await dev.cli(['sync', '--group', 'board-y'], { allowFail: true });
  assert.equal(amb.ok, false);
  assert.match(amb.stderr, /匹配到多个/);
  assert.match(amb.stderr, new RegExp(bx.url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(amb.stderr, new RegExp(by.url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal((await bx.overview()).quotaRefresh.state, 'pending');
  assert.equal((await by.overview()).quotaRefresh.state, 'pending');

  const exact = await dev.cli(['sync', '--group', by.url]);
  assert.equal(exact.ok, true);
  assert.equal((await by.overview()).quotaRefresh.state, 'captured');
  assert.equal((await bx.overview()).quotaRefresh.state, 'pending');
});

test('multi-master: review edge cases (no-arg unlink on unbound active host, status cache isolation, --url label, legacy host name, workerName collision, unfrozen v1 ls summary)', { skip: process.platform === 'win32' }, async (t) => {
  const dev = makeDevice(t, 'edges');
  const bx = await startBoard(t, 'Family X', 'fixture-key-x');
  const by = await startBoard(t, 'Family Y', 'fixture-key-y');
  const seatX = await bx.addMember({ name: 'Owner X', email: EMAIL_X, role: 'manager' });
  await dev.cli(['host', 'link', '--name', 'board-x', '--url', bx.url, '--admin-key', bx.adminKey]);
  await dev.cli(['master', 'bind', '--group', 'board-x', '--email', EMAIL_X, '--no-hook']);
  dev.setChosenLogin(EMAIL_X);
  await dev.cli(['login']);
  ingestStatusLineQuotaPayload({ email: EMAIL_X, quota: { 'gemini-weekly': { remaining_fraction: 0.71 } } }, { home: dev.home });
  await dev.cli(['host', 'link', '--name', 'board-y', '--url', by.url, '--admin-key', by.adminKey]); // active = board-y (unbound)

  // P1-1: no-arg master unlink refuses when active host is unbound and sole binding belongs to board-x
  const noArgUnlink = await dev.cli(['master', 'unlink'], { allowFail: true });
  assert.equal(noArgUnlink.ok, false);
  assert.equal(existsSync(masterConfigPath(dev.home)), true);
  assert.equal(listQuotaProfiles({ home: dev.home }).length, 1);
  assert.ok(JSON.parse(readFileSync(localQuotaCachePath(dev.home), 'utf8')).accounts[HASH_X]);

  // P1-2: master status --group board-y (unbound) does NOT leak board-x member's 71% cache and prints Bound Account : none
  await joinFamilyBoard(seatX.inviteUri, { home: dev.home });
  const stY = await dev.cli(['master', 'status', '--group', 'board-y', '--no-probe']);
  assert.match(stY.stdout, /Bound Account\s*:\s*none \(for board-y\)/);
  assert.doesNotMatch(stY.stdout, /71%/);

  // P2-3.1: --url resolves matching host/URL instead of printing active host name
  await dev.cli(['host', 'use', 'board-x']);
  const stByUrl = await dev.cli(['master', 'status', '--url', by.url, '--no-probe']);
  assert.doesNotMatch(stByUrl.stdout, /for board-x/);
  assert.match(stByUrl.stdout, /for board-y/);
  const syncByUrl = await dev.cli(['master', 'sync', '--url', by.url, '--no-probe'], { allowFail: true });
  assert.equal(syncByUrl.ok, false);
  assert.doesNotMatch(syncByUrl.stderr, /"board-x"/);

  // P3-4: stale statusline callback (--url --quiet --no-probe) on unbound board exits 0 silently
  const quietStale = await dev.cli(['master', 'sync', '--url', by.url, '--quiet', '--no-probe'], { allowFail: true });
  assert.equal(quietStale.ok, true);
  assert.equal(quietStale.stdout, '');

  // P2-3.2: host named `legacy` vs ambiguous legacy entry
  const devLeg = makeDevice(t, 'legacy-name');
  const bl = await startBoard(t, 'Legacy Host', 'fixture-key-l');
  const bo = await startBoard(t, 'Other Host', 'fixture-key-o');
  upsertHostEntry({ id: 'legacy', url: bl.url, adminKey: bl.adminKey }, { home: devLeg.home });
  upsertHostEntry({ id: 'other', url: bo.url, adminKey: bo.adminKey }, { home: devLeg.home });
  writeFileSync(
    masterConfigPath(devLeg.home),
    JSON.stringify({
      version: 2,
      activeKey: bo.url,
      bindings: [
        { emailHash: HASH_X, maskedEmail: 'ma***@example.test', ambiguous: true, boundAt: 1000 },
        { url: bl.url, hostId: 'legacy', emailHash: HASH_Y, maskedEmail: 'ma***@example.test', boundAt: 1001 },
      ],
    }),
  );
  await devLeg.cli(['master', 'unlink', '--group', 'legacy']);
  const afterLeg = JSON.parse(readFileSync(masterConfigPath(devLeg.home), 'utf8'));
  assert.equal(afterLeg.bindings.length, 1);
  assert.equal(afterLeg.bindings[0].ambiguous, true);
  assert.equal(afterLeg.bindings[0].emailHash, HASH_X);
  await devLeg.cli(['master', 'unlink', '--legacy']);
  assert.equal(existsSync(masterConfigPath(devLeg.home)), false);

  // P2-2: workerName collision when id !== workerName blocked without --force
  const devW = makeDevice(t, 'worker-col');
  const ba = await startBoard(t, 'A', 'fixture-key-a');
  const bb = await startBoard(t, 'B', 'fixture-key-b');
  writeFileSync(
    hostsRegistryPath(devW.home),
    JSON.stringify({ version: 1, active: 'family', hosts: [{ id: 'family', workerName: 'agy-family', url: ba.url, adminKey: ba.adminKey }] }),
  );
  const wCol = await devW.cli(['host', 'link', '--name', 'agy-family', '--url', bb.url, '--admin-key', bb.adminKey], { allowFail: true });
  assert.equal(wCol.ok, false);
  assert.equal(readHostsRegistry({ home: devW.home }).hosts.length, 1);
  assert.equal(readHostsRegistry({ home: devW.home }).hosts[0].url, ba.url);

  // P3-1: ls --offline summary reports 待确认 for unfrozen v1 with 2 hosts
  const devV1 = makeDevice(t, 'v1-ls');
  upsertHostEntry({ id: 'board-x', url: ba.url, adminKey: ba.adminKey }, { home: devV1.home });
  upsertHostEntry({ id: 'board-y', url: bb.url, adminKey: bb.adminKey }, { home: devV1.home });
  writeFileSync(masterConfigPath(devV1.home), JSON.stringify({ emailHash: HASH_X, maskedEmail: 'ma***@example.test', boundAt: 1000 }));
  const lsV1 = await devV1.cli(['ls', '--offline']);
  assert.match(lsV1.stdout, /主号余量采集.*待确认/);
});

async function startRecordingProxy(t, upstreamUrl, { overview500 = false } = {}) {
  const calls = [];
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://127.0.0.1').pathname;
    calls.push({ method: req.method, path });
    const chunks = [];
    for await (const c of req) chunks.push(c);
    if (overview500 && req.method === 'GET' && path === '/api/admin/overview') {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'simulated overview failure' }));
      return;
    }
    const headers = { ...req.headers };
    delete headers.host;
    delete headers['content-length'];
    const up = await fetch(`${upstreamUrl}${req.url}`, {
      method: req.method,
      headers,
      body: chunks.length > 0 ? Buffer.concat(chunks) : undefined,
    });
    const body = Buffer.from(await up.arrayBuffer());
    res.writeHead(up.status, { 'Content-Type': up.headers.get('content-type') || 'application/json' });
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return { url: `http://127.0.0.1:${server.address().port}`, calls };
}

function readBindingPairs(home) {
  if (!existsSync(masterConfigPath(home))) return [];
  const raw = JSON.parse(readFileSync(masterConfigPath(home), 'utf8'));
  return (raw.bindings || [])
    .map((b) => [b.hostId || b.url, b.emailHash === HASH_X ? 'X' : b.emailHash === HASH_Y ? 'Y' : b.emailHash])
    .sort((a, b) => a[0].localeCompare(b[0]));
}

function hasCachedAccount(home, emailHash) {
  const p = localQuotaCachePath(home);
  if (!existsSync(p)) return false;
  return Boolean(JSON.parse(readFileSync(p, 'utf8')).accounts?.[emailHash]);
}

test('multi-master: unified verification blocks stale uploads, late-cache resurrection, unverified moves, plain-replace 409 mutations, and conflicting flags', { skip: process.platform === 'win32' }, async (t) => {
  // Concurrent unlink / third-source during probe (both overview 500 and healthy overview)
  for (const overview500 of [true, false]) {
    const mode = overview500 ? 'ov500' : 'healthy';

    for (const kind of ['host-target', 'master-source', 'host-source']) {
      const dev = makeDevice(t, `${kind}-${mode}`);
      const bx = await startBoard(t, 'X', 'fixture-key-rx');
      const by = await startBoard(t, 'Y', 'fixture-key-ry');
      const px = await startRecordingProxy(t, bx.url, { overview500 });
      const py = await startRecordingProxy(t, by.url, { overview500 });
      await bx.addMember({ name: 'MgrX', role: 'manager', email: EMAIL_X, quotaPct: 100 });
      await by.addMember({ name: 'MgrY', role: 'manager', email: EMAIL_X, quotaPct: 100 });
      await dev.cli(['host', 'link', '--name', 'board-x', '--url', px.url, '--admin-key', bx.adminKey]);
      await dev.cli(['host', 'link', '--name', 'board-y', '--url', py.url, '--admin-key', by.adminKey]);
      // Seed board-x -> X and board-y -> Y locally (simulating prior binding before manager rotated to X)
      writeFileSync(
        masterConfigPath(dev.home),
        JSON.stringify({
          version: 2,
          activeKey: py.url,
          bindings: [
            { url: px.url, hostId: 'board-x', emailHash: HASH_X, maskedEmail: 'ma***@example.test', boundAt: 1000 },
            { url: py.url, hostId: 'board-y', emailHash: HASH_Y, maskedEmail: 'ma***@example.test', boundAt: 1001 },
          ],
        }),
      );
      rmSync(localQuotaCachePath(dev.home), { force: true });
      await by.requestRefresh();
      py.calls.length = 0;

      dev.setActive(EMAIL_X);
      writeFileSync(dev.delayFlag, '5000');
      const moving = dev.spawnCli(['master', 'bind', '--group', 'board-y', '--email', EMAIL_X, '--force', '--no-hook']);
      await waitFor(() => existsSync(dev.startedFlag), { label: `${kind}-${mode} probe start` });
      if (kind === 'host-target') {
        await dev.cli(['host', 'unlink', 'board-y']);
      } else if (kind === 'master-source') {
        await dev.cli(['master', 'unlink', '--group', 'board-x']);
      } else {
        await dev.cli(['host', 'unlink', 'board-x']);
      }
      writeFileSync(dev.releaseFlag, '1');
      await assert.rejects(() => moving, `${kind}-${mode} must abort on concurrent unlink`);

      const postCalls = py.calls.filter((c) => c.method === 'POST' && c.path === '/api/admin/master-quota');
      assert.equal(postCalls.length, 0, `${kind}-${mode} must not POST master-quota after unlink`);
      const ovY = await by.overview();
      assert.equal(ovY.masterSubscriptionQuota?.gemini?.weeklyPct ?? null, null, `${kind}-${mode} must not update board-y quota`);
      assert.equal(ovY.quotaRefresh?.state, 'pending', `${kind}-${mode} must leave board-y refresh pending`);
      if (kind === 'host-target') {
        assert.deepEqual(readBindingPairs(dev.home), [['board-x', 'X']]);
      } else {
        assert.deepEqual(readBindingPairs(dev.home), [['board-y', 'Y']]);
        assert.equal(hasCachedAccount(dev.home, HASH_X), false, `${kind}-${mode} must not resurrect unreferenced X cache`);
      }
    }

    // third-source: prevSource was initially empty; board-x -> X added concurrently during probe
    const dev3 = makeDevice(t, `third-${mode}`);
    const bx3 = await startBoard(t, 'X3', 'fixture-key-3x');
    const by3 = await startBoard(t, 'Y3', 'fixture-key-3y');
    const px3 = await startRecordingProxy(t, bx3.url, { overview500 });
    const py3 = await startRecordingProxy(t, by3.url, { overview500 });
    await by3.addMember({ name: 'MgrY', role: 'manager', email: EMAIL_X, quotaPct: 100 });
    await dev3.cli(['host', 'link', '--name', 'board-x', '--url', px3.url, '--admin-key', bx3.adminKey]);
    await dev3.cli(['host', 'link', '--name', 'board-y', '--url', py3.url, '--admin-key', by3.adminKey]);
    writeFileSync(
      masterConfigPath(dev3.home),
      JSON.stringify({
        version: 2,
        activeKey: py3.url,
        bindings: [{ url: py3.url, hostId: 'board-y', emailHash: HASH_Y, maskedEmail: 'ma***@example.test', boundAt: 1001 }],
      }),
    );
    py3.calls.length = 0;

    dev3.setActive(EMAIL_X);
    writeFileSync(dev3.delayFlag, '5000');
    const replacing = dev3.spawnCli(['master', 'bind', '--group', 'board-y', '--email', EMAIL_X, '--force', '--no-hook']);
    await waitFor(() => existsSync(dev3.startedFlag), { label: `third-${mode} probe start` });
    // Concurrently persist board-x -> X while probe is in flight
    writeFileSync(
      masterConfigPath(dev3.home),
      JSON.stringify({
        version: 2,
        activeKey: py3.url,
        bindings: [
          { url: px3.url, hostId: 'board-x', emailHash: HASH_X, maskedEmail: 'ma***@example.test', boundAt: 2000 },
          { url: py3.url, hostId: 'board-y', emailHash: HASH_Y, maskedEmail: 'ma***@example.test', boundAt: 1001 },
        ],
      }),
    );
    writeFileSync(dev3.releaseFlag, '1');
    await assert.rejects(() => replacing, `third-${mode} must abort when concurrent source binding appears`);
    assert.equal(py3.calls.filter((c) => c.path === '/api/admin/master-quota').length, 0);
    assert.equal((await by3.overview()).masterSubscriptionQuota?.gemini?.weeklyPct ?? null, null);
    assert.deepEqual(readBindingPairs(dev3.home), [['board-x', 'X'], ['board-y', 'Y']]);
  }

  // noquota: forced move with overview 500 and no quota reading for X must fail and leave both bindings & refreshes pending
  const devNq = makeDevice(t, 'noquota');
  const bxNq = await startBoard(t, 'XNq', 'fixture-key-nqx');
  const byNq = await startBoard(t, 'YNq', 'fixture-key-nqy');
  const pyNq = await startRecordingProxy(t, byNq.url, { overview500: true });
  await bxNq.requestRefresh();
  await byNq.requestRefresh();
  await devNq.cli(['host', 'link', '--name', 'board-x', '--url', bxNq.url, '--admin-key', bxNq.adminKey]);
  await devNq.cli(['host', 'link', '--name', 'board-y', '--url', pyNq.url, '--admin-key', byNq.adminKey]);
  writeFileSync(
    masterConfigPath(devNq.home),
    JSON.stringify({
      version: 2,
      activeKey: pyNq.url,
      bindings: [
        { url: bxNq.url, hostId: 'board-x', emailHash: HASH_X, maskedEmail: 'ma***@example.test', boundAt: 1000 },
        { url: pyNq.url, hostId: 'board-y', emailHash: HASH_Y, maskedEmail: 'ma***@example.test', boundAt: 1001 },
      ],
    }),
  );
  devNq.setActive(EMAIL_P); // no quota for X
  pyNq.calls.length = 0;
  const nqRes = await devNq.cli(['master', 'bind', '--group', 'board-y', '--email', EMAIL_X, '--force', '--no-hook'], { allowFail: true });
  assert.equal(nqRes.ok, false);
  assert.deepEqual(pyNq.calls.map((c) => c.path), ['/api/admin/overview']);
  assert.deepEqual(readBindingPairs(devNq.home), [['board-x', 'X'], ['board-y', 'Y']]);
  assert.equal((await bxNq.overview()).quotaRefresh?.state, 'pending');
  assert.equal((await byNq.overview()).quotaRefresh?.state, 'pending');

  // plain-reject: non-forced overwrite rejected with 409 preserves board-y -> Y and pending refresh without calling /refresh
  const devPr = makeDevice(t, 'plain-reject');
  const byPr = await startBoard(t, 'YPr', 'fixture-key-pry');
  await byPr.addMember({ name: 'MgrY', role: 'manager', email: EMAIL_Y, quotaPct: 100 });
  await byPr.requestRefresh();
  const pyPr = await startRecordingProxy(t, byPr.url, { overview500: true });
  await devPr.cli(['host', 'link', '--name', 'board-y', '--url', pyPr.url, '--admin-key', byPr.adminKey]);
  writeFileSync(
    masterConfigPath(devPr.home),
    JSON.stringify({
      version: 2,
      activeKey: pyPr.url,
      bindings: [{ url: pyPr.url, hostId: 'board-y', emailHash: HASH_Y, maskedEmail: 'ma***@example.test', boundAt: 1001 }],
    }),
  );
  devPr.setActive(EMAIL_X);
  pyPr.calls.length = 0;
  const prRes = await devPr.cli(['master', 'bind', '--group', 'board-y', '--email', EMAIL_X, '--no-hook'], { allowFail: true });
  assert.equal(prRes.ok, false);
  assert.equal(pyPr.calls.filter((c) => c.path.includes('/refresh')).length, 0);
  assert.deepEqual(readBindingPairs(devPr.home), [['board-y', 'Y']]);
  assert.equal((await byPr.overview()).quotaRefresh?.state, 'pending');

  // conflict-flags: --group and --url pointing to different boards are rejected before side effects
  const devCf = makeDevice(t, 'conflict-flags');
  const bxCf = await startBoard(t, 'XCf', 'fixture-key-cfx');
  const byCf = await startBoard(t, 'YCf', 'fixture-key-cfy');
  await devCf.cli(['host', 'link', '--name', 'board-x', '--url', bxCf.url, '--admin-key', bxCf.adminKey]);
  await devCf.cli(['host', 'link', '--name', 'board-y', '--url', byCf.url, '--admin-key', byCf.adminKey]);
  writeFileSync(
    masterConfigPath(devCf.home),
    JSON.stringify({
      version: 2,
      activeKey: byCf.url,
      bindings: [
        { url: bxCf.url, hostId: 'board-x', emailHash: HASH_X, maskedEmail: 'ma***@example.test', boundAt: 1000 },
        { url: byCf.url, hostId: 'board-y', emailHash: HASH_Y, maskedEmail: 'ma***@example.test', boundAt: 1001 },
      ],
    }),
  );
  const cfRes = await devCf.cli(['master', 'unlink', '--group', 'board-x', '--url', byCf.url], { allowFail: true });
  assert.equal(cfRes.ok, false);
  assert.match(cfRes.stderr, /Conflicting target options/);
  assert.deepEqual(readBindingPairs(devCf.home), [['board-x', 'X'], ['board-y', 'Y']]);
  // Matching --group and --url (with trailing slash) succeeds
  const cfOk = await devCf.cli(['master', 'unlink', '--group', 'board-x', '--url', `${bxCf.url}/`]);
  assert.equal(cfOk.ok, true);
  assert.deepEqual(readBindingPairs(devCf.home), [['board-y', 'Y']]);
});

test('multi-master: pre-overview snapshot blocks overview-phase races and implicit v1 replacement preserves state on 409', { skip: process.platform === 'win32' }, async (t) => {
  const readState = (home) => {
    const f = masterConfigPath(home);
    const c = localQuotaCachePath(home);
    const raw = existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null;
    const label = (h) => (h === HASH_X ? 'X' : h === HASH_Y ? 'Y' : h);
    const bindings = (raw?.bindings || (raw ? [raw] : []))
      .map((b) => [b.hostId || 'v1', label(b.emailHash)])
      .sort((a, b) => a[0].localeCompare(b[0]));
    const auth = listQuotaProfiles({ home }).map((p) => label(p.emailHash)).sort();
    const cache = existsSync(c) ? Object.keys(JSON.parse(readFileSync(c, 'utf8')).accounts || {}).map(label).sort() : [];
    return { bindings, auth, cache };
  };

  for (const scenario of ['overview-source', 'overview-target', 'overview-add', 'legacy-plain', 'legacy-force', 'ok']) {
    const dev = makeDevice(t, scenario);
    const bx = await startBoard(t, 'X', 'fixture-key-px');
    const by = await startBoard(t, 'Y', 'fixture-key-py');
    const isLegacy = scenario.startsWith('legacy-');
    const isOvRace = scenario.startsWith('overview-');
    const noX = isLegacy || scenario === 'overview-add';
    const events = [];
    let arm = false;
    let release;
    let hit;
    const block = new Promise((r) => { release = r; });
    const seen = new Promise((r) => { hit = r; });
    const proxy = createServer(async (req, res) => {
      const op = new URL(req.url, 'http://127.0.0.1').pathname.split('/').at(-1);
      if (arm) events.push(op);
      if (arm && isOvRace && op === 'overview') {
        hit();
        await block;
      }
      if (arm && isLegacy && op === 'overview') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end('{}');
        return;
      }
      const chunks = [];
      for await (const ch of req) chunks.push(ch);
      const up = await fetch(`${by.url}${req.url}`, {
        method: req.method,
        headers: { 'content-type': 'application/json', 'x-admin-key': by.adminKey },
        body: chunks.length > 0 ? Buffer.concat(chunks) : undefined,
      });
      if (arm) events.push(`${op} status ${up.status}`);
      res.writeHead(up.status, { 'Content-Type': 'application/json' });
      res.end(await up.text());
    });
    await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
    t.after(() => { release(); proxy.close(); });
    const pyUrl = `http://127.0.0.1:${proxy.address().port}`;

    if (!isLegacy) upsertHostEntry({ id: 'board-x', url: bx.url, adminKey: bx.adminKey }, { home: dev.home });
    upsertHostEntry({ id: 'board-y', url: pyUrl, adminKey: by.adminKey }, { home: dev.home });
    if (!noX) assert.equal((await dev.cli(['master', 'bind', '--group', 'board-x', '--email', EMAIL_X, '--no-hook'])).ok, true);
    if (isLegacy) {
      writeFileSync(masterConfigPath(dev.home), JSON.stringify({ emailHash: HASH_Y, maskedEmail: 'ma***@example.test' }));
      await by.addMember({ name: 'MgrY', role: 'manager', email: EMAIL_Y, quotaPct: 100 });
    } else {
      assert.equal((await dev.cli(['master', 'bind', '--group', 'board-y', '--email', EMAIL_Y, '--no-hook'])).ok, true);
    }
    for (const e of noX ? [EMAIL_Y] : [EMAIL_X, EMAIL_Y]) {
      dev.setChosenLogin(e);
      await dev.cli(['login']);
      ingestStatusLineQuotaPayload({ email: e, quota: { 'gemini-weekly': { remaining_fraction: e === EMAIL_X ? 0.71 : 0.24 } } }, { home: dev.home });
    }
    dev.setActive(EMAIL_X);
    await bx.requestRefresh();
    await by.requestRefresh();
    arm = true;

    const flags = scenario === 'legacy-plain' ? [] : ['--force'];
    const pendingBind = dev.cli(['master', 'bind', '--group', 'board-y', '--email', EMAIL_X, '--no-hook', ...flags], { allowFail: true });
    if (isOvRace) {
      await Promise.race([seen, new Promise((_, rej) => setTimeout(() => rej(new Error(`${scenario} overview timeout`)), 5000).unref())]);
      if (scenario === 'overview-add') {
        assert.equal((await dev.cli(['master', 'bind', '--group', 'board-x', '--email', EMAIL_X, '--no-hook'])).ok, true);
        events.push('added X');
      } else {
        const target = scenario === 'overview-source' ? 'board-x' : 'board-y';
        assert.equal((await dev.cli(['master', 'unlink', '--group', target])).ok, true);
        events.push(`unlinked ${target}`);
      }
      release();
    }
    const res = await pendingBind;
    const st = readState(dev.home);
    const ovX = await bx.overview();
    const ovY = await by.overview();
    if (scenario === 'overview-source') {
      assert.equal(res.ok, false);
      assert.deepEqual(events, ['overview', 'unlinked board-x', 'overview status 200']);
      assert.deepEqual(st, { bindings: [['board-y', 'Y']], auth: ['Y'], cache: ['Y'] });
      assert.equal(ovY.masterSubscriptionQuota?.gemini?.weeklyPct ?? null, null);
      assert.equal(ovX.quotaRefresh?.state, 'pending');
      assert.equal(ovY.quotaRefresh?.state, 'pending');
    } else if (scenario === 'overview-target') {
      assert.equal(res.ok, false);
      assert.deepEqual(events, ['overview', 'unlinked board-y', 'overview status 200']);
      assert.deepEqual(st, { bindings: [['board-x', 'X']], auth: ['X'], cache: ['X'] });
      assert.equal(ovY.masterSubscriptionQuota?.gemini?.weeklyPct ?? null, null);
      assert.equal(ovX.quotaRefresh?.state, 'pending');
      assert.equal(ovY.quotaRefresh?.state, 'pending');
    } else if (scenario === 'overview-add') {
      assert.equal(res.ok, false);
      assert.deepEqual(events, ['overview', 'added X', 'overview status 200']);
      assert.deepEqual(st.bindings, [['board-x', 'X'], ['board-y', 'Y']]);
      assert.equal(ovY.masterSubscriptionQuota?.gemini?.weeklyPct ?? null, null);
      assert.equal(ovY.quotaRefresh?.state, 'pending');
    } else if (isLegacy) {
      assert.equal(res.ok, false);
      assert.deepEqual(events, ['overview', 'master-quota', 'master-quota status 409']);
      assert.deepEqual(st, { bindings: [['v1', 'Y']], auth: ['Y'], cache: ['Y'] });
      assert.equal(ovY.masterSubscriptionQuota?.gemini?.weeklyPct ?? null, null);
      assert.equal(ovY.quotaRefresh?.state, 'pending');
    } else {
      assert.equal(res.ok, true);
      assert.deepEqual(events, ['overview', 'overview status 200', 'master-quota', 'master-quota status 200']);
      assert.deepEqual(st.bindings, [['board-y', 'X']]);
      assert.equal(ovY.masterSubscriptionQuota?.gemini?.weeklyPct, 71);
      assert.equal(ovX.quotaRefresh?.state, 'pending');
      assert.equal(ovY.quotaRefresh?.state, 'pending');
    }
  }
});

test('multi-master: single-host implicit v1 source behaves identically to pinned v2 when binding unregistered --url', { skip: process.platform === 'win32' }, async (t) => {
  const scenarios = ['pinned', 'same', 'same-force-ok', 'same-force-noquota', 'different', 'reject', 'reject-force', 'concurrent-source-unlink'];
  for (const scenario of scenarios) {
    const dev = makeDevice(t, `v1src-${scenario}`);
    const bx = await startBoard(t, 'X', 'fixture-key-vx');
    const by = await startBoard(t, 'Y', 'fixture-key-vy');
    const ov500 = scenario === 'reject' || scenario === 'reject-force' || scenario === 'same-force-noquota';
    const pauseOv = scenario === 'concurrent-source-unlink';
    const events = [];
    let arm = false;
    let release;
    let hit;
    const block = new Promise((r) => { release = r; });
    const seen = new Promise((r) => { hit = r; });
    const proxy = createServer(async (req, res) => {
      const op = new URL(req.url, 'http://127.0.0.1').pathname.split('/').at(-1);
      if (arm) events.push(op);
      if (arm && pauseOv && op === 'overview') {
        hit();
        await block;
      }
      if (arm && ov500 && op === 'overview') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end('{}');
        return;
      }
      const chunks = [];
      for await (const ch of req) chunks.push(ch);
      const up = await fetch(`${by.url}${req.url}`, {
        method: req.method,
        headers: { 'content-type': 'application/json', 'x-admin-key': by.adminKey },
        body: chunks.length > 0 ? Buffer.concat(chunks) : undefined,
      });
      if (arm) events.push(`${op} status ${up.status}`);
      res.writeHead(up.status, { 'Content-Type': 'application/json' });
      res.end(await up.text());
    });
    await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
    t.after(() => { release(); proxy.close(); });
    const pyUrl = `http://127.0.0.1:${proxy.address().port}`;

    upsertHostEntry({ id: 'board-x', url: bx.url, adminKey: bx.adminKey }, { home: dev.home });
    if (scenario === 'pinned') {
      assert.equal((await dev.cli(['master', 'bind', '--group', 'board-x', '--email', EMAIL_X, '--no-hook'])).ok, true);
    } else {
      writeFileSync(masterConfigPath(dev.home), JSON.stringify({ emailHash: HASH_X, maskedEmail: 'ma***@example.test', boundAt: 1000 }));
    }
    if (scenario !== 'same-force-noquota') {
      dev.setChosenLogin(EMAIL_X);
      await dev.cli(['login']);
      ingestStatusLineQuotaPayload({ email: EMAIL_X, quota: { 'gemini-weekly': { remaining_fraction: 0.71 } } }, { home: dev.home });
    }
    if (scenario === 'reject' || scenario === 'reject-force') {
      await by.addMember({ name: 'MgrY', role: 'manager', email: EMAIL_Y, quotaPct: 100 });
    }
    await bx.requestRefresh();
    await by.requestRefresh();
    arm = true;

    const email = scenario === 'different' ? EMAIL_Y : EMAIL_X;
    dev.setActive(scenario === 'same-force-noquota' ? EMAIL_P : email);
    const useForce = scenario === 'same-force-ok' || scenario === 'same-force-noquota' || scenario === 'reject-force' || scenario === 'concurrent-source-unlink';
    const pendingBind = dev.cli(
      ['master', 'bind', '--url', pyUrl, '--admin-key', by.adminKey, '--email', email, '--no-hook', ...(useForce ? ['--force'] : [])],
      { allowFail: true },
    );
    if (pauseOv) {
      await Promise.race([seen, new Promise((_, rej) => setTimeout(() => rej(new Error('overview timeout')), 5000).unref())]);
      assert.equal((await dev.cli(['master', 'unlink', '--group', 'board-x'])).ok, true);
      events.push('unlinked board-x');
      release();
    }
    const res = await pendingBind;
    const ovY = await by.overview();
    const rawExists = existsSync(masterConfigPath(dev.home));
    const raw = rawExists ? JSON.parse(readFileSync(masterConfigPath(dev.home), 'utf8')) : null;
    const sourceSync = scenario === 'same-force-ok' || scenario === 'concurrent-source-unlink' || scenario === 'same-force-noquota'
      ? null
      : await dev.cli(['master', 'sync', '--group', 'board-x', '--no-probe'], { allowFail: true });
    const profiles = listQuotaProfiles({ home: dev.home }).map((p) => p.emailHash);
    const cacheKeys = existsSync(localQuotaCachePath(dev.home))
      ? Object.keys(JSON.parse(readFileSync(localQuotaCachePath(dev.home), 'utf8')).accounts || {})
      : [];

    if (scenario === 'pinned' || scenario === 'same') {
      assert.equal(res.ok, false);
      assert.match(res.stderr, /--force/);
      assert.deepEqual(events, ['overview', 'overview status 200']);
      assert.equal(sourceSync.ok, true);
      assert.equal(ovY.quotaRefresh?.state, 'pending');
      assert.equal(ovY.masterSubscriptionQuota?.gemini?.weeklyPct ?? null, null);
      assert.deepEqual(profiles, [HASH_X]);
    } else if (scenario === 'same-force-ok') {
      assert.equal(res.ok, true);
      assert.equal(ovY.masterSubscriptionQuota?.gemini?.weeklyPct, 71);
      assert.deepEqual(raw.bindings.map((b) => b.url), [pyUrl]);
      assert.equal(ovY.quotaRefresh?.state, 'pending');
      assert.equal((await bx.overview()).quotaRefresh?.state, 'pending');
    } else if (scenario === 'same-force-noquota') {
      assert.equal(res.ok, false);
      assert.deepEqual(events, ['overview']);
      assert.equal(raw.version, undefined);
      assert.equal(raw.emailHash, HASH_X);
      assert.equal(ovY.quotaRefresh?.state, 'pending');
      assert.equal((await bx.overview()).quotaRefresh?.state, 'pending');
    } else if (scenario === 'different') {
      assert.equal(res.ok, true);
      assert.equal(ovY.masterSubscriptionQuota?.gemini?.weeklyPct, 24);
      assert.deepEqual(raw.bindings.map((b) => b.url).sort(), [bx.url, pyUrl].sort());
      assert.equal(raw.emailHash, HASH_X);
      assert.equal(sourceSync.ok, true);
    } else if (scenario === 'reject') {
      assert.equal(res.ok, false);
      assert.match(res.stderr, /--force/);
      assert.deepEqual(events, ['overview']);
      assert.equal(raw.version, undefined);
      assert.equal(raw.emailHash, HASH_X);
      assert.equal(ovY.quotaRefresh?.state, 'pending');
      assert.equal(sourceSync.ok, true);
      assert.deepEqual(profiles, [HASH_X]);
      assert.deepEqual(cacheKeys, [HASH_X]);
    } else if (scenario === 'reject-force') {
      assert.equal(res.ok, false);
      assert.deepEqual(events, ['overview', 'master-quota', 'master-quota status 409']);
      assert.equal(raw.version, undefined);
      assert.equal(raw.emailHash, HASH_X);
      assert.equal(ovY.quotaRefresh?.state, 'pending');
      assert.equal(sourceSync.ok, true);
      assert.deepEqual(profiles, [HASH_X]);
      assert.deepEqual(cacheKeys, [HASH_X]);
    } else if (scenario === 'concurrent-source-unlink') {
      assert.equal(res.ok, false);
      assert.deepEqual(events, ['overview', 'unlinked board-x', 'overview status 200']);
      assert.equal(rawExists, false);
      assert.deepEqual(profiles, []);
      assert.deepEqual(cacheKeys, []);
      assert.equal(ovY.masterSubscriptionQuota?.gemini?.weeklyPct ?? null, null);
      assert.equal(ovY.quotaRefresh?.state, 'pending');
    }
  }
});

test('multi-master: review-6386732949 regressions (statusline isolation, primary exact match, replacement cleanup, login ambiguity, batched sync, cache lock)', { skip: process.platform === 'win32' }, async (t) => {
  // 1) statusline single-member must NOT bypass throttled unjoined master-only board; primary exact beats primary-family partial
  const d1 = makeDevice(t, 'sl-iso');
  const bx = await startBoard(t, 'X', 'fixture-sl-x');
  const by = await startBoard(t, 'Y', 'fixture-sl-y');
  const bz = await startBoard(t, 'Z', 'fixture-sl-z');
  mkdirSync(join(d1.home, '.gemini', 'antigravity-cli', 'conversations'), { recursive: true });
  const seatX = await bx.addMember({ name: 'owner', role: 'manager', email: EMAIL_X, quotaPct: 100 });
  await d1.cli(['host', 'link', '--name', 'primary-family', '--url', by.url, '--admin-key', by.adminKey]);
  await d1.cli(['host', 'link', '--name', 'unbound-z', '--url', bz.url, '--admin-key', bz.adminKey]);
  await d1.cli(['master', 'bind', '--group', 'primary-family', '--email', EMAIL_Y, '--no-hook']);
  await joinFamilyBoard(seatX.inviteUri, { home: d1.home });
  ingestStatusLineQuotaPayload({ email: EMAIL_Y, quota: { 'gemini-weekly': { remaining_fraction: 0.24 } } }, { home: d1.home });
  d1.setActive(EMAIL_X);
  await d1.cli(['hook-run', 'statusline'], { input: JSON.stringify({ email: EMAIL_X, quota: { 'gemini-weekly': { remaining_fraction: 0.71 } } }) });
  await new Promise((r) => setTimeout(r, 800));
  assert.equal((await by.overview()).masterSubscriptionQuota?.gemini?.weeklyPct ?? null, null);
  const seatZ = await bz.addMember({ name: 'second', role: 'manager', email: EMAIL_P, quotaPct: 100 });
  await joinFamilyBoard(seatZ.inviteUri, { home: d1.home });
  const priSync = await d1.cli(['sync', '--quiet', '--no-probe', '--group', 'primary'], { allowFail: true });
  assert.equal(priSync.ok, true);

  // 2) master bind replacement cleans up displaced unreferenced Y auth & cache so logout succeeds
  const d2 = makeDevice(t, 'rep-clean');
  const rx = await startBoard(t, 'RX', 'fixture-rx');
  const ry = await startBoard(t, 'RY', 'fixture-ry');
  await d2.cli(['host', 'link', '--name', 'board-x', '--url', rx.url, '--admin-key', rx.adminKey]);
  await d2.cli(['host', 'link', '--name', 'board-y', '--url', ry.url, '--admin-key', ry.adminKey]);
  for (const [id, e] of [['board-x', EMAIL_X], ['board-y', EMAIL_Y]]) {
    await d2.cli(['master', 'bind', '--group', id, '--email', e, '--no-hook']);
    d2.setChosenLogin(e);
    await d2.cli(['login']);
    ingestStatusLineQuotaPayload({ email: e, quota: { 'gemini-weekly': { remaining_fraction: 0.5 } } }, { home: d2.home });
  }
  d2.setActive(EMAIL_X);
  await d2.cli(['master', 'bind', '--group', 'board-y', '--email', EMAIL_X, '--force', '--no-hook']);
  assert.deepEqual(listQuotaProfiles({ home: d2.home }).map((p) => p.emailHash), [HASH_X]);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(localQuotaCachePath(d2.home), 'utf8')).accounts || {}), [HASH_X]);
  const lo = await d2.cli(['logout'], { allowFail: true });
  assert.equal(lo.ok, true);

  // 3) login rejects when only unfrozen v1 exists across 2 hosts (does not treat empty allowed list as unrestricted)
  const d3 = makeDevice(t, 'amb-login');
  upsertHostEntry({ id: 'board-x', url: rx.url, adminKey: rx.adminKey }, { home: d3.home });
  upsertHostEntry({ id: 'board-y', url: ry.url, adminKey: ry.adminKey }, { home: d3.home });
  writeFileSync(masterConfigPath(d3.home), JSON.stringify({ emailHash: HASH_X }));
  const ambLogin = await d3.cli(['login'], { allowFail: true });
  assert.equal(ambLogin.ok, false);
  assert.equal(listQuotaProfiles({ home: d3.home }).length, 0);

  // 4) host link --force resets old metadata (CLI path)
  const d4 = makeDevice(t, 'meta-cli');
  await d4.cli(['host', 'link', '--name', 'family', '--url', rx.url, '--admin-key', rx.adminKey, '--db-id', 'db-old', '--title', 'old-X']);
  await d4.cli(['host', 'link', '--name', 'family', '--url', ry.url, '--admin-key', ry.adminKey, '--force']);
  const h4 = readHostsRegistry({ home: d4.home }).hosts[0];
  assert.equal(h4.url, ry.url);
  assert.equal(h4.databaseId, undefined);
  assert.equal(h4.boardTitle, 'Antigravity 家庭组');

  // 5) batched master sync --url u1 --url u2 --quiet --after-turn syncs both boards sequentially
  const d5 = makeDevice(t, 'batch-sync');
  const b1 = await startBoard(t, 'B1', 'fixture-b1');
  const b2 = await startBoard(t, 'B2', 'fixture-b2');
  await d5.cli(['host', 'link', '--name', 'b1', '--url', b1.url, '--admin-key', b1.adminKey]);
  await d5.cli(['host', 'link', '--name', 'b2', '--url', b2.url, '--admin-key', b2.adminKey]);
  await d5.cli(['master', 'bind', '--group', 'b1', '--email', EMAIL_X, '--no-hook']);
  await d5.cli(['master', 'bind', '--group', 'b2', '--email', EMAIL_Y, '--no-hook']);
  ingestStatusLineQuotaPayload({ email: EMAIL_X, quota: { 'gemini-weekly': { remaining_fraction: 0.71 } } }, { home: d5.home });
  ingestStatusLineQuotaPayload({ email: EMAIL_Y, quota: { 'gemini-weekly': { remaining_fraction: 0.24 } } }, { home: d5.home });
  await d5.cli(['master', 'sync', '--url', b1.url, '--url', b2.url, '--quiet', '--no-probe']);
  assert.equal((await b1.overview()).masterSubscriptionQuota?.gemini?.weeklyPct, 71);
  assert.equal((await b2.overview()).masterSubscriptionQuota?.gemini?.weeklyPct, 24);

  // 6) login rejects when ambiguous unfrozen v1 coexists with an unbound member seat (no email)
  const d6 = makeDevice(t, 'amb-unbound-seat');
  upsertHostEntry({ id: 'board-x', url: b1.url, adminKey: b1.adminKey }, { home: d6.home });
  upsertHostEntry({ id: 'board-y', url: b2.url, adminKey: b2.adminKey }, { home: d6.home });
  writeFileSync(masterConfigPath(d6.home), JSON.stringify({ emailHash: HASH_X }));
  const unboundSeat = await b1.addMember({ name: 'Unbound', role: 'member' });
  await joinFamilyBoard(unboundSeat.inviteUri, { home: d6.home });
  d6.setChosenLogin(EMAIL_P);
  const ambSeatLogin = await d6.cli(['login'], { allowFail: true });
  assert.equal(ambSeatLogin.ok, false);
  assert.equal(listQuotaProfiles({ home: d6.home }).length, 0);

  // 7) busy quota-profiles.lock.db during replacement preserves master.json so retry cleans up old Y auth & cache
  const { DatabaseSync } = await import('node:sqlite');
  const d7 = makeDevice(t, 'busy-cleanup');
  const cx = await startBoard(t, 'CX', 'fixture-cx');
  const cy = await startBoard(t, 'CY', 'fixture-cy');
  await d7.cli(['host', 'link', '--name', 'board-x', '--url', cx.url, '--admin-key', cx.adminKey]);
  await d7.cli(['host', 'link', '--name', 'board-y', '--url', cy.url, '--admin-key', cy.adminKey]);
  for (const [id, e] of [['board-x', EMAIL_X], ['board-y', EMAIL_Y]]) {
    await d7.cli(['master', 'bind', '--group', id, '--email', e, '--no-hook']);
    d7.setChosenLogin(e);
    await d7.cli(['login']);
    ingestStatusLineQuotaPayload({ email: e, quota: { 'gemini-weekly': { remaining_fraction: 0.71 } } }, { home: d7.home });
  }
  const holder = new DatabaseSync(join(clientConfigDir(d7.home), 'quota-profiles.lock.db'));
  holder.exec('BEGIN IMMEDIATE;');
  d7.setActive(EMAIL_X);
  const moveArgs = ['master', 'bind', '--group', 'board-y', '--email', EMAIL_X, '--force', '--no-hook'];
  const firstMove = await d7.cli(moveArgs, {
    allowFail: true,
    extraEnv: { AGY_FAMILY_LOCK_BUSY_TIMEOUT_MS: '120' },
  });
  holder.close();
  assert.equal(firstMove.ok, false);
  assert.match(firstMove.stderr, /Remote target board accepted|local commit\/cleanup failed/i);
  assert.equal(JSON.parse(readFileSync(masterConfigPath(d7.home), 'utf8')).bindings.length, 2);
  const retryMove = await d7.cli(moveArgs, { allowFail: true });
  assert.equal(retryMove.ok, true);
  assert.deepEqual(listQuotaProfiles({ home: d7.home }).map((p) => p.emailHash), [HASH_X]);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(localQuotaCachePath(d7.home), 'utf8')).accounts || {}), [HASH_X]);
});

test('round-10 regression: unified upfront lock commit across cache contention, master unlink, host unlink, and host link --force', { skip: process.platform === 'win32' }, async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const readState = (home) => {
    const raw = existsSync(masterConfigPath(home)) ? JSON.parse(readFileSync(masterConfigPath(home), 'utf8')) : null;
    const label = (h) => (h === HASH_X ? 'X' : h === HASH_Y ? 'Y' : h);
    const bindings = (raw?.bindings || []).map((b) => [b.hostId || b.url, label(b.emailHash)]).sort((a, b) => a[0].localeCompare(b[0]));
    const auth = listQuotaProfiles({ home }).map((p) => label(p.emailHash)).sort();
    const cache = existsSync(localQuotaCachePath(home))
      ? Object.keys(JSON.parse(readFileSync(localQuotaCachePath(home), 'utf8')).accounts || {}).map(label).sort()
      : [];
    return { bindings, auth, cache };
  };
  const setupPair = async (name) => {
    const d = makeDevice(t, name);
    const bx = await startBoard(t, 'X', `fixture-x-${name}`);
    const by = await startBoard(t, 'Y', `fixture-y-${name}`);
    await d.cli(['host', 'link', '--name', 'board-x', '--url', bx.url, '--admin-key', bx.adminKey]);
    await d.cli(['host', 'link', '--name', 'board-y', '--url', by.url, '--admin-key', by.adminKey]);
    for (const [id, email, frac] of [['board-x', EMAIL_X, 0.71], ['board-y', EMAIL_Y, 0.24]]) {
      await d.cli(['master', 'bind', '--group', id, '--email', email, '--no-hook']);
      d.setChosenLogin(email);
      await d.cli(['login']);
      ingestStatusLineQuotaPayload({ email, quota: { 'gemini-weekly': { remaining_fraction: frac } } }, { home: d.home });
    }
    return { d, bx, by };
  };

  // 1) master bind --force with quota-cache.lock.db held right before POST response
  {
    const { d, by } = await setupPair('r10-cache');
    let release;
    let hit;
    const block = new Promise((r) => { release = r; });
    const seen = new Promise((r) => { hit = r; });
    let arm = false;
    const proxy = createServer(async (req, res) => {
      const op = req.url.split('/').at(-1);
      if (arm && op === 'master-quota') {
        hit();
        await block;
      }
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const upstream = await fetch(by.url + req.url, {
        method: req.method,
        headers: { 'content-type': 'application/json', authorization: req.headers.authorization || '', 'x-admin-key': by.adminKey },
        body: req.method === 'GET' ? undefined : Buffer.concat(chunks),
      });
      res.writeHead(upstream.status, { 'Content-Type': 'application/json' });
      res.end(await upstream.text());
    });
    await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
    t.after(() => { release(); proxy.close(); });
    const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
    await d.cli(['host', 'link', '--name', 'board-y', '--url', proxyUrl, '--admin-key', by.adminKey, '--force']);
    await d.cli(['master', 'bind', '--group', 'board-y', '--email', EMAIL_Y, '--no-hook']);
    d.setChosenLogin(EMAIL_Y);
    await d.cli(['login']);
    ingestStatusLineQuotaPayload({ email: EMAIL_Y, quota: { 'gemini-weekly': { remaining_fraction: 0.24 } } }, { home: d.home });

    const before = readState(d.home);
    d.setActive(EMAIL_X);
    arm = true;
    const moveArgs = ['master', 'bind', '--group', 'board-y', '--email', EMAIL_X, '--force', '--no-hook'];
    const pending = d.cli(moveArgs, {
      allowFail: true,
      extraEnv: { AGY_FAMILY_LOCK_BUSY_TIMEOUT_MS: '120' },
    });
    await Promise.race([seen, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 5000).unref())]);
    const cacheLock = new DatabaseSync(join(clientConfigDir(d.home), 'quota-cache.lock.db'));
    cacheLock.exec('BEGIN IMMEDIATE;');
    release();
    const first = await pending;
    cacheLock.close();
    assert.equal(first.ok, false);
    assert.match(first.stderr, /Remote target board accepted.*Local bindings were left unchanged/i);
    assert.deepEqual(readState(d.home), before);
    assert.equal((await by.overview()).masterSubscriptionQuota?.gemini?.weeklyPct, 71);
    const retry = await d.cli(moveArgs, { allowFail: true });
    assert.equal(retry.ok, true);
    assert.deepEqual(readState(d.home), { bindings: [['board-y', 'X']], auth: ['X'], cache: ['X'] });
  }

  // 2) master unlink with quota-profiles.lock.db held
  {
    const { d } = await setupPair('r10-munlink');
    const before = readState(d.home);
    const lock = new DatabaseSync(join(clientConfigDir(d.home), 'quota-profiles.lock.db'));
    lock.exec('BEGIN IMMEDIATE;');
    const first = await d.cli(['master', 'unlink', '--group', 'board-y'], {
      allowFail: true,
      extraEnv: { AGY_FAMILY_LOCK_BUSY_TIMEOUT_MS: '120' },
    });
    lock.close();
    assert.equal(first.ok, false);
    assert.deepEqual(readState(d.home), before);
    const retry = await d.cli(['master', 'unlink', '--group', 'board-y'], { allowFail: true });
    assert.equal(retry.ok, true);
    assert.deepEqual(readState(d.home), { bindings: [['board-x', 'X']], auth: ['X'], cache: ['X'] });
  }

  // 3) host unlink with quota-cache.lock.db held
  {
    const { d } = await setupPair('r10-hunlink');
    const before = readState(d.home);
    const lock = new DatabaseSync(join(clientConfigDir(d.home), 'quota-cache.lock.db'));
    lock.exec('BEGIN IMMEDIATE;');
    const first = await d.cli(['host', 'unlink', '--group', 'board-y'], {
      allowFail: true,
      extraEnv: { AGY_FAMILY_LOCK_BUSY_TIMEOUT_MS: '120' },
    });
    lock.close();
    assert.equal(first.ok, false);
    assert.equal(readHostsRegistry({ home: d.home }).hosts.length, 2);
    assert.deepEqual(readState(d.home), before);
    const retry = await d.cli(['host', 'unlink', '--group', 'board-y'], { allowFail: true });
    assert.equal(retry.ok, true);
    assert.deepEqual(readHostsRegistry({ home: d.home }).hosts.map((h) => h.id), ['board-x']);
    assert.deepEqual(readState(d.home), { bindings: [['board-x', 'X']], auth: ['X'], cache: ['X'] });
  }

  // 4) host link --force alias repoint with quota-profiles.lock.db held
  {
    const { d, by } = await setupPair('r10-hlink');
    const bz = await startBoard(t, 'Z', 'fixture-z-r10');
    const before = readState(d.home);
    const lock = new DatabaseSync(join(clientConfigDir(d.home), 'quota-profiles.lock.db'));
    lock.exec('BEGIN IMMEDIATE;');
    const linkArgs = ['host', 'link', '--name', 'board-y', '--url', bz.url, '--admin-key', bz.adminKey, '--force'];
    const first = await d.cli(linkArgs, {
      allowFail: true,
      extraEnv: { AGY_FAMILY_LOCK_BUSY_TIMEOUT_MS: '120' },
    });
    lock.close();
    assert.equal(first.ok, false);
    assert.equal(readHostsRegistry({ home: d.home }).hosts.find((h) => h.id === 'board-y')?.url, by.url);
    assert.deepEqual(readState(d.home), before);
    const retry = await d.cli(linkArgs, { allowFail: true });
    assert.equal(retry.ok, true);
    assert.equal(readHostsRegistry({ home: d.home }).hosts.find((h) => h.id === 'board-y')?.url, bz.url);
    assert.deepEqual(readState(d.home), { bindings: [['board-x', 'X']], auth: ['X'], cache: ['X'] });
  }

  // 5) sync --group 1 resolves 1-based master-only host cleanly even when both board URLs contain digit "1" (127.0.0.1),
  //    and master bind --no-probe saves binding without launching agy.
  {
    const { d, bx } = await setupPair('r10-num-sync');
    const sync1 = await d.cli(['sync', '--group', '1', '--no-probe'], { allowFail: true });
    assert.equal(sync1.ok, true, sync1.stderr);
    const snapX = await bx.overview();
    assert.equal(snapX.masterSubscriptionQuota?.gemini?.weeklyPct, 71);

    const dNp = makeDevice(t, 'r10-noprobe');
    const bz = await startBoard(t, 'Z', 'fixture-z-noprobe');
    await dNp.cli(['host', 'link', '--name', 'board-z', '--url', bz.url, '--admin-key', bz.adminKey]);
    const bindNp = await dNp.cli(['master', 'bind', '--group', 'board-z', '--email', EMAIL_X, '--no-hook', '--no-probe']);
    assert.equal(bindNp.ok, true, bindNp.stderr);
    assert.equal(JSON.parse(readFileSync(masterConfigPath(dNp.home), 'utf8')).bindings[0]?.emailHash, HASH_X);
    assert.equal((await bz.overview()).masterSubscriptionQuota?.configured ?? false, false);
  }
});

test('#58 #59: a headless collector can refresh two empty boards by name regardless of the active host',
  { skip: process.platform === 'win32' }, async t => {
    const device = makeDevice(t, 'collector');
    const a = await startBoard(t, 'A', 'fixture-a');
    const b = await startBoard(t, 'B', 'fixture-b');
    for (const [group, board, email] of [['family-a', a, EMAIL_X], ['family-b', b, EMAIL_Y]]) {
      await device.cli(['host', 'link', '--name', group, '--url', board.url, '--admin-key', board.adminKey]);
      await device.cli(['master', 'bind', '--group', group, '--email', email, '--no-hook', '--no-probe']);
      device.setChosenLogin(email);
      await device.cli(['login']);
    }
    await device.cli(['host', 'use', 'family-b']);
    await device.cli(['master', 'sync', '--group', 'family-a', '--refresh']);
    const first = await a.overview();
    assert.equal(first.masterSubscriptionQuota.gemini.weeklyPct, 71);
    assert.equal((await b.overview()).masterSubscriptionQuota.configured, false);
    await device.cli(['host', 'use', 'family-a']);
    await device.cli(['master', 'sync', '--group', 'family-b', '--refresh']);
    const second = await b.overview();
    assert.equal(second.masterSubscriptionQuota.gemini.weeklyPct, 24);
    assert.equal((await a.overview()).masterSubscriptionQuota.observedAt, first.masterSubscriptionQuota.observedAt);
    assert.equal(first.members.length + second.members.length, 0);
    assert.equal(existsSync(join(clientConfigDir(device.home), 'client.json')), false);
    assert.equal(existsSync(join(clientConfigDir(device.home), 'scan-cache.json')), false);
    const { inspectAntigravityIntegration } = await import('../packages/cli/src/hook.mjs');
    const { inspectStatusLineTap } = await import('../packages/core/src/quota.mjs');
    assert.equal(inspectAntigravityIntegration(device).hookInstalled, false);
    assert.equal(inspectStatusLineTap(device).installed, false);
  });

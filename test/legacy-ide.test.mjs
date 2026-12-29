import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { clientConfigDir, joinFamilyBoard } from '../packages/cli/src/client-state.mjs';
import { adminApiRequest } from '../packages/cli/src/host.mjs';
import { formatDoctorReport, runFamilyDoctor } from '../packages/cli/src/doctor.mjs';
import { startNodeServer } from '../packages/server-node/src/server.mjs';
import {
  buildSyncPayload, defaultDesktopAppStoragePaths, defaultIdeStateDbPaths, hashEmailSha256,
} from '../packages/core/src/index.mjs';
import { makeStepMetadata } from './fixtures/usage.mjs';
import { issueBoard } from './fixtures/issue-board.mjs';

const family = 'family@example.test';
const personal = 'personal@example.test';
const expectedEmailHash = hashEmailSha256(family);

function ideFixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'agy-legacy-ide-'));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 4 }));
  const board = issueBoard(t);
  const file = (path, work) => {
    mkdirSync(dirname(path), { recursive: true });
    const db = new DatabaseSync(path);
    try { work(db); } finally { db.close(); }
  };
  const state = (product, email) => {
    const paths = defaultIdeStateDbPaths({ home });
    const path = paths.find(p => p.endsWith(join(product, 'User', 'globalStorage', 'state.vscdb')));
    file(path, db => {
      db.exec('CREATE TABLE IF NOT EXISTS ItemTable (key TEXT PRIMARY KEY, value BLOB)');
      db.prepare('INSERT OR REPLACE INTO ItemTable VALUES (?, ?)').run('antigravityAuthStatus', JSON.stringify({ email }));
    });
  };
  const desktop = email => {
    const [path] = defaultDesktopAppStoragePaths({ home });
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(email ? { 'agy.auth.email': email } : {}));
  };
  const append = (input, product = 'antigravity') => {
    file(join(home, '.gemini', product, 'conversations', 'test.db'), db => {
      db.exec('CREATE TABLE IF NOT EXISTS steps (step_type INTEGER, status INTEGER, metadata BLOB)');
      db.prepare('INSERT INTO steps VALUES (15, 3, ?)').run(makeStepMetadata({
        tsMs: board.now() - 1000, input, output: 100, cacheRead: 0, thinking: 0,
      }));
    });
  };
  const build = (opts = {}) => buildSyncPayload({ home, expectedEmailHash, deviceId: 'ide-device',
    now: board.now(), refreshPersonalQuota: false, readKeyring: false, ...opts });
  return { ...board, home, state, desktop, append, build };
}

test('#73: the original IDE profile verifies its shared conversation store without a desktop app login', async t => {
  const { state, desktop, append, build, add, sync, api, now } = ideFixture(t);
  const member = await add('Alice', { email: family });
  state('Antigravity', family);
  append(3500);
  for (const emptyStorage of [false, true]) {
    if (emptyStorage) desktop('');
    const { payload } = await build();
    assert.equal(payload.account.status, 'verified');
    assert.deepEqual(payload.buckets.map(b => [b.source, b.inputTokens]), [['desktop', 3500]]);
    assert.equal(payload.usageThroughAt, now());
    const result = await sync(member, payload);
    assert.equal(result.acceptedBuckets, 1);
    assert.equal(result.usageThroughAt, now());
  }
  assert.equal((await api('board')).members[0].steps, 1);
});

test('#73: Desktop App credentials override the legacy profile but never the standalone IDE', async t => {
  const { state, desktop, append, build } = ideFixture(t);
  state('Antigravity', family);
  state('Antigravity IDE', personal);
  append(3000);
  append(7000, 'antigravity-ide');
  const owner = await build({ multiGroup: true });
  const other = await build({ multiGroup: true, expectedEmailHash: hashEmailSha256(personal) });
  assert.equal(owner.payload.buckets[0].inputTokens, 3000);
  assert.equal(other.payload.buckets[0].inputTokens, 7000);
  desktop(personal);
  const app = await build();
  assert.equal(app.payload.account.status, 'mismatch');
  assert.deepEqual(app.payload.buckets, []);
  state('Antigravity IDE', family);
  assert.equal((await build()).payload.buckets[0].inputTokens, 7000);
});

test('#73: a standalone IDE login alone cannot claim unconfirmed desktop history', async t => {
  const { state, desktop, append, build } = ideFixture(t);
  state('Antigravity IDE', family);
  append(9000);
  const first = await build();
  assert.deepEqual(first.payload.buckets, []);
  assert.equal(first.payload.usageThroughAt, undefined);
  desktop(family);
  const second = await build({ accountLedger: first.nextAccountLedger, recoverLegacyIde: true });
  assert.deepEqual(second.payload.buckets, []);
});

test('#73: an automatic upgrade counts new usage and reserves only the old unknown delta for explicit recovery', async t => {
  const { state, append, build, now, sync, add, api } = ideFixture(t);
  const member = await add('Alice', { email: family });
  state('Antigravity', family);
  append(1000);
  const initial = await build();
  await sync(member, initial.payload);
  const key = Object.keys(initial.nextAccountLedger.lastRaw)[0];
  const accountLedger = {
    initialized: true, expectedEmailHash, updatedAt: now() - 500,
    lastRaw: { [key]: { steps: 1, in: 1000, out: 100, cache: 0, think: 0 } },
    unknown: { [key]: { steps: 3, in: 6000, out: 300, cache: 0, think: 0 } },
  };
  append(2000);
  append(3000);
  append(4000);
  const normal = await build({ accountLedger, syncedHashes: initial.nextSyncedHashes });
  assert.equal(normal.payload.buckets[0].inputTokens, 5000);
  assert.equal(normal.payload.usageThroughAt, now());
  assert.equal(normal.stats.legacyIdePendingSteps, 2);
  assert.equal(JSON.stringify(normal.payload).includes('legacyIde'), false);
  // An older hook sharing the profile will only understand the original
  // exclusion map. It must still omit the two unconfirmed turns.
  const { legacyIdeHeld, ...oldClientView } = normal.nextAccountLedger;
  const oldClient = await build({ accountLedger: oldClientView, fullSync: true });
  assert.equal(oldClient.payload.buckets[0].steps, 2);
  await sync(member, normal.payload);
  assert.equal((await api('board')).members[0].steps, 2);
  const recovered = await build({ accountLedger: normal.nextAccountLedger, syncedHashes: normal.nextSyncedHashes,
    recoverLegacyIde: true });
  assert.equal(recovered.stats.legacyIdeRecoveredSteps, 2);
  assert.equal(recovered.payload.buckets[0].inputTokens, 10000);
  assert.equal(recovered.payload.buckets[0].steps, 4);
  await sync(member, recovered.payload);
  assert.equal((await api('board')).members[0].steps, 4);
  const again = await build({ accountLedger: recovered.nextAccountLedger, syncedHashes: recovered.nextSyncedHashes,
    recoverLegacyIde: true });
  assert.deepEqual(again.payload.buckets, []);
  assert.equal(again.stats.legacyIdeRecoveredSteps, 0);
});

test('#73: CLI previews only the recoverable delta without writing and allows one explicit upload', async t => {
  const { home, append, state, advance, now, build } = ideFixture(t);
  advance(Date.now() - now() - 60_000);
  state('Antigravity', family);
  append(3000);
  const board = await startNodeServer({ host: '127.0.0.1', port: 0, dbPath: ':memory:', adminKey: 'fixture' });
  t.after(() => board.close());
  const url = 'http://127.0.0.1:' + board.port;
  const member = await adminApiRequest({ url, adminKey: 'fixture', path: '/api/admin/members', method: 'POST',
    body: { name: 'Alice', email: family, usageSince: null } });
  await joinFamilyBoard(member.inviteUri, { home });
  const ledgerPath = join(clientConfigDir(home), 'account-ledger.json');
  const oldLedger = { initialized: true, expectedEmailHash, lastRaw: {}, updatedAt: now(),
    unknown: (await build()).nextAccountLedger.lastRaw };
  writeFileSync(ledgerPath, JSON.stringify(oldLedger));

  const cli = fileURLToPath(new URL('../packages/cli/bin/agy-family.mjs', import.meta.url));
  const preload = new URL('./fixtures/isolated-cli.mjs', import.meta.url).href;
  const run = (...flags) => promisify(execFile)(process.execPath, ['--import', preload, cli, 'sync', '--no-probe', ...flags], {
    env: { ...process.env, HOME: home, USERPROFILE: home, AGY_TEST_PROFILE: home, AGY_TEST_BOARD_ORIGIN: url,
      APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local'),
      XDG_CONFIG_HOME: join(home, '.config'), T3CODE_HOME: join(home, '.t3'), ORCA_USER_DATA_PATH: join(home, 'orca'),
      GEMINI_HOME: join(home, '.gemini') },
  });
  const steps = async () => (await (await fetch(url + '/api/board?period=7d')).json()).members[0].steps;
  const flag = '--recover-legacy-ide';
  const preview = await run(flag, '--dry-run');
  assert.equal(JSON.parse(preview.stdout).buckets[0]?.inputTokens, 3000);
  assert.match(preview.stderr, /1 .*legacy IDE/i);
  assert.equal(readFileSync(ledgerPath, 'utf8'), JSON.stringify(oldLedger));
  assert.equal(await steps(), 0);
  const plain = await run();
  assert.match(plain.stdout + plain.stderr, /--recover-legacy-ide/);
  assert.equal(await steps(), 0);
  const report = formatDoctorReport(await runFamilyDoctor({ home, offline: true }));
  assert.match(report, /旧版 IDE 匹配/);
  assert.match(report, /1 轮.*--recover-legacy-ide/);
  assert.ok(!report.includes(expectedEmailHash));
  await run(flag);
  assert.equal(await steps(), 1);
  await run(flag);
  assert.equal(await steps(), 1);
  assert.doesNotMatch(formatDoctorReport(await runFamilyDoctor({ home, offline: true })), /--recover-legacy-ide/);
  await assert.rejects(run(flag, '--watch', '--dry-run'), /--watch/);
  await adminApiRequest({ url, adminKey: 'fixture', path: '/api/admin/members/' + member.member.id, method: 'PATCH',
    body: { email: personal } });
  await assert.rejects(run(flag), /binding changed/i);
});

test('#73: old personal offsets, the membership start, new unknown periods and account changes survive recovery', async t => {
  const { state, desktop, append, build, now } = ideFixture(t);
  state('Antigravity', family);
  append(1000);
  const key = Object.keys((await build()).nextAccountLedger.lastRaw)[0];
  append(2000);
  const first = { in: 1000, out: 100, cache: 0, think: 0, steps: 1 };
  const pending = { ...first, in: 3000, out: 200, steps: 2 };
  const old = { initialized: true, expectedEmailHash, lastRaw: { [key]: first },
    excluded: { [key]: first }, unknown: { [key]: pending }, updatedAt: now() - 1 };
  const opts = { accountLedger: old, recoverLegacyIde: true };
  const cutoff = await build({ ...opts, usageSince: now() + 3600000 });
  assert.equal(cutoff.stats.legacyIdeRecoveredSteps, 0);
  assert.deepEqual(cutoff.payload.buckets, []);
  const release = await build({ ...opts, accountLedger: cutoff.nextAccountLedger });
  assert.equal(release.stats.legacyIdeRecoveredSteps, 1);
  assert.equal(release.payload.buckets[0].inputTokens, 2000);
  const modern = await build({ ...opts, accountLedger: { ...old, legacyIdeHeld: {} } });
  assert.equal(modern.stats.legacyIdeRecoveredSteps, 0);
  assert.deepEqual(modern.payload.buckets, []);
  desktop(personal);
  const mismatch = await build(opts);
  assert.deepEqual(mismatch.payload.buckets, []);
  assert.equal(mismatch.stats.legacyIdeRecoveredSteps, 0);
  desktop(family);
  assert.deepEqual((await build({ ...opts, accountLedger: mismatch.nextAccountLedger })).payload.buckets, []);
});

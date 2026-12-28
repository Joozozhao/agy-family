import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { hashEmailSha256 } from '../packages/core/src/account.mjs';
import { defaultConversationRoots, hasLocalHostedConversationDbs, scanLocalUsage } from '../packages/core/src/scanner.mjs';
import { buildSyncPayload } from '../packages/core/src/sync.mjs';
import { makeStepMetadata } from './fixtures/usage.mjs';

const slot = 'a'.repeat(32);
const now = Date.now();
const family = 'family@example.test';
const linux = { platform: 'linux', env: {} };

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'agy-orca-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, remote: join(home, '.orca'), desktop: join(home, '.config', 'orca') };
}

function session(base, id, inputs, email) {
  const profile = join(base, 'agy-sessions', id);
  const dir = join(profile, 'conversations');
  mkdirSync(dir, { recursive: true });
  if (email) writeFileSync(join(profile, 'antigravity-oauth-token'), JSON.stringify({ email }));
  const db = new DatabaseSync(join(dir, 'chat.db'));
  try {
    db.exec('CREATE TABLE steps (step_type INTEGER, status INTEGER, metadata BLOB)');
    const insert = db.prepare('INSERT INTO steps VALUES (15, 3, ?)');
    for (const input of inputs) insert.run(makeStepMetadata({ tsMs: now, input }));
  } finally {
    db.close();
  }
  return dir;
}

test('Orca discovers ~/.orca slots across platforms and honors an exclusive user data override', t => {
  const { home, remote } = fixture(t);
  const dir = session(remote, slot, [10]);
  session(remote, 'z'.repeat(32), [20]);
  session(remote, 'b'.repeat(31), [30]);
  for (const platform of ['linux', 'darwin', 'win32']) {
    const options = { platform, env: {} };
    const slots = defaultConversationRoots(home, options).filter(r => r.source === 'orca' && r.dir.includes('agy-sessions'));
    assert.deepEqual(slots.map(r => r.dir), [dir]);
    assert.equal(hasLocalHostedConversationDbs(home, options), true);
  }
  const env = { ORCA_USER_DATA_PATH: join(home, 'custom') };
  assert.equal(hasLocalHostedConversationDbs(home, { env }), false);
  const configured = session(env.ORCA_USER_DATA_PATH, slot, [40]);
  const selected = defaultConversationRoots(home, { env }).filter(r => r.source === 'orca' && r.dir.includes('agy-sessions'));
  assert.deepEqual(selected, [{ source: 'orca', rootId: slot, dir: configured }]);
});

test('Orca keeps existing session IDs, separates identical slot names and counts copied turns once', async t => {
  const { home, desktop, remote } = fixture(t);
  const original = session(desktop, slot, [10]);
  const before = await scanLocalUsage({ roots: defaultConversationRoots(home, linux) });
  const added = session(remote, slot, [10, 20]);
  const roots = defaultConversationRoots(home, linux);
  const after = await scanLocalUsage({ roots, fileCache: before.nextCache });
  assert.equal(after.cachedDbs, 1);
  assert.equal(after.scannedDbs, 1);
  assert.equal(after.nextCache[join(original, 'chat.db')].session, 'orca:' + slot + ':chat.db');
  assert.notEqual(after.nextCache[join(added, 'chat.db')].session, after.nextCache[join(original, 'chat.db')].session);
  assert.equal(after.fileSummaries.length, 2);
  assert.deepEqual(after.entries.map(e => e.input), [10, 20]);
  const warm = await scanLocalUsage({ roots, fileCache: after.nextCache });
  assert.deepEqual(warm.fileSummaries, after.fileSummaries);
});

test('Orca runtime keeps both default roots stable but isolates a machine-specific profile', async t => {
  const { home, desktop, remote } = fixture(t);
  const profile = join(home, '.orca-7ca23eea');
  const localDir = session(desktop, slot, [10]);
  const remoteDir = session(remote, slot, [20]);
  const customDir = session(profile, slot, [30]);
  const slots = env => defaultConversationRoots(home, { platform: 'linux', env })
    .filter(r => r.source === 'orca' && r.dir.includes('agy-sessions'));
  const manual = slots({});
  assert.deepEqual(manual.map(r => r.dir), [localDir, remoteDir]);
  const alias = join(home, 'remote-link');
  symlinkSync(remote, alias, 'junction');
  for (const value of [remote, '~/.orca/', alias, desktop]) {
    assert.deepEqual(slots({ ORCA_USER_DATA: value }), manual);
  }
  assert.deepEqual(slots({ ORCA_USER_DATA: profile }), [{ source: 'orca', rootId: slot, dir: customDir }]);
  assert.deepEqual(slots({ ORCA_USER_DATA: profile, ORCA_USER_DATA_PATH: desktop }),
    [{ source: 'orca', rootId: slot, dir: localDir }]);
  assert.deepEqual(slots({ ORCA_USER_DATA_PATH: remote }), [{ source: 'orca', rootId: slot, dir: remoteDir }]);
  assert.deepEqual(slots({ ORCA_USER_DATA: join(home, 'missing') }), []);
  const auto = await scanLocalUsage({ roots: slots({ ORCA_USER_DATA: remote }) });
  const next = await scanLocalUsage({ roots: manual, fileCache: auto.nextCache });
  assert.equal(next.cachedDbs, 2);
  assert.deepEqual(next.fileSummaries, auto.fileSummaries);
  assert.deepEqual(next.odometer, auto.odometer);
});

test('Orca uses the existing desktop identity when ~/.orca aliases the whole desktop profile', async t => {
  const { home, desktop, remote } = fixture(t);
  const dir = session(desktop, slot, [10]);
  symlinkSync(desktop, remote, 'junction');
  const manual = await scanLocalUsage({ roots: defaultConversationRoots(home, linux) });
  const roots = defaultConversationRoots(home, { platform: 'linux', env: { ORCA_USER_DATA: remote } });
  const auto = await scanLocalUsage({ roots, fileCache: manual.nextCache });
  assert.equal(manual.scannedDbs, 1);
  assert.equal(manual.nextCache[join(dir, 'chat.db')].session, 'orca:' + slot + ':chat.db');
  assert.equal(auto.cachedDbs, 1);
  assert.deepEqual(auto.fileSummaries, manual.fileSummaries);
});

test('Orca home aliases use the physical account and cannot expose a mismatched DB through CLI', async t => {
  const { home, desktop, remote } = fixture(t);
  const good = session(remote, slot, [10], family);
  const other = session(remote, 'b'.repeat(32), [20], 'other@example.test');
  const alias = join(desktop, 'agy-sessions', slot);
  mkdirSync(alias, { recursive: true });
  symlinkSync(good, join(alias, 'conversations'), 'junction');
  const misleading = join(desktop, 'agy-sessions', 'c'.repeat(32));
  mkdirSync(misleading);
  writeFileSync(join(misleading, 'antigravity-oauth-token'), JSON.stringify({ email: family }));
  symlinkSync(other, join(misleading, 'conversations'), 'junction');
  const cli = join(home, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(cli, { recursive: true });
  linkSync(join(other, 'chat.db'), join(cli, 'linked.db'));
  const expectedEmailHash = hashEmailSha256(family);
  const opts = { home, now, roots: defaultConversationRoots(home, linux), expectedEmailHash,
    activeEmailHash: expectedEmailHash, refreshPersonalQuota: false };
  const bound = await buildSyncPayload(opts);
  assert.deepEqual(bound.payload.buckets, []);
  assert.equal(bound.stats.skippedHostedDbs, 1);
  const trusted = await buildSyncPayload({ ...opts, trustHostedSources: true });
  assert.deepEqual(trusted.payload.buckets.map(b => [b.source, b.inputTokens]), [['orca', 10]]);
  assert.equal(trusted.scan.scannedDbs, 1);
});

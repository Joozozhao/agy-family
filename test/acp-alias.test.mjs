import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { hashEmailSha256 } from '../packages/core/src/account.mjs';
import { acpProfilesPath } from '../packages/core/src/acp-profiles.mjs';
import { defaultConversationRoots, scanLocalUsage } from '../packages/core/src/scanner.mjs';
import { buildSyncPayload } from '../packages/core/src/sync.mjs';
import { makeStepMetadata } from './fixtures/usage.mjs';

const family = 'family@example.test';
const emailHash = hashEmailSha256(family);
const now = Date.now();

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'agy-acp-alias-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, 'profile');
  const dataDir = join(dir, 'selected');
  const cli = join(home, '.gemini', 'antigravity-cli');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(dirname(acpProfilesPath(home)), { recursive: true });
  writeFileSync(acpProfilesPath(home), JSON.stringify({ version: 1, profiles: [{ dir, dataDir }] }));
  const options = { home, now, activeEmailHash: emailHash, expectedEmailHash: emailHash, refreshPersonalQuota: false };
  return { home, dataDir, cli, options };
}

function session(parent, input, email) {
  const path = join(parent, 'conversations', input + '.db');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(join(parent, 'antigravity-oauth-token'), JSON.stringify({ email }));
  const db = new DatabaseSync(path);
  try {
    db.exec('CREATE TABLE steps (step_type INTEGER, status INTEGER, metadata BLOB)');
    db.prepare('INSERT INTO steps VALUES (15, 3, ?)').run(makeStepMetadata({ tsMs: now, input }));
  } finally {
    db.close();
  }
  return path;
}

test('a custom ACP alias into the actual CLI store stays native, even through a linked ~/.gemini', async t => {
  const { home, dataDir, cli, options } = fixture(t);
  const realHome = join(home, 'dotfiles');
  mkdirSync(realHome);
  symlinkSync(realHome, join(home, '.gemini'), 'junction');
  const file = session(cli, 200, family);
  symlinkSync(dirname(file), join(dataDir, 'conversations'), 'junction');
  const { scan, payload } = await buildSyncPayload(options);
  assert.deepEqual(payload.buckets.map(b => [b.source, b.inputTokens]), [['cli', 200]]);
  assert.equal(scan.nextCache[file].source, 'cli');
  assert.equal(scan.odometer.dbFiles, 1);
});

test('the native conversations link into a registered ACP store cannot override its physical account', async t => {
  const { dataDir, cli, options } = fixture(t);
  const file = session(dataDir, 710, 'personal@example.test');
  mkdirSync(cli, { recursive: true });
  writeFileSync(join(cli, 'antigravity-oauth-token'), JSON.stringify({ email: family }));
  symlinkSync(dirname(file), join(cli, 'conversations'), 'junction');
  const warm = await scanLocalUsage({ home: options.home });
  const bound = await buildSyncPayload({ ...options, fileCache: warm.nextCache, trustHostedSources: true });
  assert.deepEqual(bound.payload.buckets, []);
  assert.equal(bound.scan.odometer.dbFiles, 0);
  assert.equal(warm.nextCache[file].source, 'acp');
  assert.equal(warm.fileSummaries[0].source, 'acp');
});

test('a CLI-only scan never counts file aliases from a verified custom ACP profile', async t => {
  const { home, dataDir, cli } = fixture(t);
  const original = session(cli, 100, family);
  const linked = session(dataDir, 150, family);
  linkSync(linked, join(dirname(original), 'hard.db'));
  if (process.platform !== 'win32') {
    const target = session(dataDir, 250, family);
    symlinkSync(target, join(dirname(original), 'soft.db'));
  }
  for (const expectedEmailHash of [emailHash, '']) {
    const full = await scanLocalUsage({ home, expectedEmailHash });
    const filtered = sourceFilter => scanLocalUsage({ home, expectedEmailHash, sourceFilter, fileCache: full.nextCache });
    const native = await filtered('cli');
    assert.deepEqual(native.entries.map(e => e.input), [100]);
    assert.deepEqual(Object.keys(native.nextCache), [original]);
    assert.equal(native.odometer.dbFiles, 1);
    assert.equal(native.cachedDbs, 1);
    assert.deepEqual(native.verifiedHostedSources, []);
    const hosted = await filtered('acp');
    assert.deepEqual(hosted.entries, full.entries.filter(e => e.source === 'acp'));
    assert.equal(hosted.nextCache[linked].source, 'acp');
    assert.equal(hosted.cachedDbs + native.cachedDbs, full.odometer.dbFiles);
  }
});

test('a T3 profile exposed through GEMINI_HOME and a later T3CODE_HOME scan bill just once', async t => {
  const { home, options } = fixture(t);
  const base = join(home, 'custom-t3');
  const slot = 'a'.repeat(64);
  const profile = join(base, 'userdata', 'providers', 'antigravity', slot);
  const data = join(profile, 'antigravity-acp');
  const file = session(data, 200, family);
  const alias = join(home, 'gemini-alias');
  symlinkSync(profile, alias, 'junction');
  const roots = env => defaultConversationRoots(home, { env });
  const first = await buildSyncPayload({ ...options, roots: roots({ GEMINI_HOME: profile }) });
  assert.deepEqual(first.payload.buckets.map(b => [b.source, b.inputTokens]), [['t3code', 200]]);
  assert.equal(first.scan.nextCache[file].source, 't3code');
  assert.equal(first.scan.fileSummaries[0].rootId, 'userdata/' + slot);
  for (const env of [{ T3CODE_HOME: base }, { GEMINI_HOME: alias }, { ANTIGRAVITY_HOME: data }]) {
    const next = await buildSyncPayload({ ...options, roots: roots(env), fileCache: first.scan.nextCache,
      accountLedger: first.nextAccountLedger, syncedHashes: first.nextSyncedHashes });
    assert.equal(next.scan.odometer.dbFiles, 1);
    assert.deepEqual(next.scan.fileSummaries, first.scan.fileSummaries);
    assert.deepEqual(next.payload.buckets, []);
  }
});

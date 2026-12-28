import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { hashEmailSha256, inspectHostedRootAuth } from '../packages/core/src/account.mjs';
import { scanLocalUsage } from '../packages/core/src/scanner.mjs';
import { makeStepMetadata } from './fixtures/usage.mjs';

const email = 'family@example.test';
const emailHash = hashEmailSha256(email);

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'agy-hosted-auth-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'conversations');
  const cache = join(root, 'cache');
  mkdirSync(dir);
  mkdirSync(cache);
  return {
    root, dir, cache,
    inspect: () => inspectHostedRootAuth(dir),
    settings: data => writeFileSync(join(root, 'settings.json'), JSON.stringify(data)),
    method: methodId => writeFileSync(join(cache, 'acp-auth-state.json'), JSON.stringify({ methodId })),
    login: () => writeFileSync(join(root, 'antigravity-oauth-token-unified'), JSON.stringify({ id_token_email: email })),
  };
}

test('explicit hosted billing methods override a matching OAuth token in either config', t => {
  const f = fixture(t);
  f.login();
  f.settings({ auth: { type: 'oauth-personal' } });
  assert.deepEqual(f.inspect(), { kind: 'oauth', authType: 'oauth-personal', emailHash });
  for (const methodId of ['gemini-api-key', 'agent-platform']) {
    f.method(' ' + methodId.toUpperCase() + ' ');
    assert.deepEqual(f.inspect(), { kind: 'non-oauth', authType: methodId, emailHash: null });
  }
  f.method('oauth-personal');
  for (const type of ['gemini-api-key', 'agent-platform', 'api-key', 'vertex-ai']) {
    f.settings({ auth: { type } });
    assert.deepEqual(f.inspect(), { kind: 'non-oauth', authType: type, emailHash: null });
  }
  f.settings({ modelProvider: ' Gemini ', auth: { type: 'oauth-personal' } });
  assert.deepEqual(f.inspect(), { kind: 'non-oauth', authType: 'gemini-api-key', emailHash: null });
});

test('unknown settings and malformed files neither classify API use nor expose their contents', t => {
  const f = fixture(t);
  const sensitive = f.root + '/private-key';
  f.settings({ modelProvider: 'future', auth: { type: sensitive }, apiKey: sensitive });
  f.method(sensitive);
  assert.deepEqual(f.inspect(), { kind: 'unverified', authType: '', emailHash: null });
  f.login();
  assert.deepEqual(f.inspect(), { kind: 'oauth', authType: 'oauth', emailHash });
  f.settings({ modelProvider: '', auth: { type: 'oauth-business' } });
  writeFileSync(join(f.cache, 'acp-auth-state.json'), '{');
  assert.deepEqual(f.inspect(), { kind: 'oauth', authType: 'oauth-business', emailHash });
  writeFileSync(join(f.root, 'settings.json'), '{');
  writeFileSync(join(f.cache, 'acp-auth-state.json'), '\uFEFF{"methodId":"agent-platform"}');
  assert.equal(f.inspect().kind, 'non-oauth');
});

test('hosted auth does not follow a linked cache or inspect oversized files', t => {
  const f = fixture(t);
  const outside = join(f.root, 'other');
  mkdirSync(outside);
  writeFileSync(join(outside, 'acp-auth-state.json'), '{"methodId":"agent-platform"}');
  rmSync(f.cache, { recursive: true });
  symlinkSync(outside, f.cache, process.platform === 'win32' ? 'junction' : 'dir');
  f.settings({ auth: { type: 'api-key' }, padding: 'x'.repeat(1024 * 1024) });
  assert.equal(f.inspect().kind, 'unverified');
});

test('trust-hosted and a warm scan cache cannot override a newly selected API backend', async t => {
  for (const source of ['orca', 't3code', 'acp']) {
    const f = fixture(t);
    f.login();
    writeFileSync(join(f.dir, 'session.db'), '');
    const options = {
      home: f.root,
      roots: [{ source, dir: f.dir }],
      expectedEmailHash: emailHash,
      trustHostedSources: true,
      reader: { readStepMetadata: () => [makeStepMetadata({ tsMs: Date.now() })] },
    };
    const first = await scanLocalUsage(options);
    assert.equal(first.entries.length, 1);
    if (source === 'acp') f.settings({ modelProvider: 'gemini' });
    else f.method('gemini-api-key');
    const next = await scanLocalUsage({ ...options, fileCache: first.nextCache });
    assert.equal(next.complete, true);
    assert.equal(next.odometer.dbFiles, 0);
    assert.deepEqual(next.entries, []);
    assert.equal(next.skippedHostedDbs, 0);
  }
});

test('observed ACP account or billing switches cannot reclaim personal steps on a later full scan', async t => {
  const { buildSyncPayload } = await import('../packages/core/src/sync.mjs');
  const hour = 3600_000;
  const start = Math.floor(Date.now() / hour) * hour;
  for (const source of ['acp', 't3code', 'orca']) {
    const f = fixture(t);
    f.login();
    writeFileSync(join(f.dir, 'session.db'), '');
    const steps = [];
    let last;
    const sync = async (seconds, input) => {
      const now = start + seconds * 1000;
      if (input) steps.push(makeStepMetadata({ tsMs: now - 200, input }));
      last = await buildSyncPayload({
        now, home: f.root, roots: [{ source, dir: f.dir }], activeEmailHash: emailHash,
        expectedEmailHash: emailHash, trustVerifiedOrca: true, refreshPersonalQuota: false,
        accountLedger: last?.nextAccountLedger, fileCache: last?.scan.nextCache, syncedHashes: last?.nextSyncedHashes,
        fullSync: true, lookbackDays: 90, reader: { readStepMetadata: () => steps },
      });
      assert.ok(!JSON.stringify(last.payload).includes(f.root));
      assert.ok(!JSON.stringify(last.nextAccountLedger).includes(f.root));
      return last.scan.entries.map(e => e.input);
    };
    assert.deepEqual(await sync(1, 100), [100]);
    writeFileSync(join(f.root, 'antigravity-oauth-token-unified'), JSON.stringify({ email: 'private@example.test' }));
    assert.deepEqual(await sync(2, 900), []);
    assert.deepEqual(await sync(3, 500), []);
    f.login();
    assert.deepEqual(await sync(4, 40), [100, 40]);
    assert.equal(last.payload.buckets[0].inputTokens, 140);
    f.method('gemini-api-key');
    assert.deepEqual(await sync(5, 800), []);
    f.method('oauth-personal');
    assert.deepEqual(await sync(6, 30), [100, 40, 30]);
    assert.deepEqual(await sync(40 * 86400), [100, 40, 30]);
    assert.equal(last.payload.buckets[0].inputTokens, 170);
    assert.equal(last.payload.odometer.allTimeSteps, 3);
  }
});

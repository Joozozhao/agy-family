import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { clientConfigDir, pushClientSync, stageLocalTurnSnapshot } from '../packages/cli/src/client-state.mjs';
import { hashEmailSha256 } from '../packages/core/src/account.mjs';
import { buildSyncPayload } from '../packages/core/src/sync.mjs';
import { makeStepMetadata } from './fixtures/usage.mjs';

const email = 'family@example.test';
const expectedEmailHash = hashEmailSha256(email);
const deviceId = 'device-hosted-test';
const totals = buckets => buckets.map(b => [b.source, b.inputTokens, b.steps]).sort();

for (const retry of ['direct', 'staged', 'one-shot', 'legacy 426']) {
  test(`narrowing broad trust to verified Orca keeps native retries and only fresh verified hosted usage (${retry})`, async t => {
    const home = mkdtempSync(join(tmpdir(), 'agy-replay-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const dir = clientConfigDir(home);
    mkdirSync(dir, { recursive: true });
    const now = Date.now();
    const cfg = {
      deviceId, expectedEmailHash, syncScope: 'same-member', memberId: 'member',
      url: 'https://board.test', token: 'fixture', joinedAt: 1,
    };
    const scan = trust => buildSyncPayload({
      home, deviceId, now, expectedEmailHash, activeEmailHash: expectedEmailHash,
      refreshPersonalQuota: false, ...trust,
    });
    function add(store, input, verified = false) {
      const conversations = join(store, 'conversations');
      mkdirSync(conversations, { recursive: true });
      if (verified) writeFileSync(join(store, 'antigravity-oauth-token'), JSON.stringify({ email }));
      const file = join(conversations, input + '.db');
      const db = new DatabaseSync(file);
      try {
        db.exec('CREATE TABLE steps (step_type INTEGER, status INTEGER, metadata BLOB)');
        db.prepare('INSERT INTO steps VALUES (15, 3, ?)').run(makeStepMetadata({ tsMs: now, input }));
      } finally {
        db.close();
      }
      return file;
    }

    // Same hour and model. The old Orca total includes both a verified and an unknown slot.
    const orca = id => join(home, '.orca', 'agy-sessions', id.repeat(32));
    const t3 = id => join(home, '.t3', 'userdata', 'providers', 'antigravity', id.repeat(64), 'antigravity-acp');
    const native = add(join(home, '.gemini', 'antigravity-cli'), 42, true);
    add(orca('a'), 100, true);
    add(orca('b'), 900);
    add(t3('a'), 800);
    add(join(home, '.gemini', 'antigravity-acp'), 700);
    const scoped = { ...cfg, trustVerifiedOrca: true, trustHostedSources: false };
    const broad = await scan({ trustHostedSources: true });
    assert.deepEqual(totals(broad.payload.buckets), [
      ['acp', 700, 1], ['cli', 42, 1], ['orca', 1000, 2], ['t3code', 800, 1],
    ]);
    if (retry === 'legacy 426') {
      writeFileSync(join(dir, 'last-payload.json'), JSON.stringify(broad.payload));
      writeFileSync(join(dir, 'last-result.json'), JSON.stringify({ blockedByMinVersion: true, versionBlockedAt: now }));
    } else {
      await assert.rejects(pushClientSync({
        home, ...broad,
        ...(retry === 'one-shot' ? { cfg: scoped, trustHostedSources: true } : { cfg: { ...cfg, trustHostedSources: true } }),
        fetchFn: async () => Response.json({ error: 'offline' }, { status: 503 }),
      }), { status: 503 });
    }

    // This native turn can now be recovered only from the retry queue.
    rmSync(native);
    add(t3('b'), 200, true);
    const current = await scan(scoped);
    assert.deepEqual(totals(current.payload.buckets), [['orca', 100, 1], ['t3code', 200, 1]]);
    const expected = [['cli', 42, 1], ['orca', 100, 1], ['t3code', 200, 1]];
    if (retry === 'staged') {
      const staged = await stageLocalTurnSnapshot({ home, cfg: scoped, now });
      assert.equal(staged.staged, true);
      const pending = JSON.parse(readFileSync(join(dir, 'pending-buckets.json'), 'utf8'));
      assert.deepEqual(totals(pending.buckets), expected);
    }
    let sent;
    await pushClientSync({
      home, cfg: scoped, ...current,
      fetchFn: async (_, opts) => {
        sent = JSON.parse(opts.body).buckets;
        return Response.json({ ok: true, acceptedBuckets: sent.length });
      },
    });
    assert.deepEqual(totals(sent), expected);
  });
}

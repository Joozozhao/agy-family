import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, linkSync, symlinkSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  aggregateHourlyBuckets,
  agyCliSettingsPath,
  ANTIGRAVITY_OAUTH_CLIENT_SECRET,
  buildSyncPayload,
  mapCloudCodeQuotaSummary,
  pushSyncPayload,
  selectCloudCodeBaseUrl,
  CLOUD_CODE_DAILY_BASE,
  CLOUD_CODE_PROD_BASE,
  syncPersonalAccountQuota,
  decodeInviteInput,
  applyAccountAttributionFilter,
  defaultConversationRoots,
  hasLocalHostedConversationDbs,
  defaultDesktopAppStoragePaths,
  defaultIdeStateDbPaths,
  deriveAnonymousDeviceId,
  detectLocalActiveAccountHash,
  encodeInviteUri,
  estimateUsageUsd,
  extractEmailFromIdeStateValues,
  extractLocalSubscriptionQuota,
  extractModelsDevRates,
  familyQuotaAuthPath,
  fetchPersonalCloudCodeQuota,
  formatCompactStatusLineOutput,
  hashAgyBarAccountKey,
  hashEmailSha256,
  ingestStatusLineQuotaPayload,
  inspectStatusLineTap,
  installStatusLineTap,
  isKnownModelRate,
  isTrustedCloudCodeBaseUrl,
  localQuotaCachePath,
  lookupRates,
  maskEmailHint,
  mergeSqliteWalBuffers,
  normalizeBaseUrl,
  normalizeModelName,
  parseStepUsageMetadata,
  probeLiveQuotaViaAgyCli,
  readAntigravitySystemCredentialSecret,
  readEmailFromIdeStateDb,
  readEmailFromIdeStateDbSync,
  readLocalActiveEmailHint,
  readLocalAntigravityCredential,
  readSavedFamilyQuotaCredential,
  rememberServerSyncInterval,
  removeSavedFamilyQuotaCredentials,
  requestWebLoginTicket,
  resolveModelEnum,
  scanLocalUsage,
  shouldAutoProbeQuota,
  uninstallStatusLineTap,
  WIN_CONPTY_PROBE_PS1,
  writeMasterConfig,
} from '../packages/core/src/index.mjs';

import { makeStepMetadata } from './fixtures/usage.mjs';

test('parseStepUsageMetadata extracts only numeric usage fields and maps model enums', () => {
  const tsMs = Date.UTC(2026, 10, 29, 8, 15, 0);
  const meta = makeStepMetadata({ tsMs, modelEnum: 1535, input: 100_000, output: 10_000, cacheRead: 400_000, thinking: 2_500 });
  const parsed = parseStepUsageMetadata(meta, { source: 'desktop' });
  assert.deepEqual(parsed, {
    ts: tsMs,
    source: 'desktop',
    model: 'Gemini 4 Neon',
    input: 100_000,
    output: 10_000,
    cacheRead: 400_000,
    thinking: 2_500,
  });
  assert.equal(parseStepUsageMetadata(Buffer.from([0xff, 0xff])), null);
});

test('scanLocalUsage + buildSyncPayload reads Desktop and CLI SQLite DBs read-only into privacy-safe hourly buckets', async () => {
  const fakeHome = join(tmpdir(), `agy-family-core-${Date.now()}`);
  const desktopDir = join(fakeHome, '.gemini', 'antigravity', 'conversations');
  const cliDir = join(fakeHome, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(desktopDir, { recursive: true });
  mkdirSync(cliDir, { recursive: true });

  const now = Date.UTC(2026, 10, 29, 10, 30, 0);
  const hourTs1 = Date.UTC(2026, 10, 29, 9, 12, 0);
  const hourTs2 = Date.UTC(2026, 10, 29, 9, 45, 0);

  try {
    const d1 = new DatabaseSync(join(desktopDir, 'desktop-conv-1.db'));
    d1.exec('CREATE TABLE steps (step_type INTEGER, status INTEGER, metadata BLOB)');
    const ins1 = d1.prepare('INSERT INTO steps (step_type, status, metadata) VALUES (?, ?, ?)');
    ins1.run(15, 3, makeStepMetadata({ tsMs: hourTs1, modelEnum: 1535, input: 100_000, output: 10_000, cacheRead: 200_000 }));
    ins1.run(15, 3, makeStepMetadata({ tsMs: hourTs2, modelEnum: 1535, input: 50_000, output: 5_000, cacheRead: 100_000 }));
    ins1.run(4, 3, Buffer.from('user prompt text that must never be read'));
    d1.close();

    const d2 = new DatabaseSync(join(cliDir, 'cli-conv-1.db'));
    d2.exec('CREATE TABLE steps (step_type INTEGER, status INTEGER, metadata BLOB)');
    d2.prepare('INSERT INTO steps (step_type, status, metadata) VALUES (?, ?, ?)').run(
      15,
      3,
      makeStepMetadata({ tsMs: hourTs2, modelEnum: 1318, input: 200_000, output: 20_000, cacheRead: 0 }),
    );
    d2.close();

    const { payload, scan } = await buildSyncPayload({
      refreshPersonalQuota: false,
      deviceId: deriveAnonymousDeviceId('test-seed'),
      clientKind: 'cli',
      home: fakeHome,
      now,
    });

    assert.equal(scan.supported, true);
    assert.equal(scan.scannedDbs, 2);
    assert.equal(payload.buckets.length, 2);

    const deskBucket = payload.buckets.find((b) => b.source === 'desktop');
    const cliBucket = payload.buckets.find((b) => b.source === 'cli');
    assert.equal(deskBucket.model, 'Gemini 4 Neon');
    assert.equal(deskBucket.steps, 2);
    assert.equal(deskBucket.inputTokens, 150_000);
    assert.equal(deskBucket.outputTokens, 15_000);
    assert.equal(deskBucket.cacheReadTokens, 300_000);
    assert.equal(deskBucket.estUsd, estimateUsageUsd({ model: 'Gemini 4 Neon', input: 150_000, output: 15_000, cacheRead: 300_000 }));

    assert.equal(cliBucket.model, 'Gemini 3.8 Flash');
    assert.equal(cliBucket.steps, 1);
    assert.deepEqual(payload.odometer, {
      dbFiles: 2,
      allTimeSteps: 3,
      allTimeTokens: 685_000,
    });

    // Privacy invariant: payload JSON must never contain paths, DB filenames, or prompt text.
    const serialized = JSON.stringify(payload);
    assert.equal(serialized.includes('desktop-conv-1'), false);
    assert.equal(serialized.includes('user prompt'), false);
    assert.equal(serialized.includes(fakeHome), false);

    // Second scan with cache skips disk DB reads cleanly.
    const second = await buildSyncPayload({
      refreshPersonalQuota: false,
      deviceId: payload.deviceId,
      home: fakeHome,
      fileCache: scan.nextCache,
      now,
    });
    assert.equal(second.scan.scannedDbs, 0);
    assert.equal(second.scan.cachedDbs, 2);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('encodeInviteUri and decodeInviteInput round-trip Chinese names and multiple formats cleanly', () => {
  const uri = encodeInviteUri({
    url: 'https://family.example.com/',
    token: 'agf_secret123',
    memberName: '小明',
    boardTitle: '反重力拼车看板',
  });
  assert.ok(uri.startsWith('agyfam://join?d='));

  const decoded = decodeInviteInput(uri);
  assert.deepEqual(decoded, {
    url: 'https://family.example.com',
    token: 'agf_secret123',
    memberName: '小明',
    boardTitle: '反重力拼车看板',
  });

  const fromPair = decodeInviteInput('http://127.0.0.1:8787 agf_tok999');
  assert.equal(fromPair.url, 'http://127.0.0.1:8787');
  assert.equal(fromPair.token, 'agf_tok999');

  assert.throws(() => decodeInviteInput('not-a-valid-invite'));
});

test('aggregateHourlyBuckets filters out-of-window entries and clamps negative numbers', () => {
  const now = Date.UTC(2026, 10, 29, 12, 0, 0);
  const buckets = aggregateHourlyBuckets(
    [
      { ts: now - 60_000, source: 'desktop', model: 'Claude Opus 4.6', input: -5, output: 1000, cacheRead: 0 },
      { ts: now - 40 * 86_400_000, source: 'desktop', model: 'Claude Opus 4.6', input: 1000, output: 1000, cacheRead: 0 },
    ],
    { now },
  );
  assert.equal(buckets.length, 1);
  assert.equal(buckets[0].inputTokens, 0);
  assert.equal(buckets[0].outputTokens, 1000);
});

test('SQLite WAL mode: live uncheckpointed WAL frames invalidate scan cache and are read by node:sqlite', async () => {
  const fakeHome = join(tmpdir(), `agy-family-wal-${Date.now()}`);
  const desktopDir = join(fakeHome, '.gemini', 'antigravity', 'conversations');
  mkdirSync(desktopDir, { recursive: true });
  const now = Date.UTC(2026, 10, 29, 10, 30, 0);
  const dbPath = join(desktopDir, 'live-wal-conv.db');
  const writerDb = new DatabaseSync(dbPath);

  try {
    writerDb.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
    writerDb.exec('CREATE TABLE steps (step_type INTEGER, status INTEGER, metadata BLOB)');
    const ins = writerDb.prepare('INSERT INTO steps (step_type, status, metadata) VALUES (?, ?, ?)');
    ins.run(15, 3, makeStepMetadata({ tsMs: now - 600_000, modelEnum: 1535, input: 100_000, output: 10_000, cacheRead: 0 }));
    writerDb.exec('PRAGMA wal_checkpoint(TRUNCATE)');

    // Scan 1 (baseline after checkpoint)
    const first = await buildSyncPayload({ refreshPersonalQuota: false, deviceId: 'wal_dev', home: fakeHome, now });
    assert.equal(first.payload.buckets.length, 1);
    assert.equal(first.payload.buckets[0].steps, 1);
    assert.equal(first.payload.buckets[0].inputTokens, 100_000);

    // Insert a second step WITHOUT checkpointing -> lives ONLY in live-wal-conv.db-wal!
    ins.run(15, 3, makeStepMetadata({ tsMs: now - 120_000, modelEnum: 1535, input: 50_000, output: 5_000, cacheRead: 0 }));

    // Scan 2 with node:sqlite + previous fileCache MUST invalidate via -wal stat and see 2 steps
    const second = await buildSyncPayload({
      refreshPersonalQuota: false,
      deviceId: 'wal_dev',
      home: fakeHome,
      fileCache: first.scan.nextCache,
      now,
    });
    assert.equal(second.scan.scannedDbs, 1);
    assert.equal(second.payload.buckets[0].steps, 2);
    assert.equal(second.payload.buckets[0].inputTokens, 150_000);
  } finally {
    try {
      writerDb.close();
    } catch {}
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('delta sync skips unchanged buckets and transmits only modified buckets until fullSync is requested', async () => {
  const fakeHome = join(tmpdir(), `agy-family-delta-${Date.now()}`);
  const desktopDir = join(fakeHome, '.gemini', 'antigravity', 'conversations');
  mkdirSync(desktopDir, { recursive: true });
  const now = Date.UTC(2026, 10, 29, 10, 30, 0);
  const dbPath = join(desktopDir, 'delta-conv.db');
  const db = new DatabaseSync(dbPath);

  try {
    db.exec('CREATE TABLE steps (step_type INTEGER, status INTEGER, metadata BLOB)');
    const ins = db.prepare('INSERT INTO steps (step_type, status, metadata) VALUES (?, ?, ?)');
    ins.run(15, 3, makeStepMetadata({ tsMs: Date.UTC(2026, 10, 29, 8, 10, 0), modelEnum: 1535, input: 100_000, output: 10_000, cacheRead: 0 }));
    ins.run(15, 3, makeStepMetadata({ tsMs: Date.UTC(2026, 10, 29, 9, 10, 0), modelEnum: 1530, input: 100_000, output: 10_000, cacheRead: 0 }));

    // 1. Initial full sync sends both buckets
    const s1 = await buildSyncPayload({ refreshPersonalQuota: false, deviceId: 'delta_dev', home: fakeHome, now });
    assert.equal(s1.payload.syncMode, 'full');
    assert.equal(s1.payload.buckets.length, 2);

    // 2. Delta sync with unchanged data sends 0 buckets (lightweight heartbeat)
    const s2 = await buildSyncPayload({
      refreshPersonalQuota: false,
      deviceId: 'delta_dev',
      home: fakeHome,
      fileCache: s1.scan.nextCache,
      syncedHashes: s1.nextSyncedHashes,
      now,
    });
    assert.equal(s2.payload.syncMode, 'delta');
    assert.equal(s2.payload.buckets.length, 0);
    assert.equal(s2.stats.deltaSaved, 2);

    // 3. Adding a step in hour 09:xx sends ONLY that 1 dirty bucket
    ins.run(15, 3, makeStepMetadata({ tsMs: Date.UTC(2026, 10, 29, 9, 40, 0), modelEnum: 1530, input: 50_000, output: 5_000, cacheRead: 0 }));
    const s3 = await buildSyncPayload({
      refreshPersonalQuota: false,
      deviceId: 'delta_dev',
      home: fakeHome,
      syncedHashes: s2.nextSyncedHashes,
      now,
    });
    assert.equal(s3.payload.syncMode, 'delta');
    assert.equal(s3.payload.buckets.length, 1);
    assert.equal(s3.payload.buckets[0].model, 'Gemini 4 Hydrogen');
    assert.equal(s3.payload.buckets[0].steps, 2);

    // 4. fullSync: true sends all 2 buckets regardless of syncedHashes
    const s4 = await buildSyncPayload({
      refreshPersonalQuota: false,
      deviceId: 'delta_dev',
      home: fakeHome,
      syncedHashes: s3.nextSyncedHashes,
      fullSync: true,
      now,
    });
    assert.equal(s4.payload.syncMode, 'full');
    assert.equal(s4.payload.buckets.length, 2);
  } finally {
    try {
      db.close();
    } catch {}
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('unknown model enums receive conservative fallback pricing and invite URI carries optional viewKey', () => {
  assert.equal(resolveModelEnum(1525), 'Gemini 4 Hydrogen');
  assert.equal(resolveModelEnum(1557), 'Gemini Helium');
  assert.equal(resolveModelEnum(1558), 'Gemini Helium');
  assert.equal(resolveModelEnum(1402), 'Claude Opus 5.5');
  assert.equal(normalizeModelName('Model #1525'), 'Gemini 4 Hydrogen');
  assert.equal(normalizeModelName('Model #1558'), 'Gemini Helium');
  assert.equal(normalizeModelName('MODEL_PLACEHOLDER_M558'), 'Gemini Helium');
  assert.equal(isKnownModelRate('Gemini 4 Neon'), true);
  assert.equal(isKnownModelRate('Gemini Helium'), true);
  assert.equal(isKnownModelRate('Claude Opus 5.5'), true);
  assert.equal(isKnownModelRate('Model #9999'), false);
  const est = estimateUsageUsd({ model: 'Model #9999', input: 500_000, output: 100_000, cacheRead: 0 });
  assert.equal(est, 2.0);
  assert.equal(estimateUsageUsd({ model: 'Model #9999', input: 500_000, fallback: false }), 0);

  const uriWithKey = encodeInviteUri({
    url: 'https://pool.example.com',
    token: 'agf_tok',
    memberName: '小红',
    boardTitle: '拼车看板',
    viewKey: 'secret-view-2026',
  });
  const decoded = decodeInviteInput(uriWithKey);
  assert.equal(decoded.viewKey, 'secret-view-2026');
  assert.equal(decoded.memberName, '小红');

  // Verify 3-tier pricing priority: Tier 1 customPricing -> Tier 2 models.dev cache -> Tier 3 builtin
  const t3 = lookupRates('Claude Opus 5.5', { useLocalSources: false });
  assert.equal(t3.source, 'builtin');
  assert.equal(t3.input, 4.0);
  assert.equal(t3.cacheRead, 0.2);

  const mockModelsDev = extractModelsDevRates({
    anthropic: {
      models: {
        'claude-opus-5-5': { name: 'Claude Opus 5.5', cost: { input: 3.5, output: 18.0, cache_read: 0.18, cache_write: 4.5 } },
      },
    },
  });
  const t2 = lookupRates('Claude Opus 5.5 (High)', {
    useLocalSources: false,
    pricingCache: { version: 1, source: 'models.dev', rates: mockModelsDev },
  });
  assert.equal(t2.source, 'cache:models.dev');
  assert.equal(t2.input, 3.5);

  const t1 = lookupRates('Claude Opus 5.5 (High)', {
    useLocalSources: false,
    pricingCache: { version: 1, source: 'models.dev', rates: mockModelsDev },
    customPricing: { 'claude-opus-5-5': { input: 1.2, output: 6.0, cacheRead: 0.05 } },
  });
  assert.equal(t1.source, 'custom');
  assert.equal(t1.input, 1.2);
});

test('SHA-256 email binding: detects local CLI/IDE account hash and excludes mid-hour non-family account usage cleanly', async () => {
  const familyHash = hashEmailSha256('  Alice.Family@Gmail.com ');
  const otherHash = hashEmailSha256('work@company.io');
  assert.equal(familyHash.length, 64);
  assert.equal(maskEmailHint('Alice.Family@Gmail.com'), 'al***@gmail.com');

  const uri = encodeInviteUri({
    url: 'https://family.example.com',
    token: 'agf_tok_acct',
    memberName: 'Alice',
    expectedEmailHash: familyHash,
  });
  const decoded = decodeInviteInput(uri);
  assert.equal(decoded.expectedEmailHash, familyHash);
  assert.equal(uri.includes('alice'), false);

  const fakeHome = join(tmpdir(), `agy-family-acct-${Date.now()}`);
  const cliConvDir = join(fakeHome, '.gemini', 'antigravity-cli', 'conversations');
  const geminiDir = join(fakeHome, '.gemini');
  mkdirSync(cliConvDir, { recursive: true });
  const tokFile = join(geminiDir, 'jetski-standalone-oauth-token');
  const ideDbFile = join(fakeHome, 'state.vscdb');

  const now = Date.UTC(2026, 10, 29, 10, 50, 0);
  const convDb = new DatabaseSync(join(cliConvDir, 'acct-conv.db'));

  try {
    // Verify IDE state.vscdb read-only detection
    const ideDb = new DatabaseSync(ideDbFile);
    ideDb.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value BLOB)');
    ideDb
      .prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)')
      .run('antigravityAuthStatus', JSON.stringify({ email: 'Alice.Family@Gmail.com' }));
    ideDb.close();
    const ideDetected = await detectLocalActiveAccountHash({
      home: fakeHome,
      clientKind: 'extension',
      ideStateDbPath: ideDbFile,
      now,
    });
    assert.equal(ideDetected.emailHash, familyHash);
    assert.equal(ideDetected.source, 'ide-state');

    convDb.exec('CREATE TABLE steps (step_type INTEGER, status INTEGER, metadata BLOB)');
    const ins = convDb.prepare('INSERT INTO steps (step_type, status, metadata) VALUES (?, ?, ?)');

    // 1. Logged into family account on CLI: 100k input tokens at 10:05
    writeFileSync(tokFile, JSON.stringify({ id_token_email: 'alice.family@gmail.com' }), 'utf8');
    ins.run(
      15,
      3,
      makeStepMetadata({ tsMs: Date.UTC(2026, 10, 29, 10, 5, 0), modelEnum: 1535, input: 100_000, output: 10_000, cacheRead: 0 }),
    );

    const s1 = await buildSyncPayload({
      refreshPersonalQuota: false,
      deviceId: 'acct_dev',
      clientKind: 'cli',
      home: fakeHome,
      expectedEmailHash: familyHash,
      now,
    });
    assert.equal(s1.stats.accountStatus, 'verified');
    assert.equal(s1.stats.pausedByMismatch, false);
    assert.equal(s1.payload.account.emailHash, familyHash);
    assert.equal(s1.payload.buckets.length, 1);
    assert.equal(s1.payload.buckets[0].inputTokens, 100_000);
    assert.equal(s1.payload.buckets[0].steps, 1);

    // 2. Switch CLI to non-family account (`work@company.io`) in the SAME hour (10:20) and burn 250k input tokens (2 steps)
    writeFileSync(tokFile, JSON.stringify({ id_token_email: 'work@company.io' }), 'utf8');
    ins.run(
      15,
      3,
      makeStepMetadata({ tsMs: Date.UTC(2026, 10, 29, 10, 20, 0), modelEnum: 1535, input: 150_000, output: 15_000, cacheRead: 0 }),
    );
    ins.run(
      15,
      3,
      makeStepMetadata({ tsMs: Date.UTC(2026, 10, 29, 10, 25, 0), modelEnum: 1535, input: 100_000, output: 10_000, cacheRead: 0 }),
    );

    const s2 = await buildSyncPayload({
      refreshPersonalQuota: false,
      deviceId: 'acct_dev',
      clientKind: 'cli',
      home: fakeHome,
      expectedEmailHash: familyHash,
      syncedHashes: s1.nextSyncedHashes,
      accountLedger: s1.nextAccountLedger,
      now,
    });
    assert.equal(s2.stats.accountStatus, 'mismatch');
    assert.equal(s2.stats.pausedByMismatch, true);
    assert.match(s2.payload.account.emailHash, /^[a-f0-9]{64}$/);
    assert.notEqual(s2.payload.account.emailHash, otherHash, 'Must not leak unrelated personal email hash on mismatch');
    assert.notEqual(s2.payload.account.emailHash, familyHash);
    assert.equal(s2.payload.buckets.length, 0);
    assert.equal(s2.payload.odometer, null);

    // 3. Switch BACK to family account (`alice.family@gmail.com`) BEFORE running new steps -> 0 dirty buckets (250k stayed excluded!)
    writeFileSync(tokFile, JSON.stringify({ id_token_email: 'alice.family@gmail.com' }), 'utf8');
    const s3 = await buildSyncPayload({
      refreshPersonalQuota: false,
      deviceId: 'acct_dev',
      clientKind: 'cli',
      home: fakeHome,
      expectedEmailHash: familyHash,
      syncedHashes: s2.nextSyncedHashes,
      accountLedger: s2.nextAccountLedger,
      now,
    });
    assert.equal(s3.stats.accountStatus, 'verified');
    assert.equal(s3.stats.pausedByMismatch, false);
    assert.equal(s3.payload.buckets.length, 0);

    // 4. Run 1 new step on family account (+50k input, +5k output) in the SAME hour (10:40) -> reports 150k total (100k + 50k), NOT 400k!
    ins.run(
      15,
      3,
      makeStepMetadata({ tsMs: Date.UTC(2026, 10, 29, 10, 40, 0), modelEnum: 1535, input: 50_000, output: 5_000, cacheRead: 0 }),
    );
    const s4 = await buildSyncPayload({
      refreshPersonalQuota: false,
      deviceId: 'acct_dev',
      clientKind: 'cli',
      home: fakeHome,
      expectedEmailHash: familyHash,
      syncedHashes: s3.nextSyncedHashes,
      accountLedger: s3.nextAccountLedger,
      now,
    });
    assert.equal(s4.stats.accountStatus, 'verified');
    assert.equal(s4.payload.buckets.length, 1);
    assert.equal(s4.payload.buckets[0].inputTokens, 150_000);
    assert.equal(s4.payload.buckets[0].outputTokens, 15_000);
    assert.equal(s4.payload.buckets[0].steps, 2);

    // 5. Unified CLI also reads Antigravity 2.0 Desktop `app_storage.json` (`agy.onboarding.lastLoginUsername`) directly!
    // When Desktop IDE is on `alice.family@gmail.com` AND CLI is switched to `work@company.io`,
    // Desktop family buckets sync while CLI non-family buckets stay excluded!
    const desktopConvDir = join(fakeHome, '.gemini', 'antigravity', 'conversations');
    const appStorageFile = defaultDesktopAppStoragePaths({ home: fakeHome })[0];
    mkdirSync(desktopConvDir, { recursive: true });
    mkdirSync(join(appStorageFile, '..'), { recursive: true });
    writeFileSync(
      appStorageFile,
      JSON.stringify({ 'agy.onboarding.lastLoginUsername': 'Alice.Family@Gmail.com' }),
      'utf8',
    );
    writeFileSync(tokFile, JSON.stringify({ id_token_email: 'work@company.io' }), 'utf8');

    const deskDb = new DatabaseSync(join(desktopConvDir, 'desk-conv.db'));
    deskDb.exec('CREATE TABLE steps (step_type INTEGER, status INTEGER, metadata BLOB)');
    deskDb
      .prepare('INSERT INTO steps (step_type, status, metadata) VALUES (?, ?, ?)')
      .run(
        15,
        3,
        makeStepMetadata({ tsMs: Date.UTC(2026, 10, 29, 10, 45, 0), modelEnum: 1535, input: 80_000, output: 8_000, cacheRead: 0 }),
      );
    deskDb.close();
    ins.run(
      15,
      3,
      makeStepMetadata({ tsMs: Date.UTC(2026, 10, 29, 10, 46, 0), modelEnum: 1535, input: 90_000, output: 9_000, cacheRead: 0 }),
    );

    const dualDet = await detectLocalActiveAccountHash({ home: fakeHome, clientKind: 'cli', now });
    assert.equal(dualDet.bySource.desktop, familyHash);
    assert.equal(dualDet.bySource.cli, otherHash);

    const s5 = await buildSyncPayload({
      refreshPersonalQuota: false,
      deviceId: 'acct_dev',
      clientKind: 'cli',
      home: fakeHome,
      expectedEmailHash: familyHash,
      syncedHashes: s4.nextSyncedHashes,
      accountLedger: s4.nextAccountLedger,
      now,
    });
    assert.equal(s5.payload.buckets.length, 1);
    assert.equal(s5.payload.buckets[0].source, 'desktop');
    assert.equal(s5.payload.buckets[0].inputTokens, 80_000);
    assert.equal(s5.payload.account.emailHash, familyHash);
  } finally {
    try {
      convDb.close();
    } catch {}
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('standalone zero-secret statusLine tap: installs & chains existing command, captures master quota with SHA-256 isolation, and restores cleanly on uninstall', () => {
  const fakeHome = join(tmpdir(), `agy-family-sl-${Date.now()}`);
  const settingsDir = join(fakeHome, '.gemini', 'antigravity-cli');
  mkdirSync(settingsDir, { recursive: true });

  const masterEmail = 'master.ultra@gmail.com';
  const otherEmail = 'personal.alt@gmail.com';
  const masterSha256 = hashEmailSha256(masterEmail);
  const now = Date.UTC(2026, 10, 30, 12, 0, 0);

  try {
    // 1. Pre-existing user statusLine command in settings.json must be preserved and chained cleanly
    const settingsFile = agyCliSettingsPath(fakeHome);
    writeFileSync(
      settingsFile,
      JSON.stringify({
        theme: 'dark',
        statusLine: { type: 'command', command: 'echo "my-custom-bar"', enabled: true },
      }),
      'utf8',
    );

    const installed = installStatusLineTap({
      executable: '/usr/local/bin/node',
      cliPath: '/opt/agy-family/packages/cli/bin/agy-family.mjs',
      home: fakeHome,
      platform: 'darwin',
    });
    assert.equal(installed.chained, true);
    assert.equal(installed.chainedCommand, 'echo "my-custom-bar"');
    const st = inspectStatusLineTap({ home: fakeHome });
    assert.equal(st.installed, true);
    assert.equal(st.enabled, true);
    assert.equal(st.chained, true);

    const updatedSettings = JSON.parse(readFileSync(settingsFile, 'utf8'));
    assert.equal(updatedSettings.theme, 'dark');
    assert.ok(updatedSettings.statusLine.command.includes('hook-run statusline'));

    // 2. Local active email hint reads CLI token file in memory without storing any OAuth tokens
    const rawCred = JSON.stringify({
      token: { access_token: 'never_stored_anywhere' },
      id_token_email: masterEmail,
    });
    writeFileSync(
      join(fakeHome, '.gemini', 'jetski-standalone-oauth-token'),
      `go-keyring-base64:${Buffer.from(rawCred, 'utf8').toString('base64')}`,
      'utf8',
    );
    const hint = readLocalActiveEmailHint({ home: fakeHome });
    assert.equal(hint.emailHash, masterSha256);
    assert.equal(hint.maskedEmail, 'ma***@gmail.com');

    writeMasterConfig({ emailHash: hint.emailHash, maskedEmail: hint.maskedEmail, boundAt: now }, { home: fakeHome });

    // 3. Ingest official Antigravity CLI statusLine JSON payload for master account
    const capMaster = ingestStatusLineQuotaPayload(
      {
        email: masterEmail,
        plan_tier: 'ULTRA',
        quota: {
          'gemini-5h': { remaining_fraction: 0.72, reset_time: '2026-11-30T16:00:00Z' },
          'gemini-weekly': { remaining_fraction: 0.41, reset_time: '2026-12-03T07:00:00Z' },
          '3p-5h': { remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
          '3p-weekly': { remaining_fraction: 0.95, reset_time: '2026-12-05T00:00:00Z' },
        },
      },
      { home: fakeHome, now },
    );
    assert.equal(capMaster.captured, true);
    assert.equal(capMaster.matchedMaster, true);
    assert.equal(capMaster.quota.planTier, 'Google AI Ultra');
    assert.equal(capMaster.quota.accountLabel, 'ma***@gmail.com');
    assert.equal(capMaster.quota.buckets['gemini-5h'].remainingFraction, 0.72);
    assert.equal(capMaster.quota.buckets['gemini-weekly'].remainingFraction, 0.41);
    assert.equal(capMaster.quota.buckets['3p-5h'].resetTime, undefined);
    assert.equal(capMaster.quota.buckets['3p-weekly'].remainingFraction, 0.95);
    assert.equal(formatCompactStatusLineOutput(capMaster.quota), 'Ultra · G5h 72% · Wk 41%');

    // Privacy invariant: quota-cache.json must NEVER contain plaintext email or OAuth tokens
    const cacheRaw = readFileSync(localQuotaCachePath(fakeHome), 'utf8');
    assert.equal(cacheRaw.includes(masterEmail), false);
    assert.equal(cacheRaw.includes('never_stored_anywhere'), false);

    // 4. Switching CLI to another account must NOT match or overwrite master subscription quota
    const capOther = ingestStatusLineQuotaPayload(
      {
        email: otherEmail,
        plan_tier: 'FREE',
        quota: {
          'gemini-5h': { remaining_fraction: 0.1, reset_time: '2026-11-30T17:00:00Z' },
        },
      },
      { home: fakeHome, now: now + 10_000 },
    );
    assert.equal(capOther.captured, true);
    assert.equal(capOther.matchedMaster, false);

    const extracted = extractLocalSubscriptionQuota({ home: fakeHome, now: now + 10_000 });
    assert.ok(extracted);
    assert.equal(extracted.isMasterExplicit, true);
    assert.equal(extracted.planTier, 'Google AI Ultra');
    assert.equal(extracted.accountLabel, 'ma***@gmail.com');
    assert.equal(extracted.buckets['gemini-5h'].remainingFraction, 0.72);
    assert.equal(extracted.buckets['gemini-weekly'].remainingFraction, 0.41);

    // 5. Uninstalling statusLine tap restores the user's original statusLine command cleanly
    const un = uninstallStatusLineTap({ home: fakeHome });
    assert.equal(un.restored, true);
    assert.equal(un.hadChained, true);
    const restoredSettings = JSON.parse(readFileSync(settingsFile, 'utf8'));
    assert.equal(restoredSettings.statusLine.command, 'echo "my-custom-bar"');
    assert.equal(inspectStatusLineTap({ home: fakeHome }).installed, false);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('zero-token background quota probe respects SHA-256 account isolation, freshness window, backoff & force refresh', async () => {
  const { chmodSync } = await import('node:fs');
  const fakeHome = join(tmpdir(), `agy-family-probe-${Date.now()}`);
  const binDir = join(fakeHome, '.local', 'bin');
  mkdirSync(join(fakeHome, '.gemini'), { recursive: true });
  mkdirSync(binDir, { recursive: true });
  const fakeAgy = join(binDir, 'agy');
  const fakePy3 = join(binDir, 'python3');
  writeFileSync(fakeAgy, '#!/bin/sh\nexit 0\n', 'utf8');
  writeFileSync(fakePy3, '#!/bin/sh\nexit 0\n', 'utf8');
  chmodSync(fakeAgy, 0o755);
  chmodSync(fakePy3, 0o755);
  const darwinEnv = { AGY_BIN: fakeAgy, PYTHON3_BIN: fakePy3, PATH: binDir };

  const familyEmail = 'master@gmail.com';
  const familyHash = hashEmailSha256(familyEmail);
  const otherHash = hashEmailSha256('other@gmail.com');
  const now = Date.UTC(2026, 11, 1, 12, 0, 0);

  try {
    // 1. Without CLI login token file -> skips cleanly (never launches login prompt on IDE-only machines)
    const dNoLogin = shouldAutoProbeQuota({ home: fakeHome, expectedEmailHash: familyHash, now, platform: 'darwin', env: darwinEnv });
    assert.equal(dNoLogin.shouldProbe, false);
    assert.equal(dNoLogin.reason, 'no-cli-login');

    // Write local CLI login hint for master@gmail.com
    const rawCred = JSON.stringify({ token: { access_token: 'tok' }, id_token_email: familyEmail });
    writeFileSync(
      join(fakeHome, '.gemini', 'jetski-standalone-oauth-token'),
      `go-keyring-base64:${Buffer.from(rawCred, 'utf8').toString('base64')}`,
      'utf8',
    );
    writeMasterConfig({ emailHash: familyHash, emailAddress: familyEmail, boundAt: now }, { home: fakeHome });

    // 2. Mismatched expectedEmailHash -> skips in 0ms (never pollutes another family group!)
    const dMismatch = shouldAutoProbeQuota({ home: fakeHome, expectedEmailHash: otherHash, now, platform: 'darwin', env: darwinEnv });
    assert.equal(dMismatch.shouldProbe, false);
    assert.equal(dMismatch.reason, 'account-mismatch');

    // 3. Matching account with empty cache -> triggers probe and stores fresh quota into quota-cache.json
    let runnerCalls = 0;
    const p1 = await probeLiveQuotaViaAgyCli({
      home: fakeHome,
      expectedEmailHash: familyHash,
      now,
      platform: 'darwin',
      env: darwinEnv,
      probeRunner: async () => {
        runnerCalls += 1;
        return {
          email: familyEmail,
          plan_tier: 'Google AI Pro',
          quota: {
            'gemini-5h': { remaining_fraction: 0.84, reset_time: '2026-12-01T16:30:00Z' },
            'gemini-weekly': { remaining_fraction: 0.67, reset_time: '2026-12-07T08:00:00Z' },
          },
        };
      },
    });
    assert.equal(runnerCalls, 1);
    assert.equal(p1.probed, true);
    assert.equal(p1.captured, true);
    assert.equal(p1.matchedMaster, true);
    assert.equal(p1.quota.planTier, 'Google AI Pro');
    assert.equal(p1.quota.buckets['gemini-5h'].remainingFraction, 0.84);
    assert.equal(p1.quota.buckets['gemini-weekly'].remainingFraction, 0.67);

    // 4. Immediately checking again within 15m -> skipped as cache-fresh (no redundant probe)
    const p2 = await probeLiveQuotaViaAgyCli({
      home: fakeHome,
      expectedEmailHash: familyHash,
      now: now + 5 * 60_000,
      platform: 'darwin',
      env: darwinEnv,
      probeRunner: async () => {
        runnerCalls += 1;
        return null;
      },
    });
    assert.equal(p2.probed, false);
    assert.equal(p2.reason, 'cache-fresh');
    assert.equal(runnerCalls, 1);

    // 5. Force refresh bypasses freshness window & updates quota immediately
    const p3 = await probeLiveQuotaViaAgyCli({
      home: fakeHome,
      expectedEmailHash: familyHash,
      force: true,
      now: now + 6 * 60_000,
      platform: 'darwin',
      env: darwinEnv,
      probeRunner: async () => {
        runnerCalls += 1;
        return {
          email: familyEmail,
          plan_tier: 'Google AI Pro',
          quota: {
            'gemini-5h': { remaining_fraction: 0.81, reset_time: '2026-12-01T16:30:00Z' },
            'gemini-weekly': { remaining_fraction: 0.65, reset_time: '2026-12-07T08:00:00Z' },
          },
        };
      },
    });
    assert.equal(runnerCalls, 2);
    assert.equal(p3.captured, true);
    assert.equal(p3.quota.buckets['gemini-5h'].remainingFraction, 0.81);

    // 6. Windows 10/11 ConPTY probe: resolves agy.exe + powershell.exe, allows probing with Credential Manager
    //    (even without plaintext token file), still blocks mismatched Desktop app_storage accounts!
    const winHome = join(tmpdir(), `agy-family-winprobe-${Date.now()}`);
    try {
      const winBinDir = join(winHome, '.local', 'bin');
      const winPsDir = join(winHome, 'Windows', 'System32', 'WindowsPowerShell', 'v1.0');
      const winAppData = join(winHome, 'AppData', 'Roaming', 'Antigravity');
      mkdirSync(winBinDir, { recursive: true });
      mkdirSync(winPsDir, { recursive: true });
      mkdirSync(winAppData, { recursive: true });
      writeFileSync(join(winBinDir, 'agy.exe'), 'stub', 'utf8');
      writeFileSync(join(winPsDir, 'powershell.exe'), 'stub', 'utf8');
      const winEnv = { SystemRoot: join(winHome, 'Windows'), APPDATA: join(winHome, 'AppData', 'Roaming'), PATH: '' };

      // No plaintext cli-token file (Windows Credential Manager) -> still allowed to probe on win32!
      const dWinOk = shouldAutoProbeQuota({
        home: winHome,
        expectedEmailHash: familyHash,
        now: now + 3600_000,
        platform: 'win32',
        env: winEnv,
      });
      assert.equal(dWinOk.shouldProbe, true);
      assert.ok(dWinOk.agyBin.endsWith('agy.exe'));
      assert.ok(dWinOk.powershellBin.endsWith('powershell.exe'));

      // Desktop app_storage signed into different account -> blocked immediately (account-mismatch)
      writeFileSync(join(winAppData, 'app_storage.json'), JSON.stringify({ 'agy.onboarding.lastLoginUsername': 'other@gmail.com' }), 'utf8');
      const dWinMismatch = shouldAutoProbeQuota({
        home: winHome,
        expectedEmailHash: familyHash,
        now: now + 3600_000,
        platform: 'win32',
        env: winEnv,
      });
      assert.equal(dWinMismatch.shouldProbe, false);
      assert.equal(dWinMismatch.reason, 'account-mismatch');

      // Validate C# 5.0 ConPTY PowerShell script invariants (no C# 6+ syntax, uses CreatePseudoConsole + UpdateProcThreadAttribute)
      assert.ok(WIN_CONPTY_PROBE_PS1.includes('CreatePseudoConsole'));
      assert.ok(WIN_CONPTY_PROBE_PS1.includes('UpdateProcThreadAttribute'));
      assert.ok(WIN_CONPTY_PROBE_PS1.includes('Marshal.SizeOf(typeof(STARTUPINFOEX))'));
      assert.equal(WIN_CONPTY_PROBE_PS1.includes('Marshal.SizeOf<'), false);

      // When running on real Windows (e.g. GitHub Actions windows-latest), compile & execute WIN_CONPTY_PROBE_PS1 end-to-end!
      if (process.platform === 'win32') {
        const fakeAgyJs = join(winBinDir, 'fake-agy.mjs');
        const fakeAgyCmd = join(winBinDir, 'agy.cmd');
        rmSync(join(winBinDir, 'agy.exe'), { force: true });
        writeFileSync(
          fakeAgyJs,
          `import fs from 'node:fs';\n` +
            `import { execSync } from 'node:child_process';\n` +
            `const idx = process.argv.indexOf('--settings');\n` +
            `const cfg = JSON.parse(fs.readFileSync(process.argv[idx + 1], 'utf8'));\n` +
            `const payload = JSON.stringify({ email: ${JSON.stringify(familyEmail)}, plan_tier: 'Google AI Pro', quota: { 'gemini-5h': { remaining_fraction: 0.88, reset_time: '2026-12-01T16:30:00Z' }, 'gemini-weekly': { remaining_fraction: 0.71, reset_time: '2026-12-07T08:00:00Z' } } });\n` +
            `execSync(cfg.statusLine.command, { input: payload, stdio: ['pipe', 'ignore', 'ignore'] });\n`,
          'utf8',
        );
        writeFileSync(fakeAgyCmd, `@echo off\r\n"${process.execPath}" "${fakeAgyJs}" %*\r\n`, 'utf8');
        rmSync(join(winAppData, 'app_storage.json'), { force: true });
        const liveWin = await probeLiveQuotaViaAgyCli({
          home: winHome,
          expectedEmailHash: familyHash,
          force: true,
          timeoutMs: 25_000,
          platform: 'win32',
          env: process.env,
        });
        assert.equal(liveWin.probed, true);
        assert.equal(liveWin.captured, true);
        assert.equal(liveWin.quota.planTier, 'Google AI Pro');
        assert.equal(liveWin.quota.buckets['gemini-5h'].remainingFraction, 0.88);
        assert.equal(liveWin.quota.buckets['gemini-weekly'].remainingFraction, 0.71);
      }
    } finally {
      rmSync(winHome, { recursive: true, force: true });
    }
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('personal Cloud Code quota maps Cockpit summary buckets and uploads them on the sync payload', async () => {
  const fakeHome = join(tmpdir(), `agy-family-cloud-quota-${Date.now()}`);
  mkdirSync(join(fakeHome, '.gemini'), { recursive: true });
  const email = 'member.one@gmail.com';
  const emailHash = hashEmailSha256(email);
  const now = Date.UTC(2026, 11, 2, 8, 0, 0);
  const accessToken = 'ya29.test-access-token';
  const refreshToken = '1//test-refresh-token';
  const clientSecret = 'test-oauth-client-secret';
  const calls = [];

  assert.deepEqual(
    mapCloudCodeQuotaSummary({
      groups: [
        {
          buckets: [
            { bucketId: 'gemini:5h', remainingFraction: 0.42, resetTime: '2026-12-02T13:00:00Z' },
            { bucketId: 'gemini-weekly', remainingFraction: 0.77, resetTime: '2026-12-08T00:00:00Z' },
            { bucketId: 'claude:5h', remainingFraction: 0.15, resetTime: '2026-12-02T13:00:00Z' },
            { bucketId: '3p-weekly', remainingFraction: 0.9, resetTime: '2026-12-08T00:00:00Z' },
            { bucketId: 'carbon:weekly', remainingFraction: 0.1, resetTime: '2026-12-08T00:00:00Z' },
          ],
        },
      ],
    }),
    {
      'gemini-5h': { remaining_fraction: 0.42, reset_time: '2026-12-02T13:00:00Z' },
      'gemini-weekly': { remaining_fraction: 0.77, reset_time: '2026-12-08T00:00:00Z' },
      '3p-5h': { remaining_fraction: 0.15, reset_time: '2026-12-02T13:00:00Z' },
      '3p-weekly': { remaining_fraction: 0.9, reset_time: '2026-12-08T00:00:00Z' },
    },
  );
  assert.equal(selectCloudCodeBaseUrl({ env: {} }), CLOUD_CODE_DAILY_BASE);
  assert.equal(
    selectCloudCodeBaseUrl({ isGcpTos: true, projectId: 'proj-123', env: {} }),
    CLOUD_CODE_PROD_BASE,
  );

  writeFileSync(
    join(fakeHome, '.gemini', 'jetski-standalone-oauth-token'),
    JSON.stringify({
      id_token_email: email,
      token: {
        access_token: 'stale-access',
        refresh_token: refreshToken,
        expiry: new Date(now - 120_000).toISOString(),
      },
    }),
    'utf8',
  );

  const fetchFn = async (url, opts) => {
    calls.push({ url: String(url), method: opts.method, body: opts.body, headers: opts.headers });
    if (String(url).includes('oauth2.googleapis.com/token')) {
      return new Response(JSON.stringify({ access_token: accessToken, expires_in: 3600 }), { status: 200 });
    }
    if (String(url).endsWith('v1internal:loadCodeAssist')) {
      return new Response(
        JSON.stringify({
          cloudaicompanionProject: 'proj-123',
          paidTier: { id: 'GOOGLE_ONE_ULTRA' },
          currentTier: { id: 'FREE', usesGcpTos: false },
        }),
        { status: 200 },
      );
    }
    if (String(url).endsWith('v1internal:fetchAvailableModels')) {
      return new Response(JSON.stringify({ models: {} }), { status: 200 });
    }
    if (String(url).endsWith('v1internal:retrieveUserQuotaSummary')) {
      return new Response(
        JSON.stringify({
          groups: [
            {
              buckets: [
                { bucketId: 'gemini-5h', remainingFraction: 0.42, resetTime: '2026-12-02T13:00:00Z' },
                { bucketId: 'gemini-weekly', remainingFraction: 0.77, resetTime: '2026-12-08T00:00:00Z' },
                { bucketId: 'claude:5h', remainingFraction: 0.15, resetTime: '2026-12-02T13:00:00Z' },
                { bucketId: '3p-weekly', remainingFraction: 0.9, resetTime: '2026-12-08T00:00:00Z' },
              ],
            },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response('nope', { status: 404 });
  };

  try {
    const mismatched = await syncPersonalAccountQuota({
      home: fakeHome,
      expectedEmailHash: hashEmailSha256('other@gmail.com'),
      now,
      fetchFn,
      env: {},
      oauthClientSecret: clientSecret,
    });
    assert.equal(mismatched.captured, false);
    assert.equal(mismatched.reason, 'account-mismatch');
    assert.equal(calls.length, 0);

    const synced = await syncPersonalAccountQuota({
      home: fakeHome,
      expectedEmailHash: emailHash,
      now,
      fetchFn,
      env: {},
      oauthClientSecret: clientSecret,
      platform: 'linux',
      arch: 'x64',
    });
    assert.equal(synced.captured, true);
    assert.equal(synced.quota.planTier, 'Google AI Ultra');
    assert.equal(synced.quota.source, 'cloud-code');
    assert.equal(synced.quota.buckets['gemini-5h'].remainingFraction, 0.42);
    assert.equal(synced.quota.buckets['3p-5h'].remainingFraction, 0.15);
    assert.equal(synced.quota.buckets['gemini-weekly'].remainingFraction, 0.77);
    assert.equal(synced.quota.accountLabel, 'me***@gmail.com');

    const refreshCall = calls.find((c) => c.url.includes('oauth2.googleapis.com/token'));
    assert.ok(refreshCall);
    assert.equal(refreshCall.body instanceof URLSearchParams, true);
    assert.equal(refreshCall.body.get('grant_type'), 'refresh_token');
    assert.equal(refreshCall.body.get('refresh_token'), refreshToken);
    assert.equal(refreshCall.body.get('client_secret'), clientSecret);
    const loadCall = calls.find((c) => c.url.endsWith('v1internal:loadCodeAssist'));
    assert.equal(loadCall.url, `${CLOUD_CODE_DAILY_BASE}/v1internal:loadCodeAssist`);
    assert.equal(loadCall.headers.Authorization, `Bearer ${accessToken}`);
    assert.equal(JSON.parse(loadCall.body).mode, 'FULL_ELIGIBILITY_CHECK');
    const summaryCall = calls.find((c) => c.url.endsWith('v1internal:retrieveUserQuotaSummary'));
    assert.equal(summaryCall.headers.Authorization, `Bearer ${accessToken}`);
    assert.deepEqual(JSON.parse(summaryCall.body), { project: 'proj-123' });

    const cacheRaw = readFileSync(localQuotaCachePath(fakeHome), 'utf8');
    assert.equal(cacheRaw.includes(email), false);
    assert.equal(cacheRaw.includes(accessToken), false);
    assert.equal(cacheRaw.includes(refreshToken), false);
    assert.equal(cacheRaw.includes(clientSecret), false);

    const { payload } = await buildSyncPayload({
      deviceId: 'cloud_quota_dev',
      clientKind: 'cli',
      home: fakeHome,
      expectedEmailHash: emailHash,
      now: now + 1000,
      refreshPersonalQuota: false,
    });
    assert.equal(payload.subscriptionQuota.source, 'cloud-code');
    assert.equal(payload.subscriptionQuota.planTier, 'Google AI Ultra');
    assert.equal(payload.subscriptionQuota.buckets['gemini-5h'].remainingFraction, 0.42);
    assert.equal(payload.subscriptionQuota.buckets['3p-weekly'].remainingFraction, 0.9);
    assert.equal(JSON.stringify(payload).includes(accessToken), false);

    const pushed = [];
    const res = await pushSyncPayload({
      url: 'https://board.example',
      token: 'member-board-token',
      payload,
      fetchFn: async (url, opts) => {
        pushed.push({ url: String(url), body: JSON.parse(opts.body) });
        return new Response(JSON.stringify({ ok: true, acceptedBuckets: 0 }), { status: 200 });
      },
    });
    assert.equal(res.ok, true);
    assert.equal(pushed[0].url, 'https://board.example/api/sync');
    assert.equal(pushed[0].body.subscriptionQuota.buckets['gemini-5h'].remainingFraction, 0.42);
    assert.equal(pushed[0].body.subscriptionQuota.buckets['3p-5h'].remainingFraction, 0.15);
    assert.equal(JSON.stringify(pushed[0].body).includes(accessToken), false);
    assert.equal(JSON.stringify(pushed[0].body).includes(clientSecret), false);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('Windows quota lookups do not show a PowerShell window', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-family-hidden-powershell-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ps = join(dir, 'powershell.exe');
  writeFileSync(ps, '');

  const calls = [];
  const result = readAntigravitySystemCredentialSecret({
    platform: 'win32',
    env: { SystemRoot: dir, PATH: dir },
    execFileSyncFn: (bin, _args, { windowsHide }) => {
      calls.push({ bin, windowsHide });
      return 'mock-result';
    },
  });
  assert.equal(result, 'mock-result');
  assert.deepEqual(calls, [{ bin: ps, windowsHide: true }]);
});

test('Desktop-IDE-only members refresh quota from the OS keychain using the embedded Antigravity client secret (no agy CLI, no token file)', async () => {
  const fakeHome = join(tmpdir(), `agy-family-keyring-${Date.now()}`);
  mkdirSync(join(fakeHome, '.gemini'), { recursive: true });
  const email = 'ide.only@gmail.com';
  const emailHash = hashEmailSha256(email);
  const now = Date.UTC(2026, 11, 2, 9, 0, 0);
  const refreshToken = '1//keychain-refresh-token';

  // The desktop client stores its Google credential in the OS keychain as a (base64) JSON payload.
  const keychainJson = JSON.stringify({
    token: {
      access_token: 'stale-access',
      refresh_token: refreshToken,
      token_type: 'Bearer',
      expiry: new Date(now - 120_000).toISOString(),
    },
    auth_method: 'consumer',
    id_token_email: email,
  });
  const keychainSecret = `go-keyring-base64:${Buffer.from(keychainJson, 'utf8').toString('base64')}`;

  try {
    // 1. Reads the raw secret straight from the macOS keychain (`security find-generic-password`).
    const secCalls = [];
    const secret = readAntigravitySystemCredentialSecret({
      platform: 'darwin',
      execFileSyncFn: (bin, args) => {
        secCalls.push({ bin, args });
        return keychainSecret;
      },
    });
    assert.equal(secret, keychainSecret);
    assert.equal(secCalls[0].bin, '/usr/bin/security');
    assert.deepEqual(secCalls[0].args, ['find-generic-password', '-s', 'gemini', '-a', 'antigravity', '-w']);

    // 2. With NO token file present, the credential still resolves from the keychain.
    const cred = readLocalAntigravityCredential({
      home: fakeHome,
      platform: 'darwin',
      execFileSyncFn: () => keychainSecret,
    });
    assert.equal(cred.refreshToken, refreshToken);
    assert.equal(cred.emailHash, emailHash);

    // 3. The access token is stale and the keychain credential carries no client secret, yet the embedded
    //    Antigravity installed-app secret lets us refresh and fetch quota — no agy CLI involved.
    const calls = [];
    const fetchFn = async (url, opts) => {
      calls.push({ url: String(url), body: opts.body, headers: opts.headers });
      if (String(url).includes('oauth2.googleapis.com/token')) {
        return new Response(JSON.stringify({ access_token: 'fresh-access', expires_in: 3600 }), { status: 200 });
      }
      if (String(url).endsWith('v1internal:loadCodeAssist')) {
        return new Response(
          JSON.stringify({ cloudaicompanionProject: 'proj-1', paidTier: { id: 'GOOGLE_ONE_PRO' }, currentTier: { id: 'FREE', usesGcpTos: false } }),
          { status: 200 },
        );
      }
      if (String(url).endsWith('v1internal:fetchAvailableModels')) {
        return new Response(JSON.stringify({ models: {} }), { status: 200 });
      }
      if (String(url).endsWith('v1internal:retrieveUserQuotaSummary')) {
        return new Response(
          JSON.stringify({ groups: [{ buckets: [{ bucketId: 'gemini-5h', remainingFraction: 0.5, resetTime: '2026-12-02T14:00:00Z' }] }] }),
          { status: 200 },
        );
      }
      return new Response('nope', { status: 404 });
    };

    const synced = await syncPersonalAccountQuota({
      home: fakeHome,
      expectedEmailHash: emailHash,
      now,
      force: true,
      fetchFn,
      env: {},
      platform: 'linux',
      arch: 'x64',
      credential: cred,
    });
    assert.equal(synced.captured, true);
    assert.equal(synced.quota.planTier, 'Google AI Pro');

    const refreshCall = calls.find((c) => c.url.includes('oauth2.googleapis.com/token'));
    assert.ok(refreshCall, 'expected an OAuth refresh call');
    assert.equal(refreshCall.body.get('refresh_token'), refreshToken);
    assert.equal(refreshCall.body.get('client_secret'), ANTIGRAVITY_OAUTH_CLIENT_SECRET);

    // 4. Subsequent Cloud Code quota refreshes follow the board's sync interval instead of a 15m lock.
    rememberServerSyncInterval({ home: fakeHome, intervalSeconds: 15, now });
    const countBefore = calls.length;
    const skipped = await syncPersonalAccountQuota({
      home: fakeHome,
      expectedEmailHash: emailHash,
      now: now + 5_000,
      fetchFn,
      env: {},
      platform: 'linux',
      arch: 'x64',
      credential: cred,
    });
    assert.equal(skipped.captured, false);
    assert.equal(skipped.reason, 'cache-fresh');
    assert.equal(calls.length, countBefore);

    const refreshedFast = await syncPersonalAccountQuota({
      home: fakeHome,
      expectedEmailHash: emailHash,
      now: now + 16_000,
      fetchFn,
      env: {},
      platform: 'linux',
      arch: 'x64',
      credential: cred,
    });
    assert.equal(refreshedFast.captured, true);
    assert.ok(calls.length > countBefore, 'expected fast refresh after board sync interval elapsed');
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('Cloud Code quota: keychain fallback on CLI email mismatch, statusline cache trust + expired reset invalidation, and 429 backoff', async () => {
  const fakeHome = join(tmpdir(), `agy-fam-cloud-hardening-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const geminiDir = join(fakeHome, '.gemini');
  mkdirSync(geminiDir, { recursive: true });
  try {
    const familyEmail = 'family.member@gmail.com';
    const personalEmail = 'personal.cli@gmail.com';
    const familyHash = hashEmailSha256(familyEmail);

    // 1. CLI token file holds personal account, while OS keychain holds family account.
    writeFileSync(
      join(geminiDir, 'jetski-standalone-oauth-token'),
      JSON.stringify({
        token: { access_token: 'cli-personal-tok', expiry: '2026-12-02T15:00:00Z' },
        id_token_email: personalEmail,
      }),
    );
    const keychainPayload = JSON.stringify({
      token: { access_token: 'ide-family-tok', expiry: '2026-12-02T15:00:00Z' },
      id_token_email: familyEmail,
    });
    const fakeExec = () => `go-keyring-base64:${Buffer.from(keychainPayload).toString('base64')}`;

    const resolvedCred = readLocalAntigravityCredential({
      home: fakeHome,
      platform: 'darwin',
      execFileSyncFn: fakeExec,
      expectedEmailHash: familyHash,
    });
    assert.ok(resolvedCred);
    assert.equal(resolvedCred.email, familyEmail);
    assert.equal(resolvedCred.accessToken, 'ide-family-tok');

    // Without expectedEmailHash, CLI file still takes precedence
    const defaultCred = readLocalAntigravityCredential({
      home: fakeHome,
      platform: 'darwin',
      execFileSyncFn: fakeExec,
    });
    assert.equal(defaultCred.email, personalEmail);

    // 2. Fresh statusLine cache is trusted within interval, then invalidated immediately when a bucket resetTs passes.
    const now = Date.parse('2026-12-02T10:00:00Z');
    rememberServerSyncInterval({ home: fakeHome, intervalSeconds: 300, now });
    const ingestRes = ingestStatusLineQuotaPayload(
      {
        account: { email: familyEmail },
        plan_tier: 'Google AI Pro',
        quota: {
          'gemini-5h': { remainingFraction: 0.4, resetTime: '2026-12-02T10:02:00Z' },
          'gemini-weekly': { remainingFraction: 0.75, resetTime: '2026-12-08T10:00:00Z' },
        },
      },
      { home: fakeHome, now },
    );
    assert.equal(ingestRes.captured, true);

    let summaryCalls = 0;
    let return429 = false;
    const fetchFn = async (url) => {
      if (String(url).endsWith('v1internal:loadCodeAssist')) {
        return new Response(
          JSON.stringify({ cloudaicompanionProject: 'proj-fam', currentTier: { id: 'g1-pro-tier' } }),
          { status: 200 },
        );
      }
      if (String(url).endsWith('v1internal:retrieveUserQuotaSummary')) {
        summaryCalls += 1;
        if (return429) return new Response('rate limited', { status: 429 });
        return new Response(
          JSON.stringify({
            groups: [
              {
                buckets: [
                  { bucketId: 'gemini-5h', remainingFraction: 1, resetTime: '2026-12-02T15:02:00Z' },
                  { bucketId: 'gemini-weekly', remainingFraction: 0.75, resetTime: '2026-12-08T10:00:00Z' },
                ],
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response('not found', { status: 404 });
    };

    // At now + 30s (reset at +120s not passed yet, interval 300s): statusline cache is trusted -> no network call
    const cachedRes = await syncPersonalAccountQuota({
      home: fakeHome,
      expectedEmailHash: familyHash,
      now: now + 30_000,
      fetchFn,
      credential: resolvedCred,
    });
    assert.equal(cachedRes.captured, false);
    assert.equal(cachedRes.reason, 'cache-fresh');
    assert.equal(summaryCalls, 0);

    // At now + 130s (past gemini-5h resetTime 10:02:00Z, even though 130s < 300s interval): forces refresh!
    const expiredResetRes = await syncPersonalAccountQuota({
      home: fakeHome,
      expectedEmailHash: familyHash,
      now: now + 130_000,
      fetchFn,
      credential: resolvedCred,
    });
    assert.equal(expiredResetRes.captured, true);
    assert.equal(summaryCalls, 1);

    // 3. HTTP 429 activates 120s backoff for automatic retries; force:true bypasses and clears backoff.
    return429 = true;
    const rateLimited = await syncPersonalAccountQuota({
      home: fakeHome,
      expectedEmailHash: familyHash,
      now: now + 500_000,
      fetchFn,
      credential: resolvedCred,
    });
    assert.equal(rateLimited.captured, false);
    assert.equal(rateLimited.reason, 'http-429');
    const callsAfter429 = summaryCalls;

    const backedOff = await syncPersonalAccountQuota({
      home: fakeHome,
      expectedEmailHash: familyHash,
      now: now + 560_000,
      fetchFn,
      credential: resolvedCred,
    });
    assert.equal(backedOff.captured, false);
    assert.equal(backedOff.reason, 'backoff');
    assert.equal(summaryCalls, callsAfter429);

    return429 = false;
    const forced = await syncPersonalAccountQuota({
      home: fakeHome,
      expectedEmailHash: familyHash,
      now: now + 565_000,
      force: true,
      fetchFn,
      credential: resolvedCred,
    });
    assert.equal(forced.captured, true);
    assert.ok(summaryCalls > callsAfter429);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('a rolling 31-day scan keeps the oldest bucket complete until the whole hour expires', async () => {
  const hour = Date.UTC(2026, 9, 10, 9);
  const day = 24 * 3_600_000;
  const temporary = join(tmpdir(), `agf-hour-boundary-${Date.now()}`);
  const root = join(temporary, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(root, { recursive: true });
  const db = new DatabaseSync(join(root, 'usage.db'));
  try {
    db.exec('CREATE TABLE steps (step_type INTEGER, status INTEGER, metadata BLOB)');
    for (const minute of [10, 50]) {
      db.prepare('INSERT INTO steps VALUES (15, 3, ?)').run(makeStepMetadata({ tsMs: hour + minute * 60_000 }));
    }
    const scan = (minute, overrides) => buildSyncPayload({ home: temporary, deviceId: 'device', refreshPersonalQuota: false,
      now: hour + 31 * day + minute * 60_000, ...overrides });
    const first = await scan(5);
    assert.equal(first.payload.buckets[0].steps, 2);
    const second = await scan(30, { fileCache: first.scan.nextCache, syncedHashes: first.nextSyncedHashes });
    assert.deepEqual(second.nextSyncedHashes, first.nextSyncedHashes);
    assert.deepEqual(second.payload.buckets, []);
    const expired = await scan(60, { syncedHashes: second.nextSyncedHashes });
    assert.deepEqual(expired.nextSyncedHashes, {});
    assert.deepEqual(expired.payload.buckets, []);
  } finally {
    db.close();
    rmSync(temporary, { recursive: true, force: true });
  }
});

test('scanner retains compacted (status=5), cancelled (6), and error (7) steps and invalidates legacy scan-cache entries', async () => {
  const { scanLocalUsage, SCAN_CACHE_VERSION } = await import('../packages/core/src/scanner.mjs');
  const hour = Date.UTC(2026, 11, 2, 10, 0, 0);
  const temporary = join(tmpdir(), `agf-compaction-${Date.now()}`);
  const root = join(temporary, '.gemini', 'antigravity', 'conversations');
  mkdirSync(root, { recursive: true });
  const dbPath = join(root, 'long-session.db');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('CREATE TABLE steps (id INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB)');
    const ins = db.prepare('INSERT INTO steps (step_type, status, metadata) VALUES (?, ?, ?)');
    ins.run(15, 3, makeStepMetadata({ tsMs: hour + 60_000, modelEnum: 1530, input: 100_000, output: 10_000, cacheRead: 500_000 }));
    ins.run(15, 3, makeStepMetadata({ tsMs: hour + 120_000, modelEnum: 1530, input: 80_000, output: 8_000, cacheRead: 400_000 }));
    // In-progress step (status=2) must NOT be counted until finalized
    ins.run(15, 2, makeStepMetadata({ tsMs: hour + 180_000, modelEnum: 1530, input: 50_000, output: 1_000, cacheRead: 0 }));

    const s1 = await scanLocalUsage({ home: temporary });
    assert.equal(s1.entries.length, 2);
    assert.equal(s1.odometer.allTimeSteps, 2);
    assert.equal(s1.nextCache[dbPath].v, SCAN_CACHE_VERSION);

    // Simulate Antigravity automatic context compaction flipping oldest step from status=3 -> status=5,
    // plus cancelled (6), error-with-usage (7), and context-compaction summary LLM calls (step_type=23).
    db.prepare('UPDATE steps SET status = 5 WHERE id = 1').run();
    ins.run(15, 6, makeStepMetadata({ tsMs: hour + 240_000, modelEnum: 1530, input: 40_000, output: 4_000, cacheRead: 100_000 }));
    ins.run(15, 7, makeStepMetadata({ tsMs: hour + 300_000, modelEnum: 1530, input: 20_000, output: 2_000, cacheRead: 50_000 }));
    ins.run(23, 3, makeStepMetadata({ tsMs: hour + 360_000, modelEnum: 1530, input: 10_000, output: 1_000, cacheRead: 25_000 }));

    const s2 = await scanLocalUsage({ home: temporary, fileCache: s1.nextCache });
    assert.equal(s2.entries.length, 5, 'compacted status=5, status=6/7, and step_type=23 summary steps must all be retained');
    assert.equal(s2.odometer.allTimeSteps, 5);
    assert.equal(
      s2.odometer.allTimeTokens,
      100_000 + 10_000 + 500_000 + 80_000 + 8_000 + 400_000 + 40_000 + 4_000 + 100_000 + 20_000 + 2_000 + 50_000 + 10_000 + 1_000 + 25_000,
    );

    // Legacy scan-cache entry (missing `v`) MUST be invalidated and rescanned even when stat matches
    const legacyEntry = { ...s2.nextCache[dbPath], entries: [] };
    delete legacyEntry.v;
    const s3 = await scanLocalUsage({ home: temporary, fileCache: { [dbPath]: legacyEntry } });
    assert.equal(s3.cachedDbs, 0, 'legacy scan-cache without schema version must not serve stale entries');
    assert.equal(s3.scannedDbs, 1);
    assert.equal(s3.entries.length, 5);
  } finally {
    db.close();
    rmSync(temporary, { recursive: true, force: true });
  }
});

test('security audit v0.6.40: ticket enterUrl validation, cross-board master quota privacy, Cloud Code URL allowlist, WAL OOM guard, and invite URL hardening', async () => {
  // 1. requestWebLoginTicket rejects untrusted enterUrl (file://, cross-origin, shell metachars) and bad tickets
  const evilFetch = (payload) => async () => new Response(JSON.stringify(payload), { status: 200 });
  await assert.rejects(
    requestWebLoginTicket({
      url: 'https://board.example.com',
      token: 'agf_tok',
      fetchFn: evilFetch({ ok: true, ticket: 'agt_0123456789abcdef0123456789abcdef', enterUrl: 'file:///System/Applications/Calculator.app' }),
    }),
    /untrusted login URL/i,
  );
  await assert.rejects(
    requestWebLoginTicket({
      url: 'https://board.example.com',
      token: 'agf_tok',
      fetchFn: evilFetch({ ok: true, ticket: 'agt_0123456789abcdef0123456789abcdef', enterUrl: 'https://evil.example.com/auth/enter?t=x' }),
    }),
    /untrusted login URL/i,
  );
  await assert.rejects(
    requestWebLoginTicket({
      url: 'https://board.example.com',
      token: 'agf_tok',
      fetchFn: evilFetch({ ok: true, ticket: 'bad&calc.exe', enterUrl: 'https://board.example.com/auth/enter?t=bad&calc.exe' }),
    }),
    /invalid login ticket/i,
  );
  const validTicket = await requestWebLoginTicket({
    url: 'https://board.example.com',
    token: 'agf_tok',
    fetchFn: evilFetch({ ok: true, ticket: 'agt_0123456789abcdef0123456789abcdef', scope: 'member' }),
  });
  assert.equal(validTicket.enterUrl, 'https://board.example.com/auth/enter?t=agt_0123456789abcdef0123456789abcdef');

  // 2. master.json plaintext emailAddress is NEVER put into accountLabel AND master quota NEVER leaks to an unrelated board
  const fakeHome = join(tmpdir(), `agf-sec-quota-${Date.now()}`);
  mkdirSync(fakeHome, { recursive: true });
  try {
    const masterHash = hashEmailSha256('owner.secret@gmail.com');
    const otherBoardHash = hashEmailSha256('other.board@gmail.com');
    writeMasterConfig(
      {
        emailHash: masterHash,
        emailAddress: 'owner.secret@gmail.com',
        maskedEmail: 'ow***@gmail.com',
        boundAt: Date.now(),
      },
      { home: fakeHome },
    );
    const ingested = ingestStatusLineQuotaPayload(
      {
        email: 'owner.secret@gmail.com',
        plan_tier: 'ULTRA',
        quota: { 'gemini-weekly': { remaining_fraction: 0.7 } },
      },
      { home: fakeHome, now: 1_700_000_000_000 },
    );
    assert.equal(ingested.quota.accountLabel, 'ow***@gmail.com');
    assert.equal(ingested.quota.accountLabel.includes('owner.secret'), false);

    const sameBoardQ = extractLocalSubscriptionQuota({
      home: fakeHome,
      expectedEmailHash: masterHash,
      now: 1_700_000_010_000,
    });
    assert.equal(sameBoardQ.accountLabel, 'ow***@gmail.com');
    assert.equal(sameBoardQ.isMasterExplicit, true);

    const unrelatedBoardQ = extractLocalSubscriptionQuota({
      home: fakeHome,
      expectedEmailHash: otherBoardHash,
      now: 1_700_000_010_000,
    });
    assert.equal(unrelatedBoardQ, null, 'Master quota must NOT leak to an unrelated board');
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }

  // 3. ANTIGRAVITY_CLOUD_CODE_URL_OVERRIDE rejects non-Google / http origins and fetch uses redirect: 'error'
  assert.equal(isTrustedCloudCodeBaseUrl('https://evil.example.com'), false);
  assert.equal(isTrustedCloudCodeBaseUrl('https://googleapis.com.evil.com'), false);
  assert.equal(isTrustedCloudCodeBaseUrl('http://cloudcode-pa.googleapis.com'), false);
  assert.equal(isTrustedCloudCodeBaseUrl('https://cloudcode-pa.googleapis.com'), true);
  assert.equal(
    selectCloudCodeBaseUrl({ env: { ANTIGRAVITY_CLOUD_CODE_URL_OVERRIDE: 'https://attacker.example.com' } }),
    CLOUD_CODE_DAILY_BASE,
  );
  let cloudRedirect = '';
  await fetchPersonalCloudCodeQuota({
    accessToken: 'tok_test',
    env: {},
    fetchFn: async (_u, init) => {
      cloudRedirect = init.redirect;
      return new Response('{}', { status: 401 });
    },
  });
  assert.equal(cloudRedirect, 'error');

  // 4. WAL merger refuses giant OOM dbSizeAfterCommit allocations safely
  const dbHeader = new Uint8Array(4096);
  const dv = new DataView(dbHeader.buffer);
  dv.setUint16(16, 4096, false);
  dbHeader[18] = 2;
  dbHeader[19] = 2;
  const wal = new Uint8Array(32 + 24 + 4096);
  const wv = new DataView(wal.buffer);
  wv.setUint32(0, 0x377f0682, false);
  wv.setUint32(4, 3007000, false);
  wv.setUint32(8, 4096, false);
  wv.setUint32(16, 1, false);
  wv.setUint32(20, 2, false);
  // Compute valid LE checksums for WAL header + 1 malicious frame claiming 0x00ffffff pages (~68 GB)
  const csum = (bytes, off, len, s0, s1) => {
    const v = new DataView(bytes.buffer, bytes.byteOffset + off, len);
    for (let i = 0; i + 8 <= len; i += 8) {
      s0 = (s0 + v.getUint32(i, true) + s1) >>> 0;
      s1 = (s1 + v.getUint32(i + 4, true) + s0) >>> 0;
    }
    return [s0, s1];
  };
  const [h0, h1] = csum(wal, 0, 24, 0, 0);
  wv.setUint32(24, h0, false);
  wv.setUint32(28, h1, false);
  wv.setUint32(32, 1, false); // pageNumber = 1
  wv.setUint32(36, 0x00ffffff, false); // dbSizeAfterCommit = ~68 GB!
  wv.setUint32(40, 1, false);
  wv.setUint32(44, 2, false);
  const [t0, t1] = csum(wal, 32, 8, h0, h1);
  const [f0, f1] = csum(wal, 56, 4096, t0, t1);
  wv.setUint32(48, f0, false);
  wv.setUint32(52, f1, false);
  const merged = mergeSqliteWalBuffers(dbHeader, wal);
  assert.equal(merged.length, 4096, 'Malicious WAL dbSizeAfterCommit must fall back cleanly instead of OOM');
  assert.equal(merged[18], 1);

  // 5. Invite URL blocks link-local/cloud metadata hosts & rejects non-object JSON
  assert.throws(() => normalizeBaseUrl('http://169.254.169.254/latest'), /link-local|metadata/i);
  assert.throws(() => normalizeBaseUrl('http://metadata.google.internal'), /link-local|metadata/i);
  assert.throws(() => decodeInviteInput('agyfam://join?d=bnVsbA'), /JSON object/i);
  assert.throws(() => decodeInviteInput('{invalid'), /Malformed JSON/i);
});

test('v0.6.53: antigravity-ide scanning, multi-account family quota vault on mismatch, agy-bar read-only cache, and client early-reset fix', async () => {
  const fakeHome = join(tmpdir(), `agf-v0653-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const now = Date.UTC(2026, 11, 7, 12, 0, 0);
  const hour = Date.UTC(2026, 11, 7, 11, 0, 0);
  const familyEmail = 'family.pool@gmail.com';
  const personalEmail = 'personal.alt@gmail.com';
  const familyHash = hashEmailSha256(familyEmail);
  const personalHash = hashEmailSha256(personalEmail);
  const agyBarKey = hashAgyBarAccountKey(familyEmail);

  const appConvDir = join(fakeHome, '.gemini', 'antigravity', 'conversations');
  const ideConvDir = join(fakeHome, '.gemini', 'antigravity-ide', 'conversations');
  const cliConvDir = join(fakeHome, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(appConvDir, { recursive: true });
  mkdirSync(ideConvDir, { recursive: true });
  mkdirSync(cliConvDir, { recursive: true });

  const makeDb = (fp, rows) => {
    const db = new DatabaseSync(fp);
    try {
      db.exec('CREATE TABLE steps (step_type INTEGER, status INTEGER, metadata BLOB)');
      const ins = db.prepare('INSERT INTO steps VALUES (15, 3, ?)');
      for (const r of rows) ins.run(makeStepMetadata(r));
    } finally {
      db.close();
    }
  };

  try {
    // 1. Standalone Antigravity IDE root (~/.gemini/antigravity-ide/conversations) is scanned
    //    alongside antigravity/ and antigravity-cli/, and identically named DBs do not collide in sessionWatermarks.
    makeDb(join(appConvDir, 'same-session.db'), [
      { tsMs: hour + 10 * 60_000, modelEnum: 1535, input: 10_000, output: 1_000, cacheRead: 20_000 },
      { tsMs: hour + 11 * 60_000, modelEnum: 1535, input: 5_000, output: 500, cacheRead: 10_000 },
    ]);
    makeDb(join(ideConvDir, 'same-session.db'), [
      { tsMs: hour + 20 * 60_000, modelEnum: 1535, input: 15_000, output: 2_000, cacheRead: 30_000 },
      { tsMs: hour + 21 * 60_000, modelEnum: 1535, input: 5_000, output: 500, cacheRead: 5_000 },
    ]);
    makeDb(join(cliConvDir, 'cli-session.db'), [
      { tsMs: hour + 30 * 60_000, modelEnum: 1530, input: 5_000, output: 500, cacheRead: 0 },
      { tsMs: hour + 31 * 60_000, modelEnum: 1530, input: 3_000, output: 300, cacheRead: 0 },
    ]);

    const scan = await scanLocalUsage({ home: fakeHome });
    assert.equal(scan.entries.length, 6);
    assert.equal(scan.odometer.dbFiles, 3);
    assert.equal(scan.fileSummaries.length, 3);
    assert.ok(scan.fileSummaries.some((f) => f.source === 'desktop' && f.rootId === 'ide' && f.file === 'same-session.db'));
    assert.ok(scan.fileSummaries.some((f) => f.source === 'desktop' && !f.rootId && f.file === 'same-session.db'));

    const builtIds = await buildSyncPayload({
      deviceId: 'ide_dev_1',
      clientKind: 'cli',
      home: fakeHome,
      expectedEmailHash: familyHash,
      activeEmailHash: familyHash,
      now,
      refreshPersonalQuota: false,
    });
    const wmIds = builtIds.payload.sessionWatermarks.map((w) => w.id);
    assert.equal(wmIds.length, 3);
    assert.equal(new Set(wmIds).size, 3, 'antigravity/ and antigravity-ide/ with same filename must produce distinct watermark IDs');
    const desktopBucket = builtIds.payload.buckets.find((b) => b.source === 'desktop');
    assert.equal(desktopBucket.inputTokens, 35_000, 'desktop bucket aggregates both antigravity/ and antigravity-ide/');

    // 2. Multi-account family quota vault: first sync on bound family account saves 0o600 local vault (zero plaintext email);
    //    switching CLI token to a personal account (mismatch) STILL refreshes verified family quota while skipping personal usage!
    const tokFile = join(fakeHome, '.gemini', 'jetski-standalone-oauth-token');
    writeFileSync(
      tokFile,
      JSON.stringify({
        id_token_email: familyEmail,
        token: {
          access_token: 'ya29.family-initial',
          refresh_token: '1//family-refresh-secret',
          expiry: new Date(now + 1800_000).toISOString(),
        },
      }),
      'utf8',
    );

    let cloudGeminiWeekly = 0.64;
    let refreshCalls = 0;
    const mockCloudFetch = async (url) => {
      const u = String(url);
      if (u.includes('oauth2.googleapis.com/token')) {
        refreshCalls += 1;
        return new Response(JSON.stringify({ access_token: 'ya29.family-refreshed', expires_in: 3600 }), { status: 200 });
      }
      if (u.endsWith('v1internal:loadCodeAssist')) {
        return new Response(JSON.stringify({ cloudaicompanionProject: 'proj-fam', paidTier: { id: 'GOOGLE_ONE_PRO' } }), { status: 200 });
      }
      if (u.endsWith('v1internal:retrieveUserQuotaSummary')) {
        return new Response(
          JSON.stringify({
            groups: [
              {
                buckets: [
                  { bucketId: 'gemini-5h', remainingFraction: 0.9, resetTime: new Date(now + 4 * 3_600_000).toISOString() },
                  { bucketId: 'gemini-weekly', remainingFraction: cloudGeminiWeekly, resetTime: new Date(now + 5 * 86_400_000).toISOString() },
                ],
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response('nope', { status: 404 });
    };

    const sync1 = await syncPersonalAccountQuota({
      home: fakeHome,
      expectedEmailHash: familyHash,
      now,
      force: true,
      fetchFn: mockCloudFetch,
      env: {},
      readKeyring: false,
    });
    assert.equal(sync1.captured, true);
    assert.equal(sync1.quota.buckets['gemini-weekly'].remainingFraction, 0.64);

    const vaultPath = familyQuotaAuthPath(fakeHome);
    const vaultRaw = readFileSync(vaultPath, 'utf8');
    assert.equal(vaultRaw.includes(familyEmail), false, 'family-quota-auth.json must never store plaintext email');
    if (process.platform !== 'win32') {
      assert.equal(statSync(vaultPath).mode & 0o777, 0o600, 'family-quota-auth.json must be chmod 0600');
    }
    const savedVaultCred = readSavedFamilyQuotaCredential({ home: fakeHome, expectedEmailHash: familyHash });
    assert.equal(savedVaultCred.refreshToken, '1//family-refresh-secret');
    assert.equal(savedVaultCred.agyBarKey, agyBarKey);

    // Now user switches CLI login to a personal non-family account!
    writeFileSync(
      tokFile,
      JSON.stringify({
        id_token_email: personalEmail,
        token: {
          access_token: 'ya29.personal-only',
          refresh_token: '1//personal-refresh',
          expiry: new Date(now + 3600_000).toISOString(),
        },
      }),
      'utf8',
    );
    // Simulate expired accessToken in vault so it must refresh via saved family refreshToken
    cloudGeminiWeekly = 0.58;
    const t2 = now + 2 * 3_600_000;
    const builtWhileMismatch = await buildSyncPayload({
      deviceId: 'ide_dev_1',
      clientKind: 'cli',
      home: fakeHome,
      expectedEmailHash: familyHash,
      activeEmailHash: personalHash,
      now: t2,
      forcePersonalQuota: true,
      personalQuotaFetch: mockCloudFetch,
      readKeyring: false,
    });
    assert.equal(builtWhileMismatch.payload.account.status, 'mismatch');
    assert.deepEqual(builtWhileMismatch.payload.buckets, [], 'personal account usage must stay excluded on mismatch');
    assert.equal(refreshCalls, 1, 'saved family refreshToken should refresh the expired family access token');
    assert.equal(builtWhileMismatch.payload.subscriptionQuota.emailHash, familyHash);
    assert.equal(builtWhileMismatch.payload.subscriptionQuota.buckets['gemini-weekly'].remainingFraction, 0.58);
    assert.equal(JSON.stringify(builtWhileMismatch.payload).includes('1//family-refresh-secret'), false);
    assert.equal(JSON.stringify(builtWhileMismatch.payload).includes('ya29.family-refreshed'), false);

    // Leaving the family group removes the saved vault cleanly
    assert.equal(removeSavedFamilyQuotaCredentials({ home: fakeHome }), true);
    assert.equal(readSavedFamilyQuotaCredential({ home: fakeHome, expectedEmailHash: familyHash }), null);

    // 3. Zero-secret read-only agy-bar quota-cache.json fallback when agy-bar has a newer refresh for the same agyBarKey
    const agyBarDir = join(fakeHome, '.gemini', 'config', 'agy-bar');
    mkdirSync(join(agyBarDir, 'accounts'), { recursive: true });
    const t3 = t2 + 10 * 60_000;
    writeFileSync(
      join(agyBarDir, 'accounts', 'index.json'),
      JSON.stringify({
        accounts: [
          { emailHash: agyBarKey, tier: 'PRO', maskedEmail: 'fa***@gmail.com' },
          { emailHash: hashAgyBarAccountKey(personalEmail), tier: 'ULTRA', maskedEmail: 'pe***@gmail.com' },
        ],
      }),
      'utf8',
    );
    writeFileSync(
      join(agyBarDir, 'quota-cache.json'),
      JSON.stringify({
        version: 1,
        accounts: {
          [agyBarKey]: {
            updatedAt: t3,
            buckets: {
              'gemini-5h': { remaining_fraction: 0.72, reset_time: new Date(t3 + 4 * 3_600_000).toISOString() },
              'gemini-weekly': { remaining_fraction: 0.51, reset_time: new Date(t3 + 5 * 86_400_000).toISOString() },
            },
          },
          [hashAgyBarAccountKey(personalEmail)]: {
            updatedAt: t3 + 60_000,
            buckets: {
              'gemini-weekly': { remaining_fraction: 0.99 },
            },
          },
        },
      }),
      'utf8',
    );
    const mergedWithAgyBar = extractLocalSubscriptionQuota({
      home: fakeHome,
      expectedEmailHash: familyHash,
      now: t3 + 1000,
    });
    assert.equal(mergedWithAgyBar.source, 'agy-bar-cache');
    assert.equal(mergedWithAgyBar.buckets['gemini-weekly'].remainingFraction, 0.51);
    assert.equal(mergedWithAgyBar.buckets['gemini-5h'].remainingFraction, 0.72);
    // Personal account's agy-bar slot must NEVER leak to family account
    assert.notEqual(mergedWithAgyBar.planTier, 'Google AI Ultra');

    // Also works cold (no agy-family quota-cache.json yet) when masterConfig carries bound email/agyBarKey
    rmSync(localQuotaCachePath(fakeHome), { force: true });
    writeMasterConfig(
      { emailHash: familyHash, agyBarKey, maskedEmail: 'fa***@gmail.com', boundAt: t3 },
      { home: fakeHome },
    );
    const coldAgyBar = extractLocalSubscriptionQuota({
      home: fakeHome,
      expectedEmailHash: familyHash,
      now: t3 + 2000,
    });
    assert.ok(coldAgyBar);
    assert.equal(coldAgyBar.source, 'agy-bar-cache');
    assert.equal(coldAgyBar.isMasterExplicit, true);
    assert.equal(coldAgyBar.buckets['gemini-weekly'].remainingFraction, 0.51);

    // 4. Client-side early-reset fix in pickFresherQuotaBucket:
    //    <=5m resetless 100% keeps unexpired cached low value; >5m newer resetless 100% supersedes stale low value!
    rmSync(localQuotaCachePath(fakeHome), { force: true });
    const tReset = t3 + 3_600_000;
    const futureResetIso = new Date(tReset + 2 * 3_600_000).toISOString();
    ingestStatusLineQuotaPayload(
      {
        email: familyEmail,
        plan_tier: 'Google AI Pro',
        quota: {
          'gemini-5h': { remaining_fraction: 0.25, reset_time: futureResetIso },
          'gemini-weekly': { remaining_fraction: 0.004, reset_time: futureResetIso },
        },
      },
      { home: fakeHome, now: tReset },
    );
    // +2 min short race: cached low quota preserved
    const shortRace = ingestStatusLineQuotaPayload(
      {
        email: familyEmail,
        plan_tier: 'Google AI Pro',
        quota: {
          'gemini-5h': { remaining_fraction: 1 },
          'gemini-weekly': { remaining_fraction: 1 },
        },
      },
      { home: fakeHome, now: tReset + 2 * 60_000 },
    );
    assert.equal(shortRace.quota.buckets['gemini-weekly'].remainingFraction, 0.004);
    // +6 min genuine early reset: incoming 100% supersedes stale cached low quota
    const earlyReset = ingestStatusLineQuotaPayload(
      {
        email: familyEmail,
        plan_tier: 'Google AI Pro',
        quota: {
          'gemini-5h': { remaining_fraction: 1 },
          'gemini-weekly': { remaining_fraction: 1 },
        },
      },
      { home: fakeHome, now: tReset + 6 * 60_000 },
    );
    assert.equal(earlyReset.quota.buckets['gemini-weekly'].remainingFraction, 1);
    assert.equal(earlyReset.quota.buckets['gemini-5h'].remainingFraction, 1);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('hosted root discovery follows Orca platform profiles and T3 Code instance directories', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'agy-discovery-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const slot = 'a'.repeat(32);
  const instance = 'b'.repeat(64);
  for (const [platform, env, base] of [
    ['darwin', {}, join(home, 'Library', 'Application Support', 'orca')],
    ['linux', {}, join(home, '.config', 'orca')],
    ['linux', { XDG_CONFIG_HOME: join(home, 'xdg') }, join(home, 'xdg', 'orca')],
    ['win32', { APPDATA: join(home, 'Roaming') }, join(home, 'Roaming', 'orca')],
  ]) {
    const dir = join(base, 'agy-sessions', slot, 'conversations');
    mkdirSync(dir, { recursive: true });
    const legacyDir = join(base, 'antigravity-agy-chat', 'antigravity-acp', 'conversations');
    mkdirSync(legacyDir, { recursive: true });
    const roots = defaultConversationRoots(home, { platform, env });
    assert.ok(roots.some((r) => r.source === 'orca' && r.dir === legacyDir));
    assert.ok(roots.some((r) => r.source === 'orca' && r.dir === dir));
    assert.deepEqual(roots.slice(0, 3).map((r) => r.source), ['desktop', 'desktop', 'cli']);
    const empty = await scanLocalUsage({ roots });
    assert.deepEqual(empty.entries, []);
    assert.equal(empty.scannedDbs, 0);
    assert.equal(empty.readFailed, false);
    assert.equal(empty.complete, true);
  }
  for (const state of ['userdata', 'dev']) {
    const dir = join(home, '.t3', state, 'providers', 'antigravity', instance, 'antigravity-acp', 'conversations');
    mkdirSync(dir, { recursive: true });
    const roots = defaultConversationRoots(home, { env: {} });
    assert.ok(roots.some((r) => r.dir === dir && r.source === 't3code'));
    assert.deepEqual((await scanLocalUsage({ roots })).entries, []);
  }
  const env = { T3CODE_HOME: join(home, 'custom-t3'), ORCA_USER_DATA_PATH: join(home, 'custom-orca') };
  const t3 = join(env.T3CODE_HOME, 'userdata', 'providers', 'antigravity', instance, 'antigravity-acp', 'conversations');
  const orca = join(env.ORCA_USER_DATA_PATH, 'agy-sessions', slot, 'conversations');
  for (const dir of [t3, orca]) mkdirSync(dir, { recursive: true });
  const acp = join(home, '.gemini', 'antigravity-acp', 'conversations');
  mkdirSync(acp, { recursive: true });
  env.GEMINI_HOME = join(env.T3CODE_HOME, 'userdata', 'providers', 'antigravity', instance);
  const roots = defaultConversationRoots(home, { env });
  assert.equal(roots.filter((r) => r.dir === t3).length, 1);
  assert.ok(roots.some((r) => r.dir === acp && r.source === 'acp'));
  assert.ok(roots.some((r) => r.dir === t3 && r.source === 't3code'));
  assert.ok(roots.some((r) => r.dir === orca && r.source === 'orca'));

  const now = Date.now();
  for (const dir of [t3, orca, acp]) {
    const db = new DatabaseSync(join(dir, 'sample.db'));
    db.exec('CREATE TABLE steps (step_type INTEGER, status INTEGER, metadata BLOB)');
    db.prepare('INSERT INTO steps VALUES (15, 3, ?)').run(makeStepMetadata({ tsMs: now }));
    db.close();
  }
  writeFileSync(join(orca, 'staged.db'), '');
  writeFileSync(join(orca, 'staged.db.migrating'), '');
  const opts = { home, roots, now, refreshPersonalQuota: false, activeEmailHash: 'a'.repeat(64) };
  const first = await buildSyncPayload(opts);
  assert.deepEqual(first.payload.buckets.map((b) => [b.source, b.steps]), [['acp', 1], ['orca', 1], ['t3code', 1]]);
  assert.equal(first.scan.odometer.allTimeSteps, 3);
  const cached = await buildSyncPayload({ ...opts, fileCache: first.scan.nextCache });
  assert.equal(cached.scan.cachedDbs, 3);
  assert.deepEqual(cached.payload.buckets, first.payload.buckets);
  for (const item of Object.values(first.scan.nextCache)) item.v = 3;
  const upgrade = await buildSyncPayload({ ...opts, fileCache: first.scan.nextCache });
  assert.equal(upgrade.scan.scannedDbs, 3);

  // Without local per-root token verification or explicit opt-in, bound mode skips unverified hosted DBs
  // cleanly without poisoning scan.complete / usageThroughAt / native coverage.
  const bound = await buildSyncPayload({ ...opts, expectedEmailHash: opts.activeEmailHash, fileCache: upgrade.scan.nextCache });
  assert.deepEqual(bound.payload.buckets, []);
  assert.deepEqual(bound.scan.nextCache, {});
  assert.equal(bound.scan.skippedHostedDbs, 3);
  assert.deepEqual(bound.scan.skippedHostedSources, ['acp', 'orca', 't3code']);
  assert.equal(bound.scan.scannedDbs, 0);
  assert.equal(bound.scan.readFailed, false);
  assert.equal(bound.scan.complete, true);
  assert.equal(bound.payload.odometer.dbFiles, 0);
  assert.equal(typeof bound.payload.usageThroughAt, 'number');
  // Compact 22-char base64url fingerprints stay lean in scan-cache.json.
  const orcaCache = Object.values(upgrade.scan.nextCache).find((item) => item.entries?.[0]?.source === 'orca');
  assert.equal(orcaCache.fingerprints[0].length, 22);
});

test('physical aliases count once and inaccessible hosted roots do not block bound native usage', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'agy-alias-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const profile = join(home, 'profile');
  const dir = join(profile, 'antigravity-acp', 'conversations');
  mkdirSync(dir, { recursive: true });
  const alias = join(home, 'alias');
  symlinkSync(profile, alias, 'junction');
  writeFileSync(join(dir, 'sample.db'), '');
  const reader = { readStepMetadata: () => [makeStepMetadata({ tsMs: Date.now() })] };
  const scan = await scanLocalUsage({ reader, roots: [
    { source: 't3code', dir }, { source: 'acp', dir: join(alias, 'antigravity-acp', 'conversations') },
  ] });
  assert.deepEqual(scan.entries.map((e) => e.source), ['t3code']);
  assert.equal(scan.odometer.dbFiles, 1);

  // ENOTDIR is reproducible without depending on the current user's permission to chmod.
  const nativeDir = join(home, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(nativeDir, { recursive: true });
  writeFileSync(join(nativeDir, 'native.db'), '');
  writeFileSync(join(home, '.gemini', 'antigravity-acp'), '');
  mkdirSync(join(home, '.t3', 'userdata', 'providers'), { recursive: true });
  writeFileSync(join(home, '.t3', 'userdata', 'providers', 'antigravity'), '');
  const bound = await scanLocalUsage({ home, reader, expectedEmailHash: 'b'.repeat(64) });
  assert.deepEqual(bound.entries.map((e) => e.source), ['cli']);
  assert.equal(bound.readFailed, false);
  assert.equal(bound.hostedDiscoverySkipped, true);
  assert.equal(bound.complete, true);
  assert.equal((await scanLocalUsage({ home, reader })).readFailed, true);
});

test('bound Orca skips by default despite current OAuth token, honors explicit trustHostedSources opt-in, and T3 keeps per-root auth', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'agy-hosted-auth-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const now = Math.floor(Date.now() / 3_600_000) * 3_600_000 + 60_000;
  const familyEmail = 'alice@family.example';
  const personalEmail = 'alice.personal@other.example';
  const expectedHash = hashEmailSha256(familyEmail);
  const personalHash = hashEmailSha256(personalEmail);
  const makeJwt = (email) =>
    `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({ email, email_verified: true })).toString('base64url')}.sig`;
  let stepSeed = 100;
  const writeStepDb = (dir, filename, count = 1) => {
    mkdirSync(dir, { recursive: true });
    const db = new DatabaseSync(join(dir, filename));
    db.exec('CREATE TABLE IF NOT EXISTS steps (step_type INTEGER, status INTEGER, metadata BLOB)');
    const stmt = db.prepare('INSERT INTO steps VALUES (15, 3, ?)');
    for (let i = 0; i < count; i++) stmt.run(makeStepMetadata({ tsMs: now - i * 1000, input: ++stepSeed }));
    db.close();
  };

  // 1. T3 Code instance signed into bound family email -> verified automatically even without native login.
  const t3FamilyApp = join(home, '.t3', 'userdata', 'providers', 'antigravity', '1'.repeat(64), 'antigravity-acp');
  writeStepDb(join(t3FamilyApp, 'conversations'), 'fam.db', 2);
  writeFileSync(join(t3FamilyApp, 'settings.json'), JSON.stringify({ auth: { type: 'oauth-personal' } }));
  writeFileSync(join(t3FamilyApp, 'antigravity-oauth-token'), JSON.stringify({ id_token: makeJwt(familyEmail) }));

  // 2. T3 Code instance using gemini-api-key (even with stale OAuth file) -> excluded cleanly.
  const t3ApiKeyApp = join(home, '.t3', 'userdata', 'providers', 'antigravity', '2'.repeat(64), 'antigravity-acp');
  writeStepDb(join(t3ApiKeyApp, 'conversations'), 'apikey.db', 5);
  writeFileSync(join(t3ApiKeyApp, 'settings.json'), JSON.stringify({ auth: { type: 'gemini-api-key' } }));
  writeFileSync(join(t3ApiKeyApp, 'antigravity-oauth-token'), JSON.stringify({ id_token: makeJwt(familyEmail) }));

  // 3. T3 Code instance signed into a different personal email -> excluded cleanly (not counted as unverified skip).
  const t3OtherApp = join(home, '.t3', 'userdata', 'providers', 'antigravity', '3'.repeat(64), 'antigravity-acp');
  writeStepDb(join(t3OtherApp, 'conversations'), 'other.db', 4);
  writeFileSync(join(t3OtherApp, 'acp_token.json'), JSON.stringify({ id_token: makeJwt(personalEmail) }));

  // 4. A matching token only identifies the current login, even after a family/personal/family switch.
  const orcaFileSlot = join(home, 'orca', 'agy-sessions', 'a'.repeat(32));
  writeStepDb(join(orcaFileSlot, 'conversations'), 'file-slot.db', 3);
  writeFileSync(
    join(orcaFileSlot, 'antigravity-oauth-token'),
    'go-keyring-base64:' + Buffer.from(JSON.stringify({ id_token: makeJwt(familyEmail) })).toString('base64'),
  );

  // 5. Orca slot without token file (macOS/Windows Keychain mode) -> unknown even with opt-in.
  const orcaKeychainSlot = join(home, 'orca', 'agy-sessions', 'b'.repeat(32));
  writeStepDb(join(orcaKeychainSlot, 'conversations'), 'keychain-slot.db', 6);

  const roots = defaultConversationRoots(home, { env: { ORCA_USER_DATA_PATH: join(home, 'orca') } });

  // Default bound mode (no native login detected at all): only verified T3 is attributable.
  const defRes = await buildSyncPayload({
    home,
    roots,
    now,
    expectedEmailHash: expectedHash,
    activeEmailHash: '',
    refreshPersonalQuota: false,
  });
  assert.equal(defRes.payload.account.status, 'verified');
  assert.equal(defRes.payload.account.emailHash, expectedHash);
  assert.equal(defRes.payload.account.source, 'hosted-token');
  assert.deepEqual(
    defRes.payload.buckets.map((b) => [b.source, b.steps]),
    [['t3code', 2]],
  );
  assert.equal(defRes.stats.skippedHostedDbs, 2);
  assert.deepEqual(defRes.stats.skippedHostedSources, ['orca']);
  assert.equal(defRes.scan.complete, true);
  assert.equal(typeof defRes.payload.usageThroughAt, 'number');

  // Explicit trustHostedSources opt-in with matching active login includes Orca slots (still excluding API-key & other-account).
  const trustedMatch = await buildSyncPayload({
    home,
    roots,
    now,
    expectedEmailHash: expectedHash,
    activeEmailHash: expectedHash,
    trustHostedSources: true,
    refreshPersonalQuota: false,
  });
  assert.deepEqual(
    trustedMatch.payload.buckets.map((b) => [b.source, b.steps]),
    [['orca', 9], ['t3code', 2]],
  );
  assert.equal(trustedMatch.stats.skippedHostedDbs, 0);

  // Even with trustHostedSources enabled, a mismatched active login pauses unverified Orca via ledger while keeping verified T3.
  const trustedMismatch = await buildSyncPayload({
    home,
    roots,
    now,
    expectedEmailHash: expectedHash,
    activeEmailHash: personalHash,
    trustHostedSources: true,
    refreshPersonalQuota: false,
  });
  assert.deepEqual(
    trustedMismatch.payload.buckets.map((b) => [b.source, b.steps]),
    [['t3code', 2]],
  );

  // Default bound mode (trustHostedSources off): warm cache, aliases (including hard links),
  // native-only filtered scans, and full rescans MUST all exclude Orca and scrub stale Orca ledger/hash keys.
  const nativeDir = join(home, 'native');
  mkdirSync(nativeDir);
  linkSync(join(orcaFileSlot, 'conversations', 'file-slot.db'), join(nativeDir, 'alias.db'));
  roots.push({ source: 'cli', dir: nativeDir });
  const unbound = await buildSyncPayload({ home, roots, now, activeEmailHash: '', refreshPersonalQuota: false });
  assert.equal(unbound.scan.entries.filter(e => e.source === 'orca').length, 9);
  const key = `${Math.floor(now / 3_600_000) * 3_600_000}|orca|fixture`;
  for (const sourceFilter of ['all', 'cli']) {
    const result = await buildSyncPayload({
      home, roots, now, sourceFilter, expectedEmailHash: expectedHash, activeEmailHash: personalHash,
      trustHostedSources: false, refreshPersonalQuota: false, fullSync: sourceFilter === 'cli',
      fileCache: unbound.scan.nextCache, syncedHashes: { [key]: 'old' },
      accountLedger: { initialized: true, expectedEmailHash: expectedHash, lastRaw: { [key]: {} }, excluded: { [key]: {} } },
    });
    const evidence = [];
    result.scan.visitCountedSteps(e => evidence.push(e.source));
    assert.deepEqual(evidence, sourceFilter === 'all' ? ['t3code', 't3code'] : []);
    assert.equal(result.scan.odometer.allTimeSteps, evidence.length);
    assert.equal(result.scan.odometer.dbFiles, sourceFilter === 'all' ? 1 : 0);
    assert.equal(result.nextSyncedHashes[key], undefined);
    assert.equal(result.nextAccountLedger.lastRaw[key], undefined);
    assert.equal(result.nextAccountLedger.excluded[key], undefined);
    if (sourceFilter === 'all') assert.deepEqual(result.payload.sessionWatermarks.map(w => w.steps), [2]);
  }

  // A standalone file symlink can point outside the discovered slots: excluded by default, labeled 'orca' when explicitly trusted.
  if (process.platform !== 'win32') {
    const aliasHome = join(home, 'alias-only');
    const aliasDir = join(aliasHome, '.gemini', 'antigravity-cli', 'conversations');
    mkdirSync(aliasDir, { recursive: true });
    symlinkSync(join(orcaFileSlot, 'conversations', 'file-slot.db'), join(aliasDir, 'alias.db'));
    assert.equal(hasLocalHostedConversationDbs(aliasHome, { env: {} }), true);
    const aliasDefault = await scanLocalUsage({ home, roots: [{ source: 'cli', dir: aliasDir }],
      expectedEmailHash: expectedHash, trustHostedSources: false });
    assert.equal(aliasDefault.odometer.dbFiles, 0);
    assert.deepEqual(aliasDefault.entries, []);
    const aliasTrusted = await scanLocalUsage({ home, roots: [{ source: 'cli', dir: aliasDir }],
      expectedEmailHash: expectedHash, trustHostedSources: true });
    assert.equal(aliasTrusted.odometer.dbFiles, 1);
    assert.ok(aliasTrusted.entries.every((e) => e.source === 'orca'), 'opted-in standalone Orca symlink keeps source=orca');
  }

  // Only the Orca opt-in is removed. Both other unverified hosted sources still follow trust.
  const otherRoots = ['acp', 't3code'].map(source => ({ source, dir: join(home, source, 'conversations') }));
  for (const { dir } of otherRoots) writeStepDb(dir, 'trusted.db', 1);
  const trustedOthers = await buildSyncPayload({
    home, roots: otherRoots, now, expectedEmailHash: expectedHash, activeEmailHash: expectedHash,
    trustHostedSources: true, refreshPersonalQuota: false,
  });
  assert.deepEqual(trustedOthers.payload.buckets.map(b => b.source), ['acp', 't3code']);

  // Benign symlinked ~/.gemini (dotfile manager / external disk) stays native and complete under bound mode.
  const dotHome = mkdtempSync(join(tmpdir(), 'agy-dot-symlink-'));
  t.after(() => rmSync(dotHome, { recursive: true, force: true }));
  const realDotGemini = join(dotHome, 'dotfiles', '.gemini');
  writeStepDb(join(realDotGemini, 'antigravity-cli', 'conversations'), 'native.db', 2);
  symlinkSync(realDotGemini, join(dotHome, '.gemini'), 'junction');
  const dotScan = await scanLocalUsage({ home: dotHome, expectedEmailHash: expectedHash });
  assert.deepEqual(dotScan.entries.map((e) => e.source), ['cli', 'cli']);
  assert.equal(dotScan.complete, true);

  // sourceFilter='orca' must not leak entries re-attributed to 'cli' after migration.
  const migHome = mkdtempSync(join(tmpdir(), 'agy-src-filter-'));
  t.after(() => rmSync(migHome, { recursive: true, force: true }));
  const cliConv = join(migHome, '.gemini', 'antigravity-cli', 'conversations');
  const orcaConv = join(migHome, 'orca', 'agy-sessions', 'f'.repeat(32), 'conversations');
  writeStepDb(cliConv, 'orig.db', 2);
  const migRoots = [
    { source: 'cli', dir: cliConv },
    { source: 'orca', rootId: 'f'.repeat(32), dir: orcaConv },
  ];
  const initial = await scanLocalUsage({ home: migHome, roots: migRoots });
  mkdirSync(orcaConv, { recursive: true });
  writeFileSync(join(orcaConv, 'orig.db'), readFileSync(join(cliConv, 'orig.db')));
  writeStepDb(orcaConv, 'orig.db', 1);
  rmSync(join(cliConv, 'orig.db'));
  const orcaOnly = await scanLocalUsage({ home: migHome, roots: migRoots, sourceFilter: 'orca', fileCache: initial.nextCache });
  assert.ok(orcaOnly.entries.length > 0);
  assert.ok(orcaOnly.entries.every((e) => e.source === 'orca'));
  // Audit #6A: Subsequent scan on migrated Orca DB (mixed 'cli' + 'orca' entries) MUST hit scan cache instead of thrashing!
  const migSecond = await scanLocalUsage({ home: migHome, roots: migRoots, fileCache: initial.nextCache });
  const migThird = await scanLocalUsage({ home: migHome, roots: migRoots, fileCache: migSecond.nextCache });
  assert.equal(migThird.cachedDbs, 1, 'Audit #6A: migrated Orca DB must hit cache on subsequent scans');
  assert.equal(migThird.scannedDbs, 0);

  // Audit #4, #5A, #5B, #6B, #7:
  const advHome = mkdtempSync(join(tmpdir(), 'agy-orca-adv-'));
  t.after(() => rmSync(advHome, { recursive: true, force: true }));
  const advCli = join(advHome, '.gemini', 'antigravity-cli', 'conversations');
  const advApiT3 = join(advHome, '.t3', 'userdata', 'providers', 'antigravity', 'd'.repeat(64), 'antigravity-acp');
  const advApiOrca = join(advHome, 'orca', 'agy-sessions', 'e'.repeat(32));
  const advMatchOrca = join(advHome, 'orca', 'agy-sessions', '9'.repeat(32));
  writeStepDb(advCli, 'own.db', 2);
  writeStepDb(join(advApiT3, 'conversations'), 't3-api.db', 4);
  writeFileSync(join(advApiT3, 'settings.json'), JSON.stringify({ auth: { type: 'gemini-api-key' } }));
  writeStepDb(join(advApiOrca, 'conversations'), 'orca-api.db', 5);
  writeFileSync(join(advApiOrca, 'conversations', 'orca-api.db.migrating'), '');
  writeFileSync(join(advApiOrca, 'settings.json'), JSON.stringify({ auth: { type: 'gemini-api-key' } }));
  writeStepDb(join(advMatchOrca, 'conversations'), 'orca-ok.db', 3);
  // Hardlink API-key T3 and migrating API-key Orca into native CLI
  linkSync(join(advApiT3, 'conversations', 't3-api.db'), join(advCli, 'hard-t3.db'));
  linkSync(join(advApiOrca, 'conversations', 'orca-api.db'), join(advCli, 'hard-orca.db'));
  const advRoots = [
    { source: 'cli', dir: advCli },
    { source: 't3code', rootId: 'd'.repeat(64), dir: join(advApiT3, 'conversations') },
    { source: 'orca', rootId: 'e'.repeat(32), dir: join(advApiOrca, 'conversations') },
    { source: 'orca', rootId: '9'.repeat(32), dir: join(advMatchOrca, 'conversations') },
  ];
  // #4 + #5B: sourceFilter='cli' (with trustHostedSources=true AND false) excludes hard-linked API-key T3 and migrating API-key Orca,
  //           and does NOT inflate skippedHostedDbs for non-matching 'orca' roots!
  const filtUntrusted = await scanLocalUsage({ home: advHome, roots: advRoots, sourceFilter: 'cli', expectedEmailHash: expectedHash, trustHostedSources: false });
  assert.equal(filtUntrusted.entries.length, 2, 'Audit #4: filtered cli scan excludes hard-linked API-key T3 & Orca');
  assert.equal(filtUntrusted.skippedHostedDbs, 0, 'Audit #4: filtered cli scan must not count skipped non-matching Orca DBs');
  const filtTrusted = await scanLocalUsage({ home: advHome, roots: advRoots, sourceFilter: 'cli', expectedEmailHash: expectedHash, trustHostedSources: true });
  assert.equal(filtTrusted.entries.length, 2, 'Audit #5B: migrating hard-link inside API-key Orca must stay excluded even with trustHostedSources=true');

  if (process.platform !== 'win32') {
    // #5A: Same-priority hosted dir symlink (acp/conversations -> api-key t3code/conversations) must check target auth, NOT symlink parent token!
    const advAcpParent = join(advHome, '.gemini', 'antigravity-acp');
    mkdirSync(advAcpParent, { recursive: true });
    writeFileSync(join(advAcpParent, 'antigravity-oauth-token'), JSON.stringify({ id_token: makeJwt(familyEmail) }));
    symlinkSync(join(advApiT3, 'conversations'), join(advAcpParent, 'conversations'));
    const acpSpoof = await scanLocalUsage({
      home: advHome,
      roots: [{ source: 'acp', dir: join(advAcpParent, 'conversations') }],
      expectedEmailHash: expectedHash,
      trustHostedSources: true,
    });
    assert.equal(acpSpoof.entries.length, 0, 'Audit #5A: hosted dir symlink must inspect real target settings.json, not symlink parent token');

    // #6B + #7: Standalone Orca symlink cached while unbound stays source='orca' after binding + trustHostedSources=true,
    //           AND is excluded from odometer/verifiedHostedSources under sourceFilter='cli'!
    const symCli = join(advHome, 'sym-cli', 'conversations');
    mkdirSync(symCli, { recursive: true });
    symlinkSync(join(advMatchOrca, 'conversations', 'orca-ok.db'), join(symCli, 'sym-orca.db'));
    const unboundSym = await scanLocalUsage({ home: advHome, roots: [{ source: 'cli', dir: symCli }] });
    assert.ok(unboundSym.entries.every((e) => e.source === 'orca'), 'Audit #6B: standalone Orca symlink classified as orca even when unbound');
    const boundSymWarm = await scanLocalUsage({
      home: advHome,
      roots: [{ source: 'cli', dir: symCli }],
      expectedEmailHash: expectedHash,
      trustHostedSources: true,
      fileCache: unboundSym.nextCache,
    });
    assert.equal(boundSymWarm.entries.length, 3);
    assert.ok(boundSymWarm.entries.every((e) => e.source === 'orca'), 'Audit #6B: warm cache must keep standalone Orca symlink as source=orca');
    const boundSymCliOnly = await scanLocalUsage({
      home: advHome,
      roots: [{ source: 'cli', dir: symCli }],
      sourceFilter: 'cli',
      expectedEmailHash: expectedHash,
      trustHostedSources: true,
    });
    assert.equal(boundSymCliOnly.entries.length, 0);
    assert.equal(boundSymCliOnly.odometer.dbFiles, 0, 'Audit #7: non-matching standalone hosted symlink must not inflate odometer.dbFiles');
    assert.equal(boundSymCliOnly.scannedDbs, 0);
    assert.deepEqual(boundSymCliOnly.verifiedHostedSources, []);
  }
});

for (const alias of ['migrating hard link', 'cross-volume symlink']) {
  test('bound Orca default mode excludes ' + alias + ' without excluding a separate CLI database', async t => {
    const migrating = alias === 'migrating hard link';
    if (!migrating && process.platform === 'win32') return t.skip('File symlinks require Windows privileges');
    const home = mkdtempSync(join(tmpdir(), 'agy-orca-alias-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const cli = join(home, '.gemini', 'antigravity-cli', 'conversations');
    const parent = migrating ? join(home, 'orca', 'agy-sessions') : join(home, '.gemini', 'sessions');
    const orca = join(parent, 'a'.repeat(32), 'conversations');
    const now = Date.now();
    const hash = hashEmailSha256('fixture@family.test');
    function createDb(dir, count) {
      mkdirSync(dir, { recursive: true });
      const path = join(dir, 'original.db');
      const db = new DatabaseSync(path);
      db.exec('CREATE TABLE steps (step_type INTEGER, status INTEGER, metadata BLOB)');
      const insert = db.prepare('INSERT INTO steps VALUES (15, 3, ?)');
      for (let i = 0; i < count; i++) insert.run(makeStepMetadata({ tsMs: now, input: count * 100 + i }));
      db.close();
      return path;
    }
    createDb(cli, 2);
    const file = createDb(orca, migrating ? 3 : 8);
    if (migrating) writeFileSync(file + '.migrating', '');
    (migrating ? linkSync : symlinkSync)(file, join(cli, 'alias.db'));
    const env = { ORCA_USER_DATA_PATH: join(home, 'orca') };
    const roots = defaultConversationRoots(home, { env });
    // Default bound mode (trustHostedSources off): excludes Orca alias cleanly while keeping separate CLI DB
    const { payload } = await buildSyncPayload({ home, roots, now, expectedEmailHash: hash,
      activeEmailHash: hash, trustHostedSources: false, refreshPersonalQuota: false });
    assert.deepEqual(payload.buckets.map(b => [b.source, b.steps]), [['cli', 2]]);
    assert.equal(payload.odometer.dbFiles, 1);
    assert.equal(hasLocalHostedConversationDbs(home, { env }), true);
    // Cross-volume symlink under explicit trustHostedSources=true keeps source='orca' instead of mislabeling as 'cli'
    if (!migrating) {
      const trusted = await buildSyncPayload({ home, roots, now, expectedEmailHash: hash,
        activeEmailHash: hash, trustHostedSources: true, refreshPersonalQuota: false });
      assert.deepEqual(
        trusted.payload.buckets.map((b) => [b.source, b.steps]).sort((a, b) => a[0].localeCompare(b[0])),
        [['cli', 2], ['orca', 8]],
      );
    }
  });
}

test('Orca cross-volume fallback uses the Windows runtime user profile', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'agy-volumes-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const user = join(home, 'runtime-profile');
  const dir = join(user, '.gemini', 'sessions', 'c'.repeat(32), 'conversations');
  mkdirSync(dir, { recursive: true });
  const otherVolume = user.toUpperCase().startsWith('Z:') ? 'Y:' : 'Z:';
  const roots = defaultConversationRoots(home, { platform: 'win32', env: {
    USERPROFILE: user, APPDATA: otherVolume + '/Roaming',
  } });
  assert.ok(roots.some((root) => root.dir === dir && root.source === 'orca'));
});

test('quiet-sqlite-warning suppresses Node 22 SQLite ExperimentalWarning without hiding other warnings or statically importing node:sqlite', async () => {
  const { loadSqliteAsync, loadSqliteSync, suppressSqliteExperimentalWarning } = await import(
    '../packages/core/src/quiet-sqlite-warning.mjs'
  );
  const emitted = [];
  const fakeProc = {
    emitWarning(warning, ...args) {
      emitted.push({ warning, args });
    },
  };
  assert.equal(suppressSqliteExperimentalWarning(fakeProc), true);
  // String-form, options-object-form, and Error-form SQLite ExperimentalWarnings are all suppressed
  fakeProc.emitWarning('SQLite is an experimental feature and might change at any time', 'ExperimentalWarning');
  fakeProc.emitWarning('SQLite is an experimental feature and might change at any time', { type: 'ExperimentalWarning' });
  const errWarn = new Error('SQLite is an experimental feature');
  errWarn.name = 'ExperimentalWarning';
  fakeProc.emitWarning(errWarn);
  assert.equal(emitted.length, 0);

  // Unrelated warnings must still pass through untouched
  fakeProc.emitWarning('Some other experimental feature', 'ExperimentalWarning');
  fakeProc.emitWarning('Deprecated API usage', 'DeprecationWarning');
  assert.equal(emitted.length, 2);

  // Lazy loaders both return working DatabaseSync
  assert.equal(typeof loadSqliteSync().DatabaseSync, 'function');
  assert.equal(typeof (await loadSqliteAsync()).DatabaseSync, 'function');

  // Ensure pending-sync.mjs, db-sqlite.mjs, and CLI entrypoints never use hoisted static `import ... from 'node:sqlite'`
  for (const rel of [
    'packages/cli/src/pending-sync.mjs',
    'packages/server-node/src/db-sqlite.mjs',
    'packages/cli/bin/agy-family.mjs',
    'packages/cli/src/cli-main.mjs',
    'packages/cli/src/statusline-hook.mjs',
  ]) {
    const src = readFileSync(join(process.cwd(), rel), 'utf8');
    assert.doesNotMatch(src, /^\s*import\s+[^\n]*['"]node:sqlite['"]/m, `${rel} must not statically import node:sqlite`);
  }
});

test('detectLocalActiveAccountHash & readLocalActiveEmailHint fall back to Windows Credential Manager for CLI-only installs (#15)', async (t) => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'agy-win-cred-'));
  t.after(() => rmSync(fakeHome, { recursive: true, force: true }));

  const sysRoot = join(fakeHome, 'Windows');
  const psDir = join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0');
  const appData = join(fakeHome, 'AppData', 'Roaming');
  const scopeDir = join(appData, 'antigravity');
  mkdirSync(psDir, { recursive: true });
  mkdirSync(scopeDir, { recursive: true });
  writeFileSync(join(psDir, 'powershell.exe'), 'stub', 'utf8');
  const scopePath = join(scopeDir, 'credential-user-scope');
  writeFileSync(scopePath, 'scope-v1', 'utf8');

  const winEnv = { SystemRoot: sysRoot, APPDATA: appData, PATH: '' };
  const makeJwt = (email) => {
    const hdr = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const body = Buffer.from(JSON.stringify({ email, sub: '12345' })).toString('base64url');
    return `${hdr}.${body}.sig`;
  };

  const familyEmail = 'wincli@gmail.com';
  const familyHash = hashEmailSha256(familyEmail);
  const personalEmail = 'personal@gmail.com';
  const personalHash = hashEmailSha256(personalEmail);
  const hexEmail = 'hexcli@gmail.com';
  const hexHash = hashEmailSha256(hexEmail);

  // Saved family vault exists on disk, but MUST NOT be used to spoof active-account detection.
  const vaultFile = familyQuotaAuthPath(fakeHome);
  mkdirSync(join(fakeHome, '.config', 'agy-family'), { recursive: true });
  writeFileSync(
    vaultFile,
    JSON.stringify({ version: 1, accounts: { [familyHash]: { accessToken: 'vault-at', refreshToken: 'vault-rt' } } }),
    'utf8',
  );

  let currentSecret = `go-keyring-base64:${Buffer.from(
    JSON.stringify({ token: { access_token: 'secret-at', refresh_token: 'secret-rt', id_token: makeJwt(familyEmail) } }),
  ).toString('base64')}`;
  let execCalls = 0;
  const mockExec = (bin, args, opts) => {
    execCalls += 1;
    assert.ok(String(bin).toLowerCase().endsWith('powershell.exe'));
    assert.equal(opts?.windowsHide, true);
    assert.ok(Array.isArray(args) && args.some((a) => String(a).includes('gemini:antigravity')));
    return currentSecret;
  };

  const t0 = 1_770_000_000_000;

  // 1. First read on Windows CLI-only (no app_storage.json, no state.vscdb, no ~/.gemini/*oauth-token)
  const first = await detectLocalActiveAccountHash({
    home: fakeHome,
    clientKind: 'cli',
    expectedEmailHash: familyHash,
    platform: 'win32',
    env: winEnv,
    now: t0,
    execFileSyncFn: mockExec,
  });
  assert.equal(first.emailHash, familyHash);
  assert.equal(first.source, 'windows-credential');
  assert.equal(first.bySource.cli, familyHash);
  assert.equal(execCalls, 1);

  // Cache stores SHA-256 hash only — zero plaintext emails or OAuth tokens on disk
  const cachePath = join(fakeHome, '.config', 'agy-family', 'active-account.json');
  const rawCache = readFileSync(cachePath, 'utf8');
  assert.ok(rawCache.includes(familyHash));
  assert.equal(rawCache.includes(familyEmail), false);
  assert.equal(rawCache.includes('secret-at'), false);
  assert.equal(rawCache.includes('secret-rt'), false);

  // 2. Subsequent hook read within 5-minute TTL with unchanged credential-user-scope hits cache (0 extra PowerShell calls)
  const cachedHit = await detectLocalActiveAccountHash({
    home: fakeHome,
    clientKind: 'cli',
    expectedEmailHash: familyHash,
    platform: 'win32',
    env: winEnv,
    now: t0 + 60_000,
    execFileSyncFn: mockExec,
  });
  assert.equal(cachedHit.emailHash, familyHash);
  assert.equal(cachedHit.source, 'windows-credential');
  assert.equal(execCalls, 1);

  // 3. Switching account updates credential-user-scope -> immediate cache invalidation & mismatch detection
  currentSecret = JSON.stringify({ id_token: makeJwt(personalEmail) });
  writeFileSync(scopePath, 'scope-v2-switched-account', 'utf8');
  const switched = await detectLocalActiveAccountHash({
    home: fakeHome,
    clientKind: 'cli',
    expectedEmailHash: familyHash,
    platform: 'win32',
    env: winEnv,
    now: t0 + 90_000,
    execFileSyncFn: mockExec,
  });
  assert.equal(switched.emailHash, personalHash);
  assert.equal(switched.source, 'windows-credential');
  assert.equal(execCalls, 2);

  // 4. freshSystemCredential=true (manual sync / --dry-run) bypasses cache even if scope file didn't change
  currentSecret = `go-keyring-encoded:${Buffer.from(JSON.stringify({ email: hexEmail }), 'utf8').toString('hex')}`;
  const forced = await detectLocalActiveAccountHash({
    home: fakeHome,
    clientKind: 'cli',
    expectedEmailHash: familyHash,
    platform: 'win32',
    env: winEnv,
    now: t0 + 95_000,
    freshSystemCredential: true,
    execFileSyncFn: mockExec,
  });
  assert.equal(forced.emailHash, hexHash);
  assert.equal(forced.source, 'windows-credential');
  assert.equal(execCalls, 3);

  // 5. Logged out (empty OS credential) must return none — never fall back to saved family-quota-auth.json vault
  currentSecret = '';
  const loggedOut = await detectLocalActiveAccountHash({
    home: fakeHome,
    clientKind: 'cli',
    expectedEmailHash: familyHash,
    platform: 'win32',
    env: winEnv,
    now: t0 + 100_000,
    freshSystemCredential: true,
    execFileSyncFn: mockExec,
  });
  assert.equal(loggedOut.emailHash, null);
  assert.equal(loggedOut.source, 'none');
  assert.equal(execCalls, 4);

  // 6. readLocalActiveEmailHint also resolves Windows Credential Manager for `agy-family ls` / `master status`
  currentSecret = JSON.stringify({ id_token: makeJwt(personalEmail) });
  const hint = readLocalActiveEmailHint({
    home: fakeHome,
    platform: 'win32',
    env: winEnv,
    execFileSyncFn: mockExec,
  });
  assert.equal(hint?.email, personalEmail);
  assert.equal(hint?.emailHash, personalHash);
  assert.equal(hint?.maskedEmail, maskEmailHint(personalEmail));
  assert.equal(hint?.source, 'windows-credential');
  assert.equal(execCalls, 5);

  // 7. macOS MUST NOT invoke OS Keychain by default (zero Keychain prompts)
  const darwinRes = await detectLocalActiveAccountHash({
    home: fakeHome,
    clientKind: 'cli',
    expectedEmailHash: familyHash,
    platform: 'darwin',
    env: {},
    now: t0 + 110_000,
    execFileSyncFn: () => {
      throw new Error('darwin must not read OS keychain by default');
    },
  });
  assert.equal(darwinRes.emailHash, null);
  assert.equal(darwinRes.source, 'none');
});

test('extractLocalSubscriptionQuota never leaks Account A quota into Board B when master.json has empty emailHash', () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'agf-quota-iso-'));
  try {
    const cfgDir = join(fakeHome, '.config', 'agy-family');
    mkdirSync(cfgDir, { recursive: true });
    const now = Date.UTC(2026, 11, 12, 10, 0, 0);
    const hashA = hashEmailSha256('account.a@gmail.com');
    const hashB = hashEmailSha256('account.b@gmail.com');

    // Unbound master.json (empty emailHash) + quota cache holding Account A's slot
    writeFileSync(join(cfgDir, 'master.json'), JSON.stringify({ emailHash: '', maskedEmail: '', boundAt: now }));
    writeFileSync(
      join(cfgDir, 'quota-cache.json'),
      JSON.stringify({
        lastAccountKey: hashA,
        accounts: {
          [hashA]: {
            emailHash: hashA,
            accountLabel: 'ac***@gmail.com',
            planTier: 'Google AI Ultra',
            observedAt: now - 10_000,
            buckets: { 'gemini-weekly': { remainingFraction: 0.75, observedAt: now - 10_000 } },
          },
        },
      }),
    );

    // Syncing to Board B (bound to hashB) MUST NOT receive Account A's quota or emailHash!
    const leakCheck = extractLocalSubscriptionQuota({ home: fakeHome, expectedEmailHash: hashB, now });
    assert.equal(leakCheck, null, 'Account A quota must never leak into Board B');

    // Syncing to Board A (bound to hashA) still receives Account A's quota via Priority 2!
    const validA = extractLocalSubscriptionQuota({ home: fakeHome, expectedEmailHash: hashA, now });
    assert.ok(validA);
    assert.equal(validA.emailHash, hashA);
    assert.equal(validA.buckets['gemini-weekly'].remainingFraction, 0.75);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('Antigravity 2.x standalone IDE state.vscdb detection, Desktop App coexistence, and ls email hint (#19)', async (t) => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'agf-ide2x-'));
  t.after(() => rmSync(fakeHome, { recursive: true, force: true }));

  // 1. defaultIdeStateDbPaths puts Antigravity IDE (2.x) ahead of Antigravity (1.x) on all platforms
  const darwinPaths = defaultIdeStateDbPaths({ home: '/Users/alice', platform: 'darwin', env: {} });
  assert.deepEqual(darwinPaths, [
    join('/Users/alice', 'Library', 'Application Support', 'Antigravity IDE', 'User', 'globalStorage', 'state.vscdb'),
    join('/Users/alice', 'Library', 'Application Support', 'Antigravity', 'User', 'globalStorage', 'state.vscdb'),
  ]);
  const winPaths = defaultIdeStateDbPaths({
    home: '/Users/alice',
    platform: 'win32',
    env: { APPDATA: '/Users/alice/AppData/Roaming' },
  });
  assert.deepEqual(winPaths, [
    join('/Users/alice/AppData/Roaming', 'Antigravity IDE', 'User', 'globalStorage', 'state.vscdb'),
    join('/Users/alice/AppData/Roaming', 'Antigravity', 'User', 'globalStorage', 'state.vscdb'),
  ]);
  const linuxPaths = defaultIdeStateDbPaths({
    home: '/home/alice',
    platform: 'linux',
    env: { XDG_CONFIG_HOME: '/home/alice/.cfg' },
  });
  assert.deepEqual(linuxPaths, [
    join('/home/alice/.cfg', 'Antigravity IDE', 'User', 'globalStorage', 'state.vscdb'),
    join('/home/alice/.cfg', 'Antigravity', 'User', 'globalStorage', 'state.vscdb'),
  ]);

  // 2. extractEmailFromIdeStateValues supports 2.x TEXT/BLOB, 1.x fallback, and prefers 2.x on upgraded DBs
  const blobPayload = Buffer.from(
    JSON.stringify({ 'antigravity-storage': { 'agy.onboarding.lastLoginUsername': 'Ide.Family@gmail.com' } }),
    'utf8',
  );
  assert.equal(
    extractEmailFromIdeStateValues((k) => (k === 'google.google-antigravity' ? blobPayload : null)),
    'ide.family@gmail.com',
  );
  assert.equal(
    extractEmailFromIdeStateValues((k) =>
      k === 'google.google-antigravity'
        ? JSON.stringify({ 'antigravity-storage': { 'agy.auth.email': 'auth.fallback@gmail.com' } })
        : k === 'antigravityAuthStatus'
          ? JSON.stringify({ email: 'legacy.1x@gmail.com' })
          : null,
    ),
    'auth.fallback@gmail.com',
    '2.x extension state must win over stale 1.x antigravityAuthStatus',
  );
  assert.equal(
    extractEmailFromIdeStateValues((k) =>
      k === 'antigravityAuthStatus' ? JSON.stringify({ account: { email: 'legacy.1x@gmail.com' } }) : null,
    ),
    'legacy.1x@gmail.com',
  );

  // 3. Real SQLite state.vscdb under Antigravity IDE/User/globalStorage/state.vscdb (BLOB value)
  const familyEmail = 'ide.family@gmail.com';
  const personalEmail = 'stale.desktop@gmail.com';
  const familyHash = hashEmailSha256(familyEmail);
  const personalHash = hashEmailSha256(personalEmail);

  const ideDbPath = join(
    fakeHome,
    'Library',
    'Application Support',
    'Antigravity IDE',
    'User',
    'globalStorage',
    'state.vscdb',
  );
  mkdirSync(join(fakeHome, 'Library', 'Application Support', 'Antigravity IDE', 'User', 'globalStorage'), {
    recursive: true,
  });
  const ideDb = new DatabaseSync(ideDbPath);
  ideDb.exec('CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
  ideDb
    .prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)')
    .run('google.google-antigravity', blobPayload);
  ideDb.close();

  assert.equal(await readEmailFromIdeStateDb(ideDbPath), familyEmail);
  assert.equal(readEmailFromIdeStateDbSync(ideDbPath), familyEmail);

  // 4. Pure Antigravity 2.x IDE install (no CLI token, no Desktop App app_storage.json)
  const pureIde = await detectLocalActiveAccountHash({
    home: fakeHome,
    clientKind: 'cli',
    expectedEmailHash: familyHash,
    platform: 'darwin',
    env: {},
  });
  assert.equal(pureIde.emailHash, familyHash);
  assert.equal(pureIde.source, 'ide-state');
  assert.equal(pureIde.bySource.desktop, familyHash);
  assert.equal(pureIde.bySource.ide, familyHash);
  assert.equal(pureIde.bySource.desktopApp, null);

  const pureHint = readLocalActiveEmailHint({ home: fakeHome, platform: 'darwin', env: {} });
  assert.equal(pureHint?.email, familyEmail);
  assert.equal(pureHint?.source, 'ide-state');

  // 5. Stale Desktop App (personal account) + active Antigravity 2.x IDE (bound family account):
  //    must resolve verified from ide-state instead of marking mismatch!
  const desktopAppPath = join(fakeHome, 'Library', 'Application Support', 'Antigravity', 'app_storage.json');
  mkdirSync(join(fakeHome, 'Library', 'Application Support', 'Antigravity'), { recursive: true });
  writeFileSync(desktopAppPath, JSON.stringify({ 'agy.onboarding.lastLoginUsername': personalEmail }));
  const olderSec = Math.floor(Date.now() / 1000) - 600;
  const newerSec = olderSec + 300;
  utimesSync(desktopAppPath, olderSec, olderSec);
  utimesSync(ideDbPath, newerSec, newerSec);

  const coexIdeFamily = await detectLocalActiveAccountHash({
    home: fakeHome,
    clientKind: 'cli',
    expectedEmailHash: familyHash,
    platform: 'darwin',
    env: {},
  });
  assert.equal(coexIdeFamily.emailHash, familyHash);
  assert.equal(coexIdeFamily.source, 'ide-state');
  assert.equal(coexIdeFamily.bySource.desktop, familyHash);
  assert.equal(coexIdeFamily.bySource.desktopApp, personalHash);
  assert.equal(coexIdeFamily.bySource.ide, familyHash);

  const attr = applyAccountAttributionFilter(
    [{ hourMs: Date.UTC(2026, 11, 12, 10, 0, 0), source: 'desktop', model: 'Gemini 4 Neon', inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0, thinkingTokens: 0, steps: 1 }],
    { expectedEmailHash: familyHash, activeEmailHash: coexIdeFamily.emailHash, activeBySource: coexIdeFamily.bySource },
  );
  assert.equal(attr.accountStatus, 'verified');
  assert.equal(attr.pausedByMismatch, false);
  assert.equal(attr.buckets.length, 1);

  // readLocalActiveEmailHint also prefers the newer Antigravity 2.x IDE login over stale Desktop App
  const fresherHint = readLocalActiveEmailHint({ home: fakeHome, platform: 'darwin', env: {} });
  assert.equal(fresherHint?.email, familyEmail);
  assert.equal(fresherHint?.source, 'ide-state');

  // 6. Reverse: Desktop App has bound family account while Antigravity 2.x IDE has personal account
  const coexDesktopFamily = await detectLocalActiveAccountHash({
    home: fakeHome,
    clientKind: 'cli',
    expectedEmailHash: personalHash,
    platform: 'darwin',
    env: {},
  });
  assert.equal(coexDesktopFamily.emailHash, personalHash);
  assert.equal(coexDesktopFamily.source, 'desktop-app-storage');
  assert.equal(coexDesktopFamily.bySource.desktop, personalHash);
  assert.equal(coexDesktopFamily.bySource.desktopApp, personalHash);
  assert.equal(coexDesktopFamily.bySource.ide, familyHash);
});

test('t3code and acp forked conversation DBs deduplicate inherited steps, generate fingerprints, and survive parent removal (#26)', async (t) => {
  const { SCAN_CACHE_VERSION } = await import('../packages/core/src/scanner.mjs');
  const home = mkdtempSync(join(tmpdir(), 'agy-t3-fork-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const slot = 'a'.repeat(64);
  const t3Dir = join(home, '.t3', 'userdata', 'providers', 'antigravity', slot, 'antigravity-acp', 'conversations');
  const acpDir = join(home, '.gemini', 'antigravity-acp', 'conversations');
  mkdirSync(t3Dir, { recursive: true });
  mkdirSync(acpDir, { recursive: true });

  // The assertions expect one hourly bucket per source. Keep all 50 seconds
  // of fixture steps in the final minute of the previous complete hour.
  const now = Math.floor(Date.now() / 3_600_000) * 3_600_000 - 60_000;
  let seq = 1;
  const appendSteps = (dbPath, count, startOffsetMs = 0) => {
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE IF NOT EXISTS steps (step_type INTEGER, status INTEGER, metadata BLOB)');
    const stmt = db.prepare('INSERT INTO steps VALUES (15, 3, ?)');
    for (let i = 0; i < count; i++) {
      stmt.run(makeStepMetadata({ tsMs: now + startOffsetMs + i * 1000, input: 1000 + seq++, output: 200, cacheRead: 5000 }));
    }
    db.close();
  };

  // Multi-level T3 Code fork chain mirroring #26:
  //   parent (3 steps) -> fork1 (+1 = 4)
  //                    -> fork2 (+2 = 5) -> fork3 (+2 = 7)
  // Raw sum across 4 DBs = 19 steps; deduplicated real usage = 3 + 1 + 2 + 2 = 8 steps.
  const parent = join(t3Dir, 'z-parent.db');
  const fork1 = join(t3Dir, 'm-fork1.db');
  const fork2 = join(t3Dir, 'b-fork2.db');
  const fork3 = join(t3Dir, 'a-fork3.db');

  appendSteps(parent, 3, 0);
  writeFileSync(fork1, readFileSync(parent));
  appendSteps(fork1, 1, 10_000);
  writeFileSync(fork2, readFileSync(parent));
  appendSteps(fork2, 2, 20_000);
  writeFileSync(fork3, readFileSync(fork2));
  appendSteps(fork3, 2, 30_000);

  // Also test standalone ACP fork: parent (2) -> fork (+1 = 3), deduplicated = 3 steps.
  const acpParent = join(acpDir, 'parent.db');
  const acpFork = join(acpDir, 'fork.db');
  appendSteps(acpParent, 2, 40_000);
  writeFileSync(acpFork, readFileSync(acpParent));
  appendSteps(acpFork, 1, 50_000);

  const roots = [
    { source: 't3code', rootId: 'userdata/' + slot, dir: t3Dir },
    { source: 'acp', rootId: 'default', dir: acpDir },
  ];

  // 1. Cold scan deduplicates both t3code (19 -> 8) and acp (5 -> 3), with 22-char fingerprints on every DB.
  const cold = await scanLocalUsage({ home, roots });
  assert.equal(cold.entries.filter((e) => e.source === 't3code').length, 8);
  assert.equal(cold.entries.filter((e) => e.source === 'acp').length, 3);
  assert.equal(cold.odometer.allTimeSteps, 11);
  for (const fp of [parent, fork1, fork2, fork3, acpParent, acpFork]) {
    assert.equal(cold.nextCache[fp].v, SCAN_CACHE_VERSION);
    assert.equal(cold.nextCache[fp].fingerprints.length, cold.nextCache[fp].entries.length);
    assert.equal(cold.nextCache[fp].fingerprints[0].length, 22);
  }
  const visitedDigests = [];
  cold.visitCountedSteps((_entry, _session, _file, digest) => visitedDigests.push(digest));
  assert.equal(visitedDigests.length, 11);
  assert.ok(visitedDigests.every((d) => typeof d === 'string' && d.length === 22));

  // 2. Cached rescan stays deduplicated without mutating previous cache records.
  const cachedRes = await scanLocalUsage({ home, roots, fileCache: cold.nextCache });
  assert.equal(cachedRes.cachedDbs, 6);
  assert.equal(cachedRes.entries.filter((e) => e.source === 't3code').length, 8);
  assert.equal(cachedRes.entries.filter((e) => e.source === 'acp').length, 3);

  // 3. Upgrade from v6 cache (missing t3code/acp fingerprints) rebuilds fingerprints and deduplicates cleanly.
  const v6Cache = JSON.parse(JSON.stringify(cold.nextCache));
  for (const item of Object.values(v6Cache)) {
    item.v = 6;
    delete item.fingerprints;
  }
  const upgraded = await scanLocalUsage({ home, roots, fileCache: v6Cache });
  assert.equal(upgraded.scannedDbs, 6);
  assert.equal(upgraded.entries.filter((e) => e.source === 't3code').length, 8);
  assert.equal(upgraded.entries.filter((e) => e.source === 'acp').length, 3);

  // 4. Deleting the parent DB while forked copies survive keeps all 8 unique t3code steps intact.
  rmSync(parent);
  const afterParentRemoved = await scanLocalUsage({ home, roots, fileCache: upgraded.nextCache });
  assert.equal(afterParentRemoved.entries.filter((e) => e.source === 't3code').length, 8);

  // 5. buildSyncPayload reports the deduplicated hourly bucket step totals (t3code=8, acp=3).
  const built = await buildSyncPayload({
    home,
    roots,
    now: now + 60_000,
    fileCache: afterParentRemoved.nextCache,
    refreshPersonalQuota: false,
    activeEmailHash: 'c'.repeat(64),
  });
  assert.deepEqual(
    built.payload.buckets.map((b) => [b.source, b.steps]),
    [['acp', 3], ['t3code', 8]],
  );
});

test('v0.7.11 client P0-2, P0-4 & P2-10: Windows statusLine tap, Desktop App vs 2.x IDE source split, antigravity-cli token, expired bucket prune, and clock-jump guard', async (t) => {
  const {
    buildStatusLineTapCommand,
    isManagedStatusLineCommand,
    installStatusLineTap,
    uninstallStatusLineTap,
    inspectStatusLineTap,
    ingestStatusLineQuotaPayload,
    extractLocalSubscriptionQuota,
    readLocalAntigravityCredential,
    claimAutoSyncSlot,
  } = await import('../packages/core/src/index.mjs');
  const { DatabaseSync } = await import('node:sqlite');

  // 1. P0-2: Windows statusLine command uses argv replacement (not argv.push) and auto-heals legacy broken commands
  const winCmd = buildStatusLineTapCommand('C:\\Program Files\\nodejs\\node.exe', 'C:\\Users\\Alice\\agy-family.mjs', 'win32');
  assert.ok(winCmd.includes("process.argv=['node','agy-family','hook-run','statusline']"));
  assert.equal(isManagedStatusLineCommand(winCmd), true);

  const legacyBrokenWinCmd =
    'call "C:\\Program Files\\nodejs\\node.exe" -e "process.argv.push(\'hook-run\',\'statusline\');import(Buffer.from(\'ZmlsZTovLy9DOi9hZ3ktZmFtaWx5Lm1qcw==\',\'base64\').toString())"';
  assert.equal(isManagedStatusLineCommand(legacyBrokenWinCmd), true, 'must recognize legacy broken Windows statusLine command');

  const slHome = mkdtempSync(join(tmpdir(), 'agf-win-sl-'));
  t.after(() => rmSync(slHome, { recursive: true, force: true }));
  const agySettingsDir = join(slHome, '.gemini', 'antigravity-cli');
  const agfCfgDir = join(slHome, '.config', 'agy-family');
  mkdirSync(agySettingsDir, { recursive: true });
  mkdirSync(agfCfgDir, { recursive: true });
  // Simulate corrupted legacy install where both settings.json and statusline-chain.json held the broken tap
  writeFileSync(
    join(agySettingsDir, 'settings.json'),
    JSON.stringify({ statusLine: { type: 'command', command: legacyBrokenWinCmd, enabled: true } }),
  );
  writeFileSync(
    join(agfCfgDir, 'statusline-chain.json'),
    JSON.stringify({ command: legacyBrokenWinCmd, enabled: true, type: 'command' }),
  );
  const healed = installStatusLineTap({
    home: slHome,
    executable: 'C:\\nodejs\\node.exe',
    cliPath: 'C:\\Users\\Alice\\agy-family.mjs',
    platform: 'win32',
  });
  assert.equal(healed.chained, false, 'corrupted self-chain must be auto-healed rather than re-chained');
  assert.equal(inspectStatusLineTap({ home: slHome }).installed, true);
  assert.equal(inspectStatusLineTap({ home: slHome }).chained, false);
  const removed = uninstallStatusLineTap({ home: slHome });
  assert.equal(removed.restored, true);
  assert.equal(JSON.parse(readFileSync(join(agySettingsDir, 'settings.json'), 'utf8')).statusLine, undefined);

  // 2. P0-4: Coexisting Desktop App (`personal`) + Antigravity 2.x IDE (`family`) in the SAME hour & model
  const coexHome = mkdtempSync(join(tmpdir(), 'agf-coex-split-'));
  t.after(() => rmSync(coexHome, { recursive: true, force: true }));
  const famEmail = 'family-coex@gmail.com';
  const perEmail = 'personal-coex@gmail.com';
  const famHash = hashEmailSha256(famEmail);
  const perHash = hashEmailSha256(perEmail);

  const appDir = join(coexHome, '.gemini', 'antigravity', 'conversations');
  const ideDir = join(coexHome, '.gemini', 'antigravity-ide', 'conversations');
  mkdirSync(appDir, { recursive: true });
  mkdirSync(ideDir, { recursive: true });

  const now = Date.now();
  const hourTs = Math.floor(now / 3_600_000) * 3_600_000 + 60_000;
  const writeStepDb = (dbPath, inputTokens) => {
    const d = new DatabaseSync(dbPath);
    d.exec('CREATE TABLE steps (step_type INTEGER, status INTEGER, metadata BLOB)');
    const meta = makeStepMetadata({ tsMs: hourTs, input: inputTokens, output: 1000, cacheRead: 0 });
    d.prepare('INSERT INTO steps VALUES (15, 3, ?)').run(meta);
    d.close();
  };
  writeStepDb(join(appDir, 'app1.db'), 80_000);
  writeStepDb(join(ideDir, 'ide1.db'), 30_000);

  // Desktop App signed into personal account (`app_storage.json`), 2.x IDE signed into family account (`state.vscdb`)
  const appSupportDir =
    process.platform === 'darwin'
      ? join(coexHome, 'Library', 'Application Support', 'Antigravity')
      : process.platform === 'win32'
        ? join(process.env.APPDATA || join(coexHome, 'AppData', 'Roaming'), 'Antigravity')
        : join(coexHome, '.config', 'Antigravity');
  // Test directly via applyAccountAttributionFilter + scanner tagging so it's 100% OS-independent
  const scan = await scanLocalUsage({
    home: coexHome,
    roots: [
      { source: 'desktop', dir: appDir },
      { source: 'desktop', rootId: 'ide', dir: ideDir },
    ],
  });
  assert.equal(scan.entries.length, 2);
  assert.equal(scan.entries.find((e) => e.input === 80_000).surface, 'desktopApp');
  assert.equal(scan.entries.find((e) => e.input === 30_000).surface, 'ide');

  const rawBuckets = aggregateHourlyBuckets(scan.entries, { now, preserveSurface: true });
  assert.equal(rawBuckets.length, 2, 'preserveSurface must keep desktopApp and ide separate before attribution');

  // Board A (family): keeps ONLY ide (30k), excludes desktopApp (80k)
  const boardA = applyAccountAttributionFilter(rawBuckets, {
    expectedEmailHash: famHash,
    activeEmailHash: famHash,
    activeBySource: { desktop: famHash, desktopApp: perHash, ide: famHash, cli: null },
    now,
  });
  assert.equal(boardA.buckets.length, 1);
  assert.equal(boardA.buckets[0].source, 'desktop');
  assert.equal(boardA.buckets[0].surface, undefined, 'output buckets must strip internal surface tag');
  assert.equal(boardA.buckets[0].inputTokens, 30_000, 'personal Desktop App usage must NOT leak into family board');

  // Board B (personal, multi-group): keeps ONLY desktopApp (80k), excludes ide (30k) -> zero double-billing!
  const boardB = applyAccountAttributionFilter(rawBuckets, {
    expectedEmailHash: perHash,
    activeEmailHash: perHash,
    activeBySource: { desktop: perHash, desktopApp: perHash, ide: famHash, cli: null },
    now,
  });
  assert.equal(boardB.buckets.length, 1);
  assert.equal(boardB.buckets[0].inputTokens, 80_000, 'multi-group Board B must only bill Desktop App usage');

  // Same account on both Desktop App & 2.x IDE merges cleanly into one `desktop` bucket (110k)
  const bothSame = applyAccountAttributionFilter(rawBuckets, {
    expectedEmailHash: famHash,
    activeEmailHash: famHash,
    activeBySource: { desktop: famHash, desktopApp: famHash, ide: famHash, cli: null },
    now,
  });
  assert.equal(bothSame.buckets.length, 1);
  assert.equal(bothSame.buckets[0].inputTokens, 110_000);

  // 3. P2-10: antigravity-cli/antigravity-oauth-token fallback + expired bucket prune + MAX_CACHE_AGE_MS + clock jump
  const cliTokDir = join(coexHome, '.gemini', 'antigravity-cli');
  mkdirSync(cliTokDir, { recursive: true });
  const fakeJwt = `hdr.${Buffer.from(JSON.stringify({ email: famEmail })).toString('base64url')}.sig`;
  writeFileSync(
    join(cliTokDir, 'antigravity-oauth-token'),
    JSON.stringify({ access_token: 'ya29.test', refresh_token: '1//test', id_token: fakeJwt }),
  );
  const cred = readLocalAntigravityCredential({ home: coexHome, readKeyring: false, expectedEmailHash: famHash });
  assert.equal(cred?.emailHash, famHash, 'must read antigravity-cli/antigravity-oauth-token');

  // Expired cached bucket omitted by fresh payload must be dropped, and stale >6h cache returns null
  ingestStatusLineQuotaPayload(
    {
      emailHash: famHash,
      quota: {
        'gemini-5h': { remaining_fraction: 0.4, reset_time: new Date(now - 60_000).toISOString() },
        'gemini-weekly': { remaining_fraction: 0.8, reset_time: new Date(now + 3 * 86_400_000).toISOString() },
      },
    },
    { home: coexHome, now: now - 300_000 },
  );
  ingestStatusLineQuotaPayload(
    {
      emailHash: famHash,
      quota: {
        'gemini-weekly': { remaining_fraction: 0.78, reset_time: new Date(now + 3 * 86_400_000).toISOString() },
      },
    },
    { home: coexHome, now },
  );
  const freshQ = extractLocalSubscriptionQuota({ home: coexHome, expectedEmailHash: famHash, now });
  assert.equal(freshQ.buckets['gemini-5h'], undefined, 'expired cached bucket omitted by fresh payload must not be preserved');
  assert.equal(freshQ.buckets['gemini-weekly'].remainingFraction, 0.78);
  const staleQ = extractLocalSubscriptionQuota({ home: coexHome, expectedEmailHash: famHash, now: now + 7 * 3_600_000 });
  assert.equal(staleQ, null, 'cache older than MAX_CACHE_AGE_MS (6h) must return null');

  // Backward clock jump must not freeze auto-sync slot OR leave future lastCompletedAt causing sync storm (Audit #6)
  const { noteAutoSyncCompleted, msUntilNextAutoSync } = await import('../packages/core/src/index.mjs');
  claimAutoSyncSlot({ home: coexHome, now: now + 600_000 });
  noteAutoSyncCompleted({ home: coexHome, now: now + 600_000 });
  const afterBackJump = claimAutoSyncSlot({ home: coexHome, now });
  assert.equal(afterBackJump.claimed, true, 'backward clock jump must not freeze auto-sync');
  const immediateRetry = claimAutoSyncSlot({ home: coexHome, now: now + 1000 });
  assert.equal(immediateRetry.claimed, false, 'Audit #6: after backward clock recovery, next turn 1s later must throttle cleanly (no storm)');
  assert.ok(msUntilNextAutoSync({ home: coexHome, now: now + 1000 }) > 0, 'Audit #6: msUntilNextAutoSync must be positive after recovery');
  assert.ok(appSupportDir.length > 0);
});

test('scanLocalUsage invalidates warm cache when a symlinked DB accumulates uncheckpointed target -wal frames', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-family-symwal-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const convDir = join(root, 'conversations');
  const extDir = join(root, 'external-target');
  mkdirSync(convDir, { recursive: true });
  mkdirSync(extDir, { recursive: true });

  const now = Date.UTC(2026, 11, 17, 10, 0, 0);
  const ts1 = Date.UTC(2026, 11, 17, 9, 10, 0);
  const ts2 = Date.UTC(2026, 11, 17, 9, 25, 0);
  const realDbPath = join(extDir, 'target-conv.db');
  const linkDbPath = join(convDir, 'linked-conv.db');

  const db = new DatabaseSync(realDbPath);
  db.exec('PRAGMA journal_mode = WAL; CREATE TABLE steps (step_type INTEGER, status INTEGER, metadata BLOB);');
  db.prepare('INSERT INTO steps (step_type, status, metadata) VALUES (?, ?, ?)').run(
    15,
    3,
    makeStepMetadata({ tsMs: ts1, modelEnum: 1535, input: 10_000, output: 1_000, cacheRead: 0 }),
  );

  try {
    symlinkSync(realDbPath, linkDbPath);
  } catch (err) {
    db.close();
    if (process.platform === 'win32' && (err.code === 'EPERM' || err.code === 'EACCES')) return;
    throw err;
  }

  try {
    const roots = [{ source: 'cli', dir: convDir }];
    const scan1 = await scanLocalUsage({ roots, now, fileCache: {} });
    assert.equal(scan1.cacheDirty, true);
    assert.equal(scan1.odometer.allTimeSteps, 1);

    const scan2 = await scanLocalUsage({ roots, now, fileCache: scan1.nextCache });
    assert.equal(scan2.cacheDirty, false);
    assert.equal(scan2.odometer.allTimeSteps, 1);

    // Append another step while keeping WAL uncheckpointed (`target-conv.db-wal` grows in `extDir`, not `convDir`)
    db.prepare('INSERT INTO steps (step_type, status, metadata) VALUES (?, ?, ?)').run(
      15,
      3,
      makeStepMetadata({ tsMs: ts2, modelEnum: 1535, input: 25_000, output: 2_500, cacheRead: 0 }),
    );

    const scan3 = await scanLocalUsage({ roots, now, fileCache: scan2.nextCache });
    assert.equal(scan3.cacheDirty, true, 'warm scan must detect target -wal growth through symlink');
    assert.equal(scan3.odometer.allTimeSteps, 2);
    assert.equal(scan3.odometer.allTimeTokens, 38_500);
  } finally {
    db.close();
  }
});

test('#43: buildSyncPayload resamples live clock after scanLocalUsage and never lets stale Desktop app_storage poison CLI attribution', async (t) => {
  const {
    ingestStatusLineQuotaPayload,
    defaultDesktopAppStoragePaths,
    writeActiveAccountCache,
  } = await import('../packages/core/src/index.mjs');
  const home = mkdtempSync(join(tmpdir(), 'agf-43-race-'));
  t.after(() => {
    try {
      rmSync(home, { recursive: true, force: true });
    } catch {}
  });

  const familyEmail = 'fam.cli43@example.test';
  const staleDesktopEmail = 'other.groupb@example.test';
  const familyHash = hashEmailSha256(familyEmail);
  const staleDesktopHash = hashEmailSha256(staleDesktopEmail);

  // Desktop App (`app_storage.json`) holds a stale different account (e.g. another family group or personal email)
  const appStorageFile = defaultDesktopAppStoragePaths({ home })[0];
  mkdirSync(join(appStorageFile, '..'), { recursive: true });
  writeFileSync(appStorageFile, JSON.stringify({ 'agy.onboarding.lastLoginUsername': staleDesktopEmail }));

  const cliConvDir = join(home, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(cliConvDir, { recursive: true });
  writeFileSync(join(cliConvDir, 'live-cli.db'), 'sqlite-fixture');

  // 1. Mid-scan statusline write (`observedAt > scanStartNow`): must NOT be discarded as "from the future"!
  let midScanWroteAt = 0;
  const slowReader = {
    readStepMetadata() {
      const start = Date.now();
      while (Date.now() - start < 15) {
        // Busy-wait 15ms so statusline observedAt is strictly greater than buildSyncPayload entry Date.now().
      }
      midScanWroteAt = Date.now();
      writeActiveAccountCache(familyHash, { home, slot: 'cli', source: 'statusline', now: midScanWroteAt });
      ingestStatusLineQuotaPayload(
        {
          email: familyEmail,
          quota: { 'gemini-weekly': { remaining_fraction: 0.64 } },
        },
        { home, now: midScanWroteAt },
      );
      return [makeStepMetadata({ tsMs: midScanWroteAt - 1000, modelEnum: 1535, input: 12_000, output: 1_200, cacheRead: 0 })];
    },
  };

  const synced = await buildSyncPayload({
    deviceId: 'dev_43',
    clientKind: 'cli',
    home,
    roots: [{ source: 'cli', dir: cliConvDir }],
    reader: slowReader,
    expectedEmailHash: familyHash,
    refreshPersonalQuota: false,
    readKeyring: false,
  });

  assert.equal(synced.payload.account.status, 'verified', 'mid-scan statusline refresh must remain valid after scan completes');
  assert.equal(synced.payload.buckets.length, 1, 'active CLI turn must not be falsely excluded');
  assert.equal(synced.payload.buckets[0].inputTokens, 12_000);
  assert.equal(synced.payload.subscriptionQuota?.buckets?.['gemini-weekly']?.remainingFraction, 0.64);
  assert.deepEqual(synced.nextAccountLedger.excluded, {});

  // 2. Even when CLI identity cache is completely absent, stale Desktop `app_storage.json` MUST NOT populate `bySource.cli`
  //    (preventing single-group permanent `excluded` loss and multi-group cross-board CLI leakage),
  //    while Desktop-only `primaryHash` & `bySource.desktop` remain intact!
  rmSync(join(home, '.config', 'agy-family', 'active-account.json'), { force: true });
  const noCliDet = await detectLocalActiveAccountHash({
    home,
    clientKind: 'cli',
    readSystemCredential: false,
    persistCache: false,
  });
  assert.equal(noCliDet.emailHash, staleDesktopHash, 'Desktop-only primaryHash remains intact');
  assert.equal(noCliDet.bySource.desktop, staleDesktopHash);
  assert.equal(noCliDet.bySource.cli, null, 'bySource.cli must not borrow Desktop ideHash');

  const curHourStart = Math.floor(Date.now() / 3_600_000) * 3_600_000;
  const baseTs = Math.max(curHourStart + 1000, Date.now() - 2000);
  const otherBoardSync = await buildSyncPayload({
    deviceId: 'dev_43',
    clientKind: 'cli',
    home,
    roots: [{ source: 'cli', dir: cliConvDir }],
    reader: {
      readStepMetadata: () => [makeStepMetadata({ tsMs: baseTs, modelEnum: 1535, input: 12_000, output: 1_200, cacheRead: 0 })],
    },
    expectedEmailHash: familyHash,
    refreshPersonalQuota: false,
    readKeyring: false,
    persistCache: false,
  });
  assert.deepEqual(otherBoardSync.nextAccountLedger.excluded, {}, 'stale Desktop account must never write CLI steps into excluded');
  assert.equal(otherBoardSync.payload.account.status, 'unknown', 'unverified CLI buckets under Desktop mismatch must report unknown, never forged verified');
  assert.equal(otherBoardSync.payload.account.emailHash, null, 'must never forge bound emailHash when never detected on machine');
  assert.equal(otherBoardSync.payload.usageThroughAt, undefined, 'must withhold coverage watermark on unknown status');

  // Verify pushClientSync against a real server response (`usageThroughAt: null`) marks `usageSyncComplete: true`
  // so `drain-pending` does not loop every 15m while wire `usageThroughAt` stays withheld!
  const { pushClientSync } = await import('../packages/cli/src/client-state.mjs');
  const pushUnknownRes = await pushClientSync({
    home,
    cfg: { url: 'https://fam43.example.test', token: 'agf_43', memberId: 'mem_43', expectedEmailHash: familyHash },
    ...otherBoardSync,
    fetchFn: async (_url, opts) => {
      const sent = JSON.parse(opts.body);
      assert.equal(sent.usageThroughAt, undefined);
      return Response.json({ ok: true, acceptedBuckets: sent.buckets.length, usageThroughAt: null });
    },
  });
  assert.equal(pushUnknownRes.usageSyncComplete, true, 'withheld identity coverage must still complete drain-pending');

  // Consecutive 2nd turn in the same hour under the same unverified state MUST remain `unknown` (never flip to forged `verified`)
  const otherBoardSync2 = await buildSyncPayload({
    deviceId: 'dev_43',
    clientKind: 'cli',
    home,
    roots: [{ source: 'cli', dir: cliConvDir }],
    reader: {
      readStepMetadata: () => [
        makeStepMetadata({ tsMs: baseTs, modelEnum: 1535, input: 12_000, output: 1_200, cacheRead: 0 }),
        makeStepMetadata({ tsMs: baseTs + 500, modelEnum: 1535, input: 6_000, output: 600, cacheRead: 0 }),
      ],
    },
    expectedEmailHash: familyHash,
    accountLedger: otherBoardSync.nextAccountLedger,
    syncedHashes: otherBoardSync.nextSyncedHashes,
    refreshPersonalQuota: false,
    readKeyring: false,
    persistCache: false,
  });
  assert.equal(otherBoardSync2.payload.account.status, 'unknown', '2nd unverified turn must still report unknown');
  assert.equal(otherBoardSync2.payload.account.emailHash, null);
  assert.equal(otherBoardSync2.payload.usageThroughAt, undefined);

  // 3. Multi-group (#17) cross-board protection: when 2 memberships exist and CLI identity is unknown while Desktop = Group B,
  //    Group B must NEVER claim unattributed CLI deltas, and Group A receives 100% once CLI identity resolves!
  const stepTs = Date.now() - 1000;
  const fixedReader = {
    readStepMetadata: () => [makeStepMetadata({ tsMs: stepTs, modelEnum: 1535, input: 15_000, output: 1_500, cacheRead: 0 })],
  };
  const mgGroupB = await buildSyncPayload({
    deviceId: 'dev_43',
    clientKind: 'cli',
    home,
    roots: [{ source: 'cli', dir: cliConvDir }],
    reader: fixedReader,
    expectedEmailHash: staleDesktopHash,
    multiGroup: true,
    refreshPersonalQuota: false,
    readKeyring: false,
    persistCache: false,
  });
  assert.equal(mgGroupB.payload.buckets.length, 0, 'Group B must not steal unverified CLI steps from Desktop login');
  assert.equal(mgGroupB.payload.usageThroughAt, undefined, 'deferred unknown surface withholds multi-group coverage');

  const mgGroupADeferred = await buildSyncPayload({
    deviceId: 'dev_43',
    clientKind: 'cli',
    home,
    roots: [{ source: 'cli', dir: cliConvDir }],
    reader: fixedReader,
    expectedEmailHash: familyHash,
    multiGroup: true,
    refreshPersonalQuota: false,
    readKeyring: false,
    persistCache: false,
  });
  assert.equal(mgGroupADeferred.payload.buckets.length, 0);
  assert.deepEqual(mgGroupADeferred.nextAccountLedger.excluded, {});

  // Now statusline identifies CLI = Group A -> Group A gets all 15_000 tokens and Group B excludes them!
  writeActiveAccountCache(familyHash, { home, slot: 'cli', source: 'statusline', now: Date.now() });
  const mgGroupAResolved = await buildSyncPayload({
    deviceId: 'dev_43',
    clientKind: 'cli',
    home,
    roots: [{ source: 'cli', dir: cliConvDir }],
    reader: fixedReader,
    expectedEmailHash: familyHash,
    accountLedger: mgGroupADeferred.nextAccountLedger,
    multiGroup: true,
    refreshPersonalQuota: false,
    readKeyring: false,
  });
  assert.equal(mgGroupAResolved.payload.account.status, 'verified');
  assert.equal(mgGroupAResolved.payload.buckets.length, 1);
  assert.equal(mgGroupAResolved.payload.buckets[0].inputTokens, 15_000);
});

test('#44: WSL2 / Linux unified token files (`jetski-standalone-oauth-token-unified`) identify active account read-only without violating #33 Cloud Code isolation', async (t) => {
  const {
    readLocalActiveEmailHint,
    readLocalAntigravityCredential,
  } = await import('../packages/core/src/index.mjs');
  const home = mkdtempSync(join(tmpdir(), 'agf-44-wsl-'));
  t.after(() => {
    try {
      rmSync(home, { recursive: true, force: true });
    } catch {}
  });

  const geminiDir = join(home, '.gemini');
  const wslDesktopConvDir = join(geminiDir, 'antigravity', 'conversations');
  mkdirSync(wslDesktopConvDir, { recursive: true });
  writeFileSync(join(wslDesktopConvDir, 'wsl-session.db'), '');

  const familyEmail = 'hardy.family@example.test';
  const personalEmail = 'hardy.personal@example.test';
  const familyHash = hashEmailSha256(familyEmail);
  const unifiedPath = join(geminiDir, 'jetski-standalone-oauth-token-unified');

  // 1. Only `jetski-standalone-oauth-token-unified` exists (legacy symlink deleted by Antigravity refresh)
  writeFileSync(unifiedPath, JSON.stringify({ id_token_email: familyEmail, access_token: 'downscoped-unified-tok' }));
  const hint1 = readLocalActiveEmailHint({ home, readSystemCredential: false });
  assert.equal(hint1?.email, familyEmail);
  assert.equal(hint1?.emailHash, familyHash);

  const now = Date.UTC(2026, 11, 18, 12, 0, 0);
  const reader1 = {
    readStepMetadata: () => [makeStepMetadata({ tsMs: now - 60_000, modelEnum: 1535, input: 20_000, output: 2_000, cacheRead: 0 })],
  };
  const sync1 = await buildSyncPayload({
    deviceId: 'dev_44_wsl',
    clientKind: 'cli',
    home,
    roots: [{ source: 'desktop', dir: wslDesktopConvDir }],
    reader: reader1,
    expectedEmailHash: familyHash,
    now,
    refreshPersonalQuota: false,
    readKeyring: false,
  });
  assert.equal(sync1.payload.account.status, 'verified');
  assert.equal(sync1.payload.buckets.length, 1);
  assert.equal(sync1.payload.buckets[0].inputTokens, 20_000);

  // 2. User switches to personal Google account in WSL2 (`jetski-standalone-oauth-token-unified` updated):
  //    personal desktop delta MUST be excluded (`mismatch`) instead of silently billed under `unknown`!
  writeFileSync(unifiedPath, JSON.stringify({ id_token_email: personalEmail, access_token: 'downscoped-personal-tok' }));
  const reader2 = {
    readStepMetadata: () => [
      makeStepMetadata({ tsMs: now - 60_000, modelEnum: 1535, input: 20_000, output: 2_000, cacheRead: 0 }),
      makeStepMetadata({ tsMs: now - 30_000, modelEnum: 1535, input: 95_000, output: 9_500, cacheRead: 0 }),
    ],
  };
  const sync2 = await buildSyncPayload({
    deviceId: 'dev_44_wsl',
    clientKind: 'cli',
    home,
    roots: [{ source: 'desktop', dir: wslDesktopConvDir }],
    reader: reader2,
    expectedEmailHash: familyHash,
    accountLedger: sync1.nextAccountLedger,
    syncedHashes: sync1.nextSyncedHashes,
    now: now + 30_000,
    refreshPersonalQuota: false,
    readKeyring: false,
  });
  assert.equal(sync2.payload.account.status, 'mismatch', 'personal account in -unified file must trigger mismatch');
  assert.equal(sync2.payload.buckets.length, 0, 'personal turns must be excluded from family board');

  // 3. #33 invariant preserved: Cloud Code credential reader still refuses downscoped `-unified` file!
  const cloudCred = readLocalAntigravityCredential({
    home,
    readKeyring: false,
    expectedEmailHash: familyHash,
  });
  assert.equal(cloudCred, null, 'cloud-quota.mjs must never send downscoped -unified token to Cloud Code API');
});

test('Issue #50: lookupQuotaMultiplier, lookupDefaultQuotaMultiplier, variant boundary isolation, and sanitizeQuotaMultipliersMap', async () => {
  const {
    estimateUsageUsd,
    lookupDefaultQuotaMultiplier,
    lookupQuotaMultiplier,
    sanitizeQuotaMultipliersMap,
  } = await import('../packages/core/src/index.mjs');

  // 1. Built-in default: Carbon variants resolve to 3x, other models resolve to 1x
  for (const carbonName of ['Gemini 4 Carbon', 'Gemini Carbon', 'gemini-4-carbon-high', 'Gemini 4 Carbon (Thinking)']) {
    const res = lookupQuotaMultiplier(carbonName);
    assert.equal(res.multiplier, 3);
    assert.equal(res.source, 'builtin');
    assert.equal(res.isCustom, false);
  }
  for (const baselineName of ['Gemini 4 Neon', 'Gemini 4 Hydrogen', 'Gemini Helium', 'Gemini 4 Argon', 'Claude Opus 5.5']) {
    const res = lookupQuotaMultiplier(baselineName);
    assert.equal(res.multiplier, 1);
    assert.equal(res.source, 'default');
  }

  // 2. Reference USD stays strictly 1x API list price regardless of built-in 3x Carbon quota multiplier
  assert.equal(
    estimateUsageUsd({ model: 'Gemini 4 Carbon', input: 1_000_000, output: 1_000_000, cacheRead: 0, useLocalSources: false }),
    24,
  );

  // 3. Custom overrides & strict one-way variant boundary isolation (Flash -> Flash Preview, never Preview -> Flash or Lite -> Flash)
  const customMap = {
    'gemini-4-carbon': 1,
    'gemini-3-5-flash': 2.5,
    'gemini-3-5-flash-lite': 0.5,
    'claude-opus-5-5': 1.8,
  };
  for (const carbonVariant of [
    'Gemini 4 Carbon',
    'Gemini Carbon',
    'Gemini Carbon Preview',
    'gemini-4-carbon-thinking',
    'google/gemini-4-carbon',
    'gemini-4-carbon-20261201',
    'Gemini 4 Carbon (Extra)',
    'Custom Carbon Wrapper',
  ]) {
    const ov = lookupQuotaMultiplier(carbonVariant, { quotaMultipliers: customMap });
    assert.equal(ov.multiplier, 1, `custom gemini-4-carbon=1 must override ${carbonVariant}`);
    assert.equal(ov.source, 'custom');
  }
  assert.equal(lookupDefaultQuotaMultiplier('Gemini 4 Carbon').multiplier, 3);
  assert.equal(lookupQuotaMultiplier('Gemini 3.5 Flash', { quotaMultipliers: customMap }).multiplier, 2.5);
  assert.equal(lookupQuotaMultiplier('Gemini 3.5 Flash', { quotaMultipliers: customMap }).inherited, false);
  assert.equal(lookupQuotaMultiplier('Gemini 3.5 Flash Preview', { quotaMultipliers: customMap }).multiplier, 2.5);
  assert.equal(lookupQuotaMultiplier('Gemini 3.5 Flash Preview', { quotaMultipliers: customMap }).inherited, true);
  assert.equal(
    lookupQuotaMultiplier('Gemini 3.5 Flash', { quotaMultipliers: { 'gemini-3-5-flash-preview': 2.5 } }).multiplier,
    1,
    'preview-only override must NEVER bleed backwards onto stable base model',
  );
  assert.equal(lookupQuotaMultiplier('Gemini 3.5 Flash Lite', { quotaMultipliers: customMap }).multiplier, 0.5);
  assert.equal(
    lookupQuotaMultiplier('Gemini 3.5 Flash', { quotaMultipliers: { 'gemini-3-5-flash-lite': 0.5 } }).multiplier,
    1,
    'narrower -lite override must never bleed into base Flash model',
  );
  assert.equal(
    lookupQuotaMultiplier('Claude Opus 5', { quotaMultipliers: { 'claude-opus-5-5': 1.8 } }).multiplier,
    1,
    'claude-opus-5-5 override must never bleed into claude-opus-5',
  );
  for (const multiSegPreview of ['gemini-2.5-pro-preview-05-06', 'gemini-2.5-pro-exp-03-25', 'gemini-2.5-pro-preview-09-2025']) {
    const res = lookupQuotaMultiplier(multiSegPreview, { quotaMultipliers: { 'gemini-2-5-pro': 2.2 } });
    assert.equal(res.multiplier, 2.2, `multi-segment preview/exp suffix must inherit base multiplier: ${multiSegPreview}`);
    assert.equal(res.inherited, true);
  }

  // 4. sanitizeQuotaMultipliersMap validation
  assert.deepEqual(sanitizeQuotaMultipliersMap(null), { ok: true, value: null });
  assert.deepEqual(sanitizeQuotaMultipliersMap({}), { ok: true, value: null });
  assert.deepEqual(sanitizeQuotaMultipliersMap({ 'Gemini Carbon': 1, 'gemini-4-neon': 1.25 }), {
    ok: true,
    value: { 'gemini-4-carbon': 1, 'gemini-4-neon': 1.25 },
  });
  for (const invalid of [undefined, [], 'str', 42, { 'gemini-4-carbon': 0 }, { 'gemini-4-carbon': -1 }, { 'gemini-4-carbon': 100.1 }, { 'gemini-4-carbon': true }, { '---': 2 }]) {
    assert.equal(sanitizeQuotaMultipliersMap(invalid).ok, false);
  }
});

test('#54: unknown IDE usage cannot inherit another desktop login in a shared hour or across families', () => {
  const now = Date.now();
  const family = hashEmailSha256('family@example.test');
  const personal = hashEmailSha256('other@example.test');
  const bucket = { hourMs: Math.floor(now / 3600000) * 3600000, source: 'desktop', model: 'Gemini 4 Neon',
    outputTokens: 0, cacheReadTokens: 0, thinkingTokens: 0, steps: 1 };
  const app = { ...bucket, surface: 'desktopApp', inputTokens: 12 };
  const ide = { ...bucket, surface: 'ide', inputTokens: 100 };
  const options = { now, activeEmailHash: family, expectedEmailHash: family,
    activeBySource: { ide: null, desktopApp: family, desktop: family, cli: family } };
  const shared = applyAccountAttributionFilter([app, ide], options);
  assert.equal(shared.buckets[0].inputTokens, 12);
  assert.equal(shared.hasDeferredUnknown, true);
  const cliOnly = applyAccountAttributionFilter([ide], {
    ...options, activeBySource: { ide: null, desktopApp: null, desktop: family, cli: family },
  });
  assert.deepEqual(cliOnly.buckets, [], 'an IDE without a known login must not inherit a CLI identity');
  const pending = applyAccountAttributionFilter([ide], { ...options, multiGroup: true });
  assert.deepEqual(pending.buckets, []);
  assert.equal(pending.hasDeferredUnknown, true);
  assert.deepEqual(pending.nextLedger.lastRaw, {});
  for (const identity of [family, personal]) {
    const confirmed = applyAccountAttributionFilter([ide], {
      ...options, activeBySource: { ...options.activeBySource, ide: identity },
      multiGroup: true, ledger: pending.nextLedger,
    });
    assert.deepEqual(confirmed.buckets, []);
    assert.equal(confirmed.hasDeferredUnknown, false);
  }
});

test('#54: a later family sign-in bills only new counters, including after another unknown scan', () => {
  const now = Date.now();
  const family = hashEmailSha256('family@example.test');
  const other = hashEmailSha256('other@example.test');
  const base = { hourMs: Math.floor(now / 3600000) * 3600000, source: 'desktop', model: 'Gemini 4 Neon',
    outputTokens: 0, cacheReadTokens: 0, thinkingTokens: 0, steps: 1 };
  const app = { ...base, surface: 'desktopApp', inputTokens: 12 };
  let ledger;
  const scan = (ide, n) => {
    const result = applyAccountAttributionFilter([app, { ...base, surface: 'ide', inputTokens: n,
      outputTokens: n * 2, cacheReadTokens: n * 3, thinkingTokens: n * 4, steps: n }], {
      expectedEmailHash: family, activeEmailHash: family, ledger, now,
      activeBySource: { desktop: family, desktopApp: family, ide },
    });
    ledger = JSON.parse(JSON.stringify(result.nextLedger));
    return result.buckets[0];
  };
  assert.equal(scan(null, 100).inputTokens, 12);
  const resolved = scan(family, 105);
  assert.deepEqual([resolved.inputTokens, resolved.outputTokens, resolved.cacheReadTokens, resolved.thinkingTokens, resolved.steps],
    [17, 10, 15, 20, 6]);
  assert.equal(scan(family, 105).inputTokens, 17);
  assert.equal(scan(null, 110).inputTokens, 17);
  assert.equal(scan(null, 112).inputTokens, 17);
  assert.equal(scan(family, 115).inputTokens, 20);
  assert.equal(scan(other, 118).inputTokens, 20, 'keep confirmed IDE usage in the shared desktop total');
  assert.equal(scan(family, 120).inputTokens, 22);
  assert.equal(scan(null, 130).inputTokens, 22);
  scan(other, 125); // a temporarily shorter scan cannot erase the excluded high water
  assert.equal(scan(family, 131).inputTokens, 23);
});

test('#54: a personal IDE session cannot hide previous family steps when Desktop keeps growing', () => {
  const now = Date.now();
  const family = hashEmailSha256('family@example.test');
  const other = hashEmailSha256('personal@example.test');
  const base = { hourMs: Math.floor(now / 3600000) * 3600000, source: 'desktop', model: 'Gemini 4 Neon' };
  let ledger;
  const scan = (desktopApp, ide, appTokens, ideTokens) => {
    const result = applyAccountAttributionFilter([
      { ...base, surface: 'ide', inputTokens: ideTokens, steps: ideTokens },
      { ...base, surface: 'desktopApp', inputTokens: appTokens, steps: appTokens },
    ], { expectedEmailHash: family, activeEmailHash: desktopApp, activeBySource: { desktopApp, ide }, ledger, now });
    ledger = result.nextLedger;
    return result.buckets[0]?.inputTokens;
  };
  assert.equal(scan(family, family, 12, 5), 17);
  assert.equal(scan(family, other, 22, 105), 27);
  assert.equal(scan(other, other, 42, 110), undefined);
  assert.equal(scan(other, family, 45, 112), 29);
  assert.equal(scan(family, family, 45, 112), 29);
});

test('#54: a fresh statusLine cannot claim stale CLI turns after repeated scans or a counter change', async t => {
  const { writeActiveAccountCache } = await import('../packages/core/src/account.mjs');
  const home = mkdtempSync(join(tmpdir(), 'agf-cli-attribution-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'cli.db'), '');
  const family = hashEmailSha256('family@example.test');
  const now = Date.UTC(2026, 11, 25, 10, 30);
  const step = (tsMs, input) => makeStepMetadata({ tsMs, modelEnum: 1535, input, output: 1, cacheRead: 0 });
  const old = step(now - 600_000, 100);
  const fresh = step(now - 1000, 5);
  const scan = (time, rows, accountLedger) => buildSyncPayload({
    home, now: time, accountLedger, deviceId: 'test', clientKind: 'cli', multiGroup: true,
    expectedEmailHash: family, roots: [{ source: 'cli', dir }], reader: { readStepMetadata: () => rows },
    refreshPersonalQuota: false, readKeyring: false, persistCache: false,
  });
  const first = await scan(now - 590_000, [old]);
  const retry = await scan(now - 2000, [old], first.nextAccountLedger);
  const mixed = await scan(now - 500, [old, fresh], first.nextAccountLedger);
  writeActiveAccountCache(family, { home, slot: 'cli', source: 'statusline', now });
  assert.deepEqual((await scan(now, [old], retry.nextAccountLedger)).payload.buckets, []);
  assert.deepEqual((await scan(now, [old, fresh], mixed.nextAccountLedger)).payload.buckets, []);
  const delta = await scan(now, [old, fresh], retry.nextAccountLedger);
  assert.equal(delta.payload.buckets[0].inputTokens, 5);
});

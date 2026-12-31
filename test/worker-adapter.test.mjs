import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { lookupRates } from '../packages/core/src/pricing.mjs';
import { sha256Hex } from '../packages/server-core/src/crypto.mjs';
import { pruneStaleRecords, SERVER_VERSION } from '../packages/server-core/src/index.mjs';
import { ensureSchema, ensureSchemaVersioned } from '../packages/server-core/src/schema.mjs';
import { createSqliteAdapter } from '../packages/server-node/src/db-sqlite.mjs';
import workerEntry, { createD1Adapter } from '../packages/worker/src/index.mjs';

// Realistic Cloudflare D1 binding shim backed by node:sqlite (including d1.batch() + query counters)
function createMockD1Binding() {
  const sqlite = new DatabaseSync(':memory:');
  const stats = { ddlCount: 0, batchCalls: 0 };

  return {
    stats,
    exec: sql => sqlite.exec(sql),
    close: () => sqlite.close(),
    prepare(sql) {
      let bound = [];
      const execInBatch = () => {
        if (/^\s*CREATE\s+(TABLE|INDEX)/i.test(sql)) stats.ddlCount += 1;
        const ps = sqlite.prepare(sql);
        if (/^\s*(SELECT|PRAGMA|WITH)\b/i.test(sql)) {
          const results = bound.length > 0 ? ps.all(...bound) : ps.all();
          return { results, success: true };
        }
        const info = bound.length > 0 ? ps.run(...bound) : ps.run();
        return { results: [], success: true, meta: { changes: info.changes } };
      };
      const stmt = {
        _execRun: execInBatch,
        bind(...params) {
          bound = params;
          return stmt;
        },
        async all() {
          const ps = sqlite.prepare(sql);
          const results = bound.length > 0 ? ps.all(...bound) : ps.all();
          return { results, success: true };
        },
        async first() {
          const ps = sqlite.prepare(sql);
          return (bound.length > 0 ? ps.get(...bound) : ps.get()) ?? null;
        },
        async run() {
          return execInBatch();
        },
      };
      return stmt;
    },
    async batch(stmts) {
      stats.batchCalls += 1;
      const out = [];
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        for (const s of stmts) out.push(s._execRun());
        sqlite.exec('COMMIT');
        return out;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
  };
}

test('D1 migration preserves old fork totals until the bound account can correct them (#34)', async t => {
  const migrations = new URL('../packages/worker/migrations/', import.meta.url);
  const hourMs = Math.floor(Date.now() / 3_600_000) * 3_600_000;
  const emailHash = 'a'.repeat(64);
  for (const useMigration of [true, false]) {
    const DB = createMockD1Binding();
    t.after(() => DB.close());
    const apply = file => DB.exec(readFileSync(new URL(file, migrations), 'utf8'));
    readdirSync(migrations).filter(f => f.endsWith('.sql') && f < '0020').sort().forEach(apply);
    const db = createD1Adapter(DB);
    await db.run(`INSERT INTO members(id, name, token_hash, expected_email_hash, created_at)
      VALUES ('m', 'Test', ?, ?, 1)`, [await sha256Hex('fixture'), emailHash]);
    DB.exec(`
      INSERT INTO member_devices(member_id, device_id, client_version, first_seen_at, last_seen_at)
        VALUES ('m', 'pc', '0.7.10', 1, 1);
      INSERT INTO device_odometers(member_id, device_id, max_db_files, max_all_time_steps, max_all_time_tokens,
        last_db_files, last_all_time_steps, last_all_time_tokens, updated_at)
        VALUES ('m', 'pc', 28, 2268, 2268000, 28, 2268, 2268000, 1);
      INSERT INTO usage_buckets(member_id, device_id, source, bucket_hour_ms, model, steps, input_tokens, updated_at)
        VALUES ('m', 'pc', 'desktop', ${hourMs}, 'Claude Sonnet 4.6', 2268, 2268000, 1);
    `);
    if (useMigration) apply('0020_native_fork_dedup.sql');
    const env = { DB, AGY_FAMILY_ADMIN_KEY: 'fixture-admin' };
    const sync = async hash => {
      const response = await workerEntry.fetch(new Request('https://board.test/api/sync', {
        method: 'POST', headers: { Authorization: 'Bearer fixture', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceId: 'pc', client: { version: '0.7.15' }, account: { emailHash: hash, status: 'verified' },
          odometer: { dbFiles: 28, allTimeSteps: 81, allTimeTokens: 81000 },
          nativeForks: { complete: true, affected: 1, removedSteps: 2187, removedTokens: 2187000 },
          buckets: [{ source: 'desktop', model: 'Claude Sonnet 4.6', hourMs, steps: 81, inputTokens: 81000,
            forkCopies: [2187000, 0, 0, 0, 2187] }],
        }),
      }), env);
      const result = await response.json();
      assert.ok(response.ok, JSON.stringify(result.error));
      return result;
    };
    assert.equal((await sync('b'.repeat(64))).pausedByAccountMismatch, true);
    assert.equal((await db.get('SELECT steps FROM usage_buckets')).steps, 2268);
    assert.equal((await sync(emailHash)).integrityBlocked, 0);
    assert.equal((await db.get('SELECT steps FROM usage_buckets WHERE native_forks_fixed = 1')).steps, 81);
    assert.equal((await db.get('SELECT max_all_time_steps FROM device_odometers WHERE native_forks_fixed = 1')).max_all_time_steps, 81);
    assert.equal((await db.get('SELECT COUNT(*) AS n FROM integrity_events')).n, 0);
  }
});

test('Cloudflare Worker D1 adapter runs schema once per isolate, batches sync writes, and serves board identically', async () => {
  const mockD1 = createMockD1Binding();
  try {
    const env = {
      DB: mockD1,
      AGY_FAMILY_ADMIN_KEY: 'worker-admin-secret',
      BOARD_TITLE: 'Worker Test Family',
    };

    const healthRes = await workerEntry.fetch(new Request('https://demo.workers.dev/health'), env);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.version, SERVER_VERSION);
    assert.equal(health.runtime, 'cloudflare-workers');
    const ddlAfterFirstReq = mockD1.stats.ddlCount;
    assert.ok(ddlAfterFirstReq >= 5);

    const createRes = await workerEntry.fetch(
      new Request('https://demo.workers.dev/api/admin/members', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Admin-Key': 'worker-admin-secret' },
        body: JSON.stringify({ name: 'WorkerMember', color: '#34d399', dailyCapUsd: 12 }),
      }),
      env,
    );
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.ok(created.inviteUri.startsWith('agyfam://join?d='));

    const syncRes = await workerEntry.fetch(
      new Request('https://demo.workers.dev/api/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${created.token}` },
        body: JSON.stringify({
          deviceId: 'cf_dev_1',
          client: { kind: 'extension', version: '0.2.0' },
          buckets: [
            {
              hourMs: Math.floor(Date.now() / 3_600_000) * 3_600_000,
              source: 'desktop',
              model: 'Claude Sonnet 4.6',
              inputTokens: 500_000,
              outputTokens: 50_000,
              cacheReadTokens: 0,
              steps: 4,
            },
          ],
        }),
      }),
      env,
    );
    const synced = await syncRes.json();
    assert.equal(synced.ok, true);
    assert.equal(synced.member.dailyUsedUsd, 2.25);
    assert.ok(mockD1.stats.batchCalls >= 1, 'Expected Worker sync to use native D1 batch()');

    const boardRes = await workerEntry.fetch(new Request('https://demo.workers.dev/api/board?period=today'), env);
    const board = await boardRes.json();
    assert.equal(board.boardTitle, 'Worker Test Family');
    assert.equal(board.summary.totalUsd, 2.25);
    assert.equal(board.members.length, 1);

    // Schema migration MUST have been cached per isolate across all 4 requests!
    assert.equal(mockD1.stats.ddlCount, ddlAfterFirstReq);

    // Scheduled Cron handler runs cleanly without throwing
    let waited = null;
    await workerEntry.scheduled(
      { cron: '0 */6 * * *' },
      env,
      { waitUntil: (p) => { waited = p; } },
    );
    if (waited) await waited;

    assert.throws(() => createD1Adapter(null));
  } finally {
    mockD1.close();
  }
});

test('Worker auth counters survive fresh request handlers and binding wrappers, with separate scopes, reset and expiry', async (t) => {
  const d1 = createMockD1Binding();
  t.after(() => d1.close());
  const env = { DB: d1, AGY_FAMILY_ADMIN_KEY: 'admin-test', BOARD_VIEW_KEY: 'view-test' };
  const call = (path, method = 'GET', headers = {}) => workerEntry.fetch(new Request(`https://board.test${path}`, {
    method, headers: { 'CF-Connecting-IP': '192.0.2.1', ...headers },
  }), env);
  const admin = () => call('/api/admin/overview');
  const view = () => call('/api/board');
  const ticket = () => call('/api/auth/ticket', 'POST');
  const login = () => call('/api/admin/overview', 'GET', { 'X-Admin-Key': 'admin-test' });
  for (let n = 0; n < 4; n++) assert.equal((await admin()).status, 401);
  assert.equal((await login()).status, 200);
  for (let n = 0; n < 5; n++) assert.equal((await admin()).status, 401);
  // Simulate a fresh isolate referring to the same D1 database.
  env.DB = { prepare: d1.prepare, batch: d1.batch };
  const locked = await login();
  assert.equal(locked.status, 429);
  assert.ok(Number(locked.headers.get('Retry-After')) > 0);
  assert.equal((await call('/api/admin/overview', 'GET', { 'X-Admin-Key': 'admin-test', 'CF-Connecting-IP': '192.0.2.2' })).status, 200);
  for (const attempt of [ticket, view]) {
    for (let n = 0; n < 5; n++) assert.equal((await attempt()).status, 401);
    assert.equal((await attempt()).status, 429);
  }
  await d1.prepare('UPDATE auth_failures SET last_failure_at = 0').run();
  assert.equal((await login()).status, 200);
  assert.equal((await ticket()).status, 401);
  assert.equal((await view()).status, 401);
  assert.equal((await d1.prepare('SELECT MAX(failures) AS n FROM auth_failures').first()).n, 1);
});

test('Worker prologue failures return a retryable 503 JSON response instead of throwing', async (t) => {
  const originalError = console.error;
  const logs = [];
  console.error = (...args) => logs.push(args);
  t.after(() => {
    console.error = originalError;
  });

  const brokenD1 = {
    prepare() {
      throw new Error('D1 unavailable');
    },
  };
  const env = { DB: brokenD1, AGY_FAMILY_ADMIN_KEY: 'admin-test' };

  // Preflight never needs D1, so an outage must not break CORS.
  const preflight = await workerEntry.fetch(new Request('https://board.test/health', { method: 'OPTIONS' }), env);
  assert.equal(preflight.status, 204);
  assert.equal(logs.length, 0);

  const res = await workerEntry.fetch(new Request('https://board.test/health'), env);
  assert.equal(res.status, 503);
  assert.equal(res.headers.get('Retry-After'), '5');
  assert.deepEqual(await res.json(), { error: '数据库初始化失败，请稍后重试' });
  assert.equal(logs.length, 1);
  assert.match(String(logs[0][0]), /\[agy-family\] init failed/);

  // Cron failures are logged and swallowed rather than crashing the scheduled handler.
  await workerEntry.scheduled({ cron: '0 */6 * * *' }, env, {});
  assert.equal(logs.length, 2);
  assert.match(String(logs[1][0]), /\[agy-family\] init failed/);
});

test('Worker ticket consumption creates exactly one session per valid ticket under concurrent delivery', async (t) => {
  const d1 = createMockD1Binding();
  t.after(() => d1.close());
  const env = { DB: d1, AGY_FAMILY_ADMIN_KEY: 'admin-test' };
  const mint = async () => (await workerEntry.fetch(new Request('https://board.test/api/auth/ticket', {
    method: 'POST', headers: { 'X-Admin-Key': 'admin-test' },
  }), env)).json();
  const redeem = (url) => workerEntry.fetch(new Request(url), env);
  const { enterUrl } = await mint();
  const results = await Promise.all([redeem(enterUrl), redeem(enterUrl)]);
  assert.deepEqual(results.map((r) => r.status).sort(), [302, 401]);
  assert.equal(results.filter((r) => r.headers.has('Set-Cookie')).length, 1);
  const expired = await mint();
  await d1.prepare('UPDATE web_tickets SET expires_at = 0').run();
  assert.equal((await redeem(expired.enterUrl)).status, 401);
  assert.equal((await d1.prepare('SELECT COUNT(*) AS n FROM web_sessions').first()).n, 1);
});

test('Worker D1 claims just one manager request and keeps earlier quota timestamps on a partial upload', async (t) => {
  const db = createMockD1Binding();
  t.after(() => db.close());
  const env = { DB: db, AGY_FAMILY_ADMIN_KEY: 'admin-test-only' };
  const base = 'https://quota.workers.dev/api/admin/';
  const api = async (path, body) => {
    const res = await workerEntry.fetch(
      new Request(base + path, {
        method: body ? 'POST' : 'GET',
        headers: { 'Content-Type': 'application/json', 'X-Admin-Key': env.AGY_FAMILY_ADMIN_KEY },
        body: body ? JSON.stringify(body) : undefined,
      }),
      env,
    );
    assert.equal(res.status, 200);
    return res.json();
  };
  const refresh = (action, fields = {}) => api('master-quota/refresh', { action, ...fields });
  const emailHash = 'f'.repeat(64);
  const observedAt = Date.now() - 900_000;
  await api('master-quota', { emailHash, source: 'agy-family-statusline', thirdPartyWeeklyPct: 72, observedAt });
  assert.equal((await refresh('request')).state, 'pending');
  const claims = await Promise.all([refresh('claim'), refresh('claim')]);
  assert.equal(claims.filter((c) => c.id).length, 1);
  const { id } = claims.find((c) => c.id);
  await api('master-quota', { emailHash, source: 'agy-usage', geminiWeeklyPct: 61, observedAt: Date.now() });
  await refresh('finish', { id, reason: 'captured' });
  const { quotaRefresh, masterSubscriptionQuota: quota, settings } = await api('overview');
  assert.equal(quotaRefresh.state, 'captured');
  assert.equal(quota.windowObservedAt['3p-weekly'], observedAt);
  assert.equal(quota.windowSource['gemini-weekly'], 'agy-usage');
  assert.equal(settings.master_quota_refresh, undefined);
  assert.equal(JSON.stringify(quotaRefresh).includes(id), false);
});

test('#35: D1 adds an empty weekly baseline without replacing existing coverage', async t => {
  const DB = createMockD1Binding();
  t.after(() => DB.close());
  const migrations = new URL('../packages/worker/migrations/', import.meta.url);
  const apply = file => DB.exec(readFileSync(new URL(file, migrations), 'utf8'));
  apply('0011_usage_coverage.sql');
  apply('0018_pool_covered_watermark.sql');
  const db = createD1Adapter(DB);
  await db.run(`INSERT INTO quota_pool_changes (pool, remaining_pct, observed_at, covered_usd)
                VALUES ('gemini-weekly', 80, 1, 240)`);
  apply('0021_weekly_pool_baseline.sql');
  const row = await db.get('SELECT * FROM quota_pool_changes');
  assert.equal(row.covered_usd, 240);
  assert.equal(row.baseline_json, null);
});

test('upgrading v0.7.28 via SQLite startup or D1 migrations keeps locks, shares, checkpoints and sync coverage', async t => {
  const migrations = new URL('../packages/worker/migrations/', import.meta.url);
  const files = readdirSync(migrations).filter(f => f.endsWith('.sql')).sort();
  for (const mode of ['sqlite', 'd1', 'd1-runtime']) {
    const d1 = mode === 'sqlite' ? null : createMockD1Binding();
    const db = d1 ? createD1Adapter(d1) : createSqliteAdapter(':memory:');
    const raw = d1 || db.raw;
    t.after(() => (d1 || db).close());
    const apply = f => raw.exec(readFileSync(new URL(f, migrations), 'utf8'));
    files.filter(f => f < '0026').forEach(apply);
    raw.exec(`
      INSERT INTO settings(key, value, updated_at) VALUES ('schema_version', '2026-12-26.1', 1);
      INSERT INTO members(id, name, token_hash, created_at, lock_mode, lock_reason, lock_until, quota_pct, usage_since)
        VALUES ('m', 'Member', 'fixture-hash', 1, 'locked', 'test', 1900000000000, 40, 1800000000000);
      INSERT INTO device_sync_coverage(member_id, device_id, through_at) VALUES ('m', 'pc', 1810000000000);
      INSERT INTO usage_buckets(member_id, device_id, source, bucket_hour_ms, model, steps, input_tokens, quota_checkpoints, updated_at)
        VALUES ('m', 'pc', 'cli', 1800000000000, 'Gemini 4 Neon', 9, 9000, '[10,3000,0,0,0,3]', 1800000020000);
    `);
    if (mode === 'd1') files.filter(f => f >= '0026').forEach(apply);
    assert.equal(await ensureSchemaVersioned(db), true, mode);
    assert.equal(await ensureSchemaVersioned(db), false, mode);
    const lock = await db.get('SELECT lock_mode, lock_reason, lock_until, lock_pool, quota_pct, usage_since FROM members');
    assert.deepEqual({ ...lock }, { lock_mode: 'locked', lock_reason: 'test', lock_until: 1900000000000,
      lock_pool: null, quota_pct: 40, usage_since: 1800000000000 }, mode);
    const activity = await db.get('SELECT through_at, scan_at, uploaded_at, sync_trigger, pre_invocation_at, policy_received_at, quota_at FROM device_sync_coverage');
    assert.deepEqual({ ...activity }, { through_at: 1810000000000, scan_at: null, uploaded_at: null,
      sync_trigger: null, pre_invocation_at: null, policy_received_at: null, quota_at: null }, mode);
    const history = await db.get('SELECT steps, input_tokens, quota_checkpoints FROM usage_buckets');
    assert.deepEqual({ ...history }, { steps: 9, input_tokens: 9000, quota_checkpoints: '[10,3000,0,0,0,3]' }, mode);
  }
});

test('D1 SQL migrations 0001..latest match ensureSchema() tables, columns, and indexes', async (t) => {
  const migD1 = createMockD1Binding();
  const schemaD1 = createMockD1Binding();
  t.after(() => {
    migD1.close();
    schemaD1.close();
  });

  const migDir = new URL('../packages/worker/migrations/', import.meta.url);
  const files = readdirSync(migDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  assert.ok(files.includes('0022_perf_indexes_and_devices.sql'));
  for (const f of files) {
    migD1.exec(readFileSync(new URL(f, migDir), 'utf8'));
  }

  const migAdapter = createD1Adapter(migD1);
  const schemaAdapter = createD1Adapter(schemaD1);
  await ensureSchema(schemaAdapter);

  const inspectSchema = async (adapter) => {
    const tables = (
      await adapter.all(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
    ).map((r) => r.name);
    const colsByTable = {};
    for (const tbl of tables) {
      const info = await adapter.all(`PRAGMA table_info('${tbl}')`);
      colsByTable[tbl] = info.map((c) => `${c.name}:${String(c.type || '').toUpperCase()}`).sort();
    }
    const indexes = (
      await adapter.all(
        "SELECT name, tbl_name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
    ).map((i) => `${i.tbl_name}:${i.name}`);
    return { tables, colsByTable, indexes };
  };

  const fromMigrations = await inspectSchema(migAdapter);
  const fromEnsureSchema = await inspectSchema(schemaAdapter);
  assert.deepEqual(fromMigrations.tables, fromEnsureSchema.tables);
  assert.deepEqual(fromMigrations.colsByTable, fromEnsureSchema.colsByTable);
  assert.deepEqual(fromMigrations.indexes, fromEnsureSchema.indexes);
});

test('device slot recovery on invite rotation & single-device removal, no-op quota/odometer skip, lookupRates memo, and pruneStaleRecords', async (t) => {
  const DB = createMockD1Binding();
  t.after(() => DB.close());
  const sqlLog = [];
  const origPrepare = DB.prepare.bind(DB);
  DB.prepare = (sql) => {
    sqlLog.push(sql.trim());
    return origPrepare(sql);
  };

  const env = { DB, AGY_FAMILY_ADMIN_KEY: 'adm_stage2_test_key' };
  const adminHeaders = {
    'X-Admin-Key': env.AGY_FAMILY_ADMIN_KEY,
    'Content-Type': 'application/json',
  };

  // 1. Create a member and fill all 8 device slots
  const createRes = await workerEntry.fetch(
    new Request('https://board.example/api/admin/members', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ name: 'Alice', role: 'manager' }),
    }),
    env,
  );
  assert.equal(createRes.status, 201);
  const created = await createRes.json();
  const memberId = created.member.id;
  let memberToken = created.token;

  const baseNow = Date.now();
  const syncNow = baseNow;
  const hourMs = Math.floor(syncNow / 3_600_000) * 3_600_000;
  for (let i = 1; i <= 8; i++) {
    const syncRes = await workerEntry.fetch(
      new Request('https://board.example/api/sync', {
        method: 'POST',
        headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceId: `device_slot_000${i}`,
          client: { kind: 'cli', version: SERVER_VERSION, platform: 'darwin' },
          syncedAt: syncNow,
          usageThroughAt: syncNow,
          lookbackDays: 30,
          buckets: i === 1
            ? [
                { hourMs, source: 'cli', model: 'gemini-4-hydrogen', inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0, steps: 1, estUsd: 0.003 },
                { hourMs, source: 't3code', model: 'gemini-4-hydrogen', inputTokens: 100_000, outputTokens: 5_000, cacheReadTokens: 0, steps: 10, estUsd: 0.19 },
              ]
            : [],
          odometer: { dbFiles: 2, allTimeSteps: 11, allTimeTokens: 106_200 },
        }),
      }),
      env,
    );
    assert.equal(syncRes.status, 200);
  }

  // 9th device hits 429 device limit
  const ninthBlocked = await workerEntry.fetch(
    new Request('https://board.example/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'device_slot_0009',
        client: { kind: 'cli', version: SERVER_VERSION, platform: 'darwin' },
        buckets: [],
      }),
    }),
    env,
  );
  assert.equal(ninthBlocked.status, 429);

  // Surgical single-device removal frees 1 slot without rotating the token
  const delOne = await workerEntry.fetch(
    new Request(`https://board.example/api/admin/members/${memberId}/devices/device_slot_0008`, {
      method: 'DELETE',
      headers: adminHeaders,
    }),
    env,
  );
  assert.equal(delOne.status, 200);
  const ninthAllowed = await workerEntry.fetch(
    new Request('https://board.example/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'device_slot_0009',
        client: { kind: 'cli', version: SERVER_VERSION, platform: 'darwin' },
        buckets: [],
      }),
    }),
    env,
  );
  assert.equal(ninthAllowed.status, 200);

  // Invite rotation soft-retires all 8 active device slots while keeping historical usage_buckets & version history intact
  const rotRes = await workerEntry.fetch(
    new Request(`https://board.example/api/admin/members/${memberId}/rotate`, {
      method: 'POST',
      headers: adminHeaders,
    }),
    env,
  );
  assert.equal(rotRes.status, 200);
  const rotated = await rotRes.json();
  assert.equal(rotated.clearedDevices, true);
  memberToken = rotated.token;

  const tenthNow = Date.now();
  const tenthAllowed = await workerEntry.fetch(
    new Request('https://board.example/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'device_slot_0010',
        client: { kind: 'cli', version: SERVER_VERSION, platform: 'win32' },
        syncedAt: tenthNow,
        usageThroughAt: tenthNow,
        lookbackDays: 30,
        buckets: [],
        odometer: { dbFiles: 2, allTimeSteps: 5, allTimeTokens: 5000 },
        subscriptionQuota: {
          planTier: 'PRO',
          observedAt: tenthNow,
          buckets: {
            'gemini-weekly': { remainingFraction: 0.85, resetAt: tenthNow + 86_400_000, observedAt: tenthNow, source: 'agy-usage' },
          },
        },
      }),
    }),
    env,
  );
  assert.equal(tenthAllowed.status, 200);
  const tenthBody = await tenthAllowed.json();
  assert.equal(tenthBody.masterQuotaUpdated, true);

  // Historical usage from retired device_slot_0001 is preserved AND weekly pool coverage reaches 'ready' (not stuck in pending!)
  const boardRes = await workerEntry.fetch(new Request('https://board.example/api/board?period=today'), env);
  const boardJson = await boardRes.json();
  assert.equal(boardJson.members[0].steps, 11);
  const gemWin = (boardJson.summary.quotaWindows || []).find((w) => w.pool === 'gemini-weekly');
  assert.equal(gemWin?.status, 'ready', 'retired device with historical cycle buckets must not stall weekly quota coverage');
  assert.equal(gemWin?.reason, null);

  // Admin overview hides retired devices and lists only active device_slot_0010
  const ovRes = await workerEntry.fetch(new Request('https://board.example/api/admin/overview', { headers: adminHeaders }), env);
  const ovJson = await ovRes.json();
  assert.deepEqual(
    ovJson.members[0].devices.map((d) => d.deviceId),
    ['device_slot_0010'],
  );

  // Retired device_slot_0001 re-syncing as 0.7.7 -> SERVER_VERSION cannot replay <=0.7.7 hosted dedup re-baseline downward
  for (const spoofVer of ['0.7.7', SERVER_VERSION]) {
    const spoofNow = Date.now();
    const spoofRes = await workerEntry.fetch(
      new Request('https://board.example/api/sync', {
        method: 'POST',
        headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceId: 'device_slot_0001',
          client: { kind: 'cli', version: spoofVer, platform: 'darwin' },
          syncedAt: spoofNow,
          usageThroughAt: spoofNow,
          lookbackDays: 30,
          buckets: [
            { hourMs, source: 't3code', model: 'gemini-4-hydrogen', inputTokens: 1_000, outputTokens: 100, cacheReadTokens: 0, steps: 1, estUsd: 0.002 },
          ],
          odometer: { dbFiles: 2, allTimeSteps: 11, allTimeTokens: 106_200 },
        }),
      }),
      env,
    );
    assert.equal(spoofRes.status, 200);
  }
  const t3Bucket = await DB.prepare(
    "SELECT input_tokens, steps FROM usage_buckets WHERE member_id = ? AND device_id = 'device_slot_0001' AND source = 't3code'",
  )
    .bind(memberId)
    .first();
  assert.equal(t3Bucket.input_tokens, 100_000, 'preserved client_version/downgraded_at on retired device must block pre-0.7.8 rebaseline');
  assert.equal(t3Bucket.steps, 10);

  // 2. Identical 0-bucket heartbeat with unchanged cached subscriptionQuota skips quota/odometer/auth_failures writes
  sqlLog.length = 0;
  const noopRes = await workerEntry.fetch(
    new Request('https://board.example/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: 'device_slot_0010',
        client: { kind: 'cli', version: SERVER_VERSION, platform: 'win32' },
        buckets: [],
        odometer: { dbFiles: 2, allTimeSteps: 5, allTimeTokens: 5000 },
        subscriptionQuota: {
          planTier: 'PRO',
          observedAt: tenthNow,
          buckets: {
            'gemini-weekly': { remainingFraction: 0.85, resetAt: tenthNow + 86_400_000, observedAt: tenthNow, source: 'agy-usage' },
          },
        },
      }),
    }),
    env,
  );
  assert.equal(noopRes.status, 200);
  const noopBody = await noopRes.json();
  assert.equal(noopBody.masterQuotaUpdated, false);
  assert.equal(sqlLog.some((s) => s.includes('INSERT INTO subscription_quotas')), false);
  assert.equal(sqlLog.some((s) => s.includes('INSERT INTO device_odometers')), false);
  assert.equal(sqlLog.some((s) => s.includes('DELETE FROM auth_failures')), false);

  // 3. pruneStaleRecords cleans expired/ancient rows while preserving active data
  const db = createD1Adapter(DB);
  await db.run('INSERT INTO web_tickets (ticket_hash, member_id, scope, expires_at, created_at) VALUES (?, ?, ?, ?, ?)', [
    'expired_t',
    memberId,
    'member',
    baseNow - 1000,
    baseNow - 60_000,
  ]);
  await db.run('INSERT INTO alert_log (alert_key, kind, summary, sent_at) VALUES (?, ?, ?, ?)', [
    'old_alert',
    'test',
    'old',
    baseNow - 90 * 86_400_000,
  ]);
  await pruneStaleRecords(db, { now: baseNow });
  assert.equal(await db.get("SELECT ticket_hash FROM web_tickets WHERE ticket_hash = 'expired_t'"), null);
  assert.equal(await db.get("SELECT alert_key FROM alert_log WHERE alert_key = 'old_alert'"), null);
  assert.notEqual(await db.get('SELECT member_id FROM usage_buckets WHERE member_id = ?', [memberId]), null);

  // 4. lookupRates memoization preserves Tier 1 > Tier 2 > Tier 3 & fallback vs non-fallback semantics
  const custom = { 'gemini-4-hydrogen': { input: 9.5, output: 19.0, cacheRead: 0.5 } };
  const cache = { version: 1, source: 'models.dev', rates: { 'gemini-4-hydrogen': { input: 1.5, output: 7.5, cacheRead: 0.075 } } };
  assert.equal(lookupRates('gemini-4-hydrogen', { customPricing: custom, pricingCache: cache, useLocalSources: false }).input, 9.5);
  assert.equal(lookupRates('gemini-4-hydrogen', { customPricing: null, pricingCache: cache, useLocalSources: false }).input, 1.5);
  assert.equal(lookupRates('totally-unlisted-9999', { useLocalSources: false, fallback: false }), null);
  assert.equal(lookupRates('totally-unlisted-9999', { useLocalSources: false, fallback: true }).isFallback, true);
});

test('Worker /api/board short-TTL cache serves 200 and ETag 304 without reading usage_buckets, and invalidates on sync & admin writes', async (t) => {
  const DB = createMockD1Binding();
  t.after(() => DB.close());
  const sqlLog = [];
  const origPrepare = DB.prepare.bind(DB);
  DB.prepare = (sql) => {
    sqlLog.push(sql.trim());
    return origPrepare(sql);
  };

  const env = { DB, AGY_FAMILY_ADMIN_KEY: 'cache-test-key' };
  const base = 'https://cache.agy.workers.dev';
  const req = (path, init = {}) => workerEntry.fetch(new Request(`${base}${path}`, init), env);

  const createRes = await req('/api/admin/members', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Admin-Key': 'cache-test-key' },
    body: JSON.stringify({ name: 'CacheTester', role: 'manager' }),
  });
  assert.equal(createRes.status, 201);
  const { token } = await createRes.json();

  const countBucketReads = () => sqlLog.filter((s) => s.includes('FROM usage_buckets')).length;

  // First /api/board call populates the cache (reads usage_buckets once)
  sqlLog.length = 0;
  const b1 = await req('/api/board?period=today', { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(b1.status, 200);
  const etag1 = b1.headers.get('etag');
  assert.ok(etag1);
  assert.equal(countBucketReads(), 1);

  // Second /api/board call hits cache (zero usage_buckets reads)
  sqlLog.length = 0;
  const b2 = await req('/api/board?period=today', { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(b2.status, 200);
  assert.equal(countBucketReads(), 0);

  // ETag conditional request returns 304 with zero usage_buckets reads
  sqlLog.length = 0;
  const b3 = await req('/api/board?period=today', {
    headers: { Authorization: `Bearer ${token}`, 'If-None-Match': etag1 },
  });
  assert.equal(b3.status, 304);
  assert.equal(countBucketReads(), 0);

  // POST /api/sync invalidates cache immediately so next /api/board reads fresh data
  const syncRes = await req('/api/sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      deviceId: 'dev_cache_1',
      syncedAt: Date.now(),
      usageThroughAt: Date.now(),
      buckets: [],
      odometer: { dbFiles: 1, allTimeSteps: 1, allTimeTokens: 10 },
    }),
  });
  assert.equal(syncRes.status, 200);

  sqlLog.length = 0;
  const b4 = await req('/api/board?period=today', { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(b4.status, 200);
  assert.equal(countBucketReads(), 1);

  // Admin PATCH invalidates cache too
  const patchRes = await req('/api/admin/settings', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', 'X-Admin-Key': 'cache-test-key' },
    body: JSON.stringify({ boardTitle: 'Updated Cache Title' }),
  });
  assert.equal(patchRes.status, 200);

  sqlLog.length = 0;
  const b5 = await req('/api/board?period=today', { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(b5.status, 200);
  assert.equal(countBucketReads(), 1);
  const json5 = await b5.json();
  assert.equal(json5.boardTitle, 'Updated Cache Title');
});

test('#60: D1 migration 0025 and runtime upgrade preserve old hourly totals and start tracking on the next increase', async t => {
  const { UPSERT_BUCKET_SQL } = await import('../packages/server-core/src/http-utils.mjs');
  const { usageAfterFloor, quotaCheckpointColumn } = await import('../packages/server-core/src/quota-boundary.mjs');
  const migrations = new URL('../packages/worker/migrations/', import.meta.url);
  const hour = Math.floor(Date.now() / 3_600_000) * 3_600_000;
  for (const manual of [true, false]) {
    const DB = createMockD1Binding();
    t.after(() => DB.close());
    const apply = file => DB.exec(readFileSync(new URL(file, migrations), 'utf8'));
    readdirSync(migrations).filter(f => f.endsWith('.sql') && f < '0025').sort().forEach(apply);
    const db = createD1Adapter(DB);
    const key = ['seat', 'pc', hour, 'cli', 'Gemini 4 Neon'];
    await db.run(`INSERT INTO usage_buckets(member_id, device_id, bucket_hour_ms, source, model,
      input_tokens, output_tokens, cache_read_tokens, thinking_tokens, steps, updated_at)
      VALUES (?, ?, ?, ?, ?, 100, 10, 50, 1, 3, ?)`, [...key, hour + 3000]);
    if (manual) apply('0025_quota_checkpoints.sql');
    await ensureSchema(db);
    await ensureSchema(db);
    const old = await db.get('SELECT * FROM usage_buckets');
    assert.equal(old.quota_checkpoints, null);
    assert.equal(old.input_tokens, 100);
    const read = () => db.get(`SELECT bucket_hour_ms, input_tokens, output_tokens, cache_read_tokens,
      thinking_tokens, steps, updated_at, ${quotaCheckpointColumn} FROM usage_buckets`);
    await db.run(UPSERT_BUCKET_SQL, [...key, 120, 17, 53, 2, 4, 0.12, hour + 10_000]);
    assert.equal((await read()).quota_checkpoints, null, 'do not fetch unused observations');
    await db.run(`INSERT INTO quota_pool_changes (pool, remaining_pct, observed_at, cycle_floor_at)
      VALUES ('gemini-weekly', 98, ?, ?)`, [hour + 11_000, hour + 5000]);
    const delta = usageAfterFloor(await read(), hour + 5000);
    assert.deepEqual([delta.input_tokens, delta.output_tokens, delta.cache_read_tokens, delta.thinking_tokens, delta.steps],
      [20, 7, 3, 1, 1]);
    for (let i = 1; i <= 130; i++) {
      await db.run(UPSERT_BUCKET_SQL, [...key, 120 + i, 17, 53, 2, 4 + i, 0.12, hour + 10_000 + i]);
    }
    const latest = await read();
    // More than 120 updates per hour are possible at the supported 15s interval.
    // Five increments after a late reset must not include the ten earlier ones.
    assert.equal(usageAfterFloor(latest, hour + 10_125).steps, 5);
    assert.equal(usageAfterFloor(latest, hour + 5000).steps, 131, 'preserve the early floor after high-frequency updates');
    await db.run(UPSERT_BUCKET_SQL, [...key, 260, 17, 53, 2, 135, 0.12, hour + 4000]);
    const outOfOrder = await read();
    assert.equal(outOfOrder.updated_at, latest.updated_at, 'a late write cannot move the whole bucket behind a floor');
    assert.equal(usageAfterFloor(outOfOrder, hour + 5000).steps, 132);
    const day = 24 * 3_600_000;
    await pruneStaleRecords(db, { now: hour + 14 * day });
    assert.equal(usageAfterFloor(await read(), hour + 5000).steps, 132);
    await pruneStaleRecords(db, { now: hour + 16 * day });
    const pruned = await db.get('SELECT * FROM usage_buckets');
    assert.equal(pruned.quota_checkpoints, null);
    assert.equal(pruned.steps, 135);
    assert.equal(pruned.input_tokens, 260);
  }
});

test('#60: checkpoint compaction preserves the full 15-second schedule and later seconds of manual bursts', async t => {
  const { UPSERT_BUCKET_SQL } = await import('../packages/server-core/src/http-utils.mjs');
  const { usageAfterFloor } = await import('../packages/server-core/src/quota-boundary.mjs');
  const DB = createMockD1Binding();
  t.after(() => DB.close());
  const db = createD1Adapter(DB);
  await ensureSchema(db);
  const hour = Date.UTC(2026, 11, 25, 10);
  for (const [period, count] of [[15_000, 240], [100, 500]]) {
    const key = ['seat', 'pc' + period, hour, 'cli', 'Gemini 4 Neon'];
    for (let i = 0; i < count; i++) {
      await db.run(UPSERT_BUCKET_SQL, [...key, 1_000_000 * i, 10_000 * i, 100_000 * i, 500 * i, i + 1, 0, hour + i * period]);
    }
    const row = await db.get('SELECT * FROM usage_buckets WHERE device_id = ?', [key[1]]);
    assert.ok(row.quota_checkpoints.length > 8192);
    const samples = row.quota_checkpoints.split('\n').length;
    if (period === 15_000) assert.equal(samples, count - 1);
    else assert.ok(samples < count - 1, 'coalesce rapid changes within a second');
    const stride = Math.max(1, 1000 / period);
    for (let i = stride - 1; i < count - 1; i += stride) {
      assert.equal(usageAfterFloor(row, hour + i * period).steps, count - i - 1);
    }
  }
});

test('#78: v0.7.32 D1 upgrade preserves weekly checkpoints and handles a damaged segment record', async t => {
  const { quotaCheckpointColumn } = await import('../packages/server-core/src/quota-boundary.mjs');
  const migrations = new URL('../packages/worker/migrations/', import.meta.url);
  const files = readdirSync(migrations).filter(f => f.endsWith('.sql')).sort();
  for (const mode of ['runtime', 'migrations']) {
    const DB = createMockD1Binding();
    t.after(() => DB.close());
    const db = createD1Adapter(DB);
    const apply = file => DB.exec(readFileSync(new URL(file, migrations), 'utf8'));
    files.filter(f => f < '0028').forEach(apply);
    DB.exec(`
      INSERT INTO settings(key, value, updated_at) VALUES ('schema_version', '2026-12-28.2', 1);
      INSERT INTO weekly_pool_snapshots (pool, cycle_reset_at, cycle_start_ms, remaining_pct, consumed_pct,
        attributed_consumed_pct, total_steps, member_shares_json, observed_at, updated_at)
      VALUES ('gemini', 1800604800010, 1800000000010, 70, 30, 30, 20, '[]', 1800000000015, 1800000000015);
    `);
    if (mode === 'migrations') files.filter(f => f >= '0028').forEach(apply);
    assert.equal(await ensureSchemaVersioned(db), true);
    assert.equal(await ensureSchemaVersioned(db), false);
    const row = await db.get('SELECT segments_json, total_steps FROM weekly_pool_snapshots');
    assert.equal(row.segments_json, null);
    assert.equal(row.total_steps, 20);
    assert.equal((await db.get('SELECT count(*) AS n FROM billing_statements')).n, 0);
    await db.run("UPDATE weekly_pool_snapshots SET segments_json = ?", [JSON.stringify({ currentStartMs: 1800010800020 })]);
    const getCheckpoint = ms => db.get(`SELECT ${quotaCheckpointColumn}
      FROM (SELECT ? AS bucket_hour_ms, 'previous reading' AS quota_checkpoints)`, [ms]);
    for (const ms of [1800000000000, 1800010800000, 1800604800000]) {
      assert.equal((await getCheckpoint(ms)).quota_checkpoints, 'previous reading');
    }
    assert.equal((await getCheckpoint(1800014400000)).quota_checkpoints, null);
    await db.run("UPDATE weekly_pool_snapshots SET segments_json = 'invalid'");
    assert.equal((await getCheckpoint(1800010800000)).quota_checkpoints, null);
    assert.equal((await getCheckpoint(1800000000000)).quota_checkpoints, 'previous reading');
  }
});

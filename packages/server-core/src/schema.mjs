// Unified SQLite / Cloudflare D1 schema.
// Identical SQL works on both Cloudflare D1 and Node.js built-in node:sqlite.

import { QUOTA_WINDOWS } from '../../core/src/quota-windows.mjs';

const quotaMetadataColumns = QUOTA_WINDOWS.flatMap(({column}) => [
  [column + '_observed_at', 'INTEGER'],
  [column + '_provider', 'TEXT'],
  [column + '_verified', 'INTEGER'],
]);

// Google Family Group official seat limit: 1 family manager + up to 5 family members = 6 total.
export const MAX_FAMILY_MEMBERS = 6;

// Bump this whenever SCHEMA_STATEMENTS or the data migrations below change so every
// cold isolate re-runs ensureSchema() once. Already-migrated databases store it under
// settings.key = 'schema_version' and cold starts then cost a single D1 round-trip.
// .1 = v0.7.7 upstream columns (members.quota_pct_gemini / members.quota_pct_3p).
// 2026-12-14.1 = v0.7.10 pool full-coverage watermark (quota_pool_changes.covered_pct/at/usd).
// 2026-12-15.1 = individual quota window timestamps, provenance and identity verification.
// 2026-12-16.1 = one-time correction of duplicated native forks, including interrupted batches.
// 2026-12-17.1 = weekly pool baseline for provisional allocation.
// 2026-12-18.1 = member_devices.downgraded_at & retired_at, one-time device backfill, and composite query indexes.
// 2026-12-20.1 = one-time Gemini pool watermark/solo calibration for built-in Carbon 3x quotaMultiplier (#50).
// 2026-12-21.1 = weekly_pool_snapshots table for pre-reset per-pool usage snapshots & inverse rebalancing.
// 2026-12-25.1 = backfill pending_coverage_pct & total_weight_usd on pre-release weekly_pool_snapshots tables; quota_pool_changes.cycle_floor_at (#60) and member_tokens additional device invites (#57).
// 2026-12-26.1 = earlier hourly observations for mid-hour quota resets (#60).
// 2026-12-28.1 = independent device activity timestamps (#68).
// 2026-12-28.2 = optional manual lock scope (#67).
// 2026-12-31.1 = weekly_pool_snapshots.segments_json to accumulate mid-cycle resets under the same resetAt.
// 2026-12-31.2 = immutable monthly billing statements (#75).
export const SCHEMA_VERSION = '2026-12-31.2';
export const SCHEMA_VERSION_SETTING_KEY = 'schema_version';
export const QUOTA_REFRESH_KEY = 'master_quota_refresh';
export const DEVICES_BACKFILLED_KEY = 'devices_backfilled_v1';
export const QUOTA_MULTIPLIERS_CALIBRATED_KEY = 'quota_multipliers_calibrated_v1';
export const INTERNAL_SETTING_KEYS = new Set([
  SCHEMA_VERSION_SETTING_KEY,
  QUOTA_REFRESH_KEY,
  DEVICES_BACKFILLED_KEY,
  QUOTA_MULTIPLIERS_CALIBRATED_KEY,
]);

export const SCHEMA_STATEMENTS = Object.freeze([
  `CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS members (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'member',
    color TEXT NOT NULL DEFAULT '#2383e2',
    token_hash TEXT NOT NULL UNIQUE,
    expected_email_hash TEXT,
    email_hint TEXT,
    email_address TEXT,
    quota_pct REAL,
    quota_pct_gemini REAL,
    quota_pct_3p REAL,
    daily_cap_usd REAL,
    weekly_cap_usd REAL,
    cycle_cap_usd REAL,
    active INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER,
    last_client_kind TEXT,
    last_client_version TEXT,
    last_email_hash TEXT,
    last_account_status TEXT,
    lock_mode TEXT NOT NULL DEFAULT 'auto',
    lock_pool TEXT,
    lock_reason TEXT,
    lock_until INTEGER,
    locked_at INTEGER,
    usage_since INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS usage_buckets (
    member_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    bucket_hour_ms INTEGER NOT NULL,
    source TEXT NOT NULL,
    model TEXT NOT NULL,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    thinking_tokens INTEGER NOT NULL DEFAULT 0,
    steps INTEGER NOT NULL DEFAULT 0,
    est_usd REAL NOT NULL DEFAULT 0,
    native_forks_fixed INTEGER NOT NULL DEFAULT 0,
    quota_checkpoints TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (member_id, device_id, bucket_hour_ms, source, model)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_usage_buckets_hour ON usage_buckets (bucket_hour_ms)`,
  `CREATE INDEX IF NOT EXISTS idx_usage_buckets_member_hour ON usage_buckets (member_id, bucket_hour_ms)`,
  `CREATE TABLE IF NOT EXISTS credit_snapshots (
    id TEXT PRIMARY KEY,
    balance REAL NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    recorded_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_credit_snapshots_time ON credit_snapshots (recorded_at DESC)`,
  `CREATE TABLE IF NOT EXISTS alert_log (
    alert_key TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    summary TEXT NOT NULL,
    sent_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS device_odometers (
    member_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    max_db_files INTEGER NOT NULL DEFAULT 0,
    max_all_time_steps INTEGER NOT NULL DEFAULT 0,
    max_all_time_tokens INTEGER NOT NULL DEFAULT 0,
    last_db_files INTEGER NOT NULL DEFAULT 0,
    last_all_time_steps INTEGER NOT NULL DEFAULT 0,
    last_all_time_tokens INTEGER NOT NULL DEFAULT 0,
    last_nonzero_at INTEGER,
    session_watermarks_json TEXT,
    native_forks_fixed INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (member_id, device_id)
  )`,
  `CREATE TABLE IF NOT EXISTS quota_drop_snapshots (
    id TEXT PRIMARY KEY,
    pool TEXT NOT NULL,
    mode TEXT NOT NULL,
    drop_pct REAL NOT NULL,
    remaining_pct REAL NOT NULL,
    reported_usd REAL NOT NULL DEFAULT 0,
    member_states_json TEXT NOT NULL,
    detected_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_quota_drop_snapshots_time ON quota_drop_snapshots (detected_at DESC)`,
  `CREATE TABLE IF NOT EXISTS quota_solo_baselines (
    pool TEXT PRIMARY KEY,
    remaining_pct REAL NOT NULL,
    reset_at INTEGER,
    observed_at INTEGER NOT NULL,
    member_totals_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS quota_solo_samples (
    id TEXT PRIMARY KEY,
    pool TEXT NOT NULL,
    member_id TEXT NOT NULL,
    member_name TEXT NOT NULL,
    drop_pct REAL NOT NULL,
    delta_usd REAL NOT NULL,
    delta_tokens INTEGER NOT NULL DEFAULT 0,
    usd_per_pct REAL NOT NULL,
    tokens_per_pct REAL NOT NULL DEFAULT 0,
    window_start_at INTEGER NOT NULL,
    window_end_at INTEGER NOT NULL,
    detected_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_quota_solo_samples_time ON quota_solo_samples (detected_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_quota_solo_samples_pool_time ON quota_solo_samples (pool, detected_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_quota_solo_samples_pool_member ON quota_solo_samples (pool, member_id, detected_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_quota_solo_samples_member ON quota_solo_samples (member_id, window_start_at)`,
  `CREATE TABLE IF NOT EXISTS integrity_events (
    id TEXT PRIMARY KEY,
    member_id TEXT NOT NULL,
    member_name TEXT NOT NULL,
    device_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    severity TEXT NOT NULL DEFAULT 'warn',
    summary TEXT NOT NULL,
    detected_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_integrity_events_time ON integrity_events (detected_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_integrity_events_member ON integrity_events (member_id, detected_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_integrity_events_member_kind_time ON integrity_events (member_id, kind, detected_at DESC)`,
  `CREATE TABLE IF NOT EXISTS member_devices (
    member_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    platform TEXT,
    client_kind TEXT,
    client_version TEXT,
    last_ip TEXT,
    last_country TEXT,
    last_city TEXT,
    last_seen_at INTEGER NOT NULL,
    first_seen_at INTEGER NOT NULL,
    downgraded_at INTEGER,
    retired_at INTEGER,
    PRIMARY KEY (member_id, device_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_member_devices_member ON member_devices (member_id, last_seen_at DESC)`,
  `CREATE TABLE IF NOT EXISTS device_sync_coverage (
    member_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    through_at INTEGER NOT NULL,
    scan_at INTEGER,
    uploaded_at INTEGER,
    sync_trigger TEXT,
    pre_invocation_at INTEGER,
    policy_received_at INTEGER,
    quota_at INTEGER,
    PRIMARY KEY (member_id, device_id)
  )`,
  `CREATE TABLE IF NOT EXISTS quota_pool_changes (
    pool TEXT PRIMARY KEY,
    remaining_pct REAL NOT NULL,
    reset_at INTEGER,
    observed_at INTEGER NOT NULL,
    previous_pct REAL,
    previous_at INTEGER,
    covered_pct REAL,
    covered_at INTEGER,
    covered_usd REAL,
    baseline_json TEXT,
    cycle_floor_at INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS weekly_pool_snapshots (
    pool TEXT NOT NULL,
    cycle_reset_at INTEGER NOT NULL,
    cycle_start_ms INTEGER NOT NULL,
    plan_tier TEXT NOT NULL DEFAULT '',
    remaining_pct REAL NOT NULL,
    consumed_pct REAL NOT NULL,
    attributed_consumed_pct REAL NOT NULL,
    unattributed_pct REAL NOT NULL DEFAULT 0,
    pending_coverage_pct REAL NOT NULL DEFAULT 0,
    total_usd REAL NOT NULL DEFAULT 0,
    total_weight_usd REAL NOT NULL DEFAULT 0,
    total_tokens INTEGER NOT NULL DEFAULT 0,
    total_steps INTEGER NOT NULL DEFAULT 0,
    member_shares_json TEXT NOT NULL,
    segments_json TEXT,
    observed_at INTEGER NOT NULL,
    sealed_at INTEGER,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (pool, cycle_reset_at)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_weekly_pool_snapshots_reset ON weekly_pool_snapshots (cycle_reset_at DESC)`,
  `CREATE TABLE IF NOT EXISTS billing_statements (
    start_ms INTEGER PRIMARY KEY,
    end_ms INTEGER NOT NULL CHECK (end_ms > start_ms),
    confirmed_at INTEGER NOT NULL,
    timezone_offset_min INTEGER NOT NULL,
    usage_stamp TEXT NOT NULL,
    snapshot_json TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS subscription_quotas (
    scope TEXT PRIMARY KEY,
    member_id TEXT,
    account_label TEXT,
    plan_tier TEXT,
    gemini_5h_pct REAL,
    gemini_5h_reset_at INTEGER,
    gemini_weekly_pct REAL,
    gemini_weekly_reset_at INTEGER,
    third_party_5h_pct REAL,
    third_party_5h_reset_at INTEGER,
    third_party_weekly_pct REAL,
    third_party_weekly_reset_at INTEGER,
    ${quotaMetadataColumns.map(([name, type]) => name + ' ' + type).join(',\n    ')},
    source TEXT,
    observed_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_subscription_quotas_updated ON subscription_quotas (updated_at DESC)`,
  `CREATE TABLE IF NOT EXISTS auth_failures (
    bucket TEXT PRIMARY KEY,
    failures INTEGER NOT NULL,
    last_failure_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_auth_failures_time ON auth_failures (last_failure_at)`,
  `CREATE TABLE IF NOT EXISTS web_tickets (
    ticket_hash TEXT PRIMARY KEY,
    member_id TEXT,
    scope TEXT NOT NULL DEFAULT 'member',
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_web_tickets_expires ON web_tickets (expires_at)`,
  `CREATE INDEX IF NOT EXISTS idx_web_tickets_member ON web_tickets (member_id)`,
  `CREATE TABLE IF NOT EXISTS web_sessions (
    session_hash TEXT PRIMARY KEY,
    member_id TEXT,
    token_hash_snapshot TEXT,
    scope TEXT NOT NULL DEFAULT 'member',
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_web_sessions_member ON web_sessions (member_id)`,
  `CREATE INDEX IF NOT EXISTS idx_web_sessions_expires ON web_sessions (expires_at)`,
  `CREATE TABLE IF NOT EXISTS member_tokens (
    token_hash TEXT PRIMARY KEY,
    member_id TEXT NOT NULL,
    label TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_member_tokens_member ON member_tokens (member_id, created_at DESC)`,
]);

export const DEFAULT_SETTINGS = Object.freeze({
  boardTitle: 'Antigravity 家庭组',
  defaultDailyCapUsd: 10,
  defaultWeeklyCapUsd: 50,
  defaultCycleCapUsd: 150,
  cycleResetDay: 1,
  warnPct: 80,
  offlineAlertHours: 48,
  syncIntervalSeconds: 180,
  timezoneOffsetMin: 480,
  creditsPerUsd: 100,
  poolTotalCredits: 0,
  monthlyPlanCost: 0,
  monthlyPlanCurrency: 'USD',
  billingEnabled: false,
  customPricing: null,
  quotaMultipliers: null,
  pricingCache: null,
  webhookUrl: '',
  webhookType: 'auto',
  boardAccessMode: 'public',
  boardViewKey: '',
  maskPublicEmail: true,
  maskPublicIp: true,
  cleanModeConfig: {
    kpiMaster: true,
    kpiTotal: false,
    kpiQuota: false,
    kpiCache: false,
    ribbon: true,
    chart: false,
    models: false,
    banners: false,
    footer: false,
  },
  minClientVersion: '',
  overQuotaAction: 'notify',
  autoLockRequireFullSync: false,
  unlimitedQuotaPools: [],
  deployHookUrl: '',
  deployHookToken: '',
});

const LEGACY_COLUMN_MIGRATIONS = Object.freeze([
  ['device_sync_coverage', [
    ['scan_at', 'ALTER TABLE device_sync_coverage ADD COLUMN scan_at INTEGER'],
    ['uploaded_at', 'ALTER TABLE device_sync_coverage ADD COLUMN uploaded_at INTEGER'],
    ['sync_trigger', 'ALTER TABLE device_sync_coverage ADD COLUMN sync_trigger TEXT'],
    ['pre_invocation_at', 'ALTER TABLE device_sync_coverage ADD COLUMN pre_invocation_at INTEGER'],
    ['policy_received_at', 'ALTER TABLE device_sync_coverage ADD COLUMN policy_received_at INTEGER'],
    ['quota_at', 'ALTER TABLE device_sync_coverage ADD COLUMN quota_at INTEGER'],
  ]],
  ['usage_buckets', [
    ['native_forks_fixed', 'ALTER TABLE usage_buckets ADD COLUMN native_forks_fixed INTEGER NOT NULL DEFAULT 0'],
    ['quota_checkpoints', 'ALTER TABLE usage_buckets ADD COLUMN quota_checkpoints TEXT'],
  ]],
  ['subscription_quotas', quotaMetadataColumns.map(([name, type]) =>
    [name, `ALTER TABLE subscription_quotas ADD COLUMN ${name} ${type}`])],
  [
    'members',
    [
      ['role', "ALTER TABLE members ADD COLUMN role TEXT NOT NULL DEFAULT 'member'"],
      ['quota_pct', 'ALTER TABLE members ADD COLUMN quota_pct REAL'],
      ['expected_email_hash', 'ALTER TABLE members ADD COLUMN expected_email_hash TEXT'],
      ['email_hint', 'ALTER TABLE members ADD COLUMN email_hint TEXT'],
      ['email_address', 'ALTER TABLE members ADD COLUMN email_address TEXT'],
      ['last_email_hash', 'ALTER TABLE members ADD COLUMN last_email_hash TEXT'],
      ['last_account_status', 'ALTER TABLE members ADD COLUMN last_account_status TEXT'],
      ['lock_mode', "ALTER TABLE members ADD COLUMN lock_mode TEXT NOT NULL DEFAULT 'auto'"],
      ['lock_pool', 'ALTER TABLE members ADD COLUMN lock_pool TEXT'],
      ['lock_reason', 'ALTER TABLE members ADD COLUMN lock_reason TEXT'],
      ['lock_until', 'ALTER TABLE members ADD COLUMN lock_until INTEGER'],
      ['locked_at', 'ALTER TABLE members ADD COLUMN locked_at INTEGER'],
      ['usage_since', 'ALTER TABLE members ADD COLUMN usage_since INTEGER'],
      ['quota_pct_gemini', 'ALTER TABLE members ADD COLUMN quota_pct_gemini REAL'],
      ['quota_pct_3p', 'ALTER TABLE members ADD COLUMN quota_pct_3p REAL'],
    ],
  ],
  [
    'device_odometers',
    [
      ['session_watermarks_json', 'ALTER TABLE device_odometers ADD COLUMN session_watermarks_json TEXT'],
      ['native_forks_fixed', 'ALTER TABLE device_odometers ADD COLUMN native_forks_fixed INTEGER NOT NULL DEFAULT 0'],
    ],
  ],
  [
    'quota_pool_changes',
    [
      ['covered_pct', 'ALTER TABLE quota_pool_changes ADD COLUMN covered_pct REAL'],
      ['covered_at', 'ALTER TABLE quota_pool_changes ADD COLUMN covered_at INTEGER'],
      ['covered_usd', 'ALTER TABLE quota_pool_changes ADD COLUMN covered_usd REAL'],
      ['baseline_json', 'ALTER TABLE quota_pool_changes ADD COLUMN baseline_json TEXT'],
      ['cycle_floor_at', 'ALTER TABLE quota_pool_changes ADD COLUMN cycle_floor_at INTEGER'],
    ],
  ],
  [
    'member_devices',
    [
      ['downgraded_at', 'ALTER TABLE member_devices ADD COLUMN downgraded_at INTEGER'],
      ['retired_at', 'ALTER TABLE member_devices ADD COLUMN retired_at INTEGER'],
    ],
  ],
  [
    'weekly_pool_snapshots',
    [
      ['pending_coverage_pct', 'ALTER TABLE weekly_pool_snapshots ADD COLUMN pending_coverage_pct REAL NOT NULL DEFAULT 0'],
      ['total_weight_usd', 'ALTER TABLE weekly_pool_snapshots ADD COLUMN total_weight_usd REAL NOT NULL DEFAULT 0'],
      ['segments_json', 'ALTER TABLE weekly_pool_snapshots ADD COLUMN segments_json TEXT'],
    ],
  ],
]);

function isDuplicateColumnError(err) {
  return /duplicate column name/i.test(String(err?.message || err || ''));
}

function isNoSuchTableError(err) {
  return /no such table/i.test(String(err?.message || err || ''));
}

export async function ensureSchema(db) {
  if (typeof db.batch === 'function') {
    await db.batch(SCHEMA_STATEMENTS.map((sql) => ({ sql, params: [] })));
  } else {
    for (const sql of SCHEMA_STATEMENTS) {
      await db.run(sql);
    }
  }
  // Import old audit records once. Commits the table and its history together.
  const migrated = await db.get("SELECT name FROM sqlite_master WHERE type='table' AND name='device_version_state'");
  if (!migrated) {
    const migrationStmts = [
      { sql: `CREATE TABLE IF NOT EXISTS device_version_state (
          member_id TEXT NOT NULL, device_id TEXT NOT NULL,
          blocked_version TEXT, blocked_at INTEGER, block_revision INTEGER NOT NULL DEFAULT 0,
          success_version TEXT, success_at INTEGER,
          PRIMARY KEY (member_id, device_id)
        )`, params: [] },
      { sql: `INSERT OR IGNORE INTO device_version_state (member_id, device_id, success_version, success_at)
        SELECT member_id, device_id, client_version, last_seen_at FROM member_devices`, params: [] },
      { sql: `WITH blocks AS (
          SELECT member_id, device_id, MAX(detected_at) AS blocked_at FROM integrity_events
          WHERE kind='version.blocked' GROUP BY member_id, device_id
        ), ranked AS (
          SELECT b.*, d.device_id IS NOT NULL AS registered, ROW_NUMBER() OVER (
            PARTITION BY b.member_id, d.device_id IS NOT NULL ORDER BY b.blocked_at DESC, b.device_id
          ) AS position FROM blocks b LEFT JOIN member_devices d USING(member_id, device_id)
        )
        INSERT INTO device_version_state (member_id, device_id, blocked_at, block_revision)
        SELECT member_id, device_id, blocked_at, 1 FROM ranked WHERE registered OR position<=8
        ON CONFLICT(member_id, device_id) DO UPDATE SET blocked_at=excluded.blocked_at,
          block_revision=1,
          success_at=CASE WHEN excluded.blocked_at >= COALESCE(success_at, 0) THEN NULL ELSE success_at END,
          success_version=CASE WHEN excluded.blocked_at >= COALESCE(success_at, 0) THEN NULL ELSE success_version END
        WHERE block_revision=0`, params: [] },
    ];
    if (typeof db.batch === 'function') await db.batch(migrationStmts);
    else for (const s of migrationStmts) await db.run(s.sql, s.params);
  }
  // Legacy column upgrades for old self-hosted SQLite / Docker databases created before
  // these columns were added to CREATE TABLE above. packages/worker/migrations only runs
  // during Cloudflare deploys, so the Node/Docker path needs them here. Inspect existing
  // columns with PRAGMA table_info first so an already-current database runs zero ALTERs
  // even on the one-time transitional upgrade request (keeping D1 round-trips well below
  // Cloudflare Free Tier's 50-subrequest limit). Only ignore genuine duplicate-column
  // errors so transient D1/SQLite errors abort before stamping schema_version.
  const batchedMissing = [];
  const sequentialFallback = [];
  let addedQuotaBaselineCol = false;
  for (const [table, cols] of LEGACY_COLUMN_MIGRATIONS) {
    let existing = null;
    if (typeof db.all === 'function') {
      try {
        const info = await db.all(`PRAGMA table_info('${table}')`);
        if (Array.isArray(info) && info.length > 0) {
          existing = new Set(info.map((row) => row?.name).filter(Boolean));
        }
      } catch {
        // Fall back to attempting each ALTER TABLE below if driver rejects PRAGMA table_info.
      }
    }
    for (const [name, colSql] of cols) {
      if (existing && existing.has(name)) continue;
      if (table === 'quota_pool_changes' && name === 'baseline_json') addedQuotaBaselineCol = true;
      if (existing) batchedMissing.push({ sql: colSql, params: [] });
      else sequentialFallback.push(colSql);
    }
  }
  if (batchedMissing.length > 1 && typeof db.batch === 'function') {
    try {
      await db.batch(batchedMissing);
    } catch (err) {
      if (!isDuplicateColumnError(err)) throw err;
      for (const s of batchedMissing) {
        try {
          await db.run(s.sql);
        } catch (colErr) {
          if (!isDuplicateColumnError(colErr)) throw colErr;
        }
      }
    }
  } else {
    for (const s of batchedMissing) {
      try {
        await db.run(s.sql);
      } catch (err) {
        if (!isDuplicateColumnError(err)) throw err;
      }
    }
  }
  for (const colSql of sequentialFallback) {
    try {
      await db.run(colSql);
    } catch (err) {
      if (!isDuplicateColumnError(err)) throw err;
    }
  }

  // Create this only after upgrading old databases that lacked the column.
  await db.run('CREATE INDEX IF NOT EXISTS idx_quota_checkpoints_hour ON usage_buckets(bucket_hour_ms) WHERE quota_checkpoints IS NOT NULL');

  // One-time backfill of pre-existing device rows & downgrade timestamps into member_devices
  // (guarded by DEVICES_BACKFILLED_KEY so future invite rotations that intentionally clear
  // member_devices are never resurrected on subsequent schema upgrades).
  const backfilled = await db.get('SELECT value FROM settings WHERE key = ?', [DEVICES_BACKFILLED_KEY]);
  if (!backfilled) {
    const backfillStmts = [
      {
        sql: `INSERT OR IGNORE INTO member_devices (member_id, device_id, platform, client_kind, client_version, last_seen_at, first_seen_at)
              SELECT member_id, device_id, '', '', '', updated_at, updated_at FROM device_odometers WHERE device_id != '__removed__'`,
        params: [],
      },
      {
        sql: `INSERT OR IGNORE INTO member_devices (member_id, device_id, platform, client_kind, client_version, last_seen_at, first_seen_at)
              SELECT member_id, device_id, '', '', '', MAX(updated_at), MIN(updated_at) FROM usage_buckets WHERE device_id != '__removed__' GROUP BY member_id, device_id`,
        params: [],
      },
      {
        sql: `UPDATE member_devices
              SET downgraded_at = (
                SELECT MAX(e.detected_at) FROM integrity_events e
                WHERE e.member_id = member_devices.member_id AND e.device_id = member_devices.device_id AND e.kind = 'version.downgrade'
              )
              WHERE downgraded_at IS NULL
                AND EXISTS (
                  SELECT 1 FROM integrity_events e
                  WHERE e.member_id = member_devices.member_id AND e.device_id = member_devices.device_id AND e.kind = 'version.downgrade'
                )`,
        params: [],
      },
      {
        sql: `INSERT INTO settings (key, value, updated_at) VALUES (?, '1', ?)
              ON CONFLICT (key) DO UPDATE SET value = '1', updated_at = excluded.updated_at`,
        params: [DEVICES_BACKFILLED_KEY, Date.now()],
      },
    ];
    if (typeof db.batch === 'function') await db.batch(backfillStmts);
    else for (const s of backfillStmts) await db.run(s.sql, s.params);
  }

  // One-time Gemini pool watermark & solo-sample re-calibration (#50): pre-v0.7.22 databases
  // persisted `covered_usd`, `baseline_json`, `quota_solo_baselines`, and `quota_solo_samples`
  // with Gemini 4 Carbon weighted at 1x instead of 3x. Reset non-100% Gemini watermarks/solo rows
  // once so the upgraded server never mixes 1x historical watermarks/samples with 3x live buckets.
  const multCalibrated = await db.get('SELECT value FROM settings WHERE key = ?', [QUOTA_MULTIPLIERS_CALIBRATED_KEY]);
  if (!multCalibrated) {
    const calNow = Date.now();
    const prevInvExpr = `CASE
      WHEN NOT json_valid(baseline_json) THEN 0
      WHEN json_type(baseline_json, '$.invalidatedAt') = 'integer'
        AND json_extract(baseline_json, '$.invalidatedAt') BETWEEN 1 AND 8640000000000000
      THEN json_extract(baseline_json, '$.invalidatedAt')
      ELSE 0 END`;
    const baselineResetExpr = addedQuotaBaselineCol
      ? `CASE WHEN baseline_json IS NOT NULL THEN json_object('invalidatedAt', max(CAST(? AS INTEGER), ${prevInvExpr})) ELSE NULL END`
      : `json_object('invalidatedAt', max(CAST(? AS INTEGER), ${prevInvExpr}))`;
    const calStmts = [
      {
        sql: `UPDATE quota_pool_changes
              SET covered_pct = CASE WHEN covered_pct >= 99.5 THEN covered_pct ELSE NULL END,
                  covered_at = CASE WHEN covered_pct >= 99.5 THEN covered_at ELSE NULL END,
                  covered_usd = CASE WHEN covered_pct >= 99.5 THEN 0 ELSE NULL END,
                  baseline_json = ${baselineResetExpr}
              WHERE pool = 'gemini-weekly'`,
        params: [calNow],
      },
      { sql: "DELETE FROM quota_solo_baselines WHERE pool = 'gemini'", params: [] },
      { sql: "DELETE FROM quota_solo_samples WHERE pool = 'gemini'", params: [] },
      {
        sql: `INSERT INTO settings (key, value, updated_at) VALUES (?, '1', ?)
              ON CONFLICT (key) DO UPDATE SET value = '1', updated_at = excluded.updated_at`,
        params: [QUOTA_MULTIPLIERS_CALIBRATED_KEY, calNow],
      },
    ];
    if (typeof db.batch === 'function') await db.batch(calStmts);
    else for (const s of calStmts) await db.run(s.sql, s.params);
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;
export const USAGE_RETENTION_MS = 732 * DAY_MS;

export async function pruneStaleRecords(
  db,
  {
    now = Date.now(),
    authFailuresTtlMs = DAY_MS,
    alertLogTtlMs = 60 * DAY_MS,
    quotaSnapshotsTtlMs = 30 * DAY_MS,
    integrityEventsTtlMs = 90 * DAY_MS,
    usageBucketsTtlMs = USAGE_RETENTION_MS,
    weeklySnapshotsTtlMs = 180 * DAY_MS,
  } = {},
) {
  const stmts = [
    { sql: 'DELETE FROM web_tickets WHERE expires_at <= ?', params: [now] },
    { sql: 'DELETE FROM web_sessions WHERE expires_at <= ?', params: [now] },
    { sql: 'DELETE FROM auth_failures WHERE last_failure_at < ?', params: [now - authFailuresTtlMs] },
    { sql: 'DELETE FROM alert_log WHERE sent_at < ?', params: [now - alertLogTtlMs] },
    { sql: 'DELETE FROM quota_drop_snapshots WHERE detected_at < ?', params: [now - quotaSnapshotsTtlMs] },
    { sql: 'DELETE FROM quota_solo_samples WHERE detected_at < ?', params: [now - quotaSnapshotsTtlMs] },
    { sql: 'DELETE FROM integrity_events WHERE detected_at < ?', params: [now - integrityEventsTtlMs] },
    { sql: 'DELETE FROM usage_buckets WHERE bucket_hour_ms < ?', params: [now - usageBucketsTtlMs] },
    // Cover the current week plus the previous week's late-backfill window.
    { sql: 'UPDATE usage_buckets SET quota_checkpoints = NULL WHERE quota_checkpoints IS NOT NULL AND bucket_hour_ms < ?',
      params: [now - 15 * DAY_MS] },
  ];
  const weeklySnapStmts = [
    {
      sql: 'UPDATE weekly_pool_snapshots SET sealed_at = cycle_reset_at, updated_at = ? WHERE sealed_at IS NULL AND cycle_reset_at <= ?',
      params: [now, now - 2 * 3_600_000],
    },
    { sql: 'DELETE FROM weekly_pool_snapshots WHERE cycle_reset_at < ?', params: [now - weeklySnapshotsTtlMs] },
  ];
  if (typeof db.batch === 'function') {
    await db.batch(stmts);
  } else {
    for (const s of stmts) {
      await db.run(s.sql, s.params);
    }
  }
  try {
    if (typeof db.batch === 'function') {
      await db.batch(weeklySnapStmts);
    } else {
      for (const s of weeklySnapStmts) {
        await db.run(s.sql, s.params);
      }
    }
  } catch (err) {
    if (!/no such table/i.test(String(err?.message || err || ''))) throw err;
  }
  return { ok: true, prunedAt: now };
}

// Cheap cold-start sentinel: one settings lookup instead of the full ensureSchema() pass.
// Only a missing settings table (brand-new database) falls through to full migration;
// transient DB outages rethrow immediately so callers fail fast with 503 instead of
// amplifying into concurrent DDL write storms.
export async function ensureSchemaVersioned(db) {
  try {
    const row = await db.get('SELECT value FROM settings WHERE key = ?', [SCHEMA_VERSION_SETTING_KEY]);
    if (row && String(row.value) === SCHEMA_VERSION) return false;
  } catch (err) {
    if (!isNoSuchTableError(err)) throw err;
  }
  await ensureSchema(db);
  await db.run(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [SCHEMA_VERSION_SETTING_KEY, SCHEMA_VERSION, Date.now()],
  );
  return true;
}

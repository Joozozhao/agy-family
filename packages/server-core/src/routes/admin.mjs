// Admin console REST routes (/api/admin/* — strict same-origin, zero wildcard CORS).

import { quotaCheckpointColumn } from '../quota-boundary.mjs';
import { deviceVersionReports } from '../version-reports.mjs';
import { encodeInviteUri } from '../../../core/src/invite.mjs';
import { sanitizeQuotaMultipliersMap } from '../../../core/src/pricing.mjs';
import { clampSyncIntervalSeconds } from '../../../core/src/sync-interval-policy.mjs';
import { safeVersion } from '../../../core/src/version-recovery.mjs';
import { randomId, randomToken, sha256Hex } from '../crypto.mjs';
import {
  adminJsonRes,
  ALLOWED_SETTINGS_KEYS,
  ARCHIVED_DEVICE_ID,
  buildSubscriptionQuotaParams,
  inferPublicOrigin,
  normalizeCleanModeConfig,
  normalizeMinClientVersionSetting,
  parseMemberEmailInput,
  parseQuotaPctInput,
  readJsonBody,
  RECENT_CLIENT_VERSIONS,
  resolveEffectiveMinClientVersion,
  runBatchedWrites,
  runBatchRead,
  safeDecodeURIComponent,
  SERVER_VERSION,
  UPSERT_SUBSCRIPTION_QUOTA_SQL,
} from '../http-utils.mjs';
import {
  compareSemverStr,
  maybeAlertLowMasterQuota,
  maybeAlertMemberQuotaThresholds,
  reportQuotaChange,
} from '../quota-alerts.mjs';
import { MAX_FAMILY_MEMBERS, QUOTA_REFRESH_KEY } from '../schema.mjs';
import { handleQuotaRefresh, readQuotaRefresh } from './quota-refresh.mjs';
import { handleBillingRoute } from './billing.mjs';
import {
  buildAdminAuditDiagnostics,
  buildAdminQuotaHistory,
  buildBoardPayload,
  buildEffectivePricingTable,
  checkOfflineMembersAndAlert,
  computeCreditsReconciliation,
  computeMemberCapsFromBuckets,
  computeMemberCapsSnapshot,
  evaluateMemberLockState,
  getPeriodWindow,
  loadMasterSubscriptionQuota,
  loadSettings,
  MEMBER_POOL_QUOTA_COLUMNS,
  memberPinnedQuotaPct,
  normalizeMemberLockMode,
  normalizeSubscriptionQuotaPayload,
  normalizeUnlimitedQuotaPools,
  reconcileFamilySubscriptionQuota,
  recordWeeklyPoolSnapshots,
  resolveFamilyPoolQuotas,
  resolveFamilyQuotas,
  roundQuotaDisplayPct,
  sanitizeLockReason,
  syncServerPricingCache,
} from '../stats.mjs';
import { deviceDiagnostics } from '../device-activity.mjs';
import { deviceCoverageSql, invalidateWeeklyBaselines, recordCoveredWatermarks, recordPoolChanges } from '../usage-coverage.mjs';
import { dispatchWebhook, sendDedupedAlert, validateWebhookUrl } from '../webhooks.mjs';

function roundQuota1(n) {
  return Math.round((Number(n) || 0) * 10) / 10;
}

function validateQuotaPctInput(rawVal) {
  if (rawVal === undefined) return { provided: false, value: undefined, error: '' };
  if (rawVal === null || (typeof rawVal === 'string' && rawVal.trim() === '')) {
    return { provided: true, value: null, error: '' };
  }
  const n = Number(rawVal);
  if (!Number.isFinite(n) || n < 0) {
    return { provided: true, value: null, error: '配额比例必须为 0 到 100 之间的有效数字。' };
  }
  if (n > 100) {
    return { provided: true, value: null, error: '单个成员配额比例不能超过 100%。' };
  }
  return { provided: true, value: parseQuotaPctInput(n), error: '' };
}

const MIN_PLAUSIBLE_USAGE_SINCE_MS = Date.UTC(2000, 0, 1);
const MAX_FUTURE_USAGE_SINCE_SKEW_MS = 5 * 60_000;

function parseUsageSinceInput(raw, { timezoneOffsetMin = 480, now = Date.now() } = {}) {
  if (raw === undefined) return { provided: false, value: undefined, error: '' };
  if (raw === null || raw === '') return { provided: true, value: null, error: '' };
  const nowMs = Number.isFinite(Number(now)) ? Math.floor(Number(now)) : Date.now();
  const maxAllowedMs = nowMs + MAX_FUTURE_USAGE_SINCE_SKEW_MS;
  const validateTs = (ts) => {
    if (!Number.isFinite(ts) || ts < MIN_PLAUSIBLE_USAGE_SINCE_MS) {
      return { provided: true, value: null, error: '计入起始时间必须为有效的毫秒级时间戳（2000 年以后）。' };
    }
    if (ts > maxAllowedMs) {
      return { provided: true, value: null, error: '计入起始时间不能晚于当前时间。' };
    }
    return { provided: true, value: Math.floor(ts), error: '' };
  };
  const tzOffMs = (Number.isFinite(Number(timezoneOffsetMin)) ? Number(timezoneOffsetMin) : 480) * 60_000;
  if (typeof raw === 'number') {
    return validateTs(raw);
  }
  if (typeof raw !== 'string') {
    return { provided: true, value: null, error: '计入起始时间格式无效，请提供日期时间字符串或毫秒时间戳。' };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { provided: true, value: null, error: '' };
  if (trimmed.toLowerCase() === 'now') {
    return { provided: true, value: nowMs, error: '' };
  }
  if (/^\d+$/.test(trimmed)) {
    return validateTs(Number(trimmed));
  }
  const localDtMatch = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s](\d{2}):(\d{2})(?::(\d{2}))?)?$/);
  if (localDtMatch) {
    const y = Number(localDtMatch[1]);
    const mo = Number(localDtMatch[2]);
    const d = Number(localDtMatch[3]);
    const hh = Number(localDtMatch[4] || 0);
    const mm = Number(localDtMatch[5] || 0);
    const ss = Number(localDtMatch[6] || 0);
    const utcWall = Date.UTC(y, mo - 1, d, hh, mm, ss);
    const check = new Date(utcWall);
    if (
      !Number.isFinite(utcWall) ||
      check.getUTCFullYear() !== y ||
      check.getUTCMonth() !== mo - 1 ||
      check.getUTCDate() !== d ||
      hh > 23 ||
      mm > 59 ||
      ss > 59
    ) {
      return { provided: true, value: null, error: '计入起始时间格式无效，请提供有效日期时间。' };
    }
    const ts = Math.floor(utcWall - tzOffMs);
    if (ts < MIN_PLAUSIBLE_USAGE_SINCE_MS) {
      return { provided: true, value: null, error: '计入起始时间不能早于 2000 年。' };
    }
    if (ts > maxAllowedMs) {
      return { provided: true, value: null, error: '计入起始时间不能晚于当前时间。' };
    }
    return { provided: true, value: ts, error: '' };
  }
  const parsed = Date.parse(trimmed);
  if (Number.isFinite(parsed)) {
    return validateTs(parsed);
  }
  return { provided: true, value: null, error: '计入起始时间格式无效，请提供有效日期时间或毫秒时间戳。' };
}

// Each scope must keep manual pins <= 100%: the total share, plus each subscription pool where
// `quota_pct_<pool> ?? quota_pct` applies (an explicit 0 overrides, NULL inherits the total share).
const MEMBER_QUOTA_SCOPES = [
  { pool: null, label: '' },
  { pool: 'gemini', label: 'Gemini 池' },
  { pool: 'thirdParty', label: 'Claude / 第三方池' },
];
const MEMBER_QUOTA_COLUMNS_SQL = `quota_pct, ${MEMBER_POOL_QUOTA_COLUMNS.gemini}, ${MEMBER_POOL_QUOTA_COLUMNS.thirdParty}`;

function sumPinnedQuota(rows, excludeId = null, pool = null) {
  let sum = 0;
  for (const r of rows || []) {
    if (!r || !r.active) continue;
    if (excludeId && r.id === excludeId) continue;
    sum += memberPinnedQuotaPct(r, pool) ?? 0;
  }
  return roundQuota1(sum);
}

/** First scope where `candidate` (a member row with next quota values) would push manual pins over 100%. */
function findQuotaScopeOverflow(rows, candidate, excludeId = null) {
  for (const scope of MEMBER_QUOTA_SCOPES) {
    const requested = memberPinnedQuotaPct(candidate, scope.pool);
    if (requested === null) continue;
    const otherPinnedSum = sumPinnedQuota(rows, excludeId, scope.pool);
    const totalAfter = roundQuota1(otherPinnedSum + requested);
    if (totalAfter > 100) {
      return { ...scope, requested, otherPinnedSum, totalAfter, availableQuotaPct: roundQuota1(Math.max(0, 100 - otherPinnedSum)) };
    }
  }
  return null;
}

/** Parse `quotaPct` / `quotaPctGemini` / `quotaPct3p` from a request body; `provided: false` keeps the stored value. */
function parseMemberQuotaInputs(body) {
  const fields = { quota_pct: body?.quotaPct, quota_pct_gemini: body?.quotaPctGemini, quota_pct_3p: body?.quotaPct3p };
  const parsed = {};
  for (const [column, raw] of Object.entries(fields)) {
    const res = validateQuotaPctInput(raw);
    if (res.error) return { error: res.error };
    parsed[column] = res;
  }
  return { parsed, error: '' };
}

function parseOptionalUsdCap(rawVal) {
  if (rawVal === undefined) return { provided: false, value: undefined, error: '' };
  if (rawVal === null || (typeof rawVal === 'string' && rawVal.trim() === '')) {
    return { provided: true, value: null, error: '' };
  }
  const n = Number(rawVal);
  if (!Number.isFinite(n) || n < 0) {
    return { provided: true, value: null, error: 'USD 上限必须为非负有效数字。' };
  }
  return { provided: true, value: Math.round(n * 100) / 100, error: '' };
}

const UPGRADE_COOLDOWN_MS = 30_000;
const upgradeCooldownByDb = new WeakMap();

function sanitizeAdminSettings(settings) {
  const deployHookUrl = String(settings?.deployHookUrl || '').trim();
  return {
    ...settings,
    deployHookUrl,
    deployHookToken: '',
    deployHookConfigured: Boolean(deployHookUrl),
    deployHookTokenConfigured: Boolean(String(settings?.deployHookToken || '').trim()),
  };
}

export async function handleAdminRoute({ request, url, path, now, ctx }) {
  if (!path.startsWith('/api/admin/')) return null;

  const { db, publicBaseUrl, envDefaults, fetchFn, auth, runtime = 'node', serverVersion = SERVER_VERSION } = ctx;
  const authErr = await auth.requireAdmin(request, now, url);
  if (authErr) return authErr;

  if (path === '/api/admin/master-quota/refresh') return handleQuotaRefresh(db, request, now);
  if (path === '/api/admin/billing' || path.startsWith('/api/admin/billing/')) {
    return handleBillingRoute({ db, request, url, path, now, envDefaults });
  }

  if (request.method === 'GET' && path === '/api/admin/overview') {
    const settings = await loadSettings(db, envDefaults);
    const membersRows = await db.all(
      "SELECT id, name, role, color, quota_pct, quota_pct_gemini, quota_pct_3p, expected_email_hash, email_hint, email_address, last_account_status, daily_cap_usd, weekly_cap_usd, cycle_cap_usd, active, created_at, usage_since, last_seen_at, last_client_kind, last_client_version, lock_mode, lock_pool, lock_reason, lock_until, locked_at FROM members ORDER BY CASE WHEN role = 'manager' THEN 0 ELSE 1 END, created_at ASC",
    );
    const activeMemberRows = (membersRows || []).filter((m) => m.active);
    const resolvedQuotas = resolveFamilyQuotas(activeMemberRows);
    const resolvedPoolQuotas = resolveFamilyPoolQuotas(activeMemberRows);
    const overviewRaw = {};
    const overviewBoard = await buildBoardPayload(db, {
      period: 'today',
      envDefaults,
      now,
      preloadedSettings: settings,
      outRaw: overviewRaw,
    });
    const boardMemberById = new Map((overviewBoard.members || []).map((bm) => [bm.id, bm]));
    let deviceRows = [];
    try {
      deviceRows = await db.all(deviceCoverageSql);
    } catch {
      deviceRows = [];
    }
    const devicesByMember = new Map();
    for (const d of deviceRows || []) {
      if (d.retired_at != null || d.device_id === ARCHIVED_DEVICE_ID) continue;
      const list = devicesByMember.get(d.member_id) || [];
      list.push({
        deviceId: d.device_id,
        platform: d.platform || '',
        clientKind: d.client_kind || '',
        clientVersion: d.client_version || '',
        lastIp: d.last_ip || '',
        lastCountry: d.last_country || '',
        lastCity: d.last_city || '',
        lastSeenAt: d.last_seen_at || null,
        firstSeenAt: d.first_seen_at || null,
        usageThroughAt: d.through_at || null,
        diagnostics: deviceDiagnostics(d),
      });
      devicesByMember.set(d.member_id, list);
    }

    const effectiveMinClientVersion = resolveEffectiveMinClientVersion(settings.minClientVersion);
    const reports = await deviceVersionReports(db, effectiveMinClientVersion);
    const versionDeviceCounts = new Map();
    const versionSet = new Set([SERVER_VERSION, ...RECENT_CLIENT_VERSIONS]);
    for (const d of deviceRows || []) {
      if (d.retired_at != null || d.device_id === ARCHIVED_DEVICE_ID) continue;
      const ver = safeVersion(d.client_version);
      if (ver) {
        versionSet.add(ver);
        versionDeviceCounts.set(ver, (versionDeviceCounts.get(ver) || 0) + 1);
      }
    }
    for (const m of membersRows || []) {
      const ver = safeVersion(m.last_client_version);
      if (ver) versionSet.add(ver);
    }
    const configuredPinnedVer = safeVersion(settings.minClientVersion);
    if (configuredPinnedVer) versionSet.add(configuredPinnedVer);
    const clientVersionOptions = Array.from(versionSet)
      .filter((ver) => safeVersion(ver))
      .sort((a, b) => compareSemverStr(b, a))
      .map((version) => ({
        version,
        deviceCount: versionDeviceCounts.get(version) || 0,
        isServerLatest: version === SERVER_VERSION,
      }));
    const members = (membersRows || []).map((m) => {
      const q = resolvedQuotas.get(m.id);
      const bm = boardMemberById.get(m.id) || null;
      const mCaps = m.active
        ? overviewRaw.capsByMemberId?.get(m.id) ||
          computeMemberCapsFromBuckets(overviewRaw.buckets || [], m, settings, now)
        : { capStatus: 'ok', capReason: '' };
      const mResetAt = bm?.subscriptionUsage?.[bm?.limitingQuotaPool || 'gemini']?.resetAt || overviewBoard.summary.quotaResetAt || null;
      const lock = evaluateMemberLockState({
        member: m,
        settings,
        quotaMode: overviewBoard.summary.quotaMode,
        quotaStatus: bm ? bm.quotaStatus : 'ok',
        quotaProvisional: Boolean(bm?.quotaProvisional),
        quotaPct: q ? q.quotaPct : null,
        subscriptionUsage: bm?.subscriptionUsage || null,
        capStatus: mCaps.capStatus,
        capReason: mCaps.capReason,
        resetAt: mResetAt,
        now,
      });
      return {
        ...m,
        expected_email_hash: m.expected_email_hash || null,
        account_bound: Boolean(m.expected_email_hash),
        account_status: m.expected_email_hash ? m.last_account_status || 'unknown' : 'unbound',
        effective_quota_pct: q ? roundQuotaDisplayPct(q.quotaPct) : 0,
        is_auto_quota: q ? q.isAutoQuota : m.quota_pct === null || m.quota_pct === undefined,
        effective_quota_pct_gemini: roundQuotaDisplayPct(resolvedPoolQuotas.gemini.get(m.id)?.quotaPct ?? 0),
        effective_quota_pct_3p: roundQuotaDisplayPct(resolvedPoolQuotas.thirdParty.get(m.id)?.quotaPct ?? 0),
        lock,
        versionReports: reports.get(m.id) || [],
        devices: devicesByMember.get(m.id) || [],
      };
    });
    const historyBucketsStartMs = now - 15 * 86_400_000;
    const overviewBucketsStartMs = Number(overviewRaw.bucketsRange?.startMs) || now;
    const overviewBatchStmts = [
      { sql: 'SELECT id, balance, note, recorded_at FROM credit_snapshots ORDER BY recorded_at DESC LIMIT 20', optional: true },
      { sql: 'SELECT alert_key, kind, summary, sent_at FROM alert_log ORDER BY sent_at DESC LIMIT 20', optional: true },
      {
        sql: 'SELECT id, member_id, member_name, device_id, kind, severity, summary, detected_at FROM integrity_events ORDER BY detected_at DESC LIMIT 30',
        optional: true,
      },
      {
        sql: 'SELECT member_id, device_id, blocked_version FROM device_version_state WHERE blocked_at IS NOT NULL AND success_at IS NULL',
        optional: true,
      },
      {
        sql: 'SELECT * FROM weekly_pool_snapshots ORDER BY cycle_reset_at DESC LIMIT 52',
        optional: true,
      },
    ];
    const needOlderHistoryBuckets = historyBucketsStartMs < overviewBucketsStartMs;
    if (needOlderHistoryBuckets) {
      overviewBatchStmts.push({
        sql: `SELECT member_id, device_id, bucket_hour_ms, source, model, input_tokens, output_tokens, cache_read_tokens, thinking_tokens, steps, est_usd, updated_at, ${quotaCheckpointColumn} FROM usage_buckets WHERE bucket_hour_ms >= ? AND bucket_hour_ms < ?`,
        params: [historyBucketsStartMs, overviewBucketsStartMs],
        optional: true,
      });
    }
    const [
      snapshots,
      alerts,
      integrityEvents,
      activeVersionBlockedRows,
      weeklySnapshotRows,
      olderHistoryBuckets,
    ] = await runBatchRead(db, overviewBatchStmts);
    const weeklySnapRes = await recordWeeklyPoolSnapshots(db, overviewBoard, {
      now,
      raw: overviewRaw,
      preloadedRows: weeklySnapshotRows,
    });
    const hasOlderLoaded = needOlderHistoryBuckets && Array.isArray(olderHistoryBuckets);
    const historyBuckets = hasOlderLoaded && olderHistoryBuckets.length > 0
      ? [...olderHistoryBuckets, ...(overviewRaw.buckets || [])]
      : (overviewRaw.buckets || []);
    const effectiveBucketsStartMs = hasOlderLoaded
      ? Math.min(historyBucketsStartMs, overviewBucketsStartMs)
      : overviewBucketsStartMs;
    const quotaHistory = buildAdminQuotaHistory({
      snapshotRows: weeklySnapRes.rows,
      allMembers: membersRows,
      activeMembers: activeMemberRows,
      devices: deviceRows,
      board: overviewBoard,
      buckets: historyBuckets,
      bucketsStartMs: effectiveBucketsStartMs,
      poolChanges: overviewRaw.poolChanges || [],
      dropSnapshots: overviewRaw.dropSnapshots || [],
      settings,
      now,
    });
    const masterSubscriptionQuota = await loadMasterSubscriptionQuota(
      db,
      now,
      activeMemberRows,
      overviewRaw.poolChanges || [],
    );
    const quotaCycleFloors = {
      gemini: overviewBoard.summary?.subscriptionPools?.gemini?.cycleFloorAt || null,
      thirdParty: overviewBoard.summary?.subscriptionPools?.thirdParty?.cycleFloorAt || null,
    };
    const auditDiagnostics = await buildAdminAuditDiagnostics(db, {
      members,
      settings,
      masterSubscriptionQuota,
      subscriptionPools: overviewBoard.summary?.subscriptionPools || null,
      integrityEvents,
      activeVersionBlockedRows,
      now,
      preloadedBuckets: overviewRaw.buckets,
      preloadedBucketsRange: overviewRaw.bucketsRange,
    });
    return adminJsonRes({
      settings: sanitizeAdminSettings(settings),
      runtime,
      effectiveMinClientVersion,
      clientVersionOptions,
      serverVersion,
      pricingTable: buildEffectivePricingTable(settings),
      masterSubscriptionQuota,
      quotaCycleFloors,
      quotaRefresh: await readQuotaRefresh(db, now),
      quotaHistory,
      members,
      maxMembers: MAX_FAMILY_MEMBERS,
      snapshots,
      alerts,
      integrityEvents,
      auditDiagnostics,
    });
  }

  if (request.method === 'POST' && path === '/api/admin/members') {
    const existingRows = await db.all(`SELECT id, color, ${MEMBER_QUOTA_COLUMNS_SQL}, active FROM members`);
    if ((existingRows || []).length >= MAX_FAMILY_MEMBERS) {
      return adminJsonRes(
        {
          error: `Google 家庭组最多支持 ${MAX_FAMILY_MEMBERS} 位成员（1 位家庭组管理员 + 5 位家庭成员）。`,
          maxMembers: MAX_FAMILY_MEMBERS,
        },
        400,
      );
    }

    const body = await readJsonBody(request);
    const name = String(body.name || '').trim().slice(0, 40);
    if (!name) return adminJsonRes({ error: 'Member name is required.' }, 400);
    const role = body.role === 'manager' ? 'manager' : 'member';
    const defaultPalette = ['#0891b2', '#1f8a65', '#3b7dd8', '#8b5cf6', '#6366f1', '#64748b'];
    const usedColors = new Set((existingRows || []).map((r) => String(r.color || '').toLowerCase()));
    const nextAutoColor = defaultPalette.find((c) => !usedColors.has(c)) || defaultPalette[(existingRows || []).length % defaultPalette.length];
    const color = /^#[0-9a-fA-F]{6}$/.test(String(body.color || '')) ? body.color : nextAutoColor;
    const quotaInputs = parseMemberQuotaInputs(body);
    if (quotaInputs.error) {
      return adminJsonRes({ error: quotaInputs.error }, 400);
    }
    const quotaPct = quotaInputs.parsed.quota_pct.provided ? quotaInputs.parsed.quota_pct.value : null;
    const quotaPctGemini = quotaInputs.parsed.quota_pct_gemini.provided ? quotaInputs.parsed.quota_pct_gemini.value : null;
    const quotaPct3p = quotaInputs.parsed.quota_pct_3p.provided ? quotaInputs.parsed.quota_pct_3p.value : null;
    const createOverflow = findQuotaScopeOverflow(existingRows, {
      quota_pct: quotaPct,
      quota_pct_gemini: quotaPctGemini,
      quota_pct_3p: quotaPct3p,
    });
    if (createOverflow) {
      return adminJsonRes(
        {
          error: `${createOverflow.label}成员配额总计不能超过 100%（已有成员已分配 ${createOverflow.otherPinnedSum}%，当前最多还可分配 ${createOverflow.availableQuotaPct}%）。`,
          quotaScope: createOverflow.pool || 'total',
          pinnedSum: createOverflow.otherPinnedSum,
          availableQuotaPct: createOverflow.availableQuotaPct,
          requestedQuotaPct: createOverflow.requested,
        },
        400,
      );
    }
    const emailParsed = await parseMemberEmailInput(body.email);
    const expectedEmailHash = emailParsed.action === 'set' ? emailParsed.hash : null;
    const emailHint = emailParsed.action === 'set' ? emailParsed.hint : null;
    const emailAddress = emailParsed.action === 'set' ? emailParsed.email : null;
    const initAccountStatus = expectedEmailHash ? 'unknown' : 'unbound';
    const dailyCapParsed = parseOptionalUsdCap(body.dailyCapUsd);
    const weeklyCapParsed = parseOptionalUsdCap(body.weeklyCapUsd);
    const cycleCapParsed = parseOptionalUsdCap(body.cycleCapUsd);
    const capErr = dailyCapParsed.error || weeklyCapParsed.error || cycleCapParsed.error;
    if (capErr) return adminJsonRes({ error: capErr }, 400);
    const dailyCap = dailyCapParsed.provided ? dailyCapParsed.value : null;
    const weeklyCap = weeklyCapParsed.provided ? weeklyCapParsed.value : null;
    const cycleCap = cycleCapParsed.provided ? cycleCapParsed.value : null;
    const settings = await loadSettings(db, envDefaults);
    const usageSinceParsed = parseUsageSinceInput(body.usageSince, { timezoneOffsetMin: settings.timezoneOffsetMin, now });
    if (usageSinceParsed.error) {
      return adminJsonRes({ error: usageSinceParsed.error }, 400);
    }
    const usageSince = usageSinceParsed.provided ? usageSinceParsed.value : null;

    const id = randomId('mem');
    const token = randomToken('agf');
    const tokenHash = await sha256Hex(token);

    const stmts = [];
    // Google Family Group rule: only one family manager per group.
    if (role === 'manager') {
      stmts.push({
        sql: "UPDATE members SET role = 'member' WHERE role = 'manager'",
        params: [],
      });
    }
    stmts.push({
      sql: `INSERT INTO members (id, name, role, color, token_hash, expected_email_hash, email_hint, email_address, last_account_status, quota_pct, quota_pct_gemini, quota_pct_3p, daily_cap_usd, weekly_cap_usd, cycle_cap_usd, active, created_at, usage_since)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      params: [
        id,
        name,
        role,
        color,
        tokenHash,
        expectedEmailHash,
        emailHint,
        emailAddress,
        initAccountStatus,
        quotaPct,
        quotaPctGemini,
        quotaPct3p,
        dailyCap,
        weeklyCap,
        cycleCap,
        now,
        usageSince,
      ],
    });
    await invalidateWeeklyBaselines(db, stmts, now);
    await runBatchedWrites(db, stmts);

    const origin = inferPublicOrigin(request, publicBaseUrl);
    const inviteUri = encodeInviteUri({
      url: origin,
      token,
      memberName: name,
      boardTitle: settings.boardTitle,
      viewKey: settings.boardViewKey || '',
      expectedEmailHash: expectedEmailHash || '',
    });

    return adminJsonRes(
      {
        ok: true,
        member: {
          id,
          name,
          role,
          color,
          quotaPct,
          quotaPctGemini,
          quotaPct3p,
          accountBound: Boolean(expectedEmailHash),
          emailHint,
          emailAddress,
          dailyCapUsd: dailyCap,
          weeklyCapUsd: weeklyCap,
          cycleCapUsd: cycleCap,
          createdAt: now,
          usageSince,
        },
        token,
        inviteUri,
      },
      201,
    );
  }

  const deviceInviteMatch = path.match(/^\/api\/admin\/members\/([^/]+)\/device-invite$/);
  if (request.method === 'POST' && deviceInviteMatch) {
    const id = safeDecodeURIComponent(deviceInviteMatch[1]);
    const member = await db.get(
      'SELECT id, name, color, expected_email_hash, email_hint, active FROM members WHERE id = ?',
      [id],
    );
    if (!member) return adminJsonRes({ error: 'Member not found.' }, 404);
    if (!member.active) {
      return adminJsonRes({ error: 'Cannot issue a device invite for a paused member. Resume the member first.' }, 409);
    }
    const body = await readJsonBody(request, 4096).catch(() => ({}));
    const label = String(body?.label || '').trim().replace(/[\x00-\x1f\x7f]+/g, ' ').slice(0, 48);
    const token = randomToken('agf');
    const tokenHash = await sha256Hex(token);
    try {
      // The count and insert must be one statement on both SQLite and D1.
      // An additional invite must never silently revoke a working credential.
      const result = await db.run(
        `INSERT INTO member_tokens (token_hash, member_id, label, created_at)
         SELECT ?, id, ?, ? FROM members WHERE id = ? AND active = 1
           AND (SELECT count(*) FROM member_tokens WHERE member_id = ?) < 16`,
        [tokenHash, label, now, id, id],
      );
      if (!(result?.meta?.changes ?? result?.changes)) {
        return adminJsonRes({
          error: 'Member inactive or limit of 16 additional invites reached. Existing invites are unchanged.',
        }, 409);
      }
    } catch (err) {
      if (/no such table:\s*member_tokens/i.test(String(err?.message || err || ''))) {
        return adminJsonRes({ error: 'Database migration 0024 required for additional device invites. Redeploy/restart server.' }, 503);
      }
      throw err;
    }

    const settings = await loadSettings(db, envDefaults, { includePricing: false });
    const origin = inferPublicOrigin(request, publicBaseUrl);
    const inviteUri = encodeInviteUri({
      url: origin,
      token,
      memberName: member.name,
      boardTitle: settings.boardTitle,
      viewKey: settings.boardViewKey || '',
      expectedEmailHash: member.expected_email_hash || '',
    });
    return adminJsonRes(
      {
        ok: true,
        member: { id: member.id, name: member.name, color: member.color, emailHint: member.email_hint || null },
        token,
        inviteUri,
        additionalDevice: true,
      },
      201,
    );
  }

  const rotateMatch = path.match(/^\/api\/admin\/members\/([^/]+)\/rotate$/);
  if (request.method === 'POST' && rotateMatch) {
    const id = safeDecodeURIComponent(rotateMatch[1]);
    const member = await db.get(
      'SELECT id, name, color, expected_email_hash, email_hint FROM members WHERE id = ?',
      [id],
    );
    if (!member) return adminJsonRes({ error: 'Member not found.' }, 404);

    const token = randomToken('agf');
    const tokenHash = await sha256Hex(token);
    const rotateStmts = [
      { sql: 'UPDATE members SET token_hash = ? WHERE id = ?', params: [tokenHash, id] },
      { sql: 'DELETE FROM member_tokens WHERE member_id = ?', params: [id] },
      { sql: 'DELETE FROM web_sessions WHERE member_id = ?', params: [id] },
      { sql: 'DELETE FROM web_tickets WHERE member_id = ?', params: [id] },
      // Soft-retire active device slots on invite rotation (preserving client_version, downgraded_at,
      // usage_buckets & device_odometers so weekly pool coverage doesn't stall and upgrade re-baselines
      // can never be replayed) so a member who switched computers after hitting the 8-device cap can re-enroll.
      { sql: 'UPDATE member_devices SET retired_at = ? WHERE member_id = ? AND retired_at IS NULL', params: [now, id] },
      { sql: 'DELETE FROM device_version_state WHERE member_id = ?', params: [id] },
    ];
    try {
      await runBatchedWrites(db, rotateStmts);
    } catch (err) {
      if (!/no such table:\s*member_tokens/i.test(String(err?.message || err || ''))) throw err;
      await runBatchedWrites(db, rotateStmts.filter((s) => !s.sql.includes('member_tokens')));
    }

    const settings = await loadSettings(db, envDefaults, { includePricing: false });
    const origin = inferPublicOrigin(request, publicBaseUrl);
    const inviteUri = encodeInviteUri({
      url: origin,
      token,
      memberName: member.name,
      boardTitle: settings.boardTitle,
      viewKey: settings.boardViewKey || '',
      expectedEmailHash: member.expected_email_hash || '',
    });
    return adminJsonRes({
      ok: true,
      member: { id: member.id, name: member.name, color: member.color, emailHint: member.email_hint || null },
      token,
      inviteUri,
      clearedDevices: true,
    });
  }

  if (request.method === 'PUT' && path === '/api/admin/members/quotas') {
    const body = await readJsonBody(request);
    const items = Array.isArray(body?.items) ? body.items : null;
    if (!items || items.length === 0 || items.length > MAX_FAMILY_MEMBERS * 2) {
      return adminJsonRes({ error: '请提供有效的成员配额列表。' }, 400);
    }
    const existingRows = await db.all(`SELECT id, ${MEMBER_QUOTA_COLUMNS_SQL}, active FROM members`);
    const byId = new Map((existingRows || []).map((r) => [r.id, r]));
    const updates = new Map();
    for (const item of items) {
      const mid = String(item?.id || '').trim();
      if (!mid || !byId.has(mid)) {
        return adminJsonRes({ error: `未找到成员：${mid || '(empty)'}` }, 404);
      }
      const quotaInputs = parseMemberQuotaInputs(item);
      if (quotaInputs.error) {
        return adminJsonRes({ error: quotaInputs.error }, 400);
      }
      const { quota_pct: total, quota_pct_gemini: gemini, quota_pct_3p: thirdParty } = quotaInputs.parsed;
      const prev = updates.get(mid) || byId.get(mid);
      // Keep stored `quota_pct` when a batch item only adjusts per-pool overrides; omitting all quota fields resets `quota_pct` to auto as before.
      updates.set(mid, {
        quota_pct: total.provided ? total.value : (gemini.provided || thirdParty.provided ? prev.quota_pct ?? null : null),
        quota_pct_gemini: gemini.provided ? gemini.value : prev.quota_pct_gemini ?? null,
        quota_pct_3p: thirdParty.provided ? thirdParty.value : prev.quota_pct_3p ?? null,
      });
    }
    const nextRows = (existingRows || []).map((r) => (updates.has(r.id) ? { ...r, ...updates.get(r.id) } : r));
    const pinnedSums = {};
    for (const scope of MEMBER_QUOTA_SCOPES) {
      const scopePinned = sumPinnedQuota(nextRows, null, scope.pool);
      pinnedSums[scope.pool || 'total'] = scopePinned;
      if (scopePinned > 100) {
        const overBy = roundQuota1(scopePinned - 100);
        return adminJsonRes(
          {
            error: `${scope.label}成员配额总计不能超过 100%（本次调整后总计 ${scopePinned}%，超出 ${overBy}%）。`,
            quotaScope: scope.pool || 'total',
            pinnedSum: scopePinned,
            overBy,
          },
          400,
        );
      }
    }
    const stmts = Array.from(updates.entries()).map(([mid, q]) => ({
      sql: `UPDATE members SET quota_pct = ?, ${MEMBER_POOL_QUOTA_COLUMNS.gemini} = ?, ${MEMBER_POOL_QUOTA_COLUMNS.thirdParty} = ? WHERE id = ?`,
      params: [q.quota_pct, q.quota_pct_gemini, q.quota_pct_3p, mid],
    }));
    if (stmts.length) await runBatchedWrites(db, stmts);
    return adminJsonRes({ ok: true, updated: stmts.length, pinnedSum: pinnedSums.total, pinnedSums });
  }

  const deviceMatch = path.match(/^\/api\/admin\/members\/([^/]+)\/devices\/([^/]+)$/);
  if (request.method === 'DELETE' && deviceMatch) {
    const memberId = safeDecodeURIComponent(deviceMatch[1]).trim();
    const deviceId = safeDecodeURIComponent(deviceMatch[2]).trim();
    if (!memberId || !deviceId || deviceId.length > 64 || deviceId === ARCHIVED_DEVICE_ID) {
      return adminJsonRes({ error: 'Invalid member or device ID.' }, 400);
    }
    const member = await db.get('SELECT id, name FROM members WHERE id = ?', [memberId]);
    if (!member) return adminJsonRes({ error: 'Member not found.' }, 404);

    let body = {};
    try {
      body = (await readJsonBody(request)) || {};
    } catch {
      body = {};
    }
    const purgeParam = url.searchParams.get('purgeUsage');
    const purgeUsage = purgeParam === '1' || purgeParam === 'true' || body?.purgeUsage === true;

    const [devRows, covRows, verRows, odoRows, cntRows] = await runBatchRead(db, [
      { sql: 'SELECT device_id, retired_at FROM member_devices WHERE member_id = ? AND device_id = ?', params: [memberId, deviceId], optional: true },
      { sql: 'SELECT device_id FROM device_sync_coverage WHERE member_id = ? AND device_id = ?', params: [memberId, deviceId], optional: true },
      { sql: 'SELECT device_id FROM device_version_state WHERE member_id = ? AND device_id = ?', params: [memberId, deviceId], optional: true },
      { sql: 'SELECT device_id FROM device_odometers WHERE member_id = ? AND device_id = ?', params: [memberId, deviceId], optional: true },
      { sql: 'SELECT COUNT(*) AS cnt FROM usage_buckets WHERE member_id = ? AND device_id = ?', params: [memberId, deviceId], optional: true },
    ]);
    const bucketCount = Number(cntRows?.[0]?.cnt) || 0;
    const activeDevRow = devRows?.[0] && devRows[0].retired_at == null ? devRows[0] : null;
    const hasDevice = Boolean(
      activeDevRow ||
        covRows?.length ||
        verRows?.length ||
        (purgeUsage ? odoRows?.length || bucketCount > 0 : !devRows?.length && (odoRows?.length || bucketCount > 0)),
    );
    if (!hasDevice) return adminJsonRes({ error: 'Device not found.' }, 404);

    // Soft-retire in `member_devices` (`retired_at = now`) rather than rewriting `usage_buckets` to `__removed__`:
    // 1. Default mode (`purgeUsage: false`) preserves 100% of historical usage in place with O(1) writes,
    //    prevents 2x double-counting if the old machine syncs again before `leave`, and retains `client_version`
    //    / `downgraded_at` / `device_odometers` anti-tamper watermarks.
    // 2. `purgeUsage: true` deletes the device's `usage_buckets` & `device_odometers` and invalidates weekly
    //    baselines, solo samples, and covered watermarks in the SAME atomic batch while keeping the tombstoned
    //    `member_devices` row (`retired_at = now`) so downgrade watermarks stay intact.
    const stmts = [
      {
        sql: `INSERT INTO member_devices (member_id, device_id, platform, client_kind, client_version, last_seen_at, first_seen_at, retired_at)
              VALUES (?, ?, '', '', '', ?, ?, ?)
              ON CONFLICT (member_id, device_id) DO UPDATE SET retired_at = excluded.retired_at`,
        params: [memberId, deviceId, now, now, now],
      },
      { sql: 'DELETE FROM device_sync_coverage WHERE member_id = ? AND device_id = ?', params: [memberId, deviceId] },
      { sql: 'DELETE FROM device_version_state WHERE member_id = ? AND device_id = ?', params: [memberId, deviceId] },
    ];
    if (purgeUsage) {
      if (bucketCount > 0) {
        stmts.push({
          sql: 'DELETE FROM usage_buckets WHERE member_id = ? AND device_id = ?',
          params: [memberId, deviceId],
        });
      }
      stmts.push({
        sql: 'DELETE FROM device_odometers WHERE member_id = ? AND device_id = ?',
        params: [memberId, deviceId],
      });
    }
    // Derive fallback active device metadata at commit time via correlated subqueries so a concurrent
    // `/api/sync` from another remaining device can never be overwritten with a stale pre-read snapshot.
    stmts.push({
      sql: `UPDATE members
            SET
              last_client_kind = (
                SELECT d.client_kind FROM member_devices d
                WHERE d.member_id = members.id AND d.retired_at IS NULL AND d.device_id != ? AND d.client_kind != ''
                ORDER BY d.last_seen_at DESC LIMIT 1
              ),
              last_client_version = (
                SELECT d.client_version FROM member_devices d
                WHERE d.member_id = members.id AND d.retired_at IS NULL AND d.device_id != ? AND d.client_version != ''
                ORDER BY d.last_seen_at DESC LIMIT 1
              ),
              last_seen_at = COALESCE(
                (
                  SELECT d.last_seen_at FROM member_devices d
                  WHERE d.member_id = members.id AND d.retired_at IS NULL AND d.device_id != ?
                  ORDER BY d.last_seen_at DESC LIMIT 1
                ),
                CASE WHEN ? THEN NULL ELSE members.last_seen_at END
              )
            WHERE id = ?`,
      params: [ARCHIVED_DEVICE_ID, ARCHIVED_DEVICE_ID, ARCHIVED_DEVICE_ID, purgeUsage ? 1 : 0, memberId],
    });
    if (purgeUsage && bucketCount > 0) {
      await invalidateWeeklyBaselines(db, stmts, now);
      let qpcCols = [];
      let soloTables = new Set();
      try {
        qpcCols = (await db.all('PRAGMA table_info(quota_pool_changes)')) || [];
      } catch {}
      try {
        const tblRows = await db.all(
          "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('quota_solo_samples', 'quota_solo_baselines')",
        );
        soloTables = new Set((tblRows || []).map((r) => r?.name).filter(Boolean));
      } catch {}
      if (soloTables.has('quota_solo_samples')) {
        stmts.push({ sql: 'DELETE FROM quota_solo_samples WHERE member_id = ?', params: [memberId] });
      }
      if (soloTables.has('quota_solo_baselines')) {
        stmts.push({ sql: 'DELETE FROM quota_solo_baselines', params: [] });
      }
      if (qpcCols.some((c) => c.name === 'covered_pct')) {
        stmts.push({ sql: 'UPDATE quota_pool_changes SET covered_pct = NULL, covered_at = NULL, covered_usd = NULL', params: [] });
      }
    }
    await runBatchedWrites(db, stmts);
    return adminJsonRes({
      ok: true,
      memberId,
      deviceId,
      deletedDeviceId: deviceId,
      removed: true,
      purgeUsage,
      purgedBuckets: purgeUsage ? bucketCount : 0,
      archivedBuckets: purgeUsage ? 0 : bucketCount,
    });
  }

  const memberMatch = path.match(/^\/api\/admin\/members\/([^/]+)$/);
  if (memberMatch) {
    const id = safeDecodeURIComponent(memberMatch[1]);
    if (request.method === 'PATCH') {
      const existing = await db.get('SELECT * FROM members WHERE id = ?', [id]);
      if (!existing) return adminJsonRes({ error: 'Member not found.' }, 404);
      const body = await readJsonBody(request);
      const nextName = body.name !== undefined ? String(body.name).trim().slice(0, 40) || existing.name : existing.name;
      const nextRole =
        body.role !== undefined
          ? body.role === 'manager'
            ? 'manager'
            : 'member'
          : existing.role === 'manager'
            ? 'manager'
            : 'member';
      const nextColor =
        body.color !== undefined && /^#[0-9a-fA-F]{6}$/.test(String(body.color)) ? body.color : existing.color;
      const quotaInputs = parseMemberQuotaInputs(body);
      if (quotaInputs.error) {
        return adminJsonRes({ error: quotaInputs.error }, 400);
      }
      const nextQuota = {};
      for (const [column, res] of Object.entries(quotaInputs.parsed)) {
        nextQuota[column] = res.provided ? res.value : existing[column] ?? null;
      }
      const quotaProvided = Object.values(quotaInputs.parsed).some((res) => res.provided);
      const nextQuotaPct = nextQuota.quota_pct;
      const nextDailyParsed = parseOptionalUsdCap(body.dailyCapUsd);
      const nextWeeklyParsed = parseOptionalUsdCap(body.weeklyCapUsd);
      const nextCycleParsed = parseOptionalUsdCap(body.cycleCapUsd);
      const patchCapErr = nextDailyParsed.error || nextWeeklyParsed.error || nextCycleParsed.error;
      if (patchCapErr) return adminJsonRes({ error: patchCapErr }, 400);
      const nextDaily = nextDailyParsed.provided ? nextDailyParsed.value : existing.daily_cap_usd;
      const nextWeekly = nextWeeklyParsed.provided ? nextWeeklyParsed.value : existing.weekly_cap_usd;
      const nextCycle = nextCycleParsed.provided ? nextCycleParsed.value : existing.cycle_cap_usd;
      const nextActive = body.active === undefined ? existing.active : body.active ? 1 : 0;

      const quotaOrActivationChanging = quotaProvided || (Boolean(nextActive) && !existing.active);
      if (quotaOrActivationChanging && nextActive) {
        const allMembers = await db.all(`SELECT id, ${MEMBER_QUOTA_COLUMNS_SQL}, active FROM members`);
        const overflow = findQuotaScopeOverflow(allMembers, nextQuota, id);
        if (overflow) {
          const actionMsg =
            !quotaProvided && !existing.active
              ? `无法恢复该成员：其已指定${overflow.label}配额 ${overflow.requested}% 将使${overflow.label}总配额达到 ${overflow.totalAfter}%（超过 100%），请先将其配额调至 ${overflow.availableQuotaPct}% 以内后再恢复。`
              : `${overflow.label}成员配额总计不能超过 100%（其他成员已分配 ${overflow.otherPinnedSum}%，当前最多可设为 ${overflow.availableQuotaPct}%）。`;
          return adminJsonRes(
            {
              error: actionMsg,
              quotaScope: overflow.pool || 'total',
              pinnedSum: overflow.otherPinnedSum,
              availableQuotaPct: overflow.availableQuotaPct,
              requestedQuotaPct: overflow.requested,
            },
            400,
          );
        }
      }

      const expired = existing.lock_until > 0 && existing.lock_until <= now;
      let nextLockMode = expired ? 'auto' : normalizeMemberLockMode(existing.lock_mode);
      if (body.lockMode !== undefined) {
        const rawLm = String(body.lockMode || '').trim().toLowerCase();
        if (!['auto', 'locked', 'unlocked'].includes(rawLm)) {
          return adminJsonRes({ error: 'Invalid lockMode (expected auto, locked, or unlocked).' }, 400);
        }
        nextLockMode = rawLm;
      }
      const wasLocked = existing.lock_mode === 'locked' && (!existing.lock_until || existing.lock_until > now);
      if (body.lockPool !== undefined && ![null, 'all', 'gemini', 'thirdParty'].includes(body.lockPool)) {
        return adminJsonRes({ error: 'Invalid lockPool (expected all, gemini, or thirdParty).' }, 400);
      }
      if (body.lockUntilReset !== undefined && typeof body.lockUntilReset !== 'boolean') {
        return adminJsonRes({ error: 'lockUntilReset must be a boolean.' }, 400);
      }
      const requestedPool = body.lockPool === 'all' ? null : body.lockPool;
      if (requestedPool && nextLockMode !== 'locked') {
        return adminJsonRes({ error: 'A pool pause requires a manual lock.' }, 400);
      }
      if (body.expectedResetAt !== undefined && !body.lockUntilReset) {
        return adminJsonRes({ error: 'expectedResetAt requires lockUntilReset.' }, 400);
      }
      const nextLockPool = nextLockMode !== 'locked' ? null :
        requestedPool !== undefined ? requestedPool : wasLocked ? existing.lock_pool : null;
      const changedLock = nextLockMode === 'locked' && (!wasLocked || nextLockPool !== existing.lock_pool);
      if (changedLock && wasLocked && existing.lock_until && body.lockUntilReset === undefined &&
          body.lockDurationHours === undefined && body.lockUntil === undefined) {
        return adminJsonRes({ error: 'Choose an expiry when changing the scope of a timed pause.' }, 400);
      }
      let nextLockReason = expired ? null : existing.lock_reason || null;
      if (body.lockReason !== undefined) {
        const cleanedReason = sanitizeLockReason(body.lockReason);
        nextLockReason = cleanedReason || null;
      } else if (body.lockMode !== undefined && nextLockMode === 'auto') {
        nextLockReason = null;
      }
      let nextLockUntil = !expired && !changedLock && existing.lock_until ? Number(existing.lock_until) : null;
      if (body.lockUntilReset === true) {
        if (!nextLockPool || body.lockUntil !== undefined || body.lockDurationHours !== undefined) {
          return adminJsonRes({ error: 'Choose one pool and only one expiry option.' }, 400);
        }
        const quota = await loadMasterSubscriptionQuota(db, now);
        const reset = quota?.[nextLockPool]?.weeklyResetAt;
        if (!Number.isSafeInteger(reset) || reset <= now) {
          return adminJsonRes({ error: '该池本轮重置时间未知或已过期，请刷新额度或选择手动解除。' }, 400);
        }
        if (body.expectedResetAt !== undefined && reset !== body.expectedResetAt) {
          return adminJsonRes({ error: '该池重置时间已变化，请刷新后重新确认。' }, 409);
        }
        nextLockUntil = reset;
      } else if (body.lockDurationHours !== undefined) {
        const hrs = Number(body.lockDurationHours);
        nextLockUntil = Number.isFinite(hrs) && hrs > 0 ? Math.round(now + Math.min(8760, hrs) * 3_600_000) : null;
      } else if (body.lockUntil !== undefined) {
        if (body.lockUntil === null || body.lockUntil === '') {
          nextLockUntil = null;
        } else {
          const ts = Number(body.lockUntil);
          if (!Number.isFinite(ts) || ts <= 0) {
            return adminJsonRes({ error: 'Invalid lockUntil timestamp.' }, 400);
          }
          nextLockUntil = Math.round(ts);
        }
      } else if (body.lockUntilReset === false || (body.lockMode !== undefined && nextLockMode === 'auto')) {
        nextLockUntil = null;
      }
      let nextLockedAt = existing.locked_at ? Number(existing.locked_at) : null;
      if (nextLockMode === 'locked') {
        if (changedLock || !nextLockedAt) {
          nextLockedAt = now;
        }
      } else {
        nextLockedAt = null;
      }

      const emailParsed = await parseMemberEmailInput(body.email);
      let nextExpectedHash = existing.expected_email_hash || null;
      let nextEmailHint = existing.email_hint || null;
      let nextEmailAddress = existing.email_address || null;
      let nextAccountStatus = existing.last_account_status || (nextExpectedHash ? 'unknown' : 'unbound');
      if (emailParsed.action === 'clear') {
        nextExpectedHash = null;
        nextEmailHint = null;
        nextEmailAddress = null;
        nextAccountStatus = 'unbound';
      } else if (emailParsed.action === 'set') {
        nextExpectedHash = emailParsed.hash;
        nextEmailHint = emailParsed.hint;
        nextEmailAddress = emailParsed.email;
        const lastHash = existing.last_email_hash ? String(existing.last_email_hash).trim().toLowerCase() : '';
        nextAccountStatus = lastHash ? (lastHash === nextExpectedHash ? 'verified' : 'mismatch') : 'unknown';
      }

      const settingsForPatch = body.usageSince !== undefined ? await loadSettings(db, envDefaults) : null;
      const usageSinceParsed = parseUsageSinceInput(body.usageSince, {
        timezoneOffsetMin: settingsForPatch?.timezoneOffsetMin ?? 480,
        now,
      });
      if (usageSinceParsed.error) {
        return adminJsonRes({ error: usageSinceParsed.error }, 400);
      }
      const existingUsageSince =
        existing.usage_since !== null && existing.usage_since !== undefined && Number.isFinite(Number(existing.usage_since)) && Number(existing.usage_since) > 0
          ? Math.floor(Number(existing.usage_since))
          : null;
      const nextUsageSince = usageSinceParsed.provided ? usageSinceParsed.value : existingUsageSince;

      const stmts = [];
      if (nextRole === 'manager') {
        stmts.push({
          sql: "UPDATE members SET role = 'member' WHERE role = 'manager' AND id != ?",
          params: [id],
        });
      }
      stmts.push({
        sql: 'UPDATE members SET name = ?, role = ?, color = ?, expected_email_hash = ?, email_hint = ?, email_address = ?, last_account_status = ?, quota_pct = ?, quota_pct_gemini = ?, quota_pct_3p = ?, daily_cap_usd = ?, weekly_cap_usd = ?, cycle_cap_usd = ?, active = ?, lock_mode = ?, lock_pool = ?, lock_reason = ?, lock_until = ?, locked_at = ?, usage_since = ? WHERE id = ?',
        params: [
          nextName,
          nextRole,
          nextColor,
          nextExpectedHash,
          nextEmailHint,
          nextEmailAddress,
          nextAccountStatus,
          nextQuotaPct,
          nextQuota.quota_pct_gemini,
          nextQuota.quota_pct_3p,
          nextDaily,
          nextWeekly,
          nextCycle,
          nextActive,
          nextLockMode,
          nextLockPool,
          nextLockReason,
          nextLockUntil,
          nextLockedAt,
          nextUsageSince,
          id,
        ],
      });
      let purgedBeforeCutoff = 0;
      if (body.purgeBeforeUsageSince && nextUsageSince !== null) {
        const purgeFloorHour = Math.floor(nextUsageSince / 3_600_000) * 3_600_000;
        const purgeCountRow = await db.get(
          'SELECT COUNT(*) AS cnt FROM usage_buckets WHERE member_id = ? AND bucket_hour_ms < ?',
          [id, purgeFloorHour],
        );
        purgedBeforeCutoff = Number(purgeCountRow?.cnt || 0);
        stmts.push({
          sql: 'DELETE FROM usage_buckets WHERE member_id = ? AND bucket_hour_ms < ?',
          params: [id, purgeFloorHour],
        });
      }
      if (nextExpectedHash !== (existing.expected_email_hash || null)) {
        stmts.push({ sql: 'DELETE FROM device_odometers WHERE member_id = ?', params: [id] });
        stmts.push({ sql: 'DELETE FROM device_sync_coverage WHERE member_id = ?', params: [id] });
        stmts.push({ sql: 'DELETE FROM subscription_quotas WHERE scope = ?', params: [`member:${id}`] });
      }
      if (!nextActive) {
        stmts.push({ sql: 'DELETE FROM web_sessions WHERE member_id = ?', params: [id] });
        stmts.push({ sql: 'DELETE FROM web_tickets WHERE member_id = ?', params: [id] });
      }
      if ((body.purgeBeforeUsageSince && nextUsageSince !== null) || purgedBeforeCutoff || nextActive !== existing.active || nextExpectedHash !== (existing.expected_email_hash || null)) {
        await invalidateWeeklyBaselines(db, stmts, now);
      }
      await runBatchedWrites(db, stmts);
      if (purgedBeforeCutoff > 0 && nextUsageSince !== null) {
        const purgeFloorHour = Math.floor(nextUsageSince / 3_600_000) * 3_600_000;
        try {
          await db.run('DELETE FROM quota_solo_baselines');
        } catch {
          // Ignore when table is absent in minimal fixtures.
        }
        try {
          await db.run('DELETE FROM quota_solo_samples WHERE member_id = ? AND window_start_at < ?', [id, purgeFloorHour]);
        } catch {
          // Ignore when table is absent in minimal fixtures.
        }
        try {
          await db.run('UPDATE quota_pool_changes SET covered_pct = NULL, covered_at = NULL, covered_usd = NULL');
        } catch {
          // Ignore on pre-0018 DBs before covered_* columns exist.
        }
      }
      return adminJsonRes({
        ok: true,
        id,
        name: nextName,
        role: nextRole,
        quotaPct: nextQuotaPct,
        quotaPctGemini: nextQuota.quota_pct_gemini,
        quotaPct3p: nextQuota.quota_pct_3p,
        accountBound: Boolean(nextExpectedHash),
        emailHint: nextEmailHint,
        emailAddress: nextEmailAddress,
        accountStatus: nextAccountStatus,
        active: Boolean(nextActive),
        lockMode: nextLockMode,
        lockPool: nextLockPool,
        lockReason: nextLockReason,
        lockUntil: nextLockUntil,
        lockedAt: nextLockedAt,
        usageSince: nextUsageSince,
        purgedBeforeCutoff,
      });
    }

    if (request.method === 'DELETE') {
      const stmts = [
        { sql: 'DELETE FROM usage_buckets WHERE member_id = ?', params: [id] },
        { sql: 'DELETE FROM device_odometers WHERE member_id = ?', params: [id] },
        { sql: 'DELETE FROM device_sync_coverage WHERE member_id = ?', params: [id] },
        { sql: 'DELETE FROM device_version_state WHERE member_id = ?', params: [id] },
        { sql: 'DELETE FROM member_devices WHERE member_id = ?', params: [id] },
        { sql: 'DELETE FROM subscription_quotas WHERE scope = ?', params: [`member:${id}`] },
        { sql: 'DELETE FROM web_sessions WHERE member_id = ?', params: [id] },
        { sql: 'DELETE FROM web_tickets WHERE member_id = ?', params: [id] },
        { sql: 'DELETE FROM member_tokens WHERE member_id = ?', params: [id] },
        { sql: 'DELETE FROM integrity_events WHERE member_id = ?', params: [id] },
        { sql: 'DELETE FROM members WHERE id = ?', params: [id] },
      ];
      await invalidateWeeklyBaselines(db, stmts, now);
      try {
        await runBatchedWrites(db, stmts);
      } catch (err) {
        if (!/no such table:\s*member_tokens/i.test(String(err?.message || err || ''))) throw err;
        await runBatchedWrites(db, stmts.filter((s) => !s.sql.includes('member_tokens')));
      }
      try {
        await db.run('DELETE FROM quota_solo_samples WHERE member_id = ?', [id]);
      } catch {
        // Ignore when table not yet created.
      }
      try {
        await db.run('UPDATE quota_pool_changes SET covered_pct = NULL, covered_at = NULL, covered_usd = NULL');
      } catch {
        // Ignore on pre-0018 DBs before covered_* columns exist.
      }
      return adminJsonRes({ ok: true, deleted: id });
    }
  }

  if (request.method === 'PATCH' && path === '/api/admin/settings') {
    const body = await readJsonBody(request);
    if (body && body.webhookUrl !== undefined) {
      const check = validateWebhookUrl(body.webhookUrl);
      if (!check.ok) return adminJsonRes({ error: check.error }, 400);
      body.webhookUrl = check.url;
    }
    if (body && body.deployHookUrl !== undefined) {
      const check = validateWebhookUrl(body.deployHookUrl);
      if (!check.ok) return adminJsonRes({ error: `部署 Hook 地址无效：${check.error}` }, 400);
      body.deployHookUrl = check.url;
      if (!check.url) body.deployHookToken = '';
    }
    if (body && body.clearDeployHookToken === true) {
      body.deployHookToken = '';
    } else if (body && body.deployHookToken !== undefined) {
      const tok = String(body.deployHookToken || '').trim().slice(0, 512);
      if (tok) body.deployHookToken = tok;
      else if (body.deployHookUrl !== '') delete body.deployHookToken;
    }
    if (body && body.poolTotalCredits !== undefined) {
      const n = Number(body.poolTotalCredits);
      body.poolTotalCredits = Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
    }
    if (body && body.monthlyPlanCost !== undefined) {
      const n = Number(body.monthlyPlanCost);
      if (!Number.isFinite(n) || n < 0 || !Number.isSafeInteger(Math.round(n * 100))) {
        return adminJsonRes({ error: 'Invalid monthlyPlanCost.' }, 400);
      }
      body.monthlyPlanCost = Math.round(n * 100) / 100;
    }
    if (body?.billingEnabled !== undefined && typeof body.billingEnabled !== 'boolean') {
      return adminJsonRes({ error: 'Invalid billingEnabled (expected a boolean).' }, 400);
    }
    if (body && body.cycleResetDay !== undefined) {
      const d = Number(body.cycleResetDay);
      if (typeof body.cycleResetDay === 'boolean' || Array.isArray(body.cycleResetDay) || !Number.isInteger(d) || d < 1 || d > 31) {
        return adminJsonRes({ error: '付费账单日须为 1 到 31 之间的整数。' }, 400);
      }
      body.cycleResetDay = d;
    }
    if (body && body.cycleResetDay !== undefined) {
      const d = Math.floor(Number(body.cycleResetDay));
      if (!Number.isFinite(d) || d < 1 || d > 31) {
        return adminJsonRes({ error: '付费账单日须为 1 到 31 之间的整数。' }, 400);
      }
      body.cycleResetDay = d;
    }
    if (body && body.boardAccessMode !== undefined) {
      body.boardAccessMode = body.boardAccessMode === 'cli-only' ? 'cli-only' : 'public';
    }
    if (body && body.maskPublicEmail !== undefined) {
      body.maskPublicEmail = Boolean(body.maskPublicEmail);
    }
    if (body && body.maskPublicIp !== undefined) {
      body.maskPublicIp = Boolean(body.maskPublicIp);
    }
    if (body && body.cleanModeConfig !== undefined) {
      body.cleanModeConfig = normalizeCleanModeConfig(body.cleanModeConfig);
    }
    if (body && body.monthlyPlanCurrency !== undefined) {
      const cur = String(body.monthlyPlanCurrency || 'USD').toUpperCase();
      body.monthlyPlanCurrency = ['USD', 'CNY', 'EUR', 'JPY'].includes(cur) ? cur : 'USD';
    }
    if (body && body.syncIntervalSeconds !== undefined) {
      body.syncIntervalSeconds = clampSyncIntervalSeconds(body.syncIntervalSeconds);
    }
    if (body && body.minClientVersion !== undefined) {
      const normalizedMin = normalizeMinClientVersionSetting(body.minClientVersion);
      if (normalizedMin === null) {
        return adminJsonRes(
          { error: `Invalid minClientVersion format (expected e.g. ${SERVER_VERSION}, latest, or empty).` },
          400,
        );
      }
      body.minClientVersion = normalizedMin;
    }
    if (body && body.unlimitedQuotaPools !== undefined) {
      if (!Array.isArray(body.unlimitedQuotaPools)) {
        return adminJsonRes({ error: 'Invalid unlimitedQuotaPools (expected an array of "gemini" / "thirdParty").' }, 400);
      }
      body.unlimitedQuotaPools = normalizeUnlimitedQuotaPools(body.unlimitedQuotaPools);
    }
    if (body && body.overQuotaAction !== undefined) {
      const rawAct = String(body.overQuotaAction || '').trim().toLowerCase();
      if (!['notify', 'auto-lock', 'manual-lock'].includes(rawAct)) {
        return adminJsonRes({ error: 'Invalid overQuotaAction (expected notify, auto-lock, or manual-lock).' }, 400);
      }
      body.overQuotaAction = rawAct;
    }
    if (body?.autoLockRequireFullSync !== undefined && typeof body.autoLockRequireFullSync !== 'boolean') {
      return adminJsonRes({ error: 'Invalid autoLockRequireFullSync (expected a boolean).' }, 400);
    }
    if (body && body.quotaMultipliers !== undefined) {
      const checkMult = sanitizeQuotaMultipliersMap(body.quotaMultipliers);
      if (!checkMult.ok) {
        return adminJsonRes({ error: checkMult.error }, 400);
      }
      body.quotaMultipliers = checkMult.value;
    }
    const wantsCustomPricing = body && body.customPricing !== undefined;
    const wantsQuotaMultipliers = body && body.quotaMultipliers !== undefined;
    let pricingWeightsChanged = false;
    if (wantsCustomPricing || wantsQuotaMultipliers) {
      const prevSettings = await loadSettings(db, envDefaults);
      const stableJson = (obj) => {
        if (!obj || typeof obj !== 'object') return 'null';
        const sortedKeys = Object.keys(obj).sort();
        if (!sortedKeys.length) return 'null';
        const out = {};
        for (const k of sortedKeys) out[k] = obj[k];
        return JSON.stringify(out);
      };
      if (
        wantsCustomPricing &&
        stableJson(prevSettings.customPricing) !== stableJson(body.customPricing)
      ) {
        pricingWeightsChanged = true;
      }
      if (
        wantsQuotaMultipliers &&
        stableJson(prevSettings.quotaMultipliers) !== stableJson(body.quotaMultipliers)
      ) {
        pricingWeightsChanged = true;
      }
    }
    const stmts = [];
    for (const [k, v] of Object.entries(body || {})) {
      if (!ALLOWED_SETTINGS_KEYS.has(k)) continue;
      stmts.push({
        sql: `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
              ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        params: [k, JSON.stringify(v), now],
      });
    }
    if (pricingWeightsChanged) {
      await invalidateWeeklyBaselines(db, stmts, now);
    }
    await runBatchedWrites(db, stmts);
    if (pricingWeightsChanged) {
      try {
        await db.run(
          `UPDATE quota_pool_changes
           SET covered_pct = CASE WHEN covered_pct >= 99.5 THEN covered_pct ELSE NULL END,
               covered_at = CASE WHEN covered_pct >= 99.5 THEN covered_at ELSE NULL END,
               covered_usd = CASE WHEN covered_pct >= 99.5 THEN 0 ELSE NULL END`,
        );
      } catch {
        // Optional covered_* columns on pre-0018 schemas.
      }
      try {
        await db.run('DELETE FROM quota_solo_baselines');
        await db.run('DELETE FROM quota_solo_samples');
      } catch {
        // Optional tables on older schemas.
      }
    }
    const updated = await loadSettings(db, envDefaults);
    return adminJsonRes({
      ok: true,
      settings: sanitizeAdminSettings(updated),
      effectiveMinClientVersion: resolveEffectiveMinClientVersion(updated.minClientVersion),
    });
  }

  if (request.method === 'POST' && path === '/api/admin/master-quota') {
    const body = await readJsonBody(request);
    const norm = normalizeSubscriptionQuotaPayload(body, now);
    if (!norm) {
      return adminJsonRes(
        { error: 'At least one valid subscription quota pool (gemini-5h / gemini-weekly / 3p-5h / 3p-weekly) is required.' },
        400,
      );
    }
    const [activeMembersPre, prevQuotaRows, prevPoolChanges] = await runBatchRead(db, [
      {
        sql: 'SELECT id, name, role, expected_email_hash, email_address, email_hint, last_account_status, active FROM members WHERE active = 1',
      },
      { sql: 'SELECT * FROM subscription_quotas', optional: true },
      { sql: 'SELECT pool, reset_at, cycle_floor_at FROM quota_pool_changes', optional: true },
    ]);
    const mgr = (activeMembersPre || []).find((m) => m.role === 'manager') || null;
    const incomingHashRaw = String(body?.emailHash || '').trim().toLowerCase();
    const incomingHash = /^[a-f0-9]{64}$/.test(incomingHashRaw) ? incomingHashRaw : '';
    const mgrHash = String(mgr?.expected_email_hash || '').trim().toLowerCase();
    const measured = norm.source !== 'manual' && norm.source !== 'sync';
    if ((mgrHash && incomingHash && incomingHash !== mgrHash) || (measured && !incomingHash)) {
      return adminJsonRes(
        {
          error:
            'Master subscription quota rejected: active account emailHash does not match the board manager bound email.',
          code: 'MASTER_ACCOUNT_MISMATCH',
        },
        409,
      );
    }
    const normWithLabel = {
      ...norm,
      verified: norm.source === 'manual' || !mgrHash || incomingHash === mgrHash,
      accountLabel: norm.accountLabel || mgr?.email_address || mgr?.email_hint || mgr?.name || '',
    };
    const prevMasterQuota = reconcileFamilySubscriptionQuota(prevQuotaRows || [], activeMembersPre || [], now, {
      poolChanges: prevPoolChanges || [],
    }).masterSubscriptionQuota;
    await db.run(
      UPSERT_SUBSCRIPTION_QUOTA_SQL,
      buildSubscriptionQuotaParams('master', mgr?.id || null, normWithLabel, now),
    );
    const settings = await loadSettings(db, envDefaults);
    const masterSubscriptionQuota = await loadMasterSubscriptionQuota(
      db,
      now,
      activeMembersPre || [],
      prevPoolChanges || [],
    );
    await recordPoolChanges(db, prevMasterQuota, masterSubscriptionQuota);
    await maybeAlertLowMasterQuota({ db, masterQuota: masterSubscriptionQuota, settings, now, fetchFn });
    if (masterSubscriptionQuota?.configured) {
      const boardRaw = {};
      let todayBoard = await buildBoardPayload(db, {
        period: 'today',
        envDefaults,
        now,
        preloadedSettings: settings,
        outRaw: boardRaw,
      });
      const flaggedPools = await reportQuotaChange({
        db,
        board: todayBoard,
        prevMasterQuota,
        settings,
        now,
        fetchFn,
        preloadedMembers: boardRaw.membersRaw,
        preloadedBuckets: boardRaw.buckets,
        preloadedBucketsRange: boardRaw.bucketsRange,
      });
      if (flaggedPools && flaggedPools.size > 0) {
        todayBoard = await buildBoardPayload(db, {
          period: 'today',
          envDefaults,
          now,
          preloadedSettings: settings,
          outRaw: boardRaw,
        });
      }
      if (todayBoard.summary.quotaMode === 'subscription') {
        await recordCoveredWatermarks(db, todayBoard, { skipPools: flaggedPools, changes: boardRaw.poolChanges });
        await recordWeeklyPoolSnapshots(db, todayBoard, { now, raw: boardRaw });
        const dayWin = getPeriodWindow('today', { now, timezoneOffsetMin: settings.timezoneOffsetMin });
        const weekWin = getPeriodWindow('7d', { now, timezoneOffsetMin: settings.timezoneOffsetMin });
        await maybeAlertMemberQuotaThresholds({
          db,
          todayBoard,
          targetMembers: todayBoard.members || [],
          settings,
          dateKey: dayWin.dateKey,
          weekKey: weekWin.windowKey,
          now,
          fetchFn,
        });
      }
    }
    return adminJsonRes({ ok: true, masterSubscriptionQuota });
  }

  if (request.method === 'POST' && path === '/api/admin/quota/cycle-floor') {
    const body = await readJsonBody(request, 4096);
    const poolRaw = String(body?.pool || 'all').trim();
    const targetPools =
      poolRaw === 'all'
        ? [
            { winId: 'gemini-weekly', family: 'gemini' },
            { winId: '3p-weekly', family: 'thirdParty' },
          ]
        : poolRaw === 'gemini' || poolRaw === 'gemini-weekly'
          ? [{ winId: 'gemini-weekly', family: 'gemini' }]
          : poolRaw === 'thirdParty' || poolRaw === '3p-weekly' || poolRaw === 'claude'
            ? [{ winId: '3p-weekly', family: 'thirdParty' }]
            : null;
    if (!targetPools) {
      return adminJsonRes({ error: 'Invalid pool. Use gemini-weekly, 3p-weekly, or all.' }, 400);
    }

    const rawFloor = body?.floorAt;
    let floorVal = null;
    if (rawFloor === null || rawFloor === undefined || rawFloor === '' || rawFloor === 'clear' || rawFloor === 'reset') {
      floorVal = null;
    } else if (rawFloor === 'now') {
      floorVal = now;
    } else {
      const parsed =
        typeof rawFloor === 'number'
          ? rawFloor
          : /^\d+$/.test(String(rawFloor).trim())
            ? Number(String(rawFloor).trim())
            : Date.parse(String(rawFloor).trim());
      if (!Number.isFinite(parsed) || parsed <= 1_577_836_800_000) {
        return adminJsonRes({ error: 'Invalid cycle floor timestamp.' }, 400);
      }
      if (parsed > now + 5 * 60_000) {
        return adminJsonRes({ error: 'Cycle floor timestamp cannot be in the future.' }, 400);
      }
      if (parsed < now - 14 * 86_400_000) {
        return adminJsonRes({ error: 'Cycle floor timestamp cannot be older than 14 days.' }, 400);
      }
      floorVal = Math.min(Math.round(parsed), now);
    }

    const [activeMembersPre, quotaRowsPre, existingChanges] = await runBatchRead(db, [
      {
        sql: 'SELECT id, name, role, expected_email_hash, email_address, email_hint, last_account_status, active FROM members WHERE active = 1',
      },
      { sql: 'SELECT * FROM subscription_quotas', optional: true },
      { sql: 'SELECT * FROM quota_pool_changes', optional: true },
    ]);
    const masterQuota = reconcileFamilySubscriptionQuota(quotaRowsPre || [], activeMembersPre || [], now, {
      poolChanges: existingChanges || [],
    }).masterSubscriptionQuota;
    const changeByPool = new Map((existingChanges || []).map((r) => [r.pool, r]));
    const stmts = [];
    const HOUR_MS = 3_600_000;
    for (const { winId, family } of targetPools) {
      const fam = masterQuota?.[family] || null;
      const prior = changeByPool.get(winId) || null;
      const activeReset = fam?.weeklyResetAt || (prior?.reset_at && Number(prior.reset_at) > now ? Number(prior.reset_at) : null);
      const remPct =
        fam?.weeklyPct !== null && fam?.weeklyPct !== undefined
          ? Number(fam.weeklyPct)
          : prior?.remaining_pct != null
            ? Number(prior.remaining_pct)
            : 100;
      const obsAt =
        Number(masterQuota?.windowObservedAt?.[winId] || prior?.observed_at || masterQuota?.observedAt || now);
      if (floorVal !== null) {
        if (activeReset && floorVal >= activeReset) {
          return adminJsonRes({ error: 'Cycle floor must be earlier than the pool reset time.' }, 400);
        }
        const baseCycleStartMs = Math.floor(((activeReset || obsAt) - 168 * HOUR_MS) / HOUR_MS) * HOUR_MS;
        if (floorVal <= baseCycleStartMs) {
          return adminJsonRes(
            { error: 'Cycle floor must be later than the current weekly cycle start (resetAt - 7d).' },
            400,
          );
        }
      }
      stmts.push({
        sql: `INSERT INTO quota_pool_changes (pool, remaining_pct, reset_at, observed_at, previous_pct, previous_at, cycle_floor_at)
              VALUES (?, ?, ?, ?, NULL, NULL, ?)
              ON CONFLICT(pool) DO UPDATE SET
                remaining_pct = excluded.remaining_pct,
                reset_at = excluded.reset_at,
                observed_at = max(quota_pool_changes.observed_at, excluded.observed_at),
                previous_pct = NULL,
                previous_at = NULL,
                cycle_floor_at = excluded.cycle_floor_at,
                covered_pct = NULL,
                covered_at = NULL,
                covered_usd = NULL`,
        params: [winId, remPct, activeReset, obsAt, floorVal],
      });
      stmts.push({
        sql: 'DELETE FROM quota_solo_baselines WHERE pool = ?',
        params: [family],
      });
    }
    await invalidateWeeklyBaselines(db, stmts, now);
    try {
      await runBatchedWrites(db, stmts);
    } catch (err) {
      if (/no such column|no column named/i.test(String(err?.message || err || ''))) {
        return adminJsonRes({ error: 'Database migration 0024 required for cycle floor. Redeploy/restart server.' }, 503);
      }
      throw err;
    }

    const settings = await loadSettings(db, envDefaults);
    const todayBoard = await buildBoardPayload(db, {
      period: 'today',
      envDefaults,
      now,
      preloadedSettings: settings,
    });
    if (todayBoard.summary.quotaMode === 'subscription') {
      await recordWeeklyPoolSnapshots(db, todayBoard, { now, adjustedPools: targetPools.map(p => p.family) });
    }
    return adminJsonRes({
      ok: true,
      quotaCycleFloors: {
        gemini: todayBoard.summary?.subscriptionPools?.gemini?.cycleFloorAt || null,
        thirdParty: todayBoard.summary?.subscriptionPools?.thirdParty?.cycleFloorAt || null,
      },
    });
  }

  if (request.method === 'DELETE' && path === '/api/admin/master-quota') {
    await runBatchedWrites(db, [{ sql: 'DELETE FROM subscription_quotas' }, { sql: 'DELETE FROM quota_pool_changes' }, { sql: 'DELETE FROM settings WHERE key = ?', params: [QUOTA_REFRESH_KEY] }]);
    try {
      await db.run('DELETE FROM quota_solo_baselines');
    } catch {
      // Ignore when table not yet created.
    }
    try {
      await db.run('DELETE FROM weekly_pool_snapshots WHERE sealed_at IS NULL');
    } catch {
      // Ignore when table not yet created.
    }
    const masterSubscriptionQuota = await loadMasterSubscriptionQuota(db, now);
    return adminJsonRes({ ok: true, masterSubscriptionQuota });
  }

  if (request.method === 'POST' && path === '/api/admin/credits') {
    const body = await readJsonBody(request);
    const balance = Number(body.balance);
    if (!Number.isFinite(balance) || balance < 0) {
      return adminJsonRes({ error: 'Valid non-negative balance is required.' }, 400);
    }
    const note = String(body.note || '').trim().slice(0, 120);
    const id = randomId('crd');
    await db.run(
      'INSERT INTO credit_snapshots (id, balance, note, recorded_at) VALUES (?, ?, ?, ?)',
      [id, balance, note, now],
    );

    const settings = await loadSettings(db, envDefaults);
    const members = await db.all(
      'SELECT id, name, active, last_seen_at, expected_email_hash, last_account_status FROM members WHERE active = 1',
    );
    const reconciliation = await computeCreditsReconciliation(db, members, settings);

    if (reconciliation.unattributedWarning) {
      const offlineStr = reconciliation.offlineDuringWindow.map((x) => x.name).join(', ') || '无';
      const zeroOnlineStr = (reconciliation.zeroReportedOnlineDuringWindow || []).map((x) => x.name).join(', ') || '无';
      await sendDedupedAlert({
        db,
        alertKey: `credits:unattributed:${id}`,
        kind: 'credits.unattributed',
        title: `[${settings.boardTitle}] 共享 AI Credits 对账异常`,
        message: `共享池减少 ${reconciliation.deltaCredits} Credits（约 $${reconciliation.expectedUsdFromDrop.toFixed(2)}），同窗口全员仅上报 $${reconciliation.reportedUsd.toFixed(2)}。期间离线：${offlineStr}；期间在线但 0 上报：${zeroOnlineStr}`,
        settings,
        payload: { snapshotId: id, reconciliation },
        now,
        fetchFn,
      });
    }

    return adminJsonRes({ ok: true, id, balance, note, recordedAt: now, reconciliation }, 201);
  }

  const creditDeleteMatch = path.match(/^\/api\/admin\/credits\/([^/]+)$/);
  if (request.method === 'DELETE' && creditDeleteMatch) {
    const id = safeDecodeURIComponent(creditDeleteMatch[1]);
    await db.run('DELETE FROM credit_snapshots WHERE id = ?', [id]);
    return adminJsonRes({ ok: true, deleted: id });
  }

  if (request.method === 'POST' && path === '/api/admin/check-offline') {
    const report = await checkOfflineMembersAndAlert(db, { envDefaults, now, fetchFn });
    return adminJsonRes({ ok: true, ...report });
  }

  const integrityDeleteMatch = path.match(/^\/api\/admin\/integrity\/([^/]+)$/);
  if (request.method === 'DELETE' && integrityDeleteMatch) {
    const id = safeDecodeURIComponent(integrityDeleteMatch[1]);
    await db.run('DELETE FROM integrity_events WHERE id = ?', [id]);
    return adminJsonRes({ ok: true, deleted: id });
  }

  if (request.method === 'POST' && path === '/api/admin/integrity/clear') {
    await db.run('DELETE FROM integrity_events');
    try {
      await db.run('DELETE FROM quota_drop_snapshots');
    } catch {
      // Ignore when table not yet created.
    }
    try {
      await db.run('DELETE FROM quota_solo_samples');
      await db.run('DELETE FROM quota_solo_baselines');
    } catch {
      // Ignore when table not yet created.
    }
    return adminJsonRes({ ok: true, cleared: true });
  }

  if (request.method === 'POST' && path === '/api/admin/pricing-sync') {
    const body = await readJsonBody(request);
    const source = ['auto', 'models.dev', 'litellm'].includes(body?.source) ? body.source : 'auto';
    const res = await syncServerPricingCache(db, { source, force: true, now, fetchFn });
    return adminJsonRes(res, res.ok ? 200 : 502);
  }

  if (request.method === 'POST' && path === '/api/admin/webhook-test') {
    const settings = await loadSettings(db, envDefaults);
    const res = await dispatchWebhook({
      url: settings.webhookUrl,
      webhookType: settings.webhookType,
      title: `[${settings.boardTitle}] Webhook 测试通知`,
      message: 'agy-family 群告警通道配置成功！',
      payload: { kind: 'webhook.test' },
      fetchFn,
    });
    return adminJsonRes(res);
  }

  if (request.method === 'POST' && path === '/api/admin/upgrade') {
    const settings = await loadSettings(db, envDefaults);
    const rawUrl = String(settings.deployHookUrl || '').trim();
    if (!rawUrl) {
      return adminJsonRes(
        { error: '尚未配置部署触发 Hook URL，请先在「配额与规则 → 高级设置」中填写，或直接在终端运行 agy-family update --server。' },
        400,
      );
    }
    const check = validateWebhookUrl(rawUrl);
    if (!check.ok) {
      return adminJsonRes({ error: `部署 Hook 地址安全校验未通过：${check.error}` }, 400);
    }
    const cooldownKey = db?.d1Ref || db;
    const lastTrigger = upgradeCooldownByDb.get(cooldownKey) || 0;
    const waitMs = UPGRADE_COOLDOWN_MS - (now - lastTrigger);
    if (lastTrigger > 0 && waitMs > 0) {
      const retrySec = Math.max(1, Math.ceil(waitMs / 1000));
      return adminJsonRes(
        { error: `刚刚已触发过部署，请等待 ${retrySec} 秒后再试。`, retrySec },
        429,
        { 'Retry-After': String(retrySec) },
      );
    }
    const token = String(settings.deployHookToken || '').trim();
    const headers = {
      'User-Agent': `agy-family/${serverVersion}`,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
    const init = { method: 'POST', headers, redirect: 'manual' };
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      init.signal = AbortSignal.timeout(10_000);
    }
    let res;
    try {
      res = await fetchFn(check.url, init);
    } catch (err) {
      return adminJsonRes(
        { error: `触发部署 Hook 失败：${err?.name === 'TimeoutError' ? '请求超时（10s）' : '网络连接失败'}` },
        502,
      );
    }
    try {
      await res?.body?.cancel?.();
    } catch {}
    if (!res) {
      return adminJsonRes({ error: '触发部署 Hook 未收到响应。' }, 502);
    }
    if (res.status >= 300 && res.status < 400) {
      return adminJsonRes({ error: '部署 Hook 返回了重定向（出于 SSRF 安全限制已拒绝跟随）。' }, 502);
    }
    if (!res.ok) {
      return adminJsonRes({ error: `部署 Hook 返回 HTTP ${res.status}，请检查 Hook URL 或 Token 是否有效。` }, 502);
    }
    upgradeCooldownByDb.set(cooldownKey, now);
    let targetHost = '';
    try {
      targetHost = new URL(check.url).hostname;
    } catch {}
    return adminJsonRes({
      ok: true,
      status: res.status,
      targetHost,
      currentVersion: serverVersion,
      triggeredAt: now,
    });
  }

  if (request.method === 'GET' && path === '/api/admin/backup.sqlite') {
    if (typeof db.exportBackupBytes !== 'function') {
      return adminJsonRes(
        {
          error:
            'Online SQLite file backup is supported on self-hosted Node.js / Docker deployments. On Cloudflare D1, run: npx wrangler d1 export DB --remote --output backup.sql',
        },
        501,
      );
    }
    const bytes = await db.exportBackupBytes();
    const dayTag = new Date(now).toISOString().slice(0, 10);
    return new Response(bytes, {
      status: 200,
      headers: {
        'Content-Type': 'application/vnd.sqlite3',
        'Content-Disposition': `attachment; filename="agy-family-backup-${dayTag}.sqlite"`,
        'Content-Length': String(bytes.byteLength),
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }

  return null;
}

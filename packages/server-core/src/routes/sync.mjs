// Member status probe (/api/member/status) and usage/quota sync ingestion (/api/sync).

import { isHostedUsageSource, normalizeUsageSource } from '../../../core/src/usage-sources.mjs';

import { MAX_BUCKET_AGE_MS, MAX_BUCKETS_PER_SYNC } from '../../../core/src/buckets.mjs';
import { estimateUsageUsd, isKnownModelRate, lookupQuotaMultiplier } from '../../../core/src/pricing.mjs';
import { normalizeModelName } from '../../../core/src/protobuf.mjs';
import { QUOTA_WINDOWS } from '../../../core/src/quota-windows.mjs';
import { clampSyncIntervalSeconds } from '../../../core/src/sync-interval-policy.mjs';
import { safeVersion } from '../../../core/src/version-recovery.mjs';
import { randomId, sha256Hex } from '../crypto.mjs';
import {
  ARCHIVED_DEVICE_ID,
  buildSubscriptionQuotaParams,
  extractBearer,
  extractClientGeo,
  extractClientIp,
  findActiveMemberByTokenHash,
  inferPublicOrigin,
  jsonRes,
  MAX_DEVICES_PER_MEMBER,
  MAX_STEPS_PER_BUCKET,
  MAX_TOKENS_PER_BUCKET,
  MAX_UNKNOWN_MODELS_PER_SYNC,
  normalizeClientPlatform,
  readJsonBody,
  REBASELINE_BUCKET_SQL,
  REBASELINE_NATIVE_BUCKET_SQL,
  REBASELINE_NATIVE_ODOMETER_SQL,
  REBASELINE_ODOMETER_FULL_SQL,
  REBASELINE_ODOMETER_SQL,
  resolveEffectiveMinClientVersion,
  runBatchedWrites,
  runBatchRead,
  SERVER_VERSION,
  UPSERT_BUCKET_SQL,
  UPSERT_MEMBER_DEVICE_SQL,
  UPSERT_SUCCESSFUL_VERSION_SQL,
  UPSERT_ODOMETER_SQL,
  UPSERT_SUBSCRIPTION_QUOTA_SQL,
} from '../http-utils.mjs';
import {
  compareSemverStr,
  evaluateSessionWatermarks,
  fmtBoardHourZh,
  invalidateOverlappingSoloSamples,
  maybeAlertLowMasterQuota,
  maybeAlertMemberQuotaThresholds,
  maybeAlertQuotaOutliers,
  reportQuotaChange,
} from '../quota-alerts.mjs';
import {
  buildBoardPayload,
  classifyQuotaPoolForModel,
  computeMemberCapsFromBuckets,
  computeMemberCapsSnapshot,
  evaluateMemberLockState,
  getPeriodWindow,
  loadAllSubscriptionQuotas,
  loadMasterSubscriptionQuota,
  loadSettings,
  normalizeMemberLockMode,
  normalizeOverQuotaAction,
  normalizeSubscriptionQuotaPayload,
  reconcileFamilySubscriptionQuota,
  recordWeeklyPoolSnapshots,
  roundUsd,
} from '../stats.mjs';
import { acceptedCoverage, invalidateWeeklyBaselines, recordCoveredWatermarks, recordPoolChanges } from '../usage-coverage.mjs';
import { coverageWrite } from '../device-activity.mjs';
import { sendDedupedAlert } from '../webhooks.mjs';
import { matchesNativeFork, nativeForkUpgrade } from '../native-fork-upgrade.mjs';

// A Stop/retry/watch process can outlive an install. Only consider one late
// CLI report after a confirmed foreground sync on this device. Use server
// receipt times, never a client timestamp, to bound the overlap.
function possibleWorkerOverlap(previous, coverage, body, now, intervalSeconds) {
  const current = safeVersion(previous.client_version);
  const incoming = safeVersion(body.client?.version);
  const elapsed = now - previous.success_at;
  const windowMs = Math.min(300_000, clampSyncIntervalSeconds(intervalSeconds) * 1000 + 30_000);
  return previous.client_kind === 'cli' && body.client?.kind === 'cli' &&
    !previous.downgraded_at && !body.incompleteSync && current && incoming &&
    // Per-scan triggers first shipped in v0.7.29.
    compareSemverStr(incoming, '0.7.29') >= 0 &&
    current.slice(0, current.lastIndexOf('.')) === incoming.slice(0, incoming.lastIndexOf('.')) &&
    ['stop', 'retry', 'watch'].includes(body.diagnostics?.trigger) &&
    ['manual', 'join', 'slash'].includes(coverage?.sync_trigger) &&
    previous.success_version === current && previous.success_at === coverage.uploaded_at &&
    elapsed >= 0 && elapsed <= windowMs;
}

function significantUsage(deltas, pools = null) {
  let addedSteps = 0, addedTokens = 0, addedUsd = 0;
  for (const delta of deltas) {
    if (pools?.length && !pools.includes(delta.pool)) continue;
    addedSteps += delta.steps;
    addedTokens += delta.tokens;
    addedUsd += delta.usd;
  }
  return addedSteps >= 1 && (addedUsd >= 0.05 || addedTokens >= 2000)
    ? { addedSteps, addedUsd: roundUsd(addedUsd) } : null;
}

// An hourly counter has no request start time. The pre-write board tells us
// which pools are locked at receipt, not when the user started a turn.
async function usageReceivedDuringLock({ db, member, settings, now, envDefaults, deltas }) {
  const grace = 3 * 60_000;
  const mode = member.lock_until && Number(member.lock_until) <= now ? 'auto' : normalizeMemberLockMode(member.lock_mode);
  if (mode === 'unlocked') return null;
  if (mode === 'locked') {
    const lockedAt = Number(member.locked_at) || null;
    const pool = ['gemini', 'thirdParty'].includes(member.lock_pool) ? member.lock_pool : null;
    const prefix = pool === 'thirdParty' ? 'Claude ' : pool === 'gemini' ? 'Gemini ' : '';
    if (!lockedAt || now >= lockedAt + grace) {
      const usage = significantUsage(deltas.filter(d => !lockedAt || d.hourEnd > lockedAt), pool ? [pool] : null);
      if (usage) return { ...usage, lockedAt, pool, label: prefix + '管理员手动锁定' };
    }
    if (!pool) return null;
    deltas = deltas.filter(d => d.pool !== pool);
  }
  // Retain the existing notification throttle. last_seen_at is not a lock timestamp.
  const lastSeen = Number(member.last_seen_at);
  if (member.role === 'manager' || normalizeOverQuotaAction(settings.overQuotaAction) !== 'auto-lock' ||
      !lastSeen || now - lastSeen < grace) return null;
  const recent = deltas.filter(d => d.hourEnd > now - 2 * 3_600_000);
  if (!significantUsage(recent)) return null;
  const board = await buildBoardPayload(db, { period: 'today', envDefaults, now, preloadedSettings: settings });
  const effective = board.members.find(m => m.id === member.id)?.lock;
  const lock = mode === 'locked' ? effective?.automaticLock : effective;
  if (!lock?.locked) return null;
  const usage = significantUsage(recent, lock.lockedPools);
  if (!usage) return null;
  const pool = lock.lockedPools?.length === 1 ? lock.lockedPools[0] : null;
  const prefix = pool === 'thirdParty' ? 'Claude ' : pool === 'gemini' ? 'Gemini ' : '';
  return { ...usage, lockedAt: null, pool, label: lock.source === 'auto-cap' ? '超限自动锁定' : prefix + '超额自动锁定' };
}

function isSubscriptionQuotaRowNoOp(existingRow, scope, memberId, norm) {
  if (!existingRow || existingRow.scope !== scope) return false;
  if (memberId && existingRow.member_id !== memberId) return false;
  const rowObs = Number(existingRow.observed_at) || 0;
  const inObs = Number(norm.observedAt) || 0;
  if (inObs >= rowObs) {
    if (norm.accountLabel && (existingRow.account_label || '') !== norm.accountLabel) return false;
    if (norm.planTier && (existingRow.plan_tier || '') !== norm.planTier) return false;
    if ((existingRow.source || '') !== (norm.source || 'sync')) return false;
  }
  const wantVerified = norm.verified ? 1 : 0;
  for (const { id, field, column } of QUOTA_WINDOWS) {
    const pct = norm[field + 'Pct'];
    if (pct == null) continue;
    const exPct = existingRow[column + '_pct'];
    if (exPct == null) return false;
    const exWinObs = Number(existingRow[column + '_observed_at'] ?? rowObs) || 0;
    const inWinObs = Number(norm.windowObservedAt?.[id] ?? inObs) || 0;
    if (inWinObs > exWinObs) return false;
    if (inWinObs === exWinObs) {
      if (Number(exPct) !== pct) return false;
      const exReset = existingRow[column + '_reset_at'] != null ? Number(existingRow[column + '_reset_at']) : null;
      const inReset = norm[field + 'ResetAt'] != null ? Number(norm[field + 'ResetAt']) : null;
      if (exReset !== inReset) return false;
      const wantProvider = norm.source === 'manual' ? 'manual' : norm.windowSource?.[id] || '';
      if (wantProvider && (existingRow[column + '_provider'] || '') !== wantProvider) return false;
      if (existingRow[column + '_verified'] != null && Number(existingRow[column + '_verified']) !== wantVerified) {
        return false;
      }
    }
  }
  return true;
}

export async function handleSyncRoute({ request, path, now, ctx }) {
  const { db, publicBaseUrl, envDefaults, fetchFn, auth } = ctx;

  // Lightweight Member Lock & Quota Status Check (Bearer member token, used by IDE/App/CLI PreInvocation hook)
  if (request.method === 'GET' && path === '/api/member/status') {
    const statusClientIp = extractClientIp(request);
    const statusBlocked = await auth.checkRateLimit('sync-auth', statusClientIp, now);
    if (statusBlocked) {
      return jsonRes(
        { error: `Too many failed auth attempts. Retry in ${statusBlocked.retrySec}s.` },
        429,
        { 'Retry-After': String(statusBlocked.retrySec) },
        { allowCors: false },
      );
    }
    const token = extractBearer(request);
    if (!token) {
      await auth.recordAuthFailure('sync-auth', statusClientIp, now);
      return jsonRes({ error: 'Missing member Bearer token.' }, 401, {}, { allowCors: false });
    }
    const tokenHash = await sha256Hex(token);
    const member = await findActiveMemberByTokenHash(db, tokenHash);
    if (!member) {
      await auth.recordAuthFailure('sync-auth', statusClientIp, now);
      return jsonRes({ error: 'Invalid or revoked member token.' }, 401, {}, { allowCors: false });
    }
    await auth.clearAuthFailure('sync-auth', statusClientIp);

    const settings = await loadSettings(db, envDefaults);
    const statusRaw = {};
    const todayBoard = await buildBoardPayload(db, {
      period: 'today',
      envDefaults,
      now,
      preloadedSettings: settings,
      outRaw: statusRaw,
    });
    const todayMember = (todayBoard.members || []).find((m) => m.id === member.id) || null;
    const capSnap =
      statusRaw.capsByMemberId?.get(member.id) ||
      computeMemberCapsFromBuckets(statusRaw.buckets || [], member, settings, now);
    const resetAt =
      todayMember?.subscriptionUsage?.[todayMember?.limitingQuotaPool || 'gemini']?.resetAt ||
      todayBoard.summary.quotaResetAt ||
      null;
    const lock = evaluateMemberLockState({
      member,
      settings,
      quotaMode: todayBoard.summary.quotaMode,
      quotaStatus: todayMember ? todayMember.quotaStatus : 'ok',
      quotaProvisional: Boolean(todayMember?.quotaProvisional),
      quotaPct: todayMember ? todayMember.quotaPct : null,
      subscriptionUsage: todayMember?.subscriptionUsage || null,
      capStatus: capSnap.capStatus,
      capReason: capSnap.capReason,
      resetAt,
      now,
    });
    return jsonRes(
      {
        ok: true,
        checkedAt: now,
        serverVersion: SERVER_VERSION,
        minClientVersion: resolveEffectiveMinClientVersion(settings.minClientVersion),
        overQuotaAction: normalizeOverQuotaAction(settings.overQuotaAction),
        memberId: member.id,
        name: member.name,
        role: member.role === 'manager' ? 'manager' : 'member',
        usageSince:
          member.usage_since !== null &&
          member.usage_since !== undefined &&
          Number.isFinite(Number(member.usage_since)) &&
          Number(member.usage_since) > 0
            ? Math.floor(Number(member.usage_since))
            : null,
        expectedEmailHash: member.expected_email_hash ? String(member.expected_email_hash).trim().toLowerCase() : null,
        accountStatus: member.expected_email_hash ? member.last_account_status || 'unknown' : 'unbound',
        quotaMode: todayBoard.summary.quotaMode,
        quotaPct: todayMember ? todayMember.quotaPct : null,
        poolUsedPct: todayMember ? todayMember.poolUsedPct : 0,
        quotaUsedPct: todayMember ? todayMember.quotaUsedPct : 0,
        quotaStatus: todayMember ? todayMember.quotaStatus : 'ok',
        quotaProvisional: Boolean(todayMember?.quotaProvisional),
        limitingQuotaPool: todayMember ? todayMember.limitingQuotaPool : null,
        resetAt,
        capStatus: capSnap.capStatus,
        capReason: capSnap.capReason,
        lock,
      },
      200,
      {},
      { allowCors: false },
    );
  }

  // Member Usage Sync (Bearer member token)
  if (request.method === 'POST' && path === '/api/sync') {
    const syncClientIp = extractClientIp(request);
    const syncBlocked = await auth.checkRateLimit('sync-auth', syncClientIp, now);
    if (syncBlocked) {
      return jsonRes(
        { error: `Too many failed sync auth attempts. Retry in ${syncBlocked.retrySec}s.` },
        429,
        { 'Retry-After': String(syncBlocked.retrySec) },
      );
    }
    const token = extractBearer(request);
    if (!token) {
      await auth.recordAuthFailure('sync-auth', syncClientIp, now);
      return jsonRes({ error: 'Missing member Bearer token.' }, 401);
    }
    const tokenHash = await sha256Hex(token);
    const member = await findActiveMemberByTokenHash(db, tokenHash);
    if (!member) {
      await auth.recordAuthFailure('sync-auth', syncClientIp, now);
      return jsonRes({ error: 'Invalid or revoked member token.' }, 401);
    }
    await auth.clearAuthFailure('sync-auth', syncClientIp);

    const body = await readJsonBody(request);
    const deviceId = String(body.deviceId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
    if (!deviceId || deviceId === ARCHIVED_DEVICE_ID) return jsonRes({ error: 'Missing valid deviceId.' }, 400);

    const buckets = Array.isArray(body.buckets) ? body.buckets : [];
    if (buckets.length > MAX_BUCKETS_PER_SYNC) {
      return jsonRes({ error: `Too many buckets in one sync (max ${MAX_BUCKETS_PER_SYNC}).` }, 400);
    }

    const rawReportedHash = String(body.account?.emailHash || '').trim().toLowerCase();
    const reportedEmailHash = /^[a-f0-9]{64}$/.test(rawReportedHash) ? rawReportedHash : null;
    const reportedAccountStatus = String(body.account?.status || '').trim().toLowerCase();
    const expectedEmailHash = member.expected_email_hash
      ? String(member.expected_email_hash).trim().toLowerCase()
      : null;
    const accountStatus = !expectedEmailHash
      ? 'unbound'
      : reportedEmailHash
        ? reportedEmailHash === expectedEmailHash
          ? 'verified'
          : 'mismatch'
        : reportedAccountStatus === 'mismatch'
          ? 'mismatch'
          : 'unknown';
    const effectiveRawBuckets = accountStatus === 'mismatch' ? [] : buckets;
    // A recently bound member may still have a stale unbound client configuration,
    // or a client may send hosted buckets without verified bound-account status.
    const unverifiedHostedTotals = Boolean(
      expectedEmailHash &&
      (reportedAccountStatus === 'unbound' ||
        (accountStatus !== 'verified' && buckets.some((b) => isHostedUsageSource(b?.source)))),
    );

    const settings = await loadSettings(db, envDefaults);

    // Enforce optional admin-configured minimum client version gate (prevents staying on / downgrading to legacy clients)
    const minClientVer = resolveEffectiveMinClientVersion(settings.minClientVersion);
    const incomingClientVer = String(body.client?.version || '').trim().slice(0, 24);
    if (
      minClientVer &&
      (!incomingClientVer ||
        !/^v?\d+\.\d+\.\d+/i.test(incomingClientVer) ||
        compareSemverStr(incomingClientVer, minClientVer) < 0)
    ) {
      const blockedVersion = safeVersion(incomingClientVer);
      // Keep device state independent of audit retention and six-hour alert deduplication.
      // At most eight unregistered IDs can occupy observation slots for this member.
      // Node 22.13 treats numbered SQLite placeholders as named parameters.
      const write = await db.run(`INSERT INTO device_version_state (member_id, device_id, blocked_version, blocked_at, block_revision)
        SELECT ?, ?, ?, ?, 1 WHERE EXISTS (
          SELECT 1 FROM device_version_state WHERE member_id=? AND device_id=?
        ) OR EXISTS (
          SELECT 1 FROM member_devices WHERE member_id=? AND device_id=? AND retired_at IS NULL
        ) OR (SELECT COUNT(*) FROM device_version_state s WHERE s.member_id=? AND NOT EXISTS (
          SELECT 1 FROM member_devices d WHERE d.member_id=s.member_id AND d.device_id=s.device_id AND d.retired_at IS NULL
        )) < ?
        ON CONFLICT(member_id, device_id) DO UPDATE SET
          blocked_version=excluded.blocked_version, blocked_at=excluded.blocked_at,
          block_revision=block_revision+1, success_at=NULL, success_version=NULL
        WHERE excluded.blocked_at >= MAX(COALESCE(blocked_at,0), COALESCE(success_at,0))`,
        [member.id, deviceId, blockedVersion, now, member.id, deviceId, member.id, deviceId, member.id, MAX_DEVICES_PER_MEMBER]);
      const recorded = (write?.meta?.changes ?? write?.changes) > 0;
      const recentBlock = recorded && await db.get(
        `SELECT id FROM integrity_events WHERE member_id = ? AND device_id = ? AND kind = 'version.blocked' AND detected_at >= ? LIMIT 1`,
        [member.id, deviceId, now - 6 * 3_600_000],
      );
      if (recorded && !recentBlock) {
        const verLbl = incomingClientVer ? `v${incomingClientVer}` : '未知版本';
        await db.run(
          'INSERT INTO integrity_events (id, member_id, member_name, device_id, kind, severity, summary, detected_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          [
            randomId('int'),
            member.id,
            member.name,
            deviceId,
            'version.blocked',
            'warn',
            `${member.name} 的设备 #${deviceId.slice(-4)} 使用 ${verLbl} 客户端尝试同步，低于家庭组最低版本门禁 v${minClientVer}，已被拒绝。请提示该成员运行 agy-family update 升级。`,
            now,
          ],
        );
      }
      return jsonRes(
        {
          error: `Client version ${incomingClientVer || 'unknown'} is below the family minimum (v${minClientVer}). Run: agy-family update`,
          code: 'CLIENT_VERSION_TOO_OLD',
          updateRequired: true,
          minClientVersion: minClientVer,
          serverVersion: SERVER_VERSION,
          clientVersion: incomingClientVer || null,
        },
        426,
      );
    }

    const maxAllowedTs = now + 24 * 60 * 60 * 1000;
    const minAllowedTs = now - MAX_BUCKET_AGE_MS;
    const memberUsageSince =
      member.usage_since !== null &&
      member.usage_since !== undefined &&
      Number.isFinite(Number(member.usage_since)) &&
      Number(member.usage_since) > 0
        ? Math.floor(Number(member.usage_since))
        : null;
    const memberFloorHour = memberUsageSince !== null ? Math.floor(memberUsageSince / 3_600_000) * 3_600_000 : null;
    const skippedBeforeUsageSinceIndexes = [];
    const normalizedBuckets = [];
    const unknownModelsSeen = new Set();
    const rateCheckOpts = {
      customPricing: settings.customPricing || null,
      pricingCache: settings.pricingCache || null,
      useLocalSources: false,
    };
    let minHour = Infinity;
    let maxHour = -Infinity;

    for (const [index, b] of effectiveRawBuckets.entries()) {
      if (!b || typeof b !== 'object') continue;
      const hourMs = Math.floor(Number(b.hourMs));
      if (!Number.isFinite(hourMs) || hourMs < minAllowedTs || hourMs > maxAllowedTs) continue;
      const normalizedHour = Math.floor(hourMs / 3_600_000) * 3_600_000;
      if (memberFloorHour !== null && normalizedHour < memberFloorHour) {
        skippedBeforeUsageSinceIndexes.push(index);
        continue;
      }
      const source = normalizeUsageSource(b.source);
      if (expectedEmailHash && (accountStatus !== 'verified' || reportedAccountStatus === 'unbound') && isHostedUsageSource(source)) continue;
      let model = normalizeModelName(b.model).replace(/[\x00-\x1f\x7f]/g, '').trim() || 'Unknown';
      if (!isKnownModelRate(model, rateCheckOpts)) {
        if (unknownModelsSeen.size >= MAX_UNKNOWN_MODELS_PER_SYNC && !unknownModelsSeen.has(model)) {
          model = 'Unknown';
        } else {
          unknownModelsSeen.add(model);
        }
      }
      const inputTokens = Math.min(MAX_TOKENS_PER_BUCKET, Math.max(0, Math.floor(Number(b.inputTokens) || 0)));
      const outputTokens = Math.min(MAX_TOKENS_PER_BUCKET, Math.max(0, Math.floor(Number(b.outputTokens) || 0)));
      const cacheReadTokens = Math.min(MAX_TOKENS_PER_BUCKET * 4, Math.max(0, Math.floor(Number(b.cacheReadTokens) || 0)));
      const thinkingTokens = Math.min(MAX_TOKENS_PER_BUCKET, Math.max(0, Math.floor(Number(b.thinkingTokens) || 0)));
      const steps = Math.min(MAX_STEPS_PER_BUCKET, Math.max(0, Math.floor(Number(b.steps) || 0)));
      if (inputTokens + outputTokens + cacheReadTokens + steps === 0) continue;

      // Server recomputes est_usd via 3-Tier Pricing Engine (custom -> models.dev/litellm cache -> builtin)
      // and NEVER trusts client-supplied estUsd when token counts are zero.
      const hasTokens = inputTokens + outputTokens + cacheReadTokens > 0;
      const serverEstUsd = hasTokens
        ? estimateUsageUsd({
            model,
            input: inputTokens,
            output: outputTokens,
            cacheRead: cacheReadTokens,
            customPricing: settings.customPricing || null,
            pricingCache: settings.pricingCache || null,
            useLocalSources: false,
            fallback: true,
          })
        : 0;
      const estUsd = hasTokens ? Math.max(0, serverEstUsd) : 0;

      if (normalizedHour < minHour) minHour = normalizedHour;
      if (normalizedHour > maxHour) maxHour = normalizedHour;
      normalizedBuckets.push({
        index,
        normalizedHour,
        source,
        model,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        thinkingTokens,
        steps,
        estUsd,
      });
    }

    const clientKind = body.client?.kind === 'extension' ? 'extension' : 'cli';
    const clientVersion = String(body.client?.version || '').slice(0, 24);
    const clientPlatform = normalizeClientPlatform(body.client?.platform);
    const syncIp = extractClientIp(request);
    const syncGeo = extractClientGeo(request);
    const normSubQuota = normalizeSubscriptionQuotaPayload(body.subscriptionQuota, now);
    const needOdoRead = Boolean(!unverifiedHostedTotals && accountStatus !== 'mismatch' && body.odometer && typeof body.odometer === 'object');
    const nativeChunk = Boolean(!unverifiedHostedTotals && accountStatus !== 'mismatch' && !body.odometer &&
      body.incompleteSync === true && buckets.length === MAX_BUCKETS_PER_SYNC && body.nativeForks?.scan);

    // Batch all pre-write sync reads (device ceiling, previous version state, existing buckets,
    // odometer, and previous master quota) into a single D1 round-trip.
    const preReadSpecs = [
      {
        key: 'knownDevices',
        sql: 'SELECT device_id FROM member_devices WHERE member_id = ? AND retired_at IS NULL AND device_id != ?',
        params: [member.id, ARCHIVED_DEVICE_ID],
      },
      {
        key: 'prevCov',
        sql: 'SELECT through_at, sync_trigger, uploaded_at FROM device_sync_coverage WHERE member_id = ? AND device_id = ?',
        params: [member.id, deviceId],
        optional: true,
      },
    ];
    if (clientVersion) {
      preReadSpecs.push({
        key: 'prevDev',
        sql: `SELECT d.client_kind, d.client_version, d.downgraded_at, b.blocked_at, b.block_revision, b.success_at, b.success_version FROM (SELECT ? AS member_id, ? AS device_id) k
           LEFT JOIN member_devices d USING (member_id, device_id)
           LEFT JOIN device_version_state b USING (member_id, device_id)`,
        params: [member.id, deviceId],
        optional: true,
      });
    }
    if (normalizedBuckets.length > 0) {
      preReadSpecs.push({
        key: 'existingBuckets',
        sql: 'SELECT bucket_hour_ms, source, model, input_tokens, output_tokens, cache_read_tokens, thinking_tokens, steps, est_usd, native_forks_fixed FROM usage_buckets WHERE member_id = ? AND device_id = ? AND bucket_hour_ms >= ? AND bucket_hour_ms <= ?',
        params: [member.id, deviceId, minHour, maxHour],
      });
    }
    if (needOdoRead || nativeChunk) {
      preReadSpecs.push({
        key: 'prevOdo',
        sql: 'SELECT max_db_files, max_all_time_steps, max_all_time_tokens, last_db_files, last_all_time_steps, last_all_time_tokens, last_nonzero_at, session_watermarks_json, native_forks_fixed FROM device_odometers WHERE member_id = ? AND device_id = ?',
        params: [member.id, deviceId],
        optional: true,
      });
    }
    if (normSubQuota) {
      preReadSpecs.push(
        { key: 'subQuotas', sql: 'SELECT * FROM subscription_quotas', optional: true },
        { key: 'poolChanges', sql: 'SELECT pool, reset_at, cycle_floor_at FROM quota_pool_changes', optional: true },
        {
          key: 'activeMembers',
          sql: 'SELECT id, name, role, expected_email_hash, email_address, email_hint, last_account_status, active FROM members WHERE active = 1',
        },
      );
    }
    const preReadValues = await runBatchRead(db, preReadSpecs);
    const preReadByKey = Object.fromEntries(preReadSpecs.map((spec, idx) => [spec.key, preReadValues[idx] || []]));

    // Enforce per-member active device ceiling to prevent random deviceId storage flooding
    const knownDevicesRows = preReadByKey.knownDevices || [];
    const knownDevices = new Set((knownDevicesRows || []).map((r) => r.device_id));
    if (!knownDevices.has(deviceId) && knownDevices.size >= MAX_DEVICES_PER_MEMBER) {
      const recentDevLimit = await db.get(
        `SELECT id FROM integrity_events WHERE member_id = ? AND device_id = ? AND kind = 'device.limit' AND detected_at >= ? LIMIT 1`,
        [member.id, deviceId, now - 30 * 60_000],
      );
      if (!recentDevLimit) {
        await db.run(
          'INSERT INTO integrity_events (id, member_id, member_name, device_id, kind, severity, summary, detected_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          [
            randomId('int'),
            member.id,
            member.name,
            deviceId,
            'device.limit',
            'high',
            `${member.name} 尝试从第 ${knownDevices.size + 1} 台新设备同步数据，已超出每人最多 ${MAX_DEVICES_PER_MEMBER} 台的限制并被拦截。可能原因：邀请码被分享给他人或多次重装换机；如属正常换机请在后台重置邀请码。`,
            now,
          ],
        );
      }
      const devDayKey = getPeriodWindow('today', { now, timezoneOffsetMin: settings.timezoneOffsetMin }).dateKey;
      await sendDedupedAlert({
        db,
        alertKey: `device:limit:${member.id}:${devDayKey}`,
        kind: 'integrity.device_limit',
        title: `[${settings.boardTitle}] 成员设备数超出上限（已拦截）`,
        message: `${member.name} 尝试从第 ${knownDevices.size + 1} 台新设备同步（每人上限 ${MAX_DEVICES_PER_MEMBER} 台），系统已拒绝同步。可能原因：邀请码外泄或频繁换机，如属正常换机可在后台重置邀请码。`,
        settings,
        payload: { memberName: member.name, deviceId, maxDevices: MAX_DEVICES_PER_MEMBER },
        now,
        fetchFn,
      });
      return jsonRes(
        { error: `Device limit reached for member (max ${MAX_DEVICES_PER_MEMBER}). Ask your manager to rotate your invite if you switched devices.` },
        429,
      );
    }

    const writeStmts = [];
    const rollbackFindings = [];
    const increasedPools = new Set();
    const usageDeltas = [];
    const prevMemberLastSeenAt = Number(member.last_seen_at) || 0;

    // Inspect previous device version once up front so we can both detect suspicious downgrades
    // and treat the one-time <=0.7.7 -> >=0.7.8 t3code/acp fork-dedup upgrade cleanly without
    // firing false tamper alerts or trapping the device in coverage backoff.
    let observation;
    let versionDowngradeSummary = '';
    let isClientVersionDowngrade = false;
    let workerOverlap = false;
    if (clientVersion) {
      const prevDev = (preReadByKey.prevDev || [])[0] || null;
      observation = prevDev;
      if (
        prevDev &&
        prevDev.client_version &&
        compareSemverStr(clientVersion, prevDev.client_version) < 0
      ) {
        isClientVersionDowngrade = true;
        const recent = await db.get(
          `SELECT kind FROM integrity_events WHERE member_id = ? AND device_id = ?
            AND kind IN ('version.downgrade', 'version.overlap') AND detected_at >= ?
            ORDER BY (kind = 'version.downgrade') DESC LIMIT 1`,
          [member.id, deviceId, now - 24 * 3_600_000],
        );
        if (recent?.kind !== 'version.downgrade') {
          workerOverlap = !recent && !unverifiedHostedTotals && accountStatus !== 'mismatch' &&
            possibleWorkerOverlap(prevDev, preReadByKey.prevCov?.[0], body, now, settings.syncIntervalSeconds);
          const summary = workerOverlap
            ? `${member.name} 的设备 #${deviceId.slice(-4)} 在 v${prevDev.client_version} 同步后收到 v${clientVersion} 的后台上报。升级前启动的进程可能仍在运行，请检查常驻同步进程。`
            : `${member.name} 的设备 #${deviceId.slice(-4)}（${clientKind === 'extension' ? '插件' : 'CLI'}）版本从 v${prevDev.client_version} 回退至 v${clientVersion}，请检查旧后台进程、安装路径或手动降级。`;
          if (!workerOverlap) versionDowngradeSummary = summary;
          writeStmts.push({
            sql: 'INSERT INTO integrity_events (id, member_id, member_name, device_id, kind, severity, summary, detected_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            params: [
              randomId('int'),
              member.id,
              member.name,
              deviceId,
              workerOverlap ? 'version.overlap' : 'version.downgrade',
              workerOverlap ? 'info' : 'warn',
              summary.slice(0, 400),
              now,
            ],
          });
        }
      }
    }

    const prevOdo = preReadByKey.prevOdo?.[0] || null;
    const prevDeviceThroughAt = Number(preReadByKey.prevCov?.[0]?.through_at) || 0;
    const isPre078Upgrade = Boolean(
      observation?.client_version &&
        clientVersion &&
        /^v?\d+\.\d+\.\d+/i.test(observation.client_version) &&
        /^v?\d+\.\d+\.\d+/i.test(clientVersion) &&
        compareSemverStr(observation.client_version, '0.7.8') < 0 &&
        compareSemverStr(clientVersion, '0.7.8') >= 0,
    );
    let isHostedDedupUpgrade = false;
    let canRebaselineHostedBuckets = false;
    let cachedPriorDowngrade = observation?.downgraded_at ? true : null;
    const hasPriorDowngrade = async () => {
      if (cachedPriorDowngrade !== null) return cachedPriorDowngrade;
      const row = await db.get(
        `SELECT 1 AS ok FROM integrity_events WHERE member_id = ? AND device_id = ? AND kind = 'version.downgrade' LIMIT 1`,
        [member.id, deviceId],
      );
      cachedPriorDowngrade = Boolean(row);
      return cachedPriorDowngrade;
    };
    if (isPre078Upgrade) {
      let hasHostedForkHistory = normalizedBuckets.some((nb) => nb.source === 't3code' || nb.source === 'acp');
      if (!hasHostedForkHistory) {
        const priorHosted = await db.get(
          "SELECT 1 AS ok FROM usage_buckets WHERE member_id = ? AND device_id = ? AND source IN ('t3code', 'acp') LIMIT 1",
          [member.id, deviceId],
        );
        hasHostedForkHistory = Boolean(priorHosted);
      }
      if (hasHostedForkHistory && !(await hasPriorDowngrade())) {
        isHostedDedupUpgrade = true;
        if (needOdoRead) {
          const incomingDbFiles = Math.max(0, Math.floor(Number(body.odometer.dbFiles) || 0));
          const priorLastDb = Number(prevOdo?.last_db_files ?? prevOdo?.max_db_files ?? 0);
          canRebaselineHostedBuckets = !prevOdo || incomingDbFiles >= priorLastDb;
        }
      }
    }
    // One-time tamper-proof re-baseline when a bound device upgrades from <=0.7.11 to >=0.7.12,
    // where Orca is skipped by default unless explicitly opted in via trustHostedSources. Prevents
    // false high-severity odometer.shrink / session.wipe alerts without losing historical Orca rows.
    const isPre0712Upgrade = Boolean(
      observation?.client_version &&
        clientVersion &&
        /^v?\d+\.\d+\.\d+/i.test(observation.client_version) &&
        /^v?\d+\.\d+\.\d+/i.test(clientVersion) &&
        compareSemverStr(observation.client_version, '0.7.12') < 0 &&
        compareSemverStr(clientVersion, '0.7.12') >= 0,
    );
    let isOrcaExclusionUpgradeCandidate = false;
    if (
      isPre0712Upgrade &&
      member.expected_email_hash &&
      !normalizedBuckets.some((nb) => nb.source === 'orca')
    ) {
      const priorOrca = await db.get(
        "SELECT 1 AS ok FROM usage_buckets WHERE member_id = ? AND device_id = ? AND source = 'orca' LIMIT 1",
        [member.id, deviceId],
      );
      if (priorOrca && !(await hasPriorDowngrade())) {
        isOrcaExclusionUpgradeCandidate = true;
      }
    }
    const isOrcaExclusionUpgrade = Boolean(isOrcaExclusionUpgradeCandidate && needOdoRead && accountStatus !== 'mismatch');
    const nativeUpgrade = (needOdoRead || nativeChunk) && nativeForkUpgrade({
      body, previous: prevOdo, accountStatus, chunk: nativeChunk,
      // A client may have reached 0.7.15 before its board was upgraded.
      eligibleVersion: safeVersion(observation?.client_version) && safeVersion(clientVersion) &&
        compareSemverStr(clientVersion, '0.7.15') >= 0 && !isClientVersionDowngrade,
    });
    if (nativeUpgrade?.correct && await hasPriorDowngrade()) {
      nativeUpgrade.correct = false;
      nativeUpgrade.resend = false;
      nativeUpgrade.finish = true;
    }

    let correctedNativeBuckets = 0;
    let rebaselinedDownward = false;
    // Check existing buckets for monotonic rollback attempts (prefetched in batchRead)
    if (normalizedBuckets.length > 0) {
      const existingRows = preReadByKey.existingBuckets || [];
      const existingMap = new Map();
      for (const r of existingRows || []) {
        existingMap.set(`${r.bucket_hour_ms}|${r.source}|${r.model}`, r);
      }

      for (const nb of normalizedBuckets) {
        const ex = existingMap.get(`${nb.normalizedHour}|${nb.source}|${nb.model}`);
        const prevTok = ex
          ? Number(ex.input_tokens || 0) + Number(ex.output_tokens || 0) + Number(ex.cache_read_tokens || 0)
          : 0;
        const prevSteps = ex ? Number(ex.steps || 0) : 0;
        const prevEstUsd = ex ? Number(ex.est_usd || 0) : 0;
        const curTok = nb.inputTokens + nb.outputTokens + nb.cacheReadTokens;
        const deltaSteps = Math.max(0, nb.steps - prevSteps);
        const deltaTok = Math.max(0, curTok - prevTok);
        const deltaUsd = Math.max(0, nb.estUsd - prevEstUsd);
        const pool = classifyQuotaPoolForModel(nb.model);
        if (deltaSteps > 0 || deltaTok > 0 || deltaUsd > 0) {
          usageDeltas.push({ pool, hourEnd: nb.normalizedHour + 3_600_000,
            steps: deltaSteps, tokens: deltaTok, usd: deltaUsd });
        }
        const qMult = lookupQuotaMultiplier(nb.model, {
          quotaMultipliers: settings.quotaMultipliers || null,
        }).multiplier;
        if (pool && (curTok >= prevTok + 1000 || deltaUsd * qMult >= 0.05)) increasedPools.add(pool);
        const skipDedupUpgradeRollback = isHostedDedupUpgrade && (nb.source === 't3code' || nb.source === 'acp');
        const correctNative = matchesNativeFork(nativeUpgrade, nb, ex, buckets[nb.index]?.forkCopies);
        if (correctNative) {
          correctedNativeBuckets++;
          rebaselinedDownward = true;
        }
        if (ex && !skipDedupUpgradeRollback && !correctNative) {
          const stepDrop = nb.steps < Number(ex.steps || 0);
          const inDrop = nb.inputTokens < Number(ex.input_tokens || 0);
          const outDrop = nb.outputTokens < Number(ex.output_tokens || 0);
          const cacheDrop = nb.cacheReadTokens < Number(ex.cache_read_tokens || 0);
          const thinkingDrop = nb.thinkingTokens < Number(ex.thinking_tokens || 0);
          if (stepDrop || inDrop || outDrop || cacheDrop || thinkingDrop) {
            const prevUsd = estimateUsageUsd({
              model: nb.model,
              input: Number(ex.input_tokens || 0),
              output: Number(ex.output_tokens || 0),
              cacheRead: Number(ex.cache_read_tokens || 0),
              customPricing: settings.customPricing || null,
              pricingCache: settings.pricingCache || null,
              useLocalSources: false,
              fallback: true,
            });
            rollbackFindings.push({
              index: nb.index,
              source: nb.source,
              hourMs: nb.normalizedHour,
              model: nb.model,
              prevSteps: Number(ex.steps || 0),
              nextSteps: nb.steps,
              prevUsd,
              nextUsd: nb.estUsd,
              // Match only an exact retry of this high-water / local counter pair.
              counters: [ex.input_tokens, ex.output_tokens, ex.cache_read_tokens, ex.thinking_tokens,
                nb.inputTokens, nb.outputTokens, nb.cacheReadTokens, nb.thinkingTokens],
            });
          }
        }

        const rebaselineThisBucket = canRebaselineHostedBuckets && (nb.source === 't3code' || nb.source === 'acp');
        if (
          rebaselineThisBucket &&
          ex &&
          (nb.steps < prevSteps || curTok < prevTok || nb.estUsd < prevEstUsd)
        ) {
          rebaselinedDownward = true;
        }
        writeStmts.push({
          sql: correctNative ? REBASELINE_NATIVE_BUCKET_SQL : rebaselineThisBucket ? REBASELINE_BUCKET_SQL : UPSERT_BUCKET_SQL,
          params: [
            member.id,
            deviceId,
            nb.normalizedHour,
            nb.source,
            nb.model,
            nb.inputTokens,
            nb.outputTokens,
            nb.cacheReadTokens,
            nb.thinkingTokens,
            nb.steps,
            nb.estUsd,
            now,
            ...(correctNative ? [ex.steps, ex.input_tokens, ex.output_tokens, ex.cache_read_tokens, ex.thinking_tokens] : []),
          ],
        });
      }
    }

    // Check zero-PII device odometer for local DB deletion / history wipe
    // (skipped while paused on a mismatched non-family Google account)
    let odometerShrinkSummary = null;
    let sessionWipeSummary = null;
    let sessionWipeSeverity = 'warn';
    let hasOdometerDbDrop = false;
    let coveredCleanup = false;
    let possibleCleanupRetry = false;
    const accepted = normalizedBuckets.length + skippedBeforeUsageSinceIndexes.length;
    const scanThrough = unverifiedHostedTotals || nativeUpgrade?.resend
      ? null : acceptedCoverage(body, { accountStatus, count: accepted, blocked: 0, now });
    // Keep the old odometer while waiting for the client to send missing fork
    // hours. Without those rows a lower total alone cannot prove a correction.
    if (needOdoRead && !nativeUpgrade?.resend) {
      const dbFiles = Math.max(0, Math.floor(Number(body.odometer.dbFiles) || 0));
      const allTimeSteps = Math.max(0, Math.floor(Number(body.odometer.allTimeSteps) || 0));
      const allTimeTokens = Math.max(0, Math.floor(Number(body.odometer.allTimeTokens) || 0));
      const maxDb = Number(prevOdo?.max_db_files || 0);
      const maxSteps = Number(prevOdo?.max_all_time_steps || 0);
      const prevLastDb = Number(prevOdo?.last_db_files ?? maxDb);
      const prevLastSteps = Number(prevOdo?.last_all_time_steps ?? maxSteps);
      // A prior batch may have committed its correction just before a disconnect.
      const resetNativeOdometer = nativeUpgrade?.correct && nativeUpgrade.finish && !rollbackFindings.length &&
        (correctedNativeBuckets > 0 || await db.get(
          'SELECT 1 FROM usage_buckets WHERE member_id = ? AND device_id = ? AND native_forks_fixed = 1 LIMIT 1',
          [member.id, deviceId],
        ));
      const shouldRebaselineOdometer = Boolean(
        prevOdo && ((isHostedDedupUpgrade && dbFiles >= prevLastDb) || isOrcaExclusionUpgrade || resetNativeOdometer),
      );

      if (prevOdo && !shouldRebaselineOdometer) {
        const dbDrop = maxDb - dbFiles;
        const stepDrop = maxSteps - allTimeSteps;
        const freshDbDrop = prevLastDb - dbFiles;
        const freshStepDrop = prevLastSteps - allTimeSteps;

        // Require real conversation DB deletion (>=2 files w/ >=10 steps, or >=1 file w/ >=25 steps)
        // OR a large step disappearance (>=50 steps AND >=2% of all-time steps) when DB count is unchanged.
        // Avoid raw token-drop triggers because cacheRead makes a single normal turn 200k-400k+ tokens.
        const belowMaxDb = (dbDrop >= 2 && stepDrop >= 10) || (dbDrop >= 1 && stepDrop >= 25);
        const freshDbShrink = freshDbDrop >= 1 && freshStepDrop >= 5;
        hasOdometerDbDrop = belowMaxDb && freshDbShrink;

        const belowMaxStepsOnly = stepDrop >= 50 && (maxSteps > 0 ? stepDrop / maxSteps >= 0.02 : true);
        const freshStepsOnly = freshStepDrop >= 50;
        const hasOdometerStepWipe = !hasOdometerDbDrop && belowMaxStepsOnly && freshStepsOnly;

        if (hasOdometerDbDrop || hasOdometerStepWipe) {
          const recentOdoShrink = !hasOdometerDbDrop
            ? await db.get(
                `SELECT id FROM integrity_events WHERE member_id = ? AND device_id = ? AND kind = 'odometer.shrink' AND severity != 'info' AND detected_at >= ? LIMIT 1`,
                [member.id, deviceId, now - 6 * 60 * 60_000],
              )
            : null;
          if (!recentOdoShrink) {
            odometerShrinkSummary = hasOdometerDbDrop
              ? `${member.name} 本机保存的历史对话文件变少了（对话文件 ${prevLastDb} -> ${dbFiles} 个，累计轮次 ${prevLastSteps} -> ${allTimeSteps}）。可能原因：手动删除了聊天会话、清理了本地缓存或重装客户端。已上报到服务端的历史统计不受影响。`
              : `${member.name} 本机历史对话累计记录大幅减少（对话文件仍为 ${dbFiles} 个，累计轮次 ${prevLastSteps} -> ${allTimeSteps}）。可能原因：批量清理或删改了旧对话内容，或旧版客户端触发了长会话压缩。已上报到服务端的历史统计不受影响。`;
          }
        }
      }

      const sessEval = evaluateSessionWatermarks({
        prevJson: shouldRebaselineOdometer ? null : prevOdo?.session_watermarks_json || null,
        incomingSessions: body.sessionWatermarks,
        now,
      });
      // Only a previously acknowledged scan can establish coverage. The
      // deletion report itself cannot vouch for a missing hour (#70).
      const removedSteps = prevLastSteps - allTimeSteps;
      const coveredHistory = prevOdo?.last_nonzero_at && prevDeviceThroughAt > 0 && scanThrough >= prevDeviceThroughAt &&
        !body.incompleteSync && !isClientVersionDowngrade && !shouldRebaselineOdometer && !sessEval.shrunkenCount &&
        (sessEval.latestVanishedAt || 0) <= prevDeviceThroughAt &&
        rollbackFindings.every(f => f.hourMs + 3_600_000 <= prevDeviceThroughAt);
      possibleCleanupRetry = coveredHistory && dbFiles >= prevLastDb && allTimeSteps >= prevLastSteps &&
        allTimeTokens >= prevOdo.last_all_time_tokens && !sessEval.vanishedCount;
      coveredCleanup = Boolean(
        coveredHistory && scanThrough > prevDeviceThroughAt && removedSteps > 0 &&
        (dbFiles < prevLastDb || (dbFiles === prevLastDb && sessEval.vanishedSteps >= removedSteps)) &&
        // Older conversations can age out of the anonymous session list.
        // In that case require the full previous count in completed hours.
        (sessEval.vanishedSteps >= removedSteps || Number((await db.get(
          'SELECT SUM(steps) AS n FROM usage_buckets WHERE member_id = ? AND device_id = ? AND bucket_hour_ms <= ?',
          [member.id, deviceId, prevDeviceThroughAt - 3_600_000],
        ))?.n) >= prevLastSteps) &&
        !(await hasPriorDowngrade())
      );
      if (!shouldRebaselineOdometer && !odometerShrinkSummary && (sessEval.vanishedCount > 0 || sessEval.shrunkenCount > 0)) {
        const hasDummyPadding = Boolean(prevOdo && dbFiles > prevLastDb && allTimeSteps > prevLastSteps);
        const highRisk = !coveredCleanup && (
          sessEval.shrunkenCount > 0 || sessEval.vanishedCount >= 2 ||
          sessEval.vanishedSteps >= 120 || (hasDummyPadding && sessEval.vanishedSteps >= 20)
        );
        sessionWipeSeverity = highRisk ? 'high' : 'info';
        const recentSess = await db.get(
          `SELECT id FROM integrity_events WHERE member_id = ? AND device_id = ? AND kind = 'session.wipe' AND severity = ? AND detected_at >= ? LIMIT 1`,
          [member.id, deviceId, sessionWipeSeverity, now - 6 * 3_600_000],
        );
        if (!recentSess) {
          const parts = [];
          if (sessEval.vanishedCount > 0) parts.push(`${sessEval.vanishedCount} 个近期活跃会话消失（共 ${sessEval.vanishedSteps} 轮）`);
          if (sessEval.shrunkenCount > 0) parts.push(`${sessEval.shrunkenCount} 个会话步数异常减少（共减少 ${sessEval.shrunkenSteps} 轮）`);
          if (highRisk) {
            sessionWipeSummary = `${member.name} 的设备 #${deviceId.slice(-4)} 检测到单会话记录异常：${parts.join('，')}。即使总步数看似不变或增加，单条历史对话删除也会被匿名会话里程表捕获；已上报到服务端的统计不受影响。`;
          } else {
            sessionWipeSummary = `${member.name} 的设备 #${deviceId.slice(-4)} 移除了 ${sessEval.vanishedCount} 个近期对话（共 ${sessEval.vanishedSteps} 轮），通常为侧边栏正常清理。已上报到服务端的统计不受影响。`;
          }
        }
      }

      const isNoOpHeartbeatOdometer = Boolean(
        !resetNativeOdometer &&
          !shouldRebaselineOdometer &&
          prevOdo &&
          normalizedBuckets.length === 0 &&
          dbFiles === Number(prevOdo.last_db_files) &&
          allTimeSteps === Number(prevOdo.last_all_time_steps) &&
          allTimeTokens === Number(prevOdo.last_all_time_tokens) &&
          dbFiles <= Number(prevOdo.max_db_files) &&
          allTimeSteps <= Number(prevOdo.max_all_time_steps) &&
          allTimeTokens <= Number(prevOdo.max_all_time_tokens) &&
          (sessEval.nextJson == null || sessEval.nextJson === prevOdo.session_watermarks_json),
      );
      if (!isNoOpHeartbeatOdometer) {
        writeStmts.push({
          sql: resetNativeOdometer ? REBASELINE_NATIVE_ODOMETER_SQL : isOrcaExclusionUpgrade && prevOdo
            ? REBASELINE_ODOMETER_FULL_SQL
            : shouldRebaselineOdometer
              ? REBASELINE_ODOMETER_SQL
              : UPSERT_ODOMETER_SQL,
          params: [
            member.id,
            deviceId,
            dbFiles,
            allTimeSteps,
            allTimeTokens,
            dbFiles,
            allTimeSteps,
            allTimeTokens,
            normalizedBuckets.length > 0 ? now : null,
            sessEval.nextJson,
            now,
            ...(resetNativeOdometer ? [maxDb, maxSteps, prevOdo.max_all_time_tokens] : []),
          ],
        });
      }
      if (nativeUpgrade?.finish && !resetNativeOdometer) {
        writeStmts.push({
          sql: 'UPDATE device_odometers SET native_forks_fixed = 1 WHERE member_id = ? AND device_id = ? AND native_forks_fixed = 0',
          params: [member.id, deviceId],
        });
      }
    }

    // Log integrity events (stored server-side, never overwritable by client).
    // UPSERT_BUCKET_SQL always preserves high-water MAX() values silently; only escalate to a
    // visible risk event / webhook when the rollback is corroborated by DB deletion or represents
    // a material loss (so normal IDE compaction/retry drift never spams false-positive alerts).
    const integrityBlockedCount = rollbackFindings.length;
    let isMaterialRollback = false;
    let rollbackAlertSummary = '';
    let cleanupEventId = null;
    if (rollbackFindings.length > 0) {
      const scored = rollbackFindings.map((f) => {
        const usdDrop = Math.max(0, (Number(f.prevUsd) || 0) - (Number(f.nextUsd) || 0));
        const dropRatio = f.prevUsd > 0 ? usdDrop / f.prevUsd : 0;
        const stepDrop = Math.max(0, (Number(f.prevSteps) || 0) - (Number(f.nextSteps) || 0));
        return { ...f, usdDrop, dropRatio, stepDrop };
      });
      scored.sort((a, b) => b.usdDrop - a.usdDrop || b.stepDrop - a.stepDrop);
      const sample = scored[0];
      const totalUsdDrop = scored.reduce((acc, f) => acc + f.usdDrop, 0);
      const materialByCost =
        (sample.usdDrop >= 3.0 && sample.dropRatio >= 0.5) ||
        (scored.length >= 2 && totalUsdDrop >= 5.0);
      isMaterialRollback = hasOdometerDbDrop || materialByCost;

      // A full re-scan after a lost ACK sees the retained MAX again, without
      // the file-count drop. Key the one informational event by the exact
      // affected hours and counters. Different reductions must alert normally.
      let cleanupRetry = false;
      if (materialByCost && (coveredCleanup || possibleCleanupRetry)) {
        const rows = scored.map(f => JSON.stringify([f.hourMs, f.source, f.model, f.prevSteps, f.nextSteps, f.counters])).sort();
        const key = 'int_' + await sha256Hex(JSON.stringify([member.id, deviceId, rows]));
        if (coveredCleanup) cleanupEventId = key;
        else if (!(await hasPriorDowngrade())) {
          cleanupRetry = Boolean(await db.get(
            "SELECT 1 FROM integrity_events WHERE id = ? AND member_id = ? AND device_id = ? AND severity = 'info'",
            [key, member.id, deviceId],
          ));
        }
      }

      if (isMaterialRollback && !coveredCleanup && !cleanupRetry) {
        const hourLabel = fmtBoardHourZh(sample.hourMs, settings.timezoneOffsetMin);
        const moreNote = scored.length > 1 ? `，共涉及 ${scored.length} 个时段` : '';
        const causeNote = hasOdometerDbDrop
          ? '可能原因：删除了本地聊天记录或清理了对话数据库。'
          : '可能原因：删除了本地聊天记录、清理了对话数据库，或旧版客户端触发了长会话压缩。';
        const candidateSummary = `${member.name} 在 ${hourLabel} 时段的 ${sample.model} 用量记录变小了（从 $${sample.prevUsd.toFixed(2)} / ${sample.prevSteps} 轮 变为 $${sample.nextUsd.toFixed(2)} / ${sample.nextSteps} 轮${moreNote}）。${causeNote}系统已自动保留原数值，不会少算已用额度。`;
        const recentRollbacks =
          (await db.all(
            `SELECT id, summary, detected_at FROM integrity_events WHERE member_id = ? AND device_id = ? AND kind = 'bucket.rollback' AND severity != 'info' AND detected_at >= ? ORDER BY detected_at DESC LIMIT 20`,
            [member.id, deviceId, now - 24 * 60 * 60_000],
          )) || [];
        const sameHourLogged = recentRollbacks.some((r) => String(r.summary || '').includes(hourLabel));
        const dailyCapReached = recentRollbacks.length >= 3;
        if (!sameHourLogged && !dailyCapReached) {
          rollbackAlertSummary = candidateSummary;
          writeStmts.push({
            sql: 'INSERT INTO integrity_events (id, member_id, member_name, device_id, kind, severity, summary, detected_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            params: [
              randomId('int'),
              member.id,
              member.name,
              deviceId,
              'bucket.rollback',
              'high',
              rollbackAlertSummary.slice(0, 400),
              now,
            ],
          });
        }
      }
    }
    if (odometerShrinkSummary || sessionWipeSummary || cleanupEventId) {
      const kind = odometerShrinkSummary ? 'odometer.shrink' : sessionWipeSummary ? 'session.wipe' : 'bucket.rollback';
      const severity = coveredCleanup ? 'info' : odometerShrinkSummary
        ? (hasOdometerDbDrop || rollbackAlertSummary ? 'high' : 'warn')
        : sessionWipeSeverity;
      const summary = odometerShrinkSummary || sessionWipeSummary || '本地已清理旧对话，服务端已保留先前上报的用量。';
      writeStmts.push({
        sql: 'INSERT INTO integrity_events (id, member_id, member_name, device_id, kind, severity, summary, detected_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING',
        params: [cleanupEventId || randomId('int'), member.id, member.name, deviceId, kind, severity, summary.slice(0, 400), now],
      });
    }

    // Detect client payload tamper signatures (zero-token billed steps / implausibly shrunken tokens-per-step)
    let payloadAnomalySummary = '';
    if (accountStatus !== 'mismatch' && normalizedBuckets.length > 0) {
      let batchSteps = 0;
      let batchTokens = 0;
      let zeroTokenHighStepBucket = null;
      for (const nb of normalizedBuckets) {
        const bTok = nb.inputTokens + nb.outputTokens + nb.cacheReadTokens;
        batchSteps += nb.steps;
        batchTokens += bTok;
        if (nb.steps >= 5 && bTok === 0 && !zeroTokenHighStepBucket) {
          zeroTokenHighStepBucket = nb;
        }
      }
      const avgTokPerStep = batchSteps > 0 ? Math.round(batchTokens / batchSteps) : 0;
      if (zeroTokenHighStepBucket || (batchSteps >= 10 && avgTokPerStep < 150)) {
        const recentAnom = await db.get(
          `SELECT id FROM integrity_events WHERE member_id = ? AND device_id = ? AND kind = 'payload.anomaly' AND detected_at >= ? LIMIT 1`,
          [member.id, deviceId, now - 6 * 3_600_000],
        );
        if (!recentAnom) {
          payloadAnomalySummary = zeroTokenHighStepBucket
            ? `${member.name} 的设备 #${deviceId.slice(-4)} 上报了 ${zeroTokenHighStepBucket.steps} 轮 ${zeroTokenHighStepBucket.model} 对话但 Token 数为 0，疑似本地篡改或清空了 Token 统计。`
            : `${member.name} 的设备 #${deviceId.slice(-4)} 上报了 ${batchSteps} 轮对话但总 Token 仅 ${batchTokens}（平均 ${avgTokPerStep} Tokens/轮，远低于正常水平），疑似本地按比例缩水上报数据。`;
          writeStmts.push({
            sql: 'INSERT INTO integrity_events (id, member_id, member_name, device_id, kind, severity, summary, detected_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            params: [
              randomId('int'),
              member.id,
              member.name,
              deviceId,
              'payload.anomaly',
              'high',
              payloadAnomalySummary.slice(0, 400),
              now,
            ],
          });
        }
      }
    }

    // Preserve monotonic high-water client_version on downgrade or non-semver stepping-stone
    // attempts (so a client.kind flip, non-semver string, or dismissed integrity event can never
    // roll client_version backward to replay an upgrade re-baseline), and defer storing the new
    // version on intermediate multi-batch / mismatch upgrade packets until the final batch arrives.
    const isNonSemverOverwrite = Boolean(
      observation?.client_version &&
        /^v?\d+\.\d+\.\d+/i.test(observation.client_version) &&
        clientVersion &&
        !/^v?\d+\.\d+\.\d+/i.test(clientVersion),
    );
    const deferDeviceVersionStore =
      isClientVersionDowngrade ||
      isNonSemverOverwrite ||
      (isHostedDedupUpgrade && body.incompleteSync === true) ||
      (isOrcaExclusionUpgradeCandidate && (!needOdoRead || accountStatus === 'mismatch'));
    const deviceVersionToStore = deferDeviceVersionStore ? '' : clientVersion;
    writeStmts.push({
      sql: UPSERT_MEMBER_DEVICE_SQL,
      params: [
        member.id,
        deviceId,
        clientPlatform,
        clientKind,
        deviceVersionToStore,
        syncIp,
        syncGeo.country,
        syncGeo.city,
        now,
        now,
        isClientVersionDowngrade && !workerOverlap ? now : null,
      ],
    });
    // Use this device's version after the guarded upsert, including any
    // upgrade committed while this request was processing its usage.
    writeStmts.push({
      sql: `UPDATE members SET last_seen_at = ?, last_client_kind = ?,
        last_client_version = COALESCE((SELECT NULLIF(client_version, '') FROM member_devices
          WHERE member_id = members.id AND device_id = ?), ?),
        last_email_hash = COALESCE(?, last_email_hash), last_account_status = ? WHERE id = ?`,
      params: [now, clientKind, deviceId, clientVersion, reportedEmailHash, accountStatus, member.id],
    });

    // High-water MAX() values are always preserved in `usage_buckets`. Only withhold coverage
    // (`usageThroughAt`) on a live material rollback touching the current hour, so deleting an
    // old conversation or mild IDE compaction drift never freezes device coverage for 31 days.
    const currentHourMs = Math.floor(now / 3_600_000) * 3_600_000;
    const allRollbacksPastHour = rollbackFindings.length > 0 && rollbackFindings.every((f) => f.hourMs < currentHourMs);
    const blockingRollbackCount =
      rollbackFindings.length > 0 && isMaterialRollback && !allRollbacksPastHour ? rollbackFindings.length : 0;

    const usageThroughAt = blockingRollbackCount ? null : scanThrough;
    let masterQuotaUpdated = false;
    if (normSubQuota) {
      // Never allow member sync payloads to spoof `source: "manual"` and bypass observedAt monotonic guards.
      const measured = normSubQuota.source !== 'manual' && normSubQuota.source !== 'sync';
      normSubQuota.source = 'sync';
      const isMismatch = accountStatus === 'mismatch';
      const isExplicitMaster = Boolean(body.subscriptionQuota?.isMasterExplicit);
      const incomingQuotaHash = String(body.subscriptionQuota?.emailHash || '').trim().toLowerCase();
      const validIncomingHash = /^[a-f0-9]{64}$/.test(incomingQuotaHash) ? incomingQuotaHash : '';
      const boundHash = String(member.expected_email_hash || '').trim().toLowerCase();
      const quotaVerifiedForBound = Boolean(
        boundHash && (validIncomingHash ? validIncomingHash === boundHash
          : !measured && !incomingQuotaHash && accountStatus === 'verified'),
      );
      // Legacy boards without an email binding authenticate their manager by
      // the manager's membership token. A bound account always requires a match.
      normSubQuota.verified = quotaVerifiedForBound || (!boundHash && member.role === 'manager' && !isMismatch);
      const canWriteMemberQuota = boundHash ? quotaVerifiedForBound : !isMismatch;
      const canWriteMasterQuota = boundHash ? quotaVerifiedForBound : (!isMismatch || isExplicitMaster);
      const safeLabel = normSubQuota.accountLabel || member.email_hint || member.name || '';
      const memberRowSource = boundHash ? 'sync-verified' : member.role === 'manager' ? 'sync' : 'sync-unbound';
      const subRowsByScope = new Map((preReadByKey.subQuotas || []).map((r) => [r.scope, r]));
      if (canWriteMemberQuota) {
        const memberNorm = { ...normSubQuota, accountLabel: safeLabel, source: memberRowSource };
        const memberScope = `member:${member.id}`;
        if (!isSubscriptionQuotaRowNoOp(subRowsByScope.get(memberScope), memberScope, member.id, memberNorm)) {
          writeStmts.push({
            sql: UPSERT_SUBSCRIPTION_QUOTA_SQL,
            params: buildSubscriptionQuotaParams(memberScope, member.id, memberNorm, now),
          });
          if (member.role === 'member' && quotaVerifiedForBound) {
            masterQuotaUpdated = true;
          }
        }
      }
      if (member.role === 'manager' && canWriteMasterQuota) {
        const masterNorm = { ...normSubQuota, accountLabel: safeLabel, source: 'sync' };
        if (!isSubscriptionQuotaRowNoOp(subRowsByScope.get('master'), 'master', member.id, masterNorm)) {
          writeStmts.push({
            sql: UPSERT_SUBSCRIPTION_QUOTA_SQL,
            params: buildSubscriptionQuotaParams('master', member.id, masterNorm, now),
          });
          masterQuotaUpdated = true;
        }
      }
    }

    if (usageThroughAt !== null) {
      writeStmts.push(coverageWrite({
        memberId: member.id, deviceId, through: usageThroughAt, now, body, accountStatus, quota: normSubQuota,
      }));
    }

    // Keep the event key for existing integrations. Receiving usage during a
    // lock does not prove a bypass: it can be a backfill or a turn in flight.
    const lockUsage = accountStatus !== 'mismatch' && usageDeltas.length
      ? await usageReceivedDuringLock({ db, member, settings, now, envDefaults, deltas: usageDeltas }) : null;
    let lockUsageSummary = '';
    if (lockUsage) {
      const recent = await db.get(
        `SELECT id FROM integrity_events WHERE member_id = ? AND device_id = ? AND kind = 'lock.bypassed' AND detected_at >= ? LIMIT 1`,
        [member.id, deviceId, now - 6 * 3_600_000],
      );
      if (!recent) {
        lockUsageSummary = `${member.name} 的设备 #${deviceId.slice(-4)} 在「${lockUsage.label}」时上报用量（+${lockUsage.addedSteps} 轮 / +$${lockUsage.addedUsd.toFixed(2)}）。请求发生时间待核实，可能包含锁前补报或在途任务。`;
        writeStmts.push({
          sql: 'INSERT INTO integrity_events (id, member_id, member_name, device_id, kind, severity, summary, detected_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          params: [randomId('int'), member.id, member.name, deviceId, 'lock.bypassed', 'warn', lockUsageSummary.slice(0, 400), now],
        });
      }
    }

    if (rebaselinedDownward) {
      await invalidateWeeklyBaselines(db, writeStmts, now);
    }
    const prevMasterQuota = masterQuotaUpdated
      ? reconcileFamilySubscriptionQuota(preReadByKey.subQuotas || [], preReadByKey.activeMembers || [], now, {
          poolChanges: preReadByKey.poolChanges || [],
        }).masterSubscriptionQuota
      : null;
    await runBatchedWrites(db, writeStmts);

    // Always invalidate overlapping peer solo-rate samples when another member backfills
    // pool usage — even if this sync also refreshed subscriptionQuota (#P1-6).
    if (accountStatus !== 'mismatch' && increasedPools.size > 0) {
      await invalidateOverlappingSoloSamples(db, {
        memberId: member.id,
        prevLastSeenAt: prevMemberLastSeenAt,
        pools: [...increasedPools],
        now,
      });
    }

    if (masterQuotaUpdated) {
      const { masterSubscriptionQuota, outliers } = await loadAllSubscriptionQuotas(db, now);
      await maybeAlertQuotaOutliers({
        db,
        outliers,
        triggeringMember: member,
        settings,
        now,
        fetchFn,
      });
      await recordPoolChanges(db, prevMasterQuota, masterSubscriptionQuota);
      await maybeAlertLowMasterQuota({ db, masterQuota: masterSubscriptionQuota, settings, now, fetchFn });
    }

    const syncDayKey = getPeriodWindow('today', {
      now,
      timezoneOffsetMin: settings.timezoneOffsetMin,
      cycleResetDay: settings.cycleResetDay,
    }).dateKey;

    // Fire deduped integrity webhook alerts
    if (payloadAnomalySummary) {
      await sendDedupedAlert({
        db,
        alertKey: `integrity:payload:${member.id}:${deviceId}:${syncDayKey}`,
        kind: 'integrity.payload_anomaly',
        title: `[${settings.boardTitle}] 检测到异常用量数据上报`,
        message: payloadAnomalySummary,
        settings,
        payload: { memberId: member.id, memberName: member.name, deviceId },
        now,
        fetchFn,
      });
    }
    if (versionDowngradeSummary) {
      await sendDedupedAlert({
        db,
        alertKey: `integrity:downgrade:${member.id}:${deviceId}:${syncDayKey}`,
        kind: 'integrity.version_downgrade',
        title: `[${settings.boardTitle}] 检测到成员客户端版本回退`,
        message: versionDowngradeSummary,
        settings,
        payload: { memberId: member.id, memberName: member.name, deviceId, clientVersion },
        now,
        fetchFn,
      });
    }
    if (rollbackAlertSummary) {
      await sendDedupedAlert({
        db,
        alertKey: `integrity:rollback:${member.id}:${syncDayKey}`,
        kind: 'integrity.rollback',
        title: `[${settings.boardTitle}] 检测到历史用量记录异常减少（已自动保留原值）`,
        message: rollbackAlertSummary,
        settings,
        payload: { memberName: member.name, rollbackCount: rollbackFindings.length },
        now,
        fetchFn,
      });
    }
    if (odometerShrinkSummary && !coveredCleanup) {
      await sendDedupedAlert({
        db,
        alertKey: `integrity:odometer:${member.id}:${syncDayKey}`,
        kind: 'integrity.odometer',
        title: `[${settings.boardTitle}] 检测到成员本地对话记录减少`,
        message: odometerShrinkSummary,
        settings,
        payload: { memberName: member.name },
        now,
        fetchFn,
      });
    }
    if (sessionWipeSummary && sessionWipeSeverity !== 'info') {
      await sendDedupedAlert({
        db,
        alertKey: `integrity:session-wipe:${member.id}:${deviceId}:${syncDayKey}`,
        kind: 'integrity.session_wipe',
        title: `[${settings.boardTitle}] 检测到单个历史会话被删除或篡改`,
        message: sessionWipeSummary,
        settings,
        payload: { memberId: member.id, memberName: member.name, deviceId },
        now,
        fetchFn,
      });
    }
    if (lockUsageSummary) {
      await sendDedupedAlert({
        db,
        alertKey: `integrity:lock-bypass:${member.id}:${deviceId}:${syncDayKey}`,
        kind: 'integrity.lock_bypassed',
        title: `[${settings.boardTitle}] 锁定期间收到用量上报，待核实`,
        message: lockUsageSummary,
        settings,
        payload: {
          memberId: member.id, memberName: member.name, deviceId, pool: lockUsage.pool || null,
          addedSteps: lockUsage.addedSteps, addedUsd: lockUsage.addedUsd,
          lockedAt: lockUsage.lockedAt, reportedAt: now, requestStartedAt: null,
        },
        now,
        fetchFn,
      });
    }

    const todayRaw = {};
    let todayBoard = await buildBoardPayload(db, {
      period: 'today',
      envDefaults,
      now,
      preloadedSettings: settings,
      outRaw: todayRaw,
    });
    const isSubQuotaMode = todayBoard.summary.quotaMode === 'subscription';
    let flaggedQuotaPools = null;
    if (masterQuotaUpdated) {
      flaggedQuotaPools = await reportQuotaChange({
        db,
        board: todayBoard,
        prevMasterQuota,
        settings,
        now,
        fetchFn,
        preloadedMembers: todayRaw.membersRaw,
        preloadedBuckets: todayRaw.buckets,
        preloadedBucketsRange: todayRaw.bucketsRange,
      });
      // When reportQuotaChange records a new unattributed/acute/cycle drop snapshot, rebuild `todayBoard`
      // before evaluating client lock state and threshold webhooks so the triggering sync cannot falsely
      // auto-lock or alert synced members on stale pre-snapshot data (#30).
      if (flaggedQuotaPools && flaggedQuotaPools.size > 0) {
        todayBoard = await buildBoardPayload(db, {
          period: 'today',
          envDefaults,
          now,
          preloadedSettings: settings,
          outRaw: todayRaw,
        });
      }
    }
    let coveredWatermarkUpdated = false;
    if (isSubQuotaMode && (masterQuotaUpdated || usageThroughAt !== null)) {
      coveredWatermarkUpdated = Boolean(
        await recordCoveredWatermarks(db, todayBoard, { skipPools: flaggedQuotaPools, changes: todayRaw.poolChanges }),
      );
    }
    const crossedUnattributedCoverage =
      isSubQuotaMode &&
      usageThroughAt !== null &&
      ['gemini', 'thirdParty'].some((pk) => {
        const p = todayBoard?.summary?.subscriptionPools?.[pk];
        const obsAt = Number(p?.observedAt) || 0;
        return Boolean(
          p?.available &&
            obsAt > 0 &&
            prevDeviceThroughAt < obsAt &&
            usageThroughAt >= obsAt &&
            (Number(p.unattributedPct) > 0 || Boolean(p.unattributedSuspected)),
        );
      });
    if (
      isSubQuotaMode &&
      (masterQuotaUpdated ||
        coveredWatermarkUpdated ||
        crossedUnattributedCoverage ||
        usageDeltas.length > 0)
    ) {
      await recordWeeklyPoolSnapshots(db, todayBoard, { now, raw: todayRaw });
    }
    const capSnap =
      todayRaw.capsByMemberId?.get(member.id) ||
      computeMemberCapsFromBuckets(todayRaw.buckets || [], member, settings, now);
    const todayMember = (todayBoard.members || []).find((m) => m.id === member.id) || null;
    const syncResetAt =
      todayMember?.subscriptionUsage?.[todayMember?.limitingQuotaPool || 'gemini']?.resetAt ||
      todayBoard.summary.quotaResetAt ||
      null;
    const effectiveMemberLock = evaluateMemberLockState({
      member,
      settings,
      quotaMode: todayBoard.summary.quotaMode,
      quotaStatus: todayMember ? todayMember.quotaStatus : 'ok',
      quotaProvisional: Boolean(todayMember?.quotaProvisional),
      quotaPct: todayMember ? todayMember.quotaPct : null,
      subscriptionUsage: todayMember?.subscriptionUsage || null,
      capStatus: capSnap.capStatus,
      capReason: capSnap.capReason,
      resetAt: syncResetAt,
      now,
    });

    // Fire deduped cap alerts across daily, weekly, and cycle scopes
    const capAlerts = [
      {
        status: capSnap.dailyStatus,
        scope: 'daily',
        keySuffix: capSnap.dateKey,
        labelZh: '日约定上限',
        used: capSnap.dailyUsedUsd,
        cap: capSnap.dailyCapUsd,
        pct: capSnap.dailyPct,
      },
      {
        status: capSnap.weeklyStatus,
        scope: 'weekly',
        keySuffix: capSnap.weekKey,
        labelZh: '近 7 天约定上限',
        used: capSnap.weeklyUsedUsd,
        cap: capSnap.weeklyCapUsd,
        pct: capSnap.weeklyPct,
      },
      {
        status: capSnap.cycleStatus,
        scope: 'cycle',
        keySuffix: capSnap.cycleKey,
        labelZh: '本周期约定上限',
        used: capSnap.cycleUsedUsd,
        cap: capSnap.cycleCapUsd,
        pct: capSnap.cyclePct,
      },
    ];

    for (const ca of capAlerts) {
      if (ca.status !== 'over' && ca.status !== 'warn') continue;
      const isOver = ca.status === 'over';
      const capLockNote =
        isOver && effectiveMemberLock.locked && effectiveMemberLock.source === 'auto-cap'
          ? '（已自动在客户端锁定该成员）'
          : '';
      await sendDedupedAlert({
        db,
        alertKey: `cap:${ca.scope}:${member.id}:${ca.keySuffix}:${ca.status}`,
        kind: `cap.${ca.scope}.${ca.status}`,
        title: `[${settings.boardTitle}] ${ca.labelZh}${isOver ? '已超' : '预警'}`,
        message: `${member.name} ${ca.labelZh}已消耗 $${ca.used.toFixed(2)} / $${ca.cap.toFixed(2)} (${ca.pct}%)${capLockNote}`,
        settings,
        payload: { memberName: member.name, scope: ca.scope, ...capSnap },
        now,
        fetchFn,
      });
    }

    // Fire deduped percentage-quota alert when subscription / pool / custom quota triggers warn or over
    // In subscription mode, when a fresh quota snapshot arrives, evaluate all active members so idle
    // members pushed over their weekly share are alerted immediately without waiting for their own sync.
    const quotaAlertTargets = isSubQuotaMode && (masterQuotaUpdated || usageThroughAt !== null)
      ? (todayBoard.members || [])
      : todayMember
        ? [todayMember]
        : [];
    await maybeAlertMemberQuotaThresholds({
      db,
      todayBoard,
      targetMembers: quotaAlertTargets,
      settings,
      dateKey: capSnap.dateKey,
      weekKey: capSnap.weekKey,
      now,
      fetchFn,
    });

    // Legacy uploaders withhold coverage after any incomplete ACK, even on their final batch.
    const finalBatch = body.incompleteSync === undefined
      ? usageThroughAt !== null
      : body.incompleteSync === false;
    const version = safeVersion(clientVersion);
    if (
      version &&
      observation &&
      // Keep version and receipt time paired. A partial upgrade must never
      // count as a successful sync, and a 426 clears the prior success.
      compareSemverStr(version, observation.success_version) >= 0 &&
      finalBatch &&
      !unverifiedHostedTotals &&
      accountStatus !== 'mismatch' &&
      !blockingRollbackCount &&
      accepted === buckets.length
    ) {
      const skipRedundantVersionTouch = Boolean(
        observation.blocked_at == null &&
          observation.success_version === version &&
          observation.success_at != null &&
          (!minClientVer || compareSemverStr(version, minClientVer) >= 0) &&
          now - Number(observation.success_at) < 5 * 60_000,
      );
      if (!skipRedundantVersionTouch) {
        // Compare the observed revision as well as time: two requests can start in the same millisecond.
        await db.run(
          UPSERT_SUCCESSFUL_VERSION_SQL,
          [member.id, deviceId, version, now, observation.block_revision ?? 0],
        );
      }
    }
    // Legacy v0.6.43–v0.7.2 clients refused to confirm `integrityBlocked` buckets in `pending-buckets.json`,
    // trapping them in a permanent 15-minute backoff loop after deleting even a single chat. Once MAX()
    // has safely preserved high-water totals and coverage is accepted (outside 426 recovery), report
    // `integrityBlocked: 0` to those legacy clients so they drain their stuck queue immediately.
    const isVersionRecovering = Boolean(
      observation?.blocked_at && (!observation.success_at || observation.blocked_at > observation.success_at),
    );
    const isLegacyRollbackLoopClient = Boolean(
      integrityBlockedCount > 0 &&
        blockingRollbackCount === 0 &&
        usageThroughAt !== null &&
        !isVersionRecovering &&
        version &&
        compareSemverStr(version, '0.6.43') >= 0 &&
        compareSemverStr(version, '0.7.3') < 0,
    );
    const acceptedIndexes =
      skippedBeforeUsageSinceIndexes.length > 0
        ? [...normalizedBuckets.map((b) => b.index), ...skippedBeforeUsageSinceIndexes].sort((a, b) => a - b)
        : normalizedBuckets.map((b) => b.index);
    const reportedIntegrityBlocked = isLegacyRollbackLoopClient ? 0 : integrityBlockedCount;
    return jsonRes({
      ok: true,
      acceptedBuckets: accepted,
      ...(nativeUpgrade?.resend ? { resendNativeForks: true } : {}),
      ...(accepted > 0 && accepted < buckets.length ? { acceptedBucketIndexes: acceptedIndexes } : {}),
      ...(skippedBeforeUsageSinceIndexes.length > 0 ? { truncatedBeforeUsageSince: skippedBeforeUsageSinceIndexes.length } : {}),
      pausedByAccountMismatch: accountStatus === 'mismatch',
      masterQuotaUpdated,
      masterSubscriptionQuota: todayBoard.masterSubscriptionQuota,
      integrityBlocked: reportedIntegrityBlocked,
      blockingIntegrityBlocked: blockingRollbackCount,
      ...(reportedIntegrityBlocked ? { integrityBlockedBucketIndexes: rollbackFindings.map((r) => r.index) } : {}),
      ...(isLegacyRollbackLoopClient ? { highWaterPreserved: integrityBlockedCount } : {}),
      usageThroughAt,
      syncMode: body.syncMode === 'delta' ? 'delta' : 'full',
      syncedAt: now,
      serverVersion: SERVER_VERSION,
      minClientVersion: minClientVer,
      overQuotaAction: normalizeOverQuotaAction(settings.overQuotaAction),
      boardUrl: inferPublicOrigin(request, publicBaseUrl),
      member: {
        id: member.id,
        name: member.name,
        role: member.role === 'manager' ? 'manager' : 'member',
        usageSince: memberUsageSince,
        expectedEmailHash,
        accountBound: Boolean(expectedEmailHash),
        accountStatus,
        quotaMode: todayBoard.summary.quotaMode,
        quotaPct: todayMember ? todayMember.quotaPct : null,
        isAutoQuota: todayMember ? todayMember.isAutoQuota : true,
        sharePct: todayMember ? todayMember.sharePct : 0,
        poolUsedPct: todayMember ? todayMember.poolUsedPct : 0,
        quotaUsedPct: todayMember ? todayMember.quotaUsedPct : 0,
        quotaStatus: todayMember ? todayMember.quotaStatus : 'ok',
        quotaProvisional: Boolean(todayMember?.quotaProvisional),
        limitingQuotaPool: todayMember ? todayMember.limitingQuotaPool : null,
        resetAt: syncResetAt,
        lock: effectiveMemberLock,
        ...capSnap,
      },
      syncIntervalSeconds: clampSyncIntervalSeconds(settings.syncIntervalSeconds),
      pool: {
        quotaMode: todayBoard.summary.quotaMode,
        poolTotalCredits: todayBoard.summary.poolTotalCredits,
        poolUsedPct: todayBoard.summary.poolUsedPct,
        todayUsd: todayBoard.summary.totalUsd,
        todayCapUsd: todayBoard.summary.totalCapUsd,
        onlineCount: todayBoard.summary.onlineCount,
        memberCount: todayBoard.summary.memberCount,
      },
    });
  }

  return null;
}

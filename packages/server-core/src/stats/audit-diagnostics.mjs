// Admin anti-tamper audit diagnostics: pool coverage gaps, multi-drop intersection correlation,
// and solo-window drop-rate calibration summary.

import { normalizeModelName } from '../../../core/src/protobuf.mjs';
import { safeVersion } from '../../../core/src/version-recovery.mjs';
import { resolveEffectiveMinClientVersion } from '../http-utils.mjs';
import { compareSemverStr } from '../quota-alerts.mjs';
import { evaluateSoloRateSamples, SOLO_RATE_WINDOW_DAYS } from '../solo-rate.mjs';
import { normalizeUnlimitedQuotaPools } from './caps-lock.mjs';
import { computeBucketCostParts, DAY_MS, HOUR_MS, roundPct, roundUsd } from './pricing-format.mjs';
import { classifyQuotaPoolForModel, memberPinnedQuotaPct, resolveMinUnattributedCycleUsd } from './quota-reconcile.mjs';

export async function buildAdminAuditDiagnostics(
  db,
  {
    members = [],
    settings = {},
    masterSubscriptionQuota = null,
    subscriptionPools = null,
    integrityEvents = [],
    activeVersionBlockedRows = null,
    now = Date.now(),
    preloadedBuckets = null,
    preloadedBucketsRange = null,
  } = {},
) {
  const activeMembers = (members || []).filter((m) => m && m.active);
  const offlineThresholdMs = Math.max(1, Number(settings.offlineAlertHours) || 48) * HOUR_MS;
  const recentActiveMs = 24 * HOUR_MS;

  const gResetAt = masterSubscriptionQuota?.gemini?.weeklyResetAt ? Number(masterSubscriptionQuota.gemini.weeklyResetAt) : null;
  const tpResetAt = masterSubscriptionQuota?.thirdParty?.weeklyResetAt ? Number(masterSubscriptionQuota.thirdParty.weeklyResetAt) : null;
  const gBaseStart =
    gResetAt && gResetAt > now
      ? Math.floor((gResetAt - 7 * DAY_MS) / HOUR_MS) * HOUR_MS
      : Math.floor((now - 7 * DAY_MS) / HOUR_MS) * HOUR_MS;
  const tpBaseStart =
    tpResetAt && tpResetAt > now
      ? Math.floor((tpResetAt - 7 * DAY_MS) / HOUR_MS) * HOUR_MS
      : Math.floor((now - 7 * DAY_MS) / HOUR_MS) * HOUR_MS;
  const rawGFloor = Number(subscriptionPools?.gemini?.cycleFloorAt) || 0;
  const gFloorAt = rawGFloor > gBaseStart && rawGFloor <= now && (!gResetAt || rawGFloor < gResetAt) ? rawGFloor : 0;
  const gFloorHour = gFloorAt > 0 ? Math.floor(gFloorAt / HOUR_MS) * HOUR_MS : 0;
  const gCycleStart = gFloorAt > 0 ? Math.max(gBaseStart, gFloorHour) : gBaseStart;
  const rawTpFloor = Number(subscriptionPools?.thirdParty?.cycleFloorAt) || 0;
  const tpFloorAt = rawTpFloor > tpBaseStart && rawTpFloor <= now && (!tpResetAt || rawTpFloor < tpResetAt) ? rawTpFloor : 0;
  const tpFloorHour = tpFloorAt > 0 ? Math.floor(tpFloorAt / HOUR_MS) * HOUR_MS : 0;
  const tpCycleStart = tpFloorAt > 0 ? Math.max(tpBaseStart, tpFloorHour) : tpBaseStart;
  const earliestStart = Math.min(gCycleStart, tpCycleStart, Math.floor((now - 7 * DAY_MS) / HOUR_MS) * HOUR_MS);

  let rows = [];
  if (
    Array.isArray(preloadedBuckets) &&
    preloadedBucketsRange &&
    earliestStart >= preloadedBucketsRange.startMs &&
    now + HOUR_MS <= preloadedBucketsRange.endMs
  ) {
    rows = preloadedBuckets.filter((r) => r.bucket_hour_ms >= earliestStart && r.bucket_hour_ms <= now + HOUR_MS);
  } else {
    try {
      rows = await db.all(
        'SELECT member_id, device_id, bucket_hour_ms, model, input_tokens, output_tokens, cache_read_tokens, steps, est_usd, updated_at FROM usage_buckets WHERE bucket_hour_ms >= ? AND bucket_hour_ms <= ?',
        [earliestStart, now + HOUR_MS],
      );
    } catch {
      rows = [];
    }
  }

  const memberStats = new Map();
  for (const m of activeMembers) {
    memberStats.set(m.id, { geminiUsd: 0, thirdPartyUsd: 0, totalUsd: 0, steps: 0, tokens: 0 });
  }
  let cycleGeminiUsd = 0;
  let cycleThirdPartyUsd = 0;
  let cycleGeminiWeightUsd = 0;
  let cycleThirdPartyWeightUsd = 0;
  for (const r of rows || []) {
    const ms = memberStats.get(r.member_id);
    if (!ms) continue;
    const costParts = computeBucketCostParts(r, settings);
    const usd = costParts.usd;
    const poolWeightUsd = costParts.quotaWeightUsd;
    const tok = (Number(r.input_tokens) || 0) + (Number(r.output_tokens) || 0) + (Number(r.cache_read_tokens) || 0);
    const steps = Number(r.steps) || 0;
    const pool = classifyQuotaPoolForModel(normalizeModelName(r.model));
    const rUpd = r.updated_at != null && Number.isFinite(Number(r.updated_at)) ? Number(r.updated_at) : null;
    if (pool === 'thirdParty') {
      const beforeTpFloor = tpFloorAt > 0 && r.bucket_hour_ms === tpFloorHour && rUpd !== null && rUpd <= tpFloorAt;
      if (r.bucket_hour_ms >= tpCycleStart && !beforeTpFloor) {
        ms.thirdPartyUsd += usd;
        cycleThirdPartyUsd += usd;
        cycleThirdPartyWeightUsd += poolWeightUsd;
      }
    } else if (pool === 'gemini') {
      const beforeGFloor = gFloorAt > 0 && r.bucket_hour_ms === gFloorHour && rUpd !== null && rUpd <= gFloorAt;
      if (r.bucket_hour_ms >= gCycleStart && !beforeGFloor) {
        ms.geminiUsd += usd;
        cycleGeminiUsd += usd;
        cycleGeminiWeightUsd += poolWeightUsd;
      }
    }
    if (r.bucket_hour_ms >= now - 7 * DAY_MS) {
      ms.totalUsd += usd;
      ms.steps += steps;
      ms.tokens += tok;
    }
  }

  const pools = [];
  const unlimitedPools = new Set(normalizeUnlimitedQuotaPools(settings?.unlimitedQuotaPools));
  const evalPoolCoverage = (key, labelZh, labelEn, fam, reportedUsd, weightedReportedUsd) => {
    if (!fam || fam.weeklyPct === null || fam.weeklyPct === undefined) return;
    const unlimited = unlimitedPools.has(key);
    const remainingPct = roundPct(Number(fam.weeklyPct));
    const consumedPct = roundPct(Math.max(0, 100 - remainingPct));
    const expectedFloorUsd =
      !unlimited && consumedPct >= 15
        ? resolveMinUnattributedCycleUsd(masterSubscriptionQuota?.planTier, key, consumedPct)
        : 0;
    const gapWarning = Boolean(!unlimited && consumedPct >= 20 && weightedReportedUsd < expectedFloorUsd);
    pools.push({
      key,
      labelZh,
      labelEn,
      remainingPct,
      consumedPct,
      resetAt: fam.weeklyResetAt || null,
      reportedUsd: roundUsd(reportedUsd),
      weightedReportedUsd: roundUsd(weightedReportedUsd),
      expectedFloorUsd,
      gapWarning,
      ...(unlimited ? { unlimited: true } : {}),
    });
  };
  if (masterSubscriptionQuota?.configured) {
    evalPoolCoverage('gemini', 'Gemini 周池', 'Gemini Weekly', masterSubscriptionQuota.gemini, cycleGeminiUsd, cycleGeminiWeightUsd);
    evalPoolCoverage('thirdParty', 'Claude 周池', 'Claude Weekly', masterSubscriptionQuota.thirdParty, cycleThirdPartyUsd, cycleThirdPartyWeightUsd);
  }
  const hasAnyPoolDrop = pools.some((p) => !p.unlimited && p.consumedPct >= 10);
  const hasGapWarning = pools.some((p) => p.gapWarning);

  const effectiveMinVer = resolveEffectiveMinClientVersion(settings?.minClientVersion);
  const activeBlockedDeviceKeys = Array.isArray(activeVersionBlockedRows) ? new Set() : null;
  if (activeBlockedDeviceKeys && effectiveMinVer) {
    for (const r of activeVersionBlockedRows) {
      const v = safeVersion(r.blocked_version);
      if (!v || compareSemverStr(v, effectiveMinVer) < 0) {
        activeBlockedDeviceKeys.add(`${r.member_id}\0${r.device_id}`);
      }
    }
  }
  const activeBlockedByMemberFallback = new Map();
  const hasVersionReportsByMember = new Set();
  if (!activeBlockedDeviceKeys) {
    for (const m of activeMembers) {
      if (Array.isArray(m.versionReports)) {
        hasVersionReportsByMember.add(m.id);
        const blockedReports = m.versionReports.filter((r) => r && r.status === 'blocked');
        if (blockedReports.length > 0) activeBlockedByMemberFallback.set(m.id, blockedReports);
      }
    }
  }
  const flags7dByMember = new Map();
  const flagCutoff = now - 7 * DAY_MS;
  for (const ev of integrityEvents || []) {
    if (!ev || !ev.member_id || Number(ev.detected_at || 0) < flagCutoff) continue;
    if (ev.severity === 'info') continue;
    if (ev.kind === 'version.blocked') {
      if (!effectiveMinVer) continue;
      if (activeBlockedDeviceKeys) {
        if (ev.device_id) {
          if (!activeBlockedDeviceKeys.has(`${ev.member_id}\0${ev.device_id}`)) continue;
        } else {
          const prefix = `${ev.member_id}\0`;
          let anyMatch = false;
          for (const k of activeBlockedDeviceKeys) {
            if (k.startsWith(prefix)) {
              anyMatch = true;
              break;
            }
          }
          if (!anyMatch) continue;
        }
      } else if (hasVersionReportsByMember.has(ev.member_id)) {
        const reports = activeBlockedByMemberFallback.get(ev.member_id);
        if (!reports || reports.length === 0) continue;
        if (ev.device_id) {
          const devStr = String(ev.device_id);
          const matched = reports.some((r) => !r.suffix || devStr.endsWith(String(r.suffix)));
          if (!matched) continue;
        }
      }
    }
    flags7dByMember.set(ev.member_id, (flags7dByMember.get(ev.member_id) || 0) + 1);
  }

  // Multi-drop time-slice intersection correlation over the past 14 days (max 30 snapshots).
  let dropSnapRows = [];
  try {
    dropSnapRows =
      (await db.all(
        'SELECT id, pool, mode, drop_pct, remaining_pct, reported_usd, member_states_json, detected_at FROM quota_drop_snapshots WHERE detected_at >= ? ORDER BY detected_at DESC LIMIT 30',
        [now - 14 * DAY_MS],
      )) || [];
  } catch {
    dropSnapRows = [];
  }
  const dropCorrByMember = new Map();
  const recentSnapshots = [];
  for (const snap of dropSnapRows) {
    let states = [];
    try {
      const parsed = JSON.parse(snap.member_states_json || '[]');
      if (Array.isArray(parsed)) states = parsed;
    } catch {
      states = [];
    }
    if (recentSnapshots.length < 5) {
      recentSnapshots.push({
        id: snap.id,
        pool: snap.pool,
        mode: snap.mode,
        dropPct: Number(snap.drop_pct) || 0,
        remainingPct: Number(snap.remaining_pct) || 0,
        reportedUsd: Number(snap.reported_usd) || 0,
        detectedAt: Number(snap.detected_at) || 0,
        suspectNames: states.filter((s) => s && s.state !== 'reported').map((s) => s.name),
      });
    }
    for (const stItem of states) {
      if (!stItem || !stItem.id) continue;
      const rec = dropCorrByMember.get(stItem.id) || { hits: 0, total: 0, mismatch: 0, ghost: 0, offline: 0, reported: 0 };
      rec.total += 1;
      if (stItem.state === 'mismatch') {
        rec.hits += 1;
        rec.mismatch += 1;
      } else if (stItem.state === 'ghost') {
        rec.hits += 1;
        rec.ghost += 1;
      } else if (stItem.state === 'offline') {
        rec.hits += 1;
        rec.offline += 1;
      } else {
        rec.reported += 1;
      }
      dropCorrByMember.set(stItem.id, rec);
    }
  }
  const totalDropSnapshots = dropSnapRows.length;

  // Single-member active-window drop-rate calibration over the past 30 days (catches Day-1 proportional scaling like x0.6).
  let soloSampleRows = [];
  try {
    soloSampleRows =
      (await db.all(
        'SELECT pool, member_id, member_name, drop_pct, delta_usd, delta_tokens, usd_per_pct, tokens_per_pct, detected_at FROM quota_solo_samples WHERE detected_at >= ? ORDER BY detected_at DESC LIMIT 200',
        [now - SOLO_RATE_WINDOW_DAYS * DAY_MS],
      )) || [];
  } catch {
    soloSampleRows = [];
  }
  const soloRateEval = evaluateSoloRateSamples(soloSampleRows, { windowDays: SOLO_RATE_WINDOW_DAYS });

  const memberAudit = activeMembers.map((m) => {
    const st = memberStats.get(m.id) || { geminiUsd: 0, thirdPartyUsd: 0, totalUsd: 0, steps: 0, tokens: 0 };
    const lastSeen = Number(m.last_seen_at) || 0;
    const neverSynced = !lastSeen;
    const offlineMs = lastSeen ? Math.max(0, now - lastSeen) : null;
    const isOffline = neverSynced || offlineMs > offlineThresholdMs;
    const isRecentlyOnline = Boolean(lastSeen && offlineMs <= recentActiveMs);
    const isMismatch = Boolean(m.expected_email_hash && m.last_account_status === 'mismatch');
    const flags7d = flags7dByMember.get(m.id) || 0;
    const cycleUsd = roundUsd(st.geminiUsd + st.thirdPartyUsd);
    const dCorr = dropCorrByMember.get(m.id) || { hits: 0, total: 0, mismatch: 0, ghost: 0, offline: 0, reported: 0 };
    const dropCorrelationPct = dCorr.total > 0 ? Math.round((dCorr.hits / dCorr.total) * 100) : 0;
    const soloRate = soloRateEval.byMemberId.get(m.id) || null;

    let status = 'ok';
    let riskScore = flags7d * 30;
    let statusLabelZh = '正常上报';
    let statusLabelEn = 'Healthy';
    let reasonZh = cycleUsd > 0 ? `本轮已上报 $${cycleUsd.toFixed(2)}（${st.steps} 轮）` : '同步正常，本轮暂未产生用量';
    let reasonEn = cycleUsd > 0 ? `Reported $${cycleUsd.toFixed(2)} (${st.steps} steps)` : 'Synced, no usage yet';

    if (flags7d > 0) {
      status = 'alert';
      riskScore += 50;
      statusLabelZh = `近 7 天 ${flags7d} 条风险`;
      statusLabelEn = `${flags7d} alert(s) 7d`;
    }
    if (isMismatch) {
      const mismatchRisk = hasGapWarning || (dCorr.hits > 0 && dCorr.mismatch > 0);
      status = flags7d > 0 ? 'alert' : 'mismatch';
      if (mismatchRisk) riskScore += hasGapWarning ? 45 : 20;
      statusLabelZh = mismatchRisk ? '切号暂停 (mismatch)' : '切号免计';
      statusLabelEn = mismatchRisk ? 'Account mismatch' : 'Non-family (paused)';
      reasonZh = mismatchRisk
        ? '客户端当前处于非家庭号且同期存在未归因掉额，请核实对方实际登录账号'
        : '本机当前登录非家庭组账号，已自动暂停免计（共享池暂无未归因缺口）';
      reasonEn = mismatchRisk
        ? 'Sync paused on non-family account during an unattributed pool drop; verify active account'
        : 'Paused on non-family account (no unattributed pool gap)';
    } else if (neverSynced) {
      const isZeroShareWebOnly =
        memberPinnedQuotaPct(m, 'gemini') === 0 && memberPinnedQuotaPct(m, 'thirdParty') === 0;
      if (isZeroShareWebOnly) {
        status = flags7d > 0 ? 'alert' : 'ok';
        statusLabelZh = '0% · 未接入';
        statusLabelEn = '0% · Not connected';
        reasonZh = '已分配 0% 份额（未分配 Antigravity 额度），未接入同步端属正常状态';
        reasonEn = 'Assigned 0% Antigravity share; not connected to sync client (normal)';
      } else {
        status = flags7d > 0 ? 'alert' : 'offline';
        riskScore += hasAnyPoolDrop ? 35 : 15;
        statusLabelZh = '从未同步';
        statusLabelEn = 'Never synced';
        reasonZh = '已分配席位但尚未接入同步端，若在用家庭组额度将无法归因';
        reasonEn = 'Invited seat has never synced; usage from this member will be unattributed';
      }
    } else if (isOffline) {
      status = flags7d > 0 ? 'alert' : 'offline';
      riskScore += hasAnyPoolDrop ? 30 : 10;
      const hrs = Math.max(1, Math.floor(offlineMs / HOUR_MS));
      statusLabelZh = `离线 ${hrs}h`;
      statusLabelEn = `Offline ${hrs}h`;
      reasonZh = `已超过 ${hrs} 小时未上报，可能关闭了 hook 或换到未装同步端的设备`;
      reasonEn = `No sync for ${hrs}h; hook may be disabled or using an unenrolled device`;
    } else if (isRecentlyOnline && cycleUsd < 0.01 && hasGapWarning) {
      status = flags7d > 0 ? 'alert' : 'ghost';
      riskScore += 40;
      statusLabelZh = '在线但 0 上报';
      statusLabelEn = 'Online · $0 reported';
      reasonZh = '近期有心跳在线，但本轮周池缺口期间上报 $0，需重点核查';
      reasonEn = 'Active heartbeats online but $0 reported while shared pool has an unattributed gap';
    }

    // Boost suspect ranking when this member repeatedly coincides with unattributed quota drops.
    if (totalDropSnapshots >= 2 && dCorr.hits >= 2 && dropCorrelationPct >= 60) {
      riskScore += Math.round(dropCorrelationPct * 0.4);
      if (status === 'ok') {
        status = 'ghost';
        statusLabelZh = `掉额高重合 (${dCorr.hits}/${dCorr.total})`;
        statusLabelEn = `High drop overlap (${dCorr.hits}/${dCorr.total})`;
      }
      const corrNoteZh = `近 14 天 ${dCorr.total} 次未归因掉额中重合 ${dCorr.hits} 次（${dropCorrelationPct}%）`;
      const corrNoteEn = `Overlapped ${dCorr.hits}/${dCorr.total} (${dropCorrelationPct}%) unattributed drops in 14d`;
      reasonZh = reasonZh ? `${reasonZh}；${corrNoteZh}` : corrNoteZh;
      reasonEn = reasonEn ? `${reasonEn}; ${corrNoteEn}` : corrNoteEn;
    }

    // Boost suspect ranking when single-member window $/1% rate is systematically far below peer baseline (e.g. x0.6).
    if (soloRate?.flagged) {
      riskScore += soloRate.severity === 'high' ? 60 : 45;
      if (status === 'ok') {
        status = soloRate.severity === 'high' ? 'alert' : 'ghost';
        statusLabelZh = `换算偏低 (${soloRate.ratio.toFixed(2)}×)`;
        statusLabelEn = `Low solo rate (${soloRate.ratio.toFixed(2)}x)`;
      }
      const poolLblZh = soloRate.pool === 'gemini' ? 'Gemini 池' : 'Claude 池';
      const poolLblEn = soloRate.pool === 'gemini' ? 'Gemini pool' : 'Claude pool';
      const rateNoteZh = `${poolLblZh} ${soloRate.samples} 次单人掉额换算仅 $${soloRate.usdPerPct.toFixed(2)}/1%（基准 $${soloRate.peerUsdPerPct.toFixed(2)}/1%，${soloRate.ratio.toFixed(2)}×）`;
      const rateNoteEn = `${poolLblEn} ${soloRate.samples} solo drops at $${soloRate.usdPerPct.toFixed(2)}/1% vs peer $${soloRate.peerUsdPerPct.toFixed(2)}/1% (${soloRate.ratio.toFixed(2)}x)`;
      reasonZh = reasonZh ? `${reasonZh}；${rateNoteZh}` : rateNoteZh;
      reasonEn = reasonEn ? `${reasonEn}; ${rateNoteEn}` : rateNoteEn;
    }

    return {
      id: m.id,
      name: m.name,
      role: m.role === 'manager' ? 'manager' : 'member',
      status,
      statusLabelZh,
      statusLabelEn,
      reasonZh,
      reasonEn,
      riskScore,
      cycleUsd,
      cycleSteps: st.steps,
      lastSeenAt: lastSeen || null,
      clientVersion: m.last_client_version || '',
      deviceCount: Array.isArray(m.devices) ? m.devices.length : 0,
      integrityFlags7d: flags7d,
      dropHits: dCorr.hits,
      dropTotal: dCorr.total,
      dropCorrelationPct,
      dropBreakdown: {
        mismatch: dCorr.mismatch,
        ghost: dCorr.ghost,
        offline: dCorr.offline,
        reported: dCorr.reported,
      },
      soloRate: soloRate
        ? {
            pool: soloRate.pool,
            samples: soloRate.samples,
            dropPctTotal: soloRate.dropPctTotal,
            usdPerPct: soloRate.usdPerPct,
            tokensPerPct: soloRate.tokensPerPct,
            peerUsdPerPct: soloRate.peerUsdPerPct,
            ratio: soloRate.ratio,
            tokensRatio: soloRate.tokensRatio,
            flagged: soloRate.flagged,
            severity: soloRate.severity,
          }
        : null,
    };
  });

  memberAudit.sort((a, b) => b.riskScore - a.riskScore || b.dropCorrelationPct - a.dropCorrelationPct || a.cycleUsd - b.cycleUsd || a.name.localeCompare(b.name));

  return {
    hasGapWarning,
    suspectCount: memberAudit.filter((m) => m.riskScore > 0).length,
    pools,
    members: memberAudit,
    dropCorrelation: {
      windowDays: 14,
      totalSnapshots: totalDropSnapshots,
      recentSnapshots,
    },
    soloRateAudit: {
      windowDays: SOLO_RATE_WINDOW_DAYS,
      totalSamples: soloRateEval.totalSamples,
      flaggedCount: soloRateEval.flaggedCount,
      pools: soloRateEval.pools,
    },
  };
}


// Quota anomaly detection, session watermark auditing, solo-rate sampling,
// and deduped member/master threshold alerts.

import { quotaCheckpointColumn, usageAfterFloor, weeklyUsageFloor } from './quota-boundary.mjs';
import { normalizeModelName } from '../../core/src/protobuf.mjs';
import { quotaWindowProblem } from '../../core/src/quota-windows.mjs';
import { randomId } from './crypto.mjs';
import { runBatchedWrites } from './http-utils.mjs';
import {
  evaluateSoloRateSamples,
  SOLO_MAX_BASELINE_AGE_MS,
  SOLO_MAX_DROP_PCT,
  SOLO_MIN_DROP_PCT,
  SOLO_OTHER_MAX_STALE_MS,
  SOLO_OTHER_PRE_GRACE_MS,
  SOLO_OVERLAP_INVALIDATE_MS,
  SOLO_RATE_WINDOW_DAYS,
} from './solo-rate.mjs';
import {
  classifyQuotaPoolForModel,
  computeBucketQuotaWeightUsdServer,
  getPeriodWindow,
  memberPinnedQuotaPct,
  normalizeUnlimitedQuotaPools,
  resolveMinUnattributedAcuteUsd,
  resolveMinUnattributedCycleUsd,
  roundUsd,
} from './stats.mjs';
import { sendDedupedAlert } from './webhooks.mjs';

export function fmtShortCountdownZh(resetAt, now) {
  if (!resetAt || resetAt <= now) return '';
  const mins = Math.max(1, Math.round((resetAt - now) / 60_000));
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return h > 0 ? (m > 0 ? `约 ${h}h ${m}m 后重置` : `约 ${h}h 后重置`) : `约 ${m}m 后重置`;
}

export function fmtBoardHourZh(hourMs, timezoneOffsetMin = 480) {
  const local = new Date(Number(hourMs) + (Number(timezoneOffsetMin) || 0) * 60_000);
  const mo = local.getUTCMonth() + 1;
  const d = local.getUTCDate();
  const h = String(local.getUTCHours()).padStart(2, '0');
  return `${mo}/${d} ${h}:00`;
}

const MAX_SESSION_WATERMARKS_STORED = 96;
const MAX_SESSION_WATERMARKS_INCOMING = 64;

export function evaluateSessionWatermarks({ prevJson, incomingSessions, now }) {
  const DAY_MS = 24 * 3_600_000;
  let prevMap = {};
  if (prevJson && typeof prevJson === 'string') {
    try {
      const parsed = JSON.parse(prevJson);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) prevMap = parsed;
    } catch {
      prevMap = {};
    }
  }
  if (!Array.isArray(incomingSessions)) {
    return { nextJson: prevJson || null, vanishedCount: 0, vanishedSteps: 0, shrunkenCount: 0, shrunkenSteps: 0 };
  }

  const incomingList = [];
  const incomingMap = new Map();
  for (const raw of incomingSessions) {
    if (incomingList.length >= MAX_SESSION_WATERMARKS_INCOMING) break;
    if (!raw || typeof raw !== 'object') continue;
    const id = String(raw.id || '').trim().toLowerCase();
    if (!/^[a-f0-9]{8,16}$/.test(id)) continue;
    if (incomingMap.has(id)) continue;
    const steps = Math.max(0, Math.min(500_000, Math.floor(Number(raw.steps) || 0)));
    const tokens = Math.max(0, Math.floor(Number(raw.tokens) || 0));
    const lastTsMs = Math.max(0, Math.floor(Number(raw.lastTsMs) || 0));
    const item = { id, steps, tokens, lastTsMs };
    incomingList.push(item);
    incomingMap.set(id, item);
  }

  const recentWindowStart = now - 25 * DAY_MS;
  const hitCap = incomingList.length >= MAX_SESSION_WATERMARKS_INCOMING;
  const minIncomingTs = hitCap
    ? incomingList.reduce((min, x) => (x.lastTsMs > 0 && x.lastTsMs < min ? x.lastTsMs : min), Infinity)
    : 0;

  let vanishedCount = 0;
  let vanishedSteps = 0;
  let latestVanishedAt = 0;
  let shrunkenCount = 0;
  let shrunkenSteps = 0;

  const nextMap = {};
  for (const [id, rawPrev] of Object.entries(prevMap)) {
    if (!/^[a-f0-9]{8,16}$/.test(id) || !rawPrev || typeof rawPrev !== 'object') continue;
    const prevS = Math.max(0, Math.floor(Number(rawPrev.s) || 0));
    const prevT = Math.max(0, Math.floor(Number(rawPrev.t) || 0));
    const prevTs = Math.max(0, Math.floor(Number(rawPrev.ts) || 0));
    const alreadyFlagged = Boolean(rawPrev.f);
    const cur = incomingMap.get(id);

    if (cur) {
      if (!alreadyFlagged && prevS >= 8 && cur.steps <= prevS - 5 && cur.steps < prevS * 0.75) {
        shrunkenCount += 1;
        shrunkenSteps += prevS - cur.steps;
        nextMap[id] = { s: Math.max(prevS, cur.steps), t: Math.max(prevT, cur.tokens), ts: Math.max(prevTs, cur.lastTsMs), f: 1 };
      } else {
        nextMap[id] = {
          s: Math.max(prevS, cur.steps),
          t: Math.max(prevT, cur.tokens),
          ts: Math.max(prevTs, cur.lastTsMs),
          ...(alreadyFlagged && cur.steps < prevS ? { f: 1 } : {}),
        };
      }
    } else {
      const withinSafeWindow = prevTs >= recentWindowStart && (!hitCap || prevTs > minIncomingTs);
      if (!alreadyFlagged && withinSafeWindow && prevS >= 8) {
        vanishedCount += 1;
        vanishedSteps += prevS;
        latestVanishedAt = Math.max(latestVanishedAt, prevTs);
        nextMap[id] = { s: prevS, t: prevT, ts: prevTs, f: 1 };
      } else if (prevTs >= now - 35 * DAY_MS) {
        nextMap[id] = { s: prevS, t: prevT, ts: prevTs, ...(alreadyFlagged ? { f: 1 } : {}) };
      }
    }
  }

  for (const cur of incomingList) {
    if (!nextMap[cur.id]) {
      nextMap[cur.id] = { s: cur.steps, t: cur.tokens, ts: cur.lastTsMs };
    }
  }

  // Keep map compact (at most 96 most recent sessions) so D1 storage stays under ~4 KB per device.
  const entries = Object.entries(nextMap)
    .sort((a, b) => (b[1].ts || 0) - (a[1].ts || 0) || (b[1].s || 0) - (a[1].s || 0))
    .slice(0, MAX_SESSION_WATERMARKS_STORED);
  const pruned = Object.fromEntries(entries);
  return {
    nextJson: JSON.stringify(pruned),
    vanishedCount,
    vanishedSteps,
    latestVanishedAt,
    shrunkenCount,
    shrunkenSteps,
  };
}

export function compareSemverStr(a, b) {
  const re = /^v?(\d+)\.(\d+)\.(\d+)/i;
  const ma = String(a || '').trim().match(re);
  const mb = String(b || '').trim().match(re);
  if (!ma || !mb) return 0;
  for (let i = 1; i <= 3; i++) {
    const da = Number(ma[i]);
    const db = Number(mb[i]);
    if (da !== db) return da < db ? -1 : 1;
  }
  return 0;
}

export async function maybeAlertLowMasterQuota({ db, masterQuota, settings, now, fetchFn }) {
  if (!masterQuota?.configured || !settings?.webhookUrl) return;
  const tierTag = masterQuota.planTier && !masterQuota.planTierReference ? ` (${masterQuota.planTier})` : '';
  const usable = (id, pct) => quotaWindowProblem(masterQuota, id) ? null : pct ?? null;
  const g5h = usable('gemini-5h', masterQuota.gemini?.fiveHourPct);
  const gWk = usable('gemini-weekly', masterQuota.gemini?.weeklyPct);
  const tp5h = usable('3p-5h', masterQuota.thirdParty?.fiveHourPct);
  const tpWk = usable('3p-weekly', masterQuota.thirdParty?.weeklyPct);

  if (gWk !== null && gWk <= 15) {
    const winKey = masterQuota.gemini.weeklyResetAt || Math.floor(now / (24 * 3_600_000));
    await sendDedupedAlert({
      db,
      alertKey: `master:quota:gemini-weekly:${winKey}`,
      kind: 'master.quota.low',
      title: `[${settings.boardTitle}] 主号 Gemini 周订阅额度偏低`,
      message: `主号${tierTag} Gemini 周额度仅剩 ${gWk}%（5h 剩余 ${g5h ?? '—'}%）。请注意合理安排高频 Agent 任务。`,
      settings,
      payload: { scope: 'master', pool: 'gemini-weekly', remainingPct: gWk },
      now,
      fetchFn,
    });
  }
  if (tpWk !== null && tpWk <= 15) {
    const winKey = masterQuota.thirdParty.weeklyResetAt || Math.floor(now / (24 * 3_600_000));
    await sendDedupedAlert({
      db,
      alertKey: `master:quota:3p-weekly:${winKey}`,
      kind: 'master.quota.low',
      title: `[${settings.boardTitle}] 主号 Claude 周订阅额度偏低`,
      message: `主号${tierTag} Claude 周额度仅剩 ${tpWk}%（5h 剩余 ${tp5h ?? '—'}%）。`,
      settings,
      payload: { scope: 'master', pool: '3p-weekly', remainingPct: tpWk },
      now,
      fetchFn,
    });
  }
  if (g5h !== null && g5h <= 0.5 && (gWk === null || gWk > 0.5)) {
    const winKey = masterQuota.gemini.fiveHourResetAt || Math.floor(now / (5 * 3_600_000));
    const cd = fmtShortCountdownZh(masterQuota.gemini.fiveHourResetAt, now);
    await sendDedupedAlert({
      db,
      alertKey: `master:quota:gemini-5h:${winKey}`,
      kind: 'master.quota.limited',
      title: `[${settings.boardTitle}] 主号 Gemini 5h 额度已触发限速`,
      message: `主号${tierTag} Gemini 5h 额度已耗尽（${g5h}%），周额度剩余 ${gWk ?? '—'}%${cd ? `，${cd}` : ''}。`,
      settings,
      payload: { scope: 'master', pool: 'gemini-5h', remainingPct: g5h, weeklyRemainingPct: gWk },
      now,
      fetchFn,
    });
  }
  if (tp5h !== null && tp5h <= 0.5 && (tpWk === null || tpWk > 0.5)) {
    const winKey = masterQuota.thirdParty.fiveHourResetAt || Math.floor(now / (5 * 3_600_000));
    const cd = fmtShortCountdownZh(masterQuota.thirdParty.fiveHourResetAt, now);
    await sendDedupedAlert({
      db,
      alertKey: `master:quota:3p-5h:${winKey}`,
      kind: 'master.quota.limited',
      title: `[${settings.boardTitle}] 主号 Claude 5h 额度已触发限速`,
      message: `主号${tierTag} Claude 5h 额度已耗尽（${tp5h}%），周额度剩余 ${tpWk ?? '—'}%${cd ? `，${cd}` : ''}。`,
      settings,
      payload: { scope: 'master', pool: '3p-5h', remainingPct: tp5h, weeklyRemainingPct: tpWk },
      now,
      fetchFn,
    });
  }
}

// Only emit a family reconciliation alert when a quota drop has zero matching
// reported usage; ordinary coverage lag is handled gently while keeping estimates visible.
export async function reportQuotaChange({
  db,
  board,
  prevMasterQuota,
  settings,
  now,
  fetchFn,
  preloadedMembers = null,
  preloadedBuckets = null,
  preloadedBucketsRange = null,
}) {
  const unattributed = (board.summary.quotaWindows || []).filter(
    (w) => !w.unlimited && w.status === 'pending' && !quotaWindowProblem(board.masterSubscriptionQuota, w.pool) &&
      (w.reason === 'no-matching-usage' || (w.pool.endsWith('weekly') && !w.tokens && !w.steps)),
  );
  const alertedPools = new Set();
  for (const w of unattributed) {
    const poolKey = w.pool.startsWith('gemini') ? 'gemini' : 'thirdParty';
    const previous = prevMasterQuota?.[poolKey];
    if (!(w.dropPct > 0) || previous?.[w.pool.endsWith('weekly') ? 'weeklyPct' : 'fiveHourPct'] !== w.previousPct) continue;
    if (w.pool.endsWith('weekly')) alertedPools.add(poolKey);
    const label = (poolKey === 'gemini' ? 'Gemini' : 'Claude') + (w.pool.endsWith('weekly') ? ' 周额度' : ' 5 小时额度');
    const reason = w.reason === 'coverage' ? `${w.coveredMembers}/${w.memberCount} 名成员的设备已同步至此次额度观测时间` : '该时段尚无同模型池的用量记录';
    const summary = `家庭待核对 · ${label}从 ${w.previousPct}% 降至 ${w.remainingPct}%（减少 ${w.dropPct} 个百分点）。${reason}。`;
    const device = `pool:${w.pool}`;
    const id = `pending:${w.pool}:${w.observedAt}`;
    await db.run(`INSERT OR IGNORE INTO integrity_events (id, member_id, member_name, device_id, kind, severity, summary, detected_at)
                  VALUES (?, '__family__', '共享订阅池', ?, 'quota.unattributed', 'info', ?, ?)`, [id, device, summary, now]);
    // Persist verified zero-usage weekly drops so computeSubscriptionQuotaAllocation can isolate
    // unattributed consumption instead of dumping it onto honest reporting members (#29).
    if (w.pool.endsWith('weekly') && w.reason === 'no-matching-usage') {
      try {
        const winStart = Number(w.previousAt) || Number(w.evidenceStart) || Number(w.cycleStartMs) || Math.max(0, w.observedAt - 3_600_000);
        const snapId = `unattr:${poolKey}:${winStart}:${w.observedAt}`;
        const memberStates = (board.members || []).map((m) => ({
          id: m.id,
          name: m.name,
          state: m.accountStatus === 'mismatch' ? 'mismatch' : m.online ? 'ghost' : 'offline',
          usd: 0,
        }));
        await db.run(
          `INSERT OR IGNORE INTO quota_drop_snapshots (id, pool, mode, drop_pct, remaining_pct, reported_usd, member_states_json, detected_at)
           VALUES (?, ?, 'unattributed', ?, ?, 0, ?, ?)`,
          [snapId, poolKey, Math.round(Number(w.dropPct) * 10) / 10, Math.round(Number(w.remainingPct) * 10) / 10, JSON.stringify(memberStates), w.observedAt],
        );
      } catch {
        // Ignore if quota_drop_snapshots is unavailable on a pre-0012 DB.
      }
    }
    await sendDedupedAlert({ db, alertKey: `quota:pending:${w.pool}:${w.resetAt || w.observedAt}:${Math.floor(w.remainingPct / 10)}`,
      kind: 'quota.unattributed', title: `[${settings.boardTitle}] 家庭额度待核对`, message: summary, settings,
      payload: { pool: w.pool, previousPct: w.previousPct, remainingPct: w.remainingPct, dropPct: w.dropPct }, now, fetchFn });
  }
  const cycleFloorByPool = {
    gemini: Number(board?.summary?.subscriptionPools?.gemini?.cycleFloorAt) || 0,
    thirdParty: Number(board?.summary?.subscriptionPools?.thirdParty?.cycleFloorAt) || 0,
  };
  const extraFlagged = await maybeDetectUnattributedQuotaDrop({
    db,
    prevMasterQuota,
    nextMasterQuota: board.masterSubscriptionQuota,
    settings,
    now,
    fetchFn,
    skipPools: alertedPools,
    cycleFloorByPool,
    preloadedMembers,
    preloadedBuckets,
    preloadedBucketsRange,
  });
  await maybeRecordSoloQuotaSamples({
    db,
    nextMasterQuota: board.masterSubscriptionQuota,
    settings,
    now,
    fetchFn,
    cycleFloorByPool,
    preloadedMembers,
    preloadedBuckets,
    preloadedBucketsRange,
  });
  const flaggedPools = new Set(alertedPools);
  if (extraFlagged) {
    for (const pk of extraFlagged) flaggedPools.add(pk);
  }
  return flaggedPools;
}

function fmtCompactTokens(n) {
  const v = Number(n) || 0;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${Math.round(v / 1_000)}K`;
  return String(Math.round(v));
}

export async function invalidateOverlappingSoloSamples(db, { memberId, prevLastSeenAt, pools, now }) {
  if (!memberId || !Array.isArray(pools) || !pools.length) return;
  const cutoff = now - SOLO_OVERLAP_INVALIDATE_MS;
  const prevSeen = Number(prevLastSeenAt) || 0;
  try {
    const stmts = pools.map((poolKey) => ({
      sql: 'DELETE FROM quota_solo_samples WHERE pool = ? AND member_id != ? AND detected_at >= ? AND window_end_at > ?',
      params: [poolKey, memberId, cutoff, prevSeen],
    }));
    await runBatchedWrites(db, stmts);
  } catch {
    // Ignore when migration 0013 has not yet been applied.
  }
}

export async function maybeRecordSoloQuotaSamples({
  db,
  nextMasterQuota,
  settings,
  now,
  fetchFn,
  cycleFloorByPool = null,
  preloadedMembers = null,
  preloadedBuckets = null,
  preloadedBucketsRange = null,
}) {
  if (!nextMasterQuota?.configured) return;
  if (nextMasterQuota.source === 'manual') return;

  const HOUR_MS = 3_600_000;
  const DAY_MS = 24 * HOUR_MS;

  let baselineRows = [];
  try {
    baselineRows = (await db.all('SELECT pool, remaining_pct, reset_at, observed_at, member_totals_json FROM quota_solo_baselines')) || [];
  } catch {
    // Migration 0013 not applied yet on an older database.
    return;
  }
  const baselineMap = new Map(baselineRows.map((r) => [r.pool, r]));

  const activeMembers = Array.isArray(preloadedMembers)
    ? preloadedMembers
    : (await db.all(
        'SELECT id, name, role, quota_pct, quota_pct_gemini, quota_pct_3p, last_seen_at, expected_email_hash, last_account_status FROM members WHERE active = 1',
      )) || [];
  const activeIdSet = new Set(activeMembers.map((m) => m.id));

  const pools = [
    { key: 'gemini', winKey: 'gemini-weekly', labelZh: 'Gemini 周池', next: nextMasterQuota.gemini },
    { key: 'thirdParty', winKey: '3p-weekly', labelZh: 'Claude 周池', next: nextMasterQuota.thirdParty },
  ];
  const baselineWriteStmts = [];

  for (const p of pools) {
    if (quotaWindowProblem(nextMasterQuota, p.winKey) || nextMasterQuota.windowSource?.[p.winKey] === 'manual') continue;
    const nextPctRaw = p.next?.weeklyPct;
    if (nextPctRaw === null || nextPctRaw === undefined) continue;
    const nextPct = Number(nextPctRaw);
    if (!Number.isFinite(nextPct)) continue;
    const nextResetAt = p.next?.weeklyResetAt ? Number(p.next.weeklyResetAt) : null;
    const nextObs = Number(nextMasterQuota.windowObservedAt?.[p.winKey] || nextMasterQuota.observedAt || nextMasterQuota.updatedAt || now);
    const isFullResetless = !nextResetAt && nextPct >= 100;
    const obsTs = nextObs > 0 ? Math.min(nextObs, now) : 0;
    const rawExpiredReset = Number(nextMasterQuota.windowExpiredResetAt?.[p.winKey]) || 0;
    const expiredResetAt = rawExpiredReset > 0 && rawExpiredReset <= now ? rawExpiredReset : 0;
    const idleSinceMs = isFullResetless ? Math.max(expiredResetAt, obsTs) : 0;
    const rollingStartMs = Math.floor((now - 7 * DAY_MS) / HOUR_MS) * HOUR_MS;
    const idleFloorMs = idleSinceMs > 0 ? Math.floor(idleSinceMs / HOUR_MS) * HOUR_MS : rollingStartMs;
    const baseCycleStartMs = Math.floor(((nextResetAt || nextObs) - 7 * DAY_MS) / HOUR_MS) * HOUR_MS;
    const rawPoolFloor = Number(cycleFloorByPool?.[p.key]) || 0;
    const poolFloorAt = isFullResetless ? 0 :
      weeklyUsageFloor(nextResetAt, rawPoolFloor > baseCycleStartMs ? rawPoolFloor : 0, now);
    const poolFloorHourMs = poolFloorAt > 0 ? Math.floor(poolFloorAt / HOUR_MS) * HOUR_MS : 0;
    const cycleStartMs = isFullResetless
      ? Math.max(rollingStartMs, idleFloorMs)
      : poolFloorAt > 0
        ? Math.max(baseCycleStartMs, poolFloorHourMs)
        : baseCycleStartMs;

    const canReusePreloaded =
      Array.isArray(preloadedBuckets) &&
      preloadedBucketsRange &&
      cycleStartMs >= preloadedBucketsRange.startMs &&
      now + HOUR_MS <= preloadedBucketsRange.endMs;
    const cycleRows = canReusePreloaded
      ? preloadedBuckets.filter((r) => r.bucket_hour_ms >= cycleStartMs && r.bucket_hour_ms <= now + HOUR_MS)
      : (await db.all(
          `SELECT member_id, bucket_hour_ms, model, input_tokens, output_tokens, cache_read_tokens, steps, est_usd, updated_at, ${quotaCheckpointColumn} FROM usage_buckets WHERE bucket_hour_ms >= ? AND bucket_hour_ms <= ?`,
          [cycleStartMs, now + HOUR_MS],
        )) || [];
    const curTotals = {};
    for (const row of cycleRows) {
      if (!activeIdSet.has(row.member_id)) continue;
      const r = usageAfterFloor(row, poolFloorAt);
      if (!r) continue;
      if (r.updated_at != null && Number.isFinite(Number(r.updated_at))) {
        const rUpd = Number(r.updated_at);
        if (isFullResetless && r.bucket_hour_ms === idleFloorMs) {
          if ((expiredResetAt > 0 && rUpd <= expiredResetAt) || (obsTs > expiredResetAt && rUpd < obsTs)) continue;
        }
      }
      if (classifyQuotaPoolForModel(normalizeModelName(r.model)) !== p.key) continue;
      const usd = computeBucketQuotaWeightUsdServer(r, settings);
      const tok =
        Math.max(0, Number(r.input_tokens) || 0) +
        Math.max(0, Number(r.output_tokens) || 0) +
        Math.max(0, Number(r.cache_read_tokens) || 0);
      const st = Math.max(0, Number(r.steps) || 0);
      if (!curTotals[r.member_id]) curTotals[r.member_id] = { usd: 0, tokens: 0, steps: 0 };
      curTotals[r.member_id].usd = roundUsd(curTotals[r.member_id].usd + usd);
      curTotals[r.member_id].tokens += tok;
      curTotals[r.member_id].steps += st;
    }

    const baselineObs = isFullResetless ? Math.max(nextObs, expiredResetAt) : nextObs;
    const queueBaselineSave = () => {
      baselineWriteStmts.push({
        sql: `INSERT INTO quota_solo_baselines (pool, remaining_pct, reset_at, observed_at, member_totals_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(pool) DO UPDATE SET
           remaining_pct = excluded.remaining_pct,
           reset_at = excluded.reset_at,
           observed_at = excluded.observed_at,
           member_totals_json = excluded.member_totals_json,
           updated_at = excluded.updated_at`,
        params: [p.key, nextPct, nextResetAt, baselineObs, JSON.stringify(curTotals), now],
      });
    };

    const base = baselineMap.get(p.key);
    if (!base) {
      queueBaselineSave();
      continue;
    }

    const basePct = Number(base.remaining_pct);
    const baseReset = base.reset_at ? Number(base.reset_at) : null;
    const baseObs = Number(base.observed_at) || 0;
    const sameCycle =
      (baseReset && nextResetAt && Math.abs(baseReset - nextResetAt) <= 15 * 60_000) ||
      (basePct >= 99.5 && !baseReset && nextResetAt && nextResetAt > now) ||
      (!baseReset && !nextResetAt && baselineObs >= baseObs && baselineObs - baseObs < 7 * DAY_MS);

    if (!sameCycle || nextPct > basePct + 0.5) {
      queueBaselineSave();
      continue;
    }

    const dropPct = Math.round((basePct - nextPct) * 10) / 10;
    if (dropPct <= 0) continue;

    let prevTotals = {};
    try {
      prevTotals = JSON.parse(base.member_totals_json || '{}') || {};
    } catch {
      prevTotals = {};
    }

    const deltas = activeMembers.map((m) => {
      const cur = curTotals[m.id] || { usd: 0, tokens: 0, steps: 0 };
      const prev = prevTotals[m.id] || { usd: 0, tokens: 0, steps: 0 };
      return {
        member: m,
        deltaUsd: roundUsd(Math.max(0, (Number(cur.usd) || 0) - (Number(prev.usd) || 0))),
        deltaTokens: Math.max(0, (Number(cur.tokens) || 0) - (Number(prev.tokens) || 0)),
        deltaSteps: Math.max(0, (Number(cur.steps) || 0) - (Number(prev.steps) || 0)),
      };
    });
    const activeReporters = deltas.filter((d) => d.deltaUsd >= 0.05 || d.deltaTokens >= 1000);

    if (dropPct < SOLO_MIN_DROP_PCT) {
      // Allow small 1%–2% single-member drops to accumulate until >=3%; reset immediately if mixed or stale.
      if (activeReporters.length >= 2 || nextObs - baseObs > SOLO_MAX_BASELINE_AGE_MS) {
        queueBaselineSave();
      }
      continue;
    }

    // Meaningful drop (>= 3%): qualify as a clean solo window if strictly 1 member reported new usage
    // and every other active member with a share in this pool (or synced device) was online & not mismatch during the window.
    if (dropPct <= SOLO_MAX_DROP_PCT && nextObs > baseObs && activeMembers.length >= 2 && activeReporters.length === 1) {
      const solo = activeReporters[0];
      const others = activeMembers.filter((m) => {
        if (m.id === solo.member.id) return false;
        // Skip never-synced 0%-share web-only members so they cannot block solo-rate sampling indefinitely.
        if (memberPinnedQuotaPct(m, p.key) === 0 && !m.last_seen_at) return false;
        return true;
      });
      const allOthersIdle = others.length > 0 && others.every((o) => {
        const isMismatch = Boolean(o.expected_email_hash && o.last_account_status === 'mismatch');
        if (isMismatch) return false;
        const seen = Number(o.last_seen_at) || 0;
        if (!seen) return false;
        return seen >= baseObs - SOLO_OTHER_PRE_GRACE_MS && nextObs - seen <= SOLO_OTHER_MAX_STALE_MS;
      });

      if (allOthersIdle && solo.deltaUsd >= 0.05) {
        const usdPerPct = Math.round((solo.deltaUsd / dropPct) * 1000) / 1000;
        const tokensPerPct = Math.round(solo.deltaTokens / dropPct);
        await runBatchedWrites(db, [
          {
            sql: `INSERT INTO quota_solo_samples
              (id, pool, member_id, member_name, drop_pct, delta_usd, delta_tokens, usd_per_pct, tokens_per_pct, window_start_at, window_end_at, detected_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            params: [
              randomId('solo'),
              p.key,
              solo.member.id,
              solo.member.name,
              dropPct,
              solo.deltaUsd,
              solo.deltaTokens,
              usdPerPct,
              tokensPerPct,
              baseObs,
              nextObs,
              now,
            ],
          },
          {
            sql: 'DELETE FROM quota_solo_samples WHERE detected_at < ?',
            params: [now - SOLO_RATE_WINDOW_DAYS * DAY_MS],
          },
        ]);

        // Evaluate solo-rate peer baseline immediately and emit deduped alert when member is flagged
        const poolSamples =
          (await db.all(
            'SELECT pool, member_id, member_name, drop_pct, delta_usd, delta_tokens, usd_per_pct, tokens_per_pct, detected_at FROM quota_solo_samples WHERE pool = ? AND detected_at >= ? ORDER BY detected_at DESC LIMIT 200',
            [p.key, now - SOLO_RATE_WINDOW_DAYS * DAY_MS],
          )) || [];
        const evalRes = evaluateSoloRateSamples(poolSamples, { windowDays: SOLO_RATE_WINDOW_DAYS });
        const rec = evalRes.byPoolMember.get(`${p.key}|${solo.member.id}`);
        if (rec?.flagged) {
          const recentEv = await db.get(
            `SELECT id FROM integrity_events WHERE member_id = ? AND device_id = ? AND kind = 'rate.underreport' AND detected_at >= ? LIMIT 1`,
            [solo.member.id, `pool:${p.key}`, now - DAY_MS],
          );
          const pctOfPeer = Math.round(rec.ratio * 100);
          const summary = `${solo.member.name} 在 ${p.labelZh} 近 ${SOLO_RATE_WINDOW_DAYS} 天的 ${rec.samples} 次单人活跃掉额（累计 -${rec.dropPctTotal}%）中，中位换算仅 $${rec.usdPerPct.toFixed(2)}/1%（约 ${fmtCompactTokens(rec.tokensPerPct)} tok/1%），仅为同组其他成员基准（$${rec.peerUsdPerPct.toFixed(2)}/1%）的 ${pctOfPeer}%（${rec.ratio.toFixed(2)}×），疑似存在按比例缩水上报。`;
          if (!recentEv) {
            await db.run(
              'INSERT INTO integrity_events (id, member_id, member_name, device_id, kind, severity, summary, detected_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
              [
                randomId('int'),
                solo.member.id,
                solo.member.name,
                `pool:${p.key}`,
                'rate.underreport',
                rec.severity || 'warn',
                summary.slice(0, 400),
                now,
              ],
            );
          }
          await sendDedupedAlert({
            db,
            alertKey: `integrity:solo-rate:${solo.member.id}:${p.key}:${Math.floor(now / DAY_MS)}`,
            kind: 'integrity.rate_underreport',
            title: `[${settings.boardTitle}] 检测到单人掉额换算率显著偏低`,
            message: summary,
            settings,
            payload: {
              pool: p.key,
              memberId: solo.member.id,
              memberName: solo.member.name,
              samples: rec.samples,
              usdPerPct: rec.usdPerPct,
              peerUsdPerPct: rec.peerUsdPerPct,
              ratio: rec.ratio,
              tokensRatio: rec.tokensRatio,
            },
            now,
            fetchFn,
          });
        }
      }
    }

    queueBaselineSave();
  }

  if (baselineWriteStmts.length > 0) {
    await runBatchedWrites(db, baselineWriteStmts);
  }
}

export async function maybeDetectUnattributedQuotaDrop({
  db,
  prevMasterQuota,
  nextMasterQuota,
  settings,
  now,
  fetchFn,
  skipPools = null,
  cycleFloorByPool = null,
  preloadedMembers = null,
  preloadedBuckets = null,
  preloadedBucketsRange = null,
}) {
  if (!nextMasterQuota?.configured) return;
  if (nextMasterQuota.source === 'manual') return;
  const prevObs = Number(prevMasterQuota?.observedAt || prevMasterQuota?.updatedAt || 0);
  const prevUpd = Number(prevMasterQuota?.updatedAt || prevMasterQuota?.observedAt || 0);
  const nextObs = Number(nextMasterQuota.observedAt || nextMasterQuota.updatedAt || 0);
  const unlimitedPools = new Set(normalizeUnlimitedQuotaPools(settings?.unlimitedQuotaPools));

  const pools = [
    { key: 'gemini', labelZh: 'Gemini 周额度', prev: prevMasterQuota?.gemini, next: nextMasterQuota.gemini },
    { key: 'thirdParty', labelZh: 'Claude 周额度', prev: prevMasterQuota?.thirdParty, next: nextMasterQuota.thirdParty },
  ];

  const activeMembers = Array.isArray(preloadedMembers)
    ? preloadedMembers
    : (await db.all(
        'SELECT id, name, role, last_seen_at, expected_email_hash, last_account_status FROM members WHERE active = 1',
      )) || [];
  const activeIdSet = new Set(activeMembers.map((m) => m.id));
  const DAY_MS = 24 * 3_600_000;

  const recordSuspectAttribution = async ({
    poolKey,
    poolLabelZh,
    windowStart,
    reportedByMember,
    otherPoolReportedByMember = null,
    summaryMode,
    dropDesc,
  }) => {
    const reportedEntries = [];
    const offlineSuspects = [];
    const mismatchSuspects = [];
    const ghostOnlineSuspects = [];

    for (const m of activeMembers) {
      const repUsd = roundUsd(reportedByMember.get(m.id) || 0);
      if (repUsd >= 0.05) {
        reportedEntries.push({ member: m, usd: repUsd });
        continue;
      }
      const lastSeen = Number(m.last_seen_at) || 0;
      const isMismatch = Boolean(m.expected_email_hash && m.last_account_status === 'mismatch');
      if (isMismatch) {
        mismatchSuspects.push(m);
      } else if (!lastSeen || lastSeen < windowStart) {
        offlineSuspects.push(m);
      } else {
        ghostOnlineSuspects.push(m);
      }
    }

    const suspectParts = [];
    if (mismatchSuspects.length) suspectParts.push(`切号暂停(mismatch)：${mismatchSuspects.map((m) => m.name).join(', ')}`);
    if (ghostOnlineSuspects.length) suspectParts.push(`在线但0上报：${ghostOnlineSuspects.map((m) => m.name).join(', ')}`);
    if (offlineSuspects.length) suspectParts.push(`期间未同步：${offlineSuspects.map((m) => m.name).join(', ')}`);
    if (reportedEntries.length) {
      suspectParts.push(`已上报：${reportedEntries.map((r) => `${r.member.name}($${r.usd.toFixed(2)})`).join(', ')}`);
    }
    const suspectNote = suspectParts.length ? `（${suspectParts.join('；')}）` : '（全员均无新增用量上报）';

    // Narrow down high-confidence individual suspects to flag directly on their member row.
    // On cycle-level gradual drain checks, do not directly flag a verified online member as
    // `ghost.online` merely because they only used the other model pool (e.g. active Gemini user
    // with $0 Claude spend, #56).
    const nonReportingAll = [...mismatchSuspects, ...ghostOnlineSuspects, ...offlineSuspects];
    const directSuspects = [];
    if (nonReportingAll.length === 1) {
      const sole = nonReportingAll[0];
      const otherPoolUsd = otherPoolReportedByMember ? roundUsd(otherPoolReportedByMember.get(sole.id) || 0) : 0;
      const activeInOtherPoolOnly =
        summaryMode === 'cycle' &&
        ghostOnlineSuspects.length === 1 &&
        mismatchSuspects.length === 0 &&
        offlineSuspects.length === 0 &&
        otherPoolUsd >= 1.0;
      if (!activeInOtherPoolOnly) {
        directSuspects.push({
          member: sole,
          reason: mismatchSuspects.length
            ? '期间处于非家庭号(mismatch)暂停状态'
            : ghostOnlineSuspects.length
              ? '期间在线有心跳但上报 $0'
              : '期间未同步任何数据',
        });
      }
    } else {
      // Flag members actively syncing while claiming `mismatch` during the drop window
      for (const m of mismatchSuspects) {
        if (Number(m.last_seen_at || 0) >= windowStart) {
          directSuspects.push({ member: m, reason: '在共享额度下降期间活跃在线且处于切号暂停(mismatch)状态' });
        }
      }
    }

    for (const ds of directSuspects.slice(0, 2)) {
      const recentMemberEv = await db.get(
        `SELECT id FROM integrity_events WHERE member_id = ? AND kind = 'ghost.online' AND detected_at >= ? LIMIT 1`,
        [ds.member.id, now - 6 * 3_600_000],
      );
      if (!recentMemberEv) {
        const mSummary = `${ds.member.name} ${ds.reason}，同期共享${poolLabelZh}${dropDesc}且全组上报不足以覆盖。请确认该成员是否关闭了同步、切换了账号或使用了未安装 agy-family 的设备。`;
        await db.run(
          'INSERT INTO integrity_events (id, member_id, member_name, device_id, kind, severity, summary, detected_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          [randomId('int'), ds.member.id, ds.member.name, `pool:${poolKey}`, 'ghost.online', 'warn', mSummary.slice(0, 400), now],
        );
      }
    }

    const memberStates = [
      ...mismatchSuspects.map((m) => ({ id: m.id, name: m.name, state: 'mismatch', usd: 0 })),
      ...ghostOnlineSuspects.map((m) => ({ id: m.id, name: m.name, state: 'ghost', usd: 0 })),
      ...offlineSuspects.map((m) => ({ id: m.id, name: m.name, state: 'offline', usd: 0 })),
      ...reportedEntries.map((r) => ({ id: r.member.id, name: r.member.name, state: 'reported', usd: r.usd })),
    ];

    return {
      suspectNote,
      offlineNames: offlineSuspects.map((m) => m.name),
      mismatchNames: mismatchSuspects.map((m) => m.name),
      ghostOnlineNames: ghostOnlineSuspects.map((m) => m.name),
      reportedNames: reportedEntries.map((r) => r.member.name),
      memberStates,
      summaryMode,
    };
  };

  const recordDropSnapshot = async ({ id = null, poolKey, mode, dropPct, remainingPct, reportedUsd, memberStates, detectedAt = now }) => {
    try {
      const snapAt = Number(detectedAt) > 0 ? Number(detectedAt) : now;
      const dedupMs = mode === 'cycle' ? 6 * 3_600_000 : 30 * 60_000;
      const recentSnap = await db.get(
        'SELECT id FROM quota_drop_snapshots WHERE pool = ? AND mode = ? AND detected_at >= ? LIMIT 1',
        [poolKey, mode, Math.min(now, snapAt) - dedupMs],
      );
      if (recentSnap) return;
      await runBatchedWrites(db, [
        {
          sql: 'INSERT OR IGNORE INTO quota_drop_snapshots (id, pool, mode, drop_pct, remaining_pct, reported_usd, member_states_json, detected_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          params: [
            id || randomId('drop'),
            poolKey,
            mode,
            Math.round(Number(dropPct || 0) * 10) / 10,
            Math.round(Number(remainingPct || 0) * 10) / 10,
            roundUsd(reportedUsd || 0),
            JSON.stringify(memberStates || []),
            snapAt,
          ],
        },
        {
          sql: 'DELETE FROM quota_drop_snapshots WHERE detected_at < ?',
          params: [now - 90 * DAY_MS],
        },
      ]);
    } catch {
      // Ignore if migration 0012 has not yet been applied on an older DB.
    }
  };

  const flaggedPools = new Set();
  for (const p of pools) {
    if (unlimitedPools.has(p.key)) continue;
    if (skipPools && skipPools.has(p.key)) continue;
    const nextPctRaw = p.next?.weeklyPct;
    if (nextPctRaw === null || nextPctRaw === undefined) continue;
    const nextPct = Number(nextPctRaw);
    const nextResetAt = p.next?.weeklyResetAt ? Number(p.next.weeklyResetAt) : null;
    const prevPctRaw = p.prev?.weeklyPct;
    const prevResetAt = p.prev?.weeklyResetAt ? Number(p.prev.weeklyResetAt) : null;
    const poolWinKey = p.key === 'gemini' ? 'gemini-weekly' : '3p-weekly';
    if (quotaWindowProblem(nextMasterQuota, poolWinKey) || nextMasterQuota.windowSource?.[poolWinKey] === 'manual') continue;
    const prevPoolObs = Number(prevMasterQuota?.windowObservedAt?.[poolWinKey] || prevObs);
    const nextPoolObs = Number(nextMasterQuota?.windowObservedAt?.[poolWinKey] || nextObs);
    const poolFloorAt = weeklyUsageFloor(nextResetAt, cycleFloorByPool?.[p.key], now);

    let alertedPoolThisCall = false;

    // Check A: Acute pool-specific drop between consecutive snapshots (>= 8% drop with zero pool usage,
    // or >= 10% Ultra / >= 15% drop with severe under-reporting even if another member synced a tiny amount).
    if (
      prevMasterQuota?.configured &&
      prevPoolObs &&
      nextPoolObs > prevPoolObs &&
      prevPctRaw !== null &&
      prevPctRaw !== undefined
    ) {
      const prevPct = Number(prevPctRaw);
      const dropPct = Math.round((prevPct - nextPct) * 10) / 10;
      const sameCycle =
        (prevResetAt && nextResetAt && Math.abs(prevResetAt - nextResetAt) <= 15 * 60_000) ||
        (prevPct >= 99.5 && !prevResetAt && nextResetAt && nextResetAt > now);

      if (dropPct >= 8 && sameCycle) {
        const windowStart = Math.min(prevPoolObs, prevUpd || prevPoolObs);
        const canReuseAcute =
          Array.isArray(preloadedBuckets) &&
          preloadedBucketsRange &&
          windowStart - 2 * 3_600_000 >= preloadedBucketsRange.startMs;
        const recentRows = canReuseAcute
          ? preloadedBuckets.filter(
              (r) =>
                Number(r.updated_at) > windowStart &&
                Number(r.updated_at) !== (prevUpd || prevObs) &&
                Number(r.bucket_hour_ms) >= windowStart - 2 * 3_600_000,
            )
          : (await db.all(
              `SELECT member_id, bucket_hour_ms, model, input_tokens, output_tokens, cache_read_tokens, est_usd, updated_at, ${quotaCheckpointColumn} FROM usage_buckets WHERE updated_at > ? AND updated_at != ? AND bucket_hour_ms >= ?`,
              [windowStart, prevUpd || prevObs, windowStart - 2 * 3_600_000],
            )) || [];
        const reportedByMember = new Map();
        let poolWindowUsd = 0;
        for (const row of recentRows) {
          if (!activeIdSet.has(row.member_id)) continue;
          if (classifyQuotaPoolForModel(normalizeModelName(row.model)) !== p.key) continue;
          const r = usageAfterFloor(row, poolFloorAt);
          if (!r) continue;
          const usd = computeBucketQuotaWeightUsdServer(r, settings);
          poolWindowUsd += usd;
          reportedByMember.set(r.member_id, (reportedByMember.get(r.member_id) || 0) + usd);
        }
        poolWindowUsd = roundUsd(poolWindowUsd);
        const minExplainUsd = resolveMinUnattributedAcuteUsd(nextMasterQuota?.planTier, p.key, dropPct);

        if (poolWindowUsd < minExplainUsd) {
          alertedPoolThisCall = true;
          flaggedPools.add(p.key);
          const resetKey = nextResetAt || prevResetAt || Math.floor(now / DAY_MS);
          const attr = await recordSuspectAttribution({
            poolKey: p.key,
            poolLabelZh: p.labelZh,
            windowStart,
            reportedByMember,
            summaryMode: 'acute',
            dropDesc: `从 ${prevPct}% 骤降至 ${nextPct}%（-${dropPct}%）`,
          });
          await recordDropSnapshot({
            id: `acute:${p.key}:${windowStart}:${nextPoolObs}`,
            poolKey: p.key,
            mode: 'acute',
            dropPct,
            remainingPct: nextPct,
            reportedUsd: poolWindowUsd,
            memberStates: attr.memberStates,
            detectedAt: nextPoolObs,
          });
          const poolDeviceId = `pool:${p.key}`;
          const recentEv = await db.get(
            `SELECT id FROM integrity_events WHERE member_id = '__family__' AND device_id = ? AND kind = 'quota.unattributed' AND detected_at >= ? LIMIT 1`,
            [poolDeviceId, now - 60 * 60_000],
          );
          const repDesc =
            poolWindowUsd > 0
              ? `但同期该模型池全组仅上报 $${poolWindowUsd.toFixed(2)}`
              : '但同期未收到该模型池的新增用量记录';
          const summary = `共享${p.labelZh}从 ${prevPct}% 骤降至 ${nextPct}%（减少了 ${dropPct}%），${repDesc}${attr.suspectNote}。可能原因：有成员未开同步、切错账号或在未装同步端的设备上消耗了额度。`;
          if (!recentEv) {
            await db.run(
              'INSERT INTO integrity_events (id, member_id, member_name, device_id, kind, severity, summary, detected_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
              [randomId('int'), '__family__', '共享订阅池', poolDeviceId, 'quota.unattributed', dropPct >= 20 ? 'high' : 'warn', summary.slice(0, 400), now],
            );
          }
          const bucketBand = Math.floor(nextPct / 10);
          await sendDedupedAlert({
            db,
            alertKey: `quota:unattributed:${p.key}:${resetKey}:${bucketBand}`,
            kind: 'quota.unattributed',
            title: `[${settings.boardTitle}] 检测到未归因订阅额度消耗`,
            message: summary,
            settings,
            payload: {
              pool: p.key,
              prevPct,
              nextPct,
              dropPct,
              poolWindowUsd,
              offlineMembers: attr.offlineNames,
              mismatchMembers: attr.mismatchNames,
              ghostOnlineMembers: attr.ghostOnlineNames,
            },
            now,
            fetchFn,
          });
        }
      }
    }

    // Check B: Cycle-level gradual drain ("温水煮青蛙" — catches repeated 2%~5% unattributed consumption)
    const sameCycleForGradual =
      prevMasterQuota?.configured &&
      prevPctRaw !== null &&
      prevPctRaw !== undefined &&
      Number(prevPctRaw) > nextPct &&
      ((prevResetAt && nextResetAt && Math.abs(prevResetAt - nextResetAt) <= 15 * 60_000) ||
        (Number(prevPctRaw) >= 99.5 && !prevResetAt && nextResetAt && nextResetAt > now));
    if (!alertedPoolThisCall && sameCycleForGradual && nextResetAt && nextResetAt > now) {
      const consumedPct = Math.round(Math.max(0, 100 - nextPct) * 10) / 10;
      if (consumedPct >= 20) {
        const HOUR_MS = 3_600_000;
        const baseCycleStartMs = Math.floor((nextResetAt - 7 * DAY_MS) / HOUR_MS) * HOUR_MS;
        const poolFloorHourMs = poolFloorAt > 0 ? Math.floor(poolFloorAt / HOUR_MS) * HOUR_MS : 0;
        const cycleStartMs = poolFloorAt > 0 ? Math.max(baseCycleStartMs, poolFloorHourMs) : baseCycleStartMs;
        const canReuseCycle =
          Array.isArray(preloadedBuckets) &&
          preloadedBucketsRange &&
          cycleStartMs >= preloadedBucketsRange.startMs &&
          now + HOUR_MS <= preloadedBucketsRange.endMs;
        const cycleRows = canReuseCycle
          ? preloadedBuckets.filter((r) => r.bucket_hour_ms >= cycleStartMs && r.bucket_hour_ms <= now + HOUR_MS)
          : (await db.all(
              `SELECT member_id, bucket_hour_ms, model, input_tokens, output_tokens, cache_read_tokens, est_usd, updated_at, ${quotaCheckpointColumn} FROM usage_buckets WHERE bucket_hour_ms >= ? AND bucket_hour_ms <= ?`,
              [cycleStartMs, now + HOUR_MS],
            )) || [];
        const reportedByMember = new Map();
        const otherPoolReportedByMember = new Map();
        let cyclePoolUsd = 0;
        for (const row of cycleRows) {
          if (!activeIdSet.has(row.member_id)) continue;
          const bucketPool = classifyQuotaPoolForModel(normalizeModelName(row.model));
          const r = usageAfterFloor(row, poolFloorAt);
          if (!r) continue;
          const usd = computeBucketQuotaWeightUsdServer(r, settings);
          if (bucketPool === p.key) {
            cyclePoolUsd += usd;
            reportedByMember.set(r.member_id, (reportedByMember.get(r.member_id) || 0) + usd);
          } else if (bucketPool === 'gemini' || bucketPool === 'thirdParty') {
            otherPoolReportedByMember.set(r.member_id, (otherPoolReportedByMember.get(r.member_id) || 0) + usd);
          }
        }
        cyclePoolUsd = roundUsd(cyclePoolUsd);
        const minCycleUsd = resolveMinUnattributedCycleUsd(nextMasterQuota?.planTier, p.key, consumedPct);

        if (cyclePoolUsd < minCycleUsd) {
          flaggedPools.add(p.key);
          const poolDeviceId = `pool:${p.key}:cycle`;
          const recentEv = await db.get(
            `SELECT id FROM integrity_events WHERE member_id = '__family__' AND device_id = ? AND kind = 'quota.unattributed' AND detected_at >= ? LIMIT 1`,
            [poolDeviceId, now - 6 * 3_600_000],
          );
          const attr = await recordSuspectAttribution({
            poolKey: p.key,
            poolLabelZh: p.labelZh,
            windowStart: Math.max(cycleStartMs, now - 12 * 3_600_000),
            reportedByMember,
            otherPoolReportedByMember,
            summaryMode: 'cycle',
            dropDesc: `本轮累计已消耗 ${consumedPct}%（仅剩 ${nextPct}%）`,
          });
          await recordDropSnapshot({
            poolKey: p.key,
            mode: 'cycle',
            dropPct: consumedPct,
            remainingPct: nextPct,
            reportedUsd: cyclePoolUsd,
            memberStates: attr.memberStates,
          });
          const summary = `本轮共享${p.labelZh}已累计消耗 ${consumedPct}%（剩余 ${nextPct}%），但本周期全组该模型池累计仅上报 $${cyclePoolUsd.toFixed(2)}${attr.suspectNote}。疑似存在持续未上报或缩水上报的消耗。`;
          if (!recentEv) {
            await db.run(
              'INSERT INTO integrity_events (id, member_id, member_name, device_id, kind, severity, summary, detected_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
              [randomId('int'), '__family__', '共享订阅池', poolDeviceId, 'quota.unattributed', consumedPct >= 40 ? 'high' : 'warn', summary.slice(0, 400), now],
            );
          }
          const band = Math.floor(consumedPct / 20);
          await sendDedupedAlert({
            db,
            alertKey: `quota:unattributed-cycle:${p.key}:${nextResetAt}:${band}`,
            kind: 'quota.unattributed',
            title: `[${settings.boardTitle}] 本轮共享额度存在持续未归因缺口`,
            message: summary,
            settings,
            payload: {
              pool: p.key,
              consumedPct,
              remainingPct: nextPct,
              cyclePoolUsd,
              offlineMembers: attr.offlineNames,
              mismatchMembers: attr.mismatchNames,
              ghostOnlineMembers: attr.ghostOnlineNames,
            },
            now,
            fetchFn,
          });
        }
      }
    }
  }
  return flaggedPools;
}

export async function maybeAlertQuotaOutliers({ db, outliers, triggeringMember, settings, now, fetchFn }) {
  if (!Array.isArray(outliers) || outliers.length === 0 || !triggeringMember) return;
  const mine = outliers.filter((o) => o && o.memberId === triggeringMember.id);
  if (mine.length === 0) return;

  const poolNames = {
    'gemini-5h': 'Gemini 5h 额度',
    'gemini-weekly': 'Gemini 周额度',
    '3p-5h': 'Claude 5h 额度',
    '3p-weekly': 'Claude 周额度',
  };
  const first = mine[0];
  const poolLabel = poolNames[first.poolKey] || first.poolKey || '订阅额度';
  const refLabel = first.referenceSource === 'master' ? '主号同期核验值' : '多位成员同期共识值';
  const summary = `${triggeringMember.name} 上报的${poolLabel}余量（${first.claimedPct}%）与${refLabel}（${first.referencePct}%）严重冲突，疑似本地伪造或篡改额度快照，系统已拒绝采信该异常值。`;

  const recentEv = await db.get(
    `SELECT id FROM integrity_events WHERE member_id = ? AND kind = 'quota.outlier' AND detected_at >= ? LIMIT 1`,
    [triggeringMember.id, now - 6 * 3_600_000],
  );
  if (!recentEv) {
    await db.run(
      'INSERT INTO integrity_events (id, member_id, member_name, device_id, kind, severity, summary, detected_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [randomId('int'), triggeringMember.id, triggeringMember.name, `pool:${first.poolKey}`, 'quota.outlier', 'high', summary.slice(0, 400), now],
    );
  }
  const dayKey = getPeriodWindow('today', { now, timezoneOffsetMin: settings.timezoneOffsetMin }).dateKey;
  await sendDedupedAlert({
    db,
    alertKey: `integrity:quota-outlier:${triggeringMember.id}:${first.poolKey}:${dayKey}`,
    kind: 'integrity.quota_outlier',
    title: `[${settings.boardTitle}] 拦截到异常订阅额度上报`,
    message: summary,
    settings,
    payload: { memberId: triggeringMember.id, memberName: triggeringMember.name, outlier: first },
    now,
    fetchFn,
  });
}

export async function maybeAlertMemberQuotaThresholds({
  db,
  todayBoard,
  targetMembers,
  settings,
  dateKey,
  weekKey,
  now,
  fetchFn,
}) {
  const isSubQuotaMode = todayBoard.summary.quotaMode === 'subscription';
  const requireFullSync = isSubQuotaMode && settings.overQuotaAction === 'auto-lock' && settings.autoLockRequireFullSync === true;
  const alerts = [];
  for (const tm of targetMembers || []) {
    if (!tm) continue;
    // In subscription mode with per-pool snapshots, evaluate Gemini and Claude independently so
    // coverage lag or a deferred provisional overage on one pool never swallows a confirmed lock
    // or over/warn alert on the other pool, and messages never mix stats across pools.
    if (isSubQuotaMode && tm.subscriptionUsage && (tm.subscriptionUsage.gemini?.available || tm.subscriptionUsage.thirdParty?.available)) {
      const lockLockedPools = Array.isArray(tm.lock?.lockedPools) && tm.lock.lockedPools.length ? tm.lock.lockedPools : null;
      const isFullConfirmedAutoLock = Boolean(
        tm.lock?.locked && tm.lock.source === 'auto-quota' && !lockLockedPools && !tm.lock.provisional,
      );
      for (const pool of [tm.subscriptionUsage.gemini, tm.subscriptionUsage.thirdParty]) {
        if (!pool?.available || pool.unlimited) continue;
        if (pool.status !== 'over' && pool.status !== 'warn') continue;
        const poolIsOver = pool.status === 'over';
        const isPoolAutoLocked = Boolean(
          poolIsOver &&
            tm.lock?.locked &&
            tm.lock.source === 'auto-quota' &&
            (!lockLockedPools || lockLockedPools.includes(pool.poolKey)),
        );
        if (pool.provisional) {
          if (requireFullSync) {
            if (!poolIsOver || !(tm.lock?.deferred || tm.lock?.source === 'auto-quota')) continue;
            // A confirmed full lock (e.g. 0% share) leaves no usable pool to defer.
            if (isFullConfirmedAutoLock) continue;
            alerts.push({
              ...tm,
              quotaStatus: pool.status,
              alertPool: pool.poolKey,
              ...(pool.quotaPct !== undefined ? { quotaPct: pool.quotaPct } : {}),
              poolUsedPct: pool.memberPoolPct,
              quotaUsedPct: pool.quotaUsedPct,
              quotaProvisional: true,
              alertDeferred: true,
              alertPoolAutoLocked: false,
            });
          } else if (isPoolAutoLocked) {
            alerts.push({
              ...tm,
              quotaStatus: pool.status,
              alertPool: pool.poolKey,
              ...(pool.quotaPct !== undefined ? { quotaPct: pool.quotaPct } : {}),
              poolUsedPct: pool.memberPoolPct,
              quotaUsedPct: pool.quotaUsedPct,
              quotaProvisional: true,
              alertDeferred: false,
              alertPoolAutoLocked: true,
            });
          }
          continue;
        }
        alerts.push({
          ...tm,
          quotaStatus: pool.status,
          alertPool: pool.poolKey,
          ...(pool.quotaPct !== undefined ? { quotaPct: pool.quotaPct } : {}),
          poolUsedPct: pool.memberPoolPct,
          quotaUsedPct: pool.quotaUsedPct,
          quotaProvisional: false,
          alertDeferred: false,
          alertPoolAutoLocked: isPoolAutoLocked,
        });
      }
      continue;
    }

    if (tm.quotaStatus !== 'over' && tm.quotaStatus !== 'warn') continue;
    const isOver = tm.quotaStatus === 'over';
    const isAutoQuotaLock = Boolean(isOver && tm.lock?.locked && tm.lock.source === 'auto-quota');
    // Hold back subscription over-quota/warn push alerts until active members' devices catch up,
    // unless auto-lock actually activated (manager should be notified).
    if (isSubQuotaMode && tm.quotaProvisional && !isAutoQuotaLock) continue;
    if (!(isSubQuotaMode || Number(settings.poolTotalCredits) > 0 || !tm.isAutoQuota)) continue;
    alerts.push(tm);
  }

  for (const tm of alerts) {
    const pool = tm.alertPool ? tm.subscriptionUsage[tm.alertPool] : null;
    const isOver = tm.quotaStatus === 'over';
    const deferred = Boolean(tm.alertDeferred);
    const isZeroQuota = Number(tm.quotaPct) === 0;
    let modeLabel = isZeroQuota
      ? `未分配 Antigravity 份额（0%），但今日已产生组内占比 ${tm.sharePct}%`
      : `组内实际占比 ${tm.sharePct}%（分配份额 ${tm.quotaPct}%，相对进度 ${tm.quotaUsedPct}%）`;
    let alertKey = `quota:today:${tm.id}:${dateKey}:${tm.quotaStatus}`;
    let alertPrefix = '今日';
    const overDiff = Math.round(Math.max(0, Number(tm.poolUsedPct || 0) - Number(tm.quotaPct || 0)) * 10) / 10;
    const overMult = Number(tm.quotaPct) > 0 ? Math.round((Number(tm.poolUsedPct || 0) / Number(tm.quotaPct)) * 10) / 10 : 0;
    const poolProgressNote = isZeroQuota
      ? `未分配 Antigravity 份额（0%），但本轮已消耗总池 ${tm.poolUsedPct}%`
      : overDiff > 0
        ? `已消耗总池 ${tm.poolUsedPct}% / 限额 ${tm.quotaPct}%（超额 +${overDiff}%，${overMult >= 1.5 ? `达限额 ${overMult} 倍` : `达个人限额 ${tm.quotaUsedPct}%`}）`
        : `已消耗总池 ${tm.poolUsedPct}% / 限额 ${tm.quotaPct}%（达个人限额 ${tm.quotaUsedPct}%）`;
    if (todayBoard.summary.quotaMode === 'pool') {
      modeLabel = poolProgressNote;
    } else if (isSubQuotaMode) {
      const limPool = pool?.poolKey || tm.limitingQuotaPool || 'gemini';
      const poolLabel = limPool === 'thirdParty' ? 'Claude 周额度' : 'Gemini 周额度';
      const poolResetAt = pool?.resetAt || todayBoard.summary.subscriptionPools?.[limPool]?.resetAt || weekKey;
      alertKey = `quota:sub:${limPool}:${tm.id}:${poolResetAt}:${tm.quotaStatus}`;
      alertPrefix = `本轮${poolLabel}`;
      modeLabel = poolProgressNote;
      if (deferred) {
        alertKey += ':provisional';
        const pending = pool.pendingMembers?.join('、') || '其他成员';
        const reason = pool.pendingReason === 'low-report-rate'
          ? '该池上报费率低于参考下限，尚未确认漏报，暂缓自动锁定'
          : pool.unattributedSuspected
            ? '因该池存在未归因消耗，暂缓自动锁定（建议核查未接入同步端的设备）'
            : `该池暂缓自动锁定，待 ${pending} 同步核实`;
        modeLabel = `暂估超额（占总池 ${tm.poolUsedPct}% / 份额 ${tm.quotaPct}%），${reason}`;
      }
    }
    const lockedPools = Array.isArray(tm.lock?.lockedPools) && tm.lock.lockedPools.length === 1 ? tm.lock.lockedPools[0] : null;
    const alertLockActive = pool
      ? Boolean(tm.alertPoolAutoLocked)
      : Boolean(!deferred && isOver && tm.lock?.locked && tm.lock.source === 'auto-quota');
    const provPendingList = Array.isArray(pool?.pendingMembers) && pool.pendingMembers.length
      ? pool.pendingMembers.filter(Boolean).slice(0, 3)
      : Array.isArray(tm.lock?.pendingMembers)
        ? tm.lock.pendingMembers.filter(Boolean).slice(0, 3)
        : [];
    const provRecheckNote = (pool ? Boolean(pool.provisional) : Boolean(tm.lock?.provisional))
      ? (provPendingList.length
          ? `；当前按大量已上报消耗触发，待 ${provPendingList.join('、')} 同步后自动复核`
          : '；当前按大量已上报消耗触发，待其他成员同步后自动复核')
      : '';
    const autoLockedSuffix = alertLockActive
      ? lockedPools === 'thirdParty'
        ? `（已自动在客户端暂停该成员的 Claude 模型，切回 Gemini 仍可继续使用，额度重置后自动恢复${provRecheckNote}）`
        : lockedPools === 'gemini'
          ? `（已自动在客户端暂停该成员的 Gemini 模型，切回 Claude 仍可继续使用，额度重置后自动恢复${provRecheckNote}）`
          : `（已自动在客户端锁定该成员，额度重置后自动恢复${provRecheckNote}）`
      : '';
    await sendDedupedAlert({
      db,
      alertKey,
      kind: isSubQuotaMode
        ? `quota.subscription.${deferred ? 'provisional' : tm.quotaStatus}`
        : `quota.today.${tm.quotaStatus}`,
      title: `[${settings.boardTitle}] 家庭成员配额比例${deferred ? '暂估超额' : isOver ? '超出' : '预警'}`,
      message: `${tm.name} ${alertPrefix}${modeLabel}${autoLockedSuffix}`,
      settings,
      payload: { memberName: tm.name, quotaMode: todayBoard.summary.quotaMode, ...tm },
      now,
      fetchFn,
    });
  }
}

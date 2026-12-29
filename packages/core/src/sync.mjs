// Privacy-safe sync payload builder, delta-bucket differ, and HTTP client.

import { manualRecoveryGuide } from './version-recovery.mjs';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { aggregateHourlyBuckets, DEFAULT_LOOKBACK_DAYS, MAX_BUCKET_AGE_MS, MAX_BUCKETS_PER_SYNC, toHourBucketMs } from './buckets.mjs';
import {
  applyAccountAttributionFilter,
  detectLocalActiveAccountHash,
  hostedAccountHistory,
  normalizeSha256Hex,
} from './account.mjs';
import { normalizeBaseUrl } from './invite.mjs';
import { extractLocalSubscriptionQuota, readMasterConfig } from './quota.mjs';
import { scanLocalUsage } from './scanner.mjs';
import { isHostedUsageSource, USAGE_SOURCES } from './usage-sources.mjs';
import { AGY_FAMILY_VERSION } from './version.mjs';

const DEFAULT_CLIENT_VERSION = AGY_FAMILY_VERSION;

export function deriveAnonymousDeviceId(seed) {
  const input = String(seed || '').trim() || randomBytes(16).toString('hex');
  return createHash('sha256').update(`agy-family-device:${input}`).digest('hex').slice(0, 16);
}

// Shared per-machine anonymous device ID (~/.config/agy-family/device-id) so repeated CLI
// invocations and Stop hooks on the same computer stay strictly idempotent.
export function getOrCreateSharedDeviceId({ home = homedir(), fallbackId = '', persist = true } = {}) {
  const filePath = join(home, '.config', 'agy-family', 'device-id');
  try {
    if (existsSync(filePath)) {
      const existing = readFileSync(filePath, 'utf8').trim();
      if (/^[a-zA-Z0-9_-]{8,32}$/.test(existing)) return existing;
    }
  } catch {
    // Fall through to generate a fresh anonymous device ID.
  }

  const nextId =
    typeof fallbackId === 'string' && /^[a-zA-Z0-9_-]{8,32}$/.test(fallbackId.trim())
      ? fallbackId.trim()
      : deriveAnonymousDeviceId();
  if (!persist) return nextId;
  try {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    try {
      chmodSync(dirname(filePath), 0o700);
    } catch {}
    writeFileSync(filePath, `${nextId}\n`, { encoding: 'utf8', mode: 0o600 });
    try {
      chmodSync(filePath, 0o600);
    } catch {
      // Ignore chmod errors on non-POSIX systems.
    }
  } catch {
    // Non-fatal if home directory is read-only.
  }
  return nextId;
}

export function bucketKey(bucket) {
  return `${bucket.hourMs}|${bucket.source}|${bucket.model}`;
}

export function bucketFingerprint(bucket) {
  return `${bucket.inputTokens}:${bucket.outputTokens}:${bucket.cacheReadTokens}:${bucket.thinkingTokens || 0}:${bucket.steps}:${bucket.estUsd}`;
}

export function diffSyncBuckets(buckets, syncedHashes = null, { fullSync = false } = {}) {
  const prev = syncedHashes && typeof syncedHashes === 'object' ? syncedHashes : {};
  const nextSyncedHashes = {};
  const changed = [];

  for (const b of buckets || []) {
    const key = bucketKey(b);
    const fp = bucketFingerprint(b);
    nextSyncedHashes[key] = fp;
    if (fullSync || prev[key] !== fp) {
      changed.push(b);
    }
  }

  return {
    buckets: changed,
    nextSyncedHashes,
    totalBuckets: (buckets || []).length,
    changedBuckets: changed.length,
  };
}

// Supply numeric counters only for fully attributable hours. A desktop hour
// may combine two independently filtered surfaces. Never expose local digests.
function describeNativeForks(scan, attr, raw, buckets, { sinceMs, now, memberUsageSinceMs }) {
  if (!scan.complete || attr.hasMismatchSource || attr.hasDeferredUnknown || !['verified', 'unbound'].includes(attr.accountStatus)) return;
  const report = { removedSteps: 0, removedTokens: 0, affected: 0 };
  const copies = scan.nativeCopies || [];
  if (!copies.length) return report;

  const counters = b => [b.inputTokens, b.outputTokens, b.cacheReadTokens, b.thinkingTokens, b.steps];
  const excess = new Map(aggregateHourlyBuckets(copies, { sinceMs, now }).map(b => [bucketKey(b), b]));
  const combined = new Map();
  for (const b of raw) {
    const key = bucketKey(b);
    if (!excess.has(key)) continue;
    const total = combined.get(key) || [0, 0, 0, 0, 0];
    counters(b).forEach((value, i) => { total[i] += value; });
    combined.set(key, total);
  }
  for (const b of buckets) {
    const key = bucketKey(b);
    const extra = excess.get(key);
    const total = combined.get(key);
    if (!extra || !total || counters(b).some((value, i) => value !== total[i])) continue;
    b.forkCopies = counters(extra);
    report.affected++;
    report.removedSteps += extra.steps;
    report.removedTokens += extra.inputTokens + extra.outputTokens + extra.cacheReadTokens;
  }
  if (!report.affected) return;
  // The odometer spans all history. Include older copies in its aggregate
  // only when no account exclusion or membership start limits this scan.
  if (!memberUsageSinceMs && !Object.keys(attr.nextLedger?.excluded || {}).length) {
    report.removedSteps = copies.length;
    report.removedTokens = copies.reduce((sum, e) => sum + e.input + e.output + e.cacheRead, 0);
  }
  return report;
}

export async function buildSyncPayload({
  deviceId,
  clientKind = 'cli',
  clientVersion = DEFAULT_CLIENT_VERSION,
  home,
  roots = null,
  sourceFilter = 'all',
  reader = null,
  fileCache = null,
  syncedHashes = null,
  expectedEmailHash = '',
  activeEmailHash = null,
  hintEmail = '',
  ideStateDbPath = '',
  sqlJsModule = null,
  accountLedger = null,
  recoverLegacyIde = false,
  trustHostedSources = false,
  trustVerifiedOrca = false,
  fullSync = false,
  resendNativeForks = false,
  lookbackDays = DEFAULT_LOOKBACK_DAYS,
  usageSince = null,
  stateDir = '',
  now,
  refreshPersonalQuota = true,
  forcePersonalQuota = false,
  personalQuotaFetch = null,
  personalQuotaTimeoutMs = undefined,
  readKeyring = undefined,
  freshSystemCredential = false,
  persistCache = true,
  multiGroup = undefined,
} = {}) {
  const hasExplicitNow = now !== undefined;
  const startNow = hasExplicitNow ? now : Date.now();
  let effectiveMultiGroup = Boolean(multiGroup);
  if (multiGroup === undefined && home) {
    try {
      const cfgPath = join(home, '.config', 'agy-family', 'client.json');
      if (existsSync(cfgPath)) {
        const rawCfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
        if (Array.isArray(rawCfg?.memberships) && rawCfg.memberships.length > 1) {
          effectiveMultiGroup = true;
        }
      }
    } catch {
      // Fall back to single-group attribution if client.json is unreadable.
    }
  }
  // Normal scans consume verified snapshots only. Legacy embedders can supply
  // their own transport explicitly; never initiate an OAuth exchange from a hook.
  if (refreshPersonalQuota !== false && typeof personalQuotaFetch === 'function') {
    try {
      const { syncPersonalAccountQuota } = await import('./cloud-quota.mjs');
      const mCfg = !expectedEmailHash ? readMasterConfig({ home }) : null;
      const quotaExpectedHash = normalizeSha256Hex(expectedEmailHash || mCfg?.emailHash || '');
      await syncPersonalAccountQuota({
        home,
        stateDir,
        expectedEmailHash: quotaExpectedHash,
        now: startNow,
        force: forcePersonalQuota === true,
        fetchFn: personalQuotaFetch || undefined,
        env: personalQuotaFetch ? {} : undefined,
        ...(personalQuotaTimeoutMs !== undefined ? { timeoutMs: personalQuotaTimeoutMs } : {}),
        ...(readKeyring !== undefined ? { readKeyring } : {}),
      });
    } catch {
      // Usage sync must still proceed when the personal quota read fails.
    }
  }
  const cleanExpected = normalizeSha256Hex(expectedEmailHash);
  const hostedHistory = hostedAccountHistory(accountLedger, cleanExpected, startNow);
  const scan = await scanLocalUsage({
    hostedHistory,
    home,
    roots,
    sourceFilter,
    reader,
    fileCache,
    expectedEmailHash: cleanExpected,
    trustHostedSources: Boolean(trustHostedSources),
    trustVerifiedOrca,
    forceRead: fullSync,
  });
  const sinceMs = startNow - Math.max(1, Number(lookbackDays) || DEFAULT_LOOKBACK_DAYS) * 24 * 60 * 60 * 1000;
  const memberUsageSinceMs =
    usageSince !== null && usageSince !== undefined && Number.isFinite(Number(usageSince)) && Number(usageSince) > 0
      ? toHourBucketMs(Number(usageSince))
      : null;
  const allBuckets = aggregateHourlyBuckets(scan.entries, { sinceMs, now: startNow, preserveSurface: true });

  const detected =
    activeEmailHash !== null && activeEmailHash !== undefined
      ? {
          emailHash: normalizeSha256Hex(activeEmailHash) || null,
          source: 'explicit',
          bySource: {
            desktop: normalizeSha256Hex(activeEmailHash) || null,
            desktopApp: normalizeSha256Hex(activeEmailHash) || null,
            ide: normalizeSha256Hex(activeEmailHash) || null,
            cli: normalizeSha256Hex(activeEmailHash) || null,
          },
        }
      : await detectLocalActiveAccountHash({
          home,
          clientKind,
          expectedEmailHash,
          hintEmail,
          ideStateDbPath,
          sqlJsModule,
          ...(hasExplicitNow ? { now } : {}),
          ...(readKeyring !== undefined ? { readSystemCredential: readKeyring } : {}),
          freshSystemCredential,
          persistCache,
        });
  const postScanNow = hasExplicitNow ? now : Math.max(startNow, Date.now());

  const verifiedHosted = Array.isArray(scan.verifiedHostedSources) ? scan.verifiedHostedSources : [];
  const primaryActiveHash =
    detected.emailHash || (cleanExpected && verifiedHosted.length > 0 ? cleanExpected : null);
  const primarySource = detected.emailHash
    ? detected.source || 'none'
    : cleanExpected && verifiedHosted.length > 0
      ? 'hosted-token'
      : detected.source || 'none';
  const activeBySource = { ...(detected.bySource || {}) };
  if (cleanExpected) {
    const cliFallback = detected.bySource?.cli || (detected.emailHash === cleanExpected ? cleanExpected : null);
    for (const src of USAGE_SOURCES) {
      if (!isHostedUsageSource(src)) continue;
      if (verifiedHosted.includes(src)) {
        activeBySource[src] = cleanExpected;
      } else if (trustHostedSources) {
        activeBySource[src] = cliFallback;
      }
    }
  }

  const attr = applyAccountAttributionFilter(allBuckets, {
    expectedEmailHash,
    activeEmailHash: primaryActiveHash || '',
    activeBySource,
    syncedHashes,
    ledger: accountLedger,
    multiGroup: effectiveMultiGroup,
    legacyIde: detected.legacyIde,
    recoverLegacyIdeSince: recoverLegacyIde && scan.complete && !scan.readFailed ? (memberUsageSinceMs || 0) : null,
    cliStatusAt: detected.cliStatusAt,
    entries: scan.entries,
    now: postScanNow,
  });

  if (attr.nextLedger && hostedHistory && Object.keys(hostedHistory.records).length) {
    attr.nextLedger.hosted = hostedHistory.records;
  }

  // Apply usageSince cutoff AFTER account attribution so account-ledger.json still tracks full
  // lookback raw totals; if an admin later moves usageSince earlier (or clears it to null),
  // intervening mismatch syncs will not mistakenly zero out newly exposed historical hours.
  const attributedBuckets =
    memberUsageSinceMs !== null
      ? attr.buckets.filter((b) => Number(b.hourMs) >= memberUsageSinceMs)
      : attr.buckets;

  const useDelta = !fullSync && syncedHashes && typeof syncedHashes === 'object';
  const nativeForks = describeNativeForks(scan, attr, allBuckets, attributedBuckets, { sinceMs, now: startNow, memberUsageSinceMs });
  let previous = useDelta ? syncedHashes : null;
  if (resendNativeForks && previous && nativeForks?.affected) {
    previous = { ...previous };
    for (const b of attributedBuckets) if (b.forkCopies) delete previous[bucketKey(b)];
  }
  const diff = diffSyncBuckets(attributedBuckets, previous, { fullSync: !useDelta });
  if (nativeForks) nativeForks.complete = diff.buckets.filter(b => b.forkCopies).length === nativeForks.affected;
  const nextSyncedHashes =
    (attr.hasMismatchSource || attr.hasDeferredUnknown) && syncedHashes && typeof syncedHashes === 'object'
      ? { ...syncedHashes, ...diff.nextSyncedHashes }
      : diff.nextSyncedHashes;

  // When bound mode excludes Orca (default, trustHostedSources off), drop prior Orca entries
  // so old mixed totals cannot carry into later mismatch and delta syncs.
  if (cleanExpected && !trustHostedSources && !(trustVerifiedOrca && verifiedHosted.includes('orca'))) {
    for (const map of [nextSyncedHashes, attr.nextLedger.lastRaw, attr.nextLedger.excluded, attr.nextLedger.unknown || {}]) {
      for (const key of Object.keys(map)) if (key.split('|', 2)[1] === 'orca') delete map[key];
    }
  }

  const diffHasVerifiedBuckets =
    diff.buckets.length > 0 &&
    Boolean(attr.verifiedBucketKeys && diff.buckets.some((b) => attr.verifiedBucketKeys.has(bucketKey(b))));
  const diffHasUnverifiedOnlyOnMismatch =
    diff.buckets.length > 0 &&
    !diffHasVerifiedBuckets &&
    cleanExpected &&
    attr.accountStatus === 'mismatch';
  const effectiveStatus =
    diffHasVerifiedBuckets && cleanExpected && attr.accountStatus === 'mismatch'
      ? 'verified'
      : diffHasUnverifiedOnlyOnMismatch
        ? 'unknown'
        : attr.accountStatus;
  // On account mismatch, send an opaque non-PII sentinel hash (derived only from the board's own expectedEmailHash)
  // so the server reliably marks `mismatch` (including older boards) without exposing the member's unrelated personal
  // account email hash to offline dictionary reversal.
  const mismatchSentinelHash = cleanExpected
    ? createHash('sha256').update(`agy-family-mismatch:${cleanExpected}`).digest('hex')
    : null;
  const effectiveReportedHash =
    diffHasVerifiedBuckets && cleanExpected && attr.accountStatus === 'mismatch'
      ? cleanExpected
      : effectiveStatus === 'mismatch'
        ? mismatchSentinelHash
        : effectiveStatus === 'unknown'
          ? null
          : primaryActiveHash || null;

  const rawPlat = typeof process !== 'undefined' ? process.platform : '';
  const platformLabel = rawPlat === 'darwin' ? 'macOS' : rawPlat === 'win32' ? 'Windows' : rawPlat === 'linux' ? 'Linux' : '';
  // An unbound seat may be on another board. Never attach the last active
  // account's quota or a machine-wide master binding to that seat.
  const subscriptionQuota = cleanExpected && extractLocalSubscriptionQuota({
    home,
    expectedEmailHash: cleanExpected,
    now: postScanNow,
  });

  const effectiveDeviceId = String(deviceId || deriveAnonymousDeviceId()).slice(0, 32);
  const canSendOdometer = Boolean(scan.complete && !(attr.pausedByMismatch && diff.buckets.length === 0));
  const sessionCutoffMs = postScanNow - 30 * 24 * 60 * 60 * 1000;
  // Anonymous per-conversation odometer: hashes `deviceId|source:filename` locally so zero filenames/paths leave the device.
  const sessionWatermarks = canSendOdometer && Array.isArray(scan.fileSummaries)
    ? scan.fileSummaries
        .filter((f) => (Number(f.steps) || 0) >= 2 && (!f.lastTsMs || f.lastTsMs >= sessionCutoffMs))
        .sort((a, b) => (Number(b.lastTsMs) || 0) - (Number(a.lastTsMs) || 0) || (Number(b.steps) || 0) - (Number(a.steps) || 0))
        .slice(0, 64)
        .map((f) => ({
          id: createHash('sha256')
            .update(`${effectiveDeviceId}|${f.session}`)
            .digest('hex')
            .slice(0, 12),
          steps: Math.max(0, Math.floor(Number(f.steps) || 0)),
          tokens: Math.max(0, Math.floor(Number(f.tokens) || 0)),
          lastTsMs: Math.max(0, Math.floor(Number(f.lastTsMs) || 0)),
        }))
    : null;

  const payload = {
    schemaVersion: 1,
    syncMode: useDelta ? 'delta' : 'full',
    deviceId: effectiveDeviceId,
    client: {
      kind: clientKind === 'extension' ? 'extension' : 'cli',
      version: String(clientVersion || DEFAULT_CLIENT_VERSION).slice(0, 24),
      ...(platformLabel ? { platform: platformLabel } : {}),
    },
    account: {
      emailHash: effectiveReportedHash,
      source: primarySource,
      status: effectiveStatus,
    },
    syncedAt: postScanNow,
    ...(scan.complete &&
    !attr.hasDeferredUnknown &&
    ['verified', 'unbound', 'mismatch'].includes(effectiveStatus) &&
    lookbackDays >= 7
      ? { usageThroughAt: postScanNow }
      : {}),
    lookbackDays: Math.max(1, Number(lookbackDays) || DEFAULT_LOOKBACK_DAYS),
    odometer: canSendOdometer ? scan.odometer || { dbFiles: 0, allTimeSteps: 0, allTimeTokens: 0 } : null,
    ...(nativeForks ? { nativeForks } : {}),
    ...(sessionWatermarks ? { sessionWatermarks } : {}),
    ...(subscriptionQuota ? { subscriptionQuota } : {}),
    buckets: diff.buckets,
  };

  return {
    payload,
    scan,
    nextSyncedHashes,
    attributedHashes: diff.nextSyncedHashes,
    nextAccountLedger: attr.nextLedger,
    verifiedBucketKeys: attr.verifiedBucketKeys,
    hasMismatchSource: Boolean(attr.hasMismatchSource),
    detectedAccount: detected,
    stats: {
      totalBuckets: diff.totalBuckets,
      changedBuckets: diff.changedBuckets,
      deltaSaved: Math.max(0, diff.totalBuckets - diff.changedBuckets),
      accountStatus: effectiveStatus,
      deferredUnknown: attr.hasDeferredUnknown,
      legacyIdePendingSteps: attr.legacyIdePendingSteps || 0,
      legacyIdeRecoveredSteps: attr.legacyIdeRecoveredSteps || 0,
      pausedByMismatch: attr.pausedByMismatch && diff.buckets.length === 0,
      skippedHostedDbs: Number(scan.skippedHostedDbs) || 0,
      skippedHostedSources: Array.isArray(scan.skippedHostedSources) ? scan.skippedHostedSources : [],
    },
  };
}

async function postSyncBatch(endpoint, token, payload, fetchFn, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${String(token || '').trim()}`,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    if (!res.ok) {
      const err = new Error(json?.error || `Sync failed (HTTP ${res.status}): ${text.slice(0, 200)}`);
      err.status = res.status;
      if (json && typeof json === 'object') {
        if (typeof json.code === 'string') err.code = json.code;
        if (typeof json.minClientVersion === 'string') err.minClientVersion = json.minClientVersion;
        if (typeof json.serverVersion === 'string') err.serverVersion = json.serverVersion;
      }
      if (res.status === 426 || err.code === 'CLIENT_VERSION_TOO_OLD') {
        err.message = manualRecoveryGuide(err.minClientVersion);
      }
      throw err;
    }
    if (json?.ok !== true || !Number.isInteger(json.acceptedBuckets) || json.acceptedBuckets < 0 || json.acceptedBuckets > payload.buckets.length) {
      throw new Error('Invalid sync acknowledgement from board.');
    }
    return json;
  } finally {
    clearTimeout(timer);
  }
}

export async function pushSyncPayload({ url, token, payload, fetchFn = globalThis.fetch, timeoutMs = 15_000, onBatchAccepted, assertCurrent } = {}) {
  const endpoint = `${normalizeBaseUrl(url)}/api/sync`;
  const { buckets = [], odometer, sessionWatermarks, subscriptionQuota, usageThroughAt, ...common } = payload;
  let acceptedBuckets = 0;
  let integrityBlocked = 0;
  let blockingIntegrityBlocked = 0;
  let masterQuotaUpdated = false;
  // Send at least one request for an empty heartbeat. Attach quota/odometer only
  // to the last batch so their alerts are evaluated after all usage has arrived.
  for (let offset = 0; ; offset += MAX_BUCKETS_PER_SYNC) {
    const batch = buckets.slice(offset, offset + MAX_BUCKETS_PER_SYNC);
    const last = offset + batch.length === buckets.length;
    assertCurrent?.();
    // A failed, partially accepted, or blocking-rollback earlier batch cannot be covered by the final one.
    const completeBatch = last && acceptedBuckets === offset && !blockingIntegrityBlocked;
    const covered = completeBatch && usageThroughAt;
    const body = { ...common, incompleteSync: Boolean(common.incompleteSync || !completeBatch), ...(last ? { odometer, ...(sessionWatermarks ? { sessionWatermarks } : {}), subscriptionQuota } : {}), ...(covered ? { usageThroughAt } : {}), buckets: batch };
    // Only the final batch advances the odometer. Earlier chunks may contain
    // a forked hour, so include the full scan counts for validation only.
    if (!last && !common.incompleteSync && odometer && common.nativeForks?.affected && batch.some(b => b.forkCopies)) {
      body.nativeForks = { ...common.nativeForks, scan: odometer };
    }
    const { acceptedBucketIndexes, integrityBlockedBucketIndexes, ...result } = await postSyncBatch(endpoint, token, body, fetchFn, timeoutMs);
    acceptedBuckets += result.acceptedBuckets;
    integrityBlocked += result.integrityBlocked || 0;
    blockingIntegrityBlocked += Number.isInteger(result.blockingIntegrityBlocked)
      ? result.blockingIntegrityBlocked
      : result.integrityBlocked || 0;
    masterQuotaUpdated ||= Boolean(result.masterQuotaUpdated);
    if (!result.pausedByAccountMismatch && onBatchAccepted) {
      // Older boards return just a count. On a mixed acknowledgement their
      // accepted subset is unknown, so keep that batch pending for the next scan.
      let confirmed = [];
      if (result.acceptedBuckets === batch.length) {
        confirmed = batch;
      } else if (Array.isArray(acceptedBucketIndexes)) {
        const indexes = new Set(acceptedBucketIndexes);
        if (indexes.size !== acceptedBucketIndexes.length || indexes.size !== result.acceptedBuckets ||
          acceptedBucketIndexes.some((i) => !Number.isInteger(i) || i < 0 || i >= batch.length)) {
          throw new Error('Invalid bucket indexes in sync acknowledgement.');
        }
        confirmed = acceptedBucketIndexes.map((i) => batch[i]);
      }
      // Only explicitly unaccepted buckets outside both clocks' retention window are terminal.
      // Count-only mixed ACKs from older boards remain ambiguous.
      let expired = [];
      if (Number.isSafeInteger(result.syncedAt) && result.acceptedBuckets < batch.length &&
          (!result.acceptedBuckets || Array.isArray(acceptedBucketIndexes))) {
        const cutoff = Math.min(Date.now(), result.syncedAt) - MAX_BUCKET_AGE_MS;
        const accepted = new Set(confirmed);
        expired = batch.filter(b => !accepted.has(b) && Number.isSafeInteger(b?.hourMs) && b.hourMs < cutoff);
      }
      // Note: When `result.integrityBlocked > 0` on an accepted batch, the server has already preserved its
      // higher MAX() total in storage. Keep confirming the bucket's current local fingerprint so a deleted or
      // compacted historical conversation never loops forever in `pending-buckets.json`; if local usage in that
      // hour later grows, `diffSyncBuckets` detects the new fingerprint and uploads it automatically.
      assertCurrent?.();
      await onBatchAccepted(confirmed, expired);
    }
    if (last || result.pausedByAccountMismatch) {
      return { ...result, acceptedBuckets, integrityBlocked, masterQuotaUpdated };
    }
  }
}

export async function fetchMemberIdentity({ url, token, deviceId, fetchFn = globalThis.fetch }) {
  if (!token) throw new Error('Invite token is required.');
  const response = await fetchFn(`${normalizeBaseUrl(url)}/api/auth/me`, {
    headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(10_000),
  });
  let identity;
  if (response.ok) {
    const me = await response.json();
    if (!me.authenticated || !me.memberId) throw new Error('Invalid or revoked member invite.');
    const hasUsageSince = Object.prototype.hasOwnProperty.call(me, 'usageSince');
    const rawUsageSince = me.usageSince;
    const usageSince = hasUsageSince
      ? (rawUsageSince !== null && rawUsageSince !== undefined && Number.isFinite(Number(rawUsageSince)) && Number(rawUsageSince) > 0
          ? Math.floor(Number(rawUsageSince))
          : null)
      : undefined;
    identity = {
      memberId: me.memberId,
      memberName: me.memberName,
      expectedEmailHash: me.expectedEmailHash,
      ...(hasUsageSince ? { usageSince } : {}),
    };
  } else if (response.status !== 404) {
    throw new Error(`Cannot verify this invite (HTTP ${response.status}).`);
  }
  if (identity?.expectedEmailHash === undefined) {
    // Older boards identify the member on /auth/me but return the current binding
    // only on /sync. Verify it with an empty heartbeat before scanning any usage.
    const heartbeat = await pushSyncPayload({ url, token, fetchFn, payload: { deviceId, client: { kind: 'cli', version: DEFAULT_CLIENT_VERSION }, incompleteSync: true, buckets: [] } });
    const member = heartbeat.member;
    if (!member?.id || (identity && member.id !== identity.memberId)) throw new Error('Cannot verify member identity.');
    const hasUsageSince = Object.prototype.hasOwnProperty.call(member, 'usageSince');
    const rawUsageSince = member.usageSince;
    const usageSince = hasUsageSince
      ? (rawUsageSince !== null && rawUsageSince !== undefined && Number.isFinite(Number(rawUsageSince)) && Number(rawUsageSince) > 0
          ? Math.floor(Number(rawUsageSince))
          : null)
      : identity?.usageSince;
    identity = {
      memberId: member.id,
      memberName: member.name || identity?.memberName,
      expectedEmailHash: member.expectedEmailHash,
      ...(usageSince !== undefined ? { usageSince } : {}),
    };
  }
  const expected = identity.expectedEmailHash;
  if (expected !== null && expected !== '' && !normalizeSha256Hex(expected)) throw new Error('Cannot verify the bound account.');
  return { ...identity, expectedEmailHash: normalizeSha256Hex(expected) };
}

export async function fetchMemberLockStatus({
  url,
  token = '',
  fetchFn = globalThis.fetch,
  timeoutMs = 1200,
} = {}) {
  if (!url || !token) return { ok: false, status: 0 };
  const base = normalizeBaseUrl(url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(`${base}/api/member/status`, {
      method: 'GET',
      redirect: 'error',
      headers: {
        Authorization: `Bearer ${String(token).trim()}`,
        Accept: 'application/json',
      },
      signal: controller.signal,
    });
    if (res.status === 404) return { ok: false, unsupported: true, status: 404 };
    if (!res.ok) return { ok: false, status: res.status };
    const data = await res.json();
    if (!data || data.ok !== true || !data.lock || typeof data.lock !== 'object') {
      return { ok: false, status: res.status };
    }
    return { ok: true, status: res.status, data };
  } catch {
    return { ok: false, status: 0, networkError: true };
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchBoardSummary({
  url,
  viewKey = '',
  token = '',
  adminKey = '',
  period = 'today',
  fetchFn = globalThis.fetch,
  timeoutMs = 10_000,
} = {}) {
  const base = normalizeBaseUrl(url);
  const qs = new URLSearchParams({ period });
  const headers = {};
  if (viewKey) headers['X-View-Key'] = String(viewKey).trim();
  if (token) headers.Authorization = `Bearer ${String(token).trim()}`;
  if (adminKey) headers['X-Admin-Key'] = String(adminKey).trim();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(`${base}/api/board?${qs.toString()}`, {
      method: 'GET',
      redirect: 'error',
      headers,
      signal: controller.signal,
    });
    const json = await res.json();
    if (!res.ok) throw new Error(json?.error || `Board fetch failed (HTTP ${res.status})`);
    return json;
  } finally {
    clearTimeout(timer);
  }
}

export async function requestWebLoginTicket({
  url,
  token = '',
  adminKey = '',
  readonly = false,
  ttlSec = 60,
  fetchFn = globalThis.fetch,
  timeoutMs = 10_000,
} = {}) {
  const base = normalizeBaseUrl(url);
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${String(token).trim()}`;
  if (adminKey) headers['X-Admin-Key'] = String(adminKey).trim();
  if (!headers.Authorization && !headers['X-Admin-Key']) {
    throw new Error('Not joined or linked to any family board. Run "agy-family join <invite>" or "agy-family host link".');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(`${base}/api/auth/ticket`, {
      method: 'POST',
      redirect: 'error',
      headers,
      body: JSON.stringify({ readonly: Boolean(readonly), ttlSec }),
      signal: controller.signal,
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    if (!res.ok) {
      throw new Error(json?.error || `Ticket request failed (HTTP ${res.status}): ${text.slice(0, 160)}`);
    }
    if (!json || typeof json !== 'object') {
      throw new Error('Invalid ticket response from board.');
    }
    const ticket = String(json.ticket || '').trim();
    if (!/^agt_[A-Za-z0-9_-]{16,128}$/.test(ticket)) {
      throw new Error('Board returned an invalid login ticket format.');
    }
    const baseParsed = new URL(base);
    if (json.enterUrl !== undefined && json.enterUrl !== null && String(json.enterUrl).trim() !== '') {
      let enterParsed;
      try {
        enterParsed = new URL(String(json.enterUrl));
      } catch {
        throw new Error('Board returned a malformed login URL.');
      }
      if (
        (enterParsed.protocol !== 'http:' && enterParsed.protocol !== 'https:') ||
        enterParsed.origin !== baseParsed.origin ||
        !enterParsed.pathname.endsWith('/auth/enter')
      ) {
        throw new Error('Board returned an untrusted login URL outside the configured board origin.');
      }
    }
    const safeEnterUrl = `${base}/auth/enter?t=${encodeURIComponent(ticket)}`;
    return {
      ...json,
      ticket,
      enterUrl: safeEnterUrl,
    };
  } finally {
    clearTimeout(timer);
  }
}

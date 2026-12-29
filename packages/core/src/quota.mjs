// Subscription quota capture, optional official CLI probes, and master sync.
// Captures official Antigravity CLI `statusLine` JSON payloads (plan_tier + 5h/weekly remaining_fraction & reset_time)
// into `~/.config/agy-family/quota-cache.json`, chaining cleanly with any existing user statusLine command.
// Local identity hints can come from credential files. Never include those files in a board payload.

import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { accessSync, chmodSync, constants as fsConstants, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, win32 as pathWin32 } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  defaultDesktopAppStoragePaths,
  defaultIdeStateDbPaths,
  extractEmailFromHookPayload,
  extractEmailFromSystemCredentialSecret,
  hashEmailSha256,
  maskEmailHint,
  normalizeEmail,
  normalizeSha256Hex,
  readEmailFromCliTokenFile,
  readEmailFromIdeStateDbSync,
  readRecentCliSession,
  writeActiveAccountCache,
} from './account.mjs';
import { readJsonSafe, writeJsonAtomic } from './fs-json.mjs';
import { normalizeBaseUrl, sameBoardUrl } from './invite.mjs';
import { isSqliteBusyError, renameFileAtomic, withSqliteFileLock } from './quiet-sqlite-warning.mjs';
import { normalizeQuotaSource, QUOTA_JITTER_PCT, QUOTA_WINDOWS } from './quota-windows.mjs';
export { isSqliteBusyError, renameFileAtomic, withSqliteFileLock };
import { isCurrentQuotaProfile, quotaProfileEnv } from './quota-profiles.mjs';
import { readAntigravitySystemCredentialSecret, resolvePowerShellBinary } from './system-credential.mjs';

export { resolvePowerShellBinary };

const EPOCH_SENTINEL_MS = 86_400_000;
const RESET_TOLERANCE_MS = 5_000;
const EARLY_RESET_GRACE_MS = 5 * 60 * 1000;
const MAX_CACHE_AGE_MS = 6 * 60 * 60 * 1000;
export const DEFAULT_QUOTA_PROBE_MIN_AGE_MS = 15 * 60 * 1000;
export const DEFAULT_QUOTA_PROBE_BACKOFF_MS = 10 * 60 * 1000;

export function hashAgyBarAccountKey(rawEmail) {
  const clean = normalizeEmail(rawEmail);
  if (!clean) return '';
  return createHash('sha1').update(clean).digest('hex').slice(0, 12);
}

function normalizeAgyBarKey(val) {
  const s = String(val || '').trim().toLowerCase();
  return /^[a-f0-9]{12}$/.test(s) ? s : '';
}

function readAgyBarQuotaSlot({ home = homedir(), agyBarKey = '', now = Date.now() } = {}) {
  const cleanKey = normalizeAgyBarKey(agyBarKey);
  if (!cleanKey) return null;
  const agyBarDir = join(home, '.gemini', 'config', 'agy-bar');
  const qc = readJsonSafe(join(agyBarDir, 'quota-cache.json'));
  const accounts = qc?.accounts && typeof qc.accounts === 'object' ? qc.accounts : null;
  if (!accounts) return null;

  let qEntry = accounts[cleanKey] && typeof accounts[cleanKey] === 'object' ? accounts[cleanKey] : null;
  let planTier = '';
  let accountLabel = '';

  const idx = readJsonSafe(join(agyBarDir, 'accounts', 'index.json'));
  const idxList = Array.isArray(idx?.accounts)
    ? idx.accounts
    : idx?.accounts && typeof idx.accounts === 'object'
      ? Object.values(idx.accounts)
      : [];
  const meta = idxList.find(
    (a) =>
      a &&
      typeof a === 'object' &&
      (normalizeAgyBarKey(a.emailHash) === cleanKey || normalizeAgyBarKey(a.quotaKey) === cleanKey),
  );
  if (meta) {
    planTier = normalizePlanTier(meta.tier || '');
    accountLabel = String(meta.maskedEmail || '').trim().slice(0, 80);
    if (!qEntry) {
      const altKey = normalizeAgyBarKey(meta.quotaKey || meta.emailHash || '');
      if (altKey && accounts[altKey] && typeof accounts[altKey] === 'object') {
        qEntry = accounts[altKey];
      }
    }
  }
  if (!qEntry || !qEntry.buckets || typeof qEntry.buckets !== 'object') return null;

  const obs = Number(qEntry.updatedAt || qEntry.observedAt) || 0;
  if (!obs || obs > now || now - obs > MAX_CACHE_AGE_MS) return null;
  return {
    observedAt: obs,
    updatedAt: obs,
    planTier,
    accountLabel,
    source: 'agy-bar-cache',
    buckets: qEntry.buckets,
  };
}

export function normalizePlanTier(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const up = s.toUpperCase();
  if (up === 'ULTRA' || up.includes('ULTRA')) return 'Google AI Ultra';
  if (up === 'PRO' || up.includes('PRO')) return 'Google AI Pro';
  if (up === 'FREE') return 'Free';
  return s.slice(0, 40);
}

export function masterConfigPath(home = homedir()) {
  return join(home, '.config', 'agy-family', 'master.json');
}

export function localQuotaCachePath(home = homedir()) {
  return join(home, '.config', 'agy-family', 'quota-cache.json');
}

export function statusLineChainPath(home = homedir()) {
  return join(home, '.config', 'agy-family', 'statusline-chain.json');
}

export function agyCliSettingsPath(home = homedir()) {
  return join(home, '.gemini', 'antigravity-cli', 'settings.json');
}

export function withQuotaCacheLock(home = homedir(), run, opts) {
  const parent = join(home, '.config', 'agy-family');
  const file = join(parent, 'quota-cache.lock.db');
  if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) throw Error('Unsafe quota cache lock.');
  return withSqliteFileLock(file, run, opts);
}

function readSavedHostCount(home = homedir()) {
  const dir = join(home, '.config', 'agy-family');
  const reg = readJsonSafe(join(dir, 'hosts.json'));
  if (reg && typeof reg === 'object' && Array.isArray(reg.hosts)) {
    return reg.hosts.filter((h) => h && typeof h === 'object').length;
  }
  const legacy = readJsonSafe(join(dir, 'host.json'));
  return legacy && typeof legacy === 'object' && (legacy.url || legacy.workerName) ? 1 : 0;
}

function safeNormalizeBoardUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  try {
    return normalizeBaseUrl(rawUrl);
  } catch {
    return '';
  }
}

function normalizeMasterBinding(raw, { defaultUnscopedOrigin = undefined } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const emailHash = normalizeSha256Hex(raw.emailHash || '');
  const emailAddress = raw.emailAddress ? String(raw.emailAddress).trim().toLowerCase() : '';
  const maskedEmail = String(raw.maskedEmail || (emailAddress ? maskEmailHint(emailAddress) : '') || '').trim();
  const agyBarKey = raw.agyBarKey ? String(raw.agyBarKey).trim().toLowerCase() : '';
  const planTier = raw.planTier ? String(raw.planTier).trim() : '';
  const hasExplicitUrlProp = Object.prototype.hasOwnProperty.call(raw, 'url') && raw.url !== undefined && raw.url !== null;
  if (hasExplicitUrlProp && (typeof raw.url !== 'string' || !raw.url.trim())) return null;
  const rawUrlTrimmed = hasExplicitUrlProp ? raw.url.trim() : '';
  const url = safeNormalizeBoardUrl(rawUrlTrimmed);
  // Never silently strip a non-empty unnormalizable URL into an unscoped binding.
  if (rawUrlTrimmed && !url) return null;
  const hostId = String(raw.hostId || '').trim();
  if (!emailHash && !url && !emailAddress && !agyBarKey && raw.maskedEmail === undefined && raw.emailHash === undefined) {
    return null;
  }
  const boundAtNum = Number(raw.boundAt);
  const ambiguous = !url && Boolean(raw.ambiguous);
  const rawOrigin = raw.unscopedOrigin || defaultUnscopedOrigin;
  const unscopedOrigin =
    !url && !ambiguous && (rawOrigin === 'no-host' || rawOrigin === 'no-host-verified' || rawOrigin === 'legacy')
      ? rawOrigin
      : undefined;
  return {
    ...(url ? { url } : {}),
    ...(hostId ? { hostId } : {}),
    emailHash,
    ...(emailAddress ? { emailAddress } : {}),
    maskedEmail,
    ...(agyBarKey ? { agyBarKey } : {}),
    ...(planTier ? { planTier } : {}),
    ...(ambiguous ? { ambiguous: true } : {}),
    ...(unscopedOrigin ? { unscopedOrigin } : {}),
    ...(Number.isFinite(boundAtNum) && boundAtNum > 0 ? { boundAt: Math.floor(boundAtNum) } : {}),
  };
}

export function readMasterRegistry({ home = homedir() } = {}) {
  const raw = readJsonSafe(masterConfigPath(home));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { version: 2, activeKey: '', installedStop: false, bindings: [], isLegacyV1: false, exists: false };
  }
  if (Array.isArray(raw.bindings)) {
    const bindings = [];
    const seenUrls = new Set();
    const seenUnscopedHashes = new Set();
    for (const item of raw.bindings) {
      const norm = normalizeMasterBinding(item);
      if (!norm) continue;
      if (norm.url) {
        if (seenUrls.has(norm.url)) continue;
        seenUrls.add(norm.url);
      } else {
        const key = `${norm.ambiguous ? 'a' : 'u'}:${norm.emailHash}`;
        if (seenUnscopedHashes.has(key)) continue;
        seenUnscopedHashes.add(key);
      }
      bindings.push(norm);
    }
    return {
      version: 2,
      activeKey: safeNormalizeBoardUrl(raw.activeKey || ''),
      installedStop: Boolean(raw.installedStop),
      bindings,
      isLegacyV1: false,
      exists: true,
    };
  }
  const single = normalizeMasterBinding(raw, { defaultUnscopedOrigin: raw.url ? undefined : 'legacy' });
  return {
    version: 2,
    activeKey: single?.url || '',
    installedStop: Boolean(raw.installedStop),
    bindings: single ? [single] : [],
    isLegacyV1: true,
    exists: true,
  };
}

export function writeMasterRegistry(registry, { home = homedir() } = {}) {
  const fp = masterConfigPath(home);
  const list = Array.isArray(registry?.bindings)
    ? registry.bindings.map((b) => normalizeMasterBinding(b)).filter(Boolean)
    : [];
  if (list.length === 0) {
    if (existsSync(fp)) rmSync(fp, { force: true });
    return null;
  }
  const activeKey = safeNormalizeBoardUrl(registry?.activeKey || '');
  let mirror = null;
  if (activeKey) {
    mirror = list.find((b) => b.url && sameBoardUrl(b.url, activeKey) && !b.ambiguous) || null;
  } else if (list.length === 1 && !list[0].url && !list[0].ambiguous) {
    // Only mirror an unscoped (0-host) binding when no active host URL exists.
    // Never auto-promote a pinned board's binding when the active host is unbound.
    mirror = list[0];
  }
  const out = {
    ...(mirror ? { ...mirror } : {}),
    version: 2,
    ...(activeKey ? { activeKey } : {}),
    ...(registry?.installedStop ? { installedStop: true } : {}),
    bindings: list,
  };
  writeJsonAtomic(fp, out, 0o600);
  return out;
}

export function listMasterConfigs({ home = homedir() } = {}) {
  return readMasterRegistry({ home }).bindings;
}

export function readMasterConfig({ home = homedir(), url = '' } = {}) {
  const reg = readMasterRegistry({ home });
  if (reg.bindings.length === 0) return null;
  if (url) {
    const norm = safeNormalizeBoardUrl(url);
    if (!norm) return null;
    return reg.bindings.find((b) => b.url && sameBoardUrl(b.url, norm)) || null;
  }
  if (reg.activeKey) {
    return reg.bindings.find((b) => b.url && sameBoardUrl(b.url, reg.activeKey) && !b.ambiguous) || null;
  }
  if (reg.bindings.length === 1 && !reg.bindings[0].url && !reg.bindings[0].ambiguous) {
    return reg.bindings[0];
  }
  return null;
}

export function resolveMasterConfigForBoard({
  home = homedir(),
  url = '',
  hosts = undefined,
  hostCount = 0,
  soleHostUrl = '',
  masterReg = null,
} = {}) {
  const reg = masterReg || readMasterRegistry({ home });
  if (reg.bindings.length === 0) return { binding: null, status: 'unbound' };
  const rawUrlTrimmed = String(url || '').trim();
  const norm = rawUrlTrimmed ? safeNormalizeBoardUrl(rawUrlTrimmed) : '';
  // Never treat a non-empty invalid URL as "no URL provided" (which could hit implicit-single).
  if (rawUrlTrimmed && !norm) return { binding: null, status: 'unbound' };
  if (norm) {
    const exact = reg.bindings.find((b) => b.url && sameBoardUrl(b.url, norm));
    if (exact) return { binding: exact, status: 'pinned' };
  }
  const effectiveCount = Array.isArray(hosts) ? hosts.length : hostCount;
  const effectiveSoleUrl = safeNormalizeBoardUrl(
    soleHostUrl || (Array.isArray(hosts) && hosts.length === 1 ? hosts[0]?.url || '' : ''),
  );
  const unscoped = reg.bindings.filter((b) => !b.url);
  const amb = unscoped.find((b) => b.ambiguous);
  if (amb) return { binding: null, status: 'ambiguous-legacy', ambiguousBinding: amb };
  const pending = unscoped.find((b) => !b.ambiguous);
  if (pending) {
    const otherPinned = reg.bindings.some((b) => b.url && (!norm || !sameBoardUrl(b.url, norm)));
    if (effectiveCount === 0 && !norm && !otherPinned) {
      return { binding: pending, status: 'implicit-single', needsPin: false };
    }
    if (effectiveCount === 1 && !otherPinned) {
      const canImplicitSingle =
        reg.isLegacyV1 || pending.unscopedOrigin === 'legacy' || pending.unscopedOrigin === 'no-host-verified';
      if (canImplicitSingle) {
        if (!norm || (effectiveSoleUrl && sameBoardUrl(norm, effectiveSoleUrl))) {
          return { binding: pending, status: 'implicit-single', needsPin: Boolean(norm) };
        }
        return { binding: null, status: 'unbound' };
      }
      // Unconfirmed preview v2 `no-host` entries cannot be distinguished structurally from
      // invalid preview-version records; require explicit confirmation via bind/unlink.
      return { binding: null, status: 'ambiguous-legacy', ambiguousBinding: pending };
    }
    if (effectiveCount >= 2 || otherPinned) {
      return { binding: null, status: 'ambiguous-legacy', ambiguousBinding: pending };
    }
  }
  return { binding: null, status: 'unbound' };
}

function getSoleHost(hosts) {
  if (!Array.isArray(hosts) || hosts.length !== 1) return null;
  const sole = hosts[0];
  const url = safeNormalizeBoardUrl(sole?.url || '');
  return url ? { id: sole?.id || '', url } : null;
}

export function resolveEffectiveMasterBindings({ home = homedir(), hosts = undefined, masterReg = null } = {}) {
  const reg = masterReg || readMasterRegistry({ home });
  const sole = getSoleHost(hosts);
  if (!sole || reg.bindings.length === 0) return reg.bindings;
  const resolved = resolveMasterConfigForBoard({ home, url: sole.url, hosts, masterReg: reg });
  if (resolved.status !== 'implicit-single' || !resolved.binding) return reg.bindings;
  return reg.bindings.map((b) => {
    if (b === resolved.binding) {
      const pinned = { ...b, url: sole.url, ...(sole.id ? { hostId: sole.id } : {}) };
      delete pinned.unscopedOrigin;
      return pinned;
    }
    return b;
  });
}

function freezeBinding(binding) {
  const frozen = { ...binding, ambiguous: true };
  delete frozen.unscopedOrigin;
  return frozen;
}

export function freezeLegacyMasterIfAmbiguous({ home = homedir(), hostCount = 0 } = {}) {
  if (hostCount < 2) return false;
  const reg = readMasterRegistry({ home });
  if (!reg.exists || reg.bindings.length === 0) return false;
  let changed = false;
  const nextBindings = reg.bindings.map((b) => {
    if (!b.url && !b.ambiguous) {
      changed = true;
      return freezeBinding(b);
    }
    return b;
  });
  if (!changed) return false;
  writeMasterRegistry({ ...reg, bindings: nextBindings }, { home });
  return true;
}

export function syncMasterActiveMirror({ home = homedir(), url = '', hostCount = 0 } = {}) {
  const reg = readMasterRegistry({ home });
  if (!reg.exists || reg.bindings.length === 0) return false;
  const nextActiveKey = safeNormalizeBoardUrl(url || '');
  let changed = false;
  const nextBindings = reg.bindings.map((b) => {
    if (hostCount >= 2 && !b.url && !b.ambiguous) {
      changed = true;
      return freezeBinding(b);
    }
    return b;
  });
  if (!changed && (reg.isLegacyV1 || reg.activeKey === nextActiveKey)) return false;
  writeMasterRegistry({ ...reg, activeKey: nextActiveKey, bindings: nextBindings }, { home });
  return true;
}

export function reconcileMasterBeforeHostAdd({
  home = homedir(),
  existingHosts = [],
  newUrl = '',
  replacedUrl = '',
} = {}) {
  const reg = readMasterRegistry({ home });
  if (!reg.exists || reg.bindings.length === 0) return { changed: false };
  const normNew = safeNormalizeBoardUrl(newUrl || '');
  const normReplaced = safeNormalizeBoardUrl(replacedUrl || '');
  const prevCount = Array.isArray(existingHosts) ? existingHosts.length : 0;

  let removed = null;
  let pinned = null;
  let pinnedHost = null;
  let markedAmbiguous = null;
  let changed = false;

  const isExistingSameUrl = Boolean(normNew && existingHosts.some((h) => sameBoardUrl(h?.url, normNew)));
  const isReplacingUrl = Boolean(normReplaced && normNew && !sameBoardUrl(normReplaced, normNew));
  const nextBindings = [];

  for (const b of reg.bindings) {
    if (isReplacingUrl && b.url && sameBoardUrl(b.url, normReplaced)) {
      removed = b;
      changed = true;
      continue;
    }
    if (!b.url && !b.ambiguous) {
      if (isReplacingUrl) {
        if (prevCount <= 1 && !isMasterBindingAmbiguous(b, prevCount)) {
          removed = b;
          changed = true;
          continue;
        }
        const frozen = freezeBinding(b);
        nextBindings.push(frozen);
        markedAmbiguous = frozen;
        changed = true;
        continue;
      }
      if (!isExistingSameUrl && prevCount === 1) {
        const sole = existingHosts[0];
        const soleUrl = safeNormalizeBoardUrl(sole?.url || '');
        if ((reg.isLegacyV1 || b.unscopedOrigin === 'legacy') && soleUrl) {
          const updated = { ...b, url: soleUrl, ...(sole?.id ? { hostId: sole.id } : {}) };
          delete updated.unscopedOrigin;
          nextBindings.push(updated);
          pinned = updated;
          pinnedHost = sole;
          changed = true;
          continue;
        }
        const frozen = freezeBinding(b);
        nextBindings.push(frozen);
        markedAmbiguous = frozen;
        changed = true;
        continue;
      }
      if (prevCount >= 2) {
        const frozen = freezeBinding(b);
        nextBindings.push(frozen);
        markedAmbiguous = frozen;
        changed = true;
        continue;
      }
    }
    nextBindings.push(b);
  }

  if (changed) {
    const nextActiveKey = normNew || reg.activeKey;
    writeMasterRegistry({ ...reg, activeKey: nextActiveKey, bindings: nextBindings }, { home });
  }
  return { changed, removed, pinned, pinnedHost, markedAmbiguous, remainingBindings: nextBindings, hadInstalledStop: reg.installedStop };
}

export function reconcileMasterBeforeHostRemove({
  home = homedir(),
  existingHosts = [],
  removedUrl = '',
  nextActiveUrl = '',
} = {}) {
  const reg = readMasterRegistry({ home });
  if (!reg.exists || reg.bindings.length === 0) {
    return { changed: false, removed: null, markedAmbiguous: null, remainingBindings: [], hadInstalledStop: false };
  }
  const normRemoved = safeNormalizeBoardUrl(removedUrl || '');
  const prevCount = Array.isArray(existingHosts) ? existingHosts.length : 0;
  let removed = null;
  let markedAmbiguous = null;
  let changed = false;
  const nextBindings = [];

  for (const b of reg.bindings) {
    if (b.url && normRemoved && sameBoardUrl(b.url, normRemoved)) {
      removed = b;
      changed = true;
      continue;
    }
    if (!b.url && !b.ambiguous) {
      if (prevCount >= 2 || isMasterBindingAmbiguous(b, prevCount)) {
        const frozen = freezeBinding(b);
        nextBindings.push(frozen);
        markedAmbiguous = frozen;
        changed = true;
        continue;
      }
      removed = b;
      changed = true;
      continue;
    }
    nextBindings.push(b);
  }

  const nextActiveKey = safeNormalizeBoardUrl(nextActiveUrl || '');
  if (changed || (!reg.isLegacyV1 && reg.activeKey !== nextActiveKey)) {
    writeMasterRegistry({ ...reg, activeKey: nextActiveKey, bindings: nextBindings }, { home });
    changed = true;
  }
  return { changed, removed, markedAmbiguous, remainingBindings: nextBindings, hadInstalledStop: reg.installedStop };
}

export function upsertMasterConfig(
  entry,
  { home = homedir(), force = false, activeUrl = undefined, installedStop = undefined, hostCount = 0, hosts = undefined } = {},
) {
  const reg = readMasterRegistry({ home });
  const effectiveCount = Array.isArray(hosts) ? hosts.length : hostCount;
  if (String(entry?.url || '').trim()) {
    normalizeBaseUrl(entry.url);
  }
  const norm = normalizeMasterBinding(entry, {
    defaultUnscopedOrigin: entry?.url ? undefined : effectiveCount === 0 ? 'no-host-verified' : 'no-host',
  });
  if (!norm?.emailHash) throw new Error('Specify a valid master email or sign in with "agy-family login".');

  let movedFrom = null;
  const baseBindings = resolveEffectiveMasterBindings({ home, hosts, masterReg: reg }).map((b) => {
    if (effectiveCount >= 2 && !b.url && !b.ambiguous && normalizeSha256Hex(b.emailHash) !== norm.emailHash) {
      return freezeBinding(b);
    }
    return b;
  });

  let nextBindings;
  if (norm.url) {
    const conflict = baseBindings.find(
      (b) => b.url && !sameBoardUrl(b.url, norm.url) && normalizeSha256Hex(b.emailHash) === norm.emailHash,
    );
    if (conflict && !force) {
      const err = new Error(
        `Master account ${norm.maskedEmail || `#${norm.emailHash.slice(0, 6)}`} is already bound to "${conflict.hostId || conflict.url}" (${conflict.url}). Pass --force to move it.`,
      );
      err.code = 'MASTER_BINDING_CONFLICT';
      err.conflict = conflict;
      throw err;
    }
    movedFrom = conflict || null;
    nextBindings = baseBindings.filter((b) => {
      if (b.url && sameBoardUrl(b.url, norm.url)) return false;
      if (conflict && b.url && sameBoardUrl(b.url, conflict.url)) return false;
      if (!b.url && normalizeSha256Hex(b.emailHash) === norm.emailHash) return false;
      if (!b.url && !b.ambiguous && effectiveCount === 0) return false;
      return true;
    });
    nextBindings.push(norm);
  } else {
    nextBindings = baseBindings.filter((b) => {
      if (!b.url && !b.ambiguous) return false;
      if (!b.url && normalizeSha256Hex(b.emailHash) === norm.emailHash) return false;
      return true;
    });
    nextBindings.push(norm);
  }

  const keptSet = new Set(nextBindings);
  const replacedHashes = [
    ...new Set(
      baseBindings
        .filter((b) => !keptSet.has(b))
        .map((b) => normalizeSha256Hex(b?.emailHash || ''))
        .filter((h) => h && h !== norm.emailHash),
    ),
  ];

  const nextActiveKey = activeUrl !== undefined ? safeNormalizeBoardUrl(activeUrl) : reg.activeKey;
  const nextInstalledStop = installedStop !== undefined ? Boolean(installedStop) : reg.installedStop;
  const saved = writeMasterRegistry(
    { ...reg, activeKey: nextActiveKey, installedStop: nextInstalledStop, bindings: nextBindings },
    { home },
  );
  return { saved, binding: norm, movedFrom, replacedHashes, filePath: masterConfigPath(home) };
}

export function updateMasterBindingHostId({ home = homedir(), url = '', hostId = '' } = {}) {
  const normUrl = safeNormalizeBoardUrl(url || '');
  const cleanId = String(hostId || '').trim();
  if (!normUrl || !cleanId) return false;
  const reg = readMasterRegistry({ home });
  if (!reg.exists || reg.bindings.length === 0) return false;
  let changed = false;
  const nextBindings = reg.bindings.map((b) => {
    if (b.url && sameBoardUrl(b.url, normUrl) && b.hostId !== cleanId) {
      changed = true;
      return { ...b, hostId: cleanId };
    }
    return b;
  });
  if (!changed) return false;
  writeMasterRegistry({ ...reg, bindings: nextBindings }, { home });
  return true;
}

export function isMasterBindingAmbiguous(binding, hostCount = 0) {
  if (!binding) return false;
  if (binding.ambiguous) return true;
  if (binding.url) return false;
  const count = Number(hostCount) || 0;
  return count >= 2 || (count >= 1 && binding.unscopedOrigin !== 'legacy' && binding.unscopedOrigin !== 'no-host-verified');
}

export function formatMasterBindingLabel(binding, allBindings = []) {
  if (!binding) return '';
  const hash = normalizeSha256Hex(binding.emailHash || '');
  const base = binding.maskedEmail || (binding.emailAddress ? maskEmailHint(binding.emailAddress) : '') || (hash ? `#${hash.slice(0, 6)}` : 'hash only');
  if (hash && binding.maskedEmail && Array.isArray(allBindings)) {
    const dup = allBindings.some(
      (b) => b && b.maskedEmail === binding.maskedEmail && normalizeSha256Hex(b.emailHash || '') !== hash,
    );
    if (dup) return `${base} (#${hash.slice(0, 6)})`;
  }
  return base;
}

export function pruneQuotaCacheAccounts({ home = homedir(), emailHashes = [] } = {}) {
  const drop = new Set(emailHashes.map((h) => normalizeSha256Hex(h)).filter(Boolean));
  if (drop.size === 0) return false;
  return withQuotaCacheLock(home, () => {
    const qFp = localQuotaCachePath(home);
    const raw = readJsonSafe(qFp);
    if (!raw || typeof raw !== 'object' || !raw.accounts || typeof raw.accounts !== 'object') return false;
    let changed = false;
    const nextAccounts = { ...raw.accounts };
    for (const h of drop) {
      if (Object.prototype.hasOwnProperty.call(nextAccounts, h)) {
        delete nextAccounts[h];
        changed = true;
      }
    }
    if (!changed) return false;
    const remainingKeys = Object.keys(nextAccounts);
    if (remainingKeys.length === 0) {
      rmSync(qFp, { force: true });
      return true;
    }
    const nextLast = drop.has(normalizeSha256Hex(raw.lastAccountKey || '')) ? remainingKeys[0] : raw.lastAccountKey;
    writeLocalQuotaCache({ ...raw, lastAccountKey: nextLast, accounts: nextAccounts }, { home });
    return true;
  });
}

export function writeMasterConfig(data, { home = homedir() } = {}) {
  const fp = masterConfigPath(home);
  writeJsonAtomic(fp, data, 0o600);
  return fp;
}

export function removeMasterConfig({
  home = homedir(),
  url = '',
  legacy = false,
  implicit = false,
  all = false,
  keepQuotaCache = false,
  activeUrl = undefined,
} = {}) {
  const fp = masterConfigPath(home);
  if (all || (!url && !legacy && !implicit)) {
    const hadCfg = existsSync(fp);
    if (hadCfg) rmSync(fp, { force: true });
    if (!keepQuotaCache) {
      withQuotaCacheLock(home, () => {
        const qFp = localQuotaCachePath(home);
        if (existsSync(qFp)) rmSync(qFp, { force: true });
      });
    }
    return hadCfg;
  }
  const reg = readMasterRegistry({ home });
  if (!reg.exists || reg.bindings.length === 0) return false;
  const norm = safeNormalizeBoardUrl(url || '');
  const kept = reg.bindings.filter((b) => {
    if (legacy) return Boolean(b.url);
    if (implicit) return Boolean(b.url) || Boolean(b.ambiguous);
    return !(b.url && norm && sameBoardUrl(b.url, norm));
  });
  if (kept.length === reg.bindings.length) return false;
  const nextActiveKey =
    kept.length === 0 ? '' : activeUrl !== undefined ? safeNormalizeBoardUrl(activeUrl) : reg.activeKey;
  writeMasterRegistry({ ...reg, activeKey: nextActiveKey, bindings: kept }, { home });
  return true;
}

export function readLocalQuotaCache({ home = homedir() } = {}) {
  const raw = readJsonSafe(localQuotaCachePath(home));
  return raw && typeof raw === 'object' ? raw : null;
}

export function writeLocalQuotaCache(cacheObj, { home = homedir() } = {}) {
  const fp = localQuotaCachePath(home);
  writeJsonAtomic(fp, cacheObj, 0o600);
  return fp;
}

export function readLocalActiveEmailHint({
  home = homedir(),
  now = Date.now(),
  platform = process.platform,
  env = process.env,
  readSystemCredential = undefined,
  execFileSyncFn = undefined,
} = {}) {
  const recent = readRecentCliSession({ home, now, allowSaved: platform === 'win32' });
  if (recent) {
    const label = readLocalQuotaCache({ home })?.accounts?.[recent.emailHash]?.accountLabel;
    return { email: '', emailHash: recent.emailHash, maskedEmail: label || 'CLI session', source: recent.source };
  }
  const cliTok = readEmailFromCliTokenFile(home);
  if (cliTok.email) {
    return {
      email: cliTok.email,
      emailHash: hashEmailSha256(cliTok.email),
      maskedEmail: maskEmailHint(cliTok.email),
      source: 'cli-token',
    };
  }

  // Fallback: compare Antigravity Desktop App (`app_storage.json`) and Antigravity IDE (`state.vscdb`),
  // choosing whichever was updated more recently (Desktop App wins ties for deterministic compatibility).
  const guiCandidates = [];
  for (const fp of defaultDesktopAppStoragePaths({ home, platform, env })) {
    const parsed = readJsonSafe(fp);
    const email = normalizeEmail(
      parsed?.['agy.onboarding.lastLoginUsername'] || parsed?.['agy.auth.email'] || parsed?.email || '',
    );
    if (email) {
      let mtimeMs = 0;
      try {
        mtimeMs = statSync(fp).mtimeMs || 0;
      } catch {}
      guiCandidates.push({ email, mtimeMs, source: 'desktop-app-storage' });
      break;
    }
  }
  for (const dbPath of defaultIdeStateDbPaths({ home, platform, env })) {
    const email = readEmailFromIdeStateDbSync(dbPath);
    if (email) {
      let mtimeMs = 0;
      try {
        mtimeMs = statSync(dbPath).mtimeMs || 0;
      } catch {}
      guiCandidates.push({ email, mtimeMs, source: 'ide-state' });
    }
  }
  if (guiCandidates.length > 0) {
    const bestGui = guiCandidates.reduce((best, cur) => (cur.mtimeMs > best.mtimeMs ? cur : best), guiCandidates[0]);
    return {
      email: bestGui.email,
      emailHash: hashEmailSha256(bestGui.email),
      maskedEmail: maskEmailHint(bestGui.email),
      source: bestGui.source,
    };
  }

  // Fallback on Windows: agy CLI (1.5+) stores its OAuth credential in Windows Credential Manager (`gemini:antigravity`).
  const shouldReadSystemCred =
    readSystemCredential === true ||
    (readSystemCredential !== false &&
      platform === 'win32' &&
      (typeof execFileSyncFn === 'function' || home === homedir()));
  if (shouldReadSystemCred) {
    const secret = readAntigravitySystemCredentialSecret({
      platform,
      env,
      ...(typeof execFileSyncFn === 'function' ? { execFileSyncFn } : {}),
    });
    const email = secret ? extractEmailFromSystemCredentialSecret(secret) : '';
    if (email) {
      return {
        email,
        emailHash: hashEmailSha256(email),
        maskedEmail: maskEmailHint(email),
        source: platform === 'win32' ? 'windows-credential' : 'system-credential',
      };
    }
  }
  return null;
}

function normalizeBucketEntry(raw, observedAt, defaultSource = '') {
  if (!raw || typeof raw !== 'object' || raw.disabled) return null;
  const fraction = raw.remaining_fraction ?? raw.remainingFraction;
  const value = fraction ?? raw.remaining;
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  const f = Number(value);
  if (!Number.isFinite(f) || f < 0 || f > (fraction == null ? 100 : 1)) return null;
  const clamped = Math.round((f > 1 ? f / 100 : f) * 10_000) / 10_000;
  const rawReset = raw.reset_ts ?? raw.resetAt ?? raw.reset_time ?? raw.resetTime ?? null;
  let resetTime = null;
  let resetTs = null;
  if (rawReset !== null && rawReset !== undefined && rawReset !== '') {
    const ms = typeof rawReset === 'number' ? rawReset : Date.parse(String(rawReset));
    if (Number.isFinite(ms) && ms > EPOCH_SENTINEL_MS && ms <= 8.64e15) {
      resetTs = Math.round(ms);
      resetTime = new Date(resetTs).toISOString();
    }
  }
  return {
    remainingFraction: clamped,
    ...(resetTime ? { resetTime } : {}),
    ...(resetTs ? { resetTs } : {}),
    observedAt: Math.min(Number(raw.observedAt) || observedAt, observedAt),
    source: normalizeQuotaSource(raw.source || defaultSource),
  };
}

function pickFresherQuotaBucket(incoming, cached, now) {
  if (cached && cached.observedAt > now) cached = null;
  if (!incoming) {
    if (!cached) return null;
    if (now - (Number(cached.observedAt) || 0) > MAX_CACHE_AGE_MS) return null;
    // Never preserve an expired cached bucket when a fresh payload omits it (prevents 6h unthrottled polling loops).
    if (cached.resetTs && cached.resetTs <= now) return null;
    return cached;
  }
  if (!cached) return incoming;
  if (cached.observedAt > incoming.observedAt && cached.observedAt <= now) return cached;
  if (now - (Number(cached.observedAt) || 0) > MAX_CACHE_AGE_MS) return incoming;
  const inTs = incoming.resetTs || null;
  const caTs = cached.resetTs || null;
  if (inTs && caTs) {
    if (caTs > inTs + RESET_TOLERANCE_MS) return cached;
    if (inTs > caTs + RESET_TOLERANCE_MS) return incoming;
    const rise = incoming.remainingFraction - cached.remainingFraction;
    if (rise <= 1e-6) return incoming;
    // Both readings belong to this account's cache slot. Keep its conservative
    // balance, but let a trusted observation refresh just this live window.
    if (inTs > now && caTs > now && incoming.observedAt > cached.observedAt &&
        incoming.source !== 'sync' && cached.source !== 'sync' &&
        rise * 100 <= QUOTA_JITTER_PCT + 1e-9) {
      return { ...cached, observedAt: incoming.observedAt };
    }
    return cached;
  }
  if (!inTs && caTs && caTs > now && incoming.remainingFraction >= 0.999 && cached.remainingFraction < 0.999) {
    // Allow genuine early resets (incoming >5 min newer than cached) while still blocking short propagation races.
    const cachedObs = Number(cached.observedAt) || 0;
    const incomingObs = Number(incoming.observedAt) || now;
    if (incomingObs - cachedObs <= EARLY_RESET_GRACE_MS) {
      return cached;
    }
  }
  return incoming;
}

function normalizeBucketsForOutput(rawBuckets, observedAt, now, source) {
  if (!rawBuckets || typeof rawBuckets !== 'object') return null;
  const out = {};
  for (const { id: key } of QUOTA_WINDOWS) {
    const b = normalizeBucketEntry(rawBuckets[key], observedAt, source);
    if (b && b.observedAt <= now && now - b.observedAt <= MAX_CACHE_AGE_MS) {
      out[key] = {
        remainingFraction: b.remainingFraction,
        ...(b.resetTime ? { resetTime: b.resetTime } : {}),
        observedAt: b.observedAt,
        source: b.source,
      };
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

// A CLI event must identify its own account. The email remains useful for
// attributing usage even when the quota section is empty or absent.
export function ingestActiveStatusLine(
  payload,
  { home = homedir(), now = Date.now(), fastNonBlocking = false, lockBusyTimeoutMs, lockBusyRetries } = {},
) {
  const email = extractEmailFromHookPayload(payload);
  if (!email) return { captured: false, matchedMaster: false, quota: null };
  const emailHash = hashEmailSha256(email);
  const busy = ['working', 'reviewing', 'tool_use', 'authenticating', 'initializing'].includes(payload.agent_state);
  writeActiveAccountCache(emailHash, {
    home,
    now,
    slot: 'cli',
    source: 'statusline',
    busy,
    minRewriteMs: fastNonBlocking ? 4_000 : 0,
  });
  const result = ingestStatusLineQuotaPayload(
    { ...payload, email },
    { home, now, fastNonBlocking, lockBusyTimeoutMs, lockBusyRetries },
  );
  return { ...result, emailHash };
}

function evaluateStatusLineCacheMerge(
  existing,
  { payload, accountKey, emailHash, agyBarKey, maskedEmail, planTier, provider, now },
) {
  const accounts = existing?.accounts && typeof existing.accounts === 'object' ? { ...existing.accounts } : {};
  const prevSlot = accounts[accountKey] && typeof accounts[accountKey] === 'object' ? accounts[accountKey] : {};
  const prevBuckets = prevSlot.buckets && typeof prevSlot.buckets === 'object' ? prevSlot.buckets : {};

  const mergedBuckets = {};
  let valid = false;
  let captured = false;
  for (const { id: key } of QUOTA_WINDOWS) {
    const entry = normalizeBucketEntry(payload.quota[key], now);
    const inc = entry && now - entry.observedAt <= MAX_CACHE_AGE_MS ? entry : null;
    if (inc) {
      valid = true;
      inc.source = provider;
    }
    const prev = normalizeBucketEntry(prevBuckets[key], prevSlot.observedAt || prevSlot.updatedAt || now, prevSlot.source);
    const winner = pickFresherQuotaBucket(inc, prev, now);
    if (inc && winner && winner !== prev) captured = true;
    if (winner) mergedBuckets[key] = winner;
  }

  if (!valid || !Object.keys(mergedBuckets).length) {
    return { valid: false, captured: false, mergedBuckets: null, nextSlot: null, accounts: null };
  }
  if (!captured) {
    return { valid: true, captured: false, mergedBuckets, nextSlot: null, accounts: null };
  }

  const nextSlot = {
    emailHash,
    ...(agyBarKey || prevSlot.agyBarKey ? { agyBarKey: agyBarKey || prevSlot.agyBarKey } : {}),
    accountLabel: maskedEmail || prevSlot.accountLabel || '',
    planTier: planTier || prevSlot.planTier || '',
    source: provider,
    observedAt: Math.max(...Object.values(mergedBuckets).map((b) => b.observedAt)),
    updatedAt: now,
    buckets: mergedBuckets,
  };
  accounts[accountKey] = nextSlot;
  return { valid: true, captured: true, mergedBuckets, nextSlot, accounts };
}

const STATUSLINE_UNCHANGED_SKIP_MS = 12_000;

function isUnchangedFastStatusLineTick(
  existing,
  { payload, accountKey, emailHash, agyBarKey, maskedEmail, planTier, now },
) {
  if (!existing || existing.lastAccountKey !== accountKey) return false;
  const prevSlot = existing.accounts?.[accountKey];
  if (!prevSlot || typeof prevSlot !== 'object' || prevSlot.emailHash !== emailHash) return false;
  const prevObs = Number(prevSlot.observedAt) || 0;
  if (!(prevObs > 0 && now >= prevObs && now - prevObs < STATUSLINE_UNCHANGED_SKIP_MS)) return false;
  if (planTier && planTier !== (prevSlot.planTier || '')) return false;
  if (maskedEmail && !prevSlot.accountLabel) return false;
  if (agyBarKey && !prevSlot.agyBarKey) return false;

  const prevBuckets = prevSlot.buckets && typeof prevSlot.buckets === 'object' ? prevSlot.buckets : {};
  let hasAnyValid = false;
  for (const { id: key } of QUOTA_WINDOWS) {
    const entry = normalizeBucketEntry(payload.quota[key], now);
    const inc = entry && now - entry.observedAt <= MAX_CACHE_AGE_MS ? entry : null;
    const prev = normalizeBucketEntry(prevBuckets[key], prevSlot.observedAt || prevSlot.updatedAt || now, prevSlot.source);
    if (!inc) {
      if (prev && ((prev.resetTs && prev.resetTs <= now) || now - (Number(prev.observedAt) || 0) > MAX_CACHE_AGE_MS)) {
        return false;
      }
      continue;
    }
    if (!prev) return false;
    const bObs = Number(prev.observedAt) || 0;
    if (!(bObs > 0 && now >= bObs && now - bObs < STATUSLINE_UNCHANGED_SKIP_MS)) return false;
    hasAnyValid = true;
    if (Math.abs(inc.remainingFraction - prev.remainingFraction) > 1e-6) return false;
    const incReset = inc.resetTs ?? null;
    const prevReset = prev.resetTs ?? null;
    if (incReset !== prevReset && (incReset === null || prevReset === null || Math.abs(incReset - prevReset) > RESET_TOLERANCE_MS)) {
      return false;
    }
  }
  return hasAnyValid;
}

// Local adapters can supply a pre-verified hash. The cache contains only a
// masked label and numeric readings, never the plaintext email.
export function ingestStatusLineQuotaPayload(
  payload,
  { home = homedir(), now = Date.now(), source = '', fastNonBlocking = false, lockBusyTimeoutMs, lockBusyRetries } = {},
) {
  if (!payload || typeof payload !== 'object' || !payload.quota || typeof payload.quota !== 'object') {
    return { captured: false, matchedMaster: false, quota: null };
  }

  const rawEmail = extractEmailFromHookPayload(payload);
  const emailHash = rawEmail ? hashEmailSha256(rawEmail) : normalizeSha256Hex(payload.emailHash || '');
  if (!emailHash) return { captured: false, matchedMaster: false, quota: null };
  const maskedEmail = rawEmail ? maskEmailHint(rawEmail) : String(payload.maskedEmail || '').trim().slice(0, 80);
  const agyBarKey = rawEmail ? hashAgyBarAccountKey(rawEmail) : normalizeAgyBarKey(payload.agyBarKey || '');
  const accountKey = emailHash;
  const planTier = normalizePlanTier(payload.plan_tier || payload.planTier || payload.tier || '');
  const provider = normalizeQuotaSource(source || 'agy-family-statusline');
  const mergeCtx = { payload, accountKey, emailHash, agyBarKey, maskedEmail, planTier, provider, now };

  // Fast lock-free precheck for statusLine hooks: 95%+ of UI refresh ticks within 12s carry identical
  // quota readings and can return immediately without loading `node:sqlite` or acquiring a file lock (#53).
  if (fastNonBlocking) {
    const existingSnap = readLocalQuotaCache({ home }) || { version: 1, accounts: {} };
    if (isUnchangedFastStatusLineTick(existingSnap, mergeCtx)) {
      return {
        captured: false,
        matchedMaster: false,
        unchangedSkipped: true,
        emailHash,
        quota: extractLocalSubscriptionQuota({ home, expectedEmailHash: emailHash, now }),
      };
    }
    const pre = evaluateStatusLineCacheMerge(existingSnap, mergeCtx);
    if (!pre.valid) {
      return { captured: false, matchedMaster: false, quota: null };
    }
    if (!pre.captured) {
      return {
        captured: false,
        matchedMaster: false,
        emailHash,
        quota: extractLocalSubscriptionQuota({ home, expectedEmailHash: emailHash, now }),
      };
    }
  }

  const lockOpts =
    fastNonBlocking || lockBusyTimeoutMs !== undefined || lockBusyRetries !== undefined
      ? {
          busyTimeoutMs: lockBusyTimeoutMs ?? (fastNonBlocking ? 200 : undefined),
          busyRetries: lockBusyRetries ?? (fastNonBlocking ? 0 : undefined),
        }
      : undefined;

  let writeOutcome;
  try {
    writeOutcome = withQuotaCacheLock(
      home,
      () => {
        const evaluated = evaluateStatusLineCacheMerge(
          readLocalQuotaCache({ home }) || { version: 1, accounts: {} },
          mergeCtx,
        );
        if (!evaluated.valid || !evaluated.captured) return evaluated;
        writeLocalQuotaCache(
          {
            version: 1,
            lastAccountKey: accountKey,
            updatedAt: now,
            accounts: evaluated.accounts,
          },
          { home },
        );
        return evaluated;
      },
      lockOpts,
    );
  } catch (err) {
    if (fastNonBlocking && isSqliteBusyError(err)) {
      return {
        captured: false,
        matchedMaster: false,
        busySkipped: true,
        emailHash,
        quota: extractLocalSubscriptionQuota({ home, expectedEmailHash: emailHash, now }),
      };
    }
    throw err;
  }

  if (!writeOutcome.valid) {
    return { captured: false, matchedMaster: false, quota: null };
  }
  if (!writeOutcome.captured) {
    return { captured: false, matchedMaster: false, emailHash, quota: extractLocalSubscriptionQuota({ home, expectedEmailHash: emailHash, now }) };
  }
  const { mergedBuckets, nextSlot } = writeOutcome;

  const hostCount = readSavedHostCount(home);
  const allMasters = listMasterConfigs({ home }).filter((b) => !isMasterBindingAmbiguous(b, hostCount));
  const mCfg = allMasters.find((b) => normalizeSha256Hex(b.emailHash || '') === emailHash) || null;
  const matchedMaster = Boolean(mCfg);

  const quotaOut = {
    emailHash: nextSlot.emailHash || '',
    planTier: nextSlot.planTier,
    accountLabel: nextSlot.accountLabel || (matchedMaster && mCfg?.maskedEmail) || '',
    source: nextSlot.source,
    isMasterExplicit: matchedMaster,
    observedAt: nextSlot.observedAt,
    buckets: normalizeBucketsForOutput(mergedBuckets, nextSlot.observedAt, now, provider),
  };

  return { captured: true, matchedMaster, emailHash, quota: quotaOut };
}

export function extractLocalSubscriptionQuota({
  home = homedir(),
  masterConfig = undefined,
  expectedEmailHash = '',
  now = Date.now(),
} = {}) {
  const cleanExpectedPre = normalizeSha256Hex(expectedEmailHash);
  let mCfg;
  if (masterConfig !== undefined) {
    mCfg = masterConfig;
  } else {
    const hostCount = readSavedHostCount(home);
    const allMasters = listMasterConfigs({ home }).filter((b) => !isMasterBindingAmbiguous(b, hostCount));
    if (cleanExpectedPre) {
      mCfg = allMasters.find((b) => normalizeSha256Hex(b.emailHash || '') === cleanExpectedPre) || null;
    } else if (allMasters.length === 1) {
      mCfg = allMasters[0];
    } else {
      mCfg = null;
    }
  }
  const rawCache = readLocalQuotaCache({ home });
  const cache = rawCache && typeof rawCache === 'object' ? rawCache : null;

  const pickSlot = (key) => {
    if (!key || !cache?.accounts || typeof cache.accounts !== 'object') return null;
    const slot = cache.accounts[key];
    return slot && typeof slot === 'object' ? slot : null;
  };

  let slot = null;
  let isMasterExplicit = false;

  const mHash = normalizeSha256Hex(mCfg?.emailHash || '');
  const cleanExpected = normalizeSha256Hex(expectedEmailHash);
  // Only allow master.json to satisfy this board when either no expectedEmailHash is set
  // or master.json's bound account explicitly matches expectedEmailHash. Prevents leaking another
  // account's quota/email to an unrelated family board when master.json has an empty emailHash!
  const masterAppliesToBoard = Boolean(mCfg && (!cleanExpected || (mHash && mHash === cleanExpected)));
  const masterAgyBarKey = normalizeAgyBarKey(
    (masterAppliesToBoard ? mCfg?.agyBarKey || (mCfg?.emailAddress ? hashAgyBarAccountKey(mCfg.emailAddress) : '') : '') || '',
  );

  // Priority 1: Explicitly bound Master Account (when applicable to this board)
  if (masterAppliesToBoard && cache) {
    slot = (mHash && pickSlot(mHash)) || (!mHash && pickSlot(cache.lastAccountKey)) || (!mHash && pickSlot('default')) || null;
    if (slot) isMasterExplicit = true;
  }

  // Priority 2: Expected family member emailHash
  if (!slot && cleanExpected && cache) {
    slot = pickSlot(cleanExpected);
  }

  // Priority 3: Unbound single-account fallback (legacy flat cache or lastAccountKey when no email hash bound)
  if (!slot && !cleanExpected && !mHash && cache) {
    if (cache.buckets && typeof cache.buckets === 'object') {
      slot = cache;
    } else {
      slot = pickSlot(cache.lastAccountKey) || pickSlot('default');
    }
  }

  if (!slot) {
    // Even if agy-family's own quota-cache has no entry yet, check agy-bar's zero-secret read-only
    // multi-account cache when masterConfig carries a verified agyBarKey / emailAddress.
    const agyBarOnly = masterAgyBarKey ? readAgyBarQuotaSlot({ home, agyBarKey: masterAgyBarKey, now }) : null;
    if (!agyBarOnly) return null;
    slot = agyBarOnly;
    if (masterAppliesToBoard) isMasterExplicit = true;
  } else {
    // Compare each bucket separately. A newer Gemini timestamp says nothing
    // about the age of Claude from the same account.
    const slotAgyBarKey = normalizeAgyBarKey(slot.agyBarKey || masterAgyBarKey || '');
    if (slotAgyBarKey) {
      const agyBarSlot = readAgyBarQuotaSlot({ home, agyBarKey: slotAgyBarKey, now });
      const slotObs = Number(slot.observedAt || slot.updatedAt) || 0;
      if (agyBarSlot) {
        const merged = {};
        for (const { id: key } of QUOTA_WINDOWS) {
          const inc = normalizeBucketEntry(agyBarSlot.buckets?.[key], agyBarSlot.observedAt, agyBarSlot.source);
          const prev = slotObs > 0 && slotObs <= now ? normalizeBucketEntry(slot.buckets?.[key], slotObs, slot.source) : null;
          const winner = inc && (!prev || inc.observedAt > prev.observedAt) ? pickFresherQuotaBucket(inc, prev, now) : prev;
          if (winner) merged[key] = winner;
        }
        const newer = agyBarSlot.observedAt > slotObs || slotObs > now;
        slot = {
          ...slot,
          ...(newer ? agyBarSlot : {}),
          buckets: merged,
          emailHash: slot.emailHash || (isMasterExplicit ? mHash : '') || cleanExpected || '',
          planTier: (newer && agyBarSlot.planTier) || slot.planTier || agyBarSlot.planTier || '',
          accountLabel: slot.accountLabel || agyBarSlot.accountLabel || '',
        };
      }
    }
  }
  const obs = Number(slot.observedAt || slot.updatedAt);
  if (!obs || obs > now || now - obs > MAX_CACHE_AGE_MS) return null;
  const buckets = normalizeBucketsForOutput(slot.buckets, obs, now, slot.source);
  if (!buckets) return null;

  const resolvedEmailHash = normalizeSha256Hex(slot.emailHash || (isMasterExplicit ? mHash : '') || cleanExpected || '');
  if (cleanExpected && resolvedEmailHash && resolvedEmailHash !== cleanExpected) {
    return null;
  }
  return {
    emailHash: resolvedEmailHash,
    planTier: normalizePlanTier(slot.planTier || slot.tier || (isMasterExplicit ? mCfg?.planTier : '') || ''),
    accountLabel: String(slot.accountLabel || (isMasterExplicit ? mCfg?.maskedEmail : '') || ''),
    source: String(slot.source || 'agy-family-statusline'),
    isMasterExplicit,
    observedAt: Math.max(...Object.values(buckets).map(b => b.observedAt)),
    buckets,
  };
}

function shQuote(val) {
  return `'${String(val).replaceAll("'", "'\\''")}'`;
}

// Strict ASCII, whitespace-free, quote-free path check so Go's `exec.Command("cmd", "/c", command)`
// (`syscall.EscapeArg`) passes the launcher path to `cmd.exe /c` untouched without `\"` escaping (#48).
// Disallow `/` on real Windows because `cmd.exe /c` treats `/` in unquoted commands as a switch prefix.
const SAFE_WIN_NATIVE_CMD_PATH_RE = /^[A-Za-z0-9_.:\\-]+$/;
const SAFE_POSIX_SIM_CMD_PATH_RE = /^[A-Za-z0-9_.:\\/-]+$/;

function isSafeWinCmdPath(p) {
  const s = String(p || '');
  if (!s) return false;
  return process.platform === 'win32' ? SAFE_WIN_NATIVE_CMD_PATH_RE.test(s) : SAFE_POSIX_SIM_CMD_PATH_RE.test(s);
}

function winLauncherMetaPath(home) {
  return join(home, '.config', 'agy-family', 'win-launcher.json');
}

export function winPathToFileUrlHref(filePath) {
  const s = String(filePath || '');
  if (process.platform !== 'win32' && /^[A-Za-z]:[\\/]/.test(s)) {
    return new URL(`file:///${s.replace(/\\/g, '/')}`).href;
  }
  return pathToFileURL(s).href;
}

function unlinkJunctionSafe(juncPath) {
  try {
    if (!lstatSync(juncPath, { throwIfNoEntry: false })) return;
  } catch {
    return;
  }
  try {
    rmdirSync(juncPath);
    return;
  } catch {}
  try {
    unlinkSync(juncPath);
  } catch {}
}

function queryWindowsCurrentUserSid(env = process.env) {
  if (process.platform !== 'win32') return '';
  try {
    const sysRoot = env?.SystemRoot || process.env.SystemRoot || 'C:\\Windows';
    const whoamiExe = join(sysRoot, 'System32', 'whoami.exe');
    const res = spawnSync(existsSync(whoamiExe) ? whoamiExe : 'whoami.exe', ['/user', '/fo', 'csv', '/nh'], {
      env,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
    });
    if (res.status !== 0) return '';
    // Matches both NT Authority (`S-1-5-...`) and Microsoft Entra ID / Azure AD (`S-1-12-...`) SIDs.
    const m = String(res.stdout || '').trim().match(/,"?(S-1-[0-9-]+)"?\s*$/m);
    return m ? m[1] : '';
  } catch {
    return '';
  }
}

function verifyPrivateWindowsDirAcl(dir, userSid, env = process.env) {
  if (process.platform !== 'win32' || !dir || !userSid) return false;
  try {
    const sysRoot = env?.SystemRoot || process.env.SystemRoot || 'C:\\Windows';
    const icaclsExe = join(sysRoot, 'System32', 'icacls.exe');
    const res = spawnSync(existsSync(icaclsExe) ? icaclsExe : 'icacls.exe', [dir], {
      env,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
    });
    if (res.status !== 0) return false;
    const rawOut = String(res.stdout || '');
    const aceBody = rawOut.startsWith(dir) ? rawOut.slice(dir.length) : rawOut;
    // Locale-independent verification: after `/inheritance:r` + 3 `/grant:r` SIDs (`SYSTEM`, `Administrators`,
    // `userSid` — or 2 if `userSid` is an elevated built-in account), zero `(I)` inherited ACE tokens may exist
    // and total `:(` ACE entries must be strictly 2..3.
    if (/\(I\)/i.test(aceBody)) return false;
    const aceCount = (aceBody.match(/:\(/g) || []).length;
    if (aceCount < 2 || aceCount > 3) return false;
    return true;
  } catch {
    return false;
  }
}

function queryWindowsShortDirPath(targetDir, env = process.env) {
  if (process.platform !== 'win32' || !targetDir) return '';
  try {
    const sysRoot = env?.SystemRoot || process.env.SystemRoot || 'C:\\Windows';
    const cmdExe = join(sysRoot, 'System32', 'cmd.exe');
    const res = spawnSync(
      existsSync(cmdExe) ? cmdExe : 'cmd.exe',
      ['/d', '/c', 'for %I in ("%AGYF_SHORT_TARGET%") do @echo %~sI'],
      {
        env: { ...env, AGYF_SHORT_TARGET: targetDir },
        encoding: 'utf8',
        windowsHide: true,
        timeout: 5000,
      },
    );
    if (res.status !== 0) return '';
    const shortDir = String(res.stdout || '').trim().split(/\r?\n/)[0]?.trim() || '';
    if (!shortDir || !isSafeWinCmdPath(shortDir)) return '';
    if (realpathSync(shortDir).toLowerCase() !== realpathSync(targetDir).toLowerCase()) return '';
    return shortDir;
  } catch {
    return '';
  }
}

export function resolveWindowsLauncherDir({ home = homedir(), env = process.env } = {}) {
  const primaryDir = home ? join(home, '.config', 'agy-family', 'bin') : '';
  if (primaryDir && isSafeWinCmdPath(primaryDir)) {
    try {
      mkdirSync(primaryDir, { recursive: true });
      return primaryDir;
    } catch {}
  }

  const metaFile = home ? winLauncherMetaPath(home) : '';
  const cachedMeta = metaFile ? readJsonSafe(metaFile) : null;

  // Tier 1 (Windows): keep launcher inside `%USERPROFILE%`'s private per-user DACL via 8.3 short directory path.
  if (primaryDir && process.platform === 'win32') {
    try {
      mkdirSync(primaryDir, { recursive: true });
      if (
        cachedMeta?.kind === 'short83' &&
        cachedMeta.dir &&
        isSafeWinCmdPath(cachedMeta.dir) &&
        existsSync(cachedMeta.dir) &&
        realpathSync(cachedMeta.dir).toLowerCase() === realpathSync(primaryDir).toLowerCase()
      ) {
        return cachedMeta.dir;
      }
      const shortDir = queryWindowsShortDirPath(primaryDir, env);
      if (shortDir) {
        if (metaFile) writeJsonAtomic(metaFile, { kind: 'short83', dir: shortDir }, 0o600);
        return shortDir;
      }
    } catch {}
  }

  // Tier 2: When 8.3 short names are unavailable (or in cross-platform POSIX unit tests simulating spaced/Unicode home),
  // allocate a random unguessable directory and lock down its DACL exclusively to SYSTEM, Administrators, and current user SID.
  if (process.platform !== 'win32') {
    if (
      cachedMeta?.kind === 'private' &&
      cachedMeta.dir &&
      isSafeWinCmdPath(cachedMeta.dir) &&
      existsSync(cachedMeta.dir)
    ) {
      return cachedMeta.dir;
    }
    const customRoot =
      env?.AGY_WIN_LAUNCHER_FALLBACK_ROOT && isSafeWinCmdPath(env.AGY_WIN_LAUNCHER_FALLBACK_ROOT)
        ? env.AGY_WIN_LAUNCHER_FALLBACK_ROOT
        : '';
    const baseRoot = customRoot || tmpdir();
    try {
      mkdirSync(baseRoot, { recursive: true });
      const privDir = join(baseRoot, `agyf-${randomBytes(16).toString('hex')}`);
      if (!isSafeWinCmdPath(privDir)) return '';
      mkdirSync(privDir, { mode: 0o700 });
      if (metaFile) writeJsonAtomic(metaFile, { kind: 'private', dir: privDir }, 0o600);
      return privDir;
    } catch {
      return '';
    }
  }

  const userSid = queryWindowsCurrentUserSid(env);
  if (!userSid) return '';

  if (
    cachedMeta?.kind === 'programdata' &&
    cachedMeta.dir &&
    (!cachedMeta.sid || cachedMeta.sid === userSid) &&
    isSafeWinCmdPath(cachedMeta.dir) &&
    existsSync(cachedMeta.dir) &&
    verifyPrivateWindowsDirAcl(cachedMeta.dir, userSid, env)
  ) {
    return cachedMeta.dir;
  }

  const customWinRoot =
    env?.AGY_WIN_LAUNCHER_FALLBACK_ROOT && isSafeWinCmdPath(env.AGY_WIN_LAUNCHER_FALLBACK_ROOT)
      ? env.AGY_WIN_LAUNCHER_FALLBACK_ROOT
      : '';
  const baseRoot = customWinRoot || env?.ProgramData || 'C:\\ProgramData';
  const privDir = join(baseRoot, `agyf-${randomBytes(16).toString('hex')}`);
  if (!isSafeWinCmdPath(privDir)) return '';
  try {
    if (customWinRoot) {
      mkdirSync(baseRoot, { recursive: true });
    }
    mkdirSync(privDir);
    const sysRoot = env?.SystemRoot || process.env.SystemRoot || 'C:\\Windows';
    const icaclsExe = join(sysRoot, 'System32', 'icacls.exe');
    const aclRes = spawnSync(
      existsSync(icaclsExe) ? icaclsExe : 'icacls.exe',
      [
        privDir,
        '/inheritance:r',
        '/grant:r',
        '*S-1-5-18:(OI)(CI)F',
        '*S-1-5-32-544:(OI)(CI)F',
        `*${userSid}:(OI)(CI)F`,
      ],
      { env, encoding: 'utf8', windowsHide: true, timeout: 5000 },
    );
    if (
      aclRes.status !== 0 ||
      readdirSync(privDir).length !== 0 ||
      !verifyPrivateWindowsDirAcl(privDir, userSid, env)
    ) {
      try {
        rmdirSync(privDir);
      } catch {}
      return '';
    }
    if (metaFile) writeJsonAtomic(metaFile, { kind: 'programdata', dir: privDir, sid: userSid }, 0o600);
    return privDir;
  } catch {
    try {
      rmdirSync(privDir);
    } catch {}
    return '';
  }
}

export function buildWindowsCmdBatchContent(executable, inlineEval, { launcherDir = '' } = {}) {
  const exe = String(executable || '').trim();
  if (!exe || /["\r\n&|<>^%]/.test(exe) || /[\\/]$/.test(exe)) {
    throw new Error('Invalid Node.js executable path for Windows command.');
  }
  const evalCode = String(inlineEval || '').trim();
  if (!evalCode || /["\r\n%]/.test(evalCode) || /\\$/.test(evalCode)) {
    throw new Error('Invalid inline Node.js script for Windows batch launcher.');
  }

  let batchExe = exe;
  if (!/^[\x20-\x7E]+$/.test(batchExe) && launcherDir && process.platform === 'win32') {
    try {
      const targetDir = dirname(exe);
      const juncDir = join(launcherDir, 'node-rt');
      let reuse = false;
      if (lstatSync(juncDir, { throwIfNoEntry: false })) {
        try {
          reuse = realpathSync(juncDir).toLowerCase() === realpathSync(targetDir).toLowerCase();
        } catch {
          reuse = false;
        }
        if (!reuse) unlinkJunctionSafe(juncDir);
      }
      if (!reuse) {
        symlinkSync(targetDir, juncDir, 'junction');
      }
      const candidateExe = join(juncDir, basename(exe));
      if (existsSync(candidateExe) && /^[\x20-\x7E]+$/.test(candidateExe)) {
        batchExe = candidateExe;
      }
    } catch {
      // Fall back to saved/restored UTF-8 codepage wrapper below.
    }
  }

  if (/^[\x20-\x7E]+$/.test(batchExe)) {
    return [
      '@echo off',
      'setlocal DisableDelayedExpansion',
      `"${batchExe}" -e "${evalCode}"`,
      'exit /b %ERRORLEVEL%',
      '',
    ].join('\r\n');
  }
  return [
    '@echo off',
    'setlocal DisableDelayedExpansion',
    'set "_AGYF_CP="',
    'for /f "tokens=2 delims=:." %%a in (\'chcp\') do set "_AGYF_CP=%%a"',
    'chcp 65001 >nul',
    `"${batchExe}" -e "${evalCode}"`,
    'set "_AGYF_RC=%ERRORLEVEL%"',
    'if defined _AGYF_CP chcp %_AGYF_CP% >nul',
    'exit /b %_AGYF_RC%',
    '',
  ].join('\r\n');
}

export function writeWindowsCmdLauncher({
  home = '',
  env = process.env,
  targetDir = '',
  fileName,
  executable,
  inlineEval,
} = {}) {
  if (!/^[A-Za-z0-9_.-]+\.cmd$/.test(String(fileName || ''))) {
    throw new Error(`Invalid Windows launcher filename: ${fileName}`);
  }
  const dir =
    targetDir && isSafeWinCmdPath(targetDir)
      ? (() => {
          try {
            mkdirSync(targetDir, { recursive: true });
            return targetDir;
          } catch {
            return '';
          }
        })()
      : resolveWindowsLauncherDir({ home, env });
  if (!dir) {
    return buildWindowsNodeInvocation(executable, `-e "${inlineEval}"`);
  }
  const content = buildWindowsCmdBatchContent(executable, inlineEval, { launcherDir: dir });
  const joiner = process.platform === 'win32' || dir.includes('\\') ? pathWin32.join : join;
  const cmdPath = joiner(dir, fileName);
  const tmpPath = `${cmdPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o700 });
  try {
    renameSync(tmpPath, cmdPath);
  } catch {
    writeFileSync(cmdPath, content, { encoding: 'utf8', mode: 0o700 });
    try {
      rmSync(tmpPath, { force: true });
    } catch {}
  }
  return cmdPath;
}

export function removeWindowsCmdLaunchers({ home = homedir(), env = process.env, fileNames = [] } = {}) {
  const metaFile = home ? winLauncherMetaPath(home) : '';
  const meta = metaFile ? readJsonSafe(metaFile) : null;
  const dirs = new Set();
  if (home) dirs.add(join(home, '.config', 'agy-family', 'bin'));
  if (meta?.dir) dirs.add(meta.dir);

  for (const dir of dirs) {
    if (!dir || !existsSync(dir)) continue;
    for (const name of fileNames) {
      try {
        rmSync(join(dir, name), { force: true });
      } catch {}
    }
    try {
      const remaining = readdirSync(dir);
      const hasCmd = remaining.some((n) => n.toLowerCase().endsWith('.cmd'));
      if (!hasCmd) {
        unlinkJunctionSafe(join(dir, 'node-rt'));
      }
    } catch {}
  }

  const primaryBin = home ? join(home, '.config', 'agy-family', 'bin') : '';
  if (primaryBin) {
    try {
      if (existsSync(primaryBin) && readdirSync(primaryBin).length === 0) {
        rmdirSync(primaryBin);
      }
    } catch {}
  }

  if (meta?.dir) {
    try {
      if (meta.kind === 'short83') {
        if (!existsSync(primaryBin) && metaFile && existsSync(metaFile)) {
          rmSync(metaFile, { force: true });
        }
      } else if (meta.kind === 'programdata' || meta.kind === 'private') {
        if (existsSync(meta.dir) && readdirSync(meta.dir).length === 0) {
          rmdirSync(meta.dir);
          if (metaFile && existsSync(metaFile)) rmSync(metaFile, { force: true });
        }
      }
    } catch {}
  }
}

export function buildWindowsNodeInvocation(executable, argsTail) {
  const exe = String(executable || '').trim();
  if (!exe || /["\r\n&|<>^%]/.test(exe)) {
    throw new Error('Invalid Node.js executable path for Windows command.');
  }
  return /\s/.test(exe) ? `call "${exe}" ${argsTail}` : `${exe} ${argsTail}`;
}

// On macOS process.execPath can be a versioned Homebrew Cellar path.
// Pin a stable absolute path only when it resolves to the very same binary.
export function stableHookExecutable(executable, platform = process.platform) {
  if (platform !== 'darwin' || typeof executable !== 'string') return executable;
  const match = executable.match(/^(\/.+)\/Cellar\/(node(?:@\d+)?)\/\d[\w.-]*\/bin\/node$/);
  if (!match) return executable;
  const [, prefix, formula] = match;
  const linked = join(prefix, 'bin', 'node');
  const opt = join(prefix, 'opt', formula, 'bin', 'node');
  for (const candidate of formula === 'node' ? [linked, opt] : [opt, linked]) {
    try {
      if (realpathSync(candidate) === realpathSync(executable)) return candidate;
    } catch {
      // Unlinked and keg-only installations may not have both aliases.
    }
  }
  return executable;
}

export function buildStatusLineTapCommand(executable, cliPath, platform = process.platform, { home = '', env = process.env } = {}) {
  if (platform === 'win32') {
    const encoded = Buffer.from(winPathToFileUrlHref(cliPath)).toString('base64');
    const inlineEval = `process.argv=['node','agy-family','hook-run','statusline'];import(Buffer.from('${encoded}','base64').toString())`;
    if (home) {
      return writeWindowsCmdLauncher({
        home,
        env,
        fileName: 'agy-family-hook-run-statusline.cmd',
        executable,
        inlineEval,
      });
    }
    return buildWindowsNodeInvocation(executable, `-e "${inlineEval}"`);
  }
  return `${shQuote(stableHookExecutable(executable, platform))} ${shQuote(cliPath)} hook-run statusline`;
}

export function isManagedStatusLineCommand(cmd) {
  const s = String(cmd || '');
  if (s.includes('agy-family') && s.includes('statusline')) return true;
  // Also recognize legacy broken v0.6–v0.7.10 Windows statusLine commands (where cliPath was Base64-encoded
  // and `process.argv.push(...)` omitted `'agy-family'`) so `update`, `hook on`, and `uninstall` auto-heal them.
  if (s.includes("process.argv.push('hook-run','statusline')") && s.includes('Buffer.from(')) return true;
  return false;
}

export function installStatusLineTap({
  executable = process.execPath,
  cliPath,
  home = homedir(),
  platform = process.platform,
  env = process.env,
} = {}) {
  const settingsFile = agyCliSettingsPath(home);
  const chainFile = statusLineChainPath(home);
  const existingSettings = readJsonSafe(settingsFile) || {};
  const existingSl = existingSettings.statusLine && typeof existingSettings.statusLine === 'object' ? existingSettings.statusLine : null;

  let chainedCommand = '';
  if (existingSl && typeof existingSl.command === 'string' && existingSl.command.trim() && !isManagedStatusLineCommand(existingSl.command)) {
    chainedCommand = existingSl.command.trim();
    writeJsonAtomic(
      chainFile,
      {
        command: chainedCommand,
        enabled: existingSl.enabled !== false,
        type: existingSl.type || 'command',
        savedAt: Date.now(),
      },
      0o600,
    );
  } else {
    const savedChain = readJsonSafe(chainFile);
    if (savedChain?.command) {
      if (isManagedStatusLineCommand(savedChain.command)) {
        // Auto-heal self-chained statusline-chain.json written by legacy broken Windows installs.
        if (existsSync(chainFile)) rmSync(chainFile, { force: true });
      } else {
        chainedCommand = String(savedChain.command);
      }
    }
  }

  const tapCommand = buildStatusLineTapCommand(executable, cliPath, platform, { home, env });
  const nextSettings = {
    ...existingSettings,
    statusLine: {
      type: 'command',
      command: tapCommand,
      enabled: true,
    },
  };
  writeJsonAtomic(settingsFile, nextSettings, 0o600);

  return {
    settingsFile,
    tapCommand,
    chained: Boolean(chainedCommand),
    chainedCommand,
  };
}

export function uninstallStatusLineTap({ home = homedir(), env = process.env } = {}) {
  const settingsFile = agyCliSettingsPath(home);
  const chainFile = statusLineChainPath(home);
  const settings = readJsonSafe(settingsFile);
  const chain = readJsonSafe(chainFile);
  let restored = false;

  if (settings && typeof settings === 'object') {
    const curCmd = settings.statusLine?.command || '';
    if (isManagedStatusLineCommand(curCmd)) {
      const next = { ...settings };
      if (chain?.command && !isManagedStatusLineCommand(chain.command)) {
        next.statusLine = {
          type: chain.type || 'command',
          command: chain.command,
          enabled: chain.enabled !== false,
        };
      } else {
        delete next.statusLine;
      }
      writeJsonAtomic(settingsFile, next, 0o600);
      restored = true;
    }
  }
  if (existsSync(chainFile)) rmSync(chainFile, { force: true });
  removeWindowsCmdLaunchers({ home, env, fileNames: ['agy-family-hook-run-statusline.cmd'] });
  return { restored, hadChained: Boolean(chain?.command && !isManagedStatusLineCommand(chain.command)) };
}

export function inspectStatusLineTap({ home = homedir() } = {}) {
  const settings = readJsonSafe(agyCliSettingsPath(home));
  const chain = readJsonSafe(statusLineChainPath(home));
  const cmd = settings?.statusLine?.command || '';
  return {
    installed: isManagedStatusLineCommand(cmd),
    enabled: Boolean(settings?.statusLine?.enabled !== false && isManagedStatusLineCommand(cmd)),
    chained: Boolean(chain?.command && !isManagedStatusLineCommand(chain.command)),
  };
}

export function formatCompactStatusLineOutput(quota) {
  if (!quota || !quota.buckets) return '';
  const tier = (quota.planTier || '').replace(/^Google AI\s+/i, '').trim() || 'AGY';
  const g5 = quota.buckets['gemini-5h']?.remainingFraction;
  const gw = quota.buckets['gemini-weekly']?.remainingFraction;
  const parts = [tier];
  if (g5 !== undefined) parts.push(`G5h ${Math.round(g5 * 100)}%`);
  if (gw !== undefined) parts.push(`Wk ${Math.round(gw * 100)}%`);
  return parts.join(' · ');
}

export async function pushMasterQuotaToServer({
  url,
  adminKey,
  quota,
  fetchFn = globalThis.fetch,
  timeoutMs = 15_000,
} = {}) {
  const base = normalizeBaseUrl(url);
  if (!adminKey) throw new Error('Admin Key is required to push master subscription quota.');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(`${base}/api/admin/master-quota`, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Key': String(adminKey).trim(),
      },
      body: JSON.stringify(quota),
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
      const err = new Error(json?.error || `HTTP ${res.status}: ${text.slice(0, 160)}`);
      err.status = res.status;
      if (json?.code) err.code = String(json.code);
      throw err;
    }
    return json;
  } finally {
    clearTimeout(timer);
  }
}

export function formatResetCountdown(resetAtMs, now = Date.now()) {
  if (!resetAtMs || !Number.isFinite(resetAtMs) || resetAtMs <= now) return '';
  const mins = Math.ceil((resetAtMs - now) / 60_000);
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const remM = mins % 60;
  if (h < 24) return remM > 0 ? `${h}h${remM}m` : `${h}h`;
  const d = Math.floor(h / 24);
  const remH = h % 24;
  return remH > 0 ? `${d}d${remH}h` : `${d}d`;
}

export function quotaProbeStatePath(home = homedir()) {
  return join(home, '.config', 'agy-family', 'last-quota-probe.json');
}

function isExecutableFile(fp, platform = process.platform) {
  if (!fp || !isAbsolute(fp) || !existsSync(fp)) return false;
  try {
    if (!statSync(fp).isFile()) return false;
    if (platform === 'win32') return true;
    accessSync(fp, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function getEnvValueCaseInsensitive(env, name) {
  if (!env || typeof env !== 'object') return '';
  if (env[name] !== undefined) return String(env[name] || '');
  const lower = name.toLowerCase();
  for (const k of Object.keys(env)) {
    if (k.toLowerCase() === lower) return String(env[k] || '');
  }
  return '';
}

// No board keys or internal sync state should be inherited by agy or its plugins.
export function agyChildEnv({ home, env, platform, interactive = false, profile = null }) {
  const childEnv = profile
    ? quotaProfileEnv(env, profile.dir, platform)
    : Object.fromEntries(Object.entries(env).filter(([key]) => !/^AGY_FAMILY_/i.test(key)));
  return {
    ...childEnv,
    ...(profile ? {} : platform === 'win32' ? { USERPROFILE: home } : { HOME: home }),
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    ...(!interactive ? { BROWSER: 'false', NO_COLOR: '1' } : {}),
  };
}

function withPrependedPath(env, extraDirs, platform = process.platform) {
  const sep = platform === 'win32' ? ';' : ':';
  const next = { ...(env || {}) };
  let pathKey = 'PATH';
  for (const k of Object.keys(next)) {
    if (k.toLowerCase() === 'path') {
      pathKey = k;
      break;
    }
  }
  const existing = String(next[pathKey] || '')
    .split(sep)
    .filter(Boolean);
  const merged = [];
  const seen = new Set();
  for (const d of [...extraDirs, ...existing]) {
    if (!d) continue;
    const norm = platform === 'win32' ? d.toLowerCase() : d;
    if (seen.has(norm)) continue;
    seen.add(norm);
    merged.push(d);
  }
  next[pathKey] = merged.join(sep);
  return next;
}

export function resolveAgyCliBinary({
  home = homedir(), env = process.env, platform = process.platform, allowConPtyShim = false,
} = {}) {
  const override = getEnvValueCaseInsensitive(env, 'AGY_BIN').trim();
  if (override) return isExecutableFile(override, platform) ? override : null;
  const sep = platform === 'win32' ? ';' : ':';
  const name = platform === 'win32' ? 'agy.exe' : 'agy';
  const localAppData = getEnvValueCaseInsensitive(env, 'LOCALAPPDATA') || join(home, 'AppData', 'Local');
  const searchDirs = [
    join(home, '.local', 'bin'),
    join(home, '.gemini', 'bin'),
    join(home, '.gemini', 'antigravity-cli', 'bin'),
    ...(platform === 'win32'
      ? [
          join(localAppData, 'agy', 'bin'),
          join(localAppData, 'Programs', 'antigravity'),
          join(localAppData, 'Programs', 'Antigravity'),
          join(localAppData, 'Programs', 'Antigravity', 'bin'),
          join(localAppData, 'antigravity-cli'),
          join(localAppData, 'Google', 'Antigravity'),
        ]
      : platform === 'darwin'
        ? ['/opt/homebrew/bin', '/usr/local/bin']
        : ['/usr/local/bin', '/usr/bin']),
    ...getEnvValueCaseInsensitive(env, 'PATH')
      .split(sep)
      .map(d => d.replace(/^"|"$/g, ''))
      .filter(Boolean),
  ];
  const seen = new Set();
  let shim = null;
  for (const dir of searchDirs) {
    const key = platform === 'win32' ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);
    const candidate = join(dir, name);
    if (isExecutableFile(candidate, platform)) return candidate;
    // Only the legacy ConPTY runner understands command launchers. Always
    // prefer a native executable, including one in a later search directory.
    if (!shim && platform === 'win32' && allowConPtyShim) {
      shim = ['agy.cmd', 'agy.bat'].map(file => join(dir, file)).find(file => isExecutableFile(file, platform)) || null;
    }
  }
  return shim;
}

export function resolvePython3Binary({ env = process.env, platform = process.platform } = {}) {
  if (platform === 'win32') return null;
  const override = getEnvValueCaseInsensitive(env, 'PYTHON3_BIN').trim();
  if (override && isExecutableFile(override, platform)) return override;
  const candidates = [
    ...getEnvValueCaseInsensitive(env, 'PATH')
      .split(':')
      .filter(Boolean)
      .map((d) => join(d, 'python3')),
    '/usr/bin/python3',
    '/opt/homebrew/bin/python3',
    '/usr/local/bin/python3',
  ];
  const seen = new Set();
  for (const fp of candidates) {
    if (seen.has(fp)) continue;
    seen.add(fp);
    if (isExecutableFile(fp, platform)) return fp;
  }
  return null;
}

export function isQuotaSnapshotFresh(quota, now, minAgeMs = DEFAULT_QUOTA_PROBE_MIN_AGE_MS, profile = null) {
  const entries = Object.values(quota?.buckets || {});
  // A busy native statusLine may continuously refresh just one pool. Give the
  // saved login a chance to supply the rest, then honor its own partial result.
  if (profile && entries.length < QUOTA_WINDOWS.length &&
      !entries.some(b => b.source === 'agy-profile-statusline' || b.source === 'agy-profile-usage')) return false;
  return entries.length > 0 && entries.every(b => {
    const age = now - b.observedAt;
    return age >= 0 && age < minAgeMs &&
      !(b.resetTime && Date.parse(b.resetTime) <= now && b.remainingFraction < 1);
  });
}

/**
 * Decide whether this device should run a zero-token headless `agy --settings` statusLine startup probe
 * to refresh live 5h/weekly subscription quota even when members only use Desktop IDE (never opening CLI).
 * Supports macOS (system expect), Linux/POSIX (python3), and Windows 10/11 (ConPTY).
 */
export function shouldAutoProbeQuota({
  home = homedir(),
  profile = null,
  expectedEmailHash = '',
  loginHash = '',
  minAgeMs = DEFAULT_QUOTA_PROBE_MIN_AGE_MS,
  backoffMs = DEFAULT_QUOTA_PROBE_BACKOFF_MS,
  now = Date.now(),
  force = false,
  platform = process.platform,
  env = process.env,
} = {}) {
  if (platform !== 'darwin' && platform !== 'linux' && platform !== 'win32') {
    return { shouldProbe: false, reason: 'unsupported-platform' };
  }

  const verified = normalizeSha256Hex(loginHash);
  const localHint = verified
    ? { emailHash: verified, source: 'agy-login' }
    : readLocalActiveEmailHint({ home, platform, env, now });
  const cleanExpected = normalizeSha256Hex(expectedEmailHash);

  if (platform !== 'win32') {
    if (!localHint?.emailHash || (!verified && localHint.source !== 'cli-token' && !force)) {
      return { shouldProbe: false, reason: 'no-cli-login' };
    }
    if (cleanExpected && localHint.emailHash !== cleanExpected) {
      return { shouldProbe: false, reason: 'account-mismatch', emailHash: localHint.emailHash };
    }
  } else {
    // On Windows, `agy` CLI may store credentials in Windows Credential Manager without a plaintext token file,
    // so only reject when we positively know the signed-in account does not match.
    if (localHint?.emailHash && cleanExpected && localHint.emailHash !== cleanExpected) {
      return { shouldProbe: false, reason: 'account-mismatch', emailHash: localHint.emailHash };
    }
  }

  const agyBin = resolveAgyCliBinary({ home, env, platform, allowConPtyShim: !profile });
  if (!agyBin) {
    return { shouldProbe: false, reason: 'agy-not-found', emailHash: localHint?.emailHash || '' };
  }

  let python3Bin = null;
  let expectBin = null;
  let powershellBin = null;
  if (platform === 'win32') {
    powershellBin = resolvePowerShellBinary({ env, platform });
    if (!powershellBin) {
      return { shouldProbe: false, reason: 'powershell-not-found', emailHash: localHint?.emailHash || '' };
    }
  } else if (platform === 'darwin' && process.platform === 'darwin' &&
             !env.PYTHON3_BIN && isExecutableFile('/usr/bin/expect', platform)) {
    // /usr/bin/python3 can be a developer tools installer stub on a fresh Mac.
    expectBin = '/usr/bin/expect';
  } else {
    python3Bin = resolvePython3Binary({ env, platform });
    if (!python3Bin) {
      return { shouldProbe: false, reason: 'python3-not-found', emailHash: localHint?.emailHash || '' };
    }
  }

  const cacheAccountKey = localHint?.emailHash || cleanExpected || '';
  if (!force) {
    const slot = extractLocalSubscriptionQuota({ home, expectedEmailHash: cacheAccountKey, now });
    if (isQuotaSnapshotFresh(slot, now, minAgeMs, profile)) {
      return { shouldProbe: false, reason: 'cache-fresh', ageMs: now - slot.observedAt, emailHash: cacheAccountKey };
    }
    const probeState = readJsonSafe(quotaProbeStatePath(profile?.dir || home));
    const lastAttempt = Number(probeState?.lastAttemptAt || 0);
    if (lastAttempt > 0 && lastAttempt <= now && now - lastAttempt < backoffMs) {
      return { shouldProbe: false, reason: 'backoff', ageMs: now - lastAttempt, emailHash: cacheAccountKey };
    }
  }

  return {
    shouldProbe: true,
    reason: force ? 'forced' : 'stale-cache',
    agyBin,
    expectBin,
    python3Bin,
    powershellBin,
    emailHash: cacheAccountKey,
  };
}

// Fixed Tcl source with paths passed as argv. Never send keystrokes or store
// terminal output. -N and -n keep both global and user expect startup files off.
const PTY_PROBE_EXPECT = `
log_user 0
lassign $argv agy settings output seconds
spawn -noecho $agy --settings $settings
set pid [exp_pid]
set deadline [expr {[clock seconds] + $seconds}]
while {[clock seconds] < $deadline && ![file exists $output]} {
  expect -timeout 0 {
    eof {break}
    -re {.+} {}
    timeout {after 100}
  }
}
catch {exec /bin/kill -TERM $pid}
catch close
catch {wait -nowait}
`;

const PTY_PROBE_PY = [
  'import json, os, pty, select, signal, subprocess, sys, time',
  'agy_bin, settings_file, out_file, timeout_s = sys.argv[1], sys.argv[2], sys.argv[3], float(sys.argv[4])',
  'master, slave = pty.openpty()',
  'env = os.environ.copy()',
  'env["TERM"] = "xterm-256color"',
  'p = subprocess.Popen([agy_bin, "--settings", settings_file], stdin=slave, stdout=slave, stderr=slave, env=env, close_fds=True, start_new_session=True)',
  'os.close(slave)',
  't0 = time.time()',
  'got_quota_at = None',
  'try:',
  '    while time.time() - t0 < timeout_s:',
  '        if p.poll() is not None:',
  '            break',
  '        r, _, _ = select.select([master], [], [], 0.2)',
  '        if r:',
  '            try:',
  '                os.read(master, 4096)',
  '            except OSError:',
  '                break',
  '        if os.path.exists(out_file) and os.path.getsize(out_file) > 2:',
  '            try:',
  '                with open(out_file, "r", encoding="utf-8") as fh:',
  '                    d = json.load(fh)',
  '                if isinstance(d, dict) and isinstance(d.get("quota"), dict) and len(d["quota"]) > 0:',
  '                    if got_quota_at is None:',
  '                        got_quota_at = time.time()',
  '                    if d.get("plan_tier") or (time.time() - got_quota_at) >= 1.5:',
  '                        break',
  '            except Exception:',
  '                pass',
  'finally:',
  '    try:',
  '        os.killpg(os.getpgid(p.pid), signal.SIGTERM)',
  '    except Exception:',
  '        try:',
  '            p.terminate()',
  '        except Exception:',
  '            pass',
  '    try:',
  '        p.wait(timeout=2)',
  '    except Exception:',
  '        try:',
  '            os.killpg(os.getpgid(p.pid), signal.SIGKILL)',
  '        except Exception:',
  '            try:',
  '                p.kill()',
  '            except Exception:',
  '                pass',
  '    try:',
  '        os.close(master)',
  '    except Exception:',
  '        pass',
].join('\n');

// Strict C# 5.0 (Windows PowerShell 5.1 + pwsh compatible) Win32 ConPTY runner:
// launches `agy --settings <file>` inside a hidden pseudo-console with zero window flash,
// drains output on a background thread, exits as soon as quota + plan_tier arrive, and cleans up process tree.
export const WIN_CONPTY_PROBE_PS1 = [
  'param(',
  '  [string]$AgyBin,',
  '  [string]$SettingsFile,',
  '  [string]$OutFile,',
  '  [double]$TimeoutSec = 14',
  ')',
  '$ErrorActionPreference = "SilentlyContinue"',
  '$env:TERM = "xterm-256color"',
  "if (-not ([System.Management.Automation.PSTypeName]'AgyFamilyConPty').Type) {",
  "  $cs = @'",
  'using System;',
  'using System.Diagnostics;',
  'using System.Runtime.InteropServices;',
  'using System.Text;',
  'using System.Threading;',
  'public static class AgyFamilyConPty {',
  '  [StructLayout(LayoutKind.Sequential)]',
  '  public struct COORD { public short X; public short Y; }',
  '  [StructLayout(LayoutKind.Sequential)]',
  '  public struct SECURITY_ATTRIBUTES { public int nLength; public IntPtr lpSecurityDescriptor; public bool bInheritHandle; }',
  '  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]',
  '  public struct STARTUPINFO {',
  '    public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;',
  '    public int dwX; public int dwY; public int dwXSize; public int dwYSize;',
  '    public int dwXCountChars; public int dwYCountChars; public int dwFillAttribute; public int dwFlags;',
  '    public short wShowWindow; public short cbReserved2; public IntPtr lpReserved2;',
  '    public IntPtr hStdInput; public IntPtr hStdOutput; public IntPtr hStdError;',
  '  }',
  '  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]',
  '  public struct STARTUPINFOEX { public STARTUPINFO StartupInfo; public IntPtr lpAttributeList; }',
  '  [StructLayout(LayoutKind.Sequential)]',
  '  public struct PROCESS_INFORMATION { public IntPtr hProcess; public IntPtr hThread; public int dwProcessId; public int dwThreadId; }',
  '  [DllImport("kernel32.dll", SetLastError = true)]',
  '  public static extern bool CreatePipe(out IntPtr hReadPipe, out IntPtr hWritePipe, ref SECURITY_ATTRIBUTES lpPipeAttributes, int nSize);',
  '  [DllImport("kernel32.dll", SetLastError = true)]',
  '  public static extern int CreatePseudoConsole(COORD size, IntPtr hInput, IntPtr hOutput, uint dwFlags, out IntPtr phPC);',
  '  [DllImport("kernel32.dll", SetLastError = true)]',
  '  public static extern void ClosePseudoConsole(IntPtr hPC);',
  '  [DllImport("kernel32.dll", SetLastError = true)]',
  '  public static extern bool InitializeProcThreadAttributeList(IntPtr lpAttributeList, int dwAttributeCount, int dwFlags, ref IntPtr lpSize);',
  '  [DllImport("kernel32.dll", SetLastError = true)]',
  '  public static extern bool UpdateProcThreadAttribute(IntPtr lpAttributeList, uint dwFlags, IntPtr Attribute, IntPtr lpValue, IntPtr cbSize, IntPtr lpPreviousValue, IntPtr lpReturnSize);',
  '  [DllImport("kernel32.dll", SetLastError = true)]',
  '  public static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);',
  '  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]',
  '  public static extern bool CreateProcessW(string lpApplicationName, StringBuilder lpCommandLine, IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFOEX lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);',
  '  [DllImport("kernel32.dll", SetLastError = true)]',
  '  public static extern bool ReadFile(IntPtr hFile, byte[] lpBuffer, uint nNumberOfBytesToRead, out uint lpNumberOfBytesRead, IntPtr lpOverlapped);',
  '  [DllImport("kernel32.dll", SetLastError = true)]',
  '  public static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);',
  '  [DllImport("kernel32.dll", SetLastError = true)]',
  '  public static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);',
  '  [DllImport("kernel32.dll", SetLastError = true)]',
  '  public static extern bool CloseHandle(IntPtr hObject);',
  '  public static int RunProbe(string cmdLine, string outFile, int timeoutMs) {',
  '    IntPtr inRead = IntPtr.Zero, inWrite = IntPtr.Zero, outRead = IntPtr.Zero, outWrite = IntPtr.Zero;',
  '    IntPtr hPC = IntPtr.Zero, attrList = IntPtr.Zero;',
  '    PROCESS_INFORMATION pi = new PROCESS_INFORMATION();',
  '    bool attrInit = false;',
  '    try {',
  '      SECURITY_ATTRIBUTES sa = new SECURITY_ATTRIBUTES();',
  '      sa.nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES));',
  '      sa.bInheritHandle = false;',
  '      if (!CreatePipe(out inRead, out inWrite, ref sa, 0)) return 1;',
  '      if (!CreatePipe(out outRead, out outWrite, ref sa, 0)) return 2;',
  '      COORD size = new COORD(); size.X = 120; size.Y = 30;',
  '      int hr = CreatePseudoConsole(size, inRead, outWrite, 0, out hPC);',
  '      if (hr != 0 || hPC == IntPtr.Zero) return 3;',
  '      CloseHandle(inRead); inRead = IntPtr.Zero;',
  '      CloseHandle(outWrite); outWrite = IntPtr.Zero;',
  '      IntPtr lpSize = IntPtr.Zero;',
  '      InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref lpSize);',
  '      attrList = Marshal.AllocHGlobal(lpSize);',
  '      if (!InitializeProcThreadAttributeList(attrList, 1, 0, ref lpSize)) return 4;',
  '      attrInit = true;',
  '      if (!UpdateProcThreadAttribute(attrList, 0, new IntPtr(0x00020016), hPC, new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero)) return 5;',
  '      STARTUPINFOEX siEx = new STARTUPINFOEX();',
  '      siEx.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));',
  '      siEx.StartupInfo.dwFlags = 0x00000001;',
  '      siEx.StartupInfo.wShowWindow = 0;',
  '      siEx.lpAttributeList = attrList;',
  '      StringBuilder sb = new StringBuilder(cmdLine);',
  '      if (!CreateProcessW(null, sb, IntPtr.Zero, IntPtr.Zero, false, 0x00080000u, IntPtr.Zero, null, ref siEx, out pi)) return 6;',
  '      IntPtr drainHandle = outRead;',
  '      Thread drainer = new Thread(delegate() {',
  '        byte[] buf = new byte[4096];',
  '        uint read = 0;',
  '        while (ReadFile(drainHandle, buf, (uint)buf.Length, out read, IntPtr.Zero) && read > 0) {}',
  '      });',
  '      drainer.IsBackground = true;',
  '      drainer.Start();',
  '      DateTime deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);',
  '      DateTime? gotQuotaAt = null;',
  '      while (DateTime.UtcNow < deadline) {',
  '        if (WaitForSingleObject(pi.hProcess, 0) == 0u) break;',
  '        if (System.IO.File.Exists(outFile)) {',
  '          try {',
  '            string txt = System.IO.File.ReadAllText(outFile, Encoding.UTF8);',
  '            if (txt.Length > 2 && txt.IndexOf("\\"quota\\"") >= 0) {',
  '              if (!gotQuotaAt.HasValue) gotQuotaAt = DateTime.UtcNow;',
  '              bool hasTier = txt.IndexOf("\\"plan_tier\\":\\"\\"") < 0 && txt.IndexOf("\\"plan_tier\\"") >= 0;',
  '              if (hasTier || (DateTime.UtcNow - gotQuotaAt.Value).TotalMilliseconds >= 1500) break;',
  '            }',
  '          } catch {}',
  '        }',
  '        Thread.Sleep(200);',
  '      }',
  '      return 0;',
  '    } finally {',
  '      if (hPC != IntPtr.Zero) { try { ClosePseudoConsole(hPC); } catch {} }',
  '      if (pi.dwProcessId > 0) {',
  '        try {',
  '          string taskkillPath = System.IO.Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "taskkill.exe");',
  '          ProcessStartInfo k = new ProcessStartInfo(taskkillPath, "/PID " + pi.dwProcessId + " /T /F");',
  '          k.CreateNoWindow = true; k.UseShellExecute = false;',
  '          Process kp = Process.Start(k);',
  '          if (kp != null) { kp.WaitForExit(2000); kp.Dispose(); }',
  '        } catch {}',
  '      }',
  '      if (pi.hProcess != IntPtr.Zero) {',
  '        try { TerminateProcess(pi.hProcess, 0); } catch {}',
  '        try { WaitForSingleObject(pi.hProcess, 1000); } catch {}',
  '        try { CloseHandle(pi.hProcess); } catch {}',
  '      }',
  '      if (pi.hThread != IntPtr.Zero) { try { CloseHandle(pi.hThread); } catch {} }',
  '      if (attrInit && attrList != IntPtr.Zero) { try { DeleteProcThreadAttributeList(attrList); } catch {} }',
  '      if (attrList != IntPtr.Zero) { try { Marshal.FreeHGlobal(attrList); } catch {} }',
  '      if (inRead != IntPtr.Zero) { try { CloseHandle(inRead); } catch {} }',
  '      if (inWrite != IntPtr.Zero) { try { CloseHandle(inWrite); } catch {} }',
  '      if (outRead != IntPtr.Zero) { try { CloseHandle(outRead); } catch {} }',
  '      if (outWrite != IntPtr.Zero) { try { CloseHandle(outWrite); } catch {} }',
  '    }',
  '  }',
  '}',
  "'@",
  '  Add-Type -TypeDefinition $cs -Language CSharp',
  '}',
  'if ($AgyBin -match "[\\r\\n\\x00`"&|<>^%]" -or $SettingsFile -match "[\\r\\n\\x00`"&|<>^%]") { exit 2 }',
  '$cmdExe = Join-Path ([Environment]::GetFolderPath([Environment+SpecialFolder]::System)) "cmd.exe"',
  'if ($AgyBin -match "\\.(cmd|bat)$") {',
  '  $cmdLine = "`"" + $cmdExe + "`" /d /c `"`"" + $AgyBin + "`" --settings `"" + $SettingsFile + "`"`""',
  '} else {',
  '  $cmdLine = "`"" + $AgyBin + "`" --settings `"" + $SettingsFile + "`""',
  '}',
  '[void][AgyFamilyConPty]::RunProbe($cmdLine, $OutFile, [int]([Math]::Max(5, $TimeoutSec) * 1000))',
].join('\r\n');

/**
 * Run a zero-token, zero-conversation startup probe against the official `agy` CLI using `--settings <file>`
 * (never touches user's settings.json, never sends a prompt, never reads or transmits OAuth secrets).
 * Captures fresh live `quota` + `plan_tier` + `email` into `~/.config/agy-family/quota-cache.json`.
 */
export async function probeLiveQuotaViaAgyCli({
  home = homedir(),
  profile = null,
  expectedEmailHash = '',
  loginHash = '',
  force = false,
  minAgeMs = DEFAULT_QUOTA_PROBE_MIN_AGE_MS,
  backoffMs = DEFAULT_QUOTA_PROBE_BACKOFF_MS,
  timeoutMs = 14_000,
  now = Date.now(),
  platform = process.platform,
  env = process.env,
  executable = process.execPath,
  probeRunner = null,
} = {}) {
  const revoked = () => profile && !isCurrentQuotaProfile(home, profile);
  const cancelled = { captured: false, matchedMaster: false, quota: null, reason: 'account-changed' };
  if (revoked()) return { ...cancelled, probed: false };
  const decision = shouldAutoProbeQuota({
    home,
    profile,
    expectedEmailHash,
    loginHash,
    minAgeMs,
    backoffMs,
    now,
    force,
    platform,
    env,
  });
  if (!decision.shouldProbe) {
    return { probed: false, captured: false, matchedMaster: false, quota: null, reason: decision.reason };
  }

  const stateFile = quotaProbeStatePath(profile?.dir || home);
  const prevState = readJsonSafe(stateFile) || {};
  try {
    writeJsonAtomic(
      stateFile,
      {
        ...prevState,
        lastAttemptAt: now,
        pid: process.pid,
      },
      0o600,
    );
  } catch {}

  let capturedPayload = null;
  let tmpDir = '';
  let probeCmdCleanupPath = '';
  const childEnv = withPrependedPath(
    { ...agyChildEnv({ home, env, platform, profile }), TERM: 'xterm-256color' },
    platform === 'win32'
      ? [dirname(decision.agyBin), dirname(executable)]
      : [dirname(decision.agyBin), dirname(executable), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'],
    platform,
  );
  try {
    if (typeof probeRunner === 'function') {
      capturedPayload = await probeRunner({
        env: childEnv,
        agyBin: decision.agyBin,
        expectBin: decision.expectBin,
        python3Bin: decision.python3Bin,
        powershellBin: decision.powershellBin,
        timeoutMs,
      });
    } else {
      tmpDir = mkdtempSync(join(tmpdir(), 'agy-family-probe-'));
      try {
        chmodSync(tmpDir, 0o700);
      } catch {}
      const outFile = join(tmpDir, 'quota.json');
      const capScript = join(tmpDir, 'cap.mjs');
      const settingsFile = join(tmpDir, 'settings.json');
      writeFileSync(
        capScript,
        `import fs from 'node:fs';\n` +
          `const chunks = [];\n` +
          `for await (const c of process.stdin) chunks.push(c);\n` +
          `const raw = Buffer.concat(chunks).toString('utf8').trim();\n` +
          `if (!raw) process.exit(0);\n` +
          `try {\n` +
          `  const j = JSON.parse(raw);\n` +
          `  if (j && typeof j.quota === 'object' && Object.keys(j.quota).length > 0) {\n` +
          `    const data = JSON.stringify({ email: j.email || '', plan_tier: j.plan_tier || '', quota: j.quota });\n` +
          `    const tmp = ${JSON.stringify(outFile)} + '.tmp';\n` +
          `    fs.writeFileSync(tmp, data, { mode: 0o600 });\n` +
          `    try { fs.renameSync(tmp, ${JSON.stringify(outFile)}); } catch { fs.writeFileSync(${JSON.stringify(outFile)}, data, { mode: 0o600 }); try { fs.unlinkSync(tmp); } catch {} }\n` +
          `  }\n` +
          `} catch {}\n`,
        { encoding: 'utf8', mode: 0o700 },
      );

      // On Windows `agy` runs statusLine via Go `exec.Command("cmd", "/c", command)`, whose `syscall.EscapeArg`
      // escapes `"` into `\"` (breaking `cmd.exe /c` when paths have spaces or `-e "..."` quotes, #48).
      // Emit a zero-quote, space-free `.cmd` launcher instead.
      let statusLineCmd;
      if (platform === 'win32') {
        const encodedCap = Buffer.from(winPathToFileUrlHref(capScript)).toString('base64');
        const inlineCap = `import(Buffer.from('${encodedCap}','base64').toString())`;
        const useTmpDirectly = isSafeWinCmdPath(tmpDir);
        statusLineCmd = writeWindowsCmdLauncher({
          home,
          env: childEnv,
          ...(useTmpDirectly ? { targetDir: tmpDir } : {}),
          fileName: useTmpDirectly
            ? 'agy-family-probe-cap.cmd'
            : `agy-family-probe-${randomBytes(6).toString('hex')}.cmd`,
          executable,
          inlineEval: inlineCap,
        });
        if (!useTmpDirectly && statusLineCmd.endsWith('.cmd')) {
          probeCmdCleanupPath = statusLineCmd;
        }
      } else {
        statusLineCmd = `${shQuote(executable)} ${shQuote(capScript)}`;
      }
      writeFileSync(
        settingsFile,
        JSON.stringify({
          statusLine: {
            type: 'command',
            command: statusLineCmd,
            enabled: true,
          },
        }),
        { encoding: 'utf8', mode: 0o600 },
      );

      const timeoutSec = Math.max(5, Math.min(25, Math.round(timeoutMs / 1000)));
      await new Promise((resolveDone) => {
        let child;
        if (platform === 'win32') {
          const psFile = join(tmpDir, 'probe.ps1');
          writeFileSync(psFile, WIN_CONPTY_PROBE_PS1, 'utf8');
          child = spawn(
            decision.powershellBin,
            [
              '-NoProfile',
              '-NonInteractive',
              '-WindowStyle',
              'Hidden',
              '-ExecutionPolicy',
              'Bypass',
              '-File',
              psFile,
              '-AgyBin',
              decision.agyBin,
              '-SettingsFile',
              settingsFile,
              '-OutFile',
              outFile,
              '-TimeoutSec',
              String(timeoutSec),
            ],
            {
              cwd: tmpDir,
              env: childEnv,
              stdio: ['ignore', 'ignore', 'ignore'],
              windowsHide: true,
            },
          );
        } else if (decision.expectBin) {
          const expectFile = join(tmpDir, 'probe.exp');
          writeFileSync(expectFile, PTY_PROBE_EXPECT, { mode: 0o600 });
          child = spawn(decision.expectBin, [
            '-N', '-n', '-f', expectFile, decision.agyBin, settingsFile, outFile, String(timeoutSec),
          ], { cwd: tmpDir, env: childEnv, stdio: 'ignore' });
        } else {
          child = spawn(decision.python3Bin, ['-c', PTY_PROBE_PY, decision.agyBin, settingsFile, outFile, String(timeoutSec)], {
            cwd: tmpDir,
            env: childEnv,
            stdio: ['ignore', 'ignore', 'ignore'],
          });
        }
        // On Windows, PowerShell startup + C# Add-Type compilation (under Defender / CI contention)
        // runs before RunProbe()'s own internal timeout begins, so reserve extra headroom for hardKill.
        const hardKillMs = platform === 'win32' ? timeoutMs + 10_000 : timeoutMs + 4_000;
        const hardKill = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {}
          resolveDone();
        }, hardKillMs);
        hardKill.unref?.();
        child.on('error', () => {
          clearTimeout(hardKill);
          resolveDone();
        });
        child.on('close', () => {
          clearTimeout(hardKill);
          resolveDone();
        });
      });

      capturedPayload = readJsonSafe(outFile);
    }

    // On logout, skip both the quota cache and the state file inside the
    // old profile, including when the terminal returned no payload.
    if (revoked()) return { ...cancelled, probed: true };
    if (capturedPayload && typeof capturedPayload === 'object' && capturedPayload.quota) {
      const doneNow = typeof probeRunner === 'function' ? now : Date.now();
      const hash = hashEmailSha256(capturedPayload.email);
      const expected = normalizeSha256Hex(expectedEmailHash) || normalizeSha256Hex(loginHash);
      const session = !profile && readRecentCliSession({ home, now: Math.max(Date.now(), doneNow) });
      const changed = session && session.observedAt >= now && session.emailHash !== hash;
      const rejected = !hash ? 'email-unknown' : expected && hash !== expected ? 'account-mismatch' : changed ? 'account-changed' : '';
      const source = profile ? 'agy-profile-statusline' : 'agy-family-statusline';
      const ingested = rejected ? {} : ingestStatusLineQuotaPayload(capturedPayload, { home, now: doneNow, source });
      const reason = rejected || (ingested.captured ? 'captured' : 'empty-quota');
      try {
        writeJsonAtomic(
          stateFile,
          {
            lastAttemptAt: now,
            lastSuccessAt: ingested.captured ? doneNow : prevState.lastSuccessAt || 0,
            ok: Boolean(ingested.captured),
            reason,
          },
          0o600,
        );
      } catch {}
      return {
        probed: true,
        captured: Boolean(ingested.captured),
        matchedMaster: Boolean(ingested.matchedMaster),
        emailHash: ingested.emailHash || '',
        quota: ingested.quota || null,
        reason,
      };
    }

    try {
      writeJsonAtomic(
        stateFile,
        {
          ...prevState,
          lastAttemptAt: now,
          ok: false,
          reason: 'timeout',
        },
        0o600,
      );
    } catch {}
    return { probed: true, captured: false, matchedMaster: false, quota: null, reason: 'timeout' };
  } finally {
    if (probeCmdCleanupPath) {
      try {
        rmSync(probeCmdCleanupPath, { force: true });
      } catch {}
    }
    if (tmpDir) {
      try {
        rmSync(tmpDir, { recursive: true, force: true });
      } catch {}
    }
  }
}

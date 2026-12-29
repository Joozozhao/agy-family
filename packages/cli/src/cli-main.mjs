// Zero-dependency unified CLI client, Antigravity /family Hook host, and self-host launcher for agy-family.

import '../../core/src/quiet-sqlite-warning.mjs';
import { execSync, spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, rmSync, statSync, writeSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AGY_FAMILY_VERSION,
  buildSyncPayload,
  claimAutoSyncSlot,
  detectLocalActiveAccountHash,
  extractEmailFromHookPayload,
  extractLocalSubscriptionQuota,
  fetchBoardSummary,
  fetchMemberIdentity,
  formatCompactStatusLineOutput,
  formatMasterBindingLabel,
  formatResetCountdown,
  freezeLegacyMasterIfAmbiguous,
  getOrCreateSharedDeviceId,
  hashEmailSha256,
  ingestActiveStatusLine,
  inspectStatusLineTap,
  installStatusLineTap,
  isManagedStatusLineCommand,
  isMasterBindingAmbiguous,
  listMasterConfigs,
  listQuotaProfiles,
  maskEmailHint,
  masterConfigPath,
  normalizeBaseUrl,
  normalizePlanTier,
  normalizeSha256Hex,
  noteAutoSyncCompleted,
  pruneQuotaCacheAccounts,
  pushMasterQuotaToServer,
  readLocalActiveEmailHint,
  readOfficialAgyLogin,
  readQuotaProfileLogin,
  readRecentCliSession,
  rememberServerSyncInterval,
  resolveEffectiveMasterBindings,
  resolveMasterConfigForBoard,
  resolveSyncIntervalSeconds,
  readLocalPricingSources,
  readMasterRegistry,
  removeAllQuotaProfiles,
  removeQuotaProfile,
  removeMasterConfig,
  requestWebLoginTicket,
  sameBoardUrl,
  statusLineChainPath,
  syncLocalPricingCache,
  uninstallStatusLineTap,
  upsertMasterConfig,
  withQuotaCacheLock,
  withQuotaProfileLock,
  writeActiveAccountCache,
} from '../../core/src/index.mjs';
import { quotaRefreshHint, requestQuota, runQuotaAuthCommand } from './quota-refresh.mjs';
import { QUOTA_STALE_MS, QUOTA_WINDOWS } from '../../core/src/quota-windows.mjs';
import { openUrlInSystemBrowser } from './browser.mjs';
import { manageHostedPlugins, hostedWorkerEnv } from './hosted-plugin.mjs';
import { absoluteProfilePath, acpDataDirs, acpProfilesPath, physicalPath, readAcpProfiles } from '../../core/src/acp-profiles.mjs';
import {
  clearLastSyncError,
  drainPendingSync,
  hasHttpProxyEnv,
  installedCliVersion,
  recordLastSyncError,
  supportsNodeUseEnvProxy,
  wakePendingSync,
  withClientConfigLock,
  withClientSyncLock,
  withNodeEnvProxy,
} from './pending-sync.mjs';
import { formatDoctorReport, resolveActiveSyncError, runFamilyDoctor } from './doctor.mjs';
import { formatPendingWindow } from '../../core/src/quota-display.mjs';
import {
  assertCurrentClient,
  cancelAllPendingSyncs,
  clientConfigDir as configBaseDir,
  expiredUsageNotice,
  findMatchingMemberships,
  findMembershipBySelector,
  getMembershipById,
  getRootMembership,
  joinFamilyBoard,
  maybeRefreshSyncBinding,
  pushClientSync,
  readClientMemberships,
  readJsonSafe,
  reconcileUsageSinceState,
  recoveryLimitNotice,
  removeClientMembership,
  resolveMembershipForAccount,
  resolveMembershipStateDir,
  stageLocalTurnSnapshot,
  updateMembershipRecord,
  writeClientMemberships,
  writeJsonAtomic,
  writeLockStateFromSyncResult,
  syncDiagnostics,
} from './client-state.mjs';
import { formatCliVersionNotice, isVersionBlockedError, recordVersionBlockResult } from './version-notice.mjs';
import {
  configureMasterStopHook,
  detectHookSurface,
  handlePreInvocation,
  handleStop,
  inspectAntigravityIntegration,
  installAntigravityIntegration,
  installHostedPlugins,
  readActiveUpdateLock,
  removeHostedPlugins,
  uninstallAntigravityIntegration,
} from './hook.mjs';
import {
  adminApiRequest,
  createAdditionalDeviceInvite,
  createMemberInvite,
  deployToCloudflare,
  deriveUniqueHostEntryId,
  findMatchingHostEntries,
  hostConfigPath,
  hostsRegistryPath,
  readHostsRegistry,
  removeHostEntry,
  resolveHostEntry,
  resolveHostStateDir,
  savedBoardCredentials,
  sanitizeWorkerName,
  setActiveHost,
  upsertHostEntry,
} from './host.mjs';
import {
  discoverLocalAccountCandidates,
  pickAccountInteractive,
  promptText,
} from './prompt.mjs';

const CLI_VERSION = AGY_FAMILY_VERSION;
let THIS_CLI_PATH = fileURLToPath(new URL('../bin/agy-family.mjs', import.meta.url));
const PACKAGE_ROOT = resolve(dirname(THIS_CLI_PATH), '..', '..', '..');

function clientConfigPath(home = homedir()) {
  return join(configBaseDir(home), 'client.json');
}

function lastPayloadPath(home = homedir(), cfg = null) {
  return join(resolveMembershipStateDir(home, cfg), 'last-payload.json');
}

function lastResultPath(home = homedir(), cfg = null) {
  return join(resolveMembershipStateDir(home, cfg), 'last-result.json');
}

function scanCachePath(home = homedir(), cfg = null) {
  return join(resolveMembershipStateDir(home, cfg), 'scan-cache.json');
}

function syncedHashesPath(home = homedir(), cfg = null) {
  return join(resolveMembershipStateDir(home, cfg), 'synced-hashes.json');
}

function accountLedgerPath(home = homedir(), cfg = null) {
  return join(resolveMembershipStateDir(home, cfg), 'account-ledger.json');
}

async function resolveDefaultJoinedMembership({ home = homedir(), selector = '' } = {}) {
  const state = readClientMemberships(home);
  const { memberships, activeId } = state;
  if (memberships.length === 0) return { state, membership: null, matched: false };
  if (selector) {
    const found = findMembershipBySelector(memberships, selector);
    return { state, membership: found, matched: Boolean(found) };
  }
  if (memberships.length === 1) {
    return { state, membership: memberships[0], matched: true };
  }
  const localAcct = readLocalActiveEmailHint({ home });
  let activeHash = localAcct?.emailHash || '';
  let activeBySource = null;
  if (!activeHash) {
    try {
      const detected = await detectLocalActiveAccountHash({ home, clientKind: 'cli' });
      activeHash = detected?.emailHash || '';
      activeBySource = detected?.bySource || null;
    } catch {
      activeHash = '';
    }
  }
  const res = resolveMembershipForAccount(memberships, { activeHash, activeBySource, surface: 'cli' });
  if (res.membership) return { state, membership: res.membership, matched: res.matched };
  const fallback = memberships.find((m) => m.id === activeId) || memberships[0];
  return { state, membership: fallback, matched: false };
}

function writePrivateJson(filePath, obj) {
  writeJsonAtomic(filePath, obj, 0o600);
}

function getOrCreateClientConfig(home = homedir()) {
  const existing = readJsonSafe(clientConfigPath(home));
  const sharedDeviceId = getOrCreateSharedDeviceId({ home, fallbackId: existing?.deviceId || '' });
  if (existing && typeof existing === 'object') {
    return { ...existing, deviceId: sharedDeviceId };
  }
  return { deviceId: sharedDeviceId };
}

function readAllFlags(args, name) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === name) {
      const next = args[i + 1];
      out.push(next !== undefined && !next.startsWith('--') ? next : '');
    } else if (a.startsWith(`${name}=`)) {
      out.push(a.slice(name.length + 1));
    }
  }
  return out;
}

function assertFlagsHaveValues(args, names) {
  for (const name of names) {
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === name) {
        const next = args[i + 1];
        if (next === undefined || next.startsWith('--') || !String(next).trim()) {
          throw new Error(`Option ${name} requires a value.`);
        }
      } else if (a.startsWith(`${name}=`) && !a.slice(name.length + 1).trim()) {
        throw new Error(`Option ${name} requires a value.`);
      }
    }
  }
}

function readSingleFlag(args, names, label = names[0]) {
  const list = Array.isArray(names) ? names : [names];
  assertFlagsHaveValues(args, list);
  const values = [];
  for (const name of list) {
    for (const v of readAllFlags(args, name)) {
      values.push(String(v || '').trim());
    }
  }
  if (values.length === 0) return '';
  const unique = [...new Set(values)];
  if (unique.length > 1) {
    throw new Error(`Conflicting options: received multiple values for ${label}. Specify only one target.`);
  }
  return unique[0];
}

function readSingleParsedFlag(parsed, names, label = Array.isArray(names) ? names[0] : names, { trim = true } = {}) {
  const list = Array.isArray(names) ? names : [names];
  const out = [];
  for (const name of list) {
    for (const v of parsed.values.get(name) || []) {
      out.push(trim ? String(v || '').trim() : String(v ?? ''));
    }
  }
  if (out.length === 0) return '';
  const unique = [...new Set(out)];
  if (unique.length > 1) {
    throw new Error(`Conflicting options: received multiple values for ${label}. Specify only one target.`);
  }
  return unique[0];
}

function validateCommandArgs(slice, { valueFlags = new Set(), boolFlags = new Set(), command = '' } = {}) {
  const positional = [];
  const flags = [];
  const bools = new Set();
  const values = new Map();
  for (let i = 0; i < slice.length; i++) {
    const a = slice[i];
    if (a.startsWith('-')) {
      const eq = a.indexOf('=');
      const hasEq = eq >= 0;
      const flagName = hasEq ? a.slice(0, eq) : a;
      if (boolFlags.has(flagName)) {
        if (hasEq) {
          throw new Error(`Option ${flagName} is a boolean flag and does not accept a value ("${a}").`);
        }
        flags.push(flagName);
        bools.add(flagName);
      } else if (valueFlags.has(flagName)) {
        let val;
        if (hasEq) {
          val = a.slice(eq + 1);
          if (!val.trim()) throw new Error(`Option ${flagName} requires a value.`);
        } else {
          const next = slice[i + 1];
          if (next === undefined || next.startsWith('-') || !String(next).trim()) {
            const hint = next && next.startsWith('-') && !next.startsWith('--') ? ` Use ${flagName}=${next} for values starting with "-".` : '';
            throw new Error(`Option ${flagName} requires a value.${hint}`);
          }
          val = next;
          i += 1;
        }
        flags.push(flagName);
        const list = values.get(flagName) || [];
        list.push(val);
        values.set(flagName, list);
      } else {
        throw new Error(`Unknown option for "${command}": ${flagName}.`);
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags, bools, values };
}

function readFlag(args, name) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === name) {
      const next = args[i + 1];
      return next !== undefined && !next.startsWith('--') ? next : '';
    }
    if (a.startsWith(`${name}=`)) {
      return a.slice(name.length + 1);
    }
  }
  return '';
}

function printHelp() {
  console.log(`agy-family v${CLI_VERSION} — Google Family Group Transparent Usage Board & /family Hook CLI
One CLI for both joining a Google Family Group and hosting your own family group board.

Overview & Quick Access:
  agy-family ls [--offline] [--json]            List all hosted & joined family groups, active Google account, members & hook status
  agy-family doctor [--offline] [--json]        Diagnose runtime, hooks, statusLine chain, SQLite conversation DBs, sync queue & board health
  agy-family login [--status]                   Optional separate Google sign-in for quota across account switches
  agy-family logout [--email <address>|--all]   Remove a saved quota sign-in without changing the IDE
  agy-family open [group] [--joined] [--link] [--readonly] [--ttl 60]
                                                Open a family group board in your browser passwordlessly via a one-time CLI ticket

Join a Family Group (Member — supports multiple bound family groups on one device):
  agy-family join <agyfam://join?...> [--force] [--no-hook]
                                                Join a Google Family Group board & enable /family in IDE + CLI (distinct bound emails coexist automatically)
  agy-family sync [--group <name|index>] [--dry-run] [--watch] [--full] [--refresh-quota] [--no-probe] [--trust-hosted] [--quiet]
                                                Sync usage and cached quota. --refresh-quota requests a verified live reading once
  agy-family sync --recover-legacy-ide [--group <name|index>] [--dry-run]
                                                Include old pending IDE usage once, only if it all belongs to this family
  agy-family trust-hosted [orca|on|off|status] [--group <name|index>]
                                                orca allows matching Orca logins only. on also trusts unverified Orca/T3/ACP stores.
  agy-family status [--period today|7d|cycle|30d] [--group <name|index>] [--url <url>] [--view-key <key>]
                                                View your quota progress and family leaderboard
  agy-family audit [group]                      Inspect the last saved member sync payload
  agy-family pricing [sync]                     View or sync 3-tier model pricing cache (models.dev / litellm)
  agy-family acp add <gemini-dir> [--app-data-dir <dir>] [--no-hook]
                                                Register an isolated agy acp profile on this computer
  agy-family acp list | acp remove <gemini-dir>  List or forget local ACP profiles, keeping conversation files
  agy-family hook [on|off|status]               Manage /family and Stop auto-sync for native, T3 Code and registered ACP profiles
  agy-family update [--server] [--no-hook]      Upgrade CLI and refresh enabled hooks unless skipped (--server also upgrades cloud board)
  agy-family leave [group|--all]                Disconnect one or all joined family groups and delete local invite token(s)
  agy-family uninstall                          Remove hook, /family skill, and local credentials

Host Your Own Board (Family Manager — supports multiple family groups):
  agy-family deploy [--name agy-family] [--title "..."] [--admin-key <key>] [--self|--no-self] [--member <name>] [--email <gmail>] [--wizard]
                                                Interactive first-time wizard or one-command upgrade on Cloudflare Workers + D1 (free tier)
  agy-family host [show|ls|use <group>|link|unlink [group]]
                                                List, switch, link, or unlink hosted family group boards on this machine
  agy-family master bind [--group <group>] [--email <gmail>] [--force] [--no-hook] [--no-probe]
                                                Bind the master and enable IDE turn / CLI statusLine capture (per hosted board)
  agy-family master sync [--group <group>|--all] [--refresh|--no-probe]
                                                Refresh active bound board's quota (or explicit --group / --all); --no-probe sends cache only
  agy-family master [status|set|unlink]         Inspect sources, set percentages manually or remove a board's binding
  agy-family invite <name> [--add-device [--label <label>]] [--group <group>] [--email <gmail>] [--quota <pct>] [--quota-gemini <pct>] [--quota-claude <pct>] [--since <now|ISO|YYYY-MM-DD|none>] [--role member|manager]
                                                Create a member (or with --add-device, issue an additional device invite for an existing member without revoking existing devices)
  agy-family serve [--port 8787] [--db path] [--admin-key <key>] [--title "..."]
                                                Start a self-hosted Node.js + SQLite board server locally or on a VPS
  agy-family backup [--out file.sqlite] [--db path | --url <url> --admin-key <key>]
                                                Create a consistent WAL-safe SQLite snapshot locally or from a self-hosted server

Privacy:
  Account checks may read identity data from local credentials. Quota checks can invoke the official agy CLI.
  The board receives hourly usage, device and account verification metadata, and available quota readings.
  Prompts, replies, code, file paths, and Google credentials are never uploaded to the board.`);
}

function sanitizeCliText(val, maxLen = 120) {
  return String(val ?? '')
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function redactAdminKeyDisplay(key, reveal = false) {
  const s = String(key || '').trim();
  if (!s) return '(not saved)';
  if (reveal) return s;
  if (s.length <= 10) return '**** (use --reveal-key to show)';
  return `${s.slice(0, 6)}…${s.slice(-4)} (use --reveal-key to show)`;
}

function redactHostForJson(host, reveal = false) {
  if (!host || typeof host !== 'object') return host;
  if (reveal) return host;
  const { adminKey, ...rest } = host;
  return {
    ...rest,
    hasAdminKey: Boolean(adminKey),
    ...(adminKey ? { adminKey: '<redacted>' } : {}),
  };
}

function resolveNpmCliScript() {
  const execDir = dirname(process.execPath);
  const candidates = [
    join(execDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(execDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

function formatMasterQuotaLine(mq) {
  if (!mq || !mq.configured) return '';
  const fmtSlot = (pct, resetAt) => {
    if (pct === null || pct === undefined) return '—';
    const cd = formatResetCountdown(resetAt);
    return `${pct}%${cd ? ` (${cd})` : ''}`;
  };
  const tier = mq.planTierReference ? ' (plan unconfirmed)' : mq.planTier ? ` (${mq.planTier})` : '';
  const g = mq.gemini || {};
  const tp = mq.thirdParty || {};
  return `Master${tier}: Gemini 5h ${fmtSlot(g.fiveHourPct, g.fiveHourResetAt)} · wk ${fmtSlot(g.weeklyPct, g.weeklyResetAt)} | Claude 5h ${fmtSlot(tp.fiveHourPct, tp.fiveHourResetAt)} · wk ${fmtSlot(tp.weeklyPct, tp.weeklyResetAt)}`;
}

function safeNormUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  try {
    return normalizeBaseUrl(rawUrl);
  } catch {
    return '';
  }
}

function formatHostSelectorError(selector, { home = homedir() } = {}) {
  const matches = findMatchingHostEntries(selector, { home });
  if (matches.length > 1) {
    const lines = matches.map(
      ({ entry: h, index }) => `  [${index}] ${h.id} (${h.boardTitle || 'Antigravity 家庭组'}) — ${h.url || '(unknown)'}`,
    );
    return `匹配到多个托管家庭组（"${selector}"），请改用完整 ID、序号或 URL：\n${lines.join('\n')}`;
  }
  return `Hosted family group not found: "${selector}". Run "agy-family ls" to see all family groups.`;
}

function resolveBoardMaster({ home = homedir(), url = '', reg = null, masterReg = null } = {}) {
  const hostReg = reg || readHostsRegistry({ home });
  return resolveMasterConfigForBoard({ home, url, hosts: hostReg.hosts, masterReg });
}

function bindingSnapshot(b) {
  if (!b) return null;
  return {
    url: b.url || '',
    emailHash: normalizeSha256Hex(b.emailHash || ''),
    boundAt: Number(b.boundAt || 0),
    ambiguous: Boolean(b.ambiguous),
  };
}

function sameBindingSnapshot(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.url === b.url && a.emailHash === b.emailHash && a.boundAt === b.boundAt && a.ambiguous === b.ambiguous;
}

function cleanupUnreferencedMasterAuth({
  home = homedir(),
  removedHashes = [],
  hadInstalledStop = false,
  cacheOnly = false,
} = {}) {
  return withClientConfigLock(home, () => {
    const remainingMasters = listMasterConfigs({ home });
    const { memberships } = readClientMemberships(home);
    const keep = new Set();
    for (const m of remainingMasters) {
      const h = normalizeSha256Hex(m?.emailHash || '');
      if (h) keep.add(h);
    }
    for (const m of memberships) {
      const h = normalizeSha256Hex(m?.expectedEmailHash || '');
      if (h) keep.add(h);
    }
    const cleanRemoved = [...new Set(removedHashes.map((h) => normalizeSha256Hex(h)).filter(Boolean))];
    const dropped = cleanRemoved.filter((h) => !keep.has(h));
    const preserved = cleanRemoved.filter((h) => keep.has(h));
    if (!cacheOnly) {
      for (const h of dropped) {
        removeQuotaProfile({ home, emailHash: h });
      }
    }
    if (dropped.length > 0) {
      pruneQuotaCacheAccounts({ home, emailHashes: dropped });
    }
    let statusLine = { restored: false, hadChained: false };
    if (!cacheOnly && remainingMasters.length === 0 && memberships.length === 0) {
      if (hadInstalledStop) configureMasterStopHook({ home, remove: true });
      statusLine = uninstallStatusLineTap({ home });
    }
    return { dropped, preserved, statusLine, remainingMasterCount: remainingMasters.length };
  });
}

// Unified local commit path for mutations that may remove old master auth/cache.
// Acquires required locks in strict fixed order BEFORE the first persistent write:
// client-config.lock.db -> quota-profiles.lock.db -> quota-cache.lock.db.
// Preserves symlink guards via withQuotaProfileLock/withQuotaCacheLock, runs zero network I/O
// under lock, and never claims local state is unchanged once `markMutated()` has been called.
function runMasterLocalCommit({ home = homedir(), pushedRemote = false, prepare, commit } = {}) {
  return withClientConfigLock(home, () => {
    const plan = prepare ? prepare() : { needsCleanup: true };
    if (plan?.skip) return plan.result;
    const needsCleanup = Boolean(plan?.needsCleanup);
    let mutated = false;
    const markMutated = () => {
      mutated = true;
    };
    const execute = () => {
      if (!needsCleanup) return commit(plan, markMutated);
      return withQuotaProfileLock(home, () =>
        withQuotaCacheLock(home, () => commit(plan, markMutated), { busyTimeoutMs: 5000, busyRetries: 0 }),
      );
    };
    try {
      return execute();
    } catch (err) {
      if (pushedRemote) {
        const localNote = mutated
          ? 'Local state may have been partially updated before the error; inspect "agy-family master status" and retry once the other process finishes.'
          : 'Local bindings were left unchanged; retry once the other process finishes.';
        throw new Error(
          `Remote target board accepted the quota upload (cannot be recalled), but local commit/cleanup failed (${err.message}). ${localNote}`,
        );
      }
      if (mutated) {
        throw new Error(
          `Local commit/cleanup failed after writing partial local state (${err.message}). Inspect "agy-family master status" and retry once the other process finishes.`,
        );
      }
      throw err;
    }
  });
}

function printHostMasterSyncNotices(masterSync, { home = homedir(), hostLabel = '' } = {}) {
  if (!masterSync || !masterSync.changed) return;
  const allMasters = listMasterConfigs({ home });
  if (masterSync.pinned) {
    const label = formatMasterBindingLabel(masterSync.pinned, allMasters);
    const targetName = masterSync.pinnedHost?.id || masterSync.pinned.hostId || masterSync.pinned.url;
    console.log(
      `ℹ 已将旧版主号绑定 ${label} 固定到既有看板 "${targetName}"；如属另一看板请运行 agy-family master bind --group <组名> --force。`,
    );
  }
  if (masterSync.markedAmbiguous) {
    const label = formatMasterBindingLabel(masterSync.markedAmbiguous, allMasters);
    console.log(
      `⚠ 旧版未定锚主号绑定 ${label} 无法在多看板间自动归属，已标记为待确认且不会自动投递。请运行 agy-family master bind --group <组名> 或 agy-family master unlink legacy。`,
    );
  }
  if (masterSync.removed) {
    const label = formatMasterBindingLabel(masterSync.removed, [...allMasters, masterSync.removed]);
    const authCleanup = cleanupUnreferencedMasterAuth({
      home,
      removedHashes: [masterSync.removed.emailHash],
      hadInstalledStop: Boolean(masterSync.hadInstalledStop),
    });
    const suffix = authCleanup.preserved.length > 0 ? '（该账号仍被其他绑定或成员席位引用，已保留本机授权）' : '';
    console.log(`ℹ 已同时移除${hostLabel ? ` "${hostLabel}" 的` : '原看板的'}主号关联 ${label}${suffix}。`);
  }
}

async function runMasterQuotaSync({
  home = homedir(),
  quiet = false,
  urlOverride = '',
  adminKeyOverride = '',
  explicitAdminKey = false,
  refresh = false,
  automatic = false,
  requests,
  noProbe = false,
} = {}) {
  const reg = readHostsRegistry({ home });
  const activeHost = resolveHostEntry('', { home });
  const targetUrl = urlOverride ? safeNormUrl(urlOverride) || String(urlOverride).trim().replace(/\/+$/, '') : activeHost?.url || '';
  const savedHost = reg.hosts.find((h) => sameBoardUrl(h.url, targetUrl)) || null;
  const targetKey = explicitAdminKey ? adminKeyOverride : savedHost?.adminKey || '';
  if (!targetUrl || !targetKey) return null;
  if (!explicitAdminKey && adminKeyOverride && savedHost?.adminKey !== adminKeyOverride) return null;

  const resolved = resolveBoardMaster({ home, url: targetUrl, reg });
  if (resolved.status === 'ambiguous-legacy') {
    if (reg.hosts.length >= 2) {
      withClientConfigLock(home, () => freezeLegacyMasterIfAmbiguous({ home, hostCount: reg.hosts.length }));
    }
    if (!quiet) {
      console.warn(
        `! Legacy master binding is ambiguous and will not be sent automatically. Run "agy-family master bind --group ${savedHost?.id || '<group>'}" to assign it, or "agy-family master unlink legacy" to clear it.`,
      );
    }
    return null;
  }
  const mCfg = resolved.binding;
  if (!mCfg) return null;

  if (!normalizeSha256Hex(mCfg.emailHash)) {
    if (!quiet) console.warn('! Master account is unknown. Run "agy-family master bind --email <address>".');
    return null;
  }
  const verifyStillValid = () => {
    const liveReg = readHostsRegistry({ home });
    const liveHost = liveReg.hosts.find((h) => sameBoardUrl(h.url, targetUrl)) || null;
    const hostStillValid = explicitAdminKey ? true : Boolean(liveHost && liveHost.adminKey === targetKey);
    const liveResolved = resolveBoardMaster({ home, url: targetUrl, reg: liveReg });
    const bindingStillValid = Boolean(
      liveResolved.binding && normalizeSha256Hex(liveResolved.binding.emailHash) === mCfg.emailHash,
    );
    return { liveReg, liveHost, hostStillValid, bindingStillValid };
  };
  // Older boards have no refresh endpoint. A failed status exchange must not
  // prevent a locally requested refresh or a normal cached upload.
  const report = body => adminApiRequest({
    url: targetUrl, adminKey: targetKey, path: '/api/admin/master-quota/refresh',
    method: 'POST', body, timeoutMs: 4_000,
  }).catch(() => null);
  const preClaim = verifyStillValid();
  if (!preClaim.hostStillValid || !preClaim.bindingStillValid) return null;
  const claim = noProbe ? null : await report({ action: 'claim' });
  const id = /^quota_[a-f0-9]{12}$/.test(claim?.id || '') ? claim.id : undefined;
  const live = !noProbe && (refresh || Boolean(id));
  let probe;
  if (!noProbe && (live || automatic)) {
    probe = await requestQuota({ home, expectedEmailHash: mCfg.emailHash, automatic: !live, requests, quiet });
    if (live && !probe.captured) {
      const still = verifyStillValid();
      if (still.hostStillValid && still.bindingStillValid) {
        await report({ action: 'finish', id, reason: probe.reason });
      }
      return null;
    }
  }
  // Re-verify against the pinned targetUrl (not the mutable active host) under the config lock.
  // If the board was unlinked or rebound while `agy` ran, prune any late-written cache entry if unreferenced.
  const postCheck = withClientConfigLock(home, () => {
    const state = verifyStillValid();
    if ((!state.hostStillValid || !state.bindingStillValid) && probe?.captured) {
      cleanupUnreferencedMasterAuth({ home, removedHashes: [mCfg.emailHash], cacheOnly: true });
    }
    return state;
  });
  const { liveReg, liveHost, hostStillValid, bindingStillValid } = postCheck;
  const quota = extractLocalSubscriptionQuota({ home, masterConfig: mCfg });
  if (!quota || quota.emailHash !== mCfg.emailHash || !hostStillValid || !bindingStillValid) {
    if (live && hostStillValid) await report({ action: 'finish', id, reason: 'account-changed' });
    if (!quiet) {
      if (!hostStillValid || !bindingStillValid) {
        console.warn('! Target board or master binding changed during sync; upload aborted.');
      } else {
        console.warn('! No verified quota yet. Run "agy-family master sync --refresh" or sync another verified member.');
      }
    }
    return null;
  }
  if (!probe?.captured && !quiet) {
    console.log('Using cached quota (' + quota.source + ', ' + new Date(quota.observedAt).toISOString() + ').');
  }

  let res;
  try {
    res = await pushMasterQuotaToServer({ url: targetUrl, adminKey: targetKey, quota });
  } catch (err) {
    if (live) await report({ action: 'finish', id, reason: 'upload-failed' });
    throw err;
  }
  if (live) await report({ action: 'finish', id, reason: 'captured' });
  if (resolved.needsPin && liveHost && liveReg.hosts.length <= 1) {
    try {
      withClientConfigLock(home, () => {
        const curReg = readHostsRegistry({ home });
        if (curReg.hosts.length !== 1) return;
        const curResolved = resolveBoardMaster({ home, url: targetUrl, reg: curReg });
        if (curResolved.status !== 'implicit-single' || curResolved.binding?.emailHash !== mCfg.emailHash) return;
        const curActive = resolveHostEntry('', { home });
        upsertMasterConfig(
          { ...mCfg, url: targetUrl, hostId: liveHost.id },
          { home, activeUrl: curActive?.url || '', hosts: curReg.hosts },
        );
      });
    } catch {
      // Non-fatal: next sync will retry pinning.
    }
  }
  if (!quiet && res?.masterSubscriptionQuota) {
    console.log(`✓ Synced master subscription quota -> ${formatMasterQuotaLine(res.masterSubscriptionQuota)}`);
  }
  return res;
}

const deferredUsageNotice = 'Some usage could not be attributed and was excluded. Check the account on that client before continuing.';

function hostedSkipNotice(stats) {
  const sources = stats.skippedHostedSources;
  const hasOrca = sources.includes('orca');
  const hasOther = sources.some((s) => s !== 'orca');
  let advice;
  if (hasOrca && hasOther) {
    advice = 'Orca lacks per-step account attribution and is skipped by default; use "agy-family trust-hosted orca" for matching family-only Orca logins. Check other hosted logins separately.';
  } else if (hasOrca) {
    advice = 'Orca lacks per-step account attribution and is skipped by default; for family-only use, run "agy-family trust-hosted orca" to allow matching logins. "agy-family trust-hosted on" also trusts unverified stores.';
  } else {
    advice = 'If you use your family account there, run "agy-family trust-hosted on".';
  }
  return `ℹ Skipped ${stats.skippedHostedDbs} unverified hosted DB(s) (${sources.join(', ') || 'hosted'}) under bound-account mode. ${advice}`;
}

// A previous release's updater invokes the *new* CLI via "hook on". Recover
// here too so pre-upgrade workers can be replaced even without another turn.
function recoverPendingSyncs({ targets, noProbe = false } = {}) {
  const home = homedir();
  if (!inspectAntigravityIntegration({ home }).hookEnabled) return;
  for (const cfg of targets ?? readClientMemberships(home).memberships) {
    try {
      wakePendingSync({ home, cfg, stateDir: resolveMembershipStateDir(home, cfg),
        membershipId: cfg.id, cliPath: THIS_CLI_PATH, noProbe, replaceOnly: noProbe });
    } catch { /* A busy queue must not block other groups or the foreground command. */ }
  }
}

// Keep the original watch process as the scheduler after an in-place update.
// A one-shot child loads the new module graph, never another nested watcher.
function runUpdatedWatchTick(args) {
  return new Promise((resolveTick, reject) => {
    const tick = args.map(arg => arg === '--watch' ? '--watch-tick' : arg);
    const child = spawn(process.execPath, [THIS_CLI_PATH, ...tick], { stdio: 'inherit', windowsHide: true });
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0) resolveTick();
      else reject(new Error(`Updated sync exited with ${signal || code}.`));
    });
  });
}

function runSyncOnce(options) {
  if (options.dryRun) return uploadUsage(options);
  const home = options.home || homedir();
  const stateDir = resolveMembershipStateDir(home, options.cfg);
  return withClientSyncLock(home, () => uploadUsage(options), { stateDir });
}

async function uploadUsage({
  cfg,
  dryRun = false,
  fullSync = false,
  quiet = false,
  lookbackDays = 31,
  home = homedir(),
  noProbe = false,
  forceQuota = false,
  automatic = false,
  requests,
  trustHosted = false,
  recoverLegacyIde = false,
  trigger = 'manual',
  multiLabel = '',
  assertCurrent,
} = {}) {
  const stateDir = resolveMembershipStateDir(home, cfg);
  const logPrefix = multiLabel ? `[${multiLabel}] ` : '';
  const checkSession = () => {
    if (!dryRun && cfg?.token) assertCurrentClient(cfg, home);
    assertCurrent?.();
    if (!dryRun && trigger === 'watch' && installedCliVersion() !== CLI_VERSION) {
      throw new Error('CLI changed during sync. The next watch tick will use the installed version.');
    }
  };
  checkSession();
  if (quiet && !dryRun && !assertCurrent) {
    const slot = claimAutoSyncSlot({
      home,
      stateDir,
      alreadyClaimed: process.env.AGY_FAMILY_SYNC_CLAIMED === '1',
    });
    if (!slot.claimed) return null;
  }
  const deviceId = getOrCreateSharedDeviceId({ home, fallbackId: cfg.deviceId || '', persist: !dryRun });
  if (!dryRun && recoverLegacyIde) {
    // A saved account may have been reassigned since the last successful upload.
    const identity = await fetchMemberIdentity({ url: cfg.url, token: cfg.token, deviceId });
    if (identity.memberId !== cfg.memberId || identity.expectedEmailHash !== cfg.expectedEmailHash ||
        (identity.usageSince !== undefined && identity.usageSince !== (cfg.usageSince ?? null))) {
      throw new Error('Family binding changed or usage start moved. Run a normal sync and review the preview again.');
    }
  } else if (!dryRun && cfg.url && cfg.token) {
    await maybeRefreshSyncBinding(cfg, home, deviceId);
  }
  let probe;
  if (!dryRun && !noProbe && cfg.url && cfg.token) {
    const key = normalizeSha256Hex(cfg.expectedEmailHash);
    if (forceQuota || automatic || requests?.has(key)) {
      probe = await requestQuota({ home, expectedEmailHash: key, automatic: !forceQuota, requests, quiet });
    }
    // A plain sync still needs current CLI identity for attribution. A failed
    // or unavailable quota read is never evidence that a family account is active.
    const session = readRecentCliSession({ home });
    if (key && (!session || (probe?.independent && session.source === 'agy-login')) &&
        (!probe || probe.independent || probe.reason === 'cache-fresh')) {
      await readOfficialAgyLogin({ home });
    }
  }

  const cache = readJsonSafe(scanCachePath(home, cfg));
  const prevHashes = readJsonSafe(syncedHashesPath(home, cfg));
  const prevLedger = readJsonSafe(accountLedgerPath(home, cfg));

  const effectiveTrustHosted = Boolean(trustHosted || cfg.trustHostedSources);
  const { payload, scan, nextSyncedHashes, attributedHashes, nextAccountLedger, stats, detectedAccount } = await buildSyncPayload({
    deviceId,
    clientKind: 'cli',
    clientVersion: CLI_VERSION,
    home,
    fileCache: cache,
    syncedHashes: prevHashes,
    expectedEmailHash: cfg.expectedEmailHash || '',
    accountLedger: prevLedger,
    recoverLegacyIde,
    trustHostedSources: effectiveTrustHosted,
    trustVerifiedOrca: cfg.trustVerifiedOrca === true,
    fullSync: dryRun || fullSync,
    resendNativeForks: !dryRun && readJsonSafe(lastResultPath(home, cfg))?.resendNativeForks === true,
    lookbackDays,
    usageSince: cfg.usageSince ?? null,
    stateDir,
    refreshPersonalQuota: false,
    freshSystemCredential: dryRun || !quiet,
    persistCache: !dryRun,
  });

  payload.diagnostics = syncDiagnostics(stateDir, cfg, trigger, payload.syncedAt);
  if (probe?.requested && !probe.captured) delete payload.subscriptionQuota;
  if (!scan.supported) {
    throw new Error('Local SQLite reader unavailable. Please use Node.js >= 22.13.');
  }

  checkSession();
  if (scan.readFailed) throw new Error('Conversation scan incomplete. Usage will be retried.');
  if (recoverLegacyIde && (!detectedAccount.legacyIde ||
      detectedAccount.bySource.desktopApp !== normalizeSha256Hex(cfg.expectedEmailHash))) {
    throw new Error('Recovery requires the original Antigravity IDE profile signed into the bound family account.');
  }
  if (!quiet && stats.legacyIdePendingSteps) {
    console.error(`ℹ ${stats.legacyIdePendingSteps} pending legacy IDE step(s) kept locally. Preview with "agy-family sync --recover-legacy-ide --dry-run". Only recover usage belonging to this family.`);
  }
  if (recoverLegacyIde && !quiet) {
    console.error(`${dryRun ? '[dry-run] Would include' : 'Including'} ${stats.legacyIdeRecoveredSteps} pending legacy IDE step(s) in this sync.`);
  }
  if (dryRun) {
    console.log(JSON.stringify(payload, null, 2));
    console.error(
      `\n[dry-run] Scanned ${scan.scannedDbs} updated + ${scan.cachedDbs} cached DBs -> ${payload.buckets.length} hourly buckets (account: ${stats.accountStatus}, nothing sent).`,
    );
    if (stats.deferredUnknown) console.error(deferredUsageNotice);
    if (stats.skippedHostedDbs > 0) {
      console.error(hostedSkipNotice(stats));
    }
    return null;
  }

  const cacheFile = scanCachePath(home, cfg);
  if (scan.cacheDirty !== false || !existsSync(cacheFile)) {
    writeJsonAtomic(cacheFile, scan.nextCache, { mode: 0o600, pretty: false });
  }
  if (!cfg.url || !cfg.token) {
    throw new Error('Not joined to any family group yet. Run: agy-family join <agyfam://join?...>');
  }

  if (nextAccountLedger) {
    writePrivateJson(accountLedgerPath(home, cfg), nextAccountLedger);
  }
  let res;
  try {
    res = await pushClientSync({
      cfg,
      payload,
      nextSyncedHashes,
      attributedHashes,
      scan,
      home,
      trustHostedSources: effectiveTrustHosted,
      assertCurrent: checkSession,
    });
  } catch (err) {
    // An old in-flight 426 must not block the newly installed client.
    checkSession();
    if (isVersionBlockedError(err)) {
      recordVersionBlockResult({ home, stateDir, err });
    }
    recordLastSyncError({ home, stateDir, error: err?.message || String(err), code: err?.code || '' });
    throw err;
  }
  checkSession();
  clearLastSyncError({ home, stateDir });
  const localSavedAt = Date.now();
  writePrivateJson(lastResultPath(home, cfg), { ...res, localSavedAt, skippedHostedSources: scan.skippedHostedSources });
  writeLockStateFromSyncResult(res, { cfg, home, now: localSavedAt });
  rememberServerSyncInterval({ home, stateDir, intervalSeconds: res?.syncIntervalSeconds });
  if (res.usageSyncComplete) noteAutoSyncCompleted({ home, stateDir });
  syncLocalPricingCache({ home, force: false }).catch(() => {});

  if (res?.member) {
    const prevExpected = normalizeSha256Hex(cfg.expectedEmailHash || '');
    const serverExpected = normalizeSha256Hex(res.member.expectedEmailHash || '');
    // Refuse silent downgrade from a bound family account to unbound (`""`); require explicit `agy-family join`.
    const nextExpected = serverExpected || prevExpected;
    const bindingChanged = Boolean(serverExpected && prevExpected && serverExpected !== prevExpected);
    const hasServerUsageSince = Object.prototype.hasOwnProperty.call(res.member, 'usageSince');
    const nextUsageSince = hasServerUsageSince
      ? (res.member.usageSince !== null && res.member.usageSince !== undefined && Number.isFinite(Number(res.member.usageSince)) && Number(res.member.usageSince) > 0
          ? Math.floor(Number(res.member.usageSince))
          : null)
      : cfg.usageSince;
    const usageSinceChanged = hasServerUsageSince && (cfg.usageSince ?? null) !== (nextUsageSince ?? null);
    if (
      (res.member.id && cfg.memberId !== res.member.id) ||
      nextExpected !== prevExpected ||
      usageSinceChanged
    ) {
      if (bindingChanged) {
        rmSync(accountLedgerPath(home, cfg), { force: true });
        rmSync(syncedHashesPath(home, cfg), { force: true });
      }
      if (usageSinceChanged) {
        reconcileUsageSinceState(stateDir, cfg.usageSince, nextUsageSince);
      }
      updateMembershipRecord(home, cfg, {
        deviceId,
        memberId: res.member.id || cfg.memberId,
        memberName: res.member.name || cfg.memberName || '',
        expectedEmailHash: nextExpected,
        ...(hasServerUsageSince ? { usageSince: nextUsageSince } : {}),
      });
    }
  }

  if (!quiet) {
    if (res.lowerBoundBucketCount) console.warn(`${logPrefix}${recoveryLimitNotice(res.lowerBoundBucketCount)}`);
    if (res.expiredBucketCount) console.warn(`${logPrefix}${expiredUsageNotice(res.expiredBucketCount, cfg)}`);
    const m = res.member || {};
    const verNotice = formatCliVersionNotice({
      localVersion: CLI_VERSION,
      serverVersion: res.serverVersion || '',
      minClientVersion: res.minClientVersion || '',
    });
    if (res.pausedByAccountMismatch || m.accountStatus === 'mismatch') {
      console.log(
        `${logPrefix}⏸ Paused sync as "${m.name || cfg.memberName || 'member'}": active Google account does not match your bound family email (non-family usage excluded).`,
      );
      if (verNotice) console.warn(`${logPrefix}${verNotice}`);
      return res;
    }
    const acctNote = m.accountStatus === 'verified' ? ' [✓ family account]' : '';
    const subU = m.quotaMode === 'subscription' ? m.subscriptionUsage || null : null;
    const subPools = subU ? [subU.gemini, subU.thirdParty].filter((p) => p?.available) : [];
    const allPoolsUnlimited = subPools.length > 0 && subPools.every((p) => p.unlimited);
    const hasOtherEnabledPool = subPools.some((p) => p.unlimited || (p.quotaPct !== null && p.quotaPct !== undefined && Number(p.quotaPct) > 0));
    const isZeroQuota = m.quotaPct === 0 && !allPoolsUnlimited;
    const isWebOnlyZero = isZeroQuota && !hasOtherEnabledPool;
    // Subscription mode reports the limiting weekly pool's share; name it when known.
    const poolTag = m.quotaMode === 'subscription' && m.limitingQuotaPool
      ? (m.limitingQuotaPool === 'thirdParty' ? ' Claude' : ' Gemini')
      : '';
    const quotaSummary = m.quotaStatus === 'pending' ? 'Personal share pending reconciliation' :
      allPoolsUnlimited
        ? `Unlimited weekly quota (today ref $${Number(m.dailyUsedUsd || 0).toFixed(2)})`
        : isZeroQuota
          ? (m.quotaMode === 'subscription'
              ? `0%${poolTag} quota share${isWebOnlyZero ? ' (web-only)' : ''} · consumed ${m.poolUsedPct ?? 0}% of pool (ref $${Number(m.dailyUsedUsd || 0).toFixed(2)})`
              : `0% quota share (web-only) · share ${m.sharePct ?? 0}% (ref $${Number(m.dailyUsedUsd || 0).toFixed(2)})`)
          : m.quotaMode === 'subscription'
            ? `Estimated${poolTag} weekly limit used ${m.quotaUsedPct ?? 0}% (pool ${m.poolUsedPct ?? 0}% / quota ${m.quotaPct ?? 100}% · today ref $${Number(m.dailyUsedUsd || 0).toFixed(2)})`
            : `Today share ${m.sharePct ?? 0}% (quota ${m.quotaPct ?? 100}% · ref $${Number(m.dailyUsedUsd || 0).toFixed(2)})`;
    console.log(
      `${logPrefix}✓ Synced ${res.acceptedBuckets}/${stats.totalBuckets} buckets (${payload.syncMode}) as "${m.name || cfg.memberName || 'member'}"${acctNote} · ${quotaSummary}`,
    );
    if (stats.deferredUnknown) console.log(logPrefix + deferredUsageNotice);
    if (stats.skippedHostedDbs > 0) {
      console.log(logPrefix + hostedSkipNotice(stats));
    }
    if (m.quotaStatus === 'over') {
      const msg = isZeroQuota
        ? `⚠ Your${poolTag} quota share is set to 0%${isWebOnlyZero ? ' (web-only / no Antigravity pool share)' : ''}, but usage (${m.quotaMode === 'subscription' ? `pool ${m.poolUsedPct ?? 0}%` : `share ${m.sharePct ?? 0}%`}) was detected.`
        : m.quotaMode === 'subscription'
          ? `⚠ Weekly subscription limit (${m.quotaUsedPct ?? 0}% of your ${m.quotaPct ?? 100}%${poolTag} share) is over quota.`
          : `⚠ Usage share (${m.sharePct ?? 0}%) is above allocated family quota (${m.quotaPct ?? 100}%).`;
      console.warn(`${logPrefix}${msg}`);
    } else if (m.quotaStatus === 'warn') {
      const msg =
        m.quotaMode === 'subscription'
          ? `! Weekly subscription limit (${m.quotaUsedPct ?? 0}% of your ${m.quotaPct ?? 100}%${poolTag} share) is approaching quota.`
          : `! Usage share (${m.sharePct ?? 0}%) is approaching/exceeding allocated family quota (${m.quotaPct ?? 100}%).`;
      console.warn(`${logPrefix}${msg}`);
    }
    if (verNotice) console.warn(`${logPrefix}${verNotice}`);
  }
  return res;
}

async function runHookCommand(eventArg) {
  try {
    let raw = '';
    for await (const chunk of process.stdin) {
      raw += chunk;
    }
    const trimmed = raw.replace(/^\uFEFF/, '').trim();
    let payload = {};
    if (trimmed) {
      try {
        payload = JSON.parse(trimmed);
      } catch {
        payload = {};
      }
    }

    if (eventArg === 'pre-invocation') {
      const response = await handlePreInvocation(payload, { home: homedir(), cliPath: THIS_CLI_PATH });
      process.stdout.write(JSON.stringify(response || {}));
      return;
    }
    if (eventArg === 'statusline') {
      const { runStatusLineHook } = await import('./statusline-hook.mjs');
      await runStatusLineHook(new URL('../bin/agy-family.mjs', import.meta.url));
      return;
    }
    if (eventArg === 'stop' || eventArg === 't3-stop' || eventArg === 'acp-stop') {
      const t3 = eventArg === 't3-stop';
      // Ephemeral T3 title/commit helpers delete their DB after returning.
      if (t3 && /(?:^|[\\/])t3-antigravity-text-[^\\/]+[\\/]?$/.test(payload?.cwd || '')) {
        process.stdout.write('{}');
        return;
      }
      // An existing session may retain an old Stop command after acp remove.
      if (eventArg === 'acp-stop') {
        const profile = process.env.GEMINI_HOME;
        // An explicit --gemini-dir can override the caller's GEMINI_HOME.
        // agy uses the plugin directory as the hook's working directory.
        const active = readAcpProfiles().some(p => !p.noHook && (
          (profile && physicalPath(p.dir) === physicalPath(profile)) ||
          physicalPath(join(p.dir, 'config', 'plugins', 'agy-family-sync')) === physicalPath(process.cwd())
        ));
        if (!active) {
          process.stdout.write('{}');
          return;
        }
      }
      // Hosted identity is verified per conversation root, never via a native slot.
      const surface = eventArg === 'stop' ? detectHookSurface(payload) : 'hosted';
      const hookEmail = surface !== 'hosted' && extractEmailFromHookPayload(payload);
      if (hookEmail) {
        const h = hashEmailSha256(hookEmail);
        if (h) writeActiveAccountCache(h, { home: homedir(), slot: surface, source: 'hook' });
      }
      const response = handleStop({
        home: homedir(),
        executable: process.execPath,
        cliPath: THIS_CLI_PATH,
        // Detached uploads can outlive the plugin. Don't lock its directory
        // as the worker's cwd on Windows during hook off or profile removal.
        spawnFn: surface === 'hosted'
          ? (exe, args, opts) => spawn(exe, args, { ...opts, cwd: homedir(), env: hostedWorkerEnv(opts.env || process.env) })
          : spawn,
      });
      process.stdout.write(JSON.stringify(response || {}));
      return;
    }
    process.stdout.write('{}');
  } catch {
    // Always fail open so hook glitches never block Antigravity IDE or CLI turns.
    if (eventArg !== 'statusline') process.stdout.write('{}');
  }
}

function reportHostedPlugins(info, changesOnly = false) {
  for (const [label, status] of [['T3 Code', info?.t3], ['ACP', info?.acp]]) {
    if (!status || (!status.profiles && !status.skipped) || (changesOnly && !status.changed && !status.skipped)) continue;
    console.log(`  ${label}    : Stop plugin installed in ${status.installed}/${status.profiles} profiles`);
    if (status.changed) console.log(`  Restart existing ${label} sessions to load the plugin.`);
    if (status.skipped) console.warn(`  Skipped ${status.skipped} inaccessible, linked or modified ${label} locations. Use "agy-family sync --watch" if needed.`);
  }
}

async function performJoin({ rawInvite, noHook = false, force = false }) {
  let next;
  try {
    next = await joinFamilyBoard(rawInvite, { forceReplace: force });
  } catch (err) {
    if (err?.code === 'MEMBERSHIP_CONFLICT' && !force && process.stdin.isTTY && process.stdout.isTTY) {
      console.warn(`\n⚠ ${err.message}`);
      const answer = await promptText({ message: '是否覆盖替换冲突的旧家庭组？输入 yes 确认，留空取消', defaultValue: '' });
      if (answer && /^(y|yes)$/i.test(answer.trim())) {
        next = await joinFamilyBoard(rawInvite, { forceReplace: true });
      } else {
        console.log('已取消加入，现有家庭组配置未改动。');
        return null;
      }
    } else {
      throw err;
    }
  }
  const actionTag =
    next.joinAction === 'added'
      ? ` (added group #${next.totalMemberships}; distinct bound emails coexist automatically)`
      : next.joinAction === 'replaced'
        ? ' (replaced previous conflicting group)'
        : next.joinAction === 'updated'
          ? ' (updated existing group)'
          : '';
  console.log(`✓ Saved invite for "${next.memberName || 'member'}" -> ${next.url}${actionTag}`);
  if (next.totalMemberships > 1) {
    console.log(`  Joined Groups : ${next.totalMemberships} groups on this device (run "agy-family ls" to inspect)`);
  }

  if (!noHook) {
    const info = installAntigravityIntegration({
      executable: process.execPath,
      cliPath: THIS_CLI_PATH,
    });
    console.log(`✓ Installed /family zero-token command & auto-sync hook (${info.hooksFile})`);
    reportHostedPlugins(info);
    const tap = installStatusLineTap({
      executable: process.execPath,
      cliPath: THIS_CLI_PATH,
    });
    console.log(
      `✓ Enabled zero-secret statusLine quota capture (${tap.chained ? 'chained seamlessly with your existing statusLine' : 'standalone'})`,
    );
  }

  await runSyncOnce({ cfg: next, dryRun: false, fullSync: true, trigger: 'join' });
  if (!noHook) {
    console.log('Tip: Type "/family" inside Antigravity IDE or agy CLI anytime.');
  }
  return next;
}

async function bindMasterAccountLocally({
  emailAddress = '',
  emailHash = '',
  maskedEmail = '',
  boundSource = '',
  boardMgr = null,
  targetUrl = '',
  targetKey = '',
  explicitAdminKey = false,
  hostId = '',
  force = false,
  probeLive = true,
  noHook = false,
  initialSnapshot = null,
} = {}) {
  const cleanAddr = String(emailAddress || '').trim().toLowerCase();
  const resolvedHash = String(emailHash || (cleanAddr ? hashEmailSha256(cleanAddr) : '')).trim().toLowerCase();
  const resolvedMask = String(maskedEmail || (cleanAddr ? maskEmailHint(cleanAddr) : '')).trim();
  if (!normalizeSha256Hex(resolvedHash)) throw new Error('Specify a valid master email or sign in with "agy-family login".');

  const displayAcct = cleanAddr || resolvedMask || '(will lock onto active agy account)';
  // Reject known manager mismatch BEFORE writing master.json or claiming any pending refresh.
  if (boardMgr?.expected_email_hash && normalizeSha256Hex(boardMgr.expected_email_hash) !== resolvedHash) {
    throw new Error(
      `Board manager "${boardMgr.name}" is bound to ${boardMgr.email_address || boardMgr.email_hint}, which differs from ${displayAcct}. Aborted without changing local bindings or claiming refresh.`,
    );
  }

  const boardMgrMatches = Boolean(
    boardMgr?.expected_email_hash && normalizeSha256Hex(boardMgr.expected_email_hash) === resolvedHash,
  );
  const home = homedir();
  const rawTargetUrl = String(targetUrl || '').trim();
  const normTargetUrl = rawTargetUrl ? normalizeBaseUrl(rawTargetUrl) : '';
  const now = Date.now();
  const listConflictBindings = (reg, masterReg) =>
    normTargetUrl
      ? resolveEffectiveMasterBindings({ home, hosts: reg.hosts, masterReg }).filter(
          (b) => b.url && !sameBoardUrl(b.url, normTargetUrl) && normalizeSha256Hex(b.emailHash) === resolvedHash,
        )
      : [];
  const listConflictSnapshots = (reg, masterReg) =>
    listConflictBindings(reg, masterReg)
      .map((b) => bindingSnapshot(b))
      .sort((a, b) => a.url.localeCompare(b.url));
  const sameSnapshotList = (a, b) =>
    a.length === b.length && a.every((item, idx) => sameBindingSnapshot(item, b[idx]));
  const resolveTargetBinding = (reg, masterReg) =>
    normTargetUrl
      ? resolveEffectiveMasterBindings({ home, hosts: reg.hosts, masterReg }).find(
          (b) => b.url && sameBoardUrl(b.url, normTargetUrl),
        ) || null
      : null;
  const assertHostAndSnapshots = (reg, masterReg, expected, stage = 'bind') => {
    if (!explicitAdminKey && normTargetUrl && expected.prevHostKey) {
      const liveHost = reg.hosts.find((h) => sameBoardUrl(h.url, normTargetUrl)) || null;
      if (!liveHost || liveHost.adminKey !== expected.prevHostKey) {
        throw new Error(
          `Target hosted board "${hostId || normTargetUrl}" was unlinked or its admin key changed during ${stage}; aborted.`,
        );
      }
    }
    const curConflicts = listConflictSnapshots(reg, masterReg);
    const curTarget = resolveTargetBinding(reg, masterReg);
    if (!sameSnapshotList(curConflicts, expected.prevConflicts) || !sameBindingSnapshot(bindingSnapshot(curTarget), expected.prevTarget)) {
      throw new Error(`Master bindings changed concurrently during ${stage}; aborted without overwriting.`);
    }
  };
  const commitInLock = (reg, masterReg, entry, { pushedRemote = false } = {}) => {
    const activeHost = resolveHostEntry('', { home });
    const willReplaceDiffHash = resolveEffectiveMasterBindings({ home, hosts: reg.hosts, masterReg }).some((b) => {
      const bh = normalizeSha256Hex(b?.emailHash || '');
      if (!bh || bh === resolvedHash) return false;
      if (normTargetUrl) {
        if (b.url && sameBoardUrl(b.url, normTargetUrl)) return true;
        if (!b.url && !b.ambiguous && reg.hosts.length === 0) return true;
        return false;
      }
      return !b.url && !b.ambiguous;
    });
    return runMasterLocalCommit({
      home,
      pushedRemote,
      prepare: () => ({ needsCleanup: willReplaceDiffHash }),
      commit: (_plan, markMutated) => {
        markMutated();
        const installedStop =
          !noHook &&
          masterReg.bindings.length === 0 &&
          !readClientMemberships(home).memberships.length &&
          configureMasterStopHook({ home, cliPath: THIS_CLI_PATH });
        const up = upsertMasterConfig(entry, {
          home,
          force: Boolean(force),
          activeUrl: activeHost?.url || '',
          installedStop: installedStop || masterReg.installedStop,
          hosts: reg.hosts,
        });
        if (up.replacedHashes?.length > 0) {
          cleanupUnreferencedMasterAuth({ home, removedHashes: up.replacedHashes, hadInstalledStop: false });
        }
        return { ...up, installedStop };
      },
    });
  };

  const plan = withClientConfigLock(home, () => {
    const reg = readHostsRegistry({ home });
    const prevReg = readMasterRegistry({ home });
    const baseReg = initialSnapshot?.hostsReg || reg;
    const baseMasterReg = initialSnapshot?.masterReg || prevReg;
    const conflictBindings = listConflictBindings(baseReg, baseMasterReg);
    const existingTarget = resolveTargetBinding(baseReg, baseMasterReg);
    const expected = {
      prevConflicts: listConflictSnapshots(baseReg, baseMasterReg),
      prevTarget: bindingSnapshot(existingTarget),
      prevHostKey: targetKey,
    };
    assertHostAndSnapshots(reg, prevReg, expected, 'bind');
    const matchedHost = normTargetUrl ? reg.hosts.find((h) => sameBoardUrl(h.url, normTargetUrl)) : null;
    const resolvedHostId = hostId || matchedHost?.id || '';
    const entry = {
      ...(normTargetUrl ? { url: normTargetUrl, hostId: resolvedHostId } : {}),
      emailHash: resolvedHash,
      ...(cleanAddr ? { emailAddress: cleanAddr } : {}),
      maskedEmail: resolvedMask,
      boundAt: now,
    };
    if (conflictBindings.length > 0 && !force) {
      const first = conflictBindings[0];
      const err = new Error(
        `Master account ${resolvedMask || `#${resolvedHash.slice(0, 6)}`} is already bound to "${first.hostId || first.url}" (${first.url}). Pass --force to move it.`,
      );
      err.code = 'MASTER_BINDING_CONFLICT';
      err.conflict = first;
      throw err;
    }
    const isReplacingOrMoving = Boolean(
      conflictBindings.length > 0 || (existingTarget && normalizeSha256Hex(existingTarget.emailHash) !== resolvedHash),
    );
    if (isReplacingOrMoving && normTargetUrl && targetKey) {
      return {
        deferCommit: true,
        entry,
        ...expected,
      };
    }
    return { deferCommit: false, ...commitInLock(reg, prevReg, entry) };
  });

  let commit = plan;
  if (plan.deferCommit) {
    // Plain replacements and forced cross-board moves share one verification path:
    // do not claim pending refresh or mutate master.json until the target accepts.
    // Re-check host, key, source conflicts, and target binding after probe (before POST)
    // and again before commit. An HTTP request already emitted on the wire cannot be recalled.
    console.log('ℹ Verifying binding change against target board before updating local bindings...');
    const probe = probeLive
      ? await requestQuota({ home, expectedEmailHash: resolvedHash, automatic: false, quiet: false })
      : null;
    const quota = extractLocalSubscriptionQuota({ home, masterConfig: plan.entry });
    const cleanupLateCache = () => {
      if (!probe?.captured) return;
      try {
        withClientConfigLock(home, () => {
          withQuotaCacheLock(
            home,
            () => cleanupUnreferencedMasterAuth({ home, removedHashes: [resolvedHash], cacheOnly: true }),
            { busyTimeoutMs: 1000, busyRetries: 0 },
          );
        });
      } catch {
        // Never mask the primary failure with a secondary lock timeout while discarding late probe cache.
      }
    };
    withClientConfigLock(home, () => {
      try {
        assertHostAndSnapshots(readHostsRegistry({ home }), readMasterRegistry({ home }), plan, 'verification');
        if (!boardMgrMatches && (!quota || quota.emailHash !== resolvedHash)) {
          throw new Error(
            `Cannot verify target board acceptance for ${displayAcct} without a verified quota reading or confirmed board manager binding. Existing bindings were left unchanged.`,
          );
        }
      } catch (err) {
        cleanupLateCache();
        throw err;
      }
    });
    let pushedRemote = false;
    if (quota && quota.emailHash === resolvedHash) {
      let pushRes;
      try {
        pushRes = await pushMasterQuotaToServer({ url: normTargetUrl, adminKey: targetKey, quota });
        pushedRemote = true;
      } catch (err) {
        cleanupLateCache();
        throw err;
      }
      if (pushRes?.masterSubscriptionQuota) {
        console.log(`✓ Synced master subscription quota -> ${formatMasterQuotaLine(pushRes.masterSubscriptionQuota)}`);
      }
    }
    try {
      commit = withClientConfigLock(home, () => {
        const liveReg = readHostsRegistry({ home });
        const liveMasterReg = readMasterRegistry({ home });
        assertHostAndSnapshots(liveReg, liveMasterReg, plan, 'commit');
        return { deferCommit: true, ...commitInLock(liveReg, liveMasterReg, plan.entry, { pushedRemote }) };
      });
    } catch (err) {
      try {
        cleanupLateCache();
      } catch {}
      if (pushedRemote && !/Remote target board accepted/.test(String(err?.message || ''))) {
        throw new Error(
          `Remote target board accepted the quota upload (cannot be recalled), but local commit failed (${err.message}). Local bindings were left unchanged.`,
        );
      }
      throw err;
    }
  }

  const saved = commit.binding;
  const cfgFile = commit.filePath;
  const tap = !noHook && installStatusLineTap({
    executable: process.execPath,
    cliPath: THIS_CLI_PATH,
  });

  const srcNote = boundSource === 'board-manager' ? ` (aligned with board manager "${boardMgr?.name || 'Master'}")` : '';
  const boardNote = normTargetUrl ? ` -> ${commit.binding.hostId || normTargetUrl}` : '';
  console.log(`✓ Bound Master Subscription Account: ${displayAcct}${srcNote}${boardNote}`);
  if (commit.movedFrom) {
    console.log(`  Moved From    : ${commit.movedFrom.hostId || commit.movedFrom.url} (${commit.movedFrom.url})`);
  }
  console.log(`  Master Config : ${cfgFile} (account binding only)`);
  if (tap) console.log(`  Quota Capture : statusLine (${tap.chained ? 'chained' : 'standalone'})`);
  if (commit.installedStop) console.log('  IDE auto-sync : enabled after a turn');
  const remainingAmbiguous = (commit.saved?.bindings || []).filter((b) => b.ambiguous);
  if (remainingAmbiguous.length > 0) {
    console.warn(
      '⚠ 仍有未定锚的旧版主号绑定处于冻结状态，不会自动投递。请运行 agy-family master bind --group <组名> 或 agy-family master unlink legacy。',
    );
  }

  if (!probeLive || plan.deferCommit) return saved;
  if (targetUrl && targetKey) {
    console.log('ℹ Checking the bound account via the official agy CLI...');
    const syncRes = await runMasterQuotaSync({
      urlOverride: normTargetUrl || targetUrl,
      adminKeyOverride: targetKey,
      explicitAdminKey,
      refresh: true,
    });
    if (!syncRes) {
      console.log('ℹ Binding saved. Retry with "agy-family master sync" or sync a verified family member.');
    }
  } else {
    console.log('ℹ No hosted board linked yet — run "agy-family deploy" or "agy-family host link".');
  }
  return saved;
}

const LOCAL_ONLY_COMMANDS = new Set([
  'help',
  '--help',
  '-h',
  '--version',
  '-v',
  'audit',
  'hook',
  'uninstall',
  'trust-hosted',
]);

function runAcpCommand(args) {
  const home = homedir();
  const action = args[0] || 'list';
  const parsed = validateCommandArgs(args.slice(1), {
    command: 'acp ' + action,
    valueFlags: new Set(action === 'add' ? ['--app-data-dir'] : []),
    boolFlags: new Set(action === 'add' ? ['--no-hook'] : []),
  });
  if (action === 'list' && !parsed.positional.length) {
    const profiles = readAcpProfiles(home);
    if (!profiles.length) console.log('No custom ACP profiles. Default agy acp (including Paseo) shares the CLI store.');
    for (const profile of profiles) {
      console.log(`${profile.dir}${profile.noHook ? ' (scan only)' : ''}`);
      for (const dir of acpDataDirs(profile)) console.log('  ' + join(dir, 'conversations'));
    }
    return;
  }
  if (!['add', 'remove'].includes(action) || parsed.positional.length !== 1) {
    throw new Error('Usage: agy-family acp add <gemini-dir> [--app-data-dir <dir>] [--no-hook] | list | remove <gemini-dir>');
  }
  const dir = absoluteProfilePath(parsed.positional[0], home);
  const data = readSingleParsedFlag(parsed, '--app-data-dir');
  const dataDir = data ? absoluteProfilePath(data, home, dir) : '';
  const noHook = parsed.bools.has('--no-hook');
  withClientConfigLock(home, () => {
    const profiles = readAcpProfiles(home);
    const existing = profiles.find(p => p.dir === dir);
    const next = profiles.filter(p => p !== existing);
    if (action === 'add') {
      if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new Error('Create the ACP profile in your client before registering it.');
      const physical = physicalPath(dir);
      if (/[/\\]providers[/\\]antigravity[/\\][a-f0-9]{64}$/i.test(physical)) throw new Error('T3 Code profiles are discovered automatically.');
      if (next.some(p => physicalPath(p.dir) === physical)) throw new Error('This ACP profile is already registered under another path.');
      if (!dataDir && physical === physicalPath(join(home, '.gemini'))) throw new Error('The default agy acp home is already included.');
      next.push({ dir, dataDir, noHook });
    } else if (!existing) {
      throw new Error('ACP profile not registered. Run "agy-family acp list".');
    }
    if (next.length) writePrivateJson(acpProfilesPath(home), { version: 1, profiles: next });
    else rmSync(acpProfilesPath(home), { force: true });
    if (existing && !existing.noHook && (action === 'remove' || noHook)) {
      const removed = manageHostedPlugins({ home, kind: 'acp', action: 'remove', profiles: [existing] });
      if (removed.skipped) console.warn('Could not remove a modified or inaccessible ACP plugin. Your files were preserved.');
    }
    if (action === 'remove') {
      console.log('Removed the ACP registration. Conversation files are unchanged.');
      return;
    }
    console.log('Registered the ACP profile locally. Run "agy-family sync --dry-run --no-probe" to preview usage.');
    if (noHook) return;
    if (!inspectAntigravityIntegration({ home }).hookEnabled) {
      console.log('Auto-sync is disabled. Enable it with "agy-family hook on" or use "agy-family sync --watch".');
      return;
    }
    reportHostedPlugins(installHostedPlugins({ home, cliPath: THIS_CLI_PATH, discover: true }), true);
  });
}

async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0] || 'help';
  if (cmd === 'acp') return runAcpCommand(args.slice(1));

  const isLocalHookEvent = cmd === 'hook-run' && ['stop', 't3-stop', 'acp-stop', 'statusline'].includes(args[1]);
  const hasPreloadImport = process.execArgv.some((a) => a === '--import' || a.startsWith('--import='));
  if (
    !LOCAL_ONLY_COMMANDS.has(cmd) &&
    !isLocalHookEvent &&
    !hasPreloadImport &&
    !process.env.AGY_TEST_PROFILE &&
    !process.env.AGY_FAMILY_PROXY_BOOTSTRAPPED &&
    process.env.NODE_USE_ENV_PROXY === undefined &&
    !process.execArgv.includes('--use-env-proxy') &&
    hasHttpProxyEnv(process.env) &&
    supportsNodeUseEnvProxy()
  ) {
    const proxied = spawnSync(process.execPath, [...process.execArgv, THIS_CLI_PATH, ...args], {
      stdio: 'inherit',
      windowsHide: true,
      env: {
        ...process.env,
        NODE_USE_ENV_PROXY: '1',
        AGY_FAMILY_PROXY_BOOTSTRAPPED: '1',
      },
    });
    if (!proxied.error) {
      process.exit(proxied.status ?? (proxied.signal ? 1 : 0));
    }
  }

  // Keep the preview alias. Signing in is local and independent of any board.
  if (cmd === 'login' || cmd === 'logout') return runQuotaAuthCommand(cmd, args.slice(1));
  if (cmd === 'master' && args[1]?.toLowerCase() === 'login') return runQuotaAuthCommand('login', args.slice(2));

  if (cmd === 'drain-pending') {
    const membershipId = args[2] && args[2] !== '--no-probe' ? args[2] : '';
    const noProbe = args.includes('--no-probe');
    const resolveDrainCfg = () =>
      inspectAntigravityIntegration().hookEnabled &&
      (membershipId ? getMembershipById(homedir(), membershipId) : getRootMembership(homedir()));
    const initCfg = membershipId ? getMembershipById(homedir(), membershipId) : getRootMembership(homedir());
    const stateDir = membershipId ? resolveMembershipStateDir(homedir(), initCfg) : configBaseDir(homedir());
    await drainPendingSync({
      stateDir,
      worker: args[1],
      cliPath: THIS_CLI_PATH,
      noProbe,
      getConfig: resolveDrainCfg,
      stage: (cfg, assertCurrent) =>
        withClientSyncLock(
          homedir(),
          () => stageLocalTurnSnapshot({ cfg, home: homedir(), assertCurrent }),
          { stateDir: resolveMembershipStateDir(homedir(), cfg) },
        ),
      sync: async (cfg, assertCurrent) => {
        assertCurrent();
        const requests = new Map();
        const hostReg = readHostsRegistry();
        const matchedHost = hostReg.hosts.find((h) => sameBoardUrl(h.url, cfg?.url));
        if (
          matchedHost?.adminKey &&
          resolveBoardMaster({ url: matchedHost.url, reg: hostReg }).binding
        ) {
          await runMasterQuotaSync({
            quiet: true,
            urlOverride: matchedHost.url,
            adminKeyOverride: matchedHost.adminKey,
            automatic: true,
            noProbe,
            requests,
          }).catch(() => {});
        }
        const trigger = process.env.AGY_FAMILY_WAKE_REASON === 'stop' ? 'stop' : 'retry';
        return runSyncOnce({ cfg, quiet: true, automatic: true, requests, assertCurrent, trigger, noProbe });
      },
    });
    return;
  }
  // The OS may have stopped the detached worker (for example during reboot).
  // The first hook or CLI invocation can resume its saved work, even without a new Stop.
  if (
    !(cmd === 'sync' && args.includes('--dry-run')) &&
    !args.includes('--no-probe') &&
    !(cmd === 'master' && ['unlink', 'clear', 'remove'].includes(String(args[1] || '').toLowerCase())) &&
    !['audit', 'join', 'leave', 'uninstall', 'hook', 'update', 'upgrade', 'doctor', 'help', '--help', '-h', '--version', '-v'].includes(cmd) &&
    cmd !== 'hook-run'
  ) {
    try { recoverPendingSyncs(); } catch { /* Recovery must not interrupt the foreground command. */ }
  }
  if (cmd === 'hook-run') {
    await runHookCommand(args[1] || '');
    return;
  }

  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    printHelp();
    return;
  }

  if (cmd === '--version' || cmd === '-v') {
    console.log(CLI_VERSION);
    return;
  }

  if (cmd === 'doctor') {
    const parsed = validateCommandArgs(args.slice(1), {
      boolFlags: new Set(['--json', '--offline']),
      command: 'doctor',
    });
    if (parsed.positional.length > 0) {
      throw new Error(`Unexpected positional argument for "doctor": ${parsed.positional[0]}.`);
    }
    const report = await runFamilyDoctor({
      home: homedir(),
      offline: parsed.bools.has('--offline'),
      inspectIntegration: inspectAntigravityIntegration,
    });
    if (parsed.bools.has('--json')) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatDoctorReport(report));
    }
    if (report.status === 'error') process.exit(1);
    return;
  }

  if (cmd === 'join') {
    const noHook = args.includes('--no-hook');
    const force = args.includes('--force') || args.includes('-f');
    const inviteParts = args.slice(1).filter((a) => !a.startsWith('--') && a !== '-f');
    const raw = inviteParts.join(' ').trim();
    if (!raw) {
      console.error('Usage: agy-family join <agyfam://join?...> [--force] [--no-hook]');
      process.exit(1);
    }
    await performJoin({ rawInvite: raw, noHook, force });
    return;
  }

  if (cmd === 'trust-hosted') {
    const parsed = validateCommandArgs(args.slice(1), { command: cmd, valueFlags: new Set(['--group', '--host']) });
    const groupSelector = readSingleParsedFlag(parsed, ['--group', '--host']);
    const action = (parsed.positional[0] || 'status').toLowerCase();
    const enabled = ['on', 'enable', 'true'].includes(action);
    const orca = action === 'orca';
    if (parsed.positional.length > 1 || (!enabled && !orca && !['off', 'disable', 'false', 'status'].includes(action))) {
      throw new Error('Usage: agy-family trust-hosted [orca|on|off|status] [--group <name|index>]');
    }
    const select = state => {
      if (!groupSelector) return null;
      const target = findMembershipBySelector(state.memberships, groupSelector);
      if (!target) throw new Error(`Joined family group not found: "${groupSelector}".`);
      return target;
    };
    if (action === 'status') {
      const state = readClientMemberships();
      const target = select(state);
      const mode = m => m.trustHostedSources ? 'on' : m.trustVerifiedOrca ? 'orca' : 'off';
      const modes = new Set(state.memberships.map(mode));
      if (target) console.log(`trustHostedSources (${target.boardTitle || target.url}): ${mode(target)}`);
      else console.log(`trustHostedSources: ${modes.size > 1 ? 'mixed' : mode(state.memberships[0] || state)}`);
      return;
    }
    withClientConfigLock(homedir(), () => {
      const state = readClientMemberships();
      const target = select(state);
      const trust = { trustHostedSources: enabled, trustVerifiedOrca: orca };
      if (!state.memberships.length) {
        if (orca) throw new Error('Join a family before enabling verified Orca profiles.');
        writePrivateJson(clientConfigPath(), { ...getOrCreateClientConfig(), ...trust });
      } else {
        const memberships = state.memberships.map(m => target && m.id !== target.id ? m : { ...m, ...trust });
        writeClientMemberships(homedir(), { ...state, trustHostedSources: target ? state.trustHostedSources : enabled, memberships });
      }
    });
    console.log(orca
      ? '✓ Bound members now include Orca stores with a matching login. Use only with family-only Orca sessions. Unverified stores remain excluded.'
      : enabled
        ? '✓ Enabled trustHostedSources for unverified Orca/T3/ACP stores. Use only when all of them belong to your family account.'
        : '✓ Disabled trustHostedSources. Bound members skip Orca and unverified T3/ACP stores.');
    return;
  }

  if (cmd === 'sync') {
    const dryRun = args.includes('--dry-run');
    const watchTick = args.includes('--watch-tick');
    const watch = watchTick || args.includes('--watch');
    const recoverLegacyIde = args.includes('--recover-legacy-ide');
    if (recoverLegacyIde && watch) throw new Error('One-time IDE recovery cannot be combined with --watch.');
    const fullSync = args.includes('--full');
    const quiet = args.includes('--quiet');
    const refreshQuota = args.includes('--refresh-quota') || args.includes('--refresh');
    const noProbe = args.includes('--no-probe');
    const trustHosted = args.includes('--trust-hosted');
    const groupSelector = readSingleFlag(args, ['--group', '--host'], '--group/--host');
    const membershipIdSelector = readSingleFlag(args, ['--membership-id'], '--membership-id');
    const memberOnly = args.includes('--member-only') || Boolean(membershipIdSelector) || recoverLegacyIde;
    const daysIdx = args.indexOf('--days');
    const lookbackDays = daysIdx >= 0 ? Number(args[daysIdx + 1]) || 31 : 31;
    if (args.includes('--interval') && !quiet) {
      console.log('Sync interval is set on the family board. Local --interval is ignored.');
    }

    const resolveSyncTargets = async () => {
      const state = readClientMemberships();
      if (recoverLegacyIde && !groupSelector && !membershipIdSelector && state.memberships.length !== 1) {
        throw new Error('Choose a single joined family with --group for legacy IDE recovery.');
      }
      if (membershipIdSelector) {
        const found = state.memberships.find((m) => m?.id === membershipIdSelector) || null;
        if (!found) {
          if (quiet && noProbe) return { targets: [], masterOnlyHost: null, skipSilent: true };
          throw new Error(`Joined family group not found: "${membershipIdSelector}".`);
        }
        return { targets: [found], masterOnlyHost: null };
      }
      if (groupSelector) {
        const hostReg = readHostsRegistry();
        const qTrim = groupSelector.trim();
        const qLow = qTrim.toLowerCase().replace(/\/+$/, '');
        const isNumeric = /^\d+$/.test(qTrim);
        const isUrl = /^https?:\/\//i.test(qTrim);
        const matchedMemberships = findMatchingMemberships(state.memberships, groupSelector);
        const isExactMembership = (m) =>
          isNumeric ||
          (isUrl && sameBoardUrl(m.url, qTrim)) ||
          String(m.id || '').toLowerCase() === qLow ||
          String(m.memberId || '').toLowerCase() === qLow ||
          String(m.boardTitle || '').trim().toLowerCase() === qLow ||
          String(m.memberName || '').trim().toLowerCase() === qLow ||
          String(m.url || '').trim().toLowerCase().replace(/\/+$/, '') === qLow;
        const matchedHosts = [];
        let numericHostIndexMatched = false;
        if (isUrl) {
          for (const h of hostReg.hosts) {
            if (sameBoardUrl(h.url, groupSelector)) matchedHosts.push(h);
          }
        } else if (!memberOnly && (!isNumeric || matchedMemberships.length === 0)) {
          const exactHost = resolveHostEntry(groupSelector);
          if (exactHost) {
            matchedHosts.push(exactHost);
            if (isNumeric) numericHostIndexMatched = true;
          }
          if (!numericHostIndexMatched) {
            for (const { entry: h } of findMatchingHostEntries(groupSelector)) {
              if (!matchedHosts.some((x) => x.id === h.id)) matchedHosts.push(h);
            }
          }
        }
        const isExactHost = (h) =>
          numericHostIndexMatched ||
          (isUrl && sameBoardUrl(h.url, qTrim)) ||
          String(h.id || '').toLowerCase() === qLow ||
          String(h.name || '').toLowerCase() === qLow ||
          String(h.workerName || '').toLowerCase() === qLow ||
          String(h.boardTitle || '').trim().toLowerCase() === qLow ||
          String(h.url || '').trim().toLowerCase().replace(/\/+$/, '') === qLow;
        const boundMatchedHosts = memberOnly
          ? []
          : matchedHosts.filter((h) => h?.url && h.adminKey && resolveBoardMaster({ url: h.url, reg: hostReg }).binding);
        const anyExact = matchedMemberships.some(isExactMembership) || boundMatchedHosts.some(isExactHost);
        const effMemberships = anyExact ? matchedMemberships.filter(isExactMembership) : matchedMemberships;
        const effHosts = anyExact ? boundMatchedHosts.filter(isExactHost) : boundMatchedHosts;
        const byUrl = new Map();
        const ensureBucket = (rawUrl) => {
          const key = safeNormUrl(rawUrl) || String(rawUrl || '').replace(/\/+$/, '');
          if (!byUrl.has(key)) byUrl.set(key, { url: key, memberships: [], host: null });
          return byUrl.get(key);
        };
        for (const m of effMemberships) {
          if (m?.url) ensureBucket(m.url).memberships.push(m);
        }
        for (const h of effHosts) {
          if (h?.url) ensureBucket(h.url).host = h;
        }
        if (byUrl.size === 0) {
          if (matchedHosts.length > 1) throw new Error(formatHostSelectorError(groupSelector));
          throw new Error(`Joined family group not found: "${groupSelector}". Run "agy-family ls" to see joined groups.`);
        }
        if (byUrl.size > 1) {
          const lines = [...byUrl.values()].map((b, idx) => {
            const roles = [];
            if (b.host) roles.push(`托管宿主 ${b.host.id}`);
            if (b.memberships.length > 0) {
              roles.push(`成员 ${b.memberships.map((m) => m.memberName || m.id).join(', ')}`);
            }
            return `  [${idx + 1}] ${b.url} (${roles.join(' + ')})`;
          });
          throw new Error(
            `匹配到多个不同看板的家庭组（"${groupSelector}"），请改用完整 URL（例如 --group <url>）：\n${lines.join('\n')}`,
          );
        }
        const only = [...byUrl.values()][0];
        return { targets: only.memberships, masterOnlyHost: only.memberships.length === 0 ? only.host : null };
      }
      if (dryRun) {
        const { membership } = await resolveDefaultJoinedMembership();
        return { targets: [membership || readJsonSafe(clientConfigPath()) || {}], masterOnlyHost: null };
      }
      const valid = state.memberships.filter((m) => m.url && m.token);
      if (valid.length > 0) return { targets: valid, masterOnlyHost: null };
      return { targets: [getOrCreateClientConfig()], masterOnlyHost: null };
    };

    const runTick = async (isFirst) => {
      const forceProbeNow = Boolean(isFirst && refreshQuota && !noProbe && !dryRun);
      const requests = new Map();
      const { targets, masterOnlyHost, skipSilent } = await resolveSyncTargets();
      if (skipSilent) return;
      if (recoverLegacyIde && (targets.length !== 1 || !targets[0].expectedEmailHash)) {
        throw new Error('Choose a single email-bound family with --group for legacy IDE recovery.');
      }
      if ((isFirst || watchTick) && noProbe && !dryRun) recoverPendingSyncs({ targets, noProbe });
      const hostReg = readHostsRegistry();
      if (!dryRun && hostReg.hosts.length >= 2) {
        const froze = withClientConfigLock(homedir(), () => freezeLegacyMasterIfAmbiguous({ hostCount: hostReg.hosts.length }));
        if (froze && !quiet) {
          console.warn('! Legacy master binding is ambiguous across multiple boards and was skipped. Run "agy-family master bind --group <group>".');
        }
      }
      const candidateHosts = memberOnly
        ? []
        : masterOnlyHost
          ? [masterOnlyHost]
          : groupSelector
            ? hostReg.hosts.filter((h) => targets.some((t) => sameBoardUrl(t?.url, h?.url)))
            : hostReg.hosts;
      const masterHosts = candidateHosts.filter(
        (h) => h?.url && h.adminKey && resolveBoardMaster({ url: h.url, reg: hostReg }).binding,
      );
      const hasMemberClient = targets.some((t) => Boolean(t?.url && t?.token));
      const masterAppliesToSync = masterHosts.length > 0;
      if (isFirst && !dryRun && hasMemberClient) {
        const plugins = installHostedPlugins({ cliPath: THIS_CLI_PATH, discover: true });
        if (!quiet) reportHostedPlugins(plugins, true);
      }

      if (!dryRun && masterAppliesToSync) {
        for (const h of masterHosts) {
          try {
            const result = await runMasterQuotaSync({
              quiet,
              urlOverride: h.url,
              adminKeyOverride: h.adminKey,
              refresh: forceProbeNow,
              noProbe,
              requests,
            });
            if (!result && forceProbeNow && !watch) process.exitCode = 1;
          } catch (err) {
            if (forceProbeNow && !watch) process.exitCode = 1;
            if (!quiet) console.error(`Master quota sync error (${h.id}): ${err.message}`);
          }
        }
      }
      if (dryRun || hasMemberClient || !masterAppliesToSync) {
        let firstErr = null;
        for (const targetCfg of targets) {
          const multiLabel = targets.length > 1 ? sanitizeCliText(targetCfg.boardTitle || targetCfg.id || targetCfg.url, 32) : '';
          try {
            await runSyncOnce({
              cfg: targetCfg,
              trigger: watch ? 'watch' : 'manual',
              dryRun,
              fullSync: isFirst && fullSync,
              quiet,
              lookbackDays,
              noProbe,
              forceQuota: forceProbeNow,
              requests,
              trustHosted,
              recoverLegacyIde,
              multiLabel,
            });
          } catch (err) {
            // If this machine is also syncing master quota, don't fail the whole tick on a revoked member token.
            if (masterAppliesToSync && quiet && targets.length === 1) return;
            if (targets.length === 1) throw err;
            if (!firstErr) firstErr = err;
            if (!quiet) console.error(`[${multiLabel}] Sync error: ${err.message}`);
          }
        }
        if (firstErr && !quiet) throw firstErr;
      }
      if (forceProbeNow && !watch) {
        const probes = await Promise.all(requests.values());
        if (probes.length && !probes.some(p => p.captured)) process.exitCode = 1;
      }
    };

    await runTick(!watchTick);
    if (watch && !watchTick && !dryRun) {
      let announced = 0;
      const armWatch = () => {
        const liveState = readClientMemberships();
        const liveTargets = groupSelector
          ? [findMembershipBySelector(liveState.memberships, groupSelector)].filter(Boolean)
          : liveState.memberships;
        const intervals = liveTargets
          .filter((t) => t?.url && t?.token)
          .map((t) => resolveSyncIntervalSeconds({ stateDir: resolveMembershipStateDir(homedir(), t) }));
        const sec = intervals.length > 0 ? Math.min(...intervals) : resolveSyncIntervalSeconds();
        if (!quiet && sec !== announced) {
          announced = sec;
          console.log(`Watching local usage every ${sec}s with delta sync (Ctrl+C to stop)...`);
        }
        setTimeout(async () => {
          try {
            const installed = installedCliVersion();
            if (!installed) throw new Error('CLI installation incomplete. Will retry next interval.');
            if (installed === CLI_VERSION) await runTick(false);
            else await runUpdatedWatchTick(args);
          } catch (err) {
            if (!quiet) console.error(`Sync error: ${err.message}`);
          } finally {
            armWatch();
          }
        }, sec * 1000);
      };
      armWatch();
    }
    return;
  }

  if (cmd === 'hook') {
    const action = (args[1] || 'status').toLowerCase();
    if (action === 'on' || action === 'install') {
      const info = installAntigravityIntegration({
        executable: process.execPath,
        cliPath: THIS_CLI_PATH,
      });
      const tap = installStatusLineTap({
        executable: process.execPath,
        cliPath: THIS_CLI_PATH,
      });
      recoverPendingSyncs();
      reportHostedPlugins(info);
      console.log(
        `✓ Enabled /family slash command, Stop auto-sync & zero-secret statusLine quota capture:\n  Skill      : ${info.skillFile}\n  Hooks      : ${info.hooksFile}\n  statusLine : active (${tap.chained ? 'chained with existing statusLine' : 'standalone'})`,
      );
      return;
    }
    if (action === 'off' || action === 'uninstall' || action === 'remove') {
      const info = uninstallAntigravityIntegration();
      if (info.t3.skipped || info.acp.skipped) console.warn('Some hosted plugins could not be removed. Modified files are preserved.');
      const sl = listMasterConfigs().length === 0 ? uninstallStatusLineTap() : { restored: false };
      console.log(
        `✓ Removed agy-family hook (${info.removedHook ? 'deleted' : 'not present'}) and /family skill (${info.removedSkill ? 'deleted' : 'not present'})${sl.restored ? '; restored previous statusLine' : ''}.`,
      );
      return;
    }
    const status = inspectAntigravityIntegration();
    const tapStatus = inspectStatusLineTap();
    console.log(`Antigravity /family Integration:`);
    reportHostedPlugins({ t3: manageHostedPlugins(), acp: manageHostedPlugins({ kind: 'acp' }) });
    console.log(`  Hook       : ${status.hookInstalled ? (status.hookEnabled ? 'enabled' : 'disabled') : 'not installed'} (${status.hooksFile})`);
    const skillLabel = status.skillInstalled
      ? `installed (${status.skillFile})`
      : status.legacySkillInstalled
        ? `legacy path only (${status.legacySkillFile}) — run "agy-family hook on" to migrate to ${status.skillFile}`
        : `not installed (${status.skillFile})`;
    console.log(`  Skill      : ${skillLabel}`);
    console.log(
      `  statusLine : ${tapStatus.installed ? `active (${tapStatus.chained ? 'chained' : 'standalone'})` : 'not installed'}`,
    );
    return;
  }

  if (cmd === 'audit') {
    const groupSelector = readFlag(args, '--group') || readFlag(args, '--host') || (args[1] && !args[1].startsWith('--') ? args[1] : '');
    const { membership } = await resolveDefaultJoinedMembership({ selector: groupSelector });
    if (groupSelector && !membership) {
      console.error(`Joined family group not found: "${groupSelector}". Run "agy-family ls" to see joined groups.`);
      process.exit(1);
    }
    const last = readJsonSafe(lastPayloadPath(homedir(), membership));
    if (!last) {
      console.log('No payload has been synced from this device yet. Run "agy-family sync --dry-run" to preview.');
      return;
    }
    console.log(JSON.stringify(last, null, 2));
    return;
  }

  if (cmd === 'pricing') {
    const action = (args[1] || 'status').toLowerCase();
    const srcIdx = args.indexOf('--source');
    const source = srcIdx >= 0 ? args[srcIdx + 1] || 'auto' : 'auto';
    if (action === 'sync') {
      const res = await syncLocalPricingCache({ source, force: true });
      if (!res.ok) {
        console.error(`Pricing sync failed (${res.error || 'unknown error'}); falling back to ${res.source}.`);
        process.exit(1);
      }
      console.log(`✓ Synced ${res.count} model rates from ${res.source} -> ${res.cachePath}`);
      return;
    }
    const { customPricing, pricingCache } = readLocalPricingSources();
    const customCount = customPricing ? Object.keys(customPricing).length : 0;
    const cacheCount = pricingCache?.rates ? Object.keys(pricingCache.rates).length : 0;
    console.log('3-Tier Pricing Engine Status:');
    console.log(`  Tier 1 (Custom overrides) : ${customCount > 0 ? `${customCount} model(s)` : 'none'}`);
    console.log(
      `  Tier 2 (Live cache)       : ${cacheCount > 0 ? `${cacheCount} models (${pricingCache.source || 'models.dev'}, updated ${new Date(pricingCache.fetchedAt || 0).toISOString()})` : 'not synced yet (run "agy-family pricing sync")'}`,
    );
    console.log('  Tier 3 (Built-in table)   : active (calibrated from models.dev)');
    return;
  }

  if (cmd === 'ls' || cmd === 'list' || cmd === 'info' || cmd === 'groups') {
    const offline = args.includes('--offline') || args.includes('--no-net');
    const asJson = args.includes('--json');

    const reg = readHostsRegistry();
    const { memberships } = readClientMemberships();
    if (!offline && !readRecentCliSession()) await readOfficialAgyLogin();
    const localAcct = readLocalActiveEmailHint();
    const allMasters = listMasterConfigs();
    const activeHostForLs = resolveHostEntry('');
    const activeMasterResolved = activeHostForLs?.url
      ? resolveBoardMaster({ url: activeHostForLs.url, reg })
      : resolveBoardMaster({ reg });
    const mCfg = activeMasterResolved.binding;
    const hookSt = inspectAntigravityIntegration();
    const tapSt = inspectStatusLineTap();

    const hostInfos = await Promise.all(
      reg.hosts.map(async (h, idx) => {
        const isActive = h.id === reg.active;
        let overview = null;
        let fetchError = null;
        if (!offline && h.url && h.adminKey) {
          try {
            overview = await adminApiRequest({
              url: h.url,
              adminKey: h.adminKey,
              path: '/api/admin/overview',
              timeoutMs: 6_000,
            });
          } catch (err) {
            fetchError = err?.message || 'unreachable';
          }
        }
        const activeMembers = (overview?.members || []).filter((m) => m.active);
        const nowMs = Date.now();
        const onlineWindowMs = 15 * 60 * 1000;
        return {
          index: idx + 1,
          id: h.id,
          name: h.name || h.workerName || h.id,
          active: isActive,
          url: h.url || '',
          provider: h.provider || 'cloudflare',
          workerName: h.workerName || '',
          databaseName: h.databaseName || '',
          boardTitle: overview?.settings?.boardTitle || h.boardTitle || 'Antigravity 家庭组',
          accessMode: overview?.settings?.boardAccessMode || '',
          memberCount: overview ? activeMembers.length : null,
          members: activeMembers.map((m) => {
            const lastSeenAt = Number(m.last_seen_at ?? m.lastSeenAt ?? 0) || 0;
            const isOnline =
              typeof m.online === 'boolean'
                ? m.online
                : Boolean(lastSeenAt && nowMs - lastSeenAt <= onlineWindowMs);
            return {
              id: m.id,
              name: m.name,
              role: m.role || 'member',
              emailHint: overview?.settings?.maskPublicEmail
                ? (m.email_hint || m.emailHint || '')
                : (m.email_address || m.email_hint || m.emailHint || ''),
              online: isOnline,
              lastSeenAt: lastSeenAt || null,
              quotaPct: m.effective_quota_pct ?? m.quotaPct ?? null,
              accountStatus: m.account_status || m.accountStatus || 'unbound',
            };
          }),
          masterBinding: (() => {
            const r = resolveBoardMaster({ url: h.url, reg });
            if (r.binding) return { maskedEmail: formatMasterBindingLabel(r.binding, allMasters) };
            if (r.status === 'ambiguous-legacy') {
              return { ambiguous: true, maskedEmail: formatMasterBindingLabel(r.ambiguousBinding, allMasters) };
            }
            return null;
          })(),
          masterSubscriptionQuota: overview?.masterSubscriptionQuota || null,
          fetchError,
        };
      }),
    );

    const joinedInfos = await Promise.all(
      memberships.map(async (mCfgItem, idx) => {
        const joinedUrl = String(mCfgItem.url || '').replace(/\/+$/, '');
        const matchedHosted = joinedUrl ? hostInfos.find((h) => sameBoardUrl(h.url, joinedUrl)) || null : null;
        let joinedBoard = null;
        let joinedFetchError = null;
        if (!offline && joinedUrl && mCfgItem.token && !matchedHosted) {
          try {
            joinedBoard = await fetchBoardSummary({
              url: joinedUrl,
              token: mCfgItem.token,
              viewKey: mCfgItem.viewKey || '',
              period: 'today',
              timeoutMs: 6_000,
            });
          } catch (err) {
            joinedFetchError = err?.message || 'unreachable';
          }
        }
        const joinedMemberLive =
          matchedHosted?.members?.find((m) => (mCfgItem.memberId && m.id === mCfgItem.memberId) || (mCfgItem.memberName && m.name === mCfgItem.memberName)) ||
          joinedBoard?.members?.find((m) => (mCfgItem.memberId && m.id === mCfgItem.memberId) || (mCfgItem.memberName && m.name === mCfgItem.memberName)) ||
          null;
        let joinedAccountMatch = 'unbound';
        if (mCfgItem.expectedEmailHash) {
          if (!localAcct?.emailHash) joinedAccountMatch = 'unknown';
          else joinedAccountMatch = localAcct.emailHash === mCfgItem.expectedEmailHash ? 'matched' : 'mismatch';
        }
        return {
          index: idx + 1,
          id: mCfgItem.id,
          url: joinedUrl,
          boardTitle: matchedHosted?.boardTitle || joinedBoard?.boardTitle || mCfgItem.boardTitle || '',
          sameAsHostedIndex: matchedHosted?.index || null,
          sameAsHostedId: matchedHosted?.id || null,
          memberId: mCfgItem.memberId || '',
          memberName: joinedMemberLive?.name || mCfgItem.memberName || '',
          role: joinedMemberLive?.role || '',
          emailHint: joinedMemberLive?.emailHint || '',
          online: joinedMemberLive ? Boolean(joinedMemberLive.online) : null,
          accountMatch: joinedAccountMatch,
          hasExpectedEmailHash: Boolean(mCfgItem.expectedEmailHash),
          usageSince: mCfgItem.usageSince ?? null,
          deviceId: mCfgItem.deviceId || '',
          fetchError: joinedFetchError,
          lastSyncError: resolveActiveSyncError(homedir(), resolveMembershipStateDir(homedir(), mCfgItem)),
        };
      }),
    );
    const joinedInfo =
      joinedInfos.find((j) => j.accountMatch === 'matched') ||
      joinedInfos[0] ||
      null;

    if (asJson) {
      console.log(
        JSON.stringify(
          {
            version: CLI_VERSION,
            localAccount: localAcct
              ? { maskedEmail: localAcct.maskedEmail, source: localAcct.source }
              : null,
            hosted: hostInfos,
            joined: joinedInfo,
            joinedGroups: joinedInfos,
            masterBinding: mCfg
              ? { maskedEmail: formatMasterBindingLabel(mCfg, allMasters), tapInstalled: tapSt.installed, tapChained: tapSt.chained }
              : null,
            integrations: {
              hookEnabled: Boolean(hookSt.hookInstalled && hookSt.hookEnabled),
              skillInstalled: Boolean(hookSt.skillInstalled),
            },
          },
          null,
          2,
        ),
      );
      return;
    }

    const accessModeLabel = (mode) => {
      if (mode === 'cli-only') return 'cli-only (仅 CLI 免密登录)';
      if (mode === 'view-key') return 'view-key (访问口令)';
      if (mode === 'public') return 'public (公开只读)';
      return mode || '';
    };

    console.log(`agy-family v${CLI_VERSION} — 家庭组与账号总览\n`);

    console.log('👤 本机当前 Antigravity 账号:');
    if (localAcct) {
      console.log(`   ${localAcct.email || localAcct.maskedEmail}  (来源: ${localAcct.source})`);
    } else {
      console.log('   (未检测到本地已登录的 Antigravity 账号)');
    }

    console.log(`\n🏠 我管理的家庭组 (Hosted Groups — ${hostInfos.length}):`);
    if (hostInfos.length === 0) {
      console.log('   (暂无 — 运行 "agy-family deploy --self" 免费一键部署家庭组看板)');
    } else {
      for (const h of hostInfos) {
        const star = h.active ? '★ ' : '  ';
        const activeTag = h.active ? ' [当前默认]' : '';
        console.log(`   [${h.index}] ${star}${h.id}  (${h.boardTitle})${activeTag}`);
        console.log(`       网址   : ${h.url || '(未知)'}`);
        const infra = [
          h.provider,
          h.workerName ? `Worker: ${h.workerName}` : '',
          h.databaseName ? `D1: ${h.databaseName}` : '',
        ]
          .filter(Boolean)
          .join(' · ');
        if (infra) console.log(`       部署   : ${infra}`);
        if (h.accessMode) console.log(`       权限   : ${accessModeLabel(h.accessMode)}`);
        if (h.masterBinding) {
          console.log(
            `       主号绑 : ${h.masterBinding.ambiguous ? `${h.masterBinding.maskedEmail} (旧版待确认，不会自动投递)` : h.masterBinding.maskedEmail}`,
          );
        }
        const mqLine = formatMasterQuotaLine(h.masterSubscriptionQuota);
        if (mqLine) {
          const acctSuffix = h.masterSubscriptionQuota?.accountLabel
            ? ` (${h.masterSubscriptionQuota.accountLabel})`
            : '';
          console.log(`       主号   : ${mqLine}${acctSuffix}`);
        }
        if (h.fetchError) {
          console.log(`       状态   : 离线或无法连接 (${h.fetchError})`);
        } else if (offline) {
          console.log('       成员   : (已跳过联网查询，去掉 --offline 查看实时成员)');
        } else {
          console.log(`       成员   : ${h.memberCount}/6`);
          for (const m of h.members) {
            const roleTag = m.role === 'manager' ? '[主号]' : '[成员]';
            const emailStr = m.emailHint ? `  ${m.emailHint}` : '';
            const quotaStr = m.quotaPct != null ? ` · 份额 ${m.quotaPct}%` : '';
            const stateStr = m.online ? 'online' : 'offline';
            console.log(`         • ${m.name} ${roleTag}${emailStr}${quotaStr} · ${stateStr}`);
          }
        }
      }
    }

    console.log(`\n👥 我加入的家庭组 (Joined Groups — ${joinedInfos.length}):`);
    if (joinedInfos.length === 0) {
      console.log('   (暂未加入 — 运行 "agy-family join <邀请码>" 加入家庭组)');
    } else {
      for (const ji of joinedInfos) {
        const sameTag = ji.sameAsHostedIndex
          ? `  (同我管理的家庭组 [${ji.sameAsHostedIndex}] ${ji.sameAsHostedId})`
          : '';
        const matchBadge =
          ji.accountMatch === 'matched'
            ? ' [✓ 当前账号匹配]'
            : ji.accountMatch === 'mismatch'
              ? ' [⏸ 非当前账号 · 免计]'
              : '';
        if (joinedInfos.length > 1) {
          console.log(`   [${ji.index}] ${ji.boardTitle || ji.url}${matchBadge}${sameTag}`);
          console.log(`       网址   : ${ji.url}`);
        } else {
          console.log(`   网址   : ${ji.url}${sameTag}`);
          if (ji.boardTitle) console.log(`   看板   : ${ji.boardTitle}`);
        }
        const pad = joinedInfos.length > 1 ? '       ' : '   ';
        const roleTag = ji.role === 'manager' ? ' [主号]' : ji.role ? ' [成员]' : '';
        const onlineTag = ji.online === true ? ' · online' : ji.online === false ? ' · offline' : '';
        console.log(`${pad}成员   : ${ji.memberName || '(已绑定)'}${roleTag}${onlineTag}`);
        if (ji.emailHint || ji.hasExpectedEmailHash) {
          const matchLabel =
            ji.accountMatch === 'matched'
              ? '✓ 与本机当前账号匹配'
              : ji.accountMatch === 'mismatch'
                ? `⏸ 与本机当前账号(${localAcct?.email || localAcct?.maskedEmail || '未知'})不匹配，已免计`
                : '已绑定 SHA-256 邮箱';
          console.log(`${pad}绑定号 : ${ji.emailHint ? `${ji.emailHint} · ` : ''}${matchLabel}`);
        }
        if (ji.usageSince) {
          console.log(`${pad}起计   : ${new Date(ji.usageSince).toLocaleString()}`);
        }
        if (ji.deviceId) console.log(`${pad}设备ID : ${ji.deviceId}`);
        if (ji.fetchError) console.log(`${pad}状态   : 无法连接 (${ji.fetchError})`);
        if (ji.lastSyncError?.message) console.log(`${pad}同步告警 : ⚠ 最近后台同步失败 (${ji.lastSyncError.message})`);
      }
    }

    console.log('\n⚙ 本地自动化:');
    console.log(`   /family 钩子 : ${hookSt.hookInstalled && hookSt.hookEnabled ? '已启用' : '未启用'}`);
    const ambMasters = allMasters.filter((b) => isMasterBindingAmbiguous(b, reg.hosts.length));
    const tapLabel = tapSt.installed ? (tapSt.chained ? '已激活 (与原状态栏链式共存)' : '已激活 (独立)') : '未安装 statusLine 钩子';
    if (allMasters.length > 1 || (allMasters.length === 1 && !mCfg)) {
      console.log(
        `   主号余量采集 : ${allMasters.length} 条绑定${ambMasters.length ? `（含 ${ambMasters.length} 条旧版待确认）` : ''} · ${tapLabel}`,
      );
    } else {
      const masterDisplay = mCfg ? formatMasterBindingLabel(mCfg, allMasters) : '已绑定';
      const masterMatchNote =
        mCfg?.emailHash && localAcct?.emailHash && mCfg.emailHash !== localAcct.emailHash
          ? ` · 当前本机为 ${localAcct.email || localAcct.maskedEmail}（已隔离保护，不覆盖主号）`
          : '';
      console.log(`   主号余量采集 : ${mCfg ? `${masterDisplay} · ${tapLabel}${masterMatchNote}` : '未绑定'}`);
    }

    console.log('\n快捷命令:');
    if (hostInfos.length > 1) {
      console.log('   切换默认家庭组 : agy-family host use <组名或序号>');
      console.log('   打开指定家庭组 : agy-family open <组名或序号>  |  agy-family open --joined');
      console.log('   邀请家庭成员   : agy-family invite "名字" --group <组名或序号> --email "xxx@gmail.com"');
    } else {
      console.log('   免密打开看板 : agy-family open');
      if (hostInfos.length === 1 && joinedInfo && !joinedInfo.sameAsHostedIndex) {
        console.log('   打开加入的组 : agy-family open --joined');
      }
      if (hostInfos.length === 1) {
        console.log('   新建家庭组   : agy-family deploy --name <组名> --title "<看板标题>"');
      }
    }
    return;
  }

  if (cmd === 'open') {
    const printLinkOnly = args.includes('--link') || args.includes('--print-link') || args.includes('--url-only');
    const readonly = args.includes('--readonly') || args.includes('--member');
    const openJoined = args.includes('--joined');
    const ttlFlag = readFlag(args, '--ttl');
    const ttlSec = ttlFlag ? Number(ttlFlag) || 60 : printLinkOnly ? 300 : 60;
    const urlOverride = readFlag(args, '--url');
    const adminKeyOverride = readFlag(args, '--admin-key');
    const groupFlag = readFlag(args, '--group') || readFlag(args, '--host');

    const openValueFlags = new Set(['--ttl', '--url', '--admin-key', '--group', '--host']);
    let groupPositional = '';
    for (let i = 1; i < args.length; i++) {
      const a = args[i];
      if (openValueFlags.has(a)) {
        i += 1;
        continue;
      }
      if (a.startsWith('--')) continue;
      if (!groupPositional) groupPositional = a;
    }
    const groupSelector = groupFlag || groupPositional;

    const { state: openClientState, membership: defaultJoined } = await resolveDefaultJoinedMembership();
    const allJoined = openClientState.memberships;

    let selectedHost = null;
    let selectedJoined = null;
    if (groupSelector) {
      if (openJoined) {
        selectedJoined = findMembershipBySelector(allJoined, groupSelector);
      } else {
        selectedHost = resolveHostEntry(groupSelector);
        if (!selectedHost) {
          selectedJoined = findMembershipBySelector(allJoined, groupSelector);
        }
      }
      if (!selectedHost && !selectedJoined) {
        console.error(`Family group not found: "${groupSelector}". Run "agy-family ls" to see all family groups.`);
        process.exit(1);
      }
    } else if (!openJoined) {
      selectedHost = resolveHostEntry('');
    }
    if (!selectedJoined) {
      selectedJoined = defaultJoined;
    }

    const targetUrl = (urlOverride || (openJoined ? selectedJoined?.url : selectedHost?.url || selectedJoined?.url) || '').replace(/\/+$/, '');
    if (!targetUrl) {
      console.error(
        openJoined
          ? 'Not joined to any family board yet. Run "agy-family join <invite>".'
          : 'Not joined or linked to any family board yet. Run "agy-family join <invite>" or "agy-family deploy".',
      );
      process.exit(1);
    }

    const saved = savedBoardCredentials(targetUrl, { host: selectedHost, clients: allJoined, client: selectedJoined });

    const res = await requestWebLoginTicket({
      url: targetUrl,
      token: saved.token,
      adminKey: adminKeyOverride || (openJoined || (readonly && saved.token) ? '' : saved.adminKey),
      readonly: readonly || openJoined,
      ttlSec,
    });

    const roleLabel = res.scope === 'admin'
      ? `admin${res.memberName ? ` + ${res.memberName}` : ''}`
      : (res.memberName || 'member');
    if (printLinkOnly) {
      console.log(`One-time login link (${roleLabel}, valid ${res.expiresInSec}s, single use):`);
      console.log(res.enterUrl);
      return;
    }

    const opened = openUrlInSystemBrowser(res.enterUrl);
    if (opened) {
      console.log(`✓ Opened family board in browser (${roleLabel}, one-time ticket valid ${res.expiresInSec}s)`);
      console.log(`  Board URL : ${targetUrl}`);
      console.log('  Tip       : If the browser did not open, run "agy-family open --link".');
    } else {
      console.log(`One-time login link (${roleLabel}, valid ${res.expiresInSec}s, single use):`);
      console.log(res.enterUrl);
    }
    const matchedOpenJoined =
      selectedJoined && sameBoardUrl(selectedJoined.url, targetUrl)
        ? selectedJoined
        : allJoined.find((m) => sameBoardUrl(m.url, targetUrl)) || null;
    const lastResOpen = matchedOpenJoined ? readJsonSafe(lastResultPath(homedir(), matchedOpenJoined)) : null;
    const openVerNotice = lastResOpen
      ? formatCliVersionNotice({
          localVersion: CLI_VERSION,
          serverVersion: lastResOpen.serverVersion || '',
          minClientVersion: lastResOpen.minClientVersion || '',
          blockedByMinVersion: Boolean(lastResOpen.blockedByMinVersion),
        })
      : '';
    if (openVerNotice) console.warn(openVerNotice);
    return;
  }

  if (cmd === 'status') {
    const groupSelector = readFlag(args, '--group') || readFlag(args, '--host');
    const { state: statusClientState, membership: defaultJoined } = await resolveDefaultJoinedMembership();
    const allJoined = statusClientState.memberships;
    let host = groupSelector ? resolveHostEntry(groupSelector) : resolveHostEntry('');
    let selectedJoined = groupSelector ? findMembershipBySelector(allJoined, groupSelector) : defaultJoined;
    if (groupSelector && !host && !selectedJoined) {
      console.error(`Family group not found: "${groupSelector}". Run "agy-family ls" to see all family groups.`);
      process.exit(1);
    }
    const targetUrl = readFlag(args, '--url') || (groupSelector ? (host?.url || selectedJoined?.url) : (selectedJoined?.url || host?.url)) || '';
    if (!targetUrl) {
      console.error('Not joined to any family group yet. Run: agy-family join <agyfam://join?...>');
      process.exit(1);
    }
    const pIdx = args.indexOf('--period');
    const period = pIdx >= 0 ? args[pIdx + 1] || 'today' : 'today';
    const saved = savedBoardCredentials(targetUrl, { host, clients: allJoined, client: selectedJoined });
    const viewKey = readFlag(args, '--view-key') || saved.viewKey;
    const adminKey = readFlag(args, '--admin-key') || saved.adminKey;
    if (!viewKey && !saved.token && !adminKey) throw new Error('No credentials for this board. Join it or pass --view-key.');
    const board = await fetchBoardSummary({
      url: targetUrl,
      viewKey,
      token: saved.token,
      adminKey,
      period,
    });
    const s = board.summary || {};
    const headerExtra =
      s.quotaMode === 'pool'
        ? `Pool Used ${s.poolUsedPct ?? 0}% (${Number(s.poolTotalCredits || 0).toLocaleString()} Credits · ref $${Number(s.totalUsd || 0).toFixed(2)})`
        : s.quotaMode === 'subscription'
          ? `Weekly Quota Used ${s.poolUsedPct ?? 0}% · Ref $${Number(s.totalUsd || 0).toFixed(2)}`
          : `Ref $${Number(s.totalUsd || 0).toFixed(2)}`;
    console.log(
      `${sanitizeCliText(board.boardTitle, 60)} (${sanitizeCliText(board.period, 20)}) — Online ${s.onlineCount}/${s.memberCount} (limit ${s.maxMembers || 6}) · ${headerExtra}`,
    );
    const mqLine = formatMasterQuotaLine(board.masterSubscriptionQuota);
    if (mqLine) console.log(`  ${sanitizeCliText(mqLine, 200)}`);
    for (const w of s.quotaWindows || []) {
      if (!w.unlimited && w.status === 'pending' && (w.reason === 'no-matching-usage' || String(w.pool || '').endsWith('weekly'))) {
        const hasUsage = (Number(w.tokens) || 0) > 0 || (Number(w.steps) || 0) > 0;
        const prefix = w.reason === 'coverage' && hasUsage ? 'Quota estimating' : 'Family quota pending';
        console.log(`  ${prefix} · ${formatPendingWindow(w, 'en')}`);
      }
    }
    for (const m of board.members || []) {
      const role = m.role === 'manager' ? ' [Master]' : '';
      const qStatus = m.quotaStatus || 'ok';
      const flag = qStatus === 'pending'
        ? ' [PERSONAL SHARE PENDING]'
        : qStatus === 'over'
          ? (m.quotaProvisional ? ' [OVER SHARE · EST]' : ' [OVER SHARE]')
          : qStatus === 'warn'
            ? (m.quotaProvisional ? ' [ABOVE SHARE · EST]' : ' [ABOVE SHARE]')
            : '';
      const acctFlag =
        m.accountStatus === 'mismatch'
          ? ' [non-family paused]'
          : m.accountStatus === 'verified'
            ? ' [✓ family acct]'
            : '';
      const shareStr = `${Number(m.sharePct || 0).toFixed(1)}%`.padStart(6);
      const su = s.quotaMode === 'subscription' ? m.subscriptionUsage || null : null;
      const gP = su?.gemini?.available ? su.gemini : null;
      const cP = su?.thirdParty?.available ? su.thirdParty : null;
      let quotaRaw = `quota ${Number(m.quotaPct ?? 100).toFixed(1)}%`;
      if (gP || cP) {
        const availPools = [gP, cP].filter(Boolean);
        if (availPools.every((p) => p.unlimited)) {
          quotaRaw = 'quota ∞';
        } else if (gP && cP && (gP.unlimited || cP.unlimited || gP.quotaPct !== cP.quotaPct)) {
          const fmtP = (p) => (p.unlimited ? '∞' : `${Number(p.quotaPct ?? 0)}%`);
          quotaRaw = `quota G ${fmtP(gP)}/C ${fmtP(cP)}`;
        }
      }
      const quotaStr = quotaRaw.padEnd(13);
      console.log(
        `  ${(sanitizeCliText(m.name, 40) + role).padEnd(18)} ${shareStr} of reported usage (${Number(m.usedTokens || 0)} tokens · ${Number(m.steps || 0)} steps · ${quotaStr} · ref $${Number(m.usedUsd || 0).toFixed(2)})  ${m.online ? 'online' : 'offline'}${acctFlag}${flag}`,
      );
      for (const dev of m.recentDevices || []) {
        console.log(`    ${sanitizeCliText(dev.tag, 12)} · usage synced through ${dev.usageThroughAt ? new Date(dev.usageThroughAt).toLocaleString() : 'unknown'}`);
      }
    }
    const matchedStatusJoined =
      selectedJoined && sameBoardUrl(selectedJoined.url, targetUrl)
        ? selectedJoined
        : allJoined.find((m) => sameBoardUrl(m.url, targetUrl)) || null;
    const lastResStatus = matchedStatusJoined ? readJsonSafe(lastResultPath(homedir(), matchedStatusJoined)) : null;
    if (lastResStatus?.lowerBoundBucketCount) console.warn(recoveryLimitNotice(lastResStatus.lowerBoundBucketCount));
    if (lastResStatus?.expiredBucketCount) console.warn(expiredUsageNotice(lastResStatus.expiredBucketCount, matchedStatusJoined));
    const statusVerNotice = formatCliVersionNotice({
      localVersion: CLI_VERSION,
      serverVersion: board.serverVersion || lastResStatus?.serverVersion || '',
      minClientVersion: lastResStatus?.minClientVersion || '',
      blockedByMinVersion: Boolean(lastResStatus?.blockedByMinVersion),
    });
    if (statusVerNotice) console.warn(`\n${statusVerNotice}`);
    return;
  }

  if (cmd === 'leave') {
    const leaveAll = args.includes('--all') || args.includes('all');
    const selector = readFlag(args, '--group') || (args[1] && !args[1].startsWith('--') && args[1].toLowerCase() !== 'all' ? args[1] : '');
    const res = removeClientMembership(homedir(), selector, { all: leaveAll });
    if (res.ambiguous) {
      console.error(`This device is joined to ${res.remaining.length} family groups. Specify which group to leave or pass "--all":`);
      res.remaining.forEach((m, idx) => {
        console.error(`  [${idx + 1}] ${m.boardTitle || m.url} (${m.memberName || m.id}) — ${m.url}`);
      });
      console.error('\nExamples:\n  agy-family leave 2\n  agy-family leave --all');
      process.exit(1);
    }
    if (res.notFound) {
      console.error(`Joined family group not found: "${selector}". Run "agy-family ls" to see joined groups.`);
      process.exit(1);
    }
    if (res.remaining.length === 0) {
      removeHostedPlugins();
      console.log('✓ Disconnected from family group and removed local invite token.');
    } else {
      const removed = res.removed[0];
      console.log(`✓ Disconnected from "${removed?.boardTitle || removed?.url || selector}" (${res.remaining.length} group(s) remaining on this device).`);
    }
    return;
  }

  if (cmd === 'uninstall') {
    const purgeHosts = args.includes('--purge-hosts');
    const safeRm = (targetPath, opts = { force: true }) => {
      try {
        rmSync(targetPath, opts);
      } catch {
        // Ignore transient Windows EBUSY/EPERM on locked SQLite handles so sensitive credentials are always purged.
      }
    };
    try {
      cancelAllPendingSyncs();
    } catch {}
    try {
      uninstallAntigravityIntegration();
    } catch {}
    try {
      uninstallStatusLineTap();
    } catch {}
    try {
      removeMasterConfig({ all: true });
    } catch {}
    const cfgDir = configBaseDir();
    const hadHosts = existsSync(hostConfigPath()) || existsSync(hostsRegistryPath());

    // 1. Delete sensitive credentials FIRST (including per-membership tokens) before touching SQLite lock DBs.
    safeRm(join(cfgDir, 'client.json'));
    safeRm(join(cfgDir, 'family-quota-auth.json'));
    let quotaCleanupFailed = false;
    try {
      removeAllQuotaProfiles();
    } catch {
      // Continue purging the other local credentials even if a running agy
      // still holds a file open in a saved quota profile.
      quotaCleanupFailed = true;
    }
    if (purgeHosts) {
      safeRm(hostConfigPath());
      safeRm(hostsRegistryPath());
    }
    safeRm(join(cfgDir, 'hosts'), { recursive: true, force: true });
    const membershipsDir = join(cfgDir, 'memberships');
    if (existsSync(membershipsDir)) {
      try {
        for (const entry of readdirSync(membershipsDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const mSub = join(membershipsDir, entry.name);
          for (const secretFile of ['client.json', 'last-payload.json', 'last-result.json', 'synced-hashes.json', 'account-ledger.json']) {
            safeRm(join(mSub, secretFile));
          }
        }
      } catch {}
      safeRm(membershipsDir, { recursive: true, force: true });
    }

    // 2. Remove remaining caches, update artifacts, and lock DBs cleanly.
    for (const f of [
      'acp-profiles.json',
      'synced-hashes.json',
      'pending-buckets.json',
      'replay-totals.json',
      'local-odometer-baseline.json',
      'expired-buckets.json',
      'account-ledger.json',
      'last-result.json',
      'last-payload.json',
      'last-reminder.json',
      'lock-state.json',
      'lock-notices.db',
      'hook-check.json',
      'last-version-reminder.json',
      'version-reminder.json',
      'scan-cache.json',
      'active-account.json',
      'auto-sync.json',
      'pending-sync.db',
      'upload-lock.db',
      'client-config.lock.db',
      'quota-profiles.lock.db',
      'quota-cache.lock.db',
      'sync-schedule.json',
      'cloud-quota-backoff.json',
      'quota-cache.json',
      'statusline-chain.json',
      'quota-probe.json',
      'last-quota-probe.json',
      'last-master-push.json',
      'last-member-quota-push.json',
      'last-idle-coverage-push.json',
      'pricing-cache.json',
      'update.lock',
      'last-update.log',
      'last-update-result.json',
      'win-launcher.json',
      'bin',
    ]) {
      safeRm(join(cfgDir, f));
    }
    if (quotaCleanupFailed) {
      throw new Error('Could not remove all saved quota sign-ins. Check folder permissions, close agy and retry "agy-family logout --all".');
    }
    if (purgeHosts) {
      console.log('✓ Removed agy-family hook, /family skill, member credentials, and saved host admin keys.');
    } else {
      console.log('✓ Removed agy-family hook, /family skill, and local member credentials.');
      if (hadHosts) {
        console.log('ℹ Saved hosted-board admin keys (host.json / hosts.json) were preserved. Pass "--purge-hosts" to delete them too.');
      }
    }
    return;
  }

  if (cmd === 'update' || cmd === 'upgrade') {
    const alsoDeploy = args.includes('--server') || args.includes('--deploy');
    const fromHook = args.includes('--from-hook');
    const isWin = process.platform === 'win32';
    const home = homedir();
    const cfgDir = configBaseDir(home);
    const lockPath = join(cfgDir, 'update.lock');
    const resultPath = join(cfgDir, 'last-update-result.json');

    const writeUpdateResult = (payload) => {
      if (!fromHook) return;
      try {
        writeJsonAtomic(resultPath, { fromVersion: CLI_VERSION, finishedAt: Date.now(), ...payload }, 0o600);
      } catch {}
    };

    if (fromHook && existsSync(join(dirname(THIS_CLI_PATH), '..', '..', '..', '.git'))) {
      writeUpdateResult({ ok: false, reason: 'git-checkout' });
      console.error('Local git checkout detected; skipping npm global update.');
      process.exitCode = 2;
      return;
    }

    mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
    const tryAcquireUpdateLock = () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const fd = openSync(lockPath, 'wx', 0o600);
          try {
            writeSync(fd, `${JSON.stringify({ pid: process.pid, startedAt: Date.now() })}\n`, null, 'utf8');
          } finally {
            closeSync(fd);
          }
          return true;
        } catch (err) {
          if (err?.code !== 'EEXIST') return false;
          const activeLock = readActiveUpdateLock(home);
          if (activeLock && activeLock.pid === process.pid) return true;
          if (activeLock && activeLock.pid && activeLock.pid !== process.pid) return false;
          try {
            rmSync(lockPath, { force: true });
          } catch {}
        }
      }
      return false;
    };

    if (!tryAcquireUpdateLock()) {
      writeUpdateResult({ ok: false, reason: 'already-running' });
      console.log('Another agy-family update is already in progress.');
      process.exitCode = fromHook ? 3 : 0;
      return;
    }

    // Headless collectors and deliberately disabled clients should stay that way.
    const refreshHooks = !args.includes('--no-hook') && inspectAntigravityIntegration({ home }).hookEnabled;
    const npmEnv = {
      ...process.env,
      PATH: `${dirname(process.execPath)}${isWin ? ';' : ':'}${process.env.PATH || ''}`,
    };
    const npmCli = resolveNpmCliScript();
    const runNpm = (npmArgs, extraOpts = {}) =>
      npmCli
        ? spawnSync(process.execPath, [npmCli, ...npmArgs], {
            windowsHide: true,
            env: npmEnv,
            ...extraOpts,
          })
        : spawnSync(isWin ? 'npm.cmd' : 'npm', npmArgs, {
            shell: isWin,
            windowsHide: true,
            env: npmEnv,
            ...extraOpts,
          });

    try {
      console.log(`Updating agy-family (current v${CLI_VERSION}) via npm...`);
      const installRes = runNpm(['install', '-g', 'agy-family@latest'], { stdio: 'inherit' });
      if (installRes.status !== 0) {
        // Avoid writing a generic "npm exited with code N" error when fromHook so the hook surfaces
        // the real last npm diagnostic line from `last-update.log`.
        writeUpdateResult({
          ok: false,
          exitCode: installRes.status ?? 1,
          ...(installRes.error?.message ? { error: String(installRes.error.message) } : {}),
        });
        if (!fromHook) {
          console.error('✗ Failed to upgrade agy-family via npm. Try running manually:\n  npm i -g agy-family@latest' +
            (refreshHooks ? ' && agy-family hook on' : ''));
        }
        process.exitCode = installRes.status || 1;
        return;
      }

      // Resolve the newly installed global CLI path (crucial when invoked via npx / pnpm / volta / alternate prefix).
      let targetCliPath = THIS_CLI_PATH;
      try {
        const rootRes = runNpm(['root', '-g'], { encoding: 'utf8', timeout: 5_000 });
        const globalRoot = String(rootRes.stdout || '').trim().split(/\r?\n/).find(Boolean) || '';
        if (globalRoot) {
          const candidate = join(globalRoot, 'agy-family', 'packages', 'cli', 'bin', 'agy-family.mjs');
          if (existsSync(candidate)) targetCliPath = candidate;
        }
      } catch {}

      if (refreshHooks) {
        console.log('\nRefreshing Antigravity hooks & /family skill...');
        const hookRes = spawnSync(process.execPath, [targetCliPath, 'hook', 'on'], {
          stdio: 'inherit',
          windowsHide: true,
          env: npmEnv,
        });
        if (hookRes.status !== 0) {
          installAntigravityIntegration({ executable: process.execPath, cliPath: targetCliPath });
          installStatusLineTap({ executable: process.execPath, cliPath: targetCliPath });
        }
      }

      let toVersion = CLI_VERSION;
      try {
        const verRes = spawnSync(process.execPath, [targetCliPath, '--version'], {
          encoding: 'utf8',
          windowsHide: true,
          env: npmEnv,
        });
        const detected = String(verRes.stdout || '').trim().replace(/^v/i, '');
        if (/^\d+\.\d+\.\d+$/.test(detected)) toVersion = detected;
      } catch {}

      if (toVersion !== CLI_VERSION) {
        // Clear stale legacy version-block markers across joined memberships so upgraded clients recover immediately.
        try {
          const { memberships } = readClientMemberships(home);
          for (const m of memberships) {
            const mLastPath = join(resolveMembershipStateDir(home, m), 'last-result.json');
            const prev = readJsonSafe(mLastPath);
            if (prev && prev.blockedByMinVersion) {
              writeJsonAtomic(mLastPath, { ...prev, blockedByMinVersion: false }, 0o600);
            }
          }
        } catch {}
      }

      writeUpdateResult({ ok: true, toVersion });
      const hosted = resolveHostEntry('');
      if (alsoDeploy) {
        if (!hosted) {
          console.log('\nℹ No hosted Cloudflare board found locally (skipping --server deploy).');
        } else {
          console.log('\nUpgrading hosted Cloudflare Workers board...');
          const depRes = spawnSync(process.execPath, [targetCliPath, 'deploy'], {
            stdio: 'inherit',
            windowsHide: true,
            env: npmEnv,
          });
          if (depRes.status !== 0) {
            process.exitCode = depRes.status || 1;
            return;
          }
        }
      } else if (hosted && !fromHook) {
        console.log('\nℹ Tip: To also upgrade your hosted cloud board, run "agy-family deploy" (or "agy-family update --server").');
      }
      console.log(refreshHooks ? '✓ agy-family CLI & hooks are up to date.' : '✓ agy-family CLI is up to date. Hooks unchanged.');
    } finally {
      try {
        const curLock = readJsonSafe(lockPath);
        if (!curLock || curLock.pid === process.pid) {
          rmSync(lockPath, { force: true });
        }
      } catch {}
    }
    return;
  }

  if (cmd === 'deploy' || cmd === 'up') {
    const workerName = readFlag(args, '--name');
    const databaseName = readFlag(args, '--db-name');
    const databaseId = readFlag(args, '--db-id');
    const boardTitle = readFlag(args, '--title');
    const adminKey = readFlag(args, '--admin-key');
    const rotateKey = args.includes('--rotate-key');
    const dryRun = args.includes('--dry-run');
    const explicitSelf = args.includes('--self') || args.includes('--join-self');
    const explicitNoSelf = args.includes('--no-self');
    const explicitWizard = args.includes('--wizard');
    const noWizard = args.includes('--no-wizard') || args.includes('--yes');
    const noMaster = args.includes('--no-master');
    const noOpen = args.includes('--no-open');
    const explicitOpen = args.includes('--open');
    const noHook = args.includes('--no-hook');
    const explicitMember = readFlag(args, '--member');
    const explicitEmail = readFlag(args, '--email');
    const selfQuota = readFlag(args, '--quota');

    let joinSelf = explicitSelf;
    let selfEmail = explicitEmail;
    let selfName = explicitMember;
    let bindMasterAfter = explicitSelf && !noMaster;
    let openAfter = explicitOpen;

    const targetHostKey = workerName ? sanitizeWorkerName(workerName) : '';
    const existingHost = targetHostKey ? resolveHostEntry(targetHostKey) : resolveHostEntry('');
    const isFreshDeploy = !existingHost;
    const isInteractiveTty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
    const shouldRunWizard =
      !dryRun &&
      !noWizard &&
      isInteractiveTty &&
      (explicitWizard || (isFreshDeploy && !explicitSelf && !explicitNoSelf && !explicitEmail && !explicitMember));

    if (shouldRunWizard) {
      console.log('🚀 agy-family 首次部署向导（Cloudflare Workers + D1 免费层）');
      const candidates = await discoverLocalAccountCandidates({ officialEmail: (await readOfficialAgyLogin()).email });
      const picked = await pickAccountInteractive({
        title: '选择要绑定的家庭组管理员账号',
        candidates,
        allowSkip: true,
        skipLabel: '仅部署看板，暂不把本机加入成员',
      });
      if (picked.mode === 'cancel') {
        console.log('已取消部署。');
        return;
      }
      if (picked.mode === 'account') {
        joinSelf = true;
        selfEmail = picked.email;
        bindMasterAfter = !noMaster;
        const defaultName =
          (picked.email && picked.email.split('@')[0]) ||
          (() => {
            try {
              return userInfo().username || 'Owner';
            } catch {
              return 'Owner';
            }
          })();
        const enteredName = await promptText({
          message: '管理员显示名称',
          defaultValue: defaultName,
        });
        if (enteredName === null) {
          console.log('已取消部署。');
          return;
        }
        selfName = enteredName || defaultName;
      } else {
        joinSelf = false;
        bindMasterAfter = false;
      }
      openAfter = !noOpen;
    }

    if (!selfName) {
      selfName =
        (selfEmail && selfEmail.includes('@') ? selfEmail.split('@')[0] : '') ||
        (() => {
          try {
            return userInfo().username || 'Owner';
          } catch {
            return 'Owner';
          }
        })();
    }

    const res = await deployToCloudflare({
      packageRoot: PACKAGE_ROOT,
      workerName,
      databaseName,
      databaseId,
      boardTitle,
      adminKey,
      rotateKey,
      dryRun,
      version: CLI_VERSION,
    });

    if (dryRun) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    console.log(`\n✓ Deployed agy-family v${CLI_VERSION} to Cloudflare Workers + D1!`);
    console.log(`  Board URL  : ${res.url}`);
    if (res.secretUpdated) {
      console.log(`  Admin Key  : ${res.adminKey}`);
    } else {
      console.log(`  Admin Key  : ${redactAdminKeyDisplay(res.adminKey, false)}`);
    }
    console.log(`  D1 DB      : ${res.databaseName} (${res.databaseId})`);
    console.log(`  Host Saved : ${res.hostConfigPath}`);
    if (res.masterSync?.changed) {
      withClientConfigLock(homedir(), () => printHostMasterSyncNotices(res.masterSync));
    }
    if (res.pricingSync?.ok) {
      console.log(`  Pricing    : synced ${res.pricingSync.count} model rates from ${res.pricingSync.source}`);
    }

    let createdManager = null;
    if (joinSelf) {
      const existingJoined = readClientMemberships().memberships.find((m) => sameBoardUrl(m.url, res.url)) || null;
      if (existingJoined?.token) {
        console.log(`\n✓ This device is already joined to ${res.url} as "${existingJoined.memberName || 'member'}".`);
        await runSyncOnce({ cfg: existingJoined, dryRun: false, fullSync: false });
      } else {
        const overview = await adminApiRequest({
          url: res.url,
          adminKey: res.adminKey,
          path: '/api/admin/overview',
        });
        const existingMgr = (overview.members || []).find((m) => m.role === 'manager' && m.active);
        if (existingMgr) {
          createdManager = existingMgr;
          console.log(
            `\nℹ Family Manager "${existingMgr.name}" already exists on this board (skipped creating duplicate manager).`,
          );
          console.log(
            `  To invite another member, run: agy-family invite "<name>" --email "<gmail>"`,
          );
        } else {
          const created = await createMemberInvite({
            url: res.url,
            adminKey: res.adminKey,
            name: selfName,
            role: 'manager',
            email: selfEmail,
            quotaPct: selfQuota !== null && selfQuota !== undefined && selfQuota !== '' ? Number(selfQuota) : null,
          });
          createdManager = created.member || null;
          console.log(`\n✓ Created Family Manager "${created.member?.name || selfName}" — joining this device now...`);
          const joinedMgr = await performJoin({ rawInvite: created.inviteUri, noHook });
          if (!joinedMgr) bindMasterAfter = false;
        }
      }

      if (bindMasterAfter) {
        console.log('');
        const existingBound = resolveBoardMaster({ url: res.url }).binding;
        const fallbackHash =
          createdManager?.expected_email_hash || existingBound?.emailHash || existingJoined?.expectedEmailHash || '';
        const targetEmail =
          selfEmail ||
          createdManager?.email_address ||
          existingBound?.emailAddress ||
          (fallbackHash ? '' : (await readOfficialAgyLogin()).email || readLocalActiveEmailHint()?.email || '');
        const targetHash = !targetEmail && fallbackHash ? fallbackHash : '';
        await bindMasterAccountLocally({
          emailAddress: targetEmail,
          emailHash: targetHash,
          maskedEmail: existingBound?.maskedEmail || createdManager?.email_hint || '',
          boundSource: targetEmail ? 'explicit' : 'local',
          boardMgr: createdManager,
          targetUrl: res.url,
          targetKey: res.adminKey,
          hostId: res.id || '',
          probeLive: true,
          noHook,
        });
      }
    }

    if (openAfter) {
      try {
        const ticket = await requestWebLoginTicket({ url: res.url, adminKey: res.adminKey, ttlSec: 60 });
        if (ticket?.enterUrl && openUrlInSystemBrowser(ticket.enterUrl)) {
          console.log(`\n✓ Opened family board in your browser (auto-unlocked as Family Manager).`);
        }
      } catch {
        // Non-fatal if browser open or ticket fails on headless hosts.
      }
    }

    console.log('\nNext steps:');
    console.log('  Invite member : agy-family invite "Alice" --email "alice@gmail.com" --quota 20');
    console.log('  Open board    : agy-family open');
    if (!bindMasterAfter) {
      console.log('  Master quota  : agy-family master bind');
    }
    if (!joinSelf && !existingHost) {
      console.log('  Join yourself : agy-family deploy --self --member "YourName" --email "master@gmail.com"');
    }
    return;
  }

  if (cmd === 'invite') {
    const valueFlags = new Set(['--email', '--quota', '--quota-gemini', '--quota-claude', '--role', '--color', '--since', '--url', '--admin-key', '--group', '--host', '--label']);
    const pos = [];
    for (let i = 1; i < args.length; i++) {
      const a = args[i];
      if (valueFlags.has(a)) {
        i += 1;
        continue;
      }
      if (a.startsWith('--')) continue;
      pos.push(a);
    }
    const memberName = pos.join(' ').trim();
    const addDevice = args.includes('--add-device');
    if (!memberName) {
      console.error('Usage: agy-family invite <name> [--add-device [--label <label>]] [--group <group>] [--email <gmail>] [--quota <pct>] [--quota-gemini <pct>] [--quota-claude <pct>] [--since <now|ISO|YYYY-MM-DD|none>] [--role member|manager]');
      process.exit(1);
    }
    const groupSelector = readFlag(args, '--group') || readFlag(args, '--host');
    const hostCfg = groupSelector ? resolveHostEntry(groupSelector) : resolveHostEntry('');
    if (groupSelector && !hostCfg) {
      console.error(formatHostSelectorError(groupSelector));
      process.exit(1);
    }
    const urlOverride = readFlag(args, '--url');
    const url = urlOverride || hostCfg?.url || '';
    const adminKey = readFlag(args, '--admin-key') || savedBoardCredentials(url, { host: hostCfg }).adminKey ||
      (!urlOverride && !groupSelector ? process.env.AGY_FAMILY_ADMIN_KEY : '');
    if (!url || !adminKey) {
      console.error(
        'No hosted board configured locally. Run "agy-family deploy" first, or link an existing board with:\n  agy-family host link --url <https://...> --admin-key <adm_...>',
      );
      process.exit(1);
    }
    const asJson = args.includes('--json');

    if (addDevice) {
      const overview = await adminApiRequest({ url, adminKey, path: '/api/admin/overview', method: 'GET' });
      const allMembers = Array.isArray(overview?.members) ? overview.members : [];
      const needle = memberName.toLowerCase();
      const exactId = allMembers.find((m) => String(m.id || '').toLowerCase() === needle);
      const nameMatches = exactId
        ? [exactId]
        : allMembers.filter((m) => String(m.name || '').trim().toLowerCase() === needle);
      if (nameMatches.length === 0) {
        console.error(`Member "${memberName}" not found on ${url}.`);
        process.exit(1);
      }
      if (nameMatches.length > 1) {
        console.error(`Multiple members match "${memberName}". Pass the member ID (${nameMatches.map((m) => m.id).join(', ')}).`);
        process.exit(1);
      }
      const target = nameMatches[0];
      const label = readFlag(args, '--label') || '';
      const res = await createAdditionalDeviceInvite({ url, adminKey, memberId: target.id, label });
      if (asJson) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      console.log(`✓ Generated additional device invite for "${target.name}" (${target.id}) on ${url}`);
      console.log('  Existing enrolled devices remain signed in and uninterrupted.');
      console.log('\nRun on the new computer (Windows / macOS / Linux):');
      console.log(`  ${res.joinCommand}`);
      console.log('\nRaw invite code:');
      console.log(`  ${res.inviteUri}`);
      return;
    }

    const email = readFlag(args, '--email');
    const quotaRaw = readFlag(args, '--quota');
    const quotaGeminiRaw = readFlag(args, '--quota-gemini');
    const quotaClaudeRaw = readFlag(args, '--quota-claude');
    const sinceRaw = readFlag(args, '--since');
    const role = readFlag(args, '--role') || 'member';
    const color = readFlag(args, '--color');

    let usageSinceArg = undefined;
    if (sinceRaw) {
      const lowSince = sinceRaw.trim().toLowerCase();
      usageSinceArg = lowSince === 'none' || lowSince === 'all' || lowSince === 'null' ? null : sinceRaw.trim();
    }

    const res = await createMemberInvite({
      url,
      adminKey,
      name: memberName,
      role,
      email,
      quotaPct: quotaRaw !== null && quotaRaw !== undefined && quotaRaw !== '' ? Number(quotaRaw) : null,
      quotaPctGemini: quotaGeminiRaw,
      quotaPct3p: quotaClaudeRaw,
      color,
      ...(usageSinceArg !== undefined ? { usageSince: usageSinceArg } : {}),
    });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    const m = res.member || {};
    console.log(`✓ Created ${m.role === 'manager' ? 'Family Manager' : 'member'} "${m.name || memberName}" on ${url}`);
    if (m.emailHint) console.log(`  Bound Google Email : ${m.emailHint} (SHA-256 account binding)`);
    if (m.usageSince) console.log(`  Usage Cutoff       : counting from ${new Date(m.usageSince).toLocaleString()} (older local history ignored)`);
    if (m.quotaPct != null) {
      console.log(
        m.quotaPct === 0
          ? '  Quota Share        : 0% (web-only / no Antigravity pool share)'
          : `  Quota Share        : ${m.quotaPct}%`,
      );
    }
    // Subscription-mode pool overrides (unset = inherit the overall share above).
    for (const [label, val] of [['Gemini Pool Share  ', m.quotaPctGemini], ['Claude Pool Share  ', m.quotaPct3p]]) {
      if (val != null) console.log(`  ${label}: ${val}%${val === 0 ? ' (pool disabled)' : ''}`);
    }
    console.log('\nOption 1 — Paste into Antigravity / AI chat (recommended for non-technical or Windows members):');
    console.log(`  帮我安装并加入 Antigravity 家庭组看板：先确认本机 Node.js >= 22.13，然后执行 ${res.joinCommand}，完成后跑一次 agy-family status 确认同步正常。`);
    console.log('\nOption 2 — Run directly in terminal (Windows / macOS / Linux):');
    console.log(`  ${res.joinCommand}`);
    console.log('\nThen open the web board anytime with: agy-family open');
    console.log('\nRaw invite code:');
    console.log(`  ${res.inviteUri}`);
    return;
  }

  if (cmd === 'master') {
    const hasSubcommand = Boolean(args[1] && !args[1].startsWith('-'));
    const action = (hasSubcommand ? args[1] : 'status').toLowerCase();
    const actionArgs = args.slice(hasSubcommand ? 2 : 1);
    const isUnlink = action === 'unlink' || action === 'remove' || action === 'clear';
    const actionSchemas = {
      unlink: { valueFlags: new Set(['--group', '--host', '--url']), boolFlags: new Set(['--legacy', '--all', '--quiet']) },
      sync: { valueFlags: new Set(['--group', '--host', '--url', '--admin-key']), boolFlags: new Set(['--all', '--quiet', '--after-turn', '--no-probe', '--refresh']) },
      bind: { valueFlags: new Set(['--group', '--host', '--url', '--admin-key', '--email']), boolFlags: new Set(['--force', '-f', '--no-hook', '--yes', '--no-wizard', '--no-probe', '--quiet']) },
      status: { valueFlags: new Set(['--group', '--host', '--url', '--admin-key']), boolFlags: new Set(['--no-probe']) },
      set: {
        valueFlags: new Set(['--group', '--host', '--url', '--admin-key', '--gemini-5h', '--gemini-weekly', '--3p-5h', '--claude-5h', '--3p-weekly', '--claude-weekly', '--tier', '--label']),
        boolFlags: new Set(['--quiet']),
      },
    };
    const schemaKey = isUnlink ? 'unlink' : action;
    const schema = actionSchemas[schemaKey];
    let parsedAction;
    let groupSelector = '';
    let adminKeyOverride = '';
    let explicitEmailFlag = '';
    const urlOverrides = [];
    try {
      if (!schema) {
        throw new Error(`Unknown "master" subcommand "${args[1]}". Expected one of: status, bind, sync, set, unlink.`);
      }
      parsedAction = validateCommandArgs(actionArgs, { ...schema, command: `master ${schemaKey}` });
      if (!isUnlink && parsedAction.positional.length > 0) {
        throw new Error(`Unexpected argument "${parsedAction.positional[0]}" for "master ${schemaKey}". Use --group <group> or --url <url>.`);
      }
      if (parsedAction.positional.some((p) => !String(p).trim())) {
        throw new Error(`Empty positional argument is not allowed for "master ${schemaKey}".`);
      }
      groupSelector = readSingleParsedFlag(parsedAction, ['--group', '--host'], '--group/--host');
      adminKeyOverride = readSingleParsedFlag(parsedAction, ['--admin-key'], '--admin-key');
      if (schemaKey === 'bind') explicitEmailFlag = readSingleParsedFlag(parsedAction, ['--email'], '--email');
      const rawUrlOverrides = parsedAction.values.get('--url') || [];
      for (const rawU of rawUrlOverrides) {
        urlOverrides.push(normalizeBaseUrl(rawU));
      }
      const dedupedUrls = [...new Set(urlOverrides)];
      urlOverrides.length = 0;
      urlOverrides.push(...dedupedUrls);
      if (urlOverrides.length > 1 && action !== 'sync') {
        throw new Error('Conflicting options: multiple --url flags are only supported with "agy-family master sync".');
      }
      if (urlOverrides.length > 1 && adminKeyOverride) {
        throw new Error('Conflicting options: --admin-key cannot be combined with multiple --url flags.');
      }
    } catch (err) {
      console.error(`Error: ${err.message}`);
      process.exit(1);
    }
    const isQuiet = parsedAction.bools.has('--quiet');
    const isAfterTurn = parsedAction.bools.has('--after-turn');
    const isNoProbe = parsedAction.bools.has('--no-probe');
    const urlOverride = urlOverrides[0] || '';
    if (groupSelector && urlOverrides.length > 1) {
      console.error('Error: Cannot combine --group with multiple --url flags.');
      process.exit(1);
    }
    const hostReg = readHostsRegistry();
    const host = groupSelector
      ? resolveHostEntry(groupSelector)
      : urlOverride
        ? hostReg.hosts.find((h) => sameBoardUrl(h.url, urlOverride)) || null
        : resolveHostEntry('');
    if (groupSelector && !host) {
      console.error(formatHostSelectorError(groupSelector));
      process.exit(1);
    }
    if (groupSelector && urlOverride && host?.url && !sameBoardUrl(host.url, urlOverride)) {
      console.error(
        `Conflicting target options: --group "${groupSelector}" resolves to ${host.url}, which differs from --url ${urlOverride}. Specify only one target.`,
      );
      process.exit(1);
    }
    const targetUrl = urlOverride || host?.url || '';
    const targetLabel = host?.id || targetUrl;
    const targetKey = adminKeyOverride || savedBoardCredentials(targetUrl, { host }).adminKey;

    if (isUnlink) {
      const unlinkPos = parsedAction.positional;
      const unlinkAll = parsedAction.bools.has('--all');
      const hasExplicitTarget = Boolean(groupSelector || urlOverride);
      const hasPosLegacy = unlinkPos.length === 1 && unlinkPos[0].trim().toLowerCase() === 'legacy';
      const invalidPos = unlinkPos.filter((p) => p.trim().toLowerCase() !== 'legacy');
      if (invalidPos.length > 0 || unlinkPos.length > 1 || (hasPosLegacy && hasExplicitTarget)) {
        console.error(
          `Error: Unexpected argument "${invalidPos[0] || unlinkPos[1] || unlinkPos[0]}". Use --group <group>, --url <url>, --legacy, or --all.`,
        );
        process.exit(1);
      }
      const unlinkLegacy = parsedAction.bools.has('--legacy') || hasPosLegacy;
      if ([hasExplicitTarget, unlinkLegacy, unlinkAll].filter(Boolean).length > 1) {
        console.error('Error: Conflicting target options for "master unlink". Specify only one of --group/--url, --legacy, or --all.');
        process.exit(1);
      }
      const unlinkOutcome = runMasterLocalCommit({
        home: homedir(),
        prepare: () => {
          const curHostReg = readHostsRegistry();
          const curActiveHost = resolveHostEntry('');
          const curActiveUrl = curActiveHost?.url || '';
          const curReg = readMasterRegistry();
          const allMasters = curReg.bindings;
          if (allMasters.length === 0) {
            removeMasterConfig({ all: true, keepQuotaCache: true });
            return { skip: true, result: { empty: true } };
          }
          const sole = allMasters.length === 1 ? allMasters[0] : null;
          const singleDoesNotMatchActive = Boolean(
            sole &&
              (isMasterBindingAmbiguous(sole, curHostReg.hosts.length) ||
                (curHostReg.hosts.length >= 1 &&
                  (!curActiveUrl || (sole.url && !sameBoardUrl(sole.url, curActiveUrl))))),
          );
          if (!unlinkAll && !unlinkLegacy && !hasExplicitTarget && (allMasters.length > 1 || singleDoesNotMatchActive)) {
            return { skip: true, result: { needExplicit: true, allMasters, curActiveId: curActiveHost?.id || '' } };
          }
          let mode = 'none';
          let removedEntries = [];
          let removeUrl = '';
          if (unlinkAll || (!hasExplicitTarget && !unlinkLegacy && curReg.bindings.length <= 1)) {
            mode = 'all';
            removedEntries = [...curReg.bindings];
          } else if (unlinkLegacy) {
            mode = 'legacy';
            removedEntries = curReg.bindings.filter((b) => !b.url);
          } else {
            removeUrl = safeNormUrl(targetUrl) || targetUrl;
            const resolvedUnlink = resolveBoardMaster({ url: removeUrl, reg: curHostReg });
            if (resolvedUnlink.status === 'pinned') {
              mode = 'pinned';
              removedEntries = [resolvedUnlink.binding];
            } else if (resolvedUnlink.status === 'implicit-single') {
              mode = 'implicit';
              removedEntries = [resolvedUnlink.binding];
            } else if (resolvedUnlink.status === 'ambiguous-legacy') {
              return { skip: true, result: { removed: false, removedEntries: [], ambiguousOnly: true, authCleanup: null } };
            }
          }
          const needsCleanup = removedEntries.some((b) => normalizeSha256Hex(b?.emailHash));
          return { needsCleanup, mode, removedEntries, removeUrl, curActiveUrl, installedStop: curReg.installedStop };
        },
        commit: (plan, markMutated) => {
          let removed = false;
          if (plan.mode !== 'none') markMutated();
          if (plan.mode === 'all') {
            removed = removeMasterConfig({ all: true, keepQuotaCache: true });
          } else if (plan.mode === 'legacy') {
            removed = removeMasterConfig({ legacy: true, keepQuotaCache: true, activeUrl: plan.curActiveUrl });
          } else if (plan.mode === 'pinned') {
            removed = removeMasterConfig({ url: plan.removeUrl, keepQuotaCache: true, activeUrl: plan.curActiveUrl });
          } else if (plan.mode === 'implicit') {
            removed = removeMasterConfig({ implicit: true, keepQuotaCache: true, activeUrl: plan.curActiveUrl });
          }
          const authCleanup = cleanupUnreferencedMasterAuth({
            removedHashes: plan.removedEntries.map((b) => b.emailHash),
            hadInstalledStop: plan.installedStop,
          });
          return { removed, removedEntries: plan.removedEntries, ambiguousOnly: false, authCleanup };
        },
      });
      if (unlinkOutcome.empty) {
        console.log('✓ Local master subscription binding: not configured.');
        return;
      }
      if (unlinkOutcome.needExplicit) {
        const list = unlinkOutcome.allMasters;
        const reason =
          list.length > 1
            ? `This device has ${list.length} master bindings.`
            : `The active board (${unlinkOutcome.curActiveId || 'none'}) has no master binding; the only saved binding belongs to another board or is unassigned.`;
        console.error(`${reason} Specify --group <group>, "legacy", or "--all":`);
        list.forEach((b, idx) => {
          const where = b.url ? `${b.hostId || b.url} — ${b.url}` : 'legacy (unassigned)';
          console.error(`  [${idx + 1}] ${formatMasterBindingLabel(b, list)} -> ${where}`);
        });
        console.error('\nExamples:\n  agy-family master unlink --group <group>\n  agy-family master unlink legacy\n  agy-family master unlink --all');
        process.exit(1);
      }
      if (unlinkOutcome.ambiguousOnly) {
        console.error(
          'Legacy master binding is ambiguous and cannot be removed by --group. Run "agy-family master unlink legacy" or "--all".',
        );
        process.exit(1);
      }
      const { removed, removedEntries, authCleanup } = unlinkOutcome;
      const targetDesc =
        removed && removedEntries.length === 1
          ? ` (${removedEntries[0].hostId || removedEntries[0].url || 'legacy'})`
          : '';
      const suffix = authCleanup.remainingMasterCount > 0 ? ` (${authCleanup.remainingMasterCount} binding(s) remaining)` : '';
      console.log(`✓ Local master subscription binding: ${removed ? `removed${targetDesc}${suffix}` : 'no matching binding'}.`);
      if (authCleanup.preserved.length > 0) {
        console.log('ℹ Preserved local quota authorization(s) still referenced by another binding or joined membership.');
      }
      if (authCleanup.statusLine.restored) {
        console.log(`✓ Antigravity statusLine: ${authCleanup.statusLine.hadChained ? 'restored previous statusLine command' : 'removed capture hook'}.`);
      }
      return;
    }

    if (urlOverride && !targetKey && !(action === 'sync' && urlOverrides.length > 1)) {
      if (action === 'sync' && isQuiet && (isAfterTurn || isNoProbe)) return;
      throw new Error('No admin key for this board. Link it or pass --admin-key.');
    }

    if (action === 'set') {
      if (!targetUrl || !targetKey) {
        console.error('No hosted board configured. Run "agy-family host link --url <...> --admin-key <...>" or pass --url and --admin-key.');
        process.exit(1);
      }
      const g5 = readSingleParsedFlag(parsedAction, '--gemini-5h');
      const gw = readSingleParsedFlag(parsedAction, '--gemini-weekly');
      const tp5 = readSingleParsedFlag(parsedAction, ['--3p-5h', '--claude-5h'], '--3p-5h/--claude-5h');
      const tpw = readSingleParsedFlag(parsedAction, ['--3p-weekly', '--claude-weekly'], '--3p-weekly/--claude-weekly');
      const tier = readSingleParsedFlag(parsedAction, '--tier', '--tier', { trim: false }) || 'Google AI Ultra';
      const label = readSingleParsedFlag(parsedAction, '--label', '--label', { trim: false }) || '';
      const payload = {
        planTier: normalizePlanTier(tier),
        accountLabel: label,
        source: 'manual',
        observedAt: Date.now(),
        ...(g5 !== '' ? { gemini5hPct: Number(g5) } : {}),
        ...(gw !== '' ? { geminiWeeklyPct: Number(gw) } : {}),
        ...(tp5 !== '' ? { thirdParty5hPct: Number(tp5) } : {}),
        ...(tpw !== '' ? { thirdPartyWeeklyPct: Number(tpw) } : {}),
      };
      const res = await pushMasterQuotaToServer({ url: targetUrl, adminKey: targetKey, quota: payload });
      console.log(`✓ Updated master subscription quota -> ${formatMasterQuotaLine(res.masterSubscriptionQuota)}`);
      return;
    }

    if (action === 'sync') {
      const afterTurn = isAfterTurn;
      const syncAll = parsedAction.bools.has('--all');
      const noProbe = isNoProbe;
      if (syncAll && (groupSelector || urlOverrides.length > 0)) {
        console.error('Error: Conflicting target options for "master sync". Do not combine --all with --group or --url.');
        process.exit(1);
      }
      if (afterTurn && !inspectAntigravityIntegration().hookEnabled) return;

      if (urlOverrides.length > 1) {
        const requests = new Map();
        const silentDetachedBatch = isQuiet && (afterTurn || noProbe);
        let failed = false;
        for (const u of urlOverrides) {
          const matched = hostReg.hosts.find((h) => sameBoardUrl(h.url, u)) || null;
          const key = matched?.adminKey || '';
          if (!key) {
            if (!silentDetachedBatch) {
              failed = true;
              if (!isQuiet) console.error(`[${u}] No admin key for this board.`);
            }
            continue;
          }
          const resolvedItem = resolveBoardMaster({ url: u, reg: hostReg });
          if (resolvedItem.status === 'ambiguous-legacy') {
            if (hostReg.hosts.length >= 2) {
              withClientConfigLock(homedir(), () => freezeLegacyMasterIfAmbiguous({ hostCount: hostReg.hosts.length }));
            }
            if (!silentDetachedBatch) {
              failed = true;
              if (!isQuiet) {
                console.error(
                  `[${matched?.id || u}] Legacy master binding is ambiguous and will not be sent. Run "agy-family master bind --group ${matched?.id || '<group>'}" or "agy-family master unlink --legacy".`,
                );
              }
            }
            continue;
          }
          if (!resolvedItem.binding) {
            if (!silentDetachedBatch) {
              failed = true;
              if (!isQuiet) console.error(`[${matched?.id || u}] No master account bound.`);
            }
            continue;
          }
          try {
            const res = await runMasterQuotaSync({
              quiet: isQuiet,
              urlOverride: u,
              adminKeyOverride: key,
              refresh: !afterTurn && !noProbe,
              automatic: afterTurn,
              noProbe,
              requests,
            });
            if (!res && !silentDetachedBatch) failed = true;
          } catch (err) {
            if (!silentDetachedBatch) failed = true;
            if (!isQuiet) console.error(`[${matched?.id || u}] Master quota sync error: ${err.message}`);
          }
        }
        if (failed) process.exit(1);
        return;
      }

      if (syncAll) {
        if (hostReg.hosts.length >= 2) {
          withClientConfigLock(homedir(), () => freezeLegacyMasterIfAmbiguous({ hostCount: hostReg.hosts.length }));
        }
        const boundHosts = hostReg.hosts.filter(
          (h) => h?.url && h.adminKey && resolveBoardMaster({ url: h.url, reg: hostReg }).binding,
        );
        if (boundHosts.length === 0) {
          if (!isQuiet) console.error('No hosted board has a master account bound yet. Run "agy-family master bind --group <group>".');
          process.exit(1);
        }
        const requests = new Map();
        let failed = false;
        for (const h of boundHosts) {
          try {
            const res = await runMasterQuotaSync({
              quiet: isQuiet,
              urlOverride: h.url,
              adminKeyOverride: h.adminKey,
              refresh: !afterTurn && !noProbe,
              automatic: afterTurn,
              noProbe,
              requests,
            });
            if (!res) failed = true;
          } catch (err) {
            failed = true;
            if (!isQuiet) console.error(`[${h.id}] Master quota sync error: ${err.message}`);
          }
        }
        if (failed) process.exit(1);
        return;
      }

      if (!targetUrl || !targetKey) {
        if (isQuiet) return;
        console.error('No hosted board configured. Run "agy-family deploy" or "agy-family host link --url <...> --admin-key <...>".');
        process.exit(1);
      }
      const resolved = resolveBoardMaster({ url: targetUrl, reg: hostReg });
      const silentDetached = isQuiet && (afterTurn || noProbe);
      if (resolved.status === 'ambiguous-legacy') {
        if (hostReg.hosts.length >= 2) {
          withClientConfigLock(homedir(), () => freezeLegacyMasterIfAmbiguous({ hostCount: hostReg.hosts.length }));
        }
        if (silentDetached) return;
        if (!isQuiet) {
          console.error(
            `Legacy master binding is ambiguous and will not be sent to "${targetLabel}". Run "agy-family master bind --group ${host?.id || '<group>'}" to assign it, or "agy-family master unlink legacy" to clear it.`,
          );
        }
        process.exit(1);
      }
      if (!resolved.binding) {
        if (silentDetached) return;
        if (!isQuiet) {
          console.error(
            `No master account bound for "${targetLabel}". Run "agy-family master bind${host?.id ? ` --group ${host.id}` : targetUrl ? ` --url ${targetUrl}` : ''}".`,
          );
        }
        process.exit(1);
      }
      const res = await runMasterQuotaSync({
        quiet: isQuiet,
        urlOverride: targetUrl,
        adminKeyOverride: targetKey,
        explicitAdminKey: Boolean(adminKeyOverride),
        refresh: !afterTurn && !noProbe,
        automatic: afterTurn,
        noProbe,
      });
      if (!res) process.exit(1);
      if (!groupSelector && !urlOverride && !isQuiet) {
        const otherBound = hostReg.hosts.filter(
          (h) =>
            h?.url &&
            !sameBoardUrl(h.url, targetUrl) &&
            h.adminKey &&
            resolveBoardMaster({ url: h.url, reg: hostReg }).binding,
        ).length;
        if (otherBound > 0) {
          console.log(`ℹ 另有 ${otherBound} 个已绑定看板未同步；如需全部同步请运行 agy-family master sync --all。`);
        }
      }
      return;
    }

    if (action === 'bind') {
      const explicitEmail = explicitEmailFlag.toLowerCase();
      let emailHash = '';
      let emailAddress = '';
      let maskedEmail = '';
      let boundSource = '';
      let boardMgr = null;

      const initialSnapshot = withClientConfigLock(homedir(), () => ({
        hostsReg: readHostsRegistry(),
        masterReg: readMasterRegistry(),
      }));

      if (targetUrl && targetKey) {
        try {
          const ov = await adminApiRequest({ url: targetUrl, adminKey: targetKey, path: '/api/admin/overview', timeoutMs: 8_000 });
          boardMgr = (ov.members || []).find((m) => m.role === 'manager' && m.active) || null;
        } catch {
          boardMgr = null;
        }
      }

      if (explicitEmail) {
        emailHash = hashEmailSha256(explicitEmail);
        emailAddress = explicitEmail;
        maskedEmail = maskEmailHint(explicitEmail);
        boundSource = 'explicit';
      } else if (process.stdin.isTTY && process.stdout.isTTY && !parsedAction.bools.has('--yes') && !parsedAction.bools.has('--no-wizard')) {
        const localCandidates = await discoverLocalAccountCandidates({ officialEmail: (await readOfficialAgyLogin()).email });
        const merged = [];
        const seen = new Set();
        const mgrEmail = String(boardMgr?.email_address || '').trim().toLowerCase();
        if (mgrEmail && mgrEmail.includes('@')) {
          seen.add(mgrEmail);
          const localMatch = localCandidates.find((c) => c.email === mgrEmail);
          merged.push({
            email: mgrEmail,
            sourceLabel: localMatch
              ? `看板管理员 · ${localMatch.sourceLabel}`
              : `看板管理员 "${boardMgr?.name || 'Master'}"`,
          });
        }
        for (const c of localCandidates) {
          if (seen.has(c.email)) continue;
          seen.add(c.email);
          merged.push({ email: c.email, sourceLabel: c.sourceLabel });
        }
        const picked = await pickAccountInteractive({
          title: '选择要绑定的家庭组主号邮箱',
          candidates: merged,
          allowSkip: false,
        });
        if (picked.mode === 'cancel') {
          console.log('已取消绑定。');
          return;
        }
        if (picked.mode === 'account' && picked.email) {
          emailAddress = picked.email;
          emailHash = hashEmailSha256(picked.email);
          maskedEmail = maskEmailHint(picked.email);
          boundSource = picked.email === mgrEmail ? 'board-manager' : 'explicit';
        }
      } else if (boardMgr && (boardMgr.expected_email_hash || boardMgr.email_address)) {
        emailAddress = String(boardMgr.email_address || '').trim().toLowerCase();
        emailHash = String(boardMgr.expected_email_hash || (emailAddress ? hashEmailSha256(emailAddress) : '')).trim().toLowerCase();
        maskedEmail = String(boardMgr.email_hint || (emailAddress ? maskEmailHint(emailAddress) : '')).trim();
        boundSource = 'board-manager';
      } else {
        const saved = listQuotaProfiles();
        if (saved.length > 1) throw new Error('Multiple quota sign-ins. Specify "agy-family master bind --email <address>".');
        const official = saved.length
          ? await readQuotaProfileLogin({ expectedEmailHash: saved[0].emailHash })
          : await readOfficialAgyLogin();
        if (saved.length && !official.emailHash) throw new Error('Cannot verify the saved quota sign-in. Run "agy-family login --status".');
        const detected = official.email ? { ...official, maskedEmail: maskEmailHint(official.email) } : readLocalActiveEmailHint();
        if (detected) {
          emailHash = detected.emailHash;
          emailAddress = detected.email || '';
          maskedEmail = detected.maskedEmail;
          boundSource = detected.source || 'local';
        }
      }

      if (!normalizeSha256Hex(emailHash)) {
        throw new Error('Cannot verify a master account. Run "agy-family login" or "agy-family master bind --email <address>".');
      }
      await bindMasterAccountLocally({
        emailAddress,
        emailHash,
        maskedEmail,
        boundSource,
        boardMgr,
        targetUrl,
        targetKey,
        explicitAdminKey: Boolean(adminKeyOverride),
        hostId: host?.id || '',
        force: parsedAction.bools.has('--force') || parsedAction.bools.has('-f'),
        probeLive: !isNoProbe,
        noHook: parsedAction.bools.has('--no-hook'),
        initialSnapshot,
      });
      return;
    }

    // Default: `agy-family master status`
    const allMasters = listMasterConfigs();
    const resolvedStatus = targetUrl
      ? resolveBoardMaster({ url: targetUrl, reg: hostReg })
      : resolveBoardMaster({ reg: hostReg });
    const mCfg = resolvedStatus.binding;
    const tapStatus = inspectStatusLineTap();
    const official = isNoProbe ? null : await readOfficialAgyLogin();
    const localNow = readLocalActiveEmailHint();
    const boundHash = normalizeSha256Hex(mCfg?.emailHash);
    const profiles = listQuotaProfiles();
    const { memberships } = readClientMemberships();
    const scopedMemberships = targetUrl ? memberships.filter((m) => sameBoardUrl(m.url, targetUrl)) : memberships;
    const member =
      !boundHash &&
      resolvedStatus.status !== 'ambiguous-legacy' &&
      (scopedMemberships.find((m) => m.expectedEmailHash && m.expectedEmailHash === localNow?.emailHash) ||
        scopedMemberships.find((m) => profiles.some((p) => p.emailHash === m.expectedEmailHash)));
    const expectedEmailHash = boundHash || member?.expectedEmailHash;
    console.log('Subscription Quota Status:');
    let verifiedProfile = false;
    for (const saved of profiles) {
      const account = isNoProbe ? null : await readQuotaProfileLogin({ expectedEmailHash: saved.emailHash });
      if (account?.emailHash && (!expectedEmailHash || account.emailHash === expectedEmailHash)) verifiedProfile = true;
      const status = !account ? 'saved' : account.emailHash ? 'verified' : account.reason + ' (run "agy-family login --status")';
      console.log(`  Independent   : ${saved.maskedEmail} · ${status}`);
    }
    if (official) {
      const state = official.emailHash ? `${official.version} · ${maskEmailHint(official.email)}`
        : verifiedProfile && official.reason === 'no-cli-login' ? 'signed out · independent quota sign-in available'
        : `${official.reason}. ${quotaRefreshHint(official.reason)}`;
      console.log(`  Official agy  : ${state}`);
    }
    if (mCfg) {
      console.log(`  Bound Account : ${formatMasterBindingLabel(mCfg, allMasters)}`);
      if (targetLabel || mCfg.url) console.log(`  Target Board  : ${targetLabel || mCfg.hostId || mCfg.url}`);
      console.log(`  Config File   : ${masterConfigPath()}`);
    } else if (resolvedStatus.status === 'ambiguous-legacy') {
      const ambLabel = formatMasterBindingLabel(resolvedStatus.ambiguousBinding, allMasters);
      console.log(`  Bound Account : ambiguous legacy (${ambLabel}) — run "agy-family master bind${host?.id ? ` --group ${host.id}` : ''}" or "agy-family master unlink legacy".`);
      if (targetLabel) console.log(`  Target Board  : ${targetLabel}`);
      console.log(`  Config File   : ${masterConfigPath()}`);
    } else if (!member || groupSelector || urlOverride || host) {
      console.log(`  Bound Account : none${targetLabel ? ` (for ${targetLabel})` : ''}. To bind a manager, run "agy-family master bind${host?.id ? ` --group ${host.id}` : ''}".`);
    }
    if (localNow) {
      const match = member ? (member.expectedEmailHash === localNow.emailHash ? 'member' : 'different from member')
        : !boundHash ? '' : localNow.emailHash === boundHash ? 'matches master' : 'different from master';
      console.log('  Local account : ' + [localNow.maskedEmail, localNow.source, match].filter(Boolean).join(' · '));
    }
    const hook = inspectAntigravityIntegration();
    const headless = Boolean(mCfg && !memberships.length && !hook.hookInstalled && !tapStatus.installed);
    const stopHint = headless ? 'inactive (standalone master)' : 'inactive (run "agy-family hook on")';
    console.log(`  IDE Stop      : ${hook.hookEnabled ? 'enabled' : stopHint}`);
    console.log(`  CLI statusLine: ${tapStatus.installed ? (tapStatus.chained ? 'active (chained)' : 'active') : 'inactive'}`);
    if (expectedEmailHash) {
      const local = extractLocalSubscriptionQuota({ expectedEmailHash });
      if (!local) console.log('  Local Cache   : awaiting quota. Run "agy-family sync --refresh-quota".');
      else {
        console.log('  Local Cache   : ' + (local.planTier || 'remaining quota'));
        for (const { id } of QUOTA_WINDOWS) {
          const b = local.buckets[id];
          const label = '    ' + id.padEnd(14);
          if (!b) {
            console.log(label + '—');
            continue;
          }
          const age = Date.now() - b.observedAt > QUOTA_STALE_MS ? ' · stale' : '';
          console.log(label + Math.round(b.remainingFraction * 100) + '% · ' + b.source +
            ' · ' + new Date(b.observedAt).toISOString() + age);
        }
      }
    }
    if (targetUrl && targetKey) {
      try {
        const ov = await adminApiRequest({ url: targetUrl, adminKey: targetKey, path: '/api/admin/overview', timeoutMs: 8_000 });
        const line = formatMasterQuotaLine(ov.masterSubscriptionQuota);
        console.log(`  Live Board    : ${line || 'not synced yet'}`);
        const state = ov.quotaRefresh;
        if (state?.state && state.state !== 'idle') {
          console.log('  Last refresh  : ' + sanitizeCliText(state.reason || state.state) + ' · ' + new Date(state.updatedAt).toISOString());
        }
      } catch (err) {
        console.log(`  Live Board    : unreachable (${err.message})`);
      }
    }
    const unregisteredMasters = allMasters.filter(
      (b) => b.url && !hostReg.hosts.some((h) => h.url && sameBoardUrl(h.url, b.url)),
    );
    if (!groupSelector && !urlOverride && (hostReg.hosts.length + unregisteredMasters.length > 1 || allMasters.length > 1 || unregisteredMasters.length > 0)) {
      console.log('  All Bindings  :');
      for (const h of hostReg.hosts) {
        const r = resolveBoardMaster({ url: h.url, reg: hostReg });
        const tag = h.id === hostReg.active ? ' [active]' : '';
        const lbl = r.binding
          ? formatMasterBindingLabel(r.binding, allMasters)
          : r.status === 'ambiguous-legacy'
            ? `ambiguous legacy (${formatMasterBindingLabel(r.ambiguousBinding, allMasters)})`
            : 'unbound';
        console.log(`    ${h.id}${tag} -> ${lbl}`);
      }
      for (const b of unregisteredMasters) {
        console.log(`    ${b.hostId || b.url} (unlinked) -> ${formatMasterBindingLabel(b, allMasters)}`);
      }
      for (const b of allMasters.filter((x) => !x.url && isMasterBindingAmbiguous(x, hostReg.hosts.length))) {
        console.log(`    legacy (unassigned) -> ${formatMasterBindingLabel(b, allMasters)}`);
      }
    }
    return;
  }

  if (cmd === 'host') {
    const action = (args[1] || 'show').toLowerCase();
    const revealKey = args.includes('--reveal-key');
    if (action === 'ls' || action === 'list') {
      const reg = readHostsRegistry();
      if (args.includes('--json')) {
        console.log(
          JSON.stringify(
            {
              ...reg,
              hosts: (reg.hosts || []).map((h) => redactHostForJson(h, revealKey)),
            },
            null,
            2,
          ),
        );
        return;
      }
      if (reg.hosts.length === 0) {
        console.log('No hosted boards configured on this machine yet.');
        console.log('  Deploy a free Cloudflare board : agy-family deploy --self');
        console.log('  Or link an existing board      : agy-family host link --url <https://...> --admin-key <adm_...>');
        return;
      }
      console.log(`Hosted Family Groups (${reg.hosts.length}) — Registry: ${hostsRegistryPath()}`);
      reg.hosts.forEach((h, idx) => {
        const star = h.id === reg.active ? '★' : ' ';
        const tag = h.id === reg.active ? ' [active]' : '';
        console.log(`  [${idx + 1}] ${star} ${h.id}  (${h.boardTitle || 'Antigravity 家庭组'})${tag}`);
        console.log(`        URL    : ${h.url || '(unknown)'}`);
        console.log(`        Infra  : ${h.provider || 'cloudflare'}${h.workerName ? ` · Worker: ${h.workerName}` : ''}${h.databaseName ? ` · D1: ${h.databaseName}` : ''}`);
      });
      console.log('\nSwitch active family group: agy-family host use <name|index>');
      return;
    }
    if (action === 'use' || action === 'switch') {
      const selector = args[2] || '';
      if (!selector) {
        console.error('Usage: agy-family host use <group-name|index|url>');
        process.exit(1);
      }
      const switched = setActiveHost(selector);
      if (!switched) {
        console.error(formatHostSelectorError(selector));
        process.exit(1);
      }
      console.log(`✓ Switched active family group -> ${switched.entry.id} (${switched.entry.boardTitle || 'Antigravity 家庭组'})`);
      console.log(`  Board URL : ${switched.entry.url}`);
      return;
    }
    if (action === 'link') {
      const parsedLink = validateCommandArgs(args.slice(2), {
        valueFlags: new Set(['--url', '--admin-key', '--name', '--db-name', '--db-id', '--title']),
        boolFlags: new Set(['--force', '-f']),
        command: 'host link',
      });
      if (parsedLink.positional.length > 0) {
        throw new Error(`Unexpected argument "${parsedLink.positional[0]}" for "host link". Use --url, --admin-key, and --name.`);
      }
      const rawUrl = readSingleParsedFlag(parsedLink, '--url');
      const adminKey = readSingleParsedFlag(parsedLink, '--admin-key');
      if (!rawUrl || !adminKey) {
        console.error(
          'Usage: agy-family host link --url <https://...> --admin-key <adm_...> [--name <alias>] [--force] [--db-name <db>] [--db-id <uuid>] [--title <title>]',
        );
        process.exit(1);
      }
      const url = normalizeBaseUrl(rawUrl);
      const explicitName = readSingleParsedFlag(parsedLink, '--name');
      const forceLink = parsedLink.bools.has('--force') || parsedLink.bools.has('-f');
      const databaseNameFlag = readSingleParsedFlag(parsedLink, '--db-name');
      const databaseIdFlag = readSingleParsedFlag(parsedLink, '--db-id');
      const boardTitleFlag = readSingleParsedFlag(parsedLink, '--title', '--title', { trim: false });
      let collidedAuto = null;
      const saved = runMasterLocalCommit({
        home: homedir(),
        prepare: () => {
          const reg = readHostsRegistry();
          let entryId;
          let existing = {};
          let existingByName = null;
          let isReplacingByName = false;
          if (explicitName) {
            entryId = sanitizeWorkerName(explicitName);
            existingByName = reg.hosts.find((h) => h.id === entryId || h.workerName === entryId) || null;
            const existingByUrl = reg.hosts.find((h) => h.url && sameBoardUrl(h.url, url)) || null;
            if (existingByUrl && existingByName && existingByUrl !== existingByName) {
              const err = new Error(
                `Cannot link "${entryId}" to ${url}: URL is already registered under "${existingByUrl.id}". Unlink or rename one first.`,
              );
              err.code = 'HOST_DUPLICATE_URL';
              throw err;
            }
            if (existingByName && existingByName.url && !sameBoardUrl(existingByName.url, url) && !forceLink) {
              throw new Error(
                `别名 "${entryId}" 已指向 ${existingByName.url}。如确认替换请追加 --force（会同时移除旧网址的主号关联），或改用其他 --name。`,
              );
            }
            isReplacingByName = Boolean(existingByName && existingByName.url && !sameBoardUrl(existingByName.url, url));
            existing = isReplacingByName ? {} : existingByName || existingByUrl || {};
          } else {
            const existingByUrl = reg.hosts.find((h) => sameBoardUrl(h.url, url)) || null;
            if (existingByUrl) {
              existing = existingByUrl;
              entryId = existingByUrl.id;
            } else {
              const derived = deriveUniqueHostEntryId({ url }, reg.hosts);
              entryId = derived.id;
              if (derived.collided) collidedAuto = derived;
            }
          }
          const needsCleanup = Boolean(
            isReplacingByName &&
              existingByName?.url &&
              listMasterConfigs().some(
                (b) => normalizeSha256Hex(b?.emailHash) && (!b.url || sameBoardUrl(b.url, existingByName.url)),
              ),
          );
          return { needsCleanup, entryId, existing };
        },
        commit: ({ entryId, existing }, markMutated) => {
          const workerName = explicitName
            ? sanitizeWorkerName(explicitName)
            : existing.workerName || (url.includes('.workers.dev') ? entryId : '');
          const databaseName = databaseNameFlag || existing.databaseName || (workerName ? `${workerName}-db` : '');
          const databaseId = databaseIdFlag || existing.databaseId || '';
          const boardTitle = boardTitleFlag || existing.boardTitle || 'Antigravity 家庭组';
          markMutated();
          const up = upsertHostEntry(
            {
              id: entryId,
              name: entryId,
              provider: url.includes('.workers.dev') || databaseId ? 'cloudflare' : 'self-hosted',
              ...(workerName ? { workerName } : {}),
              ...(databaseName ? { databaseName } : {}),
              ...(databaseId ? { databaseId } : {}),
              url,
              adminKey,
              boardTitle,
              version: CLI_VERSION,
              linkedAt: Date.now(),
            },
            { setActive: true },
          );
          // Run master cleanup inside the same pre-locked commit so no concurrent join/bind/lock races occur.
          console.log(`✓ Linked hosted board "${up.entry.id}" -> ${url}`);
          if (collidedAuto) {
            console.log(
              `ℹ 名称 "${collidedAuto.base}" 已被其他看板占用，已自动保存为 "${collidedAuto.id}"（可用 --name 指定易读别名）。`,
            );
          }
          printHostMasterSyncNotices(up.masterSync, { hostLabel: up.replacedUrl || '' });
          return up;
        },
      });
      console.log(`  Saved to : ${saved.hostsRegistryPath} (chmod 600, active)`);
      console.log('  You can now run "agy-family ls", "agy-family open", or "agy-family invite <name>".');
      return;
    }
    if (action === 'unlink' || action === 'remove') {
      const parsedUnlink = validateCommandArgs(args.slice(2), {
        valueFlags: new Set(['--group', '--host']),
        boolFlags: new Set(),
        command: 'host unlink',
      });
      const huPos = parsedUnlink.positional;
      const groupFlag = readSingleParsedFlag(parsedUnlink, ['--group', '--host'], '--group/--host');
      if (huPos.some((p) => !String(p).trim())) {
        console.error('Error: Target group name for "host unlink" cannot be empty.');
        process.exit(1);
      }
      if ((groupFlag && huPos.length > 0) || huPos.length > 1) {
        console.error('Error: Too many arguments for "host unlink". Specify a single group name or --group <group>.');
        process.exit(1);
      }
      const selector = groupFlag || huPos[0] || '';
      const res = runMasterLocalCommit({
        home: homedir(),
        prepare: () => {
          const reg = readHostsRegistry();
          if (reg.hosts.length === 0) return { needsCleanup: false };
          const target = resolveHostEntry(selector);
          if (!target) {
            return {
              skip: true,
              result: {
                removed: null,
                nextActive: resolveHostEntry(''),
                remaining: reg.hosts.length,
                masterSync: { changed: false, removed: null, markedAmbiguous: null },
              },
            };
          }
          const needsCleanup = Boolean(
            target.url &&
              listMasterConfigs().some(
                (b) => normalizeSha256Hex(b?.emailHash) && (!b.url || sameBoardUrl(b.url, target.url)),
              ),
          );
          return { needsCleanup };
        },
        commit: (_plan, markMutated) => {
          markMutated();
          const removedRes = removeHostEntry(selector);
          if (!removedRes.removed) return removedRes;
          console.log(`✓ Unlinked hosted family group "${removedRes.removed.id}"${removedRes.removed.url ? ` (${removedRes.removed.url})` : ''}.`);
          printHostMasterSyncNotices(removedRes.masterSync, { hostLabel: removedRes.removed.id });
          return removedRes;
        },
      });
      if (!res.removed) {
        if (selector) {
          console.error(formatHostSelectorError(selector));
          process.exit(1);
        }
        console.log('Local host config: not configured.');
        return;
      }
      if (res.nextActive) {
        console.log(`  Active family group is now: ${res.nextActive.id} (${res.nextActive.url})`);
      }
      return;
    }
    const selector = action !== 'show' && !action.startsWith('--') ? args[1] : '';
    const reg = readHostsRegistry();
    const cfg = selector ? resolveHostEntry(selector) : resolveHostEntry('');
    if (!cfg) {
      if (selector) {
        console.error(`Hosted family group not found: "${selector}". Run "agy-family host ls" to view saved family groups.`);
        process.exit(1);
      }
      console.log('No hosted board configured on this machine yet.');
      console.log('  Deploy a free Cloudflare board : agy-family deploy --self');
      console.log('  Or link an existing board      : agy-family host link --url <https://...> --admin-key <adm_...>');
      return;
    }
    if (args.includes('--json')) {
      console.log(JSON.stringify(redactHostForJson(cfg, revealKey), null, 2));
      return;
    }
    console.log(`Hosted Family Group${reg.hosts.length > 1 ? ` (${cfg.id === reg.active ? 'active' : 'saved'}, ${reg.hosts.length} total)` : ''}:`);
    console.log(`  Name / ID  : ${cfg.id || cfg.workerName || 'agy-family'}`);
    console.log(`  Provider   : ${cfg.provider || 'cloudflare'}`);
    console.log(`  Board URL  : ${cfg.url || '(unknown)'}`);
    console.log(`  Admin Key  : ${redactAdminKeyDisplay(cfg.adminKey, revealKey)}`);
    if (cfg.workerName) console.log(`  Worker     : ${cfg.workerName}`);
    if (cfg.databaseName) console.log(`  D1 DB      : ${cfg.databaseName}${cfg.databaseId ? ` (${cfg.databaseId})` : ''}`);
    console.log(`  Config     : ${hostConfigPath()}`);
    if (cfg.url && cfg.adminKey) {
      try {
        const ov = await adminApiRequest({ url: cfg.url, adminKey: cfg.adminKey, path: '/api/admin/overview', timeoutMs: 8_000 });
        const activeMembers = (ov.members || []).filter((m) => m.active);
        console.log(`  Members    : ${activeMembers.length}/6 (${activeMembers.map((m) => m.name).join(', ') || 'none'})`);
      } catch {
        // Offline or unreachable — skip live count quietly.
      }
    }
    if (reg.hosts.length > 1) {
      console.log('  All Groups : run "agy-family ls" or "agy-family host ls"');
    }
    return;
  }

  if (cmd === 'backup') {
    const outFlag = readFlag(args, '--out') || readFlag(args, '-o');
    const dbFlag = readFlag(args, '--db');
    const groupSelector = readFlag(args, '--group') || readFlag(args, '--host') || '';
    const urlFlag = readFlag(args, '--url') || '';
    const keyFlag = readFlag(args, '--admin-key') || '';
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const outPath = resolve(outFlag || `agy-family-backup-${stamp}.sqlite`);

    if (dbFlag) {
      const srcPath = resolve(dbFlag);
      if (!existsSync(srcPath)) {
        console.error(`Error: Local SQLite database not found: ${srcPath}`);
        process.exit(1);
      }
      const { createSqliteAdapter } = await import('../../server-node/src/db-sqlite.mjs');
      const adapter = createSqliteAdapter(srcPath);
      try {
        await adapter.backupTo(outPath);
      } finally {
        adapter.close();
      }
      console.log(`✓ Saved consistent WAL-safe SQLite backup to: ${outPath}`);
      return;
    }

    const hostCfg = groupSelector ? resolveHostEntry(groupSelector) : resolveHostEntry('');
    if (groupSelector && !hostCfg) {
      console.error(formatHostSelectorError(groupSelector));
      process.exit(1);
    }
    const resolvedUrl = urlFlag || hostCfg?.url || '';
    const resolvedKey =
      keyFlag ||
      savedBoardCredentials(resolvedUrl, { host: hostCfg }).adminKey ||
      (!urlFlag && !groupSelector ? process.env.AGY_FAMILY_ADMIN_KEY : '');
    if (!resolvedUrl || !resolvedKey) {
      console.error(
        'Error: Provide --db <local-sqlite-path> OR admin credentials (--url / --admin-key or a linked host via "agy-family host link").',
      );
      process.exit(1);
    }
    const targetUrl = `${normalizeBaseUrl(resolvedUrl)}/api/admin/backup.sqlite`;
    const res = await fetch(targetUrl, {
      method: 'GET',
      headers: { 'X-Admin-Key': resolvedKey },
      redirect: 'error',
    });
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const errJson = await res.json();
        if (errJson?.error) msg = errJson.error;
      } catch {}
      console.error(`Error: Backup failed (${msg})`);
      process.exit(1);
    }
    const bytes = Buffer.from(await res.arrayBuffer());
    const { chmodSync, writeFileSync } = await import('node:fs');
    mkdirSync(dirname(outPath), { recursive: true, mode: 0o700 });
    const tmpPath = `${outPath}.${process.pid}.tmp`;
    writeFileSync(tmpPath, bytes, { mode: 0o600 });
    try {
      chmodSync(tmpPath, 0o600);
    } catch {}
    const { renameFileAtomic } = await import('../../core/src/quiet-sqlite-warning.mjs');
    renameFileAtomic(tmpPath, outPath);
    console.log(`✓ Downloaded consistent SQLite backup (${bytes.length} bytes) to: ${outPath}`);
    return;
  }

  if (cmd === 'serve') {
    const portStr = readFlag(args, '--port');
    const hostStr = readFlag(args, '--host');
    const dbStr = readFlag(args, '--db');
    const keyStr = readFlag(args, '--admin-key');
    const titleStr = readFlag(args, '--title');
    const publicUrlStr = readFlag(args, '--public-url');
    const { startNodeServer } = await import('../../server-node/src/server.mjs');
    const inst = await startNodeServer({
      installSignalHandlers: true,
      ...(portStr ? { port: Number(portStr) } : {}),
      ...(hostStr ? { host: hostStr } : {}),
      ...(dbStr ? { dbPath: dbStr } : {}),
      ...(keyStr ? { adminKey: keyStr } : {}),
      ...(publicUrlStr ? { publicBaseUrl: publicUrlStr } : {}),
      ...(titleStr ? { envDefaults: { boardTitle: titleStr } } : {}),
    });
    const displayUrl = publicUrlStr || `http://${inst.host === '0.0.0.0' ? '127.0.0.1' : inst.host}:${inst.port}`;
    console.log(`agy-family server listening on http://${inst.host}:${inst.port}`);
    console.log(`Board URL : ${displayUrl}`);
    console.log(`Admin Key : ${inst.adminKey}${inst.generatedAdminKey ? ' (auto-generated)' : ''}`);
    console.log(`Invite    : agy-family invite "Alice" --url ${displayUrl} --admin-key ${inst.adminKey}`);
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  printHelp();
  process.exit(1);
}

export async function runCliMain(entryUrl) {
  if (entryUrl) {
    try {
      THIS_CLI_PATH = fileURLToPath(entryUrl);
    } catch {}
  }
  try {
    await main();
  } catch (err) {
    if (process.argv[2] === 'hook-run') {
      if (process.argv[3] !== 'statusline') process.stdout.write('{}');
      return;
    }
    console.error(`Error: ${err?.message || err}`);
    process.exit(1);
  }
}

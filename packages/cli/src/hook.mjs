// Antigravity App (2.0) + IDE + CLI native integration for agy-family:
// - Global `/family` Skill (~/.gemini/config/skills/family/SKILL.md)
// - PreInvocation hook: intercepts bare `/family` commands with 0 tokens (via errorMessage + terminate,
//   avoiding systemMessage.metadata map fields that trigger Antigravity's proto_utils panic)
//   and optionally injects a throttled non-blocking reminder if over cap or outdated.
// - Stop hook: triggers a detached, throttled background delta sync right after each turn.

import { manualRecoveryGuide } from '../../core/src/version-recovery.mjs';
import { normalizeModelName } from '../../core/src/protobuf.mjs';
import { acpDataDirs, readAcpProfiles } from '../../core/src/acp-profiles.mjs';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  AGY_FAMILY_VERSION,
  buildSyncPayload,
  buildWindowsNodeInvocation,
  claimAutoSyncSlot,
  detectLocalActiveAccountHash,
  extractEmailFromHookPayload,
  fetchBoardSummary,
  fetchMemberLockStatus,
  formatMasterBindingLabel,
  getOrCreateSharedDeviceId,
  hashEmailSha256,
  inspectStatusLineTap,
  isMasterBindingAmbiguous,
  listMasterConfigs,
  normalizeBaseUrl,
  normalizeSha256Hex,
  noteAutoSyncCompleted,
  readLocalActiveEmailHint,
  rememberServerSyncInterval,
  removeWindowsCmdLaunchers,
  requestWebLoginTicket,
  resolveMasterConfigForBoard,
  sameBoardUrl,
  stableHookExecutable,
  winPathToFileUrlHref,
  writeActiveAccountCache,
  writeWindowsCmdLauncher,
} from '../../core/src/index.mjs';
import { openUrlInSystemBrowser } from './browser.mjs';
import { manageHostedPlugins } from './hosted-plugin.mjs';
import { readHostsRegistry, resolveHostEntry, resolveHostStateDir, savedBoardCredentials } from './host.mjs';
import { formatPendingWindow } from '../../core/src/quota-display.mjs';
import {
  clearLastSyncError,
  pendingScope,
  recordLastSyncError,
  wakePendingSync,
  withClientSyncLock,
  withNodeEnvProxy,
} from './pending-sync.mjs';
import { formatDoctorReport, resolveActiveSyncError, runFamilyDoctor } from './doctor.mjs';
import {
  assertCurrentClient,
  cancelAllPendingSyncs,
  claimLockNotice,
  clientConfigDir,
  expiredUsageNotice,
  findMembershipBySelector,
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
  updateMembershipRecord,
  writeJsonAtomic,
  writeLockStateFromSyncResult,
  noteHookCheck,
  syncDiagnostics,
} from './client-state.mjs';
import {
  assessClientVersion,
  checkPreInvocationVersionReminder,
  formatInlineVersionNotice,
  isVersionBlockedError,
  recordVersionBlockResult,
} from './version-notice.mjs';

export { clientConfigDir };

export const FAMILY_HOOK_NAME = 'agy-family';
export const HOOK_CLIENT_VERSION = AGY_FAMILY_VERSION;
const MANAGED_SKILL_MARKER = '<!-- agy-family: managed skill -->';
const OVER_CAP_REMINDER_COOLDOWN_MS = 30 * 60 * 1000;
const LOCK_CHECK_TTL_UNLOCKED_MS = 60 * 1000;
const LOCK_CHECK_TTL_LOCKED_MS = 15 * 1000;
const LOCK_UNSUPPORTED_TTL_MS = 10 * 60 * 1000;
const OFFLINE_AUTO_LOCK_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const LOCK_ERROR_BACKOFF_MS = 30 * 1000;
const LOCK_ERROR_BACKOFF_LOCKED_MS = 10 * 1000;
const LOCK_CHECK_TIMEOUT_UNLOCKED_MS = 1800;
const LOCK_CHECK_TIMEOUT_LOCKED_MS = 3000;
const LOCK_ACCOUNT_CACHE_MAX_AGE_MS = 15 * 60 * 1000;
const HOOK_UPDATE_WAIT_MS = 9000;
const HOOK_UPDATE_WAIT_WIN32_MS = 13_000;
const UPDATE_LOCK_TTL_MS = 180 * 1000;
const DEFAULT_CLI_PATH = fileURLToPath(new URL('../bin/agy-family.mjs', import.meta.url));
const VALID_PERIODS = new Set(['today', '7d', 'cycle', '30d']);

export const FAMILY_SKILL_MD = `---
name: family
description: Operate agy-family — view Google Family Group Antigravity usage board, agreed quota progress, sync stats, audit payloads, deploy/upgrade boards, invite members, bind master quota, or troubleshoot sync issues. Use when the user runs /family or asks to deploy, join, manage, inspect, or debug agy-family.
---
<!-- agy-family: managed skill -->

# /family — Google Family Group Usage Board (\`agy-family\`)

## Zero-Token Slash Commands (Intercepted by \`PreInvocation\` Hook)

When the \`agy-family\` \`PreInvocation\` hook is active in \`~/.gemini/config/hooks.json\`, bare commands are handled locally before calling the model (**0 tokens**):
- \`/family\` or \`/family today|7d|cycle|30d\` — leaderboard & personal quota progress
- \`/family ls\` — list hosted & joined family groups, URLs, bound accounts & members
- \`/family open [group]\` — passwordless one-time browser login link
- \`/family sync\` or \`/family sync --full\` — trigger immediate delta or full sync
- \`/family update\` — upgrade the \`agy-family\` CLI & refresh hooks/skill in place
- \`/family audit\` — inspect the last saved member sync payload
- \`/family join [--force] agyfam://join?d=...\` / \`/family leave [group|--all]\`

## When This Skill Reaches the Model

Never print or expose secrets (\`AGY_FAMILY_ADMIN_KEY\`, \`host.json\`/\`hosts.json\` \`adminKey\`, \`client.json\` bearer tokens, or Google OAuth/keychain credentials).

### Common CLI Workflows (Node.js >= 22.13)
- **Check / sync / audit**: \`agy-family status --period 7d\`, \`agy-family sync\`, \`agy-family audit\`, \`agy-family ls\`, \`agy-family open\`
- **Manager deploy or upgrade (Cloudflare Workers + D1)**:
  \`agy-family deploy\` (interactive ↑/↓ wizard on first run) · \`agy-family update --server\`
- **Bind master quota / invite member / link board**:
  \`agy-family master bind\` · \`agy-family invite "<Name>" --email "<gmail>" --quota 20\` · \`agy-family host link --url <url> --admin-key <key>\`
- **Member join / upgrade / uninstall**:
  \`npm i -g agy-family && agy-family join "agyfam://join?d=..."\` · \`agy-family update\` · \`agy-family uninstall [--purge-hosts]\`
- **Quick diagnostics**:
  - \`Invalid or revoked member token\`: ask manager for a fresh invite and re-run \`agy-family join "..."\`.
  - Admin console re-prompts after key rotation / \`v0.6.40\` upgrade: run \`agy-family open\` to issue a fresh key-bound \`HttpOnly\` admin session.
  - For \`mismatch\` (\`非家庭组号 · 免计\`), check the active account in Antigravity. Non-family usage is excluded.
  - For stale quota, inspect \`agy-family master status --no-probe\`. An explicit \`agy-family sync --refresh-quota\` requests a live reading from the official CLI.
  - To keep checking quota across account switches, the user can run \`agy-family login\` with the bound account. Inspect \`agy-family login --status\` and remove the saved sign-in with \`agy-family logout\`. Keep \`quota-profiles/\` private.
  - Outdated client (\`旧版\`): upgrade with \`agy-family update\`.
`;

function shQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

export function agyHooksPath(home = homedir()) {
  return join(home, '.gemini', 'config', 'hooks.json');
}

export function agySkillDir(home = homedir()) {
  return join(home, '.gemini', 'config', 'skills', 'family');
}

export function agySkillPath(home = homedir()) {
  return join(agySkillDir(home), 'SKILL.md');
}

export function legacyAgySkillDir(home = homedir()) {
  return join(home, '.gemini', 'skills', 'family');
}

export function legacyAgySkillPath(home = homedir()) {
  return join(legacyAgySkillDir(home), 'SKILL.md');
}

function isManagedSkillDir(dir) {
  const file = join(dir, 'SKILL.md');
  if (!existsSync(file)) return false;
  try {
    return readFileSync(file, 'utf8').includes(MANAGED_SKILL_MARKER);
  } catch {
    return false;
  }
}

const ALLOWED_HOOK_EVENTS = new Set(['pre-invocation', 'stop', 't3-stop', 'acp-stop', 'statusline']);

export function buildHookCommand(executable, cliPath, eventArg, platform = process.platform, { home = '', env = process.env } = {}) {
  if (!ALLOWED_HOOK_EVENTS.has(eventArg)) {
    throw new Error(`Unsupported hook event: ${eventArg}`);
  }
  if (platform === 'win32') {
    const encodedUrl = Buffer.from(winPathToFileUrlHref(cliPath)).toString('base64');
    const inlineEval = `process.argv=['node','agy-family','hook-run','${eventArg}'];import(Buffer.from('${encodedUrl}','base64').toString())`;
    if (home) {
      return writeWindowsCmdLauncher({
        home,
        env,
        fileName: `agy-family-hook-run-${eventArg}.cmd`,
        executable,
        inlineEval,
      });
    }
    return buildWindowsNodeInvocation(executable, `-e "${inlineEval}"`);
  }
  return `${shQuote(stableHookExecutable(executable, platform))} ${shQuote(cliPath)} hook-run ${eventArg}`;
}

function readHooksFile(filePath) {
  if (!existsSync(filePath)) return { exists: false, data: {}, error: null };
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { exists: true, data: null, error: 'hooks.json root must be a JSON object' };
    }
    return { exists: true, data: parsed, error: null };
  } catch (err) {
    return { exists: true, data: null, error: err?.message || 'Failed to parse hooks.json' };
  }
}

function stopCommand(executable, cliPath, platform, opts) {
  return [{ type: 'command', command: buildHookCommand(executable, cliPath, 'stop', platform, opts), timeout: 5 }];
}

export function installHostedPlugins({
  home = homedir(), cliPath, executable = process.execPath, platform = process.platform,
  env = home === homedir() ? process.env : {}, discover = false,
} = {}) {
  if (discover && !inspectAntigravityIntegration({ home }).hookEnabled) return null;
  const install = (kind, event) => manageHostedPlugins({
    home, env, kind, action: discover ? 'discover' : 'install',
    makeCommand: () => buildHookCommand(executable, cliPath, event, platform, { home, env }),
  });
  return { t3: install('t3code', 't3-stop'), acp: install('acp', 'acp-stop') };
}

export function removeHostedPlugins({ home = homedir(), env = home === homedir() ? process.env : {} } = {}) {
  const t3 = manageHostedPlugins({ home, env, action: 'remove' });
  const acp = manageHostedPlugins({ home, env, kind: 'acp', action: 'remove' });
  removeWindowsCmdLaunchers({ home, env, fileNames: ['agy-family-hook-run-t3-stop.cmd', 'agy-family-hook-run-acp-stop.cmd'] });
  return { t3, acp };
}

// Binding a manager alone needs a Stop event, without changing slash commands,
// existing memberships or a hook that the user disabled in Antigravity.
export function configureMasterStopHook({
  home = homedir(), executable = process.execPath, cliPath, platform = process.platform, remove = false, env = process.env,
} = {}) {
  const file = agyHooksPath(home);
  const { data, error } = readHooksFile(file);
  if (error) throw new Error(`Cannot update ${file}: ${error}`);
  const entry = data[FAMILY_HOOK_NAME];
  if (remove) {
    if (!entry || Object.keys(entry).length !== 1 || !entry.Stop?.[0]?.command?.includes('hook-run')) return false;
    delete data[FAMILY_HOOK_NAME];
    removeWindowsCmdLaunchers({ home, env, fileNames: ['agy-family-hook-run-stop.cmd'] });
  } else {
    if (entry || !cliPath) return false;
    data[FAMILY_HOOK_NAME] = { Stop: stopCommand(executable, cliPath, platform, { home, env }) };
  }
  writeJsonAtomic(file, data);
  return true;
}

export function installAntigravityIntegration({
  home = homedir(),
  executable = process.execPath,
  cliPath,
  platform = process.platform,
  env = home === homedir() ? process.env : {},
} = {}) {
  if (!cliPath) throw new Error('cliPath is required to install Antigravity hook.');

  const skillFile = agySkillPath(home);
  mkdirSync(dirname(skillFile), { recursive: true });
  writeFileSync(skillFile, FAMILY_SKILL_MD, 'utf8');

  const legacyDir = legacyAgySkillDir(home);
  let migratedLegacySkill = false;
  if (legacyDir !== agySkillDir(home) && isManagedSkillDir(legacyDir)) {
    rmSync(legacyDir, { recursive: true, force: true });
    migratedLegacySkill = true;
  }

  const hooksFile = agyHooksPath(home);
  const { data, error } = readHooksFile(hooksFile);
  if (error) {
    throw new Error(`Cannot update ${hooksFile}: ${error}`);
  }

  const nextHooks = {
    ...(data || {}),
    [FAMILY_HOOK_NAME]: {
      PreInvocation: [
        {
          type: 'command',
          command: buildHookCommand(executable, cliPath, 'pre-invocation', platform, { home, env }),
          timeout: 15,
        },
      ],
      Stop: stopCommand(executable, cliPath, platform, { home, env }),
    },
  };
  writeJsonAtomic(hooksFile, nextHooks);

  const plugins = installHostedPlugins({ home, executable, cliPath, platform, env });
  return { hooksFile, skillFile, migratedLegacySkill, installed: true, ...plugins };
}

export function uninstallAntigravityIntegration({ home = homedir(), env = home === homedir() ? process.env : {} } = {}) {
  const hooksFile = agyHooksPath(home);
  const skillDir = agySkillDir(home);
  const legacyDir = legacyAgySkillDir(home);

  cancelAllPendingSyncs(home);
  removeWindowsCmdLaunchers({
    home,
    env,
    fileNames: ['agy-family-hook-run-pre-invocation.cmd', 'agy-family-hook-run-stop.cmd'],
  });
  let removedHook = false;
  const { exists, data, error } = readHooksFile(hooksFile);
  if (exists && !error && data && Object.prototype.hasOwnProperty.call(data, FAMILY_HOOK_NAME)) {
    const next = { ...data };
    delete next[FAMILY_HOOK_NAME];
    writeJsonAtomic(hooksFile, next);
    removedHook = true;
  }

  let removedSkill = false;
  if (existsSync(skillDir)) {
    rmSync(skillDir, { recursive: true, force: true });
    removedSkill = true;
  }
  if (legacyDir !== skillDir && isManagedSkillDir(legacyDir)) {
    rmSync(legacyDir, { recursive: true, force: true });
    removedSkill = true;
  }

  const plugins = removeHostedPlugins({ home, env });
  return { hooksFile, skillDir, removedHook, removedSkill, ...plugins };
}

export function inspectAntigravityIntegration({ home = homedir() } = {}) {
  const hooksFile = agyHooksPath(home);
  const skillFile = agySkillPath(home);
  const legacySkillFile = legacyAgySkillPath(home);
  const { data, error } = readHooksFile(hooksFile);
  const entry = !error && data ? data[FAMILY_HOOK_NAME] : null;
  const hookInstalled = Boolean(entry && typeof entry === 'object');
  const hookEnabled = hookInstalled && entry.enabled !== false;
  const skillInstalled = existsSync(skillFile);
  const legacySkillInstalled = existsSync(legacySkillFile);
  return {
    hooksFile,
    skillFile,
    legacySkillFile,
    hookInstalled,
    hookEnabled,
    skillInstalled,
    legacySkillInstalled,
    parseError: error,
  };
}

// --- Zero-Token `/family` Slash Command Parser & Renderer ---

function tokenize(input) {
  const tokens = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (quote) return null;
  if (cur) tokens.push(cur);
  return tokens;
}

export function parseFamilySlashCommand(rawInput) {
  const trimmed = String(rawInput || '').replace(/[\uFEFF\u200B-\u200D]/g, '').trim();
  if (!trimmed) return null;
  const tokens = tokenize(trimmed);
  if (!tokens || tokens.length === 0) return null;
  const head = tokens[0].toLowerCase();
  if (head !== '/family' && head !== '/agy-family') return null;

  const rest = tokens.slice(1);
  if (rest.length === 0) return { kind: 'status', period: 'today' };

  const sub = rest[0].toLowerCase();
  if (VALID_PERIODS.has(sub) && rest.length === 1) {
    return { kind: 'status', period: sub };
  }
  if ((sub === 'status' || sub === 'board') && rest.length <= 3) {
    const p = (rest[1] || 'today').toLowerCase();
    if (!VALID_PERIODS.has(p)) return null;
    if (rest.length === 3) return { kind: 'status', period: p, group: rest[2] };
    return { kind: 'status', period: p };
  }
  if (sub === 'sync' && rest.length <= 2) {
    const flag = rest[1]?.toLowerCase();
    if (flag && flag !== '--full' && flag !== 'full') return null;
    return { kind: 'sync', fullSync: Boolean(flag) };
  }
  if ((sub === 'update' || sub === 'upgrade') && rest.length === 1) {
    return { kind: 'update' };
  }
  if ((sub === 'ls' || sub === 'list' || sub === 'info' || sub === 'groups') && rest.length === 1) {
    return { kind: 'ls' };
  }
  if (sub === 'doctor' && rest.length === 1) {
    return { kind: 'doctor' };
  }
  if (sub === 'open' && rest.length <= 3) {
    const a1 = rest[1] || '';
    const a2 = rest[2] || '';
    const low1 = a1.toLowerCase();
    const low2 = a2.toLowerCase();
    if (!a1) return { kind: 'open', linkOnly: false, group: '', joined: false };
    if (rest.length === 2) {
      if (low1 === '--link' || low1 === 'link') {
        return { kind: 'open', linkOnly: true, group: '', joined: false };
      }
      if (low1 === '--joined' || low1 === 'joined') {
        return { kind: 'open', linkOnly: false, group: '', joined: true };
      }
      return { kind: 'open', linkOnly: false, group: a1, joined: false };
    }
    if (low1 === '--joined' || low1 === 'joined') {
      if (low2 === '--link' || low2 === 'link') return { kind: 'open', linkOnly: true, group: '', joined: true };
      return { kind: 'open', linkOnly: false, group: a2, joined: true };
    }
    if (low1 === '--link' || low1 === 'link') {
      if (low2 === '--joined' || low2 === 'joined') return { kind: 'open', linkOnly: true, group: '', joined: true };
      return { kind: 'open', linkOnly: true, group: a2, joined: false };
    }
    if (low2 === '--link' || low2 === 'link') {
      return { kind: 'open', linkOnly: true, group: a1, joined: false };
    }
    if (low2 === '--joined' || low2 === 'joined') {
      return { kind: 'open', linkOnly: false, group: a1, joined: true };
    }
    return null;
  }
  if (sub === 'audit' && rest.length <= 2) {
    if (rest.length === 2) return { kind: 'audit', group: rest[1] };
    return { kind: 'audit' };
  }
  if (sub === 'join' && (rest.length === 2 || rest.length === 3)) {
    const hasForce = rest.slice(1).some((x) => x.toLowerCase() === '--force' || x.toLowerCase() === '-f');
    const nonFlags = rest.slice(1).filter((x) => x.toLowerCase() !== '--force' && x.toLowerCase() !== '-f');
    if (nonFlags.length !== 1) return null;
    return hasForce ? { kind: 'join', invite: nonFlags[0], force: true } : { kind: 'join', invite: nonFlags[0] };
  }
  if (sub === 'leave' && rest.length <= 2) {
    if (rest.length === 1) return { kind: 'leave' };
    const arg = rest[1];
    if (arg.toLowerCase() === '--all' || arg.toLowerCase() === 'all') {
      return { kind: 'leave', all: true };
    }
    return { kind: 'leave', group: arg };
  }
  if ((sub === 'help' || sub === '-h' || sub === '--help') && rest.length === 1) {
    return { kind: 'help' };
  }

  // Anything else (e.g. "/family why did cost spike today?") falls through to the AI model via SKILL.md.
  return null;
}

function fmtUsd(n) {
  return `$${(Number(n) || 0).toFixed(2)}`;
}

function numSafe(val, fallback = 0) {
  const n = Number(val);
  return Number.isFinite(n) ? Math.round(n * 10) / 10 : fallback;
}

// Subscription mode can give each weekly pool its own share; name the limiting pool so "份额 X%" is unambiguous.
function quotaPoolLabels(limitingQuotaPool, fallbackPool = '总池') {
  if (limitingQuotaPool === 'thirdParty') return { pool: 'Claude 池', share: 'Claude 份额' };
  if (limitingQuotaPool === 'gemini') return { pool: 'Gemini 池', share: 'Gemini 份额' };
  return { pool: fallbackPool, share: '分配份额' };
}

function makeBar(pct, width = 10) {
  const filled = Math.max(0, Math.min(width, Math.round(((Number(pct) || 0) / 100) * width)));
  return '█'.repeat(filled) + '░'.repeat(width - filled);
}

function sanitizePlainInline(val, maxLen = 160) {
  return String(val ?? '')
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function buildLockBlockedResponse(plainMessage) {
  return {
    injectSteps: [
      {
        errorMessage: {
          userMessage: plainMessage,
        },
      },
    ],
    terminationBehavior: 'terminate',
  };
}

function blockLockedTurn({ home, cfg, snapshot, payload, surface, now }) {
  let lock = snapshot.lock;
  if (lock.manualPool && lock.automaticLock) {
    if (!isEffectiveLockActive(lock, now, snapshot)) lock = lock.automaticLock;
    else if (!isEffectiveLockActive(lock.automaticLock, now, snapshot)) lock = { ...lock, lockedPools: [lock.manualPool], automaticLock: null };
  }
  const conversation = payload.conversationId || payload.transcriptPath || payload.artifactDirectoryPath;
  if (conversation) {
    // No stable delivery ID is provided. Steps, percentages and countdowns can
    // all change between deliveries of the same queued prompt (#71).
    const policy = rule => rule && [
      rule.source, rule.manualPool, rule.lockedPools, rule.lockedAt, rule.reason, rule.until, Boolean(rule.provisional),
    ];
    const key = createHash('sha256').update(JSON.stringify([
      pendingScope(cfg), cfg.memberId, snapshot.lastUnlockedCheckAt, surface, conversation, payload.lastUserInput,
      classifyHookModelPool(payload.modelName), policy(lock), policy(lock.automaticLock),
    ])).digest('hex');
    if (!claimLockNotice(home, cfg, key, now)) {
      // CLI -p and wrappers rely on errorMessage for a non-zero exit code.
      return surface === 'desktop' || surface === 'ide'
        ? { terminationBehavior: 'terminate' }
        : buildLockBlockedResponse('🔒 agy-family 已拦截重复请求，输入 /family 查看详情。');
    }
  }
  return buildLockBlockedResponse(formatLockBlockedMessage({ lock, statusSnapshot: snapshot, cfg, now }));
}

export function detectHookSurface(payload, home = homedir(), env = home === homedir() ? process.env : {}) {
  const paths = [payload?.transcriptPath, payload?.artifactDirectoryPath].filter(p => typeof p === 'string' && p);
  const hint = paths.join(' ').toLowerCase();
  // Orca can share ~/.gemini/config/hooks.json while overriding the data
  // directory per conversation. Its login must never replace the CLI login.
  if (/[\\/](?:(?:agy-sessions|\.gemini[\\/]sessions)[\\/][a-f0-9]{32}|antigravity-acp)[\\/]/.test(hint)) return 'hosted';
  if (paths.length) {
    const native = join(home, '.gemini');
    const inStore = dir => paths.some(path => path.startsWith(join(dir, 'brain') + sep));
    if (inStore(join(native, 'antigravity-cli'))) return 'cli';
    if (env.ANTIGRAVITY_HOME && isAbsolute(env.ANTIGRAVITY_HOME) && inStore(env.ANTIGRAVITY_HOME)) return 'hosted';
    if (env.GEMINI_HOME && resolve(env.GEMINI_HOME) !== native && inStore(join(env.GEMINI_HOME, 'antigravity-cli'))) return 'hosted';
    if (readAcpProfiles(home, () => {}).some(p => acpDataDirs(p).some(inStore))) return 'hosted';
  }
  if (/[\\/]antigravity-ide[\\/]/.test(hint)) return 'ide';
  if (/[\\/]antigravity-cli[\\/]/.test(hint)) return 'cli';
  if (/[\\/]antigravity[\\/]/.test(hint)) return 'desktop';
  return 'cli';
}

async function isSurfaceOnPersonalAccount({ cfg, payload, hookEmailHash, home, now }) {
  const expected = normalizeSha256Hex(cfg?.expectedEmailHash || '');
  if (!expected) return false;
  if (hookEmailHash) return hookEmailHash !== expected;
  const surface = detectHookSurface(payload, home);
  if (surface === 'hosted') return false;
  try {
    const detected = await detectLocalActiveAccountHash({
      home,
      clientKind: surface === 'desktop' || surface === 'ide' ? 'extension' : 'cli',
      expectedEmailHash: expected,
      now,
      freshSystemCredential: true,
      maxCacheAgeMs: LOCK_ACCOUNT_CACHE_MAX_AGE_MS,
    });
    // Use strict surface-scoped hashes with zero cross-surface fallback so a personal account on
    // another surface (e.g. Desktop IDE) can never exempt a locked CLI session, or vice versa.
    const strict = detected?.strictBySource || {};
    const slotHash = normalizeSha256Hex(
      surface === 'ide'
        ? strict.ide || ''
        : surface === 'desktop'
          ? strict.desktopApp || strict.desktop || ''
          : strict.cli || '',
    );
    return Boolean(slotHash && slotHash !== expected);
  } catch {
    return false;
  }
}

export function classifyHookModelPool(modelName) {
  const raw = String(modelName || '').trim();
  const lowRaw = raw.toLowerCase();
  if (!lowRaw || lowRaw === 'auto' || lowRaw === 'default') return '';
  const normalized = normalizeModelName(raw).toLowerCase();
  const s = `${lowRaw} ${normalized}`;
  if (/claude|opus|sonnet|haiku|fable|gpt/.test(s)) return 'thirdParty';
  if (s.includes('gemini')) return 'gemini';
  return '';
}

function isEffectiveLockActive(lock, now, lockSnap = null) {
  if (!lock || lock.locked !== true) return false;
  const until = Number(lock.until) || 0;
  if (until > 0 && until <= now) return false;
  if (!until && (lock.source === 'auto-quota' || lock.source === 'auto-cap') && lockSnap) {
    const snapTs = Math.max(Number(lockSnap.checkedAt) || 0, Number(lockSnap.syncedAt) || 0);
    if (snapTs > 0 && now - snapTs > OFFLINE_AUTO_LOCK_MAX_AGE_MS) return false;
  }
  return true;
}

function appliesToModel(lock, modelName, now, lockSnap) {
  if (!isEffectiveLockActive(lock, now, lockSnap)) return false;
  const scopedPools = Array.isArray(lock.lockedPools)
    ? lock.lockedPools.filter((p) => p === 'gemini' || p === 'thirdParty')
    : [];
  if (scopedPools.length === 0) return true;
  const modelPool = classifyHookModelPool(modelName);
  // Fail-closed when modelName is empty or "auto" (could route into the locked pool);
  // explicitly selecting the remaining healthy pool (e.g. Gemini when Claude is locked) passes through!
  if (!modelPool) return true;
  return scopedPools.includes(modelPool);
}

export function doesLockApplyToModel(lock, modelName, now = Date.now(), lockSnap = null) {
  if (lock?.manualPool && lock.automaticLock) {
    return appliesToModel({ ...lock, lockedPools: [lock.manualPool] }, modelName, now, lockSnap) ||
      appliesToModel(lock.automaticLock, modelName, now, lockSnap);
  }
  return appliesToModel(lock, modelName, now, lockSnap);
}

function formatLockBlockedMessage({ lock, statusSnapshot, cfg, now }) {
  const parts = [];
  const src = String(lock?.source || 'manual');
  const reason = sanitizePlainInline(lock?.reason || '', 160);
  const scopedPools = Array.isArray(lock?.lockedPools)
    ? lock.lockedPools.filter((p) => p === 'gemini' || p === 'thirdParty')
    : [];
  const singleLockedPool = scopedPools.length === 1 ? scopedPools[0] : '';
  if (src === 'manual') {
    const manualPool = lock.manualPool || singleLockedPool;
    const scope = manualPool === 'thirdParty' ? ' Claude 池' : manualPool === 'gemini' ? ' Gemini 池' : '当前成员';
    parts.push(`家庭组管理员已手动锁定${scope}${reason ? `（原因：${reason}）` : ''}。`);
  } else if (src === 'auto-quota') {
    const lockedPoolSnap =
      singleLockedPool && lock?.poolQuota?.poolKey === singleLockedPool
        ? lock.poolQuota
        : singleLockedPool && statusSnapshot?.subscriptionUsage?.[singleLockedPool]
          ? {
              quotaPct: statusSnapshot.subscriptionUsage[singleLockedPool].quotaPct,
              poolUsedPct: statusSnapshot.subscriptionUsage[singleLockedPool].memberPoolPct,
              quotaUsedPct: statusSnapshot.subscriptionUsage[singleLockedPool].quotaUsedPct,
            }
          : null;
    const qUsed = lockedPoolSnap ? lockedPoolSnap.quotaUsedPct : statusSnapshot?.quotaUsedPct;
    const pUsed = lockedPoolSnap ? lockedPoolSnap.poolUsedPct : statusSnapshot?.poolUsedPct;
    const qPct = lockedPoolSnap ? lockedPoolSnap.quotaPct : statusSnapshot?.quotaPct;
    const isZeroQ = qPct !== null && qPct !== undefined && Number(qPct) === 0;
    const labelPoolKey =
      singleLockedPool || (statusSnapshot?.quotaMode === 'subscription' ? statusSnapshot?.limitingQuotaPool : '');
    const labels = quotaPoolLabels(labelPoolKey, '共享池');
    const detail = isZeroQ
      ? (pUsed != null ? `（当前${labels.share}为 0%，已消耗${labels.pool} ${numSafe(pUsed)}%）` : `（当前${labels.share}为 0%）`)
      : qUsed != null && pUsed != null && qPct != null
        ? `（已用个人限额 ${numSafe(qUsed)}%，占${labels.pool} ${numSafe(pUsed)}% / ${labels.share} ${numSafe(qPct)}%）`
        : '';
    if (singleLockedPool) {
      const lockedName = singleLockedPool === 'thirdParty' ? 'Claude' : 'Gemini';
      parts.push(`本轮家庭组 ${lockedName} 共享额度已超出约定上限${detail}，已按管理员策略自动暂停 ${lockedName} 模型。`);
    } else if (isZeroQ) {
      parts.push(`当前成员未分配 Antigravity 额度${detail}，已按管理员策略自动暂停使用。`);
    } else {
      parts.push(`本轮家庭组共享额度已达到约定上限${detail}，已按管理员策略自动暂停使用。`);
    }
  } else if (src === 'auto-cap') {
    parts.push('已达到家庭组管理员设置的消费上限，已按策略自动暂停使用。');
  } else {
    parts.push('当前成员已被家庭组管理员暂停使用。');
  }
  const until = Number(lock?.until || (src !== 'manual' && statusSnapshot?.resetAt) || 0);
  if (until > now) {
    parts.push(src === 'manual' ? `约 ${fmtResetCdShort(until - now)} 后自动恢复原策略。` : `预计 ${fmtResetCdShort(until - now)} 后自动恢复。`);
  } else if (src === 'manual') {
    parts.push('暂停持续至管理员手动解除。');
  }
  if (src === 'manual' && lock.manualPool && isEffectiveLockActive(lock.automaticLock, now, statusSnapshot)) {
    const autoPools = lock.automaticLock.lockedPools || [];
    const scope = autoPools.length === 1 ? (autoPools[0] === 'thirdParty' ? 'Claude 池' : 'Gemini 池') : '全部模型池';
    const autoUntil = Number(lock.automaticLock.until);
    const expiry = autoUntil > now ? `，预计约 ${fmtResetCdShort(autoUntil - now)} 后解除` : '';
    parts.push(`${scope}另受自动策略限制${expiry}。`);
  }
  if (src === 'auto-quota' && lock?.provisional) {
    const pending = Array.isArray(lock.pendingMembers)
      ? lock.pendingMembers.map((n) => sanitizePlainInline(n, 24)).filter(Boolean).slice(0, 3)
      : [];
    parts.push(
      pending.length
        ? `当前按已上报消耗触发，待 ${pending.join('、')} 同步后若核实未超额将自动解除。`
        : '当前按已上报消耗触发，待其他成员同步后若核实未超额将自动解除。',
    );
  }
  const link = boardLinkFromConfig(cfg);
  if (singleLockedPool) {
    const altName = singleLockedPool === 'thirdParty' ? 'Gemini' : 'Claude';
    parts.push(
      `当前 ${altName} 池仍有可用额度，请显式切换为 ${altName} 模型即可继续使用（或切换到非家庭组 Google 账号，输入 /family 查看详情${link ? `：${link}` : ''}）。`,
    );
  } else {
    parts.push(
      `如需继续使用，请切换到自己的非家庭组 Google 账号（切号后自动放行），或联系管理员在后台解锁；输入 /family 可查看详情${link ? `（${link}）` : ''}。`,
    );
  }
  return `🔒 agy-family 已拦截本次请求：${parts.join(' ')}`;
}

function resolveCurrentVersionState({ localVersion = HOOK_CLIENT_VERSION, lockSnap = null, lastRes = null } = {}) {
  const lockHasMinVer = Boolean(lockSnap && typeof lockSnap.minClientVersion === 'string');
  const lockServerAt = Number(lockSnap?.serverSyncedAt || 0);
  const lastResServerAt = Number(lastRes?.syncedAt || 0);
  const lockLocalAt = Number(lockSnap?.checkedAt || 0);
  // `versionBlockedAt` is recorded on the client's local wall clock (`Date.now()`), never the server clock;
  // compare client clocks against client clocks and server clocks against server clocks to resist clock skew.
  const lastResBlockedLocalAt = Number(lastRes?.versionBlockedAt || 0);
  const lastResLocalAt = Math.max(Number(lastRes?.localSavedAt || 0), lastResBlockedLocalAt);
  let lockIsFresher = false;
  if (lockHasMinVer) {
    if (lastRes?.blockedByMinVersion && lastResBlockedLocalAt > 0 && lockLocalAt > 0) {
      lockIsFresher = lockLocalAt >= lastResBlockedLocalAt;
    } else if (lockServerAt > 0 && lastResServerAt > 0) {
      lockIsFresher = lockServerAt >= lastResServerAt;
    } else if (lockLocalAt > 0 && lastResLocalAt > 0) {
      lockIsFresher = lockLocalAt >= lastResLocalAt;
    } else {
      lockIsFresher = lockLocalAt >= Math.max(lastResServerAt, lastResLocalAt);
    }
  }
  if (lockIsFresher) {
    return assessClientVersion({
      localVersion,
      serverVersion: lockSnap.serverVersion || lastRes?.serverVersion || '',
      minClientVersion: lockSnap.minClientVersion,
      blockedByMinVersion: false,
    });
  }
  return assessClientVersion({
    localVersion,
    serverVersion: lastRes?.serverVersion || lockSnap?.serverVersion || '',
    minClientVersion:
      typeof lastRes?.minClientVersion === 'string'
        ? lastRes.minClientVersion
        : lockHasMinVer
          ? lockSnap.minClientVersion
          : '',
    blockedByMinVersion: Boolean(lastRes?.blockedByMinVersion),
  });
}

function isManagerRole({ lockSnap = null, lastRes = null, cfg = null } = {}) {
  const role = String(lockSnap?.role || lastRes?.member?.role || cfg?.role || '').trim().toLowerCase();
  return role === 'manager';
}

function formatVersionBlockedMessage({ versionInfo, cfg } = {}) {
  const target = versionInfo?.target ? `v${versionInfo.target}` : '家庭组要求版本';
  const local = versionInfo?.local ? `v${versionInfo.local}` : `v${HOOK_CLIENT_VERSION}`;
  const link = boardLinkFromConfig(cfg);
  return (
    `🔒 agy-family 已拦截本次请求：当前客户端版本 ${local} 低于家庭组最低版本门禁 ${target}，用量同步已暂停。` +
    `请直接输入 /family update（或在终端运行 agy-family update && agy-family sync）升级并恢复同步后继续使用` +
    `（或切换到自己的非家庭组 Google 账号，切号后自动放行；输入 /family 查看详情${link ? `：${link}` : ''}）。`
  );
}

async function resolveCurrentLockSnapshot({ cfg, lastRes, lockStatePath, fetchFn, now, allowNetwork = true }) {
  if (!cfg?.url || !cfg?.token) return null;
  const cached = readJsonSafe(lockStatePath);
  const cachedMatches =
    cached &&
    cached.url === cfg.url &&
    (!cfg.memberId || !cached.memberId || cached.memberId === cfg.memberId);
  const cachedSnap = cachedMatches ? cached : null;
  const cachedLocalAt = Number(cachedSnap?.checkedAt || 0);
  const cachedServerAt = Number(cachedSnap?.serverSyncedAt || 0);
  const cachedLegacySyncedAt = Number(cachedSnap?.syncedAt || 0);
  const lastResLocalAt = Number(lastRes?.localSavedAt || 0);
  const lastResServerAt = Number(lastRes?.syncedAt || 0);
  const lastResLock = lastRes?.member?.lock && typeof lastRes.member.lock === 'object' ? lastRes.member.lock : null;

  // Compare server timestamps against server timestamps (or local against local) so PC clock skew
  // never lets an older cached lock override a newer unlock returned by /api/sync.
  const isLastResNewer = Boolean(
    lastResLock &&
      (!cachedSnap ||
        (lastResServerAt > 0 && cachedServerAt > 0
          ? lastResServerAt >= cachedServerAt
          : lastResLocalAt > 0 && cachedLocalAt > 0
            ? lastResLocalAt >= cachedLocalAt
            : lastResServerAt >= cachedLegacySyncedAt)),
  );

  let activeSnap = cachedSnap;
  if (isLastResNewer) {
    const mergedLocalAt = Math.max(cachedLocalAt, lastResLocalAt);
    activeSnap = {
      ...(cachedSnap || {}),
      url: cfg.url,
      syncedAt: mergedLocalAt || lastResServerAt,
      checkedAt: mergedLocalAt || lastResServerAt,
      serverSyncedAt: Math.max(cachedServerAt, lastResServerAt),
      lock: lastResLock,
      role: lastRes.member.role || cachedSnap?.role || null,
      serverVersion: lastRes.serverVersion || cachedSnap?.serverVersion || '',
      ...(typeof lastRes.minClientVersion === 'string' ? { minClientVersion: lastRes.minClientVersion } : {}),
      quotaMode: lastRes.member.quotaMode,
      quotaStatus: lastRes.member.quotaStatus,
      quotaUsedPct: lastRes.member.quotaUsedPct,
      poolUsedPct: lastRes.member.poolUsedPct,
      quotaPct: lastRes.member.quotaPct,
      limitingQuotaPool: lastRes.member.limitingQuotaPool || null,
      resetAt: lastRes.member.resetAt || lastRes.member.lock?.until || null,
      capStatus: lastRes.member.capStatus,
      capReason: lastRes.member.capReason,
    };
  }

  const currentlyVersionBlocked =
    resolveCurrentVersionState({ localVersion: HOOK_CLIENT_VERSION, lockSnap: activeSnap, lastRes }).level === 'blocked';
  const currentlyLocked = isEffectiveLockActive(activeSnap?.lock, now, activeSnap) || currentlyVersionBlocked;
  const unsupportedAt = Number(cachedSnap?.unsupportedAt || 0);
  const errorAt = Number(cachedSnap?.errorAt || 0);
  const ttlMs = currentlyLocked ? LOCK_CHECK_TTL_LOCKED_MS : LOCK_CHECK_TTL_UNLOCKED_MS;
  const errBackoffMs = currentlyLocked ? LOCK_ERROR_BACKOFF_LOCKED_MS : LOCK_ERROR_BACKOFF_MS;
  // Use strictly local timestamps for TTL checks (and treat negative age from backward clock jumps as expired).
  const latestLocalCheckAt =
    Math.max(cachedLocalAt, lastResLocalAt) ||
    (lastResServerAt > 0 && lastResServerAt <= now + 60_000 ? lastResServerAt : 0);
  const localAgeMs = latestLocalCheckAt > 0 ? now - latestLocalCheckAt : Infinity;
  const ttlExpired = localAgeMs < 0 || localAgeMs >= ttlMs;
  const unsupportedExpired = !unsupportedAt || now < unsupportedAt || now - unsupportedAt >= LOCK_UNSUPPORTED_TTL_MS;
  const errorExpired = !errorAt || now < errorAt || now - errorAt >= errBackoffMs;
  const shouldRefresh = allowNetwork && ttlExpired && unsupportedExpired && errorExpired;

  if (shouldRefresh) {
    const res = await fetchMemberLockStatus({
      url: cfg.url,
      token: cfg.token,
      fetchFn,
      timeoutMs: currentlyLocked ? LOCK_CHECK_TIMEOUT_LOCKED_MS : LOCK_CHECK_TIMEOUT_UNLOCKED_MS,
    });
    if (res.ok && res.data?.lock) {
      const nextSnap = {
        url: cfg.url,
        memberId: res.data.memberId || cfg.memberId || null,
        role: res.data.role || cachedSnap?.role || null,
        checkedAt: now,
        syncedAt: now,
        serverSyncedAt: Number(res.data.checkedAt) || 0,
        lock: res.data.lock,
        lastUnlockedCheckAt: res.data.lock.locked ? activeSnap?.lastUnlockedCheckAt : now,
        serverVersion: typeof res.data.serverVersion === 'string' ? res.data.serverVersion : '',
        minClientVersion: typeof res.data.minClientVersion === 'string' ? res.data.minClientVersion : '',
        quotaMode: res.data.quotaMode,
        quotaStatus: res.data.quotaStatus,
        quotaUsedPct: res.data.quotaUsedPct,
        poolUsedPct: res.data.poolUsedPct,
        quotaPct: res.data.quotaPct,
        limitingQuotaPool: res.data.limitingQuotaPool || null,
        resetAt: res.data.resetAt || res.data.lock?.until || null,
        capStatus: res.data.capStatus,
        capReason: res.data.capReason,
      };
      writeJsonAtomic(lockStatePath, nextSnap, 0o600);
      return nextSnap;
    }
    if (res.unsupported) {
      writeJsonAtomic(lockStatePath, { ...(activeSnap || {}), url: cfg.url, unsupportedAt: now }, 0o600);
    } else {
      writeJsonAtomic(lockStatePath, { ...(activeSnap || {}), url: cfg.url, errorAt: now }, 0o600);
    }
  }

  return activeSnap;
}

function buildZeroTokenResponse(text) {
  // Use errorMessage + terminate (with NO systemMessage.metadata map):
  // - Antigravity's proto walker panics on non-empty systemMessage.metadata maps and fails open.
  // - errorMessage.userMessage is displayed directly to the user without entering LLM context
  //   (preventing indirect prompt injection from remote board titles/member names) and uses 0 tokens.
  return {
    injectSteps: [
      {
        errorMessage: {
          userMessage: String(text || '').trim(),
        },
      },
    ],
    terminationBehavior: 'terminate',
  };
}

function buildGentleReminderResponse(text) {
  // Omit systemMessage.metadata (non-empty map triggers Antigravity's proto_utils panic)
  // and avoid errorMessage here so non-blocking reminders never fail non-interactive `-p` runs.
  const clean = sanitizePlainInline(text, 400);
  if (!clean) return {};
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: clean,
        },
      },
    ],
    terminationBehavior: '',
  };
}

function boardLinkFromConfig(cfg) {
  if (!cfg?.url) return '';
  let target = cfg.url;
  if (cfg.viewKey) {
    const sep = target.includes('?') ? '&' : '?';
    target += `${sep}key=${encodeURIComponent(cfg.viewKey)}`;
  }
  if (cfg.memberId) {
    target += `#me=${encodeURIComponent(cfg.memberId)}`;
  }
  return target;
}

function fmtResetCdShort(ms) {
  if (!ms || !Number.isFinite(Number(ms)) || Number(ms) <= 0) return '';
  const mins = Math.ceil(Number(ms) / 60_000);
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const remM = mins % 60;
  if (h < 24) return remM > 0 ? `${h}h${remM}m` : `${h}h`;
  const d = Math.floor(h / 24);
  const remH = h % 24;
  return remH > 0 ? `${d}d${remH}h` : `${d}d`;
}

function formatStatusText(board, cfg) {
  const periodLabel = { today: '今日', '7d': '近 7 天', cycle: '本周期', '30d': '近 30 天' }[board.period] || sanitizePlainInline(board.period, 20);
  const s = board.summary || {};
  const mq = board.masterSubscriptionQuota;
  const masterLine = mq && mq.configured
    ? (() => {
        const g = mq.gemini || {};
        const tp = mq.thirdParty || {};
        const fmtP = (pct, ms) => (pct !== null && pct !== undefined ? `${numSafe(pct)}%${ms ? ` (${fmtResetCdShort(ms)})` : ''}` : '—');
        const tier = mq.planTierReference ? '（套餐待核验）' : mq.planTier ? ` (${sanitizePlainInline(mq.planTier, 40)})` : '';
        return `主号订阅额度${tier}：Gemini 5h ${fmtP(g.fiveHourPct, g.fiveHourResetInMs)} · 周 ${fmtP(g.weeklyPct, g.weeklyResetInMs)} | Claude 5h ${fmtP(tp.fiveHourPct, tp.fiveHourResetInMs)} · 周 ${fmtP(tp.weeklyPct, tp.weeklyResetInMs)}`;
      })()
    : '';
  const summaryLine = `家庭组总览：在线 ${numSafe(s.onlineCount)}/${numSafe(s.memberCount)}（上限 ${numSafe(s.maxMembers || 6)} 人） · 按百分比份额核算（折算参考 ${fmtUsd(s.totalUsd)}）`;

  const pendingRawWindows = (s.quotaWindows || [])
    .filter((w) => w.status === 'pending' && !w.unlimited && (w.reason === 'no-matching-usage' || String(w.pool || '').endsWith('weekly')));
  const pendingWinKeys = new Set(pendingRawWindows.map((w) => w.pool));
  const pendingNotices = [
    ...pendingRawWindows.map((w) => {
      const hasUsage = (Number(w.tokens) || 0) > 0 || (Number(w.steps) || 0) > 0;
      const pendingCovSuffix = Number(w.pendingCoveragePct) > 0
        ? `（另有 +${numSafe(w.pendingCoveragePct)}% 暂不摊入已同步成员）`
        : '';
      return w.reason === 'coverage' && hasUsage
        ? `ℹ️ 额度估算中（待核对） · ${formatPendingWindow(w)}${pendingCovSuffix}`
        : `⚠️ 家庭额度待核对 · ${formatPendingWindow(w)}${pendingCovSuffix}`;
    }),
    ...(s.quotaWindows || [])
      .filter((w) => !w.unlimited && String(w.pool || '').endsWith('weekly') && Number(w.unattributedPct) > 0 && !pendingWinKeys.has(w.pool))
      .map((w) => `⚠️ 家庭额度待核对 · ${String(w.pool).startsWith('gemini') ? 'Gemini' : 'Claude'} 周池含 ${w.unattributedPct}% 未归因消耗（已从个人分摊剥离，暂缓自动锁）`),
  ];

  const lines = [
    `${sanitizePlainInline(board.boardTitle, 60) || 'Google 家庭组透明看板'} · ${periodLabel}`,
    '',
    ...(masterLine ? [masterLine] : []),
    summaryLine,
    ...pendingNotices,
    '',
    '家庭成员：',
  ];

  for (const m of board.members || []) {
    const badges = [];
    if (m.role === 'manager') badges.push('主号');
    if (cfg?.memberId && m.id === cfg.memberId) badges.push('我');
    const safeName = sanitizePlainInline(m.name, 40) || 'member';
    const nameStr = badges.length ? `${safeName} (${badges.join('·')})` : safeName;
    const qPct = numSafe(m.quotaPct ?? (s.memberCount > 0 ? Math.round((100 / s.memberCount) * 10) / 10 : 100));
    const qUsed = numSafe(m.quotaUsedPct ?? (qPct > 0 ? Math.round(((Number(m.sharePct) || 0) / qPct) * 1000) / 10 : 0));
    const qStatus = m.quotaStatus || 'ok';
    const acctBadge =
      m.accountStatus === 'mismatch'
        ? ' · ⏸非家庭号免计'
        : m.accountStatus === 'verified'
          ? ' · ✓家庭组号'
          : '';
    const lockScopedPool = Array.isArray(m.lock?.lockedPools) && m.lock.lockedPools.length === 1 ? m.lock.lockedPools[0] : '';
    const lockPending = Array.isArray(m.lock?.pendingMembers)
      ? m.lock.pendingMembers.map((n) => sanitizePlainInline(n, 20)).filter(Boolean).slice(0, 2)
      : [];
    const lockBadge = m.lock?.locked
      ? lockScopedPool === 'thirdParty'
        ? ' · 🔒Claude已锁'
        : lockScopedPool === 'gemini'
          ? ' · 🔒Gemini已锁'
          : ' · 🔒已锁定'
      : m.lock?.deferred
        ? m.lock.deferReason === 'low-report-rate'
          ? ' · ⏳暂缓锁(费率待核实)'
          : m.lock.deferReason === 'unattributed'
            ? ' · ⏳暂缓锁(未归因)'
            : (lockPending.length ? ` · ⏳暂缓锁(待${lockPending.join('、')}同步)` : ' · ⏳暂缓自动锁')
        : '';
    const hasUnlimitedPool = Boolean(m.subscriptionUsage?.gemini?.unlimited || m.subscriptionUsage?.thirdParty?.unlimited);
    const isZeroQ = m.quotaPct === 0 && !m.isAutoQuota && !hasUnlimitedPool;
    const statusStr =
      (qStatus === 'over' ? '🔴 超份额' : qStatus === 'warn' ? '🟡 偏高' : m.online ? '🟢 在线' : isZeroQ && !m.lastSeenAt ? '⚪ 0%未接入' : '⚪ 离线') + lockBadge + acctBadge;
    // Per-pool shares (subscription mode) only show up when the admin actually split them.
    const availSubPools = [m.subscriptionUsage?.gemini, m.subscriptionUsage?.thirdParty].filter((p) => p?.available);
    const allUnlimitedPools = availSubPools.length > 0 && availSubPools.every((p) => p.unlimited);
    const poolShare = (p) => (p?.unlimited ? '∞' : p?.quotaPct != null ? `${numSafe(p.quotaPct)}%` : null);
    const gShare = poolShare(m.subscriptionUsage?.gemini);
    const cShare = poolShare(m.subscriptionUsage?.thirdParty);
    const shareStr = allUnlimitedPools
      ? '不限量'
      : gShare != null && cShare != null && gShare !== cShare
        ? `份额 G ${gShare} · C ${cShare}`
        : `份额 ${qPct}%`;
    const progress = qStatus === 'pending'
      ? `待核对（分配 ${qPct}%）`
      : isZeroQ
        ? (qStatus === 'over' ? `已耗 ${numSafe(m.poolUsedPct ?? m.sharePct)}% / 限额 0%` : '不分配 (0%·仅网页端)')
        : `${makeBar(Math.min(100, qUsed))} ${shareStr}`;
    lines.push(`- ${nameStr} | ${statusStr} | ${progress} | 占比 ${numSafe(m.sharePct)}% | ${numSafe(m.usedTokens)} / ${numSafe(m.steps)}`);
  }

  const deviceLines = [];
  for (const m of board.members || []) {
    for (const dev of m.recentDevices || []) {
      deviceLines.push(`- ${sanitizePlainInline(m.name, 40)} ${sanitizePlainInline(dev.tag, 12)} · 用量同步至 ${dev.usageThroughAt ? new Date(dev.usageThroughAt).toLocaleString() : '未知'}`);
    }
  }
  if (deviceLines.length > 0) {
    lines.push('', '设备同步：', ...deviceLines);
  }
  const link = boardLinkFromConfig(cfg);
  if (link) {
    lines.push('', `🔗 看板地址：${link}`);
  }
  const verNotice = formatInlineVersionNotice({
    localVersion: HOOK_CLIENT_VERSION,
    serverVersion: board?.serverVersion || '',
    minClientVersion: cfg?._lastRes?.minClientVersion || '',
    blockedByMinVersion: Boolean(cfg?._lastRes?.blockedByMinVersion),
  });
  if (verNotice) {
    lines.push('', verNotice);
  }
  lines.push('', '命令：/family [today|7d|cycle|30d] · /family ls · /family open · /family sync · /family audit');
  return lines.join('\n');
}

async function pickHookMembership({
  memberships,
  activeId = '',
  selector = '',
  surface = 'cli',
  hookEmailHash = '',
  home,
  now,
  allowFallback = true,
  freshSystemCredential = false,
}) {
  if (!Array.isArray(memberships) || memberships.length === 0) {
    return { membership: null, matched: false, reason: 'empty', activeHash: hookEmailHash || '' };
  }
  if (selector) {
    const bySel = findMembershipBySelector(memberships, selector);
    return { membership: bySel, matched: Boolean(bySel), reason: bySel ? 'selector' : 'not-found', activeHash: hookEmailHash || '' };
  }
  if (memberships.length === 1) {
    return { membership: memberships[0], matched: true, reason: 'single', activeHash: hookEmailHash || '' };
  }
  let activeHash = hookEmailHash || '';
  let activeBySource = null;
  const strictSurface = !allowFallback && !hookEmailHash;
  if (!activeHash && surface !== 'hosted') {
    try {
      const detected = await detectLocalActiveAccountHash({
        home,
        clientKind: surface === 'desktop' || surface === 'ide' ? 'extension' : 'cli',
        now,
        freshSystemCredential: freshSystemCredential || !allowFallback,
        ...(strictSurface ? { maxCacheAgeMs: LOCK_ACCOUNT_CACHE_MAX_AGE_MS } : {}),
      });
      activeHash = strictSurface ? '' : normalizeSha256Hex(detected?.emailHash || '');
      activeBySource = strictSurface ? (detected?.strictBySource || detected?.bySource || null) : (detected?.bySource || null);
    } catch {
      activeHash = '';
    }
  }
  const resolved = resolveMembershipForAccount(memberships, { activeHash, activeBySource, surface, strictSurface });
  if (resolved.membership || !allowFallback) {
    return resolved;
  }
  const fallback = memberships.find((m) => m.id === activeId) || memberships[0];
  return { ...resolved, membership: fallback, fallback: true };
}

function formatSingleSyncOutcome({ res, cfg, fullSync, now }) {
  const m = res?.member || {};
  const verNotice = formatInlineVersionNotice({
    localVersion: HOOK_CLIENT_VERSION,
    serverVersion: res?.serverVersion || '',
    minClientVersion: res?.minClientVersion || '',
  });
  const verSuffix = verNotice ? `\n\n${verNotice}` : '';
  if (res?.pausedByAccountMismatch || m.accountStatus === 'mismatch') {
    return `⏸ 已切换至非家庭组 Google 账号：本轮对话增量已自动排除免计，不会计入家庭组看板（切回家庭组绑定账号后自动恢复同步）。${verSuffix}`;
  }
  const acctSuffix = m.accountStatus === 'verified' ? ' · ✓ 家庭组号' : '';
  const subLabels = quotaPoolLabels(m.limitingQuotaPool);
  const quotaDetail = m.quotaStatus === 'pending' ? '个人份额待核对' :
    m.quotaPct === 0
      ? (m.quotaMode === 'subscription'
          ? `${subLabels.share} 0%（未分配 · 本轮已耗周池 ${numSafe(m.poolUsedPct)}% · 今日参考 ${fmtUsd(m.dailyUsedUsd)}）`
          : `分配份额 0%（未分配 · 今日占比 ${numSafe(m.sharePct)}% · 参考 ${fmtUsd(m.dailyUsedUsd)}）`)
      : m.quotaMode === 'subscription'
        ? `本轮周限额估算已用 ${numSafe(m.quotaUsedPct)}%（占${subLabels.pool} ${numSafe(m.poolUsedPct)}% / ${subLabels.share} ${numSafe(m.quotaPct ?? 100)}% · 今日参考 ${fmtUsd(m.dailyUsedUsd)}）`
        : `今日占比 ${numSafe(m.sharePct)}%（分配份额 ${numSafe(m.quotaPct ?? 100)}% · 参考 ${fmtUsd(m.dailyUsedUsd)}）`;
  const scopedPool = Array.isArray(m.lock?.lockedPools) && m.lock.lockedPools.length === 1 ? m.lock.lockedPools[0] : '';
  const syncPending = Array.isArray(m.lock?.pendingMembers)
    ? m.lock.pendingMembers.map((n) => sanitizePlainInline(n, 20)).filter(Boolean).slice(0, 3)
    : [];
  const lockSuffix = isEffectiveLockActive(m.lock, now)
    ? `\n\n🔒 客户端锁定生效中：${
        m.lock.source === 'manual'
          ? '管理员已手动锁定' + (scopedPool === 'gemini' ? ' Gemini 池' : scopedPool === 'thirdParty' ? ' Claude 池' : '')
          : scopedPool === 'thirdParty'
            ? 'Claude 池已触发超额自动锁定（切回 Gemini 模型仍可继续使用）'
            : scopedPool === 'gemini'
              ? 'Gemini 池已触发超额自动锁定（切回 Claude 模型仍可继续使用）'
              : '已触发超额自动锁定'
      }${m.lock.reason ? `（${sanitizePlainInline(m.lock.reason, 120)}）` : ''}${
        m.lock.provisional
          ? `（当前按已上报消耗触发，待 ${syncPending.length ? syncPending.join('、') : '其他成员'} 同步后若核实未超额将自动解除）`
          : ''
      }。`
    : m.lock?.deferred
      ? `\n\n⏳ 暂估超额，已暂缓自动锁定，等待 ${syncPending.length ? syncPending.join('、') : '其他成员'} 同步核实。`
      : '';
  return `✅ 同步完成（${fullSync ? '全量' : '增量'} ${numSafe(res?.acceptedBuckets)} 桶）· ${sanitizePlainInline(m.name || cfg.memberName || '本人', 40)}${acctSuffix} ${quotaDetail}${lockSuffix}${verSuffix}${res?.expiredBucketCount ? '\n\n' + expiredUsageNotice(res.expiredBucketCount, cfg) : ''}${res?.lowerBoundBucketCount ? '\n\n' + recoveryLimitNotice(res.lowerBoundBucketCount) : ''}`;
}

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isSafeInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function readActiveUpdateLock(home = homedir(), now = Date.now()) {
  const lockPath = join(clientConfigDir(home), 'update.lock');
  const lock = readJsonSafe(lockPath);
  if (!lock || typeof lock !== 'object') return null;
  const startedAt = Number(lock.startedAt) || 0;
  if (!startedAt || now - startedAt >= UPDATE_LOCK_TTL_MS) return null;
  if (lock.pid && !isPidAlive(lock.pid)) return null;
  return lock;
}

function isLocalGitCheckout(cliPath) {
  if (!cliPath) return false;
  try {
    return existsSync(join(dirname(cliPath), '..', '..', '..', '.git'));
  } catch {
    return false;
  }
}

function readLastUpdateErrorLine(logPath) {
  try {
    if (!existsSync(logPath)) return '';
    const lines = readFileSync(logPath, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(
        (l) =>
          l &&
          !/ExperimentalWarning|trace-warnings/i.test(l) &&
          !/^✗ Failed to upgrade agy-family via npm\b/i.test(l) &&
          !/^npm i -g agy-family@latest\b/i.test(l) &&
          !/^Updating agy-family \(current v/i.test(l),
      );
    return sanitizePlainInline(lines.at(-1) || '', 180);
  } catch {
    return '';
  }
}

async function runHookSelfUpdate({
  home = homedir(),
  cliPath = DEFAULT_CLI_PATH,
  executable = process.execPath,
  spawnFn = spawn,
  waitMs = undefined,
  platform = process.platform,
  now = Date.now(),
} = {}) {
  if (isLocalGitCheckout(cliPath)) {
    return { status: 'git-checkout', fromVersion: HOOK_CLIENT_VERSION };
  }
  if (readActiveUpdateLock(home, now)) {
    return { status: 'already-running', fromVersion: HOOK_CLIENT_VERSION };
  }
  const dir = clientConfigDir(home);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockPath = join(dir, 'update.lock');
  const logPath = join(dir, 'last-update.log');
  const resultPath = join(dir, 'last-update-result.json');
  try {
    rmSync(resultPath, { force: true });
  } catch {}
  if (existsSync(lockPath) && !readActiveUpdateLock(home, now)) {
    try {
      rmSync(lockPath, { force: true });
    } catch {}
  }

  let logFd = null;
  let child;
  try {
    logFd = openSync(logPath, 'w', 0o600);
    const nextEnv = withNodeEnvProxy(process.env);
    child = spawnFn(executable, [cliPath, 'update', '--from-hook'], {
      detached: true,
      windowsHide: true,
      stdio: ['ignore', logFd, logFd],
      ...(nextEnv !== process.env ? { env: nextEnv } : {}),
    });
  } catch (err) {
    return {
      status: 'failed',
      code: 1,
      fromVersion: HOOK_CLIENT_VERSION,
      error: sanitizePlainInline(err?.message || err, 180),
    };
  } finally {
    if (logFd !== null) {
      try {
        closeSync(logFd);
      } catch {}
    }
  }

  child.unref?.();
  if (child.pid) {
    // Use O_CREAT|O_EXCL (`wx`) instead of renameSync so we never collide with the child's
    // own lock file on Windows (where renameSync throws EPERM/EBUSY against a concurrent lock).
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      try {
        writeSync(fd, `${JSON.stringify({ pid: child.pid, startedAt: now })}\n`, null, 'utf8');
      } finally {
        closeSync(fd);
      }
    } catch {
      // Child already acquired lock or filesystem raced harmlessly.
    }
  }

  const effectiveWaitMs = Math.max(
    50,
    Number(waitMs) || (platform === 'win32' ? HOOK_UPDATE_WAIT_WIN32_MS : HOOK_UPDATE_WAIT_MS),
  );

  return await new Promise((resolve) => {
    let settled = false;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeListener?.('exit', onExit);
      child.removeListener?.('error', onError);
      resolve(outcome);
    };
    const onExit = (code) => {
      const res = readJsonSafe(resultPath);
      if (code === 0) {
        finish({
          status: 'done',
          fromVersion: res?.fromVersion || HOOK_CLIENT_VERSION,
          toVersion: res?.toVersion || '',
          alreadyLatest: Boolean(res?.toVersion && res.toVersion === (res?.fromVersion || HOOK_CLIENT_VERSION)),
        });
        return;
      }
      if (res?.reason === 'git-checkout') {
        finish({ status: 'git-checkout', fromVersion: res.fromVersion || HOOK_CLIENT_VERSION });
        return;
      }
      if (res?.reason === 'already-running') {
        finish({ status: 'already-running', fromVersion: res.fromVersion || HOOK_CLIENT_VERSION });
        return;
      }
      const logErr = readLastUpdateErrorLine(logPath);
      const rawErr = res?.error && !/^npm exited with code \d+$/i.test(String(res.error).trim()) ? res.error : '';
      finish({
        status: 'failed',
        code: code ?? 1,
        fromVersion: HOOK_CLIENT_VERSION,
        error: sanitizePlainInline(rawErr || logErr || res?.error || '', 180),
      });
    };
    const onError = (err) => {
      try {
        rmSync(lockPath, { force: true });
      } catch {}
      finish({
        status: 'failed',
        code: 1,
        fromVersion: HOOK_CLIENT_VERSION,
        error: sanitizePlainInline(err?.message || err, 180),
      });
    };
    // Keep `timer` ref'd during the bounded wait so the hook stays alive while `child` is unref'd;
    // once `finish()` clears or fires the timer, no ref'd handle remains and the hook exits cleanly.
    const timer = setTimeout(() => {
      finish({
        status: platform === 'win32' ? 'timeout-win32' : 'background',
        fromVersion: HOOK_CLIENT_VERSION,
      });
    }, effectiveWaitMs);
    child.once?.('exit', onExit);
    child.once?.('error', onError);
  });
}

function formatHookUpdateResult(res) {
  const fromVer = res?.fromVersion || HOOK_CLIENT_VERSION;
  if (res?.status === 'git-checkout') {
    return `ℹ️ 当前 agy-family 钩子指向本地源码仓库（v${fromVer}），未执行 npm 全局覆盖；请在源码目录执行 git pull 更新。`;
  }
  if (res?.status === 'already-running') {
    return '⏳ agy-family 正在后台升级中（不会重复触发），请稍等 10~20 秒后输入 /family 或运行 agy-family --version 确认版本。';
  }
  if (res?.status === 'timeout-win32') {
    return '⏳ Windows 下 npm 升级耗时较长（未在钩子时限内完成，钩子退出后系统可能会中止子进程）。请等待数秒后检查版本，若未升级成功请在终端运行：agy-family update';
  }
  if (res?.status === 'background') {
    return '⏳ agy-family 正在后台升级中（网络较慢，已安全转入后台继续完成且不会中断安装），请稍等 15~30 秒后输入 /family 或运行 agy-family --version 确认版本。';
  }
  if (res?.status === 'done') {
    const toVer = res?.toVersion || '';
    if (toVer && toVer !== fromVer) {
      return `✅ agy-family 客户端已升级完成（v${fromVer} → v${toVer}，hooks 与 /family 技能已自动刷新），下一轮对话立即生效。`;
    }
    if (toVer) {
      return `✅ agy-family 已是最新版本（v${toVer}），hooks 与 /family 技能已刷新。`;
    }
    return '✅ agy-family 客户端升级完成，hooks 与 /family 技能已刷新，下一轮对话立即生效。';
  }
  const errLine = res?.error ? `：${res.error}` : '';
  return `❌ agy-family 升级失败${errLine}\n请在终端手动执行：agy-family update`;
}

export async function handlePreInvocation(
  payload,
  {
    home = homedir(),
    fetchFn = globalThis.fetch,
    now = Date.now(),
    syncRunner = null,
    updateRunner = null,
    cliPath = DEFAULT_CLI_PATH,
    executable = process.execPath,
    spawnFn = spawn,
    updateWaitMs = undefined,
    platform = process.platform,
    openBrowser = openUrlInSystemBrowser,
  } = {},
) {
  if (!payload || typeof payload !== 'object') return {};

  const surface = detectHookSurface(payload, home);
  const hookEmail = extractEmailFromHookPayload(payload);
  const hookEmailHash = hookEmail ? hashEmailSha256(hookEmail) : '';
  if (hookEmailHash && surface !== 'hosted') {
    writeActiveAccountCache(hookEmailHash, { home, slot: surface, source: 'hook', now });
  }

  // Only enforce locks & version gate at clean turn boundaries (`invocationNum === 0`).
  // Terminating mid-turn (`invocationNum > 0`, between tool_call/tool_result and the closing
  // assistant reply) leaves the trajectory unclosed and causes Antigravity Desktop IDE (especially
  // Turbo mode) to auto-retry 20+ consecutive Error steps until the conversation breaks permanently.
  if (typeof payload.invocationNum === 'number' && payload.invocationNum !== 0) {
    return {};
  }

  const cmd = parseFamilySlashCommand(payload.lastUserInput);
  const clientState = readClientMemberships(home);
  const { memberships, activeId } = clientState;

  // Normal prompt (not a bare /family slash command): enforce active locks & minimum version gate (0 tokens), or inject a non-blocking gentle reminder.
  if (!cmd) {
    if (memberships.length === 0) return {};
    let picked = await pickHookMembership({
      memberships,
      activeId,
      surface,
      hookEmailHash,
      home,
      now,
      allowFallback: false,
    });
    if (!picked.membership && picked.reason === 'ambiguous') {
      // Retry with a fresh OS credential lookup before concluding active account is unknown.
      picked = await pickHookMembership({
        memberships,
        activeId,
        surface,
        hookEmailHash,
        home,
        now,
        allowFallback: false,
        freshSystemCredential: true,
      });
    }
    if (!picked.membership) {
      // Confirmed personal/unrelated account -> pass through immediately.
      if (picked.reason !== 'ambiguous') return {};
      // Fail-closed parity with single-group mode when active Google account cannot be read at all:
      // enforce any active lock or minimum-version block across joined memberships.
      const snaps = await Promise.all(
        memberships.map(async (mCfg) => {
          if (!mCfg?.url) return null;
          const mDir = resolveMembershipStateDir(home, mCfg);
          const mLastRes = readJsonSafe(join(mDir, 'last-result.json'));
          const mLockSnap = await resolveCurrentLockSnapshot({
            cfg: mCfg,
            lastRes: mLastRes,
            lockStatePath: join(mDir, 'lock-state.json'),
            fetchFn,
            now,
            allowNetwork: true,
          });
          noteHookCheck(mDir, now);
          return { mCfg, mLastRes, mLockSnap };
        }),
      );
      for (const item of snaps) {
        if (!item) continue;
        if (doesLockApplyToModel(item.mLockSnap?.lock, payload.modelName, now, item.mLockSnap)) {
          return blockLockedTurn({ home, cfg: item.mCfg, snapshot: item.mLockSnap, payload, surface, now });
        }
      }
      for (const item of snaps) {
        if (!item) continue;
        const mVer = resolveCurrentVersionState({
          localVersion: HOOK_CLIENT_VERSION,
          lockSnap: item.mLockSnap,
          lastRes: item.mLastRes,
        });
        if (mVer.level === 'blocked' && !isManagerRole({ lockSnap: item.mLockSnap, lastRes: item.mLastRes, cfg: item.mCfg })) {
          return buildLockBlockedResponse(formatVersionBlockedMessage({ versionInfo: mVer, cfg: item.mCfg }));
        }
      }
      return {};
    }
    const cfg = picked.membership;
    if (!cfg?.url) return {};

    const stateDir = resolveMembershipStateDir(home, cfg);
    const lastResPath = join(stateDir, 'last-result.json');
    const reminderPath = join(stateDir, 'last-reminder.json');
    const lockStatePath = join(stateDir, 'lock-state.json');
    const lastRes = readJsonSafe(lastResPath);

    const lockSnap = await resolveCurrentLockSnapshot({ cfg, lastRes, lockStatePath, fetchFn, now, allowNetwork: true });
    noteHookCheck(stateDir, now);
    if (doesLockApplyToModel(lockSnap?.lock, payload.modelName, now, lockSnap)) {
      const personal = await isSurfaceOnPersonalAccount({ cfg, payload, hookEmailHash, home, now });
      if (!personal) {
        return blockLockedTurn({ home, cfg, snapshot: lockSnap, payload, surface, now });
      }
      return {};
    }

    const verInfo = resolveCurrentVersionState({ localVersion: HOOK_CLIENT_VERSION, lockSnap, lastRes });
    if (verInfo.level === 'blocked' && !isManagerRole({ lockSnap, lastRes, cfg })) {
      const personal = await isSurfaceOnPersonalAccount({ cfg, payload, hookEmailHash, home, now });
      if (!personal) {
        return buildLockBlockedResponse(formatVersionBlockedMessage({ versionInfo: verInfo, cfg }));
      }
      return {};
    }

    if (!lastRes) return {};

    const effectiveLastResForReminder = {
      ...lastRes,
      serverVersion: verInfo.serverVersion || lastRes.serverVersion,
      minClientVersion: verInfo.minClientVersion,
      blockedByMinVersion: verInfo.level === 'blocked',
    };
    const tryVersionReminder = () => {
      const verNotice = checkPreInvocationVersionReminder({
        localVersion: HOOK_CLIENT_VERSION,
        lastRes: effectiveLastResForReminder,
        home,
        stateDir,
        now,
      });
      return verNotice ? buildGentleReminderResponse(verNotice) : {};
    };

    let member = lastRes?.member;
    const isQuotaOver = member?.quotaStatus === 'over';
    const isLegacyCapOver = !member?.quotaStatus && member?.capStatus === 'over';
    if (!member || (!isQuotaOver && !isLegacyCapOver)) {
      return tryVersionReminder();
    }
    const prevRem = readJsonSafe(reminderPath);
    if (prevRem && now - Number(prevRem.sentAt || 0) < OVER_CAP_REMINDER_COOLDOWN_MS) {
      return tryVersionReminder();
    }
    if (member.quotaMode === 'subscription') {
      // Another device can put the family back into reconciliation since our last sync.
      try {
        const fresh = await fetchBoardSummary({ ...cfg, period: 'today', fetchFn, timeoutMs: 1500 });
        const current = fresh.members?.find((m) => m.id === member.id);
        if (fresh.summary?.quotaMode !== 'subscription' || current?.quotaStatus !== 'over') {
          return tryVersionReminder();
        }
        member = { ...member, ...current };
      } catch {
        return tryVersionReminder();
      }
    }
    writeJsonAtomic(reminderPath, { sentAt: now }, 0o600);
    const link = boardLinkFromConfig(cfg);
    if (isQuotaOver) {
      const subLabels = quotaPoolLabels(member.limitingQuotaPool);
      const subPoolName = member.limitingQuotaPool === 'thirdParty' ? ' Claude ' : member.limitingQuotaPool === 'gemini' ? ' Gemini ' : '';
      const detail =
        member.quotaPct === 0
          ? `你当前${member.quotaMode === 'subscription' ? subLabels.share : '分配份额'}为 0%（未分配 Antigravity 额度），但已消耗 ${member.quotaMode === 'subscription' ? `周池 ${numSafe(member.poolUsedPct)}%` : `占比 ${numSafe(member.sharePct)}%`}`
          : member.quotaMode === 'subscription'
            ? `本轮${subPoolName}周额度已用个人限额 ${numSafe(member.quotaUsedPct)}%（占${subLabels.pool} ${numSafe(member.poolUsedPct)}% / ${subLabels.share} ${numSafe(member.quotaPct)}%）`
            : member.quotaMode === 'pool'
              ? `个人池份额已用 ${numSafe(member.quotaUsedPct)}%（分配份额 ${numSafe(member.quotaPct)}%）`
              : `今日组内占比 ${numSafe(member.sharePct)}%（分配份额 ${numSafe(member.quotaPct)}%）`;
      return buildGentleReminderResponse(
        `agy-family 提醒：你的家庭组配额已超出约定比例（${detail}），建议错峰或节流以照顾家庭组共享额度。输入 /family 查看详情${link ? ` · ${link}` : ''}。`,
      );
    }
    const reasonMap = { daily: '今日', weekly: '近 7 天', cycle: '本周期' };
    const scope = reasonMap[member.capReason] || '当前窗口';
    const used =
      member.capReason === 'weekly'
        ? member.weeklyUsedUsd
        : member.capReason === 'cycle'
          ? member.cycleUsedUsd
          : member.dailyUsedUsd;
    const cap =
      member.capReason === 'weekly'
        ? member.weeklyCapUsd
        : member.capReason === 'cycle'
          ? member.cycleCapUsd
          : member.dailyCapUsd;
    const pct =
      member.capReason === 'weekly'
        ? member.weeklyPct
        : member.capReason === 'cycle'
          ? member.cyclePct
          : member.dailyPct;
    return buildGentleReminderResponse(
      `agy-family 提醒：你已达到${scope}约定上限（${fmtUsd(used)} / ${fmtUsd(cap)}，${numSafe(pct)}%），建议错峰或节流以照顾家庭组共享额度。输入 /family 查看详情${link ? ` · ${link}` : ''}。`,
    );
  }

  if (cmd.kind === 'help') {
    return buildZeroTokenResponse(
      [
        '/family 指令速查',
        '',
        '- /family 或 /family 7d / /family cycle / /family 30d — 查看当前匹配家庭组用量排行与主号订阅余量',
        '- /family ls — 一览本机管理与加入的所有家庭组（网址、主号、成员与当前账号匹配状态）',
        '- /family open [组名或序号] — 生成一次性免密登录链接打开网页看板（无需密码）',
        '- /family sync 或 /family sync --full — 立即增量/全量同步本机所有已加入家庭组用量',
        '- /family update — 一键升级本机 agy-family 客户端并自动刷新钩子与技能',
        '- /family audit [组名或序号] — 查看最近一次上报的脱敏 JSON（隐私审计）',
        '- /family join [--force] agyfam://join?d=... — 加入家庭组（不同绑定邮箱自动并存，冲突需 --force）',
        '- /family leave [组名或序号|--all] — 退出指定或全部家庭组并删除本地凭证',
      ].join('\n'),
    );
  }

  if (cmd.kind === 'update') {
    const runner =
      typeof updateRunner === 'function'
        ? updateRunner
        : () => runHookSelfUpdate({ home, cliPath, executable, spawnFn, waitMs: updateWaitMs, platform, now });
    try {
      const outcome = await runner();
      return buildZeroTokenResponse(formatHookUpdateResult(outcome));
    } catch (err) {
      return buildZeroTokenResponse(
        `❌ agy-family 升级失败：${sanitizePlainInline(err?.message || err, 180)}\n请在终端手动执行：agy-family update`,
      );
    }
  }

  if (cmd.kind === 'doctor') {
    const report = await runFamilyDoctor({
      home,
      fetchFn,
      inspectIntegration: inspectAntigravityIntegration,
      now,
    });
    return buildZeroTokenResponse(formatDoctorReport(report));
  }

  if (cmd.kind === 'ls') {
    const reg = readHostsRegistry({ home });
    const localAcct = readLocalActiveEmailHint({ home });
    const activeHash = hookEmailHash || localAcct?.emailHash || '';
    const allMasters = listMasterConfigs({ home });
    const tapSt = inspectStatusLineTap({ home });

    const lines = ['agy-family 家庭组与账号总览', ''];
    lines.push(
      `本机当前 Antigravity 账号：${localAcct ? `${localAcct.maskedEmail} (${localAcct.source})` : '未检测到本地登录'}`,
    );
    lines.push('');

    lines.push(`🏠 我管理的家庭组（${reg.hosts.length}）`);
    if (reg.hosts.length === 0) {
      lines.push('- 暂无（终端运行 agy-family deploy --self 可一键免费部署家庭组看板）');
    } else {
      reg.hosts.forEach((h, idx) => {
        const activeBadge = h.id === reg.active ? ' [当前默认]' : '';
        const resolved = resolveMasterConfigForBoard({ home, url: h.url, hosts: reg.hosts });
        const masterNote = resolved.binding
          ? ` · 主号 ${formatMasterBindingLabel(resolved.binding, allMasters)}`
          : resolved.status === 'ambiguous-legacy'
            ? ' · 主号待确认（旧版）'
            : '';
        lines.push(
          `- [${idx + 1}] ${sanitizePlainInline(h.id, 40)}（${sanitizePlainInline(h.boardTitle || 'Antigravity 家庭组', 60)}）${activeBadge}${masterNote} — ${h.url || '(未知)'}`,
        );
      });
    }
    lines.push('');

    lines.push(`👥 我加入的家庭组（${memberships.length}）`);
    if (memberships.length === 0) {
      lines.push('- 暂未加入（执行 /family join agyfam://join?d=... 加入家庭组）');
    } else {
      memberships.forEach((mEntry, idx) => {
        const joinedUrl = String(mEntry.url).replace(/\/+$/, '');
        const sameIdx = reg.hosts.findIndex((h) => sameBoardUrl(h.url, joinedUrl));
        const sameNote = sameIdx >= 0 ? ` (同我管理的家庭组 [${sameIdx + 1}] ${sanitizePlainInline(reg.hosts[sameIdx].id, 40)})` : '';
        let acctNote = '';
        if (mEntry.expectedEmailHash) {
          if (activeHash) {
            acctNote =
              activeHash === mEntry.expectedEmailHash
                ? ' · ✓ 当前账号匹配'
                : ' · ⏸ 非当前账号（免计）';
          } else {
            acctNote = ' · 已绑定 SHA-256 邮箱';
          }
        }
        const prefix = memberships.length > 1 ? `[${idx + 1}] ` : '';
        lines.push(
          `- ${prefix}${sanitizePlainInline(mEntry.boardTitle || joinedUrl, 80)}${sameNote} — ${joinedUrl}`,
        );
        lines.push(`  成员：${sanitizePlainInline(mEntry.memberName || '(已绑定)', 40)}${acctNote}`);
        const syncErr = resolveActiveSyncError(home, resolveMembershipStateDir(home, mEntry));
        if (syncErr) {
          lines.push(`  ⚠ 最近后台同步失败：${sanitizePlainInline(syncErr.message, 120)}`);
        }
      });
    }
    lines.push('');

    const ambMasterCount = allMasters.filter((m) => isMasterBindingAmbiguous(m, reg.hosts.length)).length;
    const activeMasterCount = allMasters.length - ambMasterCount;
    const masterSummary =
      activeMasterCount > 0 || ambMasterCount > 0
        ? `${allMasters.length} 组绑定${ambMasterCount > 0 ? `（含 ${ambMasterCount} 条旧版待确认）` : ''}（${tapSt.installed ? (tapSt.chained ? '已激活 · 链式共存' : '已激活 · 独立') : '未安装 statusLine'}）`
        : '未绑定';
    lines.push(`主号余量采集：${masterSummary}`);
    lines.push('', '终端完整实时详情：agy-family ls · 切换默认家庭组：agy-family host use <组名或序号>');
    return buildZeroTokenResponse(lines.join('\n'));
  }

  if (cmd.kind === 'join') {
    try {
      const nextCfg = await joinFamilyBoard(cmd.invite, { home, now, fetchFn, forceReplace: Boolean(cmd.force) });
      installHostedPlugins({ home, executable, cliPath, platform, discover: true });
      const syncOut = syncRunner
        ? await syncRunner({ cfg: nextCfg, fullSync: true, home })
        : await runHeadlessSync({ cfg: nextCfg, fullSync: true, home, fetchFn });
      const multiNote =
        nextCfg.totalMemberships > 1
          ? `\n本机当前共加入 ${nextCfg.totalMemberships} 个家庭组（按当前登录 Google 邮箱自动分账与管控，输入 /family ls 查看）。`
          : '';
      return buildZeroTokenResponse(
        `✅ 已加入家庭组 ${sanitizePlainInline(nextCfg.boardTitle || nextCfg.url, 80)}（成员：${sanitizePlainInline(nextCfg.memberName || '已绑定', 40)}），并完成首次同步（${syncOut?.acceptedBuckets ?? 0} 个小时桶）。${multiNote}\n\n输入 /family 查看家庭组实时看板。`,
      );
    } catch (err) {
      return buildZeroTokenResponse(`❌ 加入失败：${sanitizePlainInline(err?.message || err, 320)}`);
    }
  }

  if (cmd.kind === 'leave') {
    const res = removeClientMembership(home, cmd.group || '', { all: Boolean(cmd.all) });
    if (res.ambiguous) {
      const listLines = res.remaining.map(
        (m, idx) => `- [${idx + 1}] ${sanitizePlainInline(m.boardTitle || m.url, 60)}（${sanitizePlainInline(m.memberName || m.id, 30)}）`,
      );
      return buildZeroTokenResponse(
        [
          `本机当前加入了 ${res.remaining.length} 个家庭组，请指定要退出的组名/序号，或使用 /family leave --all 全部退出：`,
          '',
          ...listLines,
          '',
          '示例：/family leave 2  或  /family leave --all',
        ].join('\n'),
      );
    }
    if (res.notFound) {
      return buildZeroTokenResponse(
        `❌ 未找到已加入的家庭组 ${sanitizePlainInline(cmd.group, 40)}。输入 /family ls 查看所有已加入的家庭组。`,
      );
    }
    if (res.remaining.length === 0) {
      removeHostedPlugins({ home });
      return buildZeroTokenResponse('✅ 已退出家庭组并清除本地邀请 Token（~/.config/agy-family/client.json）。');
    }
    const leftName = sanitizePlainInline(res.removed[0]?.boardTitle || res.removed[0]?.url || '', 60);
    return buildZeroTokenResponse(
      `✅ 已退出家庭组 ${leftName}（本机仍保留其余 ${res.remaining.length} 个家庭组，输入 /family ls 查看）。`,
    );
  }

  if (cmd.kind === 'audit') {
    const picked = await pickHookMembership({
      memberships,
      activeId,
      selector: cmd.group || '',
      surface,
      hookEmailHash,
      home,
      now,
      allowFallback: !cmd.group,
    });
    if (cmd.group && !picked.membership) {
      return buildZeroTokenResponse(
        `❌ 未找到已加入的家庭组 ${sanitizePlainInline(cmd.group, 40)}。输入 /family ls 查看所有已加入的家庭组。`,
      );
    }
    const auditDir = resolveMembershipStateDir(home, picked.membership);
    const last = readJsonSafe(join(auditDir, 'last-payload.json'));
    if (!last) {
      return buildZeroTokenResponse('尚未同步过数据。先执行 /family sync 后即可查看最近一次上报的脱敏 JSON。');
    }
    const preview = JSON.stringify(last, null, 2);
    const trimmed = preview.length > 3500 ? `${preview.slice(0, 3500)}\n... (已截断，完整内容请运行 agy-family audit)` : preview;
    const titleSuffix = picked.membership && memberships.length > 1
      ? ` — ${sanitizePlainInline(picked.membership.boardTitle || picked.membership.url, 60)}`
      : '';
    return buildZeroTokenResponse(
      `最近一次上报原始 JSON（隐私审计${titleSuffix}）：\n\n${trimmed}`,
    );
  }

  const hostCfg = resolveHostEntry('', { home });

  if (cmd.kind === 'open') {
    let targetHost = null;
    let targetJoined = null;
    if (cmd.group) {
      if (!cmd.joined) {
        targetHost = resolveHostEntry(cmd.group, { home });
      }
      if (!targetHost) {
        targetJoined = findMembershipBySelector(memberships, cmd.group);
      }
      if (!targetHost && !targetJoined) {
        return buildZeroTokenResponse(
          `❌ 未找到名为 ${sanitizePlainInline(cmd.group, 40)} 的家庭组。输入 /family ls 查看所有已记录的家庭组。`,
        );
      }
    } else if (!cmd.joined) {
      targetHost = hostCfg;
    }

    if (!targetJoined) {
      const pickedOpen = await pickHookMembership({
        memberships,
        activeId,
        surface,
        hookEmailHash,
        home,
        now,
        allowFallback: true,
      });
      targetJoined = pickedOpen.membership;
    }

    const openUrl = (cmd.joined ? targetJoined?.url : targetHost?.url || targetJoined?.url) || '';
    const saved = savedBoardCredentials(openUrl, { clients: memberships, client: targetJoined, host: targetHost, home });
    const openAdminKey = cmd.joined ? '' : saved.adminKey;
    const openToken = saved.token;

    if (!openUrl || (!openToken && !openAdminKey)) {
      return buildZeroTokenResponse(
        '尚未加入家庭组。请粘贴家庭组管理员发来的邀请码执行：\n\n/family join agyfam://join?d=...',
      );
    }
    try {
      const ticketRes = await requestWebLoginTicket({
        url: openUrl,
        token: openToken,
        adminKey: openAdminKey,
        readonly: Boolean(cmd.joined),
        ttlSec: 120,
        fetchFn,
      });
      let opened = false;
      if (!cmd.linkOnly && typeof openBrowser === 'function') {
        try {
          opened = Boolean(openBrowser(ticketRes.enterUrl));
        } catch {
          opened = false;
        }
      }
      const roleNote = ticketRes.scope === 'admin' ? '管理员免密会话' : '成员免密会话';
      if (opened) {
        return buildZeroTokenResponse(
          `✅ 已在默认浏览器打开家庭组看板（${roleNote}）：${openUrl}\n\n若浏览器未自动弹出，可复制下方一次性登录链接（${ticketRes.expiresInSec}s 单次有效，已被浏览器打开则自动失效）：\n${ticketRes.enterUrl}`,
        );
      }
      return buildZeroTokenResponse(
        `一次性免密登录链接（${roleNote} · ${ticketRes.expiresInSec}s 单次有效）：\n\n${ticketRes.enterUrl}\n\n也可在终端直接运行 agy-family open${cmd.group ? ` ${sanitizePlainInline(cmd.group, 40)}` : ''} 自动拉起浏览器。`,
      );
    } catch (err) {
      return buildZeroTokenResponse(`❌ 无法签发一次性登录票据：${sanitizePlainInline(err?.message || err, 200)}`);
    }
  }

  if (cmd.kind === 'sync') {
    const syncable = memberships.filter((m) => m.url && m.token);
    if (syncable.length === 0) {
      return buildZeroTokenResponse(
        '尚未加入家庭组。请粘贴家庭组管理员发来的邀请码执行：\n\n/family join agyfam://join?d=...',
      );
    }
    installHostedPlugins({ home, executable, cliPath, platform, discover: true });
    if (syncable.length === 1) {
      const cfg = syncable[0];
      try {
        const res = syncRunner
          ? await syncRunner({ cfg, fullSync: cmd.fullSync, home })
          : await runHeadlessSync({ cfg, fullSync: cmd.fullSync, home, fetchFn });
        return buildZeroTokenResponse(formatSingleSyncOutcome({ res, cfg, fullSync: cmd.fullSync, now }));
      } catch (err) {
        if (isVersionBlockedError(err)) {
          return buildZeroTokenResponse(manualRecoveryGuide(err.minClientVersion));
        }
        return buildZeroTokenResponse(`❌ 同步失败：${sanitizePlainInline(err?.message || err, 200)}`);
      }
    }
    const multiLines = [`多家庭组同步结果（共 ${syncable.length} 组）：`, ''];
    const outcomes = await Promise.all(
      syncable.map(async (cfg, i) => {
        const title = sanitizePlainInline(cfg.boardTitle || cfg.url, 50);
        try {
          const res = syncRunner
            ? await syncRunner({ cfg, fullSync: cmd.fullSync, home })
            : await runHeadlessSync({ cfg, fullSync: cmd.fullSync, home, fetchFn });
          return `[${i + 1}] ${title}\n${formatSingleSyncOutcome({ res, cfg, fullSync: cmd.fullSync, now })}`;
        } catch (err) {
          const msg = isVersionBlockedError(err)
            ? manualRecoveryGuide(err.minClientVersion)
            : `❌ 同步失败：${sanitizePlainInline(err?.message || err, 200)}`;
          return `[${i + 1}] ${title}\n${msg}`;
        }
      }),
    );
    multiLines.push(...outcomes.flatMap((entry) => [entry, '']));
    return buildZeroTokenResponse(multiLines.join('\n').trim());
  }

  // Default: /family [today|7d|cycle|30d] or /family status [period] [group]
  const pickedStatus = await pickHookMembership({
    memberships,
    activeId,
    selector: cmd.group || '',
    surface,
    hookEmailHash,
    home,
    now,
    allowFallback: !cmd.group,
  });
  let cfg = pickedStatus.membership;
  let targetHostForStatus = hostCfg;
  if (cmd.group && !cfg) {
    targetHostForStatus = resolveHostEntry(cmd.group, { home });
    if (!targetHostForStatus) {
      return buildZeroTokenResponse(
        `❌ 未找到名为 ${sanitizePlainInline(cmd.group, 40)} 的家庭组。输入 /family ls 查看所有已记录的家庭组。`,
      );
    }
  }

  const effectiveUrl = cfg?.url || targetHostForStatus?.url || '';
  const { adminKey: effectiveAdminKey } = savedBoardCredentials(effectiveUrl, {
    clients: memberships,
    client: cfg,
    host: targetHostForStatus,
    home,
  });

  if (!cfg?.url || !cfg?.token) {
    if (effectiveUrl && effectiveAdminKey && cmd.kind === 'status') {
      try {
        const board = await fetchBoardSummary({
          url: effectiveUrl,
          period: cmd.period,
          adminKey: effectiveAdminKey,
          fetchFn,
        });
        return buildZeroTokenResponse(formatStatusText(board, { url: effectiveUrl }));
      } catch (err) {
        return buildZeroTokenResponse(`❌ 无法拉取家庭组看板（${effectiveUrl}）：${sanitizePlainInline(err?.message || err, 200)}`);
      }
    }
    return buildZeroTokenResponse(
      '尚未加入家庭组。请粘贴家庭组管理员发来的邀请码执行：\n\n/family join agyfam://join?d=...',
    );
  }

  try {
    const board = await fetchBoardSummary({
      url: cfg.url,
      period: cmd.period,
      viewKey: cfg.viewKey || '',
      token: cfg.token || '',
      adminKey: effectiveAdminKey,
      fetchFn,
    });
    const stateDir = resolveMembershipStateDir(home, cfg);
    const lastRes = readJsonSafe(join(stateDir, 'last-result.json'));
    let text = formatStatusText(board, { ...cfg, _lastRes: lastRes });
    const activeErr = resolveActiveSyncError(home, stateDir);
    if (activeErr) {
      text += `\n⚠ 最近后台自动同步失败：${sanitizePlainInline(activeErr.message, 140)}（输入 /family sync 立即重试）`;
    }
    if (memberships.length > 1) {
      const idx = memberships.findIndex((m) => m.id === cfg.id);
      const matchTag =
        pickedStatus.reason === 'selector'
          ? '（手动指定）'
          : pickedStatus.fallback
            ? '（未匹配当前账号，显示默认组）'
            : '（当前账号匹配）';
      text += `\n本机共加入 ${memberships.length} 个家庭组，当前显示 [${idx >= 0 ? idx + 1 : 1}/${memberships.length}]${matchTag} · 输入 /family ls 查看全部`;
    }
    return buildZeroTokenResponse(text);
  } catch (err) {
    return buildZeroTokenResponse(`❌ 无法拉取家庭组看板（${cfg.url}）：${sanitizePlainInline(err?.message || err, 200)}`);
  }
}

export function runHeadlessSync(options) {
  const home = options.home || homedir();
  const stateDir = resolveMembershipStateDir(home, options.cfg);
  return withClientSyncLock(home, () => uploadHeadless(options), { stateDir });
}

async function uploadHeadless({ cfg, fullSync = false, home = homedir(), fetchFn = globalThis.fetch, lookbackDays = 31 } = {}) {
  const stateDir = resolveMembershipStateDir(home, cfg);
  const scanCachePath = join(stateDir, 'scan-cache.json');
  const syncedHashesPath = join(stateDir, 'synced-hashes.json');
  const accountLedgerPath = join(stateDir, 'account-ledger.json');
  const lastResPath = join(stateDir, 'last-result.json');

  const deviceId = getOrCreateSharedDeviceId({ home, fallbackId: cfg.deviceId });
  await maybeRefreshSyncBinding(cfg, home, deviceId, fetchFn);
  const cache = readJsonSafe(scanCachePath);
  const prevHashes = readJsonSafe(syncedHashesPath);
  const prevLedger = readJsonSafe(accountLedgerPath);
  const prevResult = readJsonSafe(lastResPath);

  const { payload, scan, nextSyncedHashes, attributedHashes, nextAccountLedger } = await buildSyncPayload({
    deviceId,
    clientKind: 'cli',
    clientVersion: HOOK_CLIENT_VERSION,
    home,
    fileCache: cache,
    syncedHashes: prevHashes,
    expectedEmailHash: cfg.expectedEmailHash || '',
    accountLedger: prevLedger,
    trustHostedSources: Boolean(cfg.trustHostedSources),
    trustVerifiedOrca: cfg.trustVerifiedOrca === true,
    fullSync,
    resendNativeForks: !fullSync && prevResult?.resendNativeForks === true,
    lookbackDays,
    usageSince: cfg.usageSince ?? null,
    stateDir,
    refreshPersonalQuota: false,
    freshSystemCredential: true,
  });
  payload.diagnostics = syncDiagnostics(stateDir, cfg, 'slash', payload.syncedAt);
  if (!scan.supported) {
    throw new Error('Local SQLite reader unavailable (requires Node.js >= 22.13).');
  }
  assertCurrentClient(cfg, home);
  if (scan.readFailed) throw new Error('对话数据库未完整读取，等待重试。');
  if (scan.cacheDirty !== false || !existsSync(scanCachePath)) {
    writeJsonAtomic(scanCachePath, scan.nextCache, { mode: 0o600, pretty: false });
  }
  if (nextAccountLedger) {
    writeJsonAtomic(accountLedgerPath, nextAccountLedger, 0o600);
  }

  let res;
  try {
    res = await pushClientSync({ cfg, payload, nextSyncedHashes, attributedHashes, scan, home, fetchFn, assertCurrent: () => assertCurrentClient(cfg, home) });
  } catch (err) {
    if (isVersionBlockedError(err)) {
      recordVersionBlockResult({ home, stateDir, err });
    }
    recordLastSyncError({ home, stateDir, error: err?.message || String(err), code: err?.code || '' });
    throw err;
  }
  assertCurrentClient(cfg, home);
  clearLastSyncError({ home, stateDir });
  const localSavedAt = Date.now();
  writeJsonAtomic(lastResPath, { ...res, localSavedAt, skippedHostedSources: scan.skippedHostedSources }, 0o600);
  writeLockStateFromSyncResult(res, { cfg, home, now: localSavedAt });
  rememberServerSyncInterval({ home, stateDir, intervalSeconds: res?.syncIntervalSeconds });
  if (res.usageSyncComplete) noteAutoSyncCompleted({ home, stateDir });

  if (res?.member) {
    const prevExpected = normalizeSha256Hex(cfg.expectedEmailHash || '');
    const serverExpected = normalizeSha256Hex(res.member.expectedEmailHash || '');
    // Refuse silent downgrade from an already-bound family account to unbound (`""`).
    // Unbinding requires an explicit `agy-family join` with a new invite.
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
        rmSync(accountLedgerPath, { force: true });
        rmSync(syncedHashesPath, { force: true });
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
  return res;
}

export function handleStop({ home = homedir(), executable = process.execPath, cliPath, spawnFn = spawn } = {}) {
  try {
    const { memberships } = readClientMemberships(home);
    if (!cliPath || !inspectAntigravityIntegration({ home }).hookEnabled) return {};

    const joined = memberships.filter((m) => m?.url && m?.token);
    for (const m of joined) {
      wakePendingSync({
        home,
        cfg: m,
        stateDir: resolveMembershipStateDir(home, m),
        membershipId: m.id,
        cliPath,
        executable,
        spawnFn,
        enqueue: true,
      });
    }

    // Wake each explicitly bound hosted board not already covered by a joined membership
    // (drain-pending syncs the matching hosted board's master quota in one shared request pass).
    const reg = readHostsRegistry({ home });
    const hasJoined = joined.length > 0;
    const dueUrls = [];
    for (const host of reg.hosts) {
      if (!host?.url || !host.adminKey) continue;
      if (joined.some((m) => sameBoardUrl(m.url, host.url))) continue;
      const resolved = resolveMasterConfigForBoard({ home, url: host.url, hosts: reg.hosts });
      if (!resolved.binding || !normalizeSha256Hex(resolved.binding.emailHash)) continue;
      const slotDir = reg.hosts.length === 1 && !hasJoined ? '' : resolveHostStateDir(home, host);
      if (!claimAutoSyncSlot({ home, stateDir: slotDir }).claimed) continue;
      let pinnedUrl = host.url;
      try {
        pinnedUrl = normalizeBaseUrl(host.url);
      } catch {
        continue;
      }
      if (!dueUrls.some((u) => sameBoardUrl(u, pinnedUrl))) dueUrls.push(pinnedUrl);
    }
    if (dueUrls.length > 0) {
      // Batch all due master-only boards into one sequential detached process to avoid
      // spawning concurrent probes/ConPTY instances and duplicating startup pending recovery.
      const nextEnv = withNodeEnvProxy(process.env);
      const child = spawnFn(
        executable,
        [cliPath, 'master', 'sync', ...dueUrls.flatMap((u) => ['--url', u]), '--quiet', '--after-turn'],
        {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
          ...(nextEnv !== process.env ? { env: nextEnv } : {}),
        },
      );
      child.on?.('error', () => {});
      child.unref();
    }
  } catch {
    // Always fail open so Stop hooks never disrupt the user's conversation.
  }
  return {};
}

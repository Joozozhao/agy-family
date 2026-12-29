// Client version-lag detection, strict semver validation, and cooldown-throttled upgrade reminders.
// Compares local CLI version against the family board's reported serverVersion / minClientVersion
// with zero extra network calls and strict `X.Y.Z` allowlisting to prevent remote prompt injection.

import { homedir } from 'node:os';
import { join } from 'node:path';
import { compareSemver, manualRecoveryGuide, normalizeSemver } from '../../core/src/version-recovery.mjs';
import { clientConfigDir, readJsonSafe, writeJsonAtomic } from './client-state.mjs';

export { compareSemver, normalizeSemver };

export const OUTDATED_REMINDER_COOLDOWN_MS = 24 * 60 * 60 * 1000;
export const BLOCKED_REMINDER_COOLDOWN_MS = 2 * 60 * 60 * 1000;

export function assessClientVersion({
  localVersion = '',
  serverVersion = '',
  minClientVersion = '',
  blockedByMinVersion = false,
} = {}) {
  const local = normalizeSemver(localVersion);
  const srv = normalizeSemver(serverVersion);
  const minVer = normalizeSemver(minClientVersion);

  if (!local) {
    return { level: 'ok', local: '', target: '', serverVersion: srv, minClientVersion: minVer };
  }

  const belowMin = Boolean(minVer && compareSemver(local, minVer) < 0);
  const belowServer = Boolean(srv && compareSemver(local, srv) < 0);

  if (belowMin || (blockedByMinVersion && !minVer)) {
    return {
      level: 'blocked',
      local,
      target: minVer,
      serverVersion: srv,
      minClientVersion: minVer,
    };
  }

  if (belowServer) {
    return {
      level: 'outdated',
      local,
      target: srv,
      serverVersion: srv,
      minClientVersion: minVer,
    };
  }

  return { level: 'ok', local, target: '', serverVersion: srv, minClientVersion: minVer };
}

export function isVersionBlockedError(err) {
  return Boolean(err && (err.status === 426 || err.code === 'CLIENT_VERSION_TOO_OLD'));
}

export function recordVersionBlockResult({ home = homedir(), stateDir = '', err, now = Date.now() } = {}) {
  if (!isVersionBlockedError(err)) return false;
  const lastResPath = join(stateDir || clientConfigDir(home), 'last-result.json');
  const prev = readJsonSafe(lastResPath) || {};
  const minVer = normalizeSemver(err.minClientVersion);
  const srvVer = normalizeSemver(err.serverVersion || prev.serverVersion || '');
  writeJsonAtomic(
    lastResPath,
    {
      ...prev,
      blockedByMinVersion: true,
      minClientVersion: minVer,
      ...(srvVer ? { serverVersion: srvVer } : {}),
      versionBlockedAt: now,
    },
    0o600,
  );
  return true;
}

export function checkPreInvocationVersionReminder({
  localVersion,
  lastRes = null,
  home = homedir(),
  stateDir = '',
  now = Date.now(),
} = {}) {
  if (!lastRes || typeof lastRes !== 'object') return null;
  const info = assessClientVersion({
    localVersion,
    serverVersion: lastRes.serverVersion,
    minClientVersion: lastRes.minClientVersion,
    blockedByMinVersion: Boolean(lastRes.blockedByMinVersion),
  });
  if (info.level === 'ok') return null;

  const reminderPath = join(stateDir || clientConfigDir(home), 'last-version-reminder.json');
  const prev = readJsonSafe(reminderPath);
  const cooldownMs = info.level === 'blocked' ? BLOCKED_REMINDER_COOLDOWN_MS : OUTDATED_REMINDER_COOLDOWN_MS;
  const sameLevel = prev && prev.level === info.level;
  const sameTarget = prev && prev.target === info.target;
  const escalated = prev && prev.level === 'outdated' && info.level === 'blocked';
  if (!escalated && sameLevel && sameTarget && now - Number(prev.sentAt || 0) < cooldownMs) {
    return null;
  }

  writeJsonAtomic(reminderPath, { sentAt: now, level: info.level, target: info.target }, 0o600);

  if (info.level === 'blocked') {
    if (!info.target) return manualRecoveryGuide('');
    return `agy-family 同步已暂停：家庭组管理员要求客户端不低于 v${info.target}（当前 v${info.local}），请输入 /family update 或运行 agy-family update 升级以恢复同步。`;
  }
  return `agy-family 提醒：当前客户端 v${info.local} 落后于家庭组看板 v${info.target}，输入 /family update 或运行 agy-family update 即可一键升级。`;
}

export function formatInlineVersionNotice({
  localVersion,
  serverVersion = '',
  minClientVersion = '',
  blockedByMinVersion = false,
} = {}) {
  const info = assessClientVersion({ localVersion, serverVersion, minClientVersion, blockedByMinVersion });
  if (info.level === 'blocked' && !info.target) return manualRecoveryGuide('');
  if (info.level === 'blocked' && info.target) {
    return `⛔ 同步已暂停：管理员要求客户端 >= v${info.target}（当前 v${info.local}），请输入 /family update 或运行 agy-family update 升级。`;
  }
  if (info.level === 'outdated' && info.target) {
    return `⬆️ 客户端可升级：v${info.local} → 看板 v${info.target}（输入 /family update 或终端运行 agy-family update）`;
  }
  return '';
}

export function formatCliVersionNotice({
  localVersion,
  serverVersion = '',
  minClientVersion = '',
  blockedByMinVersion = false,
} = {}) {
  const info = assessClientVersion({ localVersion, serverVersion, minClientVersion, blockedByMinVersion });
  if (info.level === 'blocked' && !info.target) return manualRecoveryGuide('');
  if (info.level === 'blocked' && info.target) {
    return `⚠ Client v${info.local} is below the family minimum v${info.target} (sync paused). Run: agy-family update`;
  }
  if (info.level === 'outdated' && info.target) {
    return `ℹ Client update available: v${info.local} -> board v${info.target}. Run: agy-family update`;
  }
  return '';
}

// Comprehensive local & remote health diagnostic for `agy-family doctor` and `/family doctor`.
// Inspects Node/SQLite runtime, hooks & statusLine chain, conversation DB roots, SHA-256 account
// attribution alignment, background sync queue / last sync errors, and board reachability.

import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  AGY_FAMILY_VERSION,
  agyCliSettingsPath,
  defaultConversationRoots,
  detectLocalActiveAccountHash,
  formatMasterBindingLabel,
  inspectStatusLineTap,
  isManagedStatusLineCommand,
  isMasterBindingAmbiguous,
  listMasterConfigs,
  normalizeBaseUrl,
  normalizeSha256Hex,
  pendingLegacyIdeSteps,
  readJsonSafe,
  readLocalActiveEmailHint,
  statusLineChainPath,
} from '../../core/src/index.mjs';
import { loadSqliteSync } from '../../core/src/quiet-sqlite-warning.mjs';
import { readClientMemberships, resolveMembershipStateDir, syncDiagnostics } from './client-state.mjs';
import { signalTime } from '../../core/src/device-activity.mjs';
import { readHostsRegistry } from './host.mjs';
import { inspectPendingSyncQueue, readLastSyncError } from './pending-sync.mjs';
import { manageHostedPlugins } from './hosted-plugin.mjs';

export function resolveActiveSyncError(home, stateDir) {
  const err = readLastSyncError({ home, stateDir });
  if (!err || !err.message) return null;
  const lastRes = readJsonSafe(join(stateDir, 'last-result.json'));
  const savedAt = Number(lastRes?.localSavedAt || lastRes?.syncedAt || 0);
  if (savedAt > 0 && err.at > 0 && savedAt >= err.at) return null;
  return err;
}

export async function runFamilyDoctor({
  home = homedir(),
  offline = false,
  fetchFn = globalThis.fetch,
  inspectIntegration = null,
  now = Date.now(),
} = {}) {
  const checks = [];
  const warnings = [];
  const errors = [];

  // 1. Node & SQLite runtime
  let sqliteAvailable = false;
  let sqliteError = '';
  try {
    const mod = loadSqliteSync();
    sqliteAvailable = typeof mod?.DatabaseSync === 'function';
  } catch (err) {
    sqliteError = String(err?.message || err);
  }
  checks.push({
    id: 'runtime',
    ok: sqliteAvailable,
    summary: sqliteAvailable
      ? `Node.js ${process.version} (${process.platform}/${process.arch}) · node:sqlite OK`
      : `Node.js ${process.version} · node:sqlite 不可用 (${sqliteError || 'requires Node.js >= 22.13'})`,
  });
  if (!sqliteAvailable) {
    errors.push('本机 Node.js 缺少内置 node:sqlite（请升级至 Node.js >= 22.13）。');
  }

  // 2. Hooks & statusLine tap
  const hookInfo = typeof inspectIntegration === 'function' ? inspectIntegration({ home }) : null;
  const tapInfo = inspectStatusLineTap({ home });
  const chainInfo = readJsonSafe(statusLineChainPath(home));
  const chainLoop = Boolean(chainInfo?.command && isManagedStatusLineCommand(chainInfo.command));
  const hookEnabled = hookInfo ? Boolean(hookInfo.hookInstalled && hookInfo.hookEnabled) : null;
  const skillInstalled = hookInfo ? Boolean(hookInfo.skillInstalled) : null;

  checks.push({
    id: 'hooks',
    ok: hookEnabled !== false && !chainLoop,
    hookEnabled,
    skillInstalled,
    statusLineInstalled: Boolean(tapInfo.installed),
    statusLineChained: Boolean(tapInfo.chained),
    summary: [
      hookEnabled === null ? 'Hook: 未检查' : `/family 钩子: ${hookEnabled ? '已启用' : '未启用'}`,
      skillInstalled === null ? '' : `Skill: ${skillInstalled ? '已安装' : '未安装'}`,
      `statusLine: ${tapInfo.installed ? (tapInfo.chained ? '已激活（链式共存）' : '已激活') : '未安装'}`,
    ]
      .filter(Boolean)
      .join(' · '),
  });
  if (chainLoop) {
    warnings.push('statusline-chain.json 指向了受管自身命令（已自动防递归，可运行 agy-family hook on 重新修复）。');
  }
  if (tapInfo.installed && !tapInfo.enabled) {
    warnings.push('statusLine 钩子当前处于禁用状态（可能因旧版路径引号错误被自动停用，运行 agy-family hook on 即可修复并重新开启）。');
  } else if (process.platform === 'win32') {
    const rawSlCmd = tapInfo.installed
      ? String(readJsonSafe(agyCliSettingsPath(home))?.statusLine?.command || '')
      : '';
    const rawHooks = hookInfo?.hooksFile ? readJsonSafe(hookInfo.hooksFile)?.['agy-family'] : null;
    const hasQuotedHook =
      rawSlCmd.includes('"') ||
      Boolean(
        rawHooks &&
          [...(rawHooks.PreInvocation || []), ...(rawHooks.Stop || [])].some((h) =>
            String(h?.command || '').includes('"'),
          ),
      );
    if (hasQuotedHook) {
      warnings.push('检测到旧版带双引号的 Windows 钩子命令（与 nvm/含空格路径冲突），请运行 agy-family hook on 升级为零引号 .cmd 启动器。');
    }
  }

  // 3. Conversation SQLite roots
  const roots = defaultConversationRoots(home);
  let totalDbs = 0;
  let activeWals = 0;
  const rootDetails = [];
  for (const r of roots) {
    if (!existsSync(r.dir)) continue;
    try {
      const items = readdirSync(r.dir);
      const dbs = items.filter((n) => n.endsWith('.db')).length;
      const wals = items.filter((n) => n.endsWith('.db-wal')).length;
      if (dbs > 0) {
        totalDbs += dbs;
        activeWals += wals;
        rootDetails.push({ source: r.source, rootId: r.rootId || '', dbCount: dbs, walCount: wals });
      }
    } catch {
      warnings.push(`无法读取对话目录：${r.source} (${r.dir})`);
    }
  }
  checks.push({
    id: 'conversations',
    ok: true,
    totalDbs,
    activeWals,
    roots: rootDetails,
    summary: `本地对话库: ${totalDbs} 个 .db 文件（${activeWals} 个活跃 WAL，覆盖 ${rootDetails.length} 个存储目录）`,
  });

  // 4. Local account & memberships / master bindings
  const acctHint = readLocalActiveEmailHint({ home, now, readSystemCredential: false });
  let detected = null;
  try {
    detected = await detectLocalActiveAccountHash({ home, clientKind: 'cli', now, persistCache: false });
  } catch {}
  const detectedHash = detected?.emailHash || acctHint?.emailHash || '';

  const { memberships } = readClientMemberships(home);
  const hostReg = readHostsRegistry({ home });
  const masters = listMasterConfigs({ home });
  const ambiguousMasters = masters.filter((m) => isMasterBindingAmbiguous(m, hostReg.hosts.length));
  if (ambiguousMasters.length > 0) {
    warnings.push(
      `存在 ${ambiguousMasters.length} 条旧版未定锚主号绑定（已冻结投递），请运行 agy-family master bind --group <组名> 明确归属。`,
    );
  }
  if (memberships.length > 0 && hookEnabled === false) {
    warnings.push('已加入家庭组但本地 /family 自动同步钩子未启用（运行 agy-family hook on 恢复）。');
  }
  for (const [kind, label] of [['t3code', 'T3 Code'], ['acp', '自定义 ACP']]) {
    const status = manageHostedPlugins({ home, kind });
    if (!status.profiles && !status.skipped) continue;
    const missing = status.installed < status.profiles || status.skipped > 0;
    checks.push({
      id: kind, ok: !missing, ...status,
      summary: `${label} 自动同步插件已安装 ${status.installed}/${status.profiles} 个实例`,
    });
    if (memberships.length && hookEnabled && missing) {
      warnings.push(status.skipped
        ? `部分 ${label} 配置不可访问、使用链接或已有自定义插件。请检查配置，或在后端运行 agy-family sync --watch。`
        : `有 ${label} 实例未安装同步插件。请在后端运行 agy-family sync，然后重启已有的会话。`);
    }
  }

  // 5. Per-membership queue, last error, version lock, and optional live /health check
  const membershipReports = [];
  for (let i = 0; i < memberships.length; i++) {
    const m = memberships[i];
    const stateDir = resolveMembershipStateDir(home, m);
    const queueState = inspectPendingSyncQueue({ home, stateDir, now });
    const activeErr = resolveActiveSyncError(home, stateDir);
    const lastRes = readJsonSafe(join(stateDir, 'last-result.json'));
    const lockSnap = readJsonSafe(join(stateDir, 'lock-state.json'));
    const sent = readJsonSafe(join(stateDir, 'last-payload.json'));
    const schedule = readJsonSafe(join(stateDir, 'sync-schedule.json'));
    const expectedHash = normalizeSha256Hex(m.expectedEmailHash || '');
    const compare = hash => {
      if (!expectedHash) return 'unbound';
      if (!hash) return 'unknown';
      return hash === expectedHash ? 'matched' : 'mismatch';
    };
    // Show the same independent signals as the usage ledger, without exposing hashes.
    const accountBySource = Object.fromEntries(['desktopApp', 'ide', 'cli'].map(source =>
      [source, compare(detected?.strictBySource?.[source])]));
    const states = new Set(Object.values(accountBySource));
    const legacyIde = Boolean(detected?.legacyIde);
    const legacyIdePendingSteps = legacyIde && accountBySource.desktopApp === 'matched'
      ? pendingLegacyIdeSteps(readJsonSafe(join(stateDir, 'account-ledger.json')), expectedHash, now) : 0;
    const accountStatus = states.has('matched') && states.has('mismatch') ? 'mixed' : compare(detectedHash);

    let health = null;
    if (!offline && m.url) {
      try {
        const cleanUrl = normalizeBaseUrl(m.url);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5_000);
        try {
          const res = await fetchFn(`${cleanUrl}/health`, {
            method: 'GET',
            headers: { Accept: 'application/json' },
            redirect: 'error',
            signal: controller.signal,
          });
          if (res.ok) {
            const body = await res.json();
            health = { ok: true, serverVersion: String(body?.version || ''), runtime: String(body?.runtime || '') };
          } else {
            health = { ok: false, error: `HTTP ${res.status}` };
          }
        } finally {
          clearTimeout(timer);
        }
      } catch (err) {
        health = { ok: false, error: String(err?.message || err).slice(0, 120) };
      }
    }

    if (activeErr) {
      warnings.push(
        `家庭组 "${m.boardTitle || m.url}" 最近一次后台同步失败：${activeErr.message}（可运行 agy-family sync 重试）`,
      );
    }
    const skipped = Array.isArray(lastRes?.skippedHostedSources) ? lastRes.skippedHostedSources : [];
    for (const [source, label] of [['t3code', 'T3 Code'], ['acp', 'ACP'], ['orca', 'Orca']]) {
      if (!skipped.includes(source)) continue;
      const reason = source === 'orca' && !m.trustVerifiedOrca && !m.trustHostedSources
        ? '默认不计入 Orca。仅在该设备专用家庭账号时，可用 agy-family trust-hosted orca 允许匹配的登录。'
        : `跳过了身份未核实的 ${label} 会话库。请核对登录账号，运行 agy-family sync --dry-run --no-probe 检查。`;
      warnings.push(`家庭组 "${m.boardTitle || m.url}" 上次同步${reason}`);
    }
    if (lastRes?.blockedByMinVersion) {
      warnings.push(
        `家庭组 "${m.boardTitle || m.url}" 要求更高客户端版本（最低 v${lastRes.minClientVersion || 'latest'}），请运行 agy-family update。`,
      );
    }
    if (health && !health.ok) {
      warnings.push(`家庭组看板无法连接 (${m.url})：${health.error}`);
    }

    membershipReports.push({
      index: i + 1,
      id: m.id,
      boardTitle: m.boardTitle || '',
      url: m.url || '',
      memberName: m.memberName || '',
      accountStatus,
      accountBySource,
      legacyIde,
      legacyIdePendingSteps,
      lastSyncedAt: Number(lastRes?.localSavedAt || lastRes?.syncedAt || 0) || null,
      diagnostics: {
        ...syncDiagnostics(stateDir, m, sent?.diagnostics?.trigger, now),
        collectedAt: signalTime(sent?.syncedAt, now),
        uploadedAt: signalTime(schedule?.lastCompletedAt, now),
      },
      locked: Boolean(lockSnap?.lock?.locked),
      blockedByMinVersion: Boolean(lastRes?.blockedByMinVersion),
      pendingQueue: queueState,
      lastSyncError: activeErr,
      boardHealth: health,
    });
  }

  checks.push({
    id: 'memberships',
    ok: errors.length === 0 && membershipReports.every((r) => !r.lastSyncError && (!r.boardHealth || r.boardHealth.ok)),
    activeAccount: acctHint ? { maskedEmail: acctHint.maskedEmail, source: acctHint.source } : null,
    joinedCount: memberships.length,
    hostedCount: hostReg.hosts.length,
    masterBindings: masters.map((m) => ({
      label: formatMasterBindingLabel(m, masters),
      url: m.url || '',
      ambiguous: isMasterBindingAmbiguous(m, hostReg.hosts.length),
    })),
    memberships: membershipReports,
  });

  return {
    ok: errors.length === 0 && warnings.length === 0,
    status: errors.length > 0 ? 'error' : warnings.length > 0 ? 'warn' : 'ok',
    version: AGY_FAMILY_VERSION,
    checks,
    warnings,
    errors,
  };
}

function formatSourceAccounts(sources = {}, legacyIde = false) {
  const label = status => status === 'matched' ? '匹配' : status === 'mismatch' ? '非绑定号' : '待确认';
  return `${legacyIde ? '旧版 IDE' : '桌面端'} ${label(sources.desktopApp)} · ${legacyIde ? '独立 IDE' : 'IDE'} ${label(sources.ide)} · CLI ${label(sources.cli)}`;
}

export function formatDoctorReport(report) {
  const icon = report.status === 'ok' ? '✓' : report.status === 'warn' ? '⚠' : '✗';
  const lines = [`${icon} agy-family doctor (v${report.version}) — 状态: ${report.status.toUpperCase()}`, ''];
  for (const c of report.checks) {
    if (c.summary) {
      lines.push(`  ${c.ok ? '✓' : '⚠'} ${c.summary}`);
    }
    if (c.id === 'memberships') {
      const acctTxt = c.activeAccount
        ? `${c.activeAccount.maskedEmail} (${c.activeAccount.source})`
        : '无邮箱提示';
      lines.push(`  • 本机登录提示 ${acctTxt} · 已加入 ${c.joinedCount} 组 · 托管 ${c.hostedCount} 组`);
      for (const m of c.memberships || []) {
        const parts = [
          `[${m.index}] ${m.boardTitle || m.url}`,
          m.memberName ? `成员 ${m.memberName}` : '',
          m.accountStatus === 'unbound' ? '未绑邮箱' : formatSourceAccounts(m.accountBySource, m.legacyIde),
          m.boardHealth
            ? m.boardHealth.ok
              ? `看板在线 (v${m.boardHealth.serverVersion || '?'})`
              : `看板离线 (${m.boardHealth.error})`
            : '',
          m.pendingQueue?.queued
            ? `待传队列${m.pendingQueue.failures > 0 ? ` (重试 ${m.pendingQueue.failures} 次)` : ''}`
            : '',
          m.lastSyncError ? `错误: ${m.lastSyncError.message}` : '',
        ].filter(Boolean);
        lines.push(`    - ${parts.join(' · ')}`);
        if (m.legacyIdePendingSteps > 0) {
          const group = c.joinedCount > 1 ? ' --group ' + m.index : '';
          lines.push(`      旧版 IDE 有 ${m.legacyIdePendingSteps} 轮待确认。先运行 agy-family sync${group} --recover-legacy-ide --dry-run 预览，仅在全部属于家庭账号时补报。`);
        }
        const d = m.diagnostics || {};
        const when = at => at ? new Date(at).toISOString() : '未知';
        lines.push(`      最近采集 ${when(d.collectedAt)}（${d.trigger || '来源未知'}） · 成功上传 ${when(d.uploadedAt)}`);
        lines.push(`      请求前检查 ${when(d.preInvocationAt)} · 收到策略 ${when(d.policyReceivedAt)}`);
      }
    }
  }
  if (report.errors.length > 0) {
    lines.push('', '错误 (Errors):');
    for (const e of report.errors) lines.push(`  ✗ ${e}`);
  }
  if (report.warnings.length > 0) {
    lines.push('', '建议与告警 (Warnings):');
    for (const w of report.warnings) lines.push(`  ⚠ ${w}`);
  }
  return lines.join('\n');
}

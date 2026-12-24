// Lightweight fast-path handler for `agy-family hook-run statusline` (#53).
// Deliberately avoids loading the 4,000-line CLI, conversation scanner, protobuf parser,
// or synchronous SQLite locks so chained statusLine commands run in parallel with near-zero overhead.

import '../../core/src/quiet-sqlite-warning.mjs';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, win32 as pathWin32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeSha256Hex } from '../../core/src/account.mjs';
import { readJsonSafe, writeJsonAtomic } from '../../core/src/fs-json.mjs';
import { normalizeBaseUrl, sameBoardUrl } from '../../core/src/invite.mjs';
import {
  formatCompactStatusLineOutput,
  ingestActiveStatusLine,
  isManagedStatusLineCommand,
  resolveMasterConfigForBoard,
  statusLineChainPath,
} from '../../core/src/quota.mjs';
import { resolveSyncIntervalSeconds } from '../../core/src/sync-interval.mjs';
import { readHostsRegistry, resolveHostStateDir } from './host.mjs';
import { withNodeEnvProxy } from './pending-sync.mjs';

const MEMBERSHIP_STATE_REL_RE = /^memberships\/[a-zA-Z0-9_-]{1,64}$/;
const CHAIN_TIMEOUT_MS = 4_200;
const WIN_SHELL_BUILTINS = new Set([
  'call', 'cmd', 'cmd.exe', 'cd', 'dir', 'echo', 'for', 'if', 'rem', 'set', 'start', 'type',
]);

function safeNormUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  try {
    return normalizeBaseUrl(rawUrl);
  } catch {
    return '';
  }
}

function resolveMembershipStateDirLight(home, membership) {
  const base = join(home, '.config', 'agy-family');
  const rel = typeof membership?.stateDir === 'string' ? membership.stateDir.trim() : '';
  if (!rel || !MEMBERSHIP_STATE_REL_RE.test(rel)) return base;
  return join(base, rel);
}

function readMembershipsLight(home) {
  const raw = readJsonSafe(join(home, '.config', 'agy-family', 'client.json'));
  if (!raw || typeof raw !== 'object') return [];
  if (Array.isArray(raw.memberships)) {
    const out = [];
    const seen = new Set();
    for (let i = 0; i < raw.memberships.length; i++) {
      const m = raw.memberships[i];
      if (!m || typeof m !== 'object' || !m.url) continue;
      const id = String(m.id || (i === 0 ? 'primary' : `grp_${i + 1}`)).trim() || (i === 0 ? 'primary' : `grp_${i + 1}`);
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({
        id,
        stateDir: typeof m.stateDir === 'string' && MEMBERSHIP_STATE_REL_RE.test(m.stateDir.trim()) ? m.stateDir.trim() : '',
        url: String(m.url).trim(),
        token: String(m.token || '').trim(),
        expectedEmailHash: normalizeSha256Hex(m.expectedEmailHash || ''),
      });
    }
    return out;
  }
  if (!raw.url) return [];
  return [
    {
      id: String(raw.id || 'primary').trim() || 'primary',
      stateDir: typeof raw.stateDir === 'string' && MEMBERSHIP_STATE_REL_RE.test(raw.stateDir.trim()) ? raw.stateDir.trim() : '',
      url: String(raw.url).trim(),
      token: String(raw.token || '').trim(),
      expectedEmailHash: normalizeSha256Hex(raw.expectedEmailHash || ''),
    },
  ];
}

function resolveWin32DirectExe(rawExe, env = process.env, existsFn = existsSync) {
  const exe = String(rawExe || '').trim();
  if (!exe || WIN_SHELL_BUILTINS.has(exe.toLowerCase())) return '';
  const hasSep = exe.includes('\\') || exe.includes('/') || /^[A-Za-z]:/.test(exe);
  if (/\.(?:cmd|bat|ps1|vbs|js|mjs|cjs)$/i.test(exe)) return '';
  if (/\.exe$/i.test(exe)) {
    if (hasSep) return existsFn(exe) ? exe : '';
    const pathVar = String(env.Path || env.PATH || '');
    for (const dir of pathVar.split(pathWin32.delimiter)) {
      const cleanDir = dir.trim().replace(/^"+|"+$/g, '');
      if (!cleanDir) continue;
      const cand = pathWin32.join(cleanDir, exe);
      if (existsFn(cand)) return cand;
    }
    return '';
  }
  if (hasSep) {
    const withExe = `${exe}.exe`;
    return existsFn(withExe) ? withExe : '';
  }
  // Bare command name (e.g. `python` or `uv`): only bypass cmd.exe if an actual `.exe` sits ahead of `.cmd`/`.bat` on PATH.
  const pathVar = String(env.Path || env.PATH || '');
  const rawExts = String(env.PATHEXT || '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);
  const exts = rawExts.length ? rawExts : ['.exe', '.cmd', '.bat'];
  for (const dir of pathVar.split(pathWin32.delimiter)) {
    const cleanDir = dir.trim().replace(/^"+|"+$/g, '');
    if (!cleanDir) continue;
    for (const ext of exts) {
      const cand = pathWin32.join(cleanDir, `${exe}${ext}`);
      if (existsFn(cand)) {
        return ext === '.exe' ? cand : '';
      }
    }
  }
  return '';
}

// Parse simple direct invocations (`"C:\Python\python.exe" "C:\path\statusline.py" --arg` or `/usr/local/bin/bar --json`)
// so we can spawn with `shell: false` (saving an extra `cmd.exe` / `/bin/sh` layer). Any shell metacharacters,
// env expansions, batch scripts (`.cmd`/`.bat` on Windows), or ambiguous escapes safely return `null` -> `{ shell: true }`.
export function parseDirectChainedCommand(command, { platform = process.platform, env = process.env, existsFn = existsSync } = {}) {
  const s = String(command || '').trim();
  if (!s) return null;
  if (platform === 'win32') {
    if (/[|&<>^%\r\n]/.test(s) || /\\"/.test(s) || /""/.test(s)) return null;
    const tokens = [];
    let cur = '';
    let inQuotes = false;
    let sawToken = false;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === '"') {
        inQuotes = !inQuotes;
        sawToken = true;
        continue;
      }
      if (!inQuotes && /\s/.test(ch)) {
        if (sawToken) {
          tokens.push(cur);
          cur = '';
          sawToken = false;
        }
        continue;
      }
      cur += ch;
      sawToken = true;
    }
    if (inQuotes) return null;
    if (sawToken) tokens.push(cur);
    if (!tokens.length) return null;
    const resolvedExe = resolveWin32DirectExe(tokens[0], env, existsFn);
    if (!resolvedExe) return null;
    return { file: resolvedExe, args: tokens.slice(1) };
  }

  // POSIX: allow simple quoted or unquoted argv without shell operators, variable expansion, globs, or tilde expansion.
  if (/[|&;<>()$`\\\r\n*?~=#{}[\]]/.test(s)) return null;
  const tokens = [];
  let cur = '';
  let quote = '';
  let sawToken = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === quote) quote = '';
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      sawToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (sawToken) {
        tokens.push(cur);
        cur = '';
        sawToken = false;
      }
      continue;
    }
    cur += ch;
    sawToken = true;
  }
  if (quote || ! (sawToken ? (tokens.push(cur), tokens.length) : tokens.length)) return null;
  const exe = tokens[0];
  if (!exe || exe.includes('=')) return null;
  if (!isAbsolute(exe) && !exe.includes('/')) {
    const pathVar = String(env.PATH || '');
    let found = false;
    for (const dir of pathVar.split(delimiter)) {
      if (dir && existsFn(join(dir, exe))) {
        found = true;
        break;
      }
    }
    if (!found) return null;
  }
  return { file: exe, args: tokens.slice(1) };
}

function spawnChainedOnce(file, args, { shell, input, childEnv, timeoutMs }) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const chunks = [];
    const finish = (res) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(res);
    };

    let child;
    try {
      child = spawn(file, args, {
        shell,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'ignore'],
        env: childEnv,
      });
    } catch (err) {
      finish({ ok: false, spawnError: err, stdout: '' });
      return;
    }

    timer = setTimeout(() => {
      const partialOut = Buffer.concat(chunks).toString('utf8');
      try {
        child.stdout?.destroy();
      } catch {}
      try {
        child.stdin?.destroy();
      } catch {}
      try {
        child.kill();
      } catch {}
      try {
        child.unref?.();
      } catch {}
      finish({ ok: false, timedOut: true, stdout: partialOut });
    }, timeoutMs);

    child.stdout?.on('data', (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.on('error', (err) => {
      finish({ ok: false, spawnError: err, stdout: '' });
    });
    child.on('close', (code) => {
      finish({ ok: code === 0, code, stdout: Buffer.concat(chunks).toString('utf8') });
    });

    try {
      child.stdin?.on('error', () => {});
      if (input) child.stdin?.write(input);
      child.stdin?.end();
    } catch {}
  });
}

export async function runChainedStatusLineCommand(
  command,
  { input = '', slDepth = 0, timeoutMs = CHAIN_TIMEOUT_MS, env = process.env, platform = process.platform } = {},
) {
  const childEnv = { ...env, AGY_FAMILY_STATUSLINE_DEPTH: String(slDepth + 1) };
  const direct = parseDirectChainedCommand(command, { platform, env });
  if (direct) {
    const res = await spawnChainedOnce(direct.file, direct.args, {
      shell: false,
      input,
      childEnv,
      timeoutMs,
    });
    if (res.ok || res.timedOut) return res.ok ? res.stdout : '';
    // Fall back to shell execution only if direct spawn failed to launch (e.g. ENOENT / EACCES / EINVAL).
    if (!res.spawnError) return '';
  }
  const shellRes = await spawnChainedOnce(command, [], {
    shell: true,
    input,
    childEnv,
    timeoutMs,
  });
  return shellRes.ok ? shellRes.stdout : '';
}

export async function runStatusLineHook(entryUrl = new URL('../bin/agy-family.mjs', import.meta.url)) {
  try {
    const slDepth = Number(process.env.AGY_FAMILY_STATUSLINE_DEPTH || 0) || 0;
    if (slDepth >= 2) return;

    let raw = '';
    for await (const chunk of process.stdin) {
      raw += chunk;
    }
    const home = homedir();
    const chain = readJsonSafe(statusLineChainPath(home));
    const hasChain = Boolean(slDepth < 2 && chain?.command && !isManagedStatusLineCommand(chain.command));

    // Launch the user's chained statusLine command immediately at t=0 so it runs in parallel
    // with local quota cache ingestion and detached background sync checks (#53).
    const chainPromise = hasChain ? runChainedStatusLineCommand(chain.command, { input: raw, slDepth }) : null;

    const trimmed = raw.replace(/^\uFEFF/, '').trim();
    let payload = {};
    if (trimmed) {
      try {
        payload = JSON.parse(trimmed);
      } catch {
        payload = {};
      }
    }

    let capturedRes = { captured: false, matchedMaster: false, quota: null };
    try {
      capturedRes = ingestActiveStatusLine(payload, { home, fastNonBlocking: true });
    } catch {}

    const cliPath = fileURLToPath(entryUrl);
    const memberships = readMembershipsLight(home);
    const capturedHash = normalizeSha256Hex(capturedRes.emailHash || '');
    const matchedMasterUrls = new Set();

    if (capturedRes.captured && capturedHash) {
      try {
        const hostReg = readHostsRegistry({ home });
        for (const h of hostReg.hosts) {
          if (!h?.url || !h.adminKey) continue;
          const resolved = resolveMasterConfigForBoard({ home, url: h.url, hosts: hostReg.hosts });
          if (!resolved.binding || normalizeSha256Hex(resolved.binding.emailHash) !== capturedHash) continue;
          const normUrl = safeNormUrl(h.url);
          if (!normUrl) continue;
          matchedMasterUrls.add(normUrl);
          try {
            const hostDir = resolveHostStateDir(home, h);
            const joinedMatch = memberships.find((m) => m?.url && sameBoardUrl(m.url, normUrl));
            const intervalDir = joinedMatch ? resolveMembershipStateDirLight(home, joinedMatch) : hostDir;
            const hostPushIntervalMs = Math.max(15_000, resolveSyncIntervalSeconds({ home, stateDir: intervalDir }) * 1000);
            const throttlePath = join(hostDir, 'last-master-push.json');
            const prev = readJsonSafe(throttlePath);
            const now = Date.now();
            if (!prev?.ts || now - Number(prev.ts) >= hostPushIntervalMs) {
              writeJsonAtomic(throttlePath, { ts: now }, 0o600);
              const nextEnv = withNodeEnvProxy(process.env);
              const child = spawn(
                process.execPath,
                [cliPath, 'master', 'sync', '--url', normUrl, '--quiet', '--no-probe'],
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
          } catch {}
        }
      } catch {}
    }

    try {
      for (const clientCfg of memberships) {
        const expectedHash = normalizeSha256Hex(clientCfg?.expectedEmailHash || '');
        const memberMatches = Boolean(
          clientCfg?.url &&
            clientCfg?.token &&
            (!expectedHash || !capturedHash || capturedHash === expectedHash),
        );
        if (!memberMatches) continue;
        const mStateDir = resolveMembershipStateDirLight(home, clientCfg);
        const mPushIntervalMs = Math.max(15_000, resolveSyncIntervalSeconds({ home, stateDir: mStateDir }) * 1000);
        const mIdleHeartbeatMs = Math.max(10 * 60_000, mPushIntervalMs);
        const hasFreshMemberQuota = Boolean(
          capturedRes.captured &&
            !matchedMasterUrls.has(safeNormUrl(clientCfg.url)) &&
            (!expectedHash || (capturedHash && capturedHash === expectedHash)),
        );
        const throttlePath = join(
          mStateDir,
          hasFreshMemberQuota ? 'last-member-quota-push.json' : 'last-idle-coverage-push.json',
        );
        const minGapMs = hasFreshMemberQuota ? mPushIntervalMs : mIdleHeartbeatMs;
        const prev = readJsonSafe(throttlePath);
        const now = Date.now();
        if (!prev?.ts || now - Number(prev.ts) >= minGapMs) {
          writeJsonAtomic(throttlePath, { ts: now }, 0o600);
          const spawnArgs = [
            cliPath,
            'sync',
            '--quiet',
            '--no-probe',
            ...(clientCfg.id
              ? ['--membership-id', clientCfg.id]
              : ['--group', safeNormUrl(clientCfg.url) || clientCfg.url, '--member-only']),
          ];
          const child = spawn(process.execPath, spawnArgs, {
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
            env: withNodeEnvProxy({ ...process.env, AGY_FAMILY_SYNC_CLAIMED: '1' }),
          });
          child.on?.('error', () => {});
          child.unref();
        }
      }
    } catch {}

    if (chainPromise) {
      const out = await chainPromise;
      if (out) process.stdout.write(out);
      return;
    }

    if (capturedRes.quota) {
      const compact = formatCompactStatusLineOutput(capturedRes.quota);
      if (compact) process.stdout.write(compact);
    }
  } catch {
    // Always fail open with exit 0 so statusLine glitches never surface error banners in Antigravity CLI.
  }
}

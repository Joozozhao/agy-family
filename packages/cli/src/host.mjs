// Self-hosting & Cloudflare Workers + D1 deployment engine for the unified `agy-family` CLI.
// Lets any user both join a Google Family Group (`agy-family join`) and host their own board (`agy-family deploy` / `invite` / `host` / `serve`)
// from a single global `npm i -g agy-family` installation — zero `git clone` required.

import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { readJsonSafe, writeJsonAtomic } from '../../core/src/fs-json.mjs';
import { normalizeBaseUrl, sameBoardUrl } from '../../core/src/invite.mjs';
import {
  reconcileMasterBeforeHostAdd,
  reconcileMasterBeforeHostRemove,
  syncMasterActiveMirror,
  updateMasterBindingHostId,
} from '../../core/src/quota.mjs';
import { AGY_FAMILY_VERSION } from '../../core/src/version.mjs';
import { withClientConfigLock } from './pending-sync.mjs';

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const WORKERS_DEV_URL_RE = /https:\/\/[a-z0-9][a-z0-9.-]*\.workers\.dev\b/i;

export function hostConfigPath(home = homedir()) {
  return join(home, '.config', 'agy-family', 'host.json');
}

export function hostsRegistryPath(home = homedir()) {
  return join(home, '.config', 'agy-family', 'hosts.json');
}

export function resolveHostStateDir(home = homedir(), host = null) {
  const base = join(home, '.config', 'agy-family', 'hosts');
  if (!host || typeof host !== 'object') return base;
  const rawUrl = normalizeHostUrl(host.url || '');
  let normUrl = rawUrl;
  try {
    if (rawUrl) normUrl = normalizeBaseUrl(rawUrl);
  } catch {
    normUrl = rawUrl;
  }
  const slug = sanitizeWorkerName(host.id || host.name || host.workerName || 'host', 'host').slice(0, 40);
  const suffix = createHash('sha256').update(normUrl || slug).digest('hex').slice(0, 8);
  return join(base, `${slug}_${suffix}`);
}

function normalizeHostUrl(rawUrl) {
  return String(rawUrl || '').trim().replace(/\/+$/, '');
}

export function deriveHostEntryId(entry = {}) {
  const explicit = String(entry.id || entry.name || entry.workerName || '').trim();
  if (explicit) return sanitizeWorkerName(explicit);
  const url = normalizeHostUrl(entry.url || '');
  if (url) {
    try {
      const host = new URL(url).hostname;
      const firstLabel = host.split('.')[0] || host;
      return sanitizeWorkerName(firstLabel);
    } catch {
      // Fallback below.
    }
  }
  return 'agy-family';
}

export function deriveUniqueHostEntryId(entry = {}, existingHosts = []) {
  const base = deriveHostEntryId(entry);
  const list = Array.isArray(existingHosts) ? existingHosts : [];
  const url = normalizeHostUrl(entry.url || '');
  const collides = (candidate) =>
    list.some(
      (h) => h && (h.id === candidate || h.workerName === candidate) && !(url && h.url && sameBoardUrl(h.url, url)),
    );
  if (!collides(base)) return { id: base, collided: false, base };
  const digest = createHash('sha256').update(url || base).digest('hex').slice(0, 8);
  let candidate = `${base.slice(0, 40)}-${digest}`;
  let salt = 1;
  while (collides(candidate)) {
    candidate = `${base.slice(0, 36)}-${digest}-${salt++}`;
  }
  return { id: candidate, collided: true, base };
}

function normalizeHostEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const url = normalizeHostUrl(raw.url || '');
  const workerName = raw.workerName ? sanitizeWorkerName(raw.workerName) : '';
  const id = deriveHostEntryId({ ...raw, url, workerName });
  return {
    ...raw,
    id,
    name: String(raw.name || workerName || id).trim() || id,
    provider: raw.provider || (url.includes('.workers.dev') || raw.databaseId ? 'cloudflare' : 'self-hosted'),
    ...(workerName ? { workerName } : {}),
    url,
  };
}

function writeJsonPrivate(filePath, data) {
  return writeJsonAtomic(filePath, data, 0o600);
}

export function readHostConfig({ home = homedir() } = {}) {
  const parsed = readJsonSafe(hostConfigPath(home));
  return parsed && typeof parsed === 'object' ? parsed : null;
}

export function writeHostConfig(data, { home = homedir() } = {}) {
  return writeJsonPrivate(hostConfigPath(home), data);
}

export function removeHostConfig({ home = homedir() } = {}) {
  const p = hostConfigPath(home);
  const existed = existsSync(p);
  rmSync(p, { force: true });
  return existed;
}

export function readHostsRegistry({ home = homedir() } = {}) {
  const regPath = hostsRegistryPath(home);
  let active = '';
  let list = [];
  let hasRegistryFile = false;
  try {
    if (existsSync(regPath)) {
      const parsed = JSON.parse(readFileSync(regPath, 'utf8').replace(/^\uFEFF/, ''));
      if (parsed && typeof parsed === 'object') {
        active = String(parsed.active || '').trim();
        if (Array.isArray(parsed.hosts)) {
          list = parsed.hosts.map(normalizeHostEntry).filter(Boolean);
          hasRegistryFile = true;
        }
      }
    }
  } catch {
    list = [];
  }

  // Seamlessly migrate legacy single-car `host.json` ONLY when `hosts.json` does not exist yet.
  // Once `hosts.json` exists, it is authoritative so a stale `host.json` after an interrupted unlink never resurrects a deleted host.
  if (!hasRegistryFile) {
    const legacy = readHostConfig({ home });
    if (legacy && (legacy.url || legacy.workerName)) {
      const normLegacy = normalizeHostEntry(legacy);
      if (normLegacy) {
        const idx = list.findIndex(
          (h) => (normLegacy.url && h.url === normLegacy.url) || h.id === normLegacy.id,
        );
        if (idx < 0) {
          list.unshift(normLegacy);
          if (!active) active = normLegacy.id;
        } else if (!active) {
          active = list[idx].id;
        }
      }
    }
  }

  if (list.length > 0 && !list.some((h) => h.id === active)) {
    active = list[0].id;
  }

  return { version: 1, active, hosts: list };
}

function writeHostsRegistry(registry, { home = homedir() } = {}) {
  return writeJsonPrivate(hostsRegistryPath(home), {
    version: 1,
    active: registry.active || '',
    hosts: registry.hosts || [],
  });
}

export function upsertHostEntry(entry, { home = homedir(), setActive = true, syncMaster = true } = {}) {
  const normalizedEntry = String(entry?.url || '').trim()
    ? { ...entry, url: normalizeBaseUrl(entry.url) }
    : entry;
  const norm = normalizeHostEntry(normalizedEntry);
  if (!norm) throw new Error('Invalid host entry.');
  return withClientConfigLock(home, () => {
    const reg = readHostsRegistry({ home });
    const now = Date.now();
    const byUrlIdx = norm.url ? reg.hosts.findIndex((h) => h.url && sameBoardUrl(h.url, norm.url)) : -1;
    const byIdIdx = norm.id ? reg.hosts.findIndex((h) => h.id === norm.id) : -1;
    const byWorkerIdx = norm.workerName
      ? reg.hosts.findIndex((h) => h.workerName && h.workerName === norm.workerName)
      : -1;
    if (byUrlIdx >= 0 && byIdIdx >= 0 && byUrlIdx !== byIdIdx) {
      const err = new Error(
        `Cannot link "${norm.id}" to ${norm.url}: URL is already registered under "${reg.hosts[byUrlIdx].id}". Unlink or rename one first.`,
      );
      err.code = 'HOST_DUPLICATE_URL';
      throw err;
    }
    if (byUrlIdx >= 0 && byWorkerIdx >= 0 && byUrlIdx !== byWorkerIdx) {
      const err = new Error(
        `Cannot link "${norm.workerName}" to ${norm.url}: URL is already registered under "${reg.hosts[byUrlIdx].id}". Unlink or rename one first.`,
      );
      err.code = 'HOST_DUPLICATE_URL';
      throw err;
    }
    const idx = byUrlIdx >= 0 ? byUrlIdx : byIdIdx >= 0 ? byIdIdx : byWorkerIdx;
    const prevEntry = idx >= 0 ? reg.hosts[idx] : null;
    const replacedUrl = prevEntry?.url && norm.url && !sameBoardUrl(prevEntry.url, norm.url) ? prevEntry.url : '';

    // Update master.json FIRST so a crash before writing hosts.json fails closed / stays pinned.
    const masterSync = syncMaster
      ? reconcileMasterBeforeHostAdd({ home, existingHosts: reg.hosts, newUrl: norm.url, replacedUrl })
      : { changed: false };

    let merged;
    if (idx >= 0) {
      const prev = reg.hosts[idx];
      if (replacedUrl) {
        // Do not inherit old board metadata (databaseId, workerName, boardTitle, provider, deployedAt)
        // when force-repointing an alias to a different URL.
        merged = normalizeHostEntry({
          ...norm,
          id: norm.id || prev.id,
          updatedAt: now,
        });
      } else {
        merged = normalizeHostEntry({
          ...prev,
          ...norm,
          id: norm.id || prev.id,
          deployedAt: norm.deployedAt || prev.deployedAt,
          linkedAt: norm.linkedAt || prev.linkedAt,
          updatedAt: now,
        });
      }
      reg.hosts[idx] = merged;
    } else {
      merged = { ...norm, updatedAt: now };
      reg.hosts.push(merged);
    }

    if (setActive || !reg.active || (prevEntry && reg.active === prevEntry.id)) {
      reg.active = merged.id;
    }
    const registryPath = writeHostsRegistry(reg, { home });
    let activeHostPath = hostConfigPath(home);
    const activeEntry = reg.hosts.find((h) => h.id === reg.active) || merged;
    if (reg.active === merged.id) {
      activeHostPath = writeHostConfig(merged, { home });
    }
    if (syncMaster) {
      if (prevEntry && !replacedUrl && prevEntry.id !== merged.id && merged.url) {
        updateMasterBindingHostId({ home, url: merged.url, hostId: merged.id });
      }
      syncMasterActiveMirror({ home, url: activeEntry?.url || '', hostCount: reg.hosts.length });
    }
    if (prevEntry && (replacedUrl || prevEntry.id !== merged.id)) {
      const prevDir = resolveHostStateDir(home, prevEntry);
      const nextDir = resolveHostStateDir(home, merged);
      if (replacedUrl || prevDir !== nextDir) {
        try {
          rmSync(prevDir, { recursive: true, force: true });
        } catch {}
      }
    }
    return { entry: merged, registry: reg, hostConfigPath: activeHostPath, hostsRegistryPath: registryPath, replacedUrl, masterSync };
  });
}

export function findMatchingHostEntries(selector = '', { home = homedir() } = {}) {
  const reg = readHostsRegistry({ home });
  const q = String(selector || '').trim();
  if (!q || reg.hosts.length === 0) return [];
  const low = q.toLowerCase().replace(/\/+$/, '');
  const indexed = reg.hosts.map((h, idx) => ({ entry: h, index: idx + 1 }));
  const exactUnique = indexed.filter(
    ({ entry: h }) =>
      h.id.toLowerCase() === low ||
      String(h.name || '').toLowerCase() === low ||
      String(h.workerName || '').toLowerCase() === low ||
      String(h.url || '').toLowerCase().replace(/\/+$/, '') === low,
  );
  if (exactUnique.length > 0) return exactUnique;
  const exactTitle = indexed.filter(({ entry: h }) => String(h.boardTitle || '').trim().toLowerCase() === low);
  if (exactTitle.length > 0) return exactTitle;
  return indexed.filter(
    ({ entry: h }) =>
      h.id.toLowerCase().includes(low) ||
      String(h.name || '').toLowerCase().includes(low) ||
      String(h.boardTitle || '').toLowerCase().includes(low) ||
      String(h.url || '').toLowerCase().includes(low),
  );
}

export function resolveHostEntry(selector = '', { home = homedir() } = {}) {
  const reg = readHostsRegistry({ home });
  if (reg.hosts.length === 0) return null;
  const q = String(selector || '').trim();
  if (!q) {
    return reg.hosts.find((h) => h.id === reg.active) || reg.hosts[0] || null;
  }
  if (/^https?:\/\//i.test(q)) return reg.hosts.find((h) => sameBoardUrl(h.url, q)) || null;
  // 1-based numeric index matching `agy-family ls` order
  if (/^\d+$/.test(q)) {
    const idx = Number(q) - 1;
    if (idx >= 0 && idx < reg.hosts.length) return reg.hosts[idx];
  }
  const low = q.toLowerCase().replace(/\/+$/, '');
  const exactUnique = reg.hosts.find(
    (h) =>
      h.id.toLowerCase() === low ||
      String(h.name || '').toLowerCase() === low ||
      String(h.workerName || '').toLowerCase() === low ||
      String(h.url || '').toLowerCase() === low,
  );
  if (exactUnique) return exactUnique;

  const exactTitle = reg.hosts.filter((h) => String(h.boardTitle || '').trim().toLowerCase() === low);
  if (exactTitle.length === 1) return exactTitle[0];
  if (exactTitle.length > 1) return null;

  const partial = reg.hosts.filter(
    (h) =>
      h.id.toLowerCase().includes(low) ||
      String(h.name || '').toLowerCase().includes(low) ||
      String(h.boardTitle || '').toLowerCase().includes(low) ||
      String(h.url || '').toLowerCase().includes(low),
  );
  if (partial.length === 1) return partial[0];
  return null;
}

export function savedBoardCredentials(url, { host, client, clients, home = homedir() } = {}) {
  const linked = sameBoardUrl(host?.url, url) ? host : readHostsRegistry({ home }).hosts.find((h) => sameBoardUrl(h.url, url));
  let joined = null;
  // Prefer an explicitly selected single membership (`client`) before searching `clients`,
  // so same-board multi-seat setups honor the chosen seat's token.
  if (client) {
    if (Array.isArray(client)) {
      joined = client.find((m) => sameBoardUrl(m?.url, url)) || null;
    } else if (sameBoardUrl(client.url, url)) {
      joined = client;
    } else if (Array.isArray(client.memberships)) {
      joined = client.memberships.find((m) => sameBoardUrl(m?.url, url)) || null;
    }
  }
  if (!joined && Array.isArray(clients)) {
    joined = clients.find((m) => sameBoardUrl(m?.url, url)) || null;
  }
  return { adminKey: linked?.adminKey || '', token: joined?.token || '', viewKey: joined?.viewKey || '' };
}

export function setActiveHost(selector, { home = homedir(), syncMaster = true } = {}) {
  return withClientConfigLock(home, () => {
    const target = resolveHostEntry(selector, { home });
    if (!target) return null;
    const reg = readHostsRegistry({ home });
    reg.active = target.id;
    writeHostsRegistry(reg, { home });
    writeHostConfig(target, { home });
    if (syncMaster) {
      syncMasterActiveMirror({ home, url: target.url || '', hostCount: reg.hosts.length });
    }
    return { entry: target, registry: reg };
  });
}

export function removeHostEntry(selector = '', { home = homedir(), syncMaster = true } = {}) {
  return withClientConfigLock(home, () => {
    const reg = readHostsRegistry({ home });
    if (reg.hosts.length === 0) {
      const hadLegacy = removeHostConfig({ home });
      return { removed: hadLegacy ? { id: 'default' } : null, nextActive: null, remaining: 0, masterSync: { changed: false, removed: null, markedAmbiguous: null } };
    }
    const target = resolveHostEntry(selector, { home });
    if (!target) {
      return { removed: null, nextActive: resolveHostEntry('', { home }), remaining: reg.hosts.length, masterSync: { changed: false, removed: null, markedAmbiguous: null } };
    }

    const remaining = reg.hosts.filter((h) => h.id !== target.id);
    const nextActive = remaining.length > 0 ? (remaining.find((h) => h.id === reg.active) || remaining[0]) : null;
    // Update master.json FIRST (marks legacy v1 ambiguous when 2->1, removes binding for target URL)
    // before mutating hosts.json/host.json so any mid-write interruption fails closed.
    const masterSync = syncMaster
      ? reconcileMasterBeforeHostRemove({
          home,
          existingHosts: reg.hosts,
          removedUrl: target.url || '',
          nextActiveUrl: nextActive?.url || '',
        })
      : { changed: false, removed: null, markedAmbiguous: null };

    reg.hosts = remaining;
    reg.active = nextActive ? nextActive.id : '';

    if (reg.hosts.length > 0) {
      writeHostsRegistry(reg, { home });
      writeHostConfig(nextActive, { home });
    } else {
      // Remove mirror host.json FIRST so a crash before removing hosts.json cannot resurrect it.
      removeHostConfig({ home });
      rmSync(hostsRegistryPath(home), { force: true });
    }
    try {
      rmSync(resolveHostStateDir(home, target), { recursive: true, force: true });
    } catch {}
    return { removed: target, nextActive, remaining: reg.hosts.length, masterSync };
  });
}

export function generateAdminKey() {
  return `adm_${randomBytes(16).toString('hex')}`;
}

export function sanitizeWorkerName(rawName, fallback = 'agy-family') {
  const clean = String(rawName || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63);
  return clean || fallback;
}

export function extractJsonFromCliOutput(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  try {
    return JSON.parse(s);
  } catch {
    // Wrangler often prints banners like `▲ [WARNING] Proxy...` before JSON output.
  }
  for (const [open, close] of [
    ['[', ']'],
    ['{', '}'],
  ]) {
    const lastClose = s.lastIndexOf(close);
    if (lastClose < 0) continue;
    let idx = s.indexOf(open);
    while (idx >= 0 && idx < lastClose) {
      try {
        return JSON.parse(s.slice(idx, lastClose + 1));
      } catch {
        idx = s.indexOf(open, idx + 1);
      }
    }
  }
  return null;
}

export function parseUuidFromText(text) {
  const m = String(text || '').match(UUID_RE);
  return m ? m[0].toLowerCase() : '';
}

export function parseDeployedWorkerUrl(text) {
  const m = String(text || '').match(WORKERS_DEV_URL_RE);
  return m ? m[0].replace(/\/+$/, '') : '';
}

export function buildWranglerConfig({
  workerName = 'agy-family',
  databaseName = 'agy-family-db',
  databaseId = '',
  boardTitle = 'Antigravity 家庭组',
  defaultDailyCapUsd = 10,
  defaultWeeklyCapUsd = 50,
  defaultCycleCapUsd = 150,
} = {}) {
  return {
    name: sanitizeWorkerName(workerName),
    main: 'packages/worker/src/index.mjs',
    compatibility_date: '2025-05-01',
    observability: { enabled: true },
    triggers: { crons: ['0 */6 * * *'] },
    d1_databases: [
      {
        binding: 'DB',
        database_name: sanitizeWorkerName(databaseName, 'agy-family-db'),
        database_id: String(databaseId || '').trim(),
        migrations_dir: 'packages/worker/migrations',
      },
    ],
    vars: {
      BOARD_TITLE: String(boardTitle || 'Antigravity 家庭组').trim(),
      DEFAULT_DAILY_CAP_USD: String(defaultDailyCapUsd),
      DEFAULT_WEEKLY_CAP_USD: String(defaultWeeklyCapUsd),
      DEFAULT_CYCLE_CAP_USD: String(defaultCycleCapUsd),
    },
  };
}

export function stageWorkerWorkspace({ packageRoot, stageDir, wranglerConfig }) {
  const root = resolve(packageRoot);
  const requiredDirs = [
    'packages/worker/src',
    'packages/worker/migrations',
    'packages/server-core/src',
    'packages/core/src',
  ];
  for (const rel of requiredDirs) {
    const src = join(root, rel);
    if (!existsSync(src)) {
      throw new Error(
        `Worker bundle files not found at ${src}. Please upgrade agy-family ("npm i -g agy-family@latest").`,
      );
    }
    const dst = join(stageDir, rel);
    mkdirSync(dirname(dst), { recursive: true });
    cpSync(src, dst, { recursive: true });
  }
  const configPath = join(stageDir, 'wrangler.json');
  writeFileSync(configPath, `${JSON.stringify(wranglerConfig, null, 2)}\n`, 'utf8');
  return configPath;
}

function resolveNpxCliScript() {
  const execDir = dirname(process.execPath);
  const candidates = [
    join(execDir, 'node_modules', 'npm', 'bin', 'npx-cli.js'),
    join(execDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npx-cli.js'),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

export function createDefaultWranglerRunner() {
  const npxCli = resolveNpxCliScript();
  return function runWrangler(wranglerArgs, { cwd, input, inheritStdio = false } = {}) {
    const fullArgs = ['--yes', 'wrangler@4', ...wranglerArgs];
    const spawnOpts = {
      cwd,
      encoding: 'utf8',
      stdio: inheritStdio ? 'inherit' : 'pipe',
      ...(input !== undefined ? { input } : {}),
    };
    let res;
    if (npxCli) {
      res = spawnSync(process.execPath, [npxCli, ...fullArgs], spawnOpts);
    } else {
      const winNpx = join(dirname(process.execPath), 'npx.cmd');
      const bin = process.platform === 'win32' ? (existsSync(winNpx) ? winNpx : 'npx.cmd') : 'npx';
      res = spawnSync(bin, fullArgs, {
        ...spawnOpts,
        shell: process.platform === 'win32',
      });
    }
    return {
      status: res.status ?? (res.error ? 1 : 0),
      stdout: typeof res.stdout === 'string' ? res.stdout : '',
      stderr: typeof res.stderr === 'string' ? res.stderr : '',
      error: res.error || null,
    };
  };
}

export async function adminApiRequest({
  url,
  adminKey,
  path,
  method = 'GET',
  body = undefined,
  fetchFn = globalThis.fetch,
  timeoutMs = 15_000,
}) {
  const base = normalizeBaseUrl(url);
  if (!adminKey) throw new Error('Admin key is required.');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(`${base}${path}`, {
      method,
      redirect: 'error',
      headers: {
        'X-Admin-Key': String(adminKey).trim(),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: controller.signal,
    });
    const text = await res.text();
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    if (!res.ok) {
      throw new Error(parsed?.error || `Admin API ${method} ${path} failed (HTTP ${res.status}): ${text.slice(0, 200)}`);
    }
    return parsed ?? { ok: true };
  } finally {
    clearTimeout(timer);
  }
}

export async function createMemberInvite({
  url,
  adminKey,
  name,
  role = 'member',
  email = '',
  quotaPct = null,
  quotaPctGemini = null,
  quotaPct3p = null,
  color = '',
  usageSince = undefined,
  fetchFn = globalThis.fetch,
}) {
  const hasPct = (v) => v !== null && v !== undefined && v !== '';
  const payload = {
    name: String(name || '').trim(),
    role: role === 'manager' ? 'manager' : 'member',
    ...(email ? { email: String(email).trim() } : {}),
    ...(hasPct(quotaPct) ? { quotaPct: Number(quotaPct) } : {}),
    ...(hasPct(quotaPctGemini) ? { quotaPctGemini: Number(quotaPctGemini) } : {}),
    ...(hasPct(quotaPct3p) ? { quotaPct3p: Number(quotaPct3p) } : {}),
    ...(color ? { color: String(color).trim() } : {}),
    ...(usageSince !== undefined ? { usageSince } : {}),
  };
  if (!payload.name) throw new Error('Member name is required.');
  const res = await adminApiRequest({
    url,
    adminKey,
    path: '/api/admin/members',
    method: 'POST',
    body: payload,
    fetchFn,
  });
  const inviteUri = String(res.inviteUri || '').trim();
  if (inviteUri && !/^agyfam:\/\/join\?d=[A-Za-z0-9_-]{8,4096}$/.test(inviteUri)) {
    throw new Error('Server returned an invalid invite URI format.');
  }
  const joinCommand = inviteUri ? `npm i -g agy-family && agy-family join "${inviteUri}"` : '';
  return { ...res, inviteUri, joinCommand };
}

export async function createAdditionalDeviceInvite({
  url,
  adminKey,
  memberId,
  label = '',
  fetchFn = globalThis.fetch,
}) {
  const id = String(memberId || '').trim();
  if (!id) throw new Error('Member ID is required.');
  const res = await adminApiRequest({
    url,
    adminKey,
    path: `/api/admin/members/${encodeURIComponent(id)}/device-invite`,
    method: 'POST',
    body: label ? { label: String(label).trim().slice(0, 48) } : {},
    fetchFn,
  });
  const inviteUri = String(res.inviteUri || '').trim();
  if (inviteUri && !/^agyfam:\/\/join\?d=[A-Za-z0-9_-]{8,4096}$/.test(inviteUri)) {
    throw new Error('Server returned an invalid invite URI format.');
  }
  const joinCommand = inviteUri ? `npm i -g agy-family && agy-family join "${inviteUri}"` : '';
  return { ...res, inviteUri, joinCommand };
}

export async function deployToCloudflare({
  packageRoot,
  home = homedir(),
  workerName = '',
  databaseName = '',
  databaseId = '',
  boardTitle = '',
  adminKey = '',
  rotateKey = false,
  dryRun = false,
  version = AGY_FAMILY_VERSION,
  execFn = createDefaultWranglerRunner(),
  fetchFn = globalThis.fetch,
  log = console.log,
} = {}) {
  const reg = readHostsRegistry({ home });
  const requestedWorker = workerName ? sanitizeWorkerName(workerName) : '';
  const activeHost = resolveHostEntry('', { home });
  const matchedHost = requestedWorker
    ? reg.hosts.find(
        (h) =>
          (h.workerName && sanitizeWorkerName(h.workerName) === requestedWorker) ||
          h.id === requestedWorker,
      ) || null
    : activeHost;
  const existing = matchedHost || {};
  const finalWorkerName = requestedWorker || sanitizeWorkerName(existing.workerName || 'agy-family');
  const finalDbName = sanitizeWorkerName(
    databaseName || (existing.workerName === finalWorkerName ? existing.databaseName : '') || `${finalWorkerName}-db`,
    `${finalWorkerName}-db`,
  );
  const finalTitle = String(boardTitle || existing.boardTitle || 'Antigravity 家庭组').trim();

  const explicitAdminKey = String(adminKey || '').trim();
  const reusedKey = !rotateKey && !explicitAdminKey && existing.adminKey && (!existing.workerName || existing.workerName === finalWorkerName);
  const finalAdminKey = explicitAdminKey || (reusedKey ? existing.adminKey : generateAdminKey());
  const needSecretPut = Boolean(explicitAdminKey || rotateKey || !reusedKey);

  const initialDbId = String(
    databaseId || (existing.databaseName === finalDbName && existing.databaseId ? existing.databaseId : ''),
  ).trim();

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      workerName: finalWorkerName,
      databaseName: finalDbName,
      databaseId: initialDbId || '<will resolve or create>',
      boardTitle: finalTitle,
      willSetSecret: needSecretPut,
      reusedExistingHost: Boolean(existing.url),
      url: existing.url || `https://${finalWorkerName}.<your-subdomain>.workers.dev`,
    };
  }

  // Step 1/5: Cloudflare login check
  log('1/5 Checking Cloudflare Wrangler login...');
  const whoami = execFn(['whoami'], { cwd: process.cwd() });
  if (whoami.status !== 0) {
    log('    Not logged in yet — opening Cloudflare OAuth in your browser...');
    const loginRes = execFn(['login'], { cwd: process.cwd(), inheritStdio: true });
    if (loginRes.status !== 0) {
      throw new Error('Cloudflare login failed or was cancelled.');
    }
  }

  // Step 2/5: Provision or reuse D1 database
  let resolvedDbId = initialDbId;
  if (resolvedDbId) {
    log(`2/5 Reusing D1 database "${finalDbName}" (${resolvedDbId})...`);
  } else {
    log(`2/5 Provisioning D1 database "${finalDbName}"...`);
    const listRes = execFn(['d1', 'list', '--json'], { cwd: process.cwd() });
    if (listRes.status === 0) {
      const list = extractJsonFromCliOutput(listRes.stdout);
      if (Array.isArray(list)) {
        const hit = list.find((d) => d && d.name === finalDbName && d.uuid);
        if (hit) resolvedDbId = String(hit.uuid).trim();
      }
    }
    if (!resolvedDbId) {
      const createRes = execFn(['d1', 'create', finalDbName], { cwd: process.cwd() });
      const combined = `${createRes.stdout}\n${createRes.stderr}`;
      if (createRes.status !== 0) {
        throw new Error(`Failed to create D1 database "${finalDbName}": ${combined.trim().slice(0, 400)}`);
      }
      resolvedDbId = parseUuidFromText(combined);
    }
    if (!resolvedDbId) {
      throw new Error(`Could not resolve D1 database_id for "${finalDbName}".`);
    }
    log(`    D1 database_id: ${resolvedDbId}`);
  }

  // Step 3/5: Stage Worker workspace in private temp directory & apply D1 migrations
  const stageDir = mkdtempSync(join(tmpdir(), 'agy-family-deploy-'));
  try {
    chmodSync(stageDir, 0o700);
  } catch {
    // Ignore on non-POSIX filesystems.
  }
  try {
    const wranglerConfig = buildWranglerConfig({
      workerName: finalWorkerName,
      databaseName: finalDbName,
      databaseId: resolvedDbId,
      boardTitle: finalTitle,
    });
    stageWorkerWorkspace({ packageRoot, stageDir, wranglerConfig });

    log('3/5 Applying D1 database migrations...');
    const migRes = execFn(['d1', 'migrations', 'apply', 'DB', '--remote', '--force'], { cwd: stageDir });
    let deferredRuntimeMigrationSync = false;
    if (migRes.status !== 0) {
      const fullDetail = `${migRes.stdout}\n${migRes.stderr}`.trim();
      if (/duplicate column name/i.test(fullDetail)) {
        // Prior Web Deploy Hook / Workers Builds runs `wrangler deploy` without `d1 migrations apply`,
        // causing the Worker's runtime `ensureSchemaVersioned()` to add the new columns before Wrangler's
        // `d1_migrations` ledger recorded them. Defer full schema verification to the newly deployed Worker's
        // `/health` probe and then reconcile `d1_migrations` so subsequent CLI deploys stay clean.
        deferredRuntimeMigrationSync = true;
        log('    Runtime auto-migration detected on D1; verifying schema on Worker boot & syncing migration ledger...');
      } else {
        throw new Error(`D1 migration failed: ${fullDetail.slice(0, 500)}`);
      }
    }

    // Step 4/5: Deploy Worker first (so brand-new Workers exist before `secret put`)
    log(`4/5 Deploying Cloudflare Worker "${finalWorkerName}"...`);
    const deployRes = execFn(['deploy'], { cwd: stageDir });
    const deployOut = `${deployRes.stdout}\n${deployRes.stderr}`;
    if (deployRes.status !== 0) {
      throw new Error(`Wrangler deploy failed: ${deployOut.trim().slice(0, 500)}`);
    }
    const deployedUrl = parseDeployedWorkerUrl(deployOut) || String(existing.url || '').replace(/\/+$/, '');
    if (!deployedUrl) {
      throw new Error('Worker deployed, but could not parse the deployed *.workers.dev URL from Wrangler output.');
    }

    if (deferredRuntimeMigrationSync) {
      const targetVersion = String(version || AGY_FAMILY_VERSION).replace(/^v/i, '').trim();
      let verifiedHealth = false;
      let lastHealthReason = 'unreachable';
      for (let attempt = 0; attempt < 3; attempt++) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 10_000);
        try {
          const healthRes = await fetchFn(`${normalizeBaseUrl(deployedUrl)}/health`, {
            method: 'GET',
            redirect: 'error',
            signal: controller.signal,
          });
          if (!healthRes?.ok) {
            lastHealthReason = `HTTP ${healthRes?.status ?? 'unreachable'}`;
          } else {
            let healthJson = null;
            try {
              healthJson = await healthRes.json();
            } catch {}
            const liveVer = healthJson?.version ? String(healthJson.version).replace(/^v/i, '').trim() : '';
            if (healthJson?.ok === true && (!liveVer || !targetVersion || liveVer === targetVersion)) {
              verifiedHealth = true;
              break;
            }
            lastHealthReason = liveVer
              ? `warm isolate still serving v${liveVer} (expected v${targetVersion})`
              : 'invalid /health payload';
          }
        } catch (err) {
          lastHealthReason = err?.message || String(err);
        } finally {
          clearTimeout(timer);
        }
        if (attempt < 2) {
          await new Promise((r) => setTimeout(r, 600));
        }
      }
      if (!verifiedHealth) {
        throw new Error(
          `Worker deployed to ${deployedUrl}, but runtime D1 schema verification failed (${lastHealthReason}).`,
        );
      }
      const migDir = join(stageDir, 'packages', 'worker', 'migrations');
      const migFiles = existsSync(migDir)
        ? readdirSync(migDir)
            .filter((name) => /^[0-9]{4}_[A-Za-z0-9_]+\.sql$/.test(name))
            .sort()
        : [];
      if (migFiles.length > 0) {
        const valuesSql = migFiles.map((n) => `('${n}')`).join(', ');
        const syncSql =
          'CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL); ' +
          `INSERT OR IGNORE INTO d1_migrations (name) VALUES ${valuesSql};`;
        const syncRes = execFn(['d1', 'execute', 'DB', '--remote', '--command', syncSql], { cwd: stageDir });
        if (syncRes.status !== 0) {
          const syncDetail = `${syncRes.stdout}\n${syncRes.stderr}`.trim().slice(0, 400);
          throw new Error(`Failed to reconcile D1 migration ledger: ${syncDetail}`);
        }
      }
    }

    // Step 5/5: Set AGY_FAMILY_ADMIN_KEY secret (on first deploy / explicit key / rotate) + warm up models.dev 3-tier pricing
    if (needSecretPut) {
      log('5/5 Configuring AGY_FAMILY_ADMIN_KEY secret & syncing live models.dev pricing...');
      const secRes = execFn(['secret', 'put', 'AGY_FAMILY_ADMIN_KEY'], {
        cwd: stageDir,
        input: finalAdminKey,
      });
      if (secRes.status !== 0) {
        const detail = `${secRes.stdout}\n${secRes.stderr}`.trim().slice(0, 400);
        throw new Error(`Failed to set AGY_FAMILY_ADMIN_KEY secret: ${detail}`);
      }
    } else {
      log('5/5 Preserving existing AGY_FAMILY_ADMIN_KEY & syncing live models.dev pricing...');
    }

    if (needSecretPut && !existing.url) {
      try {
        await adminApiRequest({
          url: deployedUrl,
          adminKey: finalAdminKey,
          path: '/api/admin/settings',
          method: 'PATCH',
          body: { boardAccessMode: 'cli-only' },
          fetchFn,
          timeoutMs: 10_000,
        });
      } catch {
        // Non-fatal: manager can switch access mode anytime in Admin Console.
      }
    }

    let pricingSync = null;
    try {
      pricingSync = await adminApiRequest({
        url: deployedUrl,
        adminKey: finalAdminKey,
        path: '/api/admin/pricing-sync',
        method: 'POST',
        body: { source: 'auto' },
        fetchFn,
        timeoutMs: 12_000,
      });
    } catch {
      // Non-fatal: Worker falls back to calibrated built-in table and 6h Cron retries automatically.
    }

    const hostRecord = {
      id: finalWorkerName,
      name: finalWorkerName,
      provider: 'cloudflare',
      workerName: finalWorkerName,
      databaseName: finalDbName,
      databaseId: resolvedDbId,
      url: deployedUrl,
      adminKey: finalAdminKey,
      boardTitle: finalTitle,
      version,
      deployedAt: Date.now(),
    };
    const upserted = upsertHostEntry(hostRecord, { home, setActive: true });

    return {
      ok: true,
      ...upserted.entry,
      secretUpdated: needSecretPut,
      pricingSync,
      hostConfigPath: upserted.hostConfigPath,
      hostsRegistryPath: upserted.hostsRegistryPath,
      masterSync: upserted.masterSync,
    };
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

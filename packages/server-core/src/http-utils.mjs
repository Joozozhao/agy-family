// HTTP response builders, request parsers, cookie/session encoding,
// and shared SQL upsert helpers for server-core.

import { checkpointOnIncreaseSql } from './quota-boundary.mjs';
import { QUOTA_SOURCES, QUOTA_WINDOWS } from '../../core/src/quota-windows.mjs';
import { AGY_FAMILY_VERSION, RECENT_CLIENT_VERSIONS } from '../../core/src/version.mjs';
import { sha256Hex } from './crypto.mjs';

export const SERVER_VERSION = AGY_FAMILY_VERSION;
export { RECENT_CLIENT_VERSIONS };
export const MAX_DEVICES_PER_MEMBER = 8;
// Synthetic device_id holding historical usage buckets preserved after an admin removes a device.
export const ARCHIVED_DEVICE_ID = '__removed__';

export function formatShortDeviceTag(rawId) {
  const s = String(rawId || '').trim();
  return s ? `#${s.slice(-4)}` : '';
}

export function normalizeMinClientVersionSetting(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  if (/^latest$/i.test(trimmed)) return 'latest';
  const stripped = trimmed.replace(/^v/i, '');
  if (/^\d+\.\d+\.\d+$/.test(stripped) && stripped.length <= 24) return stripped;
  return null;
}

export function resolveEffectiveMinClientVersion(raw, serverVersion = SERVER_VERSION) {
  const normalized = normalizeMinClientVersionSetting(raw);
  if (!normalized) return '';
  if (normalized === 'latest') {
    return String(serverVersion || SERVER_VERSION).trim().replace(/^v/i, '');
  }
  return normalized;
}
export const MAX_TOKENS_PER_BUCKET = 500_000_000;
export const MAX_STEPS_PER_BUCKET = 50_000;
export const MAX_UNKNOWN_MODELS_PER_SYNC = 12;
export const BATCH_CHUNK_SIZE = 50;
export const TICKET_TOKEN_RE = /^agt_[a-f0-9]{32,96}$/;
export const SESSION_TOKEN_RE = /^ags_[a-f0-9]{32,96}$/;

export const ALLOWED_SETTINGS_KEYS = new Set([
  'boardTitle',
  'defaultDailyCapUsd',
  'defaultWeeklyCapUsd',
  'defaultCycleCapUsd',
  'cycleResetDay',
  'warnPct',
  'offlineAlertHours',
  'syncIntervalSeconds',
  'timezoneOffsetMin',
  'creditsPerUsd',
  'poolTotalCredits',
  'monthlyPlanCost',
  'monthlyPlanCurrency',
  'billingEnabled',
  'customPricing',
  'quotaMultipliers',
  'webhookUrl',
  'webhookType',
  'boardAccessMode',
  'boardViewKey',
  'maskPublicEmail',
  'maskPublicIp',
  'cleanModeConfig',
  'minClientVersion',
  'overQuotaAction',
  'autoLockRequireFullSync',
  'unlimitedQuotaPools',
  'deployHookUrl',
  'deployHookToken',
]);

export const DEFAULT_CLEAN_MODE_CONFIG = Object.freeze({
  kpiMaster: true,
  kpiTotal: false,
  kpiQuota: false,
  kpiCache: false,
  ribbon: true,
  chart: false,
  models: false,
  banners: false,
  footer: false,
});

export function normalizeCleanModeConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = {};
  for (const [k, def] of Object.entries(DEFAULT_CLEAN_MODE_CONFIG)) {
    out[k] = typeof src[k] === 'boolean' ? src[k] : def;
  }
  return out;
}

export const SESSION_COOKIE_NAME = 'agf_session';
export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const SESSION_TTL_SEC = 7 * 24 * 60 * 60;

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function parseCookieValue(request, name) {
  const header = request.headers.get('cookie') || '';
  if (!header) return '';
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return part.slice(idx + 1).trim();
      }
    }
  }
  return '';
}

export function isHttpsRequest(request, url, publicBaseUrl = '') {
  if (url.protocol === 'https:') return true;
  const proto = (request.headers.get('x-forwarded-proto') || '').split(',')[0].trim().toLowerCase();
  if (proto === 'https') return true;
  if (String(publicBaseUrl || '').trim().toLowerCase().startsWith('https://')) return true;
  return false;
}

export function buildSessionCookie(value, request, url, maxAgeSec = SESSION_TTL_SEC, publicBaseUrl = '') {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`,
  ];
  if (isHttpsRequest(request, url, publicBaseUrl)) parts.push('Secure');
  return parts.join('; ');
}

export function safeDecodeURIComponent(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, 'Malformed URL path encoding.');
  }
}

export function encodeSessionSnapshot({ memberTokenHash = null, adminKeyHash = null, scope = 'member' }) {
  if (scope === 'admin' || scope === 'viewer') {
    if (!adminKeyHash) return null;
    return memberTokenHash ? `${memberTokenHash}|admin:${adminKeyHash}` : `admin:${adminKeyHash}`;
  }
  return memberTokenHash || null;
}

export function parseSessionSnapshot(snapshot) {
  const raw = String(snapshot || '');
  if (!raw) return { memberTokenHash: null, adminKeyHash: null };
  if (raw.startsWith('admin:')) {
    return { memberTokenHash: null, adminKeyHash: raw.slice(6) || null };
  }
  const idx = raw.indexOf('|admin:');
  if (idx >= 0) {
    return {
      memberTokenHash: raw.slice(0, idx) || null,
      adminKeyHash: raw.slice(idx + 7) || null,
    };
  }
  return { memberTokenHash: raw, adminKeyHash: null };
}

export function renderTicketErrorHtml(title, detail) {
  const escHtml = (s) =>
    String(s || '')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;');
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escHtml(title)}</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f7f7f4;color:#26251e;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;padding:24px}.card{max-width:420px;width:100%;background:#fff;border:1px solid rgba(38,37,30,.12);border-radius:12px;padding:24px;box-shadow:0 8px 24px rgba(38,37,30,.06)}h1{margin:0 0 8px;font-size:17px;font-weight:600}p{margin:0 0 14px;font-size:13px;line-height:1.6;color:#626058}code{display:block;padding:10px 12px;border-radius:8px;background:#f2f1ed;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px;color:#26251e;margin-bottom:14px}a{display:inline-block;padding:7px 14px;border-radius:8px;background:#26251e;color:#fff;text-decoration:none;font-size:12.5px;font-weight:500}</style></head><body><div class="card"><h1>${escHtml(title)}</h1><p>${escHtml(detail)}</p><code>agy-family open</code><a href="/">返回看板首页</a></div></body></html>`;
}

export function parseQuotaPctInput(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'string' && val.trim() === '') return null;
  const n = Number(val);
  if (!Number.isFinite(n) || n < 0) return null;
  if (n === 0) return 0;
  return Math.max(0.1, Math.min(100, Math.round(n * 10) / 10));
}

export function maskEmailHintServer(cleanEmail) {
  const at = cleanEmail.indexOf('@');
  if (at <= 0) return '';
  const local = cleanEmail.slice(0, at);
  const domain = cleanEmail.slice(at + 1);
  if (local.length <= 1) return `***@${domain}`;
  if (local.length === 2) return `${local[0]}***@${domain}`;
  return `${local.slice(0, 2)}***@${domain}`;
}

export async function parseMemberEmailInput(rawVal) {
  if (rawVal === undefined) return { action: 'keep' };
  if (rawVal === null) return { action: 'clear', hash: null, email: null, hint: null };
  const s = String(rawVal).trim().toLowerCase();
  if (!s || s === '-' || s === 'clear' || s === 'unbind' || s === 'none') {
    return { action: 'clear', hash: null, email: null, hint: null };
  }
  if (/^[a-f0-9]{64}$/.test(s)) {
    return { action: 'set', hash: s, email: null, hint: 'sha256:***' };
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) {
    throw new HttpError(400, 'Invalid Google Family email format (e.g. alice@gmail.com, or "-" to unbind).');
  }
  const hash = await sha256Hex(s);
  return { action: 'set', hash, email: s, hint: maskEmailHintServer(s) };
}

// The Fetch spec forbids a body on 101/204/205/304 responses: constructing one throws
// "Response with null body status ... cannot have a body". Cloudflare turns that throw into
// a bare 1101, so null-body statuses must never serialize their JSON payload.
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

export async function findActiveMemberByTokenHash(db, tokenHash, columns = null) {
  const plainCols = Array.isArray(columns) && columns.length > 0 ? columns.join(', ') : '*';
  const aliasedCols = Array.isArray(columns) && columns.length > 0 ? columns.map((c) => `m.${c}`).join(', ') : 'm.*';
  try {
    return await db.get(
      `SELECT ${plainCols} FROM members WHERE token_hash = ? AND active = 1
       UNION ALL
       SELECT ${aliasedCols} FROM member_tokens mt
       JOIN members m ON m.id = mt.member_id
       WHERE mt.token_hash = ? AND m.active = 1
       LIMIT 1`,
      [tokenHash, tokenHash],
    );
  } catch (err) {
    if (!/no such table:\s*member_tokens/i.test(String(err?.message || err || ''))) throw err;
    return db.get(`SELECT ${plainCols} FROM members WHERE token_hash = ? AND active = 1`, [tokenHash]);
  }
}

export function isSameOriginOnlyPath(path) {
  const p = String(path || '').replace(/\/+$/, '') || '/';
  return (
    p === '/api/admin' ||
    p.startsWith('/api/admin/') ||
    p === '/api/auth' ||
    p.startsWith('/api/auth/') ||
    p === '/api/member/status'
  );
}

export function jsonRes(body, status = 200, extraHeaders = {}, { allowCors = true } = {}) {
  const isNullBody = NULL_BODY_STATUSES.has(status);
  const headers = {
    ...(isNullBody ? {} : { 'Content-Type': 'application/json; charset=utf-8' }),
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  };
  if (allowCors) {
    headers['Access-Control-Allow-Origin'] = '*';
    headers['Access-Control-Allow-Headers'] = 'Content-Type, Authorization, X-View-Key, If-None-Match';
    headers['Access-Control-Allow-Methods'] = 'GET, HEAD, POST, OPTIONS';
    headers['Access-Control-Expose-Headers'] = 'ETag';
  }
  if (isNullBody) {
    return new Response(null, { status, headers });
  }
  return new Response(JSON.stringify(body), { status, headers });
}

export function adminJsonRes(body, status = 200, extraHeaders = {}) {
  return jsonRes(body, status, extraHeaders, { allowCors: false });
}

export function htmlRes(html, status = 200, { externalAssets = false } = {}) {
  const csp = externalAssets
    ? "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
    : "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': csp,
    },
  });
}

export function extractClientIp(request) {
  const cfIp = request.headers.get('cf-connecting-ip');
  if (cfIp) return cfIp.trim().slice(0, 64);
  const xff = request.headers.get('x-forwarded-for');
  if (xff) return xff.split(',')[0].trim().slice(0, 64);
  const xri = request.headers.get('x-real-ip');
  if (xri) return xri.trim().slice(0, 64);
  return 'local';
}

export function extractClientGeo(request) {
  const cf = request && typeof request === 'object' && request.cf && typeof request.cf === 'object' ? request.cf : null;
  const country = String(cf?.country || request.headers.get('cf-ipcountry') || '')
    .trim()
    .toUpperCase()
    .slice(0, 8);
  const city = String(cf?.city || '')
    .trim()
    .slice(0, 48);
  return {
    country: country && country !== 'XX' && country !== 'T1' ? country : '',
    city,
  };
}

export function normalizeClientPlatform(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  if (s === 'darwin' || s === 'macos' || s === 'mac') return 'macOS';
  if (s === 'win32' || s === 'windows' || s === 'win') return 'Windows';
  if (s === 'linux') return 'Linux';
  return '';
}

export async function readJsonBody(request, maxBytes = 512 * 1024) {
  const contentLengthHeader = request.headers.get('content-length');
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new HttpError(413, 'Request payload too large.');
    }
  }
  let text = '';
  if (request.body && typeof request.body.getReader === 'function') {
    const reader = request.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new HttpError(413, 'Request payload too large.');
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock?.();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }
    text = new TextDecoder().decode(merged);
  } else {
    text = await request.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      throw new HttpError(413, 'Request payload too large.');
    }
  }
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'Malformed JSON body.');
  }
}

export function extractBearer(request) {
  const auth = request.headers.get('authorization') || '';
  const m = auth.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : '';
}

export function inferPublicOrigin(request, configBaseUrl) {
  if (configBaseUrl) return String(configBaseUrl).replace(/\/+$/, '');
  const u = new URL(request.url);
  return `${u.protocol}//${u.host}`;
}

export async function runBatchedWrites(db, statements) {
  if (!statements.length) return;
  if (typeof db.batch === 'function') {
    for (let i = 0; i < statements.length; i += BATCH_CHUNK_SIZE) {
      await db.batch(statements.slice(i, i + BATCH_CHUNK_SIZE));
    }
    return;
  }
  for (const s of statements) {
    await db.run(s.sql, s.params);
  }
}

export async function runBatchRead(db, statements = []) {
  if (!Array.isArray(statements) || statements.length === 0) return [];
  if (typeof db.batchRead === 'function') {
    try {
      const rowsList = await db.batchRead(statements);
      if (Array.isArray(rowsList) && rowsList.length === statements.length) {
        return rowsList.map((r) => (Array.isArray(r) ? r : []));
      }
    } catch (err) {
      if (!/no such (table|column)/i.test(String(err?.message || err || ''))) {
        throw err;
      }
      // Fall back to per-statement execution so minimal/pre-migration fixture DBs can
      // gracefully skip optional tables without masking real database errors.
    }
  }
  const out = [];
  for (const s of statements) {
    try {
      const rows = await db.all(s.sql, s.params || []);
      out.push(Array.isArray(rows) ? rows : []);
    } catch (err) {
      if (s.optional && /no such (table|column)/i.test(String(err?.message || err || ''))) {
        out.push([]);
      } else {
        throw err;
      }
    }
  }
  return out;
}

// Requests can read the same old version and commit in either order. Compare
// numeric components at write time too (0.7.10 > 0.7.9). Only constant SQL
// column names are interpolated here. The common equal-version case is cheap.
function versionCanAdvance(column) {
  const tuple = ref => {
    const major = `ltrim(${ref}, ' vV')`;
    const minor = `substr(${major}, instr(${major}, '.') + 1)`;
    const patch = `substr(${minor}, instr(${minor}, '.') + 1)`;
    return `(CAST(${major} AS INTEGER), CAST(${minor} AS INTEGER), CAST(${patch} AS INTEGER))`;
  };
  const incoming = 'excluded.' + column;
  return `CASE WHEN ${column} IS NULL OR ${column} = ${incoming} THEN 1
    WHEN ltrim(${column}, ' vV') NOT GLOB '[0-9]*.[0-9]*.[0-9]*' THEN 1
    WHEN ltrim(${incoming}, ' vV') NOT GLOB '[0-9]*.[0-9]*.[0-9]*' THEN 0
    ELSE ${tuple(incoming)} >= ${tuple(column)} END`;
}

export const UPSERT_SUCCESSFUL_VERSION_SQL = `INSERT INTO device_version_state (member_id, device_id, success_version, success_at)
  VALUES (?, ?, ?, ?) ON CONFLICT(member_id, device_id) DO UPDATE SET
    success_version=excluded.success_version, success_at=excluded.success_at
  WHERE block_revision=? AND excluded.success_at > COALESCE(blocked_at,0)
    AND excluded.success_at >= COALESCE(success_at,0) AND ${versionCanAdvance('success_version')}`;

export const UPSERT_MEMBER_DEVICE_SQL = `INSERT INTO member_devices
  (member_id, device_id, platform, client_kind, client_version, last_ip, last_country, last_city, last_seen_at, first_seen_at, downgraded_at, retired_at)
 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
 ON CONFLICT (member_id, device_id)
 DO UPDATE SET
   platform = CASE WHEN excluded.platform != '' THEN excluded.platform ELSE member_devices.platform END,
   client_kind = excluded.client_kind,
   client_version = CASE WHEN excluded.client_version != '' AND ${versionCanAdvance('client_version')}
     THEN excluded.client_version ELSE member_devices.client_version END,
   last_ip = CASE WHEN excluded.last_ip != '' AND excluded.last_ip != 'local' THEN excluded.last_ip ELSE COALESCE(member_devices.last_ip, excluded.last_ip) END,
   last_country = CASE WHEN excluded.last_country != '' THEN excluded.last_country ELSE member_devices.last_country END,
   last_city = CASE WHEN excluded.last_city != '' THEN excluded.last_city ELSE member_devices.last_city END,
   last_seen_at = excluded.last_seen_at,
   downgraded_at = COALESCE(member_devices.downgraded_at, excluded.downgraded_at),
   retired_at = NULL`;

// Keep one row per scope. A late Claude measurement may be newer for Claude
// even when a newer Gemini write has already advanced the row's observed_at.
const quotaColumns = QUOTA_WINDOWS.flatMap(({ column }) =>
  ['pct', 'reset_at', 'observed_at', 'provider', 'verified'].map(suffix => column + '_' + suffix));
const quotaFields = ['scope', 'member_id', 'account_label', 'plan_tier', ...quotaColumns, 'source', 'observed_at', 'updated_at'];
const newerQuotaRow = "(excluded.observed_at >= subscription_quotas.observed_at OR excluded.source = 'manual')";
const windowGuards = QUOTA_WINDOWS.map(({ column }) =>
  `(excluded.${column}_pct IS NOT NULL AND (subscription_quotas.${column}_pct IS NULL
    OR excluded.${column}_observed_at >= COALESCE(subscription_quotas.${column}_observed_at, subscription_quotas.observed_at)
    OR excluded.source = 'manual'))`);
const windowUpdates = QUOTA_WINDOWS.flatMap(({ column }, i) =>
  ['pct', 'reset_at', 'observed_at', 'provider', 'verified'].map(suffix => {
    const key = column + '_' + suffix;
    // Freeze the old row metadata before a partial upload changes its shared fields.
    const legacy = {
      observed_at: 'subscription_quotas.observed_at',
      provider: `CASE WHEN subscription_quotas.source IN ('manual','${QUOTA_SOURCES.join("','")}') THEN subscription_quotas.source ELSE 'sync' END`,
      verified: "CASE WHEN subscription_quotas.source = 'sync-unbound' THEN 0 ELSE 1 END",
    }[suffix];
    const previous = legacy
      ? `CASE WHEN subscription_quotas.${column}_pct IS NOT NULL THEN COALESCE(subscription_quotas.${key}, ${legacy}) END`
      : 'subscription_quotas.' + key;
    return `${key} = CASE WHEN ${windowGuards[i]} THEN excluded.${key} ELSE ${previous} END`;
  }));

export const UPSERT_SUBSCRIPTION_QUOTA_SQL = `INSERT INTO subscription_quotas
  (${quotaFields.join(', ')}) VALUES (${quotaFields.map(() => '?').join(', ')})
 ON CONFLICT (scope) DO UPDATE SET
   member_id = COALESCE(excluded.member_id, subscription_quotas.member_id),
   account_label = CASE WHEN ${newerQuotaRow} AND excluded.account_label != '' THEN excluded.account_label ELSE subscription_quotas.account_label END,
   plan_tier = CASE WHEN ${newerQuotaRow} AND excluded.plan_tier != '' THEN excluded.plan_tier ELSE subscription_quotas.plan_tier END,
   ${windowUpdates.join(',\n   ')},
   source = CASE WHEN ${newerQuotaRow} THEN excluded.source ELSE subscription_quotas.source END,
   observed_at = MAX(excluded.observed_at, subscription_quotas.observed_at),
   updated_at = excluded.updated_at
 WHERE ${windowGuards.join(' OR ')}`;

export function buildSubscriptionQuotaParams(scope, memberId, norm, now) {
  return [
    scope, memberId || null, norm.accountLabel || '', norm.planTier || '',
    ...QUOTA_WINDOWS.flatMap(({ id, field }) => {
      const pct = norm[field + 'Pct'];
      if (pct == null) return [null, null, null, null, null];
      return [pct, norm[field + 'ResetAt'], norm.windowObservedAt[id],
        norm.source === 'manual' ? 'manual' : norm.windowSource[id], norm.verified ? 1 : 0];
    }),
    norm.source || 'sync', norm.observedAt || now, now,
  ];
}

// Monotonic High-Water Mark upsert: previously reported tokens/steps/USD for a given
// (member, device, hour, source, model) can NEVER be rolled back downward by deleting
// or tampering with local conversation DBs.
export const UPSERT_BUCKET_SQL = `INSERT INTO usage_buckets
  (member_id, device_id, bucket_hour_ms, source, model, input_tokens, output_tokens, cache_read_tokens, thinking_tokens, steps, est_usd, updated_at)
 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
 ON CONFLICT (member_id, device_id, bucket_hour_ms, source, model)
 DO UPDATE SET
   quota_checkpoints = ${checkpointOnIncreaseSql},
   input_tokens = MAX(usage_buckets.input_tokens, excluded.input_tokens),
   output_tokens = MAX(usage_buckets.output_tokens, excluded.output_tokens),
   cache_read_tokens = MAX(usage_buckets.cache_read_tokens, excluded.cache_read_tokens),
   thinking_tokens = MAX(usage_buckets.thinking_tokens, excluded.thinking_tokens),
   steps = MAX(usage_buckets.steps, excluded.steps),
   est_usd = MAX(usage_buckets.est_usd, excluded.est_usd),
   updated_at = MAX(usage_buckets.updated_at, excluded.updated_at)
 WHERE
   excluded.input_tokens > usage_buckets.input_tokens OR
   excluded.output_tokens > usage_buckets.output_tokens OR
   excluded.cache_read_tokens > usage_buckets.cache_read_tokens OR
   excluded.thinking_tokens > usage_buckets.thinking_tokens OR
   excluded.steps > usage_buckets.steps`;

// One-time controlled overwrite for a verified scanner migration.
export const REBASELINE_BUCKET_SQL = `INSERT INTO usage_buckets
  (member_id, device_id, bucket_hour_ms, source, model, input_tokens, output_tokens, cache_read_tokens, thinking_tokens, steps, est_usd, updated_at)
 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
 ON CONFLICT (member_id, device_id, bucket_hour_ms, source, model)
 DO UPDATE SET
   quota_checkpoints = NULL,
   input_tokens = excluded.input_tokens,
   output_tokens = excluded.output_tokens,
   cache_read_tokens = excluded.cache_read_tokens,
   thinking_tokens = excluded.thinking_tokens,
   steps = excluded.steps,
   est_usd = excluded.est_usd,
   updated_at = excluded.updated_at`;

// The row guard survives interrupted uploads. Recheck the device and original
// counters at write time so a stale request cannot replace a concurrent sync.
export const REBASELINE_NATIVE_BUCKET_SQL = REBASELINE_BUCKET_SQL + `,
   native_forks_fixed = 1
 WHERE usage_buckets.native_forks_fixed = 0
   AND usage_buckets.source IN ('desktop','cli')
   AND usage_buckets.steps = ? AND usage_buckets.input_tokens = ? AND usage_buckets.output_tokens = ?
   AND usage_buckets.cache_read_tokens = ? AND usage_buckets.thinking_tokens = ?
   AND EXISTS (SELECT 1 FROM device_odometers d WHERE d.member_id = excluded.member_id
     AND d.device_id = excluded.device_id AND d.native_forks_fixed = 0)`;

export const UPSERT_ODOMETER_SQL = `INSERT INTO device_odometers
  (member_id, device_id, max_db_files, max_all_time_steps, max_all_time_tokens, last_db_files, last_all_time_steps, last_all_time_tokens, last_nonzero_at, session_watermarks_json, updated_at)
 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
 ON CONFLICT (member_id, device_id)
 DO UPDATE SET
   max_db_files = MAX(device_odometers.max_db_files, excluded.max_db_files),
   max_all_time_steps = MAX(device_odometers.max_all_time_steps, excluded.max_all_time_steps),
   max_all_time_tokens = MAX(device_odometers.max_all_time_tokens, excluded.max_all_time_tokens),
   last_db_files = excluded.last_db_files,
   last_all_time_steps = excluded.last_all_time_steps,
   last_all_time_tokens = excluded.last_all_time_tokens,
   last_nonzero_at = COALESCE(excluded.last_nonzero_at, device_odometers.last_nonzero_at),
   session_watermarks_json = COALESCE(excluded.session_watermarks_json, device_odometers.session_watermarks_json),
   updated_at = excluded.updated_at`;

// Used once when a device upgrades past a scanner deduplication fix (e.g. <= 0.7.7 -> >= 0.7.8
// t3code/acp fork dedup) with no DB files deleted, so future syncs measure from the deduplicated baseline.
export const REBASELINE_ODOMETER_SQL = `INSERT INTO device_odometers
  (member_id, device_id, max_db_files, max_all_time_steps, max_all_time_tokens, last_db_files, last_all_time_steps, last_all_time_tokens, last_nonzero_at, session_watermarks_json, updated_at)
 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
 ON CONFLICT (member_id, device_id)
 DO UPDATE SET
   max_db_files = MAX(device_odometers.max_db_files, excluded.max_db_files),
   max_all_time_steps = excluded.max_all_time_steps,
   max_all_time_tokens = excluded.max_all_time_tokens,
   last_db_files = excluded.last_db_files,
   last_all_time_steps = excluded.last_all_time_steps,
   last_all_time_tokens = excluded.last_all_time_tokens,
   last_nonzero_at = COALESCE(excluded.last_nonzero_at, device_odometers.last_nonzero_at),
   session_watermarks_json = COALESCE(excluded.session_watermarks_json, device_odometers.session_watermarks_json),
   updated_at = excluded.updated_at`;

// Complete the native migration only if no newer sync has raised the high-water marks.
export const REBASELINE_NATIVE_ODOMETER_SQL = REBASELINE_ODOMETER_SQL + `,
   native_forks_fixed = 1
 WHERE device_odometers.native_forks_fixed = 0
   AND device_odometers.max_db_files = ?
   AND device_odometers.max_all_time_steps = ?
   AND device_odometers.max_all_time_tokens = ?`;

// Used once when a bound device upgrades from <= 0.7.11 to >= 0.7.12 and skips Orca by default,
// resetting max_db_files as well so future benign single-chat cleanups do not trip the old Orca-inclusive peak.
export const REBASELINE_ODOMETER_FULL_SQL = `INSERT INTO device_odometers
  (member_id, device_id, max_db_files, max_all_time_steps, max_all_time_tokens, last_db_files, last_all_time_steps, last_all_time_tokens, last_nonzero_at, session_watermarks_json, updated_at)
 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
 ON CONFLICT (member_id, device_id)
 DO UPDATE SET
   max_db_files = excluded.max_db_files,
   max_all_time_steps = excluded.max_all_time_steps,
   max_all_time_tokens = excluded.max_all_time_tokens,
   last_db_files = excluded.last_db_files,
   last_all_time_steps = excluded.last_all_time_steps,
   last_all_time_tokens = excluded.last_all_time_tokens,
   last_nonzero_at = COALESCE(excluded.last_nonzero_at, device_odometers.last_nonzero_at),
   session_watermarks_json = COALESCE(excluded.session_watermarks_json, device_odometers.session_watermarks_json),
   updated_at = excluded.updated_at`;

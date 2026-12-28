import { deviceVersionReports } from './version-reports.mjs';
import { USAGE_SOURCES } from '../../core/src/usage-sources.mjs';
// Framework-free Web Standard Fetch API server shared across Cloudflare Workers (D1)
// and Docker / Node.js (built-in node:sqlite).

import { sha256Hex } from './crypto.mjs';
import {
  HttpError,
  htmlRes,
  isHttpsRequest,
  isSameOriginOnlyPath,
  jsonRes,
  resolveEffectiveMinClientVersion,
  safeDecodeURIComponent,
  SERVER_VERSION,
} from './http-utils.mjs';
import { handleAdminRoute } from './routes/admin.mjs';
import { createAuthHelpers, handleAuthRoute } from './routes/auth.mjs';
import { handleSyncRoute } from './routes/sync.mjs';
import { checkLatestRelease } from './release-check.mjs';
import { ensureSchemaVersioned, pruneStaleRecords } from './schema.mjs';
import {
  buildAdminQuotaHistory,
  buildBoardCsv,
  buildBoardPayload,
  buildMemberDetailPayload,
  checkOfflineMembersAndAlert,
  computeInverseQuotaAllocation,
  computeMonthlyPoolShares,
  evaluateQuotaProgress,
  getPeriodWindow,
  loadSettings,
  recordWeeklyPoolSnapshots,
  resolveFamilyQuotas,
  syncServerPricingCache,
} from './stats.mjs';
import { FAVICON_SVG, renderDashboardCss, renderDashboardHtml, renderDashboardJs } from './ui.mjs';

function ifNoneMatchHits(request, etag) {
  const raw = request.headers.get('if-none-match');
  if (!raw || !etag) return false;
  const target = etag.replace(/^W\//i, '').trim();
  return raw
    .split(',')
    .map((part) => part.trim())
    .some((part) => part === '*' || part.replace(/^W\//i, '').trim() === target);
}

async function computeBoardEtag(payload, now) {
  const bucket30s = Math.floor(now / 30_000);
  const canonical = JSON.stringify(payload, (key, val) => {
    if (key === 'generatedAt' || key === 'endMs' || key === 'windowEndMs') return bucket30s;
    if (typeof val === 'number' && key.endsWith('ResetInMs')) return Math.floor(val / 60_000);
    return val;
  });
  const digest = await sha256Hex(canonical);
  return `W/"agf-${digest.slice(0, 24)}"`;
}

export { SERVER_VERSION };

const BOARD_CACHE_MAX_ENTRIES = 24;
const boardCacheByDb = new WeakMap();

function getBoardCache(db) {
  const key = db?.d1Ref || db;
  if (!key || typeof key !== 'object') return null;
  let cache = boardCacheByDb.get(key);
  if (!cache) {
    cache = new Map();
    boardCacheByDb.set(key, cache);
  }
  return cache;
}

function invalidateBoardCache(db) {
  const key = db?.d1Ref || db;
  if (!key || typeof key !== 'object') return;
  const cache = boardCacheByDb.get(key);
  if (cache) cache.clear();
}

export function createApp({
  db,
  adminKey = '',
  publicBaseUrl = '',
  envDefaults = {},
  runtime = 'node',
  serverVersion = SERVER_VERSION,
  fetchFn = globalThis.fetch,
  nowFn = () => Date.now(),
  autoMigrate = true,
  boardCacheTtlMs = runtime === 'cloudflare-workers' ? 60_000 : 0,
  authRateLimit = { maxFailures: 5, windowMs: 120_000, lockMs: 60_000 },
} = {}) {
  let migrated = false;
  const auth = createAuthHelpers({ db, adminKey, publicBaseUrl, authRateLimit });
  const ctx = { db, adminKey, publicBaseUrl, envDefaults, runtime, serverVersion, fetchFn, auth };

  async function initIfNeeded() {
    if (autoMigrate && !migrated) {
      await ensureSchemaVersioned(db);
      migrated = true;
    }
  }

  return async function fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const isHead = request.method === 'HEAD';
    const isGetOrHead = request.method === 'GET' || isHead;
    const reqIsHttps = isHttpsRequest(request, url, publicBaseUrl);
    const withTransportHeaders = (res) => {
      if (reqIsHttps && res && res.headers && !res.headers.has('Strict-Transport-Security')) {
        try {
          res.headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
        } catch {
          // Ignore immutable header sets on synthetic responses.
        }
      }
      if (isHead && res && res.body !== null) {
        return new Response(null, { status: res.status, headers: res.headers });
      }
      return res;
    };

    if (request.method === 'OPTIONS') {
      return withTransportHeaders(jsonRes(null, 204, {}, { allowCors: !isSameOriginOnlyPath(path) }));
    }

    try {
      await initIfNeeded();
    } catch (err) {
      console.error('[agy-family] init failed', err);
      return withTransportHeaders(
        jsonRes(
          { error: '数据库初始化失败，请稍后重试' },
          503,
          { 'Retry-After': '5' },
          { allowCors: !isSameOriginOnlyPath(path) },
        ),
      );
    }
    const now = nowFn();

    const handleRequest = async () => {
      // Health check
      if (isGetOrHead && path === '/health') {
        return jsonRes({ ok: true, version: serverVersion, runtime, time: now });
      }

      // Lightweight isolate-cached latest release check (zero D1 writes)
      if (isGetOrHead && path === '/api/release/latest') {
        const settings = await loadSettings(db, envDefaults, { includePricing: false });
        const access = await auth.requireBoardAccess(request, url, settings, now);
        if (!access.ok) return access.response;
        const force = url.searchParams.get('force') === '1' && Boolean(access.viewer?.isAdmin);
        const rel = await checkLatestRelease({
          currentVersion: serverVersion,
          fetchFn,
          now,
          force,
          disabled: Boolean(envDefaults.disableUpdateCheck),
        });
        const isAdmin = Boolean(access.viewer?.isAdmin);
        const hookUrl = isAdmin ? String(settings.deployHookUrl || '').trim() : '';
        let deployHookHost = '';
        if (hookUrl) {
          try {
            deployHookHost = new URL(hookUrl).hostname;
          } catch {}
        }
        return jsonRes(
          {
            ...rel,
            runtime,
            ...(isAdmin ? { deployHookConfigured: Boolean(hookUrl), deployHookHost } : {}),
          },
          200,
          {},
          { allowCors: settings.boardAccessMode !== 'cli-only' },
        );
      }

      // Favicon (SVG icon served at both /favicon.svg and /favicon.ico)
      if (isGetOrHead && (path === '/favicon.svg' || path === '/favicon.ico')) {
        return new Response(FAVICON_SVG, {
          status: 200,
          headers: {
            'Content-Type': 'image/svg+xml; charset=utf-8',
            'Cache-Control': 'public, max-age=86400',
            'X-Content-Type-Options': 'nosniff',
          },
        });
      }

      // Versioned immutable CSS & JS bundles (zero D1 reads!)
      const assetMatch = isGetOrHead ? path.match(/^\/assets\/app\.([A-Za-z0-9._-]+)\.(css|js)$/) : null;
      if (assetMatch) {
        const reqVer = assetMatch[1];
        const kind = assetMatch[2];
        const cleanVer = String(serverVersion || SERVER_VERSION).replace(/^v/i, '').trim();
        const etag = `W/"agf-${kind}-${cleanVer}"`;
        const cacheControl = reqVer === cleanVer ? 'public, max-age=31536000, immutable' : 'no-cache';
        const baseHeaders = {
          ETag: etag,
          Vary: 'Accept-Encoding',
          'Cache-Control': cacheControl,
          'Referrer-Policy': 'no-referrer',
          'X-Content-Type-Options': 'nosniff',
        };
        if (ifNoneMatchHits(request, etag)) {
          return new Response(null, { status: 304, headers: baseHeaders });
        }
        const body = kind === 'css' ? renderDashboardCss() : renderDashboardJs({ serverVersion: cleanVer });
        return new Response(body, {
          status: 200,
          headers: {
            ...baseHeaders,
            'Content-Type': kind === 'css' ? 'text/css; charset=utf-8' : 'application/javascript; charset=utf-8',
          },
        });
      }

      const authRes = await handleAuthRoute({ request, url, path, now, ctx });
      if (authRes) return authRes;

      // Dashboard Shell HTML (isolate-cached inline bundle by default; `?assets=external` enables external immutable bundles + strict script-src 'self')
      if (isGetOrHead && path === '/') {
        const settings = await loadSettings(db, envDefaults, { includePricing: false });
        const useExternal = url.searchParams.get('assets') === 'external';
        return htmlRes(
          renderDashboardHtml({ boardTitle: settings.boardTitle, serverVersion, externalAssets: useExternal }),
          200,
          { externalAssets: useExternal },
        );
      }

      // Board JSON
      if (isGetOrHead && path === '/api/board') {
        const settings = await loadSettings(db, envDefaults);
        const access = await auth.requireBoardAccess(request, url, settings, now);
        if (!access.ok) return access.response;
        const from = (url.searchParams.get('from') || '').trim();
        const to = (url.searchParams.get('to') || '').trim();
        const rawPeriod = url.searchParams.get('period');
        const period = ['today', 'yesterday', '7d', 'cycle', '30d', 'custom'].includes(rawPeriod)
          ? rawPeriod
          : from
            ? 'custom'
            : 'today';
        const source = USAGE_SOURCES.includes(url.searchParams.get('source'))
          ? url.searchParams.get('source')
          : 'all';
        const allowCors = settings.boardAccessMode !== 'cli-only';
        const useCache = Number(boardCacheTtlMs) > 0;
        const cache = useCache ? getBoardCache(db) : null;
        const viewerScope = access.viewer.isAdmin
          ? 'admin'
          : access.viewer.authenticated && access.viewer.memberId
            ? `member:${access.viewer.memberId}`
            : 'public';
        const cacheKey = `${period}|${from}|${to}|${source}|${viewerScope}|${settings.boardAccessMode}`;
        if (cache) {
          const hit = cache.get(cacheKey);
          if (hit && Math.abs(now - hit.cachedAt) < Number(boardCacheTtlMs)) {
            if (ifNoneMatchHits(request, hit.etag)) {
              return jsonRes(null, 304, { ETag: hit.etag, Vary: 'Accept-Encoding' }, { allowCors });
            }
            return jsonRes(hit.payload, 200, { ETag: hit.etag, Vary: 'Accept-Encoding' }, { allowCors });
          }
          if (hit) cache.delete(cacheKey);
        }
        const board = await buildBoardPayload(db, {
          period,
          from,
          to,
          source,
          envDefaults,
          now,
          preloadedSettings: settings,
        });
        const payload = { ...board, serverVersion, viewer: access.viewer };
        const effectiveMinClientVersion = resolveEffectiveMinClientVersion(settings.minClientVersion);
        if (effectiveMinClientVersion && access.viewer.authenticated && (access.viewer.isAdmin || access.viewer.memberId)) {
          const reports = await deviceVersionReports(db, effectiveMinClientVersion, access.viewer.isAdmin ? null : access.viewer.memberId);
          payload.members = board.members.map(m => reports.has(m.id) ? {
            ...m, updateDeviceCount: reports.get(m.id).filter(d => ['blocked', 'update'].includes(d.status)).length,
          } : m);
        }
        const etag = await computeBoardEtag(payload, now);
        if (cache) {
          if (cache.size >= BOARD_CACHE_MAX_ENTRIES) {
            const firstKey = cache.keys().next().value;
            if (firstKey !== undefined) cache.delete(firstKey);
          }
          cache.set(cacheKey, { cachedAt: now, etag, payload });
        }
        if (ifNoneMatchHits(request, etag)) {
          return jsonRes(null, 304, { ETag: etag, Vary: 'Accept-Encoding' }, { allowCors });
        }
        return jsonRes(payload, 200, { ETag: etag, Vary: 'Accept-Encoding' }, { allowCors });
      }

      // Board CSV Settlement Export
      if (isGetOrHead && path === '/api/board/export.csv') {
        const settings = await loadSettings(db, envDefaults);
        const access = await auth.requireBoardAccess(request, url, settings, now);
        if (!access.ok) return access.response;
        const from = (url.searchParams.get('from') || '').trim();
        const to = (url.searchParams.get('to') || '').trim();
        const rawPeriod = url.searchParams.get('period');
        const period = ['today', 'yesterday', '7d', 'cycle', '30d', 'custom'].includes(rawPeriod)
          ? rawPeriod
          : from
            ? 'custom'
            : 'cycle';
        const source = USAGE_SOURCES.includes(url.searchParams.get('source'))
          ? url.searchParams.get('source')
          : 'all';
        const board = await buildBoardPayload(db, {
          period,
          from,
          to,
          source,
          envDefaults,
          now,
          preloadedSettings: settings,
        });
        const csv = buildBoardCsv(board);
        const fileTag = period === 'custom' && board.window ? `${board.window.fromDate}_${board.window.toDate}` : period;
        return new Response(csv, {
          status: 200,
          headers: {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': `attachment; filename="agy-family-${fileTag}.csv"`,
            'Cache-Control': 'no-store',
            'Referrer-Policy': 'no-referrer',
            'X-Content-Type-Options': 'nosniff',
          },
        });
      }

      // Per-Member Drill-Down Detail
      const boardMemberMatch = path.match(/^\/api\/board\/member\/([^/]+)$/);
      if (isGetOrHead && boardMemberMatch) {
        const settings = await loadSettings(db, envDefaults);
        const access = await auth.requireBoardAccess(request, url, settings, now);
        if (!access.ok) return access.response;
        const memberId = safeDecodeURIComponent(boardMemberMatch[1]);
        const from = (url.searchParams.get('from') || '').trim();
        const to = (url.searchParams.get('to') || '').trim();
        const rawPeriod = url.searchParams.get('period');
        const period = ['today', 'yesterday', '7d', 'cycle', '30d', 'custom'].includes(rawPeriod)
          ? rawPeriod
          : from
            ? 'custom'
            : 'today';
        const detail = await buildMemberDetailPayload(db, memberId, {
          period,
          from,
          to,
          envDefaults,
          now,
          preloadedSettings: settings,
        });
        if (!detail) return jsonRes({ error: 'Member not found.' }, 404, {}, { allowCors: settings.boardAccessMode !== 'cli-only' });
        const effectiveMin = resolveEffectiveMinClientVersion(settings.minClientVersion);
        if (access.viewer.authenticated && (access.viewer.isAdmin || access.viewer.memberId === memberId)) {
          detail.versionReports = (await deviceVersionReports(db, effectiveMin, memberId)).get(memberId) || [];
          if (!effectiveMin || !detail.versionReports.some((r) => r.status === 'blocked')) {
            detail.recentIntegrityEvents = detail.recentIntegrityEvents.filter((e) => e.kind !== 'version.blocked');
          }
        } else {
          detail.recentIntegrityEvents = detail.recentIntegrityEvents.filter((e) => e.kind !== 'version.blocked');
        }
        return jsonRes({ ...detail, serverVersion: SERVER_VERSION }, 200, {}, { allowCors: settings.boardAccessMode !== 'cli-only' });
      }

      const syncRes = await handleSyncRoute({ request, url, path, now, ctx });
      if (syncRes) {
        if (!isGetOrHead && syncRes.status < 400) invalidateBoardCache(db);
        return syncRes;
      }

      const adminRes = await handleAdminRoute({ request, url, path, now, ctx });
      if (adminRes) {
        if (!isGetOrHead && adminRes.status < 400) invalidateBoardCache(db);
        return adminRes;
      }

      return jsonRes({ error: 'Not found.' }, 404);
    };

    try {
      return withTransportHeaders(await handleRequest());
    } catch (err) {
      if (err instanceof HttpError) {
        const allowCors = !isSameOriginOnlyPath(path);
        return withTransportHeaders(jsonRes({ error: err.message }, err.status, {}, { allowCors }));
      }
      console.error('[agy-family] request failed', err);
      return withTransportHeaders(jsonRes({ error: 'Internal server error.' }, 500, {}, { allowCors: false }));
    }
  };
}

export {
  buildAdminQuotaHistory,
  checkOfflineMembersAndAlert,
  computeInverseQuotaAllocation,
  computeMonthlyPoolShares,
  evaluateQuotaProgress,
  getPeriodWindow,
  pruneStaleRecords,
  recordWeeklyPoolSnapshots,
  resolveFamilyQuotas,
  syncServerPricingCache,
};

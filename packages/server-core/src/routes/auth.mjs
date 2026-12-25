// Authentication, session cookies, CSRF guards, rate limiting, and /auth/* /api/auth/* routes.

import { randomToken, sha256Hex, timingSafeEqualStr } from '../crypto.mjs';
import {
  adminJsonRes,
  buildSessionCookie,
  encodeSessionSnapshot,
  extractBearer,
  extractClientIp,
  findActiveMemberByTokenHash,
  htmlRes,
  inferPublicOrigin,
  jsonRes,
  parseCookieValue,
  parseSessionSnapshot,
  readJsonBody,
  renderTicketErrorHtml,
  runBatchedWrites,
  SESSION_COOKIE_NAME,
  SESSION_TOKEN_RE,
  SESSION_TTL_MS,
  SESSION_TTL_SEC,
  TICKET_TOKEN_RE,
} from '../http-utils.mjs';
import { loadSettings } from '../stats.mjs';

export function createAuthHelpers({ db, adminKey = '', publicBaseUrl = '', authRateLimit }) {
  const adminKeyHashPromise = adminKey ? sha256Hex(adminKey) : Promise.resolve('');
  // Per-instance fast-path: skips no-op `DELETE FROM auth_failures` writes when `checkRateLimit`
  // just observed zero prior failures for the same `(scope, ip)` bucket. Bounded so long-lived
  // Node.js servers never accumulate unbounded IPs.
  const checkedEmptyBuckets = new Set();

  async function checkRateLimit(scope, ip, now) {
    if (!authRateLimit || !authRateLimit.maxFailures) return null;
    const bucketHash = await sha256Hex(`${scope}:${ip}`);
    const row = await db.get('SELECT failures, last_failure_at FROM auth_failures WHERE bucket = ?', [bucketHash]);
    if (!row) {
      if (checkedEmptyBuckets.size >= 4096) checkedEmptyBuckets.clear();
      checkedEmptyBuckets.add(bucketHash);
      return null;
    }
    checkedEmptyBuckets.delete(bucketHash);
    if (row.failures < authRateLimit.maxFailures) return null;
    const remaining = row.last_failure_at + authRateLimit.lockMs - now;
    return remaining > 0 ? { retrySec: Math.ceil(remaining / 1000) } : null;
  }

  async function recordAuthFailure(scope, ip, now) {
    if (!authRateLimit || !authRateLimit.maxFailures) return;
    const bucketHash = await sha256Hex(`${scope}:${ip}`);
    checkedEmptyBuckets.delete(bucketHash);
    await runBatchedWrites(db, [
      { sql: 'DELETE FROM auth_failures WHERE last_failure_at < ?', params: [now - Math.max(authRateLimit.windowMs, authRateLimit.lockMs)] },
      {
        sql: `INSERT INTO auth_failures (bucket, failures, last_failure_at) VALUES (?, 1, ?)
              ON CONFLICT (bucket) DO UPDATE SET
                failures = CASE WHEN last_failure_at >= ? THEN failures + 1 ELSE 1 END,
                last_failure_at = MAX(last_failure_at, excluded.last_failure_at)`,
        params: [bucketHash, now, now - authRateLimit.windowMs],
      },
    ]);
  }

  async function clearAuthFailure(scope, ip) {
    if (!authRateLimit || !authRateLimit.maxFailures) return;
    const bucketHash = await sha256Hex(`${scope}:${ip}`);
    if (checkedEmptyBuckets.has(bucketHash)) return;
    await db.run('DELETE FROM auth_failures WHERE bucket = ?', [bucketHash]);
    if (checkedEmptyBuckets.size >= 4096) checkedEmptyBuckets.clear();
    checkedEmptyBuckets.add(bucketHash);
  }

  async function resolveCallerAuth(request, now, { skipHeaderAuth = false } = {}) {
    // 1. Check HttpOnly browser session cookie (`agf_session`) in a single LEFT JOIN round-trip
    const rawCookie = parseCookieValue(request, SESSION_COOKIE_NAME);
    if (rawCookie && SESSION_TOKEN_RE.test(rawCookie)) {
      try {
        const sHash = await sha256Hex(rawCookie);
        const sess = await db.get(
          `SELECT s.session_hash, s.member_id, s.token_hash_snapshot, s.scope, s.expires_at,
                  m.id AS m_id, m.name AS m_name, m.role AS m_role, m.token_hash AS m_token_hash, m.active AS m_active
           FROM web_sessions s
           LEFT JOIN members m ON m.id = s.member_id
           WHERE s.session_hash = ? AND s.expires_at > ?`,
          [sHash, now],
        );
        if (sess) {
          const snap = parseSessionSnapshot(sess.token_hash_snapshot);
          const isAdminScope = sess.scope === 'admin';
          const isViewerScope = sess.scope === 'viewer';
          if (isAdminScope || isViewerScope) {
            const currentAdminHash = await adminKeyHashPromise;
            const adminValid = Boolean(
              currentAdminHash && snap.adminKeyHash && (await timingSafeEqualStr(snap.adminKeyHash, currentAdminHash)),
            );
            if (!adminValid) {
              await db.run('DELETE FROM web_sessions WHERE session_hash = ?', [sHash]).catch(() => {});
            } else if (sess.member_id) {
              if (!sess.m_id || !sess.m_active || (snap.memberTokenHash && sess.m_token_hash !== snap.memberTokenHash)) {
                await db.run('DELETE FROM web_sessions WHERE session_hash = ?', [sHash]).catch(() => {});
              } else {
                return {
                  authenticated: true,
                  via: 'cookie',
                  scope: isAdminScope ? 'admin' : 'viewer',
                  isAdmin: isAdminScope,
                  memberId: sess.m_id,
                  memberName: sess.m_name,
                  memberRole: sess.m_role,
                  sessionHash: sHash,
                };
              }
            } else {
              return {
                authenticated: true,
                via: 'cookie',
                scope: isAdminScope ? 'admin' : 'viewer',
                isAdmin: isAdminScope,
                memberId: null,
                memberName: null,
                memberRole: null,
                sessionHash: sHash,
              };
            }
          } else if (sess.member_id) {
            if (!sess.m_id || !sess.m_active || (snap.memberTokenHash && sess.m_token_hash !== snap.memberTokenHash)) {
              await db.run('DELETE FROM web_sessions WHERE session_hash = ?', [sHash]).catch(() => {});
            } else {
              return {
                authenticated: true,
                via: 'cookie',
                scope: 'member',
                isAdmin: false,
                memberId: sess.m_id,
                memberName: sess.m_name,
                memberRole: sess.m_role,
                sessionHash: sHash,
              };
            }
          } else {
            // Unbound non-admin session with no member_id should never exist; clean it up.
            await db.run('DELETE FROM web_sessions WHERE session_hash = ?', [sHash]).catch(() => {});
          }
        }
      } catch {
        // Table may not exist yet during partial migration; fall through cleanly.
      }
    }

    if (!skipHeaderAuth) {
      const ip = extractClientIp(request);

      // 2. Check Admin Key header (rate-limited to stop brute force on /api/auth/me & board routes)
      const xAdmin = request.headers.get('x-admin-key') || '';
      if (xAdmin) {
        const blocked = await checkRateLimit('admin', ip, now);
        if (blocked) {
          return {
            authenticated: false,
            rateLimited: true,
            retrySec: blocked.retrySec,
            via: 'none',
            scope: 'none',
            isAdmin: false,
            memberId: null,
            memberName: null,
            memberRole: null,
          };
        }
        if (adminKey && (await timingSafeEqualStr(xAdmin, adminKey))) {
          await clearAuthFailure('admin', ip);
          return {
            authenticated: true,
            via: 'admin-key',
            scope: 'admin',
            isAdmin: true,
            memberId: null,
            memberName: null,
            memberRole: null,
          };
        }
        await recordAuthFailure('admin', ip, now);
      }

      // 3. Check Authorization: Bearer <token> (admin key OR active member token, rate-limited)
      const bearer = extractBearer(request);
      if (bearer) {
        const blocked = await checkRateLimit('bearer', ip, now);
        if (blocked) {
          return {
            authenticated: false,
            rateLimited: true,
            retrySec: blocked.retrySec,
            via: 'none',
            scope: 'none',
            isAdmin: false,
            memberId: null,
            memberName: null,
            memberRole: null,
          };
        }
        if (adminKey && (await timingSafeEqualStr(bearer, adminKey))) {
          await clearAuthFailure('bearer', ip);
          return {
            authenticated: true,
            via: 'admin-key',
            scope: 'admin',
            isAdmin: true,
            memberId: null,
            memberName: null,
            memberRole: null,
          };
        }
        const mHash = await sha256Hex(bearer);
        const mem = await findActiveMemberByTokenHash(db, mHash, ['id', 'name', 'role', 'expected_email_hash', 'usage_since']);
        if (mem) {
          await clearAuthFailure('bearer', ip);
          return {
            authenticated: true,
            via: 'member-token',
            scope: 'member',
            isAdmin: false,
            memberId: mem.id,
            memberName: mem.name,
            memberRole: mem.role,
            expectedEmailHash: mem.expected_email_hash || null,
            usageSince:
              mem.usage_since !== null &&
              mem.usage_since !== undefined &&
              Number.isFinite(Number(mem.usage_since)) &&
              Number(mem.usage_since) > 0
                ? Math.floor(Number(mem.usage_since))
                : null,
          };
        }
        await recordAuthFailure('bearer', ip, now);
      }
    }

    return {
      authenticated: false,
      via: 'none',
      scope: 'none',
      isAdmin: false,
      memberId: null,
      memberName: null,
      memberRole: null,
    };
  }

  function hasValidCsrfGuard(request, url) {
    if (request.method === 'GET' || request.method === 'HEAD' || request.method === 'OPTIONS') return true;
    if ((request.headers.get('x-requested-with') || '').toLowerCase() === 'agy-family') return true;
    const origin = request.headers.get('origin') || '';
    const expectedOrigin = inferPublicOrigin(request, publicBaseUrl);
    if (origin && (origin === url.origin || origin === expectedOrigin)) {
      const ct = (request.headers.get('content-type') || '').toLowerCase();
      if (!ct || ct.includes('application/json')) return true;
    }
    return false;
  }

  async function requireAdmin(request, now, url = null, { allowCookie = true } = {}) {
    if (!adminKey) {
      return adminJsonRes(
        {
          error:
            'Server has no AGY_FAMILY_ADMIN_KEY configured. Set it in Cloudflare Worker Settings -> Variables and Secrets (or .env in Docker).',
        },
        503,
      );
    }
    const ip = extractClientIp(request);
    const blocked = await checkRateLimit('admin', ip, now);
    if (blocked) {
      return adminJsonRes(
        { error: `Too many failed admin login attempts. Retry in ${blocked.retrySec}s.` },
        429,
        { 'Retry-After': String(blocked.retrySec) },
      );
    }
    const provided = request.headers.get('x-admin-key') || extractBearer(request);
    if (provided) {
      const ok = await timingSafeEqualStr(provided, adminKey);
      if (ok) {
        await clearAuthFailure('admin', ip);
        return null;
      }
      await recordAuthFailure('admin', ip, now);
      return adminJsonRes({ error: 'Invalid admin key.' }, 401);
    }

    // Passwordless admin access via HttpOnly CLI session cookie (with CSRF guard on mutations)
    if (allowCookie) {
      const caller = await resolveCallerAuth(request, now, { skipHeaderAuth: true });
      if (caller.via === 'cookie' && caller.isAdmin) {
        const reqUrl = url || new URL(request.url);
        if (!hasValidCsrfGuard(request, reqUrl)) {
          return adminJsonRes({ error: 'Cross-site request blocked.' }, 403);
        }
        await clearAuthFailure('admin', ip);
        return null;
      }
    }

    await recordAuthFailure('admin', ip, now);
    return adminJsonRes({ error: 'Invalid admin key.' }, 401);
  }

  async function requireBoardAccess(request, url, settings, now) {
    const viewer = await resolveCallerAuth(request, now);
    if (viewer.rateLimited) {
      return {
        ok: false,
        response: adminJsonRes(
          { error: `Too many failed auth attempts. Retry in ${viewer.retrySec}s.` },
          429,
          { 'Retry-After': String(viewer.retrySec) },
        ),
      };
    }
    const accessMode = settings.boardAccessMode === 'cli-only' ? 'cli-only' : 'public';
    const effectiveAuthMode = accessMode === 'cli-only' ? 'cli-only' : settings.boardViewKey ? 'view-key' : 'public';

    if (viewer.authenticated) {
      return {
        ok: true,
        viewer: {
          authenticated: true,
          via: viewer.via,
          scope: viewer.scope,
          isAdmin: viewer.isAdmin,
          memberId: viewer.memberId,
          memberName: viewer.memberName,
          authMode: effectiveAuthMode,
        },
      };
    }

    if (accessMode === 'cli-only') {
      return {
        ok: false,
        response: adminJsonRes(
          {
            error: 'CLI authentication required. Run "agy-family open" from an enrolled device.',
            authMode: 'cli-only',
          },
          401,
        ),
      };
    }

    if (settings.boardViewKey) {
      const ip = extractClientIp(request);
      const blocked = await checkRateLimit('view', ip, now);
      if (blocked) {
        return {
          ok: false,
          response: jsonRes(
            { error: `Too many failed view-key attempts. Retry in ${blocked.retrySec}s.`, authMode: 'view-key' },
            429,
            { 'Retry-After': String(blocked.retrySec) },
          ),
        };
      }
      const providedKey = request.headers.get('x-view-key') || url.searchParams.get('key') || '';
      const ok = await timingSafeEqualStr(providedKey, settings.boardViewKey);
      if (!ok) {
        await recordAuthFailure('view', ip, now);
        return { ok: false, response: jsonRes({ error: 'View key required.', authMode: 'view-key' }, 401) };
      }
      await clearAuthFailure('view', ip);
    }

    return {
      ok: true,
      viewer: {
        authenticated: false,
        via: 'none',
        scope: 'none',
        isAdmin: false,
        memberId: null,
        memberName: null,
        authMode: effectiveAuthMode,
      },
    };
  }

  return {
    adminKeyHashPromise,
    checkRateLimit,
    recordAuthFailure,
    clearAuthFailure,
    resolveCallerAuth,
    hasValidCsrfGuard,
    requireAdmin,
    requireBoardAccess,
  };
}

export async function handleAuthRoute({ request, url, path, now, ctx }) {
  const { db, adminKey, publicBaseUrl, envDefaults, auth } = ctx;

  // One-time CLI login ticket redemption -> HttpOnly session cookie -> redirect to clean /
  if (request.method === 'GET' && path === '/auth/enter') {
    const ip = extractClientIp(request);
    const blocked = await auth.checkRateLimit('enter', ip, now);
    if (blocked) {
      return new Response(
        renderTicketErrorHtml('尝试次数过多', `登录票据验证失败次数过多，请在 ${blocked.retrySec} 秒后重试。`),
        {
          status: 429,
          headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'Referrer-Policy': 'no-referrer',
            'X-Content-Type-Options': 'nosniff',
            'X-Frame-Options': 'DENY',
            'Retry-After': String(blocked.retrySec),
          },
        },
      );
    }
    const rawTicket = (url.searchParams.get('t') || '').trim();
    if (!rawTicket) {
      return htmlRes(
        renderTicketErrorHtml('登录票据缺失', '请在终端运行下方命令重新免密打开家庭组看板：'),
        400,
      );
    }
    if (!TICKET_TOKEN_RE.test(rawTicket)) {
      await auth.recordAuthFailure('enter', ip, now);
      return htmlRes(
        renderTicketErrorHtml('登录票据格式无效', '一次性登录链接格式无效，请在终端重新执行：'),
        401,
      );
    }
    const tHash = await sha256Hex(rawTicket);
    const ticketRow = await db.get(
      `DELETE FROM web_tickets WHERE ticket_hash = ? AND expires_at > ?
       RETURNING member_id, scope, (SELECT token_hash FROM members WHERE id = web_tickets.member_id AND active = 1) AS token_hash_snapshot`,
      [tHash, now],
    );
    // Expired tickets are pruned when minting the next ticket.
    if (!ticketRow) {
      await auth.recordAuthFailure('enter', ip, now);
      return htmlRes(
        renderTicketErrorHtml('登录票据已失效或已使用', '一次性登录链接仅限单次使用（60 秒有效）。请在终端重新执行：'),
        401,
      );
    }
    await auth.clearAuthFailure('enter', ip);

    if (ticketRow.member_id && !ticketRow.token_hash_snapshot) {
      return htmlRes(
        renderTicketErrorHtml('成员权限已失效', '该家庭组成员已被停用或移除，无法登录看板。'),
        403,
      );
    }

    const nextScope = ticketRow.scope === 'admin' ? 'admin' : ticketRow.scope === 'viewer' ? 'viewer' : 'member';
    const currentAdminHash = nextScope === 'admin' || nextScope === 'viewer' ? await auth.adminKeyHashPromise : null;
    if ((nextScope === 'admin' || nextScope === 'viewer') && !currentAdminHash) {
      return htmlRes(
        renderTicketErrorHtml('管理权限未配置', '服务端未配置 AGY_FAMILY_ADMIN_KEY，无法签发管理员会话。'),
        503,
      );
    }
    const snapshot = encodeSessionSnapshot({
      memberTokenHash: ticketRow.token_hash_snapshot || null,
      adminKeyHash: currentAdminHash,
      scope: nextScope,
    });

    const rawSession = randomToken('ags', 24);
    const sessionHash = await sha256Hex(rawSession);
    await runBatchedWrites(db, [
      { sql: 'DELETE FROM web_sessions WHERE expires_at <= ?', params: [now] },
      {
        sql: 'INSERT INTO web_sessions (session_hash, member_id, token_hash_snapshot, scope, expires_at, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        params: [
          sessionHash,
          ticketRow.member_id || null,
          snapshot,
          nextScope,
          now + SESSION_TTL_MS,
          now,
          now,
        ],
      },
    ]);

    return new Response(null, {
      status: 302,
      headers: {
        Location: '/',
        'Set-Cookie': buildSessionCookie(rawSession, request, url, SESSION_TTL_SEC, publicBaseUrl),
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }

  // Mint one-time CLI login ticket (authenticated BEFORE body parsing)
  if (request.method === 'POST' && path === '/api/auth/ticket') {
    const ip = extractClientIp(request);
    const blocked = await auth.checkRateLimit('ticket', ip, now);
    if (blocked) {
      return adminJsonRes(
        { error: `Too many failed auth attempts. Retry in ${blocked.retrySec}s.` },
        429,
        { 'Retry-After': String(blocked.retrySec) },
      );
    }

    const xAdmin = request.headers.get('x-admin-key') || '';
    const bearer = extractBearer(request);
    const isAdminByHeader = Boolean(adminKey && xAdmin && (await timingSafeEqualStr(xAdmin, adminKey)));
    const isAdminByBearer = Boolean(!isAdminByHeader && adminKey && bearer && (await timingSafeEqualStr(bearer, adminKey)));
    const isAdminAuth = isAdminByHeader || isAdminByBearer;

    let memberRow = null;
    if (bearer && !isAdminByBearer) {
      const mHash = await sha256Hex(bearer);
      memberRow = await findActiveMemberByTokenHash(db, mHash, ['id', 'name', 'role', 'token_hash', 'active']);
    }

    if (!isAdminAuth && !memberRow) {
      await auth.recordAuthFailure('ticket', ip, now);
      return adminJsonRes({ error: 'Valid member token or admin key required.' }, 401);
    }
    await auth.clearAuthFailure('ticket', ip);

    const body = await readJsonBody(request, 4096);

    const wantReadonly = Boolean(body?.readonly);
    const scope = isAdminAuth && !wantReadonly ? 'admin' : memberRow ? 'member' : 'viewer';
    const ttlSec = Math.max(30, Math.min(300, Math.round(Number(body?.ttlSec) || 60)));
    const rawTicket = randomToken('agt', 24);
    const ticketHash = await sha256Hex(rawTicket);

    await runBatchedWrites(db, [
      { sql: 'DELETE FROM web_tickets WHERE expires_at <= ?', params: [now] },
      {
        sql: 'INSERT INTO web_tickets (ticket_hash, member_id, scope, expires_at, created_at) VALUES (?, ?, ?, ?, ?)',
        params: [ticketHash, memberRow?.id || null, scope, now + ttlSec * 1000, now],
      },
    ]);

    const origin = inferPublicOrigin(request, publicBaseUrl);
    return adminJsonRes({
      ok: true,
      ticket: rawTicket,
      enterUrl: `${origin}/auth/enter?t=${encodeURIComponent(rawTicket)}`,
      scope,
      memberId: memberRow?.id || null,
      memberName: memberRow?.name || null,
      expiresInSec: ttlSec,
    });
  }

  // Emergency browser Admin Key -> HttpOnly admin session cookie (requires direct admin key, never renews via cookie)
  if (request.method === 'POST' && path === '/api/auth/admin-session') {
    const authErr = await auth.requireAdmin(request, now, url, { allowCookie: false });
    if (authErr) return authErr;
    const currentAdminHash = await auth.adminKeyHashPromise;
    const snapshot = encodeSessionSnapshot({ adminKeyHash: currentAdminHash, scope: 'admin' });
    const rawSession = randomToken('ags', 24);
    const sessionHash = await sha256Hex(rawSession);
    await runBatchedWrites(db, [
      { sql: 'DELETE FROM web_sessions WHERE expires_at <= ?', params: [now] },
      {
        sql: 'INSERT INTO web_sessions (session_hash, member_id, token_hash_snapshot, scope, expires_at, created_at, last_seen_at) VALUES (?, NULL, ?, ?, ?, ?, ?)',
        params: [sessionHash, snapshot, 'admin', now + SESSION_TTL_MS, now, now],
      },
    ]);
    return adminJsonRes(
      { ok: true, scope: 'admin', isAdmin: true },
      200,
      { 'Set-Cookie': buildSessionCookie(rawSession, request, url, SESSION_TTL_SEC, publicBaseUrl) },
    );
  }

  // Current web session viewer identity
  if (request.method === 'GET' && path === '/api/auth/me') {
    const settings = await loadSettings(db, envDefaults, { includePricing: false });
    const caller = await auth.resolveCallerAuth(request, now);
    if (caller.rateLimited) {
      return adminJsonRes(
        { error: `Too many failed auth attempts. Retry in ${caller.retrySec}s.` },
        429,
        { 'Retry-After': String(caller.retrySec) },
      );
    }
    const authMode = settings.boardAccessMode === 'cli-only' ? 'cli-only' : settings.boardViewKey ? 'view-key' : 'public';
    return adminJsonRes({
      authenticated: caller.authenticated,
      authMode,
      scope: caller.scope,
      isAdmin: caller.isAdmin,
      memberId: caller.memberId,
      memberName: caller.memberName,
      ...(caller.via === 'member-token' ? { expectedEmailHash: caller.expectedEmailHash, usageSince: caller.usageSince ?? null } : {}),
    });
  }

  // Logout browser session (deletes session row + clears HttpOnly cookie)
  if (request.method === 'POST' && path === '/api/auth/logout') {
    const origin = request.headers.get('origin') || '';
    const secFetchSite = (request.headers.get('sec-fetch-site') || '').toLowerCase();
    const xrw = (request.headers.get('x-requested-with') || '').toLowerCase();
    const expectedOrigin = inferPublicOrigin(request, publicBaseUrl);
    if (
      xrw !== 'agy-family' &&
      ((origin && origin !== url.origin && origin !== expectedOrigin) || secFetchSite === 'cross-site')
    ) {
      return adminJsonRes({ error: 'Cross-site request blocked.' }, 403);
    }
    const rawCookie = parseCookieValue(request, SESSION_COOKIE_NAME);
    if (rawCookie && SESSION_TOKEN_RE.test(rawCookie)) {
      const sHash = await sha256Hex(rawCookie);
      await db.run('DELETE FROM web_sessions WHERE session_hash = ?', [sHash]).catch(() => {});
    }
    return adminJsonRes(
      { ok: true },
      200,
      { 'Set-Cookie': buildSessionCookie('', request, url, 0, publicBaseUrl) },
    );
  }

  return null;
}

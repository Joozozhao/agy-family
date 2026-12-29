import assert from 'node:assert/strict';
import net from 'node:net';
import test from 'node:test';
import vm from 'node:vm';
import { safeVersion } from '../packages/core/src/version-recovery.mjs';
import { sha256Hex } from '../packages/server-core/src/crypto.mjs';
import { checkOfflineMembersAndAlert, createApp, evaluateQuotaProgress, resolveFamilyQuotas } from '../packages/server-core/src/index.mjs';
import { ensureSchema } from '../packages/server-core/src/schema.mjs';
import { maybeAlertMemberQuotaThresholds } from '../packages/server-core/src/quota-alerts.mjs';
import { evaluateMemberLockState, resolveFamilyPoolQuotas } from '../packages/server-core/src/stats.mjs';
import { assessQuotaWindows } from '../packages/server-core/src/usage-coverage.mjs';
import { renderDashboardHtml } from '../packages/server-core/src/ui.mjs';
import { renderVersionReports } from '../packages/server-core/src/ui/version-recovery.mjs';
import { deviceVersionReports } from '../packages/server-core/src/version-reports.mjs';
import { dispatchWebhook, validateWebhookUrl } from '../packages/server-core/src/webhooks.mjs';
import { createSqliteAdapter } from '../packages/server-node/src/db-sqlite.mjs';
import { startNodeServer } from '../packages/server-node/src/server.mjs';

test('end-to-end family board lifecycle: admin CRUD, idempotent multi-device sync, caps, webhooks, reconciliation, and privacy', async () => {
  const db = createSqliteAdapter(':memory:');
  const webhooksSent = [];
  const mockFetch = async (url, opts) => {
    webhooksSent.push({ url, body: JSON.parse(opts.body) });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  const now = Date.UTC(2026, 10, 29, 10, 30, 0);
  const app = createApp({
    db,
    adminKey: 'super-secret-admin-key',
    publicBaseUrl: 'https://pool.example.com',
    fetchFn: mockFetch,
    nowFn: () => now,
  });

  const req = (path, { method = 'GET', headers = {}, body } = {}) =>
    app(
      new Request(`https://pool.example.com${path}`, {
        method,
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );

  // 1. Admin auth rejects unauthorized requests
  assert.equal((await req('/api/admin/overview')).status, 401);
  assert.equal((await req('/api/admin/overview', { headers: { 'X-Admin-Key': 'wrong' } })).status, 401);

  const adminHeaders = { 'X-Admin-Key': 'super-secret-admin-key' };

  // 2. Configure webhook and default caps
  const setRes = await req('/api/admin/settings', {
    method: 'PATCH',
    headers: adminHeaders,
    body: {
      boardTitle: '测试拼车家庭组',
      defaultDailyCapUsd: 10,
      defaultWeeklyCapUsd: 50,
      warnPct: 80,
      webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/test-123',
    },
  });
  assert.equal(setRes.status, 200);

  // 3. Create two members: Alice (custom $5 daily cap) and Bob (default $10 daily cap)
  const aliceCreate = await (
    await req('/api/admin/members', {
      method: 'POST',
      headers: adminHeaders,
      body: { name: 'Alice', color: '#38bdf8', dailyCapUsd: 5, usageSince: null },
    })
  ).json();
  assert.ok(aliceCreate.token.startsWith('agf_'));
  assert.ok(aliceCreate.inviteUri.startsWith('agyfam://join?d='));

  const bobCreate = await (
    await req('/api/admin/members', {
      method: 'POST',
      headers: adminHeaders,
      body: { name: 'Bob', color: '#a78bfa', usageSince: null },
    })
  ).json();

  // 4. Alice syncs from Device A (with spoofed low estUsd=0.001 -> server MUST recompute trusted estUsd!)
  // Gemini 4 Neon: 1M input ($3) + 100k output ($1.5) = $4.50 -> 90% of $5 daily cap -> WARN!
  const syncBodyA = {
    deviceId: 'dev_work_mac_01',
    client: { kind: 'extension', version: '0.1.0' },
    buckets: [
      {
        hourMs: Date.UTC(2026, 10, 29, 9, 0, 0),
        source: 'desktop',
        model: 'Gemini 4 Neon',
        inputTokens: 1_000_000,
        outputTokens: 100_000,
        cacheReadTokens: 0,
        steps: 12,
        estUsd: 0.001,
      },
    ],
  };

  const sync1 = await (
    await req('/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${aliceCreate.token}` },
      body: syncBodyA,
    })
  ).json();
  assert.equal(sync1.ok, true);
  assert.equal(sync1.member.dailyUsedUsd, 4.5);
  assert.equal(sync1.member.dailyStatus, 'warn');
  assert.equal(webhooksSent.length, 1);
  assert.equal(webhooksSent[0].body.msg_type, 'text');
  assert.ok(webhooksSent[0].body.content.text.includes('Alice'));

  // 5. Re-syncing identical payload from Device A is idempotent (no double-count, no duplicate webhook!)
  const sync1Repeat = await (
    await req('/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${aliceCreate.token}` },
      body: syncBodyA,
    })
  ).json();
  assert.equal(sync1Repeat.member.dailyUsedUsd, 4.5);
  assert.equal(webhooksSent.length, 1);

  // 6. Alice also syncs from Device B (home CLI) adding $1.50 -> total $6.00 > $5.00 -> OVER + fires over-cap alert!
  const sync2 = await (
    await req('/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${aliceCreate.token}` },
      body: {
        deviceId: 'dev_home_cli_02',
        client: { kind: 'cli', version: '0.1.0' },
        buckets: [
          {
            hourMs: Date.UTC(2026, 10, 29, 10, 0, 0),
            source: 'cli',
            model: 'Gemini 4 Neon',
            inputTokens: 500_000,
            outputTokens: 0,
            cacheReadTokens: 0,
            steps: 3,
          },
        ],
      },
    })
  ).json();
  assert.equal(sync2.member.dailyUsedUsd, 6);
  assert.equal(sync2.member.dailyStatus, 'over');
  assert.equal(webhooksSent.length, 2);

  // 7. Public board returns fair-use stats and NEVER leaks token hashes or device IDs
  const board = await (await req('/api/board?period=today')).json();
  assert.equal(board.boardTitle, '测试拼车家庭组');
  assert.equal(board.summary.totalUsd, 6);
  assert.equal(board.summary.overCapCount, 1);
  const aliceRow = board.members.find((m) => m.name === 'Alice');
  assert.equal(aliceRow.deviceCount, 2);
  assert.equal(aliceRow.sources.desktopUsd, 4.5);
  assert.equal(aliceRow.sources.cliUsd, 1.5);
  assert.equal(JSON.stringify(board).includes('dev_work_mac_01'), false);
  assert.equal(JSON.stringify(board).includes(aliceCreate.token), false);

  // 8. Token rotation immediately revokes old member token
  const rotated = await (
    await req(`/api/admin/members/${aliceCreate.member.id}/rotate`, { method: 'POST', headers: adminHeaders })
  ).json();
  assert.notEqual(rotated.token, aliceCreate.token);
  const oldTokRes = await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${aliceCreate.token}` },
    body: { deviceId: 'dev_work_mac_01', buckets: [] },
  });
  assert.equal(oldTokRes.status, 401);

  // 9. Shared AI Credits reconciliation detects unattributed drop (Bob never synced -> listed as offline!)
  // Record snapshot 1 in the past (2 days ago) directly, then snapshot 2 now with 2000 credits dropped
  const twoDaysAgo = now - 48 * 3_600_000;
  await db.run('INSERT INTO credit_snapshots (id, balance, note, recorded_at) VALUES (?, ?, ?, ?)', [
    'crd_prev',
    10000,
    'baseline',
    twoDaysAgo,
  ]);
  const credRes = await (
    await req('/api/admin/credits', {
      method: 'POST',
      headers: adminHeaders,
      body: { balance: 6000, note: 'check' }, // -4000 credits = ~$40 expected vs $6 reported -> unattributed!
    })
  ).json();
  assert.equal(credRes.reconciliation.deltaCredits, 4000);
  assert.equal(credRes.reconciliation.unattributedWarning, true);
  assert.ok(credRes.reconciliation.offlineDuringWindow.some((m) => m.name === 'Bob'));
  assert.equal(webhooksSent.length, 3);

  // 10. Optional boardViewKey protects /api/board, /api/board/member/:id, and /api/board/export.csv,
  // and newly generated/rotated invite URIs automatically embed the viewKey
  await req('/api/admin/settings', {
    method: 'PATCH',
    headers: adminHeaders,
    body: { boardViewKey: 'carpool-2026' },
  });
  assert.equal((await req('/api/board')).status, 401);
  assert.equal((await req('/api/board?key=carpool-2026')).status, 200);
  assert.equal((await req(`/api/board/member/${aliceCreate.member.id}`)).status, 401);

  const detailRes = await req(`/api/board/member/${aliceCreate.member.id}?period=today&key=carpool-2026`);
  assert.equal(detailRes.status, 200);
  const detail = await detailRes.json();
  assert.equal(detail.name, 'Alice');
  assert.equal(detail.periodUsd, 6);
  assert.equal(detail.daily7d.length, 7);
  assert.ok(detail.daily7d.some((d) => Number(d.tokens) > 0), 'daily7d slots should include per-day token totals');
  assert.equal(detail.hourly.length, 24);
  assert.equal(detail.caps.capReason, 'daily');

  const csvRes = await req('/api/board/export.csv?period=today&key=carpool-2026');
  assert.equal(csvRes.status, 200);
  const csvBytes = new Uint8Array(await csvRes.arrayBuffer());
  assert.deepEqual(Array.from(csvBytes.slice(0, 3)), [0xef, 0xbb, 0xbf]);
  const csvText = new TextDecoder('utf-8').decode(csvBytes);
  assert.ok(csvText.startsWith('Member,Online,'));
  assert.ok(csvText.includes('Alice'));

  // Member edit & pause/resume + rotated invite carries viewKey
  const patchRes = await req(`/api/admin/members/${bobCreate.member.id}`, {
    method: 'PATCH',
    headers: adminHeaders,
    body: { name: 'Bob-Edited', weeklyCapUsd: 2, active: true },
  });
  assert.equal(patchRes.status, 200);

  // Weekly cap alert triggers cleanly when Bob exceeds his $2 weekly cap without exceeding $10 daily cap
  const bobSync = await (
    await req('/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${bobCreate.token}` },
      body: {
        deviceId: 'bob_dev_1',
        buckets: [
          {
            hourMs: Date.UTC(2026, 10, 29, 9, 0, 0),
            source: 'desktop',
            model: 'Model #9999', // Unknown enum -> conservative fallback rate ($2/1M input) -> $3.00
            inputTokens: 1_500_000,
            outputTokens: 0,
            cacheReadTokens: 0,
            steps: 5,
          },
        ],
      },
    })
  ).json();
  assert.equal(bobSync.member.weeklyUsedUsd, 3);
  assert.equal(bobSync.member.weeklyStatus, 'over');
  assert.equal(bobSync.member.capReason, 'weekly');
  assert.ok(webhooksSent.some((w) => w.body.content.text.includes('近 7 天约定上限')));

  // Delete mistyped credit snapshot
  const delCredRes = await req(`/api/admin/credits/${credRes.id}`, { method: 'DELETE', headers: adminHeaders });
  assert.equal(delCredRes.status, 200);

  // Rotated invite embeds boardViewKey
  const { decodeInviteInput } = await import('../packages/core/src/invite.mjs');
  const bobRotated = await (
    await req(`/api/admin/members/${bobCreate.member.id}/rotate`, { method: 'POST', headers: adminHeaders })
  ).json();
  assert.equal(decodeInviteInput(bobRotated.inviteUri).viewKey, 'carpool-2026');

  // 11. Public HTML dashboard serves cleanly without inline JSON.stringify onclick XSS/syntax bugs
  const html = await (await req('/')).text();
  assert.ok(html.includes('测试拼车家庭组'));
  assert.ok(html.includes('agy-family'));
  assert.equal(html.includes('onclick="navigator.clipboard.writeText('), false);
  assert.ok(html.includes('exportCsvBtn'));
  assert.ok(html.includes('guideBtn'));

  // 12. Malformed JSON returns 400
  const badJson = await app(
    new Request('https://pool.example.com/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${bobRotated.token}`, 'Content-Type': 'application/json' },
      body: '{not-valid-json',
    }),
  );
  assert.equal(badJson.status, 400);

  db.close();
});

test('anti-tamper guardrails: high-water lock blocks rollbacks, odometer detects DB deletion, ghost-online reconciliation, and offline cron alerts', async () => {
  const db = createSqliteAdapter(':memory:');
  const webhooksSent = [];
  const mockFetch = async (url, opts) => {
    webhooksSent.push({ url, body: JSON.parse(opts.body) });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  let now = Date.UTC(2026, 10, 29, 10, 0, 0);
  const app = createApp({
    db,
    adminKey: 'sec-key',
    publicBaseUrl: 'https://guard.example.com',
    fetchFn: mockFetch,
    nowFn: () => now,
  });

  const adminHeaders = { 'X-Admin-Key': 'sec-key' };
  const req = (path, { method = 'GET', headers = {}, body } = {}) =>
    app(
      new Request(`https://guard.example.com${path}`, {
        method,
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );

  await req('/api/admin/settings', {
    method: 'PATCH',
    headers: adminHeaders,
    body: {
      offlineAlertHours: 24,
      webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/audit',
    },
  });

  const alice = await (await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'Alice', usageSince: null } })).json();
  const ghost = await (await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'GhostBob', usageSince: null } })).json();
  const offlineGuy = await (await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'OfflineEve', usageSince: null } })).json();

  const hourMs = Date.UTC(2026, 10, 29, 9, 0, 0);

  // 1. Alice reports real usage ($4.50, 12 steps) + odometer
  const s1 = await (
    await req('/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${alice.token}` },
      body: {
        deviceId: 'dev_alice_1',
        odometer: { dbFiles: 15, allTimeSteps: 100, allTimeTokens: 1_500_000 },
        buckets: [
          { hourMs, source: 'desktop', model: 'Gemini 4 Neon', inputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 0, steps: 12 },
        ],
      },
    })
  ).json();
  assert.equal(s1.member.dailyUsedUsd, 4.5);
  assert.equal(s1.integrityBlocked, 0);

  // 2. Tamper attempt: Alice deletes local DBs & sends smaller bucket ($0.30, 1 step) + shrunken odometer
  const s2 = await (
    await req('/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${alice.token}` },
      body: {
        deviceId: 'dev_alice_1',
        odometer: { dbFiles: 3, allTimeSteps: 10, allTimeTokens: 120_000 },
        buckets: [
          { hourMs, source: 'desktop', model: 'Gemini 4 Neon', inputTokens: 100_000, outputTokens: 0, cacheReadTokens: 0, steps: 1 },
        ],
      },
    })
  ).json();
  // Server MUST preserve high-water mark $4.50 and block the rollback!
  assert.equal(s2.member.dailyUsedUsd, 4.5);
  assert.equal(s2.integrityBlocked, 1);

  // Board surfaces integrity flag count without leaking device_id
  const board = await (await req('/api/board?period=today')).json();
  const aliceBoard = board.members.find((m) => m.name === 'Alice');
  assert.equal(aliceBoard.usedUsd, 4.5);
  assert.equal(aliceBoard.integrityFlags7d, 2); // bucket.rollback + odometer.shrink
  assert.equal(JSON.stringify(board).includes('dev_alice_1'), false);

  // Admin overview exposes both integrity events
  const overview = await (await req('/api/admin/overview', { headers: adminHeaders })).json();
  assert.equal(overview.integrityEvents.length, 2);
  assert.ok(overview.integrityEvents.some((e) => e.kind === 'bucket.rollback'));
  assert.ok(overview.integrityEvents.some((e) => e.kind === 'odometer.shrink'));

  // 3. Ghost-online reconciliation: GhostBob sends an empty $0 heartbeat during the credits window while OfflineEve never syncs
  const prevSnapTs = now - 6 * 3_600_000;
  await db.run('INSERT INTO credit_snapshots (id, balance, note, recorded_at) VALUES (?, ?, ?, ?)', ['crd_base', 10_000, 'base', prevSnapTs]);
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${ghost.token}` },
    body: { deviceId: 'dev_ghost_1', buckets: [] },
  });
  const credDrop = await (
    await req('/api/admin/credits', {
      method: 'POST',
      headers: adminHeaders,
      body: { balance: 7_000, note: 'drop' }, // -3000 credits = ~$30 vs $4.50 reported
    })
  ).json();
  assert.equal(credDrop.reconciliation.unattributedWarning, true);
  assert.ok(credDrop.reconciliation.offlineDuringWindow.some((m) => m.name === 'OfflineEve'));
  assert.ok(credDrop.reconciliation.zeroReportedOnlineDuringWindow.some((m) => m.name === 'GhostBob'));

  // 4. Advance clock 30h -> OfflineEve (and everyone else not synced in 30h) flagged by check-offline, deduped on 2nd run
  now += 30 * 3_600_000;
  const off1 = await (await req('/api/admin/check-offline', { method: 'POST', headers: adminHeaders })).json();
  assert.equal(off1.offlineCount, 3);
  assert.equal(off1.alertedMembers.length, 3);
  const off2 = await (await req('/api/admin/check-offline', { method: 'POST', headers: adminHeaders })).json();
  assert.equal(off2.alertedMembers.length, 0);

  // 5. Dismiss & clear integrity events
  await req(`/api/admin/integrity/${overview.integrityEvents[0].id}`, { method: 'DELETE', headers: adminHeaders });
  const afterDel = await (await req('/api/admin/overview', { headers: adminHeaders })).json();
  assert.equal(afterDel.integrityEvents.length, 1);
  await req('/api/admin/integrity/clear', { method: 'POST', headers: adminHeaders });
  const afterClear = await (await req('/api/admin/overview', { headers: adminHeaders })).json();
  assert.equal(afterClear.integrityEvents.length, 0);

  // Ensure OfflineEve token is still valid (sanity)
  assert.ok(offlineGuy.token.startsWith('agf_'));

  db.close();
});

test('security hardening: CSP/Referrer headers, strict admin CORS, brute-force 429, webhook SSRF block, 8-device cap, and CSV formula escape', async () => {
  const db = createSqliteAdapter(':memory:');
  let now = Date.UTC(2026, 10, 29, 12, 0, 0);
  const app = createApp({
    db,
    adminKey: 'strong-admin-key',
    publicBaseUrl: 'https://sec.example.com',
    nowFn: () => now,
  });

  const req = (path, { method = 'GET', headers = {}, body } = {}) =>
    app(
      new Request(`https://sec.example.com${path}`, {
        method,
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );

  // 1. HTML security headers (CSP, X-Frame-Options, Referrer-Policy) & valid inline JS syntax
  const htmlRes = await req('/');
  assert.equal(htmlRes.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(htmlRes.headers.get('x-frame-options'), 'DENY');
  assert.ok((htmlRes.headers.get('content-security-policy') || '').includes("frame-ancestors 'none'"));
  const htmlText = await htmlRes.text();
  const scriptMatch = htmlText.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'Dashboard HTML must include inline script');
  new Function(scriptMatch[1]);

  // 2. Admin routes do NOT emit wildcard Access-Control-Allow-Origin: *
  const adminHeaders = { 'X-Admin-Key': 'strong-admin-key', 'CF-Connecting-IP': '203.0.113.10' };
  const adminOk = await req('/api/admin/overview', { headers: adminHeaders });
  assert.equal(adminOk.status, 200);
  assert.equal(adminOk.headers.get('access-control-allow-origin'), null);

  // 3. Brute-force rate limit locks after 5 wrong attempts from same IP
  const attackerIp = { 'X-Admin-Key': 'wrong-guess', 'CF-Connecting-IP': '198.51.100.7' };
  for (let i = 0; i < 5; i++) {
    assert.equal((await req('/api/admin/overview', { headers: attackerIp })).status, 401);
  }
  const locked = await req('/api/admin/overview', { headers: { 'X-Admin-Key': 'strong-admin-key', 'CF-Connecting-IP': '198.51.100.7' } });
  assert.equal(locked.status, 429);
  assert.ok(Number(locked.headers.get('retry-after')) >= 1);

  // After lock expires, legitimate key succeeds
  now += 65_000;
  assert.equal(
    (await req('/api/admin/overview', { headers: { 'X-Admin-Key': 'strong-admin-key', 'CF-Connecting-IP': '198.51.100.7' } })).status,
    200,
  );

  // 4. Webhook SSRF & plain-HTTP rejection
  for (const badUrl of [
    'http://open.feishu.cn/hook',
    'https://127.0.0.1/internal',
    'https://169.254.169.254/latest/meta-data',
    'https://192.168.1.10/hook',
    'https://localhost:8080/hook',
  ]) {
    const r = await req('/api/admin/settings', { method: 'PATCH', headers: adminHeaders, body: { webhookUrl: badUrl } });
    assert.equal(r.status, 400, `Expected 400 for unsafe webhookUrl: ${badUrl}`);
  }
  const goodHook = await req('/api/admin/settings', {
    method: 'PATCH',
    headers: adminHeaders,
    body: { webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/valid' },
  });
  assert.equal(goodHook.status, 200);

  // 5. CSV formula injection neutralization for member names starting with =, +, -, @
  const formulaMember = await (
    await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: '=SUM(A1:A2)' } })
  ).json();
  const csvRes = await req('/api/board/export.csv?period=today');
  const csvText = await csvRes.text();
  assert.ok(csvText.includes("'=SUM(A1:A2)"), `Expected formula prefix escape in CSV: ${csvText}`);

  // 6. Per-member 8-device ceiling blocks 9th deviceId with 429 and records device.limit integrity event
  for (let d = 1; d <= 8; d++) {
    const r = await req('/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${formulaMember.token}` },
      body: { deviceId: `dev_${d}`, odometer: { dbFiles: 1, allTimeSteps: 1, allTimeTokens: 100 }, buckets: [] },
    });
    assert.equal(r.status, 200);
  }
  const ninth = await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${formulaMember.token}` },
    body: { deviceId: 'dev_9_flood', odometer: { dbFiles: 1, allTimeSteps: 1, allTimeTokens: 100 }, buckets: [] },
  });
  assert.equal(ninth.status, 429);
  const ov = await (await req('/api/admin/overview', { headers: adminHeaders })).json();
  assert.ok(ov.integrityEvents.some((e) => e.kind === 'device.limit'));

  db.close();
});

test('Google Family Group rules: single family manager role, 6-member cap, and official terminology', async () => {
  const db = createSqliteAdapter(':memory:');
  const app = createApp({ db, adminKey: 'fam-mgr-key', publicBaseUrl: 'https://family.example.com' });
  const req = (path, { method = 'GET', headers = {}, body } = {}) =>
    app(
      new Request(`https://family.example.com${path}`, {
        method,
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );
  const adminHeaders = { 'X-Admin-Key': 'fam-mgr-key' };

  // Create 1 family manager + 5 family members (6 total)
  const m1 = await (await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'Alice', role: 'manager' } })).json();
  assert.equal(m1.member.role, 'manager');
  for (let i = 2; i <= 6; i++) {
    const res = await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: `Member-${i}` } });
    assert.equal(res.status, 201);
  }

  // 7th member is rejected by Google Family Group 6-member rule
  const seventh = await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'Overflow-7' } });
  assert.equal(seventh.status, 400);

  // Promoting another member to family manager demotes the previous manager (only 1 manager allowed)
  const ov1 = await (await req('/api/admin/overview', { headers: adminHeaders })).json();
  assert.equal(ov1.maxMembers, 6);
  const m2 = ov1.members.find((x) => x.name === 'Member-2');
  const promoteRes = await req(`/api/admin/members/${m2.id}`, { method: 'PATCH', headers: adminHeaders, body: { role: 'manager' } });
  assert.equal(promoteRes.status, 200);

  const board = await (await req('/api/board?period=today')).json();
  assert.equal(board.rules.maxMembers, 6);
  assert.equal(board.summary.maxMembers, 6);
  const managers = board.members.filter((x) => x.role === 'manager');
  assert.equal(managers.length, 1);
  assert.equal(managers[0].name, 'Member-2');

  // Verify dashboard uses official Google Family Group wording (no carpool slang)
  const html = await (await req('/')).text();
  assert.ok(html.includes('家庭组管理'));
  assert.ok(!html.includes('车主管理'));
  assert.ok(!html.includes('新增成员车位'));

  db.close();
});

test('Enhanced board insights: dailyTrend, cache efficiency, cycle pacing, credits runway, source filter, devices & plan split', async () => {
  const db = createSqliteAdapter(':memory:');
  const now = Date.UTC(2026, 10, 29, 10, 0, 0);
  const app = createApp({ db, adminKey: 'insights-key', publicBaseUrl: 'https://fam.example.com', nowFn: () => now });
  const req = (path, { method = 'GET', headers = {}, body } = {}) =>
    app(
      new Request(`https://fam.example.com${path}`, {
        method,
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );
  const adminHeaders = { 'X-Admin-Key': 'insights-key' };

  await req('/api/admin/settings', {
    method: 'PATCH',
    headers: adminHeaders,
    body: { monthlyPlanCost: 240, monthlyPlanCurrency: 'USD', cycleResetDay: 1 },
  });

  const alice = await (await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'Alice', role: 'manager', usageSince: null } })).json();
  const bob = await (await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'Bob', usageSince: null } })).json();

  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${alice.token}` },
    body: {
      deviceId: 'dev_alice_mac',
      buckets: [
        {
          hourMs: Date.UTC(2026, 10, 29, 9, 0, 0),
          source: 'cli',
          model: 'Gemini 4 Neon',
          inputTokens: 1_000_000,
          outputTokens: 100_000,
          cacheReadTokens: 9_000_000,
          steps: 10,
        },
      ],
    },
  });
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${bob.token}` },
    body: {
      deviceId: 'dev_bob_ide',
      buckets: [
        {
          hourMs: Date.UTC(2026, 10, 28, 9, 0, 0),
          source: 'desktop',
          model: 'Gemini 4 Neon',
          inputTokens: 1_000_000,
          outputTokens: 100_000,
          cacheReadTokens: 0,
          steps: 5,
        },
      ],
    },
  });

  // Two credit snapshots 2 days apart -> 1000/day burn, 2000 remaining -> 2.0 days runway
  await db.run('INSERT INTO credit_snapshots (id, balance, note, recorded_at) VALUES (?, ?, ?, ?)', [
    'crd_1',
    4000,
    'prev',
    now - 2 * 86_400_000,
  ]);
  await req('/api/admin/credits', { method: 'POST', headers: adminHeaders, body: { balance: 2000, note: 'now' } });

  const board = await (await req('/api/board?period=7d')).json();
  assert.equal(board.dailyTrend.length, 7);
  assert.ok(board.cycleInfo.daysRemaining >= 1);
  assert.ok(board.cycleInfo.dailyAvgUsd > 0);
  assert.ok(board.tokensBreakdown.cacheHitPct > 80);
  assert.ok(board.tokensBreakdown.cacheSavedUsd > 20);
  assert.equal(board.creditsReconciliation.dailyBurnCredits, 1000);
  assert.equal(board.creditsReconciliation.estimatedDaysLeft, 2);

  // Plan split sums cleanly across spenders
  const splitSum = board.members.reduce((s, m) => s + m.estPlanSplit, 0);
  assert.ok(Math.abs(splitSum - 240) < 0.05);

  // Source filter isolates CLI vs Desktop IDE
  const cliOnly = await (await req('/api/board?period=7d&source=cli')).json();
  assert.equal(cliOnly.source, 'cli');
  assert.equal(cliOnly.members.find((m) => m.name === 'Bob').usedUsd, 0);
  assert.ok(cliOnly.members.find((m) => m.name === 'Alice').usedUsd > 0);

  // Member detail includes devices[] (masked to short #xxxx tag) and tokensBreakdown
  const detail = await (await req(`/api/board/member/${alice.member.id}?period=7d`)).json();
  assert.equal(detail.devices.length, 1);
  assert.equal(detail.devices[0].deviceId, '#_mac');
  assert.equal(detail.devices[0].deviceTag, '#_mac');
  assert.equal(JSON.stringify(detail).includes('dev_alice_mac'), false);
  assert.equal(detail.tokensBreakdown.cacheHitPct, 90);
  assert.ok(detail.tokensBreakdown.cacheSavedUsd > 20);

  // CSV includes Cache Hit % and Plan Split (USD) while keeping Member,Online prefix
  const csv = await (await req('/api/board/export.csv?period=7d')).text();
  assert.ok(csv.includes('Member,Online,'));
  assert.ok(csv.includes('Quota Share %'));
  assert.ok(csv.includes('Cache Hit %'));
  assert.ok(csv.includes('Plan Split (USD)'));

  db.close();
});

test('Percentage-first quota allocation: auto-equal split, mixed pinned + auto shares, 1-member non-alarm, relative over-share, and pool Credits mode', async () => {
  const db = createSqliteAdapter(':memory:');
  const now = Date.UTC(2026, 10, 29, 10, 0, 0);
  const app = createApp({ db, adminKey: 'pct-key', publicBaseUrl: 'https://pct.example.com', nowFn: () => now });
  const req = (path, { method = 'GET', headers = {}, body } = {}) =>
    app(
      new Request(`https://pct.example.com${path}`, {
        method,
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );
  const adminHeaders = { 'X-Admin-Key': 'pct-key' };

  // 1. Single member using $750 in relative mode -> 100% of 1-member group MUST be 'ok' (no false-alarm over-cap!)
  const solo = await (
    await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'SoloManager', role: 'manager', usageSince: null } })
  ).json();
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${solo.token}` },
    body: {
      deviceId: 'dev_solo',
      buckets: [
        {
          hourMs: Date.UTC(2026, 10, 29, 9, 0, 0),
          source: 'cli',
          model: 'Gemini 4 Neon',
          inputTokens: 20_000_000, // $60
          outputTokens: 0,
          cacheReadTokens: 0,
          steps: 40,
        },
      ],
    },
  });
  const boardSolo = await (await req('/api/board?period=today')).json();
  assert.equal(boardSolo.summary.quotaMode, 'relative');
  assert.equal(boardSolo.summary.overQuotaCount, 0);
  assert.equal(boardSolo.members[0].quotaPct, 100);
  assert.equal(boardSolo.members[0].isAutoQuota, true);
  assert.equal(boardSolo.members[0].sharePct, 100);
  assert.equal(boardSolo.members[0].quotaStatus, 'ok');

  // 2. Add 3 more members: pin SoloManager at 40%, leave 3 unset -> remaining 60% splits equally into 20% each!
  await req(`/api/admin/members/${solo.member.id}`, {
    method: 'PATCH',
    headers: adminHeaders,
    body: { quotaPct: 40 },
  });
  const m2 = await (await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'Mem2', usageSince: null } })).json();
  const m3 = await (await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'Mem3', usageSince: null } })).json();
  const m4 = await (await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'Mem4', usageSince: null } })).json();
  assert.equal(m2.member.quotaPct, null);

  // Sync $20 each for Mem2, Mem3, Mem4 -> Total = $60 + $20 + $20 + $20 = $120
  // SoloManager share = 50% vs 40% quota (125% -> warn); Mem2/3/4 share = 16.7% vs 20% quota (83.5% -> ok)
  for (const [idx, mem] of [[2, m2], [3, m3], [4, m4]]) {
    await req('/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${mem.token}` },
      body: {
        deviceId: `dev_m${idx}`,
        buckets: [
          {
            hourMs: Date.UTC(2026, 10, 29, 9, 0, 0),
            source: 'desktop',
            model: 'Model #9999', // $2 / 1M input -> 10M input = $20
            inputTokens: 10_000_000,
            outputTokens: 0,
            cacheReadTokens: 0,
            steps: 10,
          },
        ],
      },
    });
  }

  const boardRel = await (await req('/api/board?period=today')).json();
  const soloRow = boardRel.members.find((m) => m.name === 'SoloManager');
  const m2Row = boardRel.members.find((m) => m.name === 'Mem2');
  assert.equal(soloRow.quotaPct, 40);
  assert.equal(soloRow.isAutoQuota, false);
  assert.equal(soloRow.sharePct, 50);
  assert.equal(soloRow.quotaStatus, 'warn'); // 50 / 40 = 125% -> warn
  assert.equal(m2Row.quotaPct, 20);
  assert.equal(m2Row.isAutoQuota, true);
  assert.equal(m2Row.quotaStatus, 'ok');

  // 3. Switch to Shared Pool Credits mode (poolTotalCredits = 25,000, creditsPerUsd = 100 -> $250 pool)
  // SoloManager owns 40% = 10,000 Credits ($100) and used $60 (6,000 Credits) -> quotaUsedPct = 60% ('ok'), poolUsedPct = 24%
  await req('/api/admin/settings', {
    method: 'PATCH',
    headers: adminHeaders,
    body: { poolTotalCredits: 25000, creditsPerUsd: 100 },
  });
  const boardPool = await (await req('/api/board?period=today')).json();
  assert.equal(boardPool.summary.quotaMode, 'pool');
  assert.equal(boardPool.summary.poolTotalCredits, 25000);
  assert.equal(boardPool.summary.poolUsedPct, 48); // $120 * 100 = 12,000 / 25,000 = 48%
  const soloPoolRow = boardPool.members.find((m) => m.name === 'SoloManager');
  assert.equal(soloPoolRow.quotaUsedPct, 60);
  assert.equal(soloPoolRow.poolUsedPct, 24);
  assert.equal(soloPoolRow.quotaStatus, 'ok');

  // Member detail exposes multi-window percentage quota object
  const detail = await (await req(`/api/board/member/${solo.member.id}?period=today`)).json();
  assert.equal(detail.quota.quotaMode, 'pool');
  assert.equal(detail.quota.quotaPct, 40);
  assert.equal(detail.quota.today.quotaUsedPct, 60);

  db.close();
});

test('Google Family email SHA-256 binding: skips non-family sync buckets, masks email by default and honors the explicit full-display setting', async () => {
  const { hashEmailSha256, decodeInviteInput } = await import('../packages/core/src/index.mjs');
  const db = createSqliteAdapter(':memory:');
  const now = Date.UTC(2026, 10, 29, 11, 0, 0);
  const hourMs = Date.UTC(2026, 10, 29, 10, 0, 0);
  const app = createApp({
    db,
    adminKey: 'fam-acct-key',
    publicBaseUrl: 'https://fam.example.com',
    nowFn: () => now,
  });
  const adminHeaders = { 'X-Admin-Key': 'fam-acct-key' };
  const req = (path, { method = 'GET', headers = {}, body } = {}) =>
    app(
      new Request(`https://fam.example.com${path}`, {
        method,
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );

  const expectedHash = hashEmailSha256('Alice.Member@gmail.com');
  const wrongHash = hashEmailSha256('other.account@gmail.com');

  // 1. Invalid email rejected cleanly
  const badEmail = await req('/api/admin/members', {
    method: 'POST',
    headers: adminHeaders,
    body: { name: 'Bad', email: 'not-an-email' },
  });
  assert.equal(badEmail.status, 400);

  // 2. Create member with bound Google Family email -> invite embeds SHA-256 hash, admin overview shows masked hint only
  const created = await (
    await req('/api/admin/members', {
      method: 'POST',
      headers: adminHeaders,
      body: { name: 'Alice', role: 'member', email: 'Alice.Member@gmail.com', usageSince: null },
    })
  ).json();
  assert.equal(created.member.accountBound, true);
  assert.equal(created.member.emailHint, 'al***@gmail.com');
  assert.equal(decodeInviteInput(created.inviteUri).expectedEmailHash, expectedHash);

  // 3. Sync from non-family Google account (`wrongHash`) -> server rejects/skips buckets and marks status = 'mismatch'
  const mismatchSync = await (
    await req('/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${created.token}` },
      body: {
        deviceId: 'dev_alice_mac',
        account: { emailHash: wrongHash, source: 'cli-token', status: 'mismatch' },
        buckets: [
          {
            hourMs,
            source: 'cli',
            model: 'Gemini 4 Neon',
            inputTokens: 1_000_000,
            outputTokens: 100_000,
            cacheReadTokens: 0,
            steps: 10,
          },
        ],
      },
    })
  ).json();
  assert.equal(mismatchSync.ok, true);
  assert.equal(mismatchSync.acceptedBuckets, 0);
  assert.equal(mismatchSync.pausedByAccountMismatch, true);
  assert.equal(mismatchSync.member.accountStatus, 'mismatch');
  assert.equal(mismatchSync.member.expectedEmailHash, expectedHash);
  assert.equal(mismatchSync.member.dailyUsedUsd, 0);

  // The default public response masks email and omits the stored fingerprint.
  const boardMismatch = await (await req('/api/board?period=today')).json();
  const aliceMismatch = boardMismatch.members[0];
  assert.equal(aliceMismatch.accountBound, true);
  assert.equal(aliceMismatch.email, 'al***@gmail.com');
  assert.equal(aliceMismatch.emailHint, 'al***@gmail.com');
  assert.equal(aliceMismatch.accountStatus, 'mismatch');
  assert.equal(aliceMismatch.usedUsd, 0);
  assert.equal(boardMismatch.rules.maskPublicEmail, true);
  const rawBoardStr = JSON.stringify(boardMismatch);
  assert.equal(rawBoardStr.includes(expectedHash), false);

  assert.equal(rawBoardStr.includes('alice.member@gmail.com'), false);
  const maskOff = await req('/api/admin/settings', { method: 'PATCH', headers: adminHeaders, body: { maskPublicEmail: false } });
  assert.equal(maskOff.status, 200);
  const boardOpen = await (await req('/api/board')).json();
  assert.equal(boardOpen.rules.maskPublicEmail, false);
  assert.equal(boardOpen.members[0].email, 'alice.member@gmail.com');

  // 5. Switch to bound family email (`expectedHash`) -> server accepts buckets and flips status to 'verified'
  const verifiedSync = await (
    await req('/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${created.token}` },
      body: {
        deviceId: 'dev_alice_mac',
        account: { emailHash: expectedHash, source: 'cli-token', status: 'verified' },
        buckets: [
          {
            hourMs,
            source: 'cli',
            model: 'Gemini 4 Neon',
            inputTokens: 500_000,
            outputTokens: 0,
            cacheReadTokens: 0,
            steps: 4,
          },
        ],
      },
    })
  ).json();
  assert.equal(verifiedSync.acceptedBuckets, 1);
  assert.equal(verifiedSync.pausedByAccountMismatch, false);
  assert.equal(verifiedSync.member.accountStatus, 'verified');
  assert.equal(verifiedSync.member.dailyUsedUsd, 1.5);

  // 6. Admin can unbind email via "-" without losing historical family usage
  const unbindRes = await (
    await req(`/api/admin/members/${created.member.id}`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: { email: '-' },
    })
  ).json();
  assert.equal(unbindRes.accountBound, false);
  assert.equal(unbindRes.accountStatus, 'unbound');

  db.close();
});

test('3-Tier Dynamic Pricing Engine: live models.dev sync + Tier 1 customPricing dynamically re-prices historical buckets', async () => {
  const db = createSqliteAdapter(':memory:');
  const now = Date.UTC(2026, 10, 29, 12, 0, 0);
  const hourMs = Date.UTC(2026, 10, 29, 11, 0, 0);

  const mockModelsDev = {
    google: {
      models: {
        'gemini-4-hydrogen': { name: 'Gemini 4 Hydrogen', cost: { input: 1.0, output: 5.0, cache_read: 0.05 } },
        'gemini-4-neon': { name: 'Gemini 4 Neon', cost: { input: 3.0, output: 15.0, cache_read: 0.15 } },
        'gemini-4-carbon': { name: 'Gemini 4 Carbon', cost: { input: 2.0, output: 10.0, cache_read: 0.1 } },
        'gemini-4-argon': { name: 'Gemini 4 Argon', cost: { input: 2.0, output: 10.0, cache_read: 0.1 } },
        'gemini-3.8-flash': { name: 'Gemini 3.8 Flash', cost: { input: 0.75, output: 3.75, cache_read: 0.075 } },
      },
    },
  };

  const mockFetch = async (url) => {
    assert.match(String(url), /models\.dev/);
    return new Response(JSON.stringify(mockModelsDev), {
      status: 200,
      headers: { 'Content-Type': 'application/json', ETag: '"v-test-1"' },
    });
  };

  const app = createApp({
    db,
    adminKey: 'pricing-admin-key',
    publicBaseUrl: 'https://fam.example.com',
    nowFn: () => now,
    fetchFn: mockFetch,
  });
  const adminHeaders = { 'X-Admin-Key': 'pricing-admin-key' };
  const req = (path, { method = 'GET', headers = {}, body } = {}) =>
    app(
      new Request(`https://fam.example.com${path}`, {
        method,
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );

  // 1. Create member & sync 1M input + 200k output + 4M cacheRead on Gemini 4 Hydrogen
  // Tier 3 builtin rate ($1.5 / $7.5 / $0.075): 1.5 + 1.5 + 0.3 = $3.30
  const created = await (
    await req('/api/admin/members', {
      method: 'POST',
      headers: adminHeaders,
      body: { name: 'Pricer', role: 'manager', usageSince: null },
    })
  ).json();

  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${created.token}` },
    body: {
      deviceId: 'dev_pricer',
      buckets: [
        {
          hourMs,
          source: 'desktop',
          model: 'Gemini 4 Hydrogen',
          inputTokens: 1_000_000,
          outputTokens: 200_000,
          cacheReadTokens: 4_000_000,
          steps: 5,
        },
      ],
    },
  });

  const boardBuiltin = await (await req('/api/board?period=today')).json();
  assert.equal(boardBuiltin.rules.pricingSource, 'builtin');
  assert.equal(boardBuiltin.summary.totalUsd, 3.3);

  // 2. Sync Tier 2 models.dev cache ($1.0 / $5.0 / $0.05) -> existing bucket dynamically re-prices to 1.0 + 1.0 + 0.2 = $2.20
  const syncRes = await (
    await req('/api/admin/pricing-sync', {
      method: 'POST',
      headers: adminHeaders,
      body: { source: 'models.dev' },
    })
  ).json();
  assert.equal(syncRes.ok, true);
  assert.equal(syncRes.source, 'models.dev');
  assert.equal(syncRes.count, 5);

  const boardCached = await (await req('/api/board?period=today')).json();
  assert.equal(boardCached.rules.pricingSource, 'models.dev');
  assert.equal(boardCached.rules.pricingCount, 5);
  assert.equal(boardCached.summary.totalUsd, 2.2);

  // 3. Tier 1 admin customPricing override ($2.0 / $8.0 / $0.1) beats Tier 2 cache -> 2.0 + 1.6 + 0.4 = $4.00
  await req('/api/admin/settings', {
    method: 'PATCH',
    headers: adminHeaders,
    body: {
      customPricing: {
        'gemini-4-hydrogen': { input: 2.0, output: 8.0, cacheRead: 0.1 },
      },
    },
  });
  const boardCustom = await (await req('/api/board?period=today')).json();
  assert.equal(boardCustom.summary.totalUsd, 4.0);

  // 4. Clearing customPricing falls back cleanly to Tier 2 models.dev cache ($2.20)
  await req('/api/admin/settings', {
    method: 'PATCH',
    headers: adminHeaders,
    body: { customPricing: null },
  });
  const boardFallback = await (await req('/api/board?period=today')).json();
  assert.equal(boardFallback.summary.totalUsd, 2.2);

  db.close();
});

test('Custom date range & yesterday window: filters both lower and upper bounds across board, detail, and CSV', async () => {
  const db = createSqliteAdapter(':memory:');
  // 2026-11-30 12:00 UTC+8 = 2026-11-30 04:00 UTC
  const now = Date.UTC(2026, 10, 30, 4, 0, 0);
  const app = createApp({
    db,
    adminKey: 'range-admin-key',
    publicBaseUrl: 'https://fam.example.com',
    nowFn: () => now,
  });
  const adminHeaders = { 'X-Admin-Key': 'range-admin-key' };
  const req = (path, { method = 'GET', headers = {}, body } = {}) =>
    app(
      new Request(`https://fam.example.com${path}`, {
        method,
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );

  const created = await (
    await req('/api/admin/members', {
      method: 'POST',
      headers: adminHeaders,
      body: { name: 'Ranger', role: 'manager', usageSince: null },
    })
  ).json();

  // Seed 3 distinct UTC+8 days:
  // Nov 27 10:00 UTC+8 = Nov 27 02:00 UTC -> 1M input Gemini 4 Neon = $3.00
  // Nov 29 14:00 UTC+8 = Nov 29 06:00 UTC (yesterday) -> 2M input Gemini 4 Neon = $6.00
  // Nov 30 10:00 UTC+8 = Nov 30 02:00 UTC (today) -> 3M input Gemini 4 Neon = $9.00
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${created.token}` },
    body: {
      deviceId: 'dev_ranger',
      buckets: [
        { hourMs: Date.UTC(2026, 10, 27, 2, 0, 0), source: 'cli', model: 'Gemini 4 Neon', inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, steps: 1 },
        { hourMs: Date.UTC(2026, 10, 29, 6, 0, 0), source: 'cli', model: 'Gemini 4 Neon', inputTokens: 2_000_000, outputTokens: 0, cacheReadTokens: 0, steps: 2 },
        { hourMs: Date.UTC(2026, 10, 30, 2, 0, 0), source: 'cli', model: 'Gemini 4 Neon', inputTokens: 3_000_000, outputTokens: 0, cacheReadTokens: 0, steps: 3 },
      ],
    },
  });

  // 1. Yesterday excludes today ($9) and Nov 27 ($3) -> exact $6.00 and 24h slots for Nov 29
  const yest = await (await req('/api/board?period=yesterday')).json();
  assert.equal(yest.period, 'yesterday');
  assert.equal(yest.window.fromDate, '2026-11-29');
  assert.equal(yest.window.toDate, '2026-11-29');
  assert.equal(yest.window.days, 1);
  assert.equal(yest.summary.totalUsd, 6);
  assert.equal(yest.hourly.length, 24);
  assert.equal(yest.hourly.reduce((s, h) => s + h.usd, 0), 6);

  // 2. Custom range Nov 27..Nov 29 (even passed reversed!) includes Nov 27 ($3) + Nov 29 ($6) = $9, excludes today ($9)
  const custom = await (await req('/api/board?period=custom&from=2026-11-29&to=2026-11-27')).json();
  assert.equal(custom.period, 'custom');
  assert.equal(custom.window.fromDate, '2026-11-27');
  assert.equal(custom.window.toDate, '2026-11-29');
  assert.equal(custom.window.days, 3);
  assert.equal(custom.summary.totalUsd, 9);
  assert.equal(custom.dailyTrend.length, 3);

  // 3. Member detail and CSV export respect custom from..to range
  const detail = await (await req(`/api/board/member/${created.member.id}?period=custom&from=2026-11-27&to=2026-11-28`)).json();
  assert.equal(detail.periodUsd, 3);

  const csvRes = await req('/api/board/export.csv?period=custom&from=2026-11-27&to=2026-11-29');
  assert.equal(csvRes.status, 200);
  assert.match(csvRes.headers.get('content-disposition') || '', /agy-family-2026-11-27_2026-11-29\.csv/);

  // 4. Clean title & SVG favicon served on /favicon.svg and /favicon.ico
  const htmlRes = await req('/');
  const html = await htmlRes.text();
  assert.equal(htmlRes.status, 200);
  assert.ok(html.includes('<title>Antigravity 家庭组</title>'));
  assert.ok(html.includes('rel="icon" type="image/svg+xml"'));
  const favSvg = await req('/favicon.svg');
  assert.equal(favSvg.status, 200);
  assert.match(favSvg.headers.get('content-type') || '', /image\/svg\+xml/);
  assert.ok((await favSvg.text()).includes('#f54e00'));
  const favIco = await req('/favicon.ico');
  assert.equal(favIco.status, 200);

  // 5. Analytics enrichments: period-over-period comparison, stacked byMember, model rate, thinking tokens, auto-distinct colors, pricingTable
  const todayBoard = await (await req('/api/board?period=today')).json();
  assert.equal(todayBoard.summary.totalUsd, 9);
  assert.equal(todayBoard.comparison.labelKey, 'yesterday');
  assert.equal(todayBoard.comparison.prevTotalUsd, 6);
  assert.equal(todayBoard.comparison.deltaUsdPct, 50); // ($9 - $6) / $6 = +50%
  assert.ok(todayBoard.modelBreakdown[0].rate && todayBoard.modelBreakdown[0].rate.input === 3);
  assert.equal(todayBoard.tokensBreakdown.inputUsd, 9);
  assert.ok(todayBoard.hourly.some((h) => Array.isArray(h.byMember) && h.byMember.length === 1 && h.byMember[0].name === 'Ranger'));

  const mem2 = await (
    await req('/api/admin/members', {
      method: 'POST',
      headers: adminHeaders,
      body: { name: 'Second', role: 'member' },
    })
  ).json();
  assert.notEqual(mem2.member.color, created.member.color);

  const overview = await (await req('/api/admin/overview', { headers: adminHeaders })).json();
  assert.ok(typeof overview.serverVersion === 'string' && overview.serverVersion.length > 0);
  assert.ok(Array.isArray(overview.pricingTable) && overview.pricingTable.length >= 20);

  db.close();
});

test('device & IP telemetry: masks IP by default on board and detail, and honors the explicit full-display setting', async () => {
  const db = createSqliteAdapter(':memory:');
  const now = Date.UTC(2026, 10, 30, 8, 0, 0);
  const app = createApp({
    db,
    adminKey: 'dev-ip-key',
    publicBaseUrl: 'https://devip.example.com',
    nowFn: () => now,
  });
  const adminHeaders = { 'X-Admin-Key': 'dev-ip-key' };
  const req = (path, { method = 'GET', headers = {}, body } = {}) =>
    app(
      new Request(`https://devip.example.com${path}`, {
        method,
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );

  const created = await (
    await req('/api/admin/members', {
      method: 'POST',
      headers: adminHeaders,
      body: { name: 'TeleUser', role: 'manager' },
    })
  ).json();

  // Sync from Device 1 (macOS, IPv4, US) with usage buckets
  const s1 = await req('/api/sync', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${created.token}`,
      'CF-Connecting-IP': '203.0.113.42',
      'cf-ipcountry': 'US',
    },
    body: {
      deviceId: 'dev_macbook_abcd',
      client: { kind: 'cli', version: '0.3.1', platform: 'macOS' },
      buckets: [
        {
          hourMs: Date.UTC(2026, 10, 30, 7, 0, 0),
          source: 'cli',
          model: 'Gemini 4 Neon',
          inputTokens: 1_000_000,
          outputTokens: 0,
          cacheReadTokens: 0,
          steps: 2,
        },
      ],
    },
  });
  assert.equal(s1.status, 200);

  // Sync heartbeat-only (0 buckets) from Device 2 (Windows, IPv6, JP)
  const s2 = await req('/api/sync', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${created.token}`,
      'CF-Connecting-IP': '2001:db8:85a3::8a2e:370:7334',
      'cf-ipcountry': 'JP',
    },
    body: {
      deviceId: 'dev_winpc_9876',
      client: { kind: 'extension', version: '0.3.1', platform: 'win32' },
      buckets: [],
    },
  });
  assert.equal(s2.status, 200);

  // 1. Admin overview exposes full connecting IP, normalized OS platform, and country for both devices
  const overview = await (await req('/api/admin/overview', { headers: adminHeaders })).json();
  const adminMember = overview.members.find((m) => m.id === created.member.id);
  assert.equal(adminMember.devices.length, 2);
  const macDev = adminMember.devices.find((d) => d.deviceId === 'dev_macbook_abcd');
  const winDev = adminMember.devices.find((d) => d.deviceId === 'dev_winpc_9876');
  assert.equal(macDev.lastIp, '203.0.113.42');
  assert.equal(macDev.lastCountry, 'US');
  assert.equal(macDev.platform, 'macOS');
  assert.equal(macDev.clientVersion, '0.3.1');
  assert.equal(winDev.lastIp, '2001:db8:85a3::8a2e:370:7334');
  assert.equal(winDev.lastCountry, 'JP');
  assert.equal(winDev.platform, 'Windows');

  const board = await (await req('/api/board?period=today')).json();
  assert.equal(board.rules.maskPublicIp, true);
  const boardStr = JSON.stringify(board);
  assert.equal(boardStr.includes('203.0.113.42'), false);
  assert.equal(boardStr.includes('8a2e:370:7334'), false);
  assert.equal(boardStr.includes('dev_macbook_abcd'), false);
  const pubRow = board.members.find((m) => m.id === created.member.id);
  assert.equal(pubRow.deviceCount, 2);
  assert.ok(['#abcd', '#9876'].includes(pubRow.lastDeviceTag));
  assert.equal(pubRow.isNewDevice, true);
  assert.equal(pubRow.lastCity, '');
  assert.equal(pubRow.recentDevices.length, 2);
  assert.ok(['macOS', 'Windows'].includes(pubRow.lastPlatform));
  assert.ok(['203.0.*.*', '2001:db8:*:*'].includes(pubRow.lastMaskedIp));

  const detail = await (await req(`/api/board/member/${created.member.id}?period=today`)).json();
  const detailStr = JSON.stringify(detail);
  assert.equal(detailStr.includes('203.0.113.42'), false);
  assert.equal(detailStr.includes('8a2e:370:7334'), false);
  assert.equal(detailStr.includes('dev_macbook_abcd'), false);
  assert.equal(detailStr.includes('dev_winpc_9876'), false);
  assert.equal(detail.devices.length, 2);
  const pubMac = detail.devices.find((d) => d.deviceTag === '#abcd');
  const pubWin = detail.devices.find((d) => d.deviceTag === '#9876');
  assert.equal(pubMac.deviceId, '#abcd');
  assert.equal(pubMac.maskedIp, '203.0.*.*');
  assert.equal(pubMac.country, 'US');
  assert.equal(pubMac.platform, 'macOS');
  assert.equal(pubWin.deviceId, '#9876');
  assert.equal(pubWin.maskedIp, '2001:db8:*:*');
  assert.equal(pubWin.country, 'JP');
  assert.equal(pubWin.platform, 'Windows');

  const maskOff = await req('/api/admin/settings', { method: 'PATCH', headers: adminHeaders, body: { maskPublicIp: false } });
  assert.equal(maskOff.status, 200);
  const boardOpen = await (await req('/api/board?period=today')).json();
  assert.equal(boardOpen.rules.maskPublicIp, false);
  assert.equal(JSON.stringify(boardOpen).includes('dev_macbook_abcd'), false);
  const pubRowOpen = boardOpen.members.find((m) => m.id === created.member.id);
  assert.equal(pubRowOpen.deviceCount, 2);
  assert.ok(['macOS', 'Windows'].includes(pubRowOpen.lastPlatform));
  assert.ok(['203.0.113.42', '2001:db8:85a3::8a2e:370:7334'].includes(pubRowOpen.lastMaskedIp));

  const detailOpen = await (await req(`/api/board/member/${created.member.id}?period=today`)).json();
  assert.equal(detailOpen.devices.find((d) => d.deviceTag === '#abcd').maskedIp, '203.0.113.42');
  assert.equal(detailOpen.devices.find((d) => d.deviceTag === '#9876').maskedIp, '2001:db8:85a3::8a2e:370:7334');

  // 4. Deleting member cleans up member_devices rows
  const delRes = await req(`/api/admin/members/${created.member.id}`, { method: 'DELETE', headers: adminHeaders });
  assert.equal(delRes.status, 200);
  const remainingDevs = await db.all('SELECT * FROM member_devices WHERE member_id = ?', [created.member.id]);
  assert.equal(remainingDevs.length, 0);

  db.close();
});

test('master subscription quota: only manager or admin API updates master quota, auto-resets expired windows, and alerts when low', async () => {
  const db = createSqliteAdapter(':memory:');
  const webhooks = [];
  const mockFetch = async (url, opts) => {
    webhooks.push({ url, body: JSON.parse(opts.body) });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  let now = Date.UTC(2026, 10, 30, 12, 0, 0);
  const app = createApp({
    db,
    adminKey: 'mq-admin-key',
    publicBaseUrl: 'https://master.example.com',
    fetchFn: mockFetch,
    nowFn: () => now,
  });
  const adminHeaders = { 'X-Admin-Key': 'mq-admin-key' };
  const req = (path, { method = 'GET', headers = {}, body } = {}) =>
    app(
      new Request(`https://master.example.com${path}`, {
        method,
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );

  await req('/api/admin/settings', {
    method: 'PATCH',
    headers: adminHeaders,
    body: { webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/master-test' },
  });

  const mgr = await (
    await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'Owner', role: 'manager' } })
  ).json();
  const mem = await (
    await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'Guest', role: 'member' } })
  ).json();

  // 1. Regular member sending subscriptionQuota MUST NOT overwrite master quota
  const guestSync = await (
    await req('/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${mem.token}` },
      body: {
        deviceId: 'guest_dev',
        buckets: [],
        subscriptionQuota: {
          planTier: 'Free',
          buckets: { 'gemini-5h': { remainingFraction: 0.1 }, 'gemini-weekly': { remainingFraction: 0.1 } },
        },
      },
    })
  ).json();
  assert.equal(guestSync.masterQuotaUpdated, false);
  assert.equal(guestSync.masterSubscriptionQuota.configured, false);

  // 2. Manager (主号) sending subscriptionQuota updates master quota on board & admin overview
  const mgrSync = await (
    await req('/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${mgr.token}` },
      body: {
        deviceId: 'mgr_dev',
        buckets: [],
        subscriptionQuota: {
          planTier: 'ULTRA',
          accountLabel: 'ow***@gmail.com',
          source: 'agy-bar',
          observedAt: now - 60_000,
          buckets: {
            'gemini-5h': { remainingFraction: 0.8, resetTime: new Date(now + 2 * 3_600_000).toISOString() },
            'gemini-weekly': { remainingFraction: 0.385, resetTime: new Date(now + 3 * 86_400_000).toISOString() },
            '3p-5h': { remainingFraction: 1 },
            '3p-weekly': { remainingFraction: 1 },
          },
        },
      },
    })
  ).json();
  assert.equal(mgrSync.masterQuotaUpdated, true);
  assert.equal(mgrSync.masterSubscriptionQuota.configured, true);
  assert.equal(mgrSync.masterSubscriptionQuota.planTier, 'Google AI Ultra');
  assert.equal(mgrSync.masterSubscriptionQuota.gemini.fiveHourPct, 80);
  assert.equal(mgrSync.masterSubscriptionQuota.gemini.weeklyPct, 38.5);
  assert.equal(webhooks.length, 0);

  const board = await (await req('/api/board?period=today')).json();
  assert.equal(board.masterSubscriptionQuota.configured, true);
  assert.equal(board.masterSubscriptionQuota.planTier, 'Google AI Ultra');
  assert.equal(board.masterSubscriptionQuota.gemini.fiveHourPct, 80);
  assert.equal(board.masterSubscriptionQuota.gemini.weeklyPct, 38.5);
  assert.equal(board.masterSubscriptionQuota.thirdParty.weeklyPct, 100);

  // 3. Advancing past 5h reset auto-normalizes gemini-5h to 100% while keeping weekly at 38.5%
  now += 3 * 3_600_000;
  const boardAfterReset = await (await req('/api/board?period=today')).json();
  assert.equal(boardAfterReset.masterSubscriptionQuota.gemini.fiveHourPct, 100);
  assert.equal(boardAfterReset.masterSubscriptionQuota.gemini.weeklyPct, 38.5);

  // 4. Admin direct endpoint (`POST /api/admin/master-quota`) supports headless master sync & triggers low-quota webhook when weekly <= 15%
  const lowRes = await (
    await req('/api/admin/master-quota', {
      method: 'POST',
      headers: adminHeaders,
      body: {
        planTier: 'Google AI Ultra',
        source: 'agy-bar-refresh',
        gemini5hPct: 25,
        geminiWeeklyPct: 12,
        geminiWeeklyResetAt: now + 2 * 86_400_000,
        thirdParty5hPct: 100,
        thirdPartyWeeklyPct: 100,
      },
    })
  ).json();
  assert.equal(lowRes.ok, true);
  assert.equal(lowRes.masterSubscriptionQuota.status, 'low');
  assert.equal(lowRes.masterSubscriptionQuota.gemini.weeklyPct, 12);
  assert.equal(webhooks.length, 1);
  assert.ok(webhooks[0].body.content.text.includes('12%'));

  // 4b. When manager has a bound email, mismatched emailHash on /api/admin/master-quota (409) or /api/sync MUST NOT overwrite master quota
  const { hashEmailSha256 } = await import('../packages/core/src/index.mjs');
  const patchMgr = await req(`/api/admin/members/${mgr.member.id}`, {
    method: 'PATCH',
    headers: adminHeaders,
    body: { email: 'xyy4718@gmail.com' },
  });
  assert.equal(patchMgr.status, 200);
  const wrongAcctHash = hashEmailSha256('xy060734@gmail.com');
  const rightAcctHash = hashEmailSha256('xyy4718@gmail.com');

  const wrongAdminPush = await req('/api/admin/master-quota', {
    method: 'POST',
    headers: adminHeaders,
    body: {
      emailHash: wrongAcctHash,
      planTier: 'Free',
      accountLabel: 'xy***@gmail.com',
      gemini5hPct: 99,
      geminiWeeklyPct: 99,
    },
  });
  assert.equal(wrongAdminPush.status, 409);

  const wrongSyncPush = await (
    await req('/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${mgr.token}` },
      body: {
        deviceId: 'mgr_dev',
        account: { emailHash: wrongAcctHash, source: 'cli-token' },
        buckets: [],
        subscriptionQuota: {
          emailHash: wrongAcctHash,
          isMasterExplicit: true,
          planTier: 'Free',
          gemini5hPct: 99,
          geminiWeeklyPct: 99,
        },
      },
    })
  ).json();
  assert.equal(wrongSyncPush.masterQuotaUpdated, false);
  assert.equal(wrongSyncPush.masterSubscriptionQuota.planTier, 'Google AI Ultra');
  assert.equal(wrongSyncPush.masterSubscriptionQuota.gemini.weeklyPct, 12);

  const rightAdminPush = await req('/api/admin/master-quota', {
    method: 'POST',
    headers: adminHeaders,
    body: {
      emailHash: rightAcctHash,
      planTier: 'Google AI Pro',
      gemini5hPct: 66,
      geminiWeeklyPct: 77,
    },
  });
  assert.equal(rightAdminPush.status, 200);
  const rightJson = await rightAdminPush.json();
  assert.equal(rightJson.masterSubscriptionQuota.planTier, 'Google AI Pro');
  assert.equal(rightJson.masterSubscriptionQuota.gemini.fiveHourPct, 66);

  // 5. HTML exposes Master Subscription Quota UI, auto-refresh selector (default 2m), and DELETE clears it cleanly
  const html = await (await req('/')).text();
  assert.ok(html.includes('masterQuotaBtn'));
  assert.ok(html.includes('pane-master'));
  assert.ok(html.includes('id="autoRefreshSelect"'));
  assert.ok(html.includes('<option value="120" selected>2m</option>'));

  const clr = await (await req('/api/admin/master-quota', { method: 'DELETE', headers: adminHeaders })).json();
  assert.equal(clr.masterSubscriptionQuota.configured, false);

  db.close();
});

test('collaborative family quota reconciliation: verified members sync shared pool while master is idle, monotonic anti-rollback and tier outlier guard work cleanly', async () => {
  const { hashEmailSha256 } = await import('../packages/core/src/index.mjs');
  const db = createSqliteAdapter(':memory:');
  let now = Date.UTC(2026, 11, 1, 10, 0, 0);
  const app = createApp({
    db,
    adminKey: 'collab-quota-key',
    publicBaseUrl: 'https://collab.example.com',
    nowFn: () => now,
  });
  const adminHeaders = { 'X-Admin-Key': 'collab-quota-key' };
  const req = (path, { method = 'GET', headers = {}, body } = {}) =>
    app(
      new Request(`https://collab.example.com${path}`, {
        method,
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );

  const mgr = await (
    await req('/api/admin/members', {
      method: 'POST',
      headers: adminHeaders,
      body: { name: 'xy', role: 'manager', email: 'xyy4718@gmail.com' },
    })
  ).json();
  const memA = await (
    await req('/api/admin/members', {
      method: 'POST',
      headers: adminHeaders,
      body: { name: 'lkj', role: 'member', email: 'lkj@gmail.com' },
    })
  ).json();
  const memB = await (
    await req('/api/admin/members', {
      method: 'POST',
      headers: adminHeaders,
      body: { name: 'bob', role: 'member', email: 'bob@gmail.com' },
    })
  ).json();

  const lkjHash = hashEmailSha256('lkj@gmail.com');
  const bobHash = hashEmailSha256('bob@gmail.com');
  const wrongHash = hashEmailSha256('xy060734@gmail.com');
  const reset5hIso = new Date(now + 4 * 3_600_000).toISOString();
  const resetWkIso = new Date(now + 6 * 86_400_000).toISOString();

  // 1. Manager is logged into another personal account (mismatch) -> MUST NOT pollute shared pool
  const mgrWrong = await (
    await req('/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${mgr.token}` },
      body: {
        deviceId: 'dev_xy',
        account: { emailHash: wrongHash, source: 'cli-token' },
        buckets: [],
        subscriptionQuota: {
          emailHash: wrongHash,
          planTier: 'Google AI Ultra',
          buckets: { 'gemini-5h': { remainingFraction: 0.9, resetTime: reset5hIso } },
        },
      },
    })
  ).json();
  assert.equal(mgrWrong.masterSubscriptionQuota.configured, false);

  // 2. Verified family member `lkj` syncs -> shared family pool immediately updates collaboratively even though master is idle!
  const lkjSync = await (
    await req('/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${memA.token}` },
      body: {
        deviceId: 'dev_lkj',
        account: { emailHash: lkjHash, source: 'cli-token' },
        buckets: [],
        subscriptionQuota: {
          emailHash: lkjHash,
          planTier: 'Google AI Pro',
          observedAt: now,
          buckets: {
            'gemini-5h': { remainingFraction: 0.74, resetTime: reset5hIso },
            'gemini-weekly': { remainingFraction: 0.81, resetTime: resetWkIso },
            '3p-5h': { remainingFraction: 1 },
            '3p-weekly': { remainingFraction: 1 },
          },
        },
      },
    })
  ).json();
  assert.equal(lkjSync.masterQuotaUpdated, true);
  assert.equal(lkjSync.masterSubscriptionQuota.configured, true);
  assert.equal(lkjSync.masterSubscriptionQuota.syncMode, 'collaborative');
  assert.equal(lkjSync.masterSubscriptionQuota.accountLabel, 'xy***@gmail.com');
  assert.equal(JSON.stringify(lkjSync).includes('xyy4718@gmail.com'), false);
  assert.equal(lkjSync.masterSubscriptionQuota.planTier, 'Google AI Pro');
  assert.equal(lkjSync.masterSubscriptionQuota.gemini.fiveHourPct, 74);
  assert.equal(lkjSync.masterSubscriptionQuota.gemini.weeklyPct, 81);
  assert.equal(lkjSync.masterSubscriptionQuota.latestContributorName, 'lkj');

  // 3. Verified member `bob` sends a STALE higher 82% in the SAME 5h reset window -> monotonic guard keeps 74% (no rollback!)
  now += 60_000;
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${memB.token}` },
    body: {
      deviceId: 'dev_bob',
      account: { emailHash: bobHash, source: 'cli-token' },
      buckets: [],
      subscriptionQuota: {
        emailHash: bobHash,
        planTier: 'Google AI Pro',
        observedAt: now,
        buckets: {
          'gemini-5h': { remainingFraction: 0.82, resetTime: reset5hIso },
          'gemini-weekly': { remainingFraction: 0.85, resetTime: resetWkIso },
        },
      },
    },
  });
  const board1 = await (await req('/api/board?period=today')).json();
  assert.equal(board1.masterSubscriptionQuota.gemini.fiveHourPct, 74);
  assert.equal(board1.masterSubscriptionQuota.gemini.weeklyPct, 81);
  assert.equal(board1.masterSubscriptionQuota.contributorCount, 2);
  assert.equal(board1.masterSubscriptionQuota.accountLabel, 'xy***@gmail.com');
  const lkjRow = board1.members.find((m) => m.name === 'lkj');
  const bobRow = board1.members.find((m) => m.name === 'bob');
  assert.equal(lkjRow.subscriptionQuota.gemini.fiveHourPct, 74);
  assert.equal(bobRow.subscriptionQuota.gemini.fiveHourPct, 82);

  // 4. `bob` consumes more and reports 65% in same window -> reconciler drops cleanly to 65%
  now += 60_000;
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${memB.token}` },
    body: {
      deviceId: 'dev_bob',
      account: { emailHash: bobHash, source: 'cli-token' },
      buckets: [],
      subscriptionQuota: {
        emailHash: bobHash,
        planTier: 'Google AI Pro',
        observedAt: now,
        buckets: {
          'gemini-5h': { remainingFraction: 0.65, resetTime: reset5hIso },
          'gemini-weekly': { remainingFraction: 0.79, resetTime: resetWkIso },
        },
      },
    },
  });
  const board2 = await (await req('/api/board?period=today')).json();
  assert.equal(board2.masterSubscriptionQuota.gemini.fiveHourPct, 65);
  assert.equal(board2.masterSubscriptionQuota.gemini.weeklyPct, 79);

  // 5. Manager later syncs `60%` -> syncMode upgrades to 'reconciled' with all 3 contributors
  now += 60_000;
  await req('/api/admin/master-quota', {
    method: 'POST',
    headers: adminHeaders,
    body: {
      emailHash: hashEmailSha256('xyy4718@gmail.com'),
      planTier: 'Google AI Pro',
      observedAt: now,
      buckets: {
        'gemini-5h': { remainingFraction: 0.6, resetTime: reset5hIso },
        'gemini-weekly': { remainingFraction: 0.78, resetTime: resetWkIso },
      },
    },
  });
  const board3 = await (await req('/api/board?period=today')).json();
  assert.equal(board3.masterSubscriptionQuota.syncMode, 'reconciled');
  assert.equal(board3.masterSubscriptionQuota.gemini.fiveHourPct, 60);
  assert.equal(board3.masterSubscriptionQuota.contributorCount, 3);

  db.close();
});

test('cli-only passwordless auth: one-time CLI tickets, HttpOnly sessions, instant revocation, and CSRF-guarded admin cookie', async () => {
  const db = createSqliteAdapter(':memory:');
  const now = Date.UTC(2026, 10, 30, 18, 0, 0);
  const app = createApp({
    db,
    adminKey: 'cli-auth-admin-key',
    publicBaseUrl: 'https://private.example.com',
    nowFn: () => now,
  });
  const adminHeaders = { 'X-Admin-Key': 'cli-auth-admin-key' };
  const req = (path, { method = 'GET', headers = {}, body } = {}) =>
    app(
      new Request(`https://private.example.com${path}`, {
        method,
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );

  // Switch board to cli-only access mode
  const setRes = await req('/api/admin/settings', {
    method: 'PATCH',
    headers: adminHeaders,
    body: { boardAccessMode: 'cli-only' },
  });
  assert.equal(setRes.status, 200);

  const mem = await (
    await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'Bob', role: 'member' } })
  ).json();

  // 1. Anonymous requests to board/member/csv are strictly blocked (401, cli-only, no wildcard CORS)
  const anonBoard = await req('/api/board?period=today');
  assert.equal(anonBoard.status, 401);
  assert.equal(anonBoard.headers.get('access-control-allow-origin'), null);
  assert.equal((await anonBoard.json()).authMode, 'cli-only');
  assert.equal((await req(`/api/board/member/${mem.member.id}`)).status, 401);
  assert.equal((await req('/api/board/export.csv')).status, 401);

  // 2. CLI Bearer member token works directly for /api/board
  const cliBoardRes = await req('/api/board?period=today', { headers: { Authorization: `Bearer ${mem.token}` } });
  assert.equal(cliBoardRes.status, 200);
  const cliBoard = await cliBoardRes.json();
  assert.equal(cliBoard.viewer.authenticated, true);
  assert.equal(cliBoard.viewer.memberId, mem.member.id);
  assert.equal(cliBoard.viewer.isAdmin, false);

  // 3. Member mints one-time CLI login ticket & redeems via /auth/enter -> HttpOnly Secure cookie
  const ticketRes = await req('/api/auth/ticket', {
    method: 'POST',
    headers: { Authorization: `Bearer ${mem.token}` },
    body: { ttlSec: 60 },
  });
  assert.equal(ticketRes.status, 200);
  const ticketData = await ticketRes.json();
  assert.equal(ticketData.scope, 'member');
  assert.ok(ticketData.enterUrl.startsWith('https://private.example.com/auth/enter?t='));

  const enterPath = new URL(ticketData.enterUrl).pathname + new URL(ticketData.enterUrl).search;
  const enterRes = await req(enterPath);
  assert.equal(enterRes.status, 302);
  assert.equal(enterRes.headers.get('location'), '/');
  const setCookie = enterRes.headers.get('set-cookie') || '';
  assert.ok(setCookie.includes('agf_session='));
  assert.ok(setCookie.includes('HttpOnly'));
  assert.ok(setCookie.includes('Secure'));
  assert.ok(setCookie.includes('SameSite=Lax'));
  const memberCookie = setCookie.split(';')[0];

  // 4. Replaying the same one-time ticket immediately fails (401)
  const replayRes = await req(enterPath);
  assert.equal(replayRes.status, 401);

  // 5. Member cookie unlocks /api/board, identifies viewer, and CANNOT access /api/admin/overview
  const cookieBoard = await (await req('/api/board?period=today', { headers: { Cookie: memberCookie } })).json();
  assert.equal(cookieBoard.viewer.authenticated, true);
  assert.equal(cookieBoard.viewer.memberId, mem.member.id);
  assert.equal(cookieBoard.viewer.isAdmin, false);
  assert.equal((await req('/api/admin/overview', { headers: { Cookie: memberCookie } })).status, 401);

  // 6. Rotating member token IMMEDIATELY invalidates their active browser cookie
  const rotRes = await req(`/api/admin/members/${mem.member.id}/rotate`, { method: 'POST', headers: adminHeaders });
  assert.equal(rotRes.status, 200);
  assert.equal((await req('/api/board?period=today', { headers: { Cookie: memberCookie } })).status, 401);

  // 7. Admin mints ticket (even with stale revoked Bearer alongside valid X-Admin-Key!) -> passwordless admin cookie
  const admTicket = await (
    await req('/api/auth/ticket', {
      method: 'POST',
      headers: { ...adminHeaders, Authorization: `Bearer ${mem.token}` },
      body: {},
    })
  ).json();
  assert.equal(admTicket.scope, 'admin');
  const admEnterPath = new URL(admTicket.enterUrl).pathname + new URL(admTicket.enterUrl).search;
  const admEnterRes = await req(admEnterPath);
  assert.equal(admEnterRes.status, 302);
  const adminCookie = (admEnterRes.headers.get('set-cookie') || '').split(';')[0];

  // Passwordless admin GET works; cross-site mutation without CSRF header/Origin blocked (403); valid CSRF succeeds (200)
  const admOv = await req('/api/admin/overview', { headers: { Cookie: adminCookie } });
  assert.equal(admOv.status, 200);
  const csrfBlocked = await req('/api/admin/settings', {
    method: 'PATCH',
    headers: { Cookie: adminCookie },
    body: { boardTitle: 'Should Fail' },
  });
  assert.equal(csrfBlocked.status, 403);
  const csrfAllowed = await req('/api/admin/settings', {
    method: 'PATCH',
    headers: { Cookie: adminCookie, 'X-Requested-With': 'agy-family' },
    body: { boardTitle: 'Private Family Board' },
  });
  assert.equal(csrfAllowed.status, 200);

  // 8. Logout invalidates the admin session cookie immediately
  const logoutRes = await req('/api/auth/logout', { method: 'POST', headers: { Cookie: adminCookie } });
  assert.equal(logoutRes.status, 200);
  assert.ok((logoutRes.headers.get('set-cookie') || '').includes('Max-Age=0'));
  assert.equal((await req('/api/admin/overview', { headers: { Cookie: adminCookie } })).status, 401);

  db.close();
});

test('Board & member detail expose serverVersion and per-device clientKind/clientVersion', async () => {
  const db = createSqliteAdapter(':memory:');
  const app = createApp({ db, adminKey: 'ver-test-key' });
  const adminHeaders = { 'X-Admin-Key': 'ver-test-key' };
  const req = (path, { method = 'GET', headers = {}, body } = {}) =>
    app(
      new Request(`https://ver.example.com${path}`, {
        method,
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );

  const m = await (
    await req('/api/admin/members', {
      method: 'POST',
      headers: adminHeaders,
      body: { name: 'Alice', role: 'member' },
    })
  ).json();

  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${m.token}` },
    body: {
      deviceId: 'dev_ext_01',
      client: { kind: 'extension', version: '0.6.4', platform: 'Windows' },
      buckets: [],
    },
  });

  const board = await (await req('/api/board?period=today')).json();
  assert.ok(board.serverVersion);
  assert.equal(board.members.length, 1);
  assert.equal(board.members[0].lastClientKind, 'extension');
  assert.equal(board.members[0].lastClientVersion, '0.6.4');

  const detail = await (await req(`/api/board/member/${encodeURIComponent(m.member.id)}?period=today`)).json();
  assert.equal(detail.serverVersion, board.serverVersion);
  assert.equal(detail.devices.length, 1);
  assert.equal(detail.devices[0].clientKind, 'extension');
  assert.equal(detail.devices[0].clientVersion, '0.6.4');

  const html = await (await req('/')).text();
  assert.ok(html.includes('boardVersionBadge'));
  assert.ok(html.includes('footerGithubLink'));
  assert.ok(!html.includes('id="githubNavBtn"'));
  assert.ok(html.includes('https://github.com/xy-tuoren/agy-family'));
  assert.ok(html.includes('copyUpgradeCmdBtn'));
  assert.ok(html.includes('renderClientVersionTag'));
  assert.ok(html.includes('detail-kv-grid'));
  assert.ok(html.includes('detail-audit-box'));
  assert.ok(html.includes('agy-family sync --refresh-quota'));
  assert.ok(html.includes('togglePricingEditorBtn'));
  assert.ok(html.includes('syncPricingBtn'));
  assert.ok(html.includes('data-tab="notify"'));
  assert.ok(html.includes('id="pane-notify"'));
  assert.ok(html.includes('id="saveNotifyBtn"'));
  assert.ok(html.includes('fmtResetTimeShort'));
  assert.ok(html.includes('fiveHourResetAt'));
  assert.equal(html.includes('saveMasterQuotaBtn'), false);
  assert.equal(html.includes('mqTierInput'), false);
  assert.equal(html.includes('agy-family master bind'), false);
  assert.equal(html.includes('setResetDay'), false);
  assert.equal(html.includes('setPlanCost'), false);
  assert.equal(html.includes('setPlanCurrency'), false);
  db.close();
});

test('subscription quota mode: pinned + auto-inherit 100% split, per-pool weekly limits, and automatic reset preserving history', async () => {
  const db = createSqliteAdapter(':memory:');
  let clock = Date.UTC(2026, 11, 2, 10, 0, 0);
  const weeklyResetAt = clock + 5 * 24 * 3_600_000;
  const app = createApp({
    db,
    adminKey: 'sub-admin-key',
    publicBaseUrl: 'https://sub.example.com',
    nowFn: () => clock,
  });
  const adminHeaders = { 'X-Admin-Key': 'sub-admin-key' };
  const req = (path, { method = 'GET', headers = {}, body } = {}) =>
    app(
      new Request(`https://sub.example.com${path}`, {
        method,
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );

  // 1. Alice pinned 40%; Bob & Carol unset -> auto-inherit remaining 60% as 30% each (total 100%)
  const alice = await (
    await req('/api/admin/members', {
      method: 'POST',
      headers: adminHeaders,
      body: { name: 'Alice', role: 'manager', quotaPct: 40 },
    })
  ).json();
  const bob = await (
    await req('/api/admin/members', {
      method: 'POST',
      headers: adminHeaders,
      body: { name: 'Bob', role: 'member' },
    })
  ).json();
  const carol = await (
    await req('/api/admin/members', {
      method: 'POST',
      headers: adminHeaders,
      body: { name: 'Carol', role: 'member' },
    })
  ).json();

  const curHour = Math.floor(clock / 3_600_000) * 3_600_000;
  // Alice: $40 Gemini + master quota report (Gemini weekly 52.5% remaining -> 47.5% consumed; 3P weekly 60% -> 40% consumed)
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${alice.token}` },
    body: {
      usageThroughAt: clock, syncedAt: clock, lookbackDays: 31,
      odometer: { dbFiles: 1, allTimeSteps: 20, allTimeTokens: 15_000_000 },
      deviceId: 'dev_alice',
      buckets: [
        {
          hourMs: curHour,
          source: 'desktop',
          model: 'Gemini 4 Neon', // $3 / 1M input
          inputTokens: 13_333_333, // ~$40
          outputTokens: 0,
          cacheReadTokens: 0,
          steps: 20,
        },
      ],
      subscriptionQuota: {
        planTier: 'Google AI Pro',
        observedAt: clock,
        buckets: {
          'gemini-5h': { remainingFraction: 0.9, resetTime: new Date(clock + 3 * 3_600_000).toISOString() },
          'gemini-weekly': { remainingFraction: 0.525, resetTime: new Date(weeklyResetAt).toISOString() },
          '3p-5h': { remainingFraction: 0.8, resetTime: new Date(clock + 3 * 3_600_000).toISOString() },
          '3p-weekly': { remainingFraction: 0.6, resetTime: new Date(weeklyResetAt).toISOString() },
        },
      },
    },
  });
  // Bob: $10 Gemini (20% of Gemini group usage -> 9.5% of total pool vs 30% limit -> 31.7% ok)
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${bob.token}` },
    body: {
      usageThroughAt: clock, syncedAt: clock, lookbackDays: 31,
      odometer: { dbFiles: 1, allTimeSteps: 20, allTimeTokens: 15_000_000 },
      deviceId: 'dev_bob',
      buckets: [
        {
          hourMs: curHour,
          source: 'cli',
          model: 'Gemini 4 Neon',
          inputTokens: 3_333_333, // ~$10
          outputTokens: 0,
          cacheReadTokens: 0,
          steps: 5,
        },
      ],
    },
  });
  // Carol: $20 Claude Opus 5.5 (100% of 3P pool -> 40% of 3P weekly pool vs 30% limit -> 133.3% over!)
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${carol.token}` },
    body: {
      usageThroughAt: clock, syncedAt: clock, lookbackDays: 31,
      odometer: { dbFiles: 1, allTimeSteps: 20, allTimeTokens: 15_000_000 },
      deviceId: 'dev_carol',
      buckets: [
        {
          hourMs: curHour,
          source: 'desktop',
          model: 'Claude Opus 5.5', // $4 / 1M input
          inputTokens: 5_000_000, // $20
          outputTokens: 0,
          cacheReadTokens: 0,
          steps: 10,
        },
      ],
    },
  });

  const board = await (await req('/api/board?period=today')).json();
  assert.equal(board.summary.quotaMode, 'subscription');
  assert.equal(board.summary.poolUsedPct, 47.5);
  assert.equal(board.summary.quotaResetAt, weeklyResetAt);

  const aRow = board.members.find((m) => m.name === 'Alice');
  const bRow = board.members.find((m) => m.name === 'Bob');
  const cRow = board.members.find((m) => m.name === 'Carol');
  assert.equal(aRow.quotaPct, 40);
  assert.equal(aRow.isAutoQuota, false);
  assert.equal(bRow.quotaPct, 30);
  assert.equal(bRow.isAutoQuota, true);
  assert.equal(cRow.quotaPct, 30);
  assert.equal(cRow.isAutoQuota, true);

  // Alice burned 80% of 47.5% = 38.0% of Gemini weekly pool -> 38/40 = 95% of her limit -> warn
  assert.equal(aRow.limitingQuotaPool, 'gemini');
  assert.equal(aRow.poolUsedPct, 38);
  assert.equal(aRow.quotaUsedPct, 95);
  assert.equal(aRow.quotaStatus, 'warn');

  // Bob burned 20% of 47.5% = 9.5% of Gemini weekly pool -> 9.5/30 = 31.7% -> ok
  assert.equal(bRow.poolUsedPct, 9.5);
  assert.equal(bRow.quotaUsedPct, 31.7);
  assert.equal(bRow.quotaStatus, 'ok');

  // Carol burned 100% of 40% = 40% of 3P weekly pool -> 40/30 = 133.3% -> over
  assert.equal(cRow.limitingQuotaPool, 'thirdParty');
  assert.equal(cRow.poolUsedPct, 40);
  assert.equal(cRow.quotaUsedPct, 133.3);
  assert.equal(cRow.quotaStatus, 'over');

  // Detail endpoint exposes per-pool breakdown
  const detail = await (await req(`/api/board/member/${carol.member.id}?period=today`)).json();
  assert.equal(detail.quota.quotaMode, 'subscription');
  assert.equal(detail.quota.subscription.thirdParty.quotaUsedPct, 133.3);
  assert.equal(detail.quota.subscription.gemini.quotaUsedPct, 0);

  // 2. Advance clock past weeklyResetAt -> quota auto-resets to 100% -> all member limits reset to 0% ('ok'),
  //    while historical 7d usage records remain completely intact!
  clock = weeklyResetAt + 60_000;
  const boardAfterReset = await (await req('/api/board?period=7d')).json();
  assert.equal(boardAfterReset.summary.quotaMode, 'subscription');
  assert.equal(boardAfterReset.summary.poolUsedPct, 0);
  assert.equal(boardAfterReset.summary.overQuotaCount, 0);
  assert.equal(boardAfterReset.summary.warnQuotaCount, 0);
  assert.ok(boardAfterReset.summary.totalUsd >= 69, 'historical 7d usage must stay recorded after quota reset');
  for (const m of boardAfterReset.members) {
    assert.equal(m.quotaUsedPct, 0);
    assert.equal(m.poolUsedPct, 0);
    assert.equal(m.quotaStatus, 'ok');
    assert.ok(m.usedUsd > 0 && m.steps > 0, `member ${m.name} historical usage must be preserved`);
  }

  db.close();
});

test('Node HTTP server boots cleanly and serves /health and /api/board', async () => {
  const inst = await startNodeServer({ port: 0, host: '127.0.0.1', dbPath: ':memory:', adminKey: 'k123' });
  try {
    const res = await fetch(`http://127.0.0.1:${inst.port}/health`);
    const data = await res.json();
    assert.equal(res.status, 200);
    assert.equal(data.ok, true);
    assert.equal(data.runtime, 'node-sqlite');
  } finally {
    await inst.close();
  }
});

test('dashboard UI renders valid inline script, defined CSS tokens, and no unnecessary ellipsis truncation', () => {
  const html = renderDashboardHtml({ boardTitle: 'Test Family' });
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'dashboard HTML should contain an inline script block');
  assert.doesNotThrow(() => new Function(scriptMatch[1]), 'inline dashboard script must parse cleanly');
  assert.doesNotMatch(html, /text-overflow\s*:\s*ellipsis/i, 'dashboard UI should avoid unnecessary ellipsis clipping');
  assert.match(html, /--primary-soft:/, 'light/dark theme tokens must define --primary-soft');
  assert.match(html, /--danger-soft:/, 'light/dark theme tokens must define --danger-soft');
  assert.match(html, /\.row-2\s*\{[^}]*align-items:\s*start/, '.row-2 form grids should top-align labels');
  assert.match(scriptMatch[1], /cache:\s*'no-store'/, 'board polling should disable browser cache');
  assert.match(scriptMatch[1], /boardInFlight/, 'silent auto-refresh must guard against overlapping in-flight fetches');
  assert.doesNotMatch(scriptMatch[1], /autoRefreshTimer\s*=\s*setInterval/, 'auto-refresh must use chained setTimeout rather than overlapping setInterval');
  assert.match(html, /class="settings-modal is-locked"/, 'admin modal must default to locked state with sidebar hidden');
  assert.match(html, /\.settings-modal\.is-locked\s+\.settings-sidebar\s*\{\s*display:\s*none;/, 'locked admin modal must hide the left sidebar');
  const descFnMatch = scriptMatch[1].match(/function describeIntegrityEvent[\s\S]*?\n\}/);
  assert.ok(descFnMatch, 'dashboard script must define describeIntegrityEvent');
  const describeEv = new Function('lang', `${descFnMatch[0]}; return describeIntegrityEvent;`)('zh');
  const overlap = { kind: 'version.overlap', severity: 'info' };
  assert.match(describeEv(overlap).title, /旧版后台/);
  const describeEn = new Function('lang', `${descFnMatch[0]}; return describeIntegrityEvent;`)('en');
  assert.match(describeEn(overlap).title, /older background/i);
  const legacyRb = describeEv({
    kind: 'bucket.rollback',
    summary: 'lkj 上报数据低于服务端高水位（如 Gemini 4 Hydrogen $3.38 -> $2.57，共 1 桶），已强制锁定原高水位未回退',
  });
  assert.doesNotMatch(legacyRb.summary, /高水位|桶/, 'legacy rollback text must be rewritten without jargon');
  assert.match(legacyRb.summary, /\$3\.38 -> \$2\.57/, 'rewritten rollback text must keep exact values');
  const legacyOdo = describeEv({
    kind: 'odometer.shrink',
    summary: 'lkj 本机对话统计异常回退（DB 数 73 -> 73，历史轮次 19031 -> 19027），疑似清理或删改本地数据库',
  });
  assert.doesNotMatch(legacyOdo.summary, /DB\s*数/, 'legacy odometer text must be rewritten without DB jargon');
  assert.match(html, /\.d7-summary\s*\{/, 'member detail 7d trend should include compact summary KPI strip');
  assert.match(html, /\.d7-avg-line\s*\{/, 'member detail 7d trend should include average reference line');
  assert.match(html, /\.d7-readout\s*\{/, 'member detail 7d trend should include interactive day readout bar');
  assert.match(scriptMatch[1], /pinnedD7ByMember/, 'member detail 7d trend should preserve clicked day selection across refreshes');
  assert.match(html, /\.member-dev-row\s*\{/, 'member left cell should render device/version/IP on a dedicated 3rd row');
  assert.match(html, /\.dev-tag-chip\s*\{/, 'member left cell should render short device fingerprint chip');
  assert.match(html, /\.dev-cnt-chip\s*\{/, 'member left cell should render registered device count chip');
  assert.match(scriptMatch[1], /member-name-row[\s\S]{0,220}clientVerTag/, 'client version badge should appear on row 1 alongside member name');
  assert.match(html, /\.acct-check-ico\s*\{/, 'verified family email should render inline green check icon beside email');
  assert.doesNotMatch(scriptMatch[1], /<span class="meta-sep">·<\/span>/, 'member rows should avoid dangling dot separators across wraps');
});

test('quota sync hardening: stale/partial upsert guard, fresh equal-% confirmation clears stale, 5h & cross-member alerts, ghost-drop detection, anti-tamper dedup, and webhook response verification', async () => {
  const { dispatchWebhook, sendDedupedAlert } = await import('../packages/server-core/src/webhooks.mjs');
  const { hashEmailSha256 } = await import('../packages/core/src/index.mjs');

  // 1. Webhook platform HTTP-200 JSON error detection (Feishu, DingTalk, WeCom, Telegram)
  const feishuErr = await dispatchWebhook({
    url: 'https://open.feishu.cn/open-apis/bot/v2/hook/abc',
    title: 'T',
    message: 'M',
    fetchFn: async () => new Response(JSON.stringify({ code: 19024, msg: 'Key Words Not Found' }), { status: 200 }),
  });
  assert.equal(feishuErr.sent, false);
  assert.match(feishuErr.error, /19024/);

  const dingErr = await dispatchWebhook({
    url: 'https://oapi.dingtalk.com/robot/send?access_token=abc',
    title: 'T',
    message: 'M',
    fetchFn: async () => new Response(JSON.stringify({ errcode: 310000, errmsg: 'keywords not in content' }), { status: 200 }),
  });
  assert.equal(dingErr.sent, false);
  assert.match(dingErr.error, /310000/);

  const wecomErr = await dispatchWebhook({
    url: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc',
    title: 'T',
    message: 'M',
    fetchFn: async () => new Response(JSON.stringify({ errcode: 93000, errmsg: 'invalid webhook url' }), { status: 200 }),
  });
  assert.equal(wecomErr.sent, false);
  assert.match(wecomErr.error, /93000/);

  const tgErr = await dispatchWebhook({
    url: 'https://api.telegram.org/bot123/sendMessage',
    title: 'T',
    message: 'M',
    fetchFn: async () => new Response(JSON.stringify({ ok: false, error_code: 400, description: 'chat not found' }), { status: 200 }),
  });
  assert.equal(tgErr.sent, false);
  assert.match(tgErr.error, /chat not found/);

  // 2. End-to-end server hardening tests
  const db = createSqliteAdapter(':memory:');
  const webhooks = [];
  let failWebhook = true;
  const mockFetch = async (url, opts) => {
    const parsed = JSON.parse(opts.body);
    if (failWebhook) {
      return new Response(JSON.stringify({ code: 19024, msg: 'temporary failure' }), { status: 200 });
    }
    webhooks.push({ url, body: parsed });
    return new Response(JSON.stringify({ code: 0, msg: 'ok' }), { status: 200 });
  };

  let now = Date.UTC(2026, 11, 2, 10, 0, 0);
  const app = createApp({
    db,
    adminKey: 'hardening-admin-key',
    publicBaseUrl: 'https://hardening.example.com',
    fetchFn: mockFetch,
    nowFn: () => now,
  });
  const adminHeaders = { 'X-Admin-Key': 'hardening-admin-key' };
  const req = (path, { method = 'GET', headers = {}, body } = {}) =>
    app(
      new Request(`https://hardening.example.com${path}`, {
        method,
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );

  await req('/api/admin/settings', {
    method: 'PATCH',
    headers: adminHeaders,
    body: {
      boardTitle: 'Hardening Group',
      webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/hardening',
    },
  });

  // 2a. sendDedupedAlert does NOT burn alert_log on failed webhook, then succeeds & dedupes on retry
  const failedAlert = await sendDedupedAlert({
    db,
    alertKey: 'retry:test:1',
    kind: 'test.retry',
    title: 'Retry Test',
    message: 'First attempt fails',
    settings: { webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/hardening', webhookType: 'feishu' },
    now,
    fetchFn: mockFetch,
  });
  assert.equal(failedAlert.sent, false);
  assert.equal(failedAlert.logged, false);

  failWebhook = false;
  const recoveredAlert = await sendDedupedAlert({
    db,
    alertKey: 'retry:test:1',
    kind: 'test.retry',
    title: 'Retry Test',
    message: 'Second attempt succeeds',
    settings: { webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/hardening', webhookType: 'feishu' },
    now,
    fetchFn: mockFetch,
  });
  assert.equal(recoveredAlert.sent, true);
  assert.equal(recoveredAlert.logged, true);
  assert.equal(webhooks.length, 1);

  const dedupedAlert = await sendDedupedAlert({
    db,
    alertKey: 'retry:test:1',
    kind: 'test.retry',
    title: 'Retry Test',
    message: 'Third attempt is deduped',
    settings: { webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/hardening', webhookType: 'feishu' },
    now,
    fetchFn: mockFetch,
  });
  assert.equal(dedupedAlert.deduped, true);
  assert.equal(webhooks.length, 1);
  webhooks.length = 0;

  // Create Manager + Verified Member Alice + Verified Member Bob
  const mgr = await (
    await req('/api/admin/members', {
      method: 'POST',
      headers: adminHeaders,
      body: { name: 'Master', role: 'manager', email: 'master@gmail.com', quotaPct: 40 },
    })
  ).json();
  const alice = await (
    await req('/api/admin/members', {
      method: 'POST',
      headers: adminHeaders,
      body: { name: 'Alice', role: 'member', email: 'alice@gmail.com', quotaPct: 30 },
    })
  ).json();
  const bob = await (
    await req('/api/admin/members', {
      method: 'POST',
      headers: adminHeaders,
      body: { name: 'Bob', role: 'member', email: 'bob@gmail.com', quotaPct: 30 },
    })
  ).json();

  const mgrHash = hashEmailSha256('master@gmail.com');
  const aliceHash = hashEmailSha256('alice@gmail.com');
  const bobHash = hashEmailSha256('bob@gmail.com');
  const reset5h = now + 4 * 3_600_000;
  const resetWk = now + 5 * 86_400_000;

  // 2b. Master uploads full quota; stale older snapshot MUST NOT overwrite; partial snapshot preserves omitted 3P pool
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${mgr.token}` },
    body: {
      deviceId: 'mgr_dev',
      account: { emailHash: mgrHash, source: 'cli-token' },
      buckets: [],
      subscriptionQuota: {
        emailHash: mgrHash,
        planTier: 'Google AI Pro',
        observedAt: now + 365 * 86_400_000, // future clock skew must be clamped to <= now + 5m
        buckets: {
          'gemini-5h': { remainingFraction: 0.7, resetTime: new Date(reset5h).toISOString() },
          'gemini-weekly': { remainingFraction: 0.95, resetTime: new Date(resetWk).toISOString() },
          '3p-5h': { remainingFraction: 0.9, resetTime: new Date(reset5h).toISOString() },
          '3p-weekly': { remainingFraction: 0.8, resetTime: new Date(resetWk).toISOString() },
        },
      },
    },
  });
  let board = await (await req('/api/board?period=today')).json();
  assert.ok(board.masterSubscriptionQuota.observedAt <= now + 5 * 60_000, 'future observedAt must be clamped');
  assert.equal(board.masterSubscriptionQuota.gemini.weeklyPct, 95);
  assert.equal(board.masterSubscriptionQuota.thirdParty.weeklyPct, 80);

  // Stale older snapshot (observedAt = now - 60m) must be ignored by WHERE guard
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${mgr.token}` },
    body: {
      deviceId: 'mgr_dev',
      account: { emailHash: mgrHash, source: 'cli-token' },
      buckets: [],
      subscriptionQuota: {
        emailHash: mgrHash,
        planTier: 'Google AI Pro',
        observedAt: now - 60 * 60_000,
        buckets: {
          'gemini-5h': { remainingFraction: 1 },
          'gemini-weekly': { remainingFraction: 1 },
        },
      },
    },
  });
  board = await (await req('/api/board?period=today')).json();
  assert.equal(board.masterSubscriptionQuota.gemini.weeklyPct, 95);

  // Partial newer update (only gemini pools, no 3P) preserves existing 3P pool via COALESCE
  now += 10 * 60_000;
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${mgr.token}` },
    body: {
      deviceId: 'mgr_dev',
      account: { emailHash: mgrHash, source: 'cli-token' },
      buckets: [],
      subscriptionQuota: {
        emailHash: mgrHash,
        planTier: 'Google AI Pro',
        observedAt: now,
        buckets: {
          'gemini-5h': { remainingFraction: 0.65, resetTime: new Date(reset5h).toISOString() },
          'gemini-weekly': { remainingFraction: 0.92, resetTime: new Date(resetWk).toISOString() },
        },
      },
    },
  });
  board = await (await req('/api/board?period=today')).json();
  assert.equal(board.masterSubscriptionQuota.gemini.fiveHourPct, 65);
  assert.equal(board.masterSubscriptionQuota.gemini.weeklyPct, 92);
  assert.equal(board.masterSubscriptionQuota.thirdParty.weeklyPct, 80, 'omitted 3P pool must be preserved');

  // 2c. Master goes idle for >2h (becomes stale), then Alice confirms exact same 65%/92% -> clears stale!
  now += 130 * 60_000;
  board = await (await req('/api/board?period=today')).json();
  assert.equal(board.masterSubscriptionQuota.stale, true);

  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${alice.token}` },
    body: {
      deviceId: 'alice_dev',
      account: { emailHash: aliceHash, source: 'cli-token' },
      buckets: [],
      subscriptionQuota: {
        emailHash: aliceHash,
        planTier: 'Google AI Pro',
        observedAt: now,
        buckets: {
          'gemini-5h': { remainingFraction: 0.65, resetTime: new Date(reset5h).toISOString() },
          'gemini-weekly': { remainingFraction: 0.92, resetTime: new Date(resetWk).toISOString() },
          '3p-5h': { remainingFraction: 0.9, resetTime: new Date(reset5h).toISOString() },
          '3p-weekly': { remainingFraction: 0.8, resetTime: new Date(resetWk).toISOString() },
        },
      },
    },
  });
  board = await (await req('/api/board?period=today')).json();
  assert.equal(board.masterSubscriptionQuota.stale, false, 'fresh equal-% confirmation from verified member must clear stale');
  assert.equal(board.masterSubscriptionQuota.observedAt, now);

  // 2d. Ghost consumption detection: Gemini weekly drops 92% -> 80% (-12%) in same cycle with ZERO usage_buckets reported!
  now += 15 * 60_000;
  webhooks.length = 0;
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${mgr.token}` },
    body: {
      deviceId: 'mgr_dev',
      account: { emailHash: mgrHash, source: 'cli-token' },
      buckets: [],
      subscriptionQuota: {
        emailHash: mgrHash,
        planTier: 'Google AI Pro',
        observedAt: now,
        buckets: {
          'gemini-5h': { remainingFraction: 0, resetTime: new Date(reset5h).toISOString() },
          'gemini-weekly': { remainingFraction: 0.8, resetTime: new Date(resetWk).toISOString() },
        },
      },
    },
  });
  const ovAfterGhost = await (await req('/api/admin/overview', { headers: adminHeaders })).json();
  assert.ok(
    ovAfterGhost.integrityEvents.some((e) => e.kind === 'quota.unattributed'),
    'expected quota.unattributed integrity event when weekly drops >=10% with zero usage buckets',
  );
  // Both ghost-drop alert AND Gemini 5h rate-limit alert (0%) should have fired!
  assert.ok(
    webhooks.some((w) => w.body.content.text.includes('家庭额度待核对')),
    'expected unattributed quota drop webhook',
  );
  assert.ok(
    webhooks.some((w) => w.body.content.text.includes('Gemini 5h 额度已触发限速')),
    'expected 5h rate-limit webhook when gemini-5h hits 0%',
  );

  // 2e. Cross-member subscription quota alert:
  // While 3p-weekly is at 80% (20% used, <30% share), Alice logs 60% of 3P usage (20%/30% = 66.7% ok even before Bob syncs!)
  // and Bob logs 40% (12%/30% ok, 8%/30% ok). Neither triggers an alert yet.
  // Then Master syncs 3p-weekly dropping to 40% (60% used) ->
  // idle members Alice (36%/30% = 120% -> over) and Bob (24%/30% = 80% -> warn) MUST be alerted immediately!
  now += 5 * 60_000;
  webhooks.length = 0;
  const hourMs = Math.floor(now / 3_600_000) * 3_600_000;
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${alice.token}` },
    body: {
      deviceId: 'alice_dev',
      account: { emailHash: aliceHash, source: 'cli-token' },
      buckets: [
        {
          hourMs,
          source: 'cli',
          model: 'Claude Opus 5.5',
          inputTokens: 60_000,
          outputTokens: 12_000,
          cacheReadTokens: 0,
          thinkingTokens: 100_000,
          steps: 20,
        },
      ],
      odometer: { dbFiles: 10, allTimeSteps: 100, allTimeTokens: 2_000_000 },
    },
  });
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${bob.token}` },
    body: {
      deviceId: 'bob_dev',
      account: { emailHash: bobHash, source: 'cli-token' },
      buckets: [
        {
          hourMs,
          source: 'cli',
          model: 'Claude Opus 5.5',
          inputTokens: 40_000,
          outputTokens: 8_000,
          cacheReadTokens: 0,
          thinkingTokens: 0,
          steps: 10,
        },
      ],
    },
  });
  assert.equal(webhooks.length, 0, 'neither Alice nor Bob should alert while 3P pool is only 20% used');

  // Master syncs 3p-weekly remaining 40% (60% total pool used -> Alice 36%/30% over, Bob 24%/30% warn)
  now += 2 * 60_000;
  webhooks.length = 0;
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${mgr.token}` },
    body: {
      deviceId: 'mgr_dev',
      account: { emailHash: mgrHash, source: 'cli-token' },
      buckets: [],
      subscriptionQuota: {
        emailHash: mgrHash,
        planTier: 'Google AI Pro',
        observedAt: now,
        buckets: {
          '3p-5h': { remainingFraction: 0.2, resetTime: new Date(reset5h).toISOString() },
          '3p-weekly': { remainingFraction: 0.4, resetTime: new Date(resetWk).toISOString() },
        },
      },
    },
  });
  // Under Option A, reported usage keeps provisional estimates visible on the board without spamming a
  // coverage-lag webhook, while still holding back subscription over/warn push alerts until devices catch up.
  const provBoard = await (await req('/api/board?period=today')).json();
  const provAlice = provBoard.members.find((m) => m.id === alice.member.id);
  assert.equal(provAlice.quotaProvisional, true);
  assert.equal(provAlice.poolUsedPct, 36);
  assert.equal(provAlice.quotaStatus, 'over');
  assert.ok(!webhooks.some((w) => w.body.content.text.includes('家庭额度待核对')));
  assert.ok(!webhooks.some((w) => /配额比例(超出|预警)/.test(w.body.content.text)));
  webhooks.length = 0;
  // Legacy heartbeats above carry no complete scan. The last device to catch up triggers re-evaluation for everyone.
  for (const [who, hash, deviceId] of [[mgr, mgrHash, 'mgr_dev'], [alice, aliceHash, 'alice_dev'], [bob, bobHash, 'bob_dev']]) {
    await req('/api/sync', { method: 'POST', headers: { Authorization: `Bearer ${who.token}` }, body: {
      deviceId, account: { emailHash: hash }, syncedAt: now, usageThroughAt: now, lookbackDays: 31,
      odometer: { dbFiles: 10, allTimeSteps: 100, allTimeTokens: 2_000_000 }, buckets: [],
    } });
  }
  assert.ok(
    webhooks.some((w) => w.body.content.text.includes('Alice') && w.body.content.text.includes('配额比例超出')),
    'master quota update should immediately alert idle member Alice whose weekly share is exceeded',
  );
  assert.ok(
    webhooks.some((w) => w.body.content.text.includes('Bob') && w.body.content.text.includes('配额比例预警')),
    'master quota update should immediately alert idle member Bob whose weekly share entered warn',
  );
  // Note: because Alice/Bob reported usage buckets in the window, NO second quota.unattributed alert should fire!
  assert.ok(
    !webhooks.some((w) => w.body.content.text.includes('未归因')),
    'attributed drop must NOT fire quota.unattributed alert',
  );

  // 2f. Anti-tamper dedup: thinkingTokens-only rollback caught + deduped within 30m; odometer.shrink fires once, not on recovery growth
  now += 60_000;
  const rb1 = await (
    await req('/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${alice.token}` },
      body: {
        deviceId: 'alice_dev',
        account: { emailHash: aliceHash, source: 'cli-token' },
        buckets: [
          {
            hourMs,
            source: 'cli',
            model: 'Claude Opus 5.5',
            inputTokens: 60_000,
            outputTokens: 12_000,
            cacheReadTokens: 0,
            thinkingTokens: 50_000, // dropped from 100_000 while all other fields unchanged!
            steps: 20,
          },
        ],
        odometer: { dbFiles: 2, allTimeSteps: 10, allTimeTokens: 100_000 }, // DB wipe!
      },
    })
  ).json();
  assert.equal(rb1.integrityBlocked, 1);

  // Repeat sync 2m later with normal growth (below old max) and same lower thinkingTokens:
  // rollback still blocked, but NO duplicate integrity_events flooded for either rollback or odometer.shrink!
  now += 2 * 60_000;
  const rb2 = await (
    await req('/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${alice.token}` },
      body: {
        deviceId: 'alice_dev',
        account: { emailHash: aliceHash, source: 'cli-token' },
        buckets: [
          {
            hourMs,
            source: 'cli',
            model: 'Claude Opus 5.5',
            inputTokens: 60_000,
            outputTokens: 12_000,
            cacheReadTokens: 0,
            thinkingTokens: 50_000,
            steps: 20,
          },
        ],
        odometer: { dbFiles: 3, allTimeSteps: 15, allTimeTokens: 150_000 }, // growing back -> not another wipe
      },
    })
  ).json();
  assert.equal(rb2.integrityBlocked, 1);

  const ovTamper = await (await req('/api/admin/overview', { headers: adminHeaders })).json();
  const aliceRollbacks = ovTamper.integrityEvents.filter((e) => e.member_id === alice.member.id && e.kind === 'bucket.rollback');
  const aliceShrinks = ovTamper.integrityEvents.filter((e) => e.member_id === alice.member.id && e.kind === 'odometer.shrink');
  assert.equal(aliceRollbacks.length, 1, 'repeated rollback within 30m should be deduplicated in integrity_events');
  assert.equal(aliceShrinks.length, 1, 'normal odometer growth after a wipe must not flood odometer.shrink');
  assert.match(aliceRollbacks[0].summary, /时段的.*用量记录变小了/, 'rollback summary should explain hour & model in plain language');
  assert.match(aliceRollbacks[0].summary, /可能原因：/, 'rollback summary should state likely cause');
  assert.match(aliceShrinks[0].summary, /可能原因：/, 'odometer shrink summary should state likely cause');

  // 2g. Device limit counts member_devices (even with zero buckets & zero odometer) and sends webhook alert
  const carol = await (
    await req('/api/admin/members', {
      method: 'POST',
      headers: adminHeaders,
      body: { name: 'Carol', role: 'member' },
    })
  ).json();
  webhooks.length = 0;
  for (let i = 1; i <= 8; i++) {
    const r = await req('/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${carol.token}` },
      body: { deviceId: `carol_empty_dev_${i}`, buckets: [] },
    });
    assert.equal(r.status, 200);
  }
  const dev9 = await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${carol.token}` },
    body: { deviceId: 'carol_empty_dev_9', buckets: [] },
  });
  assert.equal(dev9.status, 429);
  assert.ok(
    webhooks.some((w) => w.body.content.text.includes('Carol') && w.body.content.text.includes('设备数超出上限')),
    '9th device attempt should trigger device limit webhook alert',
  );

  db.close();
});

test('credits reconciliation includes the latest snapshot hour and excludes the following hour', async (t) => {
  const { ensureSchema, DEFAULT_SETTINGS } = await import('../packages/server-core/src/schema.mjs');
  const { computeCreditsReconciliation } = await import('../packages/server-core/src/stats.mjs');
  const db = createSqliteAdapter(':memory:');
  t.after(() => db.close());
  await ensureSchema(db);
  const hour = Date.UTC(2026, 10, 30, 9);
  const minute = 60_000;
  await db.run('INSERT INTO credit_snapshots (id, balance, recorded_at) VALUES (?, ?, ?), (?, ?, ?)',
    ['first', 1000, hour + 15 * minute, 'last', 900, hour + 90 * minute]);
  const add = (offset) => db.run(`INSERT INTO usage_buckets (member_id, device_id, bucket_hour_ms, source, model, input_tokens, steps, updated_at)
      VALUES ('m', 'd', ?, 'cli', 'Claude Sonnet 4.6', 1000000, 5, ?)`, [hour + offset * minute, hour]);
  const reconcile = () => computeCreditsReconciliation(db, [], DEFAULT_SETTINGS);
  await add(120); // 11:00 belongs to the next window.
  const outside = await reconcile();
  assert.equal(outside.reportedSteps, 0);
  assert.equal(outside.unattributedWarning, true);
  await add(60); // The 10:30 snapshot includes the 10:00 bucket.
  const inside = await reconcile();
  assert.equal(inside.reportedSteps, 5);
  assert.equal(inside.unattributedWarning, false);
});

test('anti-tamper noise suppression: minor bucket/odometer drift preserves MAX silently while severe wipes alert and dedup per hour for 24h', async (t) => {
  const db = createSqliteAdapter(':memory:');
  t.after(() => db.close());
  let now = Date.UTC(2026, 11, 3, 10, 0, 0);
  const webhooks = [];
  const fetchFn = async (url, init) => {
    webhooks.push({ url, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ StatusCode: 0 }), { status: 200 });
  };
  const handler = createApp({
    db,
    adminKey: 'noise-admin-secret',
    publicBaseUrl: 'https://board.local',
    nowFn: () => now,
    fetchFn,
  });
  const req = (path, { method = 'GET', headers = {}, body = null } = {}) =>
    handler(
      new Request(`https://board.local${path}`, {
        method,
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );
  const adminHeaders = { 'X-Admin-Key': 'noise-admin-secret' };

  await req('/api/admin/settings', {
    method: 'PATCH',
    headers: adminHeaders,
    body: { webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/test-noise', webhookFormat: 'feishu' },
  });
  const member = await (
    await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'NormalUser', usageSince: null } })
  ).json();

  const h1 = Date.UTC(2026, 11, 2, 10, 0, 0);
  const h2 = Date.UTC(2026, 11, 3, 8, 0, 0);

  // 1. Baseline sync: h1 = $3.38 (73 steps), h2 = $6.00 (80 steps), odometer = 73 DBs / 19031 steps / 3.2B tokens
  const s1 = await (
    await req('/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${member.token}` },
      body: {
        deviceId: 'win_dev_1',
        odometer: { dbFiles: 73, allTimeSteps: 19_031, allTimeTokens: 3_200_000_000 },
        buckets: [
          { hourMs: h1, source: 'desktop', model: 'Gemini 4 Hydrogen', inputTokens: 846_122, outputTokens: 51_943, cacheReadTokens: 22_900_372, steps: 73 },
          { hourMs: h2, source: 'desktop', model: 'Gemini 4 Hydrogen', inputTokens: 2_000_000, outputTokens: 200_000, cacheReadTokens: 20_000_000, steps: 80 },
        ],
      },
    })
  ).json();
  assert.equal(s1.integrityBlocked, 0);

  // 2. Mild single-bucket drift ($3.38 -> $2.57, -24%) + tiny 4-step cache-heavy odometer dip (DBs unchanged 73 -> 73)
  now += 20 * 60_000;
  webhooks.length = 0;
  const s2 = await (
    await req('/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${member.token}` },
      body: {
        deviceId: 'win_dev_1',
        odometer: { dbFiles: 73, allTimeSteps: 19_027, allTimeTokens: 3_199_200_000 },
        buckets: [
          { hourMs: h1, source: 'desktop', model: 'Gemini 4 Hydrogen', inputTokens: 640_000, outputTokens: 40_000, cacheReadTokens: 17_400_000, steps: 58 },
        ],
      },
    })
  ).json();
  assert.equal(s2.integrityBlocked, 1, 'server still blocks rollback via MAX()');
  const ovMild = await (await req('/api/admin/overview', { headers: adminHeaders })).json();
  assert.equal(ovMild.integrityEvents.length, 0, 'mild compaction/retry drift must NOT create noisy risk events');
  assert.equal(webhooks.length, 0, 'mild drift must NOT fire webhook alerts');

  // Verify high-water mark $3.38 + $6.00 = $9.38 was still preserved
  const boardAfterMild = await (await req('/api/board?period=7d')).json();
  const normRow = boardAfterMild.members.find((m) => m.name === 'NormalUser');
  assert.ok(normRow.usedUsd > 9.3, `high-water mark must stay locked (got ${normRow.usedUsd})`);
  assert.equal(normRow.integrityFlags7d, 0);

  // 3. Severe single-hour wipe ($6.00 -> $0.90, -85% / -$5.10) MUST log 1 rollback alert
  now += 40 * 60_000;
  webhooks.length = 0;
  const s3 = await (
    await req('/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${member.token}` },
      body: {
        deviceId: 'win_dev_1',
        odometer: { dbFiles: 73, allTimeSteps: 19_031, allTimeTokens: 3_200_000_000 },
        buckets: [
          { hourMs: h2, source: 'desktop', model: 'Gemini 4 Hydrogen', inputTokens: 300_000, outputTokens: 30_000, cacheReadTokens: 3_000_000, steps: 10 },
        ],
      },
    })
  ).json();
  assert.equal(s3.integrityBlocked, 1);

  // Repeat the same hour wipe 45m later (past old 30m cooldown, within new 24h per-hour dedup) -> NO duplicate row
  now += 45 * 60_000;
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${member.token}` },
    body: {
      deviceId: 'win_dev_1',
      odometer: { dbFiles: 73, allTimeSteps: 19_031, allTimeTokens: 3_200_000_000 },
      buckets: [
        { hourMs: h2, source: 'desktop', model: 'Gemini 4 Hydrogen', inputTokens: 250_000, outputTokens: 25_000, cacheReadTokens: 2_500_000, steps: 8 },
      ],
    },
  });
  const ovSevere = await (await req('/api/admin/overview', { headers: adminHeaders })).json();
  const rbEvents = ovSevere.integrityEvents.filter((e) => e.kind === 'bucket.rollback');
  assert.equal(rbEvents.length, 1, 'same hour rollback within 24h must be deduplicated into 1 alert');

  // 4. Genuine local DB deletion (73 -> 71 files, -31 steps) MUST fire odometer.shrink
  now += 10 * 60_000;
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${member.token}` },
    body: {
      deviceId: 'win_dev_1',
      odometer: { dbFiles: 71, allTimeSteps: 19_000, allTimeTokens: 3_180_000_000 },
      buckets: [],
    },
  });
  const ovDel = await (await req('/api/admin/overview', { headers: adminHeaders })).json();
  assert.equal(ovDel.integrityEvents.filter((e) => e.kind === 'odometer.shrink').length, 1);
});

test('security audit v0.6.40: admin session key binding, no cookie self-renewal, /auth/me & /sync rate limits, zero-token estUsd & model cap, HSTS, and UI sessionStorage removal', async () => {
  const db = createSqliteAdapter(':memory:');
  const now = Date.UTC(2026, 11, 3, 12, 0, 0);
  const app1 = createApp({
    db,
    adminKey: 'admin-key-v1',
    publicBaseUrl: 'https://sec.example.com',
    nowFn: () => now,
  });
  const req1 = (path, { method = 'GET', headers = {}, body } = {}) =>
    app1(
      new Request(`https://sec.example.com${path}`, {
        method,
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );

  // 1. Mint admin cookie via /api/auth/admin-session with direct X-Admin-Key
  const loginRes = await req1('/api/auth/admin-session', {
    method: 'POST',
    headers: { 'X-Admin-Key': 'admin-key-v1', 'X-Requested-With': 'agy-family' },
    body: {},
  });
  assert.equal(loginRes.status, 200);
  assert.ok((loginRes.headers.get('strict-transport-security') || '').includes('max-age='));
  const adminCookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(adminCookie.startsWith('agf_session='));

  // 2. Existing admin cookie CANNOT self-renew via /api/auth/admin-session (401)
  const selfRenew = await req1('/api/auth/admin-session', {
    method: 'POST',
    headers: { Cookie: adminCookie, 'X-Requested-With': 'agy-family', 'CF-Connecting-IP': '198.51.100.10' },
    body: {},
  });
  assert.equal(selfRenew.status, 401);

  // 3. Rotating AGY_FAMILY_ADMIN_KEY immediately invalidates existing admin session cookie
  assert.equal((await req1('/api/admin/overview', { headers: { Cookie: adminCookie } })).status, 200);
  const app2 = createApp({
    db,
    adminKey: 'admin-key-v2-rotated',
    publicBaseUrl: 'https://sec.example.com',
    nowFn: () => now,
  });
  const rotatedOv = await app2(
    new Request('https://sec.example.com/api/admin/overview', {
      headers: { Cookie: adminCookie, 'CF-Connecting-IP': '198.51.100.11' },
    }),
  );
  assert.equal(rotatedOv.status, 401);

  // 4. Brute force on GET /api/auth/me with wrong X-Admin-Key hits 429
  for (let i = 0; i < 5; i++) {
    const r = await req1('/api/auth/me', {
      headers: { 'X-Admin-Key': `wrong-${i}`, 'CF-Connecting-IP': '198.51.100.20' },
    });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).authenticated, false);
  }
  const meLocked = await req1('/api/auth/me', {
    headers: { 'X-Admin-Key': 'wrong-6', 'CF-Connecting-IP': '198.51.100.20' },
  });
  assert.equal(meLocked.status, 429);
  assert.ok(Number(meLocked.headers.get('retry-after')) > 0);

  // 5. Brute force on POST /api/sync with invalid Bearer hits 429
  for (let i = 0; i < 5; i++) {
    const r = await req1('/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer bogus-${i}`, 'CF-Connecting-IP': '198.51.100.21' },
      body: { deviceId: 'd1', buckets: [] },
    });
    assert.equal(r.status, 401);
  }
  const syncLocked = await req1('/api/sync', {
    method: 'POST',
    headers: { Authorization: 'Bearer bogus-6', 'CF-Connecting-IP': '198.51.100.21' },
    body: { deviceId: 'd1', buckets: [] },
  });
  assert.equal(syncLocked.status, 429);

  // 6. Malformed %ZZ path returns 400 (not 500)
  const badPct = await req1('/api/board/member/%ZZ');
  assert.equal(badPct.status, 400);

  // 7. POST /api/sync rejects zero-token estUsd poisoning, caps unknown models, and forces source='sync'
  const mem = await (
    await req1('/api/admin/members', {
      method: 'POST',
      headers: { 'X-Admin-Key': 'admin-key-v1' },
      body: { name: 'PoisonTest', role: 'manager' },
    })
  ).json();
  // Set an admin manual quota at now + 10s
  await req1('/api/admin/master-quota', {
    method: 'POST',
    headers: { 'X-Admin-Key': 'admin-key-v1' },
    body: { geminiWeeklyPct: 88, source: 'manual', observedAt: now + 10_000 },
  });

  const manyModels = Array.from({ length: 20 }, (_, idx) => ({
    hourMs: now,
    source: 'cli',
    model: `CustomUnknownModel-${idx}`,
    inputTokens: 1_000,
    outputTokens: 100,
    cacheReadTokens: 0,
    steps: 1,
  }));
  const syncRes = await (
    await req1('/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${mem.token}`, 'CF-Connecting-IP': '198.51.100.22' },
      body: {
        deviceId: 'dev_sec_1',
        buckets: [
          {
            hourMs: now,
            source: 'cli',
            model: 'Gemini 4 Neon',
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            steps: 1,
            estUsd: 999999,
          },
          ...manyModels,
        ],
        subscriptionQuota: {
          geminiWeeklyPct: 1,
          source: 'manual',
          observedAt: now - 60_000,
        },
      },
    })
  ).json();
  assert.equal(syncRes.ok, true);
  const board = await (await req1('/api/board?period=today')).json();
  assert.ok(board.summary.totalUsd < 1, `Zero-token estUsd must not poison totals (got ${board.summary.totalUsd})`);
  assert.ok(board.modelBreakdown.length <= 14, `Unknown model cardinality must be capped (got ${board.modelBreakdown.length})`);
  // Older client sync with spoofed source='manual' MUST NOT overwrite newer admin manual quota (88%)
  assert.equal(board.masterSubscriptionQuota.gemini.weeklyPct, 88);

  // 8. Dashboard UI no longer persists agf_admin_key in sessionStorage
  const html = renderDashboardHtml({ boardTitle: 'Test' });
  assert.equal(html.includes("sessionStorage.setItem('agf_admin_key'"), false);

  db.close();
});

test('security audit v0.6.40: webhook SSRF bypass matrix (IPv6-mapped, trailing dot, CGNAT, creds, non-443, redirects, 8KB cap)', async () => {
  const blockedUrls = [
    'https://[::ffff:127.0.0.1]/hook',
    'https://[::ffff:169.254.169.254]/latest/meta-data/',
    'https://[::]/hook',
    'https://[::1]/hook',
    'https://[64:ff9b::7f00:1]/hook',
    'https://[fe80::1]/hook',
    'https://[fc00::1]/hook',
    'https://localhost./hook',
    'https://metadata.google.internal./computeMetadata/v1/',
    'https://metadata.goog/computeMetadata/v1/',
    'https://100.64.0.1/hook',
    'https://user:pass@open.feishu.cn/open-apis/bot/v2/hook/abc',
    'https://open.feishu.cn:8443/open-apis/bot/v2/hook/abc',
  ];
  for (const u of blockedUrls) {
    assert.equal(validateWebhookUrl(u).ok, false, `Expected SSRF block for ${u}`);
  }
  assert.equal(validateWebhookUrl('https://open.feishu.cn/open-apis/bot/v2/hook/abc').ok, true);

  // The deployed Workers compatibility date accepts only follow and manual.
  // Surface the first response to the dispatcher without following Location.
  for (const status of [200, 301, 302, 303, 307, 308]) {
    const calls = [];
    const url = 'https://open.feishu.cn/open-apis/bot/v2/hook/abc';
    const result = await dispatchWebhook({
      url, title: 't', message: 'm',
      fetchFn: async (target, init) => {
        if (init.redirect === 'error') throw new TypeError('Invalid redirect value');
        calls.push([target, init.method, init.redirect]);
        return Response.json({ code: 0 }, { status, headers: status === 200 ? {} : { Location: 'https://other.example.com/' } });
      },
    });
    assert.equal(result.sent, status === 200);
    assert.equal(result.status, status);
    assert.deepEqual(calls, [[url, 'POST', 'manual']]);
    if (status !== 200) assert.match(result.error, /redirects are not allowed/i);
  }

  // Huge webhook response is truncated safely to <= 8KB without hanging/OOM
  const bigRes = await dispatchWebhook({
    url: 'https://hooks.example.com/notify',
    title: 't',
    message: 'm',
    fetchFn: async () => new Response('x'.repeat(200_000), { status: 500 }),
  });
  assert.equal(bigRes.sent, false);
  assert.ok(bigRes.error.length <= 200);
});

test('security audit v0.6.40: server-node rejects // protocol-relative URLs and ignores spoofed proxy IP headers by default', async () => {
  const srv = await startNodeServer({
    dbPath: ':memory:',
    port: 0,
    host: '127.0.0.1',
    adminKey: 'node-sec-key',
  });
  try {
    // 1. Raw HTTP request with protocol-relative //evil.com path MUST return 400
    const rawStatus = await new Promise((resolveDone, rejectDone) => {
      const sock = net.createConnection({ host: '127.0.0.1', port: srv.port }, () => {
        sock.write('GET //evil.com/health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
      });
      let data = '';
      sock.on('data', (c) => {
        data += c.toString('utf8');
      });
      sock.on('end', () => resolveDone(data.split('\r\n')[0]));
      sock.on('error', rejectDone);
    });
    assert.ok(rawStatus.includes('400'), `Expected 400 for //evil.com path, got: ${rawStatus}`);

    // 2. Spoofed CF-Connecting-IP / X-Forwarded-For headers CANNOT bypass admin rate limit when TRUST_PROXY is off
    const base = `http://127.0.0.1:${srv.port}`;
    for (let i = 0; i < 5; i++) {
      const r = await fetch(`${base}/api/admin/overview`, {
        headers: {
          'X-Admin-Key': `wrong-${i}`,
          'CF-Connecting-IP': `198.51.100.${i + 1}`,
          'X-Forwarded-For': `203.0.113.${i + 1}`,
        },
      });
      assert.equal(r.status, 401);
    }
    const locked = await fetch(`${base}/api/admin/overview`, {
      headers: {
        'X-Admin-Key': 'wrong-final',
        'CF-Connecting-IP': '198.51.100.99',
        'X-Forwarded-For': '203.0.113.99',
      },
    });
    assert.equal(locked.status, 429, 'Spoofed proxy headers must not reset per-IP rate limit');
  } finally {
    await srv.close();
  }
});

test('anti-tamper attribution v0.6.43: pool-specific & gradual cycle gaps, ghost-online pinpointing, quota outlier rejection, payload anomaly, version downgrade, and live auditDiagnostics', async () => {
  const { hashEmailSha256 } = await import('../packages/core/src/index.mjs');
  const db = createSqliteAdapter(':memory:');
  let now = Date.UTC(2026, 11, 3, 12, 0, 0);
  const resetWkIso = new Date(now + 6 * 86_400_000).toISOString();
  const app = createApp({
    db,
    adminKey: 'audit-attr-key',
    publicBaseUrl: 'https://audit.example.com',
    nowFn: () => now,
  });
  const adminHeaders = { 'X-Admin-Key': 'audit-attr-key' };
  const req = (path, { method = 'GET', headers = {}, body } = {}) =>
    app(
      new Request(`https://audit.example.com${path}`, {
        method,
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );

  const alice = await (
    await req('/api/admin/members', {
      method: 'POST',
      headers: adminHeaders,
      body: { name: 'Alice', role: 'manager', email: 'alice@gmail.com' },
    })
  ).json();
  const bob = await (
    await req('/api/admin/members', {
      method: 'POST',
      headers: adminHeaders,
      body: { name: 'Bob', role: 'member', email: 'bob@gmail.com' },
    })
  ).json();
  const aliceHash = hashEmailSha256('alice@gmail.com');
  const bobHash = hashEmailSha256('bob@gmail.com');

  // 1. Initial baseline: Alice reports normal Gemini usage ($3+) & 100% Claude / 85% Gemini weekly quota; Bob is online with v0.6.43
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${alice.token}` },
    body: {
      deviceId: 'dev_alice',
      client: { kind: 'cli', version: '0.6.43', platform: 'macOS' },
      account: { emailHash: aliceHash, source: 'cli-token' },
      buckets: [
        { hourMs: now, source: 'cli', model: 'Gemini 4 Neon', inputTokens: 1_500_000, outputTokens: 150_000, cacheReadTokens: 0, steps: 12 },
      ],
      subscriptionQuota: {
        emailHash: aliceHash,
        planTier: 'Google AI Pro',
        observedAt: now,
        buckets: {
          'gemini-weekly': { remainingFraction: 0.85, resetTime: resetWkIso },
          '3p-weekly': { remainingFraction: 1.0, resetTime: resetWkIso },
        },
      },
    },
  });
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${bob.token}` },
    body: {
      deviceId: 'dev_bob',
      client: { kind: 'cli', version: '0.6.43', platform: 'Windows' },
      account: { emailHash: bobHash, source: 'cli-token' },
      buckets: [],
    },
  });

  // 2. Collaborative quota outlier spoofing: Bob claims gemini-weekly dropped to 10% 2 minutes after Alice verified 85%
  //    -> reconciler MUST reject Bob's spoofed 10% (keeping 85%) AND log a high-severity `quota.outlier` naming Bob!
  now += 2 * 60_000;
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${bob.token}` },
    body: {
      deviceId: 'dev_bob',
      client: { kind: 'cli', version: '0.6.43', platform: 'Windows' },
      account: { emailHash: bobHash, source: 'cli-token' },
      buckets: [],
      subscriptionQuota: {
        emailHash: bobHash,
        planTier: 'Google AI Pro',
        observedAt: now,
        buckets: {
          'gemini-weekly': { remainingFraction: 0.1, resetTime: resetWkIso },
        },
      },
    },
  });
  const boardAfterSpoof = await (await req('/api/board?period=today')).json();
  assert.equal(boardAfterSpoof.masterSubscriptionQuota.gemini.weeklyPct, 85, 'Spoofed low member quota must be rejected');
  const ovSpoof = await (await req('/api/admin/overview', { headers: adminHeaders })).json();
  const outlierEv = ovSpoof.integrityEvents.find((e) => e.kind === 'quota.outlier' && e.member_id === bob.member.id);
  assert.ok(outlierEv, 'Must log quota.outlier naming Bob');
  assert.equal(outlierEv.severity, 'high');

  // 3. Gradual drain ("温水煮青蛙") on Claude weekly pool (4% per step × 6 = 24% consumed) while Alice reports ONLY Gemini usage
  //    and Bob stays online sending empty heartbeats -> cycle-level quota.unattributed MUST fire AND auditDiagnostics flags gap!
  for (let i = 1; i <= 6; i++) {
    now += 15 * 60_000;
    await req('/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${alice.token}` },
      body: {
        deviceId: 'dev_alice',
        client: { kind: 'cli', version: '0.6.43', platform: 'macOS' },
        account: { emailHash: aliceHash, source: 'cli-token' },
        buckets: [
          { hourMs: now, source: 'cli', model: 'Gemini 4 Neon', inputTokens: 200_000 * i, outputTokens: 20_000 * i, cacheReadTokens: 0, steps: 2 * i },
        ],
        subscriptionQuota: {
          emailHash: aliceHash,
          planTier: 'Google AI Pro',
          observedAt: now,
          buckets: {
            'gemini-weekly': { remainingFraction: 0.85, resetTime: resetWkIso },
            '3p-weekly': { remainingFraction: (100 - i * 4) / 100, resetTime: resetWkIso },
          },
        },
      },
    });
  }
  const ovGradual = await (await req('/api/admin/overview', { headers: adminHeaders })).json();
  const unattrEv = ovGradual.integrityEvents.find((e) => e.kind === 'quota.unattributed');
  assert.ok(unattrEv, 'Cycle-level gradual drain on Claude pool must fire even when Gemini has activity');
  assert.equal(unattrEv.member_id, '__family__');
  assert.match(unattrEv.summary, /家庭待核对/);
  assert.equal(ovGradual.auditDiagnostics.hasGapWarning, true);
  assert.equal(ovGradual.auditDiagnostics.pools.find((p) => p.key === 'thirdParty').gapWarning, true);
  assert.equal(ovGradual.auditDiagnostics.members[0].id, bob.member.id, 'Suspect Bob must be ranked #1 in auditDiagnostics');

  // 4. Payload tamper anomaly (12 steps with only 120 total tokens -> 10 tok/step) & client version downgrade (0.6.43 -> 0.6.10)
  now += 10 * 60_000;
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${bob.token}` },
    body: {
      deviceId: 'dev_bob',
      client: { kind: 'cli', version: '0.6.10', platform: 'Windows' },
      account: { emailHash: bobHash, source: 'cli-token' },
      buckets: [
        { hourMs: now, source: 'cli', model: 'Claude Opus 4.6', inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, steps: 12 },
      ],
    },
  });
  const ovTamper = await (await req('/api/admin/overview', { headers: adminHeaders })).json();
  assert.ok(
    ovTamper.integrityEvents.some((e) => e.kind === 'payload.anomaly' && e.member_id === bob.member.id),
    'Must log payload.anomaly for shrunken tokens-per-step',
  );
  assert.ok(
    ovTamper.integrityEvents.some((e) => e.kind === 'version.downgrade' && e.member_id === bob.member.id),
    'Must log version.downgrade when same device/client reverts semver',
  );

  // 5. Direct ghost.online pinpointing when Alice reports Claude usage & Bob is the sole remaining member (claiming mismatch)
  now += 20 * 60_000;
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${bob.token}` },
    body: {
      deviceId: 'dev_bob',
      client: { kind: 'cli', version: '0.6.43', platform: 'Windows' },
      account: { status: 'mismatch', source: 'cli-token' },
      buckets: [],
    },
  });
  now += 5 * 60_000;
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${alice.token}` },
    body: {
      deviceId: 'dev_alice',
      client: { kind: 'cli', version: '0.6.43', platform: 'macOS' },
      account: { emailHash: aliceHash, source: 'cli-token' },
      buckets: [
        { hourMs: now, source: 'cli', model: 'Claude Sonnet 4.6', inputTokens: 20_000, outputTokens: 2_000, cacheReadTokens: 0, steps: 1 },
      ],
      subscriptionQuota: {
        emailHash: aliceHash,
        planTier: 'Google AI Pro',
        observedAt: now,
        buckets: {
          '3p-weekly': { remainingFraction: 0.56, resetTime: resetWkIso }, // -20% acute drop!
        },
      },
    },
  });
  const ovPin = await (await req('/api/admin/overview', { headers: adminHeaders })).json();
  assert.ok(
    ovPin.integrityEvents.some((e) => e.kind === 'ghost.online' && e.member_id === bob.member.id),
    'Sole non-reporting member claiming mismatch during an acute -20% Claude drop must be pinpointed as ghost.online',
  );

  // 6. Dashboard UI renders live diagnostics container & new event badges cleanly
  const html = renderDashboardHtml({ boardTitle: 'Audit Board' });
  assert.ok(html.includes('adminAuditDiag'));
  assert.ok(html.includes("'quota.outlier'"));
  assert.ok(html.includes("'payload.anomaly'"));
  assert.ok(html.includes("'version.downgrade'"));

  db.close();
});

test('advanced anti-tamper v0.6.45: multi-drop time-slice correlation, anonymous per-session odometer, and minimum client version gate', async () => {
  const db = createSqliteAdapter(':memory:');
  const { hashEmailSha256, buildSyncPayload } = await import('../packages/core/src/index.mjs');
  const { makeStepMetadata } = await import('./fixtures/usage.mjs');
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { DatabaseSync } = await import('node:sqlite');

  let now = Date.UTC(2026, 9, 10, 10, 0, 0);
  const webhooks = [];
  const fetchFn = async (url, opts) => {
    webhooks.push({ url, body: JSON.parse(opts.body) });
    return new Response(JSON.stringify({ code: 0 }), { status: 200 });
  };
  const app = createApp({ db, adminKey: 'adv_key', nowFn: () => now, fetchFn });
  const req = (path, { method = 'GET', headers = {}, body } = {}) =>
    app(
      new Request(`https://adv.example${path}`, {
        method,
        headers: {
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...headers,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      }),
    );
  const adminHeaders = { 'X-Admin-Key': 'adv_key' };

  const alice = await (await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'Alice', role: 'manager', email: 'alice@gmail.com' } })).json();
  const bob = await (await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'Bob', email: 'bob@gmail.com' } })).json();
  const charlie = await (await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'Charlie', email: 'charlie@gmail.com' } })).json();
  const aliceHash = hashEmailSha256('alice@gmail.com');
  const bobHash = hashEmailSha256('bob@gmail.com');
  const charlieHash = hashEmailSha256('charlie@gmail.com');

  await req('/api/admin/settings', {
    method: 'PATCH',
    headers: adminHeaders,
    body: { webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/adv-test', webhookType: 'feishu' },
  });

  // 1. Minimum client version gate: invalid semver rejected (400), valid semver blocks outdated/missing clients (426)
  const badMinRes = await req('/api/admin/settings', { method: 'PATCH', headers: adminHeaders, body: { minClientVersion: 'not-a-semver' } });
  assert.equal(badMinRes.status, 400);
  const okMinRes = await req('/api/admin/settings', { method: 'PATCH', headers: adminHeaders, body: { minClientVersion: 'v0.6.45' } });
  assert.equal(okMinRes.status, 200);
  assert.equal((await okMinRes.json()).settings.minClientVersion, '0.6.45');

  const blockedOld = await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${bob.token}` },
    body: { deviceId: 'bob_dev', client: { kind: 'cli', version: '0.6.40' }, account: { emailHash: bobHash }, buckets: [] },
  });
  assert.equal(blockedOld.status, 426);
  const blockedOldJson = await blockedOld.json();
  assert.equal(blockedOldJson.code, 'CLIENT_VERSION_TOO_OLD');
  assert.equal(blockedOldJson.minClientVersion, '0.6.45');

  const blockedSpoof = await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${bob.token}` },
    body: { deviceId: 'bob_dev', client: { kind: 'cli', version: 'fake-ver' }, account: { emailHash: bobHash }, buckets: [] },
  });
  assert.equal(blockedSpoof.status, 426);

  const ovBlocked = await (await req('/api/admin/overview', { headers: adminHeaders })).json();
  assert.equal(ovBlocked.integrityEvents.filter((e) => e.kind === 'version.blocked' && e.member_id === bob.member.id).length, 1, 'version.blocked must be logged and deduped');

  // Upgraded client passes cleanly
  const okNew = await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${bob.token}` },
    body: {
      deviceId: 'bob_dev',
      client: { kind: 'cli', version: '0.6.45' },
      account: { emailHash: bobHash },
      odometer: { dbFiles: 2, allTimeSteps: 30, allTimeTokens: 500_000 },
      sessionWatermarks: [
        { id: '111111111111', steps: 20, tokens: 400_000, lastTsMs: now },
        { id: '222222222222', steps: 10, tokens: 100_000, lastTsMs: now - 3_600_000 },
        { id: '333333333333', steps: 15, tokens: 200_000, lastTsMs: now - 28 * 86_400_000 }, // >25d old
      ],
      buckets: [],
    },
  });
  assert.equal(okNew.status, 200);

  // 2. Per-conversation anonymous odometer catches deleting a 20-step chat EVEN WHEN total allTimeSteps grows via dummy chats!
  now += 15 * 60_000;
  webhooks.length = 0;
  const padRes = await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${bob.token}` },
    body: {
      deviceId: 'bob_dev',
      client: { kind: 'cli', version: '0.6.45' },
      account: { emailHash: bobHash },
      // Total dbFiles and allTimeSteps BOTH went UP, trying to disguise deleting the 20-step conversation!
      odometer: { dbFiles: 5, allTimeSteps: 40, allTimeTokens: 600_000 },
      sessionWatermarks: [
        // 111111111111 (20 steps, recent) VANISHED! 333333333333 (>25d old) aged out cleanly (must NOT false-alarm)
        { id: '222222222222', steps: 10, tokens: 100_000, lastTsMs: now - 3_600_000 },
        { id: '444444444444', steps: 10, tokens: 150_000, lastTsMs: now },
        { id: '555555555555', steps: 10, tokens: 150_000, lastTsMs: now },
        { id: '666666666666', steps: 10, tokens: 200_000, lastTsMs: now },
      ],
      buckets: [],
    },
  });
  assert.equal(padRes.status, 200);
  const ovSess = await (await req('/api/admin/overview', { headers: adminHeaders })).json();
  const sessEvs = ovSess.integrityEvents.filter((e) => e.kind === 'session.wipe' && e.member_id === bob.member.id);
  assert.equal(sessEvs.length, 1, 'Vanished 20-step active conversation must trigger session.wipe despite higher total steps');
  assert.equal(sessEvs[0].severity, 'high');
  assert.match(sessEvs[0].summary, /1 个近期活跃会话消失（共 20 轮）/);
  assert.ok(webhooks.some((w) => w.body.content.text.includes('单会话记录异常')));

  // Next sync with same missing session must NOT duplicate session.wipe (already marked flagged)
  now += 7 * 3_600_000;
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${bob.token}` },
    body: {
      deviceId: 'bob_dev',
      client: { kind: 'cli', version: '0.6.45' },
      account: { emailHash: bobHash },
      odometer: { dbFiles: 5, allTimeSteps: 40, allTimeTokens: 600_000 },
      sessionWatermarks: [
        { id: '222222222222', steps: 10, tokens: 100_000, lastTsMs: now - 8 * 3_600_000 },
        { id: '444444444444', steps: 10, tokens: 150_000, lastTsMs: now - 7 * 3_600_000 },
        { id: '555555555555', steps: 10, tokens: 150_000, lastTsMs: now - 7 * 3_600_000 },
        { id: '666666666666', steps: 10, tokens: 200_000, lastTsMs: now - 7 * 3_600_000 },
      ],
      buckets: [],
    },
  });
  const ovSess2 = await (await req('/api/admin/overview', { headers: adminHeaders })).json();
  assert.equal(ovSess2.integrityEvents.filter((e) => e.kind === 'session.wipe').length, 1, 'Already-flagged vanished session must not repeat-alert');

  // Verify buildSyncPayload produces zero-PII 12-hex anonymous sessionWatermarks from real local SQLite files
  const tmpHome = mkdtempSync(join(tmpdir(), 'agf-sess-'));
  try {
    const convDir = join(tmpHome, '.gemini', 'antigravity-cli', 'conversations');
    mkdirSync(convDir, { recursive: true });
    const secretName = 'secret-project-payroll-chat.db';
    const localDb = new DatabaseSync(join(convDir, secretName));
    localDb.exec('CREATE TABLE steps (step_type INTEGER, status INTEGER, metadata BLOB)');
    for (let i = 0; i < 3; i++) {
      localDb.prepare('INSERT INTO steps VALUES (15, 3, ?)').run(makeStepMetadata({ tsMs: now - i * 1000, modelEnum: 1535, input: 1000, output: 200, cacheRead: 0, thinking: 0 }));
    }
    localDb.close();
    const scanOut = await buildSyncPayload({
      deviceId: 'dev_anon_1',
      home: tmpHome,
      activeEmailHash: '',
      refreshPersonalQuota: false,
      now,
    });
    assert.equal(scanOut.payload.sessionWatermarks.length, 1);
    assert.match(scanOut.payload.sessionWatermarks[0].id, /^[a-f0-9]{12}$/);
    assert.equal(scanOut.payload.sessionWatermarks[0].steps, 3);
    assert.ok(!JSON.stringify(scanOut.payload).includes('payroll'), 'Conversation filename must NEVER leave device');
  } finally {
    rmSync(tmpHome, { recursive: true, force: true });
  }

  // Clear minClientVersion gate so remaining test runs flexibly
  await req('/api/admin/settings', { method: 'PATCH', headers: adminHeaders, body: { minClientVersion: '' } });

  // 3. Multi-drop time-slice intersection correlation across 3 separate unattributed drops
  const resetWkIso = new Date(now + 5 * 86_400_000).toISOString();
  // Establish initial 100% Claude weekly quota
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${alice.token}` },
    body: {
      deviceId: 'alice_dev',
      client: { kind: 'cli', version: '0.6.45' },
      account: { emailHash: aliceHash },
      buckets: [{ hourMs: now, source: 'cli', model: 'Claude Sonnet 4.6', inputTokens: 100_000, outputTokens: 10_000, steps: 2 }],
      subscriptionQuota: { emailHash: aliceHash, observedAt: now, buckets: { '3p-weekly': { remainingFraction: 1.0, resetTime: resetWkIso } } },
    },
  });
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${charlie.token}` },
    body: {
      deviceId: 'charlie_dev',
      client: { kind: 'cli', version: '0.6.45' },
      account: { emailHash: charlieHash },
      buckets: [{ hourMs: now, source: 'cli', model: 'Claude Sonnet 4.6', inputTokens: 100_000, outputTokens: 10_000, steps: 2 }],
    },
  });

  // Simulate 3 separate acute -10% unattributed drops spaced 2h apart:
  // Bob claims mismatch on all 3; Alice reports small Claude usage on all 3 (below -10% explain threshold when drop >= 15%, so use -16% drop with $0.15 Alice usage, Charlie reports on 2 of 3 drops)
  const dropFractions = [0.84, 0.68, 0.52];
  for (let i = 0; i < dropFractions.length; i++) {
    now += 2 * 3_600_000;
    await req('/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${bob.token}` },
      body: { deviceId: 'bob_dev', client: { kind: 'cli', version: '0.6.45' }, account: { status: 'mismatch' }, buckets: [] },
    });
    if (i < 2) {
      // Charlie reports healthy Claude usage ($0.45) on drops 0 and 1, offline on drop 2
      await req('/api/sync', {
        method: 'POST',
        headers: { Authorization: `Bearer ${charlie.token}` },
        body: {
          deviceId: 'charlie_dev',
          client: { kind: 'cli', version: '0.6.45' },
          account: { emailHash: charlieHash },
          buckets: [{ hourMs: now, source: 'cli', model: 'Claude Sonnet 4.6', inputTokens: 100_000, outputTokens: 10_000, steps: 2 }],
        },
      });
    }
    await req('/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${alice.token}` },
      body: {
        deviceId: 'alice_dev',
        client: { kind: 'cli', version: '0.6.45' },
        account: { emailHash: aliceHash },
        buckets: [{ hourMs: now, source: 'cli', model: 'Claude Sonnet 4.6', inputTokens: 50_000, outputTokens: 5_000, steps: 1 }],
        subscriptionQuota: { emailHash: aliceHash, observedAt: now, buckets: { '3p-weekly': { remainingFraction: dropFractions[i], resetTime: resetWkIso } } },
      },
    });
  }

  const ovCorr = await (await req('/api/admin/overview', { headers: adminHeaders })).json();
  const corr = ovCorr.auditDiagnostics.dropCorrelation;
  assert.equal(corr.totalSnapshots, 3, 'Must persist 3 distinct unattributed drop snapshots');
  const bobDiag = ovCorr.auditDiagnostics.members.find((m) => m.id === bob.member.id);
  const charlieDiag = ovCorr.auditDiagnostics.members.find((m) => m.id === charlie.member.id);
  const aliceDiag = ovCorr.auditDiagnostics.members.find((m) => m.id === alice.member.id);
  assert.equal(bobDiag.dropHits, 3);
  assert.equal(bobDiag.dropTotal, 3);
  assert.equal(bobDiag.dropCorrelationPct, 100);
  assert.equal(bobDiag.dropBreakdown.mismatch, 3);
  assert.equal(charlieDiag.dropHits, 1);
  assert.equal(charlieDiag.dropCorrelationPct, 33);
  assert.equal(aliceDiag.dropHits, 0);
  assert.equal(ovCorr.auditDiagnostics.members[0].id, bob.member.id, 'Repeat 100%-correlated culprit Bob must rank #1');

  // 4. Dashboard UI includes version gate input, new event tags, and drop correlation summary
  const html = renderDashboardHtml({ boardTitle: 'Adv Audit' });
  assert.ok(html.includes('setMinClientVer'));
  assert.ok(html.includes("'session.wipe'"));
  assert.ok(html.includes("'version.blocked'"));
  assert.ok(html.includes('dropCorrelation'));

  db.close();
});

test('solo-window drop-rate calibration: catches Day-1 0.6x proportional scaling with zero false positives', async () => {
  const { evaluateSoloRateSamples } = await import('../packages/server-core/src/solo-rate.mjs');
  const { sha256Hex } = await import('../packages/server-core/src/crypto.mjs');

  // 1. Pure evaluator: high cache-hit user (low $/1% but HIGH tokens/1%) must NOT be falsely flagged
  const cacheEval = evaluateSoloRateSamples([
    { pool: 'thirdParty', member_id: 'm1', drop_pct: 5, delta_usd: 10, delta_tokens: 2_500_000, usd_per_pct: 2.0, tokens_per_pct: 500_000, detected_at: 1000 },
    { pool: 'thirdParty', member_id: 'm1', drop_pct: 5, delta_usd: 10, delta_tokens: 2_500_000, usd_per_pct: 2.0, tokens_per_pct: 500_000, detected_at: 2000 },
    { pool: 'thirdParty', member_id: 'm1', drop_pct: 5, delta_usd: 10, delta_tokens: 2_500_000, usd_per_pct: 2.0, tokens_per_pct: 500_000, detected_at: 3000 },
    // Heavy cache user: 0.65x USD/1% but 1.40x tokens/1%
    { pool: 'thirdParty', member_id: 'm_cache', drop_pct: 5, delta_usd: 6.5, delta_tokens: 3_500_000, usd_per_pct: 1.3, tokens_per_pct: 700_000, detected_at: 4000 },
    { pool: 'thirdParty', member_id: 'm_cache', drop_pct: 5, delta_usd: 6.5, delta_tokens: 3_500_000, usd_per_pct: 1.3, tokens_per_pct: 700_000, detected_at: 5000 },
    { pool: 'thirdParty', member_id: 'm_cache', drop_pct: 5, delta_usd: 6.5, delta_tokens: 3_500_000, usd_per_pct: 1.3, tokens_per_pct: 700_000, detected_at: 6000 },
  ]);
  assert.equal(cacheEval.byMemberId.get('m_cache').flagged, false, 'High cache-hit user with high tokens/1% must not be falsely flagged');

  // 2. End-to-end HTTP flow: Alice & Carol honest ($2/1%), Bob Day-1 0.6x cheater ($1.20/1%)
  const db = createSqliteAdapter(':memory:');
  let now = Date.UTC(2026, 11, 4, 8, 0, 0);
  const resetWkIso = new Date(now + 6 * 86_400_000).toISOString();
  const app = createApp({
    db,
    adminKey: 'solo-rate-admin',
    publicBaseUrl: 'https://solo.example.com',
    nowFn: () => now,
  });
  const adminHeaders = { 'X-Admin-Key': 'solo-rate-admin' };
  const req = (path, { method = 'GET', headers = {}, body } = {}) =>
    app(
      new Request(`https://solo.example.com${path}`, {
        method,
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );

  const alice = await (await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'Alice', role: 'manager', email: 'alice@gmail.com' } })).json();
  const bob = await (await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'Bob', role: 'member', email: 'bob@gmail.com' } })).json();
  const carol = await (await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'Carol', role: 'member', email: 'carol@gmail.com' } })).json();
  const aliceHash = await sha256Hex('alice@gmail.com');
  const bobHash = await sha256Hex('bob@gmail.com');
  const carolHash = await sha256Hex('carol@gmail.com');

  // Track per-hour bucket totals so each sync stays strictly monotonic per hour (Claude Opus 5.5 = $4 / 1M input)
  // $10 = 2,500,000 inputTokens (honest for -5% drop -> $2.00/1%)
  // $6  = 1,500,000 inputTokens (0.6x cheater for -5% drop -> $1.20/1%)
  const hourBuckets = new Map();
  let remPct = 100;

  const syncMember = async (who, { addTokens = 0, addSteps = 0, quotaPct = null, mismatch = false } = {}) => {
    const map = {
      alice: { token: alice.token, hash: aliceHash, dev: 'dev_a' },
      bob: { token: bob.token, hash: bobHash, dev: 'dev_b' },
      carol: { token: carol.token, hash: carolHash, dev: 'dev_c' },
    }[who];
    const hourMs = Math.floor(now / 3_600_000) * 3_600_000;
    const buckets = [];
    if (addTokens > 0 && !mismatch) {
      const k = `${who}|${hourMs}`;
      const prev = hourBuckets.get(k) || { tokens: 0, steps: 0 };
      prev.tokens += addTokens;
      prev.steps += addSteps;
      hourBuckets.set(k, prev);
      buckets.push({ hourMs, source: 'cli', model: 'Claude Opus 5.5', inputTokens: prev.tokens, outputTokens: 0, steps: prev.steps });
    }
    const body = {
      deviceId: map.dev,
      client: { kind: 'cli', version: '0.6.45' },
      account: mismatch ? { status: 'mismatch' } : { emailHash: map.hash },
      buckets,
    };
    if (quotaPct !== null) {
      body.subscriptionQuota = {
        emailHash: map.hash,
        observedAt: now,
        buckets: { '3p-weekly': { remainingFraction: quotaPct / 100, resetTime: resetWkIso } },
      };
    }
    const r = await req('/api/sync', { method: 'POST', headers: { Authorization: `Bearer ${map.token}` }, body });
    assert.equal(r.status, 200);
  };

  // Establish initial 100% baseline with all 3 members online
  await syncMember('alice', { quotaPct: 100 });
  await syncMember('bob');
  await syncMember('carol');

  // Helper to run a clean solo window for `who`
  const runSoloDrop = async (who, drop, addTokens, addSteps) => {
    now += 20 * 60_000;
    for (const other of ['alice', 'bob', 'carol']) {
      if (other !== who) await syncMember(other); // online idle heartbeat
    }
    now += 2 * 60_000;
    remPct -= drop;
    await syncMember(who, { addTokens, addSteps, quotaPct: remPct });
  };

  // 2 honest solo drops by Alice ($10 per -5% = $2.00/1%)
  await runSoloDrop('alice', 5, 2_500_000, 10);
  await runSoloDrop('alice', 5, 2_500_000, 10);

  // 2 honest solo drops by Carol ($10 per -5% = $2.00/1%)
  await runSoloDrop('carol', 5, 2_500_000, 10);
  await runSoloDrop('carol', 5, 2_500_000, 10);

  // 2 solo drops by Bob at 0.6x ($6 per -5% = $1.20/1%)
  await runSoloDrop('bob', 5, 1_500_000, 6);
  await runSoloDrop('bob', 5, 1_500_000, 6);

  // 3rd solo drop by Bob accumulated gradually: -1% -> -1% -> -3% (total -5%, $6 = $1.20/1%)
  now += 20 * 60_000;
  await syncMember('alice');
  await syncMember('carol');
  now += 2 * 60_000;
  remPct -= 1;
  await syncMember('bob', { addTokens: 300_000, addSteps: 1, quotaPct: remPct }); // -1% (<3%, accumulates)
  now += 5 * 60_000;
  remPct -= 1;
  await syncMember('bob', { addTokens: 300_000, addSteps: 1, quotaPct: remPct }); // -2% (<3%, accumulates)
  now += 5 * 60_000;
  remPct -= 3;
  await syncMember('bob', { addTokens: 900_000, addSteps: 4, quotaPct: remPct }); // -5% (>=3%, flushes sample!)

  const ov1 = await (await req('/api/admin/overview', { headers: adminHeaders })).json();
  assert.equal(ov1.auditDiagnostics.soloRateAudit.totalSamples, 7, 'Must record 2 Alice + 2 Carol + 3 Bob solo samples');
  assert.equal(ov1.auditDiagnostics.soloRateAudit.flaggedCount, 1, 'Exactly Bob must be flagged');
  const bobDiag = ov1.auditDiagnostics.members.find((m) => m.id === bob.member.id);
  const aliceDiag = ov1.auditDiagnostics.members.find((m) => m.id === alice.member.id);
  const carolDiag = ov1.auditDiagnostics.members.find((m) => m.id === carol.member.id);
  assert.equal(bobDiag.soloRate.flagged, true, 'Bob 0.6x cheater must be flagged');
  assert.equal(bobDiag.soloRate.samples, 3);
  assert.equal(bobDiag.soloRate.ratio, 0.6);
  assert.equal(bobDiag.soloRate.tokensRatio, 0.6);
  assert.equal(aliceDiag.soloRate.flagged, false, 'Honest Alice must not be flagged');
  assert.equal(carolDiag.soloRate.flagged, false, 'Honest Carol must not be flagged');
  assert.equal(ov1.auditDiagnostics.members[0].id, bob.member.id, 'Flagged 0.6x cheater Bob must rank #1');
  assert.ok(
    (ov1.integrityEvents || []).some((e) => e.kind === 'rate.underreport' && e.member_id === bob.member.id),
    'Must emit rate.underreport integrity event for Bob',
  );

  // 3. Negative controls: mixed window, mismatch peer, and late-arriving overlap must NOT pollute samples
  // 3a. Mixed multi-member window (Alice + Carol both report) -> count stays 7
  now += 20 * 60_000;
  await syncMember('bob');
  await syncMember('carol', { addTokens: 1_000_000, addSteps: 4 });
  now += 2 * 60_000;
  remPct -= 5;
  await syncMember('alice', { addTokens: 1_000_000, addSteps: 4, quotaPct: remPct });
  let samplesNow = (await db.get('SELECT COUNT(*) AS c FROM quota_solo_samples')).c;
  assert.equal(samplesNow, 7, 'Mixed multi-member window must not record a solo sample');

  // 3b. Mismatch peer window (Carol claims mismatch) -> count stays 7
  now += 20 * 60_000;
  await syncMember('bob');
  await syncMember('carol', { mismatch: true });
  now += 2 * 60_000;
  remPct -= 5;
  await syncMember('alice', { addTokens: 2_500_000, addSteps: 10, quotaPct: remPct });
  samplesNow = (await db.get('SELECT COUNT(*) AS c FROM quota_solo_samples')).c;
  assert.equal(samplesNow, 7, 'Window with a mismatch peer must not record a solo sample');

  // 3b2. Offline peer window (Carol stops syncing for > 2h) -> count stays 7
  now += 2 * 3_600_000;
  await syncMember('bob');
  now += 2 * 60_000;
  remPct -= 5;
  await syncMember('alice', { addTokens: 2_500_000, addSteps: 10, quotaPct: remPct });
  samplesNow = (await db.get('SELECT COUNT(*) AS c FROM quota_solo_samples')).c;
  assert.equal(samplesNow, 7, 'Window with an offline peer must not record a solo sample');

  // 3c. Late-arriving concurrent member invalidates unconfirmed solo sample within 5 min
  now += 20 * 60_000;
  await syncMember('bob');
  await syncMember('carol'); // both online BEFORE drop
  now += 3 * 60_000;
  remPct -= 5;
  await syncMember('alice', { addTokens: 1_500_000, addSteps: 6, quotaPct: remPct }); // provisionally recorded (8)
  assert.equal((await db.get('SELECT COUNT(*) AS c FROM quota_solo_samples')).c, 8);
  now += 2 * 60_000; // 2 min later Carol uploads concurrent usage from that same drop window
  await syncMember('carol', { addTokens: 1_000_000, addSteps: 4 });
  assert.equal((await db.get('SELECT COUNT(*) AS c FROM quota_solo_samples')).c, 7, 'Late concurrent sync must invalidate contaminated solo sample');

  // 4. UI renders rate.underreport label and soloRateAudit summary
  const html = renderDashboardHtml({ boardTitle: 'Solo Rate Audit' });
  assert.ok(html.includes("'rate.underreport'"));
  assert.ok(html.includes('soloRateAudit'));

  db.close();
});

test('AI Pro Claude pool attribution: hour-aligned audit diagnostics, Pro drop floor, and neutral mismatch without gaps', async () => {
  const { sha256Hex } = await import('../packages/server-core/src/crypto.mjs');
  const db = createSqliteAdapter(':memory:');
  let now = Date.UTC(2026, 11, 4, 9, 30, 0);
  const app = createApp({ db, adminKey: 'pro-key', publicBaseUrl: 'https://pro.example.com', nowFn: () => now });
  const adminHeaders = { 'X-Admin-Key': 'pro-key' };
  const req = (path, { method = 'GET', headers = {}, body } = {}) =>
    app(
      new Request(`https://pro.example.com${path}`, {
        method,
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );

  const xy = await (await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'xy', role: 'manager', email: 'xy@gmail.com' } })).json();
  const lkj = await (await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'lkj', role: 'member', email: 'lkj@gmail.com' } })).json();
  const lkjHash = await sha256Hex('lkj@gmail.com');

  // Initial 100% Claude quota from verified member lkj, while manager xy is legitimately on a non-family personal account (mismatch)
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${lkj.token}` },
    body: {
      deviceId: 'dev_lkj',
      account: { emailHash: lkjHash },
      buckets: [],
      subscriptionQuota: {
        emailHash: lkjHash,
        planTier: 'Google AI Pro',
        observedAt: now,
        buckets: { '3p-weekly': { remainingFraction: 1.0, resetTime: null } },
      },
    },
  });
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${xy.token}` },
    body: { deviceId: 'dev_xy', account: { status: 'mismatch' }, buckets: [] },
  });

  // At 09:54:02 (bucket hour 09:00:00), lkj runs 1 Claude Opus turn ($0.66) consuming 16.5% of AI Pro's Claude weekly pool
  now = Date.UTC(2026, 11, 4, 9, 54, 2);
  const tpResetIso = new Date(now + 7 * 86_400_000).toISOString();
  const bucketHourMs = Date.UTC(2026, 11, 4, 9, 0, 0);
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${lkj.token}` },
    body: {
      deviceId: 'dev_lkj',
      account: { emailHash: lkjHash },
      buckets: [
        { hourMs: bucketHourMs, source: 'cli', model: 'Claude Opus 5.5', inputTokens: 163_605, outputTokens: 206, cacheReadTokens: 10_194, steps: 1 },
      ],
      subscriptionQuota: {
        emailHash: lkjHash,
        planTier: 'Google AI Pro',
        observedAt: now,
        buckets: { '3p-weekly': { remainingFraction: 0.835, resetTime: tpResetIso } },
      },
    },
  });

  const ov = await (await req('/api/admin/overview', { headers: adminHeaders })).json();
  assert.equal(ov.integrityEvents.filter((e) => e.kind === 'ghost.online' || e.kind === 'quota.unattributed').length, 0, 'Attributed $0.66 AI Pro Claude turn must NOT trigger false ghost/unattributed alerts');
  const tpPool = ov.auditDiagnostics.pools.find((p) => p.key === 'thirdParty');
  assert.ok(tpPool.reportedUsd >= 0.6, `Hour-floored cycle start must include 09:00 bucket (got $${tpPool.reportedUsd})`);
  assert.equal(tpPool.gapWarning, false);
  assert.equal(ov.auditDiagnostics.suspectCount, 0, 'Normal mismatch without pool gap must not increment suspectCount');
  const xyDiag = ov.auditDiagnostics.members.find((m) => m.id === xy.member.id);
  assert.equal(xyDiag.status, 'mismatch');
  assert.equal(xyDiag.riskScore, 0);
  assert.equal(xyDiag.statusLabelZh, '切号免计');

  db.close();
});

test('quota sync accuracy v0.6.50: verified member snapshot survives later mismatch, purges on email rebind, and weights pool shares by estUsd', async () => {
  const { sha256Hex } = await import('../packages/server-core/src/crypto.mjs');
  const db = createSqliteAdapter(':memory:');
  let now = Date.UTC(2026, 11, 3, 12, 0, 0);
  const app = createApp({ db, adminKey: 'acc-key', publicBaseUrl: 'https://acc.example.com', nowFn: () => now });
  const adminHeaders = { 'X-Admin-Key': 'acc-key' };
  const req = (path, { method = 'GET', headers = {}, body } = {}) =>
    app(
      new Request(`https://acc.example.com${path}`, {
        method,
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );

  const xy = await (await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'xy', role: 'manager', email: 'xy@gmail.com', quotaPct: 50 } })).json();
  const lkj = await (await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'lkj', role: 'member', email: 'lkj@gmail.com', quotaPct: 50 } })).json();
  const carol = await (await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'carol', role: 'member' } })).json();
  const xyHash = await sha256Hex('xy@gmail.com');
  const lkjHash = await sha256Hex('lkj@gmail.com');
  const wrongHash = await sha256Hex('personal@gmail.com');
  const gemResetIso = new Date(Date.UTC(2026, 11, 10, 12, 0, 0)).toISOString();
  const tpResetIso = new Date(Date.UTC(2026, 11, 11, 9, 0, 0)).toISOString();

  // 1. Manager syncs Day 1 master quota (Gemini 46.9%, Claude 100%)
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${xy.token}` },
    body: {
      deviceId: 'dev_xy',
      account: { emailHash: xyHash },
      buckets: [],
      subscriptionQuota: {
        emailHash: xyHash,
        planTier: 'Google AI Pro',
        observedAt: now,
        buckets: {
          'gemini-weekly': { remainingFraction: 0.469, resetTime: gemResetIso },
          '3p-weekly': { remainingFraction: 1.0, resetTime: tpResetIso },
        },
      },
    },
  });

  // 2. Bound member lkj syncs verified Day 2 quota (Gemini 0.4%, Claude 83.5%)
  now = Date.UTC(2026, 11, 4, 10, 0, 0);
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${lkj.token}` },
    body: {
      deviceId: 'dev_lkj',
      account: { emailHash: lkjHash },
      buckets: [],
      subscriptionQuota: {
        emailHash: lkjHash,
        planTier: 'Google AI Pro',
        observedAt: now,
        buckets: {
          'gemini-weekly': { remainingFraction: 0.004, resetTime: gemResetIso },
          '3p-weekly': { remainingFraction: 0.835, resetTime: tpResetIso },
        },
      },
    },
  });
  let board = await (await req('/api/board?period=7d')).json();
  assert.equal(board.masterSubscriptionQuota.gemini.weeklyPct, 0.4);
  assert.equal(board.masterSubscriptionQuota.thirdParty.weeklyPct, 83.5);

  // 3. On Day 6, lkj switches to a non-family personal account (mismatch) and even sends bogus 99% quota
  //    -> mismatch quota is ignored AND board MUST NOT roll back 4 days to xy's Day 1 46.9% / 100%!
  now = Date.UTC(2026, 11, 7, 10, 0, 0);
  const mismatchRes = await (
    await req('/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${lkj.token}` },
      body: {
        deviceId: 'dev_lkj',
        account: { emailHash: wrongHash, status: 'mismatch' },
        buckets: [],
        subscriptionQuota: {
          emailHash: wrongHash,
          planTier: 'Google AI Pro',
          observedAt: now,
          buckets: {
            'gemini-weekly': { remainingFraction: 0.99, resetTime: gemResetIso },
            '3p-weekly': { remainingFraction: 0.99, resetTime: tpResetIso },
          },
        },
      },
    })
  ).json();
  assert.equal(mismatchRes.masterQuotaUpdated, false);
  board = await (await req('/api/board?period=7d')).json();
  assert.equal(board.masterSubscriptionQuota.gemini.weeklyPct, 0.4, 'Must preserve verified member snapshot during later mismatch');
  assert.equal(board.masterSubscriptionQuota.thirdParty.weeklyPct, 83.5, 'Must not roll back Claude weekly pool on later mismatch');
  const lkjBoardRow = board.members.find((m) => m.id === lkj.member.id);
  assert.equal(lkjBoardRow.accountStatus, 'mismatch');
  assert.equal(lkjBoardRow.subscriptionQuota, null, 'Per-member personal quota readout stays hidden while on mismatch');

  // 3b. Legacy pre-v0.6.50 production rows stored with source='sync' also survive mismatch seamlessly
  await db.run("UPDATE subscription_quotas SET source = 'sync' WHERE scope = ?", [`member:${lkj.member.id}`]);
  board = await (await req('/api/board?period=7d')).json();
  assert.equal(board.masterSubscriptionQuota.gemini.weeklyPct, 0.4);
  assert.equal(board.masterSubscriptionQuota.thirdParty.weeklyPct, 83.5);

  // 4. Unbound member carol syncs personal quota (5%), then admin binds carol's email
  //    -> unbound row is tagged sync-unbound AND purged on email binding change so it never pollutes the pool!
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${carol.token}` },
    body: {
      deviceId: 'dev_carol',
      buckets: [],
      subscriptionQuota: {
        planTier: 'Google AI Pro',
        observedAt: now,
        buckets: {
          '3p-weekly': { remainingFraction: 0.05, resetTime: tpResetIso },
        },
      },
    },
  });
  board = await (await req('/api/board?period=7d')).json();
  assert.equal(board.masterSubscriptionQuota.thirdParty.weeklyPct, 83.5, 'Unbound member quota must not affect family pool');
  const carolRowBeforeBind = await db.get('SELECT source FROM subscription_quotas WHERE scope = ?', [`member:${carol.member.id}`]);
  assert.equal(carolRowBeforeBind.source, 'sync-unbound');

  await req(`/api/admin/members/${carol.member.id}`, {
    method: 'PATCH',
    headers: adminHeaders,
    body: { email: 'carol@gmail.com' },
  });
  const carolRowAfterBind = await db.get('SELECT * FROM subscription_quotas WHERE scope = ?', [`member:${carol.member.id}`]);
  assert.equal(carolRowAfterBind, null, 'Changing bound email must purge prior member quota row');
  board = await (await req('/api/board?period=7d')).json();
  assert.equal(board.masterSubscriptionQuota.thirdParty.weeklyPct, 83.5);

  // 5. Rebinding lkj to a different email purges his previous member:<id> snapshot cleanly
  await req(`/api/admin/members/${lkj.member.id}`, {
    method: 'PATCH',
    headers: adminHeaders,
    body: { email: 'lkj-new@gmail.com' },
  });
  const lkjRowAfterRebind = await db.get('SELECT * FROM subscription_quotas WHERE scope = ?', [`member:${lkj.member.id}`]);
  assert.equal(lkjRowAfterRebind, null);

  // 6. Pricing-weighted (`usd`) pool share allocation:
  //    Remove carol so xy (50%) & lkj (50%) cleanly split a 40%-consumed Claude pool and 20%-consumed Gemini pool.
  await req(`/api/admin/members/${carol.member.id}`, { method: 'DELETE', headers: adminHeaders });
  const lkjNewHash = await sha256Hex('lkj-new@gmail.com');
  const curHour = Math.floor(now / 3_600_000) * 3_600_000;
  // xy: 400k output on Claude Opus 5.5 ($20/1M -> $8.00) + 1M input on Gemini 4 Neon ($3/1M -> $3.00)
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${xy.token}` },
    body: {
      deviceId: 'dev_xy',
      account: { emailHash: xyHash },
      usageThroughAt: now,
      syncedAt: now,
      lookbackDays: 31,
      odometer: { dbFiles: 1, allTimeSteps: 20, allTimeTokens: 1_400_000 },
      buckets: [
        { hourMs: curHour, source: 'cli', model: 'Claude Opus 5.5', inputTokens: 0, outputTokens: 400_000, cacheReadTokens: 0, steps: 10 },
        { hourMs: curHour, source: 'cli', model: 'Gemini 4 Neon', inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, steps: 10 },
      ],
      subscriptionQuota: {
        emailHash: xyHash,
        planTier: 'Google AI Pro',
        observedAt: now,
        buckets: {
          '3p-weekly': { remainingFraction: 0.6, resetTime: tpResetIso }, // 40% consumed
          'gemini-weekly': { remainingFraction: 0.8, resetTime: gemResetIso }, // 20% consumed
        },
      },
    },
  });
  // lkj: 10M cacheRead on Claude Opus 5.5 ($0.20/1M -> $2.00, 25x more raw tokens than xy!)
  //      + 2M input on Gemini 3 Flash ($0.50/1M -> $1.00, 2x more raw tokens than xy!)
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${lkj.token}` },
    body: {
      deviceId: 'dev_lkj',
      account: { emailHash: lkjNewHash },
      usageThroughAt: now,
      syncedAt: now,
      lookbackDays: 31,
      odometer: { dbFiles: 1, allTimeSteps: 20, allTimeTokens: 12_000_000 },
      buckets: [
        { hourMs: curHour, source: 'cli', model: 'Claude Opus 5.5', inputTokens: 0, outputTokens: 0, cacheReadTokens: 10_000_000, steps: 10 },
        { hourMs: curHour, source: 'cli', model: 'Gemini 3 Flash', inputTokens: 2_000_000, outputTokens: 0, cacheReadTokens: 0, steps: 10 },
      ],
    },
  });

  const weightedBoard = await (await req('/api/board?period=7d')).json();
  const xyRow = weightedBoard.members.find((m) => m.id === xy.member.id);
  const lkjRow = weightedBoard.members.find((m) => m.id === lkj.member.id);
  // Claude pool (40% consumed): xy $8 vs lkj $2 -> 80% / 20% -> xy 32% pool (64% of 50% share), lkj 8% pool (16%)
  assert.equal(xyRow.subscriptionUsage.thirdParty.basis, 'usd');
  assert.equal(xyRow.subscriptionUsage.thirdParty.memberPoolPct, 32);
  assert.equal(xyRow.subscriptionUsage.thirdParty.quotaUsedPct, 64);
  assert.equal(lkjRow.subscriptionUsage.thirdParty.memberPoolPct, 8);
  assert.equal(lkjRow.subscriptionUsage.thirdParty.quotaUsedPct, 16);
  // Gemini pool (20% consumed): xy $3 (Neon) vs lkj $1 (Flash) -> 75% / 25% -> xy 15% pool (30%), lkj 5% pool (10%)
  assert.equal(xyRow.subscriptionUsage.gemini.basis, 'usd');
  assert.equal(xyRow.subscriptionUsage.gemini.memberPoolPct, 15);
  assert.equal(xyRow.subscriptionUsage.gemini.quotaUsedPct, 30);
  assert.equal(lkjRow.subscriptionUsage.gemini.memberPoolPct, 5);
  assert.equal(lkjRow.subscriptionUsage.gemini.quotaUsedPct, 10);

  db.close();
});

test('over-quota lock policy v0.6.51: 3-tier policy, auto-lock with manager/provisional safety, manual lock/unlock, status API, and lock.bypassed alert', async () => {
  const { sha256Hex } = await import('../packages/server-core/src/crypto.mjs');
  const db = createSqliteAdapter(':memory:');
  let now = Date.UTC(2026, 11, 7, 10, 0, 0);
  const webhooks = [];
  const fetchFn = async (url, init) => {
    webhooks.push({ url, body: JSON.parse(init.body) });
    return Response.json({ code: 0 });
  };
  const app = createApp({ db, adminKey: 'lock-key', publicBaseUrl: 'https://lock.example.com', nowFn: () => now, fetchFn });
  const adminHeaders = { 'X-Admin-Key': 'lock-key' };
  const req = (path, { method = 'GET', headers = {}, body } = {}) =>
    app(
      new Request(`https://lock.example.com${path}`, {
        method,
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );

  // 0. Default setting is 'notify' and invalid values return 400
  const badSet = await req('/api/admin/settings', { method: 'PATCH', headers: adminHeaders, body: { overQuotaAction: 'hard-ban' } });
  assert.equal(badSet.status, 400);
  await req('/api/admin/settings', {
    method: 'PATCH',
    headers: adminHeaders,
    body: { webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/lock-test', webhookType: 'feishu' },
  });

  const mgr = await (await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'Mgr', role: 'manager', email: 'mgr@gmail.com', quotaPct: 50 } })).json();
  const bob = await (await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'Bob', role: 'member', email: 'bob@gmail.com', quotaPct: 50 } })).json();
  const mgrHash = await sha256Hex('mgr@gmail.com');
  const bobHash = await sha256Hex('bob@gmail.com');
  const personalHash = await sha256Hex('bob-personal@gmail.com');
  const resetWk = now + 5 * 86_400_000;
  const resetWkIso = new Date(resetWk).toISOString();
  const curHour = Math.floor(now / 3_600_000) * 3_600_000;

  // 1. Auth guard on GET /api/member/status
  assert.equal((await req('/api/member/status')).status, 401);
  assert.equal((await req('/api/member/status', { headers: { Authorization: 'Bearer invalid-tok' } })).status, 401);

  // 2. Switch global policy to auto-lock
  const setAuto = await req('/api/admin/settings', { method: 'PATCH', headers: adminHeaders, body: { overQuotaAction: 'auto-lock' } });
  assert.equal(setAuto.status, 200);
  assert.equal((await setAuto.json()).settings.overQuotaAction, 'auto-lock');

  // 3. Bob sends tiny usage ($0.60, 2 steps) while Gemini weekly pool already dropped 60%
  //    (60% / 50% = 120% provisionally over), and Mgr hasn't synced yet -> provisional=true & low usage ->
  //    auto-lock MUST be deferred (not falsely triggered!) with pendingMembers=['Mgr'].
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${bob.token}` },
    body: {
      deviceId: 'dev_bob',
      account: { emailHash: bobHash },
      usageThroughAt: now,
      syncedAt: now,
      lookbackDays: 31,
      odometer: { dbFiles: 1, allTimeSteps: 2, allTimeTokens: 200_000 },
      buckets: [{ hourMs: curHour, source: 'cli', model: 'Gemini 4 Neon', inputTokens: 200_000, outputTokens: 0, cacheReadTokens: 0, steps: 2 }],
      subscriptionQuota: {
        emailHash: bobHash,
        planTier: 'Google AI Pro',
        observedAt: now,
        buckets: { 'gemini-weekly': { remainingFraction: 0.4, resetTime: resetWkIso } },
      },
    },
  });
  let bobStatus = await (await req('/api/member/status', { headers: { Authorization: `Bearer ${bob.token}` } })).json();
  assert.equal(bobStatus.ok, true);
  assert.equal(bobStatus.quotaProvisional, true);
  assert.equal(bobStatus.lock.locked, false, 'Low-usage provisional over-quota must defer auto-lock');
  assert.equal(bobStatus.lock.deferred, true, 'Deferred lock must be surfaced explicitly');
  assert.equal(bobStatus.lock.deferReason, 'provisional');
  assert.deepEqual(bobStatus.lock.pendingMembers, ['Mgr']);

  // 4. Bob reports real usage ($15, 20 steps) and Mgr syncs (establishing 2/2 full coverage -> provisional=false) -> Bob is now auto-locked!
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${bob.token}` },
    body: {
      deviceId: 'dev_bob',
      account: { emailHash: bobHash },
      usageThroughAt: now,
      syncedAt: now,
      lookbackDays: 31,
      odometer: { dbFiles: 1, allTimeSteps: 20, allTimeTokens: 5_000_000 },
      buckets: [{ hourMs: curHour, source: 'cli', model: 'Gemini 4 Neon', inputTokens: 5_000_000, outputTokens: 0, cacheReadTokens: 0, steps: 20 }],
    },
  });
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${mgr.token}` },
    body: {
      deviceId: 'dev_mgr',
      account: { emailHash: mgrHash },
      usageThroughAt: now,
      syncedAt: now,
      lookbackDays: 31,
      odometer: { dbFiles: 1, allTimeSteps: 0, allTimeTokens: 0 },
      buckets: [],
    },
  });
  bobStatus = await (await req('/api/member/status', { headers: { Authorization: `Bearer ${bob.token}` } })).json();
  assert.equal(bobStatus.quotaProvisional, false);
  assert.equal(bobStatus.quotaStatus, 'over');
  assert.equal(bobStatus.lock.locked, true);
  assert.equal(bobStatus.lock.source, 'auto-quota');
  assert.equal(bobStatus.lock.until, resetWk);
  assert.ok(webhooks.some((w) => w.body.content.text.includes('已自动在客户端锁定该成员')), 'Auto-lock webhook must note client lock');

  // Board & Admin overview both reflect active auto-lock
  const boardLocked = await (await req('/api/board?period=today')).json();
  assert.equal(boardLocked.summary.lockedCount, 1);
  assert.equal(boardLocked.summary.overQuotaAction, 'auto-lock');
  assert.equal(boardLocked.members.find((m) => m.id === bob.member.id).lock.locked, true);
  const ovLocked = await (await req('/api/admin/overview', { headers: adminHeaders })).json();
  assert.equal(ovLocked.members.find((m) => m.id === bob.member.id).lock.locked, true);

  // 5. Manager is ALWAYS exempt from auto-lock even when Mgr pushes self over quota
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${mgr.token}` },
    body: {
      deviceId: 'dev_mgr',
      account: { emailHash: mgrHash },
      usageThroughAt: now,
      syncedAt: now,
      lookbackDays: 31,
      odometer: { dbFiles: 1, allTimeSteps: 100, allTimeTokens: 50_000_000 },
      buckets: [{ hourMs: curHour, source: 'cli', model: 'Gemini 4 Neon', inputTokens: 50_000_000, outputTokens: 0, cacheReadTokens: 0, steps: 100 }],
    },
  });
  const mgrStatus = await (await req('/api/member/status', { headers: { Authorization: `Bearer ${mgr.token}` } })).json();
  assert.equal(mgrStatus.quotaStatus, 'over');
  assert.equal(mgrStatus.lock.locked, false, 'Manager must be exempt from auto-lock');

  // 6. Auto-lock bypass detection: restore Bob over quota, advance +5m past grace, Bob syncs fresh usage -> lock.bypassed!
  await req('/api/admin/members/' + bob.member.id, { method: 'PATCH', headers: adminHeaders, body: { quotaPct: 5 } });
  bobStatus = await (await req('/api/member/status', { headers: { Authorization: `Bearer ${bob.token}` } })).json();
  assert.equal(bobStatus.lock.locked, true);

  now += 5 * 60_000;
  webhooks.length = 0;
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${bob.token}` },
    body: {
      deviceId: 'dev_bob',
      account: { emailHash: bobHash },
      usageThroughAt: now,
      syncedAt: now,
      lookbackDays: 31,
      odometer: { dbFiles: 1, allTimeSteps: 25, allTimeTokens: 5_200_000 },
      buckets: [{ hourMs: curHour, source: 'cli', model: 'Gemini 4 Neon', inputTokens: 5_200_000, outputTokens: 0, cacheReadTokens: 0, steps: 25 }],
    },
  });
  let ovBypass = await (await req('/api/admin/overview', { headers: adminHeaders })).json();
  assert.ok(ovBypass.integrityEvents.some((e) => e.kind === 'lock.bypassed'), 'Auto-lock bypass must record lock.bypassed integrity event');
  assert.ok(webhooks.some((w) => w.body.content.text.includes('请求发生时间待核实')), 'lock.bypassed should describe receipt without assuming request time');
  assert.equal(ovBypass.integrityEvents.find(e => e.kind === 'lock.bypassed').severity, 'warn');

  // 7. Admin manual exemption ('unlocked') immediately unlocks Bob
  await req(`/api/admin/members/${bob.member.id}`, { method: 'PATCH', headers: adminHeaders, body: { lockMode: 'unlocked' } });
  bobStatus = await (await req('/api/member/status', { headers: { Authorization: `Bearer ${bob.token}` } })).json();
  assert.equal(bobStatus.lock.locked, false);
  assert.equal(bobStatus.lock.source, 'exempt');

  // 8. Switch policy to 'manual-lock' + manual lock with 2h duration + 3-min grace window test + auto-expiry
  await req('/api/admin/settings', { method: 'PATCH', headers: adminHeaders, body: { overQuotaAction: 'manual-lock' } });
  await req('/api/admin/integrity/clear', { method: 'POST', headers: adminHeaders });
  await req(`/api/admin/members/${bob.member.id}`, {
    method: 'PATCH',
    headers: adminHeaders,
    body: { lockMode: 'locked', lockReason: '临时冻结测试', lockDurationHours: 2 },
  });
  bobStatus = await (await req('/api/member/status', { headers: { Authorization: `Bearer ${bob.token}` } })).json();
  assert.equal(bobStatus.lock.locked, true);
  assert.equal(bobStatus.lock.source, 'manual');
  assert.equal(bobStatus.lock.reason, '临时冻结测试');

  // Within 3-min grace (+60s): in-flight turn must NOT false-alert lock.bypassed
  now += 60_000;
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${bob.token}` },
    body: {
      deviceId: 'dev_bob',
      account: { emailHash: bobHash },
      buckets: [{ hourMs: curHour, source: 'cli', model: 'Gemini 4 Neon', inputTokens: 5_300_000, outputTokens: 0, cacheReadTokens: 0, steps: 26 }],
    },
  });
  ovBypass = await (await req('/api/admin/overview', { headers: adminHeaders })).json();
  assert.equal(ovBypass.integrityEvents.filter((e) => e.kind === 'lock.bypassed').length, 0, 'In-flight sync within 3-min grace must not alert');

  // Mismatch personal account sync after grace (+5m) must NOT alert lock.bypassed
  now += 5 * 60_000;
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${bob.token}` },
    body: {
      deviceId: 'dev_bob',
      account: { emailHash: personalHash, status: 'mismatch' },
      buckets: [{ hourMs: curHour, source: 'cli', model: 'Gemini 4 Neon', inputTokens: 6_000_000, outputTokens: 0, cacheReadTokens: 0, steps: 40 }],
    },
  });
  ovBypass = await (await req('/api/admin/overview', { headers: adminHeaders })).json();
  assert.equal(ovBypass.integrityEvents.filter((e) => e.kind === 'lock.bypassed').length, 0, 'Personal account mismatch sync must not trigger lock.bypassed');

  // Mixed backfill after the grace period. A completed pre-lock hour must
  // never increase the reported usage for the current hour (#65).
  now += 60_000;
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${bob.token}` },
    body: {
      deviceId: 'dev_bob',
      account: { emailHash: bobHash },
      buckets: [
        { hourMs: curHour - 3_600_000, source: 'cli', model: 'Gemini 4 Neon', inputTokens: 3_000_000, steps: 100 },
        { hourMs: curHour, source: 'cli', model: 'Gemini 4 Neon', inputTokens: 5_500_000, outputTokens: 0, cacheReadTokens: 0, steps: 29 },
      ],
    },
  });
  ovBypass = await (await req('/api/admin/overview', { headers: adminHeaders })).json();
  const received = ovBypass.integrityEvents.filter(e => e.kind === 'lock.bypassed');
  assert.equal(received.length, 1);
  assert.match(received[0].summary, /管理员手动锁定.*\+3 轮.*请求发生时间待核实/);

  // Advancing past 2h lockDurationHours auto-expires the manual lock!
  now += 2 * 3_600_000;
  bobStatus = await (await req('/api/member/status', { headers: { Authorization: `Bearer ${bob.token}` } })).json();
  assert.equal(bobStatus.lock.locked, false, 'Expired manual lock must auto-release');

  db.close();
});

test('quota early-reset guard v0.6.52: newer resetless 100% supersedes stale unexpired low snapshot without breaking short propagation races', async () => {
  const { sha256Hex } = await import('../packages/server-core/src/crypto.mjs');
  const db = createSqliteAdapter(':memory:');
  let now = Date.UTC(2026, 11, 4, 10, 24, 0);
  const app = createApp({ db, adminKey: 'er-key', publicBaseUrl: 'https://er.example.com', nowFn: () => now });
  const adminHeaders = { 'X-Admin-Key': 'er-key' };
  const req = (path, { method = 'GET', headers = {}, body } = {}) =>
    app(
      new Request(`https://er.example.com${path}`, {
        method,
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );

  const xy = await (await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'xy', role: 'manager', email: 'xy@gmail.com' } })).json();
  const lkj = await (await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'lkj', role: 'member', email: 'lkj@gmail.com' } })).json();
  const xyHash = await sha256Hex('xy@gmail.com');
  const lkjHash = await sha256Hex('lkj@gmail.com');
  const oldResetIso = new Date(Date.UTC(2026, 11, 8, 6, 26, 40)).toISOString();

  // 1. lkj reports 0.4% Gemini weekly with resetTime 4 days out
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${lkj.token}` },
    body: {
      deviceId: 'dev_lkj',
      account: { emailHash: lkjHash },
      buckets: [],
      subscriptionQuota: {
        emailHash: lkjHash,
        planTier: 'Google AI Pro',
        observedAt: now,
        buckets: { 'gemini-weekly': { remainingFraction: 0.004, resetTime: oldResetIso } },
      },
    },
  });

  // 2. Short propagation race (+2m): xy sends stale 100% without resetTime -> monotonic guard MUST keep 0.4%!
  now += 2 * 60_000;
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${xy.token}` },
    body: {
      deviceId: 'dev_xy',
      account: { emailHash: xyHash },
      buckets: [],
      subscriptionQuota: {
        emailHash: xyHash,
        planTier: 'Google AI Pro',
        observedAt: now,
        buckets: { 'gemini-weekly': { remainingFraction: 1.0, resetTime: null } },
      },
    },
  });
  let board = await (await req('/api/board?period=today')).json();
  assert.equal(board.masterSubscriptionQuota.gemini.weeklyPct, 0.4, 'Short <=5m propagation race must not roll back active drop');

  // 3. Genuine early reset (Dec 8 01:30 UTC, still ~5h before oldResetIso!): xy reports 100% without resetTime -> MUST reset cleanly to 100%!
  now = Date.UTC(2026, 11, 8, 1, 30, 0);
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${xy.token}` },
    body: {
      deviceId: 'dev_xy',
      account: { emailHash: xyHash },
      buckets: [],
      subscriptionQuota: {
        emailHash: xyHash,
        planTier: 'Google AI Pro',
        observedAt: now,
        buckets: { 'gemini-weekly': { remainingFraction: 1.0, resetTime: null } },
      },
    },
  });
  board = await (await req('/api/board?period=today')).json();
  assert.equal(board.masterSubscriptionQuota.gemini.weeklyPct, 100, 'Newer resetless 100% after early reset must supersede stale unexpired snapshot');
  assert.equal(board.masterSubscriptionQuota.gemini.weeklyResetAt, null);

  db.close();
});

test('hosted usage retains its source on the board and respects the server account binding', async (t) => {
  const db = createSqliteAdapter(':memory:');
  t.after(() => db.close());
  const key = crypto.randomUUID();
  const app = createApp({ db, adminKey: key });
  const call = (path, options) => app(new Request('http://localhost' + path, options));
  const created = await call('/api/admin/members', {
    method: 'POST', headers: { 'X-Admin-Key': key }, body: JSON.stringify({ name: 'Fixture' }),
  });
  const member = await created.json();
  const sync = (body) => call('/api/sync', {
    method: 'POST', headers: { Authorization: 'Bearer ' + member.token }, body: JSON.stringify(body),
  });
  const hourMs = Date.now();
  const buckets = ['orca', 't3code', 'acp'].map((source) => ({
    hourMs, source, model: 'Gemini 4 Neon', inputTokens: 1_000_000, steps: 1,
  }));
  assert.equal((await sync({ deviceId: 'first', buckets })).status, 200);
  for (const source of ['orca', 't3code', 'acp']) {
    const board = await (await call('/api/board?period=7d&source=' + source)).json();
    assert.equal(board.source, source);
    assert.equal(board.members[0].steps, 1);
    assert.equal(board.members[0].sources[source + 'Pct'], 100);
    assert.equal(board.members[0].sources.desktopUsd, 0);
  }
  const detail = await (await call('/api/board/member/' + member.member.id + '?period=7d')).json();
  assert.equal(detail.sources.orcaPct, 33.3);
  assert.equal(detail.sources.t3codePct, 33.3);

  assert.equal(detail.sources.acpPct, 33.3);
  const csv = await (await call('/api/board/export.csv?period=7d&source=acp')).text();
  const [header, row] = csv.trim().split(/\r?\n/).map((line) => line.split(','));
  assert.equal(row[header.indexOf('ACP USD')], '3.0000');
  assert.equal(row[header.indexOf('Orca USD')], '0.0000');
  assert.equal(row[header.indexOf('T3 Code USD')], '0.0000');

  // Simulate a client that has not yet received the newly configured binding (via admin PATCH, which also resets odometers).
  const expectedEmail = 'fixture@family.example';
  const patchRes = await call('/api/admin/members/' + member.member.id, {
    method: 'PATCH',
    headers: { 'X-Admin-Key': key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: expectedEmail }),
  });
  assert.equal(patchRes.status, 200);
  const patched = await patchRes.json();
  const expectedRow = await db.get('SELECT expected_email_hash FROM members WHERE id = ?', [member.member.id]);
  const expected = expectedRow.expected_email_hash;
  assert.ok(patched.accountBound && expected);
  assert.equal((await db.get('SELECT COUNT(*) AS n FROM device_odometers WHERE member_id = ?', [member.member.id])).n, 0);

  const stale = await sync({ deviceId: 'second', buckets, account: { emailHash: expected, status: 'unbound' },
    odometer: { dbFiles: 2, allTimeSteps: 2, allTimeTokens: 2_000_000 }, usageThroughAt: hourMs });
  assert.equal(stale.status, 200);
  for (const table of ['usage_buckets', 'device_odometers', 'device_sync_coverage']) {
    const saved = await db.get('SELECT COUNT(*) AS n FROM ' + table + ' WHERE device_id = ?', ['second']);
    assert.equal(saved.n, 0);
  }

  // Once the client verifies its bound account, hosted buckets, odometer, and coverage are accepted cleanly.
  const verified = await sync({
    deviceId: 'third',
    buckets,
    account: { emailHash: expected, status: 'verified' },
    odometer: { dbFiles: 3, allTimeSteps: 3, allTimeTokens: 3_000_000 },
    usageThroughAt: hourMs,
    syncedAt: hourMs,
    lookbackDays: 31,
  });
  assert.equal(verified.status, 200);
  assert.equal((await db.get('SELECT COUNT(*) AS n FROM usage_buckets WHERE device_id = ?', ['third'])).n, 3);
  assert.equal((await db.get('SELECT COUNT(*) AS n FROM device_odometers WHERE device_id = ?', ['third'])).n, 1);
  assert.equal((await db.get('SELECT COUNT(*) AS n FROM device_sync_coverage WHERE device_id = ?', ['third'])).n, 1);
});

test('device recovery scopes first-contact blocks and waits for a successful matching sync', async (t) => {
  const db = createSqliteAdapter();
  t.after(() => db.close());
  let now = Date.now();
  const app = createApp({ db, adminKey: 'manager', nowFn: () => ++now });
  const admin = { 'X-Admin-Key': 'manager' };
  const req = (path, headers, body, method = body ? 'POST' : 'GET') => app(new Request('https://board.test' + path, {
    method, headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }));
  const member = async name => (await req('/api/admin/members', admin, { name })).json();
  const a = await member('Member');
  const b = await member('Second');
  const own = { Authorization: 'Bearer ' + a.token };
  const sync = (deviceId, version, extra = {}) => req('/api/sync', own, { deviceId, client: { version }, incompleteSync: false, buckets: [], ...extra });
  const setMinimum = v => req('/api/admin/settings', admin, { minClientVersion: v }, 'PATCH');
  const detail = async headers => (await req('/api/board/member/' + a.member.id, headers)).json();
  const reports = async () => (await detail(own)).versionReports;
  await sync('firstXabcd', '1.0.0');
  await setMinimum('2.0.0');
  assert.equal((await reports())[0].status, 'update');
  // A partial high-version upload cannot clear a policy-only warning.
  await sync('firstXabcd', '2.0.0', { incompleteSync: true });
  assert.equal((await reports())[0].status, 'update');
  for (const [id, version] of [['firstXabcd', '1.0.0'], ['otherYabcd', undefined]]) {
    const res = await sync(id, version);
    assert.equal(res.status, 426);
    assert.equal((await res.json()).updateRequired, true);
  }
  let blocked = await reports();
  assert.deepEqual(blocked.map(d => [d.suffix, d.status, d.version]), [['Xabcd', 'blocked', '1.0.0'], ['Yabcd', 'blocked', '']]);
  await sync('firstXabcd', '1.0.0');
  const previousBlock = blocked;
  blocked = await reports();
  assert.ok(blocked[0].blockedAt > previousBlock[0].blockedAt);
  for (const headers of [{}, { Authorization: 'Bearer ' + b.token }]) {
    assert.equal((await detail(headers)).versionReports, undefined);
  }
  await req('/api/admin/settings', admin, { boardViewKey: 'view' }, 'PATCH');
  assert.equal((await detail({ 'x-view-key': 'view' })).versionReports, undefined);
  const overview = await (await req('/api/admin/overview', admin)).json();
  assert.deepEqual(overview.members.find(m => m.id === a.member.id).versionReports, blocked);
  // An unacknowledged bucket and a non-final batch both leave the block pending.
  await sync('firstXabcd', '2.0.0', { buckets: [null] });
  await sync('firstXabcd', '2.0.0', { incompleteSync: true });
  assert.deepEqual(await reports(), blocked);
  const run = db.run;
  db.run = (sql, params) => {
    if (sql.includes('success_version=excluded.success_version')) throw new Error('fixture final write failure');
    return run(sql, params);
  };
  assert.equal((await sync('firstXabcd', '2.0.0')).status, 500);
  db.run = run;
  assert.deepEqual(await reports(), blocked);
  await setMinimum('1.0.0');
  assert.equal((await reports())[0].status, 'ok');
  await setMinimum('2.0.0');
  await sync('firstXabcd', '2.1.0');
  const recovered = await reports();
  assert.equal(recovered[0].status, 'recovered');
  assert.equal(recovered[0].version, '2.1.0');
  assert.ok(recovered[0].recoveredAt > recovered[0].blockedAt);
  assert.deepEqual(recovered[1], blocked[1]);
  // An older success cannot be reused after raising the floor a second time.
  await setMinimum('3.0.0');
  await sync('firstXabcd', '3.0.0', { incompleteSync: true });
  assert.equal((await reports())[0].status, 'update');
  await setMinimum('2.0.0');
  await sync('firstXabcd', '1.0.0');
  assert.equal((await reports())[0].status, 'blocked');

  // Actual v0.6.54 wire shape: a full non-final batch has no snapshot metadata.
  const hour = Math.floor(now / 3600000) * 3600000;
  const batch = Array.from({ length: 1000 }, (_, i) => ({
    hourMs: hour - Math.floor(i / 2) * 3600000, source: i % 2 ? 'cli' : 'desktop',
    model: 'Gemini 4 Neon', steps: 1, inputTokens: 100,
  }));
  const intermediate = await sync('firstXabcd', '2.1.0', { incompleteSync: undefined, buckets: batch });
  assert.equal((await intermediate.json()).acceptedBuckets, 1000);
  assert.equal((await reports())[0].status, 'blocked');
  // The old client still attaches snapshot metadata after 999/1000 accepted, but withholds coverage.
  const partial = await sync('firstXabcd', '2.1.0', { incompleteSync: undefined, buckets: [null, ...batch.slice(1)] });
  assert.equal((await partial.json()).acceptedBuckets, 999);
  await sync('firstXabcd', '2.1.0', { incompleteSync: undefined, buckets: [batch[0]], odometer: null });
  assert.equal((await reports())[0].status, 'blocked');
  const rollback = await sync('firstXabcd', '2.1.0', { incompleteSync: undefined,
    buckets: [{ ...batch[0], inputTokens: 50 }, ...batch.slice(1)] });
  assert.equal((await rollback.json()).integrityBlocked, 1);
  await sync('firstXabcd', '2.1.0', { incompleteSync: undefined, buckets: [batch[0]], odometer: null });
  assert.equal((await reports())[0].status, 'blocked');
  const finalTime = now;
  await sync('firstXabcd', '2.1.0', { incompleteSync: undefined, buckets: batch, syncedAt: finalTime,
    usageThroughAt: finalTime, lookbackDays: 31, odometer: { dbFiles: 1, allTimeTokens: 100000, allTimeSteps: 1000 } });
  assert.equal((await reports())[0].status, 'recovered');

  // Pause a successful response at its final write and interleave another 426.
  await sync('firstXabcd', '1.0.0');
  const arrived = Promise.withResolvers();
  const resume = Promise.withResolvers();
  db.run = async (sql, params) => {
    if (sql.includes('success_version=excluded.success_version')) {
      arrived.resolve();
      await resume.promise;
    }
    return run(sql, params);
  };
  const inflight = sync('firstXabcd', '2.1.0');
  await arrived.promise;
  await sync('firstXabcd', '1.0.0');
  resume.resolve();
  assert.equal((await inflight).status, 200);
  db.run = run;
  assert.equal((await reports())[0].status, 'blocked');

  // Registered devices retain their slots; rejected-only identities are bounded.
  for (let i = 0; i < 12; i++) {
    assert.equal((await sync('blocked-only-' + i, '1.0.0')).status, 426);
  }
  assert.equal((await reports()).length, 9); // one registered and eight first-contact blocks
  assert.equal((await db.get("SELECT COUNT(DISTINCT device_id) AS n FROM integrity_events WHERE kind='version.blocked'")).n, 9);
});

test('simultaneous first block and delayed older block preserve the newer device observation', async t => {
  const db = createSqliteAdapter();
  t.after(() => db.close());
  let now = Date.now();
  const app = createApp({ db, adminKey: 'fixture', nowFn: () => now });
  const request = (path, body, headers, method = 'POST') => app(new Request('https://board.test' + path, {
    method, body: JSON.stringify(body), headers: { ...headers, 'Content-Type': 'application/json' },
  }));
  const admin = { 'X-Admin-Key': 'fixture' };
  const { token } = await (await request('/api/admin/members', { name: 'Fixture' }, admin)).json();
  await request('/api/admin/settings', { minClientVersion: '2.0.0' }, admin, 'PATCH');
  const sync = version => request('/api/sync', { deviceId: 'race-fixture', client: { version }, incompleteSync: false, buckets: [] },
    { Authorization: 'Bearer ' + token });
  const run = db.run;
  function pause(statement) {
    const reached = Promise.withResolvers(), release = Promise.withResolvers();
    db.run = async (sql, params) => {
      if (sql.includes(statement)) { reached.resolve(); await release.promise; }
      return run(sql, params);
    };
    return { reached: reached.promise, release: release.resolve };
  }
  const success = pause('success_version=excluded.success_version');
  const first = sync('2.0.0');
  await success.reached;
  assert.equal((await sync('1.0.0')).status, 426);
  success.release();
  await first;
  assert.equal((await db.get('SELECT success_at FROM device_version_state')).success_at, null);
  db.run = run;
  now++;
  await sync('2.0.0');
  const block = pause('block_revision=block_revision+1');
  now++;
  const older = sync('1.0.0');
  await block.reached;
  now++;
  await sync('2.0.0');
  block.release();
  assert.equal((await older).status, 426);
  assert.equal((await db.get('SELECT success_at FROM device_version_state')).success_at, now);
});

test('device_version_state migration preserves newer recovered devices and UI summary avoids zero-update label', async (t) => {
  const db = createSqliteAdapter(':memory:');
  t.after(() => db.close());
  await ensureSchema(db);
  // Drop device_version_state to simulate a pre-0015 existing database with historical blocks.
  await db.run('DROP TABLE device_version_state');
  const t1 = Date.UTC(2026, 10, 1, 10, 0, 0);
  const t2 = Date.UTC(2026, 10, 10, 10, 0, 0);
  await db.run(
    "INSERT INTO member_devices (member_id, device_id, client_kind, client_version, last_seen_at, first_seen_at) VALUES ('m1', 'dev-upgraded-aaaa', 'cli', '0.6.54', ?, ?), ('m1', 'dev-stillblk-bbbb', 'cli', '0.6.50', ?, ?)",
    [t2, t1, t1, t1],
  );
  await db.run(
    "INSERT INTO integrity_events (id, member_id, member_name, device_id, kind, severity, summary, detected_at) VALUES ('ev1', 'm1', 'Alice', 'dev-upgraded-aaaa', 'version.blocked', 'warn', 'old block', ?), ('ev2', 'm1', 'Alice', 'dev-stillblk-bbbb', 'version.blocked', 'warn', 'new block', ?)",
    [t1, t2],
  );

  await ensureSchema(db);
  const map = await deviceVersionReports(db, '0.6.54', 'm1');
  const rows = map.get('m1') || [];
  const upgraded = rows.find((r) => r.suffix === 'aaaa');
  const stillBlocked = rows.find((r) => r.suffix === 'bbbb');
  assert.equal(upgraded?.status, 'recovered');
  assert.equal(upgraded?.version, '0.6.54');
  assert.equal(upgraded?.recoveredAt, t2);
  assert.equal(stillBlocked?.status, 'blocked');
  assert.equal(stillBlocked?.version, '');

  const runRender = (lang, reports, collapsible = true) => {
    const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    return vm.runInNewContext(`(${renderVersionReports.toString()})(reports, collapsible)`, { lang, esc, safeVersion, reports, collapsible });
  };
  const recoveredZh = runRender('zh', [{ suffix: 'aaaa', version: '0.6.54', minVersion: '0.6.54', status: 'recovered', blockedAt: t1, observedAt: null }], true);
  assert.match(recoveredZh, /已恢复同步 \(1\)/);
  assert.doesNotMatch(recoveredZh, /0 台设备需要更新|1970/);

  const singleEn = runRender('en', [{ suffix: 'bbbb', version: '0.6.50', minVersion: '0.6.54', status: 'blocked', blockedAt: t2, observedAt: t2 }], true);
  assert.match(singleEn, /1 device needs updating/);
  assert.match(singleEn, /class="btn btn-sm" data-recovery-copy="agy-family update"/);
  assert.match(singleEn, /ver-rec-card is-blocked/);
  assert.match(singleEn, /ver-rec-ver-row/);
  assert.match(singleEn, /ver-rec-actions/);
  assert.doesNotMatch(singleEn, /· #bbbb/);
  // Guard against Cloudflare Wrangler / esbuild keepNames injecting __name(...) into Function.toString() serialized into browser HTML
  assert.doesNotMatch(renderVersionReports.toString(), /\b(?:const|let|var)\s+\w+\s*=\s*(?:async\s*)?(?:\([^)]*\)|\w+)\s*=>|\bfunction\s+\w+\s*\((?!reports\b)/);
});

test('mobile settings modal enforces min-height: 0 scroll containers and background scroll lock', () => {
  const html = renderDashboardHtml();
  assert.match(html, /\.settings-main\s*\{[^}]*min-height:\s*0;/s);
  assert.match(html, /\.settings-body\s*\{[^}]*min-height:\s*0;[^}]*overscroll-behavior:\s*contain;/s);
  assert.match(html, /body\.modal-open\s*\{[^}]*overflow:\s*hidden\s*!important;/s);
  assert.match(html, /function syncModalScrollLock\(\)/);
});

test('subscription quota exact 100% boundary is warn (at limit) rather than over, and UI renders dual Gemini/Claude pool bars', async (t) => {
  const db = createSqliteAdapter(':memory:');
  t.after(() => db.close());
  let clock = Date.UTC(2026, 11, 5, 12, 0, 0);
  const weeklyResetAt = clock + 5 * 24 * 3_600_000;
  const curHour = Math.floor(clock / 3_600_000) * 3_600_000;
  const app = createApp({
    db,
    adminKey: 'adm-test-secret',
    publicBaseUrl: 'https://dual.example.com',
    nowFn: () => clock,
  });
  const req = (path, { method = 'GET', headers = {}, body } = {}) =>
    app(
      new Request(`https://dual.example.com${path}`, {
        method,
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );
  const adminHeaders = { 'X-Admin-Key': 'adm-test-secret' };

  const mgr = await (
    await req('/api/admin/members', {
      method: 'POST',
      headers: adminHeaders,
      body: { name: 'Master', role: 'manager', quotaPct: 50 },
    })
  ).json();
  await req('/api/admin/members', {
    method: 'POST',
    headers: adminHeaders,
    body: { name: 'Teammate', role: 'member', quotaPct: 50 },
  });

  // 1. Exact 50% consumed on Claude vs 50% limit (100% used -> warn), 3.6% on Gemini (7.2% used -> ok)
  const syncRes = await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${mgr.token}` },
    body: {
      usageThroughAt: clock,
      syncedAt: clock,
      lookbackDays: 31,
      odometer: { dbFiles: 1, allTimeSteps: 20, allTimeTokens: 10_000_000 },
      deviceId: 'dev_master',
      buckets: [
        { hourMs: curHour, source: 'desktop', model: 'Gemini 4 Neon', inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, steps: 5 },
        { hourMs: curHour, source: 'desktop', model: 'Claude Opus 5.5', inputTokens: 5_000_000, outputTokens: 0, cacheReadTokens: 0, steps: 15 },
      ],
      subscriptionQuota: {
        planTier: 'Google AI Ultra',
        observedAt: clock,
        buckets: {
          'gemini-weekly': { remainingFraction: 0.964, resetTime: new Date(weeklyResetAt).toISOString() },
          '3p-weekly': { remainingFraction: 0.5, resetTime: new Date(weeklyResetAt).toISOString() },
        },
      },
    },
  });
  assert.equal(syncRes.status, 200);

  const boardExact = await (await req('/api/board?period=7d')).json();
  const rowExact = boardExact.members.find((m) => m.id === mgr.member.id);
  assert.equal(boardExact.summary.overQuotaCount, 0);
  assert.equal(boardExact.summary.warnQuotaCount, 1);
  assert.equal(rowExact.subscriptionUsage.gemini.memberPoolPct, 3.6);
  assert.equal(rowExact.subscriptionUsage.gemini.status, 'ok');
  assert.equal(rowExact.subscriptionUsage.thirdParty.memberPoolPct, 50);
  assert.equal(rowExact.subscriptionUsage.thirdParty.quotaUsedPct, 100);
  assert.equal(rowExact.subscriptionUsage.thirdParty.status, 'warn');
  assert.equal(rowExact.quotaStatus, 'warn');

  // 2. Strictly > 100% (51% / 50% = 102%) triggers 'over'
  clock += 60_000;
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${mgr.token}` },
    body: {
      usageThroughAt: clock,
      syncedAt: clock,
      lookbackDays: 31,
      odometer: { dbFiles: 1, allTimeSteps: 21, allTimeTokens: 10_500_000 },
      deviceId: 'dev_master',
      buckets: [
        { hourMs: curHour, source: 'desktop', model: 'Claude Opus 5.5', inputTokens: 5_500_000, outputTokens: 0, cacheReadTokens: 0, steps: 16 },
      ],
      subscriptionQuota: {
        planTier: 'Google AI Ultra',
        observedAt: clock,
        buckets: {
          'gemini-weekly': { remainingFraction: 0.964, resetTime: new Date(weeklyResetAt).toISOString() },
          '3p-weekly': { remainingFraction: 0.49, resetTime: new Date(weeklyResetAt).toISOString() },
        },
      },
    },
  });

  const boardOver = await (await req('/api/board?period=7d')).json();
  const rowOver = boardOver.members.find((m) => m.id === mgr.member.id);
  assert.equal(boardOver.summary.overQuotaCount, 1);
  assert.equal(rowOver.subscriptionUsage.thirdParty.status, 'over');
  assert.equal(rowOver.quotaStatus, 'over');

  // 3. Dashboard HTML includes dual-pool styles & rendering markers
  const html = renderDashboardHtml();
  assert.match(html, /\.meter-pools\s*\{/);
  assert.match(html, /\.meter-pool-row\s*\{/);
  assert.match(html, /\.meter-val-tag\s*\{/);
  assert.match(html, /renderSubPoolBar\('Gemini'/);
  assert.match(html, /renderSubPoolBar\('Claude'/);
  assert.match(html, /人已满额/);
  assert.match(html, /正常/);
  assert.match(html, /组内占比/);
});

test('0% quota share supports web-only family members without consuming remainder, stalling coverage, or triggering offline noise', async (t) => {
  // 1. resolveFamilyQuotas: explicit 0% pins at 0%, excluded from auto remainder split and >100% normalization
  const q1 = resolveFamilyQuotas([
    { id: 'mgr', quota_pct: 50, active: 1 },
    { id: 'peer', quota_pct: null, active: 1 },
    { id: 'w1', quota_pct: 0, active: 1 },
    { id: 'w2', quota_pct: 0, active: 1 },
    { id: 'w3', quota_pct: 0, active: 1 },
  ]);
  assert.deepEqual(q1.get('mgr'), { quotaPct: 50, isAutoQuota: false });
  assert.deepEqual(q1.get('peer'), { quotaPct: 50, isAutoQuota: true });
  assert.deepEqual(q1.get('w1'), { quotaPct: 0, isAutoQuota: false });
  assert.deepEqual(q1.get('w2'), { quotaPct: 0, isAutoQuota: false });
  assert.deepEqual(q1.get('w3'), { quotaPct: 0, isAutoQuota: false });

  const q2 = resolveFamilyQuotas([
    { id: 'a1', quota_pct: null, active: 1 },
    { id: 'a2', quota_pct: null, active: 1 },
    { id: 'w1', quota_pct: 0, active: 1 },
    { id: 'w2', quota_pct: 0, active: 1 },
    { id: 'w3', quota_pct: 0, active: 1 },
  ]);
  assert.deepEqual(q2.get('a1'), { quotaPct: 50, isAutoQuota: true });
  assert.deepEqual(q2.get('a2'), { quotaPct: 50, isAutoQuota: true });
  assert.deepEqual(q2.get('w1'), { quotaPct: 0, isAutoQuota: false });

  const qOver = resolveFamilyQuotas([
    { id: 'a', quota_pct: 80, active: 1 },
    { id: 'b', quota_pct: 60, active: 1 },
    { id: 'w1', quota_pct: 0, active: 1 },
    { id: 'c', quota_pct: null, active: 1 },
  ]);
  assert.deepEqual(qOver.get('w1'), { quotaPct: 0, isAutoQuota: false });
  assert.ok(qOver.get('a').quotaPct > 0 && qOver.get('c').quotaPct > 0);

  // 2. evaluateQuotaProgress handles explicit 0 without falsy fallback to 100 or Infinity,
  //    and pool mode aligns exact 100% boundary to warn (strictly > 100% -> over)
  const poolZeroIdle = evaluateQuotaProgress({ usedUsd: 0, totalUsd: 10, quotaPct: 0, memberCount: 3, poolTotalCredits: 1000 });
  assert.equal(poolZeroIdle.quotaStatus, 'ok');
  assert.equal(poolZeroIdle.quotaUsedPct, 0);
  const poolZeroUsed = evaluateQuotaProgress({ usedUsd: 1, totalUsd: 10, quotaPct: 0, memberCount: 3, poolTotalCredits: 1000, creditsPerUsd: 100 });
  assert.equal(poolZeroUsed.quotaStatus, 'over');
  assert.ok(Number.isFinite(poolZeroUsed.quotaUsedPct) && poolZeroUsed.quotaUsedPct > 100);
  const poolExact100 = evaluateQuotaProgress({ usedUsd: 5, totalUsd: 10, quotaPct: 50, memberCount: 2, poolTotalCredits: 1000, creditsPerUsd: 100 });
  assert.equal(poolExact100.quotaUsedPct, 100);
  assert.equal(poolExact100.quotaStatus, 'warn');
  const poolOver100 = evaluateQuotaProgress({ usedUsd: 5.1, totalUsd: 10, quotaPct: 50, memberCount: 2, poolTotalCredits: 1000, creditsPerUsd: 100 });
  assert.equal(poolOver100.quotaStatus, 'over');

  const relZeroIdle = evaluateQuotaProgress({ usedUsd: 0, totalUsd: 10, quotaPct: 0, memberCount: 3 });
  assert.equal(relZeroIdle.quotaStatus, 'ok');
  assert.equal(relZeroIdle.quotaUsedPct, 0);
  const relZeroUsed = evaluateQuotaProgress({ usedUsd: 2, totalUsd: 10, quotaPct: 0, memberCount: 3 });
  assert.equal(relZeroUsed.quotaStatus, 'over');
  assert.ok(Number.isFinite(relZeroUsed.quotaUsedPct) && relZeroUsed.quotaUsedPct > 100);

  // 3. End-to-end API flow: create & patch 0%, admin overview, offline check skip, subscription coverage, and misuse over-quota
  const db = createSqliteAdapter(':memory:');
  t.after(() => db.close());
  const hour = 3_600_000;
  let now = Date.UTC(2026, 10, 10, 12, 0, 0);
  const webhooks = [];
  const app = createApp({
    db,
    adminKey: 'zero-key',
    nowFn: () => now,
    fetchFn: async (_url, opts) => {
      webhooks.push(JSON.parse(opts.body));
      return Response.json({ code: 0 });
    },
  });
  const req = (path, { method = 'GET', headers = {}, body } = {}) =>
    app(
      new Request(`https://zero.example.com${path}`, {
        method,
        headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      }),
    );
  const adminHeaders = { 'X-Admin-Key': 'zero-key' };

  const mgr = await (await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'Mgr', role: 'manager', quotaPct: 50 } })).json();
  const peer = await (await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'Peer' } })).json();
  const web1 = await (await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'gemini-web1', quotaPct: 0 } })).json();
  const web2 = await (await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'gemini-web2', quotaPct: 50 } })).json();
  assert.equal(web1.member.quotaPct, 0);

  await req(`/api/admin/members/${web2.member.id}`, {
    method: 'PATCH',
    headers: adminHeaders,
    body: { quotaPct: 0 },
  });

  await req('/api/admin/settings', {
    method: 'PATCH',
    headers: adminHeaders,
    body: { offlineAlertHours: 24, webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/test', webhookType: 'feishu' },
  });

  const adminOverview = await (await req('/api/admin/overview', { headers: adminHeaders })).json();
  const w1Admin = adminOverview.members.find((m) => m.id === web1.member.id);
  const w2Admin = adminOverview.members.find((m) => m.id === web2.member.id);
  const peerAdmin = adminOverview.members.find((m) => m.id === peer.member.id);
  assert.equal(w1Admin.quota_pct, 0);
  assert.equal(w1Admin.effective_quota_pct, 0);
  assert.equal(w1Admin.is_auto_quota, false);
  assert.equal(w2Admin.quota_pct, 0);
  assert.equal(w2Admin.effective_quota_pct, 0);
  assert.equal(w2Admin.is_auto_quota, false);
  assert.equal(peerAdmin.effective_quota_pct, 50);

  // Sync baseline + drop for Mgr and Peer after 48h so Peer would be online when synced,
  // while never-synced 0% web1/web2 are skipped by checkOfflineMembersAndAlert.
  const resetIso = new Date(now + 5 * 24 * hour).toISOString();
  const scanAt = (ts, steps, tokens) => ({
    syncedAt: ts,
    usageThroughAt: ts,
    lookbackDays: 31,
    odometer: { dbFiles: 1, allTimeSteps: steps, allTimeTokens: tokens },
  });
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${mgr.token}` },
    body: {
      deviceId: 'dev_mgr',
      ...scanAt(now, 0, 0),
      subscriptionQuota: { observedAt: now, buckets: { 'gemini-weekly': { remainingFraction: 1, resetTime: resetIso } } },
      buckets: [],
    },
  });
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${peer.token}` },
    body: { deviceId: 'dev_peer', ...scanAt(now, 0, 0), buckets: [] },
  });

  now += 48 * hour;
  // Make peer older offline check? Simulate peer synced at t=0 -> 48h elapsed triggers offline,
  // whereas web1/web2 (0% quota, never synced) must be skipped from offlineMembers!
  const offlineRes = await checkOfflineMembersAndAlert(db, { now, fetchFn: async () => Response.json({ code: 0 }) });
  assert.equal(offlineRes.offlineMembers.some((m) => m.id === mgr.member.id), true);
  assert.equal(offlineRes.offlineMembers.some((m) => m.id === peer.member.id), true);
  assert.equal(offlineRes.offlineMembers.some((m) => m.id === web1.member.id), false);
  assert.equal(offlineRes.offlineMembers.some((m) => m.id === web2.member.id), false);

  // Now Mgr + Peer sync a Gemini weekly drop (100% -> 80%); web1/web2 have 0% & no devices, so window becomes ready (2/2)!
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${mgr.token}` },
    body: {
      deviceId: 'dev_mgr',
      ...scanAt(now, 10, 50_000),
      subscriptionQuota: { observedAt: now, buckets: { 'gemini-weekly': { remainingFraction: 0.8, resetTime: resetIso } } },
      buckets: [{ hourMs: now, source: 'cli', model: 'Gemini 4 Neon', inputTokens: 50_000, steps: 10 }],
    },
  });
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${peer.token}` },
    body: {
      deviceId: 'dev_peer',
      ...scanAt(now, 5, 50_000),
      buckets: [{ hourMs: now, source: 'cli', model: 'Gemini 4 Neon', inputTokens: 50_000, steps: 5 }],
    },
  });

  // Also register a historical device on 0%-quota web2 (zero usage in current cycle): must NOT stall family coverage!
  await db.run(
    `INSERT INTO member_devices (member_id, device_id, platform, client_kind, client_version, first_seen_at, last_seen_at)
     VALUES (?, ?, 'macOS', 'cli', '0.6.5', ?, ?)`,
    [web2.member.id, 'dev_web2_old', now - 12 * hour, now - 12 * hour],
  );

  const boardReady = await (await req('/api/board?period=7d')).json();
  const gemWinReady = boardReady.summary.quotaWindows.find((w) => w.pool === 'gemini-weekly');
  assert.equal(gemWinReady.status, 'ready');
  assert.equal(gemWinReady.coveredMembers, 2);
  assert.equal(gemWinReady.memberCount, 2);
  const web1RowReady = boardReady.members.find((m) => m.id === web1.member.id);
  assert.equal(web1RowReady.quotaPct, 0);
  assert.equal(web1RowReady.isAutoQuota, false);
  assert.equal(web1RowReady.quotaUsedPct, 0);
  assert.equal(web1RowReady.quotaStatus, 'ok');

  // If a 0% web-only member unexpectedly runs Antigravity and syncs usage, they immediately flip to 'over'
  // with finite quotaUsedPct > 100 and enter coverage (memberCount: 3).
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${web1.token}` },
    body: {
      deviceId: 'dev_web1',
      ...scanAt(now, 4, 25_000),
      buckets: [{ hourMs: now, source: 'cli', model: 'Gemini 4 Neon', inputTokens: 25_000, steps: 4 }],
    },
  });

  const boardMisuse = await (await req('/api/board?period=7d')).json();
  const gemWinMisuse = boardMisuse.summary.quotaWindows.find((w) => w.pool === 'gemini-weekly');
  assert.equal(gemWinMisuse.coveredMembers, 3);
  assert.equal(gemWinMisuse.memberCount, 3);
  const web1RowOver = boardMisuse.members.find((m) => m.id === web1.member.id);
  assert.equal(web1RowOver.quotaStatus, 'over');
  assert.ok(Number.isFinite(web1RowOver.quotaUsedPct) && web1RowOver.quotaUsedPct > 100);
  assert.ok(webhooks.some((w) => JSON.stringify(w).includes('未分配 Antigravity 份额（0%）')));

  // 4. Dashboard HTML allows min="0" and documents 0% web-only support
  const html = renderDashboardHtml();
  assert.match(html, /min="0"/);
  assert.match(html, /仅网页端/);
  assert.match(html, /未接入同步端/);
});

test('minimum client version gate: latest auto-follow mode, version selector options, and searchable combobox UI', async () => {
  const { normalizeMinClientVersionSetting, resolveEffectiveMinClientVersion, SERVER_VERSION } = await import(
    '../packages/server-core/src/http-utils.mjs'
  );
  assert.equal(normalizeMinClientVersionSetting(''), '');
  assert.equal(normalizeMinClientVersionSetting('  LATEST  '), 'latest');
  assert.equal(normalizeMinClientVersionSetting('v0.6.55'), '0.6.55');
  assert.equal(normalizeMinClientVersionSetting('not-a-semver'), null);
  assert.equal(resolveEffectiveMinClientVersion('latest', '0.9.1'), '0.9.1');
  assert.equal(resolveEffectiveMinClientVersion('v0.6.48', '0.9.1'), '0.6.48');
  assert.equal(resolveEffectiveMinClientVersion('', '0.9.1'), '');

  const db = createSqliteAdapter(':memory:');
  let now = Date.UTC(2026, 11, 10, 12, 0, 0);
  const app = createApp({
    db,
    adminKey: 'ver_gate_admin_key',
    publicBaseUrl: 'https://pool.example.com',
    nowFn: () => now,
  });
  const req = (path, { method = 'GET', headers = {}, body } = {}) =>
    app(
      new Request(`https://pool.example.com${path}`, {
        method,
        headers: {
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...headers,
        },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );
  const adminHeaders = { 'X-Admin-Key': 'ver_gate_admin_key' };

  const alice = await (await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'Alice', role: 'manager', usageSince: null } })).json();
  const bob = await (await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'Bob', usageSince: null } })).json();

  // Seed two live devices on distinct versions before enabling latest gate
  const seedOld = await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${bob.token}` },
    body: { deviceId: 'bob_laptop', client: { kind: 'cli', version: '0.6.52' }, buckets: [] },
  });
  assert.equal(seedOld.status, 200);
  const seedCur = await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${alice.token}` },
    body: { deviceId: 'alice_mac', client: { kind: 'cli', version: SERVER_VERSION }, buckets: [] },
  });
  assert.equal(seedCur.status, 200);

  // Set minClientVersion = " LATEST " -> normalized to "latest" and effectiveMinClientVersion resolves to SERVER_VERSION
  const patchLatest = await req('/api/admin/settings', {
    method: 'PATCH',
    headers: adminHeaders,
    body: { minClientVersion: ' LATEST ' },
  });
  assert.equal(patchLatest.status, 200);
  const patchLatestJson = await patchLatest.json();
  assert.equal(patchLatestJson.settings.minClientVersion, 'latest');
  assert.equal(patchLatestJson.effectiveMinClientVersion, SERVER_VERSION);

  // Outdated client is blocked with 426 and receives concrete resolved SERVER_VERSION (not literal "latest")
  now += 60_000;
  const blockedRes = await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${bob.token}` },
    body: { deviceId: 'bob_laptop', client: { kind: 'cli', version: '0.6.52' }, buckets: [] },
  });
  assert.equal(blockedRes.status, 426);
  const blockedJson = await blockedRes.json();
  assert.equal(blockedJson.code, 'CLIENT_VERSION_TOO_OLD');
  assert.equal(blockedJson.minClientVersion, SERVER_VERSION);

  // Latest client succeeds cleanly and receives concrete resolved minClientVersion
  const okLatestSync = await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${alice.token}` },
    body: { deviceId: 'alice_mac', client: { kind: 'cli', version: SERVER_VERSION }, buckets: [] },
  });
  assert.equal(okLatestSync.status, 200);
  const okLatestJson = await okLatestSync.json();
  assert.equal(okLatestJson.minClientVersion, SERVER_VERSION);

  // Member status probe also receives resolved concrete semver
  const statusRes = await req('/api/member/status', {
    headers: { Authorization: `Bearer ${bob.token}` },
  });
  assert.equal(statusRes.status, 200);
  assert.equal((await statusRes.json()).minClientVersion, SERVER_VERSION);

  // Admin overview exposes effectiveMinClientVersion, sorted clientVersionOptions with live device counts, and resolved versionReports
  const ovRes = await req('/api/admin/overview', { headers: adminHeaders });
  assert.equal(ovRes.status, 200);
  const ov = await ovRes.json();
  assert.equal(ov.settings.minClientVersion, 'latest');
  assert.equal(ov.effectiveMinClientVersion, SERVER_VERSION);
  assert.ok(Array.isArray(ov.clientVersionOptions) && ov.clientVersionOptions.length >= 2);
  assert.equal(ov.clientVersionOptions[0].version, SERVER_VERSION);
  assert.equal(ov.clientVersionOptions[0].isServerLatest, true);
  assert.equal(ov.clientVersionOptions[0].deviceCount, 1);
  const opt052 = ov.clientVersionOptions.find((o) => o.version === '0.6.52');
  assert.ok(opt052, 'Live device version 0.6.52 should appear in clientVersionOptions');
  assert.equal(opt052.deviceCount, 1);

  const bobOverview = ov.members.find((m) => m.id === bob.member.id);
  assert.ok(bobOverview.versionReports.some((r) => r.status === 'blocked' && r.minVersion === SERVER_VERSION));

  // Authenticated board payload resolves rules.minClientVersion and counts outdated devices
  const boardRes = await req('/api/board?period=today', { headers: adminHeaders });
  assert.equal(boardRes.status, 200);
  const board = await boardRes.json();
  assert.equal(board.rules.minClientVersion, SERVER_VERSION);
  assert.equal(board.rules.minClientVersionMode, 'latest');
  const bobBoardRow = board.members.find((m) => m.id === bob.member.id);
  assert.equal(bobBoardRow.updateDeviceCount, 1);
  assert.equal(bobBoardRow.integrityFlags7d, 1);

  // Member detail shows active version.blocked event while below gate
  const bobDetailBlocked = await (await req(`/api/board/member/${bob.member.id}`, { headers: adminHeaders })).json();
  assert.ok(bobDetailBlocked.recentIntegrityEvents.some((e) => e.kind === 'version.blocked'));

  // Lowering minClientVersion to 0.6.52 immediately clears stale version.blocked from board risk count and member detail,
  // while keeping historical audit record intact in /api/admin/overview
  await req('/api/admin/settings', { method: 'PATCH', headers: adminHeaders, body: { minClientVersion: '0.6.52' } });
  const boardAfterLower = await (await req('/api/board?period=today', { headers: adminHeaders })).json();
  assert.equal(boardAfterLower.members.find((m) => m.id === bob.member.id).integrityFlags7d, 0);
  const bobDetailLowered = await (await req(`/api/board/member/${bob.member.id}`, { headers: adminHeaders })).json();
  assert.equal(bobDetailLowered.recentIntegrityEvents.some((e) => e.kind === 'version.blocked'), false);
  const ovAfterLower = await (await req('/api/admin/overview', { headers: adminHeaders })).json();
  assert.ok(ovAfterLower.integrityEvents.some((e) => e.kind === 'version.blocked' && e.member_id === bob.member.id));

  // Restore latest for direct deviceVersionReports check
  await req('/api/admin/settings', { method: 'PATCH', headers: adminHeaders, body: { minClientVersion: 'latest' } });

  // Direct deviceVersionReports call also resolves 'latest' safely
  const directReports = await deviceVersionReports(db, 'latest', bob.member.id);
  assert.equal(directReports.get(bob.member.id)[0].minVersion, SERVER_VERSION);
  assert.equal(directReports.get(bob.member.id)[0].status, 'blocked');

  // Dashboard HTML includes searchable version combobox + switch & grouped rules panel markup + valid inline JavaScript
  const html = renderDashboardHtml({ boardTitle: 'Version Selector Test' });
  assert.ok(html.includes('id="minClientVerCombo"'));
  assert.ok(html.includes('id="minClientVerMenu"'));
  assert.ok(html.includes('id="toggleMinClientVerBtn"'));
  assert.ok(html.includes('id="clearMinClientVerBtn"'));
  assert.ok(html.includes('id="minClientVerHint"'));
  assert.ok(html.includes('openMinClientVerMenu'));
  assert.ok(html.includes('buildMinClientVerOptions'));
  assert.ok(html.includes('role="switch" id="setMaskEmail"'));
  assert.ok(html.includes('role="switch" id="setMaskIp"'));
  assert.ok(html.includes('id="overQuotaActionGrid"'));
  assert.ok(html.includes('role="switch" id="setAutoLockRequireFullSync"'));
  assert.ok(html.includes('id="accessModeSeg"'));
  assert.ok(html.includes('class="rules-save-bar"'));
  assert.ok(html.includes('syncRulesControlsUi'));
  assert.ok(html.includes('detail-pool-card'));
  assert.ok(html.includes('detail-hist-box'));
  const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.ok(scriptMatches.length >= 1);
  for (const m of scriptMatches) {
    new vm.Script(m[1]);
  }

  db.close();
});

test('full-sync auto-lock: defer substantial usage, dedupe each pool and reassess when a peer syncs', async (t) => {
  const db = createSqliteAdapter(':memory:');
  t.after(() => db.close());
  const now = Date.UTC(2026, 11, 10, 12);
  const webhooks = [];
  const app = createApp({ db, adminKey: 'test', nowFn: () => now, fetchFn: async (url, init) => {
    webhooks.push(JSON.parse(init.body));
    return Response.json({ ok: true });
  } });
  const req = (path, method = 'GET', body, token) => app(new Request('https://family.test/api/' + path, {
    method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : { 'X-Admin-Key': 'test' }) },
    body: JSON.stringify(body),
  }));
  const setFullSync = (value) => req('admin/settings', 'PATCH', { autoLockRequireFullSync: value });
  const overview = async () => (await req('admin/overview')).json();
  assert.equal((await overview()).settings.autoLockRequireFullSync, false);
  for (const invalid of ['false', 1, null]) assert.equal((await setFullSync(invalid)).status, 400);
  const setup = await req('admin/settings', 'PATCH', {
    overQuotaAction: 'auto-lock', autoLockRequireFullSync: true, webhookUrl: 'https://hooks.example.com/test',
  });
  assert.equal((await setup.json()).settings.autoLockRequireFullSync, true);
  const peer = await (await req('admin/members', 'POST', { name: 'Peer', role: 'manager', quotaPct: 80 })).json();
  const bob = await (await req('admin/members', 'POST', { name: 'Bob', quotaPct: 20 })).json();
  const status = async () => (await req('member/status', 'GET', undefined, bob.token)).json();
  const bucket = (model, inputTokens) => ({ hourMs: now, source: 'cli', model, inputTokens, steps: 100 });
  const sync = async (user, buckets) => {
    const res = await req('sync', 'POST', {
      deviceId: 'dev_' + user.member.name, syncedAt: now, usageThroughAt: now, lookbackDays: 31,
      odometer: { dbFiles: 1, allTimeSteps: buckets.length * 100, allTimeTokens: buckets.reduce((n, b) => n + b.inputTokens, 0) },
      buckets,
    }, user.token);
    assert.equal(res.status, 200);
    return (await res.json()).member;
  };
  const geminiReset = now + 5 * 86_400_000;
  const quota = { observedAt: now, buckets: {
    'gemini-weekly': { remainingFraction: 0.65, resetTime: new Date(geminiReset).toISOString() },
    '3p-weekly': { remainingFraction: 0.6, resetTime: new Date(now + 4 * 86_400_000).toISOString() },
  } };
  const usage = [bucket('Gemini 4 Hydrogen', 20_000_000), bucket('Claude Opus 4.6', 2_000_000)];
  assert.equal((await req('admin/master-quota', 'POST', quota)).status, 200);
  const { lock } = await sync(bob, usage);
  assert.equal(lock.locked, false);
  assert.equal(lock.deferred, true);
  assert.deepEqual(lock.deferredPools, ['gemini', 'thirdParty']);
  assert.deepEqual(lock.pendingMembers, ['Peer']);
  const data = await overview();
  assert.equal(data.settings.autoLockRequireFullSync, true);
  assert.equal(data.members.find((m) => m.id === bob.member.id).lock.deferred, true);
  await sync(bob, usage);
  const held = webhooks.filter((w) => w.event === 'quota.subscription.provisional');
  assert.equal(held.length, 2);
  assert.deepEqual(held.map((w) => [w.alertPool, w.poolUsedPct, w.quotaUsedPct, w.quotaProvisional]), [
    ['gemini', 35, 175, true], ['thirdParty', 40, 200, true],
  ]);
  assert.ok(held.every((w) => w.message.includes('Peer') && !w.message.includes('已自动')));
  assert.ok(!webhooks.some((w) => w.event === 'quota.subscription.over'));

  // Toggling does not require a fresh upload. Once Peer syncs, only Gemini is still over.
  await setFullSync(false);
  assert.equal((await status()).lock.provisional, true);
  await setFullSync(true);
  assert.equal((await status()).lock.deferred, true);
  await sync(peer, [bucket('Claude Opus 4.6', 8_000_000)]);
  const confirmed = await status();
  assert.equal(confirmed.quotaProvisional, false);
  assert.deepEqual(confirmed.lock.lockedPools, ['gemini']);
  assert.equal(confirmed.lock.until, geminiReset);
  assert.equal(confirmed.lock.deferredPools, undefined);
  const over = webhooks.filter((w) => w.event === 'quota.subscription.over');
  assert.equal(over.length, 1);
  assert.equal(over[0].alertPool, 'gemini');
  assert.equal(over[0].quotaProvisional, false);
  assert.match(over[0].message, /暂停该成员的 Gemini/);
});

test('full-sync auto-lock: confirmed and provisional pools stay independent; manual and cost rules still win', async (t) => {
  const db = createSqliteAdapter(':memory:');
  t.after(() => db.close());
  await ensureSchema(db);
  const settings = { overQuotaAction: 'auto-lock', autoLockRequireFullSync: true };
  const gemini = { poolKey: 'gemini', available: true, status: 'over', provisional: true, pendingMembers: ['Peer'],
    memberUsd: 20, memberPoolPct: 60, quotaUsedPct: 300, resetAt: 3000 };
  const thirdParty = { ...gemini, poolKey: 'thirdParty', provisional: false, pendingMembers: [], memberPoolPct: 25, quotaUsedPct: 125, resetAt: 2000 };
  const input = { settings, now: 1000, quotaMode: 'subscription', quotaStatus: 'over', quotaPct: 20, quotaProvisional: true, subscriptionUsage: { gemini } };
  const evaluate = (opts) => evaluateMemberLockState({ ...input, ...opts });
  assert.equal(evaluate({ quotaPct: 0 }).deferred, true);
  for (const overQuotaAction of ['notify', 'manual-lock']) {
    const state = evaluate({ settings: { ...settings, overQuotaAction } });
    assert.equal(state.locked, false);
    assert.equal(state.deferred, undefined);
  }
  assert.equal(evaluate({ member: { lock_mode: 'locked' } }).source, 'manual');
  assert.equal(evaluate({ member: { daily_cap_usd: 5 }, capStatus: 'over' }).source, 'auto-cap');
  assert.equal(evaluate({ quotaMode: 'pool', quotaProvisional: false }).locked, true);
  const subscriptionUsage = { gemini, thirdParty };
  assert.equal(evaluate({ subscriptionUsage, member: { lock_mode: 'unlocked' } }).source, 'exempt');
  assert.equal(evaluate({ subscriptionUsage, member: { role: 'manager' } }).locked, false);
  const lock = evaluate({ subscriptionUsage });
  assert.deepEqual(lock.lockedPools, ['thirdParty']);
  assert.deepEqual(lock.deferredPools, ['gemini']);
  assert.equal(lock.until, thirdParty.resetAt);
  const member = { id: 'bob', name: 'Bob', quotaStatus: 'over', quotaProvisional: true, quotaPct: 20,
    limitingQuotaPool: 'gemini', poolUsedPct: 60, quotaUsedPct: 300, subscriptionUsage, lock };
  await maybeAlertMemberQuotaThresholds({ db, settings, now: 1000, targetMembers: [member],
    todayBoard: { summary: { quotaMode: 'subscription', subscriptionPools: subscriptionUsage } } });
  const alerts = await db.all('SELECT alert_key, summary FROM alert_log ORDER BY alert_key');
  assert.equal(alerts.length, 2);
  assert.match(alerts[0].summary, /Gemini.*暂缓.*Peer/);
  assert.equal(alerts[1].alert_key, 'quota:sub:thirdParty:bob:2000:over');
  assert.match(alerts[1].summary, /Claude.*25%.*暂停该成员的 Claude/);
});

test('provisional auto-lock & board visibility: substantial usage locks even when peers are offline, low usage defers with pending names, and peer sync auto-releases when diluted', async () => {
  const { sha256Hex } = await import('../packages/server-core/src/crypto.mjs');
  const db = createSqliteAdapter(':memory:');
  let now = Date.UTC(2026, 11, 10, 12, 0, 0);
  const webhooks = [];
  const mockFetch = async (url, init) => {
    webhooks.push({ url, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  const app = createApp({ db, adminKey: 'prov-lock-key', publicBaseUrl: 'https://prov.example.com', nowFn: () => now, fetchFn: mockFetch });
  const adminHeaders = { 'X-Admin-Key': 'prov-lock-key' };
  const req = (path, { method = 'GET', headers = {}, body } = {}) =>
    app(
      new Request(`https://prov.example.com${path}`, {
        method,
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );

  await req('/api/admin/settings', {
    method: 'PATCH',
    headers: adminHeaders,
    body: { overQuotaAction: 'auto-lock', webhookType: 'feishu', webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/prov-test' },
  });

  const xy = await (await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'xy', role: 'manager', quotaPct: 50, email: 'xy@gmail.com' } })).json();
  const lkj = await (await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'lkj', role: 'member', quotaPct: 20, email: 'lkj@gmail.com' } })).json();
  const tiny = await (await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'tiny', role: 'member', quotaPct: 30, email: 'tiny@gmail.com' } })).json();
  const web = await (await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'webonly', role: 'member', quotaPct: 0, email: 'web@gmail.com' } })).json();

  const xyHash = await sha256Hex('xy@gmail.com');
  const lkjHash = await sha256Hex('lkj@gmail.com');
  const tinyHash = await sha256Hex('tiny@gmail.com');
  const webHash = await sha256Hex('web@gmail.com');
  const curHour = Math.floor(now / 3_600_000) * 3_600_000;
  const resetGeminiIso = new Date(now + 6 * 86_400_000).toISOString();
  const resetClaudeIso = new Date(now + 12 * 3_600_000).toISOString();

  // 1. lkj burns heavy Gemini ($30, 120 steps) while xy (manager) is offline/unsynced.
  //    Gemini weekly drops 33.5% (33.5% / 20% = 167.5% over), Claude weekly drops 40%.
  //    tiny only sent 1 tiny Claude prompt ($0.20, 2 steps) so tiny must NOT be falsely auto-locked!
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${lkj.token}` },
    body: {
      deviceId: 'dev_lkj',
      account: { emailHash: lkjHash },
      usageThroughAt: now,
      syncedAt: now,
      lookbackDays: 31,
      odometer: { dbFiles: 1, allTimeSteps: 120, allTimeTokens: 20_000_000 },
      buckets: [
        { hourMs: curHour, source: 'cli', model: 'Gemini 4 Hydrogen', inputTokens: 20_000_000, outputTokens: 0, cacheReadTokens: 0, steps: 120 },
      ],
      subscriptionQuota: {
        emailHash: lkjHash,
        planTier: 'Google AI Pro',
        observedAt: now,
        buckets: {
          'gemini-weekly': { remainingFraction: 0.665, resetTime: resetGeminiIso },
          '3p-weekly': { remainingFraction: 0.6, resetTime: resetClaudeIso },
        },
      },
    },
  });

  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${tiny.token}` },
    body: {
      deviceId: 'dev_tiny',
      account: { emailHash: tinyHash },
      usageThroughAt: now,
      syncedAt: now,
      lookbackDays: 31,
      odometer: { dbFiles: 1, allTimeSteps: 2, allTimeTokens: 40_000 },
      buckets: [
        { hourMs: curHour, source: 'cli', model: 'Claude Opus 4.6', inputTokens: 40_000, outputTokens: 0, cacheReadTokens: 0, steps: 2 },
      ],
    },
  });

  // lkj is IMMEDIATELY auto-locked on Gemini pool ONLY (provisional=true, pendingMembers=['xy']) despite xy being offline!
  const lkjStatus = await (await req('/api/member/status', { headers: { Authorization: `Bearer ${lkj.token}` } })).json();
  assert.equal(lkjStatus.quotaProvisional, true);
  assert.equal(lkjStatus.lock.locked, true, 'Substantial provisional over-quota must trigger auto-lock even while peers are offline');
  assert.equal(lkjStatus.lock.source, 'auto-quota');
  assert.equal(lkjStatus.lock.provisional, true);
  assert.deepEqual(lkjStatus.lock.lockedPools, ['gemini'], 'Only exceeded Gemini pool should be locked; Claude remains usable');
  assert.deepEqual(lkjStatus.lock.pendingMembers, ['xy']);

  // tiny sent only $0.20 / 2 steps of Claude -> auto-lock MUST be deferred with pendingMembers=['xy']!
  const tinyStatus = await (await req('/api/member/status', { headers: { Authorization: `Bearer ${tiny.token}` } })).json();
  assert.equal(tinyStatus.quotaStatus, 'over');
  assert.equal(tinyStatus.lock.locked, false, 'Low-usage provisional over-quota must NOT falsely auto-lock');
  assert.equal(tinyStatus.lock.deferred, true);
  assert.equal(tinyStatus.lock.deferReason, 'provisional');
  assert.deepEqual(tinyStatus.lock.deferredPools, ['thirdParty']);
  assert.deepEqual(tinyStatus.lock.pendingMembers, ['xy']);

  // Board, Member Detail, and Admin Overview all surface exact lock scope, deferred state, and pendingMembers
  const board = await (await req('/api/board?period=today')).json();
  assert.equal(board.summary.lockedCount, 1);
  assert.equal(board.summary.deferredLockCount, 1);
  const lkjRow = board.members.find((m) => m.id === lkj.member.id);
  const tinyRow = board.members.find((m) => m.id === tiny.member.id);
  assert.deepEqual(lkjRow.lock.lockedPools, ['gemini']);
  assert.equal(lkjRow.lock.provisional, true);
  assert.equal(tinyRow.lock.deferred, true);
  assert.deepEqual(tinyRow.lock.pendingMembers, ['xy']);

  const lkjDetail = await (await req(`/api/board/member/${lkj.member.id}?period=today`)).json();
  assert.equal(lkjDetail.lock.locked, true, 'Member detail lock must match board lock');
  assert.deepEqual(lkjDetail.lock.lockedPools, ['gemini'], 'Member detail must preserve scoped lockedPools');
  assert.deepEqual(lkjDetail.quota.subscription.gemini.pendingMembers, ['xy']);

  const ov = await (await req('/api/admin/overview', { headers: adminHeaders })).json();
  assert.deepEqual(ov.members.find((m) => m.id === lkj.member.id).lock.lockedPools, ['gemini']);
  assert.equal(ov.members.find((m) => m.id === tiny.member.id).lock.deferred, true);

  // Webhook alerted immediately on provisional auto-lock activation (naming uncovered peers xy & tiny at trigger time)
  assert.ok(
    webhooks.some((w) => w.body.content.text.includes('暂停该成员的 Gemini 模型') && w.body.content.text.includes('同步后自动复核') && w.body.content.text.includes('xy')),
    'Substantial provisional auto-lock must notify manager webhook with recheck note',
  );

  // 2. Zero-quota (0%) web-only member who starts using Antigravity (3 steps) while xy is still offline -> full-locked immediately
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${web.token}` },
    body: {
      deviceId: 'dev_web',
      account: { emailHash: webHash },
      usageThroughAt: now,
      syncedAt: now,
      lookbackDays: 31,
      odometer: { dbFiles: 1, allTimeSteps: 3, allTimeTokens: 150_000 },
      buckets: [
        { hourMs: curHour, source: 'cli', model: 'Gemini 4 Hydrogen', inputTokens: 150_000, outputTokens: 0, cacheReadTokens: 0, steps: 3 },
      ],
    },
  });
  const webStatus = await (await req('/api/member/status', { headers: { Authorization: `Bearer ${web.token}` } })).json();
  assert.equal(webStatus.lock.locked, true);
  assert.equal(webStatus.lock.lockedPools, undefined, '0% member must remain full-locked');

  // 3. xy comes online and syncs heavy Gemini ($120) + Claude ($40) -> dilutes lkj (Gemini ~6.7% < 20%) AND tiny (Claude ~0.2% < 30%)!
  //    Both lkj's provisional auto-lock and tiny's deferred state MUST auto-clear cleanly!
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${xy.token}` },
    body: {
      deviceId: 'dev_xy',
      account: { emailHash: xyHash },
      usageThroughAt: now,
      syncedAt: now,
      lookbackDays: 31,
      odometer: { dbFiles: 1, allTimeSteps: 400, allTimeTokens: 88_000_000 },
      buckets: [
        { hourMs: curHour, source: 'cli', model: 'Gemini 4 Hydrogen', inputTokens: 80_000_000, outputTokens: 0, cacheReadTokens: 0, steps: 300 },
        { hourMs: curHour, source: 'cli', model: 'Claude Opus 4.6', inputTokens: 8_000_000, outputTokens: 0, cacheReadTokens: 0, steps: 100 },
      ],
    },
  });
  const lkjAfter = await (await req('/api/member/status', { headers: { Authorization: `Bearer ${lkj.token}` } })).json();
  assert.equal(lkjAfter.quotaProvisional, false);
  assert.equal(lkjAfter.quotaStatus, 'ok');
  assert.equal(lkjAfter.lock.locked, false, 'Provisional auto-lock must auto-release once peer sync dilutes share below 100%');
  const tinyAfter = await (await req('/api/member/status', { headers: { Authorization: `Bearer ${tiny.token}` } })).json();
  assert.equal(tinyAfter.quotaStatus, 'ok');
  assert.equal(tinyAfter.lock.locked, false);
  assert.equal(tinyAfter.lock.deferred, undefined);

  // 4. Dashboard HTML renders unified pool-scoped lock & deferred lock helpers cleanly
  const html = renderDashboardHtml({ boardTitle: 'Lock Visibility Test' });
  assert.ok(html.includes('renderMemberLockTag'));
  assert.ok(html.includes('formatPendingMembersShort'));
  assert.ok(html.includes('已自动锁（仅限 Gemini 池）'));
  assert.ok(html.includes('暂缓自动锁（待 '));
  for (const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
    new vm.Script(m[1]);
  }

  db.close();
});

test('admin member quota cap: rejects total pinned quota > 100% on create/edit/resume and renders live remaining budget UI', async () => {
  const db = createSqliteAdapter(':memory:');
  const webhookCalls = [];
  const fetchFn = async (url, init) => {
    webhookCalls.push({ url, body: init?.body });
    return new Response('ok', { status: 200 });
  };
  const app = createApp({ db, adminKey: 'cap100-key', publicBaseUrl: 'https://cap100.example.com', fetchFn });
  const ah = { 'X-Admin-Key': 'cap100-key' };
  const req = (path, { method = 'GET', headers = {}, body } = {}) =>
    app(
      new Request(`https://cap100.example.com${path}`, {
        method,
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );

  // 1. Reject single quota > 100 or negative on create
  const overSingle = await req('/api/admin/members', { method: 'POST', headers: ah, body: { name: 'Bad', quotaPct: 120 } });
  assert.equal(overSingle.status, 400);
  const negSingle = await req('/api/admin/members', { method: 'POST', headers: ah, body: { name: 'Neg', quotaPct: -5 } });
  assert.equal(negSingle.status, 400);

  // 2. Create xy (50%) and lkj (20%) -> total 70%, 30% remaining
  const xy = await (await req('/api/admin/members', { method: 'POST', headers: ah, body: { name: 'xy', role: 'manager', quotaPct: 50 } })).json();
  const lkj = await (await req('/api/admin/members', { method: 'POST', headers: ah, body: { name: 'lkj', role: 'member', quotaPct: 20 } })).json();
  assert.equal(xy.ok, true);
  assert.equal(lkj.ok, true);

  // 3. Creating a 3rd member with 35% (70 + 35 = 105 > 100) MUST fail with 400 & availableQuotaPct=30
  const overCreate = await req('/api/admin/members', { method: 'POST', headers: ah, body: { name: 'alice', quotaPct: 35 } });
  assert.equal(overCreate.status, 400);
  const overCreateBody = await overCreate.json();
  assert.equal(overCreateBody.pinnedSum, 70);
  assert.equal(overCreateBody.availableQuotaPct, 30);

  // 4. Editing lkj from 20% to 55% (50 + 55 = 105 > 100) MUST fail with availableQuotaPct=50
  const overPatch = await req(`/api/admin/members/${lkj.member.id}`, { method: 'PATCH', headers: ah, body: { quotaPct: 55 } });
  assert.equal(overPatch.status, 400);
  const overPatchBody = await overPatch.json();
  assert.equal(overPatchBody.pinnedSum, 50);
  assert.equal(overPatchBody.availableQuotaPct, 50);

  // 5. Editing lkj to exact remaining ceiling 50% (50 + 50 = 100) succeeds
  const exactPatch = await req(`/api/admin/members/${lkj.member.id}`, { method: 'PATCH', headers: ah, body: { quotaPct: 50 } });
  assert.equal(exactPatch.status, 200);
  assert.equal((await exactPatch.json()).quotaPct, 50);

  // 6. Creating a 0% web-only member while active pinned sum is 100% still succeeds!
  const webRes = await req('/api/admin/members', { method: 'POST', headers: ah, body: { name: 'webonly', quotaPct: 0 } });
  assert.equal(webRes.status, 201);

  // 7. Pausing lkj (50%), allocating 40% to a new member (total 90%), then trying to resume lkj (90+50=140 > 100) -> 400!
  assert.equal((await req(`/api/admin/members/${lkj.member.id}`, { method: 'PATCH', headers: ah, body: { active: false } })).status, 200);
  assert.equal((await req('/api/admin/members', { method: 'POST', headers: ah, body: { name: 'bob', quotaPct: 40 } })).status, 201);
  const resumeOver = await req(`/api/admin/members/${lkj.member.id}`, { method: 'PATCH', headers: ah, body: { active: true } });
  assert.equal(resumeOver.status, 400);
  assert.equal((await resumeOver.json()).availableQuotaPct, 10);

  // Lowering lkj to 10% and resuming succeeds (50 + 40 + 10 = 100)
  const resumeOk = await req(`/api/admin/members/${lkj.member.id}`, { method: 'PATCH', headers: ah, body: { active: true, quotaPct: 10 } });
  assert.equal(resumeOk.status, 200);

  // 8. Atomic batch quota swap (PUT /api/admin/members/quotas): swap 50+50 -> 40+60 in one request, reject >100% without partial writes
  assert.equal((await req(`/api/admin/members/${xy.member.id}`, { method: 'PATCH', headers: ah, body: { quotaPct: 50 } })).status, 200);
  assert.equal((await req(`/api/admin/members/${lkj.member.id}`, { method: 'PATCH', headers: ah, body: { quotaPct: 0 } })).status, 200);
  // Make xy=50, lkj=50, bob=0 so pinned sum is 100%
  const batchSetup = await req('/api/admin/members/quotas', {
    method: 'PUT',
    headers: ah,
    body: { items: [{ id: xy.member.id, quotaPct: 50 }, { id: lkj.member.id, quotaPct: 50 }] },
  });
  assert.equal(batchSetup.status, 400, 'Should reject because bob still holds 40% (50+50+40=140)');

  const ovMembers = (await (await req('/api/admin/overview', { headers: ah })).json()).members;
  const bobRow = ovMembers.find((m) => m.name === 'bob');
  const batchSwapOk = await req('/api/admin/members/quotas', {
    method: 'PUT',
    headers: ah,
    body: {
      items: [
        { id: xy.member.id, quotaPct: 40 },
        { id: lkj.member.id, quotaPct: 60 },
        { id: bobRow.id, quotaPct: 0 },
      ],
    },
  });
  assert.equal(batchSwapOk.status, 200);
  assert.equal((await batchSwapOk.json()).pinnedSum, 100);

  // Batch exceeding 100% is rejected cleanly without mutating saved values
  const batchOver = await req('/api/admin/members/quotas', {
    method: 'PUT',
    headers: ah,
    body: { items: [{ id: xy.member.id, quotaPct: 45 }, { id: lkj.member.id, quotaPct: 60 }] },
  });
  assert.equal(batchOver.status, 400);
  const ovAfterReject = (await (await req('/api/admin/overview', { headers: ah })).json()).members;
  assert.equal(ovAfterReject.find((m) => m.id === xy.member.id).quota_pct, 40);

  // 9. Single-chat sidebar deletion (1 chat <120 steps without dummy-chat padding) records calm 'info' severity
  //    without incrementing red integrityFlags7d on board or spamming webhook alerts, and can be dismissed inline
  await req('/api/admin/settings', {
    method: 'PUT',
    headers: ah,
    body: { webhookUrl: 'https://hooks.example.com/family' },
  });
  webhookCalls.length = 0;
  const now2 = Date.UTC(2026, 11, 10, 15, 0, 0);
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${lkj.token}` },
    body: {
      deviceId: 'lkj_clean_dev',
      odometer: { dbFiles: 3, allTimeSteps: 100, allTimeTokens: 500_000 },
      sessionWatermarks: [
        { id: 'aaaa1111bbbb', steps: 38, tokens: 200_000, lastTsMs: now2 - 3_600_000 },
        { id: 'cccc2222dddd', steps: 62, tokens: 300_000, lastTsMs: now2 },
      ],
      buckets: [],
    },
  });
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${lkj.token}` },
    body: {
      deviceId: 'lkj_clean_dev',
      odometer: { dbFiles: 3, allTimeSteps: 105, allTimeTokens: 520_000 },
      sessionWatermarks: [
        { id: 'cccc2222dddd', steps: 67, tokens: 320_000, lastTsMs: now2 + 60_000 },
      ],
      buckets: [],
    },
  });
  const ovClean = await (await req('/api/admin/overview', { headers: ah })).json();
  const cleanSessEv = ovClean.integrityEvents.find((e) => e.kind === 'session.wipe' && e.member_id === lkj.member.id);
  assert.ok(cleanSessEv, 'Single-chat deletion is still logged in admin audit');
  assert.equal(cleanSessEv.severity, 'info', 'Single-chat sidebar cleanup should be info severity, not high');
  assert.equal(webhookCalls.length, 0, 'info-severity single-chat cleanup must not fire webhook alert');
  const boardClean = await (await req('/api/board?period=today')).json();
  assert.equal(boardClean.summary.integrityFlags7d, 0, 'board summary integrityFlags7d excludes info severity');
  assert.equal(boardClean.members.find((m) => m.id === lkj.member.id).integrityFlags7d, 0, 'info-severity events must not trigger red Risk badge');
  const detailBeforeDismiss = await (await req(`/api/board/member/${lkj.member.id}?period=today`)).json();
  assert.equal(detailBeforeDismiss.recentIntegrityEvents.length, 1);
  assert.equal(detailBeforeDismiss.recentIntegrityEvents[0].severity, 'info');
  const dismissRes = await req(`/api/admin/integrity/${cleanSessEv.id}`, { method: 'DELETE', headers: ah });
  assert.equal(dismissRes.status, 200);
  const detailAfterDismiss = await (await req(`/api/board/member/${lkj.member.id}?period=today`)).json();
  assert.equal(detailAfterDismiss.recentIntegrityEvents.length, 0);

  // 10. Dashboard HTML includes live quota budget bar, batch editor, manual-lock checkbox, personal banner, inline dismiss & valid JS
  const html = renderDashboardHtml({ boardTitle: 'Quota Cap Test' });
  assert.ok(html.includes('id="adminQuotaSummaryBar"'));
  assert.ok(html.includes('id="newQuotaLiveHint"'));
  assert.ok(html.includes('id="newQuotaMaxBtn"'));
  assert.ok(html.includes('id="myStatusBanner"'));
  assert.ok(html.includes('openBatchQuotaBtn'));
  assert.ok(html.includes('saveBatchQuotaBtn'));
  assert.ok(html.includes('equalBatchQuotaBtn'));
  assert.ok(html.includes('data-batch-range'));
  assert.ok(html.includes('data-qbar-handle'));
  assert.ok(html.includes('data-dismiss-int'));
  assert.ok(html.includes('clearManualLock'));
  assert.ok(html.includes('evaluateQuotaDraft'));
  assert.ok(html.includes('renderAdminQuotaSummaryBar'));
  for (const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
    new vm.Script(m[1]);
  }

  db.close();
});

test('board update notifier & one-click Deploy Hook upgrade: caches release check, protects secrets/SSRF, and triggers deploy', async () => {
  const db = createSqliteAdapter(':memory:');
  let now = Date.UTC(2026, 11, 10, 23, 0, 0);
  const fetchLog = [];
  let hookResponseStatus = 202;
  const fetchFn = async (url, init = {}) => {
    const s = String(url);
    fetchLog.push({ url: s, method: init.method || 'GET', headers: init.headers || {}, redirect: init.redirect });
    if (s.includes('registry.npmjs.org/agy-family/latest')) {
      return new Response(JSON.stringify({ version: '0.7.5' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (s.startsWith('https://api.cloudflare.com/client/v4/workers/builds/deploy_hooks/')) {
      return new Response('accepted', { status: hookResponseStatus });
    }
    return new Response('not found', { status: 404 });
  };
  const app = createApp({
    db,
    adminKey: 'upg-secret-key',
    publicBaseUrl: 'https://upg.example.com',
    runtime: 'cloudflare-workers',
    serverVersion: '0.7.0',
    fetchFn,
    nowFn: () => now,
  });
  const ah = { 'X-Admin-Key': 'upg-secret-key' };
  const req = (path, { method = 'GET', headers = {}, body } = {}) =>
    app(
      new Request(`https://upg.example.com${path}`, {
        method,
        headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      }),
    );

  // 1. Public release check detects newer version & caches upstream npm fetch (zero repeat outbound hits)
  const rel1 = await (await req('/api/release/latest')).json();
  assert.equal(rel1.ok, true);
  assert.equal(rel1.currentVersion, '0.7.0');
  assert.equal(rel1.latestVersion, '0.7.5');
  assert.equal(rel1.hasUpdate, true);
  assert.equal(rel1.releaseUrl, 'https://github.com/xy-tuoren/agy-family/releases/tag/v0.7.5');
  assert.equal(rel1.deployHookConfigured, undefined, 'Non-admin callers must not see deploy hook presence');
  assert.equal(fetchLog.length, 1);

  const rel2 = await (await req('/api/release/latest')).json();
  assert.equal(rel2.cached, true);
  assert.equal(fetchLog.length, 1, 'Second release check within 1h TTL must hit isolate cache');

  // 2. Reject unauthenticated upgrade trigger and unconfigured deploy hook
  assert.equal((await req('/api/admin/upgrade', { method: 'POST', body: {} })).status, 401);
  assert.equal((await req('/api/admin/upgrade', { method: 'POST', headers: ah, body: {} })).status, 400);

  // 3. Reject SSRF deploy hook URLs
  const badLocal = await req('/api/admin/settings', {
    method: 'PATCH',
    headers: ah,
    body: { deployHookUrl: 'http://127.0.0.1:8080/deploy' },
  });
  assert.equal(badLocal.status, 400);
  const badMeta = await req('/api/admin/settings', {
    method: 'PATCH',
    headers: ah,
    body: { deployHookUrl: 'https://169.254.169.254/latest/meta-data' },
  });
  assert.equal(badMeta.status, 400);

  // 4. Save valid HTTPS Deploy Hook URL + secret Bearer Token — raw token must NEVER be echoed back
  const hookUrl = 'https://api.cloudflare.com/client/v4/workers/builds/deploy_hooks/hook_abc123';
  const saveRes = await (await req('/api/admin/settings', {
    method: 'PATCH',
    headers: ah,
    body: { deployHookUrl: hookUrl, deployHookToken: 'tok_super_secret_99' },
  })).json();
  assert.equal(saveRes.ok, true);
  assert.equal(saveRes.settings.deployHookUrl, hookUrl);
  assert.equal(saveRes.settings.deployHookToken, '', 'PATCH response must not echo raw deployHookToken');
  assert.equal(saveRes.settings.deployHookConfigured, true);
  assert.equal(saveRes.settings.deployHookTokenConfigured, true);

  const ovRes = await (await req('/api/admin/overview', { headers: ah })).json();
  assert.equal(ovRes.settings.deployHookToken, '', 'Admin overview must not leak raw deployHookToken');
  assert.equal(ovRes.settings.deployHookTokenConfigured, true);

  // Saving unrelated settings with blank deployHookToken preserves the saved token
  await req('/api/admin/settings', { method: 'PATCH', headers: ah, body: { boardTitle: 'Updated Title', deployHookToken: '' } });
  const ovAfterTitle = await (await req('/api/admin/overview', { headers: ah })).json();
  assert.equal(ovAfterTitle.settings.deployHookTokenConfigured, true);

  // Admin release check exposes deployHookConfigured & host (without leaking URL/token)
  const adminRel = await (await req('/api/release/latest', { headers: ah })).json();
  assert.equal(adminRel.deployHookConfigured, true);
  assert.equal(adminRel.deployHookHost, 'api.cloudflare.com');

  // 5. Trigger one-click cloud upgrade -> sends POST with Bearer token & redirect: manual, enforces 30s cooldown
  const upg1 = await req('/api/admin/upgrade', { method: 'POST', headers: ah, body: {} });
  assert.equal(upg1.status, 200);
  const upg1Body = await upg1.json();
  assert.equal(upg1Body.ok, true);
  assert.equal(upg1Body.status, 202);
  assert.equal(upg1Body.targetHost, 'api.cloudflare.com');
  const lastCall = fetchLog[fetchLog.length - 1];
  assert.equal(lastCall.url, hookUrl);
  assert.equal(lastCall.method, 'POST');
  assert.equal(lastCall.redirect, 'manual');
  assert.equal(lastCall.headers.Authorization, 'Bearer tok_super_secret_99');

  // Cooldown blocks immediate double-trigger
  const upgCool = await req('/api/admin/upgrade', { method: 'POST', headers: ah, body: {} });
  assert.equal(upgCool.status, 429);

  // After 31s cooldown expires, redirect responses (302) are rejected as SSRF guard
  now += 31_000;
  hookResponseStatus = 302;
  const upgRedir = await req('/api/admin/upgrade', { method: 'POST', headers: ah, body: {} });
  assert.equal(upgRedir.status, 502);

  // Clearing saved token removes secret cleanly
  const clrRes = await (await req('/api/admin/settings', {
    method: 'PATCH',
    headers: ah,
    body: { clearDeployHookToken: true },
  })).json();
  assert.equal(clrRes.settings.deployHookTokenConfigured, false);

  // 6. GitHub Releases fallback when npm fails + disableUpdateCheck guard
  const ghOnlyFetch = async (url) => {
    if (String(url).includes('registry.npmjs.org')) throw new Error('npm offline');
    return new Response(
      JSON.stringify({ tag_name: 'v0.7.9', html_url: 'https://github.com/xy-tuoren/agy-family/releases/tag/v0.7.9' }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };
  const ghApp = createApp({ db, adminKey: 'upg-secret-key', serverVersion: '0.7.1', fetchFn: ghOnlyFetch, nowFn: () => now });
  const ghRel = await (await ghApp(new Request('https://upg.example.com/api/release/latest'))).json();
  assert.equal(ghRel.latestVersion, '0.7.9');
  assert.equal(ghRel.source, 'github');
  assert.equal(ghRel.hasUpdate, true);

  const disabledApp = createApp({
    db,
    adminKey: 'upg-secret-key',
    serverVersion: '0.7.1',
    envDefaults: { disableUpdateCheck: true },
    fetchFn: async () => { throw new Error('must not fetch'); },
  });
  const disRel = await (await disabledApp(new Request('https://upg.example.com/api/release/latest'))).json();
  assert.equal(disRel.disabled, true);
  assert.equal(disRel.hasUpdate, false);

  // 7. Rendered HTML includes upgrade modal, Deploy Hook settings & valid inline JS
  const html = renderDashboardHtml({ boardTitle: 'Upgrade Test' });
  assert.ok(html.includes('id="upgradeOverlay"'));
  assert.ok(html.includes('function focusAdminTargetField(target)'), 'Upgrade modal jump must deterministically open & select Deploy Hook input after loadAdmin');
  assert.ok(html.includes("pendingAdminFocus = 'deployHook'"), 'Must preserve Deploy Hook focus target across unlock/loadAdmin');
  assert.ok(html.includes('id="setDeployHookUrl"'));
  assert.ok(html.includes('id="setDeployHookToken"'));
  assert.ok(html.includes('triggerServerUpgradeBtn'));
  assert.ok(html.includes('fetchLatestReleaseInfo'));
  for (const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
    new vm.Script(m[1]);
  }

  db.close();
});

test('three-state member presence separates real-time online (15m) from idle and offlineAlertHours (48h)', async (t) => {
  const { evaluateMemberPresence, resolveOnlineWindowMs } = await import('../packages/server-core/src/stats/board.mjs');
  const db = createSqliteAdapter(':memory:');
  t.after(() => db.close());

  let now = Date.UTC(2026, 11, 11, 18, 0, 0);
  const app = createApp({ db, adminKey: 'pres-key', nowFn: () => now });
  const req = (path, { method = 'GET', headers = {}, body } = {}) =>
    app(
      new Request(`https://pres.example.com${path}`, {
        method,
        headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      }),
    );
  const adminHeaders = { 'X-Admin-Key': 'pres-key' };

  // Unit checks on window scaling & clamping
  assert.equal(resolveOnlineWindowMs({ syncIntervalSeconds: 15, offlineAlertHours: 48 }), 15 * 60_000);
  assert.equal(resolveOnlineWindowMs({ syncIntervalSeconds: 1800, offlineAlertHours: 48 }), 60 * 60_000);
  assert.equal(resolveOnlineWindowMs({ syncIntervalSeconds: 3600, offlineAlertHours: 1 }), 60 * 60_000);
  assert.equal(evaluateMemberPresence(null, { now, settings: { syncIntervalSeconds: 15, offlineAlertHours: 48 } }).presence, 'offline');
  assert.equal(evaluateMemberPresence(now - 5 * 60_000, { now, settings: { syncIntervalSeconds: 15, offlineAlertHours: 48 } }).presence, 'online');
  assert.equal(evaluateMemberPresence(now - 16 * 3_600_000, { now, settings: { syncIntervalSeconds: 15, offlineAlertHours: 48 } }).presence, 'idle');
  assert.equal(evaluateMemberPresence(now - 50 * 3_600_000, { now, settings: { syncIntervalSeconds: 15, offlineAlertHours: 48 } }).presence, 'offline');

  await req('/api/admin/settings', { method: 'PATCH', headers: adminHeaders, body: { syncIntervalSeconds: 15, offlineAlertHours: 48 } });
  const alice = await (await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'Alice', role: 'manager', usageSince: null } })).json();
  const bob = await (await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'Bob', usageSince: null } })).json();
  const carol = await (await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'Carol' } })).json();

  // Carol synced 50h ago (offline), Bob synced 16h ago (idle), Alice synced 5m ago (online)
  const syncAt = async (tok, dev, ts) => {
    now = ts;
    await req('/api/sync', { method: 'POST', headers: { Authorization: `Bearer ${tok}` }, body: { deviceId: dev, buckets: [] } });
  };
  const baseNow = Date.UTC(2026, 11, 11, 18, 0, 0);
  await syncAt(carol.token, 'dev_c', baseNow - 50 * 3_600_000);
  await syncAt(bob.token, 'dev_b', baseNow - 16 * 3_600_000);
  await syncAt(alice.token, 'dev_a', baseNow - 5 * 60_000);
  now = baseNow;

  const board = await (await req('/api/board?period=today')).json();
  assert.equal(board.summary.onlineCount, 1);
  assert.equal(board.summary.idleCount, 1);
  assert.equal(board.summary.offlineCount, 1);
  assert.equal(board.summary.onlineWindowMinutes, 15);

  const byName = Object.fromEntries(board.members.map((m) => [m.name, m]));
  assert.equal(byName.Alice.presence, 'online');
  assert.equal(byName.Alice.online, true);
  assert.equal(byName.Bob.presence, 'idle');
  assert.equal(byName.Bob.online, false);
  assert.equal(byName.Carol.presence, 'offline');
  assert.equal(byName.Carol.online, false);

  const bobDetail = await (await req(`/api/board/member/${bob.member.id}?period=today`)).json();
  assert.equal(bobDetail.presence, 'idle');
  assert.equal(bobDetail.online, false);

  const csv = await (await req('/api/board/export.csv?period=today')).text();
  assert.match(csv, /Alice,online,/);
  assert.match(csv, /Bob,idle,/);
  assert.match(csv, /Carol,offline,/);

  const html = renderDashboardHtml({ boardTitle: 'Presence Test' });
  assert.ok(html.includes('.live-dot.idle'));
  assert.ok(html.includes("idle: '闲置'"));
  assert.ok(html.includes("idle: 'Idle'"));
});

test('member usage_since cutoff (#16 / PR #18): defaults to NULL, supports usageSince="now", skips & ACKs pre-join buckets while advancing coverage, rejects future timestamps, and supports Admin PATCH + purge', async (t) => {
  const db = createSqliteAdapter(':memory:');
  t.after(() => db.close());
  const joinTs = Date.UTC(2026, 11, 12, 10, 30, 0);
  const joinFloorHour = Date.UTC(2026, 11, 12, 10, 0, 0);
  const yesterdayHour = joinFloorHour - 24 * 3_600_000;
  const old31dHour = joinFloorHour - 30 * 24 * 3_600_000;
  let now = joinTs;

  const app = createApp({
    db,
    adminKey: 'cutoff-admin-key',
    publicBaseUrl: 'https://cutoff.example.test',
    nowFn: () => now,
  });
  const adminHeaders = { 'X-Admin-Key': 'cutoff-admin-key' };
  const req = (path, { method = 'GET', headers = {}, body } = {}) =>
    app(
      new Request(`https://cutoff.example.test${path}`, {
        method,
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );

  // 1. Explicit usageSince: 'now' sets usage_since = created_at (used when adding a brand-new mid-cycle member)
  const newbie = await (
    await req('/api/admin/members', {
      method: 'POST',
      headers: adminHeaders,
      body: { name: 'Newbie', usageSince: 'now' },
    })
  ).json();
  assert.equal(newbie.member.usageSince, joinTs);
  assert.equal(newbie.member.createdAt, joinTs);

  // Reject future usageSince (> now + 5m) on POST to prevent typo years from silently dropping all usage
  const futurePost = await req('/api/admin/members', {
    method: 'POST',
    headers: adminHeaders,
    body: { name: 'FutureTypo', usageSince: joinTs + 10 * 60_000 },
  });
  assert.equal(futurePost.status, 400);

  // /api/auth/me, /api/member/status, and /api/admin/overview all expose usageSince / usage_since
  const me = await (await req('/api/auth/me', { headers: { Authorization: `Bearer ${newbie.token}` } })).json();
  assert.equal(me.usageSince, joinTs);
  const st = await (await req('/api/member/status', { headers: { Authorization: `Bearer ${newbie.token}` } })).json();
  assert.equal(st.usageSince, joinTs);
  const ov = await (await req('/api/admin/overview', { headers: adminHeaders })).json();
  assert.equal(ov.members.find((m) => m.id === newbie.member.id).usage_since, joinTs);

  // 2. Simulate an older client uploading 31d + yesterday + join-hour buckets:
  // pre-join buckets MUST be ignored from storage yet counted in acceptedBuckets so coverage advances cleanly!
  const syncRes = await (
    await req('/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${newbie.token}` },
      body: {
        deviceId: 'dev_newbie',
        client: { kind: 'cli', version: '0.7.4' },
        syncedAt: now,
        usageThroughAt: now,
        lookbackDays: 31,
        odometer: { dbFiles: 5, allTimeSteps: 30, allTimeTokens: 6_000_000 },
        buckets: [
          { hourMs: old31dHour, source: 'cli', model: 'Gemini 4 Neon', inputTokens: 2_000_000, outputTokens: 0, cacheReadTokens: 0, steps: 10 },
          { hourMs: yesterdayHour, source: 'cli', model: 'Gemini 4 Neon', inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, steps: 5 },
          { hourMs: joinFloorHour, source: 'cli', model: 'Gemini 4 Neon', inputTokens: 500_000, outputTokens: 0, cacheReadTokens: 0, steps: 2 },
        ],
      },
    })
  ).json();
  assert.equal(syncRes.ok, true);
  assert.equal(syncRes.acceptedBuckets, 3, 'pre-cutoff buckets are cleanly ACKed so legacy clients do not retry forever');
  assert.equal(syncRes.truncatedBeforeUsageSince, 2);
  assert.equal(syncRes.usageThroughAt, now, 'coverage advances cleanly when pre-cutoff buckets are skipped');
  assert.equal(syncRes.member.usageSince, joinTs);

  const storedNewbie = await db.all('SELECT bucket_hour_ms, input_tokens FROM usage_buckets WHERE member_id = ? ORDER BY bucket_hour_ms', [newbie.member.id]);
  assert.equal(storedNewbie.length, 1);
  assert.equal(storedNewbie[0].bucket_hour_ms, joinFloorHour);
  assert.equal(storedNewbie[0].input_tokens, 500_000);

  const board30d = await (await req('/api/board?period=30d')).json();
  const newbieRow = board30d.members.find((m) => m.id === newbie.member.id);
  assert.equal(newbieRow.usedTokens, 500_000);

  // Rotating invite token preserves usage_since
  await req(`/api/admin/members/${newbie.member.id}/rotate`, { method: 'POST', headers: adminHeaders });
  const afterRotate = await db.get('SELECT usage_since FROM members WHERE id = ?', [newbie.member.id]);
  assert.equal(afterRotate.usage_since, joinTs);

  // 3. Omitting usageSince defaults to NULL (preserves in-cycle history on initial setup),
  //    and Admin PATCH + purgeBeforeUsageSince cleans pre-cutoff rows
  const legacy = await (
    await req('/api/admin/members', {
      method: 'POST',
      headers: adminHeaders,
      body: { name: 'Legacy' },
    })
  ).json();
  assert.equal(legacy.member.usageSince, null);

  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${legacy.token}` },
    body: {
      deviceId: 'dev_legacy',
      buckets: [
        { hourMs: yesterdayHour, source: 'cli', model: 'Gemini 4 Neon', inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, steps: 4 },
        { hourMs: joinFloorHour, source: 'cli', model: 'Gemini 4 Neon', inputTokens: 200_000, outputTokens: 0, cacheReadTokens: 0, steps: 1 },
      ],
    },
  });
  let legacyRows = await db.all('SELECT bucket_hour_ms FROM usage_buckets WHERE member_id = ? ORDER BY bucket_hour_ms', [legacy.member.id]);
  assert.equal(legacyRows.length, 2, 'NULL usage_since accepts historical buckets');

  // Seed quota_solo_baselines + pre-cutoff quota_solo_samples to verify purge resets baselines cleanly
  await db.run(
    'INSERT INTO quota_solo_baselines (pool, remaining_pct, reset_at, observed_at, member_totals_json, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ['gemini-weekly', 90, null, now - 3_600_000, JSON.stringify({ [legacy.member.id]: 10 }), now - 3_600_000],
  );
  await db.run(
    'INSERT INTO quota_solo_samples (id, pool, member_id, member_name, drop_pct, delta_usd, delta_tokens, usd_per_pct, tokens_per_pct, window_start_at, window_end_at, detected_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ['ss_old', 'gemini-weekly', legacy.member.id, 'Legacy', 5, 5, 1_000_000, 1, 200_000, yesterdayHour, yesterdayHour + 3_600_000, yesterdayHour + 3_600_000],
  );

  const patched = await (
    await req(`/api/admin/members/${legacy.member.id}`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: { usageSince: joinTs, purgeBeforeUsageSince: true },
    })
  ).json();
  assert.equal(patched.ok, true);
  assert.equal(patched.usageSince, joinTs);
  assert.equal(patched.purgedBeforeCutoff, 1);

  assert.equal((await db.get('SELECT COUNT(*) AS n FROM quota_solo_baselines')).n, 0, 'purge resets solo baselines to avoid false peer underreport');
  assert.equal((await db.get('SELECT COUNT(*) AS n FROM quota_solo_samples WHERE member_id = ?', [legacy.member.id])).n, 0);

  legacyRows = await db.all('SELECT bucket_hour_ms, input_tokens FROM usage_buckets WHERE member_id = ?', [legacy.member.id]);
  assert.equal(legacyRows.length, 1);
  assert.equal(legacyRows[0].bucket_hour_ms, joinFloorHour);
  assert.equal(legacyRows[0].input_tokens, 200_000);

  // Clearing usageSince via PATCH allows historical backfill again
  const cleared = await (
    await req(`/api/admin/members/${legacy.member.id}`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: { usageSince: null },
    })
  ).json();
  assert.equal(cleared.usageSince, null);

  // Timezone-aware YYYY-MM-DD parsing (default board UTC+8 -> 2026-12-12 00:00+08:00 = 2026-12-11T16:00:00Z)
  // and strict rejection of booleans, arrays, and 10-digit Unix seconds
  const dateParsed = await (
    await req(`/api/admin/members/${legacy.member.id}`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: { usageSince: '2026-12-12' },
    })
  ).json();
  assert.equal(dateParsed.usageSince, Date.UTC(2026, 11, 11, 16, 0, 0));
  for (const invalidSince of [true, [1234567890000], 1700000000, '2026-02-31', joinTs + 10 * 60_000, '2027-01-01']) {
    const badRes = await req(`/api/admin/members/${legacy.member.id}`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: { usageSince: invalidSince },
    });
    assert.equal(badRes.status, 400, `invalid usageSince ${JSON.stringify(invalidSince)} must be rejected`);
  }

  // Admin UI includes opt-in Add Member checkbox (unchecked by default), usageSince edit input,
  // board timezone attribute, purgeBeforeUsageSince with confirm() dialog, and edit-form reset
  const html = renderDashboardHtml({ boardTitle: 'Cutoff UI' });
  assert.ok(html.includes('id="newMemberUsageSinceNow"'));
  assert.ok(!html.includes('id="newMemberUsageSinceNow" checked'));
  assert.ok(html.includes('data-f="usageSince"'));
  assert.ok(html.includes('data-tz-min='));
  assert.ok(html.includes('data-f="purgeBeforeUsageSince"'));
  assert.ok(html.includes('window.confirm(confirmMsg)'));
  assert.ok(html.includes('resetMemberEditForm'));
});

test('resolveFamilyQuotas (#21): splits exact remainder to 100%, returns 0% when pinned fills 100%, avoids 0.1% floor inflation, and preserves precision in downstream checks', async (t) => {
  const { computeSubscriptionQuotaAllocation, roundQuotaDisplayPct } = await import('../packages/server-core/src/stats.mjs');
  const sum = (arr) => arr.reduce((a, b) => a + b, 0);

  // 1. 6 auto members: exact 100/6 each -> sum === 100 (not 6 * 16.7 = 100.2)
  const q6 = resolveFamilyQuotas(Array.from({ length: 6 }, (_, i) => ({ id: `m${i}`, quota_pct: null })));
  const s6 = [...q6.values()].map((x) => x.quotaPct);
  assert.ok(Math.abs(sum(s6) - 100) < 1e-9, `6 auto shares must sum to 100, got ${sum(s6)}`);
  for (const v of s6) assert.ok(Math.abs(v - 100 / 6) < 1e-9);

  // 2. 3 auto members: exact 100/3 each -> sum === 100 (not 3 * 33.3 = 99.9)
  const q3 = resolveFamilyQuotas(Array.from({ length: 3 }, (_, i) => ({ id: `m${i}`, quota_pct: null })));
  const s3 = [...q3.values()].map((x) => x.quotaPct);
  assert.ok(Math.abs(sum(s3) - 100) < 1e-9, `3 auto shares must sum to 100, got ${sum(s3)}`);
  for (const v of s3) assert.ok(Math.abs(v - 100 / 3) < 1e-9);

  // 3. 1 pinned 100% + 5 auto: remaining is 0 -> auto members get 0% (not 5 * 0.1 = 100.5%)
  const qFull = resolveFamilyQuotas([100, null, null, null, null, null].map((quota_pct, i) => ({ id: `m${i}`, quota_pct })));
  const sFull = [...qFull.values()].map((x) => x.quotaPct);
  assert.deepEqual(sFull, [100, 0, 0, 0, 0, 0]);
  assert.equal(sum(sFull), 100);

  // 4. 1 pinned 99.9% + 5 auto: remaining 0.1% split evenly as 0.02% each (not 5 * 0.1 = 100.4%)
  const qTiny = resolveFamilyQuotas([99.9, null, null, null, null, null].map((quota_pct, i) => ({ id: `m${i}`, quota_pct })));
  const sTiny = [...qTiny.values()].map((x) => x.quotaPct);
  assert.equal(sTiny[0], 99.9);
  for (let i = 1; i < 6; i++) assert.ok(Math.abs(sTiny[i] - 0.02) < 1e-9, `expected 0.02, got ${sTiny[i]}`);
  assert.ok(Math.abs(sum(sTiny) - 100) < 1e-9);

  // 5. Explicit 0% control case: [0, null, null] -> [0, 50, 50]
  const qCtrl = resolveFamilyQuotas([0, null, null].map((quota_pct, i) => ({ id: `m${i}`, quota_pct })));
  assert.deepEqual([...qCtrl.values()].map((x) => x.quotaPct), [0, 50, 50]);

  // 5b. IEEE-754 addition order invariance: 33.2 + 33.6 + 33.2 = 100.00000000000001 must stay in <= 100 branch
  //     and yield identical shares regardless of input order, while genuine over-allocation (100.1) still normalizes.
  const exact100Members = [
    { id: 'A', quota_pct: 33.2 },
    { id: 'B', quota_pct: 33.6 },
    { id: 'C', quota_pct: 33.2 },
    { id: 'D', quota_pct: null },
  ];
  for (const seq of ['ABCD', 'ACBD', 'BACD', 'DCBA']) {
    const ordered = [...seq].map((id) => exact100Members.find((m) => m.id === id));
    const resolved = resolveFamilyQuotas(ordered);
    assert.deepEqual(
      ['A', 'B', 'C', 'D'].map((id) => resolved.get(id).quotaPct),
      [33.2, 33.6, 33.2, 0],
      `order ${seq} must not slip into >100% normalization`,
    );
  }
  const genuineOver = resolveFamilyQuotas([
    { id: 'A', quota_pct: 33.2 },
    { id: 'B', quota_pct: 33.6 },
    { id: 'C', quota_pct: 33.3 },
    { id: 'D', quota_pct: null },
  ]);
  assert.ok(genuineOver.get('D').quotaPct > 0, 'genuine >100% pinned sum still normalizes with auto share');

  // 6. Display rounding keeps clean 1-decimal for >= 0.1% without collapsing tiny positive shares (0.02%) to 0
  assert.equal(roundQuotaDisplayPct(100 / 6), 16.7);
  assert.equal(roundQuotaDisplayPct(100 / 3), 33.3);
  assert.equal(roundQuotaDisplayPct(0.02), 0.02);
  assert.equal(roundQuotaDisplayPct(0), 0);

  // 7. Downstream evaluateQuotaProgress & computeSubscriptionQuotaAllocation respect exact 0.02% and 100/6 shares
  const poolTinyOver = evaluateQuotaProgress({ usedUsd: 0.03, totalUsd: 100, quotaPct: 0.02, memberCount: 6, poolTotalCredits: 10_000, creditsPerUsd: 100 });
  assert.equal(poolTinyOver.quotaStatus, 'over', '0.03% pool usage against 0.02% quota must be over, not inflated to 0.1%');
  assert.equal(poolTinyOver.quotaUsedPct, 150);

  const now = Date.UTC(2026, 11, 12, 12, 0, 0);
  const resetAt = now + 3 * 24 * 3_600_000;
  const hourMs = Date.UTC(2026, 11, 12, 11, 0, 0);
  const sixMembers = Array.from({ length: 6 }, (_, i) => ({ id: `m${i}`, name: `M${i}`, active: 1, quota_pct: null }));
  const sixDevices = sixMembers.map((m) => ({ member_id: m.id, device_id: `dev_${m.id}`, last_seen_at: now, through_at: now }));
  const equalBuckets = sixMembers.map((m) => ({
    member_id: m.id,
    device_id: `dev_${m.id}`,
    bucket_hour_ms: hourMs,
    source: 'cli',
    model: 'Gemini 4 Neon',
    input_tokens: 1_000_000,
    output_tokens: 0,
    cache_read_tokens: 0,
    steps: 10,
    est_usd: 10,
  }));
  const alloc6 = computeSubscriptionQuotaAllocation({
    masterSubscriptionQuota: { configured: true, observedAt: now, gemini: { weeklyPct: 0, weeklyResetAt: resetAt }, thirdParty: {} },
    buckets: equalBuckets,
    membersRaw: sixMembers,
    devices: sixDevices,
    quotasMap: q6,
    now,
  });
  // Exact 1/6 of 100% consumed equals 100% of each member's 100/6 share -> warn (at limit, not false over)
  assert.equal(alloc6.byMemberId.get('m0').quotaStatus, 'warn');
  assert.equal(alloc6.byMemberId.get('m0').quotaUsedPct, 100);

  // Exceeding 1/6 (16.7% consumed out of 16.6667% share) must trigger over, not hide behind 16.7% rounding!
  const overBuckets = [
    { ...equalBuckets[0], est_usd: 16.7, input_tokens: 1_670_000 },
    { ...equalBuckets[1], est_usd: 83.3, input_tokens: 8_330_000 },
  ];
  const alloc6Over = computeSubscriptionQuotaAllocation({
    masterSubscriptionQuota: { configured: true, observedAt: now, gemini: { weeklyPct: 0, weeklyResetAt: resetAt }, thirdParty: {} },
    buckets: overBuckets,
    membersRaw: sixMembers,
    devices: sixDevices,
    quotasMap: q6,
    now,
  });
  assert.equal(alloc6Over.byMemberId.get('m0').quotaStatus, 'over');
  assert.equal(alloc6Over.byMemberId.get('m0').quotaUsedPct, 100.2);

  // End-to-end API board check: 99.9% + 5 auto members exposes 0.02% (never collapsed to 0%)
  const db = createSqliteAdapter(':memory:');
  t.after(() => db.close());
  const app = createApp({ db, adminKey: 'q21-key', nowFn: () => now });
  const ah = { 'X-Admin-Key': 'q21-key', 'Content-Type': 'application/json' };
  await app(new Request('https://q21.example.test/api/admin/members', { method: 'POST', headers: ah, body: JSON.stringify({ name: 'Big', quotaPct: 99.9 }) }));
  for (let i = 1; i <= 5; i++) {
    await app(new Request('https://q21.example.test/api/admin/members', { method: 'POST', headers: ah, body: JSON.stringify({ name: `Auto${i}` }) }));
  }
  const board = await (await app(new Request('https://q21.example.test/api/board?period=today'))).json();
  const autoRows = board.members.filter((m) => m.isAutoQuota);
  assert.equal(autoRows.length, 5);
  for (const row of autoRows) assert.equal(row.quotaPct, 0.02);
});

test('coverage names only lagging active devices for each weekly observation and masks their ids (#68)', async () => {
  const { assessQuotaWindows } = await import('../packages/server-core/src/usage-coverage.mjs');
  const now = Date.UTC(2026, 11, 27, 15, 30);
  const resetAt = now + 86_400_000;
  const slow = now - 15 * 60_000;
  const device = (id, through_at, retired_at = null) => ({ member_id: 'a', device_id: id, through_at, last_seen_at: now, retired_at });
  const windows = assessQuotaWindows({
    quota: {
      configured: true, observedAt: now,
      windowObservedAt: { 'gemini-weekly': slow, '3p-weekly': now - 60_000 },
      gemini: { weeklyPct: 90, weeklyResetAt: resetAt }, thirdParty: { weeklyPct: 60, weeklyResetAt: resetAt },
    },
    changes: [], members: [{ id: 'a', name: 'A' }], buckets: [], classify: () => 'gemini', costOf: () => 0, now,
    devices: [device('device-fast', now), device('private-id-slow', slow), device('old-device', null, now)],
  });
  assert.equal(windows['gemini-weekly'].info.uncoveredDevices, undefined);
  assert.deepEqual(windows['3p-weekly'].info.uncoveredDevices, [
    { memberId: 'a', tag: '#slow', usageThroughAt: slow, lastSeenAt: now },
  ]);
  assert.doesNotMatch(JSON.stringify(windows), /private-id/);
});

test('subscription per-pool member shares: overrides inherit quota_pct, validate per pool, and scope coverage / auto-lock per pool (#20)', async (t) => {
  // 1. resolveFamilyQuotas({ pool }): override wins, NULL inherits quota_pct, explicit 0 disables the pool.
  const members = [
    { id: 'a', quota_pct: null, quota_pct_gemini: null, quota_pct_3p: 60, active: 1 },
    { id: 'b', quota_pct: null, quota_pct_3p: 0, active: 1 },
    { id: 'c', quota_pct: 20, quota_pct_gemini: 10, active: 1 },
  ];
  const pools = resolveFamilyPoolQuotas(members);
  const total = resolveFamilyQuotas(members);
  assert.deepEqual([...total.values()].map((x) => x.quotaPct), [40, 40, 20]);
  assert.deepEqual([...pools.gemini.values()].map((x) => x.quotaPct), [45, 45, 10]);
  assert.deepEqual([...pools.thirdParty.values()].map((x) => x.quotaPct), [60, 0, 20]);
  assert.equal(pools.thirdParty.get('b').isAutoQuota, false);
  assert.equal(pools.gemini.get('a').isAutoQuota, true);
  // Legacy rows (no override columns) resolve every pool exactly like the single share.
  const legacy = [{ id: 'x', quota_pct: 30, active: 1 }, { id: 'y', quota_pct: null, active: 1 }, { id: 'z', quota_pct: 0, active: 1 }];
  const legacyPools = resolveFamilyPoolQuotas(legacy);
  assert.deepEqual(legacyPools.gemini, resolveFamilyQuotas(legacy));
  assert.deepEqual(legacyPools.thirdParty, resolveFamilyQuotas(legacy));

  // 2. Coverage: a member with 0% in one pool and no usage only drops out of that pool's coverage.
  const now = Date.UTC(2026, 11, 10, 12, 0, 0);
  const observedAt = now - 10 * 60_000;
  const resetAt = now + 3 * 24 * 3_600_000;
  const windows = assessQuotaWindows({
    quota: { configured: true, observedAt, gemini: { weeklyPct: 90, weeklyResetAt: resetAt }, thirdParty: { weeklyPct: 80, weeklyResetAt: resetAt } },
    changes: [],
    devices: [
      { member_id: 'a', device_id: 'dev_a', through_at: now, last_seen_at: now },
      { member_id: 'b', device_id: 'dev_b', through_at: now - 48 * 3_600_000, last_seen_at: null },
    ],
    members: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }],
    buckets: [
      { member_id: 'a', device_id: 'dev_a', bucket_hour_ms: now - 2 * 3_600_000, model: 'claude', input_tokens: 1000, steps: 3 },
      { member_id: 'a', device_id: 'dev_a', bucket_hour_ms: now - 2 * 3_600_000, model: 'gemini', input_tokens: 1000, steps: 3 },
    ],
    classify: (model) => (String(model).includes('claude') ? 'thirdParty' : 'gemini'),
    costOf: () => 0,
    now,
    quotasByPool: {
      gemini: new Map([['a', { quotaPct: 50 }], ['b', { quotaPct: 50 }]]),
      thirdParty: new Map([['a', { quotaPct: 100 }], ['b', { quotaPct: 0 }]]),
    },
  });
  assert.equal(windows['3p-weekly'].info.status, 'ready');
  assert.equal(windows['3p-weekly'].info.memberCount, 1);
  assert.equal(windows['gemini-weekly'].info.reason, 'coverage');
  assert.deepEqual(windows['gemini-weekly'].info.uncoveredMemberIds, ['b']);

  // 3. Auto-lock: a single-pool 0% share only locks that pool; both pools at 0% (or legacy payloads) lock everything.
  const lockArgs = (gShare, cShare) => ({
    member: { role: 'member' },
    settings: { overQuotaAction: 'auto-lock' },
    quotaMode: 'subscription',
    quotaStatus: 'over',
    quotaPct: cShare ?? 0,
    subscriptionUsage: {
      gemini: { available: true, poolKey: 'gemini', status: 'ok', provisional: false, resetAt, ...(gShare === undefined ? {} : { quotaPct: gShare }) },
      thirdParty: { available: true, poolKey: 'thirdParty', status: 'over', provisional: false, resetAt, ...(cShare === undefined ? {} : { quotaPct: cShare }) },
    },
    now,
  });
  assert.deepEqual(evaluateMemberLockState(lockArgs(50, 0)).lockedPools, ['thirdParty']);
  const bothZero = evaluateMemberLockState(lockArgs(0, 0));
  assert.equal(bothZero.locked, true);
  assert.equal(bothZero.lockedPools, undefined);
  const legacyZero = evaluateMemberLockState(lockArgs(undefined, undefined));
  assert.equal(legacyZero.locked, true);
  assert.equal(legacyZero.lockedPools, undefined);

  // 4. End to end: admin API stores overrides, validates each pool, and the board evaluates each pool on its own share.
  const db = createSqliteAdapter(':memory:');
  t.after(() => db.close());
  const clock = Date.UTC(2026, 11, 5, 12, 0, 0);
  const weeklyResetAt = clock + 5 * 24 * 3_600_000;
  const curHour = Math.floor(clock / 3_600_000) * 3_600_000;
  const app = createApp({ db, adminKey: 'adm-pool-secret', publicBaseUrl: 'https://pools.example.com', nowFn: () => clock });
  const req = (path, { method = 'GET', body } = {}) =>
    app(
      new Request(`https://pools.example.com${path}`, {
        method,
        headers: { 'X-Admin-Key': 'adm-pool-secret', ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );
  const mgrRes = await req('/api/admin/members', { method: 'POST', body: { name: 'Master', role: 'manager', quotaPct: 50, quotaPct3p: 10 } });
  assert.equal(mgrRes.status, 201);
  const mgr = await mgrRes.json();
  assert.equal(mgr.member.quotaPct3p, 10);
  assert.equal(mgr.member.quotaPctGemini, null);
  const mate = await (await req('/api/admin/members', { method: 'POST', body: { name: 'Mate', quotaPct: 50, quotaPct3p: 90 } })).json();

  const syncRes = await app(
    new Request('https://pools.example.com/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${mgr.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        usageThroughAt: clock,
        syncedAt: clock,
        lookbackDays: 31,
        odometer: { dbFiles: 1, allTimeSteps: 20, allTimeTokens: 6_000_000 },
        deviceId: 'dev_master',
        buckets: [
          { hourMs: curHour, source: 'desktop', model: 'Gemini 4 Neon', inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, steps: 5 },
          { hourMs: curHour, source: 'desktop', model: 'Claude Opus 5.5', inputTokens: 5_000_000, outputTokens: 0, cacheReadTokens: 0, steps: 15 },
        ],
        subscriptionQuota: {
          planTier: 'Google AI Ultra',
          observedAt: clock,
          buckets: {
            'gemini-weekly': { remainingFraction: 0.964, resetTime: new Date(weeklyResetAt).toISOString() },
            '3p-weekly': { remainingFraction: 0.85, resetTime: new Date(weeklyResetAt).toISOString() },
          },
        },
      }),
    }),
  );
  assert.equal(syncRes.status, 200);
  const board = await (await req('/api/board?period=7d')).json();
  const row = board.members.find((m) => m.id === mgr.member.id);
  assert.equal(row.subscriptionUsage.gemini.quotaPct, 50);
  assert.equal(row.subscriptionUsage.gemini.quotaUsedPct, 7.2);
  assert.equal(row.subscriptionUsage.gemini.status, 'ok');
  assert.equal(row.subscriptionUsage.thirdParty.quotaPct, 10);
  assert.equal(row.subscriptionUsage.thirdParty.quotaUsedPct, 150);
  assert.equal(row.subscriptionUsage.thirdParty.status, 'over');
  assert.equal(row.limitingQuotaPool, 'thirdParty');
  assert.equal(row.quotaPct, 10, 'top-level share mirrors the limiting pool');
  assert.equal(row.quotaStatus, 'over');

  // Per-pool validation: Claude pool would reach 105%.
  const overPool = await req(`/api/admin/members/${mate.member.id}`, { method: 'PATCH', body: { quotaPct3p: 95 } });
  assert.equal(overPool.status, 400);
  const overPoolBody = await overPool.json();
  assert.equal(overPoolBody.quotaScope, 'thirdParty');
  assert.equal(overPoolBody.availableQuotaPct, 90);

  // A new member's total share is inherited by pools without an override (Claude: 10 + 90 + 10 > 100).
  assert.equal((await req(`/api/admin/members/${mgr.member.id}`, { method: 'PATCH', body: { quotaPct: 40 } })).status, 200);
  const inherited = await req('/api/admin/members', { method: 'POST', body: { name: 'Kid', quotaPct: 10 } });
  assert.equal(inherited.status, 400);
  assert.equal((await inherited.json()).quotaScope, 'thirdParty');
  const kidRes = await req('/api/admin/members', { method: 'POST', body: { name: 'Kid', quotaPct: 10, quotaPct3p: 0 } });
  assert.equal(kidRes.status, 201);
  const kid = await kidRes.json();

  // Batch update that only sends quotaPct keeps the stored pool overrides.
  const batch = await req('/api/admin/members/quotas', {
    method: 'PUT',
    body: { items: [{ id: mgr.member.id, quotaPct: 45 }, { id: mate.member.id, quotaPct: 45 }, { id: kid.member.id, quotaPct: 10 }] },
  });
  assert.equal(batch.status, 200);
  assert.deepEqual((await batch.json()).pinnedSums, { total: 100, gemini: 100, thirdParty: 100 });
  const overview = (await (await req('/api/admin/overview')).json()).members;
  const kidRow = overview.find((m) => m.id === kid.member.id);
  assert.equal(kidRow.quota_pct_3p, 0);
  assert.equal(kidRow.effective_quota_pct_3p, 0);
  assert.equal(kidRow.effective_quota_pct_gemini, 10);
  assert.equal(overview.find((m) => m.id === mgr.member.id).effective_quota_pct_3p, 10);

  // Clearing an override (null) falls back to the overall share.
  assert.equal((await req(`/api/admin/members/${mate.member.id}`, { method: 'PATCH', body: { quotaPct3p: null } })).status, 200);
  const afterClear = (await (await req('/api/admin/overview')).json()).members.find((m) => m.id === mate.member.id);
  assert.equal(afterClear.quota_pct_3p, null);
  assert.equal(afterClear.effective_quota_pct_3p, 45);

  // Tie on 0% used: the top-level share prefers the enabled pool, so a Gemini-0% member does not look web-only.
  assert.equal((await req(`/api/admin/members/${kid.member.id}`, { method: 'PATCH', body: { quotaPctGemini: 0, quotaPct3p: 10 } })).status, 200);
  const kidBoardRow = (await (await req('/api/board?period=7d')).json()).members.find((m) => m.id === kid.member.id);
  assert.equal(kidBoardRow.subscriptionUsage.gemini.quotaPct, 0);
  assert.equal(kidBoardRow.subscriptionUsage.thirdParty.quotaPct, 10);
  assert.equal(kidBoardRow.quotaPct, 10);
  assert.equal(kidBoardRow.isAutoQuota, false);
});

test('unlimited subscription pools: usage stays visible but never over / alerted / auto-locked, including 0%-share members', async (t) => {
  const { normalizeUnlimitedQuotaPools } = await import('../packages/server-core/src/stats.mjs');
  assert.deepEqual(normalizeUnlimitedQuotaPools(['x', 'thirdParty', 'thirdParty']), ['thirdParty']);
  assert.deepEqual(normalizeUnlimitedQuotaPools('thirdParty'), []);

  const db = createSqliteAdapter(':memory:');
  t.after(() => db.close());
  const clock = Date.UTC(2026, 11, 14, 12, 0, 0);
  const weeklyResetAt = clock + 5 * 24 * 3_600_000;
  const curHour = Math.floor(clock / 3_600_000) * 3_600_000;
  const app = createApp({ db, adminKey: 'adm-unl-secret', publicBaseUrl: 'https://unl.example.com', nowFn: () => clock });
  const req = (path, { method = 'GET', body, token } = {}) =>
    app(
      new Request(`https://unl.example.com${path}`, {
        method,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : { 'X-Admin-Key': 'adm-unl-secret' }),
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );
  const create = async (body) => (await req('/api/admin/members', { method: 'POST', body })).json();
  const mgr = await create({ name: 'Mgr', role: 'manager', quotaPct: 50 });
  const kid = await create({ name: 'Kid', quotaPct: 50 });
  const zero = await create({ name: 'Zero', quotaPct: 0 });
  assert.equal((await req('/api/admin/settings', { method: 'PATCH', body: { overQuotaAction: 'auto-lock' } })).status, 200);

  const sync = async (member, deviceId, buckets, subscriptionQuota) => {
    const res = await req('/api/sync', {
      method: 'POST',
      token: member.token,
      body: {
        usageThroughAt: clock,
        syncedAt: clock,
        lookbackDays: 31,
        odometer: { dbFiles: 1, allTimeSteps: 30, allTimeTokens: 20_000_000 },
        deviceId,
        buckets: buckets.map(([model, inputTokens, steps]) => ({ hourMs: curHour, source: 'desktop', model, inputTokens, outputTokens: 0, cacheReadTokens: 0, steps })),
        ...(subscriptionQuota ? { subscriptionQuota } : {}),
      },
    });
    assert.equal(res.status, 200);
  };
  // Claude pool 72% consumed: Kid 10M of 12M tokens -> 60% of pool vs 50% share (120%), Zero 12% on a 0% share.
  await sync(kid, 'dev_kid', [['Gemini 4 Neon', 1_000_000, 5], ['Claude Opus 5.5', 10_000_000, 20]]);
  await sync(zero, 'dev_zero', [['Claude Opus 5.5', 2_000_000, 10]]);
  await sync(mgr, 'dev_mgr', [['Gemini 4 Neon', 1_000_000, 5]], {
    planTier: 'Google AI Ultra',
    observedAt: clock,
    buckets: {
      'gemini-weekly': { remainingFraction: 0.964, resetTime: new Date(weeklyResetAt).toISOString() },
      '3p-weekly': { remainingFraction: 0.28, resetTime: new Date(weeklyResetAt).toISOString() },
    },
  });
  const rows = async () => {
    const board = await (await req('/api/board?period=7d')).json();
    return { board, kidRow: board.members.find((m) => m.id === kid.member.id), zeroRow: board.members.find((m) => m.id === zero.member.id) };
  };

  // Baseline: Claude over locks Kid's Claude pool only, and fully locks the 0%-share member.
  let { board, kidRow, zeroRow } = await rows();
  assert.equal(kidRow.subscriptionUsage.thirdParty.status, 'over');
  assert.equal(kidRow.subscriptionUsage.thirdParty.quotaUsedPct, 120);
  assert.equal(kidRow.lock.locked, true);
  assert.deepEqual(kidRow.lock.lockedPools, ['thirdParty']);
  assert.equal(zeroRow.quotaStatus, 'over');
  assert.equal(zeroRow.lock.locked, true);
  assert.equal(board.summary.overQuotaCount, 2);

  // Settings validation: arrays only, normalized to known pools.
  assert.equal((await req('/api/admin/settings', { method: 'PATCH', body: { unlimitedQuotaPools: 'thirdParty' } })).status, 400);
  const saved = await (await req('/api/admin/settings', { method: 'PATCH', body: { unlimitedQuotaPools: ['x', 'thirdParty', 'thirdParty'] } })).json();
  assert.deepEqual(saved.settings.unlimitedQuotaPools, ['thirdParty']);

  // Claude unlimited: usage still reported, but no over / lock for anyone; Gemini keeps being judged.
  ({ board, kidRow, zeroRow } = await rows());
  assert.equal(kidRow.subscriptionUsage.thirdParty.unlimited, true);
  assert.equal(kidRow.subscriptionUsage.thirdParty.memberPoolPct, 60);
  assert.equal(kidRow.subscriptionUsage.thirdParty.status, 'ok');
  assert.equal(kidRow.subscriptionUsage.thirdParty.quotaUsedPct, null);
  assert.equal(kidRow.subscriptionUsage.gemini.unlimited, false);
  assert.equal(kidRow.limitingQuotaPool, 'gemini');
  assert.equal(kidRow.quotaStatus, 'ok');
  assert.equal(kidRow.lock.locked, false);
  assert.equal(zeroRow.subscriptionUsage.thirdParty.memberPoolPct, 12);
  assert.equal(zeroRow.quotaStatus, 'ok');
  assert.equal(zeroRow.lock.locked, false);
  assert.equal(board.summary.overQuotaCount, 0);

  // Both pools unlimited: members are simply ok with no limiting pool.
  await req('/api/admin/settings', { method: 'PATCH', body: { unlimitedQuotaPools: ['gemini', 'thirdParty'] } });
  ({ kidRow } = await rows());
  assert.equal(kidRow.quotaStatus, 'ok');
  assert.equal(kidRow.quotaUsedPct, 0);
  assert.equal(kidRow.limitingQuotaPool, null);
  assert.equal(kidRow.lock.locked, false);

  // Turning it off restores the original judgement.
  await req('/api/admin/settings', { method: 'PATCH', body: { unlimitedQuotaPools: [] } });
  ({ kidRow } = await rows());
  assert.equal(kidRow.subscriptionUsage.thirdParty.status, 'over');
  assert.deepEqual(kidRow.lock.lockedPools, ['thirdParty']);

  const html = renderDashboardHtml();
  assert.match(html, /id="setUnlimitedClaude"/);
  assert.match(html, /unlimitedQuotaPools/);
});

test('combined #23 + #24 + #25 interactions: per-pool alert shares under full-sync, unlimited quotaWindows tag, dual-unlimited ∞ display, and pool-only batch PATCH', async (t) => {
  const db = createSqliteAdapter(':memory:');
  t.after(() => db.close());
  await ensureSchema(db);
  const now = Date.UTC(2026, 11, 14, 15, 0, 0);

  // 1. #23 + #25: per-pool shares (Gemini 50% provisional over, Claude 10% confirmed over) with autoLockRequireFullSync=true
  //    Each alert must carry its own pool's quotaPct (50% for Gemini, 10% for Claude), not the limiting pool's 10% for both!
  const settings = { boardTitle: 'Combo', overQuotaAction: 'auto-lock', autoLockRequireFullSync: true };
  const gemini = {
    poolKey: 'gemini', available: true, status: 'over', provisional: true, pendingMembers: ['Peer'],
    quotaPct: 50, isAutoQuota: false, unlimited: false,
    memberUsd: 25, memberPoolPct: 60, quotaUsedPct: 120, resetAt: now + 3 * 86_400_000,
  };
  const thirdParty = {
    poolKey: 'thirdParty', available: true, status: 'over', provisional: false, pendingMembers: [],
    quotaPct: 10, isAutoQuota: false, unlimited: false,
    memberUsd: 15, memberPoolPct: 15, quotaUsedPct: 150, resetAt: now + 2 * 86_400_000,
  };
  const lock = evaluateMemberLockState({
    member: { role: 'member' },
    settings,
    quotaMode: 'subscription',
    quotaStatus: 'over',
    quotaProvisional: true,
    quotaPct: 10,
    subscriptionUsage: { gemini, thirdParty },
    now,
  });
  assert.deepEqual(lock.lockedPools, ['thirdParty']);
  assert.deepEqual(lock.deferredPools, ['gemini']);

  await maybeAlertMemberQuotaThresholds({
    db,
    settings,
    now,
    targetMembers: [{
      id: 'bob', name: 'Bob', quotaStatus: 'over', quotaProvisional: true, quotaPct: 10,
      limitingQuotaPool: 'thirdParty', poolUsedPct: 15, quotaUsedPct: 150,
      subscriptionUsage: { gemini, thirdParty }, lock,
    }],
    todayBoard: { summary: { quotaMode: 'subscription', subscriptionPools: { gemini, thirdParty } } },
  });
  const alerts = await db.all('SELECT alert_key, summary FROM alert_log ORDER BY alert_key');
  assert.equal(alerts.length, 2);
  assert.match(alerts[0].summary, /Gemini.*占总池 60% \/ 份额 50%/, 'Gemini provisional alert must use Gemini share 50%, not Claude 10%');
  assert.match(alerts[1].summary, /Claude.*已消耗总池 15% \/ 限额 10%/, 'Claude confirmed alert must use Claude share 10%');

  // 2. #23 + #24 + #25: Gemini 0% (provisional over) + Claude unlimited under autoLockRequireFullSync=true
  //    Claude stays open/ok; Gemini defers instead of locking while peers are unsynced.
  const zeroGemUnlimitedClaude = evaluateMemberLockState({
    member: { role: 'member' },
    settings,
    quotaMode: 'subscription',
    quotaStatus: 'over',
    quotaProvisional: true,
    quotaPct: 0,
    subscriptionUsage: {
      gemini: { ...gemini, quotaPct: 0, memberPoolPct: 5, quotaUsedPct: 105 },
      thirdParty: { ...thirdParty, status: 'ok', unlimited: true, quotaUsedPct: null },
    },
    now,
  });
  assert.equal(zeroGemUnlimitedClaude.locked, false);
  assert.equal(zeroGemUnlimitedClaude.deferred, true);
  assert.deepEqual(zeroGemUnlimitedClaude.deferredPools, ['gemini']);

  // 3. #24 quotaWindows tags unlimited weekly windows so pending banners skip them,
  //    and #23 PUT /api/admin/members/quotas with only pool overrides preserves existing quota_pct!
  const appDb = createSqliteAdapter(':memory:');
  t.after(() => appDb.close());
  const curHour = Math.floor(now / 3_600_000) * 3_600_000;
  const app = createApp({ db: appDb, adminKey: 'combo-key', publicBaseUrl: 'https://combo.example.test', nowFn: () => now });
  const req = (path, { method = 'GET', body, token } = {}) =>
    app(new Request(`https://combo.example.test${path}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : { 'X-Admin-Key': 'combo-key' }),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    }));

  const mgr = await (await req('/api/admin/members', { method: 'POST', body: { name: 'Mgr', role: 'manager', quotaPct: 60 } })).json();
  const peer = await (await req('/api/admin/members', { method: 'POST', body: { name: 'Peer', quotaPct: 40 } })).json();

  // Batch update sending only quotaPctGemini must preserve Mgr's stored quota_pct (60)
  const poolOnlyBatch = await req('/api/admin/members/quotas', {
    method: 'PUT',
    body: { items: [{ id: mgr.member.id, quotaPctGemini: 30 }] },
  });
  assert.equal(poolOnlyBatch.status, 200);
  const ovMembers = (await (await req('/api/admin/overview')).json()).members;
  const mgrOv = ovMembers.find((m) => m.id === mgr.member.id);
  assert.equal(mgrOv.quota_pct, 60, 'pool-only batch update must preserve stored total quota_pct');
  assert.equal(mgrOv.quota_pct_gemini, 30);

  // Unlimited weekly pool marks its quotaWindow with unlimited=true (peer unsynced -> pending window tagged unlimited)
  await req('/api/admin/settings', { method: 'PATCH', body: { unlimitedQuotaPools: ['gemini', 'thirdParty'] } });
  await req('/api/sync', {
    method: 'POST',
    token: mgr.token,
    body: {
      deviceId: 'dev_mgr',
      syncedAt: now,
      usageThroughAt: now,
      lookbackDays: 31,
      odometer: { dbFiles: 1, allTimeSteps: 10, allTimeTokens: 2_000_000 },
      buckets: [{ hourMs: curHour, source: 'cli', model: 'Claude Opus 5.5', inputTokens: 2_000_000, outputTokens: 0, cacheReadTokens: 0, steps: 10 }],
      subscriptionQuota: {
        observedAt: now,
        buckets: {
          'gemini-weekly': { remainingFraction: 0.9, resetTime: new Date(now + 4 * 86_400_000).toISOString() },
          '3p-weekly': { remainingFraction: 0.8, resetTime: new Date(now + 4 * 86_400_000).toISOString() },
        },
      },
    },
  });
  const board = await (await req('/api/board?period=7d')).json();
  const weeklyWins = board.summary.quotaWindows.filter((w) => String(w.pool).endsWith('-weekly'));
  assert.equal(weeklyWins.length, 2);
  assert.ok(weeklyWins.every((w) => w.unlimited === true), 'unlimited weekly windows must carry unlimited=true so pending banners skip them');

  // Verify dashboard script handles dual-unlimited ∞ display and skips w.unlimited pending banners
  const html = renderDashboardHtml();
  assert.ok(html.includes("avail.every((p) => p.unlimited)) return '∞'"));
  assert.ok(html.includes('!w.unlimited'));
  assert.ok(html.includes('ADMIN_QUOTA_SCOPES'));
  assert.ok(html.includes('data-batch-scope'));
  assert.ok(html.includes('batchClearOverridesChk'));
  assert.ok(html.includes('const pQuota = pObj.quotaPct ?? qPct;'));
  assert.ok(html.includes('const pLim = pObj?.quotaPct ?? me.quotaPct;'));
});

test('audit regressions (#2-#6): hosted fork upgrade re-baseline, 0%-pool coverage isolation, confirmed cross-pool alerts, over-vs-warn tie-break, and unlimited unavailable pool lock', async (t) => {
  const { assessQuotaWindows } = await import('../packages/server-core/src/usage-coverage.mjs');
  const { computeSubscriptionQuotaAllocation } = await import('../packages/server-core/src/stats/quota-reconcile.mjs');
  const { evaluateMemberLockState } = await import('../packages/server-core/src/stats/caps-lock.mjs');
  const { maybeAlertMemberQuotaThresholds } = await import('../packages/server-core/src/quota-alerts.mjs');

  let now = Date.UTC(2026, 11, 13, 12, 30, 0);
  const curHour = Math.floor(now / 3_600_000) * 3_600_000;
  const resetAt = now + 5 * 86_400_000;

  // 1. Finding #4: Member with Gemini=50% / Claude=0% using ONLY Gemini must NOT stall Claude coverage!
  const covRes = assessQuotaWindows({
    quota: {
      configured: true,
      observedAt: now,
      gemini: { weeklyPct: 80, weeklyResetAt: resetAt },
      thirdParty: { weeklyPct: 50, weeklyResetAt: resetAt },
    },
    changes: [],
    devices: [
      { member_id: 'alice', device_id: 'dev_a', last_seen_at: now - 600_000, through_at: now - 600_000 },
      { member_id: 'bob', device_id: 'dev_b', last_seen_at: now, through_at: now },
    ],
    members: [
      { id: 'alice', name: 'Alice', active: 1 },
      { id: 'bob', name: 'Bob', active: 1 },
    ],
    buckets: [
      { member_id: 'alice', device_id: 'dev_a', bucket_hour_ms: curHour, model: 'Gemini 4 Hydrogen', input_tokens: 1_000_000, output_tokens: 100_000, cache_read_tokens: 0, steps: 20, est_usd: 2.25 },
      { member_id: 'bob', device_id: 'dev_b', bucket_hour_ms: curHour, model: 'Claude Opus 4.6', input_tokens: 1_000_000, output_tokens: 100_000, cache_read_tokens: 0, steps: 20, est_usd: 10 },
    ],
    classify: (m) => (String(m).includes('Claude') ? 'thirdParty' : 'gemini'),
    costOf: (b) => b.est_usd,
    now,
    quotasByPool: {
      gemini: new Map([['alice', { quotaPct: 50 }], ['bob', { quotaPct: 50 }]]),
      thirdParty: new Map([['alice', { quotaPct: 0 }], ['bob', { quotaPct: 100 }]]),
    },
  });
  assert.equal(covRes['3p-weekly'].info.status, 'ready', '0%-Claude member using only Gemini must not stall Claude coverage');
  assert.deepEqual(covRes['3p-weekly'].info.uncoveredMembers, []);
  assert.equal(covRes['gemini-weekly'].info.status, 'pending', 'Alice still counts for Gemini coverage where she has 50% share');

  // 2. Finding #5: 100.04% over (display 100) on smaller pool must beat 100.0% warn (display 100) on larger pool!
  //    Gemini pool consumed = 40%; Bob's weight = 5002 / 10000 -> rawMemberPoolPct = 20.008% / 20% = 100.04% (over, roundPct=100).
  const tieAlloc = computeSubscriptionQuotaAllocation({
    masterSubscriptionQuota: {
      configured: true,
      observedAt: now,
      gemini: { weeklyPct: 60, weeklyResetAt: resetAt },
      thirdParty: { weeklyPct: 40, weeklyResetAt: resetAt }, // 60% consumed -> Bob 100% weight -> 60 / 60 = 100.0% (warn, roundPct=100)
    },
    buckets: [
      { member_id: 'bob', device_id: 'dev_b', bucket_hour_ms: curHour, model: 'Gemini 4 Hydrogen', input_tokens: 5_002_000, output_tokens: 0, cache_read_tokens: 0, steps: 50, est_usd: 5.002 },
      { member_id: 'alice', device_id: 'dev_a', bucket_hour_ms: curHour, model: 'Gemini 4 Hydrogen', input_tokens: 4_998_000, output_tokens: 0, cache_read_tokens: 0, steps: 50, est_usd: 4.998 },
      { member_id: 'bob', device_id: 'dev_b', bucket_hour_ms: curHour, model: 'Claude Opus 4.6', input_tokens: 1_000_000, output_tokens: 0, cache_read_tokens: 0, steps: 10, est_usd: 5 },
    ],
    membersRaw: [
      { id: 'alice', name: 'Alice', active: 1 },
      { id: 'bob', name: 'Bob', active: 1 },
    ],
    devices: [
      { member_id: 'alice', device_id: 'dev_a', last_seen_at: now, through_at: now },
      { member_id: 'bob', device_id: 'dev_b', last_seen_at: now, through_at: now },
    ],
    quotasByPool: {
      gemini: new Map([['alice', { quotaPct: 80, isAutoQuota: false }], ['bob', { quotaPct: 20, isAutoQuota: false }]]),
      thirdParty: new Map([['alice', { quotaPct: 40, isAutoQuota: false }], ['bob', { quotaPct: 60, isAutoQuota: false }]]),
    },
    settings: { warnPct: 80 },
    now,
  });
  const tieBob = tieAlloc.byMemberId.get('bob');
  assert.equal(tieBob.gemini.status, 'over');
  assert.equal(tieBob.gemini.quotaUsedPct, 100);
  assert.equal(tieBob.thirdParty.status, 'warn');
  assert.equal(tieBob.thirdParty.quotaUsedPct, 100);
  assert.equal(tieBob.limitingPool, 'gemini', 'over pool must take precedence over warn pool even when rounded quotaUsedPct ties at 100');
  assert.equal(tieBob.quotaStatus, 'over');

  // 3. Finding #6: Unlimited Gemini with gauge unavailable + Claude over -> scoped Claude lock (NOT full lock!)
  const unavailUnlimLock = evaluateMemberLockState({
    member: { role: 'member' },
    settings: { overQuotaAction: 'auto-lock', autoLockRequireFullSync: false },
    quotaMode: 'subscription',
    quotaStatus: 'over',
    quotaProvisional: false,
    quotaPct: 20,
    subscriptionUsage: {
      gemini: { poolKey: 'gemini', available: false, unlimited: true, status: 'ok', quotaPct: 50 },
      thirdParty: { poolKey: 'thirdParty', available: true, unlimited: false, status: 'over', provisional: false, pendingMembers: [], quotaPct: 20, memberPoolPct: 30, quotaUsedPct: 150, resetAt },
    },
    now,
  });
  assert.equal(unavailUnlimLock.locked, true);
  assert.deepEqual(unavailUnlimLock.lockedPools, ['thirdParty'], 'unavailable unlimited Gemini pool must keep Gemini unlocked');
  assert.deepEqual(unavailUnlimLock.poolQuota, { poolKey: 'thirdParty', quotaPct: 20, poolUsedPct: 30, quotaUsedPct: 150 });

  // 4. Finding #3: Confirmed Claude auto-lock & webhook alert must NOT be swallowed when Gemini has coverage lag!
  const alertDb = createSqliteAdapter(':memory:');
  t.after(() => alertDb.close());
  await ensureSchema(alertDb);
  const crossAlloc = computeSubscriptionQuotaAllocation({
    masterSubscriptionQuota: {
      configured: true,
      observedAt: now,
      gemini: { weeklyPct: 85, weeklyResetAt: resetAt },
      thirdParty: { weeklyPct: 50, weeklyResetAt: resetAt },
    },
    buckets: [
      { member_id: 'alice', device_id: 'dev_a', bucket_hour_ms: curHour, model: 'Gemini 4 Hydrogen', input_tokens: 1_000_000, output_tokens: 0, cache_read_tokens: 0, steps: 5, est_usd: 1.5 },
      { member_id: 'bob', device_id: 'dev_b', bucket_hour_ms: curHour, model: 'Claude Opus 4.6', input_tokens: 2_000_000, output_tokens: 0, cache_read_tokens: 0, steps: 20, est_usd: 10 },
    ],
    membersRaw: [
      { id: 'alice', name: 'Alice', active: 1 },
      { id: 'bob', name: 'Bob', active: 1 },
    ],
    devices: [
      { member_id: 'alice', device_id: 'dev_a', last_seen_at: now - 600_000, through_at: now - 600_000 },
      { member_id: 'bob', device_id: 'dev_b', last_seen_at: now, through_at: now },
    ],
    quotasByPool: {
      gemini: new Map([['alice', { quotaPct: 50, isAutoQuota: false }], ['bob', { quotaPct: 50, isAutoQuota: false }]]),
      thirdParty: new Map([['alice', { quotaPct: 0, isAutoQuota: false }], ['bob', { quotaPct: 30, isAutoQuota: false }]]),
    },
    settings: { warnPct: 80 },
    now,
  });
  const crossBob = crossAlloc.byMemberId.get('bob');
  assert.equal(crossBob.limitingPool, 'thirdParty');
  assert.equal(crossBob.provisional, false, 'confirmed Claude overage must not be marked provisional due to Gemini coverage lag');
  const crossLock = evaluateMemberLockState({
    member: { role: 'member' },
    settings: { overQuotaAction: 'auto-lock', autoLockRequireFullSync: false },
    quotaMode: 'subscription',
    quotaStatus: crossBob.quotaStatus,
    quotaProvisional: crossBob.provisional,
    quotaPct: crossBob.quotaPct,
    subscriptionUsage: crossBob,
    now,
  });
  assert.equal(crossLock.locked, true);
  assert.equal(crossLock.provisional, undefined);
  assert.deepEqual(crossLock.lockedPools, ['thirdParty']);
  await maybeAlertMemberQuotaThresholds({
    db: alertDb,
    settings: { boardTitle: 'Test', overQuotaAction: 'auto-lock', autoLockRequireFullSync: false },
    now,
    targetMembers: [{
      id: 'bob',
      name: 'Bob',
      quotaStatus: crossBob.quotaStatus,
      quotaProvisional: true, // Even if caller passes stale true, per-pool check still fires confirmed Claude lock alert!
      quotaPct: crossBob.quotaPct,
      limitingQuotaPool: crossBob.limitingPool,
      poolUsedPct: crossBob.poolUsedPct,
      quotaUsedPct: crossBob.quotaUsedPct,
      subscriptionUsage: crossBob,
      lock: crossLock,
    }],
    todayBoard: { summary: { quotaMode: 'subscription', subscriptionPools: crossAlloc.pools } },
  });
  const sentAlerts = await alertDb.all('SELECT alert_key, summary FROM alert_log');
  assert.equal(sentAlerts.length, 1);
  assert.match(sentAlerts[0].summary, /Claude.*暂停该成员的 Claude/);

  // 5. Finding #2: Upgrading <=0.7.7 -> >=0.7.8 with forked t3code buckets cleanly re-baselines without false tamper alerts!
  const upgDb = createSqliteAdapter(':memory:');
  t.after(() => upgDb.close());
  const upgApp = createApp({ db: upgDb, adminKey: 'upg-key', publicBaseUrl: 'https://upg.example.test', nowFn: () => now });
  const upgReq = (path, { method = 'GET', body, token } = {}) =>
    upgApp(new Request(`https://upg.example.test${path}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : { 'X-Admin-Key': 'upg-key' }),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    }));
  const devUser = await (await upgReq('/api/admin/members', { method: 'POST', body: { name: 'T3User', quotaPct: 50 } })).json();

  // Seed inflated pre-0.7.8 t3code sync in the CURRENT hour (200 steps across 4 DBs, 2 sessions of 100 steps each)
  const seed077 = await (await upgReq('/api/sync', {
    method: 'POST',
    token: devUser.token,
    body: {
      deviceId: 't3_dev_1',
      client: { kind: 'cli', version: '0.7.7' },
      syncMode: 'full',
      syncedAt: now,
      usageThroughAt: now,
      lookbackDays: 31,
      odometer: { dbFiles: 4, allTimeSteps: 200, allTimeTokens: 10_000_000 },
      sessionWatermarks: [
        { id: 'aaaaaaaa1111', steps: 100, tokens: 5_000_000, lastTsMs: now },
        { id: 'bbbbbbbb2222', steps: 100, tokens: 5_000_000, lastTsMs: now },
      ],
      buckets: [
        { hourMs: curHour, source: 't3code', model: 'Gemini 4 Hydrogen', inputTokens: 6_000_000, outputTokens: 200_000, cacheReadTokens: 3_800_000, steps: 200 },
      ],
    },
  })).json();
  assert.equal(seed077.ok, true);

  // Upgrade to 0.7.8: same 4 DBs, deduplicated to 110 steps (parent=100, fork=10) in the CURRENT hour!
  now += 60_000;
  const upg078 = await (await upgReq('/api/sync', {
    method: 'POST',
    token: devUser.token,
    body: {
      deviceId: 't3_dev_1',
      client: { kind: 'cli', version: '0.7.8' },
      syncMode: 'delta',
      syncedAt: now,
      usageThroughAt: now,
      lookbackDays: 31,
      odometer: { dbFiles: 4, allTimeSteps: 110, allTimeTokens: 5_500_000 },
      sessionWatermarks: [
        { id: 'aaaaaaaa1111', steps: 100, tokens: 5_000_000, lastTsMs: now },
        { id: 'bbbbbbbb2222', steps: 10, tokens: 500_000, lastTsMs: now },
      ],
      buckets: [
        { hourMs: curHour, source: 't3code', model: 'Gemini 4 Hydrogen', inputTokens: 3_300_000, outputTokens: 110_000, cacheReadTokens: 2_090_000, steps: 110 },
      ],
    },
  })).json();
  assert.equal(upg078.integrityBlocked, 0, '0.7.7->0.7.8 t3code dedup upgrade must not report integrityBlocked');
  assert.equal(upg078.blockingIntegrityBlocked, 0);
  assert.equal(upg078.usageThroughAt, now, 'dedup upgrade must not withhold usageThroughAt or cause 15m backoff');
  const intAfterUpgrade = await upgDb.all('SELECT kind FROM integrity_events');
  assert.deepEqual(intAfterUpgrade, [], 'no false bucket.rollback, odometer.shrink, or session.wipe alerts on upgrade');
  const rebaselinedRow = await upgDb.get('SELECT steps FROM usage_buckets WHERE member_id = ? AND source = ?', [devUser.member.id, 't3code']);
  assert.equal(rebaselinedRow.steps, 110, 'inflated t3code bucket is safely re-baselined when dbFiles did not shrink');

  // Subsequent genuine turn in the SAME hour (110 -> 115 steps) stays completely clean!
  now += 60_000;
  const followUp = await (await upgReq('/api/sync', {
    method: 'POST',
    token: devUser.token,
    body: {
      deviceId: 't3_dev_1',
      client: { kind: 'cli', version: '0.7.8' },
      syncMode: 'delta',
      syncedAt: now,
      usageThroughAt: now,
      lookbackDays: 31,
      odometer: { dbFiles: 4, allTimeSteps: 115, allTimeTokens: 5_750_000 },
      sessionWatermarks: [
        { id: 'aaaaaaaa1111', steps: 100, tokens: 5_000_000, lastTsMs: now },
        { id: 'bbbbbbbb2222', steps: 15, tokens: 750_000, lastTsMs: now },
      ],
      buckets: [
        { hourMs: curHour, source: 't3code', model: 'Gemini 4 Hydrogen', inputTokens: 3_450_000, outputTokens: 115_000, cacheReadTokens: 2_185_000, steps: 115 },
      ],
    },
  })).json();
  assert.equal(followUp.integrityBlocked, 0);
  assert.equal(followUp.usageThroughAt, now);
  assert.deepEqual(await upgDb.all('SELECT kind FROM integrity_events'), []);

  // Security guard: deleting DB files while upgrading <=0.7.7 -> 0.7.8 MUST NOT re-baseline buckets and MUST still flag odometer.shrink!
  const devUser2 = await (await upgReq('/api/admin/members', { method: 'POST', body: { name: 'T3DeleteUser', quotaPct: 20 } })).json();
  await upgReq('/api/sync', {
    method: 'POST',
    token: devUser2.token,
    body: {
      deviceId: 't3_dev_del',
      client: { kind: 'cli', version: '0.7.7' },
      syncMode: 'full',
      syncedAt: now,
      usageThroughAt: now,
      lookbackDays: 31,
      odometer: { dbFiles: 5, allTimeSteps: 200, allTimeTokens: 10_000_000 },
      buckets: [
        { hourMs: curHour, source: 't3code', model: 'Gemini 4 Hydrogen', inputTokens: 6_000_000, outputTokens: 200_000, cacheReadTokens: 3_800_000, steps: 200 },
      ],
    },
  });
  now += 60_000;
  await upgReq('/api/sync', {
    method: 'POST',
    token: devUser2.token,
    body: {
      deviceId: 't3_dev_del',
      client: { kind: 'cli', version: '0.7.8' },
      syncMode: 'delta',
      syncedAt: now,
      usageThroughAt: now,
      lookbackDays: 31,
      odometer: { dbFiles: 2, allTimeSteps: 50, allTimeTokens: 2_500_000 },
      buckets: [
        { hourMs: curHour, source: 't3code', model: 'Gemini 4 Hydrogen', inputTokens: 1_500_000, outputTokens: 50_000, cacheReadTokens: 950_000, steps: 50 },
      ],
    },
  });
  const preservedRow = await upgDb.get('SELECT steps FROM usage_buckets WHERE member_id = ? AND source = ?', [devUser2.member.id, 't3code']);
  assert.equal(preservedRow.steps, 200, 'deleting DB files during upgrade must preserve MAX() high-water mark');
  const delEvents = await upgDb.all('SELECT kind FROM integrity_events WHERE member_id = ?', [devUser2.member.id]);
  assert.ok(delEvents.some((e) => e.kind === 'odometer.shrink'), 'deleting DB files during upgrade must still trigger odometer.shrink');
});

test('Issue #29: unattributed subscription drops separate unattributedPct, protect honest members from false auto-lock, and self-heal on backfill', async (t) => {
  const { computeSubscriptionQuotaAllocation } = await import('../packages/server-core/src/stats/quota-reconcile.mjs');
  const { evaluateMemberLockState } = await import('../packages/server-core/src/stats/caps-lock.mjs');

  const db = createSqliteAdapter(':memory:');
  t.after(() => db.close());
  let now = Date.UTC(2026, 11, 10, 12, 0, 0);
  const resetWk = now + 5 * 86_400_000;
  const resetWkIso = new Date(resetWk).toISOString();
  const webhooks = [];
  const app = createApp({
    db,
    adminKey: 'issue29-key',
    publicBaseUrl: 'https://issue29.example.test',
    nowFn: () => now,
    fetchFn: async (_url, init) => {
      webhooks.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });
  const req = (path, { method = 'GET', body, token } = {}) =>
    app(
      new Request(`https://issue29.example.test${path}`, {
        method,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : { 'X-Admin-Key': 'issue29-key' }),
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );

  await req('/api/admin/settings', {
    method: 'PATCH',
    body: {
      overQuotaAction: 'auto-lock',
      autoLockRequireFullSync: false,
      webhookUrl: 'https://hooks.example.test/feishu',
      webhookType: 'generic',
    },
  });

  // 4-member Google AI Ultra family, 25% share each
  const mA = await (await req('/api/admin/members', { method: 'POST', body: { name: 'MemberA', role: 'manager', quotaPct: 25 } })).json();
  const mB = await (await req('/api/admin/members', { method: 'POST', body: { name: 'MemberB', quotaPct: 25 } })).json();
  const mC = await (await req('/api/admin/members', { method: 'POST', body: { name: 'MemberC', quotaPct: 25 } })).json();
  const mD = await (await req('/api/admin/members', { method: 'POST', body: { name: 'MemberD', quotaPct: 25 } })).json();

  const syncMember = async (m, devId, buckets = [], subQuota = null) =>
    (
      await req('/api/sync', {
        method: 'POST',
        token: m.token,
        body: {
          deviceId: devId,
          client: { kind: 'cli', version: '0.7.8' },
          syncMode: 'full',
          syncedAt: now,
          usageThroughAt: now,
          lookbackDays: 31,
          odometer: { dbFiles: 3, allTimeSteps: 100, allTimeTokens: 5_000_000 },
          buckets,
          ...(subQuota ? { subscriptionQuota: subQuota } : {}),
        },
      })
    ).json();

  // Day 1 starts with a partial report below Claude's $4.644 floor for 25.8% consumed.
  const day1Hour = Math.floor(now / 3_600_000) * 3_600_000;
  const day1Usage = { hourMs: day1Hour, source: 'cli', model: 'Claude Opus 4.6',
    inputTokens: 2_000_000, outputTokens: 250_000, cacheReadTokens: 0, steps: 94 };
  await syncMember(mD, 'dev_d', [{ ...day1Usage, inputTokens: 400_000, outputTokens: 50_000, steps: 20 }]);
  await syncMember(mB, 'dev_b', []);
  await syncMember(mC, 'dev_c', []);
  await syncMember(mA, 'dev_a', [], {
    planTier: 'Google AI Ultra',
    observedAt: now,
    buckets: {
      'gemini-weekly': { remainingFraction: 0.95, resetTime: resetWkIso },
      '3p-weekly': { remainingFraction: 0.742, resetTime: resetWkIso },
    },
  });

  const boardDay1 = await (await req('/api/board?period=7d')).json();
  const dDay1 = boardDay1.members.find((m) => m.id === mD.member.id);
  assert.equal(dDay1.subscriptionUsage.thirdParty.unattributedSuspected, true);
  assert.equal(dDay1.subscriptionUsage.thirdParty.unattributedPct, 0);
  assert.equal(dDay1.subscriptionUsage.thirdParty.pendingReason, 'low-report-rate');
  assert.equal(dDay1.subscriptionUsage.thirdParty.provisional, true);
  assert.equal(dDay1.lock.locked, false, 'honest Member D must NOT be auto-locked when Ultra pool has suspected unattributed drain');
  assert.equal(dDay1.lock.deferred, true);
  assert.equal(dDay1.lock.deferReason, 'low-report-rate');
  assert.ok(!webhooks.some(w => String(w.message || '').includes('已自动在客户端暂停')));

  // The original #29 report (~$16 from 94 steps) is above the calibrated
  // Claude floor. Only the subsequent unexplained 8.3% drop is a real gap.
  await syncMember(mD, 'dev_d', [day1Usage]);
  const complete = await (await req('/api/board?period=7d')).json();
  const reported = complete.members.find(m => m.id === mD.member.id);
  assert.equal(reported.subscriptionUsage.thirdParty.memberSteps, 94);
  assert.equal(reported.subscriptionUsage.thirdParty.unattributedSuspected, false);
  assert.deepEqual(reported.lock.lockedPools, ['thirdParty']);
  const beforeGap = webhooks.length;

  // Day 3: All 4 members sync empty heartbeats (0 Claude usage today); unmonitored device burns another 8.3% (74.2% -> 65.9%).
  now += 48 * 3_600_000;
  const day3Hour = Math.floor(now / 3_600_000) * 3_600_000;
  await syncMember(mB, 'dev_b', []);
  await syncMember(mC, 'dev_c', []);
  await syncMember(mD, 'dev_d', []);
  await syncMember(mA, 'dev_a', [], {
    planTier: 'Google AI Ultra',
    observedAt: now,
    buckets: {
      'gemini-weekly': { remainingFraction: 0.95, resetTime: resetWkIso },
      '3p-weekly': { remainingFraction: 0.659, resetTime: resetWkIso },
    },
  });

  // Verify the zero-usage 8.3% drop was persisted into quota_drop_snapshots and separated from Member D!
  const dropSnaps = await db.all("SELECT id, pool, mode, drop_pct, remaining_pct FROM quota_drop_snapshots WHERE pool = 'thirdParty'");
  assert.ok(dropSnaps.some((s) => s.mode === 'unattributed' && s.drop_pct === 8.3), 'no-matching-usage drop must be persisted in quota_drop_snapshots');

  const boardDay3 = await (await req('/api/board?period=7d')).json();
  const dDay3 = boardDay3.members.find((m) => m.id === mD.member.id);
  assert.equal(boardDay3.summary.subscriptionPools.thirdParty.unattributedPct, 8.3);
  assert.equal(dDay3.subscriptionUsage.thirdParty.unattributedPct, 8.3);
  assert.equal(dDay3.subscriptionUsage.thirdParty.memberPoolPct, 25.8, 'Day 3 unattributed 8.3% drop must NOT be stacked onto Member D (stays 25.8%, not 34.1%)');
  assert.equal(dDay3.lock.locked, false, 'Member D must remain unlocked under auto-lock during unattributed drop');
  assert.equal(dDay3.lock.deferred, true);
  assert.equal(dDay3.lock.deferReason, 'unattributed');
  assert.equal(dDay3.lock.unattributedPct, 8.3);
  assert.ok(
    !webhooks.slice(beforeGap).some((w) => String(w.message || '').includes('已自动在客户端暂停')),
    'must not emit an auto-lock webhook for Member D while unattributed consumption is present',
  );

  // Day 4: Member D sends 1 tiny prompt ($1.25) and master observes a fresh 1% drop (65.9% -> 64.9%),
  // clearing live `no-matching-usage` to `ready`, yet Day 3's persisted 8.3% unattributed drop stays separated!
  now += 24 * 3_600_000;
  const day4Hour = Math.floor(now / 3_600_000) * 3_600_000;
  await syncMember(mD, 'dev_d', [
    day1Usage,
    { hourMs: day4Hour, source: 'cli', model: 'Claude Opus 4.6', inputTokens: 150_000, outputTokens: 20_000, cacheReadTokens: 0, steps: 2 },
  ]);
  await syncMember(mB, 'dev_b', []);
  await syncMember(mC, 'dev_c', []);
  await syncMember(mA, 'dev_a', [], {
    planTier: 'Google AI Ultra',
    observedAt: now,
    buckets: {
      'gemini-weekly': { remainingFraction: 0.95, resetTime: resetWkIso },
      '3p-weekly': { remainingFraction: 0.649, resetTime: resetWkIso },
    },
  });
  const boardDay4 = await (await req('/api/board?period=7d')).json();
  const dDay4 = boardDay4.members.find((m) => m.id === mD.member.id);
  const tpWinDay4 = boardDay4.summary.quotaWindows.find((w) => w.pool === '3p-weekly');
  assert.equal(tpWinDay4.reason, null, 'Day 4 prompt clears live no-matching-usage window');
  assert.equal(dDay4.subscriptionUsage.thirdParty.unattributedPct, 8.3, 'persisted Day 3 unattributed drop remains separated after later prompts');
  assert.equal(dDay4.subscriptionUsage.thirdParty.memberPoolPct, 26.8, 'attributed consumption is 35.1% - 8.3% = 26.8%, not 35.1%');
  assert.equal(dDay4.lock.locked, false);
  assert.equal(dDay4.lock.deferReason, 'unattributed');
  assert.equal(dDay4.lock.unattributedPct, 8.3);
  const dStatusDay4 = await (await req('/api/member/status', { token: mD.token })).json();
  assert.equal(dStatusDay4.lock.locked, false, '/api/member/status must match board lock state');
  assert.equal(dStatusDay4.lock.deferReason, 'unattributed');
  assert.equal(dStatusDay4.lock.unattributedPct, 8.3);
  const dDetailDay4 = await (await req(`/api/board/member/${mD.member.id}?period=7d`)).json();
  assert.equal(dDetailDay4.lock.locked, false, 'member detail must match board lock state');
  assert.equal(dDetailDay4.lock.deferReason, 'unattributed');
  assert.equal(dDetailDay4.quota.subscription.thirdParty.unattributedPct, 8.3);

  // Self-healing backfill: Member B later syncs $45 of Claude usage inside Day 3's drop window -> 8.3% resolves cleanly to 0%!
  await syncMember(mB, 'dev_b', [
    { hourMs: day3Hour, source: 'cli', model: 'Claude Opus 4.6', inputTokens: 6_000_000, outputTokens: 600_000, cacheReadTokens: 0, steps: 120 },
  ]);
  const boardHealed = await (await req('/api/board?period=7d')).json();
  const dHealed = boardHealed.members.find((m) => m.id === mD.member.id);
  const bHealed = boardHealed.members.find((m) => m.id === mB.member.id);
  assert.equal(boardHealed.summary.subscriptionPools.thirdParty.unattributedPct, 0, 'backfilling usage in the drop window must automatically clear unattributedPct');
  assert.equal(dHealed.subscriptionUsage.thirdParty.unattributedSuspected, false);
  assert.equal(dHealed.subscriptionUsage.thirdParty.status, 'ok', 'once Member B backfills, Member D drops cleanly back below 25%');
  assert.ok(dHealed.subscriptionUsage.thirdParty.memberPoolPct < 15);
  assert.ok(bHealed.subscriptionUsage.thirdParty.memberPoolPct > 20);
  assert.equal(dHealed.lock.locked, false);

  // Overlapping unattributed snapshots merge intervals without double-counting, and 0%-share violation still locks!
  const mergedAlloc = computeSubscriptionQuotaAllocation({
    masterSubscriptionQuota: {
      configured: true,
      planTier: 'Google AI Pro',
      observedAt: now,
      thirdParty: { weeklyPct: 60, weeklyResetAt: resetWk },
    },
    buckets: [
      { member_id: 'u1', device_id: 'd1', bucket_hour_ms: day1Hour, model: 'Claude Opus 4.6', input_tokens: 1_000_000, output_tokens: 100_000, cache_read_tokens: 0, steps: 15, est_usd: 7.5 },
    ],
    membersRaw: [
      { id: 'u1', name: 'ZeroMember', active: 1 },
      { id: 'u2', name: 'NormalMember', active: 1 },
    ],
    devices: [
      { member_id: 'u1', device_id: 'd1', last_seen_at: now, through_at: now },
      { member_id: 'u2', device_id: 'd2', last_seen_at: now, through_at: now },
    ],
    dropSnapshots: [
      { id: `unattr:thirdParty:${day3Hour}:${day3Hour + 600_000}`, pool: 'thirdParty', mode: 'unattributed', drop_pct: 10, remaining_pct: 60, reported_usd: 0, detected_at: day3Hour + 600_000 },
      { id: `unattr:thirdParty:${day3Hour}:${day3Hour + 900_000}`, pool: 'thirdParty', mode: 'unattributed', drop_pct: 6, remaining_pct: 62, reported_usd: 0, detected_at: day3Hour + 900_000 },
    ],
    quotasByPool: {
      gemini: new Map([['u1', { quotaPct: 50, isAutoQuota: false }], ['u2', { quotaPct: 50, isAutoQuota: false }]]),
      thirdParty: new Map([['u1', { quotaPct: 0, isAutoQuota: false }], ['u2', { quotaPct: 100, isAutoQuota: false }]]),
    },
    settings: { warnPct: 80 },
    now,
  });
  assert.equal(mergedAlloc.pools.thirdParty.unattributedPct, 10, 'overlapping [60,70] and [62,68] intervals must merge to 10%, not 16%');
  const u1Sub = mergedAlloc.byMemberId.get('u1');
  const u1Lock = evaluateMemberLockState({
    member: { role: 'member' },
    settings: { overQuotaAction: 'auto-lock', autoLockRequireFullSync: false },
    quotaMode: 'subscription',
    quotaStatus: u1Sub.quotaStatus,
    quotaProvisional: u1Sub.provisional,
    quotaPct: 0,
    subscriptionUsage: u1Sub,
    now,
  });
  assert.equal(u1Lock.locked, true, '0%-share member who directly consumed disallowed Claude pool still locks despite unattributed drops');
});

test('Issue #30: pendingCoveragePct isolates unverified offline drops, partial acute gaps separate cleanly, heavy active users still lock, and Gemini 4 Carbon pricing matches models.dev', async (t) => {
  const { lookupRates } = await import('../packages/core/src/pricing.mjs');

  // 1. Built-in fallback pricing matches models.dev (Carbon/Argon $4/$20/$0.2 > Neon $3/$15/$0.15)
  const carbonRate = lookupRates('Gemini 4 Carbon', { useLocalSources: false });
  const argonRate = lookupRates('Gemini 4 Argon', { useLocalSources: false });
  const neonRate = lookupRates('Gemini 4 Neon', { useLocalSources: false });
  assert.deepEqual([carbonRate.input, carbonRate.output, carbonRate.cacheRead], [4, 20, 0.2]);
  assert.deepEqual([argonRate.input, argonRate.output, argonRate.cacheRead], [4, 20, 0.2]);
  assert.ok(carbonRate.input > neonRate.input && carbonRate.output > neonRate.output);

  const db = createSqliteAdapter(':memory:');
  t.after(() => db.close());
  let now = Date.UTC(2026, 11, 14, 12, 0, 0);
  const resetWk = now + 5 * 86_400_000;
  const resetWkIso = new Date(resetWk).toISOString();
  const app = createApp({
    db,
    adminKey: 'issue30-key',
    publicBaseUrl: 'https://issue30.example.test',
    nowFn: () => now,
  });
  const req = (path, { method = 'GET', body, token } = {}) =>
    app(
      new Request(`https://issue30.example.test${path}`, {
        method,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : { 'X-Admin-Key': 'issue30-key' }),
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );

  await req('/api/admin/settings', { method: 'PATCH', body: { overQuotaAction: 'auto-lock', autoLockRequireFullSync: false } });
  const mA = await (await req('/api/admin/members', { method: 'POST', body: { name: 'MemberA', role: 'manager', quotaPct: 25 } })).json();
  const mB = await (await req('/api/admin/members', { method: 'POST', body: { name: 'MemberB', quotaPct: 25 } })).json();
  const mC = await (await req('/api/admin/members', { method: 'POST', body: { name: 'MemberC', quotaPct: 25 } })).json();
  const mD = await (await req('/api/admin/members', { method: 'POST', body: { name: 'MemberD', quotaPct: 25 } })).json();

  const syncMember = async (m, deviceId, buckets, subscriptionQuota = null) =>
    (
      await req('/api/sync', {
        method: 'POST',
        token: m.token,
        body: {
          deviceId,
          syncedAt: now,
          usageThroughAt: now,
          lookbackDays: 31,
          odometer: { dbFiles: 2, allTimeSteps: 200, allTimeTokens: 100_000_000 },
          buckets,
          ...(subscriptionQuota ? { subscriptionQuota } : {}),
        },
      })
    ).json();

  // 2. T0: All 4 members synced (`ready`) on Ultra Gemini weekly at 24% remaining (76% consumed).
  //    Using Gemini 4 Carbon ($4/1M input): A=$190 (23.1% -> 17.6% ok), B=$210, C=$220, D=$202.60 -> total $822.60 ($10.82/1%).
  const h0 = Math.floor(now / 3_600_000) * 3_600_000;
  await syncMember(mB, 'dev_b', [
    { hourMs: h0, source: 'cli', model: 'Gemini 4 Carbon', inputTokens: 52_500_000, outputTokens: 0, cacheReadTokens: 0, steps: 220 },
    { hourMs: h0, source: 'cli', model: 'Claude Opus 4.6', inputTokens: 16_000_000, outputTokens: 0, cacheReadTokens: 0, steps: 80 },
  ]);
  await syncMember(mC, 'dev_c', [
    { hourMs: h0, source: 'cli', model: 'Gemini 4 Carbon', inputTokens: 55_000_000, outputTokens: 0, cacheReadTokens: 0, steps: 230 },
  ]);
  await syncMember(mD, 'dev_d', [
    { hourMs: h0, source: 'cli', model: 'Gemini 4 Carbon', inputTokens: 50_650_000, outputTokens: 0, cacheReadTokens: 0, steps: 210 },
  ]);
  await syncMember(mA, 'dev_a', [
    { hourMs: h0, source: 'cli', model: 'Gemini 4 Carbon', inputTokens: 47_500_000, outputTokens: 0, cacheReadTokens: 0, steps: 200 },
    { hourMs: h0, source: 'cli', model: 'Claude Opus 4.6', inputTokens: 16_000_000, outputTokens: 0, cacheReadTokens: 0, steps: 80 },
  ], {
    planTier: 'Google AI Ultra',
    observedAt: now,
    buckets: {
      'gemini-weekly': { remainingFraction: 0.24, resetTime: resetWkIso },
      '3p-weekly': { remainingFraction: 0.80, resetTime: resetWkIso },
    },
  });
  // Confirm T0 watermark was persisted for both weekly pools
  const wmT0 = await db.get("SELECT covered_pct, covered_at, covered_usd FROM quota_pool_changes WHERE pool = 'gemini-weekly'");
  assert.equal(wmT0.covered_pct, 24);
  assert.equal(wmT0.covered_at, now);
  assert.equal(Math.round(wmT0.covered_usd * 10) / 10, 2467.8);
  const boardT0 = await (await req('/api/board?period=7d')).json();
  const aT0 = boardT0.members.find((m) => m.id === mA.member.id);
  assert.equal(aT0.subscriptionUsage.gemini.memberPoolPct, 17.6);
  assert.equal(aT0.subscriptionUsage.gemini.status, 'ok');
  assert.equal(aT0.subscriptionUsage.gemini.pendingCoveragePct, 0);

  // 3. T1 (+2h): A adds $1.37, B adds $11.63 (total +$13), C & D are offline (`coverage` lag),
  //    and Gemini weekly drops 24% -> 11% (-13%, 89% consumed).
  now += 2 * 3_600_000;
  const h1 = Math.floor(now / 3_600_000) * 3_600_000;
  await syncMember(mB, 'dev_b', [
    { hourMs: h1, source: 'cli', model: 'Gemini 4 Carbon', inputTokens: 2_907_500, outputTokens: 0, cacheReadTokens: 0, steps: 12 },
  ]);
  await syncMember(mA, 'dev_a', [
    { hourMs: h1, source: 'cli', model: 'Gemini 4 Carbon', inputTokens: 342_500, outputTokens: 0, cacheReadTokens: 0, steps: 3 },
  ], {
    planTier: 'Google AI Ultra',
    observedAt: now,
    buckets: {
      'gemini-weekly': { remainingFraction: 0.11, resetTime: resetWkIso },
      '3p-weekly': { remainingFraction: 0.80, resetTime: resetWkIso },
    },
  });

  const boardT1 = await (await req('/api/board?period=7d')).json();
  const gPoolT1 = boardT1.summary.subscriptionPools.gemini;
  const aT1 = boardT1.members.find((m) => m.id === mA.member.id);
  assert.equal(gPoolT1.pendingCoveragePct, 11, 'unexplainable 11% of the 13% offline drop must be isolated into pendingCoveragePct');
  assert.equal(gPoolT1.attributedConsumedPct, 78, 'conservation invariant: 78% attributed + 11% pending = 89% consumed');
  assert.equal(gPoolT1.unattributedPct, 0);
  assert.ok(aT1.subscriptionUsage.gemini.memberPoolPct <= 18.2, `synced idle Member A must stay near 17.6% (got ${aT1.subscriptionUsage.gemini.memberPoolPct}%, must NOT inflate to 20.6%)`);
  assert.equal(aT1.subscriptionUsage.gemini.status, 'ok', 'Member A must remain ok instead of being pushed into warn by offline peers');
  assert.equal(aT1.subscriptionUsage.gemini.pendingCoveragePct, 11);

  // 4. Anti-bypass check: while C & D are STILL offline, Member B genuinely burns $150 in h1 ->
  //    now total deltaUsd ($163) easily explains the full 13% drop -> pendingCoveragePct collapses to 0 and B auto-locks!
  await syncMember(mB, 'dev_b', [
    { hourMs: h1, source: 'cli', model: 'Gemini 4 Carbon', inputTokens: 40_407_500, outputTokens: 0, cacheReadTokens: 0, steps: 120 },
  ]);
  const boardHeavy = await (await req('/api/board?period=7d')).json();
  const bHeavy = boardHeavy.members.find((m) => m.id === mB.member.id);
  assert.equal(boardHeavy.summary.subscriptionPools.gemini.pendingCoveragePct, 0, 'real heavy spend must explain the drop and clear pendingCoveragePct');
  assert.equal(bHeavy.subscriptionUsage.gemini.status, 'over');
  assert.equal(bHeavy.lock.locked, true, 'heavy active consumer must still auto-lock even while teammates are offline');
  assert.deepEqual(bHeavy.lock.lockedPools, ['gemini']);

  // 5. Offline peers C & D come back online and sync -> coverage becomes `ready` and watermark advances to 11%!
  await syncMember(mC, 'dev_c', []);
  await syncMember(mD, 'dev_d', []);
  const wmT1Done = await db.get("SELECT covered_pct, covered_at FROM quota_pool_changes WHERE pool = 'gemini-weekly'");
  assert.equal(wmT1Done.covered_pct, 11, 'full-coverage watermark advances once offline peers sync');

  // 6. Partial-reporting acute drop (non-coverage, `reported_usd > 0` on Ultra Claude weekly):
  //    All 4 members synced, Claude weekly drops 80% -> 67% (-13%) while A reports only $1.37 (< Ultra $5.20 acute floor).
  now += 2 * 3_600_000;
  const h2 = Math.floor(now / 3_600_000) * 3_600_000;
  await syncMember(mB, 'dev_b', []);
  await syncMember(mC, 'dev_c', []);
  await syncMember(mD, 'dev_d', []);
  await syncMember(mA, 'dev_a', [
    { hourMs: h2, source: 'cli', model: 'Claude Opus 4.6', inputTokens: 274_000, outputTokens: 0, cacheReadTokens: 0, steps: 3 },
  ], {
    planTier: 'Google AI Ultra',
    observedAt: now,
    buckets: {
      'gemini-weekly': { remainingFraction: 0.11, resetTime: resetWkIso },
      '3p-weekly': { remainingFraction: 0.67, resetTime: resetWkIso },
    },
  });
  const boardAcute = await (await req('/api/board?period=7d')).json();
  const tpAcute = boardAcute.summary.subscriptionPools.thirdParty;
  assert.ok(tpAcute.unattributedPct >= 12 && tpAcute.unattributedPct <= 13, `partial-reporting Ultra acute drop must isolate unexplainable gap (got ${tpAcute.unattributedPct}%)`);
  assert.ok(tpAcute.attributedConsumedPct <= 21, 'only explainable spend should be attributed to synced members');
  // Covered watermark for 3p-weekly must NOT be poisoned by the flagged acute drop (stays at 80)
  const wm3p = await db.get("SELECT covered_pct FROM quota_pool_changes WHERE pool = '3p-weekly'");
  assert.equal(wm3p.covered_pct, 80, 'flagged acute drop must not overwrite confirmed covered_pct watermark');

  // Backfilling real usage in h2 clears the partial-reporting acute gap automatically!
  await syncMember(mC, 'dev_c', [
    { hourMs: h2, source: 'cli', model: 'Claude Opus 4.6', inputTokens: 8_000_000, outputTokens: 0, cacheReadTokens: 0, steps: 60 },
  ]);
  const boardHealed = await (await req('/api/board?period=7d')).json();
  assert.equal(boardHealed.summary.subscriptionPools.thirdParty.unattributedPct, 0, 'backfill >= minExplainUsd self-heals partial acute gap back to 0%');

  // 7. New weekly cycle reset clears covered_pct / covered_at / covered_usd cleanly
  const nextResetIso = new Date(resetWk + 7 * 86_400_000).toISOString();
  now += 2 * 3_600_000;
  await syncMember(mA, 'dev_a', [], {
    planTier: 'Google AI Ultra',
    observedAt: now,
    buckets: {
      'gemini-weekly': { remainingFraction: 0.98, resetTime: nextResetIso },
      '3p-weekly': { remainingFraction: 0.99, resetTime: nextResetIso },
    },
  });
  const wmReset = await db.get("SELECT covered_pct, covered_at, covered_usd FROM quota_pool_changes WHERE pool = 'gemini-weekly'");
  assert.equal(wmReset.covered_pct, null, 'new weekly reset cycle must clear prior covered_pct watermark');
  assert.equal(wmReset.covered_at, null);
  assert.equal(wmReset.covered_usd, null);
});

test('Issue #30 audit regressions (P1 #1-#5): same-hour watermark isolation, immediate acute sync lock/alert safety, no unattributed+pending double-count, 100%->drop preservation, and lagged observedAt', async (t) => {
  const { computeSubscriptionQuotaAllocation } = await import('../packages/server-core/src/stats/quota-reconcile.mjs');
  const { sha256Hex } = await import('../packages/server-core/src/crypto.mjs');
  const db = createSqliteAdapter(':memory:');
  t.after(() => db.close());
  let now = Date.UTC(2026, 11, 14, 12, 0, 0);
  const resetWk = now + 5 * 86_400_000;
  const resetWkIso = new Date(resetWk).toISOString();
  const webhooks = [];
  const app = createApp({
    db,
    adminKey: 'audit30-key',
    publicBaseUrl: 'https://audit30.example.test',
    nowFn: () => now,
    fetchFn: async (_url, init) => {
      webhooks.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });
  const req = (path, { method = 'GET', body, token } = {}) =>
    app(
      new Request(`https://audit30.example.test${path}`, {
        method,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : { 'X-Admin-Key': 'audit30-key' }),
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );

  await req('/api/admin/settings', {
    method: 'PATCH',
    body: { overQuotaAction: 'auto-lock', autoLockRequireFullSync: false, webhookUrl: 'https://hooks.example.test/a30', webhookType: 'generic' },
  });
  const mA = await (await req('/api/admin/members', { method: 'POST', body: { name: 'MgrA', role: 'manager', quotaPct: 25 } })).json();
  const mB = await (await req('/api/admin/members', { method: 'POST', body: { name: 'MemB', quotaPct: 25, email: 'b@family.test' } })).json();
  const mC = await (await req('/api/admin/members', { method: 'POST', body: { name: 'MemC', quotaPct: 25 } })).json();
  const mD = await (await req('/api/admin/members', { method: 'POST', body: { name: 'MemD', quotaPct: 25 } })).json();
  const bHash = await sha256Hex('b@family.test');

  const sync = async (m, dev, buckets, subscriptionQuota = null, account = null) =>
    (
      await req('/api/sync', {
        method: 'POST',
        token: m.token,
        body: {
          deviceId: dev,
          ...(account ? { account } : {}),
          syncedAt: now,
          usageThroughAt: now,
          lookbackDays: 31,
          odometer: { dbFiles: 2, allTimeSteps: 300, allTimeTokens: 200_000_000 },
          buckets,
          ...(subscriptionQuota ? { subscriptionQuota } : {}),
        },
      })
    ).json();

  // P1 #4: 100% with reset_at IS NULL -> first drop with reset_at IS NOT NULL must preserve covered_pct = 100
  const h0 = Math.floor(now / 3_600_000) * 3_600_000;
  await sync(mB, 'd_b', [], null, { emailHash: bHash });
  await sync(mC, 'd_c', []);
  await sync(mD, 'd_d', []);
  await sync(mA, 'd_a', [], {
    planTier: 'Google AI Ultra',
    observedAt: now,
    buckets: { 'gemini-weekly': { remainingFraction: 1.0 }, '3p-weekly': { remainingFraction: 1.0 } },
  });
  const wm100 = await db.get("SELECT covered_pct FROM quota_pool_changes WHERE pool = 'gemini-weekly'");
  assert.equal(wm100.covered_pct, 100);

  now += 5 * 60_000; // 12:05, still inside h0; C & D offline while A syncs first drop 100% -> 88%
  await sync(mA, 'd_a', [{ hourMs: h0, source: 'cli', model: 'Gemini 4 Carbon', inputTokens: 25_000_000, outputTokens: 0, cacheReadTokens: 0, steps: 50 }], {
    planTier: 'Google AI Ultra',
    observedAt: now,
    buckets: {
      'gemini-weekly': { remainingFraction: 0.90, resetTime: resetWkIso },
      '3p-weekly': { remainingFraction: 0.80, resetTime: resetWkIso },
    },
  });
  const wmAfterFirstDrop = await db.get("SELECT covered_pct FROM quota_pool_changes WHERE pool = 'gemini-weekly'");
  assert.equal(wmAfterFirstDrop.covered_pct, 100, '100% (NULL reset) -> first drop (with resetTime) must preserve covered_pct = 100');

  // Establish full-coverage watermark at 12:05 (`gemini-weekly = 90%`, `3p-weekly = 80%`, A=$100 Gemini, B=$144 Claude = 18% of 80%? wait: A=$16 + B=$144 = $160 -> B=18%/25% ok)
  await sync(mB, 'd_b', [{ hourMs: h0, source: 'cli', model: 'Claude Opus 4.6', inputTokens: 28_800_000, outputTokens: 0, cacheReadTokens: 0, steps: 100 }], null, { emailHash: bHash });
  await sync(mA, 'd_a', [
    { hourMs: h0, source: 'cli', model: 'Gemini 4 Carbon', inputTokens: 25_000_000, outputTokens: 0, cacheReadTokens: 0, steps: 50 },
    { hourMs: h0, source: 'cli', model: 'Claude Opus 4.6', inputTokens: 3_200_000, outputTokens: 0, cacheReadTokens: 0, steps: 20 },
  ]);
  await sync(mC, 'd_c', []);
  await sync(mD, 'd_d', []);
  const wmBase = await db.get("SELECT covered_pct, covered_at, covered_usd FROM quota_pool_changes WHERE pool = 'gemini-weekly'");
  assert.equal(wmBase.covered_pct, 90);
  assert.equal(Math.round(wmBase.covered_usd), 300);

  // P1 #1: Same-hour spend by B ($350 API / $1050 quota-weighted in h0 at 12:15 without new quota) must NOT overwrite covered_usd=300!
  now += 10 * 60_000; // 12:15, STILL inside h0!
  await sync(mB, 'd_b', [
    { hourMs: h0, source: 'cli', model: 'Gemini 4 Carbon', inputTokens: 87_500_000, outputTokens: 0, cacheReadTokens: 0, steps: 180 },
    { hourMs: h0, source: 'cli', model: 'Claude Opus 4.6', inputTokens: 28_800_000, outputTokens: 0, cacheReadTokens: 0, steps: 100 },
  ], null, { emailHash: bHash });
  const wmAfterSameHour = await db.get("SELECT covered_pct, covered_at, covered_usd FROM quota_pool_changes WHERE pool = 'gemini-weekly'");
  assert.equal(Math.round(wmAfterSameHour.covered_usd), 300, 'same-hour post-observation spend must NOT poison covered_usd watermark');

  // 12:20: Manager syncs Gemini 90% -> 55% while C is offline -> B burned $350, so pendingCoveragePct=0 and B MUST auto-lock!
  now += 5 * 60_000;
  await sync(mA, 'd_a', [], {
    planTier: 'Google AI Ultra',
    observedAt: now,
    buckets: {
      'gemini-weekly': { remainingFraction: 0.55, resetTime: resetWkIso },
      '3p-weekly': { remainingFraction: 0.80, resetTime: resetWkIso },
    },
  });
  const bAfterSameHour = (await (await req('/api/board?period=7d')).json()).members.find((m) => m.id === mB.member.id);
  assert.equal(bAfterSameHour.subscriptionUsage.gemini.pendingCoveragePct, 0, 'B spending $350 must explain the 35% drop (deltaUsd=350, not 0)');
  assert.equal(bAfterSameHour.lock.locked, true, 'P1 #1 anti-bypass: B must auto-lock on Gemini even while C is offline');
  assert.deepEqual(bAfterSameHour.lock.lockedPools, ['gemini']);

  // P1 #2 + P1 #5: Bring everyone covered on 3p-weekly, then 2h later verified Member B syncs a lagged (3m old)
  // Ultra Claude -13% acute drop (80% -> 67%) with only $1.37 spend -> THAT VERY /api/sync response must NOT lock B on Claude or fire false over-quota webhook!
  now += 2 * 3_600_000;
  const h2 = Math.floor(now / 3_600_000) * 3_600_000;
  webhooks.length = 0;
  await sync(mA, 'd_a', []);
  await sync(mC, 'd_c', []);
  await sync(mD, 'd_d', []);
  const laggedObs = now - 3 * 60_000; // 3 minutes behind server `now` (> 60s!)
  const bAcuteRes = await sync(
    mB,
    'd_b',
    [{ hourMs: h2, source: 'cli', model: 'Claude Opus 4.6', inputTokens: 274_000, outputTokens: 0, cacheReadTokens: 0, steps: 3 }],
    {
      emailHash: bHash,
      planTier: 'Google AI Ultra',
      observedAt: laggedObs,
      buckets: {
        'gemini-weekly': { remainingFraction: 0.55, resetTime: resetWkIso },
        '3p-weekly': { remainingFraction: 0.67, resetTime: resetWkIso },
      },
    },
    { emailHash: bHash },
  );
  assert.ok(!(bAcuteRes.member.lock.lockedPools || []).includes('thirdParty') && bAcuteRes.member.lock.lockedPools?.[0] === 'gemini', 'P1 #2: Claude must NOT be locked on the triggering sync');
  assert.ok(
    !webhooks.some((w) => w.alertPool === 'thirdParty' && /over|warn|provisional/.test(String(w.event || ''))),
    'P1 #2: triggering sync must NOT emit false Claude over/warn webhook',
  );
  const bAfterAcute = (await (await req('/api/board?period=7d')).json()).members.find((m) => m.id === mB.member.id);
  assert.equal(bAfterAcute.subscriptionUsage.thirdParty.unattributedPct >= 12, true, 'P1 #5: lagged observedAt (-3m) must not discard newly recorded acute snapshot');
  assert.equal(bAfterAcute.subscriptionUsage.thirdParty.status, 'ok', 'P1 #2: Claude stays ok after partial acute gap separation');

  // P1 #3: Verified unattributed interval overlapping [remainingPct, coveredPct] must NOT be double-counted in pendingCoveragePct
  const p3Alloc = computeSubscriptionQuotaAllocation({
    masterSubscriptionQuota: {
      configured: true,
      planTier: 'Google AI Ultra',
      observedAt: now,
      gemini: { weeklyPct: 39, weeklyResetAt: resetWk },
    },
    buckets: [
      { member_id: 'x1', device_id: 'dx1', bucket_hour_ms: h0, model: 'Gemini 4 Carbon', input_tokens: 65_000_000, output_tokens: 0, cache_read_tokens: 0, steps: 100, est_usd: 260, updated_at: h0 },
      { member_id: 'x2', device_id: 'dx2', bucket_hour_ms: h0, model: 'Gemini 4 Carbon', input_tokens: 35_000_000, output_tokens: 0, cache_read_tokens: 0, steps: 50, est_usd: 140, updated_at: h0 },
    ],
    membersRaw: [
      { id: 'x1', name: 'X1', active: 1 },
      { id: 'x2', name: 'X2', active: 1 },
    ],
    devices: [
      { member_id: 'x1', device_id: 'dx1', last_seen_at: now, through_at: now },
      { member_id: 'x2', device_id: 'dx2', last_seen_at: h0, through_at: h0 }, // x2 offline -> coverage lag
    ],
    changes: [
      { pool: 'gemini-weekly', remaining_pct: 39, reset_at: resetWk, observed_at: now, previous_pct: 40, previous_at: now - 60_000, covered_pct: 60, covered_at: h0, covered_usd: 1200 },
    ],
    dropSnapshots: [
      { id: `unattr:gemini:${h0 + 3_600_000}:${now - 60_000}`, pool: 'gemini', mode: 'unattributed', drop_pct: 20, remaining_pct: 40, reported_usd: 0, detected_at: now - 60_000 },
    ],
    quotasByPool: {
      gemini: new Map([['x1', { quotaPct: 25, isAutoQuota: false }], ['x2', { quotaPct: 75, isAutoQuota: false }]]),
      thirdParty: new Map([['x1', { quotaPct: 25, isAutoQuota: false }], ['x2', { quotaPct: 75, isAutoQuota: false }]]),
    },
    settings: { warnPct: 80 },
    now,
  });
  assert.equal(p3Alloc.pools.gemini.unattributedPct, 20);
  assert.equal(p3Alloc.pools.gemini.pendingCoveragePct, 1, 'P1 #3: only the 1% drop outside [40,60] unattributed band is pendingCoveragePct');
  assert.equal(p3Alloc.pools.gemini.attributedConsumedPct, 40, 'P1 #3: confirmed 40% spend stays intact (40 + 20 + 1 = 61%)');
  assert.equal(p3Alloc.byMemberId.get('x1').gemini.memberPoolPct, 26, 'P1 #3: X1 stays at confirmed 26% (not halved to 13%)');

  // P1 #4 rolling-timer interaction: pool sits idle at 100% for 3h, then first drop starts a fresh 7d rolling resetAt ->
  // preserved 100% watermark (`covered_at = tIdle < cycleStartMs`) must STILL stay valid so pendingCoveragePct isolates the offline drop!
  const tIdle = now + 10 * 3_600_000;
  const tDrop = tIdle + 3 * 3_600_000;
  const rollingReset = tDrop + 7 * 86_400_000;
  const rollingAlloc = computeSubscriptionQuotaAllocation({
    masterSubscriptionQuota: {
      configured: true,
      planTier: 'Google AI Ultra',
      observedAt: tDrop,
      gemini: { weeklyPct: 85, weeklyResetAt: rollingReset },
    },
    buckets: [
      { member_id: 'x1', device_id: 'dx1', bucket_hour_ms: Math.floor(tDrop / 3_600_000) * 3_600_000, model: 'Gemini 4 Carbon', input_tokens: 80_000, output_tokens: 0, cache_read_tokens: 0, steps: 2, est_usd: 0.32, updated_at: tDrop },
    ],
    membersRaw: [
      { id: 'x1', name: 'X1', active: 1 },
      { id: 'x2', name: 'X2', active: 1 },
    ],
    devices: [
      { member_id: 'x1', device_id: 'dx1', last_seen_at: tDrop, through_at: tDrop },
      { member_id: 'x2', device_id: 'dx2', last_seen_at: tIdle, through_at: tIdle },
    ],
    changes: [
      { pool: 'gemini-weekly', remaining_pct: 85, reset_at: rollingReset, observed_at: tDrop, previous_pct: 100, previous_at: tIdle, covered_pct: 100, covered_at: tIdle, covered_usd: 0 },
    ],
    quotasByPool: {
      gemini: new Map([['x1', { quotaPct: 50, isAutoQuota: false }], ['x2', { quotaPct: 50, isAutoQuota: false }]]),
      thirdParty: new Map([['x1', { quotaPct: 50, isAutoQuota: false }], ['x2', { quotaPct: 50, isAutoQuota: false }]]),
    },
    settings: { warnPct: 80 },
    now: tDrop,
  });
  assert.ok(rollingAlloc.pools.gemini.pendingCoveragePct >= 12, `preserved 100% watermark after 3h idle must stay valid (got pendingCoveragePct=${rollingAlloc.pools.gemini.pendingCoveragePct})`);
});

test('v0.7.11 server & UI hardening: P0-3 resetAt-shift & early-reset anti-hijack, P1-1/6/7/8/9/10, and P2-1..P2-9', async (t) => {
  const db = createSqliteAdapter(':memory:');
  t.after(() => db.close());
  let clock = Date.UTC(2026, 11, 14, 10, 0, 0);
  const hour = 3_600_000;
  const curHour = Math.floor(clock / hour) * hour;
  const resetWk = clock + 5 * 24 * hour;
  const resetWkIso = new Date(resetWk).toISOString();

  let currentAdminKey = 'adm-v0711-secret';
  const makeApp = () =>
    createApp({
      db,
      adminKey: currentAdminKey,
      publicBaseUrl: 'https://harden.test',
      nowFn: () => clock,
    });
  let app = makeApp();
  const req = (path, { method = 'GET', headers = {}, body } = {}) =>
    app(
      new Request(`https://harden.test${path}`, {
        method,
        headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      }),
    );
  const admin = () => ({ 'X-Admin-Key': currentAdminKey });

  // 1. P2-5: Non-finite USD caps return 400 (never 500 D1_TYPE_ERROR)
  const badCreate = await req('/api/admin/members', {
    method: 'POST',
    headers: admin(),
    body: { name: 'BadCap', dailyCapUsd: 'not-a-number' },
  });
  assert.equal(badCreate.status, 400);

  const mgr = await (await req('/api/admin/members', { method: 'POST', headers: admin(), body: { name: 'Mgr', role: 'manager', email: 'mgr@gmail.com', quotaPct: 50 } })).json();
  const bob = await (await req('/api/admin/members', { method: 'POST', headers: admin(), body: { name: 'Bob', role: 'member', email: 'bob@gmail.com', quotaPct: 50, dailyCapUsd: 1 } })).json();
  const web = await (await req('/api/admin/members', { method: 'POST', headers: admin(), body: { name: 'WebOnly', role: 'member', quotaPct: 0 } })).json();

  const badPatch = await req(`/api/admin/members/${bob.member.id}`, {
    method: 'PATCH',
    headers: admin(),
    body: { weeklyCapUsd: 'NaN' },
  });
  assert.equal(badPatch.status, 400);

  // 2. P1-9: 5h-only masterSubscriptionQuota must NOT activate subscription mode (keeps relative mode, no trapped pending)
  const { hashEmailSha256 } = await import('../packages/core/src/index.mjs');
  const mgrHash = hashEmailSha256('mgr@gmail.com');
  const bobHash = hashEmailSha256('bob@gmail.com');
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${mgr.token}` },
    body: {
      deviceId: 'dev_mgr',
      syncedAt: clock,
      usageThroughAt: clock,
      lookbackDays: 31,
      odometer: { dbFiles: 1, allTimeSteps: 2, allTimeTokens: 100_000 },
      account: { emailHash: mgrHash },
      buckets: [],
      subscriptionQuota: {
        emailHash: mgrHash,
        planTier: 'Google AI Pro',
        observedAt: clock,
        buckets: { 'gemini-5h': { remainingFraction: 0.8, resetTime: new Date(clock + 4 * hour).toISOString() } },
      },
    },
  });
  const board5hOnly = await (await req('/api/board?period=today')).json();
  assert.equal(board5hOnly.summary.quotaMode, 'relative', '5h-only quota must not trap board in subscription mode');
  assert.equal(board5hOnly.summary.pendingQuotaCount, 0);

  // 3. P0-3: Non-manager cannot hijack unexpired master window by shifting resetAt +15m OR spoofing resetless 100%,
  //    and future observedAt is clamped to now + 60s.
  await req('/api/admin/settings', { method: 'PATCH', headers: admin(), body: { overQuotaAction: 'auto-lock' } });
  clock += 5 * 60_000;
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${mgr.token}` },
    body: {
      deviceId: 'dev_mgr',
      syncedAt: clock,
      usageThroughAt: clock,
      lookbackDays: 31,
      odometer: { dbFiles: 1, allTimeSteps: 2, allTimeTokens: 100_000 },
      account: { emailHash: mgrHash },
      buckets: [],
      subscriptionQuota: {
        emailHash: mgrHash,
        planTier: 'Google AI Pro',
        observedAt: clock + 10 * 60_000, // +10m future skew -> must clamp to clock + 60s
        buckets: {
          'gemini-weekly': { remainingFraction: 0.3, resetTime: resetWkIso },
          '3p-weekly': { remainingFraction: 0.9, resetTime: resetWkIso },
        },
      },
    },
  });
  const boardClamped = await (await req('/api/board?period=today')).json();
  assert.ok(boardClamped.masterSubscriptionQuota.observedAt <= clock + 60_000, 'observedAt must clamp to <= now + 60s');

  // Bob spends heavily on Gemini -> gets auto-locked (70% > 50% share)
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${bob.token}` },
    body: {
      deviceId: 'dev_bob',
      syncedAt: clock,
      usageThroughAt: clock,
      lookbackDays: 31,
      odometer: { dbFiles: 1, allTimeSteps: 30, allTimeTokens: 6_000_000 },
      account: { emailHash: bobHash },
      buckets: [{ hourMs: curHour, source: 'desktop', model: 'Gemini 4 Neon', inputTokens: 6_000_000, outputTokens: 200_000, cacheReadTokens: 0, steps: 30 }],
    },
  });
  const bobLockedStatus = await (await req('/api/member/status', { headers: { Authorization: `Bearer ${bob.token}` } })).json();
  assert.equal(bobLockedStatus.lock.locked, true);

  // Attack A: Bob shifts resetAt by +15m and claims 99% remaining with future timestamp -> MUST be rejected + quota.outlier!
  clock += 2 * 60_000;
  const shiftedResetIso = new Date(resetWk + 15 * 60_000).toISOString();
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${bob.token}` },
    body: {
      deviceId: 'dev_bob',
      syncedAt: clock,
      usageThroughAt: clock,
      lookbackDays: 31,
      odometer: { dbFiles: 1, allTimeSteps: 30, allTimeTokens: 6_000_000 },
      account: { emailHash: bobHash },
      buckets: [{ hourMs: curHour, source: 'desktop', model: 'Gemini 4 Neon', inputTokens: 6_000_000, outputTokens: 200_000, cacheReadTokens: 0, steps: 30 }],
      subscriptionQuota: {
        emailHash: bobHash,
        planTier: 'Google AI Pro',
        observedAt: clock + 5 * 60_000,
        buckets: {
          'gemini-weekly': { remainingFraction: 0.99, resetTime: shiftedResetIso },
        },
      },
    },
  });
  const boardAfterShift = await (await req('/api/board?period=today')).json();
  assert.equal(boardAfterShift.masterSubscriptionQuota.gemini.weeklyPct, 30, 'Shifted resetAt spoof must not hijack master quota');
  const bobStillLocked = await (await req('/api/member/status', { headers: { Authorization: `Bearer ${bob.token}` } })).json();
  assert.equal(bobStillLocked.lock.locked, true, 'Shifted resetAt spoof must not self-unlock');
  const shiftOutlier = await db.get("SELECT * FROM integrity_events WHERE member_id = ? AND kind = 'quota.outlier'", [bob.member.id]);
  assert.ok(shiftOutlier, 'Shifted resetAt hijack attempt must log high-severity quota.outlier');

  // Attack B: 20m later, solitary non-manager Bob claims resetless 100% -> MUST NOT trigger early reset!
  clock += 20 * 60_000;
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${bob.token}` },
    body: {
      deviceId: 'dev_bob',
      syncedAt: clock,
      usageThroughAt: clock,
      lookbackDays: 31,
      odometer: { dbFiles: 1, allTimeSteps: 30, allTimeTokens: 6_000_000 },
      account: { emailHash: bobHash },
      buckets: [{ hourMs: curHour, source: 'desktop', model: 'Gemini 4 Neon', inputTokens: 6_000_000, outputTokens: 200_000, cacheReadTokens: 0, steps: 30 }],
      subscriptionQuota: {
        emailHash: bobHash,
        planTier: 'Google AI Pro',
        observedAt: clock,
        buckets: { 'gemini-weekly': { remainingFraction: 1.0 } },
      },
    },
  });
  const boardAfterEarlySpoof = await (await req('/api/board?period=today')).json();
  assert.equal(boardAfterEarlySpoof.masterSubscriptionQuota.gemini.weeklyPct, 30, 'Solitary non-manager cannot spoof resetless 100% early reset');

  // 4. P1-7: Viewing historical period (`yesterday`) or another source (`cli`) must STILL show Bob's live lock!
  const boardYesterday = await (await req('/api/board?period=yesterday')).json();
  const bobYesterday = boardYesterday.members.find((m) => m.id === bob.member.id);
  assert.equal(bobYesterday.lock.locked, true, 'Yesterday board view must still reflect live active lock');
  const boardCliOnly = await (await req('/api/board?period=today&source=cli')).json();
  const bobCliOnly = boardCliOnly.members.find((m) => m.id === bob.member.id);
  assert.equal(bobCliOnly.lock.locked, true, 'CLI-filtered board view must still reflect live active lock');

  // 5. P2-2: 72h-old backfill from a 2nd device while Bob is auto-locked must NOT fire false `lock.bypassed`!
  clock += 5 * 60_000;
  const oldHour72h = curHour - 72 * hour;
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${bob.token}` },
    body: {
      deviceId: 'dev_bob_2',
      syncedAt: clock,
      usageThroughAt: clock,
      lookbackDays: 31,
      odometer: { dbFiles: 1, allTimeSteps: 5, allTimeTokens: 200_000 },
      account: { emailHash: bobHash },
      buckets: [{ hourMs: oldHour72h, source: 'cli', model: 'Gemini 4 Neon', inputTokens: 200_000, outputTokens: 20_000, cacheReadTokens: 0, steps: 5 }],
    },
  });
  const falseBypass = await db.all("SELECT * FROM integrity_events WHERE member_id = ? AND kind = 'lock.bypassed'", [bob.member.id]);
  assert.equal(falseBypass.length, 0, '72h-old backfill from 2nd device must not fire false lock.bypassed');

  // 6. P1-6: Verified member syncing WITH subscriptionQuota STILL invalidates overlapping peer solo samples,
  //    and 0%-share never-synced web-only member (`WebOnly`) does not block solo-rate sampling!
  await db.run(
    `INSERT INTO quota_solo_samples (id, pool, member_id, member_name, drop_pct, delta_usd, delta_tokens, usd_per_pct, tokens_per_pct, window_start_at, window_end_at, detected_at)
     VALUES ('solo_stale', 'thirdParty', ?, 'Mgr', 5, 2.0, 100000, 0.4, 20000, ?, ?, ?)`,
    [mgr.member.id, clock - 20 * 60_000, clock - 2 * 60_000, clock - 2 * 60_000],
  );
  // Ensure Bob's last_seen_at was before window_end_at so his backfill overlaps it
  await db.run('UPDATE members SET last_seen_at = ? WHERE id = ?', [clock - 25 * 60_000, bob.member.id]);
  clock += 60_000;
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${bob.token}` },
    body: {
      deviceId: 'dev_bob',
      syncedAt: clock,
      usageThroughAt: clock,
      lookbackDays: 31,
      odometer: { dbFiles: 1, allTimeSteps: 34, allTimeTokens: 6_400_000 },
      account: { emailHash: bobHash },
      buckets: [
        { hourMs: curHour, source: 'desktop', model: 'Gemini 4 Neon', inputTokens: 6_000_000, outputTokens: 200_000, cacheReadTokens: 0, steps: 30 },
        { hourMs: curHour, source: 'cli', model: 'Claude Sonnet 4.6', inputTokens: 400_000, outputTokens: 20_000, cacheReadTokens: 0, steps: 4 },
      ],
      subscriptionQuota: {
        emailHash: bobHash,
        planTier: 'Google AI Pro',
        observedAt: clock,
        buckets: { '3p-weekly': { remainingFraction: 0.9, resetTime: resetWkIso } },
      },
    },
  });
  const survivingSolo = await db.get("SELECT id FROM quota_solo_samples WHERE id = 'solo_stale'");
  assert.equal(survivingSolo, null, 'Verified member sync with subscriptionQuota must still invalidate overlapping peer solo samples');

  // 7. P1-8: auditDiagnostics respects unlimitedQuotaPools, excludes info events & 0%-share never-synced web-only members
  await req('/api/admin/settings', {
    method: 'PATCH',
    headers: admin(),
    body: { unlimitedQuotaPools: ['gemini'] },
  });
  await db.run(
    "INSERT INTO integrity_events (id, member_id, member_name, device_id, kind, severity, summary, detected_at) VALUES ('ev_info', ?, 'Mgr', 'dev_mgr', 'session.wipe', 'info', 'minor cleanup', ?)",
    [mgr.member.id, clock],
  );
  const ov = await (await req('/api/admin/overview', { headers: admin() })).json();
  const gemDiag = ov.auditDiagnostics.pools.find((p) => p.key === 'gemini');
  assert.equal(gemDiag.unlimited, true);
  assert.equal(gemDiag.gapWarning, false, 'Unlimited pool must not raise gapWarning in auditDiagnostics');
  const mgrDiag = ov.auditDiagnostics.members.find((m) => m.id === mgr.member.id);
  assert.equal(mgrDiag.integrityFlags7d, 0, 'severity=info events must not count toward integrityFlags7d');
  const webDiag = ov.auditDiagnostics.members.find((m) => m.id === web.member.id);
  assert.equal(webDiag.status, 'ok', '0%-share never-synced web-only member must not be flagged offline in auditDiagnostics');
  assert.equal(webDiag.riskScore, 0);

  // 8. P1-10: Admin-key POST /api/auth/ticket with { readonly: true } mints working scope='viewer' session
  await req('/api/admin/settings', { method: 'PATCH', headers: admin(), body: { boardAccessMode: 'cli-only' } });
  const roTicketRes = await req('/api/auth/ticket', {
    method: 'POST',
    headers: admin(),
    body: { readonly: true },
  });
  assert.equal(roTicketRes.status, 200);
  const roTicket = await roTicketRes.json();
  assert.equal(roTicket.scope, 'viewer');
  const enterRes = await req(`/auth/enter?t=${encodeURIComponent(roTicket.ticket)}`);
  assert.equal(enterRes.status, 302);
  const cookieHeader = (enterRes.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(cookieHeader.startsWith('agf_session='));
  const meViewer = await (await req('/api/auth/me', { headers: { Cookie: cookieHeader } })).json();
  assert.equal(meViewer.authenticated, true);
  assert.equal(meViewer.scope, 'viewer');
  assert.equal(meViewer.isAdmin, false);
  const boardViewer = await req('/api/board?period=today', { headers: { Cookie: cookieHeader } });
  assert.equal(boardViewer.status, 200, 'viewer cookie must grant read access on cli-only board');
  const adminBlocked = await req('/api/admin/overview', { headers: { Cookie: cookieHeader } });
  assert.equal(adminBlocked.status, 401, 'viewer cookie must never grant admin access');

  // Rotating admin key immediately invalidates admin-backed viewer session
  currentAdminKey = 'adm-v0711-rotated';
  app = makeApp();
  const meAfterRotate = await (await req('/api/auth/me', { headers: { Cookie: cookieHeader } })).json();
  assert.equal(meAfterRotate.authenticated, false, 'viewer session must invalidate when admin key rotates');

  // 9. P2-8: Deleting a member clears covered_* watermarks on quota_pool_changes
  await db.run(
    "INSERT OR REPLACE INTO quota_pool_changes (pool, remaining_pct, reset_at, observed_at, covered_pct, covered_at, covered_usd) VALUES ('gemini-weekly', 30, ?, ?, 50, ?, 12.5)",
    [resetWk, clock, clock - 60_000],
  );
  const delRes = await req(`/api/admin/members/${web.member.id}`, { method: 'DELETE', headers: admin() });
  assert.equal(delRes.status, 200);
  const qpcAfterDel = await db.get("SELECT covered_pct, covered_at, covered_usd FROM quota_pool_changes WHERE pool = 'gemini-weekly'");
  assert.equal(qpcAfterDel.covered_pct, null);
  assert.equal(qpcAfterDel.covered_usd, null);

  // 10. UI fixes: P1-1 (X-View-Key), P2-3 (#upgradeOverlay z-index), P2-4 (no cap zeroing), P2-9 (d.rules.offlineAlertHours)
  const html = renderDashboardHtml({ boardTitle: 'UI Check' });
  assert.equal(html.includes("'X-Board-Key'"), false, 'P1-1: must never send X-Board-Key');
  assert.ok(html.includes("#upgradeOverlay { z-index: 60; }"), 'P2-3: upgrade modal must stack above admin modal');
  assert.equal(html.includes('defaultDailyCapUsd: 0'), false, 'P2-4: saving rules must not wipe defaultDailyCapUsd');
  assert.ok(html.includes('d.rules?.offlineAlertHours'), 'P2-9: presence tooltip must read d.rules.offlineAlertHours');

  // 11. Audit #2, #3, #5, #7:
  //     (#2) Solitary non-manager cannot hijack fresh resetless 100% pool down to 0% with fake future resetAt
  //     (#3) 2+ honest peers observing real early reset >15m after master do NOT snap back when dropping 100%->98%
  //     (#5) Shifted resetAt against a >60m stale master is rejected WITHOUT false high-severity quota.outlier
  //     (#7) auditDiagnostics matches board.mjs on short/colliding device IDs for active version.blocked
  const { reconcileFamilySubscriptionQuota, buildAdminAuditDiagnostics } = await import('../packages/server-core/src/stats.mjs');
  const tBase = Date.UTC(2026, 11, 14, 18, 0, 0);
  const famMembers = [
    { id: 'm_mgr', name: 'Mgr', role: 'manager', active: 1, expected_email_hash: 'a'.repeat(64), last_account_status: 'verified' },
    { id: 'm_bob', name: 'Bob', role: 'member', active: 1, expected_email_hash: 'b'.repeat(64), last_account_status: 'verified' },
    { id: 'm_carol', name: 'Carol', role: 'member', active: 1, expected_email_hash: 'c'.repeat(64), last_account_status: 'verified' },
  ];
  // #2: Master observed 100% resetless 1m ago; Bob claims 0% with fake resetAt +7d -> rejected + outlier!
  const res2 = reconcileFamilySubscriptionQuota(
    [
      { scope: 'master', member_id: 'm_mgr', gemini_weekly_pct: 100, gemini_weekly_reset_at: null, source: 'sync', observed_at: tBase - 60_000, updated_at: tBase - 60_000 },
      { scope: 'member:m_bob', member_id: 'm_bob', gemini_weekly_pct: 0, gemini_weekly_reset_at: tBase + 7 * 86_400_000, source: 'sync-verified', observed_at: tBase, updated_at: tBase },
    ],
    famMembers,
    tBase,
  );
  assert.equal(res2.masterSubscriptionQuota.gemini.weeklyPct, 100, 'Audit #2: solitary non-manager cannot hijack fresh resetless 100% pool to 0%');
  assert.ok(res2.outliers.some((o) => o.memberId === 'm_bob'), 'Audit #2: must flag quota.outlier on post-reset drop spoof');

  // #2b: Even when honest Carol already activated the +7d resetAt window (95%), Bob matching Carol's resetAt
  //      with spoofed 0% MUST still be filtered against fresh resetless-100% Master so Carol (95%) wins!
  const res2b = reconcileFamilySubscriptionQuota(
    [
      { scope: 'master', member_id: 'm_mgr', gemini_weekly_pct: 100, gemini_weekly_reset_at: null, source: 'sync', observed_at: tBase - 60_000, updated_at: tBase - 60_000 },
      { scope: 'member:m_carol', member_id: 'm_carol', gemini_weekly_pct: 95, gemini_weekly_reset_at: tBase + 7 * 86_400_000, source: 'sync-verified', observed_at: tBase - 10_000, updated_at: tBase - 10_000 },
      { scope: 'member:m_bob', member_id: 'm_bob', gemini_weekly_pct: 0, gemini_weekly_reset_at: tBase + 7 * 86_400_000, source: 'sync-verified', observed_at: tBase, updated_at: tBase },
    ],
    famMembers,
    tBase,
  );
  assert.equal(res2b.masterSubscriptionQuota.gemini.weeklyPct, 95, 'Audit #2b: Bob 0% must not hijack post-reset window shared with honest Carol 95%');
  assert.ok(res2b.outliers.some((o) => o.memberId === 'm_bob' && o.reason === 'post-reset-drop-spoof'));

  // #2c: Stale cached 5h-older member rows (100% before drop, or old resetAt before early reset) MUST NOT
  //      trigger false high-severity early-reset-spoof or reset-window-mismatch tamper alerts!
  const resStaleEarly = reconcileFamilySubscriptionQuota(
    [
      { scope: 'member:m_bob', member_id: 'm_bob', gemini_weekly_pct: 100, gemini_weekly_reset_at: null, source: 'sync-verified', observed_at: tBase - 5 * hour, updated_at: tBase - 5 * hour },
      { scope: 'master', member_id: 'm_mgr', gemini_weekly_pct: 70, gemini_weekly_reset_at: tBase + 6 * 86_400_000, source: 'sync', observed_at: tBase, updated_at: tBase },
    ],
    famMembers,
    tBase,
  );
  assert.equal(resStaleEarly.masterSubscriptionQuota.gemini.weeklyPct, 70);
  assert.equal(resStaleEarly.outliers.length, 0, '5h-older cached 100% row must NOT trigger false early-reset-spoof alert');

  const resStaleShift = reconcileFamilySubscriptionQuota(
    [
      { scope: 'member:m_bob', member_id: 'm_bob', gemini_weekly_pct: 10, gemini_weekly_reset_at: tBase + 5 * 86_400_000, source: 'sync-verified', observed_at: tBase - 24 * hour, updated_at: tBase - 24 * hour },
      { scope: 'master', member_id: 'm_mgr', gemini_weekly_pct: 95, gemini_weekly_reset_at: tBase + 7 * 86_400_000, source: 'sync', observed_at: tBase, updated_at: tBase },
    ],
    famMembers,
    tBase,
  );
  assert.equal(resStaleShift.masterSubscriptionQuota.gemini.weeklyPct, 95);
  assert.equal(resStaleShift.outliers.length, 0, '24h-older cached pre-reset row must NOT trigger false reset-window-mismatch alert');

  // #2d: Duplicate master+member rows for the SAME stale manager (>60m) must NOT count as 2 distinct peers
  const resDupMember = reconcileFamilySubscriptionQuota(
    [
      { scope: 'master', member_id: 'm_mgr', gemini_weekly_pct: 80, gemini_weekly_reset_at: tBase + 6 * 86_400_000, source: 'sync', observed_at: tBase - 70 * 60_000, updated_at: tBase - 70 * 60_000 },
      { scope: 'member:m_mgr', member_id: 'm_mgr', gemini_weekly_pct: 80, gemini_weekly_reset_at: tBase + 6 * 86_400_000, source: 'sync-verified', observed_at: tBase - 65 * 60_000, updated_at: tBase - 65 * 60_000 },
      { scope: 'member:m_bob', member_id: 'm_bob', gemini_weekly_pct: 50, gemini_weekly_reset_at: tBase + 6 * 86_400_000, source: 'sync-verified', observed_at: tBase - 60 * 60_000, updated_at: tBase - 60 * 60_000 },
    ],
    famMembers,
    tBase,
  );
  assert.equal(resDupMember.masterSubscriptionQuota.gemini.weeklyPct, 50, 'Same manager master+member rows must NOT count as 2 distinct corroborating peers');
  assert.equal(resDupMember.outliers.length, 0);

  // #2e: Multiple master clusters + peer cluster select newest master deterministically (no comparator cycle)
  const resMultiMaster = reconcileFamilySubscriptionQuota(
    [
      { scope: 'master', member_id: 'm_mgr', gemini_weekly_pct: 88, gemini_weekly_reset_at: tBase + 7 * 86_400_000, source: 'sync', observed_at: tBase - 30 * 60_000, updated_at: tBase - 30 * 60_000 },
      { scope: 'member:m_mgr', member_id: 'm_mgr', gemini_weekly_pct: 20, gemini_weekly_reset_at: tBase + 2 * 86_400_000, source: 'sync-verified', observed_at: tBase - 50 * 60_000, updated_at: tBase - 50 * 60_000 },
      { scope: 'member:m_bob', member_id: 'm_bob', gemini_weekly_pct: 20, gemini_weekly_reset_at: tBase + 2 * 86_400_000, source: 'sync-verified', observed_at: tBase - 5 * 60_000, updated_at: tBase - 5 * 60_000 },
      { scope: 'member:m_carol', member_id: 'm_carol', gemini_weekly_pct: 60, gemini_weekly_reset_at: tBase + 5 * 86_400_000, source: 'sync-verified', observed_at: tBase - 25 * 60_000, updated_at: tBase - 25 * 60_000 },
    ],
    famMembers,
    tBase,
  );
  assert.equal(resMultiMaster.masterSubscriptionQuota.gemini.weeklyPct, 88, 'Newer master cluster (T-30m) must beat older master cluster (T-50m) even when a member pinged older cluster at T-5m');

  // #3: Master observed 20% at T=0; at T=25m, Bob & Carol BOTH observe 98% on new resetAt -> 2+ peer cluster wins (no snap-back!)
  const t25 = tBase + 25 * 60_000;
  const res3 = reconcileFamilySubscriptionQuota(
    [
      { scope: 'master', member_id: 'm_mgr', gemini_weekly_pct: 20, gemini_weekly_reset_at: tBase + 2 * hour, source: 'sync', observed_at: tBase, updated_at: tBase },
      { scope: 'member:m_bob', member_id: 'm_bob', gemini_weekly_pct: 98, gemini_weekly_reset_at: tBase + 7 * 86_400_000, source: 'sync-verified', observed_at: t25, updated_at: t25 },
      { scope: 'member:m_carol', member_id: 'm_carol', gemini_weekly_pct: 98, gemini_weekly_reset_at: tBase + 7 * 86_400_000, source: 'sync-verified', observed_at: t25, updated_at: t25 },
    ],
    famMembers,
    t25,
  );
  assert.equal(res3.masterSubscriptionQuota.gemini.weeklyPct, 98, 'Audit #3: 2+ peers >15m newer than master must transition cleanly without snapping back to 20%');

  // #5: Master synced 5h ago (stale >60m); Bob observes new resetAt 95% -> rejected (keeps master) with ZERO false tamper outlier!
  const t5h = tBase + 5 * hour;
  const res5 = reconcileFamilySubscriptionQuota(
    [
      { scope: 'master', member_id: 'm_mgr', gemini_weekly_pct: 10, gemini_weekly_reset_at: t5h + 2 * 86_400_000, source: 'sync', observed_at: tBase, updated_at: tBase },
      { scope: 'member:m_bob', member_id: 'm_bob', gemini_weekly_pct: 95, gemini_weekly_reset_at: t5h + 7 * 86_400_000, source: 'sync-verified', observed_at: t5h, updated_at: t5h },
    ],
    famMembers,
    t5h,
  );
  assert.equal(res5.masterSubscriptionQuota.gemini.weeklyPct, 10);
  assert.equal(res5.outliers.length, 0, 'Audit #5: solitary member disagreeing with 5h-stale master must NOT fire false high-severity tamper alert');

  // #7: auditDiagnostics counts active version.blocked for short (<=4 char) and colliding (>5 char suffix) device IDs accurately
  const diag7 = await buildAdminAuditDiagnostics(db, {
    members: [{ id: 'm_short', name: 'ShortDev', role: 'member', active: 1, last_seen_at: tBase }],
    settings: { minClientVersion: '0.7.11' },
    integrityEvents: [
      { id: 'ev_s1', member_id: 'm_short', device_id: 'd1', kind: 'version.blocked', severity: 'warn', detected_at: tBase },
      { id: 'ev_s2', member_id: 'm_short', device_id: 'macA_12345', kind: 'version.blocked', severity: 'warn', detected_at: tBase },
    ],
    activeVersionBlockedRows: [
      { member_id: 'm_short', device_id: 'd1', blocked_version: '0.7.0' },
      { member_id: 'm_short', device_id: 'macA_12345', blocked_version: '0.7.0' },
    ],
    now: tBase,
  });
  assert.equal(diag7.members[0].integrityFlags7d, 2, 'Audit #7: must retain active version.blocked flags for short and colliding device IDs');
});

test('v0.7.12 Orca default-exclusion upgrade: one-time odometer re-baseline avoids false DB-deletion alarms without opening tamper bypasses', async (t) => {
  const { sha256Hex } = await import('../packages/server-core/src/crypto.mjs');
  const db = createSqliteAdapter(':memory:');
  t.after(() => db.close());
  let clock = Date.UTC(2026, 11, 15, 10, 0, 0);
  const hour = 3_600_000;
  const curHour = Math.floor(clock / hour) * hour;
  const adminKey = 'adm-orca-upgrade';
  const app = createApp({ db, adminKey, publicBaseUrl: 'https://orca-upg.example.com', nowFn: () => clock });
  const req = (path, { method = 'GET', headers = {}, body } = {}) =>
    app(
      new Request(`https://orca-upg.example.com${path}`, {
        method,
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );

  const orcaUser = await (await req('/api/admin/members', {
    method: 'POST', headers: { 'X-Admin-Key': adminKey },
    body: { name: 'OrcaUser', email: 'orca@family.test' },
  })).json();
  const nativeOnly = await (await req('/api/admin/members', {
    method: 'POST', headers: { 'X-Admin-Key': adminKey },
    body: { name: 'NativeOnly', email: 'native@family.test' },
  })).json();
  const orcaHash = await sha256Hex('orca@family.test');
  const nativeHash = await sha256Hex('native@family.test');

  // 1. Both devices start on v0.7.11: OrcaUser synced CLI + Orca; NativeOnly synced CLI only.
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${orcaUser.token}` },
    body: {
      deviceId: 'dev_orca',
      client: { kind: 'cli', version: '0.7.11', platform: 'macOS' },
      account: { emailHash: orcaHash, status: 'verified' },
      syncedAt: clock,
      usageThroughAt: clock,
      lookbackDays: 31,
      odometer: { dbFiles: 6, allTimeSteps: 200, allTimeTokens: 5_000_000 },
      sessionWatermarks: [
        { id: 'sess_cli_1', steps: 80, tokens: 2_000_000, lastTsMs: clock },
        { id: 'sess_orca_1', steps: 70, tokens: 1_800_000, lastTsMs: clock },
        { id: 'sess_orca_2', steps: 50, tokens: 1_200_000, lastTsMs: clock },
      ],
      buckets: [
        { hourMs: curHour, source: 'cli', model: 'Gemini 4 Neon', inputTokens: 1_000_000, outputTokens: 50_000, cacheReadTokens: 0, steps: 80 },
        { hourMs: curHour, source: 'orca', model: 'Gemini 4 Neon', inputTokens: 1_500_000, outputTokens: 80_000, cacheReadTokens: 0, steps: 120 },
      ],
    },
  });
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${nativeOnly.token}` },
    body: {
      deviceId: 'dev_native',
      client: { kind: 'cli', version: '0.7.11', platform: 'macOS' },
      account: { emailHash: nativeHash, status: 'verified' },
      syncedAt: clock,
      usageThroughAt: clock,
      lookbackDays: 31,
      odometer: { dbFiles: 6, allTimeSteps: 200, allTimeTokens: 5_000_000 },
      sessionWatermarks: [
        { id: 'nat_1', steps: 100, tokens: 2_500_000, lastTsMs: clock },
        { id: 'nat_2', steps: 100, tokens: 2_500_000, lastTsMs: clock },
      ],
      buckets: [
        { hourMs: curHour, source: 'cli', model: 'Gemini 4 Neon', inputTokens: 2_500_000, outputTokens: 130_000, cacheReadTokens: 0, steps: 200 },
      ],
    },
  });

  // 2. OrcaUser upgrades 0.7.11 -> 0.7.12 where Orca is excluded by default: DB count & steps drop cleanly with ZERO false alerts,
  //    while previously stored Orca historical bucket stays preserved!
  clock += 5 * 60_000;
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${orcaUser.token}` },
    body: {
      deviceId: 'dev_orca',
      client: { kind: 'cli', version: '0.7.12', platform: 'macOS' },
      account: { emailHash: orcaHash, status: 'verified' },
      syncedAt: clock,
      usageThroughAt: clock,
      lookbackDays: 31,
      odometer: { dbFiles: 2, allTimeSteps: 80, allTimeTokens: 2_000_000 },
      sessionWatermarks: [{ id: 'sess_cli_1', steps: 80, tokens: 2_000_000, lastTsMs: clock }],
      buckets: [],
    },
  });
  const orcaEventsAfterUpgrade = await db.all(
    "SELECT kind, severity FROM integrity_events WHERE member_id = ? AND kind IN ('odometer.shrink', 'session.wipe')",
    [orcaUser.member.id],
  );
  assert.equal(orcaEventsAfterUpgrade.length, 0, 'v0.7.11 -> v0.7.12 bound Orca exclusion must NOT fire false odometer.shrink or session.wipe');
  const keptOrcaHistory = await db.get(
    "SELECT steps FROM usage_buckets WHERE member_id = ? AND source = 'orca'",
    [orcaUser.member.id],
  );
  assert.equal(keptOrcaHistory?.steps, 120, 'historical Orca usage must remain intact after upgrade');

  // 2b. Audit #2: REBASELINE_ODOMETER_FULL_SQL must reset max_db_files to 2 (NOT leave it stuck at 6),
  //     so later creating and deleting 1 small 10-step native chat does NOT falsely trip (dbDrop>=2 && stepDrop>=10).
  const rebaselinedOdo = await db.get(
    'SELECT max_db_files, max_all_time_steps FROM device_odometers WHERE member_id = ? AND device_id = ?',
    [orcaUser.member.id, 'dev_orca'],
  );
  assert.equal(rebaselinedOdo.max_db_files, 2, 'max_db_files must reset to post-Orca native count');
  clock += 60_000;
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${orcaUser.token}` },
    body: {
      deviceId: 'dev_orca',
      client: { kind: 'cli', version: '0.7.12', platform: 'macOS' },
      account: { emailHash: orcaHash, status: 'verified' },
      syncedAt: clock, usageThroughAt: clock, lookbackDays: 31,
      odometer: { dbFiles: 3, allTimeSteps: 90, allTimeTokens: 2_100_000 },
      sessionWatermarks: [{ id: 'sess_cli_1', steps: 80, tokens: 2_000_000, lastTsMs: clock }],
      buckets: [],
    },
  });
  clock += 60_000;
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${orcaUser.token}` },
    body: {
      deviceId: 'dev_orca',
      client: { kind: 'cli', version: '0.7.12', platform: 'macOS' },
      account: { emailHash: orcaHash, status: 'verified' },
      syncedAt: clock, usageThroughAt: clock, lookbackDays: 31,
      odometer: { dbFiles: 2, allTimeSteps: 80, allTimeTokens: 2_000_000 },
      sessionWatermarks: [{ id: 'sess_cli_1', steps: 80, tokens: 2_000_000, lastTsMs: clock }],
      buckets: [],
    },
  });
  const afterSmallCleanup = await db.all(
    "SELECT kind FROM integrity_events WHERE member_id = ? AND kind = 'odometer.shrink'",
    [orcaUser.member.id],
  );
  assert.equal(afterSmallCleanup.length, 0, 'benign 1-file 10-step cleanup after Orca re-baseline must NOT trip old max_db_files peak');

  // 3. Audit #1: Flipping client.kind ('cli' -> 'extension') with version '0.7.11' MUST log version.downgrade,
  //    MUST preserve monotonic member_devices.client_version ('0.7.12'), and EVEN after clearing integrity_events,
  //    subsequent real DB deletion on v0.7.12 MUST still fire high-severity odometer.shrink!
  clock += 5 * 60_000;
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${orcaUser.token}` },
    body: {
      deviceId: 'dev_orca',
      client: { kind: 'extension', version: '0.7.11', platform: 'macOS' },
      account: { emailHash: orcaHash, status: 'verified' },
      syncedAt: clock, lookbackDays: 31, buckets: [],
    },
  });
  const flipDowngrade = await db.get(
    "SELECT id FROM integrity_events WHERE member_id = ? AND kind = 'version.downgrade'",
    [orcaUser.member.id],
  );
  assert.ok(flipDowngrade, 'Audit #1: semver downgrade across client.kind flip MUST log version.downgrade');
  const devRowAfterFlip = await db.get(
    'SELECT client_version FROM member_devices WHERE member_id = ? AND device_id = ?',
    [orcaUser.member.id, 'dev_orca'],
  );
  assert.equal(devRowAfterFlip.client_version, '0.7.12', 'Audit #1: downgrade attempt must never roll client_version backward');
  // Non-semver stepping-stone ('dev' -> '0.7.11') must ALSO never overwrite a stored semver!
  clock += 60_000;
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${orcaUser.token}` },
    body: {
      deviceId: 'dev_orca',
      client: { kind: 'cli', version: 'dev', platform: 'macOS' },
      account: { emailHash: orcaHash, status: 'verified' },
      syncedAt: clock, lookbackDays: 31, buckets: [],
    },
  });
  const devRowAfterNonSemver = await db.get(
    'SELECT client_version FROM member_devices WHERE member_id = ? AND device_id = ?',
    [orcaUser.member.id, 'dev_orca'],
  );
  assert.equal(devRowAfterNonSemver.client_version, '0.7.12', 'Audit #1b: non-semver client.version must never overwrite stored semver');
  await db.run('DELETE FROM integrity_events WHERE member_id = ?', [orcaUser.member.id]);

  clock += 5 * 60_000;
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${orcaUser.token}` },
    body: {
      deviceId: 'dev_orca',
      client: { kind: 'cli', version: '0.7.12', platform: 'macOS' },
      account: { emailHash: orcaHash, status: 'verified' },
      syncedAt: clock,
      usageThroughAt: clock,
      lookbackDays: 31,
      odometer: { dbFiles: 1, allTimeSteps: 30, allTimeTokens: 800_000 },
      sessionWatermarks: [{ id: 'sess_cli_1', steps: 30, tokens: 800_000, lastTsMs: clock }],
      buckets: [],
    },
  });
  const orcaRealDelete = await db.all(
    "SELECT kind, severity FROM integrity_events WHERE member_id = ? AND kind = 'odometer.shrink'",
    [orcaUser.member.id],
  );
  assert.equal(orcaRealDelete.length, 1, 'real native DB deletion after upgrade (even after kind-flip + event clear) must still trigger odometer.shrink');
  assert.equal(orcaRealDelete[0].severity, 'high');

  // 4. Audit #3: Mismatch first 0.7.12 sync + intermediate multi-batch (incompleteSync: true, no odometer) MUST defer
  //    storing client_version until the final batch carrying odometer arrives, then re-baseline cleanly with 0 alerts!
  const multiUser = await (await req('/api/admin/members', {
    method: 'POST', headers: { 'X-Admin-Key': adminKey },
    body: { name: 'MultiOrca', email: 'multi@family.test' },
  })).json();
  const multiHash = await sha256Hex('multi@family.test');
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${multiUser.token}` },
    body: {
      deviceId: 'dev_multi',
      client: { kind: 'cli', version: '0.7.11', platform: 'macOS' },
      account: { emailHash: multiHash, status: 'verified' },
      syncedAt: clock, usageThroughAt: clock, lookbackDays: 31,
      odometer: { dbFiles: 5, allTimeSteps: 180, allTimeTokens: 4_000_000 },
      sessionWatermarks: [{ id: 'm_cli', steps: 60, tokens: 1_500_000, lastTsMs: clock }, { id: 'm_orca', steps: 120, tokens: 2_500_000, lastTsMs: clock }],
      buckets: [{ hourMs: curHour, source: 'orca', model: 'Gemini 4 Neon', inputTokens: 1_200_000, outputTokens: 60_000, cacheReadTokens: 0, steps: 120 }],
    },
  });
  clock += 60_000;
  // First 0.7.12 sync while on personal account (mismatch, no odometer)
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${multiUser.token}` },
    body: {
      deviceId: 'dev_multi',
      client: { kind: 'cli', version: '0.7.12', platform: 'macOS' },
      account: { emailHash: 'f'.repeat(64), status: 'mismatch' },
      syncedAt: clock, lookbackDays: 31, buckets: [],
    },
  });
  // Next 0.7.12 sync batch 1 (incompleteSync: true, no odometer)
  clock += 60_000;
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${multiUser.token}` },
    body: {
      deviceId: 'dev_multi',
      client: { kind: 'cli', version: '0.7.12', platform: 'macOS' },
      account: { emailHash: multiHash, status: 'verified' },
      incompleteSync: true,
      syncedAt: clock, lookbackDays: 31,
      buckets: [{ hourMs: curHour, source: 'cli', model: 'Gemini 4 Neon', inputTokens: 600_000, outputTokens: 20_000, cacheReadTokens: 0, steps: 60 }],
    },
  });
  // Final batch with shrunken non-Orca odometer
  clock += 60_000;
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${multiUser.token}` },
    body: {
      deviceId: 'dev_multi',
      client: { kind: 'cli', version: '0.7.12', platform: 'macOS' },
      account: { emailHash: multiHash, status: 'verified' },
      incompleteSync: false,
      syncedAt: clock, usageThroughAt: clock, lookbackDays: 31,
      odometer: { dbFiles: 1, allTimeSteps: 60, allTimeTokens: 1_500_000 },
      sessionWatermarks: [{ id: 'm_cli', steps: 60, tokens: 1_500_000, lastTsMs: clock }],
      buckets: [],
    },
  });
  const multiAlerts = await db.all(
    "SELECT kind FROM integrity_events WHERE member_id = ? AND kind IN ('odometer.shrink', 'session.wipe')",
    [multiUser.member.id],
  );
  assert.equal(multiAlerts.length, 0, 'Audit #3: mismatch + multi-batch first 0.7.12 sync must still cleanly re-baseline on final batch');
  const multiDevVer = await db.get('SELECT client_version FROM member_devices WHERE member_id = ? AND device_id = ?', [multiUser.member.id, 'dev_multi']);
  assert.equal(multiDevVer.client_version, '0.7.12');

  // 5. NativeOnly (NO prior Orca buckets) upgrading 0.7.11 -> 0.7.12 while deleting DBs MUST still fire high-severity odometer.shrink!
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${nativeOnly.token}` },
    body: {
      deviceId: 'dev_native',
      client: { kind: 'cli', version: '0.7.12', platform: 'macOS' },
      account: { emailHash: nativeHash, status: 'verified' },
      syncedAt: clock,
      usageThroughAt: clock,
      lookbackDays: 31,
      odometer: { dbFiles: 2, allTimeSteps: 80, allTimeTokens: 2_000_000 },
      sessionWatermarks: [{ id: 'nat_1', steps: 80, tokens: 2_000_000, lastTsMs: clock }],
      buckets: [],
    },
  });
  const nativeAlerts = await db.all(
    "SELECT kind, severity FROM integrity_events WHERE member_id = ? AND kind = 'odometer.shrink'",
    [nativeOnly.member.id],
  );
  assert.equal(nativeAlerts.length, 1, 'device without prior Orca history must NEVER bypass odometer.shrink on upgrade');
  assert.equal(nativeAlerts[0].severity, 'high');
});

test('self-hosted server-node hardening: 0o600 DB permissions, Brotli/Gzip compression, WAL-safe backup.sqlite, DDL cache invalidation, and idempotent close', async (t) => {
  const { mkdtempSync, rmSync, statSync, writeFileSync } = await import('node:fs');
  const { get: httpGet } = await import('node:http');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { brotliDecompressSync, gunzipSync } = await import('node:zlib');

  const dir = mkdtempSync(join(tmpdir(), 'agf-server-node-'));
  const dbPath = join(dir, 'data', 'family.db');

  const inst = await startNodeServer({
    port: 0,
    host: '127.0.0.1',
    dbPath,
    adminKey: 'adm_stage3_test',
    disableBackgroundJobs: true,
  });
  t.after(async () => {
    await inst.close();
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  });

  const baseUrl = `http://127.0.0.1:${inst.port}`;

  // Trigger initial migration & create a member
  const addRes = await fetch(`${baseUrl}/api/admin/members`, {
    method: 'POST',
    headers: { 'X-Admin-Key': 'adm_stage3_test', 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'SelfHostAlice' }),
  });
  assert.equal(addRes.status, 201);

  if (process.platform !== 'win32') {
    assert.equal(statSync(dbPath).mode & 0o777, 0o600, 'SQLite DB file must enforce 0o600 permissions');
  }

  // Raw HTTP request helper (bypasses undici auto-decompression to verify Content-Encoding & Vary)
  const rawGet = (path, headers = {}) =>
    new Promise((resolve, reject) => {
      const req = httpGet(`${baseUrl}${path}`, { headers }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      });
      req.on('error', reject);
    });

  const brRes = await rawGet('/', { 'Accept-Encoding': 'br, gzip' });
  assert.equal(brRes.status, 200);
  assert.equal(brRes.headers['content-encoding'], 'br');
  assert.match(String(brRes.headers.vary || ''), /Accept-Encoding/i);
  const htmlFromBr = brotliDecompressSync(brRes.body).toString('utf8');
  assert.ok(htmlFromBr.includes('<!doctype html>'));

  const gzRes = await rawGet('/', { 'Accept-Encoding': 'gzip' });
  assert.equal(gzRes.status, 200);
  assert.equal(gzRes.headers['content-encoding'], 'gzip');
  const htmlFromGz = gunzipSync(gzRes.body).toString('utf8');
  assert.equal(htmlFromGz, htmlFromBr);

  // WAL-safe online backup via GET /api/admin/backup.sqlite
  const unauthBackup = await fetch(`${baseUrl}/api/admin/backup.sqlite`);
  assert.equal(unauthBackup.status, 401);

  const backupRes = await fetch(`${baseUrl}/api/admin/backup.sqlite`, {
    headers: { 'X-Admin-Key': 'adm_stage3_test' },
  });
  assert.equal(backupRes.status, 200);
  assert.equal(backupRes.headers.get('content-type'), 'application/vnd.sqlite3');
  const backupBytes = Buffer.from(await backupRes.arrayBuffer());
  assert.equal(backupBytes.subarray(0, 15).toString('utf8'), 'SQLite format 3');

  const restoredPath = join(dir, 'restored.sqlite');
  writeFileSync(restoredPath, backupBytes);
  const restoredDb = createSqliteAdapter(restoredPath);
  try {
    const row = await restoredDb.get('SELECT name FROM members WHERE name = ?', ['SelfHostAlice']);
    assert.equal(row?.name, 'SelfHostAlice');

    // Verify statement cache invalidates cleanly on DDL ALTER TABLE
    await restoredDb.run('CREATE TABLE cache_ddl_test (id INTEGER PRIMARY KEY)');
    await restoredDb.run('INSERT INTO cache_ddl_test (id) VALUES (1)');
    assert.deepEqual({ ...(await restoredDb.get('SELECT * FROM cache_ddl_test WHERE id = ?', [1])) }, { id: 1 });
    await restoredDb.run("ALTER TABLE cache_ddl_test ADD COLUMN label TEXT DEFAULT 'after'");
    assert.deepEqual(
      { ...(await restoredDb.get('SELECT * FROM cache_ddl_test WHERE id = ?', [1])) },
      { id: 1, label: 'after' },
    );
  } finally {
    restoredDb.close();
  }

  // Re-entrant close settles cleanly without throwing
  await Promise.all([inst.close(), inst.close()]);
});

test('Stage 5 web dashboard: external immutable versioned assets, strict script-src self CSP, /api/board ETag 304, dialog ARIA, and zero window.confirm', async () => {
  const { SERVER_VERSION } = await import('../packages/server-core/src/http-utils.mjs');
  const db = createSqliteAdapter(':memory:');
  let clock = Date.UTC(2026, 11, 17, 12, 0, 0);
  const app = createApp({ db, adminKey: 'adm_stage5', nowFn: () => clock });

  // 1. GET /?assets=external serves lightweight HTML pointing to versioned immutable CSS & JS with strict script-src 'self',
  //    while default GET / serves the isolate-cached single-file HTML bundle for 100% backwards compatibility
  const defaultRootRes = await app(new Request('https://family.example/'));
  assert.equal(defaultRootRes.status, 200);
  assert.match(await defaultRootRes.text(), /<script>[\s\S]+<\/script>/);

  const rootRes = await app(new Request('https://family.example/?assets=external'));
  assert.equal(rootRes.status, 200);
  const csp = rootRes.headers.get('content-security-policy') || '';
  assert.match(csp, /script-src 'self';/, 'GET /?assets=external must drop unsafe-inline from script-src');
  const rootHtml = await rootRes.text();
  assert.ok(rootHtml.includes(`/assets/app.${SERVER_VERSION}.css`));
  assert.ok(rootHtml.includes(`/assets/app.${SERVER_VERSION}.js`));
  assert.doesNotMatch(rootHtml, /<script>[\s\S]+<\/script>/, 'external-assets HTML should not inline the 160KB JS bundle');

  // Verify ARIA dialog attributes on all 4 modals
  for (const id of ['guideOverlay', 'upgradeOverlay', 'adminOverlay', 'confirmOverlay']) {
    const tagRe = new RegExp(`id="${id}"[^>]*role="dialog"[^>]*aria-modal="true"|role="dialog"[^>]*aria-modal="true"[^>]*id="${id}"`);
    assert.match(rootHtml, tagRe, `${id} must declare role="dialog" and aria-modal="true"`);
  }

  // 2. Versioned CSS & JS bundles return weak ETag + Vary: Accept-Encoding + immutable caching + 304 on If-None-Match + HEAD
  const jsRes = await app(new Request(`https://family.example/assets/app.${SERVER_VERSION}.js`));
  assert.equal(jsRes.status, 200);
  assert.equal(jsRes.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.equal(jsRes.headers.get('vary'), 'Accept-Encoding');
  const jsEtag = jsRes.headers.get('etag');
  assert.match(jsEtag || '', /^W\/"agf-js-/);
  const jsSource = await jsRes.text();
  assert.doesNotThrow(() => new Function(jsSource), 'external JS bundle must parse cleanly');
  assert.ok(jsSource.includes('typeof showConfirmDialog === \'function\''), 'purge confirmation must prefer custom showConfirmDialog modal');
  assert.equal(jsSource.includes('CSS.escape('), false, 'meter tooltip re-anchoring must not depend on CSS.escape in headless runtimes');

  const js304 = await app(
    new Request(`https://family.example/assets/app.${SERVER_VERSION}.js`, {
      headers: { 'If-None-Match': jsEtag },
    }),
  );
  assert.equal(js304.status, 304);
  assert.equal(js304.headers.get('vary'), 'Accept-Encoding');
  assert.equal(await js304.text(), '');

  for (const headPath of ['/health', '/', `/assets/app.${SERVER_VERSION}.js`, '/api/board?period=today']) {
    const headRes = await app(new Request(`https://family.example${headPath}`, { method: 'HEAD' }));
    assert.equal(headRes.status, 200, `HEAD ${headPath} must return 200`);
    assert.equal(await headRes.text(), '', `HEAD ${headPath} must have empty body`);
  }

  const cssRes = await app(new Request(`https://family.example/assets/app.${SERVER_VERSION}.css`));
  assert.equal(cssRes.status, 200);
  assert.equal(cssRes.headers.get('cache-control'), 'public, max-age=31536000, immutable');

  // 3. GET /api/board emits weak ETag, returns 304 within same state, and invalidates ETag on mutation
  const b1 = await app(new Request('https://family.example/api/board?period=today'));
  assert.equal(b1.status, 200);
  const etag1 = b1.headers.get('etag');
  assert.match(etag1 || '', /^W\/"agf-[0-9a-f]{24}"$/);

  clock += 5_000; // 5s silent poll with zero DB changes
  const b304 = await app(
    new Request('https://family.example/api/board?period=today', {
      headers: { 'If-None-Match': etag1 },
    }),
  );
  assert.equal(b304.status, 304);
  assert.equal(await b304.text(), '');

  // Mutate board state (add a member) -> ETag MUST change and return 200 OK
  const createRes = await app(
    new Request('https://family.example/api/admin/members', {
      method: 'POST',
      headers: { 'X-Admin-Key': 'adm_stage5', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Bob' }),
    }),
  );
  assert.equal(createRes.status, 201);

  const b2 = await app(
    new Request('https://family.example/api/board?period=today', {
      headers: { 'If-None-Match': etag1 },
    }),
  );
  assert.equal(b2.status, 200);
  const etag2 = b2.headers.get('etag');
  assert.notEqual(etag2, etag1);
  const b2Json = await b2.json();
  assert.equal(b2Json.members.length, 1);

  db.close();
});

test('Stage 6 hardening: agy-family backup CLI works locally, via explicit --url/--admin-key, and via linked host config; backupTo rejects empty path', async (t) => {
  const { mkdtempSync, rmSync, existsSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join, resolve } = await import('node:path');
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { fileURLToPath } = await import('node:url');
  const execFileAsync = promisify(execFile);

  const tmp = mkdtempSync(join(tmpdir(), 'agy-family-backup-cli-'));
  const fakeHome = join(tmp, 'home');
  const liveDbPath = join(tmp, 'live.sqlite');
  const cliBin = resolve(fileURLToPath(new URL('../packages/cli/bin/agy-family.mjs', import.meta.url)));

  const inst = await startNodeServer({
    port: 0,
    host: '127.0.0.1',
    dbPath: liveDbPath,
    adminKey: 'adm_backup_cli_key',
    disableBackgroundJobs: true,
  });
  t.after(async () => {
    await inst.close();
    try {
      rmSync(tmp, { recursive: true, force: true });
    } catch {}
  });

  // backupTo('') must reject before resolve('') turns empty string into process.cwd()
  await assert.rejects(() => inst.db.backupTo('   '), /Backup destination path is required/);

  const base = `http://127.0.0.1:${inst.port}`;
  const createRes = await fetch(`${base}/api/admin/members`, {
    method: 'POST',
    headers: { 'X-Admin-Key': 'adm_backup_cli_key', 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Carol' }),
  });
  assert.equal(createRes.status, 201);

  const runCli = async (cliArgs) => {
    const { stdout, stderr } = await execFileAsync(process.execPath, [cliBin, ...cliArgs], {
      env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome },
      encoding: 'utf8',
      timeout: 15_000,
    });
    return { stdout, stderr };
  };

  // 1. Local --db backup
  const localOut = join(tmp, 'local-snap.sqlite');
  await runCli(['backup', '--db', liveDbPath, '--out', localOut]);
  assert.equal(existsSync(localOut), true);

  // 2. Remote explicit --url + --admin-key backup
  const explicitOut = join(tmp, 'remote-explicit.sqlite');
  await runCli(['backup', '--url', base, '--admin-key', 'adm_backup_cli_key', '--out', explicitOut]);
  assert.equal(existsSync(explicitOut), true);

  // 3. Remote linked-host backup (no --url / --admin-key flags)
  await runCli(['host', 'link', '--url', base, '--admin-key', 'adm_backup_cli_key']);
  const linkedOut = join(tmp, 'remote-linked.sqlite');
  await runCli(['backup', '--out', linkedOut]);
  assert.equal(existsSync(linkedOut), true);

  for (const snapPath of [localOut, explicitOut, linkedOut]) {
    const checkDb = createSqliteAdapter(snapPath);
    try {
      const row = await checkDb.get('SELECT name FROM members WHERE name = ?', ['Carol']);
      assert.equal(row?.name, 'Carol');
    } finally {
      checkDb.close();
    }
  }
});

test('admin can delete individual member devices (keep usage by default or purge usage) without breaking coverage, double-counting, or device ceiling', async () => {
  const db = createSqliteAdapter(':memory:');
  const adminKey = 'adm_dev_del_test_0001';
  let clock = Date.UTC(2026, 5, 10, 10, 0, 0);
  const app = createApp({ db, adminKey, autoMigrate: true, nowFn: () => clock });
  const req = async (path, { method = 'GET', headers = {}, body } = {}) =>
    app(
      new Request(`https://board.test${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'agy-family', ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );

  // Create member & sync 3 devices (2 on the same hour to verify conflict-safe merge into __removed__)
  const created = await (
    await req('/api/admin/members', {
      method: 'POST',
      headers: { 'X-Admin-Key': adminKey },
      body: { name: 'Alice', email: 'alice@family.test', role: 'manager' },
    })
  ).json();
  const aliceHash = await sha256Hex('alice@family.test');
  const curHour = Math.floor(clock / 3_600_000) * 3_600_000;
  const resetAt = clock + 6 * 86_400_000;

  const syncDev = (deviceId, { version = '0.7.18', inputTokens = 100_000, steps = 10, at = clock, withQuota = false } = {}) =>
    req('/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${created.token}` },
      body: {
        deviceId,
        client: { kind: 'cli', version, platform: 'macOS' },
        account: { emailHash: aliceHash, status: 'verified' },
        syncedAt: at,
        usageThroughAt: at,
        lookbackDays: 31,
        odometer: { dbFiles: 1, allTimeSteps: steps, allTimeTokens: inputTokens },
        buckets: [
          { hourMs: curHour, source: 'cli', model: 'Gemini 4 Neon', inputTokens, outputTokens: 10_000, cacheReadTokens: 0, steps },
        ],
        ...(withQuota
          ? {
              subscriptionQuota: {
                planTier: 'Google AI Ultra',
                source: 'agy-usage',
                emailHash: aliceHash,
                observedAt: at,
                buckets: {
                  'gemini-5h': { remainingFraction: 0.95, resetTime: new Date(at + 3 * 3_600_000).toISOString() },
                  'gemini-weekly': { remainingFraction: 0.90, resetTime: new Date(resetAt).toISOString() },
                  '3p-weekly': { remainingFraction: 1.0, resetTime: new Date(resetAt).toISOString() },
                },
              },
            }
          : {}),
      },
    });

  assert.equal((await syncDev('dev_keep', { version: '0.7.18', inputTokens: 100_000, steps: 10 })).status, 200);
  assert.equal((await syncDev('dev_old_a', { version: '0.7.14', inputTokens: 200_000, steps: 20 })).status, 200);
  assert.equal((await syncDev('dev_old_b', { version: '0.7.16', inputTokens: 300_000, steps: 30 })).status, 200);

  // Advance clock & push a newer quota observation from dev_keep ONLY -> dev_old_a & dev_old_b lag behind coverage
  clock += 30 * 60_000;
  assert.equal((await syncDev('dev_keep', { version: '0.7.18', inputTokens: 100_000, steps: 10, at: clock, withQuota: true })).status, 200);

  const boardBefore = await (await req('/api/board?period=7d')).json();
  assert.equal(boardBefore.members[0].deviceCount, 3);
  assert.equal(boardBefore.summary.subscriptionPools.gemini.status, 'pending');
  assert.equal(boardBefore.summary.subscriptionPools.gemini.reason, 'coverage');
  const totalUsdBefore = boardBefore.members[0].usedUsd;
  const totalTokensBefore = boardBefore.members[0].usedTokens;

  // Reject spoofing synthetic __removed__ deviceId via /api/sync
  const spoofRes = await syncDev('__removed__', { inputTokens: 50_000, steps: 5 });
  assert.equal(spoofRes.status, 400);

  // Validation checks
  assert.equal(
    (await req(`/api/admin/members/${created.member.id}/devices/__removed__`, { method: 'DELETE', headers: { 'X-Admin-Key': adminKey } })).status,
    400,
  );
  assert.equal(
    (await req(`/api/admin/members/${created.member.id}/devices/nonexistent`, { method: 'DELETE', headers: { 'X-Admin-Key': adminKey } })).status,
    404,
  );
  assert.equal(
    (await req(`/api/admin/members/mem_missing/devices/dev_old_a`, { method: 'DELETE', headers: { 'X-Admin-Key': adminKey } })).status,
    404,
  );
  assert.equal(
    (await req(`/api/admin/members/${created.member.id}/devices/dev_old_a`, { method: 'DELETE' })).status,
    401,
  );

  // 1) Delete dev_old_a (default: preserve historical usage)
  const delA = await (
    await req(`/api/admin/members/${created.member.id}/devices/dev_old_a`, {
      method: 'DELETE',
      headers: { 'X-Admin-Key': adminKey },
    })
  ).json();
  assert.equal(delA.ok, true);
  assert.equal(delA.purgeUsage, false);
  assert.equal(delA.archivedBuckets, 1);
  assert.equal(delA.purgedBuckets, 0);

  // 2) Delete dev_old_b (also default: merges into existing __removed__ bucket for the same hour without conflict!)
  const delB = await (
    await req(`/api/admin/members/${created.member.id}/devices/dev_old_b`, {
      method: 'DELETE',
      headers: { 'X-Admin-Key': adminKey },
      body: { purgeUsage: false },
    })
  ).json();
  assert.equal(delB.ok, true);
  assert.equal(delB.archivedBuckets, 1);

  // Board now shows 1 device, exact same total usage/tokens, AND weekly pool coverage is unblocked -> ready!
  const boardAfterKeep = await (await req('/api/board?period=7d')).json();
  assert.equal(boardAfterKeep.members[0].deviceCount, 1);
  assert.equal(boardAfterKeep.members[0].usedTokens, totalTokensBefore);
  assert.ok(Math.abs(boardAfterKeep.members[0].usedUsd - totalUsdBefore) < 0.01);
  assert.equal(boardAfterKeep.summary.subscriptionPools.gemini.status, 'ready');

  // Detail drawer hides __removed__ from devices list while preserving total usage
  const detailAfterKeep = await (await req(`/api/board/member/${created.member.id}?period=7d`)).json();
  assert.equal(detailAfterKeep.devices.length, 1);
  assert.equal(detailAfterKeep.devices[0].deviceTag, '#keep');
  assert.equal(detailAfterKeep.periodTokens, totalTokensBefore);

  // Admin overview reflects only dev_keep and refreshes member's last_client_version
  const overview = await (await req('/api/admin/overview', { headers: { 'X-Admin-Key': adminKey } })).json();
  assert.equal(overview.members[0].devices.length, 1);
  assert.equal(overview.members[0].devices[0].deviceId, 'dev_keep');
  assert.equal(overview.members[0].last_client_version, '0.7.18');

  // If retired dev_old_a is still running in the background and re-syncs the same historical bucket,
  // soft-retirement prevents 2x double-counting (unlike rewriting rows to __removed__) and can be re-retired cleanly!
  assert.equal((await syncDev('dev_old_a', { version: '0.7.14', inputTokens: 200_000, steps: 20, at: clock })).status, 200);
  const boardAfterResync = await (await req('/api/board?period=7d')).json();
  assert.equal(boardAfterResync.members[0].usedTokens, totalTokensBefore, 're-syncing a soft-retired device must never double-count historical usage');
  assert.equal(boardAfterResync.members[0].deviceCount, 2);
  assert.equal(
    (await req(`/api/admin/members/${created.member.id}/devices/dev_old_a`, { method: 'DELETE', headers: { 'X-Admin-Key': adminKey } })).status,
    200,
  );

  // 3) Sync a 4th device dev_temp and delete it WITH purgeUsage: true -> usage is permanently removed
  assert.equal((await syncDev('dev_temp', { version: '0.7.18', inputTokens: 500_000, steps: 50, at: clock })).status, 200);
  const boardWithTemp = await (await req('/api/board?period=7d')).json();
  assert.equal(boardWithTemp.members[0].deviceCount, 2);
  assert.ok(boardWithTemp.members[0].usedTokens > totalTokensBefore);

  const delTemp = await (
    await req(`/api/admin/members/${created.member.id}/devices/dev_temp?purgeUsage=1`, {
      method: 'DELETE',
      headers: { 'X-Admin-Key': adminKey },
      body: { purgeUsage: true },
    })
  ).json();
  assert.equal(delTemp.ok, true);
  assert.equal(delTemp.purgeUsage, true);
  assert.equal(delTemp.purgedBuckets, 1);
  assert.equal(
    (await db.get('SELECT COUNT(*) AS n FROM quota_solo_baselines'))?.n ?? 0,
    0,
    'purgeUsage must also reset quota_solo_baselines so purged spend cannot skew peer solo samples',
  );

  const boardAfterPurge = await (await req('/api/board?period=7d')).json();
  assert.equal(boardAfterPurge.members[0].deviceCount, 1);
  assert.equal(boardAfterPurge.members[0].usedTokens, totalTokensBefore);

  // 4) UI includes device delete action and confirm modal checkbox
  const html = await (await req('/')).text();
  assert.match(html, /data-act="delete-device"/);
  assert.match(html, /id="confirmOptWrap"/);
  assert.match(html, /id="confirmOptCheck"/);
});

test('dashboard UI polish: vertical semi-transparent bottom-right icon dock, footer GitHub icon, per-segment right-aligned clickable legend, and responsive admin lock button', () => {
  const html = renderDashboardHtml({ boardTitle: 'UI Polish Test' });
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'dashboard HTML should contain an inline script block');
  assert.doesNotThrow(() => new Function(scriptMatch[1]), 'inline dashboard script must parse cleanly');

  // 1) Vertical semi-transparent bottom-right .header-actions (4-icon .dock-group + standalone orange #adminBtn)
  assert.match(html, /<\/main>\s*<div class="header-actions" role="toolbar"/);
  assert.match(html, /\.header-actions\s*\{[^}]*position:\s*fixed;[^}]*flex-direction:\s*column;[^}]*opacity:\s*0\.78;/s);
  assert.match(html, /<button[^>]*id="adminBtn"[\s\S]*<\/button>\s*<div class="dock-group">/);
  for (const id of ['guideBtn', 'exportCsvBtn', 'langBtn', 'themeBtn', 'adminBtn']) {
    assert.match(html, new RegExp(`id="${id}"`), `vertical icon dock must include #${id}`);
  }
  assert.doesNotMatch(html, /id="githubNavBtn"/, 'duplicate top/dock GitHub button should be merged into footer');
  assert.match(html, /class="btn dock-btn dock-btn-primary"\s+id="adminBtn"/, '#adminBtn should use distinct primary accent class');
  assert.match(html, /body\.modal-open\s+\.header-actions\s*\{[^}]*pointer-events:\s*none;/s);

  // 2) Footer GitHub link includes Octocat SVG icon before GitHub text
  const footerGhMatch = html.match(/<a[^>]*id="footerGithubLink"[^>]*>[\s\S]*?<\/a>/);
  assert.ok(footerGhMatch, '#footerGithubLink should be present');
  assert.match(footerGhMatch[0], /<svg[\s\S]*<\/svg>\s*<span>GitHub<\/span>/);

  // 3) Responsive #adminLockBtn with icon + inner data-i18n span and no inline width:100%
  assert.match(html, /<button[^>]*id="adminLockBtn"[^>]*>/);
  const lockBtnTag = html.match(/<button[^>]*id="adminLockBtn"[^>]*>[\s\S]*?<\/button>/)?.[0] || '';
  assert.ok(lockBtnTag.includes('class="btn btn-sm sidebar-lock-btn"'), 'lock button should use .sidebar-lock-btn');
  assert.ok(!lockBtnTag.includes('width:100%'), 'lock button must not hardcode inline width:100%');
  assert.ok(lockBtnTag.includes('<span data-i18n="lock">'), 'lock button label span should carry data-i18n="lock"');
  assert.match(html, /\.settings-modal\.is-locked\s+\.settings-sidebar\s*\{\s*display:\s*none;/);
  assert.match(html, /\.settings-modal:not\(\.is-locked\)\s+\.settings-sidebar\s*\{[^}]*display:\s*grid;/s);

  // 4) Unified bar+label segment buttons with top-right caption, borderless/paddingless label, and per-cycle dismissible reconcile banner
  assert.match(html, /class="panel-caption ribbon-head-note"\s+id="shareRibbonCaption"/);
  assert.match(html, /\.ribbon-label\s*\{[^}]*padding:\s*0;[^}]*border:\s*none;/s);
  assert.match(scriptMatch[1], /class="ribbon-seg ribbon-seg-btn/);
  assert.match(scriptMatch[1], /class="ribbon-bar"/);
  assert.match(scriptMatch[1], /class="ribbon-label"/);
  assert.match(scriptMatch[1], /data-dismiss-reconcile=/);
  assert.match(scriptMatch[1], /agf_dismiss_reconcile_key/);
  assert.match(scriptMatch[1], /data-dismiss-coverage=/);
  assert.match(scriptMatch[1], /agf_dismiss_coverage_key/);
  assert.match(scriptMatch[1], /function layoutShareLegend\(\)/);
  assert.match(scriptMatch[1], /function syncLegendActiveState\(\)/);
});

test('clean mode and standalone privacy tab: dock toggle, module config, hidden small text, and settings persistence', async () => {
  const html = renderDashboardHtml({ boardTitle: 'Clean Mode Test' });
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'dashboard HTML should contain an inline script block');
  assert.doesNotThrow(() => new Function(scriptMatch[1]), 'inline dashboard script must parse cleanly');

  // 1) Right-side dock includes #cleanModeBtn inside .dock-group
  assert.match(html, /<div class="dock-group">[\s\S]*id="cleanModeBtn"[\s\S]*<\/div>/);

  // 2) Privacy tab is standalone and placed right after Notifications and before Integrity audit
  assert.match(
    html,
    /data-tab="notify"[\s\S]*data-tab="privacy"[\s\S]*data-tab="audit"/,
  );
  assert.match(html, /id="pane-privacy"/);
  assert.match(html, /id="cleanModeSwitchList"/);
  assert.match(html, /id="savePrivacyBtn"/);
  // Access & privacy controls live inside #pane-privacy, not #pane-rules
  const rulesPane = html.match(/id="pane-rules">([\s\S]*?)id="pane-notify"/)?.[1] || '';
  assert.doesNotMatch(rulesPane, /id="setAccessMode"/, 'access & privacy must be moved out of #pane-rules');
  const privacyPane = html.match(/id="pane-privacy">([\s\S]*?)id="pane-audit"/)?.[1] || '';
  assert.match(privacyPane, /id="setAccessMode"/);
  assert.match(privacyPane, /id="setMaskEmail"/);
  assert.match(privacyPane, /id="setMaskIp"/);
  assert.match(privacyPane, /data-cm-key="chart"/);
  assert.doesNotMatch(privacyPane, /id="setCmKpiTotal"[^>]*checked/, 'kpiTotal should default to hidden in clean mode');
  assert.doesNotMatch(privacyPane, /id="setCmKpiQuota"[^>]*checked/, 'kpiQuota should default to hidden in clean mode');

  // 3) Clean mode CSS hides small helper descriptions, Tokens/steps column, and device row
  //    while keeping online status (.member-sub), inline master account (#kpiMasterAcct), reported share cost (td.col-share .sub-cell), and over-quota alerts (#myStatusBanner, #reconcileBanner) visible
  assert.match(html, /id="kpiMasterTitle"[\s\S]*id="kpiMasterAcct"/, 'master account should render inline after #kpiMasterTitle');
  assert.match(html, /html\[data-clean-mode="on"\]\s+\.kpi-sub[\s\S]*\.panel-caption[\s\S]*\.member-dev-row[\s\S]*th\.col-tok[\s\S]*td\.col-tok[\s\S]*display:\s*none\s*!important;/);
  assert.doesNotMatch(html, /html\[data-clean-mode="on"\]\s+td\.col-share\s+\.sub-cell/, 'clean mode should keep reported share cost visible');
  assert.doesNotMatch(html, /html\[data-clean-mode="on"\]\s+\.member-sub/, 'clean mode should keep .member-sub (online status + account email) visible');
  assert.doesNotMatch(html, /data-cm-banners="hide"\]\s+#myStatusBanner/, 'clean mode should keep #myStatusBanner (personal over-quota alert) visible');
  assert.doesNotMatch(html, /data-cm-banners="hide"\]\s+#reconcileBanner/, 'clean mode should keep #reconcileBanner (master quota alert) visible');
  assert.match(html, /html\[data-clean-mode="on"\]\[data-cm-chart="hide"\]\[data-cm-models="show"\]\s+\.telemetry-col[\s\S]*grid-template-rows:\s*minmax\(0,\s*1fr\);/);
  assert.match(html, /html\[data-clean-mode="on"\]\[data-cm-any-telemetry="hide"\]\s+\.workspace-grid/);

  // 4) Server persists and returns normalized cleanModeConfig via PATCH /api/admin/settings & GET /api/board
  const adminKey = 'adm_clean_mode_test';
  const db = createSqliteAdapter(':memory:');
  const app = createApp({ db, adminKey, autoMigrate: true });
  const req = (path, init = {}) =>
    app(new Request(`https://board.test${path}`, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'agy-family',
        ...(init.headers || {}),
      },
    }));

  const patchRes = await req('/api/admin/settings', {
    method: 'PATCH',
    headers: { 'X-Admin-Key': adminKey },
    body: JSON.stringify({
      cleanModeConfig: { kpiMaster: false, chart: true, models: 'invalid', unknownKey: true },
    }),
  });
  assert.equal(patchRes.status, 200);
  const patchData = await patchRes.json();
  assert.equal(patchData.settings.cleanModeConfig.kpiMaster, false);
  assert.equal(patchData.settings.cleanModeConfig.chart, true);
  assert.equal(patchData.settings.cleanModeConfig.models, false, 'invalid boolean should fall back to default false');
  assert.equal('unknownKey' in patchData.settings.cleanModeConfig, false, 'unknown keys must be stripped');

  const boardRes = await req('/api/board?period=7d');
  assert.equal(boardRes.status, 200);
  const board = await boardRes.json();
  assert.equal(board.rules.cleanModeConfig.kpiMaster, false);
  assert.equal(board.rules.cleanModeConfig.kpiTotal, false);
  assert.equal(board.rules.cleanModeConfig.kpiQuota, false);
  assert.equal(board.rules.cleanModeConfig.chart, true);
  assert.equal(board.rules.cleanModeConfig.ribbon, true);
});

test('Issue #50: decoupled model quota multipliers prevent Carbon 3x burn from inflating idle Neon teammates, preserve live models.dev pricing sync, and prevent false solo-rate flags', async (t) => {
  const db = createSqliteAdapter(':memory:');
  t.after(() => db.close());
  let clock = Date.UTC(2026, 11, 20, 10, 0, 0);
  const hour = 3_600_000;
  const resetWk = clock + 5 * 24 * hour;
  const resetWkIso = new Date(resetWk).toISOString();
  const adminKey = 'adm-issue-50';
  const aliceEmail = 'alice-50@gmail.com';
  const bobEmail = 'bob-50@gmail.com';
  const aliceHash = await sha256Hex(aliceEmail);
  const bobHash = await sha256Hex(bobEmail);

  let mockModelsDevCarbonInput = 4.0;
  let mockModelsDevCarbonOutput = 20.0;
  const app = createApp({
    db,
    adminKey,
    publicBaseUrl: 'https://issue50.test',
    nowFn: () => clock,
    fetchFn: async (url) => {
      if (String(url).includes('models.dev')) {
        return Response.json({
          google: {
            models: {
              'gemini-4-carbon': {
                name: 'Gemini 4 Carbon',
                cost: { input: mockModelsDevCarbonInput, output: mockModelsDevCarbonOutput, cache_read: 0.2 },
              },
              'gemini-4-neon': {
                name: 'Gemini 4 Neon',
                cost: { input: 3.0, output: 15.0, cache_read: 0.15 },
              },
              'gemini-4-hydrogen': {
                name: 'Gemini 4 Hydrogen',
                cost: { input: 1.5, output: 7.5, cache_read: 0.075 },
              },
              'gemini-helium': {
                name: 'Gemini Helium',
                cost: { input: 1.5, output: 7.5, cache_read: 0.075 },
              },
              'claude-opus-5-5': {
                name: 'Claude Opus 5.5',
                cost: { input: 4.0, output: 20.0, cache_read: 0.2 },
              },
            },
          },
        });
      }
      return Response.json({ ok: true });
    },
  });

  const req = (path, { method = 'GET', headers = {}, body } = {}) =>
    app(
      new Request(`https://issue50.test${path}`, {
        method,
        headers: {
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...headers,
        },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );

  // Enable auto-lock so we verify idle Neon teammates are never falsely warned/locked when a peer burns Carbon
  await req('/api/admin/settings', {
    method: 'PATCH',
    headers: { 'X-Admin-Key': adminKey },
    body: { overQuotaAction: 'auto-lock', warnPct: 80 },
  });

  const alice = await (
    await req('/api/admin/members', {
      method: 'POST',
      headers: { 'X-Admin-Key': adminKey },
      body: { name: 'Alice', role: 'manager', email: aliceEmail, quotaPct: 50 },
    })
  ).json();
  const bob = await (
    await req('/api/admin/members', {
      method: 'POST',
      headers: { 'X-Admin-Key': adminKey },
      body: { name: 'Bob', role: 'member', email: bobEmail, quotaPct: 50 },
    })
  ).json();

  const syncMember = async (m, devId, emailHash, buckets, weeklyRemFraction = null) => {
    const res = await req('/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${m.token}` },
      body: {
        deviceId: devId,
        client: { kind: 'cli', version: '0.7.21', platform: 'darwin' },
        syncedAt: clock,
        usageThroughAt: clock,
        lookbackDays: 14,
        account: { status: 'verified', emailHash },
        odometer: { dbFiles: 2, allTimeSteps: 500, allTimeTokens: 500_000_000 },
        buckets,
        ...(weeklyRemFraction !== null
          ? {
              subscriptionQuota: {
                planTier: 'Google AI Pro',
                observedAt: clock,
                emailHash,
                buckets: {
                  'gemini-weekly': { remainingFraction: weeklyRemFraction, resetTime: resetWkIso },
                },
              },
            }
          : {}),
      },
    });
    assert.equal(res.status, 200);
    return res.json();
  };

  // 1) Validation guards on PATCH /api/admin/settings quotaMultipliers
  for (const bad of [0, [], 'bad', { 'gemini-4-carbon': 0 }, { 'gemini-4-carbon': -2 }, { 'gemini-4-carbon': 101 }]) {
    const badRes = await req('/api/admin/settings', {
      method: 'PATCH',
      headers: { 'X-Admin-Key': adminKey },
      body: { quotaMultipliers: bad },
    });
    assert.equal(badRes.status, 400);
  }

  // 2) Step A: Alice uses $30 of Gemini 4 Neon (10M input @ $3/1M, 1x weight = $30), consuming 25% of weekly Pro pool (100% -> 75%).
  const h0 = Math.floor(clock / hour) * hour;
  await syncMember(bob, 'dev_bob', bobHash, []);
  await syncMember(
    alice,
    'dev_alice',
    aliceHash,
    [{ hourMs: h0, source: 'cli', model: 'Gemini 4 Neon', inputTokens: 10_000_000, outputTokens: 0, cacheReadTokens: 0, steps: 40 }],
    0.75,
  );

  const boardStepA = await (await req('/api/board?period=7d')).json();
  const aliceA = boardStepA.members.find((m) => m.id === alice.member.id);
  assert.equal(aliceA.usedUsd, 30);
  assert.equal(aliceA.subscriptionUsage.gemini.memberPoolPct, 25);
  assert.equal(aliceA.subscriptionUsage.gemini.quotaUsedPct, 50);
  assert.equal(aliceA.subscriptionUsage.gemini.status, 'ok');

  // 3) Step B: Alice STOPS completely (0 new tokens)! Bob burns $30 API list-price of Gemini 4 Carbon
  //    (7.5M input @ $4/1M = $30 reference USD, 3x built-in quota weight = $90), draining remaining 75% -> 0%!
  clock += hour;
  const h1 = Math.floor(clock / hour) * hour;
  await syncMember(alice, 'dev_alice', aliceHash, []);
  await syncMember(
    bob,
    'dev_bob',
    bobHash,
    [{ hourMs: h1, source: 'cli', model: 'Gemini 4 Carbon', inputTokens: 7_500_000, outputTokens: 0, cacheReadTokens: 0, steps: 35 }],
    0.0,
  );

  const boardStepB = await (await req('/api/board?period=7d')).json();
  const aliceB = boardStepB.members.find((m) => m.id === alice.member.id);
  const bobB = boardStepB.members.find((m) => m.id === bob.member.id);

  // Reference USD MUST stay strictly 1x API list price ($30 + $30 = $60), unaffected by quotaMultiplier!
  assert.equal(aliceB.usedUsd, 30);
  assert.equal(bobB.usedUsd, 30);
  assert.equal(boardStepB.summary.totalUsd, 60);

  // Subscription weekly pool attribution MUST reflect 3x Carbon weight ($30 : $90 = 25% : 75%):
  // Idle Alice stays frozen at 25% (50% of her 50% share, ok), while Bob takes 75% (150% of his 50% share, over & auto-locked)!
  assert.equal(aliceB.subscriptionUsage.gemini.memberPoolPct, 25, 'idle Neon user must NOT be inflated when peer burns Carbon');
  assert.equal(aliceB.subscriptionUsage.gemini.quotaUsedPct, 50);
  assert.equal(aliceB.subscriptionUsage.gemini.status, 'ok');
  assert.equal(bobB.subscriptionUsage.gemini.memberPoolPct, 75);
  assert.equal(bobB.subscriptionUsage.gemini.quotaUsedPct, 150);
  assert.equal(bobB.subscriptionUsage.gemini.status, 'over');
  assert.equal(bobB.lock.locked, true);

  // Public board payload exposes active non-1x quota multipliers on both rules and model cards
  assert.deepEqual(boardStepB.rules.quotaMultipliers, [
    { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', multiplier: 3, source: 'builtin' },
  ]);
  const carbonCard = boardStepB.modelBreakdown.find((m) => m.model === 'Gemini 4 Carbon');
  const neonCard = boardStepB.modelBreakdown.find((m) => m.model === 'Gemini 4 Neon');
  assert.equal(carbonCard.usd, 30);
  assert.equal(carbonCard.rate.quotaMultiplier, 3);
  assert.equal(carbonCard.rate.quotaMultiplierSource, 'builtin');
  assert.equal(neonCard.usd, 30);
  assert.equal(neonCard.rate.quotaMultiplier, 1);

  const bobDetail = await (await req(`/api/board/member/${bob.member.id}?period=7d`)).json();
  assert.equal(bobDetail.periodUsd, 30);
  assert.equal(bobDetail.modelBreakdown[0].rate.quotaMultiplier, 3);

  // 4) Decoupled future price/multiplier updates:
  //    Admin customizes Carbon multiplier to 2x WITHOUT touching customPricing -> then models.dev cuts Carbon API input price $4 -> $2!
  const setMult2 = await (
    await req('/api/admin/settings', {
      method: 'PATCH',
      headers: { 'X-Admin-Key': adminKey },
      body: { quotaMultipliers: { 'gemini-4-carbon': 2 } },
    })
  ).json();
  assert.equal(setMult2.ok, true);
  assert.equal(setMult2.settings.customPricing, null, 'editing quotaMultipliers must never freeze customPricing');
  assert.deepEqual(setMult2.settings.quotaMultipliers, { 'gemini-4-carbon': 2 });

  mockModelsDevCarbonInput = 2.0;
  mockModelsDevCarbonOutput = 10.0;
  const syncRates = await (
    await req('/api/admin/pricing-sync', {
      method: 'POST',
      headers: { 'X-Admin-Key': adminKey },
      body: { source: 'models.dev' },
    })
  ).json();
  assert.equal(syncRates.ok, true);
  assert.equal(syncRates.updated, true);

  // Now Carbon API price auto-updated to $2/1M (7.5M * $2 = $15 reference USD!) AND custom 2x multiplier stayed intact ($15 * 2 = $30 weighted, equal to Alice's $30 Neon = 50% : 50%)!
  const boardAfterPriceCut = await (await req('/api/board?period=7d')).json();
  const bobAfterCut = boardAfterPriceCut.members.find((m) => m.id === bob.member.id);
  const aliceAfterCut = boardAfterPriceCut.members.find((m) => m.id === alice.member.id);
  assert.equal(bobAfterCut.usedUsd, 15, 'models.dev price cut must flow through to reference USD automatically');
  assert.equal(aliceAfterCut.subscriptionUsage.gemini.memberPoolPct, 50);
  assert.equal(bobAfterCut.subscriptionUsage.gemini.memberPoolPct, 50);
  assert.deepEqual(boardAfterPriceCut.rules.quotaMultipliers, [
    { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', multiplier: 2, source: 'custom' },
  ]);

  // Admin can also override Carbon's built-in 3x multiplier all the way down to 1x, and later reset to null (restoring built-in 3x)
  await req('/api/admin/settings', {
    method: 'PATCH',
    headers: { 'X-Admin-Key': adminKey },
    body: { quotaMultipliers: { 'gemini-4-carbon': 1 } },
  });
  const overviewAt1x = await (await req('/api/admin/overview', { headers: { 'X-Admin-Key': adminKey } })).json();
  const carbonRow1x = overviewAt1x.pricingTable.find((r) => r.id === 'gemini-4-carbon');
  assert.equal(carbonRow1x.quotaMultiplier, 1);
  assert.equal(carbonRow1x.defaultQuotaMultiplier, 3);
  assert.equal(carbonRow1x.isCustomMultiplier, true);

  await req('/api/admin/settings', {
    method: 'PATCH',
    headers: { 'X-Admin-Key': adminKey },
    body: { quotaMultipliers: null },
  });
  const overviewReset = await (await req('/api/admin/overview', { headers: { 'X-Admin-Key': adminKey } })).json();
  const carbonRowReset = overviewReset.pricingTable.find((r) => r.id === 'gemini-4-carbon');
  assert.equal(carbonRowReset.quotaMultiplier, 3);
  assert.equal(carbonRowReset.isCustomMultiplier, false);

  // 5) Solo-rate anti-false-positive verification:
  //    Reset weekly cycle to 100% and restore Carbon API price to $4/$20; run 3 solo Neon -5% drops by Alice ($6 each = $1.20/1%)
  //    and 4 solo Carbon -5% drops by Bob ($2 API list price each = $0.40/1% raw, $6 weighted = $1.20/1% weighted).
  //    Bob MUST NOT be falsely flagged for `rate.underreport`!
  mockModelsDevCarbonInput = 4.0;
  mockModelsDevCarbonOutput = 20.0;
  await req('/api/admin/pricing-sync', {
    method: 'POST',
    headers: { 'X-Admin-Key': adminKey },
    body: { source: 'models.dev' },
  });
  clock += 6 * 24 * hour;
  const resetWk2Iso = new Date(clock + 7 * 24 * hour).toISOString();
  const syncWk2 = async (m, devId, emailHash, buckets, remFrac = null) => {
    const res = await req('/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${m.token}` },
      body: {
        deviceId: devId,
        client: { kind: 'cli', version: '0.7.21', platform: 'darwin' },
        syncedAt: clock,
        usageThroughAt: clock,
        lookbackDays: 14,
        account: { status: 'verified', emailHash },
        odometer: { dbFiles: 3, allTimeSteps: 900, allTimeTokens: 900_000_000 },
        buckets,
        ...(remFrac !== null
          ? {
              subscriptionQuota: {
                planTier: 'Google AI Pro',
                observedAt: clock,
                emailHash,
                buckets: { 'gemini-weekly': { remainingFraction: remFrac, resetTime: resetWk2Iso } },
              },
            }
          : {}),
      },
    });
    assert.equal(res.status, 200);
  };

  let rem = 1.0;
  await syncWk2(bob, 'dev_bob', bobHash, []);
  await syncWk2(alice, 'dev_alice', aliceHash, [], rem);
  for (let i = 0; i < 3; i++) {
    clock += hour;
    const hb = Math.floor(clock / hour) * hour;
    rem = Math.round((rem - 0.05) * 100) / 100;
    await syncWk2(bob, 'dev_bob', bobHash, []);
    await syncWk2(
      alice,
      'dev_alice',
      aliceHash,
      [{ hourMs: hb, source: 'cli', model: 'Gemini 4 Neon', inputTokens: 2_000_000, outputTokens: 0, cacheReadTokens: 0, steps: 10 }],
      rem,
    );
  }
  for (let i = 0; i < 4; i++) {
    clock += hour;
    const hb = Math.floor(clock / hour) * hour;
    rem = Math.round((rem - 0.05) * 100) / 100;
    await syncWk2(alice, 'dev_alice', aliceHash, []);
    await syncWk2(
      bob,
      'dev_bob',
      bobHash,
      [{ hourMs: hb, source: 'cli', model: 'Gemini 4 Carbon', inputTokens: 500_000, outputTokens: 0, cacheReadTokens: 0, steps: 10 }],
      rem,
    );
  }
  const soloSamples = await db.all("SELECT member_id, usd_per_pct FROM quota_solo_samples WHERE pool = 'gemini'");
  assert.equal(soloSamples.length, 7);
  for (const s of soloSamples) {
    assert.equal(s.usd_per_pct, 1.2, 'both Neon ($6 * 1x / 5%) and Carbon ($2 * 3x / 5%) calibrate to $1.20/1%');
  }
  const underreportEvents = await db.all("SELECT * FROM integrity_events WHERE kind = 'rate.underreport'");
  assert.equal(underreportEvents.length, 0, 'honest Carbon user must never trigger false rate.underreport flags');

  // 6) Mid-cycle multiplier edit clears stale covered_usd & solo samples; no-op PATCH preserves them;
  //    unlisted custom models (e.g. model-9999) appear in rules.quotaMultipliers and Admin pricingTable;
  //    and pre-v0.7.22 upgrade calibration resets stale 1x Gemini watermarks/solo rows once.
  const wmBeforeEdit = await db.get("SELECT covered_pct, covered_usd FROM quota_pool_changes WHERE pool = 'gemini-weekly'");
  assert.ok(wmBeforeEdit && wmBeforeEdit.covered_usd !== null);
  // No-op PATCH (`quotaMultipliers: null` when already `null`) MUST NOT wipe covered_usd or solo samples
  await req('/api/admin/settings', {
    method: 'PATCH',
    headers: { 'X-Admin-Key': adminKey },
    body: { quotaMultipliers: null },
  });
  assert.equal(
    (await db.get("SELECT covered_usd FROM quota_pool_changes WHERE pool = 'gemini-weekly'")).covered_usd,
    wmBeforeEdit.covered_usd,
    'no-op settings PATCH must not wipe covered_usd',
  );
  assert.equal((await db.all("SELECT id FROM quota_solo_samples WHERE pool = 'gemini'")).length, 7);

  // Real multiplier edit (`gemini-4-carbon: 1` + unlisted `model-9999: 2.5`) clears stale covered_usd & solo samples
  // and exposes `model-9999` in both public `rules.quotaMultipliers` and Admin `pricingTable`
  await req('/api/admin/settings', {
    method: 'PATCH',
    headers: { 'X-Admin-Key': adminKey },
    body: { quotaMultipliers: { 'gemini-4-carbon': 1, 'model-9999': 2.5, 'gemini-3-flash': 2 } },
  });
  assert.equal(
    (await db.get("SELECT covered_usd FROM quota_pool_changes WHERE pool = 'gemini-weekly'")).covered_usd,
    null,
    'multiplier change must clear obsolete covered_usd watermark',
  );
  assert.equal(
    (await db.all('SELECT id FROM quota_solo_samples')).length,
    0,
    'multiplier change must clear prior-basis solo samples so old/new weights never cross-compare',
  );
  const boardCustomUnlisted = await (await req('/api/board?period=7d')).json();
  assert.ok(boardCustomUnlisted.rules.quotaMultipliers.some((x) => x.id === 'model-9999' && x.multiplier === 2.5));
  const ovInherited = await (await req('/api/admin/overview', { headers: { 'X-Admin-Key': adminKey } })).json();
  const unlistedRow = ovInherited.pricingTable.find((r) => r.id === 'model-9999');
  assert.ok(unlistedRow && unlistedRow.isCustomMultiplier && unlistedRow.quotaMultiplier === 2.5);
  const flashBaseRow = ovInherited.pricingTable.find((r) => r.id === 'gemini-3-flash');
  const flashPrevRow = ovInherited.pricingTable.find((r) => r.id === 'gemini-3-flash-preview');
  assert.equal(flashBaseRow.isCustomMultiplier, true);
  assert.equal(flashPrevRow.quotaMultiplier, 2);
  assert.equal(flashPrevRow.isCustomMultiplier, false, 'inherited -preview row must not pretend to have a direct custom key');
  assert.equal(flashPrevRow.fallbackQuotaMultiplier, 2);

  // Verify pre-v0.7.22 database upgrade calibration (`quota_multipliers_calibrated_v1` absent) resets 1x Gemini rows while preserving 3p
  await db.run("DELETE FROM settings WHERE key IN ('schema_version', 'quota_multipliers_calibrated_v1')");
  await db.run(
    "INSERT OR REPLACE INTO quota_pool_changes (pool, remaining_pct, reset_at, observed_at, covered_pct, covered_at, covered_usd, baseline_json) VALUES ('gemini-weekly', 80, ?, ?, 80, ?, 40, ?)",
    [resetWk, clock, clock, JSON.stringify({ usdPerPct: 2.0 })],
  );
  await db.run(
    "INSERT OR REPLACE INTO quota_pool_changes (pool, remaining_pct, reset_at, observed_at, covered_pct, covered_at, covered_usd, baseline_json) VALUES ('3p-weekly', 80, ?, ?, 80, ?, 25, ?)",
    [resetWk, clock, clock, JSON.stringify({ usdPerPct: 1.25 })],
  );
  await ensureSchema(db);
  const gemAfterMig = await db.get(
    "SELECT covered_pct, covered_usd, baseline_json, json_type(baseline_json, '$.invalidatedAt') AS inv_type FROM quota_pool_changes WHERE pool = 'gemini-weekly'",
  );
  const tpAfterMig = await db.get("SELECT covered_pct, covered_usd, baseline_json FROM quota_pool_changes WHERE pool = '3p-weekly'");
  assert.equal(gemAfterMig.covered_pct, null);
  assert.equal(gemAfterMig.covered_usd, null);
  assert.ok(JSON.parse(gemAfterMig.baseline_json).invalidatedAt > 0);
  assert.equal(gemAfterMig.inv_type, 'integer', 'R2-P1-2: invalidatedAt in SQLite must have json_type=integer, never real');
  assert.equal(tpAfterMig.covered_usd, 25, '3p-weekly watermark must remain untouched during Gemini Carbon 3x calibration');

  // 7) R2-P1-1 regression: post-edit re-calibrated watermark (at older `obsAt <= invalidatedAt`) MUST remain active
  //    during subsequent offline-peer coverage lag so online members are never falsely auto-locked!
  const charlieEmail = 'charlie-50@gmail.com';
  const charlieHash = await sha256Hex(charlieEmail);
  await req(`/api/admin/members/${alice.member.id}`, {
    method: 'PATCH',
    headers: { 'X-Admin-Key': adminKey },
    body: { quotaPct: 30 },
  });
  const charlie = await (
    await req('/api/admin/members', {
      method: 'POST',
      headers: { 'X-Admin-Key': adminKey },
      body: { name: 'Charlie', role: 'member', email: charlieEmail, quotaPct: 20 },
    })
  ).json();
  assert.equal(charlie.ok, true);
  // Start fresh cycle at 12:00: Bob burns 10M Carbon ($40 API), pool drops 100% -> 80%, all 3 members synced
  clock += 8 * 24 * hour;
  const resetWk3Iso = new Date(clock + 7 * 24 * hour).toISOString();
  const syncWk3 = async (m, devId, emailHash, buckets, remFrac = null) => {
    const res = await req('/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${m.token}` },
      body: {
        deviceId: devId,
        client: { kind: 'cli', version: '0.7.21', platform: 'darwin' },
        syncedAt: clock,
        usageThroughAt: clock,
        lookbackDays: 14,
        account: { status: 'verified', emailHash },
        odometer: { dbFiles: 4, allTimeSteps: 1200, allTimeTokens: 1_200_000_000 },
        buckets,
        ...(remFrac !== null
          ? {
              subscriptionQuota: {
                planTier: 'Google AI Pro',
                observedAt: clock,
                emailHash,
                buckets: { 'gemini-weekly': { remainingFraction: remFrac, resetTime: resetWk3Iso } },
              },
            }
          : {}),
      },
    });
    assert.equal(res.status, 200);
  };
  // 12:02: Alice observes 80% shared pool first (`observedAt = 12:02`); Charlie syncs at 12:02;
  // 12:03 (+1m, R3-P0-1 regression): Bob catches up in the same hour (`updated_at = 12:03 > observedAt = 12:02`)!
  const h3_0 = Math.floor(clock / hour) * hour;
  clock += 2 * 60_000;
  await syncWk3(alice, 'dev_alice', aliceHash, [], 0.80);
  await syncWk3(charlie, 'dev_charlie', charlieHash, []);
  clock += 60_000;
  await syncWk3(
    bob,
    'dev_bob',
    bobHash,
    [{ hourMs: h3_0, source: 'cli', model: 'Gemini 4 Carbon', inputTokens: 10_000_000, outputTokens: 0, cacheReadTokens: 0, steps: 25 }],
    0.80,
  );
  const initialCatchupWm = await db.get("SELECT covered_pct, covered_usd FROM quota_pool_changes WHERE pool = 'gemini-weekly'");
  assert.equal(initialCatchupWm.covered_pct, 80);
  assert.equal(Math.round(initialCatchupWm.covered_usd), 40, 'R3-P0-1: spender catch-up sync after quota observer must record full covered_usd');
  // 12:10: Admin edits Carbon multiplier to 2x (`invalidatedAt = 12:10 > obsAt = 12:00`)
  clock += 10 * 60_000;
  await req('/api/admin/settings', {
    method: 'PATCH',
    headers: { 'X-Admin-Key': adminKey },
    body: { quotaMultipliers: { 'gemini-4-carbon': 2 } },
  });
  // 12:15: All 3 members sync while pool is still at 80% (`obsAt = 12:00 <= invalidatedAt = 12:10`) -> re-calibrates covered_usd = 80
  clock += 5 * 60_000;
  await syncWk3(alice, 'dev_alice', aliceHash, []);
  await syncWk3(charlie, 'dev_charlie', charlieHash, []);
  await syncWk3(bob, 'dev_bob', bobHash, []);
  const recalWm = await db.get("SELECT covered_pct, covered_usd FROM quota_pool_changes WHERE pool = 'gemini-weekly'");
  assert.equal(recalWm.covered_pct, 80);
  assert.equal(Math.round(recalWm.covered_usd), 80);
  // 13:05: Charlie goes offline and burns 31% (80% -> 49%) unsynced; Bob sends 1 tiny $3 Neon prompt (1M input, 1 step)
  clock += 50 * 60_000;
  const h3_1 = Math.floor(clock / hour) * hour;
  await syncWk3(alice, 'dev_alice', aliceHash, [], 0.49);
  await syncWk3(
    bob,
    'dev_bob',
    bobHash,
    [{ hourMs: h3_1, source: 'cli', model: 'Gemini 4 Neon', inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, steps: 1 }],
  );
  const boardAfterOffline = await (await req('/api/board?period=7d')).json();
  const bobAfterOffline = boardAfterOffline.members.find((m) => m.id === bob.member.id);
  assert.ok(
    boardAfterOffline.summary.subscriptionPools.gemini.pendingCoveragePct >= 28,
    `re-calibrated post-edit watermark must isolate offline peer drop (got pendingCoveragePct=${boardAfterOffline.summary.subscriptionPools.gemini.pendingCoveragePct})`,
  );
  assert.equal(bobAfterOffline.subscriptionUsage.gemini.status, 'ok', 'Bob must stay ok (~21% < 50% share), never falsely auto-locked');
  assert.equal(bobAfterOffline.lock.locked, false);

  // UI assertions: step="0.01", reset-price / reset-mult actions, and pricingUnitCaption i18n hook
  const uiHtml = await (await req('/')).text();
  assert.match(uiHtml, /step="0\.01" min="0\.01" max="100" data-pf="quotaMultiplier"/);
  assert.match(uiHtml, /data-pact="reset-price"/);
  assert.match(uiHtml, /data-pact="reset-mult"/);
  assert.match(uiHtml, /id="pricingUnitCaption"/);
});

test('a member plan is only a dated reference until the master reports its own tier (#68)', async () => {
  const { reconcileFamilySubscriptionQuota } = await import('../packages/server-core/src/stats/quota-reconcile.mjs');
  const now = Date.UTC(2026, 11, 27, 12);
  const members = [
    { id: 'mgr', role: 'manager' },
    { id: 'peer', role: 'member', expected_email_hash: 'a'.repeat(64) },
  ];
  const master = {
    scope: 'master', member_id: 'mgr', gemini_weekly_pct: 95, gemini_weekly_reset_at: now + 86_400_000,
    observed_at: now, source: 'sync-verified', plan_tier: '',
  };
  const peer = { ...master, scope: 'member:peer', member_id: 'peer', plan_tier: 'Antigravity Starter Quota', observed_at: now - 480_000 };
  const read = (...rows) => reconcileFamilySubscriptionQuota(rows, members, now).masterSubscriptionQuota;
  for (const mq of [read(peer), read(master, peer)]) {
    assert.equal(mq.planTier, peer.plan_tier);
    assert.deepEqual(mq.planTierReference, { source: 'member', observedAt: peer.observed_at });
  }
  const confirmed = read({ ...master, plan_tier: 'Ultra' }, peer);
  assert.equal(confirmed.planTier, 'Google AI Ultra');
  assert.equal(confirmed.planTierReference, undefined);
  assert.equal(read(master, { ...peer, source: 'sync-unbound' }).planTierReference, undefined);
});

test('reconcileFamilySubscriptionQuota: fresh same-window observation within 2% jitter refreshes staleness without raising low-water pct', async () => {
  const { reconcileFamilySubscriptionQuota } = await import('../packages/server-core/src/stats/quota-reconcile.mjs');
  const now = Date.UTC(2026, 11, 21, 6, 30, 0);
  const resetAt = now + 2 * 24 * 3_600_000;
  const olderAt = now - 90 * 60_000; // within 2h QUOTA_STALE_MS
  const freshAt = now - 60_000;
  const members = [
    { id: 'mgr', name: 'Master', role: 'manager', active: 1, expected_email_hash: 'a'.repeat(64), last_account_status: 'verified' },
    { id: 'm1', name: 'Peer', role: 'member', active: 1, expected_email_hash: 'b'.repeat(64), last_account_status: 'verified' },
  ];
  const rows = [
    {
      scope: 'master',
      member_id: 'mgr',
      plan_tier: 'Google AI Ultra',
      gemini_weekly_pct: 31.6,
      gemini_weekly_reset_at: resetAt,
      gemini_weekly_observed_at: freshAt,
      gemini_weekly_verified: 1,
      source: 'sync',
      observed_at: freshAt,
      updated_at: freshAt,
    },
    {
      scope: 'member:m1',
      member_id: 'm1',
      plan_tier: 'Google AI Ultra',
      gemini_weekly_pct: 30.8,
      gemini_weekly_reset_at: resetAt,
      gemini_weekly_observed_at: olderAt,
      gemini_weekly_verified: 1,
      source: 'sync-verified',
      observed_at: olderAt,
      updated_at: olderAt,
    },
  ];

  const { masterSubscriptionQuota } = reconcileFamilySubscriptionQuota(rows, members, now);
  assert.equal(masterSubscriptionQuota.gemini.weeklyPct, 30.8, 'monotonic low-water pct must remain protected');
  assert.equal(masterSubscriptionQuota.windowObservedAt['gemini-weekly'], freshAt, 'minor +0.8% jitter from fresh verified snapshot must refresh observation timestamp');
  assert.equal(masterSubscriptionQuota.updatedAt, freshAt, 'merged updatedAt must advance alongside observedAt');
  assert.equal(masterSubscriptionQuota.windowStale['gemini-weekly'], false, 'window must stay fresh');

  // A 3rd member submitting an even newer out-of-band (+4.2% > 2%) or unverified reading must not shadow Master's valid freshAt jitter refresh
  const latestNoiseAt = now - 10_000;
  const members3 = [
    ...members,
    { id: 'm2', name: 'Peer2', role: 'member', active: 1, expected_email_hash: 'c'.repeat(64), last_account_status: 'verified' },
  ];
  const rows3 = [
    ...rows,
    {
      scope: 'member:m2',
      member_id: 'm2',
      plan_tier: 'Google AI Ultra',
      gemini_weekly_pct: 35.0,
      gemini_weekly_reset_at: resetAt,
      gemini_weekly_observed_at: latestNoiseAt,
      gemini_weekly_verified: 1,
      source: 'sync-verified',
      observed_at: latestNoiseAt,
      updated_at: latestNoiseAt,
    },
  ];
  const multi = reconcileFamilySubscriptionQuota(rows3, members3, now);
  assert.equal(multi.masterSubscriptionQuota.gemini.weeklyPct, 30.8);
  assert.equal(multi.masterSubscriptionQuota.windowObservedAt['gemini-weekly'], freshAt);
  assert.equal(multi.masterSubscriptionQuota.windowStale['gemini-weekly'], false);

  // Manual overrides on a non-master row must not masquerade as automated backend jitter
  const manualRows = [
    { ...rows[0], scope: 'member:mgr', source: 'manual', gemini_weekly_provider: 'manual' },
    rows[1],
  ];
  const manualRes = reconcileFamilySubscriptionQuota(manualRows, members, now);
  assert.equal(manualRes.masterSubscriptionQuota.gemini.weeklyPct, 30.8);
  assert.equal(manualRes.masterSubscriptionQuota.windowObservedAt['gemini-weekly'], olderAt);
  // Large upward jump (> 2%) must NOT refresh observation timestamp (anti-rollback safety)
  rows[0].gemini_weekly_pct = 45.0;
  const blocked = reconcileFamilySubscriptionQuota(rows, members, now);
  assert.equal(blocked.masterSubscriptionQuota.gemini.weeklyPct, 30.8);
  assert.equal(blocked.masterSubscriptionQuota.windowObservedAt['gemini-weekly'], olderAt);
});

test('expired or stale resetless 100% quota windows never pull prior-cycle buckets into 0% member over-quota or swallow first post-reset solo sample', async (t) => {
  const db = createSqliteAdapter(':memory:');
  t.after(() => db.close());
  const hour = 3_600_000;
  const day = 86_400_000;
  let now = Date.UTC(2026, 11, 3, 5, 50, 16); // Dec 3 05:50:16Z
  const alertsSent = [];
  const app = createApp({
    db,
    adminKey: 'exp-key',
    nowFn: () => now,
    fetchFn: async (_url, init) => {
      alertsSent.push(JSON.parse(init.body));
      return Response.json({ code: 0 });
    },
  });
  const req = (path, { method = 'GET', headers = {}, body } = {}) =>
    app(
      new Request(`http://localhost${path}`, {
        method,
        headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      }),
    );
  const adminHeaders = { 'X-Admin-Key': 'exp-key' };
  const { hashEmailSha256 } = await import('../packages/core/src/index.mjs');

  await req('/api/admin/settings', {
    method: 'PATCH',
    headers: adminHeaders,
    body: {
      overQuotaAction: 'auto-lock',
      webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/test',
      webhookType: 'feishu',
    },
  });

  // Start xy at 50% and lkj at 50% on Dec 3, then later reallocate xy -> 0% / lkj -> 100%
  const xy = await (
    await req('/api/admin/members', {
      method: 'POST',
      headers: adminHeaders,
      body: { name: 'xy', role: 'manager', email: 'xy@gmail.com', quotaPct: 50 },
    })
  ).json();
  const lkj = await (
    await req('/api/admin/members', {
      method: 'POST',
      headers: adminHeaders,
      body: { name: 'lkj', role: 'member', email: 'lkj@gmail.com', quotaPct: 50 },
    })
  ).json();
  const web = await (
    await req('/api/admin/members', {
      method: 'POST',
      headers: adminHeaders,
      body: { name: 'webonly', role: 'member', email: 'web@gmail.com', quotaPct: 0 },
    })
  ).json();
  const xyHash = hashEmailSha256('xy@gmail.com');
  const lkjHash = hashEmailSha256('lkj@gmail.com');
  const webHash = hashEmailSha256('web@gmail.com');

  const dec3Reset = Date.UTC(2026, 11, 10, 0, 45, 0); // Dec 10 00:45Z
  const dec2Hour = Date.UTC(2026, 11, 2, 14, 0, 0);
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${xy.token}` },
    body: {
      deviceId: 'dev_xy',
      syncedAt: now,
      usageThroughAt: now,
      lookbackDays: 31,
      odometer: { dbFiles: 1, allTimeSteps: 37, allTimeTokens: 3_135_129 },
      account: { emailHash: xyHash },
      buckets: [
        { hourMs: dec2Hour, source: 'cli', model: 'Gemini 4 Hydrogen', inputTokens: 3_000_000, outputTokens: 135_129, steps: 37 },
        { hourMs: dec2Hour, source: 'cli', model: 'Claude Opus 5.5', inputTokens: 160_000, outputTokens: 14_005, steps: 1 },
      ],
      subscriptionQuota: {
        emailHash: xyHash,
        planTier: 'Google AI Pro',
        observedAt: now,
        buckets: {
          'gemini-weekly': { remainingFraction: 0.72, resetTime: new Date(dec3Reset).toISOString() },
          'gemini-5h': { remainingFraction: 0.85, resetTime: new Date(now + 4 * hour).toISOString() },
          '3p-weekly': { remainingFraction: 0.84, resetTime: new Date(dec3Reset).toISOString() },
          '3p-5h': { remainingFraction: 0.84, resetTime: new Date(now + 4 * hour).toISOString() },
        },
      },
    },
  });

  // Also record a pre-reset boundary-hour bucket for xy at Dec 10 00:10Z (35m BEFORE Dec 10 00:45Z reset)
  now = Date.UTC(2026, 11, 10, 0, 10, 0);
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${xy.token}` },
    body: {
      deviceId: 'dev_xy',
      syncedAt: now,
      usageThroughAt: now,
      lookbackDays: 31,
      odometer: { dbFiles: 1, allTimeSteps: 40, allTimeTokens: 3_335_129 },
      account: { emailHash: xyHash },
      buckets: [
        { hourMs: Date.UTC(2026, 11, 10, 0, 0, 0), source: 'cli', model: 'Gemini 4 Hydrogen', inputTokens: 200_000, steps: 3 },
      ],
    },
  });

  // Reallocate xy -> 0% and lkj -> 100%
  const swapRes = await req('/api/admin/members/quotas', {
    method: 'PUT',
    headers: adminHeaders,
    body: {
      items: [
        { id: xy.member.id, quotaPct: 0 },
        { id: lkj.member.id, quotaPct: 100 },
        { id: web.member.id, quotaPct: 0 },
      ],
    },
  });
  assert.equal(swapRes.status, 200);

  // 1) 5 minutes AFTER scheduled reset (Dec 10 00:50Z, still no new quota reading):
  //    both Dec 2 AND Dec 10 00:10 pre-reset boundary-hour buckets must be excluded -> xy is 'ok' (0%)!
  now = Date.UTC(2026, 11, 10, 0, 50, 0);
  let board = await (await req('/api/board?period=today')).json();
  let xyRow = board.members.find((m) => m.id === xy.member.id);
  assert.equal(xyRow.quotaPct, 0);
  assert.equal(xyRow.quotaStatus, 'ok', 'pre-reset boundary-hour bucket must not mark 0% member over right after reset');
  assert.equal(xyRow.quotaUsedPct, 0);
  assert.equal(xyRow.subscriptionUsage.gemini.memberSteps, 0);
  assert.equal(board.summary.quotaWindows.find((w) => w.pool === 'gemini-weekly').usd, 0);

  // 2) Resetless 100% observation at Dec 11 10:08Z followed by first Week-2 solo drop must NOT swallow solo sample
  now = Date.UTC(2026, 11, 11, 10, 8, 24);
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${lkj.token}` },
    body: {
      deviceId: 'dev_lkj',
      syncedAt: now,
      usageThroughAt: now,
      lookbackDays: 31,
      odometer: { dbFiles: 1, allTimeSteps: 1, allTimeTokens: 1_000 },
      account: { emailHash: lkjHash },
      buckets: [],
      subscriptionQuota: {
        emailHash: lkjHash,
        planTier: 'Google AI Pro',
        observedAt: now,
        buckets: {
          '3p-weekly': { remainingFraction: 1.0, resetTime: null },
        },
      },
    },
  });
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${xy.token}` },
    body: { deviceId: 'dev_xy', syncedAt: now, usageThroughAt: now, lookbackDays: 31, odometer: { dbFiles: 1, allTimeSteps: 40, allTimeTokens: 3_335_129 }, account: { emailHash: xyHash }, buckets: [] },
  });
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${web.token}` },
    body: { deviceId: 'dev_web', syncedAt: now, usageThroughAt: now, lookbackDays: 31, odometer: { dbFiles: 1, allTimeSteps: 0, allTimeTokens: 0 }, account: { emailHash: webHash }, buckets: [] },
  });

  // Lkj performs a clean solo 10% Claude drop 20m later -> solo sample must be captured cleanly (not zeroed by Dec 2 totals!)
  now += 20 * 60_000;
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${lkj.token}` },
    body: {
      deviceId: 'dev_lkj',
      syncedAt: now,
      usageThroughAt: now,
      lookbackDays: 31,
      odometer: { dbFiles: 1, allTimeSteps: 5, allTimeTokens: 201_000 },
      account: { emailHash: lkjHash },
      buckets: [
        { hourMs: Math.floor(now / hour) * hour, source: 'cli', model: 'Claude Opus 5.5', inputTokens: 200_000, outputTokens: 10_000, steps: 4 },
      ],
      subscriptionQuota: {
        emailHash: lkjHash,
        planTier: 'Google AI Pro',
        observedAt: now,
        buckets: {
          '3p-weekly': { remainingFraction: 0.9, resetTime: new Date(now + 7 * day).toISOString() },
        },
      },
    },
  });
  const soloRows = await db.all("SELECT * FROM quota_solo_samples WHERE pool = 'thirdParty'");
  assert.equal(soloRows.length, 1, 'first post-reset solo drop must record a solo sample without prior-week baseline subtraction');

  // 3) Advance 13+ days to Dec 24 14:54Z (all stored quota windows expired -> synthesized 100%, xy on mismatch):
  //    Dec 2 & Dec 10 buckets are >14d old in monthly cycle queryStart, yet xy MUST remain 'ok' with 0 alerts!
  now = Date.UTC(2026, 11, 24, 14, 54, 57);
  alertsSent.length = 0;
  await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${xy.token}` },
    body: { deviceId: 'dev_xy', syncedAt: now, usageThroughAt: now, lookbackDays: 31, account: { status: 'mismatch' }, buckets: [] },
  });
  for (const period of ['today', '30d']) {
    board = await (await req(`/api/board?period=${period}`)).json();
    xyRow = board.members.find((m) => m.id === xy.member.id);
    assert.equal(xyRow.quotaStatus, 'ok', `0% member with 21d-old pre-reset usage must stay ok on period=${period}`);
    assert.equal(xyRow.quotaUsedPct, 0);
    assert.equal(xyRow.subscriptionUsage.gemini.status, 'ok');
    assert.equal(xyRow.subscriptionUsage.gemini.memberUsd, 0);
    assert.equal(xyRow.subscriptionUsage.gemini.memberSteps, 0);
    assert.equal(xyRow.subscriptionUsage.thirdParty.status, 'ok');
  }
  assert.equal(alertsSent.length, 0, 'stale expired 100% window must never fire a false over-quota webhook');

  // 4) If a 0% member genuinely consumes verified family Gemini tokens TODAY (post-reset), they ARE caught immediately!
  const webSync = await (
    await req('/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${web.token}` },
      body: {
        deviceId: 'dev_web',
        syncedAt: now,
        usageThroughAt: now,
        lookbackDays: 31,
        odometer: { dbFiles: 1, allTimeSteps: 2, allTimeTokens: 50_000 },
        account: { emailHash: webHash },
        buckets: [
          { hourMs: Math.floor(now / hour) * hour, source: 'cli', model: 'Gemini 4 Hydrogen', inputTokens: 50_000, steps: 2 },
        ],
      },
    })
  ).json();
  assert.equal(webSync.member.quotaStatus, 'over', 'fresh post-reset usage by a 0% member must still flag over-quota');
});

test('Issue #56: Ultra Claude (thirdParty) uses calibrated lower floor without false quota.unattributed or ghost.online on active Gemini-only peers', async (t) => {
  const db = createSqliteAdapter(':memory:');
  t.after(() => db.close());
  const hour = 3_600_000;
  const day = 86_400_000;
  let now = Date.UTC(2026, 11, 22, 10, 0, 0);
  const resetWkIso = new Date(now + 5 * day).toISOString();
  const app = createApp({ db, adminKey: 'i56-key', nowFn: () => now });
  const req = (path, { method = 'GET', headers = {}, body } = {}) =>
    app(
      new Request(`http://localhost${path}`, {
        method,
        headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      }),
    );
  const adminHeaders = { 'X-Admin-Key': 'i56-key' };
  const { hashEmailSha256 } = await import('../packages/core/src/index.mjs');

  const mA = await (await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'MemA', role: 'manager', email: 'a56@gmail.com', quotaPct: 33.4 } })).json();
  const mB = await (await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'MemB', role: 'member', email: 'b56@gmail.com', quotaPct: 33.3 } })).json();
  const mC = await (await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'MemC', role: 'member', email: 'c56@gmail.com', quotaPct: 33.3 } })).json();
  const hA = hashEmailSha256('a56@gmail.com');
  const hB = hashEmailSha256('b56@gmail.com');
  const hC = hashEmailSha256('c56@gmail.com');

  const sync = (m, dev, hash, buckets, subQuota = null) =>
    req('/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${m.token}` },
      body: {
        deviceId: dev,
        syncedAt: now,
        usageThroughAt: now,
        lookbackDays: 31,
        odometer: { dbFiles: 2, allTimeSteps: 600, allTimeTokens: 50_000_000 },
        account: { emailHash: hash },
        buckets,
        ...(subQuota ? { subscriptionQuota: subQuota } : {}),
      },
    });

  // Baseline 100% -> normal Ultra Claude 29.2% consumption with A=$7.62, B=$6.57 ($14.19 total, ~$0.486/1%) and C active on Gemini only ($105)
  await sync(mA, 'da', hA, [], { emailHash: hA, planTier: 'Google AI Ultra', observedAt: now, buckets: { 'gemini-weekly': { remainingFraction: 1.0, resetTime: resetWkIso }, '3p-weekly': { remainingFraction: 1.0, resetTime: resetWkIso } } });
  await sync(mB, 'db', hB, []);
  await sync(mC, 'dc', hC, []);

  now += 30 * 60_000;
  await sync(mB, 'db', hB, [{ hourMs: Math.floor(now / hour) * hour, source: 'cli', model: 'Claude Opus 5.5', inputTokens: 1_642_500, steps: 55 }]);
  await sync(mC, 'dc', hC, [{ hourMs: Math.floor(now / hour) * hour, source: 'cli', model: 'Gemini 4 Carbon', inputTokens: 26_250_000, steps: 530 }]);
  await sync(mA, 'da', hA, [{ hourMs: Math.floor(now / hour) * hour, source: 'cli', model: 'Claude Opus 5.5', inputTokens: 1_905_000, steps: 93 }], {
    emailHash: hA,
    planTier: 'Google AI Ultra',
    observedAt: now,
    buckets: {
      'gemini-weekly': { remainingFraction: 0.88, resetTime: resetWkIso },
      '3p-weekly': { remainingFraction: 0.708, resetTime: resetWkIso },
    },
  });

  const ovNormal = await (await req('/api/admin/overview', { headers: adminHeaders })).json();
  assert.equal(ovNormal.auditDiagnostics.pools.find((p) => p.key === 'thirdParty').gapWarning, false, 'Ultra Claude at $0.486/1% must NOT trigger gapWarning');
  assert.equal(ovNormal.integrityEvents.filter((e) => e.kind === 'quota.unattributed' || e.kind === 'ghost.online').length, 0, 'Normal Ultra Claude burn must NOT fire quota.unattributed or ghost.online');

  // Even when a genuine cycle-level Ultra Claude under-reporting occurs (< $0.18/1%), an active verified Gemini-only peer C must NOT be pinned as ghost.online
  now += 30 * 60_000;
  await sync(mA, 'da', hA, [], {
    emailHash: hA,
    planTier: 'Google AI Ultra',
    observedAt: now,
    buckets: { '3p-weekly': { remainingFraction: 0.15, resetTime: resetWkIso } }, // 85% consumed vs $14.19 < 85*0.18=$15.30
  });
  const ovUnder = await (await req('/api/admin/overview', { headers: adminHeaders })).json();
  assert.ok(ovUnder.integrityEvents.some((e) => e.kind === 'quota.unattributed'), 'Severe cycle under-reporting must still log quota.unattributed');
  assert.equal(ovUnder.integrityEvents.some((e) => e.kind === 'ghost.online' && e.member_id === mC.member.id), false, 'Verified Gemini-only teammate C must NOT be pinned as ghost.online');
  assert.equal(ovUnder.auditDiagnostics.members.find((m) => m.id === mC.member.id).riskScore, 0);
});

test('Issue #60: mid-cycle official reset keeping same weeklyResetAt isolates pre-reset buckets automatically and via admin cycle-floor endpoint', async (t) => {
  const db = createSqliteAdapter(':memory:');
  t.after(() => db.close());
  const hour = 3_600_000;
  const day = 86_400_000;
  let now = Date.UTC(2026, 11, 21, 12, 0, 0);
  const fixedReset = Date.UTC(2026, 11, 28, 0, 0, 0);
  const fixedResetIso = new Date(fixedReset).toISOString();
  const app = createApp({ db, adminKey: 'i60-key', nowFn: () => now });
  const req = (path, { method = 'GET', headers = {}, body } = {}) =>
    app(
      new Request(`http://localhost${path}`, {
        method,
        headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      }),
    );
  const adminHeaders = { 'X-Admin-Key': 'i60-key' };
  const { hashEmailSha256 } = await import('../packages/core/src/index.mjs');

  const mA = await (await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'MemA', role: 'manager', email: 'a60@gmail.com', quotaPct: 33.4 } })).json();
  const mB = await (await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'MemB', role: 'member', email: 'b60@gmail.com', quotaPct: 33.3 } })).json();
  const mC = await (await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'MemC', role: 'member', email: 'c60@gmail.com', quotaPct: 33.3 } })).json();
  const hA = hashEmailSha256('a60@gmail.com');
  const hB = hashEmailSha256('b60@gmail.com');
  const hC = hashEmailSha256('c60@gmail.com');

  const sync = (m, dev, hash, buckets, subQuota = null) =>
    req('/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${m.token}` },
      body: {
        deviceId: dev,
        syncedAt: now,
        usageThroughAt: now,
        lookbackDays: 31,
        odometer: { dbFiles: 2, allTimeSteps: 800, allTimeTokens: 300_000_000 },
        account: { emailHash: hash },
        buckets,
        ...(subQuota ? { subscriptionQuota: subQuota } : {}),
      },
    });

  // 1. Pre-reset (Dec 21-22): Member A burns ~$793 of Gemini, bringing Gemini weekly down to 40% with resetAt = Dec 28
  await sync(mA, 'da', hA, [{ hourMs: Math.floor(now / hour) * hour, source: 'cli', model: 'Gemini 4 Carbon', inputTokens: 198_250_000, steps: 200 }], {
    emailHash: hA,
    planTier: 'Google AI Ultra',
    observedAt: now,
    buckets: { 'gemini-weekly': { remainingFraction: 0.4, resetTime: fixedResetIso } },
  });
  await sync(mB, 'db', hB, [], {
    emailHash: hB,
    planTier: 'Google AI Ultra',
    observedAt: now,
    buckets: { 'gemini-weekly': { remainingFraction: 0.4, resetTime: fixedResetIso } },
  });
  await sync(mC, 'dc', hC, []);

  // 2. Dec 25 00:15: Google officially resets Gemini mid-cycle keeping the SAME Dec 28 resetAt!
  //    Even if Member B's row still had 40% from 30m earlier, Master's fresh 100% (or 92.7%) rebound supersedes it!
  now = Date.UTC(2026, 11, 24, 23, 45, 0);
  await sync(mB, 'db', hB, [], {
    emailHash: hB,
    planTier: 'Google AI Ultra',
    observedAt: now,
    buckets: { 'gemini-weekly': { remainingFraction: 0.4, resetTime: fixedResetIso } },
  });
  now = Date.UTC(2026, 11, 25, 0, 15, 0);
  await sync(mA, 'da', hA, [], {
    emailHash: hA,
    planTier: 'Google AI Ultra',
    observedAt: now,
    buckets: { 'gemini-weekly': { remainingFraction: 1.0, resetTime: fixedResetIso } },
  });
  let board = await (await req('/api/board?period=7d')).json();
  assert.equal(board.masterSubscriptionQuota.gemini.weeklyPct, 100, 'Master same-resetAt rebound to 100% must supersede 30m-old 40% reading');

  // 3. Dec 25 02:00: Post-reset usage — A spends $2.50, B spends $306; pool drops to 92.7% (7.3% consumed) with SAME Dec 28 resetAt!
  now = Date.UTC(2026, 11, 25, 2, 0, 0);
  await sync(mA, 'da', hA, [{ hourMs: now, source: 'cli', model: 'Gemini 4 Carbon', inputTokens: 625_000, steps: 4 }]);
  await sync(mC, 'dc', hC, []);
  await sync(mB, 'db', hB, [{ hourMs: now, source: 'cli', model: 'Gemini 4 Carbon', inputTokens: 76_500_000, steps: 90 }], {
    emailHash: hB,
    planTier: 'Google AI Ultra',
    observedAt: now,
    buckets: { 'gemini-weekly': { remainingFraction: 0.927, resetTime: fixedResetIso } },
  });

  board = await (await req('/api/board?period=7d')).json();
  const aAfter = board.members.find((m) => m.id === mA.member.id);
  const bAfter = board.members.find((m) => m.id === mB.member.id);
  assert.ok(aAfter.subscriptionUsage.gemini.memberPoolPct <= 0.2, `Pre-reset $793 must be excluded; A should be ~0.1% (got ${aAfter.subscriptionUsage.gemini.memberPoolPct}%)`);
  assert.ok(bAfter.subscriptionUsage.gemini.memberPoolPct >= 7.1, `B should hold ~7.2% of the 7.3% post-reset drop (got ${bAfter.subscriptionUsage.gemini.memberPoolPct}%)`);
  assert.equal(aAfter.subscriptionUsage.gemini.cycleFloorAt, Date.UTC(2026, 11, 25, 0, 15, 0));

  // 4. Admin manual cycle-floor endpoint: set floor to Dec 25 03:00 (preserves all historical buckets) and clear it back to null
  now = Date.UTC(2026, 11, 25, 3, 0, 0);
  const setFloorRes = await (await req('/api/admin/quota/cycle-floor', {
    method: 'POST',
    headers: adminHeaders,
    body: { pool: 'gemini-weekly', floorAt: 'now' },
  })).json();
  assert.equal(setFloorRes.ok, true);
  assert.equal(setFloorRes.quotaCycleFloors.gemini, now);
  const boardAfterFloor = await (await req('/api/board?period=7d')).json();
  // Historical 7d totalUsd STILL preserves Dec 21-25 buckets (zero deletion!), while weekly split excludes pre-floor buckets!
  assert.ok(boardAfterFloor.summary.totalUsd > 1000, 'Setting cycle floor must NEVER delete historical usage_buckets');
  assert.equal(boardAfterFloor.members.find((m) => m.id === mA.member.id).subscriptionUsage.gemini.memberSteps, 0);

  const clearFloorRes = await (await req('/api/admin/quota/cycle-floor', {
    method: 'POST',
    headers: adminHeaders,
    body: { pool: 'gemini-weekly', floorAt: null },
  })).json();
  assert.equal(clearFloorRes.ok, true);
  assert.equal(clearFloorRes.quotaCycleFloors.gemini, null);

  // 5. P1-4: floorAt <= baseCycleStartMs (Dec 21 00:00) is rejected with 400
  const tooOldRes = await req('/api/admin/quota/cycle-floor', {
    method: 'POST',
    headers: adminHeaders,
    body: { pool: 'gemini-weekly', floorAt: Date.UTC(2026, 11, 20, 12, 0, 0) },
  });
  assert.equal(tooOldRes.status, 400);

  // 6. P1-1: Offline pre-rebound peer (88% at 10:00) must NOT resurrect when post-rebound Master drops to 96% at 11:00!
  const { reconcileFamilySubscriptionQuota } = await import('../packages/server-core/src/stats/quota-reconcile.mjs');
  const rNow = Date.UTC(2026, 11, 26, 11, 0, 0);
  const rReset = Date.UTC(2026, 11, 29, 0, 0, 0);
  const rMembers = [
    { id: 'm1', name: 'Master', role: 'manager', active: 1, expected_email_hash: 'a'.repeat(64), last_account_status: 'verified' },
    { id: 'm2', name: 'PeerA', role: 'member', active: 1, expected_email_hash: 'b'.repeat(64), last_account_status: 'verified' },
    { id: 'm3', name: 'PeerB', role: 'member', active: 1, expected_email_hash: 'c'.repeat(64), last_account_status: 'verified' },
    { id: 'm4', name: 'PeerC', role: 'member', active: 1, expected_email_hash: 'd'.repeat(64), last_account_status: 'verified' },
  ];
  const resNoResurrect = reconcileFamilySubscriptionQuota(
    [
      { scope: 'master', member_id: 'm1', gemini_weekly_pct: 96, gemini_weekly_reset_at: rReset, gemini_weekly_observed_at: rNow, gemini_weekly_verified: 1, source: 'sync-verified', observed_at: rNow, updated_at: rNow },
      { scope: 'member:m2', member_id: 'm2', gemini_weekly_pct: 88, gemini_weekly_reset_at: rReset, gemini_weekly_observed_at: rNow - hour, gemini_weekly_verified: 1, source: 'sync-verified', observed_at: rNow - hour, updated_at: rNow - hour },
    ],
    rMembers,
    rNow,
    { poolChanges: [{ pool: 'gemini-weekly', reset_at: rReset, cycle_floor_at: rNow - 30 * 60_000 }] },
  );
  assert.equal(resNoResurrect.masterSubscriptionQuota.gemini.weeklyPct, 96, 'P1-1: pre-floor 88% peer must never resurrect after post-floor 96%');

  // 7. P1-2: One early peer (10m after Master) must NOT block 2 later corroborating peers (>15m after Master) from superseding pre-rebound rows
  const tPeer3 = rNow - 55 * 60_000;
  const tMaster = rNow - 35 * 60_000;
  const tPeer4 = rNow - 25 * 60_000; // only +10m after Master
  const tPeer1 = rNow - 5 * 60_000;  // +30m after Master
  const tPeer2 = rNow;               // +35m after Master
  const resPeerRebound = reconcileFamilySubscriptionQuota(
    [
      { scope: 'master', member_id: 'm1', gemini_weekly_pct: 20, gemini_weekly_reset_at: rReset, gemini_weekly_observed_at: tMaster, gemini_weekly_verified: 1, source: 'sync-verified', observed_at: tMaster, updated_at: tMaster },
      { scope: 'member:m2', member_id: 'm2', gemini_weekly_pct: 20, gemini_weekly_reset_at: rReset, gemini_weekly_observed_at: tPeer3, gemini_weekly_verified: 1, source: 'sync-verified', observed_at: tPeer3, updated_at: tPeer3 },
      { scope: 'member:m3', member_id: 'm3', gemini_weekly_pct: 100, gemini_weekly_reset_at: rReset, gemini_weekly_observed_at: tPeer1, gemini_weekly_verified: 1, source: 'sync-verified', observed_at: tPeer1, updated_at: tPeer1 },
      { scope: 'member:m4', member_id: 'm4', gemini_weekly_pct: 100, gemini_weekly_reset_at: rReset, gemini_weekly_observed_at: tPeer2, gemini_weekly_verified: 1, source: 'sync-verified', observed_at: tPeer2, updated_at: tPeer2 },
      { scope: 'member:m5', member_id: 'm5', gemini_weekly_pct: 100, gemini_weekly_reset_at: rReset, gemini_weekly_observed_at: tPeer4, gemini_weekly_verified: 1, source: 'sync-verified', observed_at: tPeer4, updated_at: tPeer4 },
    ],
    [...rMembers, { id: 'm5', name: 'PeerD', role: 'member', active: 1, expected_email_hash: 'e'.repeat(64), last_account_status: 'verified' }],
    rNow,
  );
  assert.equal(resPeerRebound.masterSubscriptionQuota.gemini.weeklyPct, 100, 'P1-2: 2 later uncontradicted peers must supersede pre-rebound 20% even if an earlier peer synced at +10m');
});

test('Issue #57: additional device invite authenticates second device under same member without revoking first device, while rotate revokes all tokens', async (t) => {
  const db = createSqliteAdapter(':memory:');
  t.after(() => db.close());
  const now = Date.UTC(2026, 11, 25, 4, 0, 0);
  const app = createApp({ db, adminKey: 'i57-key', nowFn: () => now, publicBaseUrl: 'https://i57.example.test' });
  const req = (path, { method = 'GET', headers = {}, body } = {}) =>
    app(
      new Request(`https://i57.example.test${path}`, {
        method,
        headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      }),
    );
  const adminHeaders = { 'X-Admin-Key': 'i57-key' };

  const alice = await (await req('/api/admin/members', { method: 'POST', headers: adminHeaders, body: { name: 'Alice', quotaPct: 50 } })).json();
  // Home PC syncs with original token
  const homeSync = await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${alice.token}` },
    body: { deviceId: 'home_pc', buckets: [{ hourMs: now, source: 'cli', model: 'Gemini 4 Neon', inputTokens: 100_000, steps: 2 }] },
  });
  assert.equal(homeSync.status, 200);

  // Admin issues an additional device invite for Alice's Work PC
  const addDevRes = await req(`/api/admin/members/${alice.member.id}/device-invite`, {
    method: 'POST',
    headers: adminHeaders,
    body: { label: 'Work Laptop' },
  });
  assert.equal(addDevRes.status, 201);
  const addDev = await addDevRes.json();
  assert.equal(addDev.additionalDevice, true);
  assert.notEqual(addDev.token, alice.token);
  assert.match(addDev.inviteUri, /^agyfam:\/\/join\?d=/);

  // Work PC syncs with new token + checks /api/member/status + mints /api/auth/ticket
  const workSync = await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${addDev.token}` },
    body: { deviceId: 'work_pc', buckets: [{ hourMs: now, source: 'cli', model: 'Gemini 4 Neon', inputTokens: 200_000, steps: 3 }] },
  });
  assert.equal(workSync.status, 200);
  const workStatus = await req('/api/member/status', { headers: { Authorization: `Bearer ${addDev.token}` } });
  assert.equal(workStatus.status, 200);
  const workTicket = await req('/api/auth/ticket', { method: 'POST', headers: { Authorization: `Bearer ${addDev.token}` }, body: {} });
  assert.equal(workTicket.status, 200);
  const workMe = await req('/api/auth/me', { headers: { Authorization: `Bearer ${addDev.token}` } });
  assert.equal(workMe.status, 200);
  assert.equal((await workMe.json()).memberId, alice.member.id);

  // Original Home PC token STILL works uninterrupted, and both devices merge under Alice!
  const homeSync2 = await req('/api/sync', {
    method: 'POST',
    headers: { Authorization: `Bearer ${alice.token}` },
    body: { deviceId: 'home_pc', buckets: [] },
  });
  assert.equal(homeSync2.status, 200);
  const board = await (await req('/api/board?period=today')).json();
  const aliceRow = board.members.find((m) => m.id === alice.member.id);
  assert.equal(aliceRow.steps, 5);
  assert.equal(aliceRow.recentDevices.length, 2);

  // Concurrent invites must never push the oldest device out of the 16 extra-token slots.
  const invite = () => req(`/api/admin/members/${alice.member.id}/device-invite`, {
    method: 'POST', headers: adminHeaders, body: {},
  });
  for (let n = 1; n < 15; n++) assert.equal((await invite()).status, 201);
  const pair = await Promise.all([invite(), invite()]);
  assert.deepEqual(pair.map(r => r.status).sort(), [201, 409]);
  assert.equal((await req('/api/member/status', { headers: { Authorization: `Bearer ${addDev.token}` } })).status, 200);

  // Rotating Alice's invite revokes BOTH original AND additional device tokens!
  const rot = await (await req(`/api/admin/members/${alice.member.id}/rotate`, { method: 'POST', headers: adminHeaders })).json();
  assert.equal((await req('/api/sync', { method: 'POST', headers: { Authorization: `Bearer ${alice.token}` }, body: { deviceId: 'home_pc', buckets: [] } })).status, 401);
  assert.equal((await req('/api/sync', { method: 'POST', headers: { Authorization: `Bearer ${addDev.token}` }, body: { deviceId: 'work_pc', buckets: [] } })).status, 401);
  assert.equal((await req('/api/sync', { method: 'POST', headers: { Authorization: `Bearer ${rot.token}` }, body: { deviceId: 'new_pc', buckets: [] } })).status, 200);
});

test('#74: an older request finishing last cannot revert a concurrent upgrade on the same device', async t => {
  const db = createSqliteAdapter();
  t.after(() => db.close());
  let now = Date.now();
  const app = createApp({ db, adminKey: 'fixture', nowFn: () => now });
  const api = async (path, body, token) => {
    const response = await app(new Request('https://board.test/api/' + path, {
      method: body ? 'POST' : 'GET', body: JSON.stringify(body),
      headers: token ? { Authorization: 'Bearer ' + token } : { 'X-Admin-Key': 'fixture' },
    }));
    assert.ok(response.ok);
    return response.json();
  };
  const { token } = await api('admin/members', { name: 'Alice' });
  const send = version => api('sync', { deviceId: 'upgrade-race', client: { kind: 'cli', version },
    buckets: [], incompleteSync: false }, token);
  await send('0.7.30');
  now += 310_000;
  // Both requests read the old state. Delay the older client's write batch
  // until the new version has finished, even within the same millisecond.
  const batch = db.batch;
  const waiting = Promise.withResolvers();
  const resume = Promise.withResolvers();
  db.batch = async statements => {
    db.batch = batch;
    waiting.resolve();
    await resume.promise;
    return batch(statements);
  };
  const older = send('0.7.30');
  await waiting.promise;
  try { await send('0.7.31'); } finally { resume.resolve(); }
  await older;
  const [member] = (await api('admin/overview')).members;
  assert.deepEqual([member.last_client_version, member.devices[0].clientVersion, member.versionReports[0].version],
    ['0.7.31', '0.7.31', '0.7.31']);
});

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { hashEmailSha256 } from '../packages/core/src/index.mjs';
import { buildSyncPayload, pushSyncPayload } from '../packages/core/src/sync.mjs';
import { formatPendingWindow } from '../packages/core/src/quota-display.mjs';
import { clientConfigDir, pushClientSync, readJsonSafe } from '../packages/cli/src/client-state.mjs';
import { drainPendingSync, wakePendingSync } from '../packages/cli/src/pending-sync.mjs';
import { handleStop, installAntigravityIntegration, handlePreInvocation } from '../packages/cli/src/hook.mjs';
import { createApp } from '../packages/server-core/src/index.mjs';
import { createSqliteAdapter } from '../packages/server-node/src/db-sqlite.mjs';
import { makeStepMetadata } from './fixtures/usage.mjs';

function profile(t) {
  const home = mkdtempSync(join(tmpdir(), 'agf-coverage-'));
  t.after(() => {
    try {
      rmSync(home, { recursive: true, force: true });
    } catch {
      setImmediate(() => {
        try {
          rmSync(home, { recursive: true, force: true });
        } catch {}
      });
    }
  });
  mkdirSync(clientConfigDir(home), { recursive: true });
  return home;
}

const hour = 3_600_000;
const origin = 'https://family.test';
const scanFields = (now) => ({ syncedAt: now, usageThroughAt: now, lookbackDays: 31,
  odometer: { dbFiles: 1, allTimeSteps: 1, allTimeTokens: 6000 } });

test('two members: an offline final turn within the interval is recovered, counted once, and releases pending quota alerts', async (t) => {
  const home = profile(t);
  const db = createSqliteAdapter(':memory:');
  t.after(() => db.close());
  let clock = Date.UTC(2026, 8, 10, 12, 10);
  const weeklyReset = clock + 5 * 24 * hour;
  const fiveHourReset = clock + 3 * hour;
  const app = createApp({ db, nowFn: () => clock, adminKey: 'test', fetchFn: async () => Response.json({ code: 0 }) });
  const fetchBoard = (url, init) => app(new Request(url, init));
  const admin = async (path, method, body) => (await fetchBoard(origin + '/api/admin/' + path, { method,
    headers: { 'X-Admin-Key': 'test', 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
  const board = async () => (await fetchBoard(origin + '/api/board')).json();
  const alice = await admin('members', 'POST', { name: 'Alice', role: 'manager', quotaPct: 20 });
  const bob = await admin('members', 'POST', { name: 'Bob' });
  await admin('settings', 'PATCH', { webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/test', webhookType: 'feishu' });
  const quota = (fraction) => ({ observedAt: clock, buckets: {
    'gemini-weekly': { remainingFraction: fraction, resetTime: new Date(weeklyReset).toISOString() },
    'gemini-5h': { remainingFraction: 1, resetTime: new Date(fiveHourReset).toISOString() },
  } });
  const managerSync = (fraction, buckets) => pushSyncPayload({ url: origin, token: alice.token, fetchFn: fetchBoard,
    payload: { deviceId: 'alice_desktop', ...scanFields(clock), subscriptionQuota: quota(fraction), buckets } });
  await managerSync(0.80, [{ hourMs: clock, source: 'cli', model: 'Gemini 4 Neon', inputTokens: 6000, steps: 1 }]);

  const cfg = { url: origin, token: bob.token, memberId: bob.member.id, deviceId: 'bob_laptop' };
  const configDir = clientConfigDir(home);
  writeFileSync(join(configDir, 'client.json'), JSON.stringify(cfg));
  const conversations = join(home, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(conversations, { recursive: true });
  const local = new DatabaseSync(join(conversations, 'example.db'));
  t.after(() => local.close());
  local.exec('CREATE TABLE steps (step_type INTEGER, status INTEGER, metadata BLOB)');
  const turn = () => local.prepare('INSERT INTO steps VALUES (15, 3, ?)').run(makeStepMetadata({ tsMs: clock,
    modelEnum: 1535, input: 1000, output: 0, cacheRead: 0, thinking: 0 }));
  const workers = [];
  let failToSpawn = false;
  const hook = { home, cliPath: '/bin/fixture', spawnFn(_exe, args) {
    if (failToSpawn) throw new Error('fixture process stopped');
    workers.push(args[2]); return { pid: process.pid, unref() {} };
  } };
  installAntigravityIntegration(hook);
  let connected = true;
  let attempts = 0;
  const posted = [];
  const drain = () => drainPendingSync({ home, worker: workers.at(-1), getConfig: () => cfg, now: () => clock,
    wait: async (ms) => {
      clock += ms;
      if (attempts >= 2) connected = true;
      if (clock > weeklyReset - 4 * 24 * hour) throw new Error('worker did not drain');
    },
    sync: async () => {
      attempts++;
      const scan = await buildSyncPayload({ deviceId: cfg.deviceId, home, now: clock, activeEmailHash: '', refreshPersonalQuota: false,
        syncedHashes: readJsonSafe(join(configDir, 'synced-hashes.json')) });
      return pushClientSync({ home, cfg, ...scan, fetchFn: (url, opts) => {
        if (!connected) throw new Error('offline');
        const body = JSON.parse(opts.body);
        posted.push(body.buckets.map((b) => b.steps));
        return fetchBoard(url, opts);
      } });
    } });
  turn(); handleStop(hook); await drain();
  const firstAt = clock;
  clock += 60_000;
  turn(); connected = false; failToSpawn = true; handleStop(hook);
  assert.equal(workers.length, 1);
  // A new process recovers the durable marker without receiving another Stop.
  failToSpawn = false; wakePendingSync({ ...hook, cfg });
  assert.equal(workers.length, 2);
  await managerSync(0.72, []);
  const legacy = await pushSyncPayload({ url: origin, token: bob.token, fetchFn: fetchBoard,
    payload: { deviceId: cfg.deviceId, client: { version: '0.6.42' }, buckets: [] } });
  assert.equal(legacy.usageThroughAt, null);
  const pending = await board();
  const window = pending.summary.quotaWindows.find((w) => w.pool === 'gemini-weekly');
  assert.deepEqual([window.previousPct, window.remainingPct, window.dropPct, window.coveredMembers, window.memberCount], [80, 72, 8, 1, 2]);
  assert.match(formatPendingWindow(window), /80% → 72%（下降 8 个百分点）/);
  assert.equal(pending.summary.totalSteps, 2);
  assert.equal(pending.summary.totalTokens, 7000);
  // Provisional estimates remain visible on the board while awaiting Bob's offline device to drain.
  assert.ok(pending.members.every((m) => m.quotaProvisional === true && m.quotaUsedPct !== null));
  const device = pending.members.find((m) => m.id === bob.member.id).recentDevices[0];
  assert.equal(device.usageThroughAt, firstAt);
  assert.equal(device.lastSeenAt, clock);
  const pendingDetail = await (await fetchBoard(origin + '/api/board/member/' + alice.member.id)).json();
  assert.equal(pendingDetail.quota.subscription.gemini.provisional, true);
  assert.notEqual(pendingDetail.quota.subscription.gemini.quotaUsedPct, null);
  const alerts = () => db.all("SELECT kind FROM alert_log WHERE kind='quota.subscription.over'");
  assert.equal((await alerts()).length, 0);
  const slash = await handlePreInvocation({ lastUserInput: '/family', invocationNum: 0 }, { home, fetchFn: fetchBoard });
  assert.equal(slash.terminationBehavior, 'terminate');
  assert.match(slash.injectSteps[0].errorMessage.userMessage, /待核对.*8 个百分点/);

  await drain();
  const done = await board();
  const a = done.members.find((m) => m.id === alice.member.id);
  const b = done.members.find((m) => m.id === bob.member.id);
  assert.deepEqual(posted, [[1], [2]]);
  assert.equal(attempts, 3);
  assert.deepEqual([done.summary.totalTokens, done.summary.totalSteps, b.steps], [8000, 3, 2]);
  assert.deepEqual([a.poolUsedPct, a.quotaStatus, b.poolUsedPct], [21, 'over', 7]);
  assert.ok(b.recentDevices[0].usageThroughAt >= window.observedAt);
  assert.equal((await alerts()).length, 1, 'the last device triggers an alert for the idle manager');
  await drain();
  assert.equal(attempts, 3);
  assert.equal((await alerts()).length, 1);
});

test('failed reads, restricted scans, and changed but unreadable cached DBs cannot establish coverage', async (t) => {
  const home = profile(t);
  const dir = join(home, 'conversations');
  mkdirSync(dir);
  const file = join(dir, 'example.db');
  writeFileSync(file, 'first');
  let reader = { readStepMetadata: () => [makeStepMetadata({ tsMs: Date.now() })] };
  const scan = (opts) => buildSyncPayload({ home, roots: [{ dir, source: 'cli' }], reader, activeEmailHash: '', refreshPersonalQuota: false, ...opts });
  const first = await scan();
  assert.ok(first.payload.usageThroughAt);
  assert.equal((await scan({ sourceFilter: 'cli' })).payload.usageThroughAt, undefined);
  assert.equal((await scan({ lookbackDays: 1 })).payload.usageThroughAt, undefined);
  writeFileSync(file, 'modified');
  reader = { readStepMetadata() { throw new Error('fixture read failure'); } };
  const partial = await scan({ fileCache: first.scan.nextCache });
  assert.equal(partial.scan.entries.length, 1, 'cached entries survive failed reads');
  assert.equal(partial.scan.complete, false);
  assert.equal(partial.payload.usageThroughAt, undefined);
  assert.equal(partial.payload.odometer, null);
  reader = { readStepMetadata: () => [Buffer.from([0xff])] };
  assert.equal((await scan()).scan.complete, false);
});

test('coverage is sent only on the final batch and withheld after a partial acknowledgement', async () => {
  const calls = [];
  const at = Date.now();
  const payload = { deviceId: 'fixture', ...scanFields(at), buckets: Array.from({ length: 1001 }, () => ({ steps: 1 })) };
  for (const skipped of [1, 0]) {
    await pushSyncPayload({ url: origin, token: 'fixture', payload, fetchFn: async (_url, opts) => {
      const b = JSON.parse(opts.body); calls.push(b.usageThroughAt);
      return Response.json({ ok: true, acceptedBuckets: b.buckets.length - (b.buckets.length === 1000 ? skipped : 0) });
    } });
  }
  assert.deepEqual(calls, [undefined, undefined, undefined, at]);
});

test('non-family mismatch syncs and retired devices do not stall family coverage; empty unattributed drops remain pending', async (t) => {
  const home = profile(t);
  const db = createSqliteAdapter(':memory:');
  t.after(() => db.close());
  let clock = Date.UTC(2026, 8, 20, 12, 0);
  const weeklyReset = clock + 4 * 24 * hour;
  const app = createApp({ db, nowFn: () => clock, adminKey: 'test', fetchFn: async () => Response.json({ code: 0 }) });
  const fetchBoard = (url, init) => app(new Request(url, init));
  const admin = async (path, method, body) => (await fetchBoard(origin + '/api/admin/' + path, { method,
    headers: { 'X-Admin-Key': 'test', 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })).json();
  const board = async () => (await fetchBoard(origin + '/api/board')).json();

  const alice = await admin('members', 'POST', { name: 'Alice', role: 'manager', email: 'alice@gmail.com', quotaPct: 50 });
  const bob = await admin('members', 'POST', { name: 'Bob', email: 'bob@gmail.com', quotaPct: 50 });
  const aliceHash = hashEmailSha256('alice@gmail.com');
  const bobHash = hashEmailSha256('bob@gmail.com');

  // 1. Master syncs a dropped Claude weekly pool with zero reported Claude usage -> truly unattributed -> pending!
  await pushSyncPayload({
    url: origin, token: alice.token, fetchFn: fetchBoard,
    payload: {
      deviceId: 'alice_mac',
      account: { emailHash: aliceHash, source: 'cli-token' },
      ...scanFields(clock),
      subscriptionQuota: {
        emailHash: aliceHash,
        observedAt: clock,
        buckets: {
          '3p-weekly': { remainingFraction: 0.7, resetTime: new Date(weeklyReset).toISOString() },
          'gemini-weekly': { remainingFraction: 0.8, resetTime: new Date(weeklyReset).toISOString() },
        },
      },
      buckets: [{ hourMs: clock, source: 'cli', model: 'Gemini 4 Neon', inputTokens: 10000, steps: 2 }],
    },
  });
  const emptyPoolBoard = await board();
  const aliceRowEmpty = emptyPoolBoard.members.find((m) => m.id === alice.member.id);
  // Gemini pool HAS usage -> estimated (not null); Claude pool has ZERO usage despite 30% drop -> status='pending'
  assert.equal(aliceRowEmpty.subscriptionUsage.gemini.quotaUsedPct, 40);
  assert.equal(aliceRowEmpty.subscriptionUsage.gemini.provisional, true);
  assert.equal(aliceRowEmpty.subscriptionUsage.thirdParty.status, 'pending');
  assert.equal(aliceRowEmpty.subscriptionUsage.thirdParty.memberPoolPct, null);

  // 2. Bob has a retired old laptop from 15 days ago in member_devices, plus his active Mac currently on a non-family account (mismatch)
  const retiredAt = clock - 15 * 24 * hour;
  await db.run(
    `INSERT INTO member_devices (member_id, device_id, platform, client_kind, client_version, first_seen_at, last_seen_at)
     VALUES (?, ?, 'Windows', 'cli', '0.6.40', ?, ?)`,
    [bob.member.id, 'bob_retired_pc', retiredAt, retiredAt],
  );

  // Build Bob's mismatch payload via buildSyncPayload + pushClientSync -> usageThroughAt should be sent & accepted!
  const bobCfg = { url: origin, token: bob.token, memberId: bob.member.id, deviceId: 'bob_active_mac', expectedEmailHash: bobHash };
  const dir = join(home, 'bob-conv');
  mkdirSync(dir);
  const bobScan = await buildSyncPayload({
    deviceId: bobCfg.deviceId,
    home,
    roots: [{ dir, source: 'cli' }],
    expectedEmailHash: bobHash,
    activeEmailHash: 'b'.repeat(64), // non-family personal account
    refreshPersonalQuota: false,
    now: clock,
  });
  assert.equal(bobScan.payload.account.status, 'mismatch');
  assert.equal(bobScan.payload.odometer, null);
  assert.equal(bobScan.payload.usageThroughAt, clock);

  const bobPush = await pushClientSync({ home, cfg: bobCfg, ...bobScan, fetchFn: fetchBoard });
  assert.equal(bobPush.pausedByAccountMismatch, true);
  assert.equal(bobPush.usageThroughAt, clock);
  assert.equal(bobPush.usageSyncComplete, true, 'mismatch sync with complete scan must finish cleanly without infinite retries');

  // 3. Family gemini-weekly coverage is now 2/2 (ready, not provisional) despite Bob being on mismatch & having a retired PC!
  const coveredBoard = await board();
  const gemWin = coveredBoard.summary.quotaWindows.find((w) => w.pool === 'gemini-weekly');
  assert.equal(gemWin.coveredMembers, 2);
  assert.equal(gemWin.status, 'ready');
  const aliceAfter = coveredBoard.members.find((m) => m.id === alice.member.id);
  assert.equal(aliceAfter.subscriptionUsage.gemini.provisional, false);
  assert.equal(aliceAfter.subscriptionUsage.gemini.memberPoolPct, 20);

  // 4. Admin auditDiagnostics still accurately flags Bob as mismatch (never overwritten to generic pending)
  const ov = await admin('overview', 'GET');
  const bobDiag = ov.auditDiagnostics.members.find((m) => m.id === bob.member.id);
  assert.equal(bobDiag.status, 'mismatch');
});

test('single-chat deletion / past-hour rollback preserves MAX without freezing usageThroughAt or trapping clients in 15m backoff', async (t) => {
  const home = profile(t);
  const db = createSqliteAdapter(':memory:');
  t.after(() => db.close());
  let clock = Date.UTC(2026, 11, 11, 10, 30);
  const pastHour = Math.floor((clock - 2 * hour) / hour) * hour;
  const curHour = Math.floor(clock / hour) * hour;
  const app = createApp({ db, nowFn: () => clock, adminKey: 'test', fetchFn: async () => Response.json({ code: 0 }) });
  const fetchBoard = (url, init) => app(new Request(url, init));
  const admin = async (path, method, body) => (await fetchBoard(origin + '/api/admin/' + path, { method,
    headers: { 'X-Admin-Key': 'test', 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })).json();

  const lkj = await admin('members', 'POST', { name: 'lkj', quotaPct: 50, usageSince: null });
  const cfg = { url: origin, token: lkj.token, memberId: lkj.member.id, deviceId: 'win_2b73' };
  const configDir = clientConfigDir(home);
  writeFileSync(join(configDir, 'client.json'), JSON.stringify(cfg));

  // 1. Seed initial clean sync with a past-hour bucket (20 steps, 1M input tokens)
  const seed = await pushSyncPayload({
    url: origin, token: lkj.token, fetchFn: fetchBoard,
    payload: {
      deviceId: cfg.deviceId,
      client: { kind: 'cli', version: '0.7.3' },
      ...scanFields(clock),
      odometer: { dbFiles: 10, allTimeSteps: 100, allTimeTokens: 5_000_000 },
      buckets: [
        { hourMs: pastHour, source: 'desktop', model: 'Gemini 4 Hydrogen', inputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 0, steps: 20 },
      ],
    },
  });
  assert.equal(seed.usageThroughAt, clock);

  // 2. Mild single-chat deletion in pastHour on v0.7.3 client: MAX() preserved, usageThroughAt advances, pending drains in 1 sync
  clock += 60_000;
  const reducedBucket = {
    hourMs: pastHour, source: 'desktop', model: 'Gemini 4 Hydrogen',
    inputTokens: 800_000, outputTokens: 80_000, cacheReadTokens: 0, steps: 15,
  };
  const nextSynced = { [`${pastHour}|desktop|Gemini 4 Hydrogen`]: '800000:80000:0:0:15:1.8' };
  const v073Push = await pushClientSync({
    home, cfg, fetchFn: fetchBoard, nextSyncedHashes: nextSynced,
    payload: {
      deviceId: cfg.deviceId,
      client: { kind: 'cli', version: '0.7.3' },
      ...scanFields(clock),
      odometer: { dbFiles: 9, allTimeSteps: 95, allTimeTokens: 4_800_000 },
      buckets: [reducedBucket],
    },
  });
  assert.equal(v073Push.integrityBlocked, 1);
  assert.equal(v073Push.usageThroughAt, clock, 'past-hour rollback with preserved MAX must not freeze usageThroughAt');
  assert.equal(v073Push.usageSyncComplete, true, 'v0.7.3 client must finish cleanly without retrying the shrunken bucket');
  assert.equal(readJsonSafe(join(configDir, 'pending-buckets.json')), null, 'pending-buckets.json must be empty after ACK');
  const savedRow = await db.get('SELECT steps, input_tokens FROM usage_buckets WHERE member_id = ? AND bucket_hour_ms = ?', [lkj.member.id, pastHour]);
  assert.equal(savedRow.steps, 20, 'server MAX() high-water mark must stay intact');
  assert.equal(savedRow.input_tokens, 1_000_000);

  // 3. Legacy v0.6.58 client stuck resending the same past-hour shrunken bucket is automatically unstuck on server
  clock += 60_000;
  const legacyRes = await pushSyncPayload({
    url: origin, token: lkj.token, fetchFn: fetchBoard,
    payload: {
      deviceId: cfg.deviceId,
      client: { kind: 'cli', version: '0.6.58' },
      ...scanFields(clock),
      odometer: { dbFiles: 9, allTimeSteps: 95, allTimeTokens: 4_800_000 },
      buckets: [reducedBucket],
    },
  });
  assert.equal(legacyRes.usageThroughAt, clock);
  assert.equal(legacyRes.integrityBlocked, 0, 'legacy v0.6.43-v0.7.2 clients receive integrityBlocked: 0 so pending-buckets drains');
  assert.equal(legacyRes.highWaterPreserved, 1);

  // 4. Severe current-hour material wipe still logs bucket.rollback, withholds usageThroughAt on that request,
  //    AND v0.7.3 confirms local hash so the next clean heartbeat restores coverage instead of looping 31 days.
  clock += 60_000;
  await pushSyncPayload({
    url: origin, token: lkj.token, fetchFn: fetchBoard,
    payload: {
      deviceId: cfg.deviceId,
      client: { kind: 'cli', version: '0.7.3' },
      ...scanFields(clock),
      odometer: { dbFiles: 10, allTimeSteps: 140, allTimeTokens: 10_000_000 },
      buckets: [
        { hourMs: curHour, source: 'desktop', model: 'Gemini 4 Hydrogen', inputTokens: 3_000_000, outputTokens: 200_000, cacheReadTokens: 0, steps: 40 },
      ],
    },
  });
  clock += 60_000;
  const wipePush = await pushClientSync({
    home, cfg, fetchFn: fetchBoard,
    nextSyncedHashes: { ...nextSynced, [`${curHour}|desktop|Gemini 4 Hydrogen`]: '100000:10000:0:0:2:0.225' },
    payload: {
      deviceId: cfg.deviceId,
      client: { kind: 'cli', version: '0.7.3' },
      ...scanFields(clock),
      odometer: { dbFiles: 2, allTimeSteps: 20, allTimeTokens: 500_000 },
      buckets: [
        { hourMs: curHour, source: 'desktop', model: 'Gemini 4 Hydrogen', inputTokens: 100_000, outputTokens: 10_000, cacheReadTokens: 0, steps: 2 },
      ],
    },
  });
  assert.equal(wipePush.integrityBlocked, 1);
  assert.equal(wipePush.usageThroughAt, null, 'live current-hour material wipe still withholds coverage on that request');
  assert.equal(readJsonSafe(join(configDir, 'pending-buckets.json')), null, 'bucket fingerprint is still confirmed so next heartbeat succeeds');
  const ov = await admin('overview', 'GET');
  assert.ok(ov.integrityEvents.some((e) => e.kind === 'bucket.rollback'));

  // 5. New Stop turn resets pending-sync retry_at so active turns are never trapped behind a 15-minute backoff
  const backoffHome = profile(t);
  const backoffCfg = { url: origin, token: lkj.token, memberId: lkj.member.id, deviceId: 'win_backoff' };
  writeFileSync(join(clientConfigDir(backoffHome), 'client.json'), JSON.stringify(backoffCfg));
  const workers = [];
  const hookOpts = {
    home: backoffHome,
    cliPath: '/bin/fixture',
    spawnFn(_exe, args) {
      workers.push(args[2]);
      return { pid: process.pid, unref() {} };
    },
  };
  installAntigravityIntegration(hookOpts);
  let tClock = 1_000_000;
  let calls = 0;
  let online = false;
  handleStop(hookOpts);
  await drainPendingSync({
    home: backoffHome,
    worker: workers[0],
    getConfig: () => backoffCfg,
    now: () => tClock,
    wait: async (ms) => {
      tClock += ms;
      // After 3 failures (long backoff scheduled), user finishes a brand-new turn while back online!
      if (calls === 3 && !online) {
        online = true;
        handleStop(hookOpts);
      }
      if (tClock > 3_000_000) throw new Error('backoff did not wake on new Stop turn');
    },
    sync: async () => {
      calls++;
      if (!online) throw new Error('temporary network drop');
      return { usageSyncComplete: true };
    },
  });
  assert.equal(calls, 4);
  // Without resetting retry_at on Stop, the 4th attempt would have waited 180s * 2^2 = 720s (12m);
  // with retry_at reset on Stop, it wakes on the next 180s interval slot instead of 720s!
  assert.ok(tClock - 1_000_000 < 900_000, `expected fast wakeup after new Stop turn, elapsed=${tClock - 1_000_000}ms`);
});

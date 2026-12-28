// Compare two local source trees using deterministic in-memory boards.
// Usage: node scripts/benchmark-board.mjs <baseline-directory>
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const baseline = process.argv[2];
if (!baseline) throw new Error('Usage: node scripts/benchmark-board.mjs <baseline-directory>');
const current = fileURLToPath(new URL('..', import.meta.url));
const now = Date.UTC(2026, 11, 26, 10, 45);
const hour = 3_600_000;
const reset = now + 900_000;
const membersRaw = Array.from({ length: 6 }, (_, i) => ({
  id: 'm' + i, name: 'Member ' + i, active: 1, role: i ? 'member' : 'manager',
}));
const devices = membersRaw.flatMap(m => ['a', 'b'].map(device_id => ({
  member_id: m.id, device_id, through_at: now, last_seen_at: now,
})));
const buckets = devices.flatMap(({ member_id, device_id }) =>
  Array.from({ length: 168 }, (_, i) => ['Gemini 4 Carbon', 'Claude Opus 5.5'].map(model => ({
    member_id, device_id, model, bucket_hour_ms: Math.floor(now / hour) * hour - i * hour,
    source: 'cli', input_tokens: 17000 + 100 * i, output_tokens: 1500, cache_read_tokens: 7000,
    steps: 10, updated_at: now - i * hour,
  }))).flat());
const masterSubscriptionQuota = {
  configured: true, observedAt: now, planTier: 'Google AI Ultra',
  gemini: { weeklyPct: 41, weeklyResetAt: reset, fiveHourPct: 76, fiveHourResetAt: reset },
  thirdParty: { weeklyPct: 68, weeklyResetAt: reset, fiveHourPct: 89, fiveHourResetAt: reset },
};

async function setup(root) {
  const load = path => import(pathToFileURL(resolve(root, 'packages', path)));
  const { createSqliteAdapter } = await load('server-node/src/db-sqlite.mjs');
  const { createApp } = await load('server-core/src/index.mjs');
  const { ensureSchema } = await load('server-core/src/schema.mjs');
  const { computeSubscriptionQuotaAllocation } = await load('server-core/src/stats/quota-reconcile.mjs');
  const db = createSqliteAdapter(':memory:');
  await ensureSchema(db);
  for (const m of membersRaw) {
    await db.run('INSERT INTO members(id,name,token_hash,created_at,role,last_seen_at) VALUES (?,?,?,?,?,?)',
      [m.id, m.name, 'fixture-' + m.id, now - 170 * hour, m.role, now]);
  }
  for (const d of devices) {
    await db.run('INSERT INTO member_devices(member_id,device_id,first_seen_at,last_seen_at) VALUES (?,?,?,?)',
      [d.member_id, d.device_id, now - 170 * hour, now]);
    await db.run('INSERT INTO device_sync_coverage(member_id,device_id,through_at) VALUES (?,?,?)',
      [d.member_id, d.device_id, now]);
  }
  const columns = Object.keys(buckets[0]);
  const insert = `INSERT INTO usage_buckets (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`;
  await db.batch(buckets.map(row => ({ sql: insert, params: columns.map(key => row[key]) })));
  await db.run(`INSERT INTO subscription_quotas(scope,source,observed_at,updated_at,plan_tier,
    gemini_weekly_pct,gemini_weekly_reset_at,third_party_weekly_pct,third_party_weekly_reset_at,
    gemini_5h_pct,gemini_5h_reset_at,third_party_5h_pct,third_party_5h_reset_at)
    VALUES ('master','manual',?,?,'Google AI Ultra',41,?,68,?,76,?,89,?)`, [now, now, reset, reset, reset, reset]);
  const app = createApp({ db, adminKey: 'fixture', nowFn: () => now });
  return {
    db,
    allocation: settings => computeSubscriptionQuotaAllocation({ masterSubscriptionQuota, buckets, devices, membersRaw, now, settings }),
    board: async () => {
      const res = await app(new Request('http://localhost/api/board?period=7d'));
      assert.equal(res.status, 200);
      return res.json();
    },
  };
}

// Alternate order to reduce warm-up and drift bias. Keep timing out of CI assertions.
async function compare(label, tasks) {
  const times = [[], []];
  for (let i = 0; i < 42; i++) {
    for (const j of i % 2 ? [0, 1] : [1, 0]) {
      const start = performance.now();
      await tasks[j]();
      if (i >= 7) times[j].push(performance.now() - start);
    }
  }
  const [a, b] = times.map(values => values.sort((x, y) => x - y)[17]);
  console.log(`${label} median over 35 runs, baseline ${a.toFixed(3)} ms, current ${b.toFixed(3)} ms, change ${((b / a - 1) * 100).toFixed(1)}%`);
}

const boards = [];
try {
  for (const root of [baseline, current]) boards.push(await setup(root));
  const [a, b] = boards;
  for (const settings of [{}, { quotaMultipliers: { 'gemini-4-carbon': 5 } }, { unlimitedQuotaPools: ['gemini'] }]) {
    assert.deepEqual(b.allocation(settings), a.allocation(settings));
  }
  const before = await a.board();
  assert.equal(before.summary.quotaWindows.length, 4);
  assert.deepEqual(await b.board(), before);
  console.log(`Results match for ${buckets.length} buckets and ${devices.length} devices on ${process.version}.`);
  await compare('Allocation', boards.map(board => board.allocation));
  await compare('Board handler and JSON decoding', boards.map(board => board.board));
} finally {
  for (const { db } of boards) db.close();
}

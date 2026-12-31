// Called only after requireAdmin. Pending periods are computed on demand.
// The only persisted records are one immutable statement per confirmed period.
import { sha256Hex } from '../crypto.mjs';
import { adminJsonRes, readJsonBody, runBatchRead } from '../http-utils.mjs';
import { createBillingEstimate } from '../stats/billing.mjs';
import { csvCell } from '../stats/board.mjs';
import { computeCycleInfo, loadSettings } from '../stats/caps-lock.mjs';
import { createBucketPricer } from '../stats/pricing-format.mjs';
import { USAGE_RETENTION_MS } from '../schema.mjs';
import { deviceCoverageSql } from '../usage-coverage.mjs';

// A cheap change detector for late uploads, including updates in the same
// millisecond. No prices or current membership enter the historical amounts.
const stampSql = (start, end) => `SELECT json_array(count(*), max(updated_at), total(input_tokens),
  total(output_tokens), total(cache_read_tokens), total(thinking_tokens), total(steps))
  FROM usage_buckets WHERE bucket_hour_ms >= ${start} AND bucket_hour_ms < ${end}`;
const usageStamp = stampSql('?', '?');
const historyStamp = stampSql('s.start_ms', 's.end_ms');

function listPeriods(settings, now, saved, earliest) {
  const periods = saved.map(row => ({
    startMs: row.start_ms, endMs: row.end_ms, timezoneOffsetMin: row.timezone_offset_min,
    status: 'confirmed', confirmedAt: row.confirmed_at, needsReview: Boolean(row.changed),
  }));
  if (settings.billingEnabled && settings.monthlyPlanCost > 0) {
    const cycle = at => computeCycleInfo({ now: at, timezoneOffsetMin: settings.timezoneOffsetMin,
      cycleResetDay: settings.cycleResetDay });
    let endMs = cycle(now).cycleStartMs;
    // Always offer the last closed period, plus earlier retained history.
    do {
      const startMs = cycle(endMs - 1).cycleStartMs;
      if (!(startMs < endMs) || startMs < now - USAGE_RETENTION_MS) break;
      if (!periods.some(p => p.startMs < endMs && p.endMs > startMs)) {
        periods.push({ startMs, endMs, timezoneOffsetMin: Number(settings.timezoneOffsetMin),
          status: 'pending', confirmedAt: null, needsReview: false });
      }
      endMs = startMs;
    } while (earliest && endMs > earliest);
  }
  return periods.sort((a, b) => b.startMs - a.startMs);
}

async function preview(db, settings, { startMs, endMs }, now) {
  const params = [startMs, endMs];
  const [members, devices, buckets, [{ stamp: stampValue }]] = await runBatchRead(db, [
    { sql: 'SELECT id, name, active, created_at FROM members' },
    { sql: deviceCoverageSql },
    { sql: `SELECT member_id, device_id, model, min(bucket_hour_ms) AS bucket_hour_ms,
        sum(input_tokens) AS input_tokens, sum(output_tokens) AS output_tokens,
        sum(cache_read_tokens) AS cache_read_tokens
      FROM usage_buckets WHERE bucket_hour_ms >= ? AND bucket_hour_ms < ?
      GROUP BY member_id, device_id, model`, params },
    { sql: `SELECT (${usageStamp}) AS stamp`, params },
  ]);
  const estimate = createBillingEstimate({ settings, members, devices, startMs, endMs, now });
  if (!estimate) return null;
  const price = createBucketPricer(settings);
  for (const row of buckets) estimate.add(row, price(row).rate);
  const statement = estimate.finish();
  const revision = await sha256Hex(JSON.stringify([statement, stampValue]));
  return { statement, revision, stampValue };
}

async function readConfirmed(db, startMs) {
  const row = await db.get(`SELECT s.*, (${historyStamp}) <> s.usage_stamp AS changed
    FROM billing_statements s WHERE s.start_ms = ?`, [startMs]);
  if (!row) return null;
  return { status: 'confirmed', confirmedAt: row.confirmed_at, needsReview: Boolean(row.changed),
    statement: JSON.parse(row.snapshot_json) };
}

function exportStatement(row) {
  const bill = JSON.parse(row.snapshot_json);
  const money = minor => (minor / 10 ** bill.minorDigits).toFixed(bill.minorDigits);
  const lines = [
    ['StartUTC', 'EndExclusiveUTC', 'OffsetMinutes', 'ConfirmedUTC', 'Currency', 'Total',
      'MemberID', 'Member', 'ReferenceUSD', 'SharePct', 'Amount', 'Devices', 'PendingDevices'],
    ...bill.members.map(m => [new Date(bill.startMs).toISOString(), new Date(bill.endMs).toISOString(),
      bill.timezoneOffsetMin, new Date(row.confirmed_at).toISOString(), bill.currency, money(bill.totalMinor),
      m.id, m.name, m.weightUsd, m.sharePct, money(m.amountMinor), m.devices, m.pendingDevices]),
  ];
  const csv = lines.map(fields => fields.map(csvCell).join(',')).join('\r\n') + '\r\n';
  return new Response('\ufeff' + csv, { headers: {
    'Content-Type': 'text/csv; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': 'attachment; filename="agy-family-billing-' + bill.startMs + '.csv"',
  } });
}

export async function handleBillingRoute({ db, request, url, path, now, envDefaults }) {
  const confirm = path === '/api/admin/billing/confirm' && request.method === 'POST';
  const download = path === '/api/admin/billing/export.csv' && request.method === 'GET';
  if (!confirm && !download && !(path === '/api/admin/billing' && request.method === 'GET')) {
    return adminJsonRes({ error: 'Not found.' }, 404);
  }
  const body = confirm ? await readJsonBody(request) : null;
  const requested = confirm ? body?.startMs : url.searchParams.get('startMs');
  const startMs = Number(requested);
  if ((confirm || download || requested !== null) && (!Number.isSafeInteger(startMs) || startMs <= 0)) {
    return adminJsonRes({ error: 'Invalid billing period.' }, 400);
  }
  if (download) {
    const row = await db.get('SELECT confirmed_at, snapshot_json FROM billing_statements WHERE start_ms = ?', [startMs]);
    return row ? exportStatement(row) : adminJsonRes({ error: 'Only confirmed periods can be exported.' }, 404);
  }
  const settings = await loadSettings(db, envDefaults);
  const [saved, [oldest]] = await runBatchRead(db, [
    { sql: `SELECT start_ms, end_ms, timezone_offset_min, confirmed_at,
        CASE WHEN start_ms >= ? THEN (${historyStamp}) <> s.usage_stamp ELSE 0 END AS changed
        FROM billing_statements s`, params: [now - USAGE_RETENTION_MS] },
    { sql: 'SELECT min(bucket_hour_ms) AS first_hour FROM usage_buckets' },
  ]);
  const periods = listPeriods(settings, now, saved, oldest.first_hour);
  const period = requested === null ? periods[0] : periods.find(p => p.startMs === startMs);
  if (!period) {
    if (!confirm && requested === null) return adminJsonRes({ periods, statement: null });
    return adminJsonRes({ error: 'Unknown, active or overlapping period.' }, 400);
  }
  if (period.status === 'confirmed') {
    const row = await db.get('SELECT snapshot_json FROM billing_statements WHERE start_ms = ?', [period.startMs]);
    return adminJsonRes({ periods, ...period, statement: JSON.parse(row.snapshot_json) });
  }
  const draft = await preview(db, settings, period, now);
  if (!draft) return adminJsonRes({ error: 'Set a positive monthly fee before confirming.' }, 409);
  const { statement, revision, stampValue } = draft;
  if (!confirm) return adminJsonRes({ periods, ...period, statement, revision });
  if (!statement.hasUsage || body?.revision !== revision) {
    return adminJsonRes({ error: 'No usage or a stale preview. Refresh and review the statement.' }, 409);
  }
  // Check for overlapping statements and a concurrent sync in the same SQL
  // statement as the insert. A duplicate request returns the original result.
  await db.run(`INSERT INTO billing_statements
      (start_ms, end_ms, confirmed_at, timezone_offset_min, usage_stamp, snapshot_json)
    SELECT ?, ?, ?, ?, ?, ?
    WHERE NOT EXISTS (SELECT 1 FROM billing_statements WHERE start_ms < ? AND end_ms > ?)
      AND (${usageStamp}) = ? ON CONFLICT(start_ms) DO NOTHING`, [
    startMs, period.endMs, now, statement.timezoneOffsetMin, stampValue, JSON.stringify(statement),
    period.endMs, startMs, startMs, period.endMs, stampValue,
  ]);
  const result = await readConfirmed(db, startMs);
  return result ? adminJsonRes(result) : adminJsonRes({ error: 'Billing data changed. Review the period again.' }, 409);
}

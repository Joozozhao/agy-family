// Billing uses reference prices before display rounding or quota multipliers.
// Keep decimal price coefficients exact until the final minor-unit allocation.
// A token count is accumulated once per distinct rate, regardless of the
// number of buckets, devices or models that happen to use that rate.
import { ARCHIVED_DEVICE_ID } from '../http-utils.mjs';

function decimalRate(value) {
  const [mantissa, exp = '0'] = String(value).split('e');
  const [whole, fraction = ''] = mantissa.split('.');
  return { coefficient: BigInt(whole + fraction), exponent: Number(exp) - fraction.length };
}

function allocateUnits(entries, total, units) {
  const results = [];
  let left = units;
  const ranked = entries.map(({ row, weight }, index) => {
    const numerator = BigInt(units) * weight;
    results.push(Number(numerator / total));
    left -= results[index];
    return { index, id: row.id, remainder: numerator % total };
  });
  ranked.sort((a, b) => a.remainder !== b.remainder ? (a.remainder > b.remainder ? -1 : 1)
    : a.id === b.id ? 0 : a.id < b.id ? -1 : 1);
  for (let i = 0; i < left; i++) results[ranked[i].index]++;
  return results;
}

function distribute(entries, totalMinor) {
  const rates = new Map();
  for (const entry of entries) {
    for (const rate of entry.counts.keys()) {
      if (!rates.has(rate)) rates.set(rate, decimalRate(rate));
    }
  }
  const scale = Math.min(0, ...Array.from(rates.values(), r => r.exponent));
  for (const [rate, r] of rates) rates.set(rate, r.coefficient * 10n ** BigInt(r.exponent - scale));
  let total = 0n;
  for (const entry of entries) {
    let weight = 0n;
    for (const [rate, count] of entry.counts) weight += rates.get(rate) * count;
    entry.weight = weight;
    total += weight;
    entry.row.weightUsd = Number(weight + 'e' + (scale - 6));
    entry.row.sharePct = 0;
    entry.row.amountMinor = 0;
  }
  if (!total) return false;
  // Rounded display percentages never feed back into the currency split.
  const amounts = allocateUnits(entries, total, totalMinor);
  const basisPoints = allocateUnits(entries, total, 10000);
  entries.forEach(({ row }, i) => {
    row.amountMinor = amounts[i];
    row.sharePct = basisPoints[i] / 100;
  });
  return true;
}

export function createBillingEstimate({ settings, members, devices, startMs, endMs, now }) {
  const currency = ['USD', 'EUR', 'CNY', 'JPY'].includes(settings.monthlyPlanCurrency) ? settings.monthlyPlanCurrency : 'USD';
  const minorDigits = currency === 'JPY' ? 0 : 2;
  const totalMinor = Math.round(Number(settings.monthlyPlanCost) * 10 ** minorDigits);
  if (settings.billingEnabled !== true || !Number.isSafeInteger(totalMinor) || totalMinor <= 0) return null;

  const all = new Map(members.map(m => [m.id, m]));
  const entries = new Map();
  const through = Math.min(endMs, now);
  // Allow the configured upload interval only for a live estimate. At
  // rollover a device must have covered the actual end of the old period.
  const requiredThrough = now < endMs ? Math.max(startMs, now - settings.syncIntervalSeconds * 1000) : endMs;
  const include = id => {
    if (!entries.has(id)) {
      const m = all.get(id);
      entries.set(id, {
        row: { id, name: m?.name || '', inactive: !m?.active, devices: 0, pendingDevices: 0, throughAt: null },
        counts: new Map(), deviceIds: new Set(),
      });
    }
    return entries.get(id);
  };
  for (const m of members) if (m.active && m.created_at < endMs) include(m.id);
  let estimatedRates = false;
  function add(row, rate) {
    if (row.bucket_hour_ms < startMs || row.bucket_hour_ms >= endMs || row.bucket_hour_ms > now) return;
    const entry = include(row.member_id);
    if (row.device_id && row.device_id !== ARCHIVED_DEVICE_ID) entry.deviceIds.add(row.device_id);
    const count = (price, tokens) => {
      if (price > 0 && tokens > 0) entry.counts.set(price, (entry.counts.get(price) || 0n) + BigInt(tokens));
    };
    count(rate?.input, row.input_tokens);
    count(rate?.output, row.output_tokens);
    count(rate?.cacheRead, row.cache_read_tokens);
    if (rate?.isEstimated) estimatedRates = true;
  }
  function finish() {
    for (const d of devices) {
      const entry = entries.get(d.member_id);
      if (!entry || d.device_id === ARCHIVED_DEVICE_ID) continue;
      if (!entry.deviceIds.has(d.device_id) && (d.first_seen_at >= endMs || (d.retired_at && d.retired_at <= startMs))) continue;
      entry.deviceIds.delete(d.device_id);
      const row = entry.row;
      row.devices++;
      const at = Number(d.through_at) || 0;
      if (!at || at < Math.min(requiredThrough, d.retired_at || Infinity)) row.pendingDevices++;
      // Newer scans cannot extend (or invalidate a preview of) a closed period.
      row.throughAt = Math.min(row.throughAt ?? through, at);
    }
    for (const { row, deviceIds } of entries.values()) {
      row.devices += deviceIds.size;
      row.pendingDevices += deviceIds.size;
      if (deviceIds.size || !row.throughAt) row.throughAt = null;
    }
    const list = Array.from(entries.values()).sort((a, b) => a.row.id < b.row.id ? -1 : 1);
    const hasUsage = distribute(list, totalMinor);
    return {
      startMs, endMs, timezoneOffsetMin: Number(settings.timezoneOffsetMin), currency, minorDigits, totalMinor,
      hasUsage, estimatedRates, members: list.map(e => e.row),
      pendingMembers: list.filter(({ row }) => !row.devices || row.pendingDevices > 0).length,
    };
  }
  return { add, finish };
}

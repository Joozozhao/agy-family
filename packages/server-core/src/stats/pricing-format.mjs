// Server-side 3-tier pricing calculation, live pricing cache sync, and display formatting / privacy masking.

import {
  BUILTIN_RATES_MAP,
  canonicalizeModelMultiplierKey,
  fetchRemotePricingCache,
  isValidRateEntry,
  lookupDefaultQuotaMultiplier,
  lookupQuotaMultiplier,
  lookupRates,
  normalizeModelKey,
  normalizeQuotaMultiplierValue,
  PRICING_RETRY_COOLDOWN_MS,
  PRICING_TTL_MS,
} from '../../../core/src/pricing.mjs';
import { normalizeModelName } from '../../../core/src/protobuf.mjs';
import { runBatchedWrites } from '../http-utils.mjs';
import { invalidateWeeklyBaselines } from '../usage-coverage.mjs';

export const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;

function resolveBucketPricing(model, settings) {
  const modName = normalizeModelName(model);
  const rate = lookupRates(modName, {
    customPricing: settings.customPricing || null,
    pricingCache: settings.pricingCache || null,
    useLocalSources: false,
    fallback: true,
  });
  const qm = lookupQuotaMultiplier(modName, {
    quotaMultipliers: settings.quotaMultipliers || null,
  });
  const rateInfo = rate
    ? {
        input: rate.input,
        output: rate.output,
        cacheRead: rate.cacheRead,
        source: rate.source,
        isEstimated: Boolean(rate.isFallback),
        quotaMultiplier: qm.multiplier,
        quotaMultiplierSource: qm.source,
      }
    : null;
  return { rate, qm, rateInfo };
}

// Each board calculation has a single pricing configuration. Resolve a model
// once per pass, never sharing overrides across requests or across boards.
export function createBucketPricer(settings = {}) {
  const models = new Map();
  return row => {
    let pricing = models.get(row.model);
    if (!pricing) {
      pricing = resolveBucketPricing(row.model, settings);
      models.set(row.model, pricing);
    }
    return priceBucket(row, pricing);
  };
}

export function computeBucketCostParts(row, settings = {}) {
  return priceBucket(row, resolveBucketPricing(row.model, settings));
}

function priceBucket(row, { rate, qm, rateInfo }) {
  const inp = Math.max(0, Number(row.input_tokens) || 0);
  const out = Math.max(0, Number(row.output_tokens) || 0);
  const cached = Math.max(0, Number(row.cache_read_tokens) || 0);
  if (inp + out + cached <= 0) {
    return {
      usd: 0,
      inputUsd: 0,
      outputUsd: 0,
      cacheReadUsd: 0,
      quotaMultiplier: qm.multiplier,
      quotaMultiplierSource: qm.source,
      rawQuotaWeightUsd: 0,
      quotaWeightUsd: 0,
      rate: rateInfo,
    };
  }
  const inputUsd = (inp * (rate?.input || 0)) / 1_000_000;
  const outputUsd = (out * (rate?.output || 0)) / 1_000_000;
  const cacheReadUsd = (cached * (rate?.cacheRead || 0)) / 1_000_000;
  const rawUsd = inputUsd + outputUsd + cacheReadUsd;
  const usd = Math.round(rawUsd * 10_000) / 10_000;
  const rawQuotaWeightUsd = rawUsd * qm.multiplier;
  const quotaWeightUsd = Math.round(rawQuotaWeightUsd * 10_000) / 10_000;
  return {
    usd,
    inputUsd,
    outputUsd,
    cacheReadUsd,
    quotaMultiplier: qm.multiplier,
    quotaMultiplierSource: qm.source,
    rawQuotaWeightUsd,
    quotaWeightUsd,
    rate: rateInfo,
  };
}

export function buildEffectivePricingTable(settings = {}) {
  const merged = new Map();
  const quotaMultipliers =
    settings.quotaMultipliers && typeof settings.quotaMultipliers === 'object' ? settings.quotaMultipliers : null;

  const computeRowMultiplierMeta = (id) => {
    const qm = lookupQuotaMultiplier(id, { quotaMultipliers });
    const defQm = lookupDefaultQuotaMultiplier(id);
    const isDirectCustom = Boolean(qm.isCustom && !qm.inherited);
    let fallbackMult = defQm.multiplier;
    if (quotaMultipliers) {
      const withoutSelf = { ...quotaMultipliers };
      delete withoutSelf[id];
      fallbackMult = lookupQuotaMultiplier(id, {
        quotaMultipliers: Object.keys(withoutSelf).length > 0 ? withoutSelf : null,
      }).multiplier;
    }
    return {
      quotaMultiplier: qm.multiplier,
      defaultQuotaMultiplier: defQm.multiplier,
      fallbackQuotaMultiplier: fallbackMult,
      quotaMultiplierSource: qm.source,
      isCustomMultiplier: isDirectCustom,
      isInheritedMultiplier: Boolean(qm.inherited && qm.multiplier !== 1),
    };
  };

  const addLayer = (mapObj, sourceLabel, isCustom) => {
    if (!mapObj || typeof mapObj !== 'object') return;
    for (const [rawKey, entry] of Object.entries(mapObj)) {
      const id = canonicalizeModelMultiplierKey(rawKey) || normalizeModelKey(rawKey);
      if (!id || !isValidRateEntry(entry)) continue;
      const prev = merged.get(id);
      merged.set(id, {
        id,
        label: (entry.label && String(entry.label).trim()) || prev?.label || rawKey,
        input: Number(entry.input),
        output: Number(entry.output),
        cacheRead: Number(entry.cacheRead ?? 0),
        source: sourceLabel,
        isCustom: Boolean(isCustom),
        ...computeRowMultiplierMeta(id),
      });
    }
  };
  addLayer(BUILTIN_RATES_MAP, 'builtin', false);
  const cacheSrc = settings.pricingCache?.source || 'models.dev';
  addLayer(settings.pricingCache?.rates, cacheSrc, false);
  addLayer(settings.customPricing, 'custom', true);

  // Also include any custom `quotaMultipliers` keys for unlisted/new models (e.g. `model-9999`)
  // so they remain publicly visible on `board.rules.quotaMultipliers` and editable/resettable in Admin UI.
  if (quotaMultipliers) {
    for (const [rawKey, rawMult] of Object.entries(quotaMultipliers)) {
      const mult = normalizeQuotaMultiplierValue(rawMult);
      if (mult === null) continue;
      const id = canonicalizeModelMultiplierKey(rawKey);
      if (!id || merged.has(id)) continue;
      const fallbackRate = lookupRates(id, {
        customPricing: settings.customPricing || null,
        pricingCache: settings.pricingCache || null,
        useLocalSources: false,
        fallback: true,
      });
      merged.set(id, {
        id,
        label: id,
        input: Number(fallbackRate.input),
        output: Number(fallbackRate.output),
        cacheRead: Number(fallbackRate.cacheRead ?? 0),
        source: fallbackRate.source || 'fallback',
        isCustom: false,
        ...computeRowMultiplierMeta(id),
      });
    }
  }

  return Array.from(merged.values()).sort((a, b) => {
    const aCustomized = a.isCustom || a.isCustomMultiplier;
    const bCustomized = b.isCustom || b.isCustomMultiplier;
    if (aCustomized !== bCustomized) return aCustomized ? -1 : 1;
    return a.label.localeCompare(b.label);
  });
}

export function buildPublicQuotaMultipliersSummary(settings = {}) {
  const table = buildEffectivePricingTable(settings);
  const out = [];
  for (const row of table) {
    if (Math.abs((Number(row.quotaMultiplier) || 1) - 1) <= 1e-6) continue;
    out.push({
      id: row.id,
      label: row.label,
      multiplier: row.quotaMultiplier,
      source: row.quotaMultiplierSource,
    });
  }
  return out;
}

export function computeBucketUsdServer(row, settings = {}) {
  return computeBucketCostParts(row, settings).usd;
}

export function computeBucketQuotaWeightUsdServer(row, settings = {}) {
  return computeBucketCostParts(row, settings).quotaWeightUsd;
}

export async function syncServerPricingCache(
  db,
  { source = 'auto', force = false, now = Date.now(), fetchFn = globalThis.fetch } = {},
) {
  const row = await db.get("SELECT value FROM settings WHERE key = 'pricingCache'");
  let existing = null;
  if (row?.value) {
    try {
      existing = JSON.parse(row.value);
    } catch {
      existing = null;
    }
  }

  if (!force && existing && typeof existing === 'object') {
    if (typeof existing.fetchedAt === 'number' && now - existing.fetchedAt < PRICING_TTL_MS) {
      return {
        ok: true,
        updated: false,
        skippedFresh: true,
        source: existing.source || 'cache',
        count: Object.keys(existing.rates || {}).length,
        fetchedAt: existing.fetchedAt,
      };
    }
    if (typeof existing.lastAttemptAt === 'number' && now - existing.lastAttemptAt < PRICING_RETRY_COOLDOWN_MS) {
      return {
        ok: true,
        updated: false,
        skippedCooldown: true,
        source: existing.source || 'builtin',
        count: Object.keys(existing.rates || {}).length,
        fetchedAt: existing.fetchedAt || null,
      };
    }
  }

  const res = await fetchRemotePricingCache({ existing, source, force, now, fetchFn });
  if (res.cache) {
    const stmts = [
      {
        sql: `INSERT INTO settings (key, value, updated_at) VALUES ('pricingCache', ?, ?)
              ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        params: [JSON.stringify(res.cache), now],
      },
    ];
    const ratesChanged = Boolean(
      res.updated && JSON.stringify(existing?.rates || null) !== JSON.stringify(res.cache.rates || null),
    );
    if (ratesChanged) {
      await invalidateWeeklyBaselines(db, stmts, now);
    }
    await runBatchedWrites(db, stmts);
    if (ratesChanged) {
      try {
        await db.run(
          `UPDATE quota_pool_changes
           SET covered_pct = CASE WHEN covered_pct >= 99.5 THEN covered_pct ELSE NULL END,
               covered_at = CASE WHEN covered_pct >= 99.5 THEN covered_at ELSE NULL END,
               covered_usd = CASE WHEN covered_pct >= 99.5 THEN 0 ELSE NULL END`,
        );
      } catch {
        // Optional covered_* columns on pre-0018 schemas.
      }
      try {
        await db.run('DELETE FROM quota_solo_baselines');
        await db.run('DELETE FROM quota_solo_samples');
      } catch {
        // Optional tables on older schemas.
      }
    }
  }
  return {
    ok: res.ok,
    updated: res.updated,
    notModified: res.notModified,
    error: res.error || null,
    source: res.cache?.source || existing?.source || 'builtin',
    count: Object.keys(res.cache?.rates || {}).length,
    fetchedAt: res.cache?.fetchedAt || existing?.fetchedAt || null,
  };
}

export function maskIpAddress(rawIp) {
  const s = String(rawIp || '').trim();
  if (!s || s === 'local' || s === '127.0.0.1' || s === '::1') return s ? 'local' : '';
  if (s.includes('.')) {
    const parts = s.split('.');
    if (parts.length === 4) return `${parts[0]}.${parts[1]}.*.*`;
  }
  if (s.includes(':')) {
    const parts = s.split(':').filter(Boolean);
    if (parts.length >= 2) return `${parts[0]}:${parts[1]}:*:*`;
  }
  return '***';
}

export function maskEmailDisplay(rawEmail) {
  const s = String(rawEmail || '').trim();
  if (!s) return '';
  const at = s.indexOf('@');
  if (at <= 0) return s;
  const local = s.slice(0, at);
  const domain = s.slice(at + 1);
  if (local.includes('***')) return s;
  if (local.length <= 1) return `***@${domain}`;
  if (local.length === 2) return `${local[0]}***@${domain}`;
  return `${local.slice(0, 2)}***@${domain}`;
}

export function formatBoardEmail(emailAddress, emailHint, maskEmail = true) {
  const full = String(emailAddress || '').trim();
  const hint = String(emailHint || '').trim();
  if (maskEmail) {
    return hint || maskEmailDisplay(full) || '';
  }
  return full || hint || '';
}

export function formatBoardIp(rawIp, maskIp = true) {
  const s = String(rawIp || '').trim();
  if (!s) return '';
  if (maskIp) return maskIpAddress(s);
  if (s === '127.0.0.1' || s === '::1' || s === 'local') return 'local';
  return s;
}

export { formatShortDeviceTag } from '../http-utils.mjs';

export function roundUsd(n) {
  return Math.round((Number(n) || 0) * 10_000) / 10_000;
}

export function roundPct(n) {
  return Math.round((Number(n) || 0) * 10) / 10;
}

// Round a quota share for API/UI display without collapsing tiny positive shares (e.g. 0.02%) to 0.
export function roundQuotaDisplayPct(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return 0;
  if (v >= 0.1) return roundPct(v);
  const r2 = Math.round(v * 100) / 100;
  if (r2 > 0) return r2;
  const r4 = Math.round(v * 10_000) / 10_000;
  return r4 > 0 ? r4 : Number(v.toPrecision(2));
}

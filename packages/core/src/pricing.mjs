// 3-Tier Dynamic Model Pricing Engine:
//   Tier 1: User / Admin custom overrides (`customPricing` map)
//   Tier 2: Auto-synced live pricing cache (`models.dev` -> fallback `litellm`, 24h TTL)
//   Tier 3: Calibrated built-in table seeded from models.dev (offline fallback)
// Pure Web-Standard JS (zero `node:*` imports) so Cloudflare Workers, Node.js Server, and CLI share identical math.

export const PRICING_CACHE_VERSION = 1;
export const PRICING_TTL_MS = 24 * 60 * 60 * 1000;
export const PRICING_RETRY_COOLDOWN_MS = 6 * 60 * 60 * 1000;

export const PRICING_SOURCES = Object.freeze({
  'models.dev': 'https://models.dev/api.json',
  litellm: 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json',
});

// Tier 3 exact normalized-key map (calibrated from models.dev, USD per 1M tokens)
export const BUILTIN_RATES_MAP = Object.freeze({
  'claude-opus-5-5': Object.freeze({ label: 'Claude Opus 5.5', input: 4.0, output: 20.0, cacheRead: 0.2, cacheWrite: 5.0 }),
  'claude-opus-5': Object.freeze({ label: 'Claude Opus 5', input: 5.0, output: 25.0, cacheRead: 0.5, cacheWrite: 6.25 }),
  'claude-opus-4-8': Object.freeze({ label: 'Claude Opus 4.8', input: 5.0, output: 25.0, cacheRead: 0.5, cacheWrite: 6.25 }),
  'claude-opus-4-7': Object.freeze({ label: 'Claude Opus 4.7', input: 5.0, output: 25.0, cacheRead: 0.5, cacheWrite: 6.25 }),
  'claude-opus-4-6': Object.freeze({ label: 'Claude Opus 4.6', input: 5.0, output: 25.0, cacheRead: 0.5, cacheWrite: 6.25 }),
  'claude-opus-4-5': Object.freeze({ label: 'Claude Opus 4.5', input: 5.0, output: 25.0, cacheRead: 0.5, cacheWrite: 6.25 }),
  'claude-sonnet-5-5': Object.freeze({ label: 'Claude Sonnet 5.5', input: 2.0, output: 10.0, cacheRead: 0.1, cacheWrite: 2.5 }),
  'claude-sonnet-5': Object.freeze({ label: 'Claude Sonnet 5', input: 2.0, output: 10.0, cacheRead: 0.2, cacheWrite: 2.5 }),
  'claude-sonnet-4-6': Object.freeze({ label: 'Claude Sonnet 4.6', input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 }),
  'claude-sonnet-4-5': Object.freeze({ label: 'Claude Sonnet 4.5', input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 }),
  'claude-haiku-5-5': Object.freeze({ label: 'Claude Haiku 5.5', input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 }),
  'claude-haiku-4-5': Object.freeze({ label: 'Claude Haiku 4.5', input: 1.0, output: 5.0, cacheRead: 0.1, cacheWrite: 1.25 }),
  'claude-fable-5-2': Object.freeze({ label: 'Claude Fable 5.2', input: 8.0, output: 40.0, cacheRead: 0.2, cacheWrite: 10.0 }),
  'claude-fable-5-1': Object.freeze({ label: 'Claude Fable 5.1', input: 10.0, output: 50.0, cacheRead: 0.25, cacheWrite: 12.5 }),
  'claude-fable-5': Object.freeze({ label: 'Claude Fable 5', input: 10.0, output: 50.0, cacheRead: 1.0, cacheWrite: 12.5 }),
  'gemini-4-neon': Object.freeze({ label: 'Gemini 4 Neon', input: 3.0, output: 15.0, cacheRead: 0.15, cacheWrite: 3.0 }),
  'gemini-4-carbon': Object.freeze({ label: 'Gemini 4 Carbon', input: 4.0, output: 20.0, cacheRead: 0.2, cacheWrite: 4.0 }),
  'gemini-4-argon': Object.freeze({ label: 'Gemini 4 Argon', input: 4.0, output: 20.0, cacheRead: 0.2, cacheWrite: 4.0 }),
  'gemini-4-hydrogen': Object.freeze({ label: 'Gemini 4 Hydrogen', input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 1.5 }),
  'gemini-helium': Object.freeze({ label: 'Gemini Helium', input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 1.5 }),
  'gemini-3-8-flash': Object.freeze({ label: 'Gemini 3.8 Flash', input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0.75 }),
  'gemini-3-7-flash': Object.freeze({ label: 'Gemini 3.7 Flash', input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0.75 }),
  'gemini-3-6-flash': Object.freeze({ label: 'Gemini 3.6 Flash', input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0.75 }),
  'gemini-3-5-flash': Object.freeze({ label: 'Gemini 3.5 Flash', input: 1.5, output: 9.0, cacheRead: 0.15, cacheWrite: 1.5 }),
  'gemini-3-5-flash-lite': Object.freeze({ label: 'Gemini 3.5 Flash Lite', input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0.3 }),
  'gemini-3-1-pro': Object.freeze({ label: 'Gemini 3.1 Pro', input: 2.0, output: 12.0, cacheRead: 0.2, cacheWrite: 2.0 }),
  'gemini-3-1-pro-preview': Object.freeze({ label: 'Gemini 3.1 Pro Preview', input: 2.0, output: 12.0, cacheRead: 0.2, cacheWrite: 2.0 }),
  'gemini-3-1-flash-lite': Object.freeze({ label: 'Gemini 3.1 Flash Lite', input: 0.25, output: 1.5, cacheRead: 0.025, cacheWrite: 0.25 }),
  'gemini-3-1-flash-image': Object.freeze({ label: 'Gemini 3.1 Flash Image', input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0.3 }),
  'gemini-3-pro': Object.freeze({ label: 'Gemini 3 Pro', input: 2.0, output: 12.0, cacheRead: 0.2, cacheWrite: 2.0 }),
  'gemini-3-flash': Object.freeze({ label: 'Gemini 3 Flash', input: 0.5, output: 3.0, cacheRead: 0.05, cacheWrite: 0.5 }),
  'gemini-3-flash-preview': Object.freeze({ label: 'Gemini 3 Flash Preview', input: 0.5, output: 3.0, cacheRead: 0.05, cacheWrite: 0.5 }),
  'gemini-2-5-pro': Object.freeze({ label: 'Gemini 2.5 Pro', input: 1.25, output: 10.0, cacheRead: 0.125, cacheWrite: 1.25 }),
  'gemini-2-5-flash': Object.freeze({ label: 'Gemini 2.5 Flash', input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0.3 }),
  'gemini-2-5-flash-lite': Object.freeze({ label: 'Gemini 2.5 Flash-Lite', input: 0.1, output: 0.4, cacheRead: 0.01, cacheWrite: 0.1 }),
  'gpt-oss-120b': Object.freeze({ label: 'GPT-OSS 120B', input: 0.15, output: 0.6, cacheRead: 0.015, cacheWrite: 0.15 }),
});

// Broad family pattern fallback inside Tier 3 (when an unlisted minor variant name appears)
export const BUILTIN_RATES = Object.freeze([
  Object.freeze({ id: 'claude-opus-5-5', pattern: /opus.*5\.5/i, label: 'Claude Opus 5.5', input: 4.0, output: 20.0, cacheRead: 0.2, cacheWrite: 5.0 }),
  Object.freeze({ id: 'claude-sonnet-5-5', pattern: /sonnet.*5\.5/i, label: 'Claude Sonnet 5.5', input: 2.0, output: 10.0, cacheRead: 0.1, cacheWrite: 2.5 }),
  Object.freeze({ id: 'claude-haiku-5-5', pattern: /haiku.*5\.5/i, label: 'Claude Haiku 5.5', input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 }),
  Object.freeze({ id: 'claude-fable', pattern: /fable/i, label: 'Claude Fable', input: 10.0, output: 50.0, cacheRead: 0.25, cacheWrite: 12.5 }),
  Object.freeze({ id: 'claude-opus-4-6', pattern: /opus/i, label: 'Claude Opus', input: 5.0, output: 25.0, cacheRead: 0.5, cacheWrite: 6.25 }),
  Object.freeze({ id: 'claude-sonnet-4-6', pattern: /sonnet/i, label: 'Claude Sonnet', input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 }),
  Object.freeze({ id: 'claude-haiku-4-5', pattern: /haiku/i, label: 'Claude Haiku', input: 1.0, output: 5.0, cacheRead: 0.1, cacheWrite: 1.25 }),
  Object.freeze({ id: 'gemini-4-neon', pattern: /neon/i, label: 'Gemini 4 Neon', input: 3.0, output: 15.0, cacheRead: 0.15, cacheWrite: 3.0 }),
  Object.freeze({ id: 'gemini-4-carbon', pattern: /carbon/i, label: 'Gemini 4 Carbon', input: 4.0, output: 20.0, cacheRead: 0.2, cacheWrite: 4.0 }),
  Object.freeze({ id: 'gemini-4-argon', pattern: /argon/i, label: 'Gemini 4 Argon', input: 4.0, output: 20.0, cacheRead: 0.2, cacheWrite: 4.0 }),
  Object.freeze({ id: 'gemini-4-hydrogen', pattern: /hydrogen/i, label: 'Gemini 4 Hydrogen', input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 1.5 }),
  Object.freeze({ id: 'gemini-helium', pattern: /helium/i, label: 'Gemini Helium', input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 1.5 }),
  Object.freeze({ id: 'gemini-3.8-flash', pattern: /3\.[678].*flash/i, label: 'Gemini 3.8 Flash', input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0.75 }),
  Object.freeze({ id: 'gemini-3.5-flash-lite', pattern: /3\.5.*flash.*lite/i, label: 'Gemini 3.5 Flash Lite', input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0.3 }),
  Object.freeze({ id: 'gemini-3.1-flash-lite', pattern: /3\.1.*flash.*lite/i, label: 'Gemini 3.1 Flash Lite', input: 0.25, output: 1.5, cacheRead: 0.025, cacheWrite: 0.25 }),
  Object.freeze({ id: 'gemini-2.5-flash-lite', pattern: /2\.5.*flash.*lite/i, label: 'Gemini 2.5 Flash-Lite', input: 0.1, output: 0.4, cacheRead: 0.01, cacheWrite: 0.1 }),
  Object.freeze({ id: 'gemini-3-pro', pattern: /gemini[- ]?3.*pro/i, label: 'Gemini 3 Pro', input: 2.0, output: 12.0, cacheRead: 0.2, cacheWrite: 2.0 }),
  Object.freeze({ id: 'gemini-3-flash', pattern: /gemini[- ]?3.*flash/i, label: 'Gemini 3 Flash', input: 0.5, output: 3.0, cacheRead: 0.05, cacheWrite: 0.5 }),
  Object.freeze({ id: 'gemini-2.5-pro', pattern: /pro/i, label: 'Gemini Pro', input: 1.25, output: 10.0, cacheRead: 0.125, cacheWrite: 1.25 }),
  Object.freeze({ id: 'gemini-2.5-flash', pattern: /flash/i, label: 'Gemini Flash', input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0.3 }),
  Object.freeze({ id: 'gpt-oss-120b', pattern: /gpt[- ]?oss/i, label: 'GPT-OSS 120B', input: 0.15, output: 0.6, cacheRead: 0.015, cacheWrite: 0.15 }),
  Object.freeze({ id: 'gpt', pattern: /gpt/i, label: 'GPT', input: 1.5, output: 6.0, cacheRead: 0.15, cacheWrite: 1.5 }),
]);

// Conservative fallback rate ONLY for completely unmapped raw enum IDs (e.g. Model #9999)
export const FALLBACK_UNKNOWN_RATE = Object.freeze({
  id: 'unknown-fallback',
  label: 'Unknown (Est.)',
  input: 2.0,
  output: 10.0,
  cacheRead: 0.1,
  cacheWrite: 2.0,
  source: 'fallback',
  isFallback: true,
});

// Built-in subscription quota burn multipliers relative to API list price (#50).
// Decoupled from `BUILTIN_RATES_MAP` / `models.dev` / `customPricing` so 24h remote API price updates
// never overwrite quota multipliers, and quota multipliers never alter reference USD estimates or USD caps.
export const BUILTIN_QUOTA_MULTIPLIERS = Object.freeze({
  'gemini-4-carbon': 3.0,
});

export const BUILTIN_QUOTA_MULTIPLIER_PATTERNS = Object.freeze([
  Object.freeze({ id: 'gemini-4-carbon', pattern: /carbon/i, multiplier: 3.0 }),
]);

const GEMINI_SHORT_FAMILY_PREFIX_RE = /^gemini-(neon|carbon|argon|hydrogen)(?=-|$)/;
const PROVIDER_PREFIX_RE = /^(?:google|anthropic|openai|vertex_ai|gemini)\//i;
const TRAILING_EFFORT_OR_DATE_TOKEN_RE = /-(?:thinking|low|medium|high|xhigh|extra|max|latest|orchestrator|20\d{6})$/;

export function canonicalizeModelMultiplierKey(rawName) {
  const strippedProvider = String(rawName || '').trim().replace(PROVIDER_PREFIX_RE, '');
  let key = normalizeModelKey(strippedProvider);
  while (TRAILING_EFFORT_OR_DATE_TOKEN_RE.test(key)) {
    key = key.replace(TRAILING_EFFORT_OR_DATE_TOKEN_RE, '');
  }
  key = key.replace(GEMINI_SHORT_FAMILY_PREFIX_RE, 'gemini-4-$1');
  return key;
}

export function normalizeQuotaMultiplierValue(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const raw = typeof value === 'object' ? value?.multiplier : value;
  if (raw === null || raw === undefined || raw === '' || typeof raw === 'boolean') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0.01 || n > 100) return null;
  return roundRate(n);
}

export function isValidQuotaMultiplier(value) {
  return normalizeQuotaMultiplierValue(value) !== null;
}

export function sanitizeQuotaMultipliersMap(raw, { maxEntries = 200 } = {}) {
  if (raw === null) return { ok: true, value: null };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: '额度倍率配置格式无效（需为对象映射或 null）。' };
  }
  const entries = Object.entries(raw);
  if (entries.length > maxEntries) {
    return { ok: false, error: `额度倍率配置条目过多（最多 ${maxEntries} 项）。` };
  }
  const out = {};
  for (const [rawKey, rawVal] of entries) {
    const normKey = canonicalizeModelMultiplierKey(rawKey);
    if (!normKey) {
      return { ok: false, error: `模型标识无效：${String(rawKey || '(empty)').slice(0, 64)}` };
    }
    if (rawVal === null || rawVal === undefined || rawVal === '') continue;
    const mult = normalizeQuotaMultiplierValue(rawVal);
    if (mult === null) {
      return { ok: false, error: `模型 ${normKey} 的额度倍率必须为 0.01 到 100 之间的有效数字。` };
    }
    out[normKey] = mult;
  }
  return { ok: true, value: Object.keys(out).length > 0 ? out : null };
}

const SKIP_MODEL_RE = /(?:audio|tts|embedding|live-translate|live-preview|computer-use|vision-only|customtools|20\d{6})/i;
const KEEP_MODEL_RE = /(?:gemini|claude|gpt-oss)/i;

function roundRate(n) {
  return Math.round((Number(n) || 0) * 10_000) / 10_000;
}

export function normalizeModelKey(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/\s*\((?:low|medium|high|xhigh|max|latest|thinking|orchestrator)\)\s*/gi, '')
    .replace(/-(?:low|medium|high|xhigh|max|latest)$/i, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function isValidRateEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  const { input, output } = entry;
  if (typeof input !== 'number' || !Number.isFinite(input) || input <= 0 || input > 500) return false;
  if (typeof output !== 'number' || !Number.isFinite(output) || output <= 0 || output > 1000) return false;
  const cacheRead = entry.cacheRead ?? 0;
  const cacheWrite = entry.cacheWrite ?? input;
  if (typeof cacheRead !== 'number' || !Number.isFinite(cacheRead) || cacheRead < 0 || cacheRead > input * 2) return false;
  if (typeof cacheWrite !== 'number' || !Number.isFinite(cacheWrite) || cacheWrite < 0 || cacheWrite > input * 4) return false;
  return true;
}

export function extractModelsDevRates(payload) {
  if (!payload || typeof payload !== 'object') return {};
  const out = {};

  for (const providerKey of ['google', 'anthropic', 'openai', 'openrouter', 'groq']) {
    const models = payload[providerKey]?.models;
    if (!models || typeof models !== 'object') continue;

    for (const [rawId, meta] of Object.entries(models)) {
      const cleanId = rawId.replace(/^(?:google|anthropic|openai)\//i, '');
      if (!KEEP_MODEL_RE.test(cleanId) || SKIP_MODEL_RE.test(cleanId)) continue;
      if ((providerKey === 'openrouter' || providerKey === 'groq') && !/gpt-oss/i.test(cleanId)) continue;
      const cost = meta?.cost;
      if (!cost || typeof cost !== 'object') continue;
      const input = Number(cost.input);
      const output = Number(cost.output);
      const cacheRead = cost.cache_read != null ? Number(cost.cache_read) : roundRate(input * 0.1);
      const cacheWrite = cost.cache_write != null ? Number(cost.cache_write) : input;

      const entry = {
        label: typeof meta.name === 'string' && meta.name.trim() ? meta.name.trim() : cleanId,
        input: roundRate(input),
        output: roundRate(output),
        cacheRead: roundRate(cacheRead),
        cacheWrite: roundRate(cacheWrite),
      };
      const normKey = normalizeModelKey(cleanId);
      if (normKey && isValidRateEntry(entry) && !Object.hasOwn(out, normKey)) {
        out[normKey] = entry;
      }
    }
  }
  return out;
}

export function extractLiteLlmRates(payload) {
  if (!payload || typeof payload !== 'object') return {};
  const out = {};

  for (const [rawId, meta] of Object.entries(payload)) {
    if (!meta || typeof meta !== 'object') continue;
    const cleanId = rawId.replace(/^(?:google|gemini|anthropic|vertex_ai|openai)\//i, '');
    if (!KEEP_MODEL_RE.test(cleanId) || SKIP_MODEL_RE.test(cleanId)) continue;
    if (rawId.includes('/') && !/^(?:google|gemini|anthropic|openai)\//i.test(rawId)) continue;

    const rawIn = Number(meta.input_cost_per_token);
    const rawOut = Number(meta.output_cost_per_token);
    if (!Number.isFinite(rawIn) || !Number.isFinite(rawOut) || rawIn <= 0 || rawOut <= 0) continue;

    const input = roundRate(rawIn * 1_000_000);
    const output = roundRate(rawOut * 1_000_000);
    const rawCr = Number(meta.cache_read_input_token_cost);
    const rawCw = Number(meta.cache_creation_input_token_cost);
    const cacheRead = Number.isFinite(rawCr) && rawCr >= 0 ? roundRate(rawCr * 1_000_000) : roundRate(input * 0.1);
    const cacheWrite = Number.isFinite(rawCw) && rawCw >= 0 ? roundRate(rawCw * 1_000_000) : input;

    const normKey = normalizeModelKey(cleanId);
    const entry = { label: cleanId, input, output, cacheRead, cacheWrite };
    if (normKey && isValidRateEntry(entry) && !Object.hasOwn(out, normKey)) {
      out[normKey] = entry;
    }
  }
  return out;
}

export async function fetchRemotePricingCache({
  existing = null,
  source = 'auto',
  force = false,
  now = Date.now(),
  timeoutMs = 10_000,
  fetchFn = globalThis.fetch,
} = {}) {
  const plan =
    source === 'models.dev'
      ? ['models.dev']
      : source === 'litellm'
        ? ['litellm']
        : ['models.dev', 'litellm'];
  const errors = [];

  for (const srcName of plan) {
    const url = PRICING_SOURCES[srcName];
    const etag = !force && existing?.source === srcName ? existing.etag || null : null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers = { Accept: 'application/json', 'User-Agent': 'agy-family-pricing-sync' };
      if (etag) headers['If-None-Match'] = etag;
      const res = await fetchFn(url, { method: 'GET', headers, signal: controller.signal });
      if (res.status === 304 && existing?.rates) {
        return {
          ok: true,
          updated: false,
          notModified: true,
          cache: {
            ...existing,
            fetchedAt: now,
            lastAttemptAt: now,
            etag: res.headers.get('etag') || existing.etag || null,
          },
        };
      }
      if (!res.ok) throw new Error(`HTTP ${res.status} from ${srcName}`);
      const json = await res.json();
      const rates = srcName === 'models.dev' ? extractModelsDevRates(json) : extractLiteLlmRates(json);
      const count = Object.keys(rates).length;
      if (count < 5) throw new Error(`Sanity guard rejected ${srcName} payload (${count} rates)`);
      return {
        ok: true,
        updated: true,
        notModified: false,
        cache: {
          version: PRICING_CACHE_VERSION,
          source: srcName,
          fetchedAt: now,
          lastAttemptAt: now,
          etag: res.headers.get('etag') || null,
          rates,
        },
      };
    } catch (err) {
      errors.push(`${srcName}: ${err?.message || err}`);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    ok: false,
    updated: false,
    notModified: false,
    error: errors.join('; '),
    cache: existing ? { ...existing, lastAttemptAt: now } : null,
  };
}

const compiledRateMaps = new WeakMap();
const NO_CUSTOM_SENTINEL = Object.freeze({});
const NO_CACHE_SENTINEL = Object.freeze({});
const lookupMemo = new WeakMap();
const MAX_MEMO_MODELS_PER_PAIR = 512;

function compileRatesMap(ratesMap) {
  let compiled = compiledRateMaps.get(ratesMap);
  if (compiled) return compiled;
  const exact = new Map();
  const entries = [];
  for (const [k, r] of Object.entries(ratesMap)) {
    if (!isValidRateEntry(r)) continue;
    exact.set(k, r);
    const nk = normalizeModelKey(k);
    if (!nk) continue;
    entries.push({ k, kLower: k.toLowerCase(), nk, entry: r });
  }
  compiled = { exact, entries };
  compiledRateMaps.set(ratesMap, compiled);
  return compiled;
}

function matchFromMap(normKey, rawLower, ratesMap, sourceLabel) {
  if (!ratesMap || typeof ratesMap !== 'object') return null;
  const { exact, entries } = compileRatesMap(ratesMap);

  // 1. Exact normalized ID match (e.g. "claude-opus-5-5", "gemini-4-hydrogen")
  if (normKey && exact.has(normKey)) {
    const r = exact.get(normKey);
    return Object.freeze({
      id: normKey,
      label: r.label || normKey,
      input: r.input,
      output: r.output,
      cacheRead: r.cacheRead ?? 0,
      cacheWrite: r.cacheWrite ?? r.input,
      source: sourceLabel,
    });
  }

  // 2. Longest normalized key prefix/substring match (prefer specific version matches)
  let bestEntry = null;
  let bestKey = null;
  let bestScore = 0;
  for (let i = 0; i < entries.length; i++) {
    const item = entries[i];
    if (normKey === item.nk) {
      bestKey = item.k;
      bestEntry = item.entry;
      bestScore = 10_000;
      break;
    }
    if ((normKey && (normKey.includes(item.nk) || item.nk.includes(normKey))) || rawLower.includes(item.kLower)) {
      const score = item.nk.length;
      if (score > bestScore) {
        bestScore = score;
        bestKey = item.k;
        bestEntry = item.entry;
      }
    }
  }

  if (bestKey && bestEntry) {
    return Object.freeze({
      id: bestKey,
      label: bestEntry.label || bestKey,
      input: bestEntry.input,
      output: bestEntry.output,
      cacheRead: bestEntry.cacheRead ?? 0,
      cacheWrite: bestEntry.cacheWrite ?? bestEntry.input,
      source: sourceLabel,
    });
  }
  return null;
}

// Optional Node-side local pricing provider hook (auto-registered by `pricing-node.mjs` in CLI/Extension)
let defaultLocalPricingProvider = null;
export function registerDefaultLocalPricingProvider(fn) {
  defaultLocalPricingProvider = typeof fn === 'function' ? fn : null;
}

function getLookupMemoSlot(customObj, cacheObj) {
  const cKey = customObj && typeof customObj === 'object' ? customObj : NO_CUSTOM_SENTINEL;
  const pKey = cacheObj && typeof cacheObj === 'object' ? cacheObj : NO_CACHE_SENTINEL;
  let byCache = lookupMemo.get(cKey);
  if (!byCache) {
    byCache = new WeakMap();
    lookupMemo.set(cKey, byCache);
  }
  let modelMap = byCache.get(pKey);
  if (!modelMap) {
    modelMap = new Map();
    byCache.set(pKey, modelMap);
  }
  return modelMap;
}

export function lookupRates(
  modelName,
  { customPricing = undefined, pricingCache = undefined, useLocalSources = true, fallback = false } = {},
) {
  const raw = String(modelName || '').trim();
  if (!raw) return fallback ? FALLBACK_UNKNOWN_RATE : null;

  let resolvedCustom = customPricing;
  let resolvedCache = pricingCache;
  if (useLocalSources && defaultLocalPricingProvider && (resolvedCustom === undefined || resolvedCache === undefined)) {
    const local = defaultLocalPricingProvider();
    if (resolvedCustom === undefined) resolvedCustom = local?.customPricing || null;
    if (resolvedCache === undefined) resolvedCache = local?.pricingCache || null;
  }

  const memoSlot = getLookupMemoSlot(resolvedCustom, resolvedCache);
  const memoKey = `${fallback ? '1' : '0'}:${raw}`;
  if (memoSlot.has(memoKey)) return memoSlot.get(memoKey);

  const rawLower = raw.toLowerCase();
  const normKey = normalizeModelKey(raw);
  let resolved = null;

  // Tier 1: User / Admin custom overrides
  resolved = matchFromMap(normKey, rawLower, resolvedCustom, 'custom');

  // Tier 2: Synced pricing cache (`models.dev` -> `litellm`)
  if (!resolved) {
    const cacheRates = resolvedCache?.rates || (resolvedCache && !resolvedCache.version ? resolvedCache : null);
    const cacheLabel = resolvedCache?.source ? `cache:${resolvedCache.source}` : 'cache';
    resolved = matchFromMap(normKey, rawLower, cacheRates, cacheLabel);
  }

  // Tier 3a: Calibrated built-in exact / longest-key map (seeded from models.dev)
  if (!resolved) {
    resolved = matchFromMap(normKey, rawLower, BUILTIN_RATES_MAP, 'builtin');
  }

  // Tier 3b: Broad model-family regex fallback
  if (!resolved) {
    for (const rate of BUILTIN_RATES) {
      if (rate.pattern.test(raw)) {
        resolved = Object.freeze({
          id: rate.id,
          label: rate.label,
          input: rate.input,
          output: rate.output,
          cacheRead: rate.cacheRead,
          cacheWrite: rate.cacheWrite,
          source: 'builtin',
        });
        break;
      }
    }
  }

  const finalResult = resolved || (fallback ? FALLBACK_UNKNOWN_RATE : null);
  if (memoSlot.size >= MAX_MEMO_MODELS_PER_PAIR) memoSlot.clear();
  memoSlot.set(memoKey, finalResult);
  return finalResult;
}

export function isKnownModelRate(modelName, opts = {}) {
  return lookupRates(modelName, { ...opts, fallback: false }) !== null;
}

export function estimateUsageUsd({
  model,
  input = 0,
  output = 0,
  cacheRead = 0,
  cacheWrite = 0,
  customPricing = undefined,
  pricingCache = undefined,
  useLocalSources = true,
  fallback = true,
} = {}) {
  const rates = lookupRates(model, { customPricing, pricingCache, useLocalSources, fallback });
  if (!rates) return 0;
  const usd =
    (Math.max(0, Number(input) || 0) * rates.input +
      Math.max(0, Number(output) || 0) * rates.output +
      Math.max(0, Number(cacheRead) || 0) * rates.cacheRead +
      Math.max(0, Number(cacheWrite) || 0) * rates.cacheWrite) /
    1_000_000;
  return Math.round(usd * 10_000) / 10_000;
}

export function estimateCacheSavedUsd({
  model,
  cacheRead = 0,
  customPricing = undefined,
  pricingCache = undefined,
  useLocalSources = true,
  fallback = true,
} = {}) {
  const cached = Math.max(0, Number(cacheRead) || 0);
  if (!cached) return 0;
  const rates = lookupRates(model, { customPricing, pricingCache, useLocalSources, fallback });
  if (!rates) return 0;
  const delta = Math.max(0, Number(rates.input || 0) - Number(rates.cacheRead || 0));
  return Math.round(((cached * delta) / 1_000_000) * 10_000) / 10_000;
}

const compiledMultiplierMaps = new WeakMap();
const NO_MULT_SENTINEL = Object.freeze({});
const multiplierMemo = new WeakMap();
const DEFAULT_QUOTA_MULTIPLIER_RESULT = Object.freeze({
  id: 'default',
  multiplier: 1,
  source: 'default',
  isCustom: false,
  inherited: false,
});

function compileMultipliersMap(multMap) {
  let compiled = compiledMultiplierMaps.get(multMap);
  if (compiled) return compiled;
  const exact = new Map();
  for (const [k, rawVal] of Object.entries(multMap)) {
    const mult = normalizeQuotaMultiplierValue(rawVal);
    if (mult === null) continue;
    const nk = canonicalizeModelMultiplierKey(k);
    if (!nk) continue;
    exact.set(nk, mult);
  }
  compiled = { exact };
  compiledMultiplierMaps.set(multMap, compiled);
  return compiled;
}

function stripModelVariantSuffix(canonicalKey) {
  let key = String(canonicalKey || '').replace(/-(?:preview|exp|experimental)(?:-\d+)*$/, '');
  while (TRAILING_EFFORT_OR_DATE_TOKEN_RE.test(key)) {
    key = key.replace(TRAILING_EFFORT_OR_DATE_TOKEN_RE, '');
  }
  return key.replace(GEMINI_SHORT_FAMILY_PREFIX_RE, 'gemini-4-$1');
}

// Strictly one-way resolution: exact canonical key wins (`inherited: false`), otherwise a `-preview` / `-exp`
// child inherits from its canonical base model (`inherited: true`). A `-preview` override NEVER bleeds back onto stable base models.
function matchMultiplierFromMap(canonicalKey, multMap, sourceLabel) {
  if (!multMap || typeof multMap !== 'object' || !canonicalKey) return null;
  const { exact } = compileMultipliersMap(multMap);
  if (exact.has(canonicalKey)) {
    return Object.freeze({
      id: canonicalKey,
      multiplier: exact.get(canonicalKey),
      source: sourceLabel,
      isCustom: sourceLabel === 'custom',
      inherited: false,
    });
  }
  const baseKey = stripModelVariantSuffix(canonicalKey);
  if (baseKey && baseKey !== canonicalKey && exact.has(baseKey)) {
    return Object.freeze({
      id: baseKey,
      multiplier: exact.get(baseKey),
      source: sourceLabel,
      isCustom: sourceLabel === 'custom',
      inherited: true,
    });
  }
  return null;
}

export function lookupDefaultQuotaMultiplier(modelName) {
  const raw = String(modelName || '').trim();
  if (!raw) return DEFAULT_QUOTA_MULTIPLIER_RESULT;
  const canonicalKey = canonicalizeModelMultiplierKey(raw);
  const exactOrBase = matchMultiplierFromMap(canonicalKey, BUILTIN_QUOTA_MULTIPLIERS, 'builtin');
  if (exactOrBase) return exactOrBase;
  for (const item of BUILTIN_QUOTA_MULTIPLIER_PATTERNS) {
    if (item.pattern.test(raw)) {
      return Object.freeze({
        id: item.id,
        multiplier: item.multiplier,
        source: 'builtin',
        isCustom: false,
        inherited: canonicalKey !== item.id,
      });
    }
  }
  return DEFAULT_QUOTA_MULTIPLIER_RESULT;
}

export function lookupQuotaMultiplier(modelName, { quotaMultipliers = null } = {}) {
  const raw = String(modelName || '').trim();
  if (!raw) return DEFAULT_QUOTA_MULTIPLIER_RESULT;
  const mKey = quotaMultipliers && typeof quotaMultipliers === 'object' ? quotaMultipliers : NO_MULT_SENTINEL;
  let slot = multiplierMemo.get(mKey);
  if (!slot) {
    slot = new Map();
    multiplierMemo.set(mKey, slot);
  }
  if (slot.has(raw)) return slot.get(raw);

  const canonicalKey = canonicalizeModelMultiplierKey(raw);
  let resolved = null;
  if (mKey !== NO_MULT_SENTINEL) {
    resolved = matchMultiplierFromMap(canonicalKey, quotaMultipliers, 'custom');
  }
  if (!resolved) {
    const defaultRes = lookupDefaultQuotaMultiplier(raw);
    if (mKey !== NO_MULT_SENTINEL && defaultRes.id && defaultRes.id !== 'default') {
      const byDefaultFamily = matchMultiplierFromMap(defaultRes.id, quotaMultipliers, 'custom');
      if (byDefaultFamily) {
        resolved = Object.freeze({
          ...byDefaultFamily,
          inherited: canonicalKey !== byDefaultFamily.id,
        });
      }
    }
    if (!resolved) resolved = defaultRes;
  }
  if (slot.size >= MAX_MEMO_MODELS_PER_PAIR) slot.clear();
  slot.set(raw, resolved);
  return resolved;
}

// Shared by CLI and servers, including Workers. Only these four windows affect family shares.
export const QUOTA_WINDOWS = Object.freeze([
  { id: 'gemini-5h', field: 'gemini5h', column: 'gemini_5h' },
  { id: 'gemini-weekly', field: 'geminiWeekly', column: 'gemini_weekly' },
  { id: '3p-5h', field: 'thirdParty5h', column: 'third_party_5h' },
  { id: '3p-weekly', field: 'thirdPartyWeekly', column: 'third_party_weekly' },
]);
export const QUOTA_STALE_MS = 2 * 60 * 60 * 1000;
// A newer verified observation may refresh a window without raising its balance.
export const QUOTA_JITTER_PCT = 2;

export function quotaWindowProblem(quota, id) {
  if (quota?.windowVerified?.[id] === false) return 'unverified-quota';
  if (quota?.windowStale?.[id] ?? quota?.stale) return 'stale-quota';
  return null;
}

// Origin describes how a measurement was obtained. Account verification is server-owned.
export const QUOTA_SOURCES = Object.freeze([
  'agy-family-statusline',
  'agy-usage',
  'agy-profile-usage',
  'agy-profile-statusline',
  'agy-bar-cache',
  'cloud-code',
]);

export function normalizeQuotaSource(source) {
  return QUOTA_SOURCES.includes(source) ? source : 'sync';
}

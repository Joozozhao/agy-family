// Pure numeric protobuf field decoder for Antigravity step_type=15 usage metadata.
// PRIVACY INVARIANT: Extracts ONLY numeric timestamps, model enum IDs, and token counts.
// Never inspects or retains prompts, replies, file paths, or account identifiers.

import { normalizeUsageSource } from './usage-sources.mjs';

export const MODEL_ENUM_MAP = Object.freeze({
  // Gemini Helium (MODEL_PLACEHOLDER_M556..M559)
  1556: 'Gemini Helium',
  1557: 'Gemini Helium',
  1558: 'Gemini Helium',
  1559: 'Gemini Helium',
  // Gemini 4 Neon (MODEL_PLACEHOLDER_M532..M537)
  1532: 'Gemini 4 Neon',
  1533: 'Gemini 4 Neon',
  1534: 'Gemini 4 Neon',
  1535: 'Gemini 4 Neon',
  1537: 'Gemini 4 Neon',
  // Gemini 4 Hydrogen (MODEL_PLACEHOLDER_M525..M531, M578, M669)
  1525: 'Gemini 4 Hydrogen',
  1526: 'Gemini 4 Hydrogen',
  1527: 'Gemini 4 Hydrogen',
  1528: 'Gemini 4 Hydrogen',
  1530: 'Gemini 4 Hydrogen',
  1531: 'Gemini 4 Hydrogen',
  1578: 'Gemini 4 Hydrogen',
  1669: 'Gemini 4 Hydrogen',
  // Gemini 4 Carbon (MODEL_PLACEHOLDER_M427, M437, M438, M667)
  1427: 'Gemini 4 Carbon',
  1437: 'Gemini 4 Carbon',
  1438: 'Gemini 4 Carbon',
  1667: 'Gemini 4 Carbon',
  // Gemini 4 Argon (MODEL_PLACEHOLDER_M417..M419, M681)
  1417: 'Gemini 4 Argon',
  1418: 'Gemini 4 Argon',
  1419: 'Gemini 4 Argon',
  1681: 'Gemini 4 Argon',
  // Claude 5.5 & 4.x (MODEL_PLACEHOLDER_M400..M405, legacy M26/M35/M37)
  1400: 'Claude Opus 5.5',
  1401: 'Claude Opus 5.5',
  1402: 'Claude Opus 5.5',
  1403: 'Claude Sonnet 5.5',
  1404: 'Claude Sonnet 5.5',
  1405: 'Claude Sonnet 5.5',
  1026: 'Claude Opus 4.6',
  1035: 'Claude Sonnet 4.6',
  1037: 'Claude Opus 4.5',
  // Gemini 3.8 / 3.5 / 3.1 / 3 Flash
  1318: 'Gemini 3.8 Flash',
  1319: 'Gemini 3.8 Flash',
  1320: 'Gemini 3.8 Flash',
  1322: 'Gemini 3.8 Flash',
  1198: 'Gemini 3.5 Flash Lite',
  1050: 'Gemini 3.1 Flash Lite',
  1028: 'Gemini 3.5 Flash Lite',
  1021: 'Gemini 3.1 Flash Image',
  1019: 'Gemini 3.5 Flash Lite',
  1018: 'Gemini 3 Flash',
});

export function resolveModelEnum(enumId) {
  if (typeof enumId !== 'number' || !Number.isFinite(enumId)) return 'Unknown';
  return MODEL_ENUM_MAP[enumId] || `Model #${enumId}`;
}

export function normalizeModelName(rawModel) {
  const s = String(rawModel || '').trim();
  if (!s) return 'Unknown';
  const m = s.match(/^Model\s*#(\d+)$/i) || s.match(/^MODEL_PLACEHOLDER_M(\d+)$/i);
  if (m) {
    const num = /^MODEL_PLACEHOLDER_M/i.test(s) ? 1000 + Number(m[1]) : Number(m[1]);
    if (MODEL_ENUM_MAP[num]) return MODEL_ENUM_MAP[num];
  }
  return s.slice(0, 64);
}

export function decodePbFields(buf) {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf || []);
  let offset = 0;
  const fields = {};

  const readVarint = () => {
    let value = 0n;
    for (let shift = 0n; shift < 70n && offset < b.length; shift += 7n) {
      const byte = b[offset++];
      value |= BigInt(byte & 127) << shift;
      if (byte < 128) return Number(value);
    }
    throw new Error('Incomplete protobuf varint');
  };

  while (offset < b.length) {
    const tag = readVarint();
    const field = tag >>> 3;
    const wire = tag & 7;
    if (wire === 0) {
      fields[field] = readVarint();
    } else if (wire === 1) {
      if (offset + 8 > b.length) throw new Error('Incomplete fixed64');
      offset += 8;
    } else if (wire === 5) {
      if (offset + 4 > b.length) throw new Error('Incomplete fixed32');
      offset += 4;
    } else if (wire === 2) {
      const len = readVarint();
      if (len < 0 || offset + len > b.length) throw new Error('Incomplete length-delimited field');
      fields[field] = b.subarray(offset, offset + len);
      offset += len;
    } else {
      throw new Error(`Unsupported protobuf wire type: ${wire}`);
    }
  }
  return fields;
}

function decodeTimestampMs(buf) {
  if (!(buf instanceof Uint8Array) || buf.length === 0) return null;
  try {
    const m = decodePbFields(buf);
    const seconds = typeof m[1] === 'number' && Number.isFinite(m[1]) && m[1] > 0 ? m[1] : null;
    const nanos = typeof m[2] === 'number' && Number.isFinite(m[2]) && m[2] >= 0 ? m[2] : 0;
    return seconds !== null ? Math.round(seconds * 1000 + nanos / 1e6) : null;
  } catch {
    return null;
  }
}

export function parseStepUsageMetadata(metadata, { source = 'desktop', onUnreadable } = {}) {
  if (!metadata) return null;
  try {
    const f = decodePbFields(metadata);
    if (!(f[9] instanceof Uint8Array)) return null;
    const u = decodePbFields(f[9]);

    const input = typeof u[2] === 'number' && u[2] >= 0 ? u[2] : 0;
    const output = typeof u[3] === 'number' && u[3] >= 0 ? u[3] : 0;
    const cacheRead = typeof u[5] === 'number' && u[5] >= 0 ? u[5] : 0;
    const thinking = typeof u[10] === 'number' && u[10] >= 0 ? u[10] : 0;
    if (input + output + cacheRead === 0) return null;

    const ts =
      decodeTimestampMs(f[8]) ??
      decodeTimestampMs(f[7]) ??
      decodeTimestampMs(f[1]) ??
      null;
    if (!ts || ts <= 0) { onUnreadable?.(); return null; }

    return {
      ts,
      source: normalizeUsageSource(source),
      model: resolveModelEnum(u[1]),
      input,
      output,
      cacheRead,
      thinking,
    };
  } catch {
    onUnreadable?.();
    return null;
  }
}

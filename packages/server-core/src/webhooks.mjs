// Multi-platform webhook dispatcher (Feishu, DingTalk, Telegram, Discord, Generic JSON)
// with HTTPS/anti-SSRF validation and SQLite-backed cooldown deduplication via alert_log.

const MAX_WEBHOOK_RESPONSE_BYTES = 8 * 1024;

const BLOCKED_HOSTNAME_PATTERNS = [
  /^localhost$/i,
  /\.localhost$/i,
  /\.local$/i,
  /\.internal$/i,
  /^metadata$/i,
  /^metadata\.goog$/i,
  /^metadata\.google\.internal$/i,
  /^instance-data$/i,
];

function parseIpv4Octets(host) {
  const m = String(host || '').match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const nums = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return nums;
}

function isBlockedIpv4(octets) {
  const [a, b, c] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // Link-local / Cloud Metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true; // Multicast / Reserved / Broadcast
  return false;
}

function parseIpv6Groups(rawHost) {
  const s = String(rawHost || '').toLowerCase();
  if (!s.includes(':')) return null;
  // Strip optional zone ID (e.g. %eth0)
  const zoneIdx = s.indexOf('%');
  const clean = zoneIdx >= 0 ? s.slice(0, zoneIdx) : s;
  const parts = clean.split('::');
  if (parts.length > 2) return null;

  const parseSide = (side) => {
    if (!side) return [];
    const tokens = side.split(':');
    const out = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const v4 = parseIpv4Octets(tok);
        if (!v4) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(parseInt(tok, 16));
      }
    }
    return out;
  };

  const left = parseSide(parts[0]);
  if (!left) return null;
  if (parts.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parseSide(parts[1]);
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array(missing).fill(0), ...right];
}

function isBlockedIpv6(groups) {
  const allZeroPrefix6 =
    groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0;
  if (allZeroPrefix6) return true; // ::, ::1, and deprecated IPv4-compatible ::/96
  if (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff
  ) {
    return true; // IPv4-mapped ::ffff:0:0/96
  }
  if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0xffff && groups[5] === 0) {
    return true; // IPv4-translated ::ffff:0:0:0/96
  }
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && (groups[2] === 0 || groups[2] === 1)) {
    return true; // NAT64 64:ff9b::/96 & 64:ff9b:1::/48
  }
  if ((groups[0] & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
  if ((groups[0] & 0xffc0) === 0xfe80) return true; // Link-local fe80::/10
  if ((groups[0] & 0xffc0) === 0xfec0) return true; // Site-local fec0::/10
  if ((groups[0] & 0xff00) === 0xff00) return true; // Multicast ff00::/8
  if (groups[0] === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) return true; // Discard 100::/64
  if (groups[0] === 0x2001 && (groups[1] === 0x0000 || groups[1] === 0x0db8)) return true; // Teredo / Docs
  if (groups[0] === 0x2002) return true; // 6to4
  return false;
}

export function validateWebhookUrl(rawUrl) {
  const cleanUrl = String(rawUrl || '').trim();
  if (!cleanUrl) return { ok: true, url: '' };
  let parsed;
  try {
    parsed = new URL(cleanUrl);
  } catch {
    return { ok: false, error: 'Invalid webhook URL format.' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'Webhook URL must use https://.' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Webhook URL must not contain embedded credentials.' };
  }
  if (parsed.port && parsed.port !== '443') {
    return { ok: false, error: 'Webhook URL must use standard HTTPS port 443.' };
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host || BLOCKED_HOSTNAME_PATTERNS.some((re) => re.test(host))) {
    return { ok: false, error: 'Webhook URL cannot target localhost or private/metadata network addresses.' };
  }
  const ipv4 = parseIpv4Octets(host);
  if (ipv4 && isBlockedIpv4(ipv4)) {
    return { ok: false, error: 'Webhook URL cannot target localhost or private/metadata network addresses.' };
  }
  if (host.includes(':')) {
    const ipv6 = parseIpv6Groups(host);
    if (!ipv6 || isBlockedIpv6(ipv6)) {
      return { ok: false, error: 'Webhook URL cannot target localhost or private/metadata network addresses.' };
    }
  }
  return { ok: true, url: parsed.toString() };
}

async function readBoundedText(res, maxBytes = MAX_WEBHOOK_RESPONSE_BYTES) {
  if (!res) return '';
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (total < maxBytes) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        const remaining = maxBytes - total;
        if (value.byteLength > remaining) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(value);
        total += value.byteLength;
      }
    } finally {
      reader.releaseLock?.();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }
    return new TextDecoder().decode(merged);
  }
  if (typeof res.text === 'function') {
    const txt = await res.text();
    return txt.slice(0, maxBytes);
  }
  return '';
}

export function detectWebhookType(url, explicitType = 'auto') {
  if (explicitType && explicitType !== 'auto') return explicitType;
  const s = String(url || '').toLowerCase();
  if (s.includes('open.feishu.cn') || s.includes('open.larksuite.com')) return 'feishu';
  if (s.includes('oapi.dingtalk.com')) return 'dingtalk';
  if (s.includes('discord.com/api/webhooks') || s.includes('discordapp.com/api/webhooks')) return 'discord';
  if (s.includes('api.telegram.org')) return 'telegram';
  if (s.includes('qyapi.weixin.qq.com')) return 'wecom';
  return 'generic';
}

export function buildWebhookBody({ type, title, message, payload = {} }) {
  const fullText = `${title}\n${message}`;
  if (type === 'feishu') {
    return {
      msg_type: 'text',
      content: { text: fullText },
    };
  }
  if (type === 'dingtalk') {
    return {
      msgtype: 'text',
      text: { content: fullText },
    };
  }
  if (type === 'wecom') {
    return {
      msgtype: 'text',
      text: { content: fullText },
    };
  }
  if (type === 'discord') {
    return {
      content: `**${title}**\n${message}`,
    };
  }
  if (type === 'telegram') {
    return {
      text: fullText,
    };
  }
  return {
    event: payload.kind || 'agy-family.alert',
    title,
    message,
    ...payload,
  };
}

export async function dispatchWebhook({
  url,
  webhookType = 'auto',
  title,
  message,
  payload = {},
  fetchFn = globalThis.fetch,
  timeoutMs = 8_000,
}) {
  const check = validateWebhookUrl(url);
  if (!check.ok) return { sent: false, reason: 'invalid_webhook_url', error: check.error };
  const cleanUrl = check.url;
  if (!cleanUrl) return { sent: false, reason: 'no_webhook_url' };
  const resolvedType = detectWebhookType(cleanUrl, webhookType);
  const body = buildWebhookBody({ type: resolvedType, title, message, payload });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(cleanUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'manual',
      signal: controller.signal,
    });
    if (res.status >= 300 && res.status < 400) {
      return { sent: false, status: res.status, type: resolvedType, error: 'Webhook redirects are not allowed.' };
    }
    let rawText = '';
    try {
      rawText = await readBoundedText(res, MAX_WEBHOOK_RESPONSE_BYTES);
    } catch {
      rawText = '';
    }
    let parsed = null;
    if (rawText && rawText.trim().startsWith('{')) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = null;
      }
    }
    if (!res.ok) {
      const errMsg = parsed?.msg || parsed?.errmsg || parsed?.description || parsed?.error || rawText.slice(0, 160) || `HTTP ${res.status}`;
      return { sent: false, status: res.status, type: resolvedType, error: String(errMsg) };
    }
    if (parsed && typeof parsed === 'object') {
      if (resolvedType === 'feishu') {
        const code = parsed.code ?? parsed.StatusCode;
        if (code !== undefined && Number(code) !== 0) {
          return {
            sent: false,
            status: res.status,
            type: resolvedType,
            error: `Feishu error ${code}: ${parsed.msg || parsed.StatusMessage || 'rejected'}`,
          };
        }
      } else if (resolvedType === 'dingtalk' || resolvedType === 'wecom') {
        if (parsed.errcode !== undefined && Number(parsed.errcode) !== 0) {
          return {
            sent: false,
            status: res.status,
            type: resolvedType,
            error: `${resolvedType} error ${parsed.errcode}: ${parsed.errmsg || 'rejected'}`,
          };
        }
      } else if (resolvedType === 'telegram') {
        if (parsed.ok === false) {
          return {
            sent: false,
            status: res.status,
            type: resolvedType,
            error: `Telegram error ${parsed.error_code || ''}: ${parsed.description || 'rejected'}`.trim(),
          };
        }
      }
    }
    return { sent: true, status: res.status, type: resolvedType };
  } catch (err) {
    return { sent: false, error: err?.message || String(err), type: resolvedType };
  } finally {
    clearTimeout(timer);
  }
}

export async function sendDedupedAlert({
  db,
  alertKey,
  kind,
  title,
  message,
  settings,
  payload = {},
  now = Date.now(),
  fetchFn = globalThis.fetch,
}) {
  const existing = await db.get('SELECT alert_key FROM alert_log WHERE alert_key = ?', [alertKey]);
  if (existing) return { deduped: true, sent: false };

  if (!settings?.webhookUrl) {
    await db.run(
      'INSERT OR IGNORE INTO alert_log (alert_key, kind, summary, sent_at) VALUES (?, ?, ?, ?)',
      [alertKey, kind, `${title} — ${message}`.slice(0, 400), now],
    );
    return { deduped: false, sent: false, logged: true };
  }

  const res = await dispatchWebhook({
    url: settings.webhookUrl,
    webhookType: settings.webhookType || 'auto',
    title,
    message,
    payload: { kind, ...payload },
    fetchFn,
  });

  if (res.sent) {
    await db.run(
      'INSERT OR IGNORE INTO alert_log (alert_key, kind, summary, sent_at) VALUES (?, ?, ?, ?)',
      [alertKey, kind, `${title} — ${message}`.slice(0, 400), now],
    );
    return { deduped: false, logged: true, ...res };
  }

  return { deduped: false, logged: false, ...res };
}

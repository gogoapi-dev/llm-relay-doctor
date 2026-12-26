/**
 * Security & privacy primitives:
 * - Zero disk persistence, zero telemetry
 * - Strict URL scheme validation
 * - Comprehensive secret redaction (raw key, URL-encoded key, auth headers, query params, token prefixes)
 */

export function maskApiKey(apiKey) {
  const k = String(apiKey || '').trim();
  if (!k) return '(empty)';
  if (k.length <= 8) return '***';
  return `${k.slice(0, 4)}***${k.slice(-4)}`;
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Scrub any occurrences of the user's API key (raw or URL-encoded), auth headers,
 * query params, and common provider key patterns from strings before display or JSON export.
 */
export function redactSecrets(input, apiKey = '') {
  if (input == null) return '';
  let text = typeof input === 'string' ? input : String(input);

  const rawKey = String(apiKey || '').trim();
  if (rawKey.length >= 4) {
    const masked = maskApiKey(rawKey);
    const variants = new Set([rawKey]);
    try {
      const encoded = encodeURIComponent(rawKey);
      if (encoded && encoded !== rawKey) variants.add(encoded);
    } catch {
      // ignore
    }
    try {
      const uriEncoded = encodeURI(rawKey);
      if (uriEncoded && uriEncoded !== rawKey) variants.add(uriEncoded);
    } catch {
      // ignore
    }
    for (const variant of variants) {
      text = text.replace(new RegExp(escapeRegExp(variant), 'g'), masked);
    }
  }

  // Redact common auth headers regardless of casing or JSON quoting
  text = text.replace(
    /((?:authorization|proxy-authorization)["']?\s*[:=]\s*["']?(?:bearer|basic|token)\s+)([^\s"',;&}\]]+)/gi,
    '$1[REDACTED]',
  );
  text = text.replace(
    /((?:x-api-key|x-goog-api-key|api-key|anthropic-api-key|openai-api-key)["']?\s*[:=]\s*["']?)([^\s"',;&}\]]+)/gi,
    '$1[REDACTED]',
  );

  // Redact query-string keys (including URL-encoded values)
  text = text.replace(
    /([?&](?:key|api_key|apikey|token|access_token)=)([^&#\s"'}\]]+)/gi,
    '$1[REDACTED]',
  );

  // Redact common provider API key formats if leaked in upstream errors
  text = text.replace(/\b(sk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{12,})\b/g, (m) => maskApiKey(m));
  text = text.replace(/\b(AIza[0-9A-Za-z_-]{20,})\b/g, (m) => maskApiKey(m));
  text = text.replace(/\b((?:gsk_|xai-|hf_)[A-Za-z0-9_-]{12,})\b/g, (m) => maskApiKey(m));

  return text;
}

/**
 * Recursively sanitize an arbitrary JSON-serializable object before output.
 */
export function redactDeep(value, apiKey = '') {
  if (typeof value === 'string') return redactSecrets(value, apiKey);
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, apiKey));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (/^(authorization|proxy-authorization|x-api-key|x-goog-api-key|api[-_]?key|secret|token)$/i.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactDeep(v, apiKey);
      }
    }
    return out;
  }
  return value;
}

/**
 * Validate and normalize user-supplied base URL.
 * Rejects non-HTTP(S) schemes and embedded credentials in URL.
 */
export function validateBaseUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    throw new Error('Missing --base-url (or RELAY_BASE_URL).');
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid base URL: ${redactSecrets(trimmed)}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported URL protocol "${parsed.protocol}". Only http:// and https:// are allowed.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Base URL must not embed credentials (user:pass@host).');
  }
  // Strip trailing slashes and any accidental query/hash
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${cleanPath}`;
}

/**
 * Validate strict Base64 format (used for Anthropic thinking.signature check).
 */
export function isStrictBase64(str) {
  if (typeof str !== 'string') return false;
  const s = str.trim();
  if (!s || s.length % 4 !== 0) return false;
  return /^[A-Za-z0-9+/]+={0,2}$/.test(s);
}

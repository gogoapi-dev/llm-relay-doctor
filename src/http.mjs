import { performance } from 'node:perf_hooks';
import { redactSecrets } from './security.mjs';

const DEFAULT_TIMEOUT_MS = 45_000;
const MAX_ERROR_SNIPPET = 280;

export class RelayHttpError extends Error {
  constructor(message, { status = 0, bodySnippet = '', redirectLocation = '' } = {}) {
    super(message);
    this.name = 'RelayHttpError';
    this.status = status;
    this.bodySnippet = bodySnippet;
    this.redirectLocation = redirectLocation;
  }
}

/**
 * Perform a non-streaming JSON POST request.
 * Security: redirect: 'manual' prevents 301/302/307/308 redirects from leaking API keys.
 */
export async function postJson({ url, headers, body, timeoutMs = DEFAULT_TIMEOUT_MS, apiKey = '' }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const tStart = performance.now();

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      redirect: 'manual',
      signal: controller.signal,
    });

    const elapsedMs = performance.now() - tStart;

    if (res.status >= 300 && res.status < 400) {
      const loc = redactSecrets(res.headers.get('location') || '(unknown)', apiKey);
      throw new RelayHttpError(
        `Redirect (${res.status}) blocked to prevent API key leakage (Location: ${loc})`,
        { status: res.status, redirectLocation: loc },
      );
    }

    const rawText = await res.text();
    if (!res.ok) {
      const snippet = redactSecrets(rawText.slice(0, MAX_ERROR_SNIPPET).replace(/\s+/g, ' ').trim(), apiKey);
      throw new RelayHttpError(`HTTP ${res.status}: ${snippet || res.statusText}`, {
        status: res.status,
        bodySnippet: snippet,
      });
    }

    let data;
    try {
      data = JSON.parse(rawText);
    } catch {
      const snippet = redactSecrets(rawText.slice(0, MAX_ERROR_SNIPPET).replace(/\s+/g, ' ').trim(), apiKey);
      throw new RelayHttpError(`Invalid JSON response: ${snippet}`, {
        status: res.status,
        bodySnippet: snippet,
      });
    }

    return {
      status: res.status,
      headers: res.headers,
      data,
      elapsedMs,
    };
  } catch (err) {
    if (err instanceof RelayHttpError) throw err;
    if (err?.name === 'AbortError') {
      throw new RelayHttpError(`Request timed out after ${timeoutMs}ms`, { status: 0 });
    }
    throw new RelayHttpError(redactSecrets(err?.message || 'Network request failed', apiKey), { status: 0 });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Robust streaming SSE parser built on TextDecoder({ stream: true }) + line buffer.
 * Handles:
 * - Split multi-byte UTF-8 sequences across chunk boundaries
 * - Split `data:` / `event:` lines across chunk boundaries
 * - Both `\r\n` and `\n` delimiters
 * - Multiple `data:` lines within one SSE event block
 * - Flushing any trailing buffered event on EOF
 */
export async function* parseSseByteStream(readableStream) {
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let currentEvent = '';
  let dataLines = [];

  const flushEvent = () => {
    if (dataLines.length === 0 && !currentEvent) return null;
    const data = dataLines.join('\n');
    const evt = {
      event: currentEvent || 'message',
      data,
      receivedAt: performance.now(),
    };
    currentEvent = '';
    dataLines = [];
    return evt;
  };

  const processLine = (rawLine) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') {
      return flushEvent();
    }
    if (line.startsWith(':')) {
      return null; // SSE comment / keepalive ping
    }
    const colonIdx = line.indexOf(':');
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    let value = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
    if (value.startsWith(' ')) value = value.slice(1);

    if (field === 'event') {
      currentEvent = value;
    } else if (field === 'data') {
      dataLines.push(value);
    }
    return null;
  };

  for await (const chunk of readableStream) {
    const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    buffer += decoder.decode(bytes, { stream: true });

    let nlIdx = buffer.indexOf('\n');
    while (nlIdx !== -1) {
      const line = buffer.slice(0, nlIdx);
      buffer = buffer.slice(nlIdx + 1);
      const evt = processLine(line);
      if (evt) yield evt;
      nlIdx = buffer.indexOf('\n');
    }
  }

  // Flush final UTF-8 bytes and any trailing line without newline
  buffer += decoder.decode();
  if (buffer.length > 0) {
    const remainingLines = buffer.split('\n');
    for (const line of remainingLines) {
      const evt = processLine(line);
      if (evt) yield evt;
    }
  }
  const tail = flushEvent();
  if (tail) yield tail;
}

/**
 * Perform a streaming SSE POST request with redirect blocking and per-event callbacks.
 * Supports non-SSE JSON fallback if an upstream ignores stream:true and returns JSON directly.
 */
export async function postSse({ url, headers, body, timeoutMs = 90_000, apiKey = '', onEvent }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const tStart = performance.now();

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      redirect: 'manual',
      signal: controller.signal,
    });

    if (res.status >= 300 && res.status < 400) {
      const loc = redactSecrets(res.headers.get('location') || '(unknown)', apiKey);
      throw new RelayHttpError(
        `Redirect (${res.status}) blocked to prevent API key leakage (Location: ${loc})`,
        { status: res.status, redirectLocation: loc },
      );
    }

    if (!res.ok) {
      const rawErr = await res.text();
      const snippet = redactSecrets(rawErr.slice(0, MAX_ERROR_SNIPPET).replace(/\s+/g, ' ').trim(), apiKey);
      throw new RelayHttpError(`HTTP ${res.status}: ${snippet || res.statusText}`, {
        status: res.status,
        bodySnippet: snippet,
      });
    }

    const contentType = String(res.headers.get('content-type') || '').toLowerCase();
    // Some broken relays ignore stream:true and return a single application/json body
    if (contentType.includes('application/json') && !contentType.includes('text/event-stream')) {
      const rawText = await res.text();
      const receivedAt = performance.now();
      let parsed = null;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        // leave null
      }
      return {
        status: res.status,
        headers: res.headers,
        isSse: false,
        nonStreamJson: parsed,
        tStart,
        tDone: receivedAt,
        elapsedMs: receivedAt - tStart,
        eventCount: 0,
      };
    }

    if (!res.body) {
      throw new RelayHttpError('Response body stream is empty', { status: res.status });
    }

    let eventCount = 0;
    for await (const evt of parseSseByteStream(res.body)) {
      eventCount += 1;
      if (onEvent) {
        onEvent(evt, tStart);
      }
    }

    const tDone = performance.now();
    return {
      status: res.status,
      headers: res.headers,
      isSse: true,
      nonStreamJson: null,
      tStart,
      tDone,
      elapsedMs: tDone - tStart,
      eventCount,
    };
  } catch (err) {
    if (err instanceof RelayHttpError) throw err;
    if (err?.name === 'AbortError') {
      throw new RelayHttpError(`Stream timed out after ${timeoutMs}ms`, { status: 0 });
    }
    throw new RelayHttpError(redactSecrets(err?.message || 'Streaming request failed', apiKey), { status: 0 });
  } finally {
    clearTimeout(timer);
  }
}

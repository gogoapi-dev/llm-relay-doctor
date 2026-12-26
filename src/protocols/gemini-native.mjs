import { postJson, postSse } from '../http.mjs';

export function resolveGeminiUrls(baseUrl, model) {
  const clean = baseUrl.replace(/\/+$/, '');
  const safeModel = encodeURIComponent(String(model || '').replace(/^models\//, ''));
  let root = clean;
  if (root.includes('/v1beta/models/')) {
    root = root.slice(0, root.indexOf('/v1beta/models/'));
  } else if (root.endsWith('/v1beta')) {
    root = root.slice(0, -'/v1beta'.length);
  }
  return {
    generateUrl: `${root}/v1beta/models/${safeModel}:generateContent`,
    streamUrl: `${root}/v1beta/models/${safeModel}:streamGenerateContent?alt=sse`,
  };
}

/**
 * Security: Gemini API key is strictly sent in x-goog-api-key header, NEVER in URL query string.
 */
function buildHeaders(apiKey, sessionId) {
  const h = {
    'Content-Type': 'application/json',
    'x-goog-api-key': apiKey,
  };
  if (sessionId) h['X-Session-ID'] = sessionId;
  return h;
}

export function extractGeminiUsage(u) {
  if (!u || typeof u !== 'object') {
    return {
      hasUsage: false,
      promptTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      reasoningTokens: null,
      cacheFieldReported: false,
    };
  }
  const promptTokens = typeof u.promptTokenCount === 'number' ? u.promptTokenCount : null;
  const outputTokens = typeof u.candidatesTokenCount === 'number' ? u.candidatesTokenCount : null;
  const hasCached = typeof u.cachedContentTokenCount === 'number';
  const reasoningTokens = typeof u.thoughtsTokenCount === 'number' ? u.thoughtsTokenCount : null;

  return {
    hasUsage: promptTokens !== null || outputTokens !== null,
    promptTokens,
    outputTokens,
    cacheReadTokens: hasCached ? u.cachedContentTokenCount : null,
    cacheWriteTokens: null,
    reasoningTokens,
    cacheFieldReported: hasCached,
  };
}

function toGeminiSchema(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  const out = {};
  if (schema.type) out.type = String(schema.type).toUpperCase();
  if (schema.description) out.description = schema.description;
  if (Array.isArray(schema.enum)) out.enum = schema.enum;
  if (Array.isArray(schema.required)) out.required = schema.required;
  if (schema.properties && typeof schema.properties === 'object') {
    out.properties = {};
    for (const [k, v] of Object.entries(schema.properties)) {
      out.properties[k] = toGeminiSchema(v);
    }
  }
  if (schema.items) out.items = toGeminiSchema(schema.items);
  return out;
}

function extractGeminiParts(data) {
  const parts = data?.candidates?.[0]?.content?.parts;
  return Array.isArray(parts) ? parts : [];
}

export function createGeminiNativeAdapter(config) {
  const { generateUrl, streamUrl } = resolveGeminiUrls(config.baseUrl, config.model);
  const { apiKey, timeoutMs } = config;

  return {
    protocol: 'gemini',
    endpoint: generateUrl,

    async sendMinimal({ prompt, maxTokens = 16, sessionId }) {
      const res = await postJson({
        url: generateUrl,
        headers: buildHeaders(apiKey, sessionId),
        body: {
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: { maxOutputTokens: maxTokens },
        },
        timeoutMs,
        apiKey,
      });
      const text = extractGeminiParts(res.data)
        .filter((p) => !p?.thought && typeof p?.text === 'string')
        .map((p) => p.text)
        .join('');
      return {
        text,
        usage: extractGeminiUsage(res.data?.usageMetadata),
        elapsedMs: res.elapsedMs,
        echoedInstructions: null,
        raw: res.data,
      };
    },

    async sendCacheTurn({ prefix, userPrompt, maxTokens = 24, sessionId }) {
      let tFirstDelta = null;
      let tFirstVisible = null;
      let text = '';
      let usageObj = null;

      const streamRes = await postSse({
        url: streamUrl,
        headers: buildHeaders(apiKey, sessionId),
        body: {
          systemInstruction: { parts: [{ text: prefix }] },
          contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
          generationConfig: { maxOutputTokens: maxTokens },
        },
        timeoutMs,
        apiKey,
        onEvent(evt, tStart) {
          if (!evt.data || evt.data === '[DONE]') return;
          let payload;
          try {
            payload = JSON.parse(evt.data);
          } catch {
            return;
          }
          if (payload.usageMetadata && typeof payload.usageMetadata === 'object') {
            usageObj = payload.usageMetadata;
          }
          const relMs = evt.receivedAt - tStart;
          for (const p of extractGeminiParts(payload)) {
            if (typeof p?.text === 'string' && p.text.length > 0) {
              if (tFirstDelta === null) tFirstDelta = relMs;
              if (!p.thought) {
                if (tFirstVisible === null) tFirstVisible = relMs;
                text += p.text;
              }
            }
          }
        },
      });

      if (!streamRes.isSse && streamRes.nonStreamJson) {
        usageObj = streamRes.nonStreamJson.usageMetadata || null;
        text = extractGeminiParts(streamRes.nonStreamJson)
          .filter((p) => !p?.thought && typeof p?.text === 'string')
          .map((p) => p.text)
          .join('');
      }

      return {
        text,
        usage: extractGeminiUsage(usageObj),
        ttftMs: tFirstDelta ?? streamRes.elapsedMs,
        firstVisibleMs: tFirstVisible ?? streamRes.elapsedMs,
        elapsedMs: streamRes.elapsedMs,
      };
    },

    async sendProtocolProbe({ prompt, maxTokens = 256, sessionId }) {
      let sawCandidates = false;
      let sawThoughtPart = false;
      let usageObj = null;
      let text = '';

      const streamRes = await postSse({
        url: streamUrl,
        headers: buildHeaders(apiKey, sessionId),
        body: {
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: { maxOutputTokens: maxTokens },
        },
        timeoutMs,
        apiKey,
        onEvent(evt) {
          if (!evt.data || evt.data === '[DONE]') return;
          let payload;
          try {
            payload = JSON.parse(evt.data);
          } catch {
            return;
          }
          if (payload.usageMetadata) usageObj = payload.usageMetadata;
          if (Array.isArray(payload.candidates)) {
            sawCandidates = true;
            for (const p of extractGeminiParts(payload)) {
              if (p?.thought) sawThoughtPart = true;
              else if (typeof p?.text === 'string') text += p.text;
            }
          }
        },
      });

      return {
        isSse: streamRes.isSse,
        sawCandidates,
        sawThoughtPart,
        text,
        usage: extractGeminiUsage(usageObj),
      };
    },

    async sendToolCall({ prompt, toolName, toolSchema, sessionId }) {
      const res = await postJson({
        url: generateUrl,
        headers: buildHeaders(apiKey, sessionId),
        body: {
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          tools: [
            {
              functionDeclarations: [
                {
                  name: toolName,
                  description: 'Inspect target deployment configuration.',
                  parameters: toGeminiSchema(toolSchema),
                },
              ],
            },
          ],
          generationConfig: { maxOutputTokens: 512 },
        },
        timeoutMs,
        apiKey,
      });

      const parts = extractGeminiParts(res.data);
      const calls = parts.filter((p) => p?.functionCall);
      const text = parts.filter((p) => typeof p?.text === 'string').map((p) => p.text).join('');
      return {
        nativeCalls: calls.map((p) => ({
          id: '',
          name: p.functionCall.name || '',
          args: p.functionCall.args ?? null,
          rawArgs: null,
        })),
        text,
        usage: extractGeminiUsage(res.data?.usageMetadata),
      };
    },

    async sendStreamSpeed({ prompt, maxTokens = 512, sessionId }) {
      const visibleChunks = [];
      const allDeltaChunks = [];
      let tFirstDelta = null;
      let tFirstVisible = null;
      let visibleText = '';
      let thinkingChars = 0;
      let usageObj = null;

      const streamRes = await postSse({
        url: streamUrl,
        headers: buildHeaders(apiKey, sessionId),
        body: {
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: { maxOutputTokens: maxTokens },
        },
        timeoutMs: Math.max(timeoutMs, 90_000),
        apiKey,
        onEvent(evt, tStart) {
          if (!evt.data || evt.data === '[DONE]') return;
          let payload;
          try {
            payload = JSON.parse(evt.data);
          } catch {
            return;
          }
          if (payload.usageMetadata) usageObj = payload.usageMetadata;
          const relMs = evt.receivedAt - tStart;
          for (const p of extractGeminiParts(payload)) {
            if (typeof p?.text === 'string' && p.text.length > 0) {
              if (tFirstDelta === null) tFirstDelta = relMs;
              if (p.thought) {
                thinkingChars += p.text.length;
                allDeltaChunks.push({ tMs: relMs, chars: p.text.length });
              } else {
                if (tFirstVisible === null) tFirstVisible = relMs;
                visibleText += p.text;
                visibleChunks.push({ tMs: relMs, chars: p.text.length });
                allDeltaChunks.push({ tMs: relMs, chars: p.text.length });
              }
            }
          }
        },
      });

      if (!streamRes.isSse && streamRes.nonStreamJson) {
        usageObj = streamRes.nonStreamJson.usageMetadata || null;
        visibleText = extractGeminiParts(streamRes.nonStreamJson)
          .filter((p) => !p?.thought && typeof p?.text === 'string')
          .map((p) => p.text)
          .join('');
        if (visibleText.length > 0) {
          tFirstDelta = streamRes.elapsedMs;
          tFirstVisible = streamRes.elapsedMs;
          visibleChunks.push({ tMs: streamRes.elapsedMs, chars: visibleText.length });
        }
      }

      return {
        isSse: streamRes.isSse,
        elapsedMs: streamRes.elapsedMs,
        tFirstDeltaMs: tFirstDelta,
        tFirstVisibleMs: tFirstVisible,
        visibleText,
        thinkingChars,
        visibleChunks,
        allDeltaChunks,
        usage: extractGeminiUsage(usageObj),
      };
    },

    async sendLongContext({ haystack, question, maxTokens = 64, sessionId }) {
      const res = await postJson({
        url: generateUrl,
        headers: buildHeaders(apiKey, sessionId),
        body: {
          contents: [{ role: 'user', parts: [{ text: `${haystack}\n\n${question}` }] }],
          generationConfig: { maxOutputTokens: maxTokens },
        },
        timeoutMs: Math.max(timeoutMs, 120_000),
        apiKey,
      });
      const text = extractGeminiParts(res.data)
        .filter((p) => !p?.thought && typeof p?.text === 'string')
        .map((p) => p.text)
        .join('');
      return {
        text,
        usage: extractGeminiUsage(res.data?.usageMetadata),
        elapsedMs: res.elapsedMs,
      };
    },
  };
}

import { postJson, postSse, RelayHttpError } from '../http.mjs';

export function resolveOpenAIChatUrl(baseUrl) {
  const clean = baseUrl.replace(/\/+$/, '');
  if (clean.endsWith('/chat/completions')) return clean;
  if (clean.endsWith('/v1')) return `${clean}/chat/completions`;
  return `${clean}/v1/chat/completions`;
}

function buildHeaders(apiKey, sessionId) {
  const h = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey}`,
  };
  if (sessionId) h['X-Session-ID'] = sessionId;
  return h;
}

export function extractOpenAIChatUsage(u) {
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
  const promptTokens =
    typeof u.prompt_tokens === 'number'
      ? u.prompt_tokens
      : typeof u.input_tokens === 'number'
        ? u.input_tokens
        : null;
  const outputTokens =
    typeof u.completion_tokens === 'number'
      ? u.completion_tokens
      : typeof u.output_tokens === 'number'
        ? u.output_tokens
        : null;

  let cacheReadTokens = null;
  let cacheFieldReported = false;
  if (typeof u.prompt_tokens_details?.cached_tokens === 'number') {
    cacheReadTokens = u.prompt_tokens_details.cached_tokens;
    cacheFieldReported = true;
  } else if (typeof u.prompt_cache_hit_tokens === 'number') {
    cacheReadTokens = u.prompt_cache_hit_tokens;
    cacheFieldReported = true;
  } else if (typeof u.cache_read_input_tokens === 'number') {
    cacheReadTokens = u.cache_read_input_tokens;
    cacheFieldReported = true;
  }

  const cacheWriteTokens =
    typeof u.cache_creation_input_tokens === 'number' ? u.cache_creation_input_tokens : null;

  const reasoningTokens =
    typeof u.completion_tokens_details?.reasoning_tokens === 'number'
      ? u.completion_tokens_details.reasoning_tokens
      : null;

  return {
    hasUsage: promptTokens !== null || outputTokens !== null,
    promptTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    cacheFieldReported,
  };
}

async function postOpenAIChatJsonWithMaxTokensFallback({ url, headers, body, timeoutMs, apiKey }) {
  try {
    return await postJson({ url, headers, body, timeoutMs, apiKey });
  } catch (err) {
    if (
      err instanceof RelayHttpError &&
      err.status === 400 &&
      'max_tokens' in body &&
      /max_completion_tokens|max_tokens/i.test(err.bodySnippet || err.message)
    ) {
      const nextBody = { ...body, max_completion_tokens: body.max_tokens };
      delete nextBody.max_tokens;
      return await postJson({ url, headers, body: nextBody, timeoutMs, apiKey });
    }
    throw err;
  }
}

/**
 * Stream helper that sends stream_options: { include_usage: true } first and
 * automatically retries without stream_options (or swaps max_tokens -> max_completion_tokens)
 * if upstream returns HTTP 400.
 */
async function postOpenAIChatStreamWithFallback({ url, headers, body, timeoutMs, apiKey, onEvent }) {
  const attempt = async (b) =>
    postSse({
      url,
      headers,
      body: b,
      timeoutMs,
      apiKey,
      onEvent,
    });

  try {
    return await attempt({ ...body, stream: true, stream_options: { include_usage: true } });
  } catch (err) {
    if (!(err instanceof RelayHttpError && err.status === 400)) throw err;
    const swapMax = 'max_tokens' in body && /max_completion_tokens/i.test(err.bodySnippet || err.message);
    const nextBase = { ...body };
    if (swapMax) {
      nextBase.max_completion_tokens = nextBase.max_tokens;
      delete nextBase.max_tokens;
    }
    try {
      return await attempt({ ...nextBase, stream: true });
    } catch (err2) {
      if (
        err2 instanceof RelayHttpError &&
        err2.status === 400 &&
        !swapMax &&
        'max_tokens' in nextBase &&
        /max_completion_tokens|max_tokens/i.test(err2.bodySnippet || err2.message)
      ) {
        const finalBody = { ...nextBase, max_completion_tokens: nextBase.max_tokens };
        delete finalBody.max_tokens;
        return await attempt({ ...finalBody, stream: true });
      }
      throw err2;
    }
  }
}

export function createOpenAIChatAdapter(config) {
  const url = resolveOpenAIChatUrl(config.baseUrl);
  const { apiKey, model, timeoutMs } = config;

  return {
    protocol: 'openai',
    endpoint: url,

    async sendMinimal({ prompt, maxTokens = 16, sessionId }) {
      const res = await postOpenAIChatJsonWithMaxTokensFallback({
        url,
        headers: buildHeaders(apiKey, sessionId),
        body: {
          model,
          max_tokens: maxTokens,
          messages: [{ role: 'user', content: prompt }],
        },
        timeoutMs,
        apiKey,
      });
      const text = res.data?.choices?.[0]?.message?.content || '';
      return {
        text: typeof text === 'string' ? text : '',
        usage: extractOpenAIChatUsage(res.data?.usage),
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

      const streamRes = await postOpenAIChatStreamWithFallback({
        url,
        headers: buildHeaders(apiKey, sessionId),
        body: {
          model,
          max_tokens: maxTokens,
          messages: [
            { role: 'system', content: prefix },
            { role: 'user', content: userPrompt },
          ],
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
          if (payload.usage && typeof payload.usage === 'object') {
            usageObj = payload.usage;
          }
          const delta = payload.choices?.[0]?.delta;
          if (!delta || typeof delta !== 'object') return;
          const relMs = evt.receivedAt - tStart;
          const reasoning = delta.reasoning_content ?? delta.reasoning ?? '';
          if (typeof reasoning === 'string' && reasoning.length > 0) {
            if (tFirstDelta === null) tFirstDelta = relMs;
          }
          if (typeof delta.content === 'string' && delta.content.length > 0) {
            if (tFirstDelta === null) tFirstDelta = relMs;
            if (tFirstVisible === null) tFirstVisible = relMs;
            text += delta.content;
          }
        },
      });

      if (!streamRes.isSse && streamRes.nonStreamJson) {
        usageObj = streamRes.nonStreamJson.usage || null;
        const c = streamRes.nonStreamJson.choices?.[0]?.message?.content;
        if (typeof c === 'string') text = c;
      }

      return {
        text,
        usage: extractOpenAIChatUsage(usageObj),
        ttftMs: tFirstDelta ?? streamRes.elapsedMs,
        firstVisibleMs: tFirstVisible ?? streamRes.elapsedMs,
        elapsedMs: streamRes.elapsedMs,
      };
    },

    async sendProtocolProbe({ prompt, maxTokens = 256, sessionId }) {
      let sawChoicesDelta = false;
      let sawReasoningField = false;
      let usageObj = null;
      let text = '';

      const streamRes = await postOpenAIChatStreamWithFallback({
        url,
        headers: buildHeaders(apiKey, sessionId),
        body: {
          model,
          max_tokens: maxTokens,
          messages: [{ role: 'user', content: prompt }],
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
          if (payload.usage && typeof payload.usage === 'object') usageObj = payload.usage;
          const delta = payload.choices?.[0]?.delta;
          if (delta && typeof delta === 'object') {
            sawChoicesDelta = true;
            if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
              sawReasoningField = true;
            }
            if (typeof delta.reasoning === 'string' && delta.reasoning.length > 0) {
              sawReasoningField = true;
            }
            if (typeof delta.content === 'string') text += delta.content;
          }
        },
      });

      if (!streamRes.isSse && streamRes.nonStreamJson) {
        usageObj = streamRes.nonStreamJson.usage || null;
        const msg = streamRes.nonStreamJson.choices?.[0]?.message;
        if (msg?.reasoning_content || msg?.reasoning) sawReasoningField = true;
        if (typeof msg?.content === 'string') text = msg.content;
      }

      return {
        isSse: streamRes.isSse,
        sawChoicesDelta,
        sawReasoningField,
        text,
        usage: extractOpenAIChatUsage(usageObj),
      };
    },

    async sendToolCall({ prompt, toolName, toolSchema, sessionId }) {
      const res = await postOpenAIChatJsonWithMaxTokensFallback({
        url,
        headers: buildHeaders(apiKey, sessionId),
        body: {
          model,
          max_tokens: 512,
          tools: [
            {
              type: 'function',
              function: {
                name: toolName,
                description: 'Inspect target deployment configuration.',
                parameters: toolSchema,
              },
            },
          ],
          tool_choice: 'auto',
          messages: [{ role: 'user', content: prompt }],
        },
        timeoutMs,
        apiKey,
      });

      const msg = res.data?.choices?.[0]?.message || {};
      const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      return {
        nativeCalls: calls.map((c) => {
          const rawArgs = c?.function?.arguments ?? '';
          let args = null;
          if (typeof rawArgs === 'string') {
            try {
              args = JSON.parse(rawArgs);
            } catch {
              args = null;
            }
          } else if (rawArgs && typeof rawArgs === 'object') {
            args = rawArgs;
          }
          return {
            id: c?.id || '',
            name: c?.function?.name || '',
            args,
            rawArgs: typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs),
          };
        }),
        text: typeof msg.content === 'string' ? msg.content : '',
        usage: extractOpenAIChatUsage(res.data?.usage),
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

      const streamRes = await postOpenAIChatStreamWithFallback({
        url,
        headers: buildHeaders(apiKey, sessionId),
        body: {
          model,
          max_tokens: maxTokens,
          messages: [{ role: 'user', content: prompt }],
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
          if (payload.usage && typeof payload.usage === 'object') {
            usageObj = payload.usage;
          }
          const delta = payload.choices?.[0]?.delta;
          if (!delta || typeof delta !== 'object') return;
          const relMs = evt.receivedAt - tStart;
          const reasoning = delta.reasoning_content ?? delta.reasoning ?? '';
          if (typeof reasoning === 'string' && reasoning.length > 0) {
            if (tFirstDelta === null) tFirstDelta = relMs;
            thinkingChars += reasoning.length;
            allDeltaChunks.push({ tMs: relMs, chars: reasoning.length });
          }
          if (typeof delta.content === 'string' && delta.content.length > 0) {
            if (tFirstDelta === null) tFirstDelta = relMs;
            if (tFirstVisible === null) tFirstVisible = relMs;
            visibleText += delta.content;
            visibleChunks.push({ tMs: relMs, chars: delta.content.length });
            allDeltaChunks.push({ tMs: relMs, chars: delta.content.length });
          }
        },
      });

      if (!streamRes.isSse && streamRes.nonStreamJson) {
        usageObj = streamRes.nonStreamJson.usage || null;
        const c = streamRes.nonStreamJson.choices?.[0]?.message?.content;
        if (typeof c === 'string') visibleText = c;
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
        usage: extractOpenAIChatUsage(usageObj),
      };
    },

    async sendLongContext({ haystack, question, maxTokens = 64, sessionId }) {
      const res = await postOpenAIChatJsonWithMaxTokensFallback({
        url,
        headers: buildHeaders(apiKey, sessionId),
        body: {
          model,
          max_tokens: maxTokens,
          messages: [{ role: 'user', content: `${haystack}\n\n${question}` }],
        },
        timeoutMs: Math.max(timeoutMs, 120_000),
        apiKey,
      });
      const text = res.data?.choices?.[0]?.message?.content || '';
      return {
        text: typeof text === 'string' ? text : '',
        usage: extractOpenAIChatUsage(res.data?.usage),
        elapsedMs: res.elapsedMs,
      };
    },
  };
}

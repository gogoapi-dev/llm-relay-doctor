import { postJson, postSse } from '../http.mjs';

export function resolveOpenAIResponsesUrl(baseUrl) {
  const clean = baseUrl.replace(/\/+$/, '');
  if (clean.endsWith('/responses')) return clean;
  if (clean.endsWith('/v1')) return `${clean}/responses`;
  return `${clean}/v1/responses`;
}

function buildHeaders(apiKey, sessionId) {
  const h = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey}`,
  };
  if (sessionId) {
    h['session_id'] = sessionId;
    h['X-Session-ID'] = sessionId;
  }
  return h;
}

export function extractResponsesUsage(u) {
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
    typeof u.input_tokens === 'number'
      ? u.input_tokens
      : typeof u.prompt_tokens === 'number'
        ? u.prompt_tokens
        : null;
  const outputTokens =
    typeof u.output_tokens === 'number'
      ? u.output_tokens
      : typeof u.completion_tokens === 'number'
        ? u.completion_tokens
        : null;

  let cacheReadTokens = null;
  let cacheFieldReported = false;
  if (typeof u.input_tokens_details?.cached_tokens === 'number') {
    cacheReadTokens = u.input_tokens_details.cached_tokens;
    cacheFieldReported = true;
  } else if (typeof u.prompt_tokens_details?.cached_tokens === 'number') {
    cacheReadTokens = u.prompt_tokens_details.cached_tokens;
    cacheFieldReported = true;
  }

  const reasoningTokens =
    typeof u.output_tokens_details?.reasoning_tokens === 'number'
      ? u.output_tokens_details.reasoning_tokens
      : null;

  return {
    hasUsage: promptTokens !== null || outputTokens !== null,
    promptTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens: null,
    reasoningTokens,
    cacheFieldReported,
  };
}

function extractOutputText(data) {
  if (!data || typeof data !== 'object') return '';
  if (typeof data.output_text === 'string') return data.output_text;
  if (Array.isArray(data.output)) {
    const parts = [];
    for (const item of data.output) {
      if (item?.type === 'message' && Array.isArray(item.content)) {
        for (const c of item.content) {
          if ((c?.type === 'output_text' || c?.type === 'text') && typeof c.text === 'string') {
            parts.push(c.text);
          }
        }
      }
    }
    return parts.join('');
  }
  return '';
}

export const MINIMAL_RESPONSES_INSTRUCTIONS = 'Reply concisely.';
export const CACHE_RESPONSES_INSTRUCTIONS = 'You are a concise engineering assistant.';

export function createOpenAIResponsesAdapter(config) {
  const url = resolveOpenAIResponsesUrl(config.baseUrl);
  const { apiKey, model, timeoutMs } = config;

  return {
    protocol: 'responses',
    endpoint: url,

    async sendMinimal({ prompt, maxTokens = 24, sessionId }) {
      const res = await postJson({
        url,
        headers: buildHeaders(apiKey, sessionId),
        body: {
          model,
          instructions: MINIMAL_RESPONSES_INSTRUCTIONS,
          input: prompt,
          max_output_tokens: maxTokens,
        },
        timeoutMs,
        apiKey,
      });
      const echoedInstructions =
        typeof res.data?.instructions === 'string' && res.data.instructions.trim().length > 0
          ? res.data.instructions.trim()
          : null;
      return {
        text: extractOutputText(res.data),
        usage: extractResponsesUsage(res.data?.usage),
        elapsedMs: res.elapsedMs,
        sentInstructions: MINIMAL_RESPONSES_INSTRUCTIONS,
        echoedInstructions,
        raw: res.data,
      };
    },

    async sendCacheTurn({ prefix, userPrompt, maxTokens = 32, sessionId, cacheKey }) {
      let tFirstDelta = null;
      let tFirstVisible = null;
      let text = '';
      let usageObj = null;
      const stickyId = cacheKey || sessionId;

      const streamRes = await postSse({
        url,
        headers: buildHeaders(apiKey, stickyId),
        body: {
          model,
          instructions: CACHE_RESPONSES_INSTRUCTIONS,
          input: [{ role: 'user', content: `${prefix}\n\n${userPrompt}` }],
          prompt_cache_key: stickyId,
          max_output_tokens: maxTokens,
          stream: true,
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
          const type = payload.type || evt.event || '';
          const relMs = evt.receivedAt - tStart;
          if (type === 'response.output_text.delta' && typeof payload.delta === 'string' && payload.delta.length > 0) {
            if (tFirstDelta === null) tFirstDelta = relMs;
            if (tFirstVisible === null) tFirstVisible = relMs;
            text += payload.delta;
          } else if (
            (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') &&
            typeof payload.delta === 'string' &&
            payload.delta.length > 0
          ) {
            if (tFirstDelta === null) tFirstDelta = relMs;
          } else if (type === 'response.completed' && payload.response?.usage) {
            usageObj = payload.response.usage;
          } else if (payload.usage && typeof payload.usage === 'object') {
            usageObj = payload.usage;
          }
        },
      });

      if (!streamRes.isSse && streamRes.nonStreamJson) {
        usageObj = streamRes.nonStreamJson.usage || null;
        text = extractOutputText(streamRes.nonStreamJson);
      }

      return {
        text,
        usage: extractResponsesUsage(usageObj),
        ttftMs: tFirstDelta ?? streamRes.elapsedMs,
        firstVisibleMs: tFirstVisible ?? streamRes.elapsedMs,
        elapsedMs: streamRes.elapsedMs,
      };
    },

    async sendResponsesProtocolProbe({ prompt, maxTokens = 256, sessionId }) {
      const eventTypes = new Set();
      let sawChatCompletionsWrapper = false;
      let usageObj = null;
      let text = '';

      const streamRes = await postSse({
        url,
        headers: buildHeaders(apiKey, sessionId),
        body: {
          model,
          input: prompt,
          max_output_tokens: maxTokens,
          stream: true,
        },
        timeoutMs: Math.max(timeoutMs, 60_000),
        apiKey,
        onEvent(evt) {
          if (evt.event && evt.event !== 'message') eventTypes.add(evt.event);
          if (!evt.data || evt.data === '[DONE]') return;
          let payload;
          try {
            payload = JSON.parse(evt.data);
          } catch {
            return;
          }
          if (payload.type) eventTypes.add(payload.type);
          if (Array.isArray(payload.choices)) sawChatCompletionsWrapper = true;
          if (payload.type === 'response.output_text.delta' && typeof payload.delta === 'string') {
            text += payload.delta;
          } else if (payload.type === 'response.completed' && payload.response?.usage) {
            usageObj = payload.response.usage;
          } else if (payload.usage && typeof payload.usage === 'object') {
            usageObj = payload.usage;
          }
        },
      });

      if (!streamRes.isSse && streamRes.nonStreamJson) {
        usageObj = streamRes.nonStreamJson.usage || null;
        if (Array.isArray(streamRes.nonStreamJson.choices)) sawChatCompletionsWrapper = true;
        text = extractOutputText(streamRes.nonStreamJson);
      }

      return {
        isSse: streamRes.isSse,
        eventTypes: [...eventTypes],
        sawOutputTextDelta: eventTypes.has('response.output_text.delta'),
        sawCompleted: eventTypes.has('response.completed'),
        sawChatCompletionsWrapper,
        text,
        usage: extractResponsesUsage(usageObj),
      };
    },

    async sendToolCall({ prompt, toolName, toolSchema, sessionId }) {
      const res = await postJson({
        url,
        headers: buildHeaders(apiKey, sessionId),
        body: {
          model,
          input: prompt,
          max_output_tokens: 512,
          tools: [
            {
              type: 'function',
              name: toolName,
              description: 'Inspect target deployment configuration.',
              parameters: toolSchema,
            },
          ],
          tool_choice: 'auto',
        },
        timeoutMs,
        apiKey,
      });

      const output = Array.isArray(res.data?.output) ? res.data.output : [];
      const calls = output.filter((item) => item?.type === 'function_call');
      return {
        nativeCalls: calls.map((c) => {
          const rawArgs = c?.arguments ?? '';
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
            id: c?.call_id || c?.id || '',
            name: c?.name || '',
            args,
            rawArgs: typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs),
          };
        }),
        text: extractOutputText(res.data),
        usage: extractResponsesUsage(res.data?.usage),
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
        url,
        headers: buildHeaders(apiKey, sessionId),
        body: {
          model,
          input: prompt,
          max_output_tokens: maxTokens,
          stream: true,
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
          const type = payload.type || evt.event || '';
          const relMs = evt.receivedAt - tStart;
          if (type === 'response.output_text.delta' && typeof payload.delta === 'string' && payload.delta.length > 0) {
            if (tFirstDelta === null) tFirstDelta = relMs;
            if (tFirstVisible === null) tFirstVisible = relMs;
            visibleText += payload.delta;
            visibleChunks.push({ tMs: relMs, chars: payload.delta.length });
            allDeltaChunks.push({ tMs: relMs, chars: payload.delta.length });
          } else if (
            (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') &&
            typeof payload.delta === 'string' &&
            payload.delta.length > 0
          ) {
            if (tFirstDelta === null) tFirstDelta = relMs;
            thinkingChars += payload.delta.length;
            allDeltaChunks.push({ tMs: relMs, chars: payload.delta.length });
          } else if (type === 'response.completed' && payload.response?.usage) {
            usageObj = payload.response.usage;
          } else if (payload.usage && typeof payload.usage === 'object') {
            usageObj = payload.usage;
          }
        },
      });

      if (!streamRes.isSse && streamRes.nonStreamJson) {
        usageObj = streamRes.nonStreamJson.usage || null;
        visibleText = extractOutputText(streamRes.nonStreamJson);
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
        usage: extractResponsesUsage(usageObj),
      };
    },

    async sendLongContext({ haystack, question, maxTokens = 64, sessionId }) {
      const res = await postJson({
        url,
        headers: buildHeaders(apiKey, sessionId),
        body: {
          model,
          input: `${haystack}\n\n${question}`,
          max_output_tokens: maxTokens,
        },
        timeoutMs: Math.max(timeoutMs, 120_000),
        apiKey,
      });
      return {
        text: extractOutputText(res.data),
        usage: extractResponsesUsage(res.data?.usage),
        elapsedMs: res.elapsedMs,
      };
    },
  };
}

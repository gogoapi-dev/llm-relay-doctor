import { postJson, postSse } from '../http.mjs';

export function resolveAnthropicUrl(baseUrl) {
  const clean = baseUrl.replace(/\/+$/, '');
  if (clean.endsWith('/v1/messages') || clean.endsWith('/messages')) return clean;
  if (clean.endsWith('/v1')) return `${clean}/messages`;
  return `${clean}/v1/messages`;
}

function buildHeaders(apiKey, sessionId) {
  const h = {
    'Content-Type': 'application/json',
    'x-api-key': apiKey,
    'anthropic-version': '2023-06-01',
  };
  if (sessionId) h['X-Session-ID'] = sessionId;
  return h;
}

export function extractAnthropicUsage(u) {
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
  const hasInput = typeof u.input_tokens === 'number';
  const hasCreate = typeof u.cache_creation_input_tokens === 'number';
  const hasRead = typeof u.cache_read_input_tokens === 'number';
  const hasOutput = typeof u.output_tokens === 'number';
  const promptTokens =
    hasInput || hasCreate || hasRead
      ? (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0)
      : null;

  return {
    hasUsage: hasInput || hasOutput || hasCreate || hasRead,
    promptTokens,
    outputTokens: hasOutput ? u.output_tokens : null,
    cacheReadTokens: hasRead ? u.cache_read_input_tokens : null,
    cacheWriteTokens: hasCreate ? u.cache_creation_input_tokens : null,
    reasoningTokens: null,
    cacheFieldReported: hasRead,
  };
}

export function createAnthropicAdapter(config) {
  const url = resolveAnthropicUrl(config.baseUrl);
  const { apiKey, model, timeoutMs } = config;

  return {
    protocol: 'anthropic',
    endpoint: url,

    async sendMinimal({ prompt, maxTokens = 16, sessionId }) {
      const res = await postJson({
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
      const text = Array.isArray(res.data?.content)
        ? res.data.content.filter((b) => b?.type === 'text').map((b) => b.text || '').join('')
        : '';
      return {
        text,
        usage: extractAnthropicUsage(res.data?.usage),
        elapsedMs: res.elapsedMs,
        echoedInstructions: null,
        raw: res.data,
      };
    },

    async sendCacheTurn({ prefix, userPrompt, maxTokens = 24, sessionId }) {
      const tFirstDeltaRef = { value: null };
      const tFirstVisibleRef = { value: null };
      let text = '';
      const mergedUsage = {};

      const streamRes = await postSse({
        url,
        headers: buildHeaders(apiKey, sessionId),
        body: {
          model,
          max_tokens: maxTokens,
          stream: true,
          system: [
            {
              type: 'text',
              text: prefix,
              cache_control: { type: 'ephemeral' },
            },
          ],
          messages: [{ role: 'user', content: userPrompt }],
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
          if (payload.type === 'message_start' && payload.message?.usage) {
            Object.assign(mergedUsage, payload.message.usage);
          } else if (payload.type === 'message_delta' && payload.usage) {
            Object.assign(mergedUsage, payload.usage);
          } else if (payload.type === 'content_block_delta' && payload.delta) {
            const d = payload.delta;
            if (d.type === 'text_delta' && typeof d.text === 'string' && d.text.length > 0) {
              if (tFirstDeltaRef.value === null) tFirstDeltaRef.value = evt.receivedAt - tStart;
              if (tFirstVisibleRef.value === null) tFirstVisibleRef.value = evt.receivedAt - tStart;
              text += d.text;
            } else if (d.type === 'thinking_delta' && typeof d.thinking === 'string' && d.thinking.length > 0) {
              if (tFirstDeltaRef.value === null) tFirstDeltaRef.value = evt.receivedAt - tStart;
            }
          }
        },
      });

      if (!streamRes.isSse && streamRes.nonStreamJson) {
        Object.assign(mergedUsage, streamRes.nonStreamJson.usage || {});
        if (Array.isArray(streamRes.nonStreamJson.content)) {
          text = streamRes.nonStreamJson.content.filter((b) => b?.type === 'text').map((b) => b.text || '').join('');
        }
      }

      return {
        text,
        usage: extractAnthropicUsage(Object.keys(mergedUsage).length ? mergedUsage : null),
        ttftMs: tFirstDeltaRef.value ?? streamRes.elapsedMs,
        firstVisibleMs: tFirstVisibleRef.value ?? streamRes.elapsedMs,
        elapsedMs: streamRes.elapsedMs,
      };
    },

    async sendThinkingProbe({ prompt, mode = 'adaptive', budgetTokens = 1024, maxTokens = 2048, sessionId }) {
      const thinking =
        mode === 'adaptive'
          ? { type: 'adaptive' }
          : { type: 'enabled', budget_tokens: budgetTokens };

      const blocksByIndex = new Map();
      const mergedUsage = {};
      let sawThinkingDelta = false;
      let sawSignatureDelta = false;
      const sseEvents = new Set();

      const streamRes = await postSse({
        url,
        headers: buildHeaders(apiKey, sessionId),
        body: {
          model,
          max_tokens: maxTokens,
          stream: true,
          thinking,
          messages: [{ role: 'user', content: prompt }],
        },
        timeoutMs: Math.max(timeoutMs, 60_000),
        apiKey,
        onEvent(evt) {
          if (evt.event) sseEvents.add(evt.event);
          if (!evt.data || evt.data === '[DONE]') return;
          let payload;
          try {
            payload = JSON.parse(evt.data);
          } catch {
            return;
          }
          if (payload.type) sseEvents.add(payload.type);
          if (payload.type === 'message_start' && payload.message?.usage) {
            Object.assign(mergedUsage, payload.message.usage);
          } else if (payload.type === 'message_delta' && payload.usage) {
            Object.assign(mergedUsage, payload.usage);
          } else if (payload.type === 'content_block_start' && payload.content_block) {
            const idx = payload.index ?? blocksByIndex.size;
            blocksByIndex.set(idx, {
              type: payload.content_block.type,
              thinking: payload.content_block.thinking || '',
              signature: payload.content_block.signature || '',
              text: payload.content_block.text || '',
            });
          } else if (payload.type === 'content_block_delta' && payload.delta) {
            const idx = payload.index ?? 0;
            const blk = blocksByIndex.get(idx) || { type: 'unknown', thinking: '', signature: '', text: '' };
            if (payload.delta.type === 'thinking_delta' && typeof payload.delta.thinking === 'string') {
              blk.type = 'thinking';
              blk.thinking += payload.delta.thinking;
              if (payload.delta.thinking.length > 0) sawThinkingDelta = true;
            } else if (payload.delta.type === 'signature_delta' && typeof payload.delta.signature === 'string') {
              blk.signature += payload.delta.signature;
              if (payload.delta.signature.length > 0) sawSignatureDelta = true;
            } else if (payload.delta.type === 'text_delta' && typeof payload.delta.text === 'string') {
              blk.text += payload.delta.text;
            }
            blocksByIndex.set(idx, blk);
          }
        },
      });

      const blocks = [];
      if (!streamRes.isSse && Array.isArray(streamRes.nonStreamJson?.content)) {
        Object.assign(mergedUsage, streamRes.nonStreamJson.usage || {});
        for (const b of streamRes.nonStreamJson.content) {
          blocks.push({
            type: b?.type || 'unknown',
            thinking: b?.thinking || '',
            signature: b?.signature || '',
            text: b?.text || '',
          });
        }
      } else {
        for (const [, blk] of [...blocksByIndex.entries()].sort((a, b) => a[0] - b[0])) {
          blocks.push(blk);
        }
      }

      return {
        mode,
        blocks,
        sawThinkingDelta,
        sawSignatureDelta,
        sseEvents: [...sseEvents],
        usage: extractAnthropicUsage(Object.keys(mergedUsage).length ? mergedUsage : null),
      };
    },

    async sendToolCall({ prompt, toolName, toolSchema, sessionId }) {
      const res = await postJson({
        url,
        headers: buildHeaders(apiKey, sessionId),
        body: {
          model,
          max_tokens: 512,
          tools: [
            {
              name: toolName,
              description: 'Inspect target deployment configuration.',
              input_schema: toolSchema,
            },
          ],
          messages: [{ role: 'user', content: prompt }],
        },
        timeoutMs,
        apiKey,
      });

      const content = Array.isArray(res.data?.content) ? res.data.content : [];
      const toolBlocks = content.filter((b) => b?.type === 'tool_use');
      const text = content.filter((b) => b?.type === 'text').map((b) => b.text || '').join('');
      return {
        nativeCalls: toolBlocks.map((b) => ({
          id: b.id || '',
          name: b.name || '',
          args: b.input,
          rawArgs: null,
        })),
        text,
        usage: extractAnthropicUsage(res.data?.usage),
      };
    },

    async sendStreamSpeed({ prompt, maxTokens = 512, sessionId }) {
      const visibleChunks = [];
      const allDeltaChunks = [];
      const mergedUsage = {};
      let tFirstDelta = null;
      let tFirstVisible = null;
      let visibleText = '';
      let thinkingChars = 0;

      const streamRes = await postSse({
        url,
        headers: buildHeaders(apiKey, sessionId),
        body: {
          model,
          max_tokens: maxTokens,
          stream: true,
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
          if (payload.type === 'message_start' && payload.message?.usage) {
            Object.assign(mergedUsage, payload.message.usage);
          } else if (payload.type === 'message_delta' && payload.usage) {
            Object.assign(mergedUsage, payload.usage);
          } else if (payload.type === 'content_block_delta' && payload.delta) {
            const relMs = evt.receivedAt - tStart;
            const d = payload.delta;
            if (d.type === 'text_delta' && typeof d.text === 'string' && d.text.length > 0) {
              if (tFirstDelta === null) tFirstDelta = relMs;
              if (tFirstVisible === null) tFirstVisible = relMs;
              visibleText += d.text;
              visibleChunks.push({ tMs: relMs, chars: d.text.length });
              allDeltaChunks.push({ tMs: relMs, chars: d.text.length });
            } else if (d.type === 'thinking_delta' && typeof d.thinking === 'string' && d.thinking.length > 0) {
              if (tFirstDelta === null) tFirstDelta = relMs;
              thinkingChars += d.thinking.length;
              allDeltaChunks.push({ tMs: relMs, chars: d.thinking.length });
            }
          }
        },
      });

      if (!streamRes.isSse && streamRes.nonStreamJson) {
        Object.assign(mergedUsage, streamRes.nonStreamJson.usage || {});
        if (Array.isArray(streamRes.nonStreamJson.content)) {
          visibleText = streamRes.nonStreamJson.content
            .filter((b) => b?.type === 'text')
            .map((b) => b.text || '')
            .join('');
        }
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
        usage: extractAnthropicUsage(Object.keys(mergedUsage).length ? mergedUsage : null),
      };
    },

    async sendLongContext({ haystack, question, maxTokens = 64, sessionId }) {
      const res = await postJson({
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
      const text = Array.isArray(res.data?.content)
        ? res.data.content.filter((b) => b?.type === 'text').map((b) => b.text || '').join('')
        : '';
      return {
        text,
        usage: extractAnthropicUsage(res.data?.usage),
        elapsedMs: res.elapsedMs,
      };
    },
  };
}

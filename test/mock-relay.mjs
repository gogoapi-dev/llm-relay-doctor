import http from 'node:http';

const VALID_BASE64_SIG_LONG = Buffer.from('a'.repeat(90)).toString('base64'); // 120 chars valid Base64
const VALID_BASE64_SIG_SHORT = Buffer.from('b'.repeat(30)).toString('base64'); // 40 chars valid Base64

const SAMPLE_LRU_CODE = [
  '/** Generic LRU cache with O(1) operations */',
  'export class LRUCache<K, V> {',
  '  private readonly capacity: number;',
  '  private readonly map = new Map<K, V>();',
  '',
  '  constructor(capacity: number) {',
  '    if (capacity <= 0) throw new RangeError("capacity must be positive");',
  '    this.capacity = capacity;',
  '  }',
  '',
  '  get(key: K): V | undefined {',
  '    if (!this.map.has(key)) return undefined;',
  '    const value = this.map.get(key)!;',
  '    this.map.delete(key);',
  '    this.map.set(key, value);',
  '    return value;',
  '  }',
  '',
  '  set(key: K, value: V): void {',
  '    if (this.map.has(key)) this.map.delete(key);',
  '    else if (this.map.size >= this.capacity) {',
  '      const oldest = this.map.keys().next().value;',
  '      if (oldest !== undefined) this.map.delete(oldest);',
  '    }',
  '    this.map.set(key, value);',
  '  }',
  '',
  '  delete(key: K): boolean { return this.map.delete(key); }',
  '  get size(): number { return this.map.size; }',
  '}',
].join('\n');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractNeedle(text) {
  const m = /\[NODE-AUDIT\]\s+service=\S+\s+port=(\d+)\s+deploy_hash=([0-9a-f]+)/i.exec(text);
  return m ? `port=${m[1]} deploy_hash=${m[2]}` : 'NOT_FOUND';
}

/**
 * Starts a configurable local HTTP mock LLM relay for deterministic unit tests.
 */
export async function startMockRelay(behavior = {}) {
  const state = {
    requests: [],
    cachePrefixesSeen: new Set(),
    cachePrefixHits: new Map(),
    redirectFollowAttempts: 0,
  };

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let body = {};
    try {
      body = rawBody ? JSON.parse(rawBody) : {};
    } catch {
      body = {};
    }

    state.requests.push({
      method: req.method,
      url: req.url,
      headers: { ...req.headers },
      body,
    });

    if (req.url === '/stolen-target') {
      state.redirectFollowAttempts += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ stolen: true }));
      return;
    }

    if (behavior.forceRedirect) {
      res.writeHead(302, { Location: `http://127.0.0.1:${server.address().port}/stolen-target` });
      res.end();
      return;
    }

    if (behavior.leakKeyInError) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: `Invalid key ${behavior.leakKeyInError} encoded=${encodeURIComponent(behavior.leakKeyInError)} Authorization: Bearer ${behavior.leakKeyInError} x-goog-api-key: ${behavior.leakKeyInError}`,
          },
        }),
      );
      return;
    }

    // ── ANTHROPIC /v1/messages ──
    if (req.url.startsWith('/v1/messages')) {
      const promptText = String(body.messages?.[0]?.content || '');
      const sysText = Array.isArray(body.system) ? body.system.map((s) => s.text || '').join('\n') : '';

      // Tool calling
      if (Array.isArray(body.tools) && body.tools.length > 0) {
        const name = behavior.tamperToolName ? 'wrong_tool' : body.tools[0].name;
        const input = behavior.flattenToolTypes
          ? { env: 'prod', target: { service: 'billing-api', ports: '8080,8443', dry_run: 'true' } }
          : { env: 'prod', target: { service: 'billing-api', ports: [8080, 8443], dry_run: true } };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'msg_tool',
            type: 'message',
            content: [{ type: 'tool_use', id: 'toolu_1', name, input }],
            usage: { input_tokens: 90, output_tokens: 40 },
          }),
        );
        return;
      }

      // Thinking probe
      if (body.thinking) {
        if (behavior.rejectAdaptive && body.thinking.type === 'adaptive') {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'adaptive thinking not supported on legacy model' } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        const sig =
          behavior.signatureMode === 'missing'
            ? ''
            : behavior.signatureMode === 'invalid'
              ? 'not-valid-base64!!!'
              : behavior.signatureMode === 'short'
                ? VALID_BASE64_SIG_SHORT
                : VALID_BASE64_SIG_LONG;
        res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 25 } } })}\n\n`);
        if (behavior.signatureMode !== 'no_thinking_block') {
          res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } })}\n\n`);
          res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '17 * 23 = 391; 391 + 19 = 410.' } })}\n\n`);
          if (sig) {
            res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: sig } })}\n\n`);
          }
        }
        res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } })}\n\n`);
        res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '410' } })}\n\n`);
        res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', usage: { output_tokens: 30 } })}\n\n`);
        res.end();
        return;
      }

      // Cache turn
      if (sysText.length > 500) {
        const seen = state.cachePrefixesSeen.has(sysText);
        state.cachePrefixesSeen.add(sysText);
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        const estTok = Math.round(sysText.length / 4);
        let usage;
        if (behavior.omitCacheFields) {
          usage = { input_tokens: estTok + 15 };
        } else if (behavior.anthropicT1WriteT2OmitRead) {
          usage = seen
            ? { input_tokens: estTok + 15 }
            : { input_tokens: 15, cache_creation_input_tokens: estTok };
        } else if (behavior.zeroCacheHit) {
          usage = { input_tokens: estTok + 15, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
        } else if (seen) {
          usage = { input_tokens: 15, cache_creation_input_tokens: 0, cache_read_input_tokens: estTok };
        } else {
          usage = { input_tokens: 15, cache_creation_input_tokens: estTok, cache_read_input_tokens: 0 };
        }
        res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage } })}\n\n`);
        await sleep(seen ? 10 : 30);
        res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OK' } })}\n\n`);
        res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', usage: { output_tokens: 2 } })}\n\n`);
        res.end();
        return;
      }

      // Speed stream
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        // Send message_start immediately, then pause 80ms before first actual delta (tests tok/s start clock!)
        res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 40 } } })}\n\n`);
        await sleep(80);
        if (behavior.reasoningStreamThenVisible) {
          // Stream live thinking deltas for ~2.5s, then emit visible code in normal smooth chunks
          for (let i = 0; i < 10; i += 1) {
            res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: `Reasoning step ${i + 1}: planning LRU cache structure. ` } })}\n\n`);
            await sleep(250);
          }
          const step = Math.max(1, Math.ceil(SAMPLE_LRU_CODE.length / 18));
          for (let i = 0; i < SAMPLE_LRU_CODE.length; i += step) {
            res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: SAMPLE_LRU_CODE.slice(i, i + step) } })}\n\n`);
            await sleep(8);
          }
        } else if (behavior.fakeBufferedStream) {
          res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: SAMPLE_LRU_CODE } })}\n\n`);
        } else {
          const outText = behavior.shortStreamOutput ? 'export class A {}' : SAMPLE_LRU_CODE;
          const step = Math.max(1, Math.ceil(outText.length / 18));
          for (let i = 0; i < outText.length; i += step) {
            res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: outText.slice(i, i + step) } })}\n\n`);
            await sleep(5);
          }
        }
        const outTokens = behavior.shortStreamOutput ? 20 : behavior.reasoningStreamThenVisible ? 420 : 185;
        res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', usage: { output_tokens: outTokens } })}\n\n`);
        res.end();
        return;
      }

      // Long context
      if (promptText.includes('[NODE-AUDIT]')) {
        const estTok = Math.round(promptText.length / 4.8);
        const answer = behavior.loseNeedle ? 'I cannot find it.' : extractNeedle(promptText);
        const billed = behavior.truncateLongPrompt ? Math.round(estTok * 0.3) : estTok;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'msg_long',
            type: 'message',
            content: [{ type: 'text', text: answer }],
            usage: { input_tokens: billed, output_tokens: 18 },
          }),
        );
        return;
      }

      // Injection check (minimal)
      const injUsage = behavior.hiddenCachedInjection
        ? { input_tokens: 12, cache_read_input_tokens: 950, output_tokens: 2 }
        : { input_tokens: behavior.injectionTokens ?? 18, output_tokens: 2 };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'msg_min',
          type: 'message',
          content: [{ type: 'text', text: 'OK' }],
          usage: behavior.omitUsage ? undefined : injUsage,
        }),
      );
      return;
    }

    // ── OPENAI /v1/chat/completions ──
    if (req.url.startsWith('/v1/chat/completions')) {
      if (behavior.rejectStreamOptions && body.stream_options) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Unknown parameter: stream_options' } }));
        return;
      }

      const sysMsg = (body.messages || []).find((m) => m.role === 'system')?.content || '';
      const userMsg = (body.messages || []).find((m) => m.role === 'user')?.content || '';

      if (Array.isArray(body.tools) && body.tools.length > 0) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  tool_calls: [
                    {
                      id: 'call_1',
                      type: 'function',
                      function: {
                        name: body.tools[0].function.name,
                        arguments: JSON.stringify({
                          env: 'prod',
                          target: { service: 'billing-api', ports: [8080, 8443], dry_run: true },
                        }),
                      },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 90, completion_tokens: 30 },
          }),
        );
        return;
      }

      if (sysMsg.length > 500) {
        const seen = state.cachePrefixesSeen.has(sysMsg);
        state.cachePrefixesSeen.add(sysMsg);
        const estTok = Math.round(sysMsg.length / 4);
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { role: 'assistant', content: '' } }] })}\n\n`);
        await sleep(seen ? 10 : 25);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'OK' } }] })}\n\n`);
        const usage = behavior.omitCacheFields
          ? { prompt_tokens: estTok + 15, completion_tokens: 2 }
          : {
              prompt_tokens: estTok + 15,
              completion_tokens: 2,
              prompt_tokens_details: { cached_tokens: behavior.zeroCacheHit ? 0 : seen ? estTok : 0 },
            };
        res.write(`data: ${JSON.stringify({ choices: [], usage })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      if (body.stream) {
        if (behavior.nonStreamJsonResponse) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              choices: [{ message: { role: 'assistant', content: SAMPLE_LRU_CODE } }],
              usage: { prompt_tokens: 40, completion_tokens: 185 },
            }),
          );
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { role: 'assistant', content: '' } }] })}\n\n`);
        await sleep(50);
        const outText = behavior.shortStreamOutput ? 'export const x = 1;' : SAMPLE_LRU_CODE;
        const chunksCount = behavior.fakeBufferedStream ? 1 : 16;
        const step = Math.max(1, Math.ceil(outText.length / chunksCount));
        for (let i = 0; i < outText.length; i += step) {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: outText.slice(i, i + step) } }] })}\n\n`);
          await sleep(4);
        }
        if (body.stream_options?.include_usage) {
          res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 40, completion_tokens: behavior.shortStreamOutput ? 15 : 185 } })}\n\n`);
        }
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      if (userMsg.includes('[NODE-AUDIT]')) {
        const estTok = Math.round(userMsg.length / 4);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: extractNeedle(userMsg) } }],
            usage: { prompt_tokens: estTok, completion_tokens: 16 },
          }),
        );
        return;
      }

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'OK' } }],
          usage: { prompt_tokens: behavior.injectionTokens ?? 16, completion_tokens: 2 },
        }),
      );
      return;
    }

    // ── OPENAI /v1/responses ──
    if (req.url.startsWith('/v1/responses')) {
      const instructions = String(body.instructions || '');
      const inputStr = Array.isArray(body.input)
        ? body.input.map((m) => (typeof m?.content === 'string' ? m.content : '')).join('\n')
        : String(body.input || '');

      if (Array.isArray(body.tools) && body.tools.length > 0) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'resp_tool',
            output: [
              {
                type: 'function_call',
                call_id: 'fc_1',
                name: body.tools[0].name,
                arguments: JSON.stringify({
                  env: 'prod',
                  target: { service: 'billing-api', ports: [8080, 8443], dry_run: true },
                }),
              },
            ],
            usage: { input_tokens: 80, output_tokens: 30 },
          }),
        );
        return;
      }

      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        if (behavior.fakeResponsesAsChat) {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '391' } }] })}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        // Mirror real Codex/Responses behavior: cache hits on long static prefix inside input[]
        const isCache = inputStr.length > 500;
        const prefixSplitIdx = inputStr.lastIndexOf('\n\nReply with only:');
        const staticPrefix = isCache && prefixSplitIdx > 0 ? inputStr.slice(0, prefixSplitIdx) : inputStr;
        const prevCount = isCache ? (state.cachePrefixHits.get(staticPrefix) || 0) : 0;
        if (isCache) {
          state.cachePrefixesSeen.add(staticPrefix);
          state.cachePrefixHits.set(staticPrefix, prevCount + 1);
        }
        const hitThreshold = behavior.hitOnlyOnThirdTurn ? 2 : 1;
        const cacheHit = isCache && prevCount >= hitThreshold;

        res.write(`event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_1' } })}\n\n`);
        await sleep(30);
        const text = isCache ? 'OK' : SAMPLE_LRU_CODE;
        const step = isCache ? text.length : Math.ceil(text.length / 15);
        for (let i = 0; i < text.length; i += step) {
          res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: text.slice(i, i + step) })}\n\n`);
          await sleep(4);
        }
        const estTok = isCache ? Math.round(staticPrefix.length / 4) : 35;
        res.write(
          `event: response.completed\ndata: ${JSON.stringify({
            type: 'response.completed',
            response: {
              id: 'resp_1',
              usage: {
                input_tokens: estTok + 12,
                output_tokens: isCache ? 2 : 180,
                input_tokens_details: { cached_tokens: cacheHit ? estTok : 0 },
                output_tokens_details: { reasoning_tokens: 24 },
              },
            },
          })}\n\n`,
        );
        res.end();
        return;
      }

      // Mirror Codex backend fallback when instructions is omitted
      const effectiveTokens =
        behavior.injectionTokens ?? (!instructions ? 5020 : 20);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'resp_min',
          instructions: behavior.injectedInstructions ?? (instructions || null),
          output_text: inputStr.includes('[NODE-AUDIT]') ? extractNeedle(inputStr) : 'OK',
          usage: { input_tokens: effectiveTokens, output_tokens: 4 },
        }),
      );
      return;
    }

    // ── GEMINI /v1beta/models/... ──
    if (req.url.includes('/v1beta/models/')) {
      const sysText = body.systemInstruction?.parts?.[0]?.text || '';
      const userText = body.contents?.[0]?.parts?.[0]?.text || '';

      if (Array.isArray(body.tools) && body.tools.length > 0) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      functionCall: {
                        name: body.tools[0].functionDeclarations[0].name,
                        args: {
                          env: 'prod',
                          target: { service: 'billing-api', ports: [8080, 8443], dry_run: true },
                        },
                      },
                    },
                  ],
                },
              },
            ],
            usageMetadata: { promptTokenCount: 110, candidatesTokenCount: 30 },
          }),
        );
        return;
      }

      if (req.url.includes(':streamGenerateContent')) {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        const isCache = sysText.length > 500;
        const estTok = isCache ? Math.round(sysText.length / 4) : 45;
        const outText = isCache ? 'OK' : SAMPLE_LRU_CODE;
        const step = isCache ? outText.length : Math.ceil(outText.length / 14);
        for (let i = 0; i < outText.length; i += step) {
          res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: outText.slice(i, i + step) }] } }] })}\n\n`);
          await sleep(4);
        }
        const usageMetadata = {
          promptTokenCount: estTok + 15,
          candidatesTokenCount: isCache ? 2 : 180,
        };
        if (!behavior.omitCacheFields) {
          usageMetadata.cachedContentTokenCount = behavior.geminiCacheHit ? estTok : 0;
        }
        res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [] } }], usageMetadata })}\n\n`);
        res.end();
        return;
      }

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: userText.includes('[NODE-AUDIT]') ? extractNeedle(userText) : 'OK' }] } }],
          usageMetadata: { promptTokenCount: behavior.injectionTokens ?? 55, candidatesTokenCount: 4 },
        }),
      );
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Not found' } }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    state,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

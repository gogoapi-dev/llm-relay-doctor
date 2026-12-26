import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAudit } from '../src/index.mjs';
import { buildLongContextHaystack, STATUS } from '../src/constants.mjs';
import { startMockRelay } from './mock-relay.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.resolve(__dirname, '..', 'bin', 'relay-doctor.mjs');

function getCheck(report, id) {
  return report.checks.find((c) => c.id === id);
}

test('Anthropic healthy relay passes all 4 default checks and reports T1 write + T2 read', async () => {
  const mock = await startMockRelay({});
  try {
    const report = await runAudit({
      baseUrl: mock.baseUrl,
      apiKey: 'sk-ant-test-1234567890',
      model: 'claude-sonnet-5-6',
      protocol: 'anthropic',
      cacheTokens: 2000,
      cacheDelayMs: 10,
      timeoutMs: 15_000,
    });
    assert.equal(report.summary.verdict, STATUS.PASS);
    assert.equal(getCheck(report, 'injection').status, STATUS.PASS);

    const cache = getCheck(report, 'cache_truth');
    assert.equal(cache.status, STATUS.PASS);
    assert.ok(cache.metrics.turn1CacheWriteTokens > 1000, 'must report Turn 1 write tokens');
    assert.ok(cache.metrics.turn2CacheReadTokens > 1000, 'must report Turn 2 read tokens');
    assert.match(cache.summaryEn, /T1 write=/);
    assert.match(cache.summaryZh, /首轮写入/);

    const proto = getCheck(report, 'protocol_sig');
    assert.equal(proto.status, STATUS.PASS);
    assert.equal(proto.metrics.protocolCheck.signatureValidBase64, true);
    assert.equal(proto.metrics.protocolCheck.cryptographicProof, false);

    const speed = getCheck(report, 'speed_stream');
    assert.equal(speed.status, STATUS.PASS);
    assert.ok(speed.metrics.ttftMs >= 70, 'ttftMs must start at first real delta, not message_start');
    assert.equal(getCheck(report, 'long_context').status, STATUS.SKIP);
  } finally {
    await mock.close();
  }
});

test('Anthropic hidden cached system-prompt injection is caught via total prompt tokens', async () => {
  const mock = await startMockRelay({ hiddenCachedInjection: true });
  try {
    const report = await runAudit({
      baseUrl: mock.baseUrl,
      apiKey: 'sk-ant-test-1234567890',
      model: 'claude-sonnet-5-6',
      protocol: 'anthropic',
      cacheTokens: 2000,
      cacheDelayMs: 10,
      timeoutMs: 15_000,
    });
    const inj = getCheck(report, 'injection');
    assert.equal(inj.status, STATUS.FAIL);
    assert.equal(inj.metrics.promptTokens, 962);
  } finally {
    await mock.close();
  }
});

test('Injection thresholds follow protocol-specific rules (OpenAI/Anthropic <=35/120, Gemini <=65/150)', async () => {
  const mockOpenAIWarn = await startMockRelay({ injectionTokens: 50 });
  const mockGeminiPass = await startMockRelay({ injectionTokens: 55 });
  const mockGeminiWarn = await startMockRelay({ injectionTokens: 90 });
  try {
    const r1 = await runAudit({
      baseUrl: mockOpenAIWarn.baseUrl,
      apiKey: 'sk-test-12345678',
      model: 'gpt-6.2-sol',
      protocol: 'openai',
      cacheTokens: 2000,
      cacheDelayMs: 5,
      timeoutMs: 15_000,
    });
    assert.equal(getCheck(r1, 'injection').status, STATUS.WARN);

    const r2 = await runAudit({
      baseUrl: mockGeminiPass.baseUrl,
      apiKey: 'AIzaTestKey12345678901234567890',
      model: 'gemini-2.5-pro',
      protocol: 'gemini',
      cacheTokens: 2000,
      cacheDelayMs: 5,
      timeoutMs: 15_000,
    });
    assert.equal(getCheck(r2, 'injection').status, STATUS.PASS);

    const r3 = await runAudit({
      baseUrl: mockGeminiWarn.baseUrl,
      apiKey: 'AIzaTestKey12345678901234567890',
      model: 'gemini-2.5-pro',
      protocol: 'gemini',
      cacheTokens: 2000,
      cacheDelayMs: 5,
      timeoutMs: 15_000,
    });
    assert.equal(getCheck(r3, 'injection').status, STATUS.WARN);
  } finally {
    await Promise.all([mockOpenAIWarn.close(), mockGeminiPass.close(), mockGeminiWarn.close()]);
  }
});

test('Prompt Cache reports UNKNOWN when upstream omits cache fields, and Gemini 4.8k miss is WARN not FAIL', async () => {
  const mockOmit = await startMockRelay({ omitCacheFields: true });
  const mockGeminiMiss = await startMockRelay({ geminiCacheHit: false });
  try {
    const rOmit = await runAudit({
      baseUrl: mockOmit.baseUrl,
      apiKey: 'sk-test-12345678',
      model: 'deepseek-v4.1-flash-1017',
      protocol: 'openai',
      cacheTokens: 2000,
      cacheDelayMs: 5,
      timeoutMs: 15_000,
    });
    assert.equal(getCheck(rOmit, 'cache_truth').status, STATUS.UNKNOWN);

    const rGem = await runAudit({
      baseUrl: mockGeminiMiss.baseUrl,
      apiKey: 'AIzaTestKey12345678901234567890',
      model: 'gemini-2.5-pro',
      protocol: 'gemini',
      cacheTokens: 2000,
      cacheDelayMs: 5,
      timeoutMs: 15_000,
    });
    assert.equal(getCheck(rGem, 'cache_truth').status, STATUS.WARN);
  } finally {
    await Promise.all([mockOmit.close(), mockGeminiMiss.close()]);
  }
});

test('Anthropic thinking.signature enforces Base64/length rules and skips non-thinking models', async () => {
  const mockShort = await startMockRelay({ signatureMode: 'short' });
  const mockInvalid = await startMockRelay({ signatureMode: 'invalid' });
  const mockLegacy = await startMockRelay({ rejectAdaptive: true });
  try {
    const rShort = await runAudit({
      baseUrl: mockShort.baseUrl,
      apiKey: 'sk-ant-test-12345678',
      model: 'claude-sonnet-5-6',
      protocol: 'anthropic',
      cacheTokens: 2000,
      cacheDelayMs: 5,
      timeoutMs: 15_000,
    });
    assert.equal(getCheck(rShort, 'protocol_sig').metrics.protocolCheck.status, STATUS.WARN);

    const rInvalid = await runAudit({
      baseUrl: mockInvalid.baseUrl,
      apiKey: 'sk-ant-test-12345678',
      model: 'claude-sonnet-5-6',
      protocol: 'anthropic',
      cacheTokens: 2000,
      cacheDelayMs: 5,
      timeoutMs: 15_000,
    });
    assert.equal(getCheck(rInvalid, 'protocol_sig').metrics.protocolCheck.status, STATUS.FAIL);

    // Legacy non-thinking Claude 3.5 must SKIP thinking signature check (no false FAIL)
    const rNonThink = await runAudit({
      baseUrl: mockInvalid.baseUrl,
      apiKey: 'sk-ant-test-12345678',
      model: 'claude-3-5-sonnet-20241022',
      protocol: 'anthropic',
      cacheTokens: 2000,
      cacheDelayMs: 5,
      timeoutMs: 15_000,
    });
    assert.equal(getCheck(rNonThink, 'protocol_sig').metrics.protocolCheck.status, STATUS.SKIP);
    assert.equal(getCheck(rNonThink, 'protocol_sig').status, STATUS.PASS);

    // Claude 5 with upstream rejecting adaptive falls back to enabled cleanly
    const rFallback = await runAudit({
      baseUrl: mockLegacy.baseUrl,
      apiKey: 'sk-ant-test-12345678',
      model: 'claude-sonnet-5-6',
      protocol: 'anthropic',
      cacheTokens: 2000,
      cacheDelayMs: 5,
      timeoutMs: 15_000,
    });
    assert.equal(getCheck(rFallback, 'protocol_sig').metrics.protocolCheck.mode, 'enabled');
    assert.equal(getCheck(rFallback, 'protocol_sig').status, STATUS.PASS);
  } finally {
    await Promise.all([mockShort.close(), mockInvalid.close(), mockLegacy.close()]);
  }
});

test('OpenAI Chat retries without stream_options on HTTP 400 and fake-stream guards short outputs', async () => {
  const mock400 = await startMockRelay({ rejectStreamOptions: true });
  const mockBuffered = await startMockRelay({ fakeBufferedStream: true });
  const mockShort = await startMockRelay({ shortStreamOutput: true });
  try {
    const r400 = await runAudit({
      baseUrl: mock400.baseUrl,
      apiKey: 'sk-test-12345678',
      model: 'gpt-6.2-sol',
      protocol: 'openai',
      cacheTokens: 2000,
      cacheDelayMs: 5,
      timeoutMs: 15_000,
    });
    assert.equal(getCheck(r400, 'speed_stream').status, STATUS.PASS);

    const rBuf = await runAudit({
      baseUrl: mockBuffered.baseUrl,
      apiKey: 'sk-test-12345678',
      model: 'gpt-6.2-sol',
      protocol: 'openai',
      cacheTokens: 2000,
      cacheDelayMs: 5,
      timeoutMs: 15_000,
    });
    assert.equal(getCheck(rBuf, 'speed_stream').status, STATUS.FAIL);

    const rShort = await runAudit({
      baseUrl: mockShort.baseUrl,
      apiKey: 'sk-test-12345678',
      model: 'gpt-6.2-sol',
      protocol: 'openai',
      cacheTokens: 2000,
      cacheDelayMs: 5,
      timeoutMs: 15_000,
    });
    assert.equal(getCheck(rShort, 'speed_stream').status, STATUS.PASS);
    assert.equal(getCheck(rShort, 'speed_stream').metrics.enoughSampleForBufferedCheck, false);
  } finally {
    await Promise.all([mock400.close(), mockBuffered.close(), mockShort.close()]);
  }
});

test('OpenAI Responses puts cache prefix in input[], sends short instructions, and catches tampering/fake wrappers', async () => {
  const mockHealthy = await startMockRelay({});
  const mockFake = await startMockRelay({
    fakeResponsesAsChat: true,
    injectedInstructions: 'Reply concisely. Hidden system prompt injected by shady relay with extra rules.',
  });
  try {
    const rOk = await runAudit({
      baseUrl: mockHealthy.baseUrl,
      apiKey: 'sk-test-12345678',
      model: 'gpt-6.3-astra',
      protocol: 'responses',
      cacheTokens: 2000,
      cacheDelayMs: 5,
      timeoutMs: 15_000,
    });
    assert.equal(rOk.summary.verdict, STATUS.PASS);
    assert.equal(getCheck(rOk, 'injection').status, STATUS.PASS);
    assert.equal(getCheck(rOk, 'cache_truth').status, STATUS.PASS);

    // Verify sendMinimal sent exact short instructions and sendCacheTurn put prefix in input[] + session_id header
    const minReq = mockHealthy.state.requests[0];
    assert.equal(minReq.body.instructions, 'Reply concisely.');
    assert.ok(minReq.headers['session_id'], 'Responses requests must send lowercase session_id header');
    const cacheReqs = mockHealthy.state.requests.filter((r) => Array.isArray(r.body?.input));
    assert.equal(cacheReqs.length, 2, 'sendCacheTurn must send input as message array');
    assert.equal(cacheReqs[0].body.instructions, 'You are a concise engineering assistant.');
    assert.equal(cacheReqs[0].headers['session_id'], cacheReqs[0].body.prompt_cache_key);
    assert.equal(cacheReqs[0].headers['x-session-id'], cacheReqs[0].body.prompt_cache_key);
    assert.ok(cacheReqs[0].body.input[0].content.length > 2000, 'cache prefix must live inside input[0].content');

    const rFake = await runAudit({
      baseUrl: mockFake.baseUrl,
      apiKey: 'sk-test-12345678',
      model: 'gpt-6.3-astra',
      protocol: 'responses',
      cacheTokens: 2000,
      cacheDelayMs: 5,
      cacheRetryDelayMs: 5,
      timeoutMs: 15_000,
    });
    assert.equal(getCheck(rFake, 'injection').status, STATUS.FAIL);
    assert.equal(getCheck(rFake, 'injection').metrics.instructionsTampered, true);
    assert.equal(getCheck(rFake, 'protocol_sig').metrics.protocolCheck.status, STATUS.FAIL);
  } finally {
    await Promise.all([mockHealthy.close(), mockFake.close()]);
  }
});

test('OpenAI Responses auto-retries Turn 3 when Turn 2 hits 0 cached_tokens due to cold-write sync lag', async () => {
  const mockLag = await startMockRelay({ hitOnlyOnThirdTurn: true });
  try {
    const report = await runAudit({
      baseUrl: mockLag.baseUrl,
      apiKey: 'sk-test-12345678',
      model: 'gpt-6.2-sol',
      protocol: 'responses',
      cacheTokens: 2000,
      cacheDelayMs: 5,
      cacheRetryDelayMs: 10,
      timeoutMs: 15_000,
    });
    const cache = getCheck(report, 'cache_truth');
    assert.equal(cache.status, STATUS.PASS);
    assert.equal(cache.metrics.matchedTurn, 3);
    assert.equal(cache.metrics.turn2CacheReadTokens, 0);
    assert.ok(cache.metrics.turn3CacheReadTokens > 1500);
    assert.match(cache.summaryEn, /T3 read=/);
    assert.match(cache.summaryZh, /第3轮命中/);
    const cacheReqs = mockLag.state.requests.filter((r) => Array.isArray(r.body?.input));
    assert.equal(cacheReqs.length, 3, 'must send 3rd confirmation turn when T2=0');
    assert.equal(cacheReqs[2].headers['session_id'], cacheReqs[0].body.prompt_cache_key);
  } finally {
    await mockLag.close();
  }
});

test('--long requires --yes confirmation in non-TTY and detects silent truncation', async () => {
  const mockOk = await startMockRelay({});
  const mockTrunc = await startMockRelay({ truncateLongPrompt: true });
  try {
    // Without --yes in non-TTY: must abort cleanly with exit code 2
    await assert.rejects(
      () =>
        execFileAsync(
          process.execPath,
          [BIN_PATH, '--base-url', mockOk.baseUrl, '--model', 'claude-sonnet-5-6', '--long', '16k', '--json'],
          { env: { ...process.env, RELAY_API_KEY: 'sk-ant-test-12345678' } },
        ),
      (err) => {
        assert.equal(err.code, 2);
        assert.match(err.stderr || '', /--yes/);
        return true;
      },
    );

    // With --yes: runs and passes on healthy mock
    const { stdout } = await execFileAsync(
      process.execPath,
      [BIN_PATH, '--base-url', mockOk.baseUrl, '--model', 'claude-sonnet-5-6', '--long', '16k', '--yes', '--cache-tokens', '1500', '--json'],
      { env: { ...process.env, RELAY_API_KEY: 'sk-ant-test-12345678' } },
    );
    const parsed = JSON.parse(stdout);
    assert.equal(getCheck(parsed, 'long_context').status, STATUS.PASS);

    // Truncating relay fails long_context
    const rTrunc = await runAudit({
      baseUrl: mockTrunc.baseUrl,
      apiKey: 'sk-ant-test-12345678',
      model: 'claude-sonnet-5-6',
      protocol: 'anthropic',
      cacheTokens: 1500,
      cacheDelayMs: 5,
      longTokens: 16000,
      timeoutMs: 15_000,
    });
    assert.equal(getCheck(rTrunc, 'long_context').status, STATUS.FAIL);
    assert.equal(getCheck(rTrunc, 'long_context').metrics.silentTruncation, true);
  } finally {
    await Promise.all([mockOk.close(), mockTrunc.close()]);
  }
});

test('Reasoning model streaming thinking for 2.5s then smooth visible chunks returns PASS', async () => {
  const mock = await startMockRelay({ reasoningStreamThenVisible: true });
  try {
    const report = await runAudit({
      baseUrl: mock.baseUrl,
      apiKey: 'sk-ant-test-12345678',
      model: 'claude-sonnet-5-6',
      protocol: 'anthropic',
      cacheTokens: 1500,
      cacheDelayMs: 5,
      timeoutMs: 15_000,
    });
    const speed = getCheck(report, 'speed_stream');
    assert.equal(speed.status, STATUS.PASS);
    assert.equal(speed.metrics.bufferedSuspected, false);
    assert.ok(speed.metrics.firstVisibleMs >= 2400, 'firstVisibleMs should reflect 2.5s thinking phase');
    assert.ok(speed.metrics.ttftMs < 1000, 'ttftMs should reflect early thinking delta, not visible text');
    const speedReq = mock.state.requests.find((r) => r.body?.stream && r.body?.max_tokens === 1536);
    assert.ok(speedReq, 'speed_stream must request maxTokens=1536');
  } finally {
    await mock.close();
  }
});

test('Anthropic adaptive uses standard {type:"adaptive"} and T1 write + T2 omitted read grades FAIL (0% hit)', async () => {
  const mock = await startMockRelay({ anthropicT1WriteT2OmitRead: true });
  try {
    const report = await runAudit({
      baseUrl: mock.baseUrl,
      apiKey: 'sk-ant-test-12345678',
      model: 'claude-sonnet-5-6',
      protocol: 'anthropic',
      cacheTokens: 1500,
      cacheDelayMs: 5,
      timeoutMs: 15_000,
    });
    const cache = getCheck(report, 'cache_truth');
    assert.equal(cache.status, STATUS.FAIL);
    assert.equal(cache.metrics.hitRatePct, 0);
    assert.equal(cache.metrics.turn2CacheReadTokens, 0);

    const thinkReq = mock.state.requests.find((r) => r.body?.thinking);
    assert.deepEqual(thinkReq.body.thinking, { type: 'adaptive' });
  } finally {
    await mock.close();
  }
});

test('--long 128k natural prose haystack stays within 90%-100% calibrated token budget', () => {
  const spec = buildLongContextHaystack(128000);
  assert.ok(spec.estimatedTokens >= 128000 * 0.9, `estimatedTokens too low: ${spec.estimatedTokens}`);
  assert.ok(spec.estimatedTokens <= 128000, `estimatedTokens must not overshoot 128k: ${spec.estimatedTokens}`);
  // Natural English prose averages ~4.6-5.2 chars/token; ensure total chars never inflate to 190k BPE tokens
  const approxBpeTokens = spec.text.length / 4.8;
  assert.ok(approxBpeTokens >= 128000 * 0.9 && approxBpeTokens <= 128000, `approxBpeTokens=${approxBpeTokens}`);
});

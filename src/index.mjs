import { randomBytes } from 'node:crypto';
import { STATUS, VERSION } from './constants.mjs';
import { createProtocolAdapter } from './protocols/index.mjs';
import { runInjectionCheck } from './checks/injection.mjs';
import { runCacheTruthCheck } from './checks/cache-truth.mjs';
import { runProtocolSignatureCheck } from './checks/protocol-sig.mjs';
import { runSpeedStreamCheck } from './checks/speed-stream.mjs';
import { runLongContextCheck } from './checks/long-context.mjs';
import { maskApiKey, redactDeep, validateBaseUrl } from './security.mjs';

export function computeSummary(checks) {
  const counts = {
    PASS: 0,
    WARN: 0,
    FAIL: 0,
    UNKNOWN: 0,
    SKIP: 0,
  };
  for (const c of checks) {
    if (c.status in counts) counts[c.status] += 1;
  }
  let verdict = STATUS.PASS;
  if (counts.FAIL > 0) verdict = STATUS.FAIL;
  else if (counts.WARN > 0) verdict = STATUS.WARN;
  else if (counts.UNKNOWN > 0 && counts.PASS === 0) verdict = STATUS.UNKNOWN;

  return { verdict, counts };
}

export async function runAudit(config) {
  const cleanBaseUrl = validateBaseUrl(config.baseUrl);
  const adapter = createProtocolAdapter({
    ...config,
    baseUrl: cleanBaseUrl,
  });

  const sessionId = `relay-doctor-${Date.now()}-${randomBytes(4).toString('hex')}`;
  const delayMs = typeof config.cacheDelayMs === 'number' ? config.cacheDelayMs : 1500;
  const retryDelayMs = typeof config.cacheRetryDelayMs === 'number' ? config.cacheRetryDelayMs : 2500;
  const onProgress = typeof config.onProgress === 'function' ? config.onProgress : () => {};

  const checks = [];

  onProgress('injection');
  checks.push(await runInjectionCheck(adapter, { sessionId, apiKey: config.apiKey }));

  onProgress('cache_truth');
  checks.push(
    await runCacheTruthCheck(adapter, {
      sessionId,
      apiKey: config.apiKey,
      cacheTokens: config.cacheTokens,
      delayMs,
      retryDelayMs,
    }),
  );

  onProgress('protocol_sig');
  checks.push(
    await runProtocolSignatureCheck(adapter, {
      model: config.model,
      sessionId,
      apiKey: config.apiKey,
    }),
  );

  onProgress('speed_stream');
  checks.push(await runSpeedStreamCheck(adapter, { sessionId, apiKey: config.apiKey }));

  onProgress('long_context');
  checks.push(
    await runLongContextCheck(adapter, {
      longTokens: config.longTokens,
      sessionId,
      apiKey: config.apiKey,
    }),
  );

  const summary = computeSummary(checks);

  const report = {
    tool: 'llm-relay-doctor',
    version: VERSION,
    checkedAt: new Date().toISOString(),
    scopeDisclaimer:
      'Deterministic protocol, injection, cache, streaming, and long-context audit only. No model-fingerprint guessing. thinking.signature validates Base64/length wire format only (non-cryptographic).',
    target: {
      baseUrl: cleanBaseUrl,
      endpoint: adapter.endpoint,
      protocol: adapter.protocol,
      model: config.model,
      maskedKey: maskApiKey(config.apiKey),
    },
    summary,
    checks,
  };

  return redactDeep(report, config.apiKey);
}

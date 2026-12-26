import { randomBytes } from 'node:crypto';

export const VERSION = '0.1.0';

export const STATUS = Object.freeze({
  PASS: 'PASS',
  WARN: 'WARN',
  FAIL: 'FAIL',
  UNKNOWN: 'UNKNOWN',
  SKIP: 'SKIP',
});

export const PROTOCOLS = Object.freeze(['anthropic', 'openai', 'responses', 'gemini']);

/**
 * 0-Injection Check prompt token thresholds by protocol.
 * Accounts for legitimate chat-template / tokenizer framing overhead.
 */
export const INJECTION_THRESHOLDS = Object.freeze({
  anthropic: { passMax: 35, warnMax: 120, expectedBaseline: 18 },
  openai: { passMax: 35, warnMax: 120, expectedBaseline: 16 },
  responses: { passMax: 35, warnMax: 120, expectedBaseline: 16 },
  gemini: { passMax: 65, warnMax: 150, expectedBaseline: 24 },
});

/**
 * Default static prefix target (~4,800 tokens) to clear Anthropic's 4,096-token
 * cache minimum (e.g. Opus 4.5+/5.x) while staying inexpensive (~cents per run).
 */
export const DEFAULT_CACHE_PREFIX_TOKENS = 4800;

/**
 * Fake-streaming detection minimum output thresholds (anti-false-positive).
 */
export const STREAM_MIN_OUTPUT_TOKENS = 150;
export const STREAM_MIN_VISIBLE_CHARS = 600;

/**
 * Strict Base64 signature thresholds for Anthropic extended thinking.
 * Note: This validates wire-level format integrity, NOT cryptographic authenticity.
 */
export const SIGNATURE_PASS_MIN_LEN = 100;
export const SIGNATURE_WARN_MIN_LEN = 20;

export const INJECTION_PROMPT = 'Reply with only: OK';

export const SPEED_PROMPT = [
  'Write a concise ~280-token TypeScript generic LRUCache<K, V> class with get, set, delete, and size.',
  'Include brief JSDoc comments and clear method bodies.',
  'Output raw TypeScript code only, without extra prose before or after.',
].join(' ');

export const TOOL_SCHEMA_NAME = 'inspect_deployment';

export const TOOL_SCHEMA_JSON = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: {
    env: {
      type: 'string',
      enum: ['staging', 'prod'],
      description: 'Target deployment environment.',
    },
    target: {
      type: 'object',
      additionalProperties: false,
      properties: {
        service: {
          type: 'string',
          description: 'Service identifier.',
        },
        ports: {
          type: 'array',
          items: { type: 'integer' },
          description: 'List of exposed TCP ports.',
        },
        dry_run: {
          type: 'boolean',
          description: 'Whether to execute without mutating state.',
        },
      },
      required: ['service', 'ports', 'dry_run'],
    },
  },
  required: ['env', 'target'],
});

export const TOOL_PROMPT =
  'Call the inspect_deployment tool with env="prod", target.service="billing-api", target.ports=[8080, 8443], and target.dry_run=true. Do not reply with plain text.';

/**
 * Generate a deterministic high-entropy synthetic engineering handbook prefix
 * salted with a per-run nonce on line 1 so Turn 1 is guaranteed cold while
 * Turn 2 shares the exact prefix.
 */
export function buildCachePrefix(targetTokens = DEFAULT_CACHE_PREFIX_TOKENS, nonce = randomBytes(6).toString('hex')) {
  const safeTokens = Math.max(1200, Math.min(32000, Math.round(Number(targetTokens) || DEFAULT_CACHE_PREFIX_TOKENS)));
  const targetChars = safeTokens * 4;
  const topics = [
    'idempotent HTTP handler boundaries',
    'strict TypeScript discriminated unions',
    'PostgreSQL MVCC transaction isolation',
    'SSE backpressure and chunk framing',
    'zero-copy stream parsing and UTF-8 safety',
    'circuit-breaker exponential backoff jitter',
    'immutable audit log append semantics',
    'TLS certificate chain pinning',
    'connection pool keep-alive timeout ordering',
    'deterministic cache key canonicalization',
    'bounded ring-buffer telemetry aggregation',
    'structured JSON schema boundary validation',
  ];
  const modules = [
    'gateway/router.ts',
    'billing/ledger.ts',
    'storage/wal-writer.ts',
    'runtime/sse-decoder.ts',
    'auth/session-guard.ts',
    'scheduler/slot-lease.ts',
    'telemetry/ring-buffer.ts',
    'cache/prefix-index.ts',
  ];

  const lines = [
    `# Engineering Architecture Reference (Audit-Run-Nonce: ${nonce})`,
    'This document defines static engineering invariants for automated code review and runtime verification.',
    '',
  ];
  let chars = lines.join('\n').length;
  let i = 1;
  while (chars < targetChars) {
    const topic = topics[(i * 7) % topics.length];
    const mod = modules[(i * 5) % modules.length];
    const code = ((i * 2654435761) >>> 0).toString(16).padStart(8, '0');
    const line =
      `Rule ${String(i).padStart(4, '0')} [${code}] (${mod}): Enforce ${topic}; ` +
      `validate inbound payload types before allocating downstream leases, preserve deterministic error codes ` +
      `without mutating shared request headers, and record exact byte offsets for replay auditability.`;
    lines.push(line);
    chars += line.length + 1;
    i += 1;
  }

  const text = lines.join('\n');
  return {
    nonce,
    text,
    estimatedTokens: Math.round(text.length / 4),
  };
}

/**
 * Generate a deterministic long-context haystack of natural English operational notes
 * with a random needle embedded deep in the first 15%-35% region.
 *
 * Calibrated for real BPE tokenizers (OpenAI o200k/cl100k, Anthropic Claude, Gemini):
 * Each natural English sentence below averages ~27 tokens (~130 chars, ~4.8 chars/token),
 * targeting 95% of `targetTokens` so real billed tokens land reliably in 90%-100%
 * without overshooting 128K context limits.
 */
export function buildLongContextHaystack(targetTokens) {
  const port = 20000 + (randomBytes(2).readUInt16BE(0) % 40000);
  const deployHash = randomBytes(5).toString('hex');
  const serviceId = `edge-worker-${100 + (randomBytes(1)[0] % 899)}`;
  const needleLine = `[NODE-AUDIT] service=${serviceId} port=${port} deploy_hash=${deployHash} status=verified`;

  const zones = ['east', 'west', 'north', 'south', 'central'];
  const checks = [
    'found normal disk space, steady memory use, and fast reply times',
    'verified clean queue depth, stable socket reuse, and healthy cache hits',
    'recorded smooth stream delivery, balanced load, and zero dropped frames',
    'confirmed valid TLS renewal, intact config hashes, and timely log rotation',
    'observed even CPU usage, low pause times, and clear upstream routes',
  ];

  // Each natural English line is ~130 chars (~28 tokens in OpenAI/Anthropic/Gemini BPE tokenizers).
  // Target 95% of requested context so actual billed tokens stay safely within 90%-100%.
  const TOKENS_PER_LINE = 28;
  const OVERHEAD_TOKENS = 80;
  const targetBodyTokens = Math.max(4000, Math.round(targetTokens * 0.95) - OVERHEAD_TOKENS);
  const totalLines = Math.max(150, Math.floor(targetBodyTokens / TOKENS_PER_LINE));
  const needleRatio = 0.15 + (randomBytes(1)[0] / 255) * 0.2; // 15% - 35%
  const needleLineIdx = Math.max(20, Math.min(totalLines - 20, Math.floor(totalLines * needleRatio)));

  const lines = new Array(totalLines + 1);
  let ptr = 0;
  for (let i = 0; i < totalLines; i += 1) {
    if (i === needleLineIdx) {
      lines[ptr++] = needleLine;
    }
    const zone = zones[i % zones.length];
    const detail = checks[i % checks.length];
    lines[ptr++] = `Note ${i + 1}: The service checked node health in the ${zone} zone and ${detail}.`;
  }

  const text = lines.join('\n');
  const estimatedTokens = totalLines * TOKENS_PER_LINE + OVERHEAD_TOKENS;
  return {
    text,
    estimatedTokens,
    needle: {
      serviceId,
      port: String(port),
      deployHash,
      lineIndex: needleLineIdx,
      totalLines,
      depthPct: Math.round((needleLineIdx / totalLines) * 1000) / 10,
    },
  };
}

/**
 * Determine whether an Anthropic model supports extended/adaptive thinking.
 * Legacy Claude 3 / 3.5 models do not support thinking blocks.
 */
export function isThinkingCapableAnthropicModel(model) {
  const m = String(model || '').trim().toLowerCase().replace(/^anthropic\//, '');
  if (!m.includes('claude')) return false;
  if (/claude-3-(?:5-|haiku|sonnet|opus)/.test(m)) return false;
  if (/claude-3\.5/.test(m)) return false;
  if (/claude-(?:3-7|3\.7|4|5|opus-4|sonnet-4|haiku-4|opus-5|sonnet-5|fable-5|haiku-5)/.test(m)) {
    return true;
  }
  return false;
}

/**
 * Modern Claude 4.7+/5.x models prefer adaptive thinking (and reject budget_tokens).
 */
export function prefersAdaptiveThinking(model) {
  const m = String(model || '').trim().toLowerCase().replace(/^anthropic\//, '');
  return /^claude-(opus|sonnet|fable|haiku)-5/.test(m) || /^claude-opus-4[.-](7|8)/.test(m);
}

/**
 * Estimate whether a model is an OpenAI reasoning model (o1/o3/o4/gpt-5/gpt-6).
 */
export function isReasoningOpenAIModel(model) {
  const m = String(model || '').trim().toLowerCase().replace(/^openai\//, '');
  return /^(o1|o3|o4|gpt-5|gpt-6|codex)/.test(m);
}

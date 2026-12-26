import { buildCachePrefix, DEFAULT_CACHE_PREFIX_TOKENS, STATUS } from '../constants.mjs';
import { redactSecrets } from '../security.mjs';

/**
 * Compute 100-turn Coding Agent equivalent bill multiplier relative to a 100% cache-hit relay.
 * Formula assumptions (explicitly disclosed in output & README):
 * - 100-turn session with 95% cacheable static prefix (system + repo context + prior turns)
 * - Standard 0.10x cache-read pricing (90% discount)
 * - Turn-1 cache write overhead: +25% on Anthropic, 0% on OpenAI/Gemini implicit cache
 */
export function compute100TurnBillMultiplier(hitRate, protocol) {
  if (typeof hitRate !== 'number' || !Number.isFinite(hitRate)) return null;
  const h = Math.max(0, Math.min(1, hitRate));
  const staticRatio = 0.95;
  const readDiscount = 0.1;
  const writeOverhead = protocol === 'anthropic' ? 0.25 : 0;

  const ideal100 = 1 * (1 + staticRatio * writeOverhead) + 99 * (1 - staticRatio + staticRatio * readDiscount);
  const actual100 =
    1 * (1 + staticRatio * writeOverhead) + 99 * (1 - staticRatio * h + staticRatio * h * readDiscount);
  return Math.round((actual100 / ideal100) * 10) / 10;
}

export async function runCacheTruthCheck(
  adapter,
  { sessionId, apiKey = '', cacheTokens = DEFAULT_CACHE_PREFIX_TOKENS, delayMs = 1500, retryDelayMs = 2500 },
) {
  const prefixSpec = buildCachePrefix(cacheTokens);
  const cacheKey = `relay-doctor-${prefixSpec.nonce}`;

  try {
    const t1 = await adapter.sendCacheTurn({
      prefix: prefixSpec.text,
      userPrompt: 'Reply with only: TURN1',
      maxTokens: 24,
      sessionId,
      cacheKey,
    });

    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }

    const t2 = await adapter.sendCacheTurn({
      prefix: prefixSpec.text,
      userPrompt: 'Reply with only: TURN2',
      maxTokens: 24,
      sessionId,
      cacheKey,
    });

    const t1Prompt = t1.usage?.promptTokens ?? null;
    const t1Write = t1.usage?.cacheWriteTokens ?? null;
    const t1Read = t1.usage?.cacheReadTokens ?? null;
    const t2Prompt = t2.usage?.promptTokens ?? null;
    const rawT2Read = t2.usage?.cacheReadTokens ?? null;
    const t2Write = t2.usage?.cacheWriteTokens ?? null;
    const rawCacheFieldReported = Boolean(t2.usage?.cacheFieldReported);

    // For OpenAI / Responses implicit caching: if Turn 2 returns cached_tokens == 0,
    // wait 2500ms and send a 3rd confirmation turn to eliminate cold-write replication lag false FAILs.
    let t3 = null;
    const isImplicitOpenAI = adapter.protocol === 'openai' || adapter.protocol === 'responses';
    if (isImplicitOpenAI && rawCacheFieldReported && rawT2Read === 0) {
      if (retryDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      }
      t3 = await adapter.sendCacheTurn({
        prefix: prefixSpec.text,
        userPrompt: 'Reply with only: TURN3',
        maxTokens: 24,
        sessionId,
        cacheKey,
      });
    }

    const t3Prompt = t3?.usage?.promptTokens ?? null;
    const t3Read = t3?.usage?.cacheReadTokens ?? null;
    const t3Reported = Boolean(t3?.usage?.cacheFieldReported);

    // Audit fix: On Anthropic, if Turn 1 proved cache support by returning cache_creation_input_tokens > 0
    // and Turn 2 omits cache_read_input_tokens, treat Turn 2 cache read as 0 (0% hit -> FAIL) rather than UNKNOWN.
    const anthropicT1Created = adapter.protocol === 'anthropic' && t1Write !== null && t1Write > 0;
    const t2Read = rawT2Read !== null ? rawT2Read : anthropicT1Created ? 0 : null;
    const cacheFieldReported = rawCacheFieldReported || anthropicT1Created || t3Reported;

    const ttft1Ms = Math.round(t1.ttftMs);
    const ttft2Ms = Math.round(t2.ttftMs);
    const ttft3Ms = t3 ? Math.round(t3.ttftMs) : null;

    // Pick the better warm turn between T2 and optional T3
    const t2Rate = t2Prompt && t2Read !== null ? t2Read / t2Prompt : -1;
    const t3Rate = t3 && t3Prompt && t3Read !== null ? t3Read / t3Prompt : -1;
    const useT3 = t3 !== null && t3Rate > t2Rate;
    const matchedTurn = useT3 ? 3 : 2;
    const bestPrompt = useT3 ? t3Prompt : t2Prompt;
    const bestRead = useT3 ? t3Read : t2Read;
    const bestTtftMs = useT3 && ttft3Ms !== null ? ttft3Ms : ttft2Ms;
    const ttftDeltaMs = ttft1Ms - bestTtftMs;

    const metrics = {
      protocol: adapter.protocol,
      estimatedPrefixTokens: prefixSpec.estimatedTokens,
      turn1PromptTokens: t1Prompt,
      turn1CacheWriteTokens: t1Write,
      turn1CacheReadTokens: t1Read,
      turn2PromptTokens: t2Prompt,
      turn2CacheReadTokens: t2Read,
      turn2CacheWriteTokens: t2Write,
      turn3PromptTokens: t3Prompt,
      turn3CacheReadTokens: t3Read,
      matchedTurn,
      cacheFieldReported,
      hitRatePct: null,
      ttft1Ms,
      ttft2Ms,
      ttft3Ms,
      ttftDeltaMs,
      billMultiplier100Turns: null,
      formulaNote: '100-turn agent model: 95% cacheable prefix, 0.10x cache-read discount',
    };

    // Audit rule #1: Never mark FAIL if upstream did not report cache token fields at all
    if (!cacheFieldReported || bestPrompt === null || bestPrompt <= 0 || bestRead === null) {
      const anthropicDetail =
        adapter.protocol === 'anthropic'
          ? ` (T1 write=${t1Write ?? 'n/a'}, T2 read=${t2Read ?? 'n/a'})`
          : '';
      return {
        id: 'cache_truth',
        status: STATUS.UNKNOWN,
        summaryEn: `Cache fields omitted by upstream${anthropicDetail} | TTFT ${ttft1Ms}ms -> ${bestTtftMs}ms`,
        summaryZh: `上游未返回缓存字段（无法判定真假缓存，按 UNKNOWN 处理）${anthropicDetail}｜TTFT ${ttft1Ms}ms → ${bestTtftMs}ms`,
        metrics,
      };
    }

    const hitRate = Math.max(0, Math.min(1, bestRead / bestPrompt));
    const hitRatePct = Math.round(hitRate * 1000) / 10;
    const billMultiplier = compute100TurnBillMultiplier(hitRate, adapter.protocol);
    metrics.hitRatePct = hitRatePct;
    metrics.billMultiplier100Turns = billMultiplier;

    const turnTagEn = useT3 ? 'T3' : 'T2';
    const turnTagZh = useT3 ? '第3轮' : '第2轮';
    const retryNoteEn = useT3 ? '; T2=0 cold-sync' : t3 ? '; T3 also 0' : '';
    const retryNoteZh = useT3 ? '，第2轮冷写同步中' : t3 ? '，第3轮复测仍为0' : '';

    const rwSuffixEn =
      adapter.protocol === 'anthropic'
        ? `T1 write=${t1Write ?? 0}, T2 read=${bestRead}/${bestPrompt}`
        : `${turnTagEn} read=${bestRead}/${bestPrompt}${retryNoteEn}`;
    const rwSuffixZh =
      adapter.protocol === 'anthropic'
        ? `首轮写入 ${t1Write ?? 0} tok，第2轮命中 ${bestRead}/${bestPrompt} tok`
        : `${turnTagZh}命中 ${bestRead}/${bestPrompt} tok${retryNoteZh}`;

    // Audit rule #1: Gemini Native implicit cache at ~4.8k has opaque/higher thresholds -> WARN at most, never FAIL
    if (adapter.protocol === 'gemini') {
      if (hitRatePct >= 50) {
        return {
          id: 'cache_truth',
          status: STATUS.PASS,
          summaryEn: `Hit ${hitRatePct}% (${rwSuffixEn}) | TTFT ${ttft1Ms}ms -> ${bestTtftMs}ms | 100-turn ~${billMultiplier}x`,
          summaryZh: `缓存命中 ${hitRatePct}%（${rwSuffixZh}）｜TTFT ${ttft1Ms}ms → ${bestTtftMs}ms｜100轮等效 ${billMultiplier}x`,
          metrics,
        };
      }
      return {
        id: 'cache_truth',
        status: STATUS.WARN,
        summaryEn: `Gemini implicit cache ${hitRatePct}% at ~${prefixSpec.estimatedTokens} tok (implicit cache thresholds vary; try explicit context cache or larger prefix) | TTFT ${ttft1Ms}ms -> ${bestTtftMs}ms`,
        summaryZh: `Gemini 原生隐式缓存在约 ${prefixSpec.estimatedTokens} tok 下命中 ${hitRatePct}%（隐式缓存门槛因模型而异，按 WARN 处理）｜TTFT ${ttft1Ms}ms → ${bestTtftMs}ms`,
        metrics,
      };
    }

    let status = STATUS.PASS;
    if (hitRatePct < 20) {
      status = STATUS.FAIL;
    } else if (hitRatePct < 70) {
      status = STATUS.WARN;
    }

    const summaryEn =
      status === STATUS.PASS
        ? `Hit ${hitRatePct}% (${rwSuffixEn}) | TTFT ${ttft1Ms}ms -> ${bestTtftMs}ms | 100-turn ~${billMultiplier}x`
        : status === STATUS.WARN
          ? `Partial cache hit ${hitRatePct}% (${rwSuffixEn}) | TTFT ${ttft1Ms}ms -> ${bestTtftMs}ms | 100-turn ~${billMultiplier}x`
          : `Cache miss ${hitRatePct}% (${rwSuffixEn}) | TTFT ${ttft1Ms}ms -> ${bestTtftMs}ms | 100-turn ~${billMultiplier}x bill`;

    const summaryZh =
      status === STATUS.PASS
        ? `真实缓存命中 ${hitRatePct}%（${rwSuffixZh}）｜TTFT ${ttft1Ms}ms → ${bestTtftMs}ms｜100轮等效 ${billMultiplier}x`
        : status === STATUS.WARN
          ? `缓存部分命中 ${hitRatePct}%（${rwSuffixZh}，留意粘性路由）｜TTFT ${ttft1Ms}ms → ${bestTtftMs}ms｜100轮等效 ${billMultiplier}x`
          : `缓存未命中 ${hitRatePct}%（${rwSuffixZh}，疑似未透传或轮询打散）｜TTFT ${ttft1Ms}ms → ${bestTtftMs}ms｜100轮等效 ${billMultiplier}x 账单`;

    return {
      id: 'cache_truth',
      status,
      summaryEn,
      summaryZh,
      metrics,
    };
  } catch (err) {
    return {
      id: 'cache_truth',
      status: STATUS.FAIL,
      summaryEn: `Cache check failed: ${redactSecrets(err?.message || 'unknown error', apiKey)}`,
      summaryZh: `缓存检测失败：${redactSecrets(err?.message || '未知错误', apiKey)}`,
      metrics: {
        protocol: adapter.protocol,
        error: redactSecrets(err?.message || 'unknown error', apiKey),
      },
    };
  }
}

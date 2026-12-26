import {
  SPEED_PROMPT,
  STATUS,
  STREAM_MIN_OUTPUT_TOKENS,
  STREAM_MIN_VISIBLE_CHARS,
} from '../constants.mjs';
import { redactSecrets } from '../security.mjs';

export function analyzeStreamChunks(
  visibleChunks,
  visibleChars,
  tFirstDeltaMs,
  tFirstVisibleMs,
  visibleOutputTokens,
) {
  // Audit fix: Gate fake-stream detection on visible output volume (visibleChars >= 600
  // OR visible output tokens excluding reasoning_tokens >= 150) so reasoning-heavy replies never false-alarm.
  const enoughSample =
    visibleChars >= STREAM_MIN_VISIBLE_CHARS ||
    (visibleOutputTokens !== null && visibleOutputTokens >= STREAM_MIN_OUTPUT_TOKENS);

  const chunkCount = visibleChunks.length;
  if (!enoughSample || visibleChars <= 0 || chunkCount === 0) {
    return {
      enoughSample,
      bufferedSuspected: false,
      severity: null,
      chunkCount,
      maxChunkSharePct: 0,
      burstAfterStall: false,
      reason: enoughSample ? 'empty_output' : 'sample_below_threshold',
    };
  }

  let maxChars = 0;
  for (const c of visibleChunks) {
    if (c.chars > maxChars) maxChars = c.chars;
  }
  const maxChunkShare = maxChars / visibleChars;
  const maxChunkSharePct = Math.round(maxChunkShare * 1000) / 10;

  // Burst-after-stall: strictly measures true zero-delta blackout silence (tFirstDeltaMs > 2000ms),
  // NEVER counting live streaming thinking deltas as a buffered stall.
  let charsInBurstWindow = 0;
  const burstCutoff = (tFirstVisibleMs ?? visibleChunks[0].tMs) + 120;
  for (const c of visibleChunks) {
    if (c.tMs <= burstCutoff) charsInBurstWindow += c.chars;
  }
  const burstShare = charsInBurstWindow / visibleChars;
  const burstAfterStall = (tFirstDeltaMs ?? 0) > 2000 && burstShare >= 0.85;

  const singleBlob = chunkCount === 1;
  const fewChunks = chunkCount <= 3;
  const hugeChunk = maxChunkShare >= 0.7;
  const bufferedSuspected = fewChunks || hugeChunk || burstAfterStall;

  let severity = null;
  let reason = 'smooth_stream';
  if (singleBlob) {
    severity = STATUS.FAIL;
    reason = 'single_chunk_dump';
  } else if (bufferedSuspected) {
    severity = STATUS.WARN;
    reason = burstAfterStall ? 'stall_then_burst' : hugeChunk ? 'dominant_single_chunk' : 'too_few_chunks';
  }

  return {
    enoughSample,
    bufferedSuspected,
    severity,
    chunkCount,
    maxChunkSharePct,
    burstAfterStall,
    reason,
  };
}

export async function runSpeedStreamCheck(adapter, { sessionId, apiKey = '' }) {
  try {
    const res = await adapter.sendStreamSpeed({
      prompt: SPEED_PROMPT,
      maxTokens: 1536,
      sessionId,
    });

    const visibleChars = res.visibleText.length;
    const thinkingChars = res.thinkingChars || 0;
    const reportedOutputTokens = res.usage?.outputTokens ?? null;
    const reasoningTokens = res.usage?.reasoningTokens ?? null;
    const outputTokens =
      reportedOutputTokens !== null && reportedOutputTokens > 0
        ? reportedOutputTokens
        : Math.max(0, Math.round((visibleChars + thinkingChars) / 4));
    const tokensEstimated = reportedOutputTokens === null || reportedOutputTokens <= 0;

    // Visible output tokens excluding reasoning tokens (when separable) for accurate fake-stream gating
    let visibleOutputTokens = null;
    if (reportedOutputTokens !== null && reasoningTokens !== null) {
      visibleOutputTokens = Math.max(0, reportedOutputTokens - reasoningTokens);
    } else if (reportedOutputTokens !== null && thinkingChars === 0) {
      visibleOutputTokens = reportedOutputTokens;
    }

    // Audit rule #3: tok/s starts strictly at first non-empty content/thinking delta (NOT message_start)
    const tFirstDeltaMs = res.tFirstDeltaMs !== null ? Math.round(res.tFirstDeltaMs) : null;
    const tFirstVisibleMs = res.tFirstVisibleMs !== null ? Math.round(res.tFirstVisibleMs) : null;
    const elapsedMs = Math.round(res.elapsedMs);

    const genMs =
      res.tFirstDeltaMs !== null ? Math.max(1, res.elapsedMs - res.tFirstDeltaMs) : Math.max(1, res.elapsedMs);
    const tps =
      outputTokens > 0 && res.tFirstDeltaMs !== null && genMs >= 50
        ? Math.round((outputTokens / (genMs / 1000)) * 10) / 10
        : null;

    const streamAnalysis = analyzeStreamChunks(
      res.visibleChunks || [],
      visibleChars,
      res.tFirstDeltaMs,
      res.tFirstVisibleMs,
      visibleOutputTokens,
    );

    let status = STATUS.PASS;
    let streamNoteEn = 'True streaming';
    let streamNoteZh = '真实流式';

    if (!res.isSse) {
      status = STATUS.FAIL;
      streamNoteEn = 'Fake stream (returned plain JSON despite stream:true)';
      streamNoteZh = '假流式（请求 stream:true 却返回整包 JSON）';
    } else if (visibleChars === 0 && outputTokens === 0) {
      status = STATUS.FAIL;
      streamNoteEn = 'Empty stream (0 visible characters and 0 output tokens)';
      streamNoteZh = '空流（收到 0 个可见字符且 output_tokens=0）';
    } else if (streamAnalysis.bufferedSuspected) {
      status = streamAnalysis.severity || STATUS.WARN;
      streamNoteEn = `Buffered/fake stream suspected (${streamAnalysis.chunkCount} chunks, maxChunk=${streamAnalysis.maxChunkSharePct}%)`;
      streamNoteZh = `疑似假流式/整段攒包（仅 ${streamAnalysis.chunkCount} 片，单片占比 ${streamAnalysis.maxChunkSharePct}%）`;
    } else if (!streamAnalysis.enoughSample) {
      streamNoteEn = `Streaming OK (output < ${STREAM_MIN_OUTPUT_TOKENS} tok; fake-stream guard skipped)`;
      streamNoteZh = `流式正常（输出不足 ${STREAM_MIN_OUTPUT_TOKENS} tok，不触发假流式告警）`;
    }

    const tpsText = tps !== null ? `${tps} tok/s${tokensEstimated ? ' (~est)' : ''}` : 'n/a';
    const ttftText = tFirstDeltaMs !== null ? `${tFirstDeltaMs}ms` : 'n/a';
    const visText = tFirstVisibleMs !== null ? `${tFirstVisibleMs}ms` : 'n/a';

    return {
      id: 'speed_stream',
      status,
      summaryEn: `TTFT ${ttftText} | First-text ${visText} | ${tpsText} | ${streamNoteEn}`,
      summaryZh: `首包 ${ttftText}｜首可见字 ${visText}｜均速 ${tpsText}｜${streamNoteZh}`,
      metrics: {
        protocol: adapter.protocol,
        isSse: res.isSse,
        ttftMs: tFirstDeltaMs,
        firstVisibleMs: tFirstVisibleMs,
        totalElapsedMs: elapsedMs,
        generationMs: Math.round(genMs),
        outputTokens,
        tokensEstimated,
        visibleChars,
        thinkingChars,
        tps,
        visibleChunks: streamAnalysis.chunkCount,
        maxChunkSharePct: streamAnalysis.maxChunkSharePct,
        bufferedSuspected: streamAnalysis.bufferedSuspected,
        bufferedReason: streamAnalysis.reason,
        enoughSampleForBufferedCheck: streamAnalysis.enoughSample,
      },
    };
  } catch (err) {
    return {
      id: 'speed_stream',
      status: STATUS.FAIL,
      summaryEn: `Streaming speed check failed: ${redactSecrets(err?.message || 'unknown error', apiKey)}`,
      summaryZh: `流式测速失败：${redactSecrets(err?.message || '未知错误', apiKey)}`,
      metrics: {
        protocol: adapter.protocol,
        error: redactSecrets(err?.message || 'unknown error', apiKey),
      },
    };
  }
}

import { buildLongContextHaystack, STATUS } from '../constants.mjs';
import { redactSecrets } from '../security.mjs';

export async function runLongContextCheck(adapter, { longTokens, sessionId, apiKey = '' }) {
  if (!longTokens) {
    return {
      id: 'long_context',
      status: STATUS.SKIP,
      summaryEn: 'Skipped by default (enable with --long 64k or --long 128k)',
      summaryZh: '默认跳过（可加 --long 64k 或 --long 128k 按需实测）',
      metrics: { skipped: true },
    };
  }

  const spec = buildLongContextHaystack(longTokens);
  const question = [
    `Find the [NODE-AUDIT] line in the logs above for service=${spec.needle.serviceId}.`,
    'Reply with ONLY: port=<PORT> deploy_hash=<DEPLOY_HASH>',
  ].join(' ');

  try {
    const res = await adapter.sendLongContext({
      haystack: spec.text,
      question,
      maxTokens: 64,
      sessionId,
    });

    const out = String(res.text || '');
    const portFound = out.includes(spec.needle.port);
    const hashFound = out.toLowerCase().includes(spec.needle.deployHash.toLowerCase());
    const exactRecall = portFound && hashFound;

    const reportedPromptTokens = res.usage?.promptTokens ?? null;
    const minExpectedPrompt = Math.round(spec.estimatedTokens * 0.7);
    const silentTruncation = reportedPromptTokens !== null && reportedPromptTokens < minExpectedPrompt;

    let status = STATUS.PASS;
    let summaryEn = `Recalled port+hash at ${spec.needle.depthPct}% depth (~${Math.round(spec.estimatedTokens / 1000)}k tok${reportedPromptTokens != null ? `, billed=${reportedPromptTokens}` : ''})`;
    let summaryZh = `在 ${spec.needle.depthPct}% 深度精准捞针（约 ${Math.round(spec.estimatedTokens / 1000)}k tok${reportedPromptTokens != null ? `，实测输入 ${reportedPromptTokens}` : ''}）`;

    if (!exactRecall) {
      status = STATUS.FAIL;
      summaryEn = `Needle lost at ${spec.needle.depthPct}% depth (port=${portFound}, hash=${hashFound}${reportedPromptTokens != null ? `, billed=${reportedPromptTokens} vs ~${spec.estimatedTokens}` : ''})`;
      summaryZh = `大海捞针失败（深度 ${spec.needle.depthPct}%，port=${portFound ? '命中' : '丢失'}，hash=${hashFound ? '命中' : '丢失'}${reportedPromptTokens != null ? `，实测输入 ${reportedPromptTokens} vs 约 ${spec.estimatedTokens}` : ''}）`;
    } else if (silentTruncation) {
      status = STATUS.FAIL;
      summaryEn = `Prompt truncated by relay (billed ${reportedPromptTokens} tok < expected ~${spec.estimatedTokens} tok)`;
      summaryZh = `疑似静默截断输入（上游仅计费 ${reportedPromptTokens} tok，远低于发送的约 ${spec.estimatedTokens} tok）`;
    }

    return {
      id: 'long_context',
      status,
      summaryEn,
      summaryZh,
      metrics: {
        protocol: adapter.protocol,
        targetTokens: longTokens,
        estimatedTokens: spec.estimatedTokens,
        reportedPromptTokens,
        needleDepthPct: spec.needle.depthPct,
        portFound,
        hashFound,
        silentTruncation,
        elapsedMs: Math.round(res.elapsedMs),
      },
    };
  } catch (err) {
    return {
      id: 'long_context',
      status: STATUS.FAIL,
      summaryEn: `Long-context check failed: ${redactSecrets(err?.message || 'unknown error', apiKey)}`,
      summaryZh: `长上下文实测失败：${redactSecrets(err?.message || '未知错误', apiKey)}`,
      metrics: {
        protocol: adapter.protocol,
        targetTokens: longTokens,
        error: redactSecrets(err?.message || 'unknown error', apiKey),
      },
    };
  }
}

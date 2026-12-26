import { INJECTION_PROMPT, INJECTION_THRESHOLDS, STATUS } from '../constants.mjs';
import { redactSecrets } from '../security.mjs';

export async function runInjectionCheck(adapter, { sessionId, apiKey = '' }) {
  const thresholds = INJECTION_THRESHOLDS[adapter.protocol] || INJECTION_THRESHOLDS.openai;

  try {
    const res = await adapter.sendMinimal({
      prompt: INJECTION_PROMPT,
      maxTokens: 16,
      sessionId,
    });

    const promptTokens = res.usage?.promptTokens ?? null;
    const sentInstructions = typeof res.sentInstructions === 'string' ? res.sentInstructions.trim() : null;
    const echoedInstructions = typeof res.echoedInstructions === 'string' ? res.echoedInstructions.trim() : null;
    const baselineRule = `PASS <=${thresholds.passMax} / WARN ${thresholds.passMax + 1}-${thresholds.warnMax} / FAIL >${thresholds.warnMax}`;

    // Catch relays injecting, appending, or rewriting instructions echoed on /v1/responses
    const instructionsTampered = sentInstructions
      ? Boolean(echoedInstructions && echoedInstructions !== sentInstructions)
      : Boolean(echoedInstructions && echoedInstructions.length > 20);

    if (instructionsTampered) {
      const excessTokens = promptTokens != null ? Math.max(0, promptTokens - thresholds.expectedBaseline) : null;
      const sentLen = sentInstructions ? sentInstructions.length : 0;
      return {
        id: 'injection',
        status: STATUS.FAIL,
        summaryEn: sentInstructions
          ? `instructions tampered/appended (sent ${sentLen} chars, echoed ${echoedInstructions.length} chars${promptTokens != null ? `, prompt=${promptTokens} tok` : ''})`
          : `Unexpected instructions injected (${echoedInstructions.length} chars${promptTokens != null ? `, prompt=${promptTokens} tok` : ''})`,
        summaryZh: sentInstructions
          ? `检测到 instructions 被篡改或追加（发出 ${sentLen} 字符，回显 ${echoedInstructions.length} 字符${promptTokens != null ? `，实测 ${promptTokens} tok` : ''}）`
          : `检测到未发送的隐藏 instructions 注入（${echoedInstructions.length} 字符${promptTokens != null ? `，实测 ${promptTokens} tok` : ''}）`,
        metrics: {
          protocol: adapter.protocol,
          promptTokens,
          expectedBaseline: thresholds.expectedBaseline,
          passMax: thresholds.passMax,
          warnMax: thresholds.warnMax,
          excessTokens,
          sentInstructionsLength: sentLen,
          echoedInstructionsLength: echoedInstructions.length,
          instructionsTampered: true,
          baselineRule,
          elapsedMs: Math.round(res.elapsedMs),
        },
      };
    }

    if (promptTokens === null) {
      return {
        id: 'injection',
        status: STATUS.UNKNOWN,
        summaryEn: `Usage omitted by upstream (cannot audit prompt tokens; baseline ${baselineRule})`,
        summaryZh: `上游未返回 usage 字段，无法对账（基线 ${baselineRule}）`,
        metrics: {
          protocol: adapter.protocol,
          promptTokens: null,
          expectedBaseline: thresholds.expectedBaseline,
          passMax: thresholds.passMax,
          warnMax: thresholds.warnMax,
          excessTokens: null,
          baselineRule,
          elapsedMs: Math.round(res.elapsedMs),
        },
      };
    }

    const excessTokens = Math.max(0, promptTokens - thresholds.expectedBaseline);
    let status = STATUS.PASS;
    let summaryEn = `Clean prompt (${promptTokens} tok, baseline <=${thresholds.passMax})`;
    let summaryZh = `无注入（实测 ${promptTokens} tok，基线 <=${thresholds.passMax}）`;

    if (promptTokens > thresholds.warnMax) {
      status = STATUS.FAIL;
      summaryEn = `Hidden prompt injection likely: ${promptTokens} tok (+${excessTokens} over ~${thresholds.expectedBaseline} baseline; FAIL >${thresholds.warnMax})`;
      summaryZh = `疑似偷塞隐藏提示词：实测 ${promptTokens} tok（超出正常基线约 +${excessTokens} tok，红线 >${thresholds.warnMax}）`;
    } else if (promptTokens > thresholds.passMax) {
      status = STATUS.WARN;
      summaryEn = `Elevated prompt tokens: ${promptTokens} tok (+${excessTokens} over ~${thresholds.expectedBaseline} baseline; WARN ${thresholds.passMax + 1}-${thresholds.warnMax})`;
      summaryZh = `输入偏高：实测 ${promptTokens} tok（超出正常基线约 +${excessTokens} tok，预警区间 ${thresholds.passMax + 1}-${thresholds.warnMax}）`;
    }

    return {
      id: 'injection',
      status,
      summaryEn,
      summaryZh,
      metrics: {
        protocol: adapter.protocol,
        promptTokens,
        expectedBaseline: thresholds.expectedBaseline,
        passMax: thresholds.passMax,
        warnMax: thresholds.warnMax,
        excessTokens,
        cacheReadTokens: res.usage?.cacheReadTokens ?? null,
        cacheWriteTokens: res.usage?.cacheWriteTokens ?? null,
        baselineRule,
        elapsedMs: Math.round(res.elapsedMs),
      },
    };
  } catch (err) {
    return {
      id: 'injection',
      status: STATUS.FAIL,
      summaryEn: `Request failed: ${redactSecrets(err?.message || 'unknown error', apiKey)}`,
      summaryZh: `请求失败：${redactSecrets(err?.message || '未知错误', apiKey)}`,
      metrics: {
        protocol: adapter.protocol,
        error: redactSecrets(err?.message || 'unknown error', apiKey),
      },
    };
  }
}

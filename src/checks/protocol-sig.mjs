import {
  isReasoningOpenAIModel,
  isThinkingCapableAnthropicModel,
  prefersAdaptiveThinking,
  SIGNATURE_PASS_MIN_LEN,
  SIGNATURE_WARN_MIN_LEN,
  STATUS,
  TOOL_PROMPT,
  TOOL_SCHEMA_JSON,
  TOOL_SCHEMA_NAME,
} from '../constants.mjs';
import { RelayHttpError } from '../http.mjs';
import { isStrictBase64, redactSecrets } from '../security.mjs';

const RANK = {
  [STATUS.FAIL]: 4,
  [STATUS.WARN]: 3,
  [STATUS.UNKNOWN]: 2,
  [STATUS.PASS]: 1,
  [STATUS.SKIP]: 0,
};

function mergeStatus(a, b) {
  return RANK[a] >= RANK[b] ? a : b;
}

function validateToolCalls(toolRes) {
  const calls = Array.isArray(toolRes?.nativeCalls) ? toolRes.nativeCalls : [];
  if (calls.length === 0) {
    return {
      status: STATUS.FAIL,
      detailEn: 'No native tool call returned (model replied with plain text or relay dropped tools)',
      detailZh: '未返回原生工具调用（模型退化为纯文本或中转站剥离了 tools）',
      nameMatched: false,
      schemaMatched: false,
    };
  }

  const call = calls[0];
  const nameMatched = call.name === TOOL_SCHEMA_NAME;
  const args = call.args;
  if (!nameMatched) {
    return {
      status: STATUS.FAIL,
      detailEn: `Tool name tampered ("${call.name}" != "${TOOL_SCHEMA_NAME}")`,
      detailZh: `工具名被篡改（"${call.name}" != "${TOOL_SCHEMA_NAME}"）`,
      nameMatched: false,
      schemaMatched: false,
    };
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return {
      status: STATUS.FAIL,
      detailEn: 'Tool arguments missing or invalid JSON object',
      detailZh: '工具参数缺失或不是合法 JSON 对象',
      nameMatched: true,
      schemaMatched: false,
    };
  }

  const envOk = args.env === 'prod';
  const target = args.target;
  const targetObjOk = Boolean(target && typeof target === 'object' && !Array.isArray(target));
  const serviceOk = targetObjOk && target.service === 'billing-api';
  const portsOk =
    targetObjOk &&
    Array.isArray(target.ports) &&
    target.ports.length === 2 &&
    target.ports.includes(8080) &&
    target.ports.includes(8443);
  const dryRunOk = targetObjOk && typeof target.dry_run === 'boolean' && target.dry_run === true;

  if (envOk && serviceOk && portsOk && dryRunOk) {
    return {
      status: STATUS.PASS,
      detailEn: 'Nested JSON Schema tool call intact',
      detailZh: '嵌套 JSON Schema 工具调用完整',
      nameMatched: true,
      schemaMatched: true,
    };
  }

  const issues = [];
  if (!envOk) issues.push(`env=${JSON.stringify(args.env)}`);
  if (!targetObjOk) issues.push('target not nested object');
  else {
    if (!serviceOk) issues.push(`service=${JSON.stringify(target.service)}`);
    if (!portsOk) issues.push(`ports=${JSON.stringify(target.ports)}`);
    if (!dryRunOk) issues.push(`dry_run=${JSON.stringify(target.dry_run)} (${typeof target.dry_run})`);
  }

  return {
    status: STATUS.WARN,
    detailEn: `Tool called with schema mismatch (${issues.join(', ')})`,
    detailZh: `工具已触发但嵌套参数类型/值有偏差（${issues.join(', ')}）`,
    nameMatched: true,
    schemaMatched: false,
  };
}

async function runAnthropicSignatureSubcheck(adapter, model, sessionId, apiKey) {
  // Audit rule #5: Only run thinking.signature verification on thinking-capable models
  if (!isThinkingCapableAnthropicModel(model)) {
    return {
      status: STATUS.SKIP,
      detailEn: `Thinking signature check skipped (model "${model}" not flagged as extended-thinking capable)`,
      detailZh: `跳过 thinking.signature 校验（模型 "${model}" 非思考模型）`,
      metrics: { skipped: true, reason: 'non_thinking_model' },
    };
  }

  const primaryMode = prefersAdaptiveThinking(model) ? 'adaptive' : 'enabled';
  const fallbackMode = primaryMode === 'adaptive' ? 'enabled' : 'adaptive';
  const prompt = 'Compute (17 * 23) + 19 step by step, then end with the final integer.';

  let probe;
  try {
    probe = await adapter.sendThinkingProbe({ prompt, mode: primaryMode, sessionId });
  } catch (err) {
    if (err instanceof RelayHttpError && err.status === 400) {
      probe = await adapter.sendThinkingProbe({ prompt, mode: fallbackMode, sessionId });
    } else {
      throw err;
    }
  }

  const thinkingBlocks = (probe.blocks || []).filter((b) => b.type === 'thinking');
  const sig = thinkingBlocks.map((b) => String(b.signature || '').trim()).find((s) => s.length > 0) || '';
  const base64Ok = isStrictBase64(sig);

  let status;
  let detailEn;
  let detailZh;

  if (thinkingBlocks.length === 0) {
    status = STATUS.FAIL;
    detailEn = `No thinking block returned (mode=${probe.mode}); relay may strip thinking`;
    detailZh = `未返回 thinking 块（mode=${probe.mode}），疑似被剥离`;
  } else if (!sig || !base64Ok || sig.length < SIGNATURE_WARN_MIN_LEN) {
    status = STATUS.FAIL;
    detailEn = !sig
      ? 'thinking.signature missing/empty (breaks multi-turn Claude Code tool loops; format check only, non-cryptographic)'
      : `thinking.signature invalid (${base64Ok ? `len=${sig.length} < ${SIGNATURE_WARN_MIN_LEN}` : 'not strict Base64'}; format check only, non-cryptographic)`;
    detailZh = !sig
      ? 'thinking.signature 缺失（会破坏多轮 Claude Code 工具调用；仅协议格式校验，非密码学防伪）'
      : `thinking.signature 异常（${base64Ok ? `长度仅 ${sig.length}` : '非合法 Base64'}；仅协议格式校验，非密码学防伪）`;
  } else if (sig.length < SIGNATURE_PASS_MIN_LEN) {
    status = STATUS.WARN;
    detailEn = `thinking.signature short Base64 (len=${sig.length}, expect >=${SIGNATURE_PASS_MIN_LEN}; format check only, non-cryptographic)`;
    detailZh = `thinking.signature Base64 偏短（len=${sig.length}，建议 >=${SIGNATURE_PASS_MIN_LEN}；仅协议格式校验，非密码学防伪）`;
  } else {
    status = STATUS.PASS;
    detailEn = `thinking.signature valid Base64 (len=${sig.length}, mode=${probe.mode}; wire format only, non-cryptographic)`;
    detailZh = `thinking.signature 合法 Base64（len=${sig.length}，mode=${probe.mode}；仅协议格式校验，非密码学防伪）`;
  }

  return {
    status,
    detailEn,
    detailZh,
    metrics: {
      mode: probe.mode,
      thinkingBlockCount: thinkingBlocks.length,
      signatureLength: sig.length,
      signatureValidBase64: base64Ok,
      cryptographicProof: false,
      disclaimer: 'Wire-level Base64 & length integrity check only; NOT cryptographic proof of origin.',
    },
  };
}

async function runResponsesProtocolSubcheck(adapter, model, sessionId) {
  const probe = await adapter.sendResponsesProtocolProbe({
    prompt: 'Compute 17 * 23 and reply with the integer.',
    maxTokens: 128,
    sessionId,
  });

  const reasoningTokens = probe.usage?.reasoningTokens ?? null;
  const reasoningExpected = isReasoningOpenAIModel(model);

  if (probe.sawChatCompletionsWrapper || !probe.isSse) {
    return {
      status: STATUS.FAIL,
      detailEn: probe.sawChatCompletionsWrapper
        ? 'Fake /v1/responses wrapper detected (returned chat.completions choices[])'
        : 'Relay returned non-SSE response for /v1/responses stream',
      detailZh: probe.sawChatCompletionsWrapper
        ? '检测到假 /v1/responses（实际返回 chat.completions choices[]）'
        : '/v1/responses 流式请求未返回 SSE 事件流',
      metrics: {
        isSse: probe.isSse,
        eventTypes: probe.eventTypes,
        sawChatCompletionsWrapper: probe.sawChatCompletionsWrapper,
        reasoningTokens,
      },
    };
  }

  if (!probe.sawOutputTextDelta || !probe.sawCompleted) {
    return {
      status: STATUS.FAIL,
      detailEn: `Incomplete native Responses SSE events (delta=${probe.sawOutputTextDelta}, completed=${probe.sawCompleted})`,
      detailZh: `原生 Responses SSE 事件不完整（output_text.delta=${probe.sawOutputTextDelta}，completed=${probe.sawCompleted}）`,
      metrics: {
        isSse: probe.isSse,
        eventTypes: probe.eventTypes,
        reasoningTokens,
      },
    };
  }

  const rNoteEn =
    reasoningTokens !== null
      ? `, reasoning_tokens=${reasoningTokens}`
      : reasoningExpected
        ? ', reasoning_tokens omitted'
        : '';
  const rNoteZh =
    reasoningTokens !== null
      ? `，reasoning_tokens=${reasoningTokens}`
      : reasoningExpected
        ? '，未返回 reasoning_tokens'
        : '';

  return {
    status: reasoningExpected && reasoningTokens === null ? STATUS.WARN : STATUS.PASS,
    detailEn: `Native Responses SSE intact (${probe.eventTypes.length} event types${rNoteEn})`,
    detailZh: `原生 Responses SSE 事件完整（${probe.eventTypes.length} 类事件${rNoteZh}）`,
    metrics: {
      isSse: probe.isSse,
      eventTypes: probe.eventTypes,
      sawOutputTextDelta: probe.sawOutputTextDelta,
      sawCompleted: probe.sawCompleted,
      reasoningTokens,
    },
  };
}

export async function runProtocolSignatureCheck(adapter, { model, sessionId, apiKey = '' }) {
  try {
    let protoSub;
    if (adapter.protocol === 'anthropic') {
      protoSub = await runAnthropicSignatureSubcheck(adapter, model, sessionId, apiKey);
    } else if (adapter.protocol === 'responses') {
      protoSub = await runResponsesProtocolSubcheck(adapter, model, sessionId);
    } else if (adapter.protocol === 'openai') {
      const p = await adapter.sendProtocolProbe({
        prompt: 'Reply with only: OK',
        maxTokens: 32,
        sessionId,
      });
      protoSub = {
        status: p.isSse && p.sawChoicesDelta ? STATUS.PASS : STATUS.WARN,
        detailEn:
          p.isSse && p.sawChoicesDelta
            ? `Native Chat SSE intact${p.sawReasoningField ? ' (reasoning delta observed)' : ''}`
            : 'Non-standard Chat SSE framing',
        detailZh:
          p.isSse && p.sawChoicesDelta
            ? `原生 Chat SSE 完整${p.sawReasoningField ? '（含 reasoning 增量）' : ''}`
            : 'Chat SSE 事件结构异常',
        metrics: {
          isSse: p.isSse,
          sawChoicesDelta: p.sawChoicesDelta,
          sawReasoningField: p.sawReasoningField,
          reasoningTokens: p.usage?.reasoningTokens ?? null,
        },
      };
    } else {
      const p = await adapter.sendProtocolProbe({
        prompt: 'Reply with only: OK',
        maxTokens: 32,
        sessionId,
      });
      protoSub = {
        status: p.isSse && p.sawCandidates ? STATUS.PASS : STATUS.WARN,
        detailEn:
          p.isSse && p.sawCandidates
            ? `Native Gemini /v1beta SSE intact${p.sawThoughtPart ? ' (thought parts observed)' : ''}`
            : 'Non-standard Gemini SSE framing',
        detailZh:
          p.isSse && p.sawCandidates
            ? `原生 Gemini /v1beta SSE 完整${p.sawThoughtPart ? '（含 thought 分片）' : ''}`
            : 'Gemini SSE 响应结构异常',
        metrics: {
          isSse: p.isSse,
          sawCandidates: p.sawCandidates,
          sawThoughtPart: p.sawThoughtPart,
          reasoningTokens: p.usage?.reasoningTokens ?? null,
        },
      };
    }

    const toolRaw = await adapter.sendToolCall({
      prompt: TOOL_PROMPT,
      toolName: TOOL_SCHEMA_NAME,
      toolSchema: TOOL_SCHEMA_JSON,
      sessionId,
    });
    const toolSub = validateToolCalls(toolRaw);

    const overallStatus = mergeStatus(protoSub.status, toolSub.status);

    return {
      id: 'protocol_sig',
      status: overallStatus,
      summaryEn: `${protoSub.detailEn} | Tool: ${toolSub.detailEn}`,
      summaryZh: `${protoSub.detailZh}｜工具调用：${toolSub.detailZh}`,
      metrics: {
        protocol: adapter.protocol,
        protocolCheck: {
          status: protoSub.status,
          ...protoSub.metrics,
        },
        toolCheck: {
          status: toolSub.status,
          toolName: TOOL_SCHEMA_NAME,
          nameMatched: toolSub.nameMatched,
          schemaMatched: toolSub.schemaMatched,
        },
      },
    };
  } catch (err) {
    return {
      id: 'protocol_sig',
      status: STATUS.FAIL,
      summaryEn: `Protocol/Tool check failed: ${redactSecrets(err?.message || 'unknown error', apiKey)}`,
      summaryZh: `协议/工具校验失败：${redactSecrets(err?.message || '未知错误', apiKey)}`,
      metrics: {
        protocol: adapter.protocol,
        error: redactSecrets(err?.message || 'unknown error', apiKey),
      },
    };
  }
}

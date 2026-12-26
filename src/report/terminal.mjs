import { STATUS, VERSION } from '../constants.mjs';
import { redactSecrets } from '../security.mjs';

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  cyan: '\x1b[36m',
  gray: '\x1b[90m',
};

function paint(text, code, useColor) {
  return useColor ? `${code}${text}${ANSI.reset}` : text;
}

function formatBadge(status, useColor) {
  switch (status) {
    case STATUS.PASS:
      return paint('[PASS]', ANSI.bold + ANSI.green, useColor);
    case STATUS.WARN:
      return paint('[WARN]', ANSI.bold + ANSI.yellow, useColor);
    case STATUS.FAIL:
      return paint('[FAIL]', ANSI.bold + ANSI.red, useColor);
    case STATUS.UNKNOWN:
      return paint('[UNKN]', ANSI.bold + ANSI.cyan, useColor);
    default:
      return paint('[SKIP]', ANSI.gray, useColor);
  }
}

const CHECK_TITLES = {
  injection: { en: '1. Zero-Injection Check', zh: '1. 0 注入对账' },
  cache_truth: { en: '2. Prompt Cache Truth', zh: '2. 真假 Prompt Cache 实测' },
  protocol_sig: { en: '3. Protocol & Signature', zh: '3. 原生协议与签名/工具校验' },
  speed_stream: { en: '4. Streaming & Speed', zh: '4. 真实流式与速度' },
  long_context: { en: '5. Long-Context Needle', zh: '5. 长上下文大海捞针' },
};

export function renderTerminalReport(report, { lang = 'en', noColor = false, apiKey = '' } = {}) {
  const useColor = !noColor && Boolean(process.stdout.isTTY);
  const isZh = lang === 'zh';
  const rule = '─'.repeat(72);
  const doubleRule = '═'.repeat(72);

  const lines = [];
  lines.push(paint(doubleRule, ANSI.dim, useColor));
  lines.push(
    paint(
      isZh
        ? `  llm-relay-doctor v${VERSION} · AI Coding 中转站确定性体检报告`
        : `  llm-relay-doctor v${VERSION} · Deterministic LLM Relay Audit Report`,
      ANSI.bold,
      useColor,
    ),
  );
  lines.push(paint(doubleRule, ANSI.dim, useColor));
  lines.push(
    `  ${isZh ? '目标地址: ' : 'Endpoint: '} ${report.target.endpoint}`,
  );
  lines.push(
    `  ${isZh ? '模型协议: ' : 'Target:   '} ${report.target.model}  (${report.target.protocol})`,
  );
  lines.push(
    `  ${isZh ? '凭证脱敏: ' : 'API Key:  '} ${report.target.maskedKey}  |  ${isZh ? '检测时间' : 'Checked'}: ${report.checkedAt}`,
  );
  lines.push(paint(rule, ANSI.dim, useColor));

  for (const check of report.checks) {
    const titleObj = CHECK_TITLES[check.id] || { en: check.id, zh: check.id };
    const title = isZh ? titleObj.zh : titleObj.en;
    const summary = isZh ? check.summaryZh : check.summaryEn;
    lines.push(`  ${formatBadge(check.status, useColor)}  ${paint(title, ANSI.bold, useColor)}`);
    lines.push(`          ${summary}`);
  }

  lines.push(paint(rule, ANSI.dim, useColor));

  const counts = report.summary.counts;
  const verdictLabel =
    report.summary.verdict === STATUS.FAIL
      ? paint(isZh ? '发现高危异常 (FAIL)' : 'ISSUES DETECTED (FAIL)', ANSI.bold + ANSI.red, useColor)
      : report.summary.verdict === STATUS.WARN
        ? paint(isZh ? '存在预警项 (WARN)' : 'WARNINGS FOUND (WARN)', ANSI.bold + ANSI.yellow, useColor)
        : report.summary.verdict === STATUS.UNKNOWN
          ? paint(isZh ? '部分指标不可观测 (UNKNOWN)' : 'PARTIALLY UNOBSERVABLE (UNKNOWN)', ANSI.bold + ANSI.cyan, useColor)
          : paint(isZh ? '核心确定性指标全部通过 (PASS)' : 'ALL DETERMINISTIC CHECKS PASSED (PASS)', ANSI.bold + ANSI.green, useColor);

  lines.push(`  ${isZh ? '综合结论: ' : 'Verdict:  '} ${verdictLabel}`);
  lines.push(
    `  ${isZh ? '结果统计: ' : 'Counts:   '} PASS=${counts.PASS}  WARN=${counts.WARN}  FAIL=${counts.FAIL}  UNKNOWN=${counts.UNKNOWN}  SKIP=${counts.SKIP}`,
  );
  lines.push(paint(rule, ANSI.dim, useColor));
  lines.push(
    paint(
      isZh
        ? '  边界声明: 仅审计确定性协议/计费/缓存/流式/截断指标，不做模型指纹猜测；'
        : '  Scope: Deterministic wire/billing/cache/stream audit only (no model-fingerprint guessing).',
      ANSI.dim,
      useColor,
    ),
  );
  lines.push(
    paint(
      isZh
        ? '            thinking.signature 仅校验 Base64 与长度格式完整性，非密码学防伪。'
        : '         thinking.signature checks Base64 & length format integrity only (not cryptographic proof).',
      ANSI.dim,
      useColor,
    ),
  );
  lines.push(
    paint(
      '  MIT Open Source · https://github.com/gogoapi-dev/llm-relay-doctor',
      ANSI.dim,
      useColor,
    ),
  );
  lines.push(paint(doubleRule, ANSI.dim, useColor));

  return redactSecrets(lines.join('\n'), apiKey);
}

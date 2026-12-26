#!/usr/bin/env node
import readline from 'node:readline';
import { STATUS, VERSION } from '../src/constants.mjs';
import { parseArgs, printHelp } from '../src/cli.mjs';
import { runAudit } from '../src/index.mjs';
import { renderTerminalReport } from '../src/report/terminal.mjs';
import { renderJsonReport } from '../src/report/json.mjs';
import { redactSecrets } from '../src/security.mjs';

function promptHiddenKey(promptText) {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY || !process.stderr.isTTY) {
      reject(new Error('Missing API key. Pass RELAY_API_KEY env var or --api-key.'));
      return;
    }
    process.stderr.write(promptText);
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';

    const onData = (ch) => {
      if (ch === '\u0003') {
        // Ctrl+C
        cleanup();
        process.stderr.write('\n');
        process.exit(130);
      } else if (ch === '\r' || ch === '\n') {
        cleanup();
        process.stderr.write('\n');
        resolve(value.trim());
      } else if (ch === '\u007f' || ch === '\b') {
        if (value.length > 0) value = value.slice(0, -1);
      } else {
        value += ch;
      }
    };

    const cleanup = () => {
      stdin.removeListener('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
    };

    stdin.on('data', onData);
  });
}

function confirmLongContextCost({ longTokens, model, lang }) {
  const kLabel = `${Math.round(longTokens / 1000)}k`;
  const estUsdLow = ((longTokens / 1_000_000) * 0.5).toFixed(2);
  const estUsdHigh = ((longTokens / 1_000_000) * 15).toFixed(2);

  const warning =
    lang === 'zh'
      ? [
          '',
          `⚠️  费用二次确认：已开启 --long ${kLabel} 长上下文大海捞针实测`,
          `    本次单条请求将发送约 ${longTokens.toLocaleString()} input tokens 给模型 ${model}。`,
          `    不同模型单价差异较大（约 $${estUsdLow}–$${estUsdHigh} / 次，以实际计费为准）。`,
          '',
        ].join('\n')
      : [
          '',
          `⚠️  COST CONFIRMATION: --long ${kLabel} needle-in-a-haystack test enabled`,
          `    This sends ~${longTokens.toLocaleString()} input tokens in a single request to ${model}.`,
          `    Depending on model pricing, this single check may cost ~$${estUsdLow}–$${estUsdHigh}.`,
          '',
        ].join('\n');

  process.stderr.write(warning);

  if (!process.stdin.isTTY) {
    const msg =
      lang === 'zh'
        ? '非交互终端下开启 --long 必须显式传入 --yes (-y) 确认费用，已安全中止。\n'
        : 'Running --long in non-interactive mode requires explicit --yes (-y) confirmation. Aborted.\n';
    process.stderr.write(msg);
    return Promise.resolve(false);
  }

  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stderr,
    });
    const q =
      lang === 'zh'
        ? `确认继续执行 --long ${kLabel} 并承担对应 Token 费用？[y/N] `
        : `Proceed with --long ${kLabel} test? [y/N] `;
    rl.question(q, (answer) => {
      rl.close();
      const norm = String(answer || '').trim().toLowerCase();
      resolve(norm === 'y' || norm === 'yes');
    });
  });
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2), process.env);
  } catch (err) {
    process.stderr.write(`Error: ${redactSecrets(err?.message || String(err))}\n`);
    process.stderr.write('Run with --help for usage.\n');
    process.exit(2);
  }

  if (opts.version) {
    process.stdout.write(`${VERSION}\n`);
    process.exit(0);
  }
  if (opts.help) {
    process.stdout.write(`${printHelp(opts.lang)}\n`);
    process.exit(0);
  }

  if (!opts.apiKey) {
    try {
      const promptMsg =
        opts.lang === 'zh'
          ? '请输入 API Key（隐藏输入，仅存于内存）: '
          : 'Enter API Key (hidden, memory-only): ';
      opts.apiKey = await promptHiddenKey(promptMsg);
    } catch (err) {
      process.stderr.write(`Error: ${err.message}\n`);
      process.exit(2);
    }
    if (!opts.apiKey) {
      process.stderr.write('Error: API key cannot be empty.\n');
      process.exit(2);
    }
  }

  if (opts.apiKeyFromFlag) {
    process.stderr.write(
      opts.lang === 'zh'
        ? '提示: 命令行传入 --api-key 可能留在 shell 历史中，建议优先使用环境变量 RELAY_API_KEY。\n'
        : 'Tip: Passing --api-key on the command line may remain in shell history; prefer the RELAY_API_KEY env var.\n',
    );
  }

  // Audit rule #4: Mandatory cost warning + confirmation for --long unless --yes
  if (opts.longTokens && !opts.yes) {
    const ok = await confirmLongContextCost({
      longTokens: opts.longTokens,
      model: opts.model,
      lang: opts.lang,
    });
    if (!ok) {
      process.exit(2);
    }
  }

  const stepLabels = {
    injection: opts.lang === 'zh' ? '1/5 正在执行 0 注入对账…' : '1/5 Running zero-injection check…',
    cache_truth: opts.lang === 'zh' ? '2/5 正在实测真假 Prompt Cache…' : '2/5 Running prompt cache truth check…',
    protocol_sig: opts.lang === 'zh' ? '3/5 正在校验原生协议/签名与工具调用…' : '3/5 Checking protocol, signature & tool calling…',
    speed_stream: opts.lang === 'zh' ? '4/5 正在测速与检测假流式…' : '4/5 Measuring streaming speed & chunk smoothness…',
    long_context: opts.longTokens
      ? opts.lang === 'zh'
        ? `5/5 正在执行 ${Math.round(opts.longTokens / 1000)}k 长上下文大海捞针…`
        : `5/5 Running ${Math.round(opts.longTokens / 1000)}k long-context needle test…`
      : null,
  };

  try {
    const report = await runAudit({
      ...opts,
      onProgress(stepId) {
        if (opts.json) return;
        const label = stepLabels[stepId];
        if (label) process.stderr.write(`  → ${label}\n`);
      },
    });

    if (opts.json) {
      process.stdout.write(renderJsonReport(report, opts.apiKey));
    } else {
      process.stdout.write(`\n${renderTerminalReport(report, { lang: opts.lang, noColor: opts.noColor, apiKey: opts.apiKey })}\n`);
    }

    if (report.summary.verdict === STATUS.FAIL) {
      process.exit(1);
    }
    if (opts.strict && report.summary.verdict === STATUS.WARN) {
      process.exit(2);
    }
    process.exit(0);
  } catch (err) {
    process.stderr.write(`Fatal: ${redactSecrets(err?.message || String(err), opts.apiKey)}\n`);
    process.exit(2);
  }
}

main();

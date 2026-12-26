import { PROTOCOLS, DEFAULT_CACHE_PREFIX_TOKENS, VERSION } from './constants.mjs';
import { validateBaseUrl } from './security.mjs';

export function inferProtocol(baseUrl, model) {
  const url = String(baseUrl || '').toLowerCase();
  const m = String(model || '').toLowerCase();

  if (url.includes('/v1beta') || url.includes('generativelanguage.googleapis.com')) {
    return 'gemini';
  }
  if (url.endsWith('/responses') || url.includes('/v1/responses')) {
    return 'responses';
  }
  if (url.endsWith('/messages') || url.includes('api.anthropic.com')) {
    return 'anthropic';
  }
  if (m.startsWith('claude-') || m.startsWith('anthropic/claude')) {
    return 'anthropic';
  }
  return 'openai';
}

export function parseLongSize(raw) {
  if (!raw) return null;
  const s = String(raw).trim().toLowerCase();
  const m = /^(\d+)\s*k?$/.exec(s);
  if (!m) {
    throw new Error(`Invalid --long value "${raw}". Use e.g. --long 64k or --long 128k.`);
  }
  const num = Number(m[1]);
  const tokens = s.endsWith('k') || num <= 512 ? num * 1000 : num;
  if (tokens < 8000 || tokens > 512000) {
    throw new Error(`--long size out of supported range (8k–512k): "${raw}".`);
  }
  return tokens;
}

export function printHelp(lang = 'en') {
  if (lang === 'zh') {
    return [
      `llm-relay-doctor v${VERSION} — AI Coding 中转站确定性体检仪（零依赖）`,
      '',
      '用法:',
      '  RELAY_API_KEY="sk-xxx" llm-relay-doctor --base-url <URL> --model <MODEL> [选项]',
      '',
      '常用选项:',
      '  --base-url <url>        中转站地址（或环境变量 RELAY_BASE_URL）',
      '  --api-key <key>         API Key（推荐用 RELAY_API_KEY / ANTHROPIC_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY）',
      '  --model <id>            待测模型 ID（如 claude-sonnet-5-6 / gpt-6.3-astra / deepseek-v4.1-flash-1017）',
      '  --protocol <type>       协议：anthropic | openai | responses | gemini（默认自动推断）',
      '  --cache-tokens <n>      Prompt Cache 静态前缀目标 token 数（默认 4800）',
      '  --long <size>           按需开启长上下文大海捞针（如 64k、128k，默认关闭）',
      '  --yes, -y               跳过 --long 费用二次确认（用于自动化脚本）',
      '  --json                  输出脱敏后的结构化 JSON 报告',
      '  --lang <zh|en>          报告语言（默认 zh，自动兼容中文环境）',
      '  --strict                将 WARN 也视为非零退出码（exit 2）',
      '  --no-color              禁用 ANSI 颜色输出',
      '  --timeout <ms>          单请求超时毫秒数（默认 45000）',
      '  --help, -h              显示帮助',
      '  --version, -v           显示版本号',
    ].join('\n');
  }
  return [
    `llm-relay-doctor v${VERSION} — Zero-dependency deterministic LLM relay auditor`,
    '',
    'Usage:',
    '  RELAY_API_KEY="sk-xxx" llm-relay-doctor --base-url <URL> --model <MODEL> [options]',
    '',
    'Options:',
    '  --base-url <url>        Relay base URL (or env RELAY_BASE_URL)',
    '  --api-key <key>         API Key (prefer env RELAY_API_KEY / ANTHROPIC_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY)',
    '  --model <id>            Target model ID (e.g. claude-sonnet-5-6, gpt-5.3-codex, gemini-2.5-pro)',
    '  --protocol <type>       Protocol: anthropic | openai | responses | gemini (auto-inferred by default)',
    '  --cache-tokens <n>      Static prefix token count for Prompt Cache test (default: 4800)',
    '  --long <size>           Enable opt-in long-context needle test (e.g. 64k, 128k; off by default)',
    '  --yes, -y               Skip interactive cost confirmation for --long',
    '  --json                  Output redacted structured JSON report',
    '  --lang <en|zh>          Output language (default: auto)',
    '  --strict                Exit with code 2 when any check returns WARN',
    '  --no-color              Disable ANSI colors',
    '  --timeout <ms>          Per-request timeout in ms (default: 45000)',
    '  --help, -h              Show this help message',
    '  --version, -v           Show version',
  ].join('\n');
}

export function detectDefaultLang(env = process.env) {
  const locale = String(env.LC_ALL || env.LC_MESSAGES || env.LANG || '').toLowerCase();
  return locale.includes('zh') ? 'zh' : 'en';
}

export function parseArgs(argv, env = process.env) {
  const opts = {
    baseUrl: env.RELAY_BASE_URL || env.BASE_URL || '',
    apiKey: '',
    apiKeyFromFlag: false,
    model: env.RELAY_MODEL || env.MODEL || '',
    protocol: (env.RELAY_PROTOCOL || env.PROTOCOL || '').toLowerCase(),
    cacheTokens: DEFAULT_CACHE_PREFIX_TOKENS,
    longTokens: null,
    longRaw: null,
    yes: false,
    json: false,
    lang: detectDefaultLang(env),
    strict: false,
    noColor: Boolean(env.NO_COLOR),
    timeoutMs: 45_000,
    help: false,
    version: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Option "${arg}" requires a value.`);
      i += 1;
      return argv[i];
    };

    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--version' || arg === '-v') opts.version = true;
    else if (arg === '--base-url' || arg === '-u') opts.baseUrl = next();
    else if (arg.startsWith('--base-url=')) opts.baseUrl = arg.slice('--base-url='.length);
    else if (arg === '--api-key' || arg === '-k') {
      opts.apiKey = next();
      opts.apiKeyFromFlag = true;
    } else if (arg.startsWith('--api-key=')) {
      opts.apiKey = arg.slice('--api-key='.length);
      opts.apiKeyFromFlag = true;
    }
    else if (arg === '--model' || arg === '-m') opts.model = next();
    else if (arg.startsWith('--model=')) opts.model = arg.slice('--model='.length);
    else if (arg === '--protocol' || arg === '-p') opts.protocol = next().toLowerCase();
    else if (arg.startsWith('--protocol=')) opts.protocol = arg.slice('--protocol='.length).toLowerCase();
    else if (arg === '--cache-tokens') opts.cacheTokens = Number(next());
    else if (arg.startsWith('--cache-tokens=')) opts.cacheTokens = Number(arg.slice('--cache-tokens='.length));
    else if (arg === '--long') {
      opts.longRaw = next();
      opts.longTokens = parseLongSize(opts.longRaw);
    } else if (arg.startsWith('--long=')) {
      opts.longRaw = arg.slice('--long='.length);
      opts.longTokens = parseLongSize(opts.longRaw);
    } else if (arg === '--yes' || arg === '-y') opts.yes = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--strict') opts.strict = true;
    else if (arg === '--no-color') opts.noColor = true;
    else if (arg === '--lang') {
      const l = next().toLowerCase();
      opts.lang = l.startsWith('zh') ? 'zh' : 'en';
    } else if (arg.startsWith('--lang=')) {
      const l = arg.slice('--lang='.length).toLowerCase();
      opts.lang = l.startsWith('zh') ? 'zh' : 'en';
    } else if (arg === '--timeout') opts.timeoutMs = Number(next());
    else if (arg.startsWith('--timeout=')) opts.timeoutMs = Number(arg.slice('--timeout='.length));
    else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (opts.help || opts.version) return opts;

  opts.baseUrl = validateBaseUrl(opts.baseUrl);
  if (!opts.model) {
    throw new Error('Missing --model (or RELAY_MODEL).');
  }

  if (!opts.protocol) {
    opts.protocol = inferProtocol(opts.baseUrl, opts.model);
  }
  if (!PROTOCOLS.includes(opts.protocol)) {
    throw new Error(`Unsupported --protocol "${opts.protocol}". Choose one of: ${PROTOCOLS.join(', ')}.`);
  }

  if (!opts.apiKey) {
    if (opts.protocol === 'anthropic') {
      opts.apiKey = env.RELAY_API_KEY || env.ANTHROPIC_API_KEY || env.API_KEY || '';
    } else if (opts.protocol === 'gemini') {
      opts.apiKey = env.RELAY_API_KEY || env.GEMINI_API_KEY || env.GOOGLE_API_KEY || env.API_KEY || '';
    } else {
      opts.apiKey = env.RELAY_API_KEY || env.OPENAI_API_KEY || env.API_KEY || '';
    }
  }

  if (!Number.isFinite(opts.cacheTokens) || opts.cacheTokens < 1200) {
    throw new Error('--cache-tokens must be a number >= 1200.');
  }
  if (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs < 3000) {
    throw new Error('--timeout must be >= 3000 (ms).');
  }

  return opts;
}

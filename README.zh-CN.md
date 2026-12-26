# llm-relay-doctor（AI Coding 中转站体检仪）

> 零外部依赖的确定性工程审计工具，用于体检任意第三方 **OpenAI / Anthropic / Gemini** 兼容中转站（适配 Claude Code、Codex CLI、Cursor、Cline 等开发场景）。

[English](./README.md) | 简体中文

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 18](https://img.shields.io/badge/node-%3E%3D18.0.0-brightgreen.svg)](https://nodejs.org)
[![Dependencies: 0](https://img.shields.io/badge/dependencies-0-success.svg)](./package.json)

---

## 为什么做这个工具（诚实边界声明）

市面上不少测中转站的脚本热衷于用脑筋急转弯或离线分类器猜模型真伪，但同家族小版本误判率很高，也容易被针对性规则绕过。

**本工具只做确定性工程审计，不做黑盒算命式模型指纹猜测。**

我们只测 5 项 100% 确定性、抓到就无法狡辩的硬指标：

1. **0 注入对账**：发一条无 system、无 tools 的极简 4 词提示词，精确核对上游返回的输入 token（Anthropic 合并计算 `input + cache_creation + cache_read`，防止隐藏缓存系统提示词逃逸；OpenAI Responses 同步检查响应中是否多出未发送的 `instructions`）。
2. **真假 Prompt Cache 实测**：构造约 4,800 token 的确定性静态长前缀（首行带本次随机 Nonce，保证第 1 轮必然冷写入、第 2 轮真测命中），实测第 2 轮 `cache_read_input_tokens` / `cached_tokens` 命中率、Anthropic 首轮写入与次轮读取 token、两轮 TTFT 差值，并按公开公式折算 100 轮 Coding Agent 等效账单倍率（如 `1.2x` vs `6.4x`）。
   - 上游未返回缓存字段时一律标 `UNKNOWN`，绝不误判 `FAIL`；
   - Gemini 原生隐式缓存在约 4.8k 长度下未命中仅报 `WARN` / `UNKNOWN`，不误判 `FAIL`。
3. **原生协议、思考签名与工具调用校验**：
   - **Anthropic `/v1/messages`**：仅对支持思考的模型测试，严格校验 `thinking.signature` 的 Base64 格式与长度（`>=100` PASS、`20–99` WARN、缺失或非 Base64 FAIL）。**边界声明：仅校验协议格式完整性（避免破坏 Claude Code 多轮工具链），非密码学防伪。**
   - **OpenAI `/v1/responses`**：验证真实原生 SSE 事件（`response.output_text.delta`、`response.completed`）与 `reasoning_tokens`，抓出拿 `/v1/chat/completions` 硬包一层的假 Responses 站。
   - **嵌套 JSON Schema Tool Calling**：验证原生工具块输出、工具名不被篡改、嵌套数组与布尔字段类型不被拍扁或转字符串。
4. **真实流式与吐字速度**：区分输出首包 TTFT（以首个非空内容/思考 delta 计时，不含 `message_start`）、首可见正文延迟、持续吐字速度（tok/s），并在输出达到门槛（`output_tokens >= 150` 或缺 usage 时 `>= 600` 字符）后检测假流式整段攒包（buffered stream）。OpenAI Chat 流式自动带 `stream_options: { include_usage: true }`，遇 400 自动回退重试。
5. **可选长上下文大海捞针（`--long 64k|128k`）**：默认关闭，保证常规 4 项体检总消耗只有几分钱；手动开启时会打印费用警告并要求交互确认（自动化脚本可加 `--yes`），在 15%–35% 深度埋入随机端口与部署哈希，同时校验精准召回与上游计费 `prompt_tokens` 是否被静默截断。

---

## 一行命令开跑（零安装、0 依赖）

环境要求：**Node.js >= 18**（仅用原生 `fetch` 与内置模块，无 `node_modules`）。

```bash
# 体检 Anthropic /v1/messages（Claude Code 中转站）
RELAY_API_KEY="sk-ant-xxx" npx github:gogoapi-dev/llm-relay-doctor \
  --base-url https://api.example.com \
  --model claude-sonnet-5-6 \
  --protocol anthropic \
  --lang zh

# 体检 OpenAI /v1/responses（Codex CLI 中转站）
RELAY_API_KEY="sk-xxx" npx github:gogoapi-dev/llm-relay-doctor \
  --base-url https://api.example.com/v1 \
  --model gpt-6.3-astra \
  --protocol responses \
  --lang zh

# 体检 OpenAI 兼容 /v1/chat/completions
RELAY_API_KEY="sk-xxx" npx github:gogoapi-dev/llm-relay-doctor \
  --base-url https://api.example.com/v1 \
  --model deepseek-v4.1-flash-1017 \
  --lang zh

# 体检 Gemini 原生 /v1beta（Key 严格走 x-goog-api-key 请求头，绝不拼 URL）
RELAY_API_KEY="AIza..." npx github:gogoapi-dev/llm-relay-doctor \
  --base-url https://generativelanguage.googleapis.com \
  --model gemini-2.5-pro \
  --protocol gemini \
  --lang zh

# 输出脱敏 JSON 报告方便贴论坛 / 工单
RELAY_API_KEY="sk-xxx" npx github:gogoapi-dev/llm-relay-doctor \
  --base-url https://api.example.com \
  --model claude-sonnet-5-6 \
  --json
```

也可以直接克隆运行（无需 `npm install`）：

```bash
git clone https://github.com/gogoapi-dev/llm-relay-doctor.git
cd llm-relay-doctor
RELAY_API_KEY="sk-xxx" node bin/relay-doctor.mjs --base-url https://api.example.com --model claude-sonnet-5-6 --lang zh
```

---

## 脱敏实测对比案例

### 案例 A：原生直通健康中转站

```text
════════════════════════════════════════════════════════════════════════
  llm-relay-doctor v0.1.0 · AI Coding 中转站确定性体检报告
════════════════════════════════════════════════════════════════════════
  目标地址:  https://relay-a.example/v1/messages
  模型协议:  claude-sonnet-5-6  (anthropic)
  凭证脱敏:  sk-g***9f2a  |  检测时间: 2026-12-26T02:10:15.000Z
────────────────────────────────────────────────────────────────────────
  [PASS]  1. 0 注入对账
          无注入（实测 18 tok，基线 <=35）
  [PASS]  2. 真假 Prompt Cache 实测
          真实缓存命中 96.2%（首轮写入 4816 tok，次轮命中 4816/5006 tok）｜TTFT 1920ms → 640ms｜100轮等效 1.2x
  [PASS]  3. 原生协议与签名/工具校验
          thinking.signature 合法 Base64（len=412，mode=adaptive；仅协议格式校验，非密码学防伪）｜工具调用：嵌套 JSON Schema 工具调用完整
  [PASS]  4. 真实流式与速度
          首包 612ms｜首可见字 612ms｜均速 88.4 tok/s｜真实流式
  [SKIP]  5. 长上下文大海捞针
          默认跳过（可加 --long 64k 或 --long 128k 按需实测）
────────────────────────────────────────────────────────────────────────
  综合结论:  核心确定性指标全部通过 (PASS)
  结果统计:  PASS=4  WARN=0  FAIL=0  UNKNOWN=0  SKIP=1
════════════════════════════════════════════════════════════════════════
```

### 案例 B：典型踩坑中转站（偷塞提示词 + 缓存失效 + 剥签名 + 假流式）

```text
  [FAIL]  1. 0 注入对账
          疑似偷塞隐藏提示词：实测 1420 tok（超出正常基线约 +1402 tok，红线 >120）
  [FAIL]  2. 真假 Prompt Cache 实测
          缓存未命中 0%（首轮写入 0 tok，次轮命中 0/6236 tok，疑似未透传或轮询打散）｜TTFT 2850ms → 2910ms｜100轮等效 6.4x 账单
  [FAIL]  3. 原生协议与签名/工具校验
          thinking.signature 缺失（会破坏多轮 Claude Code 工具调用；仅协议格式校验，非密码学防伪）｜工具调用：工具已触发但嵌套参数类型/值有偏差（dry_run="true" (string)）
  [FAIL]  4. 真实流式与速度
          首包 5420ms｜首可见字 5420ms｜均速 112.0 tok/s｜疑似假流式/整段攒包（仅 1 片，单片占比 100%）
```

---

## 判定基线与安全承诺

- **0 注入基线**：
  - OpenAI / Responses / Anthropic：`<= 35` PASS / `36–120` WARN / `> 120` FAIL
  - Gemini 原生：`<= 65` PASS / `66–150` WARN / `> 150` FAIL
- **Key 零泄露保障**：
  - 仅在内存中使用 API Key，不写本地文件、不上报任何遥测、不向 `--base-url` 之外的域名发请求；
  - 所有请求强制 `redirect: "manual"`，彻底阻止恶意中转站用 302 重定向偷取 `Authorization` / `x-api-key`；
  - Gemini 原生严格通过 `x-goog-api-key` 头传 Key，绝不拼入 URL query；
  - 终端报告、JSON 导出与异常片段均经过统一脱敏器，自动抹除原始 Key、URL 编码 Key、鉴权头与 query 参数。

---

## 本地校验与离线单测

```bash
npm run check
npm test
```

内置 19 项离线单测（含跨包拆断 UTF-8 与 SSE 行缓冲测试、302 重定向阻断、2.5s 推理思考不误报假流式、Responses 第 3 轮缓存冷写同步确认、Key 零泄露断言与 5 项指标边界测试）。

---

## 开源协议与维护者

MIT License，零商业绑架，欢迎用于任意第三方中转站自检或提 PR 补充更多确定性协议用例。

Maintained by [gogoapi.dev](https://gogoapi.dev) · 24h 公开实时监控：[gogoapi.dev/status](https://gogoapi.dev/status)

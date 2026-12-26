import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSseByteStream, postJson, RelayHttpError } from '../src/http.mjs';
import { isStrictBase64, redactDeep, redactSecrets } from '../src/security.mjs';
import { startMockRelay } from './mock-relay.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.resolve(__dirname, '..', 'bin', 'relay-doctor.mjs');

test('SSE parser decodes split multi-byte UTF-8 characters and split data: lines without corruption', async () => {
  // '中' = E4 B8 AD, '文' = E6 96 87, '🚀' = F0 9F 9A 80
  const payload =
    'event: content_block_delta\r\n' +
    'data: {"text":"中文🚀测试"}\r\n\r\n' +
    'data: {"text":"second-line"}\n\n';
  const fullBytes = Buffer.from(payload, 'utf8');

  // Deliberately slice into tiny 2-byte chunks so multi-byte UTF-8 chars AND "data:" lines split mid-sequence
  const tinyChunks = [];
  for (let i = 0; i < fullBytes.length; i += 2) {
    tinyChunks.push(fullBytes.subarray(i, i + 2));
  }

  const stream = Readable.from(tinyChunks);
  const events = [];
  for await (const evt of parseSseByteStream(stream)) {
    events.push(evt);
  }

  assert.equal(events.length, 2);
  assert.equal(events[0].event, 'content_block_delta');
  assert.deepEqual(JSON.parse(events[0].data), { text: '中文🚀测试' });
  assert.ok(!events[0].data.includes('\uFFFD'), 'must not contain UTF-8 replacement character');
  assert.deepEqual(JSON.parse(events[1].data), { text: 'second-line' });
});

test('HTTP client blocks 302 redirects (redirect: manual) and never leaks API key to redirect target', async () => {
  const mock = await startMockRelay({ forceRedirect: true });
  const secretKey = 'sk-secret-do-not-redirect-12345678';
  try {
    await assert.rejects(
      () =>
        postJson({
          url: `${mock.baseUrl}/v1/chat/completions`,
          headers: { Authorization: `Bearer ${secretKey}`, 'Content-Type': 'application/json' },
          body: { model: 'test', messages: [] },
          apiKey: secretKey,
        }),
      (err) => {
        assert.ok(err instanceof RelayHttpError);
        assert.equal(err.status, 302);
        assert.match(err.message, /Redirect \(302\) blocked/);
        assert.ok(!err.message.includes(secretKey), 'secret key must never appear in error');
        return true;
      },
    );
    assert.equal(mock.state.redirectFollowAttempts, 0, 'redirect target must never be requested');
  } finally {
    await mock.close();
  }
});

test('Gemini adapter sends API key strictly in x-goog-api-key header, never in URL query', async () => {
  const mock = await startMockRelay({});
  const secretKey = 'AIzaSyFakeKeyForTesting1234567890abcd';
  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      [BIN_PATH, '--base-url', mock.baseUrl, '--model', 'gemini-2.5-pro', '--protocol', 'gemini', '--json'],
      { env: { ...process.env, RELAY_API_KEY: secretKey } },
    );
    assert.ok(!stdout.includes(secretKey), 'raw key must not appear in JSON stdout');
    assert.ok(mock.state.requests.length >= 4);
    for (const r of mock.state.requests) {
      assert.equal(r.headers['x-goog-api-key'], secretKey);
      assert.ok(!r.url.includes('key='), `URL must not contain query key: ${r.url}`);
      assert.ok(!r.url.includes(secretKey), `URL must not contain secret key: ${r.url}`);
    }
  } finally {
    await mock.close();
  }
});

test('redactSecrets scrubs raw keys, URL-encoded keys, auth headers, and query params', () => {
  const key = 'sk-test+special/key=9876543210';
  const encoded = encodeURIComponent(key);
  const dirty = [
    `raw=${key}`,
    `enc=${encoded}`,
    `Authorization: Bearer ${key}`,
    `{"x-api-key": "json-quoted-secret-999", "authorization": "Bearer ${key}"}`,
    `x-api-key: another-secret-token-xyz`,
    `x-goog-api-key: AIzaSy1234567890123456789012345`,
    `https://example.com/v1?key=secret_query_val&foo=1`,
  ].join(' | ');

  const cleaned = redactSecrets(dirty, key);
  assert.ok(!cleaned.includes(key), 'raw key must be redacted');
  assert.ok(!cleaned.includes(encoded), 'URL-encoded key must be redacted');
  assert.ok(!cleaned.includes('json-quoted-secret-999'), 'JSON-quoted x-api-key must be redacted');
  assert.ok(!cleaned.includes('another-secret-token-xyz'), 'x-api-key value must be redacted');
  assert.ok(!cleaned.includes('AIzaSy1234567890123456789012345'), 'AIza key must be redacted');
  assert.ok(!cleaned.includes('secret_query_val'), 'query key must be redacted');

  const deep = redactDeep({ authorization: key, nested: { msg: `leaked ${encoded}` } }, key);
  assert.equal(deep.authorization, '[REDACTED]');
  assert.ok(!deep.nested.msg.includes(encoded));
});

test('CLI never leaks API key in stdout or stderr even when upstream echoes it in 401 error', async () => {
  const secretKey = 'sk-live+leaktest/9988776655';
  const mock = await startMockRelay({ leakKeyInError: secretKey });
  try {
    let stdout = '';
    let stderr = '';
    try {
      await execFileAsync(
        process.execPath,
        [BIN_PATH, '--base-url', mock.baseUrl, '--model', 'gpt-6.2-sol', '--protocol', 'openai', '--json'],
        { env: { ...process.env, RELAY_API_KEY: secretKey } },
      );
    } catch (err) {
      stdout = err.stdout || '';
      stderr = err.stderr || '';
    }
    const combined = `${stdout}\n${stderr}`;
    assert.ok(!combined.includes(secretKey), 'raw secret must never appear in CLI output');
    assert.ok(!combined.includes(encodeURIComponent(secretKey)), 'URL-encoded secret must never appear in CLI output');
  } finally {
    await mock.close();
  }
});

test('isStrictBase64 validates strict Base64 signatures accurately', () => {
  assert.equal(isStrictBase64(Buffer.from('hello world test').toString('base64')), true);
  assert.equal(isStrictBase64('not-valid-base64!!!'), false);
  assert.equal(isStrictBase64('abc'), false);
  assert.equal(isStrictBase64(''), false);
});

test('CLI warns on --api-key flag (preferring RELAY_API_KEY) and terminal footer omits promotional domains', async () => {
  const mock = await startMockRelay({});
  const key = 'sk-ant-flag-warn-test-9988';
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [BIN_PATH, '--base-url', mock.baseUrl, '--api-key', key, '--model', 'claude-sonnet-5-6', '--protocol', 'anthropic', '--cache-tokens', '1500', '--no-color'],
      { env: { ...process.env, RELAY_API_KEY: '', ANTHROPIC_API_KEY: '' } },
    );
    assert.match(stderr, /RELAY_API_KEY/);
    assert.ok(!stderr.includes(key), 'stderr tip must not leak key');
    assert.ok(!stdout.includes(key), 'stdout report must not leak key');
    assert.ok(!stdout.includes('gogoapi.dev'), 'terminal report footer must not contain gogoapi.dev promo link');
    assert.ok(stdout.includes('github.com/gogoapi-dev/llm-relay-doctor'));
  } finally {
    await mock.close();
  }
});

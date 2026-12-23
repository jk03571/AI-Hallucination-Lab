import { test } from 'node:test';
import assert from 'node:assert/strict';
import { requestGroq } from '../groq-client.js';

const schema = { type: 'OBJECT', properties: { ok: { type: 'BOOLEAN' } }, required: ['ok'] };
function makeRequest(fetcher) {
  const previous = globalThis.fetch;
  globalThis.fetch = fetcher;
  const usage = { requestId: 'groq-test', groqCalls: 0 };
  const gate = { acquire: async () => ({ dailyUsed: usage.groqCalls + 1, rpd: 100 }), cooldown: async () => {} };
  return {
    usage,
    run: () => requestGroq({ prompt: 'Reply in JSON', schema, purpose: 'claim-judgment', model: 'openai/gpt-oss-120b', key: 'test-key', gate, usage, parseJson: JSON.parse }),
    restore: () => { globalThis.fetch = previous; }
  };
}

test('Groq sends low reasoning and adequate output headroom', async () => {
  const mock = makeRequest(async (_url, options) => {
    const body = JSON.parse(options.body);
    assert.equal(body.reasoning_effort, 'low');
    assert.equal(body.max_completion_tokens, 8192);
    assert.equal(body.response_format.json_schema.strict, true);
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: '{"ok":true}' } }] });
  });
  try { assert.deepEqual(await mock.run(), { ok: true }); assert.equal(mock.usage.groqCalls, 1); }
  finally { mock.restore(); }
});

test('Groq retries one transient provider 502 but downgrades a rejected format only once', async () => {
  let calls = 0;
  const mock = makeRequest(async () => {
    calls++;
    return calls === 1 ? new Response('do not expose', { status: 502 }) : Response.json({ choices: [{ finish_reason: 'stop', message: { content: '{"ok":true}' } }] });
  });
  try { assert.deepEqual(await mock.run(), { ok: true }); assert.equal(calls, 2); assert.equal(mock.usage.groqCalls, 2); }
  finally { mock.restore(); }
  const bad = makeRequest(async () => new Response('secret error body', { status: 400 }));
  try { await assert.rejects(bad.run(), error => error.code === 'GROQ_BAD_REQUEST' && !error.message.includes('secret')); assert.equal(bad.usage.groqCalls, 2); }
  finally { bad.restore(); }
});

test('Groq rejects strict schema then succeeds with validated JSON object and no optional model parameters', async () => {
  let calls = 0;
  const mock = makeRequest(async (_url, options) => {
    const body = JSON.parse(options.body);
    if (++calls === 1) return Response.json({ error: { code: 'json_validate_failed', message: 'private input' } }, { status: 400 });
    assert.deepEqual(body.response_format, { type: 'json_object' });
    assert.equal(body.reasoning_effort, undefined);
    assert.equal(body.max_completion_tokens, undefined);
    assert.ok(body.messages[0].content.includes('"required":["ok"]'));
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: '{"ok":true}' } }] });
  });
  try { assert.deepEqual(await mock.run(), { ok: true }); assert.equal(mock.usage.groqCalls, 2); }
  finally { mock.restore(); }
});

test('Groq JSON fallback must still match the original schema', async () => {
  let calls = 0;
  const mock = makeRequest(async () => ++calls === 1 ?
    Response.json({ error: { code: 'json_validate_failed' } }, { status: 400 }) :
    Response.json({ choices: [{ finish_reason: 'stop', message: { content: '{"ok":"yes"}' } }] }));
  try { await assert.rejects(mock.run(), { code: 'GROQ_INVALID_RESPONSE' }); assert.equal(mock.usage.groqCalls, 2); }
  finally { mock.restore(); }
});

test('Groq oversized request is reported without repeating the same payload', async () => {
  const mock = makeRequest(async () => Response.json({ error: { message: 'private input' } }, { status: 413 }));
  try { await assert.rejects(mock.run(), { code: 'GROQ_INPUT_TOO_LARGE' }); assert.equal(mock.usage.groqCalls, 1); }
  finally { mock.restore(); }
});

test('temporary 429 with short Retry-After passes through quota gate; oversized 429 does not burn another try', async () => {
  let count = 0;
  const transient = makeRequest(async () => ++count === 1
    ? new Response('', { status: 429, headers: { 'Retry-After': '3' } })
    : Response.json({ choices: [{ finish_reason: 'stop', message: { content: '{"ok":true}' } }] }));
  try { assert.deepEqual(await transient.run(), { ok: true }); assert.equal(count, 2); }
  finally { transient.restore(); }
  const oversized = makeRequest(async () => Response.json({ error: { message: 'Request too large for model' } }, { status: 429 }));
  try { await assert.rejects(oversized.run(), { code: 'GROQ_INPUT_TOO_LARGE' }); assert.equal(oversized.usage.groqCalls, 1); }
  finally { oversized.restore(); }
});

test('the Groq cap includes retries and split attempts across one analysis', async () => {
  const mock = makeRequest(async () => assert.fail('no call after app budget'));
  mock.usage.groqCalls = 6;
  try { await assert.rejects(mock.run(), { code: 'GROQ_CALL_LIMIT' }); assert.equal(mock.usage.groqCalls, 6); }
  finally { mock.restore(); }
});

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

test('Groq retries one transient provider 502 but does not retry invalid request 400', async () => {
  let calls = 0;
  const mock = makeRequest(async () => {
    calls++;
    return calls === 1 ? new Response('do not expose', { status: 502 }) : Response.json({ choices: [{ finish_reason: 'stop', message: { content: '{"ok":true}' } }] });
  });
  try { assert.deepEqual(await mock.run(), { ok: true }); assert.equal(calls, 2); assert.equal(mock.usage.groqCalls, 2); }
  finally { mock.restore(); }
  const bad = makeRequest(async () => new Response('secret error body', { status: 400 }));
  try { await assert.rejects(bad.run(), error => error.code === 'GROQ_BAD_REQUEST' && !error.message.includes('secret')); assert.equal(bad.usage.groqCalls, 1); }
  finally { bad.restore(); }
});

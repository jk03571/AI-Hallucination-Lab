import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toGroqSchema, requestGroq } from '../groq-client.js';

const dir = await mkdtemp(join(tmpdir(), 'lab-groq-'));
process.env.GEMINI_API_KEY = 'mock-gemini';
process.env.GROQ_API_KEY = 'mock-groq';
process.env.TAVILY_API_KEY = 'mock-tavily';
process.env.GEMINI_USAGE_PATH = join(dir, 'gemini.json');
process.env.GROQ_USAGE_PATH = join(dir, 'groq.json');
process.env.GEMINI_RPM = process.env.GROQ_RPM = '600000';
process.env.GEMINI_RPD = '1';
process.env.GROQ_RPD = '100';
const { analyze } = await import('../server.js');
const originalFetch = globalThis.fetch;
after(async () => { globalThis.fetch = originalFetch; await rm(dir, { recursive: true, force: true }); });

test('schema converts nested objects without changing Gemini schema', () => {
  const original = { type: 'OBJECT', properties: { rows: { type: 'ARRAY', items: { type: 'OBJECT', properties: { n: { type: 'INTEGER' } }, required: ['n'] } } }, required: ['rows'] };
  const converted = toGroqSchema(original);
  assert.equal(converted.type, 'object');
  assert.equal(converted.additionalProperties, false);
  assert.equal(converted.properties.rows.items.additionalProperties, false);
  assert.equal(converted.properties.rows.items.properties.n.type, 'integer');
  assert.equal(original.type, 'OBJECT');
});

test('Gemini 429 switches to Groq, preserves evidence and caches results; next request skips exhausted Gemini', async () => {
  const counts = { gemini: 0, groq: 0, tavily: 0 };
  const claim = '대한민국의 수도는 서울이다.';
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    if (url.includes('generativelanguage')) {
      counts.gemini++;
      return Response.json({ error: { details: [{ quotaId: 'GenerateRequestsPerDayPerProject' }] } }, { status: 429 });
    }
    if (url.includes('tavily')) {
      counts.tavily++;
      return Response.json({ results: [{ title: 'Official source', url: 'https://example.gov/fact', content: '대한민국의 수도는 서울이다. 공식 자료로 확인한 문장입니다.', score: 0.9 }] });
    }
    assert.equal(url, 'https://api.groq.com/openai/v1/chat/completions');
    assert.equal(options.headers.Authorization, 'Bearer mock-groq');
    assert.equal(body.response_format.json_schema.strict, true);
    counts.groq++;
    const extract = body.response_format.json_schema.schema.properties.claims;
    const result = extract ? { answerType: '사실', claims: [{ claim, sourceQuote: claim, subject: '대한민국', kind: 'FACT', verificationValue: 'BOTH', factKey: claim, searchQuery: claim, requiresIdentity: false }], excludedContent: ['추가 설명.', '다른 설명.'].map(text => ({ text, reason: '인사 문구' })) } : { judgments: [{ claimIndex: 1, verdict: 'TRUE', confidence: 90, reason: '자료 일치', citations: [{ evidenceIndex: 1, quote: claim, relation: 'supporting', identityMatched: true, explanation: '직접 일치' }], correction: '' }] };
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(result) } }] });
  };
  const result = await analyze(claim);
  assert.equal(result.counts.TRUE, 1);
  assert.equal(result.model, 'openai/gpt-oss-120b');
  assert.equal(result.apiUsage.geminiCalls, 1);
  assert.equal(result.apiUsage.groqCalls, 2);
  assert.deepEqual(counts, { gemini: 1, groq: 2, tavily: 1 });
  assert.equal((await analyze(claim)).apiUsage.groqCalls, 0);
  const next = await analyze(claim + '\n추가 설명.');
  assert.equal(next.apiUsage.geminiCalls, 0);
  assert.equal(next.apiUsage.groqCalls, 2);
  assert.deepEqual(counts, { gemini: 1, groq: 4, tavily: 1 });
  delete process.env.GEMINI_API_KEY;
  assert.equal((await analyze(claim + '\n다른 설명.')).apiUsage.groqCalls, 2);
});

test('Groq 429 respects cooldown and never returns provider payload', async () => {
  const usage = { requestId: 'test', groqCalls: 0 };
  let delay;
  globalThis.fetch = async () => new Response('SECRET', { status: 429, headers: { 'Retry-After': '90' } });
  await assert.rejects(requestGroq({ prompt: 'test', schema: { type: 'OBJECT', properties: {}, required: [] }, purpose: 'claim-extraction', key: 'secret', model: 'test', usage, gate: { acquire: async () => ({ dailyUsed: 1, rpd: 100 }), cooldown: ms => { delay = ms; } }, parseJson: JSON.parse }), error => error.code === 'GROQ_RATE_LIMIT' && !error.message.includes('SECRET'));
  assert.equal(usage.groqCalls, 1);
  assert.equal(delay, 90000);
});

test('oversized Groq judgment splits without dropping claims or repeating searches', async () => {
  const facts = ['금성은 행성이다.', '목성은 행성이다.'];
  let searches = 0, judgments = 0;
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    if (url.includes('tavily')) {
      searches++;
      return Response.json({ results: [{ title: 'Official source', url: 'https://example.gov/facts', content: facts.join(' ') + ' 공식 천문학 자료로 확인한 설명입니다.', score: 0.95 }] });
    }
    assert.ok(url.includes('groq'));
    if (body.response_format.json_schema.schema.properties.claims) {
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ answerType: '사실', claims: facts.map(claim => ({ claim, sourceQuote: claim, subject: claim, kind: 'FACT', verificationValue: 'BOTH', factKey: claim, searchQuery: claim, requiresIdentity: false })), excludedContent: [] }) } }] });
    }
    judgments++;
    const prompt = body.messages.find(m => m.role === 'user').content;
    assert.ok(prompt.includes(facts.join('\n')));
    const items = JSON.parse(prompt.substring(prompt.lastIndexOf('</originalAnswer>') + '</originalAnswer>'.length).trim());
    if (items.length === 2) return new Response('', { status: 413 });
    assert.equal(items.length, 1);
    const result = { judgments: [{ claimIndex: 1, verdict: 'TRUE', confidence: 95, reason: '일치', citations: [{ evidenceIndex: 1, quote: items[0].claim, relation: 'supporting', identityMatched: true, explanation: '일치' }], correction: '' }] };
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(result) } }] });
  };
  const result = await analyze(facts.join('\n'));
  assert.equal(result.counts.TRUE, 2);
  assert.equal(result.apiUsage.groqCalls, 4);
  assert.equal(judgments, 3);
  assert.equal(searches, 2);
});

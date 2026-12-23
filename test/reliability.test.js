import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { originalCoverage } from '../source-coverage.js';
import { powerCalculation } from '../calculations.js';
import { normalizeJudgment, summarize } from '../verification.js';
import { alignJudgments, groqJudgmentPrompt } from '../judgment-batch.js';

const dir = await mkdtemp(join(tmpdir(), 'lab-reliability-'));
Object.assign(process.env, { GEMINI_API_KEY: 'mock-gemini', TAVILY_API_KEY: 'mock-tavily', GROQ_API_KEY: 'mock-groq',
  GEMINI_RPM: '600000', GROQ_RPM: '600000', GEMINI_RPD: '100', GROQ_RPD: '100',
  GEMINI_USAGE_PATH: join(dir, 'gemini.json'), GROQ_USAGE_PATH: join(dir, 'groq.json') });
const { analyze, selectClaims, isBlockedSource } = await import('../server.js');
const original = globalThis.fetch;
after(async () => { globalThis.fetch = original; await rm(dir, { recursive: true, force: true }); });
const gemini = value => Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(value) }] } }] });
const groq = value => Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(value) } }] });
const fact = claim => ({ claim, sourceQuote: claim, searchQuery: claim, factKey: claim,
  verificationValue: 'BOTH', subject: '검증 대상', kind: 'FACT', requiresIdentity: false });
function provider({ claims, excludedContent = [], judge, search, useGroq }) {
  const counts = { search: [], judge: [], groq: 0, gemini: 0 };
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    if (url.includes('tavily')) {
      counts.search.push(body.query);
      const value = search?.(body.query);
      if (value instanceof Response) return value;
      return Response.json({ results: [{ title: '기관 자료', url: 'https://example.gov/official', score: .95,
        content: value || body.query + ' 공식 문헌에 수록된 내용입니다.' }] });
    }
    const google = url.includes('generativelanguage');
    if (google) {
      counts.gemini++;
      if (body.generationConfig.responseSchema.properties.claims) return gemini({ answerType: '설명', claims, excludedContent });
      if (useGroq) return new Response('', { status: 503 });
    } else counts.groq++;
    const prompt = google ? body.contents[0].parts[0].text : body.messages.at(-1).content;
    const rows = JSON.parse(prompt.split('</originalAnswer>').at(-1));
    counts.judge.push(rows.map(row => row.claim));
    const result = judge(rows, counts.judge.length);
    if (result instanceof Response) return result;
    return (google ? gemini : groq)({ judgments: result });
  };
  return counts;
}
function yes(row) {
  return { claimIndex: row.claimIndex, verdict: 'TRUE', reason: '근거와 일치합니다.', confidence: 91, correction: '',
    citations: [{ evidenceIndex: row.evidence[0].evidenceIndex, quote: row.evidence[0].content,
      identityMatched: true, relation: 'supporting', explanation: '직접 확인했습니다.' }] };
}

test('constant power fixes false results without making any provider request', async () => {
  globalThis.fetch = async () => { throw new Error('unexpected API'); };
  for (const [input, expected] of [
    ['0.4kW에 3시간을 곱하면 12kWh이다.', '1.2kWh'],
    ['1,000W의 AI 서버가 10시간 동안 일정한 전력으로 작동하면 총 100kWh의 전기에너지를 소비한다.', '10kWh'],
    ['800W × 30분 = 4kWh', '0.4kWh'], ['0.2MW × 2h = 400Wh', '400000Wh']
  ]) {
    const result = await analyze(input);
    assert.equal(result.claims[0].claim, input);
    assert.equal(result.counts.FALSE, 1);
    assert.ok(result.verifiedAnswer.includes(expected));
    assert.equal(result.apiUsage.geminiCalls + result.apiUsage.groqCalls, 0);
  }
  assert.equal(powerCalculation('400W × 3시간 = 1.2kWh').verdict, 'TRUE');
  for (const unclear of ['일조량에 따라 0.4kW로 3시간 발전하면 12kWh일 수도 있다.', '0.4kW × 3시간 = 12kWh가 아니다.', '0.4kW × 3시간 = 12kWh?', '1W × 1분 = 0.017Wh']) assert.equal(powerCalculation(unclear), null);
});

test('do not recover a smaller number from a larger number or a signed decimal', () => {
  for (const [text, bad] of [['112kWh', '12kWh'], ['−12도', '12도'], ['0.4kW', '4kW'], ['1915년', '191']]) {
    const coverage = originalCoverage(text);
    assert.equal(coverage.find(bad), null);
    assert.equal(coverage.gaps()[0].quote, text);
  }
});

test('different values and opposite polarities survive duplicate fact keys', () => {
  const facts = ['실험은 2020년에 시작됐다.', '실험은 2021년에 시작됐다.', '실험은 2021년에 시작되지 않았다.'];
  assert.equal(selectClaims(facts.map(t => ({ ...fact(t), factKey: 'start' }))).selected.length, 3);
  assert.equal(selectClaims(Array.from({ length: 12 }, (_, i) => fact('관측 ' + i))).selected.length, 12);
});

test('contradictory citations, invented dates and corrected-then-TRUE never become verified answer text', () => {
  const quote = '1905년에 연구 결과를 발표했다.';
  const item = { id: 1, claim: '1915년에 연구 결과를 발표했다.', evidence: [{ content: quote }] };
  const citation = { quote, evidenceIndex: 1, relation: 'supporting' };
  const opposite = { ...citation, relation: 'contradicting' };
  for (const result of [
    { verdict: 'TRUE', correction: '1905년', citations: [citation] },
    { verdict: 'TRUE', citations: [citation] },
    { verdict: 'PARTIALLY_TRUE', citations: [citation, opposite] }
  ]) assert.equal(normalizeJudgment(item, result).verdict, 'UNCERTAIN');
  const result = normalizeJudgment(item, { verdict: 'FALSE', correction: '1925년에 발표했다.', citations: [opposite] });
  assert.equal(result.verdict, 'FALSE');
  assert.equal(result.correction, '');
  assert.deepEqual(summarize([result]).correctedFacts, []);
});

test('omitted year is recovered, inconsistent TRUE is revisited once, and wrong text stays out of the answer', async () => {
  const a = '달은 지구의 위성이다.', b = '아인슈타인은 **1915년**에 광전 효과를 설명했다.';
  const right = '아인슈타인은 1905년에 광전 효과를 설명했다.';
  const calls = provider({ claims: [fact(a)], excludedContent: [{ text: b, reason: '배경' }],
    search: q => q.includes('광전') ? right : null,
    judge(rows, turn) {
      if (turn === 1) return rows.map(yes);
      const row = yes(rows[0]);
      row.citations[0].relation = 'contradicting';
      return [{ ...row, verdict: 'FALSE', correction: right, reason: '연도가 다릅니다.' }];
    } });
  const result = await analyze(a + '\n' + b);
  assert.equal(result.coverageFallbackCount, 1);
  assert.deepEqual(calls.judge, [[a, b], [b]]);
  assert.equal(calls.search.length, 2);
  assert.equal(result.counts.FALSE, 1);
  assert.equal(result.verifiedAnswer, a + '\n' + right);
  assert.equal(result.claims[1].sourceQuote, b);
});

test('Gemini fallback with a missing Groq row repairs only that row and maps it back correctly', async () => {
  const facts = ['테스트 첫 번째 항목이다.', '테스트 두 번째 항목이다.', '테스트 세 번째 항목이다.'];
  const calls = provider({ claims: facts.map(fact), useGroq: true,
    judge: (rows, n) => n === 1 ? [yes(rows[2]), yes(rows[0])] : rows.map(yes) });
  const result = await analyze(facts.join(' '));
  assert.equal(calls.gemini, 2); assert.equal(calls.groq, 2);
  assert.deepEqual(calls.judge, [facts, [facts[1]]]);
  assert.equal(calls.search.length, 3);
  assert.equal(result.counts.TRUE, 3);
  assert.equal(result.verifiedAnswer, facts.join('\n'));
});

test('one search failure does not discard other results or cache a partial failure', async () => {
  const facts = ['실험실 첫 번째 기록이다.', '연결 실패 대상 문장이다.'];
  let fail = true;
  const calls = provider({ claims: facts.map(fact), search: q => q === facts[1] && fail ? new Response('', { status: 400 }) : null,
    judge: rows => rows.map(yes) });
  const first = await analyze(facts.join('\n'));
  assert.equal(first.failedCount, 1);
  assert.equal(first.unverifiedClaims, 1); assert.equal(first.rateDenominator, 1);
  assert.equal(first.verifiedAnswer, facts[0]);
  fail = false;
  const next = await analyze(facts.join('\n'));
  assert.equal(next.counts.TRUE, 2);
  assert.deepEqual(calls.search, [facts[0], facts[1], facts[1]]);
});

test('Groq refusal in second split preserves the previous batch without inventing any facts', async () => {
  const facts = ['첫 번째 관측값을 기록했다.', '두 번째 관측값은 미확정이다.'];
  const calls = provider({ claims: facts.map(fact), useGroq: true,
    judge(rows, turn) {
      if (turn === 1) return new Response('', { status: 413 });
      if (turn === 2) return rows.map(yes);
      return new Response('PRIVATE', { status: 400 });
    } });
  const result = await analyze(facts.join(' '));
  assert.equal(result.verifiedAnswer, facts[0]);
  assert.equal(result.failedCount, 1);
  assert.equal(result.claims[1].failure, 'GROQ_BAD_REQUEST');
  assert.equal(result.counts.TRUE, 1);
  assert.equal(calls.groq, 4);
  assert.ok(!JSON.stringify(result).includes('PRIVATE'));
});

test('compact requests keep the original answer, real quote offsets and every claim', () => {
  const rows = Array.from({ length: 5 }, (_, j) => ({ claimIndex: j + 1, claim: '수온 변화 ' + j, subject: '수온',
    evidence: Array.from({ length: 5 }, (_, i) => ({ evidenceIndex: i + 1, title: '관측 보고서', url: 'https://example.gov/long',
      content: '가'.repeat(1600) + '수온 변화를 조사한 관측 결과' + i + '다'.repeat(500) })) }));
  const prompt = groqJudgmentPrompt('<originalAnswer>', '입력 원문', rows);
  assert.ok(Buffer.byteLength(prompt) <= 12500);
  assert.ok(prompt.includes('입력 원문'));
  const reduced = JSON.parse(prompt.split('</originalAnswer>').at(-1));
  assert.equal(reduced.length, rows.length);
  for (const row of reduced) {
    assert.ok(row.evidence.length);
    for (const e of row.evidence) {
      assert.ok(rows[row.claimIndex - 1].evidence[e.evidenceIndex - 1].content.includes(e.content));
      assert.ok(e.content.includes('수온'));
    }
  }
  assert.deepEqual(alignJudgments([{ claimIndex: 1 }, { claimIndex: 1 }, { claimIndex: 18 }], 2), [null, null]);
});

test('ordinary blogs and forums are filtered even on custom domains', () => {
  for (const url of ['https://example.com/blog/ad', 'https://example.org/forum/ad', 'https://news.substack.com/post']) assert.equal(isBlockedSource(url), true);
  assert.equal(isBlockedSource('https://example.edu/research/paper'), false);
});

test('an equation broken up by extraction is calculated once, not treated as a corrected fact', async () => {
  const a = '400W × 3시간 = 12kWh.', b = '두 번째 문장도 확인한다.';
  const calls = provider({ claims: [fact('400W'), fact('3시간'), fact('1.2kWh'), fact(b)], judge: rows => rows.map(yes) });
  const result = await analyze(a + ' ' + b);
  assert.deepEqual(result.claims.map(x => x.claim), [a, b]);
  assert.equal(result.claims[0].verdict, 'FALSE');
  assert.match(result.verifiedAnswer, /1\.2kWh/);
  assert.deepEqual(calls.search, [b]);
});

import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';

process.env.GEMINI_API_KEY = 'test-only-gemini';
process.env.TAVILY_API_KEY = 'test-only-tavily';
const usageDir = await mkdtemp(join(tmpdir(), 'lab-usage-'));
process.env.GEMINI_USAGE_PATH = join(usageDir, 'usage.json');
process.env.GEMINI_RPM = '600000';
process.env.GEMINI_RPD = '100';
after(() => rm(usageDir, { recursive: true, force: true }));
const { analyze, selectClaims, searchTavily, isBlockedSource, server } = await import('../server.js');
const nativeFetch = globalThis.fetch;
after(() => { globalThis.fetch = nativeFetch; });
const json = value => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });
const gemini = value => json({ candidates: [{ content: { parts: [{ text: JSON.stringify(value) }] } }] });
function fixture(claim, query = claim, subject = '일반 정보') {
  return { claim, factKey: claim, verificationValue: 'MISLEADING_IF_WRONG', sourceQuote: claim, subject, kind: 'FACT', searchQuery: query, requiresIdentity: false };
}
function mockProviders(claims, { status, noEvidence = false, excludedContent = [], judge } = {}) {
  const calls = { gemini: 0, tavily: 0, requests: [] };
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    calls.requests.push(body);
    if (String(url).includes('generativelanguage')) {
      calls.gemini++;
      if (status) return new Response(JSON.stringify({ error: { message: 'This model is currently experiencing high demand.' } }), { status, headers: { 'Retry-After': '0' } });
      if (body.generationConfig.responseSchema.properties.claims) return gemini({ answerType: '일반 사실 설명', claims, excludedContent });
      const prompt = body.contents[0].parts[0].text;
      const input = JSON.parse(prompt.slice(prompt.indexOf('[{"claimIndex"')));
      return gemini({ judgments: input.map(item => judge ? judge(item, prompt) : ({ claimIndex: item.claimIndex, verdict: noEvidence ? 'FALSE' : 'TRUE', confidence: 80, reason: '검색 자료와 일치합니다.', correction: '', citations: item.evidence.length ? [{ evidenceIndex: 1, quote: item.evidence[0].content, relation: 'supporting', identityMatched: true, explanation: '제공된 자료의 일치 여부를 테스트합니다.' }] : [] })) });
    }
    assert.equal(String(url), 'https://api.tavily.com/search');
    calls.tavily++;
    assert.equal(body.include_raw_content, false);
    assert.equal(body.search_depth, 'advanced');
    assert.equal(body.max_results, 5);
    return json({ results: noEvidence ? [] : [
      { title: '공식 자료', url: `https://example.gov/data?q=${encodeURIComponent(body.query)}`, content: body.query === '제품 A 공식 사양' ? '제품 A의 무게는 120그램이며 용량은 256GB이다.' :
        body.query.includes('광전 효과') ? '아인슈타인은 1905년에 광전 효과를 설명했다. 광전 효과 연구 자료이다.' :
        `테스트용 검색 근거: ${body.query}. 자료에서 확인한 내용입니다.`, raw_content: '광고와 메뉴 원문은 사용하지 않는다', score: .9 },
      { title: '제외할 위키', url: 'https://en.wikipedia.org/wiki/Test', content: '최종 근거에 들어가면 안 되는 위키 내용입니다.', score: 1 }
    ] });
  };
  return calls;
}

test('normal verification uses two Gemini calls, shared searches and duplicate request coalescing', async () => {
  const claims = [fixture('제품 A의 무게는 120그램이다.', '제품 A 공식 사양', '제품 A'), fixture('제품 A의 용량은 256GB이다.', '제품 A 공식 사양', '제품 A')];
  const calls = mockProviders(claims, { excludedContent: [{ text: '추천합니다.', reason: '추천' }] });
  const answer = claims.map(item => item.claim).join('\n');
  const [first, duplicate] = await Promise.all([analyze(answer), analyze(answer)]);
  assert.deepEqual(first.claims, duplicate.claims);
  assert.equal(duplicate.apiUsage.shared, true);
  assert.equal(calls.gemini, 2);
  assert.equal(calls.tavily, 1);
  assert.equal(first.counts.TRUE, 2);
  assert.equal(first.claims[0].evidence.length, 1);
  assert.deepEqual(first.claims[0].supportingEvidence, [1]);
  await analyze(answer);
  assert.equal(calls.gemini, 2);
  await analyze(`${answer}\n추천합니다.`);
  assert.equal(calls.gemini, 4);
  assert.equal(calls.tavily, 1);
});
test('extraction failure skips Tavily', async () => { const calls = mockProviders([], { status: 401 }); await assert.rejects(analyze('failure')); assert.equal(calls.tavily, 0); assert.equal(calls.gemini, 1); });
test('opinions need no search or judgment and no-result search cannot establish falsehood', async () => {
  const opinions = mockProviders([], { excludedContent: [{ text: '나는 이 색깔이 좋다.', reason: '의견' }] });
  const empty = await analyze('나는 이 색깔이 좋다.');
  assert.equal(empty.totalClaims, 0);
  assert.equal(opinions.gemini, 1); assert.equal(opinions.tavily, 0);
  const claim = fixture('이름을 확인할 수 없는 연구가 발표됐다.');
  const calls = mockProviders([claim], { noEvidence: true });
  const missing = await analyze(claim.claim);
  assert.equal(calls.gemini, 1);
  assert.equal(missing.counts.UNCERTAIN, 1);
  assert.equal(missing.rateDenominator, 0);
  assert.equal(missing.correctedFacts.length, 0);
});
test('17 facts have a 12-item budget and preserve unverified tail/head facts separately', async () => {
  const claims = Array.from({ length: 17 }, (_, i) => fixture(`실험 ${i + 1}의 결과는 ${i + 10}이다.`));
  claims[16] = fixture('햇빛이 두 배 강해지면 전압과 전류도 모두 정확히 두 배가 된다.');
  claims[16].verificationValue = 'BOTH';
  const calls = mockProviders(claims);
  const result = await analyze(claims.map(item => item.claim).join('\n'));
  assert.equal(result.totalClaims, 17); assert.equal(result.verifiedClaims, 12); assert.equal(result.unverifiedClaims, 5);
  assert.equal(result.claims[16].status, 'verified');
  assert(result.claims.filter(item => item.status === 'unverified').every(item => item.verdict === null));
  assert.equal(calls.gemini, 2); assert.equal(calls.tavily, 12);
  assert.equal(result.rateDenominator, 12);
});
test('search only material facts across domains; paraphrases share a fact, distinct attributes survive', async () => {
  const cases = [
    { kind: 'DATE', conclusion: '서명만으로는 조약상 의무가 발효되지 않는다.', fact: '이 조약은 1993년에 발효됐다.', repeat: '1993년은 이 조약이 효력을 얻은 해다.', background: '조약은 외교에서 쓰인다.' },
    { kind: 'EXISTENCE', conclusion: '논문의 분석 대상은 성인 환자로 제한됐다.', fact: '이 연구팀은 해당 임상 논문을 발표했다.', repeat: '해당 임상 논문을 낸 곳은 이 연구팀이다.', background: '연구자들은 논문을 읽는다.' },
    { kind: 'DEFINITION', conclusion: '신청 기한은 접수 후 영업일 기준 닷새다.', fact: '이 규정의 영업일에는 토요일이 포함된다.', repeat: '토요일도 이 규정상 영업일이다.', background: '규정에는 여러 조항이 있다.' },
    { kind: 'QUOTATION', conclusion: '위원회는 본회의 표결을 연기했다.', fact: '위원장은 회의에서 “보류한다”고 말했다.', repeat: '회의 당시 위원장의 발언은 “보류한다”였다.', background: '회의 전에는 회의실을 준비한다.' }
  ];
  for (const { kind, conclusion, fact, repeat, background } of cases) {
    const detail = { ...fixture(fact), kind };
    const core = { ...fixture(conclusion), verificationValue: 'CONCLUSION' };
    const duplicated = { ...fixture(repeat), factKey: detail.factKey };
    const context = { ...fixture(background), verificationValue: 'BACKGROUND' };
    const calls = mockProviders([context, detail, duplicated, core], { excludedContent: [{ text: '나는 그 점이 마음에 든다.', reason: '의견' }] });
    const result = await analyze([background, fact, repeat, core.claim, '나는 그 점이 마음에 든다.'].join(' '));
    assert.deepEqual(calls.requests.filter(body => body.query).map(body => body.query), [fact, core.claim]);
    assert.equal(result.totalClaims, 3);
    assert.equal(result.verifiedClaims, 2);
    assert.equal(result.claims[0].status, 'unverified');
  }
});
test('background-only extraction makes no search or judgment call', async () => {
  const item = { ...fixture('전시 안내 책자는 3개 단락으로 구성되어 있다.'), verificationValue: 'BACKGROUND' };
  const calls = mockProviders([item]);
  const result = await analyze(item.claim);
  assert.equal(calls.tavily, 0); assert.equal(calls.gemini, 1);
  assert.equal(result.verifiedClaims, 0); assert.equal(result.unverifiedClaims, 1);
});
test('original wording survives correction during extraction and omitted Markdown date is checked', async () => {
  const original = '0.4kW로 3시간 발전하면 12kWh를 생산한다.';
  const omitted = '아인슈타인은 **1915년**에 광전 효과를 설명했다.';
  const answer = `${original}\n${omitted}`;
  const calls = mockProviders([{ ...fixture(original), claim: '0.4kW로 3시간 발전하면 1.2kWh를 생산한다.' }], {
    judge(item, prompt) {
      assert.ok(prompt.includes(answer));
      assert.equal(item.claim, item.sourceQuote);
      assert.ok([original, omitted].includes(item.claim));
      return { claimIndex: item.claimIndex, verdict: 'FALSE', confidence: 90, reason: '원문이 근거와 모순됨', correction: item.claim === original ? '1.2kWh' : '1905년', citations: [{ evidenceIndex: 1, quote: item.evidence[0].content, relation: 'contradicting', identityMatched: true }] };
    }
  });
  const result = await analyze(answer);
  assert.deepEqual(result.claims.map(item => item.claim), [original, omitted]);
  assert.equal(result.counts.FALSE, 2);
  assert.equal(result.coverageFallbackCount, 1);
  assert.equal(calls.gemini, 2);
  assert.equal(calls.tavily, 1); // Only the historical fact needs a search.
  assert.equal(result.claims[0].method, 'calculation');
  assert.match(result.claims[0].correction, /1\.2kWh/);
  assert.equal(result.claims[1].correction, '1905년');
});
test('format-stripped quotes resolve to actual original spans, including a missing clause', async () => {
  const claim = '아인슈타인은 1915년에 광전 효과를 설명했고,';
  const answer = '아인슈타인은 **1915년**에 광전 효과를 설명했고, 노벨 화학상을 받았다.';
  const calls = mockProviders([fixture(claim)]);
  const result = await analyze(answer);
  assert.equal(result.claims[0].claim, '아인슈타인은 **1915년**에 광전 효과를 설명했고,');
  assert.equal(result.claims[1].claim, '노벨 화학상을 받았다.');
  assert.equal(result.coverageFallbackCount, 1);
  // The mock labels a 1905 source as supporting 1915 twice. Do not accept it.
  assert.equal(calls.gemini, 3);
  assert.equal(result.claims[0].verdict, 'UNCERTAIN');
  assert.doesNotMatch(result.verifiedAnswer, /1915/);
});
test('blocked domains including subdomains are excluded; concurrent search uses one request', async () => {
  for (const url of ['https://abc.blog.naver.com/a', 'https://example.tistory.com/a', 'https://en.wikipedia.org/a', 'https://cafe.daum.net/a']) assert.equal(isBlockedSource(url), true);
  const calls = mockProviders([]);
  const [a, b] = await Promise.all([searchTavily('동시 검색 테스트'), searchTavily('동시 검색 테스트')]);
  assert.deepEqual(a, b); assert.equal(calls.tavily, 1);
  assert.equal(a.length, 1); assert.doesNotMatch(a[0].content, /광고/);
});
test('HTTP endpoint preserves success/errors and serves no server secrets', async () => {
  const claim = fixture('독립 HTTP 검증 항목이다.'); mockProviders([claim]);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const response = await nativeFetch(`${base}/api/verify`, { method: 'POST', body: JSON.stringify({ text: claim.claim }) });
    assert.equal(response.status, 200); assert.equal((await response.json()).totalClaims, 1);
    for (const [body, status] of [['invalid-json', 400], ['{}', 400], [JSON.stringify({ text: 'x'.repeat(16001) }), 413]]) {
      const failed = await nativeFetch(`${base}/api/verify`, { method: 'POST', body });
      assert.equal(failed.status, status); const error = await failed.json(); assert(error.error && error.code);
    }
    for (const path of ['.env', 'server.js', 'verification.js', 'test/server.test.js']) assert.equal((await nativeFetch(`${base}/${path}`)).status, 404);
    for (const path of ['', 'app.js', 'style.css', 'history.js']) {
      const response = await nativeFetch(`${base}/${path}`); assert.equal(response.status, 200);
      assert.doesNotMatch(await response.text(), /test-only-gemini|test-only-tavily/);
    }
  } finally { await new Promise(resolve => server.close(resolve)); }
});

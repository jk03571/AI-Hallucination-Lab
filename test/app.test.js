import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

test('button and in-flight guard allow one fetch and recover after failure', async () => {
  const nodes = new Map();
  const node = key => {
    if (!nodes.has(key)) nodes.set(key, { value: 'test fact', textContent: '', disabled: false, style: {}, classList: { add() {}, remove() {}, toggle() {} }, querySelector: sub => node(key + sub), addEventListener() {} });
    return nodes.get(key);
  };
  let resolveFetch, calls = 0;
  const context = vm.createContext({ document: { querySelector: node, querySelectorAll: () => [] }, historyEnabled: () => false, listHistory: async () => [], clearTimeout() {}, setTimeout() {}, setupLogs: () => ({ connect: async () => 'test-log-id' }), console: { info() {} }, setInterval: () => 1, clearInterval() {}, fetch: () => { calls++; return new Promise(resolve => { resolveFetch = resolve; }); } });
  vm.runInContext((await readFile(new URL('../app.js', import.meta.url), 'utf8')).replace(/^import .*;\r?\n/gm, ''), context);
  const first = vm.runInContext('runVerification()', context);
  await vm.runInContext('runVerification()', context);
  assert.equal(calls, 1); assert.equal(node('#verify-button').disabled, true);
  resolveFetch({ ok: false, json: async () => ({ error: 'rate limited', apiUsage: { geminiCalls: 3, geminiRetries: 2 } }) });
  await first;
  assert.equal(node('#verify-button').disabled, false);
  assert.match(node('#error-message').textContent, /rate limited/);
});

test('all eight example choices populate the input and update count without an API call', async () => {
  const nodes = new Map();
  let calls = 0;
  const node = key => {
    if (!nodes.has(key)) {
      const listeners = {};
      nodes.set(key, { value: '', textContent: '', disabled: false, open: false, focused: false,
        classList: { add() {}, remove() {}, toggle() {} }, querySelector: sub => node(key + sub),
        addEventListener(type, fn) { listeners[type] = fn; },
        dispatchEvent(event) { listeners[event.type]?.(event); },
        showModal() { this.open = true; }, close() { this.open = false; }, focus() { this.focused = true; }
      });
    }
    return nodes.get(key);
  };
  const context = vm.createContext({ document: { querySelector: node, querySelectorAll: () => [] },
    Event: class { constructor(type) { this.type = type; } }, historyEnabled: () => false, listHistory: async () => [],
    setupLogs: () => ({ connect: async () => 'never-called' }), fetch: () => { calls++; throw new Error('unexpected API call'); } });
  vm.runInContext((await readFile(new URL('../app.js', import.meta.url), 'utf8')).replace(/^import .*;\r?\n/gm, ''), context);
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  const keys = [...html.matchAll(/data-example="([a-z]+)"/g)].map(match => match[1]);
  assert.equal(new Set(keys).size, 8);
  const values = new Set();
  for (const key of keys) {
    node('#example-button').dispatchEvent({ type: 'click' });
    assert.equal(node('#example-dialog').open, true);
    node('#example-dialog').dispatchEvent({ type: 'click', target: { closest: () => ({ dataset: { example: key } }) } });
    const input = node('#answer-input'); values.add(input.value);
    assert(input.value.length > 100);
    assert.equal(node('#character-count').textContent, `${input.value.length.toLocaleString()} / 16,000`);
    assert.equal(input.focused, true);
    assert.equal(node('#example-dialog').open, false);
  }
  assert.equal(values.size, 8);
  assert.equal(calls, 0);
  vm.runInContext('verificationInFlight = true', context);
  node('#example-button').dispatchEvent({ type: 'click' });
  assert.equal(node('#example-dialog').open, false);
});


test('answer panel distinguishes original from correction, copies verified sentences only and tolerates unavailable logs', async () => {
  const nodes = new Map();
  const node = key => {
    if (!nodes.has(key)) nodes.set(key, { value: 'wrong text', textContent: '', disabled: false, style: {}, handlers: {},
      classList: { add() {}, remove() {}, toggle() {} }, querySelector: node, scrollIntoView() {},
      addEventListener(type, fn) { this.handlers[type] = fn; } });
    return nodes.get(key);
  };
  const data = { failedCount: 1, counts: { TRUE: 1, FALSE: 1, PARTIALLY_TRUE: 0, UNCERTAIN: 1 },
    correctedFacts: [{ claimId: 1, text: '확인된 사실' }, { claimId: 2, text: '수정한 문장' }],
    claims: [{ id: 1, claim: '확인된 사실', status: 'verified', verdict: 'TRUE' },
      { id: 2, claim: '<img src=x> 잘못된 원문', status: 'verified', verdict: 'FALSE', correction: '수정한 문장' },
      { id: 3, claim: '근거 없음', status: 'verified', verdict: 'UNCERTAIN' },
      { id: 4, claim: '미검증 원문', status: 'unverified', failure: 'GROQ_ERROR' }] };
  let copied, calls = 0;
  const context = vm.createContext({ document: { querySelector: node, querySelectorAll: () => [] },
    historyEnabled: () => false, listHistory: async () => [], setTimeout() {}, clearTimeout() {},
    setupLogs: () => ({ connect: async () => { throw new Error('SSE unavailable'); } }),
    navigator: { clipboard: { writeText: async text => { copied = text; } } },
    fetch: async (_, opts) => { calls++; assert.deepEqual(JSON.parse(opts.body), { text: 'wrong text' }); return { ok: true, json: async () => data }; }
  });
  vm.runInContext((await readFile(new URL('../app.js', import.meta.url), 'utf8')).replace(/^import .*;\r?\n/gm, ''), context);
  await vm.runInContext('runVerification()', context);
  assert.equal(calls, 1);
  const html = node('#results').innerHTML;
  assert.match(html, /검증을 반영한 답변/);
  assert.match(html, /수정 2/);
  assert.match(html, /답변에서 제외한 항목 2건/);
  assert.match(html, /입력 원문 · &lt;img/);
  assert.doesNotMatch(html, /<img src=x>/);
  assert.match(html, /검증 중 1건을 처리하지 못했습니다/);
  await node('#copy-answer').handlers.click();
  assert.equal(copied, '확인된 사실\n수정한 문장');
});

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


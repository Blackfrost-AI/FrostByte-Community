import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';

const A = `c_${'a'.repeat(22)}`;
const B = `c_${'b'.repeat(22)}`;
const STREAM = 's_original_stream';
const OTHER_STREAM = 's_other_stream';
const EXPIRES = Date.now() + 60_000;
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve, reject; const promise = new Promise((res, rej) => { resolve = res; reject = rej; }); return { promise, resolve, reject }; };

class Element {
  constructor(id = '', tag = 'div') {
    this.id = id; this.tagName = tag.toUpperCase(); this.children = []; this.parentNode = null;
    this.listeners = new Map(); this.attributes = new Map(); this.className = ''; this.textContent = '';
    this.hidden = false; this.disabled = false; this.value = ''; this.isConnected = true;
    this.scrollTop = 0; this.scrollHeight = 0; this.selectedOptions = [];
  }
  append(...nodes) { for (const node of nodes) { node.parentNode = this; this.children.push(node); } }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  addEventListener(type, listener) { const rows = this.listeners.get(type) || []; rows.push(listener); this.listeners.set(type, rows); }
  async click() { for (const listener of this.listeners.get('click') || []) await listener({ preventDefault() {} }); }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  focus() {}
  remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(child => child !== this); this.parentNode = null; this.isConnected = false; }
  insertBefore(node, before) { const index = this.children.indexOf(before); node.parentNode = this; this.children.splice(index < 0 ? this.children.length : index, 0, node); }
  querySelector(selector) {
    const className = selector.startsWith('.') ? selector.slice(1) : null;
    for (const child of this.children) {
      if (className && child.className.split(/\s+/).includes(className)) return child;
      const nested = child.querySelector?.(selector); if (nested) return nested;
    }
    return null;
  }
}

async function fixture(t, { historyA, historyB } = {}) {
  const ids = ['assistant-panel', 'assistant-toggle', 'assistant-model-select', 'assistant-messages', 'assistant-input', 'assistant-send', 'assistant-stop', 'assistant-error', 'assistant-model-state', 'assistant-clear', 'assistant-history', 'assistant-new', 'assistant-close', 'assistant-refresh'];
  const elements = new Map(ids.map(id => [id, new Element(id)]));
  elements.get('assistant-panel').hidden = true;
  elements.get('assistant-stop').hidden = true;
  elements.get('assistant-error').hidden = true;
  const document = { getElementById: id => elements.get(id) || null, createElement: tag => new Element('', tag) };
  const calls = { cancel: [], clear: 0, confirm: 0, history: [] };
  const records = {
    [A]: historyA || { id: A, messages: [], model: '', pendingCancels: [{ stream: STREAM, expiresAt: EXPIRES }] },
    [B]: historyB || { id: B, messages: [], model: '' },
  };
  const bridge = {
    runtimeModels: async () => ({ devices: [] }),
    runtimeConversations: async () => [],
    runtimeNew: async () => ({ id: B, messages: [], model: '' }),
    runtimeHistory: async id => { calls.history.push(id); return structuredClone(records[id]); },
    runtimeClear: async () => { calls.clear += 1; },
    chatStream: async () => ({ response: '' }),
    chatCancel: async input => { calls.cancel.push(structuredClone(input)); return { status: 'confirmed', ...input }; },
    onRuntimeEvent: () => () => {},
  };
  const window = { frostbyte: bridge, confirm: () => { calls.confirm += 1; return true; } };
  const context = vm.createContext({ window, document, console });
  let source = await fs.readFile(new URL('../src/renderer/assistant.js', import.meta.url), 'utf8');
  source = source.replace('export function initAssistant()', 'function initAssistant()');
  source += `\nglobalThis.__assistant = {
    initAssistant, loadHistory, setGenerating, handleEvent, sendMessage, close, discover,
    rememberPending, renderCancelState, pendingCancels,
    get current() { return current; }, get generating() { return generating; },
    get activeStream() { return activeStream; }, get cancelWarning() { return cancelWarning; },
    setCurrent(value) { current = value; },
    setCatalog(value) { catalog = value; },
    setActiveStream(value) { activeStream = value; },
  };`;
  vm.runInContext(source, context);
  const api = context.__assistant;
  api.initAssistant();
  t.after(() => { for (const element of elements.values()) element.remove(); });
  return { api, bridge, calls, elements, records, stop: elements.get('assistant-stop'), clear: elements.get('assistant-clear'), error: elements.get('assistant-error'), input: elements.get('assistant-input'), select: elements.get('assistant-model-select') };
}

const modelCatalog = { devices: [{ id: 'local', name: 'Local', models: [{ id: `m_${'a'.repeat(32)}`, name: 'fixture', provider: 'ollama', state: 'ready' }] }] };

test('send finally with generating=false preserves pending affordance through history reload, switching, and close', async t => {
  const context = await fixture(t);
  const { api, bridge, calls, stop, clear, input, select } = context;
  api.setCurrent(structuredClone(context.records[A]));
  api.setCatalog(modelCatalog);
  select.value = modelCatalog.devices[0].models[0].id;
  input.value = 'Hello';
  const chat = deferred();
  bridge.chatStream = () => chat.promise;
  const sending = api.sendMessage();
  assert.equal(api.generating, true);
  api.handleEvent({ type: 'start', conversationId: A, stream: STREAM });
  api.handleEvent({ type: 'pending-cancel', conversationId: A, stream: STREAM, expiresAt: EXPIRES });
  chat.resolve({ conversationId: A, response: '' });
  await sending;
  assert.equal(api.generating, false);
  assert.equal(api.pendingCancels.has(`${A}\0${STREAM}`), true);
  assert.equal(stop.hidden, false);
  assert.equal(stop.textContent, 'Retry remote stop');
  assert.equal(clear.disabled, true);

  await api.loadHistory(A);
  assert.equal(stop.hidden, false, 'history reload restores the same exact intent');
  await api.loadHistory(B);
  assert.equal(api.pendingCancels.has(`${A}\0${STREAM}`), true, 'switching does not erase background intent');
  assert.equal(stop.hidden, true, 'another conversation does not inherit the retry button');
  assert.equal(clear.disabled, true);
  await api.close();
  assert.equal(calls.cancel.length, 0, 'closing a non-generating conversation never retries');
  await api.loadHistory(A);
  assert.equal(stop.hidden, false);
  assert.equal(calls.cancel.length, 0, 'history switching never automatically retries');
});

test('retry click uses stored conversation/stream, disables in flight, and retains retryable intent', async t => {
  const context = await fixture(t);
  const { api, bridge, calls, stop } = context;
  api.setCurrent(structuredClone(context.records[A]));
  api.rememberPending(A, STREAM, EXPIRES);
  api.renderCancelState();
  const attempt = deferred();
  bridge.chatCancel = input => { calls.cancel.push(structuredClone(input)); return attempt.promise; };
  await stop.click();
  await tick();
  assert.deepEqual(calls.cancel, [{ conversationId: A, stream: STREAM }]);
  assert.equal(stop.disabled, true);
  assert.equal(stop.textContent, 'Retry remote stop');
  attempt.resolve({ status: 'retry-required', reason: 'transport', conversationId: A, stream: STREAM, expiresAt: EXPIRES });
  await tick(); await tick();
  assert.equal(api.pendingCancels.has(`${A}\0${STREAM}`), true);
  assert.equal(stop.hidden, false);
  assert.equal(stop.disabled, false);
  assert.match(context.error.textContent, /Remote stop is unconfirmed/);
});

test('confirmed acknowledgement clears intent without claiming generation terminated', async t => {
  const context = await fixture(t);
  const { api, calls, stop } = context;
  api.setCurrent(structuredClone(context.records[A]));
  api.rememberPending(A, STREAM, EXPIRES);
  api.renderCancelState();
  await stop.click(); await tick(); await tick();
  assert.deepEqual(calls.cancel, [{ conversationId: A, stream: STREAM }]);
  assert.equal(api.pendingCancels.size, 0);
  assert.equal(stop.hidden, true);
  assert.match(context.error.textContent, /Remote cancel acknowledged/);
  assert.match(context.error.textContent, /termination is not confirmed/);
  assert.doesNotMatch(context.error.textContent, /generation stopped/i);
});

test('stale and device-changed outcomes clear only exact intent and show manual-check warning', async t => {
  for (const code of ['FROSTBYTE_ASSISTANT_CANCEL_STALE', 'FROSTBYTE_ASSISTANT_DEVICE_CHANGED']) {
    const context = await fixture(t);
    const { api, bridge, stop } = context;
    api.setCurrent(structuredClone(context.records[A]));
    api.rememberPending(A, STREAM, EXPIRES);
    api.rememberPending(A, OTHER_STREAM, EXPIRES);
    // Make the oldest matching record the one selected by the renderer.
    api.pendingCancels.delete(`${A}\0${OTHER_STREAM}`);
    api.renderCancelState();
    bridge.chatCancel = async () => { throw Object.assign(new Error('coded failure'), { code }); };
    await stop.click(); await tick(); await tick();
    assert.equal(api.pendingCancels.has(`${A}\0${STREAM}`), false);
    assert.equal(stop.hidden, true);
    assert.equal(context.error.textContent, 'Remote stop unconfirmed—check the device manually.');
  }
});

test('history omission without an event removes exact intent and shows manual-check staleness', async t => {
  const context = await fixture(t);
  const { api } = context;
  api.setCurrent(structuredClone(context.records[A]));
  api.rememberPending(A, STREAM, EXPIRES);
  api.renderCancelState();
  context.records[A] = { id: A, messages: [], model: '' };
  await api.loadHistory(A);
  assert.equal(api.pendingCancels.has(`${A}\0${STREAM}`), false);
  assert.equal(context.error.textContent, 'Remote stop unconfirmed—check the device manually.');
  assert.equal(context.elements.get('assistant-model-state').textContent, 'Remote stop needs attention');
  assert.equal(context.stop.hidden, true);
});

test('late pending event cannot leave a Ready status beside an unconfirmed warning', async t => {
  const context = await fixture(t);
  const { api } = context;
  api.setCurrent(structuredClone(context.records[B]));
  api.setGenerating(false);
  context.elements.get('assistant-model-state').textContent = 'Ready · models stay auto-discovered';
  api.handleEvent({ type: 'pending-cancel', conversationId: A, stream: STREAM, expiresAt: EXPIRES });
  assert.equal(context.elements.get('assistant-model-state').textContent, 'Remote stop needs attention');
  assert.equal(api.pendingCancels.has(`${A}\0${STREAM}`), true);
  assert.match(context.error.textContent, /Remote stop is unconfirmed/);
});

test('discovery completion cannot overwrite a newer pending-cancel attention status', async t => {
  const context = await fixture(t);
  const { api, bridge } = context;
  const discovery = deferred();
  bridge.runtimeModels = () => discovery.promise;
  const discovering = api.discover();
  await tick();
  api.handleEvent({ type: 'pending-cancel', conversationId: A, stream: STREAM, expiresAt: EXPIRES });
  assert.equal(context.elements.get('assistant-model-state').textContent, 'Remote stop needs attention');
  discovery.resolve({ devices: [] });
  await discovering;
  assert.equal(context.elements.get('assistant-model-state').textContent, 'Remote stop needs attention');
  assert.match(context.error.textContent, /Remote stop is unconfirmed/);
  assert.equal(api.pendingCancels.has(`${A}\0${STREAM}`), true);
});

test('Clear All is rejected locally while any exact deferred intent exists', async t => {
  const context = await fixture(t);
  const { api, calls, clear } = context;
  api.setCurrent(structuredClone(context.records[B]));
  api.rememberPending(A, STREAM, EXPIRES); // Background conversation still blocks Clear All.
  api.renderCancelState();
  assert.equal(clear.disabled, true);
  await clear.click();
  assert.equal(calls.confirm, 0);
  assert.equal(calls.clear, 0);
  assert.match(context.error.textContent, /Clear All is unavailable/);
  assert.equal(api.pendingCancels.has(`${A}\0${STREAM}`), true);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { registerHooks } from 'node:module';
import { setNetworkActivityPolicy, assertNetworkWorkAllowed } from '../src/main/torrent-policy.js';
import { AssistantService, DEFERRED_CANCEL_LIMIT, DEFERRED_CANCEL_TTL_MS, ASSISTANT_CANCEL_STALE, ASSISTANT_DEVICE_CHANGED } from '../src/main/assistant-service.js';

const DEVICE_ID = 'paired-device';
const MODEL = {
  id: `m_${'b'.repeat(32)}`, name: 'fixture-chat', deviceId: DEVICE_ID, provider: 'vllm',
  state: 'ready', capabilities: ['chat'], contextChars: 32000,
};
const POLICY_ERROR = () => Object.assign(new Error('Network migration is required.'), { code: 'FROSTBYTE_NETWORK_MIGRATION_REQUIRED' });
const allowNetwork = () => setNetworkActivityPolicy(() => ({ migration: false, restart: false }));
const blockNetwork = () => setNetworkActivityPolicy(() => ({ migration: true, restart: false }));
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve, reject; const promise = new Promise((res, rej) => { resolve = res; reject = rej; }); return { promise, resolve, reject }; };

let activeDirectory = '';
let transport = null;
globalThis.__frostbyteAssistantTest = {
  get activeDirectory() { return activeDirectory; },
  get transport() { return transport; },
};
const moduleSource = source => `data:text/javascript,${encodeURIComponent(source)}`;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return {
      shortCircuit: true,
      url: moduleSource(`export const app = { getPath: () => globalThis.__frostbyteAssistantTest.activeDirectory };
        export const ipcMain = { handle: () => {} };`),
    };
    if (specifier === './llama-runtime.js' && context.parentURL?.endsWith('/src/main/assistant.js')) return {
      shortCircuit: true,
      url: moduleSource(`export class ManagedLlamaRuntime { stop() {} status() { return { available: false }; } }
        export const llamaManifestRoot = () => '';
        export const verifyLlamaRuntime = async () => true;`),
    };
    if (specifier === './spark.js' && context.parentURL?.endsWith('/src/main/assistant.js')) return {
      shortCircuit: true,
      url: moduleSource(`export const sparkRequest = (profile, request, options) => globalThis.__frostbyteAssistantTest.transport.request(profile, request, options);`),
    };
    return nextResolve(specifier, context);
  },
});
const { registerAssistant } = await import('../src/main/assistant.js');

test.afterEach(() => setNetworkActivityPolicy());

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(process.cwd(), '.assistant-deferred-test-'));
  activeDirectory = directory;
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  allowNetwork();
  const calls = [];
  const events = [];
  const handlers = new Map();
  const started = deferred();
  const state = {
    calls, events, handlers, started,
    holdStart: false,
    cancelResponse: { cancelled: true },
    cancelGate: null,
    digest: 'approval-a',
    deviceExists: true,
    profileError: null,
    onProfile: null,
    onCancel: null,
    profileCalls: 0,
    releaseStart: null,
  };
  transport = {
    async request(profile, request, options = {}) {
      assertNetworkWorkAllowed();
      calls.push({ profile, request: structuredClone(request), timeout: options.timeout });
      if (request.action === 'assistant:chat:start') {
        options.onOutput?.(Buffer.from(JSON.stringify({ stream: request.stream, seq: 1, type: 'delta', text: 'partial' }) + '\n'), 'stdout');
        started.resolve(request.stream);
        return new Promise((resolve, reject) => {
          let settled = false;
          const fail = error => { if (!settled) { settled = true; reject(error); } };
          state.releaseStart = () => fail(new Error('cancelled'));
          options.signal?.addEventListener('abort', () => { if (!state.holdStart) fail(new Error('cancelled')); }, { once: true });
        });
      }
      if (request.action === 'assistant:chat:cancel') {
        if (state.cancelGate) await state.cancelGate();
        await state.onCancel?.(request);
        return state.cancelResponse;
      }
      throw new Error(`Unexpected RPC ${request.action}`);
    },
  };
  const devices = {
    list: () => [],
    approvalSnapshot(id) {
      if (!state.deviceExists || id !== DEVICE_ID) throw new Error('Device forgotten.');
      return { id, digest: state.digest };
    },
    isApprovalCurrent(approval) {
      return state.deviceExists && approval?.id === DEVICE_ID && approval?.digest === state.digest;
    },
    profile(id) {
      state.profileCalls += 1;
      if (state.profileError) throw state.profileError;
      if (!state.deviceExists || id !== DEVICE_ID) throw new Error('Device forgotten.');
      const profile = { id, serial: state.profileCalls };
      state.onProfile?.(profile);
      return profile;
    },
  };
  const assistant = registerAssistant({ handle: (name, fn) => handlers.set(name, fn), devices, modelLibrary: {} });
  assistant.resolve = async () => MODEL;
  assistant.onEvent = event => events.push(event);
  const conversation = await assistant.create();
  return { assistant, conversation, devices, state, cancel: input => handlers.get('chat:cancel')(input) };
}

async function startChat(context) {
  const sending = context.assistant.send({ conversationId: context.conversation.id, modelId: MODEL.id, content: 'Hello' });
  const settled = assert.rejects(sending, /cancelled/);
  const stream = await context.state.started.promise;
  return { sending, settled, stream };
}

async function makeDeferred(t) {
  const context = await fixture(t);
  const chat = await startChat(context);
  blockNetwork();
  const result = await context.cancel(context.conversation.id);
  await chat.settled;
  assert.equal(result.status, 'retry-required');
  assert.equal(result.reason, 'policy');
  assert.equal(context.assistant.deferredCancels.size, 1);
  return { ...context, ...chat, result, record: context.assistant.deferredCancels.get(chat.stream) };
}

const cancelCalls = state => state.calls.filter(call => call.request.action === 'assistant:chat:cancel');

test('policy denial followed by real chat/active cleanup leaves only minimal deferred intent', async t => {
  const context = await makeDeferred(t);
  const { assistant, conversation, stream, record, state } = context;
  assert.equal(cancelCalls(state).length, 0);
  assert.equal(assistant.active.size, 0);
  assert.equal(assistant.streamOwners.size, 0);
  assert.deepEqual(Object.keys(record).sort(), ['approvalDigest', 'conversationId', 'createdAt', 'deviceId', 'expiresAt', 'inFlight', 'stream'].sort());
  assert.equal(record.conversationId, conversation.id);
  assert.equal(record.stream, stream);
  assert.equal(record.expiresAt - record.createdAt, DEFERRED_CANCEL_TTL_MS);
  assert.equal(record.inFlight, null);
  for (const value of Object.values(record)) assert.equal(typeof value === 'object' && value !== null, false);
  const history = await assistant.history(conversation.id);
  assert.deepEqual(history.pendingCancels, [{ stream, expiresAt: record.expiresAt }]);
  assert.equal(JSON.stringify(history).includes(record.approvalDigest), false);
  assert.equal(JSON.stringify(history).includes(DEVICE_ID), false);
  await assert.rejects(assistant.clear(), /pending remote stops/);
  assert.equal((await assistant.store.get(conversation.id)).messages.length > 0, true);
});

test('policy clearing before chat finally cannot release deferred RPC automatically', async t => {
  const context = await fixture(t);
  context.state.holdStart = true;
  const chat = await startChat(context);
  blockNetwork();
  const cancelling = context.cancel(context.conversation.id);
  await tick(); // explicit cancel has observed denial; start/finally is still held
  allowNetwork();
  context.state.releaseStart();
  const result = await cancelling;
  await chat.settled;
  assert.equal(result.status, 'retry-required');
  assert.equal(cancelCalls(context.state).length, 0);
  assert.equal(context.assistant.deferredCancels.has(chat.stream), true);
  await tick();
  assert.equal(cancelCalls(context.state).length, 0, 'no timer or approval/policy handler retries');
});

test('explicit exact retry creates one fresh original-stream RPC and confirmed cleanup', async t => {
  const context = await makeDeferred(t);
  const originalProfile = context.state.calls.find(call => call.request.action === 'assistant:chat:start').profile;
  allowNetwork();
  const result = await context.cancel({ conversationId: context.conversation.id, stream: context.stream });
  assert.deepEqual(result, { status: 'confirmed', conversationId: context.conversation.id, stream: context.stream });
  const retries = cancelCalls(context.state);
  assert.equal(retries.length, 1);
  assert.deepEqual(retries[0].request, { action: 'assistant:chat:cancel', stream: context.stream });
  assert.equal(retries[0].timeout, 15000);
  assert.notEqual(retries[0].profile, originalProfile);
  assert.equal(retries[0].profile.serial, originalProfile.serial + 1);
  assert.equal(context.assistant.deferredCancels.size, 0);
  assert.equal((await context.assistant.history(context.conversation.id)).pendingCancels, undefined);
});

test('normal unblocked stop sends one total RPC, leaves no intent, and stale ID cannot abort a newer chat', async t => {
  const context = await fixture(t);
  const chat = await startChat(context);
  await assert.rejects(context.cancel({ conversationId: context.conversation.id, stream: 's_stale_stream' }), error => error.code === ASSISTANT_CANCEL_STALE);
  assert.equal(context.assistant.active.get(context.conversation.id).abort.signal.aborted, false);
  const result = await context.cancel(context.conversation.id);
  await chat.settled;
  assert.deepEqual(result, { status: 'local-cancelled', remote: 'confirmed', conversationId: context.conversation.id, stream: chat.stream });
  assert.equal(cancelCalls(context.state).length, 1);
  assert.equal(context.assistant.deferredCancels.size, 0);
  assert.equal(context.assistant.active.size, 0);
  assert.equal(context.assistant.streamOwners.size, 0);
});

test('TTL, capacity, terminal handoff, and public stale outcomes clean up safely', async t => {
  const context = await fixture(t);
  const { assistant, conversation, state } = context;
  let now = 1000;
  assistant.now = () => now;
  const session = stream => ({ conversationId: conversation.id, stream, model: MODEL, cancelled: true });
  assistant.admitDeferred(session('s_expiring'), { deviceId: DEVICE_ID, approvalDigest: 'approval-a', reason: 'policy' });
  now += DEFERRED_CANCEL_TTL_MS + 1;
  await assistant.history(conversation.id);
  assert.equal(assistant.deferredCancels.has('s_expiring'), false);
  assert.ok(state.events.some(event => event.type === 'cancel-stale' && event.stream === 's_expiring'));
  await assert.rejects(assistant.cancel({ conversationId: conversation.id, stream: 's_expiring' }), error => error.code === ASSISTANT_CANCEL_STALE);

  for (let index = 0; index < DEFERRED_CANCEL_LIMIT; index += 1) {
    now += 1;
    assistant.admitDeferred(session(`s_capacity_${index}`), { deviceId: DEVICE_ID, approvalDigest: 'approval-a', reason: 'transport' });
  }
  now += 1;
  assistant.admitDeferred(session('s_capacity_new'), { deviceId: DEVICE_ID, approvalDigest: 'approval-a', reason: 'transport' });
  assert.equal(assistant.deferredCancels.size, DEFERRED_CANCEL_LIMIT);
  assert.equal(assistant.deferredCancels.has('s_capacity_0'), false);
  assert.ok(state.events.some(event => event.type === 'cancel-stale' && event.stream === 's_capacity_0'));
  await assert.rejects(assistant.cancel({ conversationId: conversation.id, stream: 's_capacity_0' }), error => error.code === ASSISTANT_CANCEL_STALE);

  assistant.admitDeferred(session('s_terminal'), { deviceId: DEVICE_ID, approvalDigest: 'approval-a', reason: 'transport' });
  const terminal = assistant.handoffRemoteCancel({ ...session('s_terminal'), remoteOutcome: { cancelPending: true, cancelSent: false, terminal: true } });
  assert.equal(terminal.remote, 'terminal');
  assert.equal(assistant.deferredCancels.has('s_terminal'), false);
});

test('forgotten and changed devices fail closed with coded outer errors and no retry RPC', async t => {
  for (const mode of ['forgotten', 'changed']) {
    const context = await makeDeferred(t);
    if (mode === 'forgotten') context.state.deviceExists = false;
    else context.state.digest = 'approval-b';
    allowNetwork();
    const before = cancelCalls(context.state).length;
    await assert.rejects(context.cancel({ conversationId: context.conversation.id, stream: context.stream }), error => error.code === ASSISTANT_DEVICE_CHANGED);
    assert.equal(cancelCalls(context.state).length, before);
    assert.equal(context.assistant.deferredCancels.size, 0);
  }
});

test('locked profile remains retryable; approval changes after unlock or RPC fail closed', async t => {
  const locked = await makeDeferred(t);
  locked.state.profileError = new Error('Credential store is locked.');
  allowNetwork();
  const lockedResult = await locked.cancel({ conversationId: locked.conversation.id, stream: locked.stream });
  assert.equal(lockedResult.status, 'retry-required');
  assert.equal(lockedResult.reason, 'locked');
  assert.equal(cancelCalls(locked.state).length, 0);
  assert.equal(locked.assistant.deferredCancels.has(locked.stream), true);

  const afterUnlock = await makeDeferred(t);
  afterUnlock.state.onProfile = () => { afterUnlock.state.digest = 'approval-after-unlock'; };
  allowNetwork();
  await assert.rejects(afterUnlock.cancel({ conversationId: afterUnlock.conversation.id, stream: afterUnlock.stream }), error => error.code === ASSISTANT_DEVICE_CHANGED);
  assert.equal(cancelCalls(afterUnlock.state).length, 0);
  assert.equal(afterUnlock.assistant.deferredCancels.size, 0);

  const afterRpc = await makeDeferred(t);
  afterRpc.state.onCancel = () => { afterRpc.state.digest = 'approval-after-rpc'; };
  allowNetwork();
  await assert.rejects(afterRpc.cancel({ conversationId: afterRpc.conversation.id, stream: afterRpc.stream }), error => error.code === ASSISTANT_DEVICE_CHANGED);
  assert.equal(cancelCalls(afterRpc.state).length, 1);
  assert.equal(afterRpc.assistant.deferredCancels.size, 0);
});

test('concurrent exact retry is deduplicated and false acknowledgement remains retryable', async t => {
  const context = await makeDeferred(t);
  const gate = deferred();
  context.state.cancelGate = () => gate.promise;
  allowNetwork();
  const first = context.cancel({ conversationId: context.conversation.id, stream: context.stream });
  const second = context.cancel({ conversationId: context.conversation.id, stream: context.stream });
  await tick();
  assert.equal(cancelCalls(context.state).length, 1);
  assert.equal(context.record.inFlight !== null, true);
  context.state.cancelResponse = { cancelled: false };
  gate.resolve();
  const [one, two] = await Promise.all([first, second]);
  assert.equal(one.status, 'retry-required');
  assert.equal(one.reason, 'transport');
  assert.equal(two.status, 'retry-required');
  assert.equal(cancelCalls(context.state).length, 1);
  assert.equal(context.assistant.deferredCancels.has(context.stream), true);
  assert.equal(context.record.inFlight, null);
});

test('missing remote outcome fails visibly without inventing deferred intent', async t => {
  const context = await fixture(t);
  const session = { conversationId: context.conversation.id, stream: 's_unknown_outcome', model: MODEL, cancelled: true, remoteOutcome: null };
  const result = context.assistant.handoffRemoteCancel(session);
  assert.equal(result.error.code, 'FROSTBYTE_ASSISTANT_CANCEL_OUTCOME_UNKNOWN');
  assert.match(result.error.message, /Check the device manually/);
  assert.equal(context.assistant.deferredCancels.size, 0);
});

test('pre-chat remote cancellation settles locally, never starts RPC, and cleans up after a gated resolver', async t => {
  const context = await fixture(t);
  const gate = deferred();
  let resolveEntered = false;
  context.assistant.resolve = async () => {
    resolveEntered = true;
    await gate.promise;
    return MODEL;
  };
  const sending = context.assistant.send({ conversationId: context.conversation.id, modelId: MODEL.id, content: 'Hello' });
  const settled = assert.rejects(sending, /cancelled/);
  while (!resolveEntered) await tick();
  const result = await context.cancel(context.conversation.id);
  assert.deepEqual(result, {
    status: 'local-cancelled', remote: 'not-required',
    conversationId: context.conversation.id, stream: context.assistant.active.get(context.conversation.id).stream,
  });
  assert.equal(context.state.calls.length, 0);
  assert.equal(context.assistant.deferredCancels.size, 0);
  gate.resolve();
  await settled;
  assert.equal(context.state.calls.length, 0, 'aborted remote setup never enters chat/start');
  assert.equal(context.assistant.active.size, 0);
  assert.equal(context.assistant.streamOwners.size, 0);
  assert.equal(context.assistant.deferredCancels.size, 0);
});

test('Clear All excludes new sends and waits for active cleanup without deleting deferred retry context', async t => {
  const context = await fixture(t);
  const chat = await startChat(context);
  blockNetwork();
  const clearing = context.assistant.clear();
  const rejection = assert.rejects(clearing, /pending remote stops/);
  await assert.rejects(context.assistant.send({
    conversationId: context.conversation.id, modelId: MODEL.id, content: 'Must not join clear',
  }), /being cleared/);
  assert.throws(() => context.assistant.create(), /being cleared/);
  await chat.settled;
  await rejection;
  assert.equal(context.assistant.clearing, false);
  assert.equal(context.assistant.deferredCancels.has(chat.stream), true);
  assert.ok(await context.assistant.store.get(context.conversation.id), 'rejected clear preserves conversation/history');
  assert.equal(cancelCalls(context.state).length, 0);
});

test('preload invokeData preserves coded chat-cancel outer errors', async () => {
  const source = await fs.readFile(path.join(process.cwd(), 'src/preload/index.cjs'), 'utf8');
  let bridge;
  const electron = {
    contextBridge: { exposeInMainWorld: (name, value) => { if (name === 'frostbyte') bridge = value; } },
    ipcRenderer: {
      invoke: async () => ({ ok: false, error: 'Check the device manually.', code: ASSISTANT_DEVICE_CHANGED }),
      on: () => {}, removeListener: () => {},
    },
    webUtils: { getPathForFile: () => '' },
  };
  vm.runInNewContext(source, { require: id => { if (id === 'electron') return electron; throw new Error(`Unexpected require ${id}`); } });
  await assert.rejects(bridge.chatCancel({ conversationId: `c_${'a'.repeat(22)}`, stream: 's_coded_error' }), error => error.code === ASSISTANT_DEVICE_CHANGED);
});

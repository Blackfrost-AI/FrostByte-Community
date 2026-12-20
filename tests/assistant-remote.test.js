import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { validateRemoteFrame, RemoteChatStream, remoteDeviceModels, ASSISTANT_CAPABILITY } from '../src/main/assistant-remote.js';
import { DeviceRegistry } from '../src/main/devices.js';
import { AssistantService } from '../src/main/assistant-service.js';
import { setNetworkActivityPolicy } from '../src/main/torrent-policy.js';
import { sanitizeSparkResponse } from '../src/main/spark-schema.js';

test('paired device models are requested over the saved connection of that device', async () => {
  const store = { state: {}, settings: { sparkHost: '' }, getSettings() { return { ...this.settings }; }, setSettings(patch) { Object.assign(this.settings, patch); }, _flush() {} };
  const devices = new DeviceRegistry({ store, request: async () => ({}) });
  const id = devices.save({ mode: 'ssh', host: 'studio' }, 'studio');
  const model = { id: 'm_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', name: 'qwen', provider: 'ollama', deviceId: 'local', state: 'ready', capabilities: ['chat'], contextChars: 32000 };
  const calls = [];
  const request = async (profile, payload) => {
    calls.push({ profile, action: payload.action });
    return payload.action === 'status' ? { capabilities: { assistant: ASSISTANT_CAPABILITY } } : { models: [model] };
  };
  const result = await remoteDeviceModels(devices, request, id);
  assert.deepEqual(calls, ['status', 'assistant:models'].map(action => ({ profile: devices.profile(id), action })));
  assert.deepEqual(result.models.map(row => [row.name, row.deviceId]), [['qwen', id]]);
});

test('remote discovery response is typed and bounded', () => {
  const model = { id: 'm_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', name: 'qwen', provider: 'ollama', deviceId: 'remote', state: 'ready', capabilities: ['chat'], contextChars: 32000 };
  const result = sanitizeSparkResponse('assistant:models', { models: [model] });
  assert.equal(result.models.length, 1);
  assert.equal(ASSISTANT_CAPABILITY, 1);
  assert.throws(() => sanitizeSparkResponse('assistant:models', { models: [{ ...model, provider: 'custom' }] }));
});

test('remote event frames reject replay, stale stream, oversize chunks, and arbitrary URLs', () => {
  assert.equal(validateRemoteFrame({ stream: 'stream_1', seq: 1, type: 'delta', text: 'hello' }).text, 'hello');
  assert.equal(validateRemoteFrame({ stream: 'stream_1', seq: 2, type: 'reasoning', text: 'thinking' }).type, 'reasoning');
  assert.throws(() => validateRemoteFrame({ stream: 'stream_1', seq: '1', type: 'delta', text: 'hello' }));
  assert.throws(() => validateRemoteFrame({ stream: 'x', seq: 1, type: 'delta', text: 'hello', url: 'http://remote' }));
  assert.throws(() => validateRemoteFrame({ stream: 'x', seq: 1, type: 'delta', text: 'x'.repeat(16385) }));
  assert.throws(() => validateRemoteFrame({ stream: 'x', seq: 1, type: 'reasoning', text: 'x'.repeat(16385) }));
  assert.throws(() => validateRemoteFrame({ stream: 'x', seq: 1, type: 'reasoning' }));
  assert.throws(() => validateRemoteFrame({ stream: 'x', seq: 1, type: 'done', text: 'smuggled' }));
});

test('ordered remote stream emits deltas once and stops on terminal frame', async () => {
  const events = [];
  let cancelled = false;
  const stream = new RemoteChatStream({ stream: 's_12345678', send: () => { cancelled = true; } });
  stream.push(Buffer.from(JSON.stringify({ stream: 's_12345678', seq: 1, type: 'reasoning', text: 'think' }) + '\n'), event => events.push(event));
  stream.push(Buffer.from(JSON.stringify({ stream: 's_12345678', seq: 2, type: 'delta', text: 'A' }) + '\n'), event => events.push(event));
  assert.throws(() => stream.push(Buffer.from(JSON.stringify({ stream: 's_12345678', seq: 2, type: 'delta', text: 'replay' }) + '\n'), () => {}), /out of order/);
  await stream.cancel();
  assert.equal(cancelled, true);
  assert.deepEqual(events, [{ type: 'reasoning', text: 'think' }, { type: 'delta', text: 'A' }]);
});

test('remote terminal frames are acknowledged once and clean up timers', () => {
  const events = [];
  const stream = new RemoteChatStream({ stream: 's_abcdefgh', send: () => {} });
  stream.push(Buffer.from(JSON.stringify({ stream: 's_abcdefgh', seq: 1, type: 'done' }) + '\n'), event => events.push(event));
  assert.equal(stream.done, true);
  assert.equal(stream.buffer, '');
  assert.deepEqual(events, [{ type: 'done' }]);
});

const CONVERSATION_ID = `c_${'a'.repeat(22)}`;
const STREAM_ID = 's_networkgate';

afterEach(() => setNetworkActivityPolicy());

function setupCancel() {
  const service = new AssistantService({
    directory: 'unused',
    local: async () => ({ models: [] }),
    remote: async () => ({ models: [] }),
  });
  const abort = new AbortController();
  const sent = [];
  const state = { transportTeardowns: 0, closes: 0 };
  // assistant.js uses this same reservation-signal listener to abort the SSH
  // transport, so this observes teardown without replacing the cancel path.
  abort.signal.addEventListener('abort', () => { state.transportTeardowns += 1; }, { once: true });
  const stream = new RemoteChatStream({
    stream: STREAM_ID,
    send: async payload => { sent.push(payload); },
  });
  const close = stream.close.bind(stream);
  stream.close = () => { state.closes += 1; close(); };
  stream.buffer = 'partial frame';
  const session = { abort, stream: STREAM_ID, cancelled: false };
  service.active.set(CONVERSATION_ID, session);
  service.cancelRemote = () => stream.cancel();
  return { service, abort, sent, state, stream, session };
}

function assertLocalCancel({ abort, state, stream, session }) {
  assert.equal(session.cancelled, true);
  assert.equal(abort.signal.aborted, true);
  assert.equal(state.transportTeardowns, 1);
  assert.equal(stream.done, true);
  assert.equal(stream.buffer, '');
  assert.ok(state.closes >= 1);
}

test('blocked cancel aborts and closes locally without a remote RPC and retains explicit retry intent', async () => {
  setNetworkActivityPolicy(() => ({ migration: true, restart: false }));
  const context = setupCancel();
  await context.service.cancel(CONVERSATION_ID);
  assertLocalCancel(context);
  assert.deepEqual(context.sent, []);

  // Automatic finally cleanup cannot release the deferred intent on unblock.
  await context.stream.cancel({ automatic: true });
  setNetworkActivityPolicy(() => ({ migration: false, restart: false }));
  await context.stream.cancel({ automatic: true });
  assert.deepEqual(context.sent, []);
  await context.stream.cancel();
  assert.deepEqual(context.sent, [{ action: 'assistant:chat:cancel', stream: STREAM_ID }]);
  assert.equal(context.stream.cancelPending, false);
  assert.equal(context.stream.cancelSent, true);
});

test('unblocked cancel retains exactly one belt-and-braces remote RPC across explicit and finally cleanup', async () => {
  setNetworkActivityPolicy(() => ({ migration: false, restart: false }));
  const context = setupCancel();
  await context.service.cancel(CONVERSATION_ID);
  await context.stream.cancel();
  assertLocalCancel(context);
  assert.deepEqual(context.sent, [{ action: 'assistant:chat:cancel', stream: STREAM_ID }]);
});

test('policy evaluation failure fails closed while local cancel still completes', async () => {
  setNetworkActivityPolicy(() => { throw new Error('policy unavailable'); });
  const context = setupCancel();
  await context.service.cancel(CONVERSATION_ID);
  await context.stream.cancel();
  assertLocalCancel(context);
  assert.deepEqual(context.sent, []);
});

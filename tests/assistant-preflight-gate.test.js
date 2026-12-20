import test from 'node:test';
import assert from 'node:assert/strict';
import ssh2 from 'ssh2';
import { generateSparkKeyPair, sparkRequest } from '../src/main/spark.js';
import { SPARK_RPC_COMMAND } from '../src/main/spark-pairing.js';
import { RemoteChatStream } from '../src/main/assistant-remote.js';
import { AssistantService } from '../src/main/assistant-service.js';
import { setNetworkActivityPolicy } from '../src/main/torrent-policy.js';

const { Server, utils } = ssh2;
const CONVERSATION_ID = `c_${'b'.repeat(22)}`;
const STREAM_ID = 's_preflightgate';
const allowNetwork = () => setNetworkActivityPolicy(() => ({ migration: false, restart: false }));

test.afterEach(() => setNetworkActivityPolicy());

/** Real SSH transport with only the first restricted-pairing ping held open. */
async function fixture(t) {
  const hostKeys = generateSparkKeyPair(), userKeys = generateSparkKeyPair();
  const hostKey = utils.parseKey(hostKeys.private).getPublicSSH();
  const allowedKey = utils.parseKey(userKeys.public);
  const connections = new Set(), sockets = new Set(), streams = new Set(), executed = [];
  let opened = 0, pings = 0, pingEntered, releasePing;
  const firstPing = new Promise(resolve => { pingEntered = resolve; });
  const firstPingHeld = new Promise(resolve => { releasePing = resolve; });
  const server = new Server({ hostKeys: [hostKeys.private] }, client => {
    opened += 1; connections.add(client);
    client.on('error', () => {});
    client.on('close', () => connections.delete(client));
    client.on('authentication', context => {
      if (context.method === 'publickey' && context.username === 'fixture'
        && context.key.algo === allowedKey.type && context.key.data.equals(allowedKey.getPublicSSH())
        && (!context.signature || allowedKey.verify(context.blob, context.signature, context.hashAlgo) === true)) return context.accept();
      context.reject(['publickey']);
    });
    client.on('ready', () => client.on('session', accept => {
      accept().on('exec', (acceptExec, reject, info) => {
        if (info.command !== SPARK_RPC_COMMAND) return reject();
        const stream = acceptExec(), record = { command: info.command, input: '', action: '' };
        streams.add(stream); stream.on('close', () => streams.delete(stream));
        stream.on('error', () => {});
        stream.on('data', chunk => { record.input += chunk; });
        stream.on('end', async () => {
          const request = JSON.parse(record.input); record.action = request.action; executed.push(record);
          if (request.action === 'pairing:ping' && ++pings === 1) {
            pingEntered();
            await firstPingHeld;
            return; // cancellation must close this socket rather than release a reply
          }
          let data;
          if (request.action === 'pairing:ping') data = { restricted: true };
          else if (request.action === 'assistant:chat:cancel') data = { cancelled: true };
          else if (request.action === 'assistant:chat:start') data = { unexpected: true };
          else throw new Error(`Unexpected RPC: ${request.action}`);
          stream.write(JSON.stringify({ ok: true, data }) + '\n');
          stream.exit(0); stream.end();
        });
      });
    }));
  });
  server._srv.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  t.after(async () => {
    releasePing();
    for (const stream of streams) { stream.exit(1); stream.end(); stream.destroy?.(); }
    for (const connection of connections) connection.end();
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  });
  return {
    profile: { mode: 'password', host: '127.0.0.1', username: 'fixture', port: server.address().port,
      hostKey: hostKey.toString('base64'), privateKey: userKeys.private, publicKey: userKeys.public, runtime: 'docker' },
    executed, firstPing, releasePing,
    get opened() { return opened; },
  };
}

async function deferredCancel(t, policyFlip) {
  allowNetwork();
  const ssh = await fixture(t);
  const transportAbort = new AbortController();
  const stream = new RemoteChatStream({
    stream: STREAM_ID,
    send: payload => sparkRequest(ssh.profile, payload, { timeout: 15000 }),
  });
  let closes = 0;
  const close = stream.close.bind(stream);
  stream.close = () => { closes += 1; close(); };
  stream.buffer = 'partial frame';
  const start = sparkRequest(ssh.profile, {
    action: 'assistant:chat:start', stream: STREAM_ID,
    model: { deviceId: 'paired-device', provider: 'vllm', name: 'fixture-chat' },
    messages: [{ role: 'user', content: 'Hello' }],
  }, { signal: transportAbort.signal, timeout: 15000 });
  const startFailure = assert.rejects(start);
  await ssh.firstPing;

  const reservation = new AbortController();
  reservation.signal.addEventListener('abort', () => transportAbort.abort(), { once: true });
  const service = new AssistantService({ directory: 'unused', local: async () => ({ models: [] }), remote: async () => ({ models: [] }) });
  const session = { abort: reservation, stream: STREAM_ID, cancelled: false };
  service.active.set(CONVERSATION_ID, session);
  service.cancelRemote = () => stream.cancel().catch(() => {}); // same composition as assistant.js

  policyFlip();
  const openedAtFlip = ssh.opened, executedAtFlip = ssh.executed.length;
  const cancelling = service.cancel(CONVERSATION_ID);
  // These are synchronous local effects, before any preflight/RPC await settles.
  assert.equal(session.cancelled, true);
  assert.equal(reservation.signal.aborted, true);
  assert.equal(transportAbort.signal.aborted, true);
  assert.equal(stream.done, true);
  assert.equal(stream.buffer, '');
  assert.ok(closes >= 1);
  assert.equal(stream.cancelPending, true);
  assert.equal(stream.cancelSent, false);

  await cancelling;
  await startFailure;
  assert.equal(ssh.opened, openedAtFlip, 'no post-flip SSH connection');
  assert.equal(ssh.executed.length, executedAtFlip, 'no post-flip pairing or cancel RPC');
  assert.deepEqual(ssh.executed.map(call => call.action), ['pairing:ping']);
  assert.equal(stream.cancelPending, true, 'remote cancel intent remains deferred');
  return { ssh, stream };
}

test('gate flip during real pairing preflight yields zero post-flip SSH/RPC and immediate local close', async t => {
  const { ssh, stream } = await deferredCancel(t, () => setNetworkActivityPolicy(() => ({ migration: true, restart: false })));

  // Explicit retry proves denial did not consume or delete the remote intent.
  allowNetwork();
  assert.equal(await stream.cancel(), true);
  assert.equal(stream.cancelPending, false);
  assert.equal(stream.cancelSent, true);
  assert.deepEqual(ssh.executed.map(call => call.action), ['pairing:ping', 'pairing:ping', 'assistant:chat:cancel']);
  assert.equal(ssh.opened, 3, 'retry uses fresh ping and cancel transports only after unblocking');

  // A normal unblocked cancel remains one-shot after confirmed success.
  const count = ssh.executed.length;
  assert.equal(await stream.cancel(), false);
  assert.equal(ssh.executed.length, count);
});

test('policy provider failure during the same preflight also fails closed with immediate local close', async t => {
  const { ssh, stream } = await deferredCancel(t, () => setNetworkActivityPolicy(() => { throw new Error('policy unavailable'); }));
  assert.equal(ssh.opened, 1);
  assert.deepEqual(ssh.executed.map(call => call.action), ['pairing:ping']);
  assert.equal(stream.cancelPending, true);
  assert.equal(stream.cancelSent, false);
});

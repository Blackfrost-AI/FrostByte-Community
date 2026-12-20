import test from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { TorrentEngine } from '../src/main/torrent.js';
import {
  rebuildDiscoveryAnnounce,
  setNetworkActivityPolicy,
} from '../src/main/torrent-policy.js';

const waitFor = async (check, message = 'condition') => {
  for (let attempt = 0; attempt < 500; attempt++) {
    if (await check()) return;
    await delay(20);
  }
  throw new Error(`Timed out waiting for ${message}`);
};

function cleanupQueue(t) {
  const tasks = [];
  t.after(async () => {
    const errors = [];
    for (const task of tasks.reverse()) {
      try { await task(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, 'Fixture cleanup failed.');
  });
  return task => tasks.push(task);
}

function temporaryDirectory(cleanup) {
  const root = fs.mkdtempSync(path.join(process.cwd(), '.fb-tracker-withdrawal-'));
  cleanup(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function httpResponse(response) {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(200, { 'content-type': 'text/plain' });
  response.end(Buffer.from('d8:intervali1800e5:peers0:e'));
}

async function httpTracker(cleanup, { hold = false } = {}) {
  const requests = [];
  const held = [];
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const record = {
      event: url.searchParams.get('event') || 'update',
      aborted: false,
      response,
    };
    requests.push(record);
    request.once('aborted', () => { record.aborted = true; });
    response.once('close', () => { if (!response.writableFinished) record.aborted = true; });
    if (hold) held.push(record);
    else httpResponse(response);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  cleanup(() => new Promise(resolve => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  }));
  const { port } = server.address();
  return {
    requests,
    url: `http://127.0.0.1:${port}/announce`,
    release() { for (const record of held.splice(0)) httpResponse(record.response); },
  };
}

async function udpTracker(cleanup, { holdConnect = false } = {}) {
  const socket = dgram.createSocket('udp4');
  const packets = [];
  const heldConnections = [];
  socket.on('message', (message, remote) => {
    if (message.length < 16) return;
    const action = message.readUInt32BE(8);
    const transactionId = message.subarray(12, 16);
    const packet = { action, event: null };
    if (action === 1 && message.length >= 84) packet.event = message.readUInt32BE(80);
    packets.push(packet);

    let response;
    if (action === 0) {
      response = Buffer.alloc(16);
      response.writeUInt32BE(0, 0);
      transactionId.copy(response, 4);
      response.writeUInt32BE(0x12345678, 8);
      response.writeUInt32BE(0, 12);
    } else if (action === 1) {
      response = Buffer.alloc(20);
      response.writeUInt32BE(1, 0);
      transactionId.copy(response, 4);
      response.writeUInt32BE(1800, 8);
    } else return;
    if (action === 0 && holdConnect) {
      heldConnections.push({ response, remote });
      return;
    }
    try { socket.send(response, remote.port, remote.address, () => {}); } catch { /* closing */ }
  });
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, '127.0.0.1', resolve);
  });
  cleanup(() => new Promise(resolve => {
    try { socket.close(() => resolve()); } catch { resolve(); }
  }));
  const { port } = socket.address();
  return {
    packets,
    url: `udp://127.0.0.1:${port}/announce`,
    releaseConnect() {
      for (const { response, remote } of heldConnections.splice(0)) {
        try { socket.send(response, remote.port, remote.address, () => {}); } catch { /* closing */ }
      }
    },
  };
}

function engine(cleanup, options = {}) {
  const value = new TorrentEngine({
    dht: false,
    tracker: {},
    lsd: false,
    utp: false,
    allowPeerAddresses: true,
    ...options,
  });
  cleanup(async () => {
    setNetworkActivityPolicy(() => ({ migration: false, restart: false }));
    if (!value._destroyed) await value.destroy();
  });
  return value;
}

async function addTorrent(cleanup, root, announce, character) {
  const value = engine(cleanup);
  await waitFor(() => value.client.listening && value.port, 'WebTorrent listener');
  const infoHash = character.repeat(40);
  await value.add(`magnet:?xt=urn:btih:${infoHash}`, {
    path: path.join(root, character), announce,
  });
  const torrent = value.client.torrents.find(current => current.infoHash === infoHash);
  assert.ok(torrent?.discovery?.tracker, 'real tracker discovery exists');
  return { value, torrent };
}

const httpStarted = fixture => fixture.requests.some(request => request.event === 'started');
const udpStarted = fixture => fixture.packets.some(packet => packet.action === 1 && packet.event === 2);
const httpStopped = fixture => fixture.requests.some(request => request.event === 'stopped');
const udpStopped = fixture => fixture.packets.some(packet => packet.action === 1 && packet.event === 3);

function delayParentDestroy(parent) {
  const nativeDestroy = parent.destroy.bind(parent);
  const pending = [];
  let calls = 0;
  parent.destroy = callback => {
    calls++;
    pending.push(() => nativeDestroy(callback));
  };
  return {
    calls: () => calls,
    release() { for (const destroy of pending.splice(0)) destroy(); },
  };
}

function countTrackerCreations(discovery) {
  const createTracker = discovery._createTracker.bind(discovery);
  let calls = 0;
  discovery._createTracker = (...args) => {
    const created = createTracker(...args);
    if (created) calls++;
    return created;
  };
  return () => calls;
}

test('teardownOnly synchronously cancels held HTTP and UDP requests without late announces', { timeout: 20000 }, async t => {
  const cleanup = cleanupQueue(t);
  t.after(() => setNetworkActivityPolicy());
  setNetworkActivityPolicy(() => ({ migration: false, restart: false }));
  const root = temporaryDirectory(cleanup);
  const httpFixture = await httpTracker(cleanup, { hold: true });
  const udpFixture = await udpTracker(cleanup, { holdConnect: true });
  const { torrent } = await addTorrent(cleanup, root, [httpFixture.url, udpFixture.url], 'a');
  await waitFor(() => httpStarted(httpFixture) && udpFixture.packets.some(packet => packet.action === 0),
    'held HTTP started request and UDP connect');
  const discovery = torrent.discovery;
  const parent = discovery.tracker;
  const children = [...parent._trackers];
  const creations = countTrackerCreations(discovery);
  const httpCount = httpFixture.requests.length;
  const udpCount = udpFixture.packets.length;

  const rebuilding = rebuildDiscoveryAnnounce(torrent, [], { teardownOnly: true });
  cleanup(() => rebuilding);
  assert.equal(discovery.tracker, null);
  assert.equal(creations(), 0);
  const pendingCleanupCounts = [parent, ...children].map(tracker => tracker.cleanupFns?.length ?? 0);
  for (const tracker of [parent, ...children]) {
    tracker.start?.();
    tracker.stop?.();
    tracker.complete?.({});
    tracker.update?.();
    tracker.announce?.({});
  }

  // Release UDP while the old implementation's destroy is still pending. Its
  // socket handler then processes the connect and emits a late started packet.
  udpFixture.releaseConnect();
  await waitFor(() => httpFixture.requests.every(request => request.aborted), 'held HTTP abortion');
  httpFixture.release();
  await rebuilding;
  await delay(200);

  assert.equal(httpFixture.requests.length, httpCount, 'no late HTTP started/stopped/update request');
  assert.equal(httpStopped(httpFixture), false);
  assert.deepEqual(httpFixture.requests.map(request => request.event), ['started']);
  assert.equal(udpFixture.packets.length, udpCount, 'no late UDP started/stopped/update packet');
  assert.deepEqual(udpFixture.packets.map(packet => packet.action), [0]);
  assert.equal(udpStarted(udpFixture), false);
  assert.equal(udpStopped(udpFixture), false);
  assert.deepEqual(pendingCleanupCounts, Array(children.length + 1).fill(0),
    'pending request cleanup ran synchronously before destroy was awaited');
  assert.ok(httpFixture.requests.every(request => request.aborted), 'the held HTTP request was aborted');
  assert.equal(creations(), 0, 'teardownOnly constructed no replacement');
});

test('teardownOnly also retires a retained parent detached before the rebuild', { timeout: 20000 }, async t => {
  const cleanup = cleanupQueue(t);
  t.after(() => setNetworkActivityPolicy());
  setNetworkActivityPolicy(() => ({ migration: false, restart: false }));
  const root = temporaryDirectory(cleanup);
  const httpFixture = await httpTracker(cleanup, { hold: true });
  const udpFixture = await udpTracker(cleanup, { holdConnect: true });
  const { torrent } = await addTorrent(cleanup, root, [httpFixture.url, udpFixture.url], 'd');
  await waitFor(() => httpStarted(httpFixture) && udpFixture.packets.some(packet => packet.action === 0),
    'detached fixture pending requests');
  const discovery = torrent.discovery;
  const parent = discovery.tracker;
  const children = [...parent._trackers];
  const creations = countTrackerCreations(discovery);

  // WebTorrent's retention accessor remembers this parent and its children.
  // Detach without destroying to model an older in-flight lifecycle operation.
  discovery.tracker = null;
  const rebuilding = rebuildDiscoveryAnnounce(torrent, [], { teardownOnly: true });
  cleanup(() => rebuilding);
  assert.equal(parent.destroyed, true, 'the retained detached parent was destroyed');
  for (const tracker of [parent, ...children]) {
    assert.equal(tracker.destroyed, true);
    assert.equal(tracker.cleanupFns?.length ?? 0, 0);
  }

  await waitFor(() => httpFixture.requests.every(request => request.aborted), 'detached HTTP abortion');
  httpFixture.release();
  udpFixture.releaseConnect();
  await rebuilding;
  await delay(200);
  assert.deepEqual(httpFixture.requests.map(request => request.event), ['started']);
  assert.deepEqual(udpFixture.packets.map(packet => packet.action), [0]);
  assert.equal(creations(), 0);
});

test('a gate flip during delayed destroy creates no replacement and emits no post-flip announce', { timeout: 20000 }, async t => {
  const cleanup = cleanupQueue(t);
  t.after(() => setNetworkActivityPolicy());
  const policy = { migration: false, restart: false };
  setNetworkActivityPolicy(() => policy);
  const root = temporaryDirectory(cleanup);
  const httpFixture = await httpTracker(cleanup);
  const udpFixture = await udpTracker(cleanup);
  const { torrent } = await addTorrent(cleanup, root, [httpFixture.url, udpFixture.url], 'b');
  await waitFor(() => httpStarted(httpFixture) && udpStarted(udpFixture), 'initial announces');
  const discovery = torrent.discovery;
  const parent = discovery.tracker;
  const destroy = delayParentDestroy(parent);
  const creations = countTrackerCreations(discovery);
  httpFixture.requests.length = 0;
  udpFixture.packets.length = 0;

  const rebuilding = rebuildDiscoveryAnnounce(torrent, [httpFixture.url, udpFixture.url]);
  cleanup(() => rebuilding);
  assert.equal(destroy.calls(), 1, 'the captured parent destroy started exactly once');
  assert.equal(discovery.tracker, null);
  assert.equal(creations(), 0, 'replacement waits for destruction');

  policy.restart = true;
  destroy.release();
  await rebuilding;
  await delay(200);

  assert.equal(destroy.calls(), 1, 'retirement did not initiate a second parent destroy');
  assert.equal(creations(), 0, 'the final network gate suppressed replacement construction');
  assert.equal(discovery.tracker, null);
  assert.deepEqual(httpFixture.requests, [], 'no post-flip HTTP announce');
  assert.deepEqual(udpFixture.packets, [], 'no post-flip UDP connect or announce');
});

test('an unblocked delayed-destroy rebuild still creates one working replacement', { timeout: 20000 }, async t => {
  const cleanup = cleanupQueue(t);
  t.after(() => setNetworkActivityPolicy());
  setNetworkActivityPolicy(() => ({ migration: false, restart: false }));
  const root = temporaryDirectory(cleanup);
  const httpFixture = await httpTracker(cleanup);
  const udpFixture = await udpTracker(cleanup);
  const { torrent } = await addTorrent(cleanup, root, [httpFixture.url, udpFixture.url], 'c');
  await waitFor(() => httpStarted(httpFixture) && udpStarted(udpFixture), 'initial announces');
  const discovery = torrent.discovery;
  const previous = discovery.tracker;
  const destroy = delayParentDestroy(previous);
  const creations = countTrackerCreations(discovery);
  httpFixture.requests.length = 0;
  udpFixture.packets.length = 0;

  const rebuilding = rebuildDiscoveryAnnounce(torrent, [httpFixture.url, udpFixture.url]);
  cleanup(() => rebuilding);
  assert.equal(destroy.calls(), 1);
  assert.equal(creations(), 0);
  destroy.release();
  await rebuilding;

  assert.equal(destroy.calls(), 1);
  assert.equal(creations(), 1, 'exactly one unblocked replacement was constructed');
  assert.ok(discovery.tracker);
  assert.notEqual(discovery.tracker, previous);
  await waitFor(() => httpStarted(httpFixture) && udpStarted(udpFixture), 'replacement started announces');
  assert.equal(httpStopped(httpFixture), false, 'withdrawal used destroy, not stopped');
  assert.equal(udpStopped(udpFixture), false, 'withdrawal emitted no UDP stopped packet');
  assert.deepEqual(httpFixture.requests.map(request => request.event), ['started']);
  assert.deepEqual(udpFixture.packets.map(packet => ({ action: packet.action, event: packet.event })), [
    { action: 0, event: null },
    { action: 1, event: 2 },
  ]);
});

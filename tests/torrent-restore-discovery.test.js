import test from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { TorrentEngine } from '../src/main/torrent.js';
import { rebuildDiscoveryAnnounce } from '../src/main/torrent-policy.js';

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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-restore-discovery-'));
  cleanup(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

async function httpTracker(cleanup) {
  const requests = [];
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    requests.push({ path: url.pathname, event: url.searchParams.get('event') || 'update' });
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.end(Buffer.from('d8:intervali1800e5:peers0:e'));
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
  return { requests, url: `http://127.0.0.1:${port}/announce` };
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
    } else {
      return;
    }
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
  cleanup(async () => { if (!value._destroyed) await value.destroy(); });
  return value;
}

async function listening(value) {
  await waitFor(() => value.client.listening && value.port, 'WebTorrent listener');
  return value.port;
}

function record(infohash, root, hfSource, directory = 'restored') {
  return {
    infohash,
    magnet: `magnet:?xt=urn:btih:${infohash}`,
    path: path.join(root, directory),
    paused: false,
    explicitShare: false,
    hfSource,
    completionHandled: false,
  };
}

async function seeder(cleanup, root) {
  const value = engine(cleanup, { tracker: false });
  const source = path.join(root, 'seed-source');
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'model.bin'), Buffer.alloc(128 * 1024, 7));
  const shared = await value.seed(source, { announce: [] });
  const port = await listening(value);
  return { engine: value, infohash: shared.infoHash, port };
}

const started = fixture => fixture.requests.some(request => request.event === 'started');
const udpStarted = fixture => fixture.packets.some(packet => packet.action === 1 && packet.event === 2);

test('HF restore installs paired discovery before infoHash, sends no tracker requests, and accepts a manual paired peer', { timeout: 20000 }, async t => {
  const cleanup = cleanupQueue(t);
  const root = temporaryDirectory(cleanup);
  const httpFixture = await httpTracker(cleanup);
  const udpFixture = await udpTracker(cleanup);
  const seed = await seeder(cleanup, root);
  const value = engine(cleanup);
  await listening(value);

  let torrent;
  let discoveryAtInfoHash;
  value.client.on('add', added => {
    torrent = added;
    added.once('infoHash', () => { discoveryAtInfoHash = added.discovery; });
  });
  const restored = await value.restore(record(seed.infohash, root, true), {
    announce: [httpFixture.url, udpFixture.url],
  });

  assert.equal(restored, torrent);
  assert.equal(discoveryAtInfoHash?.pairedOnly, true, 'paired adapter exists at the infoHash boundary');
  assert.equal(restored.discovery, discoveryAtInfoHash, 'apply preserves the original paired adapter');
  assert.equal(restored.discovery.pairedOnly, true);
  await delay(150);
  assert.deepEqual(httpFixture.requests, [], 'HF restore sends no HTTP announce');
  assert.deepEqual(udpFixture.packets, [], 'HF restore sends no UDP connect or announce');

  assert.equal(restored.addPairedPeer(`127.0.0.1:${seed.port}`), true);
  await waitFor(() => restored.ready, 'metadata from the manual paired peer');
  await waitFor(() => restored.done, 'payload from the manual paired peer');
  assert.equal(Buffer.from(restored.info.name).toString(), 'seed-source');
  assert.deepEqual(httpFixture.requests, []);
  assert.deepEqual(udpFixture.packets, []);

  await value.destroy();
  await delay(100);
  assert.deepEqual(httpFixture.requests, [], 'paired teardown emits no HTTP stopped announce');
  assert.deepEqual(udpFixture.packets, [], 'paired teardown emits no UDP stopped announce');
});

test('non-HF restore retains real HTTP and UDP tracker discovery', { timeout: 20000 }, async t => {
  const cleanup = cleanupQueue(t);
  const root = temporaryDirectory(cleanup);
  const httpFixture = await httpTracker(cleanup);
  const udpFixture = await udpTracker(cleanup);
  const value = engine(cleanup);
  await listening(value);

  const restored = await value.restore(record('b'.repeat(40), root, false), {
    announce: [httpFixture.url, udpFixture.url],
  });
  assert.notEqual(restored.discovery?.pairedOnly, true);
  assert.equal(typeof restored.discovery?._createTracker, 'function');
  await waitFor(() => started(httpFixture) && udpStarted(udpFixture), 'non-HF started announces');

  await value.destroy();
  await waitFor(() => httpFixture.requests.some(request => request.event === 'stopped')
    && udpFixture.packets.some(packet => packet.action === 1 && packet.event === 3), 'non-HF stopped announces');
});

test('duplicate HF restore retires the survivor discovery without stopped or replacement announces', { timeout: 20000 }, async t => {
  const cleanup = cleanupQueue(t);
  const root = temporaryDirectory(cleanup);
  const httpFixture = await httpTracker(cleanup);
  const udpFixture = await udpTracker(cleanup);
  const value = engine(cleanup);
  await listening(value);
  const saved = record('c'.repeat(40), root, false, 'existing');
  await value.add(saved.magnet, { path: saved.path, announce: [httpFixture.url, udpFixture.url] });
  const survivor = value.client.torrents[0];
  const previousDiscovery = survivor.discovery;
  const previousTracker = previousDiscovery?.tracker;
  assert.ok(previousDiscovery && previousTracker, 'real WebTorrent discovery exists before HF adoption');
  await waitFor(() => started(httpFixture) && udpStarted(udpFixture), 'initial non-HF announces');
  await delay(100);
  httpFixture.requests.length = 0;
  udpFixture.packets.length = 0;

  // Force the real WebTorrent duplicate path rather than the earlier client.get hit.
  value.client.get = async () => null;
  const restored = await value.restore({ ...saved, hfSource: true }, {
    announce: [httpFixture.url, udpFixture.url],
  });

  assert.equal(restored, survivor);
  assert.equal(value.client.torrents.length, 1);
  assert.equal(restored.discovery?.pairedOnly, true);
  assert.equal(restored.private, true, 'adoption also enables WebTorrent private/PEX semantics');
  assert.notEqual(restored.discovery, previousDiscovery);
  assert.equal(previousDiscovery.destroyed, true);
  assert.equal(previousTracker.destroyed, true);
  await delay(150);
  assert.deepEqual(httpFixture.requests, [], 'duplicate adoption sends no HTTP started or stopped announce');
  assert.deepEqual(udpFixture.packets, [], 'duplicate adoption sends no UDP connect, started, or stopped packet');

  await value.destroy();
  await delay(100);
  assert.deepEqual(httpFixture.requests, []);
  assert.deepEqual(udpFixture.packets, []);
});

test('HF adoption cancels a pending UDP handshake before it can send a late started announce', { timeout: 20000 }, async t => {
  const cleanup = cleanupQueue(t);
  const root = temporaryDirectory(cleanup);
  const udpFixture = await udpTracker(cleanup, { holdConnect: true });
  const value = engine(cleanup);
  await listening(value);
  const saved = record('d'.repeat(40), root, false, 'pending-existing');
  await value.add(saved.magnet, { path: saved.path, announce: [udpFixture.url] });
  await waitFor(() => udpFixture.packets.some(packet => packet.action === 0), 'pending UDP connect');
  assert.equal(udpFixture.packets.some(packet => packet.action === 1), false);

  value.client.get = async () => null;
  const restored = await value.restore({ ...saved, hfSource: true }, { announce: [udpFixture.url] });
  assert.equal(restored.discovery?.pairedOnly, true);
  udpFixture.releaseConnect();
  await delay(150);
  assert.deepEqual(udpFixture.packets.map(packet => packet.action), [0],
    'the canceled handshake cannot emit a late UDP started announce');

  await value.destroy();
  udpFixture.releaseConnect();
  await delay(100);
  assert.deepEqual(udpFixture.packets.map(packet => packet.action), [0]);
});

test('HF adoption cancels a tracker already detached by an in-flight announce rebuild', { timeout: 20000 }, async t => {
  const cleanup = cleanupQueue(t);
  const root = temporaryDirectory(cleanup);
  const udpFixture = await udpTracker(cleanup, { holdConnect: true });
  const value = engine(cleanup);
  await listening(value);
  const saved = record('e'.repeat(40), root, false, 'rebuilding-existing');
  await value.add(saved.magnet, { path: saved.path, announce: [udpFixture.url] });
  const survivor = value.client.torrents[0];
  await waitFor(() => udpFixture.packets.some(packet => packet.action === 0), 'pending UDP connect');

  const rebuilding = rebuildDiscoveryAnnounce(survivor, []);
  cleanup(() => rebuilding);
  assert.equal(survivor.discovery.tracker, null, 'rebuild detached the retiring parent');
  value.client.get = async () => null;
  const restored = await value.restore({ ...saved, hfSource: true }, { announce: [] });
  assert.equal(restored, survivor);
  assert.equal(restored.discovery?.pairedOnly, true);
  udpFixture.releaseConnect();
  await rebuilding;
  await delay(150);
  assert.deepEqual(udpFixture.packets.map(packet => packet.action), [0],
    'a detached retiring tracker cannot emit a late UDP started announce');

  await value.destroy();
  udpFixture.releaseConnect();
  await delay(100);
  assert.deepEqual(udpFixture.packets.map(packet => packet.action), [0]);
});

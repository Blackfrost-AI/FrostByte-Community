import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import createTorrent from 'create-torrent';
import dgram from 'node:dgram';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { TorrentEngine } from '../src/main/torrent.js';
import { createHybridManifest, downloadHybrid } from '../src/main/hf-hybrid.js';
import { inspectTorrent } from '../src/main/torrent-source.js';
import { rebuildDiscoveryAnnounce, setNetworkActivityPolicy } from '../src/main/torrent-policy.js';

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

function usePolicy(t, state = { migration: true, restart: false }) {
  setNetworkActivityPolicy(() => state);
  t.after(() => setNetworkActivityPolicy());
}

function temporaryDirectory(cleanup) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-teardown-gate-'));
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
      path: url.pathname,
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
  cleanup(async () => { if (!value._destroyed) await value.destroy(); });
  return value;
}

async function listening(value) {
  await waitFor(() => value.client.listening && value.port, 'WebTorrent listener');
}

async function addTorrent(value, root, announce, character = 'a') {
  const infoHash = character.repeat(40);
  const addition = await value.add(`magnet:?xt=urn:btih:${infoHash}`, {
    path: path.join(root, character), announce,
  });
  const torrent = value.client.torrents.find(current => current.infoHash === infoHash);
  assert.ok(torrent, 'the exact added torrent exists');
  return { addition, torrent, infoHash };
}

const httpStarted = (fixture, count = 1) => fixture.requests.filter(request => request.event === 'started').length >= count;
const udpStarted = (fixture, count = 1) => fixture.packets.filter(packet => packet.action === 1 && packet.event === 2).length >= count;
const httpStopped = fixture => fixture.requests.some(request => request.event === 'stopped');
const udpStopped = fixture => fixture.packets.some(packet => packet.action === 1 && packet.event === 3);

function snapshotDiscovery(torrent) {
  const discovery = torrent.discovery;
  assert.ok(discovery && !discovery.pairedOnly, 'real discovery exists before teardown');
  const parent = discovery.tracker;
  const trackers = [parent, ...(parent?._trackers ?? [])].filter(Boolean);
  assert.ok(trackers.length > 0, 'real HTTP/UDP child trackers exist');
  let replacementConstructions = 0;
  let probed = false;
  const probeTrackerCreation = () => {
    if (probed) return;
    probed = true;
    // Wrap the currently installed method after retirement as well. If the
    // production noop were missing, an in-flight rebuild would construct a
    // real tracker here and this probe would record the non-null result.
    const createTracker = discovery._createTracker;
    discovery._createTracker = function replacementProbe(...args) {
      const created = createTracker.apply(this, args);
      if (created) replacementConstructions++;
      return created;
    };
  };
  return { discovery, trackers, probeTrackerCreation, replacementConstructions: () => replacementConstructions };
}

function exerciseRetiredDiscovery(snapshot, torrent) {
  const { discovery, trackers } = snapshot;
  assert.equal(discovery.destroyed, true, 'the old discovery was synchronously retired');
  snapshot.probeTrackerCreation();
  assert.equal(discovery._createTracker(), null, 'tracker construction is disabled');
  discovery.updatePort(65534);
  discovery.complete({});
  for (const tracker of trackers) {
    tracker.stop();
    tracker.start();
    tracker.complete({});
    tracker.update();
    tracker.announce();
  }
  torrent._startDiscovery();
  assert.equal(snapshot.replacementConstructions(), 0, 'no replacement tracker was constructed');
}

function clearHttp(...fixtures) { for (const fixture of fixtures) fixture.requests.length = 0; }
function clearUdp(...fixtures) { for (const fixture of fixtures) fixture.packets.length = 0; }

test('blocked remove retires real HTTP/UDP discovery and cancels delayed handshakes', { timeout: 20000 }, async t => {
  const cleanup = cleanupQueue(t);
  usePolicy(t, { migration: false, restart: false });
  const root = temporaryDirectory(cleanup);
  const httpFixture = await httpTracker(cleanup);
  const udpFixture = await udpTracker(cleanup);
  const heldHttp = await httpTracker(cleanup, { hold: true });
  const heldUdp = await udpTracker(cleanup, { holdConnect: true });
  const value = engine(cleanup);
  await listening(value);
  const { torrent, infoHash } = await addTorrent(value, root,
    [httpFixture.url, udpFixture.url, heldHttp.url, heldUdp.url]);
  await waitFor(() => httpStarted(httpFixture) && udpStarted(udpFixture)
    && heldHttp.requests.some(request => request.event === 'started')
    && heldUdp.packets.some(packet => packet.action === 0), 'started and pending handshakes');
  const snapshot = snapshotDiscovery(torrent);
  clearHttp(httpFixture);
  clearUdp(udpFixture);
  const heldHttpCount = heldHttp.requests.length;
  const heldUdpCount = heldUdp.packets.length;

  setNetworkActivityPolicy(() => ({ migration: true, restart: false }));
  assert.equal(await value.remove(infoHash, false), true);
  assert.equal(torrent.destroyed, true, 'normal torrent destruction still completed');
  await waitFor(() => heldHttp.requests.length === heldHttpCount
    && heldHttp.requests.every(record => record.aborted), 'pending HTTP cancellation');
  heldHttp.release();
  heldUdp.releaseConnect();
  exerciseRetiredDiscovery(snapshot, torrent);
  await delay(200);

  assert.deepEqual(httpFixture.requests, [], 'blocked remove emits no new HTTP request');
  assert.deepEqual(udpFixture.packets, [], 'blocked remove emits no new UDP packet');
  assert.equal(heldHttp.requests.length, heldHttpCount, 'releasing HTTP cannot emit a late announce');
  assert.ok(heldHttp.requests.every(record => record.aborted), 'the pending HTTP handshake was aborted');
  assert.deepEqual(heldUdp.packets.map(packet => packet.action), Array(heldUdpCount).fill(0),
    'releasing the UDP connect cannot emit a late started/stopped announce');
});

test('blocked removal finishes all tracker retirement after exceptions and reentrant destroy', { timeout: 20000 }, async t => {
  const cleanup = cleanupQueue(t);
  usePolicy(t, { migration: false, restart: false });
  const root = temporaryDirectory(cleanup);
  const httpFixture = await httpTracker(cleanup);
  const udpFixture = await udpTracker(cleanup);
  const value = engine(cleanup);
  await listening(value);
  const { torrent, infoHash } = await addTorrent(value, root, [httpFixture.url, udpFixture.url], '7');
  await waitFor(() => httpStarted(httpFixture) && udpStarted(udpFixture), 'fault fixture started');
  const snapshot = snapshotDiscovery(torrent);
  clearHttp(httpFixture);
  clearUdp(udpFixture);
  let reentered = false;
  let faultInjected = false;
  const parent = snapshot.trackers[0];
  Object.defineProperty(parent, 'stop', {
    configurable: true,
    get: () => () => {},
    set(value) {
      reentered = true;
      torrent._destroy();
      Object.defineProperty(parent, 'stop', { configurable: true, writable: true, value });
    },
  });
  const child = snapshot.trackers[1];
  assert.ok(child, 'a real child tracker is available for fault injection');
  Object.defineProperty(child, 'start', {
    configurable: true,
    get: () => () => {},
    set() { faultInjected = true; throw new Error('injected tracker retirement failure'); },
  });

  setNetworkActivityPolicy(() => ({ migration: true, restart: false }));
  assert.equal(await value.remove(infoHash, false), true, 'store/torrent destruction survives retirement faults');
  assert.equal(reentered, true);
  assert.equal(faultInjected, true);
  assert.equal(torrent.destroyed, true);
  exerciseRetiredDiscovery(snapshot, torrent);
  await delay(150);
  assert.deepEqual(httpFixture.requests, []);
  assert.deepEqual(udpFixture.packets, []);
});

test('blocked removal retires a detached parent during an in-flight announce rebuild', { timeout: 20000 }, async t => {
  const cleanup = cleanupQueue(t);
  usePolicy(t, { migration: false, restart: false });
  const root = temporaryDirectory(cleanup);
  const httpFixture = await httpTracker(cleanup);
  const udpFixture = await udpTracker(cleanup);
  const value = engine(cleanup);
  await listening(value);
  const { torrent, infoHash } = await addTorrent(value, root, [httpFixture.url, udpFixture.url], '8');
  await waitFor(() => httpStarted(httpFixture) && udpStarted(udpFixture), 'rebuild fixture started');
  const snapshot = snapshotDiscovery(torrent);
  const parent = snapshot.discovery.tracker;
  const nativeDestroy = parent.destroy.bind(parent);
  const pendingDestroys = [];
  let released = false;
  parent.destroy = callback => { pendingDestroys.push(() => nativeDestroy(callback)); };
  const releaseDestroy = () => {
    if (released) return;
    released = true;
    for (const release of pendingDestroys.splice(0)) release();
  };
  const rebuilding = rebuildDiscoveryAnnounce(torrent, [httpFixture.url, udpFixture.url]);
  cleanup(async () => { releaseDestroy(); await rebuilding; });
  assert.equal(snapshot.discovery.tracker, null, 'rebuild detached the retiring parent');
  clearHttp(httpFixture);
  clearUdp(udpFixture);

  setNetworkActivityPolicy(() => ({ migration: false, restart: true }));
  assert.equal(await value.remove(infoHash, false), true);
  snapshot.probeTrackerCreation();
  releaseDestroy();
  await rebuilding;
  exerciseRetiredDiscovery(snapshot, torrent);
  await delay(150);
  assert.equal(snapshot.replacementConstructions(), 0, 'the pending rebuild constructed no replacement');
  assert.deepEqual(httpFixture.requests, []);
  assert.deepEqual(udpFixture.packets, []);
});

test('blocked engine destroy retires every torrent without stopped or replacement announces', { timeout: 20000 }, async t => {
  const cleanup = cleanupQueue(t);
  usePolicy(t, { migration: false, restart: false });
  const root = temporaryDirectory(cleanup);
  const httpFixture = await httpTracker(cleanup);
  const udpFixture = await udpTracker(cleanup);
  const value = engine(cleanup);
  await listening(value);
  const first = await addTorrent(value, root, [httpFixture.url, udpFixture.url], 'b');
  const second = await addTorrent(value, root, [httpFixture.url, udpFixture.url], 'c');
  await waitFor(() => httpStarted(httpFixture, 2) && udpStarted(udpFixture, 2), 'both torrents started');
  const snapshots = [snapshotDiscovery(first.torrent), snapshotDiscovery(second.torrent)];
  clearHttp(httpFixture);
  clearUdp(udpFixture);

  setNetworkActivityPolicy(() => ({ migration: false, restart: true }));
  await value.destroy();
  for (let index = 0; index < snapshots.length; index++) {
    exerciseRetiredDiscovery(snapshots[index], [first.torrent, second.torrent][index]);
  }
  await delay(200);
  assert.deepEqual(httpFixture.requests, []);
  assert.deepEqual(udpFixture.packets, []);
});

test('blocked addition rollback uses exact safe destruction', { timeout: 20000 }, async t => {
  const cleanup = cleanupQueue(t);
  usePolicy(t, { migration: false, restart: false });
  const root = temporaryDirectory(cleanup);
  const httpFixture = await httpTracker(cleanup);
  const udpFixture = await udpTracker(cleanup);
  const value = engine(cleanup);
  await listening(value);
  const { addition, torrent } = await addTorrent(value, root, [httpFixture.url, udpFixture.url], 'd');
  await waitFor(() => httpStarted(httpFixture) && udpStarted(udpFixture), 'rollback fixture started');
  const snapshot = snapshotDiscovery(torrent);
  clearHttp(httpFixture);
  clearUdp(udpFixture);

  setNetworkActivityPolicy(() => ({ migration: true, restart: false }));
  assert.equal(await value.rollbackAddition(addition), true);
  assert.equal(torrent.destroyed, true);
  exerciseRetiredDiscovery(snapshot, torrent);
  await delay(150);
  assert.deepEqual(httpFixture.requests, []);
  assert.deepEqual(udpFixture.packets, []);
});

test('a policy flip during client.remove is enforced at the actual _destroy boundary', { timeout: 20000 }, async t => {
  const cleanup = cleanupQueue(t);
  usePolicy(t, { migration: false, restart: false });
  const root = temporaryDirectory(cleanup);
  const httpFixture = await httpTracker(cleanup);
  const udpFixture = await udpTracker(cleanup);
  const value = engine(cleanup);
  await listening(value);
  const { torrent, infoHash } = await addTorrent(value, root, [httpFixture.url, udpFixture.url], 'f');
  await waitFor(() => httpStarted(httpFixture) && udpStarted(udpFixture), 'policy-race fixture started');
  const snapshot = snapshotDiscovery(torrent);
  clearHttp(httpFixture);
  clearUdp(udpFixture);

  const removing = value.remove(infoHash, false);
  setNetworkActivityPolicy(() => ({ migration: false, restart: true }));
  assert.equal(await removing, true);
  exerciseRetiredDiscovery(snapshot, torrent);
  await delay(150);
  assert.deepEqual(httpFixture.requests, [], 'the delayed actual destroy emits no HTTP stopped announce');
  assert.deepEqual(udpFixture.packets, [], 'the delayed actual destroy emits no UDP stopped announce');
});

test('blocked deleteData removal still destroys the store without announces', { timeout: 20000 }, async t => {
  const cleanup = cleanupQueue(t);
  usePolicy(t, { migration: false, restart: false });
  const root = temporaryDirectory(cleanup);
  const httpFixture = await httpTracker(cleanup);
  const udpFixture = await udpTracker(cleanup);
  const value = engine(cleanup);
  await listening(value);
  const source = path.join(root, 'delete.bin');
  fs.writeFileSync(source, crypto.randomBytes(128 * 1024));
  const metadata = await new Promise((resolve, reject) => {
    createTorrent(source, (error, torrent) => error ? reject(error) : resolve(torrent));
  });
  const addition = await value.add(metadata, { path: root, allowExisting: true, announce: [httpFixture.url, udpFixture.url] });
  const torrent = value.client.torrents[0];
  await waitFor(() => httpStarted(httpFixture) && udpStarted(udpFixture), 'delete fixture started');
  const snapshot = snapshotDiscovery(torrent);
  clearHttp(httpFixture);
  clearUdp(udpFixture);

  setNetworkActivityPolicy(() => ({ migration: true, restart: false }));
  assert.equal(await value.remove(addition.infoHash, true), true);
  assert.equal(torrent.destroyed, true);
  assert.equal(fs.existsSync(source), false, 'native destroyStore deletion still ran');
  exerciseRetiredDiscovery(snapshot, torrent);
  await delay(150);
  assert.deepEqual(httpFixture.requests, []);
  assert.deepEqual(udpFixture.packets, []);
});

test('unblocked remove retains native HTTP and UDP stopped announces', { timeout: 20000 }, async t => {
  const cleanup = cleanupQueue(t);
  usePolicy(t, { migration: false, restart: false });
  const root = temporaryDirectory(cleanup);
  const httpFixture = await httpTracker(cleanup);
  const udpFixture = await udpTracker(cleanup);
  const value = engine(cleanup);
  await listening(value);
  const { torrent, infoHash } = await addTorrent(value, root, [httpFixture.url, udpFixture.url], 'e');
  await waitFor(() => httpStarted(httpFixture) && udpStarted(udpFixture), 'control started');
  assert.notEqual(torrent.discovery?.pairedOnly, true);
  clearHttp(httpFixture);
  clearUdp(udpFixture);

  assert.equal(await value.remove(infoHash, false), true);
  await waitFor(() => httpStopped(httpFixture) && udpStopped(udpFixture), 'native stopped announces');
  assert.equal(torrent.destroyed, true);
});

test('blocked HF hybrid cleanup removes the exact live torrent without tracker announces', { timeout: 20000 }, async t => {
  const cleanup = cleanupQueue(t);
  usePolicy(t, { migration: false, restart: false });
  const root = temporaryDirectory(cleanup);
  const httpFixture = await httpTracker(cleanup);
  const udpFixture = await udpTracker(cleanup);
  const value = engine(cleanup);
  await listening(value);

  const payload = crypto.randomBytes(256 * 1024);
  const source = path.join(root, 'source.gguf');
  fs.writeFileSync(source, payload);
  const identity = {
    repoId: 'fixture/model', revision: 'a'.repeat(40), filePath: 'model.gguf',
    size: payload.length, sha256: crypto.createHash('sha256').update(payload).digest('hex'),
  };
  const metadata = await createHybridManifest(source, identity);
  const plan = { identity, metadata: metadata.toString('base64'), peers: [] };
  const ranges = http.createServer(async (request, response) => {
    await delay(1000);
    if (response.destroyed) return;
    const match = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range || '');
    if (!match) { response.writeHead(400); response.end(); return; }
    const start = Number(match[1]), end = Number(match[2]);
    response.writeHead(206, {
      'content-range': `bytes ${start}-${end}/${payload.length}`,
      'content-length': end - start + 1,
    });
    response.end(payload.subarray(start, end + 1));
  });
  await new Promise(resolve => ranges.listen(0, '127.0.0.1', resolve));
  cleanup(() => new Promise(resolve => { ranges.close(resolve); ranges.closeAllConnections?.(); }));
  const fetchImpl = (_url, options) => fetch(`http://127.0.0.1:${ranges.address().port}/model`, options);

  let realStartDiscovery;
  let hybridTorrent;
  let removedIdentity;
  let injected = false;
  value.client.on('add', torrent => { realStartDiscovery ??= torrent._startDiscovery; });
  const remove = value.client.remove.bind(value.client);
  value.client.remove = async (identity, ...args) => {
    removedIdentity = identity;
    return remove(identity, ...args);
  };
  const controller = new AbortController();
  const downloading = downloadHybrid({
    identity, plan, dest: path.join(root, 'received.gguf'), approvedRoot: root,
    client: value.client, signal: controller.signal, fetchImpl,
    onProgress: progress => {
      if (progress.phase !== 'downloading' || injected) return;
      hybridTorrent = value.client.torrents.find(torrent => torrent._hfHybrid);
      assert.ok(hybridTorrent && realStartDiscovery, 'live HF torrent and its original discovery starter');
      hybridTorrent.discovery = null;
      hybridTorrent.private = false;
      hybridTorrent.announce = [httpFixture.url, udpFixture.url];
      hybridTorrent._startDiscovery = realStartDiscovery;
      realStartDiscovery.call(hybridTorrent);
      injected = true;
    },
  });
  cleanup(() => downloading.catch(() => {}));
  await waitFor(() => injected && httpStarted(httpFixture) && udpStarted(udpFixture), 'injected HF discovery started');
  const snapshot = snapshotDiscovery(hybridTorrent);
  clearHttp(httpFixture);
  clearUdp(udpFixture);

  setNetworkActivityPolicy(() => ({ migration: true, restart: false }));
  controller.abort();
  await assert.rejects(downloading, { name: 'AbortError' });
  assert.equal(removedIdentity, hybridTorrent, 'HF cleanup removes the captured object, not a same-hash lookup');
  assert.equal(hybridTorrent.destroyed, true);
  exerciseRetiredDiscovery(snapshot, hybridTorrent);
  await delay(150);
  assert.deepEqual(httpFixture.requests, []);
  assert.deepEqual(udpFixture.packets, []);
});

test('blocked metadata preview cancellation emits no stopped or late tracker announces', { timeout: 20000 }, async t => {
  const cleanup = cleanupQueue(t);
  usePolicy(t, { migration: false, restart: false });
  const httpFixture = await httpTracker(cleanup);
  const udpFixture = await udpTracker(cleanup);
  const controller = new AbortController();
  const pending = inspectTorrent(`magnet:?xt=urn:btih:${'9'.repeat(40)}`, {
    signal: controller.signal, timeout: 10000, dht: false,
    announce: [httpFixture.url, udpFixture.url], allowPeerAddresses: true,
  });
  cleanup(() => pending.catch(() => {}));
  await waitFor(() => httpStarted(httpFixture) && udpStarted(udpFixture), 'preview trackers started');
  clearHttp(httpFixture);
  clearUdp(udpFixture);

  setNetworkActivityPolicy(() => ({ migration: true, restart: false }));
  controller.abort();
  await assert.rejects(pending, /Preview cancelled/);
  await delay(200);
  assert.deepEqual(httpFixture.requests, [], 'preview client destruction emits no HTTP stopped request');
  assert.deepEqual(udpFixture.packets, [], 'preview client destruction emits no UDP stopped packet');
});

test('unblocked metadata preview cancellation retains native stopped announces', { timeout: 20000 }, async t => {
  const cleanup = cleanupQueue(t);
  usePolicy(t, { migration: false, restart: false });
  const httpFixture = await httpTracker(cleanup);
  const udpFixture = await udpTracker(cleanup);
  const controller = new AbortController();
  const pending = inspectTorrent(`magnet:?xt=urn:btih:${'4'.repeat(40)}`, {
    signal: controller.signal, timeout: 10000, dht: false,
    announce: [httpFixture.url, udpFixture.url], allowPeerAddresses: true,
  });
  cleanup(() => pending.catch(() => {}));
  await waitFor(() => httpStarted(httpFixture) && udpStarted(udpFixture), 'preview control trackers started');
  clearHttp(httpFixture);
  clearUdp(udpFixture);

  controller.abort();
  await assert.rejects(pending, /Preview cancelled/);
  await waitFor(() => httpStopped(httpFixture) && udpStopped(udpFixture), 'native preview stopped announces');
});

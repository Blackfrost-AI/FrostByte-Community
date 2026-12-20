import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createShareMetadata, TorrentEngine } from '../src/main/torrent.js';
import {
  NETWORK_MIGRATION_BLOCKED,
  setNetworkActivityPolicy,
} from '../src/main/torrent-policy.js';

const UNBLOCKED = { migration: false, restart: false };
const BLOCKED = { migration: true, restart: false };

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

function usePolicy(cleanup, state = UNBLOCKED) {
  setNetworkActivityPolicy(() => state);
  cleanup(() => setNetworkActivityPolicy());
}

function deferred() {
  let resolve;
  const promise = new Promise(resolvePromise => { resolve = resolvePromise; });
  return { promise, resolve };
}

function temporaryDirectory(cleanup) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-work-start-gate-'));
  cleanup(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

async function httpTracker(cleanup) {
  const requests = [];
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    requests.push({ event: url.searchParams.get('event') || 'update' });
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.end(Buffer.from('d8:intervali1800e5:peers0:e'));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  cleanup(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections?.();
  }));
  return {
    requests,
    url: `http://127.0.0.1:${server.address().port}/announce`,
    started: () => requests.filter(request => request.event === 'started').length,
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
    setNetworkActivityPolicy(() => UNBLOCKED);
    if (!value._destroyed) await value.destroy();
  });
  return value;
}

function observeStarts(value, { afterAdd } = {}) {
  let adds = 0;
  let discoveryStarts = 0;
  const add = value.client.add.bind(value.client);
  value.client.add = (...args) => {
    adds++;
    const torrent = add(...args);
    afterAdd?.(torrent);
    return torrent;
  };
  value.client.on('add', torrent => {
    const startDiscovery = torrent._startDiscovery;
    torrent._startDiscovery = function observedStartDiscovery(...args) {
      const previous = this.discovery;
      const result = startDiscovery.apply(this, args);
      if (!previous && this.discovery && !this.discovery.pairedOnly) discoveryStarts++;
      return result;
    };
  });
  return { adds: () => adds, discoveryStarts: () => discoveryStarts };
}

function holdClientGet(value, cleanup) {
  const entered = deferred();
  const release = deferred();
  const get = value.client.get.bind(value.client);
  value.client.get = async (...args) => {
    entered.resolve();
    await release.promise;
    return get(...args);
  };
  cleanup(() => release.resolve());
  return { entered: entered.promise, release: () => release.resolve() };
}

async function waitFor(check, message) {
  for (let attempt = 0; attempt < 500; attempt++) {
    if (await check()) return;
    await delay(20);
  }
  throw new Error(`Timed out waiting for ${message}`);
}

async function listening(value) {
  await waitFor(() => value.client.listening && value.port, 'WebTorrent listener');
}

function magnet(character) {
  return `magnet:?xt=urn:btih:${character.repeat(40)}`;
}

function savedRecord(root, character = 'b') {
  return {
    infohash: character.repeat(40),
    magnet: magnet(character),
    path: path.join(root, 'restored'),
    paused: false,
    explicitShare: true,
    inventoryId: 'durable-model-intent',
    hfSource: false,
    completionHandled: false,
    addedAt: 123,
    seededMs: 456,
    uploadedBytes: 789,
  };
}

async function assertNoStart(value, observed, tracker) {
  await delay(120);
  assert.equal(observed.adds(), 0, 'client.add was never called');
  assert.equal(observed.discoveryStarts(), 0, 'no real discovery was constructed');
  assert.deepEqual(tracker.requests, [], 'no tracker announce or stopped request');
  assert.deepEqual(value.client.torrents, [], 'no live torrent or deferred native object');
}

test('policy flip during deferred add preparation rejects before add and preserves intent', { timeout: 20000 }, async t => {
  const cleanup = cleanupQueue(t);
  usePolicy(cleanup);
  const root = temporaryDirectory(cleanup);
  const tracker = await httpTracker(cleanup);
  const value = engine(cleanup);
  await listening(value);
  const observed = observeStarts(value);
  const held = holdClientGet(value, cleanup);
  value.userPaused.add('saved-user-pause');
  value.autoQueued.push('saved-auto-queue');

  const pending = value.add(magnet('a'), {
    path: path.join(root, 'added'),
    announce: [tracker.url],
    explicitShare: true,
    inventoryId: 'new-model-intent',
  });
  cleanup(async () => { held.release(); await pending.catch(() => {}); });
  await held.entered;
  setNetworkActivityPolicy(() => BLOCKED);
  held.release();

  await assert.rejects(pending, { code: NETWORK_MIGRATION_BLOCKED });
  await assertNoStart(value, observed, tracker);
  assert.deepEqual([...value.userPaused], ['saved-user-pause']);
  assert.deepEqual(value.autoQueued, ['saved-auto-queue']);
  assert.deepEqual(value.sessions(), [], 'no durable session intent was created');
});

test('unblocked add control retains client.add, discovery, and started announce', { timeout: 20000 }, async t => {
  const cleanup = cleanupQueue(t);
  usePolicy(cleanup);
  const root = temporaryDirectory(cleanup);
  const tracker = await httpTracker(cleanup);
  const value = engine(cleanup);
  await listening(value);
  const observed = observeStarts(value);
  const held = holdClientGet(value, cleanup);

  const pending = value.add(magnet('c'), { path: path.join(root, 'added'), announce: [tracker.url] });
  cleanup(async () => { held.release(); await pending.catch(() => {}); });
  await held.entered;
  held.release();
  const addition = await pending;

  assert.equal(addition.infoHash, 'c'.repeat(40));
  assert.equal(observed.adds(), 1);
  await waitFor(() => observed.discoveryStarts() === 1 && tracker.started() === 1, 'normal add discovery');
});

test('add rolls back a live created torrent when wiring throws after client.add', { timeout: 20000 }, async t => {
  const cleanup = cleanupQueue(t);
  usePolicy(cleanup);
  const root = temporaryDirectory(cleanup);
  const value = engine(cleanup);
  await listening(value);
  let created;
  const add = value.client.add.bind(value.client);
  value.client.add = (...args) => { created = add(...args); return created; };
  value._wire = () => { throw new Error('injected wiring failure'); };

  await assert.rejects(value.add(magnet('7'), { path: path.join(root, 'added') }), /injected wiring failure/);
  assert.ok(created);
  assert.equal(created.destroyed, true, 'the exact live torrent is rolled back after wiring fails');
  assert.equal(value.client.torrents.includes(created), false);
});

test('add rolls back a live object when the startup wait fails before infoHash', { timeout: 20000 }, async t => {
  const cleanup = cleanupQueue(t);
  usePolicy(cleanup);
  const root = temporaryDirectory(cleanup);
  const value = engine(cleanup);
  await listening(value);
  const live = new EventEmitter();
  Object.assign(live, {
    infoHash: null,
    destroyed: false,
    destroyCalls: 0,
    destroy(_options, callback) { this.destroyCalls++; this.destroyed = true; callback?.(); },
  });
  value._wire = () => {};
  value.client.add = () => {
    queueMicrotask(() => live.emit('error', new Error('injected startup failure')));
    return live;
  };

  await assert.rejects(value.add(magnet('8'), { path: path.join(root, 'added') }), /injected startup failure/);
  assert.equal(live.destroyCalls, 1, 'rollback destroyed the exact live object');
  assert.equal(live.destroyed, true);
});

test('policy flip during deferred restore preparation preserves the saved record and starts nothing', { timeout: 20000 }, async t => {
  const cleanup = cleanupQueue(t);
  usePolicy(cleanup);
  const root = temporaryDirectory(cleanup);
  const tracker = await httpTracker(cleanup);
  const value = engine(cleanup);
  await listening(value);
  const observed = observeStarts(value);
  const held = holdClientGet(value, cleanup);
  const record = savedRecord(root);
  const before = structuredClone(record);

  const pending = value.restore(record, { announce: [tracker.url] });
  cleanup(async () => { held.release(); await pending.catch(() => {}); });
  await held.entered;
  setNetworkActivityPolicy(() => BLOCKED);
  held.release();

  await assert.rejects(pending, { code: NETWORK_MIGRATION_BLOCKED });
  await assertNoStart(value, observed, tracker);
  assert.deepEqual(record, before, 'the durable input record was not mutated');
  assert.deepEqual(value.sessions(), [], 'no replacement durable intent was published');
});

test('unblocked restore control retains client.add, discovery, and started announce', { timeout: 20000 }, async t => {
  const cleanup = cleanupQueue(t);
  usePolicy(cleanup);
  const root = temporaryDirectory(cleanup);
  const tracker = await httpTracker(cleanup);
  const value = engine(cleanup);
  await listening(value);
  const observed = observeStarts(value);
  const held = holdClientGet(value, cleanup);

  const pending = value.restore(savedRecord(root, 'd'), { announce: [tracker.url] });
  cleanup(async () => { held.release(); await pending.catch(() => {}); });
  await held.entered;
  held.release();
  const restored = await pending;

  assert.equal(restored.infoHash, 'd'.repeat(40));
  assert.equal(restored._explicitShare, true);
  assert.equal(restored._inventoryId, 'durable-model-intent');
  assert.equal(observed.adds(), 1);
  await waitFor(() => observed.discoveryStarts() === 1 && tracker.started() === 1, 'normal restore discovery');
});

test('policy flip during deferred share review closes preparation without client.add or announce', { timeout: 20000 }, async t => {
  const cleanup = cleanupQueue(t);
  usePolicy(cleanup);
  const root = temporaryDirectory(cleanup);
  const tracker = await httpTracker(cleanup);
  const reviewEntered = deferred();
  const reviewRelease = deferred();
  const value = engine(cleanup, {
    afterShareReview: async () => {
      reviewEntered.resolve();
      await reviewRelease.promise;
    },
  });
  await listening(value);
  const observed = observeStarts(value);
  const source = path.join(root, 'model.bin');
  fs.writeFileSync(source, Buffer.alloc(128 * 1024, 7));

  const pending = value.seed(source, { announce: [tracker.url], inventoryId: 'reviewed-model' });
  cleanup(async () => { reviewRelease.resolve(); await pending.catch(() => {}); });
  await reviewEntered.promise;
  setNetworkActivityPolicy(() => BLOCKED);
  reviewRelease.resolve();

  await assert.rejects(pending, { code: NETWORK_MIGRATION_BLOCKED });
  await assertNoStart(value, observed, tracker);
  assert.deepEqual(value.sessions(), []);
});

test('policy flip after the pre-add check suppresses deferred discovery until explicit unblocked resume', { timeout: 20000 }, async t => {
  const cleanup = cleanupQueue(t);
  usePolicy(cleanup);
  const root = temporaryDirectory(cleanup);
  const tracker = await httpTracker(cleanup);
  const value = engine(cleanup);
  await listening(value);
  const observed = observeStarts(value, {
    afterAdd: () => setNetworkActivityPolicy(() => BLOCKED),
  });

  const addition = await value.add(magnet('e'), { path: path.join(root, 'added'), announce: [tracker.url] });
  await delay(150);
  const torrent = value.client.torrents[0];
  assert.ok(torrent);
  assert.equal(observed.adds(), 1, 'the operation passed its synchronous pre-add assertion');
  assert.equal(observed.discoveryStarts(), 0, 'the later native boundary failed closed');
  assert.deepEqual(tracker.requests, [], 'no deferred started announce');
  assert.equal(torrent.paused, true);
  assert.equal(value.userPaused.has(addition.infoHash), false, 'no explicit user pause was invented');

  const guardedStart = torrent._startDiscovery;
  let failStart = true;
  torrent._startDiscovery = function failOnceStartDiscovery(...args) {
    if (failStart) {
      failStart = false;
      throw new Error('injected discovery start failure');
    }
    return guardedStart.apply(this, args);
  };
  setNetworkActivityPolicy(() => UNBLOCKED);
  await assert.rejects(value.resume(addition.infoHash), /injected discovery start failure/);
  assert.equal(observed.discoveryStarts(), 0, 'the failed native start did not construct discovery');
  assert.equal(await value.resume(addition.infoHash), true, 'the suspension marker survives a thrown start');
  await waitFor(() => observed.discoveryStarts() === 1 && tracker.started() === 1, 'explicit unblocked retry');
  assert.equal(torrent.paused, false);
});

test('blocked explicit resume preserves saved intent and unblocked control resumes normally', async t => {
  const cleanup = cleanupQueue(t);
  usePolicy(cleanup, BLOCKED);
  const infoHash = 'f'.repeat(40);
  const events = [];
  const torrent = {
    infoHash,
    paused: true,
    wires: [],
    _peers: new Map(),
    _resumePeers: ['192.0.2.20:6881'],
    _explicitShare: false,
    _inventoryId: 'saved-inventory',
    pause() { events.push('pause'); this.paused = true; },
    resume() { events.push('resume'); this.paused = false; },
    addPeer(peer) { events.push(`addPeer:${peer}`); },
    removePeer() {},
  };
  const value = Object.create(TorrentEngine.prototype);
  Object.assign(value, {
    client: { get: async () => torrent },
    userPaused: new Set([infoHash]),
    autoQueued: [infoHash],
    _shape: current => ({ infoHash: current.infoHash, paused: current.paused }),
    emit() {},
  });

  await assert.rejects(value.resume(infoHash), { code: NETWORK_MIGRATION_BLOCKED });
  assert.equal(events.includes('resume'), false);
  assert.equal(events.some(event => event.startsWith('addPeer:')), false);
  assert.equal(torrent.paused, true);
  assert.equal(torrent._explicitShare, false);
  assert.equal(torrent._inventoryId, 'saved-inventory');
  assert.deepEqual(torrent._resumePeers, ['192.0.2.20:6881']);
  assert.deepEqual([...value.userPaused], [infoHash]);
  assert.deepEqual(value.autoQueued, [infoHash]);

  setNetworkActivityPolicy(() => UNBLOCKED);
  events.length = 0;
  assert.equal(await value.resume(infoHash), true);
  assert.deepEqual(events, ['resume', 'addPeer:192.0.2.20:6881']);
  assert.equal(torrent.paused, false);
  assert.deepEqual(torrent._resumePeers, []);
  assert.equal(value.userPaused.has(infoHash), false);
  assert.deepEqual(value.autoQueued, []);
});

test('blocked resume of an active torrent rejects before rollback can pause or disconnect it', async t => {
  const cleanup = cleanupQueue(t);
  usePolicy(cleanup, BLOCKED);
  const infoHash = '1'.repeat(40);
  const events = [];
  const peer = { addr: '192.0.2.30:6881', destroy() { events.push('peer-destroy'); } };
  const torrent = {
    infoHash,
    paused: false,
    wires: [{ destroy() { events.push('wire-destroy'); } }],
    _peers: new Map([['peer', peer]]),
    _resumePeers: [],
    _explicitShare: true,
    _inventoryId: 'active-inventory',
    pause() { events.push('pause'); this.paused = true; },
    resume() { events.push('resume'); this.paused = false; },
    addPeer() { events.push('addPeer'); },
    removePeer() { events.push('removePeer'); },
  };
  const value = Object.create(TorrentEngine.prototype);
  Object.assign(value, {
    client: { get: async () => torrent },
    userPaused: new Set(),
    autoQueued: [],
    _shape: current => ({ infoHash: current.infoHash, paused: current.paused }),
    emit() {},
  });

  await assert.rejects(value.resume(infoHash), { code: NETWORK_MIGRATION_BLOCKED });
  assert.deepEqual(events, [], 'no pause, peer teardown, resume, or peer addition occurred');
  assert.equal(torrent.paused, false);
  assert.equal(torrent._explicitShare, true);
  assert.equal(torrent._inventoryId, 'active-inventory');
  assert.equal(value.userPaused.has(infoHash), false);
});

test('post-add restore policy flip closes only the exact new object and preserves the saved record', { timeout: 20000 }, async t => {
  const cleanup = cleanupQueue(t);
  usePolicy(cleanup);
  const root = temporaryDirectory(cleanup);
  const tracker = await httpTracker(cleanup);
  const value = engine(cleanup);
  await listening(value);
  const observed = observeStarts(value, { afterAdd: () => setNetworkActivityPolicy(() => BLOCKED) });
  const record = savedRecord(root, '2');
  const before = structuredClone(record);

  await assert.rejects(value.restore(record, { announce: [tracker.url] }), { code: NETWORK_MIGRATION_BLOCKED });
  await delay(120);
  assert.equal(observed.adds(), 1);
  assert.equal(observed.discoveryStarts(), 0);
  assert.deepEqual(tracker.requests, []);
  assert.deepEqual(value.client.torrents, [], 'the exact new restore object was rolled back');
  assert.deepEqual(record, before);
  assert.deepEqual(value.sessions(), []);
});

test('blocked duplicate restore never destroys or rewrites the same-hash survivor', { timeout: 20000 }, async t => {
  const cleanup = cleanupQueue(t);
  usePolicy(cleanup);
  const root = temporaryDirectory(cleanup);
  const tracker = await httpTracker(cleanup);
  const value = engine(cleanup);
  await listening(value);
  const record = savedRecord(root, '3');
  await value.add(record.magnet, { path: record.path, announce: [] });
  const survivor = value.client.torrents[0];
  const discovery = survivor.discovery;
  const announce = survivor.announce;
  value.client.get = async () => null;
  const observed = observeStarts(value, { afterAdd: () => setNetworkActivityPolicy(() => BLOCKED) });

  await assert.rejects(value.restore(record, { announce: [tracker.url] }), { code: NETWORK_MIGRATION_BLOCKED });
  await delay(120);
  assert.equal(observed.adds(), 1);
  assert.deepEqual(value.client.torrents, [survivor]);
  assert.equal(survivor.destroyed, false);
  assert.equal(survivor.discovery, discovery);
  assert.equal(survivor.announce, announce);
  assert.deepEqual(tracker.requests, []);
});

test('post-add policy flip blocks HF WebSeed until explicit unblocked resume', { timeout: 20000 }, async t => {
  const cleanup = cleanupQueue(t);
  usePolicy(cleanup);
  const root = temporaryDirectory(cleanup);
  const source = path.join(root, 'source.bin');
  const payload = Buffer.alloc(128 * 1024, 11);
  fs.writeFileSync(source, payload);
  const share = await createShareMetadata(source);
  const revision = 'a'.repeat(40);
  const requests = [];
  const releaseFetches = deferred();
  cleanup(() => releaseFetches.resolve());
  const fetchImpl = async (_url, { headers } = {}) => {
    requests.push(headers?.Range || 'request');
    await releaseFetches.promise;
    const match = /^bytes=(\d+)-(\d+)$/.exec(headers?.Range || '');
    assert.ok(match, 'HF WebSeed requested a bounded byte range');
    const start = Number(match[1]);
    const end = Number(match[2]);
    const body = payload.subarray(start, end + 1);
    return new Response(body, {
      status: 206,
      headers: {
        'content-range': `bytes ${start}-${end}/${payload.length}`,
        'content-length': String(body.length),
      },
    });
  };
  const value = engine(cleanup, { tracker: false });
  await listening(value);
  observeStarts(value, { afterAdd: () => setNetworkActivityPolicy(() => BLOCKED) });
  const destination = path.join(root, 'destination');
  const addition = await value.add(share.metadata, {
    path: destination,
    allowExisting: true,
    hfWebSeed: { repoId: 'Qwen/Qwen3-Test', revision },
    hfWebSeedFetch: fetchImpl,
  });
  await delay(150);
  const torrent = value.client.torrents[0];
  assert.ok(torrent);
  assert.deepEqual(requests, [], 'blocked ready handling attached no WebSeed and fetched no bytes');
  assert.equal(torrent._hfWebSeedAttached, undefined);

  setNetworkActivityPolicy(() => UNBLOCKED);
  assert.equal(await value.resume(addition.infoHash), true);
  await waitFor(() => requests.length > 0, 'explicit unblocked WebSeed retry');
  const firstAttachment = torrent._hfWebSeedAttached;
  assert.ok(firstAttachment);
  const firstRequestCount = requests.length;

  assert.equal(await value.pause(addition.infoHash), true);
  assert.equal(torrent._hfWebSeedAttached, null, 'pause clears the destroyed WebConn attachment');
  assert.equal(await value.resume(addition.infoHash), true);
  await waitFor(() => requests.length > firstRequestCount
    && torrent._hfWebSeedAttached && torrent._hfWebSeedAttached !== firstAttachment,
  'fresh WebSeed attachment after an ordinary pause/resume');
});

test('paused-before-ready HF WebSeed stays detached until explicit resume and recovers after pause/resume', { timeout: 20000 }, async t => {
  const cleanup = cleanupQueue(t);
  usePolicy(cleanup);
  const root = temporaryDirectory(cleanup);
  const source = path.join(root, 'source.bin');
  const payload = Buffer.alloc(128 * 1024, 12);
  fs.writeFileSync(source, payload);
  const share = await createShareMetadata(source);
  const requests = [];
  const releaseFetches = deferred();
  cleanup(() => releaseFetches.resolve());
  const fetchImpl = async (_url, { headers } = {}) => {
    requests.push(headers?.Range || 'request');
    await releaseFetches.promise;
    const match = /^bytes=(\d+)-(\d+)$/.exec(headers?.Range || '');
    assert.ok(match, 'HF WebSeed requested a bounded byte range');
    const start = Number(match[1]);
    const end = Number(match[2]);
    const body = payload.subarray(start, end + 1);
    return new Response(body, {
      status: 206,
      headers: {
        'content-range': `bytes ${start}-${end}/${payload.length}`,
        'content-length': String(body.length),
      },
    });
  };
  const value = engine(cleanup, { tracker: false });
  await listening(value);
  observeStarts(value, { afterAdd: torrent => torrent.pause() });
  const addition = await value.add(share.metadata, {
    path: path.join(root, 'destination'),
    allowExisting: true,
    hfWebSeed: { repoId: 'Qwen/Qwen3-Test', revision: 'b'.repeat(40) },
    hfWebSeedFetch: fetchImpl,
  });
  const torrent = value.client.torrents[0];
  assert.ok(torrent);
  assert.equal(torrent.paused, true, 'the native pause predates ready');
  await delay(150);
  assert.deepEqual(requests, [], 'paused ready handling fetched no HTTP ranges');
  assert.equal(torrent._hfWebSeedAttached, undefined, 'paused ready handling attached no WebSeed');

  assert.equal(await value.resume(addition.infoHash), true);
  await waitFor(() => requests.length > 0 && torrent._hfWebSeedAttached, 'explicit unblocked WebSeed attachment');
  const firstAttachment = torrent._hfWebSeedAttached;
  const firstRequestCount = requests.length;
  assert.equal(await value.pause(addition.infoHash), true);
  assert.equal(torrent._hfWebSeedAttached, null);
  await delay(100);
  assert.equal(requests.length, firstRequestCount, 'ordinary pause starts no fresh HTTP ranges');
  assert.equal(await value.resume(addition.infoHash), true);
  await waitFor(() => requests.length > firstRequestCount
    && torrent._hfWebSeedAttached && torrent._hfWebSeedAttached !== firstAttachment,
  'normal pause/resume recovery control');
});

function holdTrackerDestroy(torrent, entered, release) {
  const parent = torrent.discovery?.tracker;
  assert.ok(parent, 'a real parent tracker exists at the rebuild boundary');
  const destroy = parent.destroy.bind(parent);
  let held = false;
  parent.destroy = callback => {
    if (held) return destroy(callback);
    held = true;
    entered.resolve();
    release.promise.then(() => {
      // Complete the rebuild await deterministically; native retirement still
      // runs and the policy owner's suites cover its own callback timing.
      callback();
      destroy(() => {});
    });
  };
}

function holdNextTrackerDestroyOnInfoHash(value, entered, release) {
  let created;
  const add = value.client.add.bind(value.client);
  value.client.add = (...args) => {
    created = add(...args);
    created._startDiscovery = () => {};
    const parent = {
      destroyed: false,
      destroy(callback) {
        entered.resolve();
        release.promise.then(() => {
          parent.destroyed = true;
          callback?.();
        });
      },
    };
    created.discovery = {
      tracker: parent,
      destroyed: false,
      _createTracker: () => ({ destroy(callback) { callback?.(); } }),
      destroy(callback) { callback?.(); },
    };
    return created;
  };
  return () => created;
}

test('policy flip during new restore tracker withdrawal rolls back the exact new object', { timeout: 20000 }, async t => {
  const cleanup = cleanupQueue(t);
  usePolicy(cleanup);
  const root = temporaryDirectory(cleanup);
  const tracker = await httpTracker(cleanup);
  const value = engine(cleanup);
  await listening(value);
  const entered = deferred();
  const release = deferred();
  cleanup(() => release.resolve());
  const createdTorrent = holdNextTrackerDestroyOnInfoHash(value, entered, release);
  const record = savedRecord(root, '4');
  const before = structuredClone(record);
  const pending = value.restore(record, { announce: [tracker.url] });
  const rejection = assert.rejects(pending, { code: NETWORK_MIGRATION_BLOCKED });
  cleanup(async () => { release.resolve(); await pending.catch(() => {}); });

  await entered.promise;
  setNetworkActivityPolicy(() => BLOCKED);
  release.resolve();
  await rejection;
  await delay(120);
  assert.equal(createdTorrent().destroyed, true, 'only the exact new restore object was rolled back');
  assert.deepEqual(value.client.torrents, []);
  assert.deepEqual(tracker.requests, [], 'rollback produced no replacement or stopped announce');
  assert.deepEqual(record, before);
  assert.deepEqual(value.sessions(), []);
  setNetworkActivityPolicy(() => UNBLOCKED);
  await delay(120);
  assert.deepEqual(tracker.requests, [], 'clearing policy cannot restart a rolled-back object');
});

test('policy flip during existing restore tracker withdrawal defers one rebuild on the exact survivor', { timeout: 20000 }, async t => {
  const cleanup = cleanupQueue(t);
  usePolicy(cleanup);
  const root = temporaryDirectory(cleanup);
  const tracker = await httpTracker(cleanup);
  const value = engine(cleanup);
  await listening(value);
  const record = savedRecord(root, '5');
  await value.add(record.magnet, { path: record.path, announce: [tracker.url] });
  const survivor = value.client.torrents[0];
  await waitFor(() => tracker.started() === 1, 'survivor initial announce');
  tracker.requests.length = 0;
  const previousTracker = survivor.discovery?.tracker;
  const entered = deferred();
  const release = deferred();
  cleanup(() => release.resolve());
  holdTrackerDestroy(survivor, entered, release);
  const pending = value.restore(record, { announce: [tracker.url] });
  const rejection = assert.rejects(pending, { code: NETWORK_MIGRATION_BLOCKED });
  cleanup(async () => { release.resolve(); await pending.catch(() => {}); });

  await entered.promise;
  setNetworkActivityPolicy(() => BLOCKED);
  release.resolve();
  await rejection;
  assert.deepEqual(value.client.torrents, [survivor]);
  assert.equal(survivor.destroyed, false);
  assert.deepEqual(tracker.requests, [], 'survivor withdrawal produced no replacement or stopped announce');

  setNetworkActivityPolicy(() => UNBLOCKED);
  await delay(150);
  assert.deepEqual(tracker.requests, [], 'clearing policy alone does not start the deferred rebuild');
  const createTracker = survivor.discovery._createTracker.bind(survivor.discovery);
  let failCreate = true;
  survivor.discovery._createTracker = (...args) => {
    if (failCreate) {
      failCreate = false;
      throw new Error('injected survivor rebuild failure');
    }
    return createTracker(...args);
  };
  await assert.rejects(value.resume(record.infohash), /injected survivor rebuild failure/);
  assert.deepEqual(tracker.requests, [], 'a failed replacement start announces nothing');
  assert.equal(await value.resume(record.infohash), true, 'the failed survivor rebuild remains retryable');
  await waitFor(() => tracker.started() === 1, 'explicit unblocked survivor rebuild');
  await delay(100);
  assert.equal(tracker.started(), 1, 'exactly one replacement started announce');
  assert.deepEqual(value.client.torrents, [survivor], 'resume rebuilt the identical survivor');
  assert.equal(survivor.destroyed, false);
  assert.ok(survivor.discovery?.tracker, 'the survivor has a replacement tracker');
  assert.notEqual(survivor.discovery.tracker, previousTracker);
  assert.equal(await value.pause(record.infohash), true);
  assert.equal(await value.resume(record.infohash), true);
  await delay(120);
  assert.equal(tracker.started(), 1, 'subsequent ordinary pause/resume starts no extra announce');
});

test('policy flip during add duplicate tracker withdrawal defers one rebuild on the exact survivor', { timeout: 20000 }, async t => {
  const cleanup = cleanupQueue(t);
  usePolicy(cleanup);
  const root = temporaryDirectory(cleanup);
  const tracker = await httpTracker(cleanup);
  const value = engine(cleanup);
  await listening(value);
  const record = savedRecord(root, '6');
  await value.add(record.magnet, { path: record.path, announce: [tracker.url] });
  const survivor = value.client.torrents[0];
  await waitFor(() => tracker.started() === 1, 'survivor initial announce');
  tracker.requests.length = 0;
  const previousTracker = survivor.discovery?.tracker;
  const entered = deferred();
  const release = deferred();
  cleanup(() => release.resolve());
  holdTrackerDestroy(survivor, entered, release);
  const get = value.client.get.bind(value.client);
  value._find = () => null;
  value.client.get = async () => null;
  const pending = value.add(record.magnet, { path: record.path, announce: [tracker.url] });
  cleanup(async () => { release.resolve(); await pending.catch(() => {}); });

  await entered.promise;
  setNetworkActivityPolicy(() => BLOCKED);
  release.resolve();
  await assert.rejects(pending, { code: NETWORK_MIGRATION_BLOCKED });
  assert.deepEqual(value.client.torrents, [survivor]);
  assert.equal(survivor.destroyed, false, 'duplicate rollback never destroys the survivor');
  assert.deepEqual(tracker.requests, []);

  value.client.get = get;
  setNetworkActivityPolicy(() => UNBLOCKED);
  await delay(150);
  assert.deepEqual(tracker.requests, [], 'clearing policy alone does not start the duplicate survivor rebuild');
  assert.deepEqual(await Promise.all([value.resume(record.infohash), value.resume(record.infohash)]), [true, true]);
  await waitFor(() => tracker.started() === 1, 'concurrent explicit unblocked duplicate survivor rebuilds');
  await delay(100);
  assert.equal(tracker.started(), 1, 'exactly one replacement started announce');
  assert.deepEqual(value.client.torrents, [survivor], 'resume rebuilt the identical duplicate survivor');
  assert.equal(survivor.destroyed, false);
  assert.ok(survivor.discovery?.tracker);
  assert.notEqual(survivor.discovery.tracker, previousTracker);
});

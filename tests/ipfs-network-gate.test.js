import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { IpfsTransfers } from '../src/main/ipfs.js';
import {
  NETWORK_MIGRATION_BLOCKED,
  NETWORK_RESTART_REQUIRED,
  setNetworkActivityPolicy,
} from '../src/main/torrent-policy.js';

const CID = 'QmbsqVAgHZ7dJ4XZi9sZPSHmGkeMJfZ66JstsZaA1x4sM4';
let activity = { migration: false, restart: false };
setNetworkActivityPolicy(() => activity);
const allowNetwork = () => { activity = { migration: false, restart: false }; };
const blockNetwork = (reason = 'migration') => {
  activity = reason === 'restart' ? { migration: false, restart: true } : { migration: true, restart: false };
};
const settle = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const waitFor = async (check, message = 'condition') => {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (check()) return;
    await settle();
  }
  assert.fail(`Timed out waiting for ${message}`);
};
const gateError = (promise, code = NETWORK_MIGRATION_BLOCKED) => assert.rejects(promise, error => {
  assert.equal(error.code, code);
  return true;
});
test.beforeEach(() => { allowNetwork(); setNetworkActivityPolicy(() => activity); });
test.afterEach(() => { allowNetwork(); setNetworkActivityPolicy(); });

async function managerFixture(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'frostbyte-ipfs-network-gate-'));
  const manager = new IpfsTransfers({ directory: home, binaryDirectory: path.join(home, 'no-runtime'), isolated: true });
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  return { manager, home };
}
function job(id, home, sharing = true) {
  return {
    id, source: 'ipfs://' + CID, status: 'done', name: id, folder: id, destination: home,
    files: [], total: 0, kind: 'model', error: '', sharing, shareCid: sharing ? CID : '',
    origin: null, updatedAt: 0, cleared: false, removed: false,
  };
}
function mirror(id, home, sharing = true) {
  return { id, root: home, name: id, files: [], total: 0, sharing, shareCid: sharing ? CID : '', updatedAt: 0 };
}
function fakePublisher(manager, calls, hooks = {}) {
  const publisher = manager.publisher;
  publisher.child = { fake: true };
  publisher.url = 'http://127.0.0.1:5001';
  publisher.publishing = true;
  publisher.stop = async () => {
    calls.push('stop');
    // KuboRuntime.stop() makes the subsequent Model Share pin/rm unreachable
    // before it waits for the child to exit.
    publisher.child = null; publisher.url = null;
    await hooks.stop?.();
  };
  publisher.ensure = async () => {
    calls.push('ensure');
    await hooks.ensure?.();
    publisher.child = { fake: true }; publisher.url = 'http://127.0.0.1:5001';
  };
  publisher.json = async command => {
    calls.push(command);
    if (command === 'pin/ls') return { Keys: { 'stale-cid': {} } };
    return {};
  };
  publisher.request = async command => {
    calls.push(command);
    return { body: { async *[Symbol.asyncIterator]() {} } };
  };
  return publisher;
}
function countPersists(manager) {
  const persist = manager.persist.bind(manager);
  const counter = { count: 0 };
  manager.persist = () => { counter.count++; return persist(); };
  return counter;
}

for (const [reason, code] of [['migration', NETWORK_MIGRATION_BLOCKED], ['restart', NETWORK_RESTART_REQUIRED]]) {
  test(`blocked ${reason} policy prevents start before any job mutation or download work`, async t => {
    blockNetwork(reason);
    const { manager, home } = await managerFixture(t);
    const record = job('ipfs:' + 'a'.repeat(64), home, false);
    record.status = 'paused';
    manager.jobs.set(record.id, record);
    const before = structuredClone(record), calls = [], persists = countPersists(manager);
    manager.download = async () => { calls.push('download'); };
    fakePublisher(manager, calls);
    let error;
    try { manager.start(record); } catch (cause) { error = cause; }
    await manager.running.get(record.id);
    assert.equal(error?.code, code);
    assert.deepEqual(record, before);
    assert.deepEqual(calls, []);
    assert.equal(persists.count, 0);
    assert.equal(manager.running.size, 0);
  });
}

test('blocked sharing disable stops locally and persists only the targeted record without RPC or restart', async t => {
  blockNetwork();
  const { manager, home } = await managerFixture(t);
  const target = job('ipfs:' + 'a'.repeat(64), home), other = job('ipfs:' + 'b'.repeat(64), home);
  other.shareCid = 'other-share-cid';
  manager.jobs.set(target.id, target); manager.jobs.set(other.id, other);
  manager.stats = { uploadSpeed: 99, uploaded: 17, peers: 4 };
  const calls = [], persists = countPersists(manager), publisher = fakePublisher(manager, calls);
  let changes = 0; manager.on('change', () => { changes++; });
  await manager.sharing(target.id, false);
  assert.deepEqual(calls, ['stop']);
  assert.equal(target.sharing, false); assert.equal(other.sharing, true); assert.equal(other.shareCid, 'other-share-cid');
  assert.equal(publisher.publishing, false); assert.equal(publisher.url, null); assert.equal(publisher.child, null);
  assert.deepEqual(manager.stats, { uploadSpeed: 0, uploaded: 17, peers: 0 });
  assert.equal(persists.count, 1); assert.equal(changes, 1);
  const saved = JSON.parse(await fs.readFile(manager.stateFile, 'utf8'));
  assert.equal(saved.find(row => row.id === target.id).sharing, false);
  assert.equal(saved.find(row => row.id === other.id).sharing, true);
});

test('blocked mirror disable remains local and does not restart a publisher for other shares', async t => {
  blockNetwork('restart');
  const { manager, home } = await managerFixture(t);
  const id = 'torrent:' + 'c'.repeat(40), target = mirror(id, home), other = job('ipfs:' + 'd'.repeat(64), home);
  manager.mirrors.set(id, target); manager.jobs.set(other.id, other);
  const calls = [], persists = countPersists(manager), publisher = fakePublisher(manager, calls);
  await manager.mirror(id, false);
  assert.deepEqual(calls, ['stop']);
  assert.equal(target.sharing, false); assert.equal(other.sharing, true);
  assert.equal(publisher.publishing, false); assert.equal(publisher.url, null);
  assert.equal(persists.count, 1);
  const saved = JSON.parse(await fs.readFile(manager.mirrorFile, 'utf8'));
  assert.equal(saved.find(row => row.id === id).sharing, false);
});

test('blocked restartPublisher stops and emits locally but preserves durable sharing intent', async t => {
  blockNetwork();
  const { manager, home } = await managerFixture(t);
  const target = job('ipfs:' + 'e'.repeat(64), home);
  manager.jobs.set(target.id, target); manager.stats = { uploadSpeed: 8, uploaded: 23, peers: 2 };
  const calls = [], publisher = fakePublisher(manager, calls);
  let changes = 0; manager.on('change', () => { changes++; });
  await manager.restartPublisher();
  assert.deepEqual(calls, ['stop']);
  assert.equal(target.sharing, true);
  assert.equal(publisher.publishing, false); assert.equal(publisher.url, null); assert.equal(publisher.child, null);
  assert.deepEqual(manager.stats, { uploadSpeed: 0, uploaded: 23, peers: 0 });
  assert.equal(changes, 1);
});

test('blocked enable rejects at serialized execution before preflight, stop, persistence, or RPC', async t => {
  blockNetwork();
  const { manager, home } = await managerFixture(t);
  const target = job('ipfs:' + 'f'.repeat(64), home, false);
  manager.jobs.set(target.id, target);
  const calls = [], persists = countPersists(manager);
  fakePublisher(manager, calls);
  manager.checkOrigin = async () => { calls.push('origin'); return null; };
  manager.importCollection = async () => { calls.push('import'); return CID; };
  await gateError(manager.sharing(target.id, true));
  assert.deepEqual(calls, []);
  assert.equal(persists.count, 0); assert.equal(target.sharing, false);
});

test('a blocked observation latches through deferred stop even if policy clears before cleanup returns', async t => {
  blockNetwork();
  const { manager, home } = await managerFixture(t);
  const target = job('ipfs:' + '1'.repeat(64), home), other = job('ipfs:' + '2'.repeat(64), home);
  manager.jobs.set(target.id, target); manager.jobs.set(other.id, other);
  const calls = [], release = deferred(), stopped = deferred();
  fakePublisher(manager, calls, { stop: async () => { stopped.resolve(); await release.promise; } });
  const disabling = manager.sharing(target.id, false);
  await stopped.promise;
  allowNetwork(); release.resolve();
  await disabling;
  await settle();
  assert.deepEqual(calls, ['stop']);
  assert.equal(target.sharing, false); assert.equal(other.sharing, true);
  assert.equal(manager.publisher.child, null); assert.equal(manager.publisher.publishing, false);
});

test('a gate flip during ensure tears down a disable without later RPC or publisher restart', async t => {
  allowNetwork();
  const { manager, home } = await managerFixture(t);
  const target = job('ipfs:' + '3'.repeat(64), home), other = job('ipfs:' + '4'.repeat(64), home);
  manager.jobs.set(target.id, target); manager.jobs.set(other.id, other);
  const calls = [], release = deferred(), ensured = deferred();
  fakePublisher(manager, calls, { ensure: async () => { ensured.resolve(); await release.promise; } });
  const disabling = manager.sharing(target.id, false);
  await ensured.promise;
  blockNetwork('restart'); release.resolve();
  await disabling;
  const completed = [...calls];
  allowNetwork(); await settle(); await settle();
  assert.deepEqual(calls, completed);
  assert.deepEqual(calls, ['stop', 'ensure', 'stop']);
  assert.equal(target.sharing, false); assert.equal(other.sharing, true);
  assert.equal(manager.publisher.child, null); assert.equal(manager.publisher.publishing, false); assert.equal(manager.publisher.url, null);
});

test('a gate flip during recovery ensure stops the restarted publisher without clearing other shares', async t => {
  allowNetwork();
  const { manager, home } = await managerFixture(t);
  const target = job('ipfs:' + '8'.repeat(64), home), other = job('ipfs:' + '9'.repeat(64), home);
  manager.jobs.set(target.id, target); manager.jobs.set(other.id, other);
  const calls = [], recoveryStarted = deferred(), release = deferred();
  let ensures = 0;
  const publisher = fakePublisher(manager, calls, { ensure: async () => {
    if (++ensures === 2) { recoveryStarted.resolve(); await release.promise; }
  } });
  publisher.json = async command => { calls.push(command); throw new Error('pin listing failed'); };
  const disabling = manager.sharing(target.id, false);
  await recoveryStarted.promise;
  blockNetwork(); release.resolve();
  await assert.rejects(disabling, /pin listing failed/);
  const completed = [...calls];
  allowNetwork(); await settle(); await settle();
  assert.deepEqual(calls, completed);
  assert.deepEqual(calls, ['stop', 'ensure', 'pin/ls', 'stop', 'ensure', 'stop']);
  assert.equal(target.sharing, false); assert.equal(other.sharing, true);
  assert.equal(manager.publisher.publishing, false); assert.equal(manager.publisher.child, null); assert.equal(manager.publisher.url, null);
});

test('restartPublisher preserves an ensure failure when the gate closes during rejection', async t => {
  allowNetwork();
  const { manager, home } = await managerFixture(t);
  const target = job('ipfs:' + '0'.repeat(64), home);
  manager.jobs.set(target.id, target);
  const calls = [], started = deferred(), release = deferred();
  const publisher = fakePublisher(manager, calls);
  publisher.ensure = async () => {
    calls.push('ensure');
    publisher.child = { fake: true }; publisher.url = 'http://127.0.0.1:5001';
    started.resolve(); await release.promise;
    throw new Error('ensure exploded');
  };
  const restarting = manager.restartPublisher();
  await started.promise;
  blockNetwork(); release.resolve();
  await assert.rejects(restarting, /ensure exploded/);
  const completed = [...calls];
  allowNetwork(); await settle(); await settle();
  assert.deepEqual(calls, completed);
  assert.deepEqual(calls, ['stop', 'ensure', 'stop']);
  assert.equal(publisher.publishing, false); assert.equal(publisher.child, null); assert.equal(publisher.url, null);
  assert.equal(target.sharing, true);
});

test('queued enable rechecks the gate at serialized execution rather than call time', async t => {
  allowNetwork();
  const { manager, home } = await managerFixture(t);
  const target = job('ipfs:' + 'a'.repeat(64), home, false);
  manager.jobs.set(target.id, target);
  const calls = [], persists = countPersists(manager), hold = deferred();
  fakePublisher(manager, calls);
  manager.checkOrigin = async () => { calls.push('origin'); return null; };
  manager.shareTail = hold.promise;
  const enabling = manager.sharing(target.id, true);
  blockNetwork('restart'); hold.resolve();
  await gateError(enabling, NETWORK_RESTART_REQUIRED);
  assert.deepEqual(calls, []); assert.equal(persists.count, 0); assert.equal(target.sharing, false);
});

test('blocked restart clears a stale url and stops even when child is already null', async t => {
  blockNetwork();
  const { manager, home } = await managerFixture(t);
  const target = job('ipfs:' + 'b'.repeat(64), home);
  manager.jobs.set(target.id, target);
  const calls = [], publisher = fakePublisher(manager, calls);
  publisher.child = null; publisher.url = 'http://127.0.0.1:5001';
  await manager.restartPublisher();
  assert.deepEqual(calls, ['stop']);
  assert.equal(publisher.publishing, false); assert.equal(publisher.url, null); assert.equal(target.sharing, true);
});

test('blocked remove and forgetMirror retain explicit local cleanup without RPC', async t => {
  blockNetwork();
  const { manager, home } = await managerFixture(t);
  const download = job('ipfs:' + 'c'.repeat(64), home);
  const mirrorId = 'torrent:' + 'd'.repeat(40), localMirror = mirror(mirrorId, home);
  manager.jobs.set(download.id, download); manager.mirrors.set(mirrorId, localMirror);
  const calls = []; fakePublisher(manager, calls);
  await manager.control('remove', download.id);
  await manager.forgetMirror(mirrorId);
  assert.deepEqual(calls, ['stop', 'stop']);
  assert.equal(download.sharing, false); assert.equal(download.removed, true);
  assert.equal(manager.mirrors.has(mirrorId), false);
  assert.equal(manager.publisher.publishing, false); assert.equal(manager.publisher.url, null);
});

test('unblocked disable preserves its original early persist and full RPC sequence', async t => {
  allowNetwork();
  const { manager, home } = await managerFixture(t);
  const target = job('ipfs:' + 'e'.repeat(64), home), other = job('ipfs:' + 'f'.repeat(64), home);
  other.shareCid = 'other-share-cid';
  manager.jobs.set(target.id, target); manager.jobs.set(other.id, other);
  const calls = [], publisher = fakePublisher(manager, calls);
  const persist = manager.persist.bind(manager);
  manager.persist = () => { calls.push(`persist:${target.sharing}`); return persist(); };
  await manager.applySharing(target, false, null, new AbortController().signal);
  assert.deepEqual(calls, ['stop', 'persist:false', 'ensure', 'pin/ls', 'pin/rm', 'repo/gc', 'persist:false', 'stop', 'ensure']);
  assert.equal(target.sharing, false); assert.equal(other.sharing, true);
  assert.equal(publisher.publishing, true); assert.ok(publisher.child); assert.ok(publisher.url);
});

test('unblocked applySharing retains the complete import, pin, GC, stop, and restart sequence', async t => {
  allowNetwork();
  const { manager, home } = await managerFixture(t);
  const target = job('ipfs:' + '5'.repeat(64), home, false), other = job('ipfs:' + '6'.repeat(64), home);
  other.shareCid = 'other-share-cid';
  manager.jobs.set(target.id, target); manager.jobs.set(other.id, other);
  const calls = [], publisher = fakePublisher(manager, calls);
  manager.importCollection = async () => { calls.push('import'); return CID; };
  await manager.applySharing(target, true, () => [], new AbortController().signal);
  assert.deepEqual(calls, ['stop', 'ensure', 'import', 'pin/ls', 'pin/rm', 'pin/add', 'repo/gc', 'stop', 'ensure']);
  assert.equal(target.sharing, true); assert.equal(target.shareCid, CID); assert.equal(other.sharing, true);
  assert.equal(publisher.publishing, true); assert.ok(publisher.child); assert.ok(publisher.url);
});

test('blocked pause still aborts active work and runs finally cleanup', async t => {
  allowNetwork();
  const { manager, home } = await managerFixture(t);
  const target = job('ipfs:' + '7'.repeat(64), home, false); target.status = 'paused';
  manager.jobs.set(target.id, target);
  const persists = countPersists(manager);
  let signal;
  manager.download = async record => {
    signal = record.controller.signal;
    await new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
    });
  };
  manager.start(target);
  const running = manager.running.get(target.id);
  assert.ok(running); blockNetwork();
  await manager.control('pause', target.id);
  assert.equal(signal.aborted, true); assert.equal(target.status, 'paused');
  assert.equal(manager.running.size, 0); assert.equal(target.controller, undefined);
  assert.ok(persists.count >= 2, 'start and finally both persisted');
});

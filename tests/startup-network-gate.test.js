import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { TransferMutationCoordinator } from '../src/main/transfer-intent.js';
import {
  NETWORK_MIGRATION_BLOCKED, NETWORK_RESTART_REQUIRED,
  networkWorkBlocked, setNetworkActivityPolicy,
} from '../src/main/torrent-policy.js';

const source = fs.readFileSync(new URL('../src/main/index.js', import.meta.url), 'utf8');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const deferred = () => {
  let resolve;
  const promise = new Promise(yes => { resolve = yes; });
  return { promise, resolve };
};
const allowNetwork = () => setNetworkActivityPolicy(() => ({ migration: false, restart: false }));
const blockNetwork = () => setNetworkActivityPolicy(() => ({ migration: true, restart: false }));
const until = async check => {
  for (let i = 0; i < 100 && !check(); i++) await new Promise(resolve => setImmediate(resolve));
  assert.ok(check(), 'condition was not reached');
};
test.afterEach(() => setNetworkActivityPolicy());

function restorationLoops() {
  const start = source.indexOf('  for (const item of saved) {');
  const end = source.indexOf('  for (const item of store.state.hfDownloads ?? []) {', start);
  assert.ok(start >= 0 && end > start, 'exact production restore/reseed loops must be present');
  return source.slice(start, end);
}

function fixture({ holdFirst = false, holdRestore = false, deferOrigin = false, emptySaved = false } = {}) {
  const saved = emptySaved ? [] : [
    { infohash: 'a'.repeat(40), name: 'first', path: '/models/first', paused: false },
    { infohash: 'b'.repeat(40), name: 'second', path: '/models/second', paused: false },
  ];
  const library = [
    { infohash: 'c'.repeat(40), name: 'library-one', path: '/library/one' },
    { infohash: 'd'.repeat(40), name: 'library-two', path: '/library/two' },
  ];
  const completionMoves = [{ infohash: 'a'.repeat(40), phase: 'prepared', source: '/models/first/file' }];
  const original = structuredClone({ saved, library, completionMoves });
  const deferredCompletionRestores = new Set(emptySaved ? [] : [saved[0].infohash]);
  const blockedCompletionRestores = new Set();
  const coordinator = new TransferMutationCoordinator();
  const firstRestoreHold = deferred();
  const restoreHold = deferred();
  const originHold = deferred();
  if (holdFirst) void coordinator.run(() => firstRestoreHold.promise);
  const calls = { restore: [], seed: [], announce: 0, origin: 0, commit: 0,
    blockedSessions: [], clientAdd: 0, resume: 0, peer: 0 };
  const settled = [];
  const store = { getLibrary: () => library };
  const engine = {
    async restore(item, options) {
      calls.restore.push({ item: structuredClone(item), options });
      if (holdRestore) await restoreHold.promise;
      item.restored = true;
    },
    async seed(path, options) { calls.seed.push({ path, options }); },
    client: { add() { calls.clientAdd++; } },
    async resume() { calls.resume++; },
    addPeer() { calls.peer++; },
  };
  const names = [
    'saved', 'store', 'blockedCompletionRestores', 'deferredCompletionRestores',
    'withTransferMutation', 'networkWorkBlocked', 'engine', 'extraTrackers',
    'blockCurrentCompletionSession', 'NETWORK_MIGRATION_BLOCKED', 'NETWORK_RESTART_REQUIRED',
    'note', 'originBlocksSharing', 'origins', 'integrityBlocksSharing', 'integrity',
    'checkLocalPathOrigin', 'commitTransferIntent', 'transferSessionRecords', 'completionMoveRecords',
  ];
  const withTransferMutation = operation => {
    const result = coordinator.run(operation);
    settled.push(result.then(() => undefined, () => undefined));
    return result;
  };
  const values = [
    saved, store, blockedCompletionRestores, deferredCompletionRestores,
    withTransferMutation, networkWorkBlocked, engine,
    () => { calls.announce++; return ['https://tracker.example/announce']; },
    hash => calls.blockedSessions.push(hash), NETWORK_MIGRATION_BLOCKED, NETWORK_RESTART_REQUIRED,
    () => {}, () => false,
    { get: () => null, save: () => {} }, () => false, { get: () => null },
    async () => {
      calls.origin++;
      if (deferOrigin) await originHold.promise;
      return null;
    },
    () => { calls.commit++; }, () => saved, () => completionMoves,
  ];
  return {
    saved, library, completionMoves, original, deferredCompletionRestores, calls,
    firstRestoreHold, restoreHold, originHold,
    async run() {
      const execute = new AsyncFunction(...names, restorationLoops());
      await execute(...values);
      await Promise.all(settled);
    },
  };
}

function assertNoNetwork(f) {
  assert.deepEqual(f.calls.restore, []);
  assert.deepEqual(f.calls.seed, []);
  assert.equal(f.calls.announce, 0);
  assert.equal(f.calls.clientAdd, 0);
  assert.equal(f.calls.resume, 0);
  assert.equal(f.calls.peer, 0);
}

test('a gate held before the first restore defers every iteration without changing saved intent', async () => {
  allowNetwork();
  const f = fixture({ holdFirst: true });
  const running = f.run();
  blockNetwork();
  f.firstRestoreHold.resolve();
  await running;
  assertNoNetwork(f);
  assert.equal(f.calls.commit, 0);
  assert.deepEqual(f.calls.blockedSessions, []);
  assert.deepEqual({ saved: f.saved, library: f.library, completionMoves: f.completionMoves }, f.original);
  assert.deepEqual([...f.deferredCompletionRestores], [f.saved[0].infohash], 'recovery marker remains retryable');
});

test('each coordinated iteration rechecks after an earlier restore opens the gate', async () => {
  allowNetwork();
  const f = fixture({ holdRestore: true, emptySaved: false });
  const running = f.run();
  await until(() => f.calls.restore.length === 1);
  blockNetwork();
  f.restoreHold.resolve();
  await running;
  assert.equal(f.calls.restore.length, 1, 'only the already-started first restore completes');
  assert.equal(f.calls.restore[0].item.infohash, f.saved[0].infohash);
  assert.deepEqual(f.calls.seed, []);
  assert.equal(f.calls.announce, 1);
  assert.equal(f.calls.clientAdd, 0);
  assert.equal(f.calls.resume, 0);
  assert.equal(f.calls.peer, 0);
  assert.equal(f.saved[1].restored, undefined);
  assert.equal(f.deferredCompletionRestores.has(f.saved[0].infohash), false, 'completed first work retains normal cleanup');
});

test('a gate opened during the reseed origin preflight prevents every later seed', async () => {
  allowNetwork();
  const f = fixture({ deferOrigin: true, emptySaved: true });
  const running = f.run();
  await until(() => f.calls.origin === 1);
  blockNetwork();
  f.originHold.resolve();
  await running;
  assert.deepEqual(f.calls.restore, []);
  assert.deepEqual(f.calls.seed, []);
  assert.equal(f.calls.announce, 0);
  assert.equal(f.calls.clientAdd, 0);
  assert.equal(f.calls.resume, 0);
  assert.equal(f.calls.peer, 0);
  assert.deepEqual(f.library, f.original.library);
});

test('unblocked restoration retains every saved restore and library reseed', async () => {
  allowNetwork();
  const f = fixture();
  await f.run();
  assert.deepEqual(f.calls.restore.map(call => call.item.infohash), f.saved.map(item => item.infohash));
  assert.deepEqual(f.calls.seed.map(call => call.path), f.library.map(item => item.path));
  assert.equal(f.calls.announce, 4);
  assert.equal(f.calls.commit, 2);
  for (const call of [...f.calls.restore, ...f.calls.seed]) {
    assert.deepEqual(call.options.announce, ['https://tracker.example/announce']);
  }
});

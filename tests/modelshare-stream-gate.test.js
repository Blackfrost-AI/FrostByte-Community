import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { ModelShare } from '../src/main/aeon-modelshare.js';
import { IpfsTransfers } from '../src/main/ipfs.js';
import { KuboRuntime } from '../src/main/ipfs-runtime.js';
import { RENDEZVOUS_CID } from '../src/main/aeon-index.js';
import { publishNetworkWorkTransition, setNetworkActivityPolicy } from '../src/main/torrent-policy.js';

const binaryDirectory = path.resolve(`build/ipfs-runtime/${process.platform}-${process.arch}`);
const realKuboAvailable = fsSync.existsSync(path.join(binaryDirectory, 'runtime.json'));
let activity = { migration: false, restart: false };
setNetworkActivityPolicy(() => activity);
const allowNetwork = () => { activity = { migration: false, restart: false }; };
const blockNetwork = () => { activity = { migration: true, restart: false }; };
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const waitFor = async (check, message, tries = 400) => {
  for (let attempt = 0; attempt < tries; attempt++) {
    if (check()) return;
    await delay(5);
  }
  assert.fail(`Timed out waiting for ${message}`);
};
test.beforeEach(() => { allowNetwork(); setNetworkActivityPolicy(() => activity); });
test.afterEach(() => { allowNetwork(); setNetworkActivityPolicy(); });

function streamFixture(t, { preexisting = false } = {}) {
  const calls = { ensure: 0, stop: 0, stopTargets: [], request: 0, read: 0, cancel: 0, bodyCancel: 0 };
  const reader = {
    child: preexisting ? { shared: true } : null,
    url: preexisting ? 'http://127.0.0.1:5001' : null,
    starting: null, gossip: true, started: { gossip: true },
    async ensure() {
      calls.ensure++;
      if (!this.child) this.child = { generation: calls.ensure };
      if (!this.url) this.url = 'http://127.0.0.1:5001';
      this.started = { gossip: this.gossip };
    },
    async stop(options = {}) {
      calls.stop++; calls.stopTargets.push(options.child || null);
      if (options.child && this.child !== options.child) return;
      this.child = null; this.url = null;
    },
    async json(route) { if (route === 'id') return { ID: 'r'.repeat(32) }; return {}; },
  };
  const publisher = { child: null, url: null, publishing: false, gossip: false, started: { gossip: false } };
  const transfers = { reader, publisher, running: new Set(), keepPins: new Set(), restartPublisher: async () => {} };
  const share = new ModelShare({ transfers, collections: async () => [], now: () => 1000 });
  share.discover = async () => {};
  t.after(() => share.close());
  return { share, reader, publisher, transfers, calls };
}

function pendingSubscription(calls, reader, asked, signals) {
  reader.request = (route, _params, options) => {
    assert.equal(route, 'pubsub/sub');
    calls.request++;
    signals.push(options.signal);
    return asked.promise;
  };
}

test('a gate flip during owned deferred ensure promptly stops the daemon, clears actual status, and retains retry intent', async t => {
  const f = streamFixture(t), started = deferred(), release = deferred(), signals = [];
  let ensureGeneration = 0;
  f.reader.ensure = async () => {
    f.calls.ensure++;
    const generation = ++ensureGeneration;
    f.reader.child = { generation }; f.reader.url = 'http://127.0.0.1:5001'; f.reader.started = { gossip: true };
    if (generation === 1) { started.resolve(); await release.promise; }
  };
  const asked = deferred();
  pendingSubscription(f.calls, f.reader, asked, signals);
  t.after(() => { release.resolve(); asked.resolve({ body: { cancel: async () => {} } }); });

  await f.share.setListening(true);
  await started.promise;
  blockNetwork();
  await waitFor(() => f.calls.stop > 0, 'prompt owned daemon stop');
  assert.equal(f.share.status().listening, false);
  assert.equal(f.share.listenIntent, true, 'gate cleanup must not erase durable enable intent');
  assert.equal(f.calls.request, 0);

  release.resolve();
  await delay(30);
  assert.equal(f.calls.request, 0, 'late ensure completion must not issue a subscription RPC');
  const stoppedCalls = f.calls.stop;
  await delay(30);
  assert.equal(f.calls.request, 0);
  assert.ok(f.calls.stop >= stoppedCalls, 'late cleanup may repeat stop but never starts RPC');

  allowNetwork();
  await waitFor(() => f.calls.ensure === 2 && f.calls.request === 1, 'allowed retry generation');
  assert.equal(f.share.status().listening, true);
  assert.equal(f.share.listenIntent, true);
  await f.share.setListening(false);
  assert.equal(f.share.listenIntent, false);
  assert.equal(f.share.status().listening, false);
});

test('a pre-existing shared reader is not stopped; a never-settling subscription is aborted and its late body cancelled', async t => {
  const f = streamFixture(t, { preexisting: true }), first = deferred(), second = deferred(), signals = [];
  const bodies = [];
  f.reader.request = (route, _params, options) => {
    f.calls.request++; signals.push(options.signal);
    return (f.calls.request === 1 ? first : second).promise;
  };
  await f.share.setListening(true);
  await waitFor(() => f.calls.request === 1, 'first subscription');
  blockNetwork();
  await waitFor(() => signals[0]?.aborted, 'subscription abort');
  assert.equal(f.calls.stop, 0, 'gate cleanup must not kill a pre-existing shared node');
  assert.equal(f.share.status().listening, false);
  assert.equal(f.share.listenIntent, true);

  const body = { cancel: async () => { f.calls.bodyCancel++; } };
  bodies.push(body); first.resolve({ body });
  await waitFor(() => f.calls.bodyCancel === 1, 'late subscription body cancellation');
  await delay(40);
  assert.equal(f.calls.request, 1, 'no replacement RPC may run while blocked');
  assert.equal(f.calls.stop, 0);

  allowNetwork();
  await waitFor(() => f.calls.request === 2, 'retry on the shared reader');
  assert.equal(f.calls.stop, 0);
  assert.equal(f.share.status().listening, true);
  await f.share.close();
  assert.equal(signals[1].aborted, true);
  second.resolve({ body: { cancel: async () => {} } });
});

test('a never-settling body read is cancelled on a gate flip and cannot hold the silent stream open', async t => {
  const f = streamFixture(t), signals = [];
  f.reader.request = (route, _params, options) => {
    f.calls.request++; signals.push(options.signal);
    return Promise.resolve({ body: {
      getReader() {
        return {
          read: () => { f.calls.read++; return new Promise(() => {}); },
          cancel: async () => { f.calls.cancel++; },
        };
      },
      cancel: async () => { f.calls.bodyCancel++; },
    } });
  };
  await f.share.setListening(true);
  await waitFor(() => f.calls.read === 1, 'pending body read');
  assert.equal(f.share.status().listening, true, 'unblocked control is active before the flip');
  blockNetwork();
  await waitFor(() => f.calls.cancel > 0 && signals[0].aborted, 'pending reader cancellation and signal abort');
  await waitFor(() => f.calls.stop > 0, 'owned reader stop');
  assert.equal(f.share.status().listening, false);
  assert.equal(f.share.listenIntent, true);
  const requests = f.calls.request;
  await delay(40);
  assert.equal(f.calls.request, requests, 'no subsequent subscription RPC while blocked');

  allowNetwork();
  await waitFor(() => f.calls.request === requests + 1 && f.calls.read >= 2, 'fresh unblocked stream generation');
  assert.equal(f.share.status().listening, true);
  await f.share.close();
});

test('unblocked listening remains active until explicit local disable, which aborts and stops it', async () => {
  const f = streamFixture({ after() {} }), asked = deferred(), signals = [];
  pendingSubscription(f.calls, f.reader, asked, signals);
  await f.share.setListening(true);
  await waitFor(() => f.calls.request === 1, 'unblocked subscription');
  await delay(40);
  assert.equal(signals[0].aborted, false);
  assert.equal(f.calls.stop, 0);
  assert.equal(f.share.status().listening, true);
  blockNetwork();
  await f.share.setListening(false);
  assert.equal(signals[0].aborted, true);
  assert.equal(f.share.listenIntent, false);
  assert.equal(f.share.status().listening, false);
  assert.equal(f.calls.stop, 1);
  asked.resolve({ body: { cancel: async () => {} } });
  await f.share.close();
});

test('publisher restart interruption clears actual announcing but preserves durable sharing and retry intent', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'frostbyte-modelshare-publisher-gate-'));
  const manager = new IpfsTransfers({ directory: home, binaryDirectory: path.join(home, 'no-runtime'), isolated: true });
  const publisher = manager.publisher;
  publisher.child = { old: true }; publisher.url = 'http://127.0.0.1:5001'; publisher.publishing = true; publisher.gossip = true;
  publisher.started = { gossip: true };
  const record = { id: 'ipfs:' + 'a'.repeat(64), sharing: true, shareCid: 'shared-cid', files: [] };
  manager.jobs.set(record.id, record);
  manager.shared = () => [record];
  manager.persist = () => {};
  manager.snapshot = () => ({});
  const started = deferred(), release = deferred(), calls = [];
  publisher.stop = async () => { calls.push('stop'); publisher.child = null; publisher.url = null; publisher.publishing = false; };
  publisher.ensure = async () => {
    calls.push('ensure'); publisher.child = { started: true }; publisher.url = 'http://127.0.0.1:5001'; publisher.publishing = true;
    publisher.started = { gossip: publisher.gossip }; started.resolve(); await release.promise;
  };
  publisher.json = async route => { calls.push(route); if (route === 'id') return { ID: 'p'.repeat(32) }; if (route === 'add') return { Hash: RENDEZVOUS_CID }; return {}; };
  publisher.request = async route => { calls.push(route); return { body: { cancel: async () => {} } }; };
  const share = new ModelShare({ transfers: manager, collections: async () => [], announceMs: 60_000 });
  share.discover = async () => {};
  t.after(async () => { release.resolve(); await share.close(); await manager.close(); await fs.rm(home, { recursive: true, force: true }); });

  const enabling = share.setAnnouncing(true);
  await started.promise;
  blockNetwork();
  await waitFor(() => calls.filter(call => call === 'stop').length >= 2, 'prompt interrupted publisher stop');
  assert.equal(share.status().announcing, false);
  assert.equal(share.announceIntent, true);
  assert.equal(publisher.publishing, false);
  assert.equal(record.sharing, true, 'durable sharing records are not erased');
  release.resolve(); await enabling;
  const completed = [...calls];
  await delay(40);
  assert.deepEqual(calls, completed, 'no announcement or recovery RPC runs while blocked');
  assert.equal(calls.includes('pubsub/pub'), false);

  // A second ensure models the allowed retry. It must be a new generation only
  // after the interrupted ensure and its cleanup have settled.
  publisher.ensure = async () => {
    calls.push('ensure'); publisher.child = { retry: true }; publisher.url = 'http://127.0.0.1:5001';
    publisher.publishing = true; publisher.started = { gossip: true };
  };
  allowNetwork();
  await waitFor(() => calls.filter(call => call === 'ensure').length >= 2, 'allowed publisher retry');
  assert.equal(share.announceIntent, true);
  assert.equal(record.sharing, true);
});

test('real Kubo composition: an owned listener is stopped on a gate flip and retried when allowed', { skip: !realKuboAvailable, timeout: 120_000 }, async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'frostbyte-modelshare-stream-gate-'));
  const manager = new IpfsTransfers({ directory: home, binaryDirectory, isolated: true });
  const share = new ModelShare({ transfers: manager, collections: async () => [] });
  share.discover = async () => {};
  t.after(async () => { await share.close(); await manager.close(); await fs.rm(home, { recursive: true, force: true }); });
  await manager.load();
  await share.setListening(true);
  await waitFor(() => manager.reader.url && share.status().listening, 'real Kubo listener', 1000);
  const originalChild = manager.reader.child;
  assert.ok(originalChild);

  let rpc = 0;
  const request = manager.reader.request.bind(manager.reader), json = manager.reader.json.bind(manager.reader);
  manager.reader.request = (...args) => { rpc++; return request(...args); };
  manager.reader.json = (...args) => { rpc++; return json(...args); };
  blockNetwork();
  await waitFor(() => !manager.reader.child && !share.status().listening, 'real owned daemon teardown', 1000);
  assert.equal(share.listenIntent, true);
  const stoppedRpc = rpc;
  await delay(100);
  assert.equal(rpc, stoppedRpc, 'no real Kubo RPC follows the blocked cleanup');

  allowNetwork();
  await waitFor(() => manager.reader.url && share.status().listening, 'real Kubo allowed retry', 1000);
  assert.notEqual(manager.reader.child, originalChild, 'retry uses a fresh daemon generation');
  assert.ok(rpc > stoppedRpc);
});

test('real Kubo composition: gate cleanup leaves a pre-existing healthy shared reader running and authorized', { skip: !realKuboAvailable, timeout: 120_000 }, async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'frostbyte-modelshare-shared-reader-'));
  const manager = new IpfsTransfers({ directory: home, binaryDirectory, isolated: true });
  const share = new ModelShare({ transfers: manager, collections: async () => [] });
  share.discover = async () => {};
  t.after(async () => { await share.close(); await manager.close(); await fs.rm(home, { recursive: true, force: true }); });
  await manager.load();
  const reader = manager.reader;
  reader.gossip = true;
  await reader.ensure();
  await waitFor(() => reader.child && reader.url && reader.currentAuthorization(), 'shared healthy reader', 2000);
  const child = reader.child, url = reader.url, active = reader.activeAttempt, authorization = reader.authorization;
  const stopCalls = [];
  const stop = reader.stop.bind(reader);
  reader.stop = async (options = {}) => { stopCalls.push(options); return stop(options); };

  await share.setListening(true);
  await waitFor(() => share.status().listening, 'shared reader subscription', 2000);
  blockNetwork();
  await waitFor(() => !share.status().listening && share.listenOperation?.interrupted, 'shared reader gate interruption', 2000);
  await delay(100);

  assert.equal(stopCalls.length, 0, 'gate cleanup must not stop the shared reader');
  assert.equal(reader.child, child);
  assert.equal(reader.url, url);
  assert.equal(reader.activeAttempt, active);
  assert.equal(reader.authorization, authorization);
  assert.equal(reader.currentAuthorization(), authorization, 'shared reader authorization remains valid');
  allowNetwork();
});

class FakeChild extends EventEmitter {
  constructor(generation) {
    super(); this.generation = generation; this.exitCode = null; this.signalCode = null; this.killCalls = [];
  }
  kill(signal) { this.killCalls.push(signal); this.signalCode = signal; queueMicrotask(() => this.emit('exit')); }
}

test('explicit disable/re-enable waits for full late-ensure retirement before a fresh RPC generation', async t => {
  const firstStarted = deferred(), releaseFirst = deferred(), children = [], requests = [];
  let starts = 0, cleanupSettled = false;
  const reader = new KuboRuntime({ directory: '.shadow/repro/unused', binaryDirectory: '.shadow/repro/unused', isolated: true, gossip: true });
  reader.start = async function () {
    const generation = ++starts;
    if (generation === 1) { firstStarted.resolve(); await releaseFirst.promise; }
    const child = new FakeChild(generation); children.push(child);
    this.child = child; this.url = `http://127.0.0.1:${5000 + generation}`; this.started = { gossip: this.gossip };
  };
  reader.request = async function (command) {
    requests.push({ command, generation: this.child?.generation, cleanupSettled });
    if (command === 'pubsub/sub') return new Promise(() => {});
    throw new Error(`Unexpected ${command}`);
  };
  const transfers = { reader, publisher: {}, running: new Set(), keepPins: new Set() };
  const share = new ModelShare({ transfers, collections: async () => [] });
  share.discover = async () => {};
  t.after(async () => { releaseFirst.resolve(); allowNetwork(); await share.close(); });
  await share.setListening(true); await firstStarted.promise;
  const oldOperation = share.listenOperation;
  blockNetwork(); await waitFor(() => oldOperation.interrupted, 'old operation interruption');
  await share.setListening(false);
  assert.equal(share.listenIntent, false);
  allowNetwork();
  const reenabled = share.setListening(true);
  await delay(10);
  let retiredSettled = false;
  oldOperation.retired.then(() => { retiredSettled = true; cleanupSettled = true; });
  releaseFirst.resolve(); await oldOperation.retired; await reenabled;
  await waitFor(() => requests.length === 1, 'fresh subscription');
  assert.equal(retiredSettled, true);
  assert.ok(requests.every(row => row.cleanupSettled), 'no RPC may precede old retirement');
  assert.equal(children.length, 2, 'replacement must not join the retiring KuboRuntime.starting promise');
  assert.equal(requests[0].generation, 2);
  assert.equal(reader.child, children[1]); assert.equal(share.status().listening, true);
});

test('a reader with only a pre-existing starting promise is not owned or stopped by gate cleanup', async t => {
  const f = streamFixture(t), release = deferred(), signals = [];
  f.reader.starting = release.promise;
  f.reader.ensure = async () => { f.calls.ensure++; await release.promise; f.reader.child = { shared: true }; f.reader.url = 'http://127.0.0.1:5001'; };
  f.reader.request = (_route, _params, options) => { f.calls.request++; signals.push(options.signal); return new Promise(() => {}); };
  t.after(() => release.resolve());
  await f.share.setListening(true);
  await waitFor(() => f.calls.ensure === 1, 'shared starting ensure');
  blockNetwork();
  await waitFor(() => f.share.listenOperation.interrupted, 'gate interruption');
  await delay(40);
  assert.equal(f.calls.stop, 0);
  release.resolve(); await delay(40);
  assert.equal(f.calls.stop, 0); assert.equal(f.calls.request, 0);
  assert.equal(f.share.status().listening, false); assert.equal(f.share.listenIntent, true);
});

test('durable intent arms while blocked, reconciles once when allowed, and honors explicit disable and close', async t => {
  blockNetwork();
  const saved = { listen: true, announce: true };
  const f = streamFixture(t);
  let restarts = 0;
  f.transfers.restartPublisher = async () => { restarts++; };
  const share = new ModelShare({ transfers: f.transfers, collections: async () => [], durableIntent: () => saved });
  share.discover = async () => {};
  t.after(() => share.close());
  await share.syncNetworkIntent();
  assert.equal(share.listenIntent, true); assert.equal(share.announceIntent, true);
  assert.equal(f.calls.ensure, 0); assert.equal(restarts, 0); assert.equal(f.transfers.keepPins.size, 0);
  assert.equal(share.status().listening, false); assert.equal(share.status().announcing, false);

  allowNetwork(); publishNetworkWorkTransition();
  await share.syncNetworkIntent();
  await waitFor(() => f.calls.ensure === 1 && restarts === 1, 'single allowed generation per feature');
  await share.syncNetworkIntent(); await delay(40);
  assert.equal(f.calls.ensure, 1); assert.equal(restarts, 1);
  assert.equal(f.transfers.keepPins.has(RENDEZVOUS_CID), true);

  await share.setListening(false);
  await share.syncNetworkIntent();
  assert.equal(share.listenIntent, false, 'explicit false wins while durable value remains true');
  saved.listen = false; await share.syncNetworkIntent();
  saved.listen = true; await share.syncNetworkIntent();
  await waitFor(() => f.calls.ensure === 2, 'new durable opt-in after a durable false transition');
  await share.close();
  const ensures = f.calls.ensure;
  saved.listen = true; saved.announce = true;
  await share.syncNetworkIntent(); allowNetwork(); publishNetworkWorkTransition(); await delay(40);
  assert.equal(f.calls.ensure, ensures, 'close permanently prevents durable revival');
});

test('failed announce recovery rearms with backoff and a later recovery actually publishes; status follows publisher loss', async t => {
  const calls = { restart: 0, publish: 0 };
  const publisher = {
    url: null, child: null, publishing: false, gossip: true, started: { gossip: true },
    async json(route) { if (route === 'id') return { ID: 'p'.repeat(32) }; if (route === 'add') return { Hash: RENDEZVOUS_CID }; return {}; },
    async request(route) { if (route === 'pubsub/pub') { calls.publish++; return { body: { cancel: async () => {} } }; } throw new Error(route); },
  };
  const transfers = { reader: {}, publisher, running: new Set(), keepPins: new Set(), interruptPublisher: async () => {},
    restartPublisher: async () => {
      calls.restart++;
      if (calls.restart === 1) throw new Error('first recovery failed');
      publisher.url = 'http://127.0.0.1:5001'; publisher.child = {}; publisher.publishing = true; publisher.started = { gossip: true };
    } };
  const served = [{ cid: 'bafymodel123', name: 'Model', file: 'model.gguf', sizeBytes: 1, sha256: 'a'.repeat(64), addedAtMs: 1, btih: 'b'.repeat(40) }];
  const share = new ModelShare({ transfers, collections: async () => served, now: () => 1000 });
  share.discover = async () => {}; share.announcing = true; share.announceGateInterrupted = true;
  t.after(() => share.close());
  share.recoverAnnouncing();
  await waitFor(() => calls.restart === 1 && !share.announceRecoveryBusy && share.announceGateInterrupted, 'failed recovery rearmed');
  share.announceRecoveryAt = 0; share.recoverAnnouncing();
  await waitFor(() => calls.publish === 1, 'actual publication after successful recovery');
  assert.equal(share.status().announcing, true); assert.equal(share.status().announced, 1);
  publisher.url = null; publisher.publishing = false;
  assert.equal(share.status().announcing, false); assert.equal(share.status().announced, 0);
});

test('publisher retirement bars replacement ensure and close does not wait for a never-settling ensure', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'frostbyte-publisher-retirement-'));
  const manager = new IpfsTransfers({ directory: home, binaryDirectory: path.join(home, 'none'), isolated: true });
  const record = { id: 'ipfs:' + 'a'.repeat(64), sharing: true, shareCid: 'cid', files: [] };
  manager.jobs.set(record.id, record); manager.shared = () => [record]; manager.persist = () => {}; manager.snapshot = () => ({});
  const firstEnsure = deferred(), releaseFirst = deferred(), events = [];
  let ensures = 0, retiredSettled = false;
  manager.publisher.stop = async () => { events.push('stop'); manager.publisher.child = null; manager.publisher.url = null; };
  manager.publisher.ensure = async () => {
    ensures++; events.push(`ensure${ensures}`);
    assert.equal(ensures === 1 || retiredSettled, true, 'replacement ensure must follow old retirement');
    manager.publisher.child = { ensures }; manager.publisher.url = 'http://127.0.0.1:5001';
    if (ensures === 1) { firstEnsure.resolve(); await releaseFirst.promise; }
  };
  t.after(async () => { releaseFirst.resolve(); await manager.close(); await fs.rm(home, { recursive: true, force: true }); });
  const first = manager.restartPublisher({ recovery: true }); await firstEnsure.promise;
  const operation = manager.publisherWork;
  manager.interruptPublisher();
  manager.publisherRetirement.then(() => { retiredSettled = true; });
  const second = manager.restartPublisher({ recovery: true });
  await delay(30); assert.equal(ensures, 1);
  releaseFirst.resolve(); await operation.retired; await first; await second;
  assert.equal(ensures, 2); assert.equal(retiredSettled, true);

  // A fresh never-settling applySharing ensure must not hold close() behind
  // shareTail. Late completion still runs the retained final cleanup.
  const pending = deferred(), started = deferred();
  manager.publisher.ensure = async () => { manager.publisher.child = { pending: true }; manager.publisher.url = 'http://127.0.0.1:5001'; started.resolve(); await pending.promise; };
  const applying = manager.applySharing(record, false, null, new AbortController().signal);
  await started.promise;
  const closing = manager.close();
  await Promise.race([closing, delay(250).then(() => { throw new Error('close hung behind publisher ensure'); })]);
  assert.equal(manager.publisher.child, null);
  pending.resolve(); await manager.publisherRetirement; await applying;
  assert.equal(manager.publisher.child, null);
});

test('durable provider failure latches fail-closed and an unknown explicit disable is not revived by a later true read', async t => {
  const f = streamFixture(t), saved = { listen: true, announce: false };
  let fail = false;
  f.reader.request = () => { f.calls.request++; return new Promise(() => {}); };
  const share = new ModelShare({ transfers: f.transfers, collections: async () => [], durableIntent: () => {
    if (fail) throw new Error('settings unavailable'); return saved;
  } });
  share.discover = async () => {}; t.after(() => share.close());
  await share.syncNetworkIntent(); await waitFor(() => f.calls.request === 1, 'initial durable listener');
  fail = true; await share.syncNetworkIntent();
  const ensures = f.calls.ensure, requests = f.calls.request;
  await delay(90);
  assert.equal(share.durableFault, true); assert.equal(f.calls.ensure, ensures); assert.equal(f.calls.request, requests);
  assert.equal(share.status().listening, false);
  await share.setListening(false); // Provider still throws: durable value is unknown.
  fail = false; await share.syncNetworkIntent(); await delay(50);
  assert.equal(share.listenIntent, false, 'true after an unknown value is not proof of a durable change');
  assert.equal(f.calls.ensure, ensures);
  saved.listen = false; await share.syncNetworkIntent();
  saved.listen = true; await share.syncNetworkIntent();
  await waitFor(() => f.calls.request === requests + 1, 'proven durable false/true transition');
});

test('close wins over deferred setter and reconciliation continuations', async t => {
  const f = streamFixture(t), restarted = deferred(), release = deferred();
  let restarts = 0;
  f.transfers.restartPublisher = async () => { restarts++; await release.promise; };
  const share = new ModelShare({ transfers: f.transfers, collections: async () => [] });
  const enabling = share.setAnnouncing(true);
  await waitFor(() => restarts === 1, 'deferred publisher restart');
  await share.close(); release.resolve(); await enabling; restarted.resolve();
  assert.equal(share.stopped, true); assert.equal(share.announceIntent, false);
  assert.equal(share.announceTimer, null); assert.equal(f.transfers.keepPins.size, 0);
  await share.setAnnouncing(true); await share.setListening(true);
  assert.equal(share.announceIntent, false); assert.equal(share.listenIntent, false);
  assert.equal(restarts, 1); assert.equal(f.calls.ensure, 0);
});

test('gate reopen during retirement does not strand supervision and an owned crash replacement remains owned', async t => {
  const f = streamFixture(t), first = deferred(), release = deferred(), signals = [];
  let ensures = 0;
  f.reader.ensure = async () => {
    const generation = ++ensures; f.calls.ensure++;
    f.reader.child = { generation }; f.reader.url = 'http://127.0.0.1:5001'; f.reader.started = { gossip: true };
    if (generation === 1) { first.resolve(); await release.promise; }
  };
  f.reader.request = (_route, _params, options) => { f.calls.request++; signals.push(options.signal); return new Promise(() => {}); };
  const share = f.share; share.discover = async () => {};
  await share.setListening(true); await first.promise;
  const old = share.listenOperation;
  blockNetwork(); await waitFor(() => old.interrupted, 'first interruption');
  allowNetwork(); blockNetwork(); release.resolve(); await old.retired; await delay(50);
  assert.equal(f.calls.request, 0); assert.ok(share.listenSupervisor, 'supervisor survives blocked retirement');
  allowNetwork(); await waitFor(() => f.calls.request === 1 && ensures === 2, 'fresh generation after reopen');
  await share.close();

  const crash = streamFixture(t); let attempts = 0;
  crash.reader.request = () => {
    crash.calls.request++; attempts++;
    if (attempts === 1) return Promise.reject(new Error('daemon crashed'));
    return new Promise(() => {});
  };
  crash.share.discover = async () => {};
  await crash.share.setListening(true);
  await waitFor(() => crash.calls.request === 1, 'first crash generation');
  crash.reader.child = null; crash.reader.url = null; crash.share.listenRetryAt = 0;
  await waitFor(() => crash.calls.ensure === 2 && crash.calls.request === 2, 'owned crash replacement');
  blockNetwork(); await waitFor(() => crash.calls.stop > 0, 'replacement ownership retained');
  assert.equal(crash.share.status().listening, false);
});

test('repeated publisher interrupts form one monotonic barrier and real restart logic re-enables after teardown', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'frostbyte-publisher-reenable-'));
  const manager = new IpfsTransfers({ directory: home, binaryDirectory: path.join(home, 'none'), isolated: true });
  const record = { id: 'ipfs:' + 'b'.repeat(64), sharing: true, shareCid: 'cid', files: [] };
  manager.jobs.set(record.id, record); manager.shared = () => [record]; manager.persist = () => {}; manager.snapshot = () => ({});
  const publisher = manager.publisher;
  let ensures = 0, stops = 0;
  publisher.stop = async () => { stops++; publisher.child = null; publisher.url = null; publisher.publishing = false; };
  publisher.ensure = async () => { ensures++; publisher.child = { ensures }; publisher.url = 'http://127.0.0.1:5001'; publisher.publishing = true; publisher.started = { gossip: publisher.gossip }; };
  publisher.json = async route => { if (route === 'id') return { ID: 'p'.repeat(32) }; return {}; };
  const share = new ModelShare({ transfers: manager, collections: async () => [] }); share.discover = async () => {};
  t.after(async () => { allowNetwork(); await share.close(); await manager.close(); await fs.rm(home, { recursive: true, force: true }); });
  await share.setAnnouncing(true); assert.equal(ensures, 1);
  blockNetwork(); await waitFor(() => share.announceGateInterrupted && !publisher.child, 'gate teardown');
  await share.setAnnouncing(false); allowNetwork(); await share.setAnnouncing(true);
  assert.equal(ensures, 2, 'explicit re-enable uses recovery start after gate teardown');
  assert.equal(share.status().announcing, true);

  const firstStop = deferred(), secondStop = deferred();
  stops = 0;
  publisher.stop = async () => { stops++; if (stops === 1) await firstStop.promise; if (stops === 2) await secondStop.promise; publisher.child = null; publisher.url = null; };
  const restarting = manager.restartPublisher({ recovery: true });
  await waitFor(() => stops >= 1, 'initial deferred stop');
  const firstRetirement = manager.interruptPublisher();
  const operation = manager.publisherWork;
  const secondRetirement = manager.interruptPublisher();
  const replacement = manager.restartPublisher({ recovery: true });
  firstStop.resolve(); secondStop.resolve();
  await Promise.allSettled([firstRetirement, secondRetirement]); await restarting; await replacement;
  assert.equal(operation.retired, manager.publisherRetirement);
  assert.ok(ensures >= 3);
});

test('gate cleanup cannot stop an unrelated replacement child started during owned-listener backoff', async t => {
  const f = streamFixture(t);
  f.reader.request = () => { f.calls.request++; return Promise.reject(new Error('owned child exited')); };
  f.share.discover = async () => {};
  await f.share.setListening(true);
  await waitFor(() => f.calls.request === 1 && !f.share.status().listening, 'retry backoff after owned child exit');
  const operation = f.share.listenOperation, ownedChild = f.share.ownedReaderChild;
  assert.ok(ownedChild); assert.equal(operation.ensureSettled, true);
  const unrelatedChild = { unrelated: true };
  f.reader.child = unrelatedChild; f.reader.url = 'http://127.0.0.1:5002';
  blockNetwork(); await waitFor(() => operation.interrupted, 'stale operation interruption');
  await delay(50);
  assert.ok(f.calls.stopTargets.length > 0);
  assert.ok(f.calls.stopTargets.every(target => target === ownedChild), 'cleanup may only target historical child A');
  assert.equal(f.reader.child, unrelatedChild);
  assert.equal(f.reader.url, 'http://127.0.0.1:5002');
  assert.equal(f.calls.request, 1, 'stale cleanup must not issue another RPC');
  assert.equal(f.share.status().listening, false);
});

test('listener cleanup cannot kill a replacement installed after its ownership check', async t => {
  const f = streamFixture(t);
  f.reader.request = () => { f.calls.request++; return Promise.reject(new Error('owned child exited')); };
  f.share.discover = async () => {};
  await f.share.setListening(true);
  await waitFor(() => f.calls.request === 1 && !f.share.status().listening, 'owned listener backoff');
  const operation = f.share.listenOperation, ownedChild = f.share.ownedReaderChild;
  assert.ok(ownedChild); assert.equal(f.reader.child, ownedChild);
  blockNetwork();
  f.share.interruptListening(operation, false);
  assert.equal(operation.interrupted, true);
  const unrelatedChild = { unrelated: 'microtask-replacement' };
  f.reader.child = unrelatedChild; f.reader.url = 'http://127.0.0.1:5002';
  await operation.retired;
  assert.equal(f.reader.child, unrelatedChild);
  assert.equal(f.reader.url, 'http://127.0.0.1:5002');
  assert.equal(f.calls.request, 1, 'late cleanup must not issue stale RPC');
  assert.equal(f.share.status().listening, false);
});

test('close without a current listen operation cannot stop a replacement in the old deferred gap', async t => {
  const f = streamFixture(t);
  const ownedChild = { owned: 'A' }, unrelatedChild = { unrelated: 'B' };
  f.reader.child = ownedChild; f.reader.url = 'http://127.0.0.1:5001';
  f.share.ownedReaderChild = ownedChild; f.share.listenOperation = null;
  const closing = f.share.close();
  f.reader.child = unrelatedChild; f.reader.url = 'http://127.0.0.1:5002';
  await closing; await delay(20);
  assert.equal(f.reader.child, unrelatedChild);
  assert.equal(f.reader.url, 'http://127.0.0.1:5002');
  assert.ok(f.calls.stopTargets.every(target => target === ownedChild));
});

test('a listener which outlives a shared failed start cleans its own later attempt only', async t => {
  const f = streamFixture(t);
  const operation = f.share.operation(); operation.ownsNode = false;
  const attempt = { child: null }, ensuring = Promise.resolve();
  ensuring.attempt = attempt; operation.ensurePromise = ensuring; operation.ownedAttempt = attempt;
  f.share.listenOperation = operation;
  f.share.interruptListening(operation, false);
  const ownedChild = { owned: 'late-A' }, unrelatedChild = { unrelated: 'B' };
  attempt.child = ownedChild; f.reader.child = unrelatedChild; f.reader.url = 'http://127.0.0.1:5002';
  await operation.retired;
  assert.ok(f.calls.stopTargets.includes(ownedChild), 'late attempt ownership is not lost from the initial shared classification');
  assert.equal(f.reader.child, unrelatedChild);
  assert.equal(f.reader.url, 'http://127.0.0.1:5002');
});

test('network transition exposes its exact serial work and explicit sync dedupes only while pending', async t => {
  const f = streamFixture(t), first = deferred();
  let reconciliations = 0;
  f.share.reconcileNetworkIntent = () => { reconciliations++; return first.promise; };
  const transition = f.share.networkTransition({ blocked: false });
  const duplicate = f.share.syncNetworkIntent();
  assert.strictEqual(duplicate, transition, 'helper must await the listener exact operation');
  assert.strictEqual(f.share.transitionSync, transition);
  await delay(0); assert.equal(reconciliations, 1);
  const failure = new Error('listener recovery failed');
  const observed = assert.rejects(transition, error => error === failure);
  first.reject(failure); await observed; await assert.rejects(duplicate, error => error === failure);
  await delay(0); assert.equal(f.share.transitionSync, null);
  f.share.reconcileNetworkIntent = async () => { reconciliations++; };
  const later = f.share.syncNetworkIntent();
  assert.notStrictEqual(later, transition, 'settled transition must not suppress a fresh explicit sync');
  await later; assert.equal(reconciliations, 2);
});

test('failed direct announce recovery re-arms bounded retry and rethrows before explicit disable wins', async t => {
  const f = streamFixture(t), failure = new Error('publisher recovery failed');
  let restarts = 0;
  f.transfers.restartPublisher = async () => {
    restarts++;
    if (restarts === 1) throw failure;
    f.publisher.url = null; f.publisher.publishing = false;
  };
  const enabling = f.share.setAnnouncing(true);
  await assert.rejects(enabling, error => error === failure);
  assert.equal(f.share.announceIntent, true);
  assert.equal(f.share.announceGateInterrupted, true);
  assert.equal(f.share.error, failure.message);
  assert.ok(f.share.announceRecoveryAt > Date.now(), 'existing bounded backoff must be armed');
  await f.share.setAnnouncing(false);
  assert.equal(f.share.announceIntent, false);
  assert.equal(f.share.announceGateInterrupted, false);
  assert.equal(restarts, 2, 'explicit disable remains available after recovery failure');
});

test('reader cleanup prefers the operation ensure attempt over an older owned snapshot', async t => {
  const f = streamFixture(t), ownedA = { owned: 'A' }, ownedB = { owned: 'B' };
  const operation = f.share.operation(); operation.ownsNode = true;
  operation.ownedAttempt = { child: ownedA }; operation.ownedChild = ownedA;
  const ensuring = deferred(); ensuring.promise.attempt = { child: ownedB };
  operation.ensurePromise = ensuring.promise; operation.ensureSettled = false;
  f.share.listenOperation = operation;
  f.reader.child = ownedB; f.reader.url = 'http://127.0.0.1:5002';
  f.share.interruptListening(operation, false);
  ensuring.resolve(); await operation.retired;
  assert.ok(f.calls.stopTargets.length > 0);
  assert.ok(f.calls.stopTargets.every(target => target === ownedB), 'cleanup must follow B, not stale A');
  assert.equal(f.reader.child, null);
});

test('reader deferred cleanup without attempt identity never captures a replacement child', async t => {
  const f = streamFixture(t), replacement = { unrelated: 'B' }, ensuring = deferred();
  const operation = f.share.operation(); operation.ownsNode = true;
  operation.ensurePromise = ensuring.promise; operation.ensureSettled = false;
  f.share.listenOperation = operation;
  f.reader.child = replacement; f.reader.url = 'http://127.0.0.1:5002';
  f.share.interruptListening(operation, false);
  ensuring.resolve(); await operation.retired;
  assert.equal(f.calls.stop, 0, 'unknown no-attempt ownership must fail closed');
  assert.equal(f.reader.child, replacement);
  assert.equal(f.reader.url, 'http://127.0.0.1:5002');
});

test('publisher interruption prefers starting B over active A when B child is installed', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'frostbyte-publisher-starting-identity-'));
  const manager = new IpfsTransfers({ directory: home, binaryDirectory: path.join(home, 'none'), isolated: true });
  manager.snapshot = () => ({}); manager.persist = () => {};
  const publisher = manager.publisher, childA = { owned: 'A' }, childB = { owned: 'B' }, stops = [];
  const attemptA = { child: childA }, attemptB = { child: childB };
  publisher.child = childB; publisher.url = 'http://127.0.0.1:5002';
  publisher.activeAttempt = attemptA; publisher.startingAttempt = attemptB;
  publisher.stop = async (options = {}) => { stops.push(options.child || null); };
  t.after(async () => { await manager.close(); await fs.rm(home, { recursive: true, force: true }); });
  const operation = manager.beginPublisherOperation();
  await manager.interruptPublisher(); await operation.retired;
  assert.ok(stops.length > 0);
  assert.ok(stops.every(target => target === childB), 'starting B identity must win over active A');
});

test('publisher interruption cannot kill a replacement installed before deferred cleanup', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'frostbyte-publisher-identity-'));
  const manager = new IpfsTransfers({ directory: home, binaryDirectory: path.join(home, 'none'), isolated: true });
  manager.snapshot = () => ({}); manager.persist = () => {};
  const publisher = manager.publisher, ownedChild = { owned: 'A' }, unrelatedChild = { unrelated: 'B' };
  const stops = [];
  publisher.child = ownedChild; publisher.url = 'http://127.0.0.1:5001'; publisher.publishing = true;
  publisher.stop = async (options = {}) => {
    stops.push(options.child || null);
    if (options.child && publisher.child !== options.child) return;
    publisher.child = null; publisher.url = null; publisher.publishing = false;
  };
  publisher.json = async () => { throw new Error('stale publisher RPC'); };
  publisher.request = async () => { throw new Error('stale publisher RPC'); };
  const operation = manager.beginPublisherOperation();
  // Simulate a continuation that observed replacement B after attempt A had
  // already committed. Attempt identity must win over that mutable observation.
  operation.ownedChild = unrelatedChild; operation.ownedAttempt = { child: ownedChild };
  operation.ensureSettled = true;
  t.after(async () => { await manager.close(); await fs.rm(home, { recursive: true, force: true }); });

  const retiring = manager.interruptPublisher();
  publisher.child = unrelatedChild; publisher.url = 'http://127.0.0.1:5002';
  await retiring; await operation.retired;
  assert.equal(publisher.child, unrelatedChild);
  assert.equal(publisher.url, 'http://127.0.0.1:5002');
  assert.equal(publisher.publishing, false);
  assert.ok(stops.length >= 2, 'both immediate and late cleanup ran');
  assert.ok(stops.every(target => target === ownedChild), 'every cleanup retains A identity');
});

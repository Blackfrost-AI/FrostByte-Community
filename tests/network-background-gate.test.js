import test from 'node:test';
import assert from 'node:assert/strict';
import { DeviceRegistry } from '../src/main/devices.js';
import { PublicationQueue } from '../src/main/publications.js';
import { PublishingService } from '../src/main/publishing-service.js';
import { ModelShare } from '../src/main/aeon-modelshare.js';
import { RENDEZVOUS_CID } from '../src/main/aeon-index.js';
import { FROSTNET_TERMS, validateRelease } from '../src/shared/release-manifest.js';
import { NETWORK_MIGRATION_BLOCKED, NETWORK_RESTART_REQUIRED, setNetworkActivityPolicy } from '../src/main/torrent-policy.js';

let activity = { migration: false, restart: false };
setNetworkActivityPolicy(() => activity);
const allowNetwork = () => { activity = { migration: false, restart: false }; };
const blockNetwork = (reason = 'migration') => { activity = reason === 'restart' ? { migration: false, restart: true } : { migration: true, restart: false }; };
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
const waitForTimer = async (check, message = 'condition') => {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail(`Timed out waiting for ${message}`);
};
const assertGate = (promise, code = NETWORK_MIGRATION_BLOCKED) => assert.rejects(promise, error => {
  assert.equal(error.code, code);
  return true;
});
test.afterEach(() => allowNetwork());

const profile = privateKeyEnc => ({
  mode: 'password', host: '192.0.2.8', username: 'alex', port: 22,
  hostKey: 'pinned', privateKeyEnc,
});
function deviceStore(retiredProfiles) {
  const current = profile('new-encrypted');
  return {
    state: { devices: [{ id: 'device', host: 'alex@192.0.2.8', profile: current, retiredProfiles }], selectedDeviceId: 'device' },
    settings: { sparkHost: 'alex@192.0.2.8', sparkDownloadHost: 'alex@192.0.2.8', sparkDownloadDir: '' },
    getSettings() { return { ...this.settings }; },
    setSettings(patch) { Object.assign(this.settings, patch); },
    _flush() {},
  };
}
function deviceRegistry(store, request) {
  return new DeviceRegistry({ store, request, unlock: value => ({ ...value, privateKey: 'unlocked' }) });
}

test('construction-time revocation is scheduled but deferred without losing durable intent', async () => {
  blockNetwork();
  const store = deviceStore([profile('old-encrypted')]);
  const calls = [], scheduled = [];
  const originalQueue = globalThis.queueMicrotask;
  globalThis.queueMicrotask = callback => scheduled.push(callback);
  let registry;
  try { registry = deviceRegistry(store, async () => { calls.push('revoke'); return { revoked: true }; }); }
  finally { globalThis.queueMicrotask = originalQueue; }

  assert.equal(scheduled.length, 1);
  const before = structuredClone(store.state.devices);
  scheduled[0]();
  await settle();
  assert.equal(calls.length, 0, 'the construction retry must not call SSH while blocked');
  assert.deepEqual(store.state.devices, before);
  assert.deepEqual(await registry.flushRevocations('device'), { pending: 1 });
  assert.equal(calls.length, 0, 'an explicit flush also checks at work start');
  assert.deepEqual(store.state.devices, before);

  allowNetwork();
  assert.deepEqual(await registry.flushRevocations('device'), { pending: 0 });
  assert.equal(calls.length, 1, 'the same durable intent runs when allowed');
  assert.equal(store.state.devices[0].retiredProfiles, undefined);
});

test('explicit current-key revocation also checks the gate at the SSH boundary', async () => {
  const store = deviceStore([]), calls = [];
  const registry = deviceRegistry(store, async () => { calls.push('revoke'); return { revoked: true }; });
  blockNetwork();
  await assertGate(registry.revoke('device'));
  assert.equal(calls.length, 0);
  allowNetwork();
  assert.deepEqual(await registry.revoke('device'), { managed: true, revoked: true });
  assert.equal(calls.length, 1);
});

test('revocation signal rechecks policy after deferred pairing preflight', async () => {
  allowNetwork();
  const store = deviceStore([profile('old-encrypted')]), preflight = deferred(), started = deferred();
  let sshStarts = 0, seenSignal;
  const registry = deviceRegistry(store, async (_profile, _request, options) => {
    seenSignal = options?.signal;
    started.resolve();
    await preflight.promise;
    // Model sparkExecute's actual signal check immediately before spawn/connect.
    if (seenSignal?.aborted) throw Object.assign(new Error('Device setup cancelled.'), { code: 'ABORT_ERR' });
    sshStarts++;
    return { revoked: true };
  });
  const flushing = registry.flushRevocations('device');
  await started.promise;
  blockNetwork('restart'); preflight.resolve();
  assert.deepEqual(await flushing, { pending: 1 });
  assert.equal(sshStarts, 0);
  assert.equal(seenSignal.aborted, true);
  assert.equal(store.state.devices[0].retiredProfiles.length, 1);
});

test('background refresh also rechecks policy after deferred pairing preflight', async () => {
  allowNetwork();
  const store = deviceStore([]), preflight = deferred(), started = deferred();
  let sshStarts = 0, seenSignal;
  const registry = deviceRegistry(store, async (_profile, _request, options) => {
    seenSignal = options?.signal;
    started.resolve();
    await preflight.promise;
    if (seenSignal?.aborted) throw Object.assign(new Error('Device setup cancelled.'), { code: 'ABORT_ERR' });
    sshStarts++;
    return { hostname: 'fixture', inventory: [], downloads: [] };
  });
  const refreshing = registry.refresh('device');
  await started.promise;
  blockNetwork('restart'); preflight.resolve();
  assert.equal((await refreshing).connected, false);
  assert.equal(sshStarts, 0);
  assert.equal(seenSignal?.aborted, true);
});

test('a policy flip between retired keys prevents the next SSH request but commits completed work', async () => {
  allowNetwork();
  const store = deviceStore([profile('old-one'), profile('old-two')]);
  const first = deferred(), calls = [];
  const registry = deviceRegistry(store, async value => {
    calls.push(value.privateKeyEnc);
    if (calls.length === 1) return first.promise;
    return { revoked: true };
  });
  // This registry was constructed unblocked, so consume its automatic retry.
  await settle();
  assert.deepEqual(calls, ['old-one']);
  blockNetwork();
  first.resolve({ revoked: true });
  await settle();
  assert.deepEqual(calls, ['old-one'], 'the second key must wait for the gate to clear');
  assert.deepEqual(store.state.devices[0].retiredProfiles.map(row => row.privateKeyEnc), ['old-two']);

  allowNetwork();
  await registry.flushRevocations('device');
  assert.deepEqual(calls, ['old-one', 'old-two']);
  assert.equal(store.state.devices[0].retiredProfiles, undefined);
});

const releaseManifest = () => validateRelease({
  schema: 'frostbyte.release', version: 1, publisher: 'blackfrost', release: 'fixture-v1', variant: 'gguf',
  name: 'Fixture model', description: 'Local test only', origin: 'original',
  files: [{ path: 'model.gguf', size: 4, sha256: 'a'.repeat(64) }],
  license: { id: 'MIT', statement: 'Owner-created test bytes.' },
  torrent: { infohash_v1: 'b'.repeat(40), metainfo_sha256: 'c'.repeat(64), piece_length: 16384 },
  verified_at: '2026-10-10T00:00:00.000Z', redistribution_confirmed: true,
});
function publicationFixture({ operation = 'publish', attempts = 0 } = {}) {
  const store = { state: {}, _commitStateFields(patch) { Object.assign(this.state, structuredClone(patch)); } };
  const calls = { account: 0, lookup: 0, submit: 0, beforeSubmit: 0 };
  const provider = {
    account() { calls.account++; return { id: 'blackfrost', terms: FROSTNET_TERMS }; },
    async lookup() { calls.lookup++; return null; },
    async submit(job) {
      calls.submit++;
      return { id: job.id, digest: job.digest, status: job.operation === 'withdraw' ? 'withdrawn' : 'published' };
    },
    receiptUrl: () => '',
  };
  const queue = new PublicationQueue({ store, providers: { frostnet: provider }, beforeSubmit: async () => { calls.beforeSubmit++; } });
  const release = queue.draft(releaseManifest(), { request: { id: 'local' } });
  const id = operation + '-job';
  const job = { id, digest: release.digest, destination: 'frostnet', account: 'blackfrost', operation,
    status: operation === 'withdraw' ? 'withdrawal requested' : attempts ? 'retryable error' : 'queued',
    terms: FROSTNET_TERMS, attempts, nextRetry: 0, createdAt: 1, updatedAt: 1, error: '', receipt: null };
  store._commitStateFields({ publicationJobs: [job] });
  return { store, queue, provider, calls, job, release };
}

test('blocked publication drain and dispatch preserve publish and withdrawal jobs without provider calls', async () => {
  for (const options of [{ operation: 'publish' }, { operation: 'withdraw', attempts: 1 }]) {
    blockNetwork();
    const f = publicationFixture(options);
    const before = structuredClone(f.queue.jobs);
    await f.queue.drain();
    await f.queue.dispatch(f.job.id);
    await settle();
    assert.deepEqual(f.calls, { account: 0, lookup: 0, submit: 0, beforeSubmit: 0 });
    assert.deepEqual(f.queue.jobs, before);
    assert.equal(f.queue.running.size, 0);

    allowNetwork();
    await f.queue.drain();
    assert.equal(f.calls.submit, 1, 'deferred work remains runnable when unblocked');
    assert.equal(f.queue.jobs[0].status, options.operation === 'withdraw' ? 'withdrawn' : 'published');
  }
});

test('void publication drains do not reject or emit unhandled rejections while blocked', async () => {
  blockNetwork();
  const f = publicationFixture();
  const unhandled = [];
  const listener = reason => unhandled.push(reason);
  process.on('unhandledRejection', listener);
  try {
    void f.queue.drain();
    await settle(); await settle();
    assert.deepEqual(unhandled, []);
    assert.equal(f.calls.submit, 0);
    assert.equal(f.queue.jobs[0].status, 'queued');
  } finally { process.off('unhandledRejection', listener); }
});

test('a gate activated during beforeSubmit prevents the submit and preserves the job', async () => {
  allowNetwork();
  const f = publicationFixture(), pending = deferred(), before = structuredClone(f.queue.jobs);
  f.queue.beforeSubmit = async () => { f.calls.beforeSubmit++; await pending.promise; };
  const draining = f.queue.drain();
  await waitFor(() => f.calls.beforeSubmit === 1, 'beforeSubmit');
  blockNetwork(); pending.resolve(); await draining;
  assert.equal(f.calls.submit, 0);
  assert.deepEqual(f.queue.jobs, before);
});

test('a gate activated during lookup prevents verification and submit without rewriting the job', async () => {
  allowNetwork();
  const f = publicationFixture({ attempts: 1 }), pending = deferred(), before = structuredClone(f.queue.jobs);
  f.provider.lookup = async () => { f.calls.lookup++; return pending.promise; };
  const draining = f.queue.drain();
  await waitFor(() => f.calls.lookup === 1, 'lookup');
  blockNetwork(); pending.resolve(null); await draining;
  assert.equal(f.calls.beforeSubmit, 0);
  assert.equal(f.calls.submit, 0);
  assert.deepEqual(f.queue.jobs, before);
});

test('ordinary provider errors and valid receipts arriving after a gate flip do not rewrite jobs', async () => {
  for (const outcome of ['error', 'receipt']) {
    allowNetwork();
    const f = publicationFixture({ attempts: 1 }), pending = deferred(), before = structuredClone(f.queue.jobs);
    f.provider.lookup = async () => {
      f.calls.lookup++;
      await pending.promise;
      if (outcome === 'error') throw new Error('connection reset');
      return { id: f.job.id, digest: f.job.digest, status: 'published' };
    };
    const draining = f.queue.drain();
    await waitFor(() => f.calls.lookup === 1, 'lookup');
    blockNetwork(); pending.resolve(); await draining;
    assert.equal(f.calls.submit, 0);
    assert.deepEqual(f.queue.jobs, before, outcome);
  }
});

function publishingFixture(t, review = async () => ({ response: 1 })) {
  const handlers = new Map(), reviews = { count: 0 };
  let reviewImpl = review;
  let timerCallback, timerMs;
  const originalInterval = globalThis.setInterval;
  globalThis.setInterval = (callback, ms) => {
    timerCallback = callback; timerMs = ms;
    return { unref() {} };
  };
  const token = 'fn_' + 'a'.repeat(32);
  const store = {
    state: { frostnetConnection: { origin: 'https://frostnet.si', account: 'blackfrost', terms: FROSTNET_TERMS,
      envelope: Buffer.from('encrypted').toString('base64'), connectedAt: 1 } },
    _commitStateFields(patch) { Object.assign(this.state, structuredClone(patch)); },
  };
  const protection = {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'os-keychain',
    decryptString: () => token,
    encryptString: () => Buffer.from('encrypted'),
  };
  let service;
  try {
    service = new PublishingService({ store, protection, resolve: async () => { throw new Error('unused'); }, inventory: { rows: [] },
      sessions: () => [], review: async options => { reviews.count++; return reviewImpl(options); }, dialog: {}, state: () => ({ ok: true }),
      handle: (name, handler) => handlers.set(name, handler) });
  } finally { globalThis.setInterval = originalInterval; }
  t.after(() => { globalThis.setInterval = originalInterval; service.stop(); });
  return { service, store, handlers, reviews, setReview: fn => { reviewImpl = fn; }, timer: () => timerCallback, timerMs: () => timerMs, token };
}

test('publishing connect checks the gate after review; cancellation stays local', async t => {
  const f = publishingFixture(t);
  let requests = 0;
  f.service.provider.request = async () => { requests++; return { namespace: 'blackfrost', terms: FROSTNET_TERMS }; };
  blockNetwork();
  await assertGate(f.service.connect({ origin: 'https://frostnet.si', token: f.token }));
  assert.equal(requests, 0);
  assert.equal(f.reviews.count, 1, 'a local review may still be opened and cancelled while blocked');

  allowNetwork();
  f.setReview(async () => { blockNetwork(); return { response: 1 }; });
  await assertGate(f.service.connect({ origin: 'https://frostnet.si', token: f.token }));
  assert.equal(requests, 0, 'a post-review policy flip must prevent the account request');

  allowNetwork();
  f.setReview(async () => { blockNetwork(); return { response: 0 }; });
  assert.deepEqual(await f.service.connect({ origin: 'https://frostnet.si', token: f.token }), { cancelled: true });
  assert.equal(requests, 0);
});

test('publishing submit and retry are gated while timer drains defer and local cancellation remains available', async t => {
  const f = publishingFixture(t);
  const release = f.service.queue.draft(releaseManifest(), { request: { id: 'local' } });
  const calls = { enqueue: 0, retry: 0, drain: 0 };
  f.service.queue.enqueue = () => { calls.enqueue++; return f.service.queue.snapshot(); };
  f.service.queue.retry = () => { calls.retry++; };
  f.service.queue.drain = async () => { calls.drain++; };
  assert.equal(f.timerMs(), 30_000);

  blockNetwork();
  f.setReview(async () => ({ response: 0 }));
  assert.deepEqual(await f.handlers.get('publishing:submit')({ digest: release.digest }), { cancelled: true });
  f.setReview(async () => ({ response: 1 }));
  await assertGate(f.handlers.get('publishing:submit')({ digest: release.digest }));
  assert.throws(() => f.handlers.get('publishing:retry')({ id: 'job' }), error => error.code === NETWORK_MIGRATION_BLOCKED);
  f.timer()(); await settle();
  assert.deepEqual(calls, { enqueue: 0, retry: 0, drain: 0 });

  f.service.verification = { controller: new AbortController() };
  assert.equal(f.handlers.get('publishing:cancel')(), true);
  assert.equal(f.service.verification.controller.signal.aborted, true);
  f.handlers.get('publishing:disconnect')();
  assert.equal(f.store.state.frostnetConnection, undefined);
  assert.doesNotThrow(() => f.service.stop());

  allowNetwork();
  f.timer()(); await settle();
  assert.equal(calls.drain, 1, 'normal timer draining is unchanged when allowed');
});

test('a publishing gate activated during submit review prevents enqueue; cancelling remains allowed', async t => {
  let response = 1;
  const f = publishingFixture(t, async () => { blockNetwork(); return { response }; });
  const release = f.service.queue.draft(releaseManifest(), { request: { id: 'local' } });
  let enqueues = 0;
  f.service.queue.enqueue = () => { enqueues++; return f.service.queue.snapshot(); };
  allowNetwork();
  await assertGate(f.handlers.get('publishing:submit')({ digest: release.digest }));
  assert.equal(enqueues, 0);

  allowNetwork(); response = 0;
  assert.deepEqual(await f.handlers.get('publishing:submit')({ digest: release.digest, withdraw: true }), { cancelled: true });
  assert.equal(enqueues, 0);
});

function emptyBody(calls) {
  return {
    getReader() {
      return { read: async () => ({ done: true }), cancel: async () => {} };
    },
    cancel: async () => { calls.cancel++; },
  };
}
function modelFixture(t, { collections } = {}) {
  const calls = { ensure: [], stop: [], restart: 0, json: [], request: [], cancel: 0 };
  const makeNode = kind => {
    const node = {
      url: kind === 'publisher' ? 'http://127.0.0.1:5001' : null, child: null, publishing: kind === 'publisher', gossip: true, started: { gossip: true },
      async ensure() { calls.ensure.push(kind); node.child = {}; node.url ||= 'http://127.0.0.1:5001'; node.started = { gossip: node.gossip }; },
      async stop() { calls.stop.push(kind); node.child = null; node.url = null; },
      async json(route) {
        calls.json.push({ kind, route });
        if (route === 'id') return { ID: (kind === 'reader' ? 'r' : 'p').repeat(32) };
        if (route === 'add') return { Hash: RENDEZVOUS_CID };
        return {};
      },
      async request(route) {
        calls.request.push({ kind, route });
        if (route === 'pubsub/sub') return new Promise(() => {});
        return { body: emptyBody(calls) };
      },
    };
    return node;
  };
  const reader = makeNode('reader'), publisher = makeNode('publisher');
  const transfers = { reader, publisher, running: new Set(), keepPins: new Set(), restartPublisher: async () => { calls.restart++; },
    interruptPublisher: async () => { calls.stop.push('publisher'); publisher.child = null; publisher.url = null; publisher.publishing = false; } };
  const served = collections || [{ cid: 'bafymodel123', name: 'Model', file: 'model.gguf', sizeBytes: 1,
    sha256: 'a'.repeat(64), addedAtMs: 1, btih: 'b'.repeat(40) }];
  const share = new ModelShare({ transfers, collections: async () => served, now: () => 1000, discoverMs: 0, announceMs: 60_000 });
  t.after(() => share.close());
  return { share, transfers, reader, publisher, calls };
}
const noModelCalls = calls => {
  assert.deepEqual(calls.ensure, []);
  assert.deepEqual(calls.json, []);
  assert.deepEqual(calls.request, []);
  assert.equal(calls.restart, 0);
};

test('blocked Model Share construction, discovery and announcement start no Kubo work', async t => {
  blockNetwork();
  const f = modelFixture(t);
  noModelCalls(f.calls);
  await f.share.discover(f.reader);
  assert.equal(f.share.lastDiscovery.size, 0, 'a blocked attempt must not consume the discovery throttle');
  f.share.announcing = true;
  assert.equal(await f.share.announce(), false);
  noModelCalls(f.calls);
});

test('blocked Model Share enable actions throw the coded gate error before changing or starting nodes', async t => {
  blockNetwork();
  const listening = modelFixture(t);
  await assertGate(listening.share.setListening(true));
  assert.equal(listening.share.listening, false);
  noModelCalls(listening.calls);

  const announcing = modelFixture(t);
  await assertGate(announcing.share.setAnnouncing(true));
  assert.equal(announcing.share.announcing, false);
  assert.equal(announcing.transfers.keepPins.size, 0);
  noModelCalls(announcing.calls);
});

test('Model Share discovery and announcement recheck the gate after awaited work', async t => {
  allowNetwork();
  const discovery = modelFixture(t), identified = deferred();
  discovery.share.peerId = async () => { await identified.promise; return 'r'.repeat(32); };
  const finding = discovery.share.discover(discovery.reader);
  await settle(); blockNetwork(); identified.resolve(); await finding;
  assert.deepEqual(discovery.calls.request, [], 'no routing request may follow a blocked peer lookup');

  allowNetwork();
  const announcement = modelFixture(t), peer = deferred();
  announcement.share.announcing = true;
  announcement.share.peerId = async () => { await peer.promise; return 'p'.repeat(32); };
  const announcing = announcement.share.announce();
  await settle(); blockNetwork(); peer.resolve(); assert.equal(await announcing, false);
  assert.equal(announcement.calls.json.some(row => row.route === 'add'), false);
  assert.equal(announcement.calls.request.some(row => row.route === 'pubsub/pub'), false);
});

test('Model Share announcement rechecks the gate after binding and before pubsub publish', async t => {
  allowNetwork();
  const f = modelFixture(t), binding = deferred();
  f.share.announcing = true;
  f.share.binding = () => binding.promise;
  const announcing = f.share.announce();
  await waitFor(() => f.calls.json.some(row => row.route === 'add'), 'rendezvous add');
  blockNetwork(); binding.resolve(null);
  assert.equal(await announcing, false);
  assert.equal(f.calls.request.some(row => row.route === 'pubsub/pub'), false);
});

test('Model Share listen gate flip after deferred ensure stops its owned daemon without starting a subscription', async t => {
  allowNetwork();
  const f = modelFixture(t), ensured = deferred();
  f.reader.ensure = async () => {
    f.calls.ensure.push('reader'); await ensured.promise;
    f.reader.child = {}; f.reader.url = 'http://127.0.0.1:5001'; f.reader.started = { gossip: f.reader.gossip };
  };
  await f.share.setListening(true);
  await waitFor(() => f.calls.ensure.length === 1, 'reader ensure');
  blockNetwork();
  await waitForTimer(() => f.calls.stop.includes('reader'), 'prompt owned reader stop');
  assert.equal(f.share.status().listening, false);
  assert.equal(f.share.listenIntent, true, 'gate cleanup preserves durable retry intent');
  ensured.resolve();
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(f.calls.request.some(row => row.route === 'pubsub/sub'), false, 'late ensure cannot start a subscription');
  assert.ok(f.calls.stop.includes('reader'), 'late ensure completion repeats owned cleanup');
  assert.equal(f.share.status().listening, false);
  assert.equal(f.share.listenIntent, true);
  await f.share.close();
});

test('Model Share gate flip during publisher restart defers announcement without another restart', async t => {
  allowNetwork();
  const f = modelFixture(t), restarted = deferred();
  f.publisher.publishing = true;
  f.transfers.restartPublisher = async () => {
    f.calls.restart++;
    if (f.calls.restart === 1) { await restarted.promise; f.publisher.child = {}; }
  };
  const enabling = f.share.setAnnouncing(true);
  await waitFor(() => f.calls.restart === 1, 'publisher restart');
  blockNetwork(); restarted.resolve(); await enabling;
  await waitForTimer(() => f.calls.stop.includes('publisher'), 'prompt publisher interruption');
  assert.equal(f.share.announcing, true, 'the enabled intent is retained for a later allowed timer');
  assert.equal(f.share.status().announcing, false, 'actual announcing status is cleared');
  assert.equal(f.calls.restart, 1, 'no cleanup restart is started while blocked');
  assert.equal(f.publisher.publishing, false);
  assert.ok(f.calls.stop.includes('publisher'));
  assert.equal(f.calls.request.some(row => row.route === 'pubsub/pub'), false);
  await f.share.close();
});

test('restart gates fail closed at device, publication, publishing, and Model Share boundaries', async t => {
  blockNetwork('restart');
  const store = deviceStore([profile('old-encrypted')]), calls = [];
  const registry = deviceRegistry(store, async () => { calls.push('ssh'); return { revoked: true }; });
  await settle();
  assert.deepEqual(await registry.flushRevocations('device'), { pending: 1 });
  assert.equal(calls.length, 0);
  assert.equal(store.state.devices[0].retiredProfiles.length, 1);

  const publication = publicationFixture();
  const before = structuredClone(publication.queue.jobs);
  await publication.queue.drain();
  assert.deepEqual(publication.queue.jobs, before);
  assert.equal(publication.calls.submit, 0);

  const publishing = publishingFixture(t);
  await assertGate(publishing.service.connect({ origin: 'https://frostnet.si', token: publishing.token }), NETWORK_RESTART_REQUIRED);
  assert.throws(() => publishing.handlers.get('publishing:retry')({ id: 'job' }), error => error.code === NETWORK_RESTART_REQUIRED);

  const model = modelFixture(t);
  await assertGate(model.share.setListening(true), NETWORK_RESTART_REQUIRED);
  await assertGate(model.share.setAnnouncing(true), NETWORK_RESTART_REQUIRED);
  await model.share.discover(model.reader);
  assert.equal(await model.share.announce(), false);
  noModelCalls(model.calls);
});

test('unblocked Model Share listen/announce still work and blocked disabling remains available', async t => {
  allowNetwork();
  const listening = modelFixture(t);
  await listening.share.setListening(true);
  await waitFor(() => listening.calls.request.some(row => row.route === 'pubsub/sub'), 'pubsub subscription');
  assert.ok(listening.calls.ensure.includes('reader'), 'unblocked listening still ensures the reader');
  blockNetwork();
  await listening.share.setListening(false);
  assert.equal(listening.share.listening, false);
  assert.deepEqual(listening.calls.stop, ['reader']);
  await listening.share.close();

  allowNetwork();
  const announcing = modelFixture(t);
  await announcing.share.setAnnouncing(true);
  await waitFor(() => announcing.calls.request.some(row => row.route === 'pubsub/pub'), 'pubsub publication');
  await waitFor(() => !announcing.share.announceBusy, 'announcement completion');
  assert.equal(announcing.calls.restart, 1);
  assert.equal(announcing.calls.json.some(row => row.route === 'add'), true);
  assert.equal(announcing.share.lastAnnounced, 1);
  blockNetwork();
  await announcing.share.setAnnouncing(false);
  assert.equal(announcing.share.announcing, false);
  assert.equal(announcing.calls.restart, 2, 'disabling still restarts/stops the publisher');
  assert.equal(announcing.calls.json.some(row => row.route === 'pin/rm'), true, 'local disable cleanup is not gate-blocked');
  await announcing.share.close();
});

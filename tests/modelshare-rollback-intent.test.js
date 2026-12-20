import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { ModelShare } from '../src/main/aeon-modelshare.js';
import { RENDEZVOUS_CID } from '../src/main/aeon-index.js';
import {
  applySettingsNetworkTransition,
  reconcileModelShareNetworkIntent,
} from '../src/main/settings-network.js';
import {
  migrationRequired,
  networkWorkBlocked,
  publishNetworkWorkTransition,
  restartRequired,
  setNetworkActivityPolicy,
  subscribeNetworkWorkTransitions,
} from '../src/main/torrent-policy.js';

const source = fs.readFileSync(new URL('../src/main/index.js', import.meta.url), 'utf8');
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const waitFor = async (check, message, tries = 200) => {
  for (let attempt = 0; attempt < tries; attempt++) {
    if (check()) return;
    await delay(5);
  }
  assert.fail(`Timed out waiting for ${message}`);
};
const parseExtraTrackers = value => String(value || '').split(',').filter(Boolean);

function settings(overrides = {}) {
  return {
    torrentProxy: '', publicTrackers: false, publicTrackersConsent: false, extraTrackers: '',
    modelShareListen: true, modelShareAnnounce: true, upnpEnabled: false,
    maxConns: 55, maxActiveDownloads: 1, dhtEnabled: true, autoCheckUpdates: false,
    downloadDir: '/downloads', ...overrides,
  };
}

function shareFixture(t, saved) {
  const calls = { readerEnsure: 0, publisherRestart: 0, requests: [], json: [] };
  const reader = {
    child: null, url: null, starting: null, gossip: false, started: { gossip: false },
    async ensure() {
      calls.readerEnsure++;
      this.child = { generation: calls.readerEnsure };
      this.url = 'http://127.0.0.1:5001';
      this.started = { gossip: this.gossip };
    },
    async stop() { this.child = null; this.url = null; },
    async json(route) { calls.json.push(`reader:${route}`); return { ID: 'r'.repeat(32) }; },
    async request(route) {
      calls.requests.push(`reader:${route}`);
      if (route === 'pubsub/sub') return new Promise(() => {});
      return { body: { cancel: async () => {} } };
    },
  };
  const publisher = {
    child: null, url: null, publishing: false, gossip: false, started: { gossip: false },
    async stop() { this.child = null; this.url = null; this.publishing = false; },
    async json(route) {
      calls.json.push(`publisher:${route}`);
      if (route === 'id') return { ID: 'p'.repeat(32) };
      if (route === 'add') return { Hash: RENDEZVOUS_CID };
      return {};
    },
    async request(route) {
      calls.requests.push(`publisher:${route}`);
      return { body: { cancel: async () => {} } };
    },
  };
  const transfers = {
    reader, publisher, running: new Set(), keepPins: new Set(), shared: () => [],
    async restartPublisher() {
      calls.publisherRestart++;
      publisher.child = { generation: calls.publisherRestart };
      publisher.url = 'http://127.0.0.1:5002';
      publisher.publishing = true;
      publisher.started = { gossip: publisher.gossip };
    },
    async interruptPublisher() {
      publisher.child = null; publisher.url = null; publisher.publishing = false;
    },
  };
  const share = new ModelShare({
    transfers,
    collections: async () => [{
      cid: 'bafymodel123', name: 'Model', file: 'model.gguf', sizeBytes: 1,
      sha256: 'a'.repeat(64), addedAtMs: 1, btih: 'b'.repeat(40),
    }],
    binding: async () => null,
    label: () => 'Fixture',
    durableIntent: () => typeof saved === 'function' ? saved() : saved,
  });
  share.discover = async () => {};
  t.after(() => share.close());
  return { share, calls };
}

function settingsHandler(runtime) {
  const prefix = "handle('settings:set',";
  const start = source.indexOf(prefix);
  const end = source.indexOf("handle('rates:turtle'", start + prefix.length);
  assert.ok(start >= 0 && end > start, 'settings:set handler must be present');
  const body = source.slice(start + prefix.length, end).trim();
  assert.ok(body.endsWith(');'));
  // Qualify only the module-local pending flag so the test can observe the same
  // state read by the real policy provider and applySettingsLive closure.
  const expression = body.slice(0, -2).replaceAll('networkRestartPending', 'runtime.networkRestartPending');
  const names = [
    'runtime', 'settingsMutations', 'store', 'showReview', 'torrentPrivacyReview',
    'normalizeSocks5Proxy', 'sensitiveSettingsReview', 'pathCapabilities', 'sameLocalPath',
    'setOpenAtLogin', 'loginItemOptions', 'engine', 'applySettingsLive',
    'reconcileSavedModelShareIntent', 'modelShare', 'publishNetworkWorkTransition',
    'note', 'currentState', 'updates', 'networkWorkBlocked',
  ];
  return new Function(...names, `return (${expression});`)(...names.map(name => name === 'runtime' ? runtime : runtime[name]));
}

test('rollback publishes gate clear once and a later reopen synchronously interrupts work', async t => {
  let current = settings();
  const runtime = { networkRestartPending: false };
  const engine = {
    networkStatus: { mode: 'direct' },
    setDownloadPath() {}, setMaxConns() {},
  };
  setNetworkActivityPolicy(() => ({
    migration: migrationRequired(current),
    restart: restartRequired(engine, current, runtime.networkRestartPending),
  }));
  t.after(() => setNetworkActivityPolicy());
  const saved = { listen: true, announce: true };
  const { share, calls } = shareFixture(t, saved);
  const subscriptions = [];
  const unsubscribe = subscribeNetworkWorkTransitions(event => subscriptions.push(event));
  t.after(unsubscribe);

  // Establish one allowed generation before the forwarding proxy change.
  publishNetworkWorkTransition();
  await share.syncNetworkIntent();
  await waitFor(() => calls.readerEnsure === 1 && calls.publisherRestart === 1
    && calls.requests.includes('reader:pubsub/sub') && calls.requests.includes('publisher:pubsub/pub'),
  'initial allowed generation');
  assert.equal(share.status().listening, true);
  assert.equal(share.status().announcing, true);
  subscriptions.length = 0;

  const store = {
    getSettings: () => current,
    setSettings(patch) { current = { ...current, ...patch }; return current; },
  };
  let applyCount = 0;
  const applySettingsLive = async (prev, next) => {
    applyCount++;
    const result = await applySettingsNetworkTransition({
      prev, next, engine, restartPending: runtime.networkRestartPending,
      parseExtraTrackers, publicTrackers: [], getAnnounce: () => [],
      rebuildTrackers: async () => {}, modelShare: share,
      upnp: { disable: async () => {} }, mapUpnp: async () => {},
      applyRates: () => {}, enforceQueue: async () => {}, pumpHf: () => {},
      note: () => {}, publishTransition: publishNetworkWorkTransition,
    });
    if (applyCount === 1) throw new Error('ordinary apply failure');
    return result;
  };
  Object.assign(runtime, {
    settingsMutations: { run: operation => operation() },
    store,
    showReview: async () => ({ response: 1 }),
    torrentPrivacyReview: () => ({}),
    normalizeSocks5Proxy: value => value,
    sensitiveSettingsReview: () => ({}),
    pathCapabilities: { verify() { throw new Error('unexpected capability'); }, consume() {} },
    sameLocalPath: () => true,
    setOpenAtLogin() { throw new Error('unexpected login-item change'); },
    loginItemOptions: {},
    engine,
    applySettingsLive,
    reconcileSavedModelShareIntent: () => reconcileModelShareNetworkIntent({
      modelShare: share, publishTransition: publishNetworkWorkTransition, note: () => {},
    }),
    note: () => {},
    currentState: () => ({ ok: true }),
    updates: { check() { throw new Error('unexpected update check'); } },
    networkWorkBlocked,
  });
  const run = settingsHandler(runtime);
  await assert.rejects(run({ torrentProxy: 'socks5://127.0.0.1:9050' }), /ordinary apply failure/);

  assert.equal(runtime.networkRestartPending, false);
  assert.equal(current.torrentProxy, '', 'rollback restored the active direct policy');
  const clear = subscriptions.findLast(event => !event.blocked);
  assert.ok(clear, 'rollback must publish a new unblocked epoch, not leave lastTransition blocked');
  assert.ok(subscriptions.some(event => event.blocked && event.epoch < clear.epoch),
    'the forward proxy change must have published blocked before rollback');

  await waitFor(() => calls.readerEnsure === 2 && calls.publisherRestart === 2
    && calls.requests.filter(route => route === 'reader:pubsub/sub').length === 2
    && calls.requests.filter(route => route === 'publisher:pubsub/pub').length === 2,
  'exactly one replacement generation after gate clear');
  await delay(40);
  assert.equal(calls.readerEnsure, 2, 'listener plus explicit sync must not duplicate reader startup');
  assert.equal(calls.publisherRestart, 2, 'listener plus explicit sync must not duplicate publisher startup');
  assert.equal(share.status().listening, true);
  assert.equal(share.status().announcing, true);

  // Reopening after the clear must not be deduplicated against the stale blocked
  // observation, and listener interruption is synchronous before any sync await.
  current = { ...current, torrentProxy: 'socks5://127.0.0.1:9050' };
  runtime.networkRestartPending = true;
  const reopened = publishNetworkWorkTransition();
  assert.equal(reopened.blocked, true);
  assert.ok(reopened.epoch > clear.epoch);
  assert.equal(share.status().listening, false, 'gate reopen clears actual listening synchronously');
  assert.equal(share.status().announcing, false, 'gate reopen clears actual announcing synchronously');
  assert.equal(calls.readerEnsure, 2, 'blocked reopen must not start another reader');
  assert.equal(calls.publisherRestart, 2, 'blocked reopen must not restart another publisher');
});

test('rollback observes listener recovery failure and permits one explicit successful retry', async t => {
  let current = settings();
  const runtime = { networkRestartPending: false };
  const engine = { networkStatus: { mode: 'direct' }, setDownloadPath() {}, setMaxConns() {} };
  setNetworkActivityPolicy(() => ({
    migration: migrationRequired(current),
    restart: restartRequired(engine, current, runtime.networkRestartPending),
  }));
  t.after(() => setNetworkActivityPolicy());
  const { share, calls } = shareFixture(t, () => ({
    listen: current.modelShareListen === true,
    announce: current.modelShareAnnounce === true,
  }));
  publishNetworkWorkTransition();
  await share.syncNetworkIntent();
  await waitFor(() => calls.readerEnsure === 1 && calls.publisherRestart === 1
    && calls.requests.includes('reader:pubsub/sub') && calls.requests.includes('publisher:pubsub/pub'),
  'initial generation before failed announcing rollback');

  const originalRestart = share.transfers.restartPublisher;
  let failNextRestart = false;
  let restartAttempts = 0;
  share.transfers.restartPublisher = async (...args) => {
    restartAttempts++;
    if (failNextRestart) {
      failNextRestart = false;
      calls.publisherRestart++;
      throw new Error('publisher recovery failed');
    }
    return originalRestart(...args);
  };

  const store = {
    getSettings: () => current,
    setSettings(patch) { current = { ...current, ...patch }; return current; },
  };
  const notes = [];
  let applyCount = 0;
  const applySettingsLive = async (prev, next) => {
    applyCount++;
    const result = await applySettingsNetworkTransition({
      prev, next, engine, restartPending: runtime.networkRestartPending,
      parseExtraTrackers, publicTrackers: [], getAnnounce: () => [],
      rebuildTrackers: async () => {}, modelShare: share,
      upnp: { disable: async () => {} }, mapUpnp: async () => {},
      applyRates: () => {}, enforceQueue: async () => {}, pumpHf: () => {},
      note: message => notes.push(message), publishTransition: publishNetworkWorkTransition,
    });
    if (applyCount === 1) {
      // The forward change disabled announcing successfully. Fail only the next
      // restart, which is the listener's false-to-true recovery during rollback.
      failNextRestart = true;
      throw new Error('ordinary apply failure');
    }
    return result;
  };
  Object.assign(runtime, {
    settingsMutations: { run: operation => operation() }, store,
    showReview: async () => ({ response: 1 }), torrentPrivacyReview: () => ({}),
    normalizeSocks5Proxy: value => value, sensitiveSettingsReview: () => ({}),
    pathCapabilities: { verify() { throw new Error('unexpected capability'); }, consume() {} },
    sameLocalPath: () => true,
    setOpenAtLogin() { throw new Error('unexpected login-item change'); }, loginItemOptions: {},
    engine, applySettingsLive,
    reconcileSavedModelShareIntent: () => reconcileModelShareNetworkIntent({
      modelShare: share, publishTransition: publishNetworkWorkTransition,
      note: message => notes.push(message),
    }),
    note: message => notes.push(message), currentState: () => ({ ok: true }),
    updates: { check() { throw new Error('unexpected update check'); } }, networkWorkBlocked,
  });
  const run = settingsHandler(runtime);
  const rollbackError = await run({
    torrentProxy: 'socks5://127.0.0.1:9050', modelShareAnnounce: false,
  }).then(() => null, error => error);
  assert.ok(rollbackError, 'the original apply failure must reject');
  const rollbackMessages = (rollbackError.errors || [rollbackError]).map(error => error.message);
  assert.ok(rollbackMessages.some(message => /ordinary apply failure/.test(message)),
    'the original apply error must remain primary');
  assert.ok(!rollbackMessages.some(message => /publisher recovery failed/.test(message)),
    `recovery failure must be contained rather than added to rollback errors: ${JSON.stringify(rollbackMessages)}`);

  assert.equal(share.announceIntent, true, 'rollback restored durable announcing intent');
  assert.equal(share.status().announcing, false, 'the first recovery restart failed');
  assert.ok(notes.some(message => message.includes('publisher recovery failed')),
    `listener failure must be observable, not swallowed by intentSyncTail: ${JSON.stringify(notes)}`);
  const attemptsAfterFailure = restartAttempts;

  // An explicit later reconciliation is the retry. It must re-arm after the
  // failed listener attempt and start exactly one fresh publisher generation.
  await reconcileModelShareNetworkIntent({
    modelShare: share, publishTransition: publishNetworkWorkTransition,
    note: message => notes.push(message),
  });
  await waitFor(() => share.status().announcing === true, 'successful explicit recovery retry');
  await delay(40);
  assert.equal(restartAttempts, attemptsAfterFailure + 1,
    'exactly one successful retry generation may follow the failed listener attempt');
  assert.equal(calls.requests.filter(route => route === 'publisher:pubsub/pub').length, 2,
    'initial publication plus one successful recovery publication');
});

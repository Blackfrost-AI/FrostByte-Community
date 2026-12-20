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
const parseExtraTrackers = value => String(value || '').split(',').filter(Boolean);
const waitFor = async (check, message, tries = 200) => {
  for (let attempt = 0; attempt < tries; attempt++) {
    if (check()) return;
    await delay(5);
  }
  assert.fail(`Timed out waiting for ${message}`);
};

function settings(overrides = {}) {
  return {
    torrentProxy: '', publicTrackers: false, publicTrackersConsent: false, extraTrackers: '',
    modelShareListen: true, modelShareAnnounce: true, upnpEnabled: false,
    maxConns: 55, maxActiveDownloads: 1, dhtEnabled: true, autoCheckUpdates: false,
    downloadDir: '/downloads', ...overrides,
  };
}

function shareFixture(t, durableIntent) {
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
    durableIntent,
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

function context(t, initialSettings) {
  const state = { settings: initialSettings };
  const runtime = { networkRestartPending: false };
  const paths = [];
  const engine = {
    networkStatus: { mode: 'direct' },
    setDownloadPath(value) { paths.push(value); },
    setMaxConns() {},
  };
  setNetworkActivityPolicy(() => ({
    migration: migrationRequired(state.settings),
    restart: restartRequired(engine, state.settings, runtime.networkRestartPending),
  }));
  t.after(() => setNetworkActivityPolicy());
  const { share, calls } = shareFixture(t, () => ({
    listen: state.settings.modelShareListen === true,
    announce: state.settings.modelShareAnnounce === true,
  }));
  const events = [];
  const unsubscribe = subscribeNetworkWorkTransitions(event => events.push(event));
  t.after(unsubscribe);
  let publications = 0;
  const publish = () => { publications++; return publishNetworkWorkTransition(); };
  return { state, runtime, engine, paths, share, calls, events, publish, get publications() { return publications; } };
}

function installHandler(ctx, store, applySettingsLive, notes = []) {
  Object.assign(ctx.runtime, {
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
    engine: ctx.engine,
    applySettingsLive,
    reconcileSavedModelShareIntent: () => reconcileModelShareNetworkIntent({
      modelShare: ctx.share, publishTransition: ctx.publish, note: message => notes.push(message),
    }),
    modelShare: ctx.share,
    publishNetworkWorkTransition: ctx.publish,
    note: message => notes.push(message),
    currentState: () => ({ ok: true }),
    updates: { check() { throw new Error('unexpected update check'); } },
    networkWorkBlocked,
  });
  return settingsHandler(ctx.runtime);
}

function transitionApplier(ctx, onCall) {
  let count = 0;
  const apply = async (prev, next) => {
    count++;
    const result = await applySettingsNetworkTransition({
      prev, next, engine: ctx.engine, restartPending: ctx.runtime.networkRestartPending,
      parseExtraTrackers, publicTrackers: [], getAnnounce: () => [],
      rebuildTrackers: async () => {}, modelShare: ctx.share,
      upnp: { disable: async () => {} }, mapUpnp: async () => {},
      applyRates: () => {}, enforceQueue: async () => {}, pumpHf: () => {},
      note: () => {}, publishTransition: ctx.publish,
    });
    if (onCall) await onCall(count, prev, next);
    return result;
  };
  return { apply, get count() { return count; } };
}

async function startAllowed(ctx) {
  ctx.publish();
  await ctx.share.syncNetworkIntent();
  await waitFor(() => ctx.calls.readerEnsure === 1 && ctx.calls.publisherRestart === 1
    && ctx.calls.requests.includes('reader:pubsub/sub') && ctx.calls.requests.includes('publisher:pubsub/pub'),
  'initial allowed Model Share generation');
  ctx.events.length = 0;
}

function errorMessages(error) {
  return (error?.errors || [error]).map(item => item?.message || String(item));
}

test('failed migration restore forces a blocked gate and never publishes recovery or applies stale state', async t => {
  const ctx = context(t, settings({
    torrentNetworkMigrationRequired: true,
    torrentNetworkBlockReason: 'review required',
  }));
  // Initially blocked intent is armed, but no daemon or RPC may start.
  ctx.publish();
  await ctx.share.syncNetworkIntent();
  await delay(20);
  assert.equal(ctx.calls.readerEnsure, 0);
  assert.equal(ctx.calls.publisherRestart, 0);
  ctx.events.length = 0;

  let writes = 0;
  const store = {
    getSettings: () => ctx.state.settings,
    setSettings(patch) {
      writes++;
      if (writes === 2) throw new Error('durable restore failed');
      ctx.state.settings = { ...ctx.state.settings, ...patch };
      return ctx.state.settings;
    },
  };
  const applier = transitionApplier(ctx, async count => {
    if (count === 1) throw new Error('ordinary apply failure');
  });
  const run = installHandler(ctx, store, applier.apply);
  const error = await run({
    torrentNetworkMigrationRequired: false,
    torrentNetworkBlockReason: '',
  }).then(() => null, value => value);

  assert.ok(error, 'the failed apply must reject');
  const messages = errorMessages(error);
  assert.ok(messages.some(message => /ordinary apply failure/.test(message)), messages);
  assert.ok(messages.some(message => /durable restore failed/.test(message)), messages);
  assert.equal(ctx.runtime.networkRestartPending, true, 'incomplete rollback must force restart-pending closed');
  assert.equal(applier.count, 1, 'stale rollback live application must be skipped');
  assert.equal(ctx.calls.readerEnsure, 0, 'failed restore must not start a reader');
  assert.equal(ctx.calls.publisherRestart, 0, 'failed restore must not restart a publisher');
  assert.equal(ctx.publish().blocked, true, 'the current published observation must remain blocked');
  assert.ok(ctx.events.every(event => event.blocked === true),
    'an already-blocked observation may be deduplicated, but no unblocked epoch may be published');
  assert.equal(ctx.share.status().listening, false);
  assert.equal(ctx.share.status().announcing, false);

  // Even a later explicit reconciliation cannot revive a closed incomplete rollback.
  ctx.runtime.networkRestartPending = false;
  ctx.publish();
  await ctx.share.syncNetworkIntent();
  await delay(30);
  assert.equal(ctx.calls.readerEnsure, 0);
  assert.equal(ctx.calls.publisherRestart, 0);
});

test('failed Model Share disable restore does not revive durable false intent or apply stale prev', async t => {
  const ctx = context(t, settings());
  await startAllowed(ctx);
  let writes = 0;
  const store = {
    getSettings: () => ctx.state.settings,
    setSettings(patch) {
      writes++;
      if (writes === 2) throw new Error('durable restore failed');
      ctx.state.settings = { ...ctx.state.settings, ...patch };
      return ctx.state.settings;
    },
  };
  let beforeFailedRestore;
  const applier = transitionApplier(ctx, async count => {
    if (count === 1) {
      // The forward disable itself performs teardown/restart before the apply
      // error. Only activity after that point may be attributed to rollback.
      beforeFailedRestore = {
        readerEnsure: ctx.calls.readerEnsure,
        publisherRestart: ctx.calls.publisherRestart,
        publications: ctx.calls.requests.filter(route => route === 'publisher:pubsub/pub').length,
      };
      throw new Error('ordinary apply failure');
    }
  });
  const run = installHandler(ctx, store, applier.apply);
  const error = await run({ modelShareListen: false, modelShareAnnounce: false })
    .then(() => null, value => value);

  assert.ok(error, 'the failed apply must reject');
  const messages = errorMessages(error);
  assert.ok(messages.some(message => /ordinary apply failure/.test(message)), messages);
  assert.ok(messages.some(message => /durable restore failed/.test(message)), messages);
  assert.equal(ctx.state.settings.modelShareListen, false, 'failed restore leaves the forward durable value');
  assert.equal(ctx.state.settings.modelShareAnnounce, false);
  assert.equal(ctx.runtime.networkRestartPending, true);
  assert.equal(applier.count, 1, 'the stale true snapshot must not be applied again');
  assert.ok(beforeFailedRestore, 'the forward apply must reach the failure boundary');
  assert.equal(ctx.calls.readerEnsure, beforeFailedRestore.readerEnsure,
    'failed restore must not revive the reader beyond the forward disable');
  assert.equal(ctx.calls.publisherRestart, beforeFailedRestore.publisherRestart,
    'failed restore must not restart the publisher beyond the forward disable');
  assert.equal(ctx.calls.requests.filter(route => route === 'publisher:pubsub/pub').length,
    beforeFailedRestore.publications, 'failed restore must not publish a recovery announcement');
  assert.equal(ctx.share.status().listening, false);
  assert.equal(ctx.share.status().announcing, false);
  assert.equal(ctx.share.stopped, true, 'incomplete rollback closes the recovery owner');
});

test('changedDuringApply preserves the concurrent value and skips stale downloadDir and live apply', async t => {
  const ctx = context(t, settings());
  await startAllowed(ctx);
  const store = {
    getSettings: () => ctx.state.settings,
    setSettings(patch) {
      ctx.state.settings = { ...ctx.state.settings, ...patch };
      return ctx.state.settings;
    },
  };
  const applier = transitionApplier(ctx, async count => {
    if (count === 1) {
      // A different writer wins the same key while the first apply is pending.
      ctx.state.settings = { ...ctx.state.settings, downloadDir: '/concurrent' };
      throw new Error('ordinary apply failure');
    }
  });
  const run = installHandler(ctx, store, applier.apply);
  const error = await run({ downloadDir: '/forward' }).then(() => null, value => value);

  assert.ok(error, 'the failed apply must reject');
  const messages = errorMessages(error);
  assert.ok(messages.some(message => /ordinary apply failure/.test(message)), messages);
  assert.ok(messages.some(message => /Settings changed during rollback: downloadDir/.test(message)), messages);
  assert.equal(ctx.state.settings.downloadDir, '/concurrent', 'the concurrent durable value must win');
  assert.equal(ctx.runtime.networkRestartPending, true);
  assert.equal(applier.count, 1, 'a full stale prev snapshot must not be applied');
  assert.deepEqual(ctx.paths, ['/forward'], 'rollback must not restore the stale downloadDir');
  assert.equal(ctx.calls.readerEnsure, 1);
  assert.equal(ctx.calls.publisherRestart, 1);
  assert.equal(ctx.share.stopped, true);
});

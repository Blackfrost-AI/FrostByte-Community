import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { ModelShare } from '../src/main/aeon-modelshare.js';
import { RENDEZVOUS_CID } from '../src/main/aeon-index.js';
import {
  applySettingsNetworkTransition,
  reconcileModelShareNetworkIntent,
} from '../src/main/settings-network.js';
import {
  NETWORK_MIGRATION_BLOCKED,
  publishNetworkWorkTransition,
  setNetworkActivityPolicy,
} from '../src/main/torrent-policy.js';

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
const publicTrackers = ['https://public.example/announce'];
const settings = overrides => ({
  torrentProxy: '', publicTrackers: false, publicTrackersConsent: false, extraTrackers: '',
  modelShareListen: false, modelShareAnnounce: false, upnpEnabled: false,
  maxConns: 55, maxActiveDownloads: 1, dhtEnabled: true,
  ...overrides,
});

test.afterEach(() => setNetworkActivityPolicy());

test('blocked startup arms durable intent without RPC; clear starts one generation and explicit disable wins', async t => {
  let activity = { migration: true, restart: false };
  setNetworkActivityPolicy(() => activity);
  const saved = { listen: true, announce: true };
  const calls = { readerEnsure: 0, readerStop: 0, publisherRestart: 0, requests: [], json: [] };
  const reader = {
    child: null, url: null, starting: null, gossip: false, started: { gossip: false },
    async ensure() {
      calls.readerEnsure++;
      this.child = { generation: calls.readerEnsure };
      this.url = 'http://127.0.0.1:5001';
      this.started = { gossip: this.gossip };
    },
    async stop() { calls.readerStop++; this.child = null; this.url = null; },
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
    durableIntent: () => saved,
  });
  share.discover = async () => {};
  t.after(() => share.close());

  await reconcileModelShareNetworkIntent({ modelShare: share, publishTransition: publishNetworkWorkTransition });
  assert.equal(share.listenIntent, true);
  assert.equal(share.announceIntent, true);
  assert.equal(share.status().listening, false);
  assert.equal(share.status().announcing, false);
  assert.equal(calls.readerEnsure, 0);
  assert.equal(calls.publisherRestart, 0);
  assert.deepEqual(calls.requests, []);
  assert.deepEqual(calls.json, []);
  assert.equal(transfers.keepPins.size, 0, 'blocked arming must not perform pin work');

  activity = { migration: false, restart: false };
  await reconcileModelShareNetworkIntent({ modelShare: share, publishTransition: publishNetworkWorkTransition });
  await waitFor(() => calls.readerEnsure === 1 && calls.publisherRestart === 1
    && calls.requests.includes('reader:pubsub/sub') && calls.requests.includes('publisher:pubsub/pub'),
  'one allowed listener and publisher generation');
  await delay(40);
  assert.equal(calls.readerEnsure, 1, 'duplicate reconciliation must not start a second reader');
  assert.equal(calls.publisherRestart, 1, 'duplicate reconciliation must not restart the publisher twice');
  assert.equal(calls.requests.filter(route => route === 'publisher:pubsub/pub').length, 1);
  assert.equal(share.status().listening, true);
  assert.equal(share.status().announcing, true);

  saved.listen = false;
  saved.announce = false;
  await reconcileModelShareNetworkIntent({ modelShare: share, publishTransition: publishNetworkWorkTransition });
  assert.equal(share.listenIntent, false);
  assert.equal(share.announceIntent, false);
  assert.equal(share.status().listening, false);
  assert.equal(share.status().announcing, false);
  const stopped = {
    readerEnsure: calls.readerEnsure,
    publisherRestart: calls.publisherRestart,
    publications: calls.requests.filter(route => route === 'publisher:pubsub/pub').length,
  };
  await share.syncNetworkIntent();
  await delay(40);
  assert.equal(calls.readerEnsure, stopped.readerEnsure, 'durable false must not revive the reader');
  assert.equal(calls.publisherRestart, stopped.publisherRestart, 'durable false must not recover the publisher');
  assert.equal(calls.requests.filter(route => route === 'publisher:pubsub/pub').length, stopped.publications);
});

test('settings reconciliation contains background failure without rolling back saved intent', async () => {
  const calls = { sync: 0, publish: 0, listen: 0, announce: 0, notes: [] };
  const modelShare = {
    syncNetworkIntent: () => { calls.sync++; return Promise.reject(new Error('recovery failed')); },
    setListening: async () => { calls.listen++; },
    setAnnouncing: async () => { calls.announce++; },
  };
  const result = await applySettingsNetworkTransition({
    prev: settings(), next: settings({ modelShareListen: true }), engine: null, restartPending: true,
    parseExtraTrackers, publicTrackers, getAnnounce: () => [],
    rebuildTrackers: async () => { throw new Error('unexpected tracker work'); },
    modelShare,
    publishTransition: () => { calls.publish++; },
    upnp: { disable: async () => { throw new Error('unexpected UPnP work'); } },
    mapUpnp: async () => { throw new Error('unexpected UPnP work'); },
    applyRates: () => { throw new Error('unexpected rates work'); },
    enforceQueue: async () => { throw new Error('unexpected queue work'); },
    pumpHf: () => { throw new Error('unexpected HF work'); },
    note: message => calls.notes.push(message),
  });
  await delay(0);
  assert.equal(result.gateActive, true);
  assert.equal(calls.listen, 0);
  assert.equal(calls.announce, 0);
  assert.ok(calls.sync >= 1, 'entry/exit reconciliation must be attempted');
  assert.ok(calls.publish >= 1, 'gate transitions must be published');
  assert.ok(calls.notes.some(message => message.includes('recovery failed')),
    'ordinary background failure is reported without re-entering the settings transaction');
});

test('coded recovery refusal is deferred silently and ordinary apply errors are not masked', async () => {
  const notes = [];
  const coded = Object.assign(new Error('gate reopened'), { code: NETWORK_MIGRATION_BLOCKED });
  const modelShare = {
    syncNetworkIntent: () => Promise.reject(coded),
    setListening: async () => {}, setAnnouncing: async () => {},
  };
  const result = await applySettingsNetworkTransition({
    prev: settings(), next: settings({ modelShareAnnounce: true }), engine: null, restartPending: true,
    parseExtraTrackers, publicTrackers, getAnnounce: () => [], rebuildTrackers: async () => {},
    modelShare, publishTransition: () => {},
    upnp: { disable: async () => {} }, mapUpnp: async () => {}, applyRates: () => {},
    enforceQueue: async () => {}, pumpHf: () => {}, note: message => notes.push(message),
  });
  await delay(0);
  assert.equal(result.gateActive, true);
  assert.deepEqual(notes, [], 'coded gate reopen is expected pending state, not a settings failure');

  const ordinaryModelShare = {
    syncNetworkIntent: () => Promise.reject(new Error('background recovery failed')),
    setListening: async () => {}, setAnnouncing: async () => {},
  };
  await assert.rejects(applySettingsNetworkTransition({
    prev: settings({ extraTrackers: 'https://one.example/announce' }),
    next: settings({ extraTrackers: 'https://two.example/announce' }),
    engine: { networkStatus: { mode: 'direct' }, setMaxConns() {} }, restartPending: false,
    parseExtraTrackers, publicTrackers, getAnnounce: () => [],
    rebuildTrackers: async () => {
      setNetworkActivityPolicy(() => ({ migration: true, restart: false }));
      throw new Error('ordinary tracker failure');
    },
    modelShare: ordinaryModelShare, publishTransition: () => {},
    upnp: { disable: async () => {} }, mapUpnp: async () => {}, applyRates: () => {},
    enforceQueue: async () => {}, pumpHf: () => {}, note: () => {},
  }), /ordinary tracker failure/, 'background recovery failure must not mask the original apply error');
});

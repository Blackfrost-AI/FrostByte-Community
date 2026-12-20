import test from 'node:test';
import assert from 'node:assert/strict';
import { applySettingsNetworkTransition } from '../src/main/settings-network.js';
import { ModelShare } from '../src/main/aeon-modelshare.js';
import { IpfsTransfers } from '../src/main/ipfs.js';
import { setNetworkActivityPolicy } from '../src/main/torrent-policy.js';

test.afterEach(() => setNetworkActivityPolicy());

const parseExtraTrackers = value => String(value || '').split(',').filter(Boolean);
const publicTrackers = ['https://public.example/announce'];

function settings(overrides = {}) {
  return {
    torrentProxy: '', publicTrackers: true, publicTrackersConsent: true,
    extraTrackers: 'https://one.example/announce,https://two.example/announce',
    modelShareListen: false, modelShareAnnounce: false, upnpEnabled: false,
    maxConns: 55, maxActiveDownloads: 1, dhtEnabled: true,
    ...overrides,
  };
}

function fixture(prev, next, { engineMode = 'direct', restartPending = false, announce = [] } = {}) {
  const calls = [];
  const engine = engineMode === null ? null : {
    networkStatus: engineMode === 'socks5'
      ? { mode: 'socks5', proxyHost: '127.0.0.1', proxyPort: 9050 }
      : { mode: 'direct' },
    setMaxConns(value) { calls.push(['maxConns', value]); },
  };
  const dependencies = {
    prev, next, engine, restartPending, parseExtraTrackers, publicTrackers,
    getAnnounce: () => announce,
    rebuildTrackers: async (...args) => { calls.push(['rebuild', ...args]); },
    modelShare: {
      setListening: async value => { calls.push(['listen', value]); },
      setAnnouncing: async value => { calls.push(['announce', value]); },
    },
    upnp: { disable: async () => { calls.push(['upnpDisable']); } },
    mapUpnp: async () => { calls.push(['upnpEnable']); },
    applyRates: () => { calls.push(['rates']); },
    enforceQueue: async () => { calls.push(['queue']); },
    pumpHf: () => { calls.push(['hfPump']); },
    note: (message, level) => { calls.push(['note', message, level]); },
  };
  return { calls, dependencies, engine };
}

test('gated subset withdrawal tears down trackers and local Model Share intent without UPnP or queue work', async () => {
  const prev = settings({ modelShareListen: true, modelShareAnnounce: true, upnpEnabled: true });
  const next = settings({
    extraTrackers: 'https://one.example/announce', modelShareListen: false,
    modelShareAnnounce: false, upnpEnabled: false, maxActiveDownloads: 2,
  });
  const { calls, dependencies, engine } = fixture(prev, next, { restartPending: true });
  const result = await applySettingsNetworkTransition(dependencies);
  assert.equal(result.gateActive, true);
  assert.equal(result.trackerTeardownOnly, true);
  assert.deepEqual(calls.filter(([name]) => name === 'rebuild'), [[
    'rebuild', engine, ['https://one.example/announce', 'https://public.example/announce'],
    { teardownOnly: true },
  ]]);
  assert.deepEqual(calls.filter(([name]) => name === 'listen' || name === 'announce'), [
    ['listen', false], ['announce', false],
  ]);
  assert.equal(calls.some(([name]) => ['upnpDisable', 'upnpEnable', 'queue', 'hfPump', 'rates', 'maxConns'].includes(name)), false);
});

test('gated opt-in performs no network or queue side effects', async () => {
  const prev = settings({ publicTrackers: false, publicTrackersConsent: false, extraTrackers: '' });
  const next = settings({ extraTrackers: 'https://one.example/announce', modelShareListen: true, upnpEnabled: true });
  const { calls, dependencies } = fixture(prev, next, { restartPending: true });
  const result = await applySettingsNetworkTransition(dependencies);
  assert.equal(result.gateActive, true);
  assert.equal(result.trackerTeardownOnly, false);
  assert.deepEqual(calls, []);
});

test('gated UPnP-only withdrawal defers router unmap while retaining the saved intent', async () => {
  const prev = settings({ upnpEnabled: true });
  const next = settings({ upnpEnabled: false });
  const { calls, dependencies } = fixture(prev, next, { restartPending: true });
  const result = await applySettingsNetworkTransition(dependencies);
  assert.equal(result.disableUpnp, true);
  assert.deepEqual(calls, []);
});

test('ordinary no-engine settings retain the previous Model Share behavior without engine work', async () => {
  const prev = settings({ modelShareListen: false });
  const next = settings({ modelShareListen: true, theme: 'abyss' });
  const { calls, dependencies } = fixture(prev, next, { engineMode: null });
  const result = await applySettingsNetworkTransition(dependencies);
  assert.equal(result.gateActive, false);
  assert.deepEqual(calls, [['listen', true]]);
});

test('rollback to the active engine policy rebuilds the restored announce list normally', async () => {
  const restored = settings({ extraTrackers: 'https://one.example/announce' });
  const attempted = settings({
    torrentProxy: 'socks5://127.0.0.1:9050', extraTrackers: '',
  });
  const announce = ['https://one.example/announce', 'https://public.example/announce'];
  const { calls, dependencies, engine } = fixture(attempted, restored, { announce });
  const result = await applySettingsNetworkTransition(dependencies);
  assert.equal(result.gateActive, false);
  assert.deepEqual(calls.filter(([name]) => name === 'rebuild'), [['rebuild', engine, announce]]);
});

test('production settings disable composes real Model Share and IPFS teardown without pin RPC or restart', async () => {
  setNetworkActivityPolicy(() => ({ migration: true, restart: false }));
  const calls = [];
  const publisher = {
    child: {}, url: 'http://127.0.0.1:5001', publishing: true, gossip: true,
    async stop() {
      calls.push('stop');
      // KuboRuntime.stop() clears url before awaiting child exit.
      this.url = null; this.child = null; this.publishing = false;
    },
    async ensure() { calls.push('ensure'); this.child = {}; this.url = 'http://127.0.0.1:5001'; },
    async json(command) { calls.push(command); return {}; },
  };
  const transfers = {
    publisher, reader: {}, running: new Map(), keepPins: new Set(['rendezvous']),
    shared: () => [], stats: { uploadSpeed: 1, peers: 1 }, stopping: false,
    shareTail: Promise.resolve(), snapshot: () => ({}), emit: () => {},
    restartPublisher: IpfsTransfers.prototype.restartPublisher,
  };
  const modelShare = new ModelShare({ transfers });
  modelShare.announcing = true;
  const prev = settings({ modelShareAnnounce: true });
  const next = settings({ modelShareAnnounce: false });
  const engine = { networkStatus: { mode: 'direct' } };
  const result = await applySettingsNetworkTransition({
    prev, next, engine, restartPending: true,
    parseExtraTrackers, publicTrackers, getAnnounce: () => [],
    rebuildTrackers: async () => { calls.push('rebuild'); },
    modelShare,
    upnp: { disable: async () => { calls.push('upnp'); } },
    mapUpnp: async () => { calls.push('mapUpnp'); },
    applyRates: () => { calls.push('rates'); },
    enforceQueue: async () => { calls.push('queue'); },
    pumpHf: () => { calls.push('hfPump'); },
  });
  assert.equal(result.disableAnnouncing, true);
  assert.equal(modelShare.announcing, false);
  assert.equal(publisher.gossip, false);
  assert.equal(publisher.url, null);
  assert.deepEqual(calls, ['stop'], 'no pin/rm, ensure, publisher restart, UPnP, or queue work may follow');
});

test('unblocked live apply retains tracker, Model Share, engine, queue, and UPnP behavior', async () => {
  const prev = settings({ modelShareListen: false, modelShareAnnounce: false, upnpEnabled: false });
  const next = settings({
    extraTrackers: 'https://one.example/announce', modelShareListen: true,
    modelShareAnnounce: true, upnpEnabled: true, maxConns: 42, maxActiveDownloads: 2,
    dhtEnabled: false,
  });
  const announce = ['https://one.example/announce', 'https://public.example/announce'];
  const { calls, dependencies } = fixture(prev, next, { announce });
  const result = await applySettingsNetworkTransition(dependencies);
  assert.equal(result.gateActive, false);
  assert.deepEqual(calls.map(([name]) => name), [
    'rebuild', 'listen', 'announce', 'maxConns', 'rates', 'queue', 'hfPump',
    'upnpEnable', 'note',
  ]);
});

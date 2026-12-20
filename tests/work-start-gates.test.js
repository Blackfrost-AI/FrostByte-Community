import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { hfWhoami } from '../src/main/hf.js';
import * as policy from '../src/main/torrent-policy.js';
import { QueueManager, UpnpManager } from '../src/main/managers.js';
import { applySettingsNetworkTransition } from '../src/main/settings-network.js';
import { applyDurableTransferIntent, TransferMutationCoordinator } from '../src/main/transfer-intent.js';
import {
  NETWORK_MIGRATION_BLOCKED, NETWORK_RESTART_REQUIRED, networkError, networkWorkBlocked,
  setNetworkActivityPolicy,
} from '../src/main/torrent-policy.js';

const source = fs.readFileSync(new URL('../src/main/index.js', import.meta.url), 'utf8');
const deferred = () => {
  let resolve;
  const promise = new Promise(yes => { resolve = yes; });
  return { promise, resolve };
};
const until = async check => {
  for (let i = 0; i < 100 && !check(); i++) await new Promise(resolve => setImmediate(resolve));
  assert.ok(check(), 'condition was not reached');
};
const allowNetwork = () => setNetworkActivityPolicy(() => ({ migration: false, restart: false }));
const blockNetwork = () => setNetworkActivityPolicy(() => ({ migration: true, restart: false }));
const assertGate = promise => assert.rejects(promise, error => {
  assert.equal(error.code, NETWORK_MIGRATION_BLOCKED);
  return true;
});
test.afterEach(() => setNetworkActivityPolicy());

function handler(channel, nextChannel, names, values) {
  const prefix = `handle('${channel}',`;
  const start = source.indexOf(prefix);
  const end = source.indexOf(`handle('${nextChannel}'`, start + prefix.length);
  assert.ok(start >= 0 && end > start, `missing ${channel} handler`);
  const body = source.slice(start + prefix.length, end).trim();
  assert.ok(body.endsWith(');'), `cannot extract ${channel}`);
  const expression = body.slice(0, -2);
  return new Function(...names, `return (${expression});`)(...values);
}

function maybeMapUpnp(names, values) {
  const start = source.indexOf('function maybeMapUpnp() {');
  const end = source.indexOf('function extraTrackers()', start);
  assert.ok(start >= 0 && end > start);
  const declaration = source.slice(start, end);
  return new Function(...names, `${declaration}; return maybeMapUpnp();`)(...values);
}

test('a gate activated during torrent preview authorization produces zero inspect, announce, or peer work', async () => {
  allowNetwork();
  const authorization = deferred();
  let inspects = 0, announces = 0, peers = 0;
  const run = handler('torrent:inspect', 'torrent:cancel-inspect', [
    'previews', 'authorizedTorrentSource', 'assertNetworkWorkAllowed', 'store',
    'inspectTorrent', 'extraTrackers', 'allowTestPeerAddresses', 'activeProxy', 'engine',
  ], [
    new Map(), () => authorization.promise, policy.assertNetworkWorkAllowed,
    { getSettings: () => ({ dhtEnabled: false }) },
    async () => { inspects++; peers++; return { preview: true }; },
    () => { announces++; return []; }, false, () => '', {},
  ]);
  const pending = run('magnet:?xt=urn:btih:' + 'a'.repeat(40), 'preview');
  blockNetwork();
  authorization.resolve({ source: 'magnet:?xt=urn:btih:' + 'a'.repeat(40), infoHash: 'a'.repeat(40) });
  const result = await pending;
  assert.match(result.error, /native review/);
  assert.equal(inspects, 0);
  assert.equal(announces, 0);
  assert.equal(peers, 0);

  allowNetwork();
  const control = await run('magnet:?xt=urn:btih:' + 'a'.repeat(40), 'preview');
  assert.deepEqual(control, { preview: { preview: true } });
  assert.equal(inspects, 1);
  assert.equal(announces, 1);
  assert.equal(peers, 1);
});

test('local torrent add rechecks after the transfer coordinator and preserves saved intent', async () => {
  allowNetwork();
  const coordinator = new TransferMutationCoordinator();
  const hold = deferred();
  void coordinator.run(() => hold.promise);
  const saved = [{ infohash: 'a'.repeat(40), paused: true }];
  const before = structuredClone(saved);
  let adds = 0, clientAdds = 0, commits = 0, resumes = 0, peers = 0;
  const engine = {
    async add() { adds++; }, client: { add() { clientAdds++; } },
    async resume() { resumes++; }, addPeer() { peers++; },
  };
  const run = handler('torrent:add', 'torrent:pause', [
    'normalizeTorrentSelection', 'authorizedTorrentSource', 'extractInfoHash', 'store', 'path',
    'withTransferMutation', 'assertNetworkWorkAllowed', 'extraTrackers', 'engine', 'commitTransferIntent',
    'transferSessionRecords', 'completionMoveRecords', 'enforceQueue', 'currentState',
  ], [
    () => undefined, async () => ({ source: 'magnet:?xt=urn:btih:' + 'a'.repeat(40), infoHash: 'a'.repeat(40) }),
    () => 'a'.repeat(40), { getSettings: () => ({ downloadDir: '/downloads' }), state: { transfers: saved } }, path,
    operation => coordinator.run(operation), policy.assertNetworkWorkAllowed, () => [], engine,
    () => { commits++; }, () => saved, () => [], () => Promise.resolve(), () => ({ ok: true }),
  ]);
  const pending = run('magnet:?xt=urn:btih:' + 'a'.repeat(40), {});
  blockNetwork();
  hold.resolve();
  await assertGate(pending);
  assert.equal(adds, 0);
  assert.equal(clientAdds, 0);
  assert.equal(commits, 0);
  assert.equal(resumes, 0);
  assert.equal(peers, 0);
  assert.deepEqual(saved, before);

  allowNetwork();
  let unblockedAdds = 0;
  const unblocked = handler('torrent:add', 'torrent:pause', [
    'normalizeTorrentSelection', 'authorizedTorrentSource', 'extractInfoHash', 'store', 'path',
    'withTransferMutation', 'assertNetworkWorkAllowed', 'extraTrackers', 'engine', 'commitTransferIntent',
    'transferSessionRecords', 'completionMoveRecords', 'enforceQueue', 'currentState',
  ], [
    () => undefined, async () => ({ source: 'magnet:?xt=urn:btih:' + 'a'.repeat(40), infoHash: 'a'.repeat(40) }),
    () => 'a'.repeat(40), { getSettings: () => ({ downloadDir: '/downloads' }) }, path,
    operation => operation(), policy.assertNetworkWorkAllowed, () => [],
    { async add() { unblockedAdds++; return { infoHash: 'a'.repeat(40) }; } },
    () => {}, () => [], () => [], () => Promise.resolve(), () => ({ ok: true }),
  ]);
  const result = await unblocked('magnet:?xt=urn:btih:' + 'a'.repeat(40), {});
  assert.equal(unblockedAdds, 1);
  assert.equal(result.torrent.infoHash, 'a'.repeat(40));
});

test('HF token validation rechecks after review with zero fetch and unchanged credentials; unblocked control saves', async t => {
  allowNetwork();
  const review = deferred();
  let reviews = 0, fetches = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fetches++;
    return new Response(JSON.stringify({ name: 'alice', auth: { accessToken: { role: 'write' } } }), { status: 200 });
  });
  const state = {};
  const store = { state, setHfCredentialState(patch) { Object.assign(state, patch); } };
  const names = [
    'store', 'hfCredentialStateSnapshot', 'showReview', 'hfTokenValidationReview',
    'HF_WHOAMI_ENDPOINT', 'describeHfToken', 'assertNetworkWorkAllowed', 'hfWhoami',
    'hfCredentialChangeReview', 'safeStorage', 'credentialRecovery',
  ];
  const values = [
    store, value => JSON.stringify(value), () => { reviews++; return review.promise; }, value => value,
    'https://huggingface.co/api/whoami-v2', () => ({ byteLength: 5, fingerprint: 'fixture' }),
    policy.assertNetworkWorkAllowed, hfWhoami, value => value,
    { isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'os-keychain', encryptString: () => Buffer.from('encrypted') },
    'credential recovery',
  ];
  const run = handler('hf:token:set', 'hf:download', names, values);
  const pending = run('token');
  await until(() => reviews === 1);
  blockNetwork();
  review.resolve({ response: 1 });
  await assertGate(pending);
  assert.equal(fetches, 0);
  assert.equal(reviews, 1);
  assert.deepEqual(state, {});

  allowNetwork();
  reviews = 0;
  const unblockedReview = deferred();
  unblockedReview.resolve({ response: 1 });
  values[2] = () => { reviews++; return unblockedReview.promise; };
  const unblocked = handler('hf:token:set', 'hf:download', names, values);
  const result = await unblocked('token');
  assert.equal(result.user, 'alice');
  assert.equal(result.cancelled, false);
  assert.equal(fetches, 1);
  assert.equal(state.hfUser, 'alice');
  assert.equal(reviews, 2);
});

test('the common HF request wrapper fails closed before fetch, including policy evaluation failure', async t => {
  let fetches = 0;
  t.mock.method(globalThis, 'fetch', async () => { fetches++; return new Response('{}', { status: 200 }); });
  blockNetwork();
  await assertGate(hfWhoami('token'));
  assert.equal(fetches, 0);
  setNetworkActivityPolicy(() => { throw new Error('policy unavailable'); });
  await assertGate(hfWhoami('token'));
  assert.equal(fetches, 0);
  allowNetwork();
  const who = await hfWhoami('token');
  assert.equal(who.valid, true);
  assert.equal(fetches, 1);
});

for (const action of ['install', 'connect']) {
  test(`Spark setup ${action} rechecks after deferred review and retains local cancellation`, async () => {
    allowNetwork();
    const review = deferred();
    let starts = 0, ssh = 0, cancels = 0;
    const session = { id: 'session', stage: 'ready' };
    const before = structuredClone(session);
    const next = action === 'install' ? 'spark:setup-connect' : 'spark:setup-cancel';
    const run = handler(`spark:setup-${action}`, next, [
      'confirmCompanionChange', 'assertNetworkWorkAllowed', 'sparkSetup', 'rememberSparkSetup',
    ], [
      () => review.promise, policy.assertNetworkWorkAllowed,
      { async [action](value) { starts++; ssh++; return { ...value, status: {} }; } }, value => value,
    ]);
    const pending = run({ sessionId: 'session' });
    blockNetwork();
    review.resolve(true);
    await assertGate(pending);
    assert.equal(starts, 0);
    assert.equal(ssh, 0);
    assert.deepEqual(session, before);
    const cancel = handler('spark:setup-cancel', 'spark:folders', ['sparkSetup'], [
      { async cancel(id) { cancels++; return { cancelled: id }; } },
    ]);
    assert.deepEqual(await cancel('session'), { cancelled: 'session' });
    assert.equal(cancels, 1);

    allowNetwork();
    const approved = deferred();
    approved.resolve(true);
    const unblocked = handler(`spark:setup-${action}`, next, [
      'confirmCompanionChange', 'assertNetworkWorkAllowed', 'sparkSetup', 'rememberSparkSetup',
    ], [
      () => approved.promise, policy.assertNetworkWorkAllowed,
      { async [action](value) { starts++; return { ...value, status: {} }; } }, value => value,
    ]);
    await unblocked({ sessionId: 'session' });
    assert.equal(starts, 1);
  });
}

test('settings defer remaining effects after a deferred tracker await without rolling back saved intent', async () => {
  allowNetwork();
  const hold = deferred(), started = deferred();
  const calls = [];
  const prev = settings({ extraTrackers: 'https://one.example/announce' });
  const next = settings({
    extraTrackers: 'https://two.example/announce', modelShareListen: true,
    modelShareAnnounce: true, upnpEnabled: true, maxActiveDownloads: 2,
  });
  const saved = structuredClone(next);
  const result = await (async () => {
    const pending = applySettingsNetworkTransition({
      prev, next, engine: { networkStatus: { mode: 'direct' }, setMaxConns() { calls.push('maxConns'); } },
      parseExtraTrackers: value => String(value).split(',').filter(Boolean), publicTrackers: [], getAnnounce: () => [],
      rebuildTrackers: async () => { calls.push('rebuild'); started.resolve(); await hold.promise; },
      modelShare: { async setListening(value) { calls.push(['listen', value]); }, async setAnnouncing(value) { calls.push(['announce', value]); } },
      upnp: { async disable() { calls.push('unmap'); } }, async mapUpnp() { calls.push('map'); },
      applyRates() { calls.push('rates'); }, async enforceQueue() { calls.push('queue'); }, pumpHf() { calls.push('pump'); },
    });
    await started.promise;
    blockNetwork();
    hold.resolve();
    return pending;
  })();
  assert.equal(result.gateActive, false);
  assert.deepEqual(calls, ['rebuild']);
  assert.deepEqual(next, saved);
});

test('settings contain a coded transport gate race without throwing into durable rollback', async () => {
  allowNetwork();
  const prev = settings({ modelShareListen: false });
  const next = settings({ modelShareListen: true, upnpEnabled: true, maxActiveDownloads: 2 });
  const calls = [];
  const result = await applySettingsNetworkTransition({
    prev, next, engine: { networkStatus: { mode: 'direct' }, setMaxConns() { calls.push('maxConns'); } },
    parseExtraTrackers: () => [], publicTrackers: [], getAnnounce: () => [],
    modelShare: { async setListening() { blockNetwork(); throw networkError(NETWORK_MIGRATION_BLOCKED, 'deferred'); }, async setAnnouncing() {} },
    upnp: { async disable() { calls.push('unmap'); } }, async mapUpnp() { calls.push('map'); },
    applyRates() { calls.push('rates'); }, async enforceQueue() { calls.push('queue'); }, pumpHf() { calls.push('pump'); },
  });
  assert.equal(result.gateActive, false);
  assert.deepEqual(calls, []);
  assert.equal(next.modelShareListen, true);
  assert.equal(next.upnpEnabled, true);
});

test('queue rechecks before every resume after an await and retains queued intent', async () => {
  allowNetwork();
  const hold = deferred();
  const resumes = [];
  const engine = {
    autoQueued: ['a', 'b'],
    list: () => [],
    async resume(hash) { resumes.push(hash); if (resumes.length === 1) await hold.promise; },
    addPeer() { throw new Error('no peer activity expected'); },
  };
  const queue = new QueueManager(engine, () => ({ maxActiveDownloads: 0 }));
  const pending = queue.enforce();
  await until(() => resumes.length === 1);
  blockNetwork();
  hold.resolve();
  await assertGate(pending);
  assert.deepEqual(resumes, ['a']);
  assert.deepEqual(engine.autoQueued, ['a', 'b']);

  allowNetwork();
  const unblockedResumes = [];
  const unblocked = new QueueManager({
    autoQueued: ['a', 'b'], list: () => [], async resume(hash) { unblockedResumes.push(hash); },
  }, () => ({ maxActiveDownloads: 0 }));
  await unblocked.enforce();
  assert.deepEqual(unblockedResumes, ['a', 'b']);
});

test('maybeMapUpnp defers router work while blocked and retains the unblocked mapping behavior', async () => {
  let maps = 0;
  const names = ['store', 'activeProxy', 'engine', 'shuttingDown', 'networkWorkBlocked', 'upnp', 'note'];
  const values = [
    { getSettings: () => ({ upnpEnabled: true }) }, () => '', { port: 6881 }, false,
    networkWorkBlocked, { async enable() { maps++; return true; }, status: () => ({}) }, () => {},
  ];
  blockNetwork();
  assert.equal(await maybeMapUpnp(names, values), false);
  assert.equal(maps, 0);
  allowNetwork();
  assert.equal(await maybeMapUpnp(names, values), true);
  assert.equal(maps, 1);
});

test('already-gated teardown coded refusals also preserve saved settings intent', async () => {
  blockNetwork();
  const prev = settings({ modelShareAnnounce: true });
  const next = settings({ modelShareAnnounce: false });
  const result = await applySettingsNetworkTransition({
    prev, next, engine: { networkStatus: { mode: 'direct' } }, restartPending: true,
    parseExtraTrackers: () => [], publicTrackers: [], getAnnounce: () => [],
    rebuildTrackers: async () => { throw new Error('unexpected tracker work'); },
    modelShare: {
      async setListening() { throw new Error('unexpected listen work'); },
      async setAnnouncing() { throw networkError(NETWORK_RESTART_REQUIRED, 'deferred teardown'); },
    },
  });
  assert.equal(result.gateActive, true);
  assert.equal(result.disableAnnouncing, true);
  assert.equal(next.modelShareAnnounce, false);
});

test('saved UPnP withdrawal is deferred while gated and retried after the gate clears', async () => {
  let disables = 0;
  const names = ['store', 'activeProxy', 'engine', 'shuttingDown', 'networkWorkBlocked', 'upnp', 'note'];
  const values = [
    { getSettings: () => ({ upnpEnabled: false }) }, () => '', { port: 6881 }, false,
    networkWorkBlocked,
    { status: () => ({ mappedPort: 6881, cleanupPendingPort: null }), async disable() { disables++; } },
    () => {},
  ];
  blockNetwork();
  assert.equal(await maybeMapUpnp(names, values), false);
  assert.equal(disables, 0);
  allowNetwork();
  assert.equal(await maybeMapUpnp(names, values), false);
  assert.equal(disables, 1);
});

test('a gate during TCP mapping prevents UDP and cleans only the already-started mapping', async () => {
  const hold = deferred(), calls = [];
  class NatAPI {
    constructor() { calls.push('construct'); }
    async map({ protocol }) { calls.push(`map:${protocol}`); if (protocol === 'TCP') await hold.promise; return true; }
    async unmap({ protocol }) { calls.push(`unmap:${protocol}`); return true; }
    async destroy() { calls.push('destroy'); }
  }
  const manager = new UpnpManager({ NatAPI });
  allowNetwork();
  const pending = manager.enable(6881);
  await until(() => calls.includes('map:TCP'));
  blockNetwork();
  hold.resolve();
  assert.equal(await pending, false);
  assert.deepEqual(calls, ['construct', 'map:TCP', 'unmap:TCP', 'destroy']);
  assert.equal(calls.includes('map:UDP'), false);
});

test('a gate during old client destruction prevents new client construction and TCP mapping', async () => {
  const hold = deferred(), calls = [];
  const oldClient = {
    async unmap({ protocol }) { calls.push(`unmap:${protocol}`); await hold.promise; return true; },
    async destroy() { calls.push('old-destroy'); },
  };
  class NatAPI {
    constructor() { calls.push('new-construct'); }
    async map({ protocol }) { calls.push(`map:${protocol}`); return true; }
  }
  const manager = new UpnpManager({ NatAPI });
  manager.client = oldClient;
  manager.mappedPort = 6881;
  manager.mappedProtocols.add('TCP');
  allowNetwork();
  const pending = manager.enable(6882);
  await until(() => calls.includes('unmap:TCP'));
  blockNetwork();
  hold.resolve();
  assert.equal(await pending, false);
  assert.deepEqual(calls, ['unmap:TCP', 'old-destroy']);
});

test('index queue enforcement rechecks after the coordinator wait without committing deferred work', async () => {
  const start = source.indexOf('async function enforceQueue() {');
  const end = source.indexOf('function maybeMapUpnp()', start);
  assert.ok(start >= 0 && end > start);
  const declaration = source.slice(start, end);
  const hold = deferred(), coordinator = new TransferMutationCoordinator();
  void coordinator.run(() => hold.promise);
  let enforces = 0, commits = 0;
  const names = ['queue', 'shuttingDown', 'networkWorkBlocked', 'withTransferMutation',
    'commitTransferIntent', 'store', 'transferSessionRecords', 'completionMoveRecords'];
  const values = [
    { async enforce() { enforces++; return { active: 1, paused: 0 }; } }, false, networkWorkBlocked,
    operation => coordinator.run(operation), () => { commits++; }, {}, () => [], () => [],
  ];
  const enforceQueue = new Function(...names, `${declaration}; return enforceQueue;`)(...values);
  allowNetwork();
  const pending = enforceQueue();
  blockNetwork();
  hold.resolve();
  assert.deepEqual(await pending, { active: 0, paused: 0 });
  assert.equal(enforces, 0);
  assert.equal(commits, 0);

  allowNetwork();
  values[3] = operation => operation();
  const unblocked = new Function(...names, `${declaration}; return enforceQueue;`)(...values);
  assert.deepEqual(await unblocked(), { active: 1, paused: 0 });
  assert.equal(enforces, 1);
  assert.equal(commits, 1);
});

test('manual resume validates after coordination before durable intent or resume changes', async () => {
  const start = source.indexOf('async function applyTransferChanges(');
  const end = source.indexOf('function recordInventory(', start);
  assert.ok(start >= 0 && end > start);
  const declaration = source.slice(start, end);
  assert.match(source, /applyTransferChanges\(\[\{ infoHash, paused: false \}\], \(\) => engine\.resume\(infoHash\), undefined, assertNetworkWorkAllowed\)/);
  const hold = deferred(), coordinator = new TransferMutationCoordinator();
  void coordinator.run(() => hold.promise);
  const state = { transfers: [{ infohash: 'a'.repeat(40), paused: true }], completionMoves: [] };
  const before = structuredClone(state);
  let resumes = 0, flushes = 0;
  const store = { state, _flush() { flushes++; } };
  const engine = { sessions: () => state.transfers };
  const names = ['withTransferMutation', 'engine', 'store', 'changedTransferRecords',
    'completionMoveRecords', 'applyDurableTransferIntent'];
  const values = [operation => coordinator.run(operation), engine, store,
    changes => changes.map(change => ({ infohash: change.infoHash, paused: change.paused })),
    () => [], applyDurableTransferIntent];
  const applyTransferChanges = new Function(...names, `${declaration}; return applyTransferChanges;`)(...values);
  allowNetwork();
  const pending = applyTransferChanges([{ infoHash: 'a'.repeat(40), paused: false }],
    () => { resumes++; }, undefined, policy.assertNetworkWorkAllowed);
  blockNetwork();
  hold.resolve();
  await assertGate(pending);
  assert.equal(resumes, 0);
  assert.equal(flushes, 0);
  assert.deepEqual(state, before);

  allowNetwork();
  values[0] = operation => operation();
  const unblocked = new Function(...names, `${declaration}; return applyTransferChanges;`)(...values);
  await unblocked([{ infoHash: 'a'.repeat(40), paused: false }],
    () => { resumes++; }, undefined, policy.assertNetworkWorkAllowed);
  assert.equal(resumes, 1);
  assert.equal(flushes, 1);
  assert.equal(state.transfers[0].paused, false);
});

function settings(overrides = {}) {
  return {
    torrentProxy: '', publicTrackers: false, publicTrackersConsent: false, extraTrackers: '',
    modelShareListen: false, modelShareAnnounce: false, upnpEnabled: false,
    maxConns: 55, maxActiveDownloads: 1, dhtEnabled: true, ...overrides,
  };
}

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const home = fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(), '.fb-torrent-policy-')));
const originalHome = process.env.FROSTBYTE_HOME;
process.env.FROSTBYTE_HOME = path.join(home, 'config');

const {
  NETWORK_MIGRATION_BLOCKED,
  NETWORK_RESTART_REQUIRED,
  MIGRATION_SAFE_CHANNELS,
  activeProxy,
  savedProxy,
  restartRequired,
  migrationRequired,
  assertNetworkActionAllowed,
  authorizedAnnounce,
  isNetworkStartChannel,
  planSettingsNetworkTransition,
  rebuildDiscoveryAnnounce,
} = await import('../src/main/torrent-policy.js');

test.after(() => {
  if (originalHome === undefined) delete process.env.FROSTBYTE_HOME;
  else process.env.FROSTBYTE_HOME = originalHome;
  fs.rmSync(home, { recursive: true, force: true });
});

const engineAt = (proxyHost, proxyPort) => ({
  networkStatus: proxyHost
    ? { mode: 'socks5', proxyHost, proxyPort }
    : { mode: 'direct' },
});

test('active and saved proxy normalization drives every restart mismatch direction', () => {
  const active = engineAt('127.0.0.1', 9050);
  assert.equal(activeProxy(active), 'socks5://127.0.0.1:9050');
  assert.equal(activeProxy(engineAt('::1', 1080)), 'socks5://[::1]:1080');
  assert.equal(restartRequired(engineAt('::1', 1080), { torrentProxy: 'socks5h://[::1]:1080' }), false);
  assert.equal(activeProxy(engineAt(null)), '');
  assert.equal(activeProxy({ networkStatus: { mode: 'socks5' } }), '');
  assert.equal(savedProxy({ torrentProxy: 'socks5h://127.0.0.1:9050' }), 'socks5://127.0.0.1:9050');
  assert.equal(savedProxy({ torrentProxy: 'socks5h://[::1]:1080' }), 'socks5://[::1]:1080');
  assert.equal(savedProxy({}), '');

  assert.equal(migrationRequired({ torrentNetworkMigrationRequired: true }), true);
  assert.equal(migrationRequired({ torrentNetworkMigrationRequired: 1 }), false);
  assert.equal(restartRequired(null, {}), false);
  assert.equal(restartRequired(null, { torrentProxy: '127.0.0.1:9050' }), true,
    'a saved proxy must not silently become direct before engine construction');
  assert.equal(restartRequired(engineAt(null), {}), false);
  assert.equal(restartRequired(active, { torrentProxy: 'socks5h://127.0.0.1:9050' }), false);
  assert.equal(restartRequired(active, { torrentProxy: '127.0.0.1:9051' }), true);
  assert.equal(restartRequired(active, { torrentProxy: '127.0.0.2:9050' }), true);
  assert.equal(restartRequired(active, {}), true, 'SOCKS to direct is a policy change');
  assert.equal(restartRequired(engineAt(null), { torrentProxy: '127.0.0.1:9050' }), true,
    'direct to SOCKS is a policy change');
});

test('migration and restart gates share one payload-aware operation decision', () => {
  const cases = [
    { channel: 'future:unknown', args: [], starting: true },
    { channel: 'shell:openExternal', args: ['https://example.com'], starting: true },
    { channel: 'item:mirror', args: [{ id: 'model', enabled: false }], starting: false },
    { channel: 'item:mirror', args: [{ id: 'model', enabled: true }], starting: true },
    { channel: 'item:mirror', args: [{ id: 'ipfs:model', enabled: false }], starting: true },
    { channel: 'chat:cancel', args: ['conversation'], starting: false },
    { channel: 'hub:logout', args: [], starting: false },
    { channel: 'runner:export:lmstudio', args: [{ id: 'model' }], starting: true },
    { channel: 'runtime:models', args: [true], starting: true },
    { channel: 'publishing:submit', args: [{ digest: 'abc' }], starting: true },
    { channel: 'model:passport', args: [{ refresh: true }], starting: true },
    { channel: 'model:passport', args: [{ refresh: false }], starting: false },
    { channel: 'runner:export:ollama', args: [{ execute: true }], starting: true },
    { channel: 'runner:export:ollama', args: [{ execute: false }], starting: false },
    { channel: 'item:remove', args: [{ device: 'spark', deleteFiles: true }], starting: true },
    { channel: 'item:remove', args: [{ device: 'spark', deleteFiles: false }], starting: false },
    { channel: 'item:remove', args: [{ device: 'local', deleteFiles: true }], starting: false },
    { channel: 'item:remove', args: [{ device: 'unknown', deleteFiles: false }], starting: true },
    { channel: 'item:kind', args: [{ device: 'local', id: 'model' }], starting: false },
    { channel: 'item:kind', args: [{ device: 'spark', id: 'model' }], starting: true },
    { channel: 'item:sharing', args: [{ device: 'local', enabled: false }], starting: false },
    { channel: 'item:sharing', args: [{ device: 'local', enabled: true }], starting: true },
    { channel: 'item:sharing', args: [{ device: 'spark', enabled: false }], starting: true },
    { channel: 'item:sharing', args: [{ enabled: false }], starting: true },
    { channel: 'library:scan-sharing', args: [{ device: 'local', enabled: false }], starting: false },
    { channel: 'library:scan-sharing', args: [{ device: 'spark', enabled: false }], starting: true },
    { channel: 'ipfs:control', args: [{ action: 'pause' }], starting: false },
    { channel: 'ipfs:control', args: [{ action: 'kind' }], starting: false },
    { channel: 'ipfs:control', args: [{ action: 'resume' }], starting: true },
    { channel: 'ipfs:control', args: [{ action: 'pause', deviceId: 'device' }], starting: true },
    { channel: 'ipfs:sharing', args: [{ enabled: false }], starting: false },
    { channel: 'ipfs:sharing', args: [{ enabled: true }], starting: true },
    { channel: 'items:batch', args: [{ action: 'hide', items: [] }], starting: false },
    { channel: 'items:batch', args: [{ action: 'stop', items: [{ device: 'local', id: 'model' }] }], starting: false },
    { channel: 'items:batch', args: [{ action: 'stop', items: [{ device: 'spark', id: 'model' }] }], starting: true },
    { channel: 'items:batch', args: [{ action: 'stop', items: [] }], starting: true },
    { channel: 'items:batch', args: [{ action: 'stop', items: [{ device: 'local', id: 'scan:model' }] }], starting: true },
    { channel: 'items:batch', args: [{ action: 'stop', items: [{ device: 'local', id: 'ipfs:model' }] }], starting: true },
  ];
  for (const { channel, args, starting } of cases) {
    assert.equal(isNetworkStartChannel(channel, args), starting, `${channel} ${JSON.stringify(args)}`);
    for (const gate of ['migration', 'restart']) {
      const options = {
        engine: engineAt('127.0.0.1', 9050),
        settings: gate === 'migration'
          ? { torrentProxy: '', torrentNetworkMigrationRequired: true }
          : { torrentProxy: '' },
        channel, args,
      };
      const expected = gate === 'migration' ? NETWORK_MIGRATION_BLOCKED : NETWORK_RESTART_REQUIRED;
      if (starting) {
        assert.throws(() => assertNetworkActionAllowed(options), error => {
          assert.equal(error.code, expected, `${gate} ${channel}`);
          return true;
        });
      } else {
        assert.doesNotThrow(() => assertNetworkActionAllowed(options), `${gate} must allow proven local cleanup: ${channel}`);
      }
    }
  }

  // Both proxy mismatch directions fail closed for an unknown channel.
  for (const [engine, settings] of [
    [engineAt(null), { torrentProxy: '127.0.0.1:9050' }],
    [engineAt('127.0.0.1', 9050), { torrentProxy: '' }],
  ]) {
    assert.throws(() => assertNetworkActionAllowed({ engine, settings, channel: 'future:unknown', args: [] }), error => {
      assert.equal(error.code, NETWORK_RESTART_REQUIRED);
      return true;
    });
  }
});

test('gated settings permit only subset tracker teardown and false-only service withdrawal', () => {
  const parseExtraTrackers = value => String(value || '').split(',').filter(Boolean);
  const publicTrackers = ['https://public.example/announce'];
  const enabled = {
    torrentProxy: '', publicTrackers: true, publicTrackersConsent: true,
    extraTrackers: 'https://one.example/announce,https://two.example/announce',
    modelShareListen: true, modelShareAnnounce: true, upnpEnabled: true,
  };
  const engine = engineAt(null);
  const subset = planSettingsNetworkTransition(enabled, {
    ...enabled, extraTrackers: 'https://one.example/announce', modelShareListen: false,
    modelShareAnnounce: false, upnpEnabled: false,
  }, { engine, restartPending: true, parseExtraTrackers, publicTrackers });
  assert.equal(subset.gateActive, true);
  assert.equal(subset.withdrawalOnly, true);
  assert.equal(subset.trackerTeardownOnly, true);
  assert.deepEqual(subset.after, ['https://one.example/announce', 'https://public.example/announce']);
  assert.equal(subset.disableListening, true);
  assert.equal(subset.disableAnnouncing, true);
  assert.equal(subset.disableUpnp, true);

  const optIn = planSettingsNetworkTransition(
    { ...enabled, extraTrackers: '' },
    enabled,
    { engine, restartPending: true, parseExtraTrackers, publicTrackers },
  );
  assert.equal(optIn.gateActive, true);
  assert.equal(optIn.withdrawalOnly, false);
  assert.equal(optIn.trackerTeardownOnly, false);

  const replacement = planSettingsNetworkTransition(enabled, {
    ...enabled, extraTrackers: 'https://three.example/announce',
  }, { engine, restartPending: true, parseExtraTrackers, publicTrackers });
  assert.equal(replacement.withdrawalOnly, false, 'a different tracker is not a strict subset withdrawal');
  assert.equal(replacement.trackerTeardownOnly, false);
});

test('settings planning preserves ordinary no-engine changes and recognizes rollback to the active policy', () => {
  const parseExtraTrackers = value => String(value || '').split(',').filter(Boolean);
  const publicTrackers = ['https://public.example/announce'];
  const previous = {
    torrentProxy: '', publicTrackers: true, publicTrackersConsent: true,
    extraTrackers: 'https://one.example/announce', modelShareListen: false,
    modelShareAnnounce: false, upnpEnabled: false,
  };
  const ordinary = planSettingsNetworkTransition(previous, { ...previous, theme: 'abyss' }, {
    engine: null, parseExtraTrackers, publicTrackers,
  });
  assert.equal(ordinary.gateActive, false, 'no engine alone is not a network privacy gate');

  const attempted = { ...previous, torrentProxy: 'socks5://127.0.0.1:9050', extraTrackers: '' };
  const engine = engineAt(null);
  const forward = planSettingsNetworkTransition(previous, attempted, {
    engine, restartPending: true, parseExtraTrackers, publicTrackers,
  });
  assert.equal(forward.gateActive, true);
  const rollback = planSettingsNetworkTransition(attempted, previous, {
    engine, restartPending: false, parseExtraTrackers, publicTrackers,
  });
  assert.equal(rollback.gateActive, false,
    'restoring the policy already active in the engine is not a new opt-in');
  assert.equal(rollback.proxyChanged, true);
  assert.equal(rollback.trackersChanged, true);
});

test('authorizedAnnounce requires both consent flags and extraTrackers cannot bypass opt-in', () => {
  const publicTrackers = [
    'https://public.example/announce',
    'udp://public.example:1337/announce',
  ];
  const parseExtraTrackers = value => value ? value.split(',').filter(Boolean) : [];
  for (const settings of [
    {},
    { publicTrackers: true },
    { publicTrackersConsent: true },
    { publicTrackers: false, publicTrackersConsent: true, extraTrackers: 'https://extra.example/announce' },
    { publicTrackers: true, publicTrackersConsent: false, extraTrackers: 'https://extra.example/announce' },
  ]) {
    let called = false;
    const result = authorizedAnnounce(settings, value => {
      called = true;
      return parseExtraTrackers(value);
    }, publicTrackers);
    assert.deepEqual(result, []);
    assert.equal(called, false, 'the extra-tracker parser must not run without full consent');
  }

  const settings = {
    publicTrackers: true,
    publicTrackersConsent: true,
    extraTrackers: [
      'https://extra.example/announce',
      'ws://extra.example/announce',
      'https://public.example/announce',
    ].join(','),
  };
  assert.deepEqual(authorizedAnnounce(settings, parseExtraTrackers, publicTrackers), [
    'https://extra.example/announce',
    'ws://extra.example/announce',
    'https://public.example/announce',
    'udp://public.example:1337/announce',
  ], 'extras precede public trackers and cross-list duplicates are removed in direct mode');
  assert.deepEqual(authorizedAnnounce(settings, parseExtraTrackers, publicTrackers, 'socks5://127.0.0.1:9050'), [
    'https://extra.example/announce',
    'https://public.example/announce',
  ], 'SOCKS mode removes WebSocket and UDP trackers without dropping consented HTTP extras');
  assert.deepEqual(publicTrackers, [
    'https://public.example/announce',
    'udp://public.example:1337/announce',
  ], 'caller-owned public tracker input must not be mutated');
});

test('rebuildDiscoveryAnnounce destroys the old tracker without a stopped announce before replacement', async () => {
  const events = [];
  let finishDestroy;
  const replacement = { name: 'replacement' };
  const previous = {
    stop() { events.push('old.stop'); },
    destroy(callback) { events.push('old.destroy'); finishDestroy = callback; },
  };
  const discovery = {
    tracker: previous,
    _announce: ['https://old.example/announce'],
    _createTracker() {
      events.push('create.replacement');
      return replacement;
    },
  };
  const torrent = { discovery, announce: ['https://old.example/announce'] };
  const input = ['https://new.example/announce', 'https://new.example/announce'];
  const rebuilding = rebuildDiscoveryAnnounce(torrent, input);

  assert.deepEqual(events, ['old.destroy'],
    'destroy must be synchronous, must not call stop(), and replacement must wait for teardown');
  assert.equal(discovery.tracker, null);
  assert.deepEqual(discovery._announce, ['https://new.example/announce']);
  assert.deepEqual(torrent.announce, ['https://new.example/announce']);
  assert.deepEqual(input, ['https://new.example/announce', 'https://new.example/announce'],
    'the caller input must not be mutated');

  finishDestroy();
  await rebuilding;
  assert.deepEqual(events, ['old.destroy', 'create.replacement']);
  assert.equal(discovery.tracker, replacement);
});

test('teardownOnly subset withdrawal never constructs or starts a replacement tracker', async () => {
  const events = [];
  const previous = { destroy(callback) { events.push('old.destroy'); callback(); }, stop() { events.push('old.stop'); } };
  const discovery = {
    tracker: previous,
    _announce: ['https://one.example/announce', 'https://two.example/announce'],
    _createTracker() { events.push('create.replacement'); return { start() { events.push('replacement.start'); } }; },
  };
  const torrent = { discovery, announce: discovery._announce };
  await rebuildDiscoveryAnnounce(torrent, ['https://one.example/announce'], { teardownOnly: true });
  assert.deepEqual(events, ['old.destroy']);
  assert.equal(discovery.tracker, null);
  assert.deepEqual(discovery._announce, ['https://one.example/announce']);
});

test('a stale asynchronous destroy cannot install an older tracker generation', async () => {
  const events = [];
  let finishOldDestroy;
  const newestTracker = { name: 'newest' };
  const previous = {
    stop() { events.push('old.stop'); },
    destroy(callback) { events.push('old.destroy'); finishOldDestroy = callback; },
  };
  const discovery = {
    tracker: previous,
    _announce: [],
    _createTracker() {
      events.push(`create.${discovery._announce[0]}`);
      return newestTracker;
    },
  };
  const torrent = { discovery, announce: [] };

  const stale = rebuildDiscoveryAnnounce(torrent, ['https://stale.example/announce']);
  assert.deepEqual(events, ['old.destroy']);
  assert.equal(discovery.tracker, null);

  // A newer settings transaction arrives while the old destroy is still pending.
  await rebuildDiscoveryAnnounce(torrent, ['https://newest.example/announce']);
  assert.equal(discovery.tracker, newestTracker);
  assert.deepEqual(discovery._announce, ['https://newest.example/announce']);
  assert.deepEqual(torrent.announce, ['https://newest.example/announce']);
  assert.deepEqual(events, [
    'old.destroy',
    'create.https://newest.example/announce',
  ]);

  finishOldDestroy();
  await stale;
  assert.equal(discovery.tracker, newestTracker,
    'the stale generation must not overwrite the newer tracker');
  assert.deepEqual(discovery._announce, ['https://newest.example/announce']);
  assert.deepEqual(torrent.announce, ['https://newest.example/announce']);
  assert.equal(events.filter(event => event.startsWith('create.')).length, 1,
    'the stale generation must never create its tracker after destroy completes');
});

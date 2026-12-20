import test from 'node:test';
import assert from 'node:assert/strict';
import { TorrentEngine } from '../src/main/torrent.js';
import { setNetworkActivityPolicy } from '../src/main/torrent-policy.js';

function fixture() {
  const engine = Object.create(TorrentEngine.prototype);
  engine.userPaused = new Set();
  engine.autoQueued = [];
  const events = [];
  const torrent = {
    paused: false,
    _peers: new Map(),
    _resumePeers: [],
    wires: [],
    pause() { events.push('pause'); this.paused = true; },
    resume() { events.push('resume'); this.paused = false; },
    addPeer(peer) { events.push(`addPeer:${peer}`); },
    removePeer() {},
  };
  const snapshot = {
    paused: false,
    userPaused: false,
    autoQueued: [],
    resumePeers: ['192.0.2.2:6881'],
    peers: ['192.0.2.3:6881'],
    explicitShare: true,
    inventoryId: 'fixture-model',
  };
  return { engine, torrent, snapshot, events };
}

test.afterEach(() => setNetworkActivityPolicy());

test('blocked rollback preserves intent as paused teardown without resume or peer re-addition', () => {
  setNetworkActivityPolicy(() => ({ migration: true, restart: false }));
  const { engine, torrent, snapshot, events } = fixture();
  engine._restoreIntent(torrent, snapshot);
  assert.deepEqual(events, ['pause']);
  assert.equal(torrent.paused, true);
  assert.deepEqual(new Set(torrent._resumePeers), new Set([
    '192.0.2.2:6881', '192.0.2.3:6881',
  ]), 'saved addresses remain available for a later explicit, unblocked resume');
  assert.equal(torrent._explicitShare, true);
  assert.equal(torrent._inventoryId, 'fixture-model');
  assert.equal(engine.userPaused.has(torrent.infoHash), false,
    'rollback must not invent an explicit user pause');
});

test('unblocked rollback retains the original resume and peer restoration behavior', () => {
  setNetworkActivityPolicy(() => ({ migration: false, restart: false }));
  const { engine, torrent, snapshot, events } = fixture();
  engine._restoreIntent(torrent, snapshot);
  assert.deepEqual(events, [
    'resume', 'addPeer:192.0.2.3:6881', 'addPeer:192.0.2.2:6881',
  ]);
  assert.equal(torrent.paused, false);
});

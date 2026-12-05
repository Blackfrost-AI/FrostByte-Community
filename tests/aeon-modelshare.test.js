import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPrivateKey, randomUUID, sign } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { KuboRuntime } from '../src/main/ipfs-runtime.js';
import { IpfsTransfers } from '../src/main/ipfs.js';
import { ModelShare } from '../src/main/aeon-modelshare.js';
import { RENDEZVOUS_CID, TOPIC, buildAnnouncement, multibase, readAnnouncement, unmultibase } from '../src/main/aeon-index.js';

const binaryDirectory = path.resolve(`build/ipfs-runtime/${process.platform}-${process.arch}`);
const available = fsSync.existsSync(path.join(binaryDirectory, 'runtime.json'));
const v = JSON.parse(fsSync.readFileSync(new URL('./fixtures/model-share-vectors.json', import.meta.url)));
const orbKey = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(v.keys.orb_secret, 'hex')]), format: 'der', type: 'pkcs8' });
const signText = text => sign(null, Buffer.from(text, 'utf8'), orbKey).toString('base64');
const loopback = async node => (await node.json('id')).Addresses.find(address => address.startsWith('/ip4/127.0.0.1/'));
const until = async (check, message, tries = 150) => { for (let i = 0; i < tries; i++) { const value = await check(); if (value) return value; await delay(100); } assert.fail(message); };
function publish(node, text) {
  const boundary = 'test-' + randomUUID();
  const body = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="data"\r\n\r\n`), Buffer.from(text), Buffer.from(`\r\n--${boundary}--\r\n`)]);
  return node.request('pubsub/pub', { arg: multibase(TOPIC) }, { body, headers: { 'Content-Type': 'multipart/form-data; boundary=' + boundary } }).then(response => response.body?.cancel());
}

test('a node that did not join the index cannot use its commands', { skip: !available, timeout: 60_000 }, async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'frostbyte-index-off-'));
  const node = new KuboRuntime({ directory: path.join(home, 'node'), binaryDirectory, isolated: true });
  try {
    await node.ensure();
    const config = JSON.parse(await fs.readFile(path.join(node.directory, 'config')));
    assert.equal(config.Pubsub.Enabled, false);
    for (const command of ['pubsub/sub', 'pubsub/pub', 'routing/findprovs']) {
      assert.equal(config.API.Authorizations.frostbyte.AllowedPaths.includes('/api/v0/' + command), false);
      await assert.rejects(node.request(command, { arg: multibase(TOPIC) }), /unavailable/);
    }
    // The daemon itself refuses too, whatever this process asks for.
    const direct = await fetch(node.url + '/api/v0/pubsub/pub?arg=' + multibase(TOPIC), { method: 'POST', headers: { Authorization: 'Bearer ' + node.secret } });
    assert.equal(direct.status, 403); await direct.body?.cancel();
    node.gossip = true; // a flag changed after start does nothing until the node restarts
    await assert.rejects(node.request('pubsub/pub', { arg: multibase(TOPIC) }), /unavailable/);
  } finally { await node.stop(); await fs.rm(home, { recursive: true, force: true }); }
});

test('real Kubo: listening hears an Orb, announcing says only what is served, and both switch off cleanly', { skip: !available, timeout: 180_000 }, async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'frostbyte-index-'));
  const orb = new KuboRuntime({ directory: path.join(home, 'orb'), binaryDirectory, publishing: true, isolated: true, gossip: true });
  const manager = new IpfsTransfers({ directory: path.join(home, 'managed'), binaryDirectory, isolated: true });
  let served = [], binding = null;
  const share = new ModelShare({ transfers: manager, collections: async () => served, binding: async peerId => binding?.(peerId) ?? null, label: () => 'FrostByte test', announceMs: 500 });
  const heardByOrb = [];
  const stopOrbListening = new AbortController();
  try {
    await manager.load(); await orb.ensure();
    const orbId = (await orb.json('id')).ID, p = v.publication;
    const orbEntry = JSON.stringify({ cid: p.cid, name: p.name, file: 'example-1b-q4.gguf', size_bytes: 1048576, sha256: p.sha256, card: { kind: 'llm', license: 'apache-2.0' },
      added_at_ms: p.added_at_ms, origin_id: orbId, origin_label: 'orb-one', verified: true, source: '', pub_key: p.signer, pub_name: 'orb-one', pub_sig: p.sig, future_field: [1, 2] });

    // Off by default: nothing runs, nothing is known.
    assert.deepEqual(share.status(), { listening: false, announcing: false, peers: 0, models: 0, announced: 0, error: '' });
    assert.equal(manager.reader.child, null); assert.deepEqual(share.search('example'), []);

    // ── Listening ──
    await share.setListening(true);
    await until(() => manager.reader.url, 'the download node starts');
    assert.equal(JSON.parse(await fs.readFile(path.join(manager.reader.directory, 'config'))).Pubsub.Router, 'floodsub');
    assert.equal(JSON.parse(await fs.readFile(path.join(manager.reader.directory, 'config'))).Bitswap.ServerEnabled, false, 'the listening node still serves no blocks');
    await manager.reader.json('swarm/connect', { arg: await loopback(orb) });
    const orbSays = buildAnnouncement({ peerId: orbId, label: 'orb-one', entries: [orbEntry], binding: { orbKey: p.signer, orbSig: signText(`aeon-peer/1\n${p.signer}\n${orbId}`) }, now: Date.now() });
    // Someone else's name on the same connection is not that peer's announcement.
    const forged = buildAnnouncement({ peerId: v.peer_binding.peer_id, label: 'impostor', entries: [JSON.stringify({ cid: 'bafyimpostorimpostorimpostor', name: 'Impostor model' })], now: Date.now() });
    const found = await until(async () => { await publish(orb, forged); await publish(orb, orbSays); return share.search('example')[0]; }, 'the Orb’s announcement is heard');
    assert.equal(found.cid, p.cid); assert.equal(found.name, p.name); assert.equal(found.peers, 1);
    assert.deepEqual(found.publisher, { signed: true, key: p.signer, identity: p.signer, delegated: false, name: 'orb-one' });
    assert.equal(found.originSeeder, true, 'the announcing peer is bound to the key that signed the entry');
    assert.deepEqual(share.search('impostor'), []); assert.equal(share.status().peers, 1);

    // ── Announcing ──
    await share.setAnnouncing(true);
    assert.equal(manager.publisher.child, null, 'announcing alone never starts the serving node');
    assert.equal(await share.announce(), false);
    const root = path.join(await fs.realpath(home), 'Local model'); await fs.mkdir(root);
    await fs.writeFile(path.join(root, 'weights.gguf'), Buffer.alloc(300_000, 3)); await fs.writeFile(path.join(root, 'README.md'), 'hello\n');
    const id = 'torrent:' + 'cd'.repeat(20);
    await manager.mirror(id, true, { root, name: 'Local model', files: [{ path: 'weights.gguf', size: 300_000 }, { path: 'README.md', size: 6 }] });
    const mirror = manager.snapshot().mirrors[0];
    const publisherId = (await manager.publisher.json('id')).ID;
    binding = async peerId => ({ orbKey: p.signer, orbSig: signText(`aeon-peer/1\n${p.signer}\n${peerId}`) });
    // What the app passes in: the collection being served, and one this node mirrors from the Orb.
    served = [{ cid: mirror.shareCid, name: 'Local model', file: 'weights.gguf', sizeBytes: 300_006, sha256: 'ab'.repeat(32), addedAtMs: 5, btih: 'cd'.repeat(20) },
      { cid: p.cid, name: 'ignored in favour of the publisher’s own entry', sizeBytes: 1, btih: 'ef'.repeat(20) }];

    // Kubo answers a subscription when its first message arrives, so it is not awaited here.
    (async () => {
      const subscription = await orb.request('pubsub/sub', { arg: multibase(TOPIC) }, { signal: stopOrbListening.signal, timeout: 120_000 });
      const decoder = new TextDecoder(); let pending = '';
      for await (const chunk of subscription.body) {
        pending += decoder.decode(chunk, { stream: true });
        for (let end = pending.indexOf('\n'); end >= 0; end = pending.indexOf('\n')) { heardByOrb.push(JSON.parse(pending.slice(0, end))); pending = pending.slice(end + 1); }
      }
    })().catch(() => {});
    await delay(500);
    await orb.json('swarm/connect', { arg: await loopback(manager.publisher) });
    const message = await until(() => heardByOrb.find(row => row.from === publisherId), 'the Orb hears this node');
    const bytes = unmultibase(message.data), announcement = readAnnouncement(bytes, message.from);
    assert.ok(announcement, 'the announcement names the peer that sent it'); assert.equal(announcement.label, 'FrostByte test');
    assert.equal(announcement.key, p.signer, 'the peer binding verifies for the publisher node');
    assert.deepEqual([...announcement.models.keys()].sort(), [mirror.shareCid, p.cid].sort());
    const own = announcement.models.get(mirror.shareCid).view;
    assert.equal(own.publisher.signed, false, 'serving a file is not announced as authorship');
    assert.equal(own.btih, 'cd'.repeat(20)); assert.equal(own.sizeBytes, 300_006); assert.equal(own.name, 'Local model');
    assert.ok(bytes.toString().includes(orbEntry.slice(0, -1) + ',"btih":"' + 'ef'.repeat(20) + '"}'), 'the Orb’s entry is passed on as it came, with this node’s torrent added');
    assert.equal(announcement.models.get(p.cid).view.publisher.signed, true);
    const pins = Object.keys((await manager.publisher.json('pin/ls', { type: 'recursive' })).Keys);
    assert.ok(pins.includes(RENDEZVOUS_CID)); assert.ok(pins.includes(mirror.shareCid));
    assert.equal(share.status().announced, 2);
    assert.equal(share.search('local model').length, 0, 'this computer’s own announcement is not a discovery');

    // Stopping the last share stops the node; the rendezvous pin is no reason to keep it up.
    await manager.mirror(id, false);
    assert.equal(manager.publisher.child, null); assert.equal(await share.announce(), false);
    await manager.mirror(id, true, { root, name: 'Local model', files: [{ path: 'weights.gguf', size: 300_000 }, { path: 'README.md', size: 6 }] });
    assert.ok(Object.keys((await manager.publisher.json('pin/ls', { type: 'recursive' })).Keys).includes(RENDEZVOUS_CID), 'the pin survives a change of shares');

    // ── Both off ──
    await share.setAnnouncing(false);
    assert.equal(manager.publisher.started.gossip, false);
    await assert.rejects(manager.publisher.request('pubsub/pub', { arg: multibase(TOPIC) }), /unavailable/);
    assert.equal(Object.keys((await manager.publisher.json('pin/ls', { type: 'recursive' })).Keys).includes(RENDEZVOUS_CID), false);
    assert.equal(manager.snapshot().mirrors[0].sharing, true, 'the share itself is untouched');
    await share.setListening(false);
    assert.equal(manager.reader.child, null); assert.deepEqual(share.search('example'), []); assert.equal(share.status().peers, 0);
  } finally {
    stopOrbListening.abort();
    await share.close(); await Promise.allSettled([manager.close(), orb.stop()]); await fs.rm(home, { recursive: true, force: true });
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createPrivateKey, sign } from 'node:crypto';
import { LIMITS, ModelIndex, RENDEZVOUS_BLOCK, RENDEZVOUS_CID, TOPIC, buildAnnouncement, multibase, ownEntry, readAnnouncement, readEntry, unmultibase, withBtih } from '../src/main/aeon-index.js';
import { CID } from 'multiformats/cid';
import { sha256 } from 'multiformats/hashes/sha2';

// The Orb's own vectors supply every key and signature used here.
const v = JSON.parse(fs.readFileSync(new URL('./fixtures/model-share-vectors.json', import.meta.url)));
const orbKey = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(v.keys.orb_secret, 'hex')]), format: 'der', type: 'pkcs8' });
const signText = text => sign(null, Buffer.from(text, 'utf8'), orbKey).toString('base64');
const peer = v.peer_binding.peer_id, other = '12D3KooWAnotherPeerAnotherPeerAnotherPeerAnotherPeer2';
const delegation = { user_key: v.delegation.user_key, user_name: v.delegation.user_name, orb_key: v.delegation.orb_key, issued_ms: v.delegation.issued_ms, sig: v.delegation.sig };
const p = v.publication;
/** A catalog entry exactly as an Orb gossips it, signed with the vector's key. */
const entry = (over = {}) => ({ cid: p.cid, name: p.name, file: 'example-1b-q4.gguf', size_bytes: 1048576, sha256: p.sha256,
  card: { kind: 'llm', params: '1B', quant: 'Q4', license: 'apache-2.0', description: 'An example.', tags: ['example'], nsfw: false, readme: false, gallery: [] },
  added_at_ms: p.added_at_ms, origin_id: peer, origin_label: 'orb-one', verified: true, source: 'https://huggingface.co/example/example-1b',
  pub_key: p.signer, pub_name: 'orb-one', pub_sig: p.sig, ...over });
const said = (models, over = {}) => Buffer.from(JSON.stringify({ v: 1, peer_id: peer, label: 'orb-one', addrs: [], seen: [], updated_ms: 1, models, starred: [], ...over }));

test('the rendezvous block and topic are the protocol’s own', async () => {
  assert.equal(TOPIC, 'aeon-model-share/v1');
  assert.equal(CID.createV1(0x55, await sha256.digest(Buffer.from(RENDEZVOUS_BLOCK))).toString(), RENDEZVOUS_CID);
  assert.equal(unmultibase(multibase(TOPIC)).toString(), TOPIC); assert.equal(multibase(TOPIC)[0], 'u');
  assert.throws(() => unmultibase('zabc')); assert.throws(() => unmultibase('u+/='));
});

test('an Orb entry is kept as it came and credited by its signature', () => {
  const text = JSON.stringify({ ...entry(), future_field: { nested: [1, 2.5, 'x'] }, big: 18446744073709551615 }).replace('"big":18446744073709552000', '"big":18446744073709551615');
  const read = readEntry(text);
  assert.equal(read.text, text, 'unknown fields and large whole numbers are neither removed nor changed');
  assert.deepEqual(read.view.publisher, { signed: true, key: p.signer, identity: p.signer, delegated: false, name: 'orb-one' });
  assert.equal(read.view.cid, p.cid); assert.equal(read.view.sizeBytes, 1048576); assert.equal(read.view.claimsVerified, true);
  assert.equal(read.view.source, 'https://huggingface.co/example/example-1b'); assert.deepEqual(read.view.tags, ['example']);

  const credited = readEntry(JSON.stringify(entry({ delegation }))).view.publisher;
  assert.deepEqual([credited.signed, credited.identity, credited.delegated, credited.name], [true, v.delegation.user_key, true, 'alice']);
  // A forged delegation moves no credit; an edited name is no longer what was signed.
  assert.equal(readEntry(JSON.stringify(entry({ delegation: { ...delegation, user_key: 'cd'.repeat(32) } }))).view.publisher.identity, p.signer);
  const renamed = readEntry(JSON.stringify(entry({ name: 'Famous Model' })));
  assert.equal(renamed.view.publisher.signed, false); assert.equal(renamed.view.publisher.key, ''); assert.equal(renamed.view.name, 'Famous Model');
  assert.equal(readEntry(JSON.stringify(entry({ pub_key: undefined, pub_sig: undefined, pub_name: undefined }))).view.publisher.signed, false);
  assert.equal(readEntry(JSON.stringify(entry({ source: 'javascript:alert(1)', btih: 'AB'.repeat(20) }))).view.source, '');
  assert.equal(readEntry(JSON.stringify(entry({ btih: 'AB'.repeat(20) }))).view.btih, 'ab'.repeat(20));
});

test('an entry with a known field of the wrong type is dropped', () => {
  const json = over => JSON.stringify(entry(over));
  for (const bad of [json({ size_bytes: '20' }), json({ size_bytes: null }), json({ size_bytes: -1 }), json({ size_bytes: 20 }).replace('"size_bytes":20', '"size_bytes":20.0'),
    json({ added_at_ms: '1' }), json({ added_at_ms: 1 }).replace('"added_at_ms":1', '"added_at_ms":9223372036854775808'), json({ verified: 'true' }), json({ verified: null }),
    json({ card: null }), json({ card: [] }), json({ card: { tags: [1] } }), json({ card: { tags: 'x' } }), json({ card: { nsfw: 'no' } }), json({ card: { kind: 5 } }),
    json({ delegation: {} }), json({ delegation: 'x' }), json({ file: null }), json({ source: 5 }), json({ btih: 5 }), json({ pub_key: null }), json({ upstream: [] }),
    json({ cid: 5 }), json({ cid: 'short' }), json({ cid: 'bad/cid/with/slashes' }), json({ name: '' }), json({ name: '\n' }), json({ name: 5 }), '[]', '"text"', 'null', '']) {
    assert.equal(readEntry(bad), null, bad.slice(0, 80));
  }
  // Fields may be left out; null is allowed only where the protocol says so.
  assert.ok(readEntry(JSON.stringify({ cid: p.cid, name: 'bare' })));
  assert.ok(readEntry(json({ delegation: null })));
  assert.ok(readEntry(json({ size_bytes: 20 }).replace('"size_bytes":20', '"size_bytes":18446744073709551615')));
});

test('values no strict parser reads are dropped wherever they sit', () => {
  const inside = fragment => JSON.stringify(entry()).slice(0, -1) + ',"extra":' + fragment + '}';
  const nest = depth => '['.repeat(depth) + ']'.repeat(depth);
  assert.ok(readEntry(inside(nest(31))), '32 levels counting the entry itself');
  for (const bad of [inside(nest(32)), inside('18446744073709551616'), inside('-9223372036854775809'), inside('1e999'), inside('"\\ud800"'), inside('"\\udc00\\ud800"'),
    inside('{"\\ud800":1}'), inside('{"a":1,"a":2}'), inside('NaN'), inside('Infinity'), inside('01'), inside('[1,]'), inside('"\u0001"'),
    JSON.stringify(entry()).replace('"name"', '"cid":"' + p.cid + '","name"')]) assert.equal(readEntry(bad), null, bad.slice(-60));
  for (const good of [inside('"\\ud83d\\ude00"'), inside('"😀"'), inside('1e308'), inside('-9223372036854775808'), inside('2.5'), inside('{"a":{"a":1}}')]) assert.ok(readEntry(good), good.slice(-40));
  assert.equal(readEntry(JSON.stringify(entry({ extra: 'x'.repeat(LIMITS.entryBytes) }))), null, 'over the entry size limit');
  assert.equal(readEntry('{"cid":"' + p.cid + '","name":"lone \ud800 surrogate"}'), null);
});

test('witnesses are verified one by one and a bad record takes only its witnesses', () => {
  const w = v.witness, record = { provider: w.provider, repo: w.repo, revision: w.revision, files: w.files };
  const good = { key: w.signer, observed_ms: w.observed_ms, sig: w.sig }, forged = { ...good, observed_ms: w.observed_ms + 1 };
  const whole = JSON.stringify(entry({ upstream_record: record, witnesses: [good] }));
  assert.equal(readEntry(whole).text, whole); assert.equal(readEntry(whole).view.witnesses, 1);

  const mixed = readEntry(JSON.stringify(entry({ upstream_record: record, witnesses: [forged, good, { key: 'zz' }] })));
  assert.equal(mixed.view.witnesses, 1); assert.deepEqual(JSON.parse(mixed.text).witnesses, [good]);
  assert.deepEqual(JSON.parse(mixed.text).upstream_record, record); assert.equal(mixed.view.publisher.signed, true, 'the entry itself is untouched');

  for (const broken of [{ ...record, provider: 'Hugging Face' }, { ...record, files: [] }, { ...record, files: [{ ...w.files[0], path: '../x' }] }, { ...record, files: [w.files[0], w.files[0]] }, 'text', null]) {
    const read = readEntry(JSON.stringify(entry({ upstream_record: broken, witnesses: [good] })));
    assert.ok(read, 'the entry is kept'); assert.equal(read.view.witnesses, 0);
    assert.equal('upstream_record' in JSON.parse(read.text), false); assert.equal('witnesses' in JSON.parse(read.text), false);
    assert.equal(JSON.parse(read.text).pub_sig, p.sig);
  }
  assert.equal('witnesses' in JSON.parse(readEntry(JSON.stringify(entry({ witnesses: [good] }))).text), false, 'witnesses without a record are removed');
  const many = readEntry(JSON.stringify(entry({ upstream_record: record, witnesses: Array(20).fill(good) })));
  assert.equal(JSON.parse(many.text).witnesses.length, LIMITS.witnesses); assert.equal(many.view.witnesses, 1, 'one identity counts once');
  assert.deepEqual(JSON.parse(readEntry(JSON.stringify(entry({ upstream_record: record, witnesses: 'x' }))).text).witnesses, []);
});

test('an announcement counts only when it is the sending peer’s own', () => {
  assert.ok(readAnnouncement(said([entry()]), peer));
  assert.equal(readAnnouncement(said([entry()]), other), null, 'peer_id must be the peer libp2p authenticated');
  assert.equal(readAnnouncement(said([entry()], { peer_id: other }), peer), null);
  assert.equal(readAnnouncement(said([entry()], { v: 2 }), peer), null);
  assert.equal(readAnnouncement(Buffer.from('{"v":1,"peer_id":"' + peer + '","models":['), peer), null);
  assert.equal(readAnnouncement(Buffer.from([0x7b, 0xff, 0x7d]), peer), null, 'not UTF-8');
  assert.equal(readAnnouncement(Buffer.alloc(LIMITS.messageBytes + 1, 0x20), peer), null);
  assert.equal(readAnnouncement(said([entry()]), 'not a peer id'), null); assert.equal(readAnnouncement('text', peer), null);
});

test('one bad entry never costs a peer its other entries', () => {
  const second = 'bafybeibwzifw52ttrkqlikfzext5akxu7lz4xiwjgwzmqcpdzmp3n5vnbe';
  const body = JSON.stringify({ v: 1, peer_id: peer, label: ' orb\u0000one ' + 'x'.repeat(100), models: ['PLACE'], orb_key: v.peer_binding.orb_key, orb_sig: v.peer_binding.sig })
    .replace('"PLACE"', [JSON.stringify(entry()), '{"cid":"' + second + '","name":"bad","size_bytes":20.0}', '7', '"x"', '{"cid":"' + second + '","name":"kept","deep":' + '['.repeat(40) + ']'.repeat(40) + '}',
      JSON.stringify({ cid: second, name: 'Second model', card: { kind: 'vision' } }), JSON.stringify({ cid: second, name: 'Repeated CID' })].join(','));
  const heard = readAnnouncement(Buffer.from(body), peer);
  assert.deepEqual([...heard.models.keys()], [p.cid, second]); assert.equal(heard.models.get(second).view.name, 'Second model');
  assert.equal(heard.label.length, LIMITS.label); assert.equal(/[\x00-\x1f]/.test(heard.label), false);
  assert.equal(heard.key, v.peer_binding.orb_key, 'the binding verified for this peer');
  assert.equal(readAnnouncement(said([entry()], { orb_key: v.peer_binding.orb_key, orb_sig: signText(`aeon-peer/1\n${v.peer_binding.orb_key}\n${other}`) }), peer).key, '', 'a binding for another peer is no binding');
  assert.equal(readAnnouncement(said(Array.from({ length: 600 }, (_, i) => ({ cid: 'bafy' + String(i).padStart(20, 'a'), name: 'm' + i }))), peer).models.size, LIMITS.models);
  assert.equal(readAnnouncement(said('not a list'), peer).models.size, 0);
});

test('the index keeps each peer under its own receive time and forgets silent peers', () => {
  const index = new ModelIndex(), unsigned = { cid: p.cid, name: 'Copy by a stranger', card: { kind: 'llm' } };
  assert.equal(index.accept(said([unsigned], { peer_id: other }), other, 1000), true);
  assert.equal(index.accept(said([entry()], { orb_key: v.peer_binding.orb_key, orb_sig: v.peer_binding.sig }), peer, 2000), true);
  assert.equal(index.accept(said([entry()]), other, 2000), false);
  assert.equal(index.accept(said([]), peer, 2000 + LIMITS.minIntervalMs - 1), false, 'a peer is not read again within a few seconds');
  assert.equal(index.list(2000)[0].peers, 2, 'and what it said before stands');
  assert.deepEqual(index.counts(2000), { peers: 2, models: 1 });

  const [row] = index.list(2000);
  assert.equal(row.name, p.name, 'the signed entry describes the model'); assert.equal(row.peers, 2); assert.equal(row.originSeeder, true);
  assert.equal(index.entryFor(p.cid), JSON.stringify(entry()), 'the publisher’s own entry is the one passed on');
  assert.equal(index.entryFor('bafyunknownunknownunknown'), null);
  assert.deepEqual(index.search('example apache', 2000).map(found => found.cid), [p.cid]);
  assert.deepEqual(index.search('nothing-like-this', 2000), []);

  // A new announcement replaces what the peer said before.
  assert.equal(index.accept(said([]), peer, 10_000), true);
  assert.equal(index.list(10_000)[0].name, 'Copy by a stranger'); assert.equal(index.list(10_000)[0].originSeeder, false);
  assert.deepEqual(index.counts(1000 + LIMITS.silenceMs + 1), { peers: 1, models: 0 }, 'the peer that went silent is forgotten');
  assert.deepEqual(index.counts(10_000 + LIMITS.silenceMs + 1), { peers: 0, models: 0 }); assert.equal(index.bytes, 0);
});

test('what this node announces is what an Orb accepts', () => {
  const own = ownEntry({ cid: p.cid, name: p.name, file: 'example-1b-q4.gguf', sizeBytes: 1048576, sha256: p.sha256, addedAtMs: p.added_at_ms, peerId: peer, label: 'FrostByte',
    btih: 'cd'.repeat(20), publication: { pubKey: p.signer, pubName: 'me', pubSig: p.sig } });
  const read = readEntry(own);
  assert.equal(read.view.publisher.signed, true); assert.equal(read.view.btih, 'cd'.repeat(20)); assert.equal(read.text, own);
  assert.equal(readEntry(ownEntry({ cid: p.cid, name: 'Unsigned', sizeBytes: 1 })).view.publisher.signed, false);
  assert.throws(() => ownEntry({ cid: 'x', name: 'y' })); assert.throws(() => ownEntry({ cid: p.cid, name: ' ' })); assert.throws(() => ownEntry({ cid: p.cid, name: 'x', sizeBytes: 1.5 }));

  // Someone else's entry is passed on byte for byte; only a missing torrent is added.
  const theirs = JSON.stringify({ ...entry(), future_field: [1, { x: 2 }] });
  const mine = withBtih(theirs, 'EF'.repeat(20));
  assert.equal(mine, theirs.slice(0, -1) + ',"btih":"' + 'ef'.repeat(20) + '"}'); assert.equal(readEntry(mine).view.publisher.signed, true);
  assert.equal(withBtih(mine, 'ab'.repeat(20)), mine, 'an entry that names a torrent keeps it');
  assert.equal(withBtih(theirs, 'not-a-hash'), theirs); assert.equal(withBtih('not json', 'ab'.repeat(20)), 'not json');

  const text = buildAnnouncement({ peerId: peer, label: 'Front room', entries: [theirs, own], binding: { orbKey: v.peer_binding.orb_key, orbSig: v.peer_binding.sig }, now: 5 });
  const parsed = JSON.parse(text);
  assert.deepEqual(Object.keys(parsed), ['v', 'peer_id', 'label', 'addrs', 'seen', 'updated_ms', 'models', 'starred', 'orb_key', 'orb_sig']);
  assert.ok(text.includes(theirs), 'the passed-on entry is in the message exactly as it came');
  const heard = readAnnouncement(Buffer.from(text), peer);
  assert.equal(heard.key, v.peer_binding.orb_key); assert.equal(heard.models.size, 1, 'the same CID is listed once');
  assert.equal('orb_key' in JSON.parse(buildAnnouncement({ peerId: peer, entries: [], now: 5 })), false);
  assert.throws(() => buildAnnouncement({ peerId: 'bad id', entries: [], now: 5 }));

  // Never over the size pubsub carries; whatever does not fit is left out.
  const filler = Array.from({ length: 400 }, (_, i) => JSON.stringify({ cid: 'bafy' + String(i).padStart(20, 'a'), name: 'm', pad: 'x'.repeat(8000) }));
  const large = buildAnnouncement({ peerId: peer, entries: [...filler, JSON.stringify({ cid: p.cid, name: 'x', pad: 'y'.repeat(LIMITS.entryBytes) })], now: 5 });
  assert.ok(Buffer.byteLength(large) <= LIMITS.announcementBytes); assert.ok(readAnnouncement(Buffer.from(large), peer).models.size > 100);
});

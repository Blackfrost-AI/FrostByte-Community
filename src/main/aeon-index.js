/** AEON Model Share index: what is said on the gossip topic and what is
 * accepted from it (AEON Model Share protocol, sections 4, 5 and 10). Pure:
 * no network and no clock of its own. Everything received is untrusted. It is
 * read entry by entry, so one bad entry or one bad peer never costs the rest,
 * and an entry that is kept is passed on exactly as it came.
 */
import { createPublicKey, verify as cryptoVerify } from 'node:crypto';
import { identityOf, verifyPeerBinding, verifyWitness } from '../shared/aeon-origin.js';

export const TOPIC = 'aeon-model-share/v1';
export const RENDEZVOUS_BLOCK = '{"protocol":"aeon-model-share","topic":"aeon-model-share/v1","v":1}\n';
export const RENDEZVOUS_CID = 'bafkreidgutrbna4c363izsplxfzimihkz2fv3svoewwqcdqfmtczzfm46i';
export const LIMITS = Object.freeze({ models: 500, entryBytes: 16 * 1024, announcementBytes: 900 * 1024, messageBytes: 1024 * 1024,
  label: 64, witnesses: 16, recordFiles: 512, depth: 32, silenceMs: 15 * 60_000, peers: 2000, indexBytes: 64 * 1024 * 1024, minIntervalMs: 5000 });

const HEX64 = /^[a-f0-9]{64}$/i, HEX40 = /^[a-f0-9]{40}$/i, CID = /^[A-Za-z0-9]{10,128}$/, PEER = /^[A-Za-z0-9]{32,128}$/;
const SPKI_ED25519 = Buffer.from('302a300506032b6570032100', 'hex');
const INT64_MIN = -(2n ** 63n), INT64_MAX = 2n ** 63n - 1n, UINT64_MAX = 2n ** 64n - 1n;
const printable = (value, max) => typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f-\x9f]|\p{Zl}|\p{Zp}/gu, ' ').trim().slice(0, max) : '';
const utf8 = new TextDecoder('utf-8', { fatal: true });

function verifyEd25519(keyHex, bytes, sigB64) {
  if (typeof keyHex !== 'string' || !HEX64.test(keyHex) || typeof sigB64 !== 'string' || sigB64.length > 256) return false;
  const sig = Buffer.from(sigB64, 'base64');
  if (sig.length !== 64) return false;
  try { return cryptoVerify(null, bytes, createPublicKey({ key: Buffer.concat([SPKI_ED25519, Buffer.from(keyHex, 'hex')]), format: 'der', type: 'spki' }), sig); }
  catch { return false; }
}

/* ── A JSON reader that keeps the text ──────────────────────────────────────
 * JSON.parse cannot tell 20 from 20.0, silently rounds large whole numbers and
 * keeps the last of two members with the same name. The protocol needs all
 * three to be visible, and needs the exact text of an entry to pass it on. */
class Malformed extends Error {}
const fail = message => { throw new Malformed(message); };

/** Read one JSON value from `text` at `at`. With `strict` the limits of
 * protocol section 4 apply: nesting, number ranges, surrogate pairs, and no
 * repeated member name. Returns `{ kind, start, end, members?, items? }` where
 * `members` and `items` are filled one level deep only. */
function read(text, at, strict, depth = 1, shallow = true) {
  const space = i => { while (i < text.length && ' \t\n\r'.includes(text[i])) i++; return i; };
  const string = i => {
    if (text[i] !== '"') fail('Expected a string.');
    for (i++; i < text.length; i++) {
      const c = text[i];
      if (c === '"') return i + 1;
      if (c < ' ') fail('Control character in a string.');
      if (c >= '\ud800' && c <= '\udfff') {
        const paired = c <= '\udbff' && text[i + 1] >= '\udc00' && text[i + 1] <= '\udfff';
        if (paired) i++; else if (strict) fail('Unpaired surrogate.');
        continue;
      }
      if (c !== '\\') continue;
      const e = text[++i];
      if (e === 'u') {
        const hex = text.slice(i + 1, i + 5);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail('Invalid escape.');
        const unit = parseInt(hex, 16); i += 4;
        if (strict && unit >= 0xdc00 && unit <= 0xdfff) fail('Unpaired surrogate.');
        if (unit >= 0xd800 && unit <= 0xdbff) {
          const low = /^\\u([dD][c-fC-F][0-9a-fA-F]{2})/.exec(text.slice(i + 1, i + 7));
          if (low) i += 6; else if (strict) fail('Unpaired surrogate.');
        }
      } else if (!'"\\/bfnrt'.includes(e ?? '')) fail('Invalid escape.');
    }
    fail('Unterminated string.');
  };
  const start = space(at), c = text[start];
  if (depth > 256) fail('Nested too deeply to read.');
  if (c === '{' || c === '[') {
    if (strict && depth > LIMITS.depth) fail('Nested too deeply.');
    const object = c === '{', members = [], items = [], names = new Set();
    let i = space(start + 1);
    if (text[i] === (object ? '}' : ']')) return { kind: object ? 'object' : 'array', start, end: i + 1, members, items };
    for (;;) {
      let name, nameStart;
      if (object) {
        nameStart = i = space(i); const nameEnd = string(i); name = text.slice(nameStart, nameEnd);
        if (strict) { const key = JSON.parse(name); if (names.has(key)) fail('Repeated member name.'); names.add(key); }
        i = space(nameEnd); if (text[i] !== ':') fail('Expected a colon.'); i++;
      }
      const value = read(text, i, strict, depth + 1, false);
      if (shallow) { if (object) members.push({ name: JSON.parse(name), nameText: name, value }); else items.push(value); }
      i = space(value.end);
      if (text[i] === ',') { i++; continue; }
      if (text[i] === (object ? '}' : ']')) return { kind: object ? 'object' : 'array', start, end: i + 1, members, items };
      fail('Expected a comma or a closing bracket.');
    }
  }
  if (c === '"') return { kind: 'string', start, end: string(start) };
  for (const word of ['true', 'false', 'null']) if (text.startsWith(word, start)) return { kind: word, start, end: start + word.length };
  const number = /^-?(?:0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/.exec(text.slice(start, start + 400));
  if (!number) fail('Unexpected character.');
  const whole = !number[1] && !number[2];
  if (strict) {
    if (whole) { if (number[0].length > 21) fail('Whole number out of range.'); const n = BigInt(number[0]); if (n < INT64_MIN || n > UINT64_MAX) fail('Whole number out of range.'); }
    else if (!Number.isFinite(Number(number[0]))) fail('Number is not finite.');
  }
  return { kind: whole ? 'int' : 'float', start, end: start + number[0].length };
}
function document(text, strict) {
  const value = read(text, 0, strict);
  if (text.slice(value.end).trim()) fail('Unexpected text after the value.');
  return value;
}
const raw = (text, node) => text.slice(node.start, node.end);
const member = (node, name) => node.members.find(row => row.name === name)?.value;
const stringOf = (text, node) => node?.kind === 'string' ? JSON.parse(raw(text, node)) : undefined;

/* ── One catalog entry ─────────────────────────────────────────────────────── */
const TEXT_FIELDS = ['cid', 'name', 'file', 'sha256', 'origin_id', 'origin_label', 'source', 'pub_key', 'pub_name', 'pub_sig', 'btih', 'upstream'];
const CARD_TEXT = ['kind', 'base_model', 'params', 'quant', 'license', 'description', 'intended_use', 'format', 'image'];
const isBoolean = node => node.kind === 'true' || node.kind === 'false';
const wholeIn = (text, node, low, high) => { if (node.kind !== 'int') return false; const n = BigInt(raw(text, node)); return n >= low && n <= high; };

function typed(text, entry) {
  for (const { name, value } of entry.members) {
    if (TEXT_FIELDS.includes(name) && value.kind !== 'string') return false;
    if (name === 'size_bytes' && !wholeIn(text, value, 0n, UINT64_MAX)) return false;
    if (name === 'added_at_ms' && !wholeIn(text, value, INT64_MIN, INT64_MAX)) return false;
    if (name === 'verified' && !isBoolean(value)) return false;
    if (name === 'delegation' && value.kind !== 'null') {
      if (value.kind !== 'object') return false;
      const inner = read(text, value.start, false);
      if (['user_key', 'orb_key', 'sig'].some(field => member(inner, field)?.kind !== 'string')) return false;
    }
    if (name === 'card') {
      if (value.kind !== 'object') return false;
      for (const field of read(text, value.start, false).members) {
        if (CARD_TEXT.includes(field.name) && field.value.kind !== 'string') return false;
        if (['readme', 'nsfw'].includes(field.name) && !isBoolean(field.value)) return false;
        if (['tags', 'gallery'].includes(field.name) && (field.value.kind !== 'array' || read(text, field.value.start, false).items.some(item => item.kind !== 'string'))) return false;
      }
    }
  }
  return true;
}

/** Protocol section 10: a well-formed upstream record, or null. */
function upstreamRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const line = text => typeof text === 'string' && text.length > 0 && [...text].length <= 200 && !/[\x00-\x1f\x7f-\x9f]/.test(text);
  if (typeof value.provider !== 'string' || !/^[a-z0-9-]{1,32}$/.test(value.provider) || !line(value.repo) || !line(value.revision)) return null;
  if (!Array.isArray(value.files) || !value.files.length || value.files.length > LIMITS.recordFiles) return null;
  const seen = new Set(), files = [];
  for (const file of value.files) {
    if (typeof file?.path !== 'string' || !file.path || file.path.length > 1024 || /[\x00-\x1f\x7f\\]/.test(file.path) || file.path.startsWith('/')
      || file.path.split('/').some(part => !part || part === '.' || part === '..') || seen.has(file.path)) return null;
    if (!Number.isSafeInteger(file.size) || file.size < 0 || typeof file.sha256 !== 'string' || !HEX64.test(file.sha256) || !['provider', 'computed'].includes(file.hash_from)) return null;
    seen.add(file.path); files.push({ path: file.path, size: file.size, sha256: file.sha256.toLowerCase(), hash_from: file.hash_from });
  }
  return { provider: value.provider, repo: value.repo, revision: value.revision, files };
}

/** Read one entry's text. Returns null when the entry must be dropped, else
 * `{ text, view }`: the text to pass on and a bounded view for display. */
export function readEntry(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > LIMITS.entryBytes) return null;
  let entry, value;
  try { entry = document(text, true); if (entry.kind !== 'object' || !typed(text, entry)) return null; value = JSON.parse(text); }
  catch { return null; }
  if (typeof value.cid !== 'string' || !CID.test(value.cid) || typeof value.name !== 'string' || !printable(value.name, 200)) return null;

  // Publication signature: the Orb formats these four fields as they are.
  const added = member(entry, 'added_at_ms');
  const signed = added !== undefined && typeof value.sha256 === 'string' && typeof value.pub_key === 'string'
    && verifyEd25519(value.pub_key, Buffer.from(`aeon-publish/1\n${value.cid}\n${value.name}\n${value.sha256}\n${raw(text, added)}`, 'utf8'), value.pub_sig);
  const signer = signed ? value.pub_key.toLowerCase() : '';
  const identity = signed ? identityOf(value.pub_key, value.delegation ?? undefined).toLowerCase() : '';

  // Witnesses: a malformed record takes its witnesses with it; a witness that
  // does not verify is dropped alone. The entry stays either way.
  let kept = entry.members, witnesses = [], changed = false;
  const record = Object.hasOwn(value, 'upstream_record') ? upstreamRecord(value.upstream_record) : null;
  if (!record) {
    changed = entry.members.some(row => row.name === 'upstream_record' || row.name === 'witnesses');
    kept = entry.members.filter(row => row.name !== 'upstream_record' && row.name !== 'witnesses');
  } else if (Object.hasOwn(value, 'witnesses')) {
    const listed = Array.isArray(value.witnesses) ? value.witnesses : [];
    const good = listed.filter(witness => verifyWitness(record, witness).ok).slice(0, LIMITS.witnesses);
    witnesses = good.map(witness => verifyWitness(record, witness));
    if (!Array.isArray(value.witnesses) || good.length !== listed.length) {
      changed = true;
      kept = entry.members.map(row => row.name === 'witnesses' ? { ...row, replacement: JSON.stringify(good) } : row);
    }
  }
  const passed = changed ? '{' + kept.map(row => `${row.nameText}:${row.replacement ?? raw(text, row.value)}`).join(',') + '}' : text.slice(entry.start, entry.end);

  const card = value.card && typeof value.card === 'object' ? value.card : {};
  const size = typeof value.size_bytes === 'number' && Number.isSafeInteger(value.size_bytes) ? value.size_bytes : 0;
  let source = '';
  try { const url = new URL(value.source || ''); if (url.protocol === 'https:' && !url.username && !url.password) source = url.href.slice(0, 2048); } catch { /* not a link */ }
  return { text: passed, view: {
    cid: value.cid, name: printable(value.name, 200), file: printable(value.file, 1024), sizeBytes: size,
    sha256: typeof value.sha256 === 'string' && HEX64.test(value.sha256) ? value.sha256.toLowerCase() : '',
    kind: printable(card.kind, 40), params: printable(card.params, 40), quant: printable(card.quant, 40), format: printable(card.format, 40),
    license: printable(card.license, 80), description: printable(card.description, 500), nsfw: card.nsfw === true,
    tags: Array.isArray(card.tags) ? card.tags.map(tag => printable(tag, 40)).filter(Boolean).slice(0, 16) : [],
    source, claimsVerified: value.verified === true, btih: typeof value.btih === 'string' && HEX40.test(value.btih) ? value.btih.toLowerCase() : '',
    upstream: printable(value.upstream, 64),
    publisher: { signed, key: signer, identity, delegated: signed && identity !== signer,
      name: signed ? printable(identity !== signer ? value.delegation?.user_name : value.pub_name, 64) : '' },
    witnesses: [...new Set(witnesses.map(witness => witness.identity.toLowerCase()))].length,
  } };
}

/* ── One announcement ──────────────────────────────────────────────────────── */
/** Read a gossip message. `from` is the peer libp2p authenticated for it.
 * Returns null when the message is unreadable or is not that peer's own
 * announcement; otherwise what the peer said, rebuilt under the limits. */
export function readAnnouncement(bytes, from) {
  if (!Buffer.isBuffer(bytes) || bytes.length > LIMITS.messageBytes || typeof from !== 'string' || !PEER.test(from)) return null;
  let text, top;
  try { text = utf8.decode(bytes); top = document(text, false); } catch { return null; }
  if (top.kind !== 'object' || stringOf(text, member(top, 'peer_id')) !== from) return null;
  const version = member(top, 'v');
  if (version?.kind !== 'int' || raw(text, version) !== '1') return null;
  const list = member(top, 'models'), models = new Map();
  if (list?.kind === 'array') {
    for (const item of read(text, list.start, false).items.slice(0, LIMITS.models)) {
      const entry = readEntry(raw(text, item));
      if (entry && !models.has(entry.view.cid)) models.set(entry.view.cid, entry);
    }
  }
  let label = '';
  try { label = printable(stringOf(text, member(top, 'label')), LIMITS.label); } catch { /* a label that cannot be read is left out */ }
  let key = '';
  try {
    const orbKey = stringOf(text, member(top, 'orb_key')), orbSig = stringOf(text, member(top, 'orb_sig'));
    if (verifyPeerBinding({ orbKey, peerId: from, orbSig })) key = orbKey.toLowerCase();
  } catch { /* an unreadable binding is no binding */ }
  return { peerId: from, label, key, models };
}

/** What every peer said, under this node's own receive times. */
export class ModelIndex {
  constructor() { this.peers = new Map(); this.bytes = 0; }
  drop(id) { const peer = this.peers.get(id); if (peer) { this.bytes -= peer.bytes; this.peers.delete(id); } }
  /** Returns true when the message was this peer's readable announcement. */
  accept(bytes, from, now) {
    // One peer is read at most once every few seconds, before any parsing:
    // a megabyte of entries to verify is not free.
    const known = this.peers.get(from);
    if (known && now - known.receivedAt < LIMITS.minIntervalMs) return false;
    const said = readAnnouncement(bytes, from);
    if (!said) return false;
    const size = [...said.models.values()].reduce((sum, entry) => sum + entry.text.length, 256);
    this.drop(from);
    // Bounded by peers and by memory; the peers heard longest ago go first.
    while (this.peers.size && (this.peers.size >= LIMITS.peers || this.bytes + size > LIMITS.indexBytes)) this.drop(this.peers.keys().next().value);
    this.peers.set(from, { ...said, bytes: size, receivedAt: now }); this.bytes += size;
    return true;
  }
  prune(now) { for (const [id, peer] of this.peers) if (now - peer.receivedAt > LIMITS.silenceMs) this.drop(id); }
  /** The entry text to pass on for a CID this node now shares too: the
   * publisher's own signed entry when one was heard, else any. */
  entryFor(cid) {
    let fallback = null;
    for (const peer of this.peers.values()) {
      const entry = peer.models.get(cid);
      if (!entry) continue;
      if (entry.view.publisher.signed) return entry.text;
      fallback ||= entry.text;
    }
    return fallback;
  }
  /** One row per CID. A host is a model's origin seeder when its binding
   * verified for the key that signed the entry. */
  list(now) {
    this.prune(now);
    const rows = new Map();
    for (const peer of this.peers.values()) {
      for (const { view } of peer.models.values()) {
        let row = rows.get(view.cid);
        if (!row || (!row.publisher.signed && view.publisher.signed)) { row = { ...view, peers: row?.peers || 0, originSeeder: row?.originSeeder || false }; rows.set(view.cid, row); }
        row.peers++; row.btih ||= view.btih; row.witnesses = Math.max(row.witnesses, view.witnesses);
        if (view.publisher.signed && peer.key && peer.key === view.publisher.key) row.originSeeder = true;
      }
    }
    return [...rows.values()];
  }
  search(query, now, limit = 50) {
    const terms = String(query || '').normalize('NFKC').toLowerCase().trim().split(/\s+/).filter(Boolean).slice(0, 8);
    const rows = this.list(now).filter(row => {
      const text = [row.name, row.file, row.kind, row.params, row.quant, row.format, row.license, row.description, row.publisher.name, row.cid, ...row.tags].join(' ').normalize('NFKC').toLowerCase();
      return terms.every(term => text.includes(term));
    });
    rows.sort((a, b) => Number(b.publisher.signed) - Number(a.publisher.signed) || b.peers - a.peers || a.name.localeCompare(b.name));
    return rows.slice(0, Math.max(1, Math.min(200, limit)));
  }
  counts(now) { this.prune(now); return { peers: this.peers.size, models: new Set([...this.peers.values()].flatMap(peer => [...peer.models.keys()])).size }; }
}

/* ── What this node says ───────────────────────────────────────────────────── */
/** An entry for a collection this node originated. Every field is typed as
 * the protocol requires, because receivers drop an entry with one wrong type. */
export function ownEntry({ cid, name, file = '', sizeBytes = 0, sha256 = '', addedAtMs = 0, btih = '', peerId = '', label = '', publication = null }) {
  if (!CID.test(cid || '') || typeof name !== 'string' || !name.trim()) throw new Error('An entry needs a CID and a name.');
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0 || !Number.isSafeInteger(addedAtMs) || addedAtMs < 0) throw new Error('Invalid entry size or time.');
  const entry = { cid, name, file: String(file), size_bytes: sizeBytes, sha256: HEX64.test(sha256) ? sha256.toLowerCase() : '', card: {}, added_at_ms: addedAtMs,
    origin_id: String(peerId), origin_label: String(label), verified: false, source: '' };
  if (publication) Object.assign(entry, { pub_key: publication.pubKey, pub_name: publication.pubName, pub_sig: publication.pubSig });
  if (HEX40.test(btih)) entry.btih = btih.toLowerCase();
  const text = JSON.stringify(entry);
  return readEntry(text) ? text : (() => { throw new Error('This collection cannot be announced.'); })();
}

/** Add this node's torrent to an entry that names none. Nothing else changes. */
export function withBtih(text, btih) {
  if (!HEX40.test(btih || '')) return text;
  let entry;
  try { entry = document(text, true); } catch { return text; }
  if (entry.kind !== 'object' || member(entry, 'btih') || !entry.members.length) return text;
  const added = text.slice(entry.start, entry.end - 1).trimEnd() + `,"btih":"${btih.toLowerCase()}"}`;
  return Buffer.byteLength(added) <= LIMITS.entryBytes && readEntry(added) ? added : text;
}

/** The announcement text, under the size limit. Entries are already-checked
 * texts; ones that do not fit are left out from the end. */
export function buildAnnouncement({ peerId, label = '', entries = [], binding = null, now }) {
  if (!PEER.test(peerId || '') || !Number.isSafeInteger(now)) throw new Error('Invalid announcement.');
  const head = { v: 1, peer_id: peerId, label: printable(label, LIMITS.label), addrs: [], seen: [], updated_ms: now };
  const tail = { starred: [], ...(binding && HEX64.test(binding.orbKey || '') && typeof binding.orbSig === 'string' ? { orb_key: binding.orbKey.toLowerCase(), orb_sig: binding.orbSig } : {}) };
  const open = JSON.stringify(head).slice(0, -1) + ',"models":[', close = '],' + JSON.stringify(tail).slice(1);
  const kept = [];
  let size = Buffer.byteLength(open) + Buffer.byteLength(close);
  for (const text of entries.slice(0, LIMITS.models)) {
    const bytes = Buffer.byteLength(text) + 1;
    if (bytes > LIMITS.entryBytes || size + bytes > LIMITS.announcementBytes) continue;
    kept.push(text); size += bytes;
  }
  return open + kept.join(',') + close;
}

/** Topic names and payloads are multibase base64url on Kubo's HTTP RPC. */
export const multibase = value => 'u' + Buffer.from(value).toString('base64url');
export function unmultibase(value) {
  if (typeof value !== 'string' || value[0] !== 'u' || !/^[A-Za-z0-9_-]*$/.test(value.slice(1))) throw new Error('Unsupported encoding.');
  return Buffer.from(value.slice(1), 'base64url');
}

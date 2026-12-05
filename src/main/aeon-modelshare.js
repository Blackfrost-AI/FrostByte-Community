/** Joins the AEON Model Share index over the app's own Kubo nodes (protocol
 * section 5). Two separate things, both off unless the user turned them on:
 *
 *  - listening: the receive node, which never serves blocks, subscribes to the
 *    topic and keeps what other nodes announce, so their models can be found;
 *  - announcing: the publisher node says which collections it is serving, and
 *    only while it is serving something.
 *
 * Nothing here downloads, shares or publishes a file. An announcement is a
 * hint; a download is still reviewed, and still held to its origin statement.
 */
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { LIMITS, ModelIndex, RENDEZVOUS_BLOCK, RENDEZVOUS_CID, TOPIC, buildAnnouncement, multibase, ownEntry, unmultibase, withBtih } from './aeon-index.js';

const MAX_LINE = 2 * 1024 * 1024; // a 1 MiB message, base64 encoded, with its envelope

/** Rejects when `signal` aborts. A long-lived request is raced against this
 * directly: an abort passed down through a combined signal does not reliably
 * end a streaming answer that has been open for a while. */
function whenAborted(signal) {
  const stopped = new Promise((_, reject) => {
    if (signal.aborted) reject(new Error('Stopped.')); else signal.addEventListener('abort', () => reject(new Error('Stopped.')), { once: true });
  });
  stopped.catch(() => {});
  return stopped;
}
/** Newline-delimited JSON from a streaming RPC answer, one bounded line at a
 * time, until the answer ends or `stopped` rejects. */
async function* lines(body, stopped) {
  const reader = body.getReader(), decoder = new TextDecoder(); let pending = '';
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), stopped]);
      if (next.done) break;
      pending += decoder.decode(next.value, { stream: true });
      for (let end = pending.indexOf('\n'); end >= 0; end = pending.indexOf('\n')) { yield pending.slice(0, end); pending = pending.slice(end + 1); }
      if (pending.length > MAX_LINE) throw new Error('Oversized message.');
    }
    if (pending.trim()) yield pending;
  } finally { reader.cancel().catch(() => {}); }
}
function multipart(bytes) {
  const boundary = 'frostbyte-' + randomUUID();
  return { headers: { 'Content-Type': 'multipart/form-data; boundary=' + boundary },
    body: Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="data"\r\nContent-Type: application/octet-stream\r\n\r\n`), bytes, Buffer.from(`\r\n--${boundary}--\r\n`)]) };
}

const servedKey = rows => rows.map(row => `${row.cid} ${row.btih || ''}`).sort().join('\n');

export class ModelShare {
  /**
   * `transfers` is the app's IpfsTransfers (its receive and publisher nodes).
   * `collections()` lists what is being served now, as
   * `{ cid, name, file, sizeBytes, sha256, addedAtMs, btih }`.
   * `binding(peerId)` returns `{ orbKey, orbSig }` or null; `label()` a device name.
   */
  constructor({ transfers, collections = async () => [], binding = async () => null, label = () => '', now = Date.now, announceMs = 60_000, discoverMs = 5 * 60_000 }) {
    Object.assign(this, { transfers, collections, binding, label, now, announceMs, discoverMs });
    this.index = new ModelIndex();
    this.listening = false; this.announcing = false; this.stopped = false;
    this.listenLoop = null; this.listenAbort = null; this.announceTimer = null; this.announceBusy = false;
    this.peerIds = new Map(); this.lastAnnounced = 0; this.lastDiscovery = new Map(); this.error = '';
    this.saidKey = ''; this.changeTimer = null;
  }
  get reader() { return this.transfers.reader; }
  get publisher() { return this.transfers.publisher; }
  status() { return { listening: this.listening, announcing: this.announcing, ...this.index.counts(this.now()), announced: this.lastAnnounced, error: this.error }; }
  search(query, limit) { return this.listening ? this.index.search(query, this.now(), limit) : []; }

  async peerId(node) {
    if (!this.peerIds.has(node)) this.peerIds.set(node, (await node.json('id', {}, { timeout: 5000 })).ID);
    return this.peerIds.get(node);
  }
  /** Dial the nodes that provide the rendezvous block. Best effort. */
  async discover(node) {
    if (this.now() - (this.lastDiscovery.get(node) || 0) < this.discoverMs) return;
    this.lastDiscovery.set(node, this.now());
    try {
      const self = await this.peerId(node), found = new Set();
      const limit = AbortSignal.timeout(60_000), stopped = whenAborted(limit);
      const response = await Promise.race([node.request('routing/findprovs', { arg: RENDEZVOUS_CID, 'num-providers': 50 }, { signal: limit, timeout: 60_000 }), stopped]);
      for await (const line of lines(response.body, stopped)) {
        let event; try { event = JSON.parse(line); } catch { continue; }
        for (const peer of event?.Type === 4 && Array.isArray(event.Responses) ? event.Responses : []) if (typeof peer?.ID === 'string' && /^[A-Za-z0-9]{32,128}$/.test(peer.ID) && peer.ID !== self) found.add(peer.ID);
      }
      await Promise.allSettled([...found].slice(0, 50).map(id => node.json('swarm/connect', { arg: '/p2p/' + id }, { timeout: 15_000 })));
    } catch { /* no routing (offline, isolated) is not an error worth showing */ }
  }

  /* ── Listening ─────────────────────────────────────────────────────────── */
  async setListening(enabled) {
    if (enabled === this.listening) return;
    if (this.transfers.running.size) throw new Error('Pause IPFS downloads before changing this, because the IPFS download node has to restart.');
    this.listening = enabled; this.reader.gossip = enabled;
    this.listenAbort?.abort(); await this.listenLoop;
    this.peerIds.delete(this.reader);
    if (this.reader.child) await this.reader.stop();
    if (!enabled) { this.index = new ModelIndex(); return; }
    this.listenAbort = new AbortController();
    this.listenLoop = this.listen(this.listenAbort.signal);
  }
  async listen(signal) {
    let wait = 1000;
    const stopped = whenAborted(signal);
    while (!signal.aborted && !this.stopped) {
      try {
        await this.reader.ensure();
        if (!this.reader.started?.gossip) throw new Error('The IPFS download node is running without the index. Restart FrostByte.');
        // Kubo answers a subscription only when its first message arrives, so
        // finding the other nodes cannot wait for that answer.
        this.error = ''; void this.discover(this.reader);
        const asked = this.reader.request('pubsub/sub', { arg: multibase(TOPIC) }, { signal, timeout: 24 * 60 * 60_000 });
        asked.then(late => { if (signal.aborted) late.body?.cancel().catch(() => {}); }, () => {});
        const response = await Promise.race([asked, stopped]);
        wait = 1000;
        for await (const line of lines(response.body, stopped)) {
          let message; try { message = JSON.parse(line); } catch { continue; }
          // `from` is the peer libp2p authenticated; the announcement must name the same peer.
          // This computer's own publisher is not a discovery.
          if (typeof message?.from !== 'string' || message.from === this.peerIds.get(this.publisher)) continue;
          try { this.index.accept(unmultibase(message.data), message.from, this.now()); } catch { /* one unreadable message */ }
        }
      } catch (error) { if (!signal.aborted) this.error = String(error.message || error).slice(0, 300); }
      if (signal.aborted) break;
      await delay(wait, undefined, { signal }).catch(() => {}); wait = Math.min(60_000, wait * 2);
    }
  }

  /* ── Announcing ────────────────────────────────────────────────────────── */
  async setAnnouncing(enabled) {
    if (enabled === this.announcing) return;
    this.announcing = enabled; this.publisher.gossip = enabled;
    if (enabled) this.transfers.keepPins.add(RENDEZVOUS_CID); else this.transfers.keepPins.delete(RENDEZVOUS_CID);
    clearInterval(this.announceTimer); this.announceTimer = null;
    this.peerIds.delete(this.publisher); this.lastAnnounced = 0; this.saidKey = '';
    // The publisher restarts only if it is serving something; it picks the flag up then.
    await this.transfers.restartPublisher();
    if (!enabled) { if (this.publisher.url) await this.publisher.json('pin/rm', { arg: RENDEZVOUS_CID }, { timeout: 5000 }).catch(() => {}); return; }
    this.announceTimer = setInterval(() => { void this.announce(); }, this.announceMs); this.announceTimer.unref?.();
    void this.announce();
  }
  /** Something about sharing changed. Announce soon, but only if what is
   * served differs from what was last said: progress events are not news. */
  changed() {
    if (!this.announcing || this.changeTimer || this.stopped) return;
    this.changeTimer = setTimeout(async () => {
      this.changeTimer = null;
      try { if (servedKey(await this.collections()) !== this.saidKey) await this.announce(); } catch { /* the next interval announces */ }
    }, 1500);
    this.changeTimer.unref?.();
  }
  /** Say what this node is serving. Does nothing unless the publisher is up. */
  async announce() {
    const node = this.publisher;
    if (!this.announcing || this.announceBusy || this.stopped || !node.url || !node.publishing || !node.started?.gossip) return false;
    this.announceBusy = true;
    try {
      const peerId = await this.peerId(node), served = await this.collections();
      if (!served.length) { this.saidKey = ''; return false; }
      // The rendezvous block is how other nodes find this one.
      const block = multipart(Buffer.from(RENDEZVOUS_BLOCK));
      const added = await node.json('add', { pin: true, 'cid-version': 1, 'raw-leaves': true, hash: 'sha2-256' }, { ...block, timeout: 15_000 });
      if (added.Hash !== RENDEZVOUS_CID) throw new Error('The rendezvous block did not get its protocol CID.');
      void this.discover(node);
      const label = this.label(), entries = [];
      for (const row of served.slice(0, LIMITS.models)) {
        try {
          // A model someone else published is passed on as its publisher said it.
          // Anything else is described plainly and unsigned: serving a file is not a claim to have made it.
          const heard = this.index.entryFor(row.cid);
          entries.push(heard ? withBtih(heard, row.btih) : ownEntry({ ...row, peerId, label }));
        } catch { /* a collection that cannot be described is left out */ }
      }
      const text = buildAnnouncement({ peerId, label, entries, binding: await this.binding(peerId).catch(() => null), now: this.now() });
      const message = multipart(Buffer.from(text));
      const response = await node.request('pubsub/pub', { arg: multibase(TOPIC) }, { ...message, timeout: 15_000 });
      await response.body?.cancel();
      this.lastAnnounced = entries.length; this.error = ''; this.saidKey = servedKey(served);
      return true;
    } catch (error) { this.error = String(error.message || error).slice(0, 300); return false; }
    finally { this.announceBusy = false; }
  }
  async close() {
    this.stopped = true; clearInterval(this.announceTimer); clearTimeout(this.changeTimer); this.listenAbort?.abort();
    await this.listenLoop?.catch(() => {});
  }
}

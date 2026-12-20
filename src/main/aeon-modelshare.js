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
import { assertNetworkWorkAllowed, networkWorkBlocked, subscribeNetworkWorkTransitions } from './torrent-policy.js';
import { ensureWithOwnership } from './ipfs-runtime.js';

const MAX_LINE = 2 * 1024 * 1024; // a 1 MiB message, base64 encoded, with its envelope
const GATE_POLL_MS = 25;
const stoppedError = () => Object.assign(new Error('Stopped.'), { name: 'AbortError' });

/** Rejects when `signal` aborts. A long-lived request is raced against this
 * directly: an abort passed down through a combined signal does not reliably
 * end a streaming answer that has been open for a while. */
function whenAborted(signal) {
  const stopped = new Promise((_, reject) => {
    if (signal.aborted) reject(stoppedError()); else signal.addEventListener('abort', () => reject(stoppedError()), { once: true });
  });
  stopped.catch(() => {});
  return stopped;
}
function cancelResponse(response) {
  try { Promise.resolve(response?.body?.cancel()).catch(() => {}); } catch { /* already cancelled */ }
}
function cancelOperation(operation) {
  if (!operation || operation.interrupted) return;
  operation.interrupted = true;
  operation.controller.abort();
  const reader = operation.bodyReader;
  operation.bodyReader = null;
  try { Promise.resolve(reader?.cancel()).catch(() => {}); } catch { /* already cancelled */ }
  cancelResponse(operation.response);
}
/** Newline-delimited JSON from a streaming RPC answer, one bounded line at a
 * time, until the answer ends or `stopped` rejects. The actual reader is
 * registered so gate cleanup need not wait for a pending read to settle. */
async function* lines(body, stopped, operation = null) {
  const reader = body.getReader(), decoder = new TextDecoder(); let pending = '';
  if (operation) operation.bodyReader = reader;
  try {
    for (;;) {
      if (networkWorkBlocked() || operation?.interrupted) return;
      const next = await Promise.race([reader.read(), stopped]);
      if (networkWorkBlocked() || operation?.interrupted) return;
      if (next.done) break;
      pending += decoder.decode(next.value, { stream: true });
      for (let end = pending.indexOf('\n'); end >= 0; end = pending.indexOf('\n')) { yield pending.slice(0, end); pending = pending.slice(end + 1); }
      if (pending.length > MAX_LINE) throw new Error('Oversized message.');
    }
    if (pending.trim()) yield pending;
  } finally {
    if (operation?.bodyReader === reader) operation.bodyReader = null;
    try { await reader.cancel(); } catch { /* local cleanup is best effort */ }
  }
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
  constructor({ transfers, collections = async () => [], binding = async () => null, label = () => '', now = Date.now, announceMs = 60_000, discoverMs = 5 * 60_000, durableIntent = null }) {
    Object.assign(this, { transfers, collections, binding, label, now, announceMs, discoverMs, durableIntent });
    this.index = new ModelIndex();
    // Intent survives a gate interruption; these two flags describe actual work.
    this.listenIntent = false; this.listening = false;
    this.announceIntent = false; this.announceActive = false; this.stopped = false;
    this.listenLoop = null; this.listenSupervisor = null; this.listenOperation = null; this.listenAbort = null;
    this.listenRetryAt = 0; this.ownedReaderChild = null; this.listenRetirement = null; this.listenOverride = null;
    this.announceTimer = null; this.announceBusy = false; this.announceOperation = null; this.announceOverride = null;
    this.announceGeneration = 0; this.announceGateInterrupted = false; this.announceRecoveryBusy = false;
    this.announceRecoveryAt = 0; this.announceRecoveryFailures = 0;
    this.gateTimer = null; this.intentSyncTail = Promise.resolve(); this.transitionSync = null; this.lastDurableIntent = null; this.durableFault = false;
    this.peerIds = new Map(); this.lastAnnounced = 0; this.lastDiscovery = new Map(); this.error = '';
    this.saidKey = ''; this.changeTimer = null;
    if (this.durableIntent) {
      this.unsubscribeNetwork = subscribeNetworkWorkTransitions(transition => this.networkTransition(transition));
      this.ensureGateTimer();
    }
  }
  get reader() { return this.transfers.reader; }
  get publisher() { return this.transfers.publisher; }
  // Older callers/tests used this property as the enable switch. Keep it as an
  // intent alias while status() reports actual announcing separately.
  get announcing() { return this.announceIntent; }
  set announcing(value) { this.announceIntent = Boolean(value); if (!value) this.announceActive = false; }
  status() { this.syncAnnouncing(); return { listening: this.listening, announcing: this.announceActive, ...this.index.counts(this.now()), announced: this.lastAnnounced, error: this.error }; }
  search(query, limit) { return this.listening ? this.index.search(query, this.now(), limit) : []; }

  operation(signal) {
    const controller = new AbortController();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', () => controller.abort(), { once: true });
    }
    const result = { controller, signal: controller.signal, stopped: whenAborted(controller.signal), interrupted: false, bodyReader: null, response: null, joinedAttempt: null };
    return result;
  }
  ensureGateTimer() {
    if (this.gateTimer || this.stopped) return;
    // Explicit policy publications are synchronous. This unref'd poll is only
    // a fallback for provider closures which change without a publication.
    this.gateTimer = setInterval(() => { void this.syncNetworkIntent(); }, GATE_POLL_MS);
    this.gateTimer.unref?.();
  }
  clearGateTimer() {
    if (this.durableIntent) return;
    if (!this.listenIntent && !this.announceIntent && this.gateTimer) { clearInterval(this.gateTimer); this.gateTimer = null; }
  }
  networkTransition(transition) {
    if (this.stopped) return;
    // Cancellation and actual-status clearing happen before the first await in
    // the caller's settings/policy path, not after a queued reconciliation.
    if (transition.blocked) this.interruptForGate();
    return this.syncNetworkIntent({ transition: true });
  }
  interruptForGate() {
    if (this.listenIntent) this.interruptListening(this.listenOperation, false);
    if (this.announceIntent && !this.announceGateInterrupted) this.interruptAnnouncing(true);
  }
  recoverAnnouncing() {
    if (this.stopped || networkWorkBlocked() || this.durableFault || !this.announceIntent || !this.announceGateInterrupted || this.announceRecoveryBusy || Date.now() < this.announceRecoveryAt) return;
    const generation = this.announceGeneration;
    this.announceGateInterrupted = false; this.announceRecoveryBusy = true;
    void this.restartAndAnnounce(generation, true).then(() => { this.announceRecoveryFailures = 0; }).catch(error => {
      if (generation === this.announceGeneration && this.announceIntent && !this.stopped) {
        this.error = String(error.message || error).slice(0, 300);
        this.announceGateInterrupted = true;
        this.announceRecoveryAt = Date.now() + Math.min(30_000, 1000 * 2 ** this.announceRecoveryFailures++);
      }
    }).finally(() => { this.announceRecoveryBusy = false; });
  }
  readDurableIntent() {
    if (!this.durableIntent) return null;
    const value = this.durableIntent();
    return { listen: value?.listen === true, announce: value?.announce === true };
  }
  rememberExplicitDisable(kind) {
    if (!this.durableIntent) return;
    let durableValue;
    try { durableValue = this.readDurableIntent()?.[kind]; } catch { durableValue = undefined; }
    this[`${kind}Override`] = { durableValue };
  }
  syncNetworkIntent({ transition = false } = {}) {
    if (!transition && this.transitionSync) return this.transitionSync;
    const work = this.intentSyncTail.then(() => this.reconcileNetworkIntent());
    this.intentSyncTail = work.catch(() => {});
    if (transition) {
      this.transitionSync = work;
      const clear = () => { if (this.transitionSync === work) this.transitionSync = null; };
      work.then(clear, clear);
    }
    return work;
  }
  async reconcileNetworkIntent() {
    if (this.stopped) return;
    let desired = null;
    if (this.durableIntent) {
      try { desired = this.readDurableIntent(); this.lastDurableIntent = desired; this.durableFault = false; }
      catch {
        // Unknown saved intent latches fail-closed until a successful read.
        this.durableFault = true;
        this.interruptForGate();
        if (this.announceIntent) this.announceGateInterrupted = true;
        return;
      }
    }
    if (desired) {
      for (const kind of ['listen', 'announce']) {
        const override = this[`${kind}Override`];
        if (override) {
          if (override.durableValue === undefined) {
            // An explicit disable made while durable state was unknown remains
            // until a proven durable false or an explicit user enable.
            if (desired[kind] === false) this[`${kind}Override`] = null;
            else continue;
          } else if (desired[kind] === true && override.durableValue === true) continue;
          else if (desired[kind] !== override.durableValue) this[`${kind}Override`] = null;
        }
        if (this.stopped || this.durableFault) return;
        if (kind === 'listen') await this.setListening(desired.listen, { durable: true });
        else await this.setAnnouncing(desired.announce, { durable: true });
        if (this.stopped || this.durableFault) return;
      }
    }
    if (networkWorkBlocked()) this.interruptForGate();
    else this.recoverAnnouncing();
  }

  async peerId(node, signal = null) {
    if (networkWorkBlocked() || signal?.aborted) return null;
    const stopped = signal ? whenAborted(signal) : null;
    if (!this.peerIds.has(node)) {
      const request = node.json('id', {}, { timeout: 5000, ...(signal ? { signal } : {}) });
      const id = (await (stopped ? Promise.race([request, stopped]) : request)).ID;
      if (networkWorkBlocked() || signal?.aborted) return null;
      this.peerIds.set(node, id);
    }
    return networkWorkBlocked() || signal?.aborted ? null : this.peerIds.get(node);
  }
  /** Dial the nodes that provide the rendezvous block. Best effort. */
  async discover(node, signal = null) {
    // A deferred attempt must not consume the discovery throttle.
    if (networkWorkBlocked() || signal?.aborted) return false;
    if (this.now() - (this.lastDiscovery.get(node) || 0) < this.discoverMs) return;
    this.lastDiscovery.set(node, this.now());
    try {
      const self = await this.peerId(node, signal), found = new Set();
      if (!self || networkWorkBlocked() || signal?.aborted) { this.lastDiscovery.delete(node); return false; }
      const timeout = AbortSignal.timeout(60_000);
      const limit = signal ? AbortSignal.any([timeout, signal]) : timeout, stopped = whenAborted(limit);
      if (networkWorkBlocked() || limit.aborted) { this.lastDiscovery.delete(node); return false; }
      const response = await Promise.race([node.request('routing/findprovs', { arg: RENDEZVOUS_CID, 'num-providers': 50 }, { signal: limit, timeout: 60_000 }), stopped]);
      if (networkWorkBlocked() || limit.aborted) { cancelResponse(response); this.lastDiscovery.delete(node); return false; }
      for await (const line of lines(response.body, stopped)) {
        let event; try { event = JSON.parse(line); } catch { continue; }
        for (const peer of event?.Type === 4 && Array.isArray(event.Responses) ? event.Responses : []) if (typeof peer?.ID === 'string' && /^[A-Za-z0-9]{32,128}$/.test(peer.ID) && peer.ID !== self) found.add(peer.ID);
      }
      if (networkWorkBlocked() || limit.aborted) { this.lastDiscovery.delete(node); return false; }
      await Promise.allSettled([...found].slice(0, 50).map(id => networkWorkBlocked() || limit.aborted ? null : node.json('swarm/connect', { arg: '/p2p/' + id }, { signal: limit, timeout: 15_000 })));
    } catch { /* no routing (offline, isolated) is not an error worth showing */ }
  }

  /* ── Listening ─────────────────────────────────────────────────────────── */
  assertListening(operation) {
    if (this.listenOperation !== operation || operation.interrupted || operation.signal.aborted || this.stopped || !this.listenIntent) throw stoppedError();
    if (networkWorkBlocked() || this.durableFault) { this.interruptListening(operation, false); throw stoppedError(); }
  }
  async awaitListening(operation, promise) {
    const value = await Promise.race([promise, operation.stopped]);
    this.assertListening(operation);
    return value;
  }
  interruptListening(operation = this.listenOperation, force = false) {
    // Repeated gate observations are idempotent, but an explicit disable after
    // an earlier gate interruption must still perform the legacy full stop.
    if (operation?.interrupted && !force) return operation;
    const node = this.reader;
    const owned = Boolean(operation?.ownsNode || (!operation && this.ownedReaderChild && node.child === this.ownedReaderChild));
    if (operation) cancelOperation(operation);
    if (this.listenOperation === operation || !operation) {
      this.listening = false;
      this.index = new ModelIndex();
      this.peerIds.delete(node); this.lastDiscovery.delete(node);
    }
    this.listenRetryAt = 0;
    if (!operation) {
      if ((owned || force) && (node.child || node.url)) {
        const attempt = [node.startingAttempt, node.activeAttempt].find(candidate => candidate?.child === this.ownedReaderChild) || null;
        const options = force ? {} : { child: this.ownedReaderChild, attempt };
        const stopping = Promise.resolve(node.stop(options));
        stopping.catch(() => {});
        this.listenRetirement = Promise.allSettled([this.listenRetirement || Promise.resolve(), stopping]).then(() => {});
      }
      return null;
    }
    const clean = () => {
      // The operation's own ensure attempt supersedes an older snapshot. Never
      // rediscover a child from mutable node state in this deferred callback.
      const attempt = operation.ensurePromise?.attempt || operation.ownedAttempt || null;
      const child = attempt ? attempt.child : operation.ownedChild || null;
      // Joining a pre-existing healthy reader does not transfer ownership of
      // that shared attempt. Gate cleanup must leave it running and authorized.
      if (!owned && !force && operation.joinedAttempt && attempt === operation.joinedAttempt) return Promise.resolve();
      // A caller which initially joined another start becomes the owner if that
      // start fails and its own serialized attempt subsequently creates a child.
      if (!owned && !force && !attempt?.child) return Promise.resolve();
      // Publication-time capture can be invalidated by an outside assignment.
      // Unknown ownership fails closed; no deferred mutable-state fallback.
      if (operation.legacyConflict) return Promise.resolve();
      if (!force && attempt?.synthetic && !child) {
        // Legacy lightweight fakes need prompt local cleanup while their ensure
        // is pending. Once settled with no captured child, late cleanup is a
        // strict no-op and cannot clear a subsequently installed replacement.
        if (operation.ensureSettled) return Promise.resolve();
        return Promise.resolve(operation.legacyStop ? operation.legacyStop({ child: null, attempt }) : node.stop({ child: null, attempt }));
      }
      if (!force && !child && !(attempt?.controller && attempt?.signal)) return Promise.resolve();
      const options = force ? {} : { child, attempt };
      return Promise.resolve(operation.legacyStop ? operation.legacyStop(options) : node.stop(options));
    };
    // Stop now when ensure already exposed a daemon, then repeat after a late
    // ensure. A replacement generation waits for `retired`, so an old stop
    // cannot kill its newly started child.
    operation.stopPromise = clean();
    operation.stopPromise.catch(() => {});
    const ensurePending = Boolean(operation.ensurePromise && !operation.ensureSettled);
    const late = ensurePending ? Promise.allSettled([operation.ensurePromise]) : Promise.resolve();
    const prior = [this.listenRetirement, operation.retired].filter(Boolean);
    const previousRetirement = prior.length ? Promise.allSettled(prior).then(() => {}) : null;
    const retired = ensurePending ? late.then(clean, clean) : operation.stopPromise;
    operation.retired = previousRetirement ? Promise.allSettled([previousRetirement, retired]).then(() => {}) : retired;
    operation.retired.catch(() => {});
    this.listenRetirement = operation.retired;
    if (owned && !node.child && !node.url && !operation.ensurePromise) this.ownedReaderChild = null;
    return operation;
  }
  async setListening(enabled, { durable = false } = {}) {
    if (this.stopped) return;
    if (!durable) {
      if (enabled) this.listenOverride = null;
      else this.rememberExplicitDisable('listen');
    }
    if (enabled === this.listenIntent && (!durable || !enabled || this.listenSupervisor)) return;
    // Public enables retain the coded gate error. Durable reconciliation arms
    // true intent while blocked, but its supervisor cannot ensure or issue RPC.
    if (enabled && !durable) assertNetworkWorkAllowed();
    if (this.transfers.running.size) throw new Error('Pause IPFS downloads before changing this, because the IPFS download node has to restart.');
    this.listenIntent = enabled; this.reader.gossip = enabled;
    if (enabled && this.durableFault) { this.ensureGateTimer(); return; }
    if (!enabled) {
      this.listenSupervisor = null;
      const operation = this.listenOperation;
      this.interruptListening(operation, true);
      this.listening = false; this.index = new ModelIndex(); this.peerIds.delete(this.reader);
      // Prompt local disable: never await a potentially never-settling ensure.
      // The retained listenRetirement barrier gates every later generation.
      if (operation) await operation.stopPromise;
      else if (this.reader.child || this.reader.url) {
        const stopping = Promise.resolve(this.reader.stop());
        this.listenRetirement = Promise.allSettled([this.listenRetirement || Promise.resolve(), stopping]).then(() => {});
        await stopping;
      }
      this.clearGateTimer();
      return;
    }
    this.ensureGateTimer();
    if (this.listenSupervisor) return;
    const supervisor = {}; this.listenSupervisor = supervisor;
    this.listenLoop = this.superviseListening(supervisor);
    this.listenLoop.catch(() => {});
  }
  async superviseListening(supervisor) {
    let wait = 1000;
    while (this.listenSupervisor === supervisor && this.listenIntent && !this.stopped) {
      if (networkWorkBlocked()) { await delay(GATE_POLL_MS); continue; }
      const retirement = this.listenRetirement;
      if (this.durableFault) { await delay(GATE_POLL_MS); continue; }
      if (retirement) {
        await retirement.catch(() => {});
        if (this.listenRetirement === retirement) this.listenRetirement = null;
        if (this.listenSupervisor !== supervisor || !this.listenIntent || this.stopped) return;
        continue; // A gate which reopened during retirement is handled at loop top.
      }
      const previous = this.listenOperation;
      if (previous?.interrupted) {
        await previous.retired.catch(() => {});
        if (this.listenOperation === previous) { this.listenOperation = null; this.listenAbort = null; }
        this.ownedReaderChild = null; this.listenRetryAt = 0;
        continue;
      }
      if (Date.now() < this.listenRetryAt) { await delay(Math.min(GATE_POLL_MS, this.listenRetryAt - Date.now())); continue; }
      if (this.ownedReaderChild && this.reader.child !== this.ownedReaderChild) this.ownedReaderChild = null;
      const operation = this.operation(); operation.ownsNode = Boolean(this.ownedReaderChild ? this.reader.child === this.ownedReaderChild : !this.reader.child && !this.reader.url && !this.reader.starting);
      operation.generation = Symbol('listen');
      this.listenOperation = operation; this.listenAbort = operation.controller;
      try { await this.listen(operation); wait = 1000; }
      catch (error) {
        if (!operation.interrupted && !networkWorkBlocked() && this.listenOperation === operation) this.error = String(error.message || error).slice(0, 300);
        wait = Math.min(60_000, wait * 2);
      }
      operation.completed = true;
      if (this.listenOperation === operation && !operation.interrupted) this.listening = false;
      this.listenRetryAt = operation.interrupted ? 0 : Date.now() + wait;
    }
  }
  async listen(operation) {
    const signal = operation.signal, node = this.reader;
    this.assertListening(operation);
    const healthy = !operation.ownsNode && typeof node.healthyAttempt === 'function' ? node.healthyAttempt() : null;
    operation.joinedAttempt = healthy && healthy !== true ? healthy : null;
    let ensuring;
    try { ensuring = ensureWithOwnership(node, { signal }, operation, operation.ownsNode); }
    catch (error) { ensuring = Promise.reject(error); }
    operation.ensurePromise = ensuring;
    if (operation.ownsNode) operation.ownedAttempt = ensuring.attempt || operation.ownedAttempt || null;
    ensuring.then(() => {
      operation.ensureSettled = true;
      const ownedChild = operation.ownedAttempt?.child || null;
      if (operation.ownsNode && ownedChild) { operation.ownedChild = ownedChild; this.ownedReaderChild = ownedChild; }
      if (operation.interrupted) return operation.retired;
    }, () => { operation.ensureSettled = true; }).catch(() => {});
    await this.awaitListening(operation, ensuring);
    if (!node.started?.gossip) throw new Error('The IPFS download node is running without the index. Restart FrostByte.');
    const ownedChild = operation.ownedAttempt?.child || null;
    if (operation.ownsNode && ownedChild) { operation.ownedChild = ownedChild; this.ownedReaderChild = ownedChild; }
    // Kubo can withhold the subscription response until its first message;
    // actual listening starts once the daemon is ready to subscribe.
    this.listening = true; this.error = '';
    void this.discover(node, signal).catch(() => {});
    this.assertListening(operation);
    const asked = node.request('pubsub/sub', { arg: multibase(TOPIC) }, { signal, timeout: 24 * 60 * 60_000 });
    operation.askedPromise = asked;
    asked.then(late => {
      operation.response = late;
      if (operation.interrupted || signal.aborted || networkWorkBlocked()) cancelResponse(late);
    }, () => {});
    const response = await this.awaitListening(operation, asked);
    operation.response = response;
    for await (const line of lines(response.body, operation.stopped, operation)) {
      this.assertListening(operation);
      let message; try { message = JSON.parse(line); } catch { continue; }
      // `from` is the peer libp2p authenticated; the announcement must name the same peer.
      // This computer's own publisher is not a discovery.
      if (typeof message?.from !== 'string' || message.from === this.peerIds.get(this.publisher)) continue;
      try { this.index.accept(unmultibase(message.data), message.from, this.now()); } catch { /* one unreadable message */ }
    }
    this.assertListening(operation);
  }

  /* ── Announcing ────────────────────────────────────────────────────────── */
  syncAnnouncing() {
    this.announceActive = Boolean(this.announceIntent && !this.stopped && !networkWorkBlocked() && this.publisher.url && this.publisher.publishing && this.publisher.started?.gossip);
    if (!this.announceActive) this.lastAnnounced = 0;
    return this.announceActive;
  }
  interruptAnnouncing(retry) {
    const operation = this.announceOperation;
    if (operation) { cancelOperation(operation); if (this.announceOperation === operation) { this.announceOperation = null; this.announceBusy = false; } }
    this.announceGeneration++;
    this.announceActive = false; this.lastAnnounced = 0; this.saidKey = '';
    this.peerIds.delete(this.publisher);
    if (retry && this.announceIntent && !this.stopped) {
      this.announceGateInterrupted = true;
      // Publisher teardown stays serialized and preserves durable share rows.
      try { Promise.resolve(this.transfers.interruptPublisher?.()).catch(() => {}); } catch { /* best-effort local teardown */ }
    }
  }
  async restartAndAnnounce(generation, recovery) {
    await this.transfers.restartPublisher(recovery ? { recovery: true } : undefined);
    if (generation !== this.announceGeneration || !this.announceIntent || this.stopped || networkWorkBlocked()) return false;
    if (!this.syncAnnouncing()) return false;
    return this.announce();
  }
  async setAnnouncing(enabled, { durable = false } = {}) {
    if (this.stopped) return;
    if (!durable) {
      if (enabled) this.announceOverride = null;
      else this.rememberExplicitDisable('announce');
    }
    if (enabled === this.announceIntent) {
      if (durable && enabled && !networkWorkBlocked() && this.announceGateInterrupted) {
        this.transfers.keepPins.add(RENDEZVOUS_CID);
        if (!this.announceTimer) {
          this.announceTimer = setInterval(() => { void this.announce().catch(() => {}); }, this.announceMs);
          this.announceTimer.unref?.();
        }
      }
      return;
    }
    if (enabled && !durable) assertNetworkWorkAllowed();
    this.announceIntent = enabled; this.publisher.gossip = enabled;
    if (enabled && this.durableFault) { this.announceGateInterrupted = true; this.ensureGateTimer(); return; }
    clearInterval(this.announceTimer); this.announceTimer = null;
    this.interruptAnnouncing(false);
    const generation = this.announceGeneration;
    if (!enabled) {
      this.announceGateInterrupted = false; this.transfers.keepPins.delete(RENDEZVOUS_CID);
      // Do not pre-stop here: ordinary unblocked restart keeps the publisher
      // available with gossip off so the rendezvous pin can be removed.
      await this.transfers.restartPublisher();
      if (!this.stopped && generation === this.announceGeneration && !this.announceIntent && this.publisher.url) await this.publisher.json('pin/rm', { arg: RENDEZVOUS_CID }, { timeout: 5000 }).catch(() => {});
      this.clearGateTimer(); return;
    }
    this.ensureGateTimer();
    if (networkWorkBlocked()) {
      // Saved true intent is armed without ensure, restart, RPC, or pin work.
      this.announceGateInterrupted = true;
      return;
    }
    this.transfers.keepPins.add(RENDEZVOUS_CID);
    this.announceGateInterrupted = false;
    this.announceTimer = setInterval(() => { void this.announce().catch(() => {}); }, this.announceMs); this.announceTimer.unref?.();
    try { await this.restartAndAnnounce(generation, true); }
    catch (error) {
      if (generation === this.announceGeneration && this.announceIntent && !this.stopped) {
        this.error = String(error.message || error).slice(0, 300);
        this.announceGateInterrupted = true;
        this.announceRecoveryAt = Date.now() + Math.min(30_000, 1000 * 2 ** this.announceRecoveryFailures++);
      }
      throw error;
    }
  }
  /** Something about sharing changed. Announce soon, but only if what is
   * served differs from what was last said: progress events are not news. */
  changed() {
    if (!this.announceIntent || this.changeTimer || this.stopped) return;
    this.changeTimer = setTimeout(async () => {
      this.changeTimer = null;
      try { if (servedKey(await this.collections()) !== this.saidKey) await this.announce(); } catch { /* the next interval announces */ }
    }, 1500);
    this.changeTimer.unref?.();
  }
  assertAnnouncing(operation) {
    if (this.announceOperation !== operation || operation.interrupted || operation.signal.aborted || this.stopped || !this.announceIntent) throw stoppedError();
    if (networkWorkBlocked() || this.durableFault) { this.interruptAnnouncing(true); throw stoppedError(); }
  }
  async awaitAnnouncing(operation, promise) {
    const value = await Promise.race([promise, operation.stopped]);
    this.assertAnnouncing(operation);
    return value;
  }
  /** Say what this node is serving. Does nothing unless the publisher is up. */
  async announce() {
    const node = this.publisher;
    if (networkWorkBlocked() || !this.announceIntent || this.announceBusy || this.stopped || !node.url || !node.publishing || !node.started?.gossip) return false;
    const operation = this.operation(); this.announceOperation = operation; this.announceBusy = true; this.announceActive = true;
    try {
      const peerId = await this.awaitAnnouncing(operation, this.peerId(node, operation.signal));
      if (!peerId) return false;
      const served = await this.awaitAnnouncing(operation, this.collections());
      if (!served.length) { this.saidKey = ''; return false; }
      // The rendezvous block is how other nodes find this one.
      this.assertAnnouncing(operation);
      const block = multipart(Buffer.from(RENDEZVOUS_BLOCK));
      const added = await this.awaitAnnouncing(operation, node.json('add', { pin: true, 'cid-version': 1, 'raw-leaves': true, hash: 'sha2-256' }, { ...block, signal: operation.signal, timeout: 15_000 }));
      if (added.Hash !== RENDEZVOUS_CID) throw new Error('The rendezvous block did not get its protocol CID.');
      void this.discover(node, operation.signal).catch(() => {});
      const label = this.label(), entries = [];
      for (const row of served.slice(0, LIMITS.models)) {
        try {
          // A model someone else published is passed on as its publisher said it.
          // Anything else is described plainly and unsigned: serving a file is not a claim to have made it.
          const heard = this.index.entryFor(row.cid);
          entries.push(heard ? withBtih(heard, row.btih) : ownEntry({ ...row, peerId, label }));
        } catch { /* a collection that cannot be described is left out */ }
      }
      const binding = await this.awaitAnnouncing(operation, this.binding(peerId).catch(() => null));
      const text = buildAnnouncement({ peerId, label, entries, binding, now: this.now() });
      const message = multipart(Buffer.from(text));
      this.assertAnnouncing(operation);
      const response = await this.awaitAnnouncing(operation, node.request('pubsub/pub', { arg: multibase(TOPIC) }, { ...message, signal: operation.signal, timeout: 15_000 }));
      operation.response = response;
      await response.body?.cancel();
      this.assertAnnouncing(operation);
      this.lastAnnounced = entries.length; this.error = ''; this.saidKey = servedKey(served);
      return true;
    } catch (error) {
      if (!operation.interrupted && !networkWorkBlocked()) this.error = String(error.message || error).slice(0, 300);
      return false;
    } finally {
      if (this.announceOperation === operation) { this.announceOperation = null; this.announceBusy = false; }
      if (operation.interrupted) cancelResponse(operation.response);
    }
  }
  async close() {
    if (this.stopped) return;
    this.stopped = true; this.listenIntent = false; this.announceIntent = false; this.listenSupervisor = null;
    this.transfers.keepPins.delete(RENDEZVOUS_CID);
    this.unsubscribeNetwork?.(); this.unsubscribeNetwork = null;
    clearInterval(this.announceTimer); clearInterval(this.gateTimer); clearTimeout(this.changeTimer);
    this.gateTimer = null; this.announceTimer = null;
    this.interruptListening(this.listenOperation, false);
    this.interruptAnnouncing(false);
    this.listening = false; this.announceActive = false;
    // Do not await a never-settling ensure/read. Late ensure handlers retain
    // owned cleanup, and IpfsTransfers.close() remains the final node owner.
    this.listenLoop?.catch(() => {});
  }
}

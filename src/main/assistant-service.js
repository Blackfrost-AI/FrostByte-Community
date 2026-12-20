import { aggregateRuntimeCatalog } from './assistant-runtimes.js';
import { validateChatRequest, streamChatCompletion } from './assistant-chat.js';
import { ConversationStore, conversationId } from './assistant-store.js';
import { newStreamId } from './assistant-remote.js';

export const DEFERRED_CANCEL_LIMIT = 4;
export const DEFERRED_CANCEL_TTL_MS = 15 * 60 * 1000;
export const ASSISTANT_CANCEL_STALE = 'FROSTBYTE_ASSISTANT_CANCEL_STALE';
export const ASSISTANT_DEVICE_CHANGED = 'FROSTBYTE_ASSISTANT_DEVICE_CHANGED';
const POLICY_CODES = new Set([
  'FROSTBYTE_NETWORK_MIGRATION_REQUIRED',
  'FROSTBYTE_NETWORK_RESTART_REQUIRED',
  'FROSTBYTE_REMOTE_EGRESS_UNPROTECTED',
]);
const validStream = value => typeof value === 'string' && /^[A-Za-z0-9_-]{8,80}$/.test(value);
const codedError = (code, message) => Object.assign(new Error(message), { code });
const staleError = () => codedError(ASSISTANT_CANCEL_STALE, 'Remote stop is no longer pending. Check the device manually.');
const publicPending = record => ({ stream: record.stream, expiresAt: record.expiresAt });

export class AssistantService {
  constructor({ directory, local, remote, chat = streamChatCompletion, listDevices = async () => [], onEvent = () => {}, now = () => Date.now() }) {
    this.store = new ConversationStore({ directory });
    this.local = local; this.remote = remote; this.chat = chat; this.listDevices = listDevices; this.onEvent = onEvent; this.now = now;
    this.cache = null; this.cacheAt = 0; this.pending = null; this.active = new Map(); this.streamOwners = new Map();
    this.clearing = false;
    // Deferred records are deliberately minimal. In particular, neither the
    // active session nor its stream, abort controller, model, messages, or
    // unlocked device profile is reachable from this map.
    this.deferredCancels = new Map();
    this.retryDeferred = null;
  }
  async catalog({ refresh = false } = {}) {
    if (!refresh && this.cache && Date.now() - this.cacheAt < 30000) return this.cache;
    if (this.pending) return this.pending;
    this.pending = (async () => {
      const paired = await this.listDevices();
      const result = await aggregateRuntimeCatalog([{ id: 'local', name: 'This computer' }, ...paired], async id => id === 'local' ? this.local() : this.remote(id));
      this.cache = result; this.cacheAt = Date.now(); return result;
    })();
    try { return await this.pending; } finally { this.pending = null; }
  }
  async resolve(id) {
    if (typeof id !== 'string' || !/^m_[a-f0-9]{32}$/.test(id)) throw new Error('Choose a model.');
    const model = (await this.catalog()).devices.flatMap(device => device.models).find(item => item.id === id);
    if (!model || model.state === 'offline' || model.state === 'incompatible') throw new Error('This model is not available.');
    return model;
  }
  create() {
    if (this.clearing) throw new Error('Assistant conversations are being cleared. Try again shortly.');
    return this.store.create();
  }
  conversations() { return this.store.list(); }
  emitCancelEvent(event) {
    try { this.onEvent(event); } catch { /* A renderer may have closed. */ }
  }
  pruneDeferred() {
    const now = this.now();
    for (const [key, record] of [...this.deferredCancels]) {
      if (record.expiresAt > now) continue;
      if (this.deferredCancels.get(key) === record) this.deferredCancels.delete(key);
      this.emitCancelEvent({ type: 'cancel-stale', conversationId: record.conversationId, stream: record.stream });
    }
  }
  pendingFor(conversationId) {
    return [...this.deferredCancels.values()]
      .filter(record => record.conversationId === conversationId)
      .map(publicPending);
  }
  async history(id) {
    const chatId = conversationId(id);
    this.pruneDeferred();
    const result = await this.store.get(chatId);
    if (!result) throw new Error('Conversation not found.');
    const pendingCancels = this.pendingFor(chatId);
    return { ...result, ...(pendingCancels.length ? { pendingCancels } : {}) };
  }
  async clear() {
    // Set the exclusion gate synchronously before the first await. No new send
    // or conversation can join the cancellation snapshot or write during clear.
    if (this.clearing) throw new Error('Assistant conversations are already being cleared.');
    this.clearing = true;
    const sessions = [...this.active.values()];
    try {
      // Clearing history must never orphan the only exact retry context. Check
      // both before and after active cancellation because cleanup can admit new
      // deferred intent while cancelAll() is running.
      this.pruneDeferred();
      const pendingError = () => new Error('Retry or manually check pending remote stops before clearing assistant conversations.');
      if (this.deferredCancels.size) throw pendingError();
      await this.cancelAll();
      // Active cancel waits for transport handoff, not response persistence.
      // Wait for every captured send before clearing so late partial writes
      // cannot recreate history or strand retry context after store.clear().
      await Promise.allSettled(sessions.map(session => session.promise).filter(Boolean));
      this.pruneDeferred();
      if (this.deferredCancels.size) throw pendingError();
      return await this.store.clear();
    } finally { this.clearing = false; }
  }
  async send({ conversationId: id, modelId, content } = {}) {
    if (this.clearing) throw new Error('Assistant conversations are being cleared. Try again shortly.');
    const chatId = conversationId(id);
    if (this.active.has(chatId)) throw new Error('This conversation is already generating.');
    const reservation = new AbortController();
    this.active.set(chatId, { abort: reservation, cancelled: false, stream: null });
    try { return await this.performSend(chatId, modelId, content, reservation); }
    finally { if (this.active.get(chatId)?.abort === reservation) this.active.delete(chatId); }
  }
  async performSend(chatId, modelId, content, reservation) {
    const stream = newStreamId(); const abort = reservation;
    let resolveCancelHandoff;
    const cancelHandoff = new Promise(resolve => { resolveCancelHandoff = resolve; });
    const session = {
      abort, stream, model: null, conversationId: chatId, cancelled: false, promise: null,
      cancelHandoff, resolveCancelHandoff, remoteOutcome: null, chatStarted: false,
    };
    // Publish the complete handoff before the first setup await. Cancellation
    // can now settle locally without waiting for a resolver or filesystem gate.
    this.active.set(chatId, session); this.streamOwners.set(stream, chatId);
    const throwIfAborted = () => {
      // Local transports retain their established already-aborted entry contract:
      // they can emit/persist a final partial delta without any remote RPC. Remote
      // setup fails closed and never enters chat after cancellation.
      if (abort.signal.aborted && session.model?.deviceId !== 'local') throw new Error('cancelled');
    };
    session.promise = (async () => {
      let response = '';
      let capped = false;
      const CAP_MARKER = '\n\n[Response stopped: history limit reached.]';
      const MAX_RESPONSE = 8192 - CAP_MARKER.length;
      try {
        let model, messages;
        try {
          throwIfAborted();
          model = await this.resolve(modelId);
          throwIfAborted();
          session.model = model;
          const clean = validateChatRequest({ model, messages: [{ role: 'user', content }] }).messages[0].content;
          const history = await this.history(chatId);
          throwIfAborted();
          messages = [...history.messages, { role: 'user', content: clean }].slice(-60);
          await this.store.append(chatId, { role: 'user', content: clean });
          throwIfAborted();
          await this.store.setModel(chatId, model.name);
          throwIfAborted();
        } catch (error) {
          // Setup errors retain their original shape unless local cancellation
          // won the race; no remote intent exists when chat was never entered.
          if ((session.cancelled || abort.signal.aborted) && session.model?.deviceId !== 'local') throw new Error('cancelled');
          throw error;
        }
        try {
          this.onEvent({ type: 'start', conversationId: chatId, stream, model: model.name });
          throwIfAborted();
          // No await occurs between this flag and entering chat(), so cancel()
          // can distinguish setup-local cancellation from transport handoff.
          session.chatStarted = true;
          try {
            await this.chat({ model, messages }, {
              stream, signal: abort.signal, onEvent: event => {
                if (event.type === 'delta') {
                  if (response.length + event.text.length > MAX_RESPONSE) {
                    // Keep the prefix that fits (leaving room for the marker),
                    // stop generation, and persist the partial answer. Never
                    // throw here: this callback can run inside a transport data
                    // listener (remote SSH streams).
                    response += event.text.slice(0, Math.max(0, MAX_RESPONSE - response.length));
                    if (!capped) { capped = true; session.capped = true; abort.abort(); }
                    return;
                  }
                  response += event.text;
                }
                this.onEvent({ ...event, conversationId: chatId, stream });
              },
              onRemoteCancelOutcome: outcome => {
                // This callback only records the transport's raw outcome on the
                // active session. The finally below is the sole deferred-map writer.
                if (!session.remoteOutcome && outcome?.stream === stream) session.remoteOutcome = outcome;
              },
            });
          } finally {
            let handoff;
            try { handoff = this.handoffRemoteCancel(session); }
            catch (error) { handoff = { error }; }
            session.resolveCancelHandoff?.(handoff);
            session.resolveCancelHandoff = null;
          }
          if (capped) response += CAP_MARKER;
          if (response) await this.store.append(chatId, { role: 'assistant', content: response });
          else if (!abort.signal.aborted) await this.store.append(chatId, { role: 'assistant', content: '(The model returned an empty response.)' });
          this.onEvent({ type: capped ? 'capped' : 'complete', conversationId: chatId, stream });
          return { conversationId: chatId, response };
        } catch (error) {
          // A capped or cancelled stream still persists whatever was received.
          if (capped && !response.includes('[Response stopped: history limit reached.]')) response += CAP_MARKER;
          if (response && (capped || session.cancelled || abort.signal.aborted)) {
            try { await this.store.append(chatId, { role: 'assistant', content: response }); } catch { /* store may be closing */ }
          }
          this.onEvent({ type: capped ? 'capped' : session.cancelled || abort.signal.aborted ? 'cancelled' : 'error', conversationId: chatId, stream });
          if (capped) return { conversationId: chatId, response };
          if (session.cancelled || abort.signal.aborted) throw new Error('cancelled');
          throw new Error('The model could not complete the request.');
        }
      } finally {
        if (!session.chatStarted) {
          session.resolveCancelHandoff?.(this.localCancelResult(session));
          session.resolveCancelHandoff = null;
        }
        if (this.active.get(chatId) === session) this.active.delete(chatId);
        if (this.streamOwners.get(stream) === chatId) this.streamOwners.delete(stream);
      }
    })();
    return session.promise;
  }
  localCancelResult(session, remote = 'not-required') {
    return { status: 'local-cancelled', remote, conversationId: session.conversationId, stream: session.stream };
  }
  deleteDeferred(stream, conversationId, expected = null) {
    const record = this.deferredCancels.get(stream);
    if (record && record.conversationId === conversationId && (!expected || record === expected)) {
      this.deferredCancels.delete(stream);
      return record;
    }
    return null;
  }
  admitDeferred(session, outcome) {
    this.pruneDeferred();
    const now = this.now();
    const record = {
      conversationId: session.conversationId,
      stream: session.stream,
      deviceId: outcome.deviceId,
      approvalDigest: outcome.approvalDigest,
      createdAt: now,
      expiresAt: now + DEFERRED_CANCEL_TTL_MS,
      inFlight: null,
    };
    while (this.deferredCancels.size >= DEFERRED_CANCEL_LIMIT) {
      const oldest = [...this.deferredCancels.values()]
        .filter(candidate => !candidate.inFlight)
        .sort((a, b) => a.createdAt - b.createdAt)[0];
      if (!oldest) {
        this.emitCancelEvent({ type: 'cancel-stale', conversationId: record.conversationId, stream: record.stream });
        throw staleError();
      }
      this.deleteDeferred(oldest.stream, oldest.conversationId, oldest);
      this.emitCancelEvent({ type: 'cancel-stale', conversationId: oldest.conversationId, stream: oldest.stream });
    }
    this.deferredCancels.set(record.stream, record);
    this.emitCancelEvent({ type: 'pending-cancel', conversationId: record.conversationId, ...publicPending(record) });
    return { status: 'retry-required', reason: outcome.reason || 'transport', ...(outcome.code ? { code: outcome.code } : {}), conversationId: record.conversationId, stream: record.stream, expiresAt: record.expiresAt };
  }
  handoffRemoteCancel(session) {
    const outcome = session.remoteOutcome;
    const confirmed = outcome?.cancelSent === true;
    const terminal = outcome?.terminal === true;
    const pending = outcome?.cancelPending === true && !confirmed && !terminal;
    if (pending) return this.admitDeferred(session, outcome);
    if (outcome) this.deleteDeferred(session.stream, session.conversationId);
    if (!outcome && session.cancelled && session.model?.deviceId !== 'local') {
      // Never invent cancelPending state or a retry credential binding when the
      // transport supplied no outcome. Fail visibly without admitting a record.
      return { error: Object.assign(new Error('The remote cancel outcome is unknown. Check the device manually.'), { code: 'FROSTBYTE_ASSISTANT_CANCEL_OUTCOME_UNKNOWN' }) };
    }
    return this.localCancelResult(session, confirmed ? 'confirmed' : terminal ? 'terminal' : 'not-required');
  }
  retryResult(record, reason = 'transport', code) {
    return { status: 'retry-required', reason, ...(code ? { code } : {}), conversationId: record.conversationId, stream: record.stream, expiresAt: record.expiresAt };
  }
  async retryDeferredCancel(conversationId, stream) {
    this.pruneDeferred();
    const record = this.deferredCancels.get(stream);
    if (!record || record.conversationId !== conversationId) throw staleError();
    if (record.inFlight) return record.inFlight;
    if (typeof this.retryDeferred !== 'function') return this.retryResult(record, 'transport', 'FROSTBYTE_ASSISTANT_CANCEL_OUTCOME_UNKNOWN');
    const task = (async () => {
      try {
        // Only minimal scalar intent crosses this boundary. The callback creates
        // a fresh RPC and keeps any unlocked profile in its invocation scope.
        const outcome = await this.retryDeferred({
          conversationId: record.conversationId, stream: record.stream, deviceId: record.deviceId,
          approvalDigest: record.approvalDigest, createdAt: record.createdAt, expiresAt: record.expiresAt, inFlight: null,
        });
        if (this.deferredCancels.get(record.stream) !== record) throw staleError();
        if (outcome?.status === 'confirmed') {
          this.deleteDeferred(record.stream, record.conversationId, record);
          return { status: 'confirmed', conversationId: record.conversationId, stream: record.stream };
        }
        if (outcome?.status === 'terminal') {
          this.deleteDeferred(record.stream, record.conversationId, record);
          return { status: 'local-cancelled', remote: 'terminal', conversationId: record.conversationId, stream: record.stream };
        }
        return this.retryResult(record, outcome?.reason || 'transport', outcome?.code);
      } catch (error) {
        if (error?.code === ASSISTANT_DEVICE_CHANGED || error?.code === ASSISTANT_CANCEL_STALE) {
          this.deleteDeferred(record.stream, record.conversationId, record);
          throw error;
        }
        // Policy and transport failures remain explicitly retryable. Never turn
        // an unconfirmed RPC into a successful local/remote cancellation result.
        return this.retryResult(record, POLICY_CODES.has(error?.code) ? 'policy' : 'transport', error?.code);
      } finally {
        if (this.deferredCancels.get(record.stream) === record) record.inFlight = null;
      }
    })();
    record.inFlight = task;
    return task;
  }
  async cancel(input) {
    const legacy = typeof input === 'string';
    const id = conversationId(legacy ? input : input?.conversationId);
    const requestedStream = legacy ? null : input?.stream;
    if (!legacy && !validStream(requestedStream)) throw staleError();
    const session = this.active.get(id);
    if (session && (!requestedStream || session.stream === requestedStream)) {
      // Local cancellation is synchronous, before any remote/preflight await.
      session.cancelled = true;
      session.abort.abort();
      let remoteWork;
      try { remoteWork = Promise.resolve(this.cancelRemote?.(session)); }
      catch (error) { remoteWork = Promise.reject(error); }
      if (!session.cancelHandoff) {
        // Compatibility for embedders that compose AssistantService directly
        // with RemoteChatStream but do not provide the per-send handoff.
        await remoteWork;
        return undefined;
      }
      if (!session.chatStarted) {
        // Setup has no remote stream to cancel. Settle without waiting for an
        // arbitrary catalog/filesystem await; its post-await abort checks stop
        // any later chat start and its finally performs identity-checked cleanup.
        const result = this.localCancelResult(session);
        session.resolveCancelHandoff?.(result);
        session.resolveCancelHandoff = null;
        // Keep the cancelled setup session active until its pending await actually
        // settles, so a new send/clear cannot miss a late filesystem write.
        await remoteWork;
        return result;
      }
      const [remote, handoff] = await Promise.allSettled([remoteWork, session.cancelHandoff]);
      if (handoff.status === 'rejected') throw handoff.reason;
      const result = handoff.value;
      if (result?.error) throw result.error;
      if (remote.status === 'rejected' && [ASSISTANT_DEVICE_CHANGED, ASSISTANT_CANCEL_STALE].includes(remote.reason?.code)) {
        this.deleteDeferred(session.stream, session.conversationId, this.deferredCancels.get(session.stream));
        throw remote.reason;
      }
      if (result?.status === 'retry-required' && remote.status === 'rejected') {
        return { ...result, reason: POLICY_CODES.has(remote.reason?.code) ? 'policy' : 'transport', ...(remote.reason?.code ? { code: remote.reason.code } : {}) };
      }
      return result;
    }
    if (legacy) return undefined;
    // An exact old stream never aborts a newer active generation. It may only
    // retry the matching deferred record, or fail visibly as stale.
    return this.retryDeferredCancel(id, requestedStream);
  }
  async cancelAll() { for (const id of [...this.active.keys()]) await this.cancel(id); }
}

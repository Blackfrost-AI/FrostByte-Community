import { StringDecoder } from 'node:string_decoder';
import { randomBytes } from 'node:crypto';
import { modelId } from './assistant-runtimes.js';
import { sanitizeSparkResponse } from './spark-schema.js';
import { assertNetworkWorkAllowed } from './torrent-policy.js';

export const ASSISTANT_CAPABILITY = 1;
const streamId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{8,80}$/.test(value) ? value : null;
const deferredError = error => ['FROSTBYTE_NETWORK_MIGRATION_REQUIRED', 'FROSTBYTE_NETWORK_RESTART_REQUIRED', 'FROSTBYTE_REMOTE_EGRESS_UNPROTECTED'].includes(error?.code);

/** Assistant models of one paired device, asked over that device's saved connection. */
export async function remoteDeviceModels(devices, request, id) {
  const profile = devices.profile(id);
  const status = sanitizeSparkResponse('status', await request(profile, { action: 'status' }, { timeout: 12000 }));
  if (status.capabilities?.assistant !== 1) throw new Error('Update this device to use the assistant.');
  const response = sanitizeSparkResponse('assistant:models', await request(profile, { action: 'assistant:models' }, { timeout: 15000 }));
  return { ...response, models: response.models.map(model => ({ ...model, deviceId: id, id: modelId(id, model.provider, model.name) })) };
}

/** Delimited, ordered companion frames. A remote peer cannot supply transport or credentials. */
export function validateRemoteFrame(frame) {
  if (!frame || typeof frame !== 'object' || Array.isArray(frame)) throw new Error('Invalid assistant stream.');
  if (!streamId(frame.stream) || !Number.isSafeInteger(frame.seq) || frame.seq < 1 || frame.seq > 1_000_000) throw new Error('Invalid assistant stream.');
  if (!['delta', 'reasoning', 'done', 'error', 'cancelled'].includes(frame.type)) throw new Error('Invalid assistant stream.');
  const carriesText = frame.type === 'delta' || frame.type === 'reasoning';
  if (carriesText && (typeof frame.text !== 'string' || !frame.text.length || frame.text.length > 16384)) throw new Error('Invalid assistant stream.');
  const allowed = carriesText ? ['stream', 'seq', 'type', 'text'] : ['stream', 'seq', 'type'];
  if (Object.keys(frame).some(key => !allowed.includes(key))) throw new Error('Invalid assistant stream.');
  return { stream: frame.stream, seq: frame.seq, type: frame.type, ...(carriesText ? { text: frame.text } : {}) };
}

export function newStreamId() { return `s_${randomBytes(18).toString('base64url')}`; }

export class RemoteChatStream {
  constructor({ stream, send, maxBytes = 4 * 1024 * 1024, maxDurationMs = 600000, idleMs = 90000, onTimeout = () => {} }) {
    if (!streamId(stream) || typeof send !== 'function') throw new Error('Invalid assistant stream.');
    this.id = stream; this.send = send; this.expected = 1; this.buffer = ''; this.bytes = 0; this.maxBytes = maxBytes; this.done = false;
    this.terminal = false; this.timedOut = false; this.cancelSent = false;
    this.cancelPending = false; this.cancelInFlight = null;
    this.decoder = new StringDecoder('utf8'); this.idleMs = idleMs; this.onTimeout = onTimeout;
    this.totalTimer = setTimeout(() => this.timeout('The model took too long.'), maxDurationMs); this.totalTimer.unref?.();
    this.idle();
  }
  timeout(message) {
    if (this.done) return;
    this.done = true; this.timedOut = true;
    this.close();
    try { this.onTimeout(message); } catch { /* renderer may be gone */ }
  }
  idle() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.timeout('The model stopped responding.'), this.idleMs); this.idleTimer.unref?.();
  }
  push(bytes, onEvent) {
    if (this.done) {
      // A timed-out stream must fail visibly rather than silently discard the
      // terminal frame the caller is waiting for.
      if (this.timedOut) throw new Error('The model stopped responding.');
      return;
    }
    this.idle(); this.bytes += bytes.length;
    if (this.bytes > this.maxBytes) { this.done = true; this.close(); throw new Error('The model response is too large.'); }
    this.buffer += this.decoder.write(bytes);
    while (this.buffer.includes('\n')) {
      const end = this.buffer.indexOf('\n'); const raw = this.buffer.slice(0, end); this.buffer = this.buffer.slice(end + 1);
      if (!raw.trim()) continue;
      let parsed;
      try { parsed = JSON.parse(raw); } catch { this.done = true; this.close(); throw new Error('Invalid assistant stream.'); }
      const frame = validateRemoteFrame(parsed);
      if (frame.stream !== this.id || frame.seq !== this.expected) { this.done = true; this.close(); throw new Error('Assistant stream is out of order.'); }
      this.expected += 1;
      if (frame.type === 'delta' || frame.type === 'reasoning') onEvent({ type: frame.type, text: frame.text });
      else { this.done = true; this.terminal = true; this.close(); onEvent({ type: frame.type }); return; }
    }
  }
  async cancel({ automatic = false } = {}) {
    // Local teardown never waits for pairing preflight or a remote RPC.
    if (!this.done || !this.terminal) { this.done = true; this.close(); }
    if (this.cancelSent || this.terminal && !this.cancelPending) return false;
    if (this.cancelInFlight) return this.cancelInFlight;
    // Finally/automatic cleanup must not release an earlier deferred intent just
    // because policy cleared. Only an explicit cancel() may retry that intent.
    if (automatic && this.cancelPending) return false;
    this.cancelPending = true;
    const task = (async () => {
      try {
        // sparkRequest repeats this check after restricted-pairing preflight and
        // immediately before SSH creation; this check closes the initial await.
        assertNetworkWorkAllowed();
        await this.send({ action: 'assistant:chat:cancel', stream: this.id });
        this.cancelSent = true;
        this.cancelPending = false;
        return true;
      } catch (error) {
        // Denial is a deferred remote intent, not confirmation that cancel ran.
        // An explicit later cancel() may retry; local state remains closed.
        this.cancelPending = true;
        if (deferredError(error)) return false;
        throw error;
      }
    })();
    this.cancelInFlight = task;
    try { return await task; }
    finally { if (this.cancelInFlight === task) this.cancelInFlight = null; }
  }
  close() { clearTimeout(this.totalTimer); clearTimeout(this.idleTimer); this.buffer = ''; }
}

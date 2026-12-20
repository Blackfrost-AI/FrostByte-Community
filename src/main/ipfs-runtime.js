/** Private Kubo nodes. Download caches never serve blocks; the publisher only
 * contains explicitly shared CIDs. No arbitrary RPC is exposed through IPC. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as delay } from 'node:timers/promises';
const execute = promisify(execFile);
const hash = data => createHash('sha256').update(data).digest('hex');
const allowed = new Set(['id', 'version', 'add', 'files/stat', 'ls', 'cat', 'pin/add', 'pin/rm', 'pin/ls', 'dag/export', 'dag/import', 'repo/gc', 'stats/bw', 'swarm/peers', 'swarm/connect']);
// Only for a node the user joined to the AEON Model Share index (`gossip`):
// hear and publish announcements, and find the other nodes. Off by default.
const gossipOnly = new Set(['pubsub/sub', 'pubsub/pub', 'routing/findprovs']);
const childStops = new WeakMap();
const childTerminal = new WeakMap();
const runtimeStopStates = new WeakMap();
const attemptContext = new AsyncLocalStorage();
const legacyEnsureContext = new AsyncLocalStorage();
const legacyCleanupContext = new AsyncLocalStorage();
const legacyEnsureTails = new WeakMap();

// Compatibility for lightweight embedders whose ensure() publishes child/url
// asynchronously but exposes no attempt token. Capture assignments in the
// ensure's async context at publication time; never rediscover them later from
// mutable node state. Outside assignments are conflicts and disable cleanup.
export function ensureWithOwnership(node, options, operation, owned = true) {
  // Real attempts already carry identity and must never be serialized through
  // the legacy compatibility queue.
  if (!owned || node instanceof KuboRuntime) return node.ensure(options);
  const previous = legacyEnsureTails.get(node);
  let run;
  if (!previous) {
    // Preserve ensure()'s synchronous entry and prompt-cleanup behavior when
    // no compatibility capture is active. Only overlaps need serialization.
    try { run = Promise.resolve(captureLegacyEnsure(node, options, operation)); }
    catch (error) { run = Promise.reject(error); }
  } else run = previous.catch(() => {}).then(() => captureLegacyEnsure(node, options, operation));
  const tail = run.then(() => {}, () => {});
  legacyEnsureTails.set(node, tail);
  tail.then(() => { if (legacyEnsureTails.get(node) === tail) legacyEnsureTails.delete(node); });
  return run;
}

function captureLegacyEnsure(node, options, operation) {
  if (operation.interrupted || operation.controller?.signal.aborted) {
    throw new DOMException('The IPFS operation was aborted.', 'AbortError');
  }
  const attempt = {
    child: null, url: null, controller: operation.controller,
    signal: operation.signal || operation.controller?.signal, synthetic: true,
  };
  operation.ownedAttempt = attempt; operation.ownedChild = null; operation.legacyConflict = false;
  const restorers = [];
  for (const key of ['child', 'url']) {
    const ownDescriptor = Object.getOwnPropertyDescriptor(node, key);
    let owner = node, descriptor;
    while (owner && !descriptor) { descriptor = Object.getOwnPropertyDescriptor(owner, key); owner = Object.getPrototypeOf(owner); }
    if (!descriptor?.configurable) { operation.legacyConflict = true; continue; }
    const originalGet = descriptor.get, originalSet = descriptor.set;
    let value = descriptor.value;
    const get = () => originalGet ? originalGet.call(node) : value;
    const set = next => {
      const cleanup = legacyCleanupContext.getStore();
      const context = legacyEnsureContext.getStore();
      // Only the retiring stop's own async context may clear without creating
      // ownership evidence. An unrelated writer still conflicts during cleanup.
      if (cleanup?.node === node && cleanup.operation === operation) {
        // retirement write
      } else if (context?.node === node && context.operation === operation) {
        if (!operation.legacyConflict) {
          attempt[key] = next;
          if (key === 'child') operation.ownedChild = next;
        }
      } else operation.legacyConflict = true;
      if (originalSet) originalSet.call(node, next); else value = next;
    };
    Object.defineProperty(node, key, { configurable: true, enumerable: descriptor.enumerable, get, set });
    restorers.push(() => {
      const current = Object.getOwnPropertyDescriptor(node, key);
      if (current?.get !== get || current?.set !== set) { operation.legacyConflict = true; return; }
      if (ownDescriptor) {
        if ('value' in ownDescriptor) Object.defineProperty(node, key, { ...ownDescriptor, value: get() });
        else Object.defineProperty(node, key, ownDescriptor);
      } else if ('value' in descriptor) Object.defineProperty(node, key, { ...descriptor, value: get() });
      else delete node[key];
    });
  }
  const restore = () => { for (const restore of restorers.reverse()) restore(); };
  operation.legacyStop = stopOptions => legacyCleanupContext.run({ node, operation }, () => node.stop(stopOptions));
  let ensuring;
  try { ensuring = legacyEnsureContext.run({ node, operation }, () => node.ensure(options)); }
  catch (error) { restore(); throw error; }
  if (ensuring?.attempt) {
    operation.ownedAttempt = ensuring.attempt;
    restore();
    return ensuring;
  }
  // Restoration is part of the per-node tail, so the next capture cannot
  // inherit this operation's accessors or classify its writes as a conflict.
  return Promise.resolve(ensuring).then(restore, restore).then(() => ensuring);
}

function abortError(reason) {
  const message = reason instanceof Error ? reason.message : typeof reason === 'string' && reason;
  return new DOMException(message || 'The IPFS operation was aborted.', 'AbortError', { cause: reason });
}
function signalAbortError(signal) { return abortError(signal?.reason); }
function throwIfAborted(signal) { if (signal?.aborted) throw signalAbortError(signal); }

async function abortableDelay(milliseconds, signal) {
  throwIfAborted(signal);
  if (!signal) return delay(milliseconds);
  let listener;
  try {
    await Promise.race([
      delay(milliseconds, undefined, { ref: false }),
      new Promise((_, reject) => {
        listener = () => reject(signalAbortError(signal));
        signal.addEventListener('abort', listener, { once: true });
      }),
    ]);
  } finally { signal.removeEventListener('abort', listener); }
}

async function writePrivateJson(file, value) {
  const body = JSON.stringify(value, null, 2);
  const temporary = path.join(path.dirname(file), '.' + path.basename(file) + '.' + randomBytes(8).toString('hex') + '.tmp');
  let handle;
  try {
    handle = await fs.open(temporary, 'wx', 0o600);
    await handle.writeFile(body);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await fs.rename(temporary, file);
    let directory;
    try { directory = await fs.open(path.dirname(file), 'r'); await directory.sync(); }
    catch { /* the atomic rename already made the config visible */ }
    finally { await directory?.close().catch(() => {}); }
  } finally {
    await handle?.close().catch(() => {});
    await fs.rm(temporary, { force: true }).catch(() => {});
  }
}

export async function readPrivateJson(file, limit = 16 * 1024 * 1024, owned = true) {
  let handle;
  try {
    const before = await fs.lstat(file);
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > limit || owned && typeof process.getuid === 'function' && before.uid !== process.getuid()) throw new Error('Invalid private IPFS state file.');
    handle = await fs.open(file, 'r');
    const held = await handle.stat();
    if (held.dev !== before.dev || held.ino !== before.ino || held.size !== before.size) throw new Error('IPFS state changed while opening.');
    const bytes = Buffer.alloc(held.size + 1);
    let used = 0;
    while (used < bytes.length) { const r = await handle.read(bytes, used, bytes.length - used, used); if (!r.bytesRead) break; used += r.bytesRead; }
    const after = await fs.lstat(file), end = await handle.stat();
    if (used !== held.size || end.mtimeMs !== held.mtimeMs || end.ctimeMs !== held.ctimeMs || after.dev !== held.dev || after.ino !== held.ino || after.isSymbolicLink()) throw new Error('IPFS state changed while reading.');
    return JSON.parse(bytes.subarray(0, used).toString());
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  finally { await handle?.close(); }
}

export class KuboRuntime {
  constructor({ directory, binaryDirectory, publishing = false, isolated = false, gossip = false }) {
    Object.assign(this, { directory, binaryDirectory, publishing, isolated, gossip });
    this.binary = path.join(binaryDirectory, process.platform === 'win32' ? 'ipfs.exe' : 'ipfs');
    this.env = { ...process.env, IPFS_PATH: directory };
    this.secret = randomBytes(32).toString('hex');
    this._child = null; this._url = null; this.starting = null;
    this.childAttempt = null; this.urlAttempt = null; this.activeAttempt = null; this.startingAttempt = null;
    this.executionTail = Promise.resolve(); this.attemptEpoch = 0; this.stopEpoch = 0;
    this.authorization = null; this.authEpoch = 0;
    this.attempts = new Set();
  }
  get child() { return this._child; }
  set child(value) {
    const attempt = this.publicationAttempt();
    if (attempt) { this.publishChild(attempt, value); return; }
    // External assignment is a new legacy generation, never evidence that an
    // in-flight override owns the value. Even an identical string is a conflict.
    this.invalidateAuthorization();
    this.markExternalPublicationConflict();
    if (runtimeStopStates.has(this)) return;
    this._child = value; this.childAttempt = null;
    if (this.activeAttempt && this.activeAttempt.child !== value) this.activeAttempt = null;
  }
  get url() { return this._url; }
  set url(value) {
    const attempt = this.publicationAttempt();
    if (attempt) { this.publishUrl(attempt, value); return; }
    this.invalidateAuthorization();
    this.markExternalPublicationConflict();
    if (runtimeStopStates.has(this)) return;
    this._url = value; this.urlAttempt = null;
    if (this.activeAttempt && this.activeAttempt.url !== value) this.activeAttempt = null;
  }
  get started() { return this.currentAuthorization()?.value; }
  set started(value) {
    const attempt = this.publicationAttempt();
    if (attempt) {
      // Detached/late attempt callbacks must not alter visible authorization.
      if (!this.canPublish(attempt)) return;
      attempt.started = value; attempt.startedWritten = true;
      if (attempt.child && attempt.url && this.childAttempt === attempt && this.urlAttempt === attempt
          && this._child === attempt.child && this._url === attempt.url) this.syncAttemptAuthorization(attempt);
      return;
    }
    // Post-ensure setup writes remain supported, but only for one exact,
    // healthy, quiescent endpoint generation. Ambiguous writes fail closed and
    // latch a conflict so metadata-only ABA cannot reauthorize rollback.
    if (runtimeStopStates.has(this)) {
      this.invalidateAuthorization();
      this.markExternalPublicationConflict();
      return;
    }
    const healthy = this.healthyAttempt();
    const quiescent = !this.startingAttempt && !this.starting
      && ![...this.attempts].some(candidate => !candidate.succeeded);
    if (quiescent && healthy === true) {
      this.installAuthorization(null, this._child, this._url, value);
      return;
    }
    if (quiescent && healthy && this.childAttempt === healthy && this.urlAttempt === healthy
        && this.activeAttempt === healthy && this._child === healthy.child && this._url === healthy.url) {
      this.installAuthorization(healthy, healthy.child, healthy.url, value);
      return;
    }
    this.invalidateAuthorization();
    this.markExternalPublicationConflict();
  }
  publicationAttempt() {
    const context = attemptContext.getStore();
    return context?.runtime === this ? context.attempt : null;
  }
  childIsTerminal(child) {
    const terminal = childTerminal.get(child);
    return Boolean(terminal?.settled || child?.exitCode !== null && child?.exitCode !== undefined || child?.signalCode);
  }
  currentAuthorization(baseUrl) {
    const record = this.authorization;
    if (!record || baseUrl !== undefined && record.url !== baseUrl || !record.child || !record.url
        || this._child !== record.child || this._url !== record.url
        || record.stopEpoch !== this.stopEpoch || this.childIsTerminal(record.child)) return null;
    if (record.attempt === null) {
      if (this.childAttempt !== null || this.urlAttempt !== null || this.activeAttempt !== null
          || this.startingAttempt || this.starting
          || [...this.attempts].some(attempt => !attempt.succeeded)) return null;
      return record;
    }
    const attempt = record.attempt;
    if (!attempt || this.childAttempt !== attempt || this.urlAttempt !== attempt
        || attempt.child !== record.child || attempt.url !== record.url
        || attempt.stopEpoch !== this.stopEpoch
        || this.startingAttempt !== attempt && this.activeAttempt !== attempt
        || this.startingAttempt !== attempt && !attempt.succeeded
        || attempt.invalid || attempt.publicationConflict || attempt.controller?.signal.aborted) return null;
    return record;
  }
  installAuthorization(attempt, child, url, value) {
    const record = { id: ++this.authEpoch, attempt, child, url, stopEpoch: this.stopEpoch, value };
    this.authorization = record;
    return record;
  }
  invalidateAuthorization(generation = null) {
    this.authEpoch++;
    if (!generation) { this.authorization = null; return; }
    const record = this.authorization;
    if (record && record.attempt === generation.attempt && record.child === generation.child
        && record.url === generation.url) this.authorization = null;
  }
  restoreAuthorization(record) {
    // Restoration preserves record identity/id; only the global transition
    // epoch advances, which is why record.id must not be compared to authEpoch.
    this.authorization = record;
    this.authEpoch++;
    return record;
  }
  syncAttemptAuthorization(attempt) {
    this.invalidateAuthorization();
    if (!this.canPublish(attempt) || !attempt.child || !attempt.url
        || this.childAttempt !== attempt || this.urlAttempt !== attempt
        || this._child !== attempt.child || this._url !== attempt.url) return null;
    return this.installAuthorization(attempt, attempt.child, attempt.url, attempt.started);
  }
  markExternalPublicationConflict() {
    // External writes can arrive after terminal cleanup has cleared
    // startingAttempt. Latch the conflict on every still-executing attempt,
    // including that terminal-first window and repeated cleanup calls.
    if (this.startingAttempt) this.startingAttempt.publicationConflict = true;
    for (const attempt of this.attempts) {
      if (attempt.executing && !attempt.succeeded) attempt.publicationConflict = true;
    }
  }
  canPublish(attempt) {
    return this.startingAttempt === attempt && this.stopEpoch === attempt.stopEpoch
      && !attempt.invalid && !attempt.controller.signal.aborted && !attempt.publicationConflict;
  }
  publishChild(attempt, value) {
    const baseline = attempt.publicationChild, own = attempt.child, current = this._child;
    if (!this.canPublish(attempt)) {
      // Register only a newly created identity for later reaping. In particular,
      // value === current may be replacement B and must never be adopted by A.
      if (value && value !== baseline && value !== current && value !== own) {
        attempt.child = value; attempt.publicationDirty = true;
        if (typeof value?.once === 'function') this.trackChild(value, attempt);
      }
      return;
    }
    if (current !== baseline && current !== own) { attempt.publicationConflict = true; return; }
    if (value === null) {
      attempt.publicationDirty = true;
      if (own && current === own && this.childAttempt === attempt) {
        this.invalidateAuthorization({ attempt, child: current, url: this._url });
        this._child = null; this.childAttempt = null;
      }
      return;
    }
    // Assigning the baseline back cannot claim an older process.
    if (value === baseline) { if (own && value !== own) attempt.publicationConflict = true; return; }
    const changed = value !== own || current !== value || this.childAttempt !== attempt;
    if (value !== own) {
      attempt.child = value; attempt.publicationDirty = true;
      if (typeof value?.once === 'function') this.trackChild(value, attempt);
    }
    this._child = value; this.childAttempt = attempt;
    if (changed) this.syncAttemptAuthorization(attempt);
  }
  publishUrl(attempt, value) {
    const baseline = attempt.publicationUrl, own = attempt.url, current = this._url;
    if (!this.canPublish(attempt)) {
      if (value && value !== baseline && value !== current && value !== own) {
        attempt.url = value; attempt.publicationDirty = true;
      }
      return;
    }
    if (current !== baseline && current !== own) { attempt.publicationConflict = true; return; }
    if (value === null) {
      attempt.publicationDirty = true;
      if (own && current === own && this.urlAttempt === attempt) {
        this.invalidateAuthorization({ attempt, child: this._child, url: current });
        this._url = null; this.urlAttempt = null;
      }
      return;
    }
    // The same URL string may be republished for a new child generation. URL
    // ownership is attempt identity, not string inequality.
    const changed = value !== own || current !== value || this.urlAttempt !== attempt;
    if (value !== own) { attempt.url = value; attempt.publicationDirty = true; }
    this._url = value;
    // Ownership is synchronous so A's exit cannot erase B's published URL.
    this.urlAttempt = attempt;
    if (changed) this.syncAttemptAuthorization(attempt);
  }
  async verify() {
    const info = await readPrivateJson(path.join(this.binaryDirectory, 'runtime.json'), 4096, false);
    if (info?.version !== '0.43.0' || !/^[a-f0-9]{64}$/.test(info.binarySha256 || '')) throw new Error('IPFS support is missing. Build or install the FrostByte IPFS runtime.');
    if (hash(await fs.readFile(this.binary)) !== info.binarySha256) throw new Error('The IPFS runtime checksum changed. Reinstall FrostByte.');
  }
  async command(args, options = {}) {
    return execute(this.binary, args, { env: this.env, windowsHide: true, timeout: 30_000, maxBuffer: 4 * 1024 * 1024, ...options });
  }
  createAttempt(signal) {
    const controller = new AbortController();
    const attempt = {
      epoch: ++this.attemptEpoch, stopEpoch: this.stopEpoch, controller,
      signal: controller.signal, callerSignal: signal, child: null, url: null,
      started: undefined, startedWritten: false, previousAuthorization: null,
      execution: null, executing: false, succeeded: false, invalid: false,
      publicationChild: undefined, publicationUrl: undefined, publicationDirty: false,
      publicationConflict: false, previousHealthy: null, pending: new Set(),
    };
    this.attempts.add(attempt);
    return attempt;
  }
  currentAttempt() {
    // The newest unfinished generation supersedes active A even while it is
    // still queued. This permits intentional B cancellation and rejects stale A.
    let latest = this.activeAttempt;
    for (const attempt of this.attempts) {
      if (!attempt.succeeded && (!latest || attempt.epoch > (latest.epoch || 0))) latest = attempt;
    }
    return latest;
  }
  attemptIsCurrent(attempt) {
    return this.canPublish(attempt) && (!attempt.child || this._child === attempt.child);
  }
  healthyAttempt(execution = null) {
    // Forced start() generations block reuse even while queued. Reuse waiters
    // may coalesce behind the generation which ultimately becomes healthy.
    const current = execution?.attempt;
    const replacementPending = [...this.attempts].some(attempt => attempt !== current && !attempt.reuseHealthy && !attempt.succeeded);
    const foreignStarting = this.starting && !this.starting.attempt && this.starting !== execution;
    if (this.startingAttempt || replacementPending || foreignStarting) return null;
    const child = this._child, terminal = child && childTerminal.get(child);
    if (child && (terminal?.settled || child.exitCode !== null && child.exitCode !== undefined || child.signalCode)) return null;
    const attempt = this.activeAttempt;
    if (!attempt && !this.urlAttempt && !this.childAttempt && child && this._url) return true;
    if (!attempt || !child || !this._url || this.urlAttempt !== attempt || this.childAttempt !== attempt) return null;
    if (attempt.child !== child || attempt.url !== this._url) return null;
    if (attempt.controller && (!attempt.succeeded || attempt.invalid || attempt.controller.signal.aborted)) return null;
    return attempt;
  }
  assertAttemptCurrent(attempt) {
    if (!this.attemptIsCurrent(attempt)) throw signalAbortError(attempt.controller.signal);
  }
  async awaitAttempt(attempt, promise) {
    throwIfAborted(attempt.signal);
    let listener;
    // Keep a handled outcome for the retirement tail. Aborting the caller does
    // not cancel fs/exec internals, and a replacement must not overlap them.
    const outcome = Promise.resolve(promise).then(
      value => ({ ok: true, value }), error => ({ ok: false, error }),
    );
    attempt.pending.add(outcome);
    outcome.then(() => attempt.pending.delete(outcome));
    try {
      const result = await Promise.race([
        outcome,
        new Promise((_, reject) => {
          listener = () => reject(signalAbortError(attempt.signal));
          attempt.signal.addEventListener('abort', listener, { once: true });
        }),
      ]);
      if (!result.ok) throw result.error;
      return result.value;
    } finally { attempt.signal.removeEventListener('abort', listener); }
  }
  waitForAttempt(execution, attempt, signal) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (callback, value) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onCallerAbort);
        attempt.signal.removeEventListener('abort', onAttemptAbort);
        callback(value);
      };
      const rejectIfPending = () => {
        if (attempt.succeeded) return;
        // Executing cleanup with an owned child finishes through execution;
        // queued and pre-child attempts can reject promptly.
        if (!attempt.executing || !attempt.child && !attempt.publicationDirty && !attempt.url) {
          finish(reject, signalAbortError(attempt.signal));
        }
      };
      const onAttemptAbort = () => rejectIfPending();
      const onCallerAbort = () => {
        // Success is the linearization point: later aborts must not kill a
        // healthy daemon or change an already-completed ensure result.
        if (attempt.succeeded) return;
        attempt.invalid = true;
        attempt.controller.abort(signal.reason);
        rejectIfPending();
      };
      attempt.signal.addEventListener('abort', onAttemptAbort, { once: true });
      signal?.addEventListener('abort', onCallerAbort, { once: true });
      execution.then(value => finish(resolve, value), error => finish(reject, error));
      if (signal?.aborted) onCallerAbort();
      if (attempt.signal.aborted) onAttemptAbort();
    });
  }
  queueAttempt(signal, { reuseHealthy }) {
    if (runtimeStopStates.has(this)) return Promise.reject(abortError('The IPFS runtime is stopping.'));
    if (signal?.aborted) return Promise.reject(signalAbortError(signal));
    const healthy = reuseHealthy && this.healthyAttempt();
    if (healthy) {
      const result = Promise.resolve();
      result.attempt = healthy === true ? null : healthy;
      return result;
    }
    const attempt = this.createAttempt(signal);
    attempt.reuseHealthy = reuseHealthy;
    const previous = this.starting && !this.startingAttempt ? this.starting : this.executionTail;
    let execution;
    execution = previous.catch(() => {}).then(() => attemptContext.run({ runtime: this, attempt }, async () => {
      attempt.executing = true;
      try {
        // Cancellation wins over healthy reuse, including for queued attempts.
        if (attempt.invalid) throw signalAbortError(attempt.signal);
        throwIfAborted(attempt.signal); throwIfAborted(signal);
        const healthy = this.healthyAttempt(execution);
        if (reuseHealthy && healthy) { attempt.succeeded = true; return; }
        attempt.previousHealthy = healthy;
        attempt.publicationChild = this._child; attempt.publicationUrl = this._url;
        if (healthy === true && !this.authorization) {
          // Distinguish an explicitly present, undefined-valued ownerless
          // record from no snapshot at all during exact rollback. An existing
          // invalid record is preserved so restoration cannot launder it into
          // a fresh, apparently valid undefined-valued authorization.
          this.installAuthorization(null, this._child, this._url, undefined);
        }
        attempt.previousAuthorization = this.authorization;
        const previousAuthorizationEpoch = this.authEpoch;
        this.startingAttempt = attempt;
        this.assertAttemptCurrent(attempt);
        await this.start({ signal: attempt.signal, attempt });
        this.assertAttemptCurrent(attempt);
        if (attempt.publicationDirty || attempt.child || attempt.url) {
          if (!attempt.child || !attempt.url || this._child !== attempt.child || this._url !== attempt.url
              || this.childAttempt !== attempt || this.urlAttempt !== attempt) {
            throw new Error('IPFS start published an inconsistent child and URL generation.');
          }
          const authorization = this.currentAuthorization();
          if (!authorization || authorization.attempt !== attempt
              || authorization.child !== attempt.child || authorization.url !== attempt.url
              || !Object.is(authorization.value, attempt.started)) {
            throw new Error('IPFS start did not publish authorization for its exact endpoint generation.');
          }
          this.activeAttempt = attempt;
        } else {
          // A no-op legacy override may retain a previously healthy endpoint or
          // an initially empty node, but may not bless a torn/external mutation.
          if (this._child !== attempt.publicationChild || this._url !== attempt.publicationUrl
              || (this._child || this._url) && !attempt.previousHealthy
              || attempt.startedWritten || this.authEpoch !== previousAuthorizationEpoch) {
            throw new Error('IPFS start changed endpoint state without attempt ownership.');
          }
        }
        // Commit and caller success are separate continuations. An abort in
        // this window must reap the attempt child rather than resolve ensure.
        this.assertAttemptCurrent(attempt);
        attempt.succeeded = true;
      } catch (error) {
        if (!attempt.succeeded && (attempt.publicationDirty || attempt.child || attempt.url)) {
          const stopping = this.stopChild(attempt, attempt.child);
          // Snapshot equality is necessary but not sufficient: external writes
          // are latched independently so a later ABA sequence cannot reauthorize
          // restoration merely because the final values look unchanged.
          attempt.cleanupSnapshot = {
            child: this._child, url: this._url, childAttempt: this.childAttempt,
            urlAttempt: this.urlAttempt, activeAttempt: this.activeAttempt,
            startingAttempt: this.startingAttempt, starting: this.starting,
            attemptEpoch: this.attemptEpoch, stopEpoch: this.stopEpoch,
            authorization: this.authorization, authEpoch: this.authEpoch,
          };
          await stopping.catch(() => {});
          this.restorePreviousHealthy(attempt);
        }
        throw error;
      } finally {
        attempt.executing = false;
        this.attempts.delete(attempt);
        if (this.startingAttempt === attempt) this.startingAttempt = null;
        if (this.starting === execution) this.starting = null;
      }
    }));
    attempt.execution = execution;
    execution.attempt = attempt;
    this.starting = execution;
    this.executionTail = execution.catch(async () => { await Promise.allSettled([...attempt.pending]); });
    const result = this.waitForAttempt(execution, attempt, signal);
    result.attempt = attempt;
    return result;
  }
  restorePreviousHealthy(attempt) {
    const previous = attempt.previousHealthy, snapshot = attempt.cleanupSnapshot;
    if (attempt.stopEpoch !== this.stopEpoch) return;
    if (!snapshot || this._child !== snapshot.child || this._url !== snapshot.url
        || this.childAttempt !== snapshot.childAttempt || this.urlAttempt !== snapshot.urlAttempt
        || this.activeAttempt !== snapshot.activeAttempt
        || this.startingAttempt !== snapshot.startingAttempt || this.starting !== snapshot.starting
        || this.attemptEpoch !== snapshot.attemptEpoch || this.stopEpoch !== snapshot.stopEpoch
        || this.authorization !== snapshot.authorization || this.authEpoch !== snapshot.authEpoch) return;
    if (!previous || attempt.publicationConflict) return;
    const record = attempt.previousAuthorization;
    if (!record || record.stopEpoch !== this.stopEpoch
        || record.child !== attempt.publicationChild || record.url !== attempt.publicationUrl
        || this.childIsTerminal(record.child)) return;
    if (previous === true) {
      // The boolean sentinel is not evidence. Only an exact ownerless record
      // snapshotted at queue entry can restore an ownerless endpoint.
      if (record.attempt !== null || snapshot.childAttempt !== null || snapshot.urlAttempt !== null
          || snapshot.activeAttempt !== null) return;
      this._child = record.child; this._url = record.url;
      this.childAttempt = null; this.urlAttempt = null; this.activeAttempt = null;
      this.restoreAuthorization(record);
      return;
    }
    if (previous.invalid || previous.publicationConflict || !previous.succeeded
        || previous.stopEpoch !== this.stopEpoch || previous.controller?.signal.aborted
        || previous.child !== attempt.publicationChild
        || previous.url !== attempt.publicationUrl || record.attempt !== previous
        || record.child !== previous.child || record.url !== previous.url) return;
    // Restore only the exact generation snapshotted before this attempt. Any
    // external conflict or terminal exit above leaves the node fail-closed.
    this._child = record.child; this._url = record.url;
    this.childAttempt = previous; this.urlAttempt = previous; this.activeAttempt = previous;
    this.restoreAuthorization(record);
  }
  ensure({ signal } = {}) { return this.queueAttempt(signal, { reuseHealthy: true }); }
  start({ signal, attempt } = {}) {
    if (attempt && this.attempts.has(attempt)) return this.executeStart(attempt);
    const context = this.publicationAttempt();
    // Legacy super.start() reenters the outer attempt instead of queueing an
    // inner attempt behind the execution which is awaiting the override.
    if (!attempt && context && this.attempts.has(context)) return this.executeStart(context);
    return this.queueAttempt(signal, { reuseHealthy: false });
  }
  async executeStart(attempt) {
    const signal = attempt.signal;
    let child = null;
    try {
      await this.awaitAttempt(attempt, this.verify()); this.assertAttemptCurrent(attempt);
      await this.awaitAttempt(attempt, fs.mkdir(this.directory, { recursive: true, mode: 0o700 })); this.assertAttemptCurrent(attempt);
      const stat = await this.awaitAttempt(attempt, fs.lstat(this.directory)); this.assertAttemptCurrent(attempt);
      if (!stat.isDirectory() || stat.isSymbolicLink() || typeof process.getuid === 'function' && stat.uid !== process.getuid()) throw new Error('IPFS state must be an owned private folder.');
      if (process.platform !== 'win32') { await this.awaitAttempt(attempt, fs.chmod(this.directory, 0o700)); this.assertAttemptCurrent(attempt); }
      let config = await this.awaitAttempt(attempt, readPrivateJson(path.join(this.directory, 'config'))); this.assertAttemptCurrent(attempt);
      if (!config) {
        await this.awaitAttempt(attempt, this.command(['init', '--profile=lowpower'], { signal })); this.assertAttemptCurrent(attempt);
        config = await this.awaitAttempt(attempt, readPrivateJson(path.join(this.directory, 'config'))); this.assertAttemptCurrent(attempt);
      }
      const started = { gossip: this.gossip === true };
      config.Addresses = { ...config.Addresses, API: '/ip4/127.0.0.1/tcp/0', Gateway: '', Swarm: this.isolated ? ['/ip4/127.0.0.1/tcp/0'] : ['/ip4/0.0.0.0/tcp/0', '/ip6/::/tcp/0'] };
      config.API = { HTTPHeaders: {}, Authorizations: { frostbyte: { AuthSecret: 'bearer:' + this.secret, AllowedPaths: [...allowed, ...(started.gossip ? gossipOnly : [])].map(p => '/api/v0/' + p) } } };
      config.Pubsub = { ...config.Pubsub, Enabled: started.gossip, Router: 'floodsub' };
      config.Bitswap = { Libp2pEnabled: true, ServerEnabled: this.publishing };
      config.Provide = { ...config.Provide, Enabled: this.publishing && !this.isolated, Strategy: 'pinned' };
      config.Discovery = { MDNS: { Enabled: false } };
      config.AutoTLS = { Enabled: false };
      config.Swarm = { ...config.Swarm, DisableNatPortMap: true, RelayService: { Enabled: false } };
      config.Gateway = { ...config.Gateway, NoFetch: true, NoDNSLink: true };
      config.Routing = { Type: this.isolated ? 'none' : 'dhtclient' };
      if (this.isolated) { config.Bootstrap = []; config.AutoConf = { Enabled: false }; }
      await this.awaitAttempt(attempt, writePrivateJson(path.join(this.directory, 'config'), config)); this.assertAttemptCurrent(attempt);
      // A previous crashed process cannot be adopted: fresh process + fresh RPC
      // secret must answer. Kubo itself enforces its repository lock.
      throwIfAborted(signal); this.assertAttemptCurrent(attempt);
      child = spawn(this.binary, ['daemon', '--migrate=false'], { env: this.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      this.publishChild(attempt, child);
      this.assertAttemptCurrent(attempt);
      let log = '', exited = false, failure;
      const capture = data => { log = (log + data.toString()).slice(-8192); };
      child.stdout.on('data', capture); child.stderr.on('data', capture);
      child.on('error', error => { failure = error; exited = true; });
      child.once('exit', () => { exited = true; });
      child.once('close', () => { exited = true; });
      for (let i = 0; i < 150; i++) {
        if (exited) throw failure || new Error('IPFS could not start: ' + log.replace(/bearer:[^\s"]+/g, '[redacted]').slice(-1200));
        this.assertAttemptCurrent(attempt);
        try {
          const api = await this.awaitAttempt(attempt, fs.readFile(path.join(this.directory, 'api'), 'utf8'));
          this.assertAttemptCurrent(attempt);
          const match = /^\/ip4\/127\.0\.0\.1\/tcp\/([1-9][0-9]{0,4})\s*$/.exec(api);
          if (match && Number(match[1]) <= 65535) {
            // Probe with attempt-local state only. An old readiness attempt must
            // never overwrite or issue RPCs through a replacement's mutable URL.
            const localUrl = `http://127.0.0.1:${match[1]}`;
            const version = await this.awaitAttempt(attempt, this.jsonAt('version', {}, localUrl, { timeout: 500, signal }));
            this.assertAttemptCurrent(attempt);
            if (version.Version === '0.43.0') {
              this.assertAttemptCurrent(attempt);
              this.publishUrl(attempt, localUrl);
              this.started = started;
              return;
            }
          }
        } catch (error) {
          // Terminal process failure is more specific than polling ENOENT or
          // the currency invalidation performed by the terminal listener.
          if (exited) throw failure || new Error('IPFS could not start: ' + log.replace(/bearer:[^\s"]+/g, '[redacted]').slice(-1200));
          if (signal.aborted || !this.attemptIsCurrent(attempt)) throw error;
        }
        await abortableDelay(100, signal);
        this.assertAttemptCurrent(attempt);
      }
      throw new Error('IPFS startup timed out.');
    } catch (error) {
      await this.stopChild(attempt, child).catch(() => {});
      throw error;
    }
  }
  async request(command, params = {}, options = {}) {
    const context = this.publicationAttempt();
    let baseUrl = null;
    if (context?.child && context.url && this._child === context.child && this._url === context.url && this.canPublish(context)) baseUrl = context.url;
    else {
      const healthy = this.healthyAttempt();
      if (healthy) baseUrl = healthy === true ? this._url : healthy.url;
    }
    // Snapshot the validated attempt-local endpoint before the first await.
    if (!baseUrl) throw new Error('IPFS operation is unavailable.');
    return this.requestAt(command, params, baseUrl, options);
  }
  async requestAt(command, params = {}, baseUrl, { signal, timeout = 60_000, body, headers = {} } = {}) {
    const authorization = gossipOnly.has(command) ? this.currentAuthorization(baseUrl) : null;
    if (!(allowed.has(command) || authorization?.value?.gossip === true) || !baseUrl) throw new Error('IPFS operation is unavailable.');
    const url = new URL('/api/v0/' + command, baseUrl);
    for (const [key, value] of Object.entries(params)) for (const item of Array.isArray(value) ? value : [value]) url.searchParams.append(key, String(item));
    const signals = [AbortSignal.timeout(timeout), ...(signal ? [signal] : [])];
    const response = await fetch(url, { method: 'POST', redirect: 'error', headers: { ...headers, Authorization: 'Bearer ' + this.secret }, signal: AbortSignal.any(signals), ...(body ? { body, duplex: 'half' } : {}) });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`IPFS ${command} failed (HTTP ${response.status}). Check the CID and available peers.`);
    }
    return response;
  }
  async responseJson(response, signal) {
    const chunks = []; let size = 0;
    for await (const chunk of response.body) {
      throwIfAborted(signal);
      size += chunk.length;
      if (size > 4 * 1024 * 1024) throw new Error('IPFS metadata exceeds the limit.');
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString());
  }
  async json(command, params, options) {
    return this.responseJson(await this.request(command, params, options), options?.signal);
  }
  async jsonAt(command, params, baseUrl, options) {
    return this.responseJson(await this.requestAt(command, params, baseUrl, options), options?.signal);
  }
  clearAttemptState(attempt, ownerlessChild = null, legacyTeardown = false) {
    let ownsChild = false, ownsUrl = false, removeUrl = false, clearAuthorization = false, generation = null;
    if (ownerlessChild) {
      // Explicit null ownership is required; the cleanup target itself is not
      // an attempt or authorization identity.
      if (this._child === ownerlessChild && this.childAttempt === null && this.urlAttempt === null
          && this.activeAttempt === null && !this.startingAttempt) {
        ownsChild = true; ownsUrl = Boolean(this._url); removeUrl = ownsUrl;
        clearAuthorization = ownsChild || ownsUrl;
        generation = { attempt: null, child: ownerlessChild, url: this._url };
      }
    } else if (attempt) {
      // Null ownership is never a wildcard. Only the explicit ownerless target
      // branch above may remove a null-owned generation; a stale attempt with
      // the same child object or URL string owns neither endpoint.
      ownsChild = Boolean(attempt.child && this._child === attempt.child
        && this.childAttempt === attempt);
      ownsUrl = Boolean(attempt.url && this._url === attempt.url && this.urlAttempt === attempt);
      clearAuthorization = ownsChild || ownsUrl;
      removeUrl = ownsUrl;
      if (legacyTeardown) {
        // stopChild() has an explicit internal/targeted legacy teardown contract.
        // Keep its endpoint behavior separate from strict terminal/stale cleanup
        // and from the exact authorization ownership computed just above.
        const legacyChild = Boolean(attempt.child && this._child === attempt.child
          && (!this.childAttempt || this.childAttempt === attempt));
        const legacyUrl = this.urlAttempt === attempt;
        ownsChild = ownsChild || legacyChild;
        ownsUrl = ownsUrl || legacyUrl;
        removeUrl = legacyUrl || legacyChild && !this.urlAttempt
          || legacyChild && this.urlAttempt && (this.urlAttempt.epoch || 0) <= (attempt.epoch || 0);
      }
      generation = { attempt, child: this._child, url: this._url };
    }
    if (!attempt && !ownerlessChild) return;
    if (attempt && this.startingAttempt === attempt) {
      this.startingAttempt = null;
      if (this.starting === attempt.execution) this.starting = null;
    }
    // Compute ownership above, before any mutation. Stale cleanup which removes
    // neither endpoint must leave the current generation's record untouched.
    if (clearAuthorization) this.invalidateAuthorization(generation);
    if (ownsChild) { this._child = null; this.childAttempt = null; }
    if (removeUrl) {
      this._url = null; this.urlAttempt = null;
    }
    if (this.activeAttempt === attempt) this.activeAttempt = null;
    if (attempt) attempt.url = null;
  }
  trackChild(child, attempt) {
    if (childTerminal.has(child)) return childTerminal.get(child);
    let settle;
    const record = { settled: false, error: null, promise: new Promise(resolve => { settle = resolve; }) };
    childTerminal.set(child, record);
    const finish = error => {
      if (record.settled) return;
      record.settled = true; record.error = error || null; settle();
      // Terminal evidence belongs to this exact child, not whichever child the
      // mutable attempt happens to reference when the listener eventually runs.
      if (this._child !== child || this.childAttempt !== attempt || attempt.child !== child) return;
      this.clearAttemptState(attempt);
    };
    // Attach before returning from spawn/publication so early errors are seen.
    child.once('error', finish);
    child.once('exit', () => finish());
    child.once('close', () => finish());
    if (child.exitCode !== null || child.signalCode !== null) finish();
    return record;
  }
  reapChild(child) {
    if (!child) return Promise.resolve();
    const existing = childStops.get(child);
    if (existing) return existing;
    const terminal = childTerminal.get(child);
    if (terminal?.settled || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    let resolveStop, rejectStop, settled = false, escalateTimer, finalTimer;
    const stopping = new Promise((resolve, reject) => { resolveStop = resolve; rejectStop = reject; });
    childStops.set(child, stopping);
    const cleanup = () => { clearTimeout(escalateTimer); clearTimeout(finalTimer); };
    const finish = error => {
      if (settled) return;
      settled = true; cleanup();
      if (error) rejectStop(error); else resolveStop();
    };
    const onTerminal = () => finish();
    child.once('error', onTerminal);
    child.once('exit', onTerminal);
    child.once('close', onTerminal);
    terminal?.promise.then(onTerminal);
    const escalate = () => {
      if (settled) return;
      let killed;
      try { killed = child.kill('SIGKILL'); }
      catch (error) { finish(error); return; }
      if (killed === false) { finish(new Error('IPFS child could not be killed.')); return; }
      // A successful signal need not produce an event in a broken child.
      finalTimer = setTimeout(() => finish(new Error('IPFS child retirement timed out.')), 5000);
    };
    escalateTimer = setTimeout(escalate, 5000);
    try {
      const killed = child.kill('SIGTERM');
      // False is not terminal evidence; escalate immediately, then bound wait.
      if (killed === false) { clearTimeout(escalateTimer); escalate(); }
    } catch (error) { finish(error); }
    return stopping;
  }
  stopChild(attempt, child, ownerless = false) {
    const target = child || attempt?.child || null;
    if (attempt) attempt.invalid = true;
    // Capture and clear the explicit target before abort listeners can reenter.
    // This legacy teardown is not used by terminal or direct stale cleanup.
    this.clearAttemptState(attempt, ownerless ? target : null, !ownerless);
    if (attempt) attempt.controller?.abort();
    const stopping = this.reapChild(target);
    this.executionTail = Promise.allSettled([this.executionTail, stopping]).then(() => {});
    return stopping;
  }
  async stop(options = {}) {
    const existingStop = runtimeStopStates.get(this);
    if (existingStop) return existingStop.promise || Promise.resolve();
    if (options && ('child' in options || 'attempt' in options)) {
      if (!options.child && !options.attempt) return;
      if (options.child && options.attempt && options.child !== options.attempt.child) return;
      // Validate before any abort, state mutation, or executionTail change.
      if (options.attempt && this.currentAttempt() !== options.attempt) return;
      if (options.child && this._child !== options.child) return;
      let attempt = options.attempt || null;
      const child = options.child || attempt?.child || null;
      if (!attempt && child) {
        if (this.startingAttempt?.child === child) attempt = this.startingAttempt;
        else if (this.activeAttempt?.child === child) attempt = this.activeAttempt;
      }
      return this.stopChild(attempt, child, !attempt);
    }
    // Legacy whole-node close: install a synchronous reentrancy gate, capture
    // and invalidate all generations, and clear authorization/ownership before
    // invoking abort listeners. Later non-reentrant ensures still queue behind
    // executionTail normally once this synchronous critical section returns.
    const stopState = { promise: null };
    runtimeStopStates.set(this, stopState);
    try {
      this.stopEpoch++;
      this.invalidateAuthorization();
      const attempts = [...this.attempts];
      const children = new Set([
        this._child, this.childAttempt?.child, this.activeAttempt?.child,
        ...attempts.map(attempt => attempt.child),
      ].filter(Boolean));
      const currentChild = this._child;
      for (const attempt of attempts) attempt.invalid = true;
      this.startingAttempt = null; this.starting = null; this.activeAttempt = null; this.childAttempt = null;
      this._url = null; this.urlAttempt = null;
      for (const attempt of attempts) attempt.controller.abort();
      const stopping = Promise.allSettled([...children].map(child => this.reapChild(child))).then(() => {
        if (this._child === currentChild) this._child = null;
      });
      stopState.promise = stopping;
      this.executionTail = Promise.allSettled([this.executionTail, stopping]).then(() => {});
      return stopping;
    } finally {
      if (runtimeStopStates.get(this) === stopState) runtimeStopStates.delete(this);
    }
  }
}

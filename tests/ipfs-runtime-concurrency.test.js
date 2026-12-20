import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { registerHooks } from 'node:module';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const STATE_KEY = Symbol.for('frostbyte.ipfs-runtime-concurrency');
const state = globalThis[STATE_KEY] = { spawn: null };
const hookSource = source => `data:text/javascript,${encodeURIComponent(source)}`;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (!context.parentURL?.includes('/src/main/ipfs-runtime.js')) return nextResolve(specifier, context);
    if (specifier === 'node:child_process') return {
      shortCircuit: true,
      url: hookSource(`import { execFile as realExecFile } from 'node:child_process';
        export { realExecFile as execFile };
        export function spawn(...args) {
          const implementation = globalThis[Symbol.for('frostbyte.ipfs-runtime-concurrency')].spawn;
          if (!implementation) throw new Error('Unexpected Kubo spawn');
          return implementation(...args);
        }`),
    };
    return nextResolve(specifier, context);
  },
});

const { KuboRuntime, ensureWithOwnership } = await import('../src/main/ipfs-runtime.js');
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const abortMatcher = error => error?.name === 'AbortError' || /abort/i.test(error?.message || String(error));
const waitFor = async (check, message, tries = 200) => {
  for (let attempt = 0; attempt < tries; attempt++) {
    if (check()) return;
    await delay(5);
  }
  assert.fail(`Timed out waiting for ${message}`);
};
const withTimeout = (promise, ms = 400) => Promise.race([
  promise,
  delay(ms).then(() => { throw new Error(`Timed out after ${ms}ms`); }),
]);
const observe = promise => {
  promise.catch(() => {});
  return promise;
};

class FakeChild extends EventEmitter {
  constructor(generation, { autoExit = true, killResults = null } = {}) {
    super();
    this.generation = generation;
    this.autoExit = autoExit;
    this.killResults = killResults;
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
    this.exitCode = null;
    this.signalCode = null;
    this.killCalls = [];
  }
  kill(signal) {
    this.killCalls.push(signal);
    const result = typeof this.killResults === 'function' ? this.killResults(signal) : this.killResults?.[signal];
    if (result === false) return false;
    if (this.autoExit) queueMicrotask(() => this.exit(signal));
    return result ?? true;
  }
  exit(signal = 'SIGTERM') {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.signalCode = signal;
    this.emit('exit', 0, signal);
    this.emit('close', 0, signal);
  }
  spawnError(error) { this.emit('error', error); }
}

async function runtimeFixture(t, { RuntimeClass = KuboRuntime, autoExit = true, versionGate = null, portForSpawn = () => 12345 } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'frostbyte-runtime-concurrency-'));
  const directory = path.join(root, 'node');
  const binaryDirectory = path.join(root, 'bin');
  await fs.mkdir(directory, { recursive: true });
  await fs.mkdir(binaryDirectory, { recursive: true });
  await fs.writeFile(path.join(directory, 'config'), '{}');
  const runtime = new RuntimeClass({ directory, binaryDirectory, isolated: true });
  const calls = { verify: 0, spawn: 0, json: [], children: [] };
  const gates = new Set(versionGate ? [versionGate] : []);
  runtime.verify = async () => { calls.verify++; };
  runtime.command = async () => ({ stdout: '' });
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const command = new URL(url).pathname.split('/').at(-1);
    calls.json.push({ command, options, url: String(url) });
    if (command !== 'version') throw new Error(`Unexpected RPC ${command}`);
    if (versionGate && calls.json.length === 2) await versionGate.promise;
    return new Response(JSON.stringify({ Version: '0.43.0' }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  });
  state.spawn = () => {
    calls.spawn++;
    const child = new FakeChild(calls.spawn, { autoExit });
    calls.children.push(child);
    fsSync.writeFileSync(path.join(directory, 'api'), `/ip4/127.0.0.1/tcp/${portForSpawn(calls.spawn)}\n`);
    return child;
  };
  t.after(async () => {
    for (const gate of gates) gate.resolve();
    for (const child of calls.children) child.exit();
    await withTimeout(runtime.stop().catch(() => {}), 200).catch(() => {});
    state.spawn = null;
    await fs.rm(root, { recursive: true, force: true });
  });
  return { runtime, calls, directory, gates };
}

test('an aborted public start override cannot adopt and kill a replacement child', async t => {
  const { runtime, calls } = await runtimeFixture(t);
  const entered = deferred(), release = deferred();
  runtime.start = async () => { entered.resolve(); await release.promise; };
  const controller = new AbortController();
  const ensuring = observe(runtime.ensure({ signal: controller.signal }));
  await entered.promise;

  const replacement = new FakeChild(2);
  calls.children.push(replacement);
  const replacementAttempt = { child: replacement, url: 'http://127.0.0.1:10002', controller: new AbortController() };
  runtime.child = replacement;
  runtime.url = replacementAttempt.url;
  runtime.urlAttempt = replacementAttempt;
  runtime.activeAttempt = replacementAttempt;
  controller.abort();
  await assert.rejects(withTimeout(ensuring), abortMatcher);
  release.resolve();
  await withTimeout(runtime.executionTail);

  assert.deepEqual(replacement.killCalls, [], 'the invalidated override must not reap mutable current state');
  assert.equal(runtime.child, replacement);
  assert.equal(runtime.url, replacementAttempt.url);
  assert.equal(runtime.activeAttempt, replacementAttempt);
});

test('a legacy override calling super.start without a token does not deadlock', async t => {
  class LegacyRuntime extends KuboRuntime {
    async start() { return super.start(); }
  }
  const { runtime, calls } = await runtimeFixture(t, { RuntimeClass: LegacyRuntime });
  await withTimeout(observe(runtime.ensure()), 600);
  assert.equal(calls.spawn, 1);
  assert.equal(runtime.child, calls.children[0]);
  assert.equal(runtime.url, 'http://127.0.0.1:12345');
});

test('spawn error without exit settles startup and allows a later ensure', async t => {
  const { runtime, calls } = await runtimeFixture(t, { autoExit: false });
  state.spawn = () => {
    calls.spawn++;
    const child = new FakeChild(calls.spawn, { autoExit: calls.spawn > 1 });
    calls.children.push(child);
    if (calls.spawn === 1) queueMicrotask(() => child.spawnError(new Error('spawn failed')));
    else queueMicrotask(() => fs.writeFile(path.join(runtime.directory, 'api'), '/ip4/127.0.0.1/tcp/12345\n').catch(() => {}));
    return child;
  };
  await assert.rejects(withTimeout(observe(runtime.ensure()), 600), /spawn failed/);
  await withTimeout(observe(runtime.ensure()), 600);
  assert.equal(calls.spawn, 2);
  assert.equal(runtime.child, calls.children[1]);
});

test('false kill results have bounded terminal settlement and later ensure completes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const gate = deferred();
  const { runtime, calls } = await runtimeFixture(t, { autoExit: false, versionGate: gate });
  state.spawn = () => {
    calls.spawn++;
    const first = calls.spawn === 1;
    const child = new FakeChild(calls.spawn, {
      autoExit: !first,
      killResults: first ? { SIGTERM: false, SIGKILL: false } : null,
    });
    calls.children.push(child);
    queueMicrotask(() => fs.writeFile(path.join(runtime.directory, 'api'), `/ip4/127.0.0.1/tcp/${first ? 10001 : 10002}\n`).catch(() => {}));
    return child;
  };
  // The fixture gates the second RPC; gate the first startup explicitly here.
  const firstRpc = deferred();
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (calls.json.length === 0) await firstRpc.promise;
    return originalFetch(url, options);
  });
  const controller = new AbortController();
  const firstEnsure = observe(runtime.ensure({ signal: controller.signal }));
  await waitFor(() => calls.spawn === 1, 'first spawn');
  controller.abort();
  await waitFor(() => calls.children[0].killCalls.includes('SIGTERM'), 'SIGTERM attempt');
  t.mock.timers.tick(5000);
  await Promise.resolve();
  t.mock.timers.tick(5000);
  await Promise.resolve();
  firstRpc.resolve(); gate.resolve();
  await assert.rejects(withTimeout(firstEnsure, 600), abortMatcher);
  await withTimeout(observe(runtime.ensure()), 600);
  assert.equal(calls.spawn, 2);
  assert.equal(runtime.child, calls.children[1]);
});

test('healthy ensure waits for replacement readiness instead of using a torn child and stale URL', async t => {
  const readiness = deferred();
  const { runtime, calls } = await runtimeFixture(t, {
    versionGate: readiness,
    portForSpawn: generation => generation === 1 ? 10001 : 10002,
  });
  await runtime.ensure();
  const original = calls.children[0];
  const replacing = observe(runtime.start());
  await waitFor(() => calls.json.length === 2 && calls.children.length === 2, 'paused replacement readiness RPC');
  const replacement = calls.children[1];
  assert.equal(runtime.child, replacement);
  assert.equal(runtime.url, 'http://127.0.0.1:10001');

  original.exit();
  const concurrent = observe(runtime.ensure());
  const early = await Promise.race([concurrent.then(() => 'resolved', () => 'rejected'), delay(40).then(() => 'pending')]);
  let earlyRequestUrl = null;
  if (early === 'resolved') {
    await runtime.json('version');
    earlyRequestUrl = calls.json.at(-1).url;
  }
  readiness.resolve();
  await withTimeout(replacing, 600);
  await withTimeout(concurrent, 600);

  assert.equal(early, 'pending', 'ensure must queue behind the in-flight replacement');
  assert.equal(earlyRequestUrl, null, 'no caller may issue an early request through the stale URL');
  assert.equal(runtime.child, replacement);
  assert.equal(runtime.url, 'http://127.0.0.1:10002');
});

test('stale attempt-only stop with a pending null child is a strict no-op', async t => {
  const { runtime } = await runtimeFixture(t);
  const replacement = new FakeChild(2);
  const stale = runtime.createAttempt();
  const current = runtime.createAttempt();
  current.child = replacement;
  current.url = 'http://127.0.0.1:10002';
  runtime.child = replacement;
  runtime.url = current.url;
  runtime.urlAttempt = current;
  runtime.activeAttempt = current;
  const tail = runtime.executionTail;

  await runtime.stop({ child: null, attempt: stale });
  assert.equal(stale.controller.signal.aborted, false);
  assert.equal(stale.invalid, false);
  assert.deepEqual(replacement.killCalls, []);
  assert.equal(runtime.executionTail, tail);
  assert.equal(runtime.child, replacement);
  assert.equal(runtime.url, current.url);
});

test('stale owned-attempt stop is a no-op but current attempt cancellation still works', async t => {
  const { runtime } = await runtimeFixture(t);
  const owned = new FakeChild(1), replacement = new FakeChild(2);
  const stale = runtime.createAttempt();
  stale.child = owned;
  const current = runtime.createAttempt();
  current.child = replacement;
  current.url = 'http://127.0.0.1:10002';
  runtime.child = replacement;
  runtime.url = current.url;
  runtime.urlAttempt = current;
  runtime.activeAttempt = current;
  const tail = runtime.executionTail;

  await runtime.stop({ attempt: stale });
  assert.equal(stale.controller.signal.aborted, false);
  assert.equal(stale.invalid, false);
  assert.deepEqual(owned.killCalls, []);
  assert.deepEqual(replacement.killCalls, []);
  assert.equal(runtime.executionTail, tail);
  assert.equal(runtime.child, replacement);

  await runtime.stop({ attempt: current });
  assert.ok(replacement.killCalls.includes('SIGTERM'));
  assert.equal(runtime.child, null);
  assert.equal(runtime.url, null);
});

test('attempt-only stop cancels the newest queued attempt before it starts', async t => {
  const { runtime, calls } = await runtimeFixture(t);
  const verifyGate = deferred(), firstController = new AbortController();
  runtime.verify = async () => { calls.verify++; await verifyGate.promise; };
  t.after(() => { verifyGate.resolve(); firstController.abort(); });
  const first = observe(runtime.ensure({ signal: firstController.signal }));
  await waitFor(() => calls.verify === 1, 'first verification');
  const second = observe(runtime.ensure());
  const secondAttempt = second.attempt;
  await runtime.stop({ attempt: secondAttempt });
  await assert.rejects(withTimeout(second, 600), abortMatcher);
  assert.equal(secondAttempt.invalid, true);
  assert.equal(calls.spawn, 0);
  firstController.abort();
  await assert.rejects(withTimeout(first, 600), abortMatcher);
  verifyGate.resolve();
});

test('a newer queued attempt makes an older attempt-only stop a strict no-op', async t => {
  const { runtime, calls } = await runtimeFixture(t);
  const verifyGate = deferred(), firstController = new AbortController();
  runtime.verify = async () => { calls.verify++; await verifyGate.promise; };
  t.after(() => { verifyGate.resolve(); firstController.abort(); });
  const first = observe(runtime.ensure({ signal: firstController.signal }));
  await waitFor(() => calls.verify === 1, 'first verification');
  const second = observe(runtime.ensure());
  const tail = runtime.executionTail;
  await runtime.stop({ attempt: first.attempt });
  assert.equal(first.attempt.invalid, false);
  assert.equal(first.attempt.controller.signal.aborted, false);
  assert.equal(runtime.executionTail, tail);
  await runtime.stop({ attempt: second.attempt });
  await assert.rejects(withTimeout(second, 600), abortMatcher);
  firstController.abort();
  await assert.rejects(withTimeout(first, 600), abortMatcher);
  verifyGate.resolve();
});

test('override URL ownership survives the previous child exiting before override return', async t => {
  const { runtime, calls } = await runtimeFixture(t, { portForSpawn: () => 10001 });
  await runtime.ensure();
  const original = calls.children[0], entered = deferred(), release = deferred();
  const replacement = new FakeChild(2, { autoExit: false });
  calls.children.push(replacement);
  runtime.start = async function () {
    this.child = replacement;
    this.url = 'http://127.0.0.1:10002';
    this.started = { gossip: false };
    entered.resolve();
    await release.promise;
  };
  const replacing = observe(KuboRuntime.prototype.start.call(runtime));
  await entered.promise;
  original.exit();
  release.resolve();
  await withTimeout(replacing, 600);
  assert.equal(runtime.child, replacement);
  assert.equal(runtime.url, 'http://127.0.0.1:10002');
  assert.equal(runtime.activeAttempt.child, replacement);
});

test('partial override publication cannot tear down a healthy previous endpoint', async t => {
  for (const kind of ['child', 'url']) {
    const { runtime, calls } = await runtimeFixture(t, { portForSpawn: () => 10001 });
    await runtime.ensure();
    const original = calls.children[0], originalUrl = runtime.url;
    const replacement = new FakeChild(2);
    calls.children.push(replacement);
    runtime.start = async function () {
      if (kind === 'child') this.child = replacement;
      else this.url = 'http://127.0.0.1:10002';
    };
    await assert.rejects(withTimeout(observe(KuboRuntime.prototype.start.call(runtime)), 600), /inconsistent|ownership|generation/i);
    assert.equal(runtime.child, original, `${kind}-only publication must not replace the old child`);
    assert.equal(runtime.url, originalUrl, `${kind}-only publication must not leave a stale URL`);
    assert.deepEqual(replacement.killCalls, kind === 'child' ? ['SIGTERM'] : []);
    await runtime.stop();
  }
});

test('multiple queued ensures share one healthy generation without extra spawns', async t => {
  const { runtime, calls } = await runtimeFixture(t);
  const first = observe(runtime.ensure()), second = observe(runtime.ensure()), third = observe(runtime.ensure());
  await Promise.all([withTimeout(first, 600), withTimeout(second, 600), withTimeout(third, 600)]);
  assert.equal(calls.spawn, 1);
  const reused = runtime.ensure();
  assert.equal(reused.attempt, runtime.activeAttempt, 'fast-path cleanup retain active attempt identity');
  await reused;
});

test('an override-owned child exit invalidates healthy reuse and starts a fresh generation', async t => {
  const { runtime, calls } = await runtimeFixture(t);
  let generation = 0;
  runtime.start = async function () {
    const child = new FakeChild(++generation, { autoExit: false });
    calls.children.push(child);
    this.child = child;
    this.url = `http://127.0.0.1:${10000 + generation}`;
    this.started = { gossip: false };
  };
  await withTimeout(observe(runtime.ensure()), 600);
  const first = runtime.child;
  first.exit();
  await withTimeout(observe(runtime.ensure()), 600);
  assert.equal(generation, 2);
  assert.notEqual(runtime.child, first);
  assert.equal(runtime.url, 'http://127.0.0.1:10002');
});

test('a stale exit cannot erase a legacy replacement using the same URL string', async t => {
  const { runtime, calls } = await runtimeFixture(t);
  await runtime.ensure();
  const original = calls.children[0], url = runtime.url, replacement = new FakeChild(2);
  runtime.child = replacement;
  runtime.url = url;
  original.exit();
  assert.equal(runtime.child, replacement);
  assert.equal(runtime.url, url);
});

test('sequential tokenless ensures replace captured ownership instead of retaining the first child', async () => {
  const node = { child: null, url: null, async ensure() {
    await Promise.resolve();
    this.child = { generation: (this.child?.generation || 0) + 1 };
    this.url = 'http://127.0.0.1:5001';
  } };
  const operation = { controller: new AbortController(), signal: null, ownedAttempt: null };
  operation.signal = operation.controller.signal;
  await ensureWithOwnership(node, {}, operation, true);
  const first = operation.ownedAttempt.child;
  node.child = null; node.url = null;
  await ensureWithOwnership(node, {}, operation, true);
  assert.notEqual(operation.ownedAttempt.child, first);
  assert.equal(operation.ownedAttempt.child, node.child);
});

test('overlapping tokenless ownership captures restore descriptors without stranding wrappers', async () => {
  const firstGate = deferred(), secondGate = deferred();
  const node = { child: null, url: null, async ensure({ gate, generation }) {
    await gate.promise; this.child = { generation }; this.url = `http://127.0.0.1:${5000 + generation}`;
  } };
  const firstOperation = { controller: new AbortController(), signal: null }, secondOperation = { controller: new AbortController(), signal: null };
  firstOperation.signal = firstOperation.controller.signal; secondOperation.signal = secondOperation.controller.signal;
  const first = ensureWithOwnership(node, { gate: firstGate, generation: 1 }, firstOperation, true);
  const second = ensureWithOwnership(node, { gate: secondGate, generation: 2 }, secondOperation, true);
  firstGate.resolve(); await first;
  secondGate.resolve(); await second;
  assert.equal(Object.getOwnPropertyDescriptor(node, 'child').get, undefined);
  assert.equal(Object.getOwnPropertyDescriptor(node, 'url').get, undefined);
  assert.equal(secondOperation.ownedAttempt.child.generation, 2);
});

test('an unrelated replacement during cleanup is a conflict even while cleaning is active', async () => {
  const gate = deferred();
  const node = { child: null, url: null, async ensure() { await gate.promise; this.child = { owned: true }; this.url = 'http://127.0.0.1:5001'; } };
  const operation = { controller: new AbortController(), signal: null, cleaning: 1 };
  operation.signal = operation.controller.signal;
  const ensuring = ensureWithOwnership(node, {}, operation, true);
  node.child = { unrelated: true };
  operation.cleaning = 0;
  gate.resolve(); await ensuring;
  assert.equal(operation.legacyConflict, true);
});

test('failed replacement rollback cannot overwrite a newer child installed during asynchronous reap', async t => {
  const { runtime, calls } = await runtimeFixture(t);
  await runtime.ensure();
  const original = calls.children[0], originalUrl = runtime.url;
  const replacement = new FakeChild(2, { autoExit: false });
  calls.children.push(replacement);
  runtime.start = async function () { this.child = replacement; };
  const starting = observe(KuboRuntime.prototype.start.call(runtime));
  await waitFor(() => replacement.killCalls.includes('SIGTERM'), 'delayed replacement reap');
  const newer = new FakeChild(3, { autoExit: false });
  const newerUrl = 'http://127.0.0.1:10003';
  runtime.child = newer; runtime.url = newerUrl;
  replacement.exit();
  await assert.rejects(withTimeout(starting, 600));
  assert.equal(runtime.child, newer, 'rollback must not overwrite C installed during B reap');
  assert.equal(runtime.url, newerUrl);
  assert.notEqual(runtime.child, original);
  assert.notEqual(runtime.url, originalUrl);
});

test('built-in executeStart rollback cannot overwrite C installed during its first asynchronous reap', async t => {
  const { runtime, calls } = await runtimeFixture(t, {
    autoExit: false,
    portForSpawn: generation => 12000 + generation,
  });
  await runtime.ensure();
  const healthy = calls.children[0], healthyUrl = runtime.url;
  const assertCurrent = runtime.assertAttemptCurrent.bind(runtime);
  runtime.assertAttemptCurrent = attempt => {
    // Fail only after built-in executeStart has spawned and published B. This
    // keeps both its inner catch and the outer queue catch on the real path.
    if (attempt.child && attempt.child !== healthy) throw new Error('forced built-in B failure');
    return assertCurrent(attempt);
  };

  const starting = observe(runtime.start());
  await waitFor(() => calls.children.length === 2, 'built-in B spawn');
  const replacement = calls.children[1];
  await waitFor(() => replacement.killCalls.includes('SIGTERM'),
    'built-in executeStart first asynchronous B reap');

  const newer = new FakeChild(3, { autoExit: false });
  calls.children.push(newer);
  const newerUrl = 'http://127.0.0.1:10003';
  runtime.child = newer;
  runtime.url = newerUrl;
  replacement.exit();

  await assert.rejects(withTimeout(starting, 600), /forced built-in B failure/);
  assert.equal(runtime.child, newer,
    'outer cleanupSnapshot must be fenced at the first cleanup, not rebased onto C');
  assert.equal(runtime.url, newerUrl);
  assert.notEqual(runtime.child, healthy);
  assert.notEqual(runtime.url, healthyUrl);
});

test('plain external replacement after the outer snapshot survives rollback', async t => {
  const { runtime, calls } = await runtimeFixture(t, {
    autoExit: false,
    portForSpawn: generation => 12500 + generation,
  });
  await runtime.ensure();
  const healthy = calls.children[0], healthyUrl = runtime.url;
  const assertCurrent = runtime.assertAttemptCurrent.bind(runtime);
  runtime.assertAttemptCurrent = attempt => {
    if (attempt.child && attempt.child !== healthy) throw new Error('forced post-snapshot replacement failure');
    return assertCurrent(attempt);
  };
  const restorePreviousHealthy = runtime.restorePreviousHealthy.bind(runtime);
  let failedAttempt, newer, installed = false;
  runtime.restorePreviousHealthy = attempt => {
    failedAttempt = attempt;
    assert.ok(attempt.cleanupSnapshot, 'the outer queue catch must snapshot before restoration');
    newer = new FakeChild(3, { autoExit: false });
    calls.children.push(newer);
    const newerUrl = 'http://127.0.0.1:10003';
    // This wrapper runs after the outer snapshot. Force the public setters down
    // their external branch, without restoring any snapshot values afterward.
    const publicationAttempt = runtime.publicationAttempt.bind(runtime);
    runtime.publicationAttempt = () => null;
    runtime.child = newer;
    runtime.url = newerUrl;
    runtime.publicationAttempt = publicationAttempt;
    installed = true;
    return restorePreviousHealthy(attempt);
  };

  const starting = observe(runtime.start());
  await waitFor(() => calls.children.length === 2, 'plain post-snapshot B spawn');
  const replacement = calls.children[1];
  await waitFor(() => replacement.killCalls.includes('SIGTERM'), 'plain post-snapshot B reap');
  replacement.exit();

  await assert.rejects(withTimeout(starting, 600), /forced post-snapshot replacement failure/);
  assert.equal(installed, true);
  assert.equal(failedAttempt.publicationConflict, true);
  assert.equal(runtime.child, newer, 'the post-snapshot external child must remain current');
  assert.equal(runtime.url, 'http://127.0.0.1:10003');
  assert.deepEqual(newer.killCalls, [], 'stale cleanup must not kill the post-snapshot replacement');
  assert.notEqual(runtime.child, healthy);
  assert.notEqual(runtime.url, healthyUrl);
});

test('built-in executeStart restores healthy A when no external generation appears', async t => {
  const { runtime, calls } = await runtimeFixture(t, {
    autoExit: false,
    portForSpawn: generation => 14000 + generation,
  });
  await runtime.ensure();
  const healthy = calls.children[0], healthyUrl = runtime.url;
  const assertCurrent = runtime.assertAttemptCurrent.bind(runtime);
  runtime.assertAttemptCurrent = attempt => {
    if (attempt.child && attempt.child !== healthy) throw new Error('forced built-in B failure');
    return assertCurrent(attempt);
  };

  const starting = observe(runtime.start());
  await waitFor(() => calls.children.length === 2, 'healthy-control B spawn');
  const replacement = calls.children[1];
  await waitFor(() => replacement.killCalls.includes('SIGTERM'), 'healthy-control B reap');
  replacement.exit();

  await assert.rejects(withTimeout(starting, 600), /forced built-in B failure/);
  assert.equal(runtime.child, healthy, 'an unchanged post-cleanup generation may restore healthy A');
  assert.equal(runtime.url, healthyUrl);
});

test('terminal-first invalidation cannot restore healthy A over C installed after the first clear', async t => {
  const readiness = deferred();
  const { runtime, calls } = await runtimeFixture(t, {
    autoExit: false,
    versionGate: readiness,
    portForSpawn: generation => 13000 + generation,
  });
  await runtime.ensure();
  const healthy = calls.children[0], healthyUrl = runtime.url;
  const starting = observe(runtime.start());
  await waitFor(() => calls.children.length === 2 && calls.json.length === 2,
    'terminal-first B readiness RPC');
  const replacement = calls.children[1];
  const newer = new FakeChild(3, { autoExit: false });
  calls.children.push(newer);
  const newerUrl = 'http://127.0.0.1:10003';
  const clearAttemptState = runtime.clearAttemptState.bind(runtime);
  const publicationAttempt = runtime.publicationAttempt.bind(runtime);
  let installed = false;
  runtime.clearAttemptState = attempt => {
    clearAttemptState(attempt);
    if (!installed && attempt.child === replacement) {
      installed = true;
      // Model an unrelated legacy writer immediately after the terminal
      // listener's first clear, outside the failed attempt's ALS context.
      runtime.publicationAttempt = () => null;
      runtime.child = newer;
      runtime.url = newerUrl;
      runtime.publicationAttempt = publicationAttempt;
    }
  };
  replacement.spawnError(new Error('terminal B failure'));
  readiness.resolve();

  await assert.rejects(withTimeout(starting, 600), /terminal B failure|aborted/i);
  assert.equal(installed, true);
  assert.equal(runtime.child, newer,
    'the first terminal clear must fence rollback before C is installed');
  assert.equal(runtime.url, newerUrl);
  assert.notEqual(runtime.child, healthy);
  assert.notEqual(runtime.url, healthyUrl);
});

test('repeated built-in cleanup cannot rebase rollback onto a later external generation', async t => {
  const { runtime, calls } = await runtimeFixture(t, {
    autoExit: false,
    portForSpawn: generation => 15000 + generation,
  });
  await runtime.ensure();
  const healthy = calls.children[0], healthyUrl = runtime.url;
  const assertCurrent = runtime.assertAttemptCurrent.bind(runtime);
  runtime.assertAttemptCurrent = attempt => {
    if (attempt.child && attempt.child !== healthy) throw new Error('forced repeated cleanup failure');
    return assertCurrent(attempt);
  };
  const starting = observe(runtime.start());
  await waitFor(() => calls.children.length === 2, 'repeated-cleanup B spawn');
  const replacement = calls.children[1];
  await waitFor(() => replacement.killCalls.includes('SIGTERM'), 'repeated-cleanup first B reap');
  const newer = new FakeChild(3, { autoExit: false });
  calls.children.push(newer);
  const newerUrl = 'http://127.0.0.1:10003';
  runtime.child = newer;
  runtime.url = newerUrl;
  const attempt = runtime.startingAttempt || [...runtime.attempts].at(-1);
  const secondStop = runtime.stopChild(attempt, replacement);
  replacement.exit();
  await secondStop.catch(() => {});

  await assert.rejects(withTimeout(starting, 600), /forced repeated cleanup failure/);
  assert.equal(runtime.child, newer);
  assert.equal(runtime.url, newerUrl);
  assert.notEqual(runtime.child, healthy);
  assert.notEqual(runtime.url, healthyUrl);
});

test('same-url external replacement is not overwritten by failed-attempt rollback', async t => {
  const { runtime, calls } = await runtimeFixture(t, {
    autoExit: false,
    portForSpawn: () => 16000,
  });
  await runtime.ensure();
  const healthy = calls.children[0], sharedUrl = runtime.url;
  const assertCurrent = runtime.assertAttemptCurrent.bind(runtime);
  runtime.assertAttemptCurrent = attempt => {
    if (attempt.child && attempt.child !== healthy) throw new Error('forced same-url failure');
    return assertCurrent(attempt);
  };
  const starting = observe(runtime.start());
  await waitFor(() => calls.children.length === 2, 'same-url B spawn');
  const replacement = calls.children[1];
  await waitFor(() => replacement.killCalls.includes('SIGTERM'), 'same-url B reap');
  const newer = new FakeChild(3, { autoExit: false });
  calls.children.push(newer);
  runtime.child = newer;
  runtime.url = sharedUrl;
  replacement.exit();

  await assert.rejects(withTimeout(starting, 600), /forced same-url failure/);
  assert.equal(runtime.child, newer);
  assert.equal(runtime.url, sharedUrl);
  assert.notEqual(runtime.child, healthy);
});

test('ABA external publication during cleanup cannot reauthorize healthy rollback', async t => {
  const { runtime, calls } = await runtimeFixture(t, {
    autoExit: false,
    portForSpawn: generation => 17000 + generation,
  });
  await runtime.ensure();
  const healthy = calls.children[0], healthyUrl = runtime.url;
  const assertCurrent = runtime.assertAttemptCurrent.bind(runtime);
  runtime.assertAttemptCurrent = attempt => {
    if (attempt.child && attempt.child !== healthy) throw new Error('forced ABA failure');
    return assertCurrent(attempt);
  };
  const stopChild = runtime.stopChild.bind(runtime);
  let abaInstalled = false, failedAttempt;
  runtime.stopChild = (attempt, child) => {
    failedAttempt = attempt;
    const stopping = stopChild(attempt, child);
    if (!abaInstalled && attempt.child && attempt.child !== healthy) {
      abaInstalled = true;
      // Capture the actual state after the first clear. The outer queue catch
      // takes its rollback snapshot after this wrapper returns, so do not read
      // attempt.cleanupSnapshot prematurely in executeStart()'s inner catch.
      const postClear = {
        child: runtime._child, url: runtime._url,
        childAttempt: runtime.childAttempt, urlAttempt: runtime.urlAttempt,
        activeAttempt: runtime.activeAttempt,
        startingAttempt: runtime.startingAttempt, starting: runtime.starting,
        authorization: runtime.authorization, authEpoch: runtime.authEpoch,
      };
      const newer = new FakeChild(3, { autoExit: false });
      calls.children.push(newer);
      const newerUrl = 'http://127.0.0.1:10003';
      // Force the external branch even though this wrapper runs in the
      // attempt's ALS context. Install C, then restore the exact post-clear
      // values before the failed attempt's restoration continuation (ABA).
      const publicationAttempt = runtime.publicationAttempt.bind(runtime);
      runtime.publicationAttempt = () => null;
      runtime.child = newer;
      runtime.url = newerUrl;
      runtime._child = postClear.child;
      runtime._url = postClear.url;
      runtime.childAttempt = postClear.childAttempt;
      runtime.urlAttempt = postClear.urlAttempt;
      runtime.activeAttempt = postClear.activeAttempt;
      runtime.startingAttempt = postClear.startingAttempt;
      runtime.starting = postClear.starting;
      runtime.authorization = postClear.authorization;
      runtime.authEpoch = postClear.authEpoch;
      runtime.publicationAttempt = publicationAttempt;
      // Release B only after the ABA write; restoration runs after this reap.
      child.exit();
    }
    return stopping;
  };

  const starting = observe(runtime.start());
  await assert.rejects(withTimeout(starting, 600), /forced ABA failure/);
  assert.equal(abaInstalled, true);
  assert.equal(failedAttempt.publicationConflict, true,
    'an ABA write must remain latched as a conflict even when values are restored');
  assert.notEqual(runtime.child, healthy);
  assert.notEqual(runtime.url, healthyUrl);
});

test('post-snapshot ABA publication remains latched even when snapshot values are restored', async t => {
  const { runtime, calls } = await runtimeFixture(t, {
    autoExit: false,
    portForSpawn: generation => 17500 + generation,
  });
  await runtime.ensure();
  const healthy = calls.children[0], healthyUrl = runtime.url;
  const assertCurrent = runtime.assertAttemptCurrent.bind(runtime);
  runtime.assertAttemptCurrent = attempt => {
    if (attempt.child && attempt.child !== healthy) throw new Error('forced post-snapshot ABA failure');
    return assertCurrent(attempt);
  };
  const restorePreviousHealthy = runtime.restorePreviousHealthy.bind(runtime);
  let failedAttempt, newer, installed = false;
  runtime.restorePreviousHealthy = attempt => {
    failedAttempt = attempt;
    const snapshot = attempt.cleanupSnapshot;
    assert.ok(snapshot, 'the outer queue catch must capture its snapshot before restoration');
    newer = new FakeChild(3, { autoExit: false });
    calls.children.push(newer);
    const newerUrl = 'http://127.0.0.1:10003';
    // This wrapper runs after the outer snapshot. Force the public setters down
    // their external branch, then restore every snapshot field so only the
    // latched conflict—not value inequality—can prevent healthy rollback.
    const publicationAttempt = runtime.publicationAttempt.bind(runtime);
    runtime.publicationAttempt = () => null;
    runtime.child = newer;
    runtime.url = newerUrl;
    runtime.publicationAttempt = publicationAttempt;
    installed = true;
    const properties = {
      child: '_child', url: '_url', childAttempt: 'childAttempt', urlAttempt: 'urlAttempt',
      activeAttempt: 'activeAttempt', startingAttempt: 'startingAttempt', starting: 'starting',
      attemptEpoch: 'attemptEpoch', stopEpoch: 'stopEpoch',
      authorization: 'authorization', authEpoch: 'authEpoch',
    };
    for (const [key, property] of Object.entries(properties)) {
      if (key in snapshot) runtime[property] = snapshot[key];
    }
    return restorePreviousHealthy(attempt);
  };

  const starting = observe(runtime.start());
  await waitFor(() => calls.children.length === 2, 'post-snapshot ABA B spawn');
  const replacement = calls.children[1];
  await waitFor(() => replacement.killCalls.includes('SIGTERM'), 'post-snapshot ABA B reap');
  replacement.exit();

  await assert.rejects(withTimeout(starting, 600), /forced post-snapshot ABA failure/);
  assert.equal(installed, true);
  assert.equal(failedAttempt.publicationConflict, true,
    'a post-snapshot external write must remain latched after snapshot values are restored');
  assert.deepEqual(newer.killCalls, [], 'the external replacement must not be reaped by stale cleanup');
  assert.notEqual(runtime.child, healthy);
  assert.notEqual(runtime.url, healthyUrl);
});

test('whole-node stop before terminal cleanup cannot resurrect healthy A', async t => {
  const { runtime, calls } = await runtimeFixture(t, {
    autoExit: false,
    portForSpawn: generation => 18000 + generation,
  });
  await runtime.ensure();
  const healthy = calls.children[0], healthyUrl = runtime.url;
  let replacement;
  const assertCurrent = runtime.assertAttemptCurrent.bind(runtime);
  runtime.assertAttemptCurrent = attempt => {
    if (attempt.child && attempt.child !== healthy && runtime.activeAttempt === attempt) {
      throw new Error('forced post-commit B failure');
    }
    return assertCurrent(attempt);
  };
  const stopChild = runtime.stopChild.bind(runtime);
  let wholeStop;
  runtime.stopChild = (attempt, child) => {
    if (!wholeStop && attempt.child && attempt.child !== healthy) {
      // Stop after B has become active but before the first clearAttemptState.
      // A is no longer active and is therefore not in stop()'s child snapshot.
      wholeStop = observe(runtime.stop());
    }
    return stopChild(attempt, child);
  };

  const starting = observe(runtime.start());
  await waitFor(() => calls.children.length === 2, 'whole-node-stop B spawn');
  replacement = calls.children[1];
  await waitFor(() => wholeStop, 'whole-node stop before B cleanup');
  replacement.exit();
  await assert.rejects(withTimeout(starting, 600));
  await withTimeout(wholeStop.catch(() => {}), 600);
  await withTimeout(runtime.executionTail, 600);
  assert.notEqual(runtime.child, healthy,
    'whole-node stop must fence restoration using the attempt creation epoch');
  assert.notEqual(runtime.url, healthyUrl);
});

test('queued ensure waiter can reuse healthy A after an unrelated failed start', async t => {
  const { runtime, calls } = await runtimeFixture(t, {
    autoExit: false,
    portForSpawn: generation => 19000 + generation,
  });
  await runtime.ensure();
  const healthy = calls.children[0], healthyUrl = runtime.url;
  const assertCurrent = runtime.assertAttemptCurrent.bind(runtime);
  runtime.assertAttemptCurrent = attempt => {
    if (attempt.child && attempt.child !== healthy) throw new Error('forced queued-waiter failure');
    return assertCurrent(attempt);
  };
  const starting = observe(runtime.start());
  await waitFor(() => calls.children.length === 2, 'queued-waiter B spawn');
  const replacement = calls.children[1];
  await waitFor(() => replacement.killCalls.includes('SIGTERM'), 'queued-waiter B reap');
  const queued = observe(runtime.ensure());
  replacement.exit();
  await assert.rejects(withTimeout(starting, 600), /forced queued-waiter failure/);
  await withTimeout(queued, 600);
  assert.equal(calls.spawn, 2,
    'a queued waiter must not be forced into a new daemon merely because it queued during cleanup');
  assert.equal(runtime.child, healthy);
  assert.equal(runtime.url, healthyUrl);
});

test('rollback restores absent started metadata instead of failed replacement gossip', async t => {
  const { runtime, calls } = await runtimeFixture(t, {
    autoExit: true,
    portForSpawn: generation => 20000 + generation,
  });
  // A legacy override can publish a healthy endpoint without started metadata.
  runtime.start = async function ({ attempt } = {}) {
    const child = new FakeChild(1, { autoExit: false });
    calls.children.push(child);
    this.publishChild(attempt, child);
    this.publishUrl(attempt, 'http://127.0.0.1:20001');
  };
  await withTimeout(observe(runtime.ensure()), 600);
  const healthy = calls.children[0], healthyUrl = runtime.url;
  const healthyAttempt = runtime.activeAttempt;
  assert.equal(healthyAttempt.started, undefined);
  assert.equal(runtime.started, undefined);

  // The built-in replacement sets started during readiness, then fails before
  // the queue's commit. No external publication conflict is involved.
  runtime.start = KuboRuntime.prototype.start;
  runtime.gossip = true;
  const publishUrl = runtime.publishUrl.bind(runtime);
  runtime.publishUrl = (attempt, url) => {
    publishUrl(attempt, url);
    // Abort after publication so executeStart's readiness retry catch rethrows
    // this error instead of swallowing it and polling again.
    attempt.controller.abort();
    throw new Error('forced failure after started publication');
  };

  await assert.rejects(withTimeout(observe(runtime.start()), 600),
    /forced failure after started publication/);
  assert.equal(runtime.child, healthy);
  assert.equal(runtime.url, healthyUrl);
  assert.equal(runtime.activeAttempt, healthyAttempt);
  assert.equal(runtime.started, undefined,
    'rollback must not retain the failed replacement gossip authorization');
});

test('stale terminal attempt cannot clear replacement started authorization', async t => {
  const { runtime, calls } = await runtimeFixture(t, {
    autoExit: false,
    portForSpawn: generation => 21500 + generation,
  });
  runtime.gossip = true;
  await withTimeout(observe(runtime.ensure()), 600);
  const previousChild = runtime.child;
  const starting = observe(runtime.start());
  await waitFor(() => calls.children.length === 2 && runtime.activeAttempt?.child === calls.children[1],
    'replacement commit');
  const replacementAttempt = runtime.activeAttempt;
  assert.equal(runtime.started.gossip, true);
  await withTimeout(starting, 600);

  previousChild.exit();
  await delay(0);
  assert.equal(runtime.activeAttempt, replacementAttempt);
  assert.equal(runtime.started.gossip, true,
    'a stale terminal listener must not clear the replacement authorization');
});

test('cancelling an unpublished replacement preserves healthy previous authorization', async t => {
  const { runtime, calls } = await runtimeFixture(t, { portForSpawn: () => 21600 });
  runtime.gossip = true;
  await withTimeout(observe(runtime.ensure()), 600);
  const healthy = runtime.child, healthyUrl = runtime.url;
  const healthyAttempt = runtime.activeAttempt, started = runtime.started;
  const entered = deferred(), release = deferred();
  runtime.start = async () => { entered.resolve(); await release.promise; };
  const controller = new AbortController();
  const starting = observe(KuboRuntime.prototype.start.call(runtime, { signal: controller.signal }));
  await entered.promise;
  await runtime.stop({ attempt: starting.attempt });
  release.resolve();
  await assert.rejects(withTimeout(starting, 600), abortMatcher);

  assert.equal(runtime.child, healthy);
  assert.equal(runtime.url, healthyUrl);
  assert.equal(runtime.activeAttempt, healthyAttempt);
  assert.equal(runtime.started, started,
    'cancelling before publication must not disable the healthy previous endpoint');
  assert.equal(calls.spawn, 1);
});

test('targeted stop after publication preserves or restores healthy previous authorization', async t => {
  const { runtime, calls } = await runtimeFixture(t, { portForSpawn: () => 21700 });
  runtime.gossip = true;
  await withTimeout(observe(runtime.ensure()), 600);
  const healthy = runtime.child, healthyUrl = runtime.url;
  const healthyAttempt = runtime.activeAttempt, started = runtime.started;
  const published = deferred(), release = deferred();
  const start = runtime.start.bind(runtime);
  runtime.start = async options => {
    const result = await start(options);
    if (options.attempt) { published.resolve(); await release.promise; }
    return result;
  };
  const starting = observe(runtime.start());
  await published.promise;
  const replacementAttempt = runtime.startingAttempt;
  assert.ok(replacementAttempt?.child, 'replacement must have published a child before targeted stop');
  await runtime.stop({ attempt: replacementAttempt });
  release.resolve();
  await assert.rejects(withTimeout(starting, 600));

  // A targeted cancellation has no queue-catch restoration. It must not leave
  // the previous healthy attempt pointing at a cleared endpoint or lose its auth.
  assert.equal(runtime.activeAttempt, healthyAttempt);
  assert.equal(runtime.child, healthy);
  assert.equal(runtime.url, healthyUrl);
  assert.equal(runtime.started, started);
  assert.equal(calls.spawn, 2);
});

test('current terminal cleanup clears started but stale terminal cleanup does not', async t => {
  const { runtime, calls } = await runtimeFixture(t, {
    autoExit: false,
    portForSpawn: generation => 21800 + generation,
  });
  runtime.gossip = true;
  await withTimeout(observe(runtime.ensure()), 600);
  const current = runtime.child;
  current.exit();
  await delay(0);
  assert.equal(runtime.started, undefined,
    'the current terminal generation must lose its authorization');

  runtime.gossip = true;
  await withTimeout(observe(runtime.ensure()), 600);
  const replacement = runtime.child, replacementAttempt = runtime.activeAttempt;
  assert.equal(runtime.started.gossip, true);
  calls.children[0].exit();
  await delay(0);
  assert.equal(runtime.activeAttempt, replacementAttempt);
  assert.equal(runtime.started.gossip, true,
    'an older terminal generation must not clear the current authorization');
  assert.equal(runtime.child, replacement,
    'the current replacement must remain installed after an older terminal event');
});

test('same-url external replacement clears previous started authorization', async t => {
  const { runtime, calls } = await runtimeFixture(t, { portForSpawn: () => 21900 });
  runtime.gossip = true;
  await withTimeout(observe(runtime.ensure()), 600);
  const previousUrl = runtime.url;
  const replacement = new FakeChild(99, { autoExit: false });
  calls.children.push(replacement);
  runtime.child = replacement;
  runtime.url = previousUrl;
  assert.equal(runtime.started, undefined,
    'URL equality must not transfer authorization to an external generation');
  await assert.rejects(withTimeout(observe(runtime.request('pubsub/pub')), 600),
    /IPFS operation is unavailable/);
  assert.equal(calls.json.some(call => call.command === 'pubsub/pub'), false);
});

test('whole-node stop clears started gossip authorization', async t => {
  const { runtime } = await runtimeFixture(t, { portForSpawn: () => 21000 });
  runtime.gossip = true;
  await withTimeout(observe(runtime.ensure()), 600);
  assert.equal(runtime.started.gossip, true);

  await withTimeout(runtime.stop(), 600);
  assert.equal(runtime.started, undefined,
    'a stopped daemon must not retain authorization for a later endpoint');
});

test('external endpoint replacement cannot inherit previous started gossip authorization', async t => {
  const { runtime, calls } = await runtimeFixture(t, { portForSpawn: () => 22000 });
  runtime.gossip = true;
  await withTimeout(observe(runtime.ensure()), 600);
  assert.equal(runtime.started.gossip, true);

  const replacement = new FakeChild(99, { autoExit: false });
  calls.children.push(replacement);
  runtime.child = replacement;
  runtime.url = 'http://127.0.0.1:22999';
  assert.equal(runtime.started, undefined,
    'an external generation must not inherit the previous daemon authorization');
  await assert.rejects(withTimeout(observe(runtime.request('pubsub/pub')), 600),
    /IPFS operation is unavailable/);
  assert.equal(calls.json.some(call => call.command === 'pubsub/pub'), false,
    'no gossip RPC may be sent using stale authorization');
});

test('pre-commit terminal predecessor cannot clear pending replacement authorization', async t => {
  const { runtime, calls } = await runtimeFixture(t, {
    autoExit: false,
    portForSpawn: generation => 23000 + generation,
  });
  runtime.gossip = true;
  await withTimeout(observe(runtime.ensure()), 600);
  const healthy = calls.children[0], healthyAttempt = runtime.activeAttempt;
  healthyAttempt.started = { gossip: true, owner: 'A' };
  runtime.started = healthyAttempt.started;
  const entered = deferred(), release = deferred();
  const replacementMetadata = { gossip: true, owner: 'B' };
  runtime.start = async function ({ attempt } = {}) {
    const child = new FakeChild(2, { autoExit: false });
    calls.children.push(child);
    this.publishChild(attempt, child);
    this.publishUrl(attempt, 'http://127.0.0.1:23002');
    this.started = replacementMetadata;
    entered.resolve();
    await release.promise;
  };
  const starting = observe(KuboRuntime.prototype.start.call(runtime));
  await entered.promise;
  const pendingAttempt = runtime.startingAttempt;
  assert.equal(runtime.activeAttempt, healthyAttempt, 'B is published but not committed yet');
  assert.equal(runtime.started, replacementMetadata, 'B metadata is visible by identity before A exits');
  healthy.exit();
  await delay(0);
  // Stale A cleanup may clear activeAttempt===A. B remains authorized through
  // startingAttempt===B; endpoint active-attempt identity is not the auth proof.
  assert.equal(runtime.started, replacementMetadata, 'stale A terminal cleanup cannot clear pending B');
  assert.equal(runtime.authorization.attempt, pendingAttempt);
  release.resolve();
  await withTimeout(starting, 600);
  assert.equal(runtime.activeAttempt, pendingAttempt);
  assert.equal(runtime.activeAttempt.started, replacementMetadata);
  assert.equal(runtime.started, replacementMetadata,
    'A terminal cleanup must not clear B authorization before or after B commits');
});

test('unpublished legacy started writes are rolled back on targeted cancellation', async t => {
  const { runtime } = await runtimeFixture(t, { portForSpawn: () => 24000 });
  runtime.gossip = true;
  await withTimeout(observe(runtime.ensure()), 600);
  const healthyAttempt = runtime.activeAttempt, healthyStarted = runtime.started;
  const entered = deferred(), release = deferred();
  runtime.start = async function () {
    this.started = { gossip: false, owner: 'B-before-cancel' };
    entered.resolve();
    await release.promise;
    this.started = { gossip: false, owner: 'B-after-cancel' };
  };
  const starting = observe(KuboRuntime.prototype.start.call(runtime));
  await entered.promise;
  await runtime.stop({ attempt: starting.attempt });
  release.resolve();
  await assert.rejects(withTimeout(starting, 600), abortMatcher);
  assert.equal(runtime.activeAttempt, healthyAttempt);
  assert.equal(runtime.started, healthyStarted,
    'unpublished B metadata must not replace healthy A authorization');
});

test('late legacy started writes cannot repopulate authorization after whole-node stop', async t => {
  const { runtime } = await runtimeFixture(t, { portForSpawn: () => 25000 });
  const entered = deferred(), release = deferred();
  runtime.start = async function () {
    entered.resolve();
    await release.promise;
    this.started = { gossip: true, owner: 'late-after-stop' };
  };
  const starting = observe(KuboRuntime.prototype.start.call(runtime));
  await entered.promise;
  await withTimeout(runtime.stop(), 600);
  release.resolve();
  await assert.rejects(withTimeout(starting, 600));
  await withTimeout(runtime.executionTail, 600);
  assert.equal(runtime.started, undefined,
    'an aborted override must not write authorization after whole-node stop');
});

test('late legacy started writes cannot attach to an external replacement', async t => {
  const { runtime, calls } = await runtimeFixture(t, { portForSpawn: () => 26000 });
  runtime.gossip = true;
  await withTimeout(observe(runtime.ensure()), 600);
  const entered = deferred(), release = deferred();
  runtime.start = async function () {
    entered.resolve();
    await release.promise;
    this.started = { gossip: false, owner: 'B-after-external-C' };
  };
  const starting = observe(KuboRuntime.prototype.start.call(runtime));
  await entered.promise;
  const external = new FakeChild(99, { autoExit: false });
  calls.children.push(external);
  runtime.child = external;
  runtime.url = 'http://127.0.0.1:26999';
  release.resolve();
  await assert.rejects(withTimeout(starting, 600));
  assert.equal(runtime.child, external);
  assert.equal(runtime.started, undefined,
    'late B metadata must not become C authorization');
  await assert.rejects(withTimeout(observe(runtime.request('pubsub/pub')), 600),
    /IPFS operation is unavailable/);
});

test('successful metadata-free legacy replacement does not inherit gossip authorization', async t => {
  const { runtime, calls } = await runtimeFixture(t, {
    autoExit: false,
    portForSpawn: generation => 27000 + generation,
  });
  runtime.gossip = true;
  await withTimeout(observe(runtime.ensure()), 600);
  assert.equal(runtime.started.gossip, true);
  runtime.start = async function ({ attempt } = {}) {
    const child = new FakeChild(2, { autoExit: false });
    calls.children.push(child);
    this.publishChild(attempt, child);
    this.publishUrl(attempt, 'http://127.0.0.1:27002');
    // Deliberately no started assignment: this generation has no metadata.
  };
  await withTimeout(observe(KuboRuntime.prototype.start.call(runtime)), 600);
  assert.equal(runtime.activeAttempt.started, undefined,
    'a new generation must not inherit the previous generation metadata');
  assert.equal(runtime.started, undefined);
  assert.equal(runtime.authorization.attempt, runtime.activeAttempt);
  assert.equal(runtime.authorization.value, undefined,
    'metadata-free replacement still has an exact record with an undefined value');
  await assert.rejects(withTimeout(observe(runtime.request('pubsub/pub')), 600),
    /IPFS operation is unavailable/);
});

test('ownerless child-only stop clears endpoint authorization', async t => {
  const { runtime, calls } = await runtimeFixture(t, { portForSpawn: () => 28000 });
  const child = new FakeChild(1, { autoExit: true });
  calls.children.push(child);
  runtime._child = child;
  runtime._url = 'http://127.0.0.1:28001';
  runtime.childAttempt = null; runtime.urlAttempt = null; runtime.activeAttempt = null;
  runtime.started = { gossip: true, owner: 'ownerless' };
  assert.equal(runtime.healthyAttempt(), true);
  await withTimeout(runtime.stop({ child }), 600);
  assert.equal(runtime.child, null);
  assert.equal(runtime.url, null);
  assert.equal(runtime.started, undefined,
    'ownerless targeted removal must clear the removed endpoint authorization');
});

async function ownerlessRollbackFixture(t, { metadata, materialize = true, suppressMaterialize = true } = {}) {
  const fixture = await runtimeFixture(t, { autoExit: false, portForSpawn: () => 29000 });
  const { runtime, calls } = fixture;
  const healthy = new FakeChild(1, { autoExit: false });
  const healthyUrl = 'http://127.0.0.1:29001';
  calls.children.push(healthy);
  runtime._child = healthy; runtime._url = healthyUrl;
  runtime.childAttempt = null; runtime.urlAttempt = null; runtime.activeAttempt = null;
  const record = materialize ? runtime.installAuthorization(null, healthy, healthyUrl, metadata) : null;
  if (!materialize && suppressMaterialize) {
    // Construct the negative snapshot explicitly: queue entry normally
    // materializes an undefined-valued ownerless record when none exists.
    const install = runtime.installAuthorization.bind(runtime);
    runtime.installAuthorization = (attempt, child, url, value) => {
      if (attempt === null && value === undefined) return null;
      return install(attempt, child, url, value);
    };
  }
  assert.equal(runtime.healthyAttempt(), true);
  runtime.start = async function ({ attempt } = {}) {
    const replacement = new FakeChild(2, { autoExit: true });
    calls.children.push(replacement);
    this.publishChild(attempt, replacement);
    this.publishUrl(attempt, 'http://127.0.0.1:29002');
    this.started = { gossip: false, owner: 'ownerless-B' };
    throw new Error('forced ownerless rollback');
  };
  return { ...fixture, healthy, healthyUrl, record };
}

function assertOwnerlessCleared(runtime) {
  assert.equal(runtime.child, null);
  assert.equal(runtime.url, null);
  assert.equal(runtime.childAttempt, null);
  assert.equal(runtime.urlAttempt, null);
  assert.equal(runtime.activeAttempt, null);
  assert.equal(runtime.authorization, null);
  assert.equal(runtime.started, undefined);
}

test('ownerless rollback restores the exact previous record with present metadata', async t => {
  const metadata = { gossip: true, owner: 'ownerless-A' };
  const { runtime, healthy, healthyUrl, record } = await ownerlessRollbackFixture(t, { metadata });
  const epoch = runtime.authEpoch;
  await assert.rejects(withTimeout(observe(KuboRuntime.prototype.start.call(runtime)), 600), /forced ownerless rollback/);
  assert.equal(runtime.child, healthy);
  assert.equal(runtime.url, healthyUrl);
  assert.equal(runtime.authorization, record, 'rollback must reinstall the snapshotted record object');
  assert.equal(runtime.authorization.id, record.id);
  assert.equal(runtime.started, metadata);
  assert.ok(runtime.authEpoch > epoch, 'exact record restoration still advances the transition epoch');
});

test('ownerless rollback restores an explicitly present undefined-valued record', async t => {
  const { runtime, healthy, healthyUrl, record } = await ownerlessRollbackFixture(t, { metadata: undefined });
  assert.ok(record, 'absent metadata and no record are different test states');
  assert.equal(record.value, undefined);
  await assert.rejects(withTimeout(observe(KuboRuntime.prototype.start.call(runtime)), 600), /forced ownerless rollback/);
  assert.equal(runtime.child, healthy);
  assert.equal(runtime.url, healthyUrl);
  assert.equal(runtime.authorization, record);
  assert.equal(runtime.authorization.value, undefined);
  assert.equal(runtime.started, undefined);
});

test('ownerless rollback stays cleared when the exact previous record is absent', async t => {
  const { runtime } = await ownerlessRollbackFixture(t, { metadata: undefined, materialize: false });
  await assert.rejects(withTimeout(observe(KuboRuntime.prototype.start.call(runtime)), 600), /forced ownerless rollback/);
  assertOwnerlessCleared(runtime);
});

test('ownerless rollback stays cleared after external metadata conflict and ABA writes', async t => {
  const metadata = { gossip: true, owner: 'ownerless-A' };
  const { runtime } = await ownerlessRollbackFixture(t, { metadata });
  const restore = runtime.restorePreviousHealthy.bind(runtime);
  let failedAttempt, writes = 0;
  runtime.restorePreviousHealthy = attempt => {
    failedAttempt = attempt;
    // The endpoint is cleared at this point. Neither write can be attributed
    // to a quiescent generation, even when the second restores A's old value.
    const publicationAttempt = runtime.publicationAttempt.bind(runtime);
    runtime.publicationAttempt = () => null;
    runtime.started = { gossip: false, owner: 'external-C' };
    runtime.started = metadata;
    runtime.publicationAttempt = publicationAttempt;
    writes += 2;
    return restore(attempt);
  };
  await assert.rejects(withTimeout(observe(KuboRuntime.prototype.start.call(runtime)), 600), /forced ownerless rollback/);
  assert.equal(writes, 2);
  assert.equal(failedAttempt.publicationConflict, true);
  assertOwnerlessCleared(runtime);
});

test('legacy publication orderings bind only a complete exact owned pair', async t => {
  for (const order of ['metadata-child-url', 'child-metadata-url', 'child-url-metadata']) {
    const { runtime, calls } = await runtimeFixture(t, { portForSpawn: () => 30000 });
    runtime.gossip = true;
    await withTimeout(observe(runtime.ensure()), 600);
    const previousAttempt = runtime.activeAttempt, previousRecord = runtime.authorization;
    const previousMetadata = runtime.started, observations = [];
    const replacementMetadata = { gossip: false, owner: order };
    runtime.start = async function ({ attempt } = {}) {
      const child = new FakeChild(2, { autoExit: true });
      calls.children.push(child);
      for (const step of order.split('-')) {
        if (step === 'metadata') this.started = replacementMetadata;
        if (step === 'child') this.publishChild(attempt, child);
        if (step === 'url') this.publishUrl(attempt, 'http://127.0.0.1:30002');
        observations.push({ step, started: this.started, record: this.authorization });
      }
    };
    await withTimeout(observe(KuboRuntime.prototype.start.call(runtime)), 600);
    assert.equal(runtime.activeAttempt.started, replacementMetadata);
    assert.equal(runtime.started, replacementMetadata);
    assert.equal(runtime.authorization.attempt, runtime.activeAttempt);
    assert.notEqual(runtime.authorization, previousRecord);
    assert.notEqual(previousAttempt, runtime.activeAttempt);

    if (order === 'metadata-child-url') {
      assert.equal(observations[0].started, previousMetadata, 'staged metadata alone leaves A visible');
      assert.equal(observations[0].record, previousRecord);
      assert.equal(observations[1].started, undefined, 'B child mutation invalidates A');
      assert.equal(observations[1].record, null);
      assert.equal(observations[2].started, replacementMetadata);
    } else if (order === 'child-metadata-url') {
      assert.equal(observations[0].record, null, 'child-only pair has no authorization');
      assert.equal(observations[1].record, null, 'metadata cannot complete a partial pair');
      assert.equal(observations[2].started, replacementMetadata);
    } else {
      assert.equal(observations[0].record, null);
      assert.ok(observations[1].record, 'complete pair has a record even before metadata');
      assert.equal(observations[1].record.value, undefined);
      assert.equal(observations[1].started, undefined);
      assert.equal(observations[2].record.value, replacementMetadata);
    }
    await runtime.stop();
  }
});

test('failed legacy publication at every ordering step restores the exact A record', async t => {
  for (const order of ['metadata-child-url', 'child-metadata-url', 'child-url-metadata']) {
    for (let successfulSteps = 0; successfulSteps < 3; successfulSteps++) {
      const { runtime, calls } = await runtimeFixture(t, { portForSpawn: () => 31000 });
      runtime.gossip = true;
      await withTimeout(observe(runtime.ensure()), 600);
      const healthy = runtime.child, healthyUrl = runtime.url;
      const healthyAttempt = runtime.activeAttempt, previousRecord = runtime.authorization;
      const previousMetadata = runtime.started;
      const replacement = new FakeChild(2, { autoExit: true });
      calls.children.push(replacement);
      runtime.start = async function ({ attempt } = {}) {
        let step = 0;
        for (const part of order.split('-')) {
          if (step++ === successfulSteps) throw new Error(`forced ${order} failure at ${successfulSteps}`);
          if (part === 'metadata') this.started = { gossip: false, owner: 'B' };
          if (part === 'child') this.publishChild(attempt, replacement);
          if (part === 'url') this.publishUrl(attempt, 'http://127.0.0.1:31002');
        }
      };
      await assert.rejects(withTimeout(observe(KuboRuntime.prototype.start.call(runtime)), 600),
        new RegExp(`forced ${order} failure`));
      assert.equal(runtime.child, healthy, `${order} step ${successfulSteps} child rollback`);
      assert.equal(runtime.url, healthyUrl, `${order} step ${successfulSteps} URL rollback`);
      assert.equal(runtime.activeAttempt, healthyAttempt);
      assert.equal(runtime.authorization, previousRecord,
        `${order} step ${successfulSteps} must restore record identity`);
      assert.equal(runtime.started, previousMetadata);
    }
  }
});

test('metadata-only successful override is rejected without replacing A authorization', async t => {
  const { runtime } = await runtimeFixture(t, { portForSpawn: () => 32000 });
  runtime.gossip = true;
  await withTimeout(observe(runtime.ensure()), 600);
  const healthyAttempt = runtime.activeAttempt, previousRecord = runtime.authorization;
  const previousMetadata = runtime.started, previousEpoch = runtime.authEpoch;
  runtime.start = async function () { this.started = { gossip: false, owner: 'metadata-only-B' }; };
  await assert.rejects(withTimeout(observe(KuboRuntime.prototype.start.call(runtime)), 600),
    /changed endpoint state without attempt ownership/);
  assert.equal(runtime.activeAttempt, healthyAttempt);
  assert.equal(runtime.authorization, previousRecord);
  assert.equal(runtime.started, previousMetadata);
  assert.equal(runtime.authEpoch, previousEpoch, 'attempt-local staged metadata does not advance visible authorization');
});

test('quiescent external setup writes replace only the exact healthy record', async t => {
  const { runtime } = await runtimeFixture(t, { portForSpawn: () => 33000 });
  await withTimeout(observe(runtime.ensure()), 600);
  const attempt = runtime.activeAttempt, firstRecord = runtime.authorization;
  const first = { gossip: true, owner: 'setup-1' };
  runtime.started = first;
  const secondRecord = runtime.authorization;
  assert.equal(runtime.started, first);
  assert.equal(secondRecord.attempt, attempt);
  assert.notEqual(secondRecord, firstRecord);
  const epoch = runtime.authEpoch;
  runtime.started = first;
  assert.equal(runtime.started, first);
  assert.notEqual(runtime.authorization, secondRecord, 'same-value metadata writes are new generations');
  assert.ok(runtime.authEpoch > epoch);
});

test('requestAt binds gossip permission to the exact record URL and preserves allowed commands', async t => {
  const { runtime, calls } = await runtimeFixture(t, { portForSpawn: generation => 34000 + generation });
  runtime.gossip = true;
  await withTimeout(observe(runtime.ensure()), 600);
  const urlA = runtime.url;
  runtime.start = async function ({ attempt } = {}) {
    const child = new FakeChild(2, { autoExit: false });
    calls.children.push(child);
    this.publishChild(attempt, child);
    this.publishUrl(attempt, 'http://127.0.0.1:34002');
    this.started = { gossip: true, owner: 'B' };
  };
  await withTimeout(observe(KuboRuntime.prototype.start.call(runtime)), 600);
  const urlB = runtime.url, record = runtime.authorization;
  assert.notEqual(urlA, urlB);
  const rpcCalls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    rpcCalls.push(String(url));
    return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  await assert.rejects(runtime.requestAt('pubsub/pub', {}, urlA), /IPFS operation is unavailable/);
  await assert.rejects(runtime.requestAt('pubsub/pub', {}, 'http://127.0.0.1:34999'), /IPFS operation is unavailable/);
  assert.deepEqual(rpcCalls, [], 'a different URL must not consume B gossip authorization');
  await runtime.requestAt('pubsub/pub', {}, urlB);
  assert.equal(rpcCalls.length, 1);
  assert.equal(new URL(rpcCalls[0]).origin, urlB);
  assert.equal(runtime.authorization, record);
  await runtime.requestAt('id', {}, urlA);
  await runtime.requestAt('id', {}, 'http://127.0.0.1:34999');
  assert.equal(rpcCalls.length, 3, 'allowed non-gossip commands retain their existing behavior');
});

test('ensureWithOwnership bypasses legacy capture for a real KuboRuntime attempt', async t => {
  const { runtime } = await runtimeFixture(t, { portForSpawn: () => 35000 });
  const operation = { controller: new AbortController(), signal: null, ownedAttempt: null };
  operation.signal = operation.controller.signal;
  const ensuring = ensureWithOwnership(runtime, {}, operation, true);
  assert.ok(ensuring.attempt, 'the real queue result carries its real attempt');
  await withTimeout(ensuring, 600);
  assert.equal(ensuring.attempt, runtime.activeAttempt);
  assert.equal(runtime.authorization.attempt, ensuring.attempt);
  assert.equal(operation.ownedAttempt, null, 'no synthetic legacy ownership evidence is created');
  assert.equal(Object.getOwnPropertyDescriptor(runtime, 'child'), undefined);
  assert.equal(Object.getOwnPropertyDescriptor(runtime, 'url'), undefined);
});

test('a detached late B write cannot replace or clear external C metadata', async t => {
  const { runtime, calls } = await runtimeFixture(t, { portForSpawn: () => 36000 });
  runtime.gossip = true;
  await withTimeout(observe(runtime.ensure()), 600);
  const entered = deferred(), release = deferred(), runLate = deferred(), lateWritten = deferred();
  runtime.start = async function () {
    entered.resolve();
    await release.promise;
    // This continuation retains B's ALS context after the queue has finished.
    runLate.promise.then(() => {
      this.started = { gossip: false, owner: 'late-B' };
      lateWritten.resolve();
    });
  };
  const starting = observe(KuboRuntime.prototype.start.call(runtime));
  await entered.promise;
  const external = new FakeChild(99, { autoExit: false });
  calls.children.push(external);
  runtime.child = external;
  runtime.url = 'http://127.0.0.1:36999';
  release.resolve();
  await assert.rejects(withTimeout(starting, 600));
  await withTimeout(runtime.executionTail, 600);
  const metadataC = { gossip: true, owner: 'C' };
  runtime.started = metadataC;
  const recordC = runtime.authorization, epochC = runtime.authEpoch;
  assert.equal(runtime.started, metadataC);
  runLate.resolve();
  await withTimeout(lateWritten.promise, 600);
  assert.equal(runtime.authorization, recordC, 'late B must not replace C record identity');
  assert.equal(runtime.started, metadataC);
  assert.equal(runtime.authEpoch, epochC, 'an invalid late attempt write is a strict visible no-op');
});

test('built-in executeStart failure points restore exact A authorization', async t => {
  for (const point of ['child', 'url', 'started']) {
    const { runtime, calls } = await runtimeFixture(t, {
      autoExit: true,
      portForSpawn: generation => 37000 + generation,
    });
    runtime.gossip = true;
    await withTimeout(observe(runtime.ensure()), 600);
    const healthy = runtime.child, healthyUrl = runtime.url;
    const healthyAttempt = runtime.activeAttempt, previousRecord = runtime.authorization;
    const previousMetadata = runtime.started;
    if (point === 'child') {
      const publishChild = runtime.publishChild.bind(runtime);
      runtime.publishChild = (attempt, child) => {
        publishChild(attempt, child);
        if (attempt.child && attempt.child !== healthy) throw new Error('forced after child publication');
      };
    } else if (point === 'url') {
      const publishUrl = runtime.publishUrl.bind(runtime);
      runtime.publishUrl = (attempt, url) => {
        publishUrl(attempt, url);
        if (attempt.child && attempt.child !== healthy) {
          attempt.controller.abort();
          throw new Error('forced after URL publication');
        }
      };
    } else {
      const sync = runtime.syncAttemptAuthorization.bind(runtime);
      runtime.syncAttemptAuthorization = attempt => {
        const record = sync(attempt);
        if (attempt.startedWritten && attempt.child && attempt.child !== healthy) {
          attempt.controller.abort();
          throw new Error('forced after started installation');
        }
        return record;
      };
    }
    await assert.rejects(withTimeout(observe(runtime.start()), 600), new RegExp(`forced after ${point === 'url' ? 'URL' : point}`));
    assert.equal(calls.children.length, 2);
    assert.equal(runtime.child, healthy, `${point}: exact A child rollback`);
    assert.equal(runtime.url, healthyUrl, `${point}: exact A URL rollback`);
    assert.equal(runtime.activeAttempt, healthyAttempt, `${point}: exact A owner rollback`);
    assert.equal(runtime.authorization, previousRecord, `${point}: exact A record rollback`);
    assert.equal(runtime.started, previousMetadata, `${point}: exact A metadata rollback`);
  }
});

test('owned null publication compare-and-clears only its complete record', async t => {
  for (const endpoint of ['child', 'url']) {
    const { runtime, calls } = await runtimeFixture(t, { portForSpawn: () => 38000 });
    runtime.gossip = true;
    await withTimeout(observe(runtime.ensure()), 600);
    const healthy = runtime.child, healthyUrl = runtime.url;
    const healthyAttempt = runtime.activeAttempt, previousRecord = runtime.authorization;
    const replacement = new FakeChild(2, { autoExit: true });
    calls.children.push(replacement);
    let observedRecord = previousRecord;
    runtime.start = async function ({ attempt } = {}) {
      this.publishChild(attempt, replacement);
      this.publishUrl(attempt, 'http://127.0.0.1:38002');
      this.started = { gossip: true, owner: 'B-null' };
      if (endpoint === 'child') this.publishChild(attempt, null);
      else this.publishUrl(attempt, null);
      observedRecord = this.authorization;
      throw new Error(`forced owned ${endpoint} null`);
    };
    await assert.rejects(withTimeout(observe(KuboRuntime.prototype.start.call(runtime)), 600),
      new RegExp(`forced owned ${endpoint} null`));
    assert.equal(observedRecord, null, `${endpoint} null removal clears B's record`);
    assert.equal(runtime.child, healthy);
    assert.equal(runtime.url, healthyUrl);
    assert.equal(runtime.activeAttempt, healthyAttempt);
    assert.equal(runtime.authorization, previousRecord);
  }
});

test('stale attempt-only stop and external null writes fence authorization epochs correctly', async t => {
  const { runtime } = await runtimeFixture(t, { portForSpawn: () => 39000 });
  runtime.gossip = true;
  await withTimeout(observe(runtime.ensure()), 600);
  const active = runtime.activeAttempt, record = runtime.authorization, epoch = runtime.authEpoch;
  const stale = runtime.createAttempt();
  await runtime.stop({ attempt: active });
  assert.equal(runtime.currentAttempt(), stale);
  assert.equal(runtime.authorization, record);
  assert.equal(runtime.authEpoch, epoch, 'stale targeted stop is a no-op before auth mutation');
  assert.equal(active.invalid, false);
  runtime.child = null;
  assert.equal(runtime.authorization, null);
  assert.ok(runtime.authEpoch > epoch, 'external null child write always advances authEpoch');
  const afterChild = runtime.authEpoch;
  runtime.url = null;
  assert.equal(runtime.authorization, null);
  assert.ok(runtime.authEpoch > afterChild, 'external null URL write also advances authEpoch');
});

test('stale same-endpoint attempt cleanup cannot remove an ownerless generation', async t => {
  for (const staleFields of ['child-and-url', 'child-only', 'url-only']) {
    const { runtime, calls } = await runtimeFixture(t, { portForSpawn: () => 40000 });
    const child = new FakeChild(1, { autoExit: false });
    const url = 'http://127.0.0.1:40001';
    calls.children.push(child);
    runtime._child = child; runtime._url = url;
    runtime.childAttempt = null; runtime.urlAttempt = null; runtime.activeAttempt = null;
    const metadata = { gossip: true, owner: `ownerless-${staleFields}` };
    const record = runtime.installAuthorization(null, child, url, metadata);
    const epoch = runtime.authEpoch;
    assert.equal(runtime.currentAuthorization(), record);
    const stale = runtime.createAttempt();
    runtime.attempts.delete(stale); // Detached terminal cleanup, not a live queued start.
    if (staleFields !== 'url-only') stale.child = child;
    if (staleFields !== 'child-only') stale.url = url;
    runtime.clearAttemptState(stale);
    assert.equal(runtime.child, child, `${staleFields}: ownerless child survives stale cleanup`);
    assert.equal(runtime.url, url, `${staleFields}: ownerless URL survives stale cleanup`);
    assert.equal(runtime.childAttempt, null);
    assert.equal(runtime.urlAttempt, null);
    assert.equal(runtime.activeAttempt, null);
    assert.equal(runtime.authorization, record, `${staleFields}: exact record identity survives`);
    assert.equal(runtime.currentAuthorization(), record, `${staleFields}: record remains fully valid`);
    assert.equal(runtime.started, metadata);
    assert.equal(runtime.authEpoch, epoch, `${staleFields}: no authorization transition occurs`);
    stale.controller.abort();
  }
});

test('a stale child terminal event cannot clear a newer child in the same attempt', async t => {
  const { runtime, calls } = await runtimeFixture(t, { portForSpawn: () => 41000 });
  const first = new FakeChild(1, { autoExit: false });
  const second = new FakeChild(2, { autoExit: false });
  calls.children.push(first, second);
  runtime.start = async function ({ attempt } = {}) {
    this.publishChild(attempt, first);
    this.publishChild(attempt, second);
    this.publishUrl(attempt, 'http://127.0.0.1:41002');
    this.started = { gossip: true, owner: 'second-child' };
  };
  await withTimeout(observe(KuboRuntime.prototype.start.call(runtime)), 600);
  const attempt = runtime.activeAttempt, record = runtime.authorization;
  assert.equal(runtime.child, second);
  first.exit();
  await delay(0);
  assert.equal(runtime.child, second);
  assert.equal(runtime.url, 'http://127.0.0.1:41002');
  assert.equal(runtime.childAttempt, attempt);
  assert.equal(runtime.urlAttempt, attempt);
  assert.equal(runtime.activeAttempt, attempt);
  assert.equal(runtime.authorization, record);
  assert.equal(runtime.currentAuthorization(), record);
  assert.deepEqual(second.killCalls, []);
});

test('legacy partial-child reap tears down URL without restoring authorization early', async t => {
  const { runtime, calls } = await runtimeFixture(t, {
    autoExit: false,
    portForSpawn: generation => 42000 + generation,
  });
  runtime.gossip = true;
  await withTimeout(observe(runtime.ensure()), 600);
  const healthy = runtime.child, healthyUrl = runtime.url;
  const healthyAttempt = runtime.activeAttempt, previousRecord = runtime.authorization;
  const replacement = new FakeChild(2, { autoExit: false });
  calls.children.push(replacement);
  runtime.start = async function ({ attempt } = {}) {
    this.publishChild(attempt, replacement);
    throw new Error('forced partial-child failure');
  };
  const starting = observe(KuboRuntime.prototype.start.call(runtime));
  await waitFor(() => replacement.killCalls.includes('SIGTERM'), 'delayed partial-child reap');
  assert.equal(runtime.url, null, 'explicit stopChild retains legacy partial-child URL teardown');
  assert.equal(runtime.urlAttempt, null);
  assert.equal(runtime.authorization, null, 'the partial B pair has no valid authorization');
  assert.equal(runtime.started, undefined, 'legacy URL teardown does not restore A authorization early');
  replacement.exit();
  await assert.rejects(withTimeout(starting, 600), /forced partial-child failure/);
  assert.equal(runtime.child, healthy);
  assert.equal(runtime.url, healthyUrl);
  assert.equal(runtime.activeAttempt, healthyAttempt);
  assert.equal(runtime.authorization, previousRecord);
});

test('pre-commit B authorization survives predecessor A asynchronous reap', async t => {
  const { runtime, calls } = await runtimeFixture(t, {
    autoExit: false,
    portForSpawn: generation => 43000 + generation,
  });
  runtime.gossip = true;
  await withTimeout(observe(runtime.ensure()), 600);
  const healthy = runtime.child;
  const entered = deferred(), release = deferred();
  const metadataB = { gossip: true, owner: 'B-during-A-reap' };
  runtime.start = async function ({ attempt } = {}) {
    const child = new FakeChild(2, { autoExit: false });
    calls.children.push(child);
    this.publishChild(attempt, child);
    this.publishUrl(attempt, 'http://127.0.0.1:43002');
    this.started = metadataB;
    entered.resolve();
    await release.promise;
  };
  const starting = observe(KuboRuntime.prototype.start.call(runtime));
  await entered.promise;
  const attemptB = runtime.startingAttempt, recordB = runtime.authorization;
  const reapingA = observe(runtime.reapChild(healthy));
  await waitFor(() => healthy.killCalls.includes('SIGTERM'), 'asynchronous A reap');
  assert.equal(runtime.started, metadataB);
  assert.equal(runtime.authorization, recordB);
  assert.equal(runtime.currentAuthorization(), recordB);
  healthy.exit();
  await delay(0);
  assert.equal(runtime.authorization, recordB, 'A becomes terminal during reap while B is still uncommitted');
  assert.equal(runtime.currentAuthorization(), recordB);
  assert.equal(runtime.started, metadataB);
  release.resolve();
  await withTimeout(starting, 600);
  assert.equal(runtime.activeAttempt, attemptB);
  assert.equal(runtime.started, metadataB);
  await withTimeout(reapingA, 600);
  assert.equal(runtime.activeAttempt, attemptB);
  assert.equal(runtime.authorization, recordB);
  assert.equal(runtime.started, metadataB);
});

test('whole-node stop gates synchronous abort-listener reentrancy', async t => {
  const { runtime, calls } = await runtimeFixture(t, { portForSpawn: generation => 44000 + generation });
  runtime.gossip = true;
  await withTimeout(observe(runtime.ensure()), 600);
  const previousEpoch = runtime.stopEpoch, previousAuthEpoch = runtime.authEpoch;
  const entered = deferred(), release = deferred();
  let startCalls = 0, reentrant, external;
  runtime.start = async function ({ attempt } = {}) {
    startCalls++;
    if (startCalls === 1) {
      attempt.controller.signal.addEventListener('abort', () => {
        reentrant = observe(runtime.ensure());
        external = new FakeChild(99, { autoExit: false });
        calls.children.push(external);
        runtime.child = external;
        runtime.url = 'http://127.0.0.1:44999';
        runtime.started = { gossip: true, owner: 'reentrant-write' };
        release.resolve();
      }, { once: true });
    }
    entered.resolve();
    await release.promise;
  };
  const starting = observe(KuboRuntime.prototype.start.call(runtime));
  await entered.promise;
  const stopping = observe(runtime.stop());
  assert.ok(runtime.stopEpoch > previousEpoch);
  assert.ok(runtime.authEpoch > previousAuthEpoch);
  assert.equal(runtime.authorization, null, 'whole stop clears record synchronously before abort listeners finish');
  assert.equal(runtime.started, undefined);
  assert.equal(runtime.activeAttempt, null);
  assert.equal(runtime.url, null);
  await assert.rejects(withTimeout(reentrant, 600), abortMatcher);
  await assert.rejects(withTimeout(starting, 600), abortMatcher);
  await withTimeout(stopping, 600);
  await withTimeout(runtime.executionTail, 600);
  assert.equal(startCalls, 1, 'reentrant ensure cannot queue a post-stop generation');
  assert.equal(runtime.attempts.size, 0);
  assert.deepEqual(external.killCalls, [], 'gated reentrant endpoint writes are not adopted or reaped');
  assert.equal(runtime.child, null);
  assert.equal(runtime.authorization, null);

  runtime.start = KuboRuntime.prototype.start;
  await withTimeout(observe(runtime.ensure()), 600);
  assert.equal(calls.spawn, 2, 'a later non-reentrant ensure still starts normally');
  assert.equal(runtime.currentAuthorization()?.attempt, runtime.activeAttempt);
});

test('ownerless rollback stays cleared when external C appears during reap', async t => {
  const { runtime, calls, healthy } = await ownerlessRollbackFixture(t, {
    metadata: { gossip: true, owner: 'ownerless-A' },
  });
  const stopChild = runtime.stopChild.bind(runtime);
  let replacement, external, installed = false;
  runtime.stopChild = (attempt, child) => {
    if (!installed && attempt?.child && attempt.child !== healthy) {
      replacement = attempt.child;
      replacement.autoExit = false;
    }
    const stopping = stopChild(attempt, child);
    if (!installed && attempt?.child === replacement) {
      installed = true;
      const publicationAttempt = runtime.publicationAttempt.bind(runtime);
      runtime.publicationAttempt = () => null;
      external = new FakeChild(3, { autoExit: false });
      calls.children.push(external);
      runtime.child = external;
      runtime.url = 'http://127.0.0.1:45003';
      runtime.publicationAttempt = publicationAttempt;
    }
    return stopping;
  };
  const starting = observe(KuboRuntime.prototype.start.call(runtime));
  await waitFor(() => installed && replacement.killCalls.includes('SIGTERM'), 'ownerless B reap with C installed');
  assert.equal(runtime.child, external);
  replacement.exit();
  await assert.rejects(withTimeout(starting, 600), /forced ownerless rollback/);
  assert.equal(runtime.child, external);
  assert.equal(runtime.url, 'http://127.0.0.1:45003');
  assert.equal(runtime.authorization, null);
  assert.equal(runtime.started, undefined);
  assert.notEqual(runtime.child, healthy);
});

test('ownerless rollback stays cleared when whole-node stop occurs during reap', async t => {
  const { runtime, calls } = await ownerlessRollbackFixture(t, {
    metadata: { gossip: true, owner: 'ownerless-A' },
  });
  const stopChild = runtime.stopChild.bind(runtime);
  let replacement, wholeStop, stopEpoch;
  runtime.stopChild = (attempt, child) => {
    if (!wholeStop && attempt?.child && attempt.child !== calls.children[0]) {
      replacement = attempt.child;
      replacement.autoExit = false;
    }
    const stopping = stopChild(attempt, child);
    if (!wholeStop && attempt?.child === replacement) {
      wholeStop = observe(runtime.stop());
      stopEpoch = runtime.stopEpoch;
      assert.equal(runtime.authorization, null);
    }
    return stopping;
  };
  const starting = observe(KuboRuntime.prototype.start.call(runtime));
  await waitFor(() => wholeStop && replacement.killCalls.includes('SIGTERM'), 'ownerless reap interrupted by whole stop');
  replacement.exit();
  await assert.rejects(withTimeout(starting, 600), /forced ownerless rollback/);
  await withTimeout(wholeStop, 600);
  assert.equal(runtime.stopEpoch, stopEpoch);
  assertOwnerlessCleared(runtime);
});

test('ownerless same-child same-URL and metadata ABA cannot restore rollback', async t => {
  const metadata = { gossip: true, owner: 'ownerless-A' };
  const { runtime, healthy, healthyUrl } = await ownerlessRollbackFixture(t, { metadata });
  const restore = runtime.restorePreviousHealthy.bind(runtime);
  let failedAttempt;
  runtime.restorePreviousHealthy = attempt => {
    failedAttempt = attempt;
    const snapshot = attempt.cleanupSnapshot;
    const publicationAttempt = runtime.publicationAttempt.bind(runtime);
    runtime.publicationAttempt = () => null;
    runtime.child = healthy;
    runtime.url = healthyUrl;
    runtime.started = metadata;
    runtime.publicationAttempt = publicationAttempt;
    const properties = {
      child: '_child', url: '_url', childAttempt: 'childAttempt', urlAttempt: 'urlAttempt',
      activeAttempt: 'activeAttempt', startingAttempt: 'startingAttempt', starting: 'starting',
      attemptEpoch: 'attemptEpoch', stopEpoch: 'stopEpoch', authorization: 'authorization',
      authEpoch: 'authEpoch',
    };
    for (const [key, property] of Object.entries(properties)) runtime[property] = snapshot[key];
    return restore(attempt);
  };
  await assert.rejects(withTimeout(observe(KuboRuntime.prototype.start.call(runtime)), 600), /forced ownerless rollback/);
  assert.equal(failedAttempt.publicationConflict, true);
  assertOwnerlessCleared(runtime);
});

test('legacy late endpoint writes fail closed without metadata transfer or reap redesign', async t => {
  const { runtime, calls } = await runtimeFixture(t, { portForSpawn: () => 46000 });
  const runLate = deferred(), lateWritten = deferred();
  const lateChild = new FakeChild(99, { autoExit: true });
  const lateMetadata = { gossip: true, owner: 'late-endpoint-metadata' };
  runtime.start = async function ({ attempt } = {}) {
    const child = new FakeChild(1, { autoExit: true });
    calls.children.push(child, lateChild);
    this.publishChild(attempt, child);
    this.publishUrl(attempt, 'http://127.0.0.1:46001');
    this.started = { gossip: false, owner: 'committed-B' };
    runLate.promise.then(() => {
      // Intentionally retain the pre-authorization canonical mutation/reap
      // behavior. The authorization assertion is fail-closed, not inheritance.
      this.child = lateChild;
      this.url = 'http://127.0.0.1:46999';
      this.started = lateMetadata;
      lateWritten.resolve();
    });
  };
  await withTimeout(observe(KuboRuntime.prototype.start.call(runtime)), 600);
  const publishedChild = runtime.child, publishedUrl = runtime.url;
  const attempt = runtime.activeAttempt, record = runtime.authorization, epoch = runtime.authEpoch;
  runLate.resolve();
  await withTimeout(lateWritten.promise, 600);
  assert.equal(runtime.child, publishedChild);
  assert.equal(runtime.url, publishedUrl);
  assert.equal(attempt.child, lateChild, 'legacy canonical mutation is explicitly retained');
  assert.equal(attempt.url, 'http://127.0.0.1:46999');
  assert.equal(runtime.authorization, record);
  assert.equal(runtime.currentAuthorization(), null, 'canonical mismatch fails closed');
  assert.equal(runtime.started, undefined, 'late metadata cannot attach to either endpoint');
  assert.equal(runtime.authEpoch, epoch);
  assert.equal(runtime.child, publishedChild);
  const stopping = observe(runtime.stop());
  await withTimeout(stopping, 600);
  assert.ok(publishedChild.killCalls.includes('SIGTERM'));
  assert.ok(lateChild.killCalls.includes('SIGTERM'), 'legacy late-child reaping semantics are preserved');
});

test('production-shaped targeted stop clears a legacy null-owned current target', async t => {
  const { runtime } = await runtimeFixture(t);
  const original = new FakeChild(1), replacement = new FakeChild(2);
  runtime.child = original;
  runtime.url = 'http://127.0.0.1:47001';
  runtime.activeAttempt = { child: original };
  runtime.child = replacement;
  runtime.url = 'http://127.0.0.1:47002';
  runtime.activeAttempt = { child: replacement };
  await runtime.stop({ child: original });
  assert.deepEqual(original.killCalls, []);
  assert.deepEqual(replacement.killCalls, []);
  assert.equal(runtime.child, replacement);
  assert.equal(runtime.url, 'http://127.0.0.1:47002');
  await runtime.stop({ child: replacement });
  assert.ok(replacement.killCalls.includes('SIGTERM'));
  assert.equal(runtime.child, null, 'validated targeted removal cannot leave a reaped child installed');
  assert.equal(runtime.url, null);
  assert.equal(runtime.activeAttempt, null);
});

test('activeAttempt without successful commit does not validate owned authorization', async t => {
  const { runtime, calls } = await runtimeFixture(t);
  const child = new FakeChild(1, { autoExit: false });
  const url = 'http://127.0.0.1:48001';
  calls.children.push(child);
  const attempt = runtime.createAttempt();
  attempt.child = child; attempt.url = url; attempt.succeeded = false;
  runtime._child = child; runtime._url = url;
  runtime.childAttempt = attempt; runtime.urlAttempt = attempt; runtime.activeAttempt = attempt;
  runtime.startingAttempt = null;
  const record = runtime.installAuthorization(attempt, child, url, { gossip: true });
  assert.equal(runtime.authorization, record);
  assert.equal(runtime.currentAuthorization(), null);
  assert.equal(runtime.started, undefined);
  await assert.rejects(runtime.requestAt('pubsub/pub', {}, url), /IPFS operation is unavailable/);
  assert.equal(calls.json.some(call => call.command === 'pubsub/pub'), false);
});

test('queue entry materializes and rolls back an exact ownerless undefined record', async t => {
  const { runtime, healthy, healthyUrl } = await ownerlessRollbackFixture(t, {
    metadata: undefined,
    materialize: false,
    suppressMaterialize: false,
  });
  assert.equal(runtime.authorization, null, 'the positive materialization case starts with no record');
  const start = runtime.start.bind(runtime);
  let materialized;
  runtime.start = async function (options) {
    materialized = this.authorization;
    assert.ok(materialized, 'queue entry materializes before invoking start');
    assert.equal(materialized.attempt, null);
    assert.equal(materialized.child, healthy);
    assert.equal(materialized.url, healthyUrl);
    assert.equal(materialized.value, undefined);
    return start(options);
  };
  await assert.rejects(withTimeout(observe(KuboRuntime.prototype.start.call(runtime)), 600), /forced ownerless rollback/);
  assert.ok(materialized);
  assert.equal(runtime.child, healthy);
  assert.equal(runtime.url, healthyUrl);
  assert.equal(runtime.authorization, materialized, 'rollback preserves the queue-materialized record identity');
  assert.equal(runtime.authorization.value, undefined);
  assert.equal(runtime.started, undefined);
});

test('current null-child attempt cannot target and reap an external child', async t => {
  const { runtime, calls } = await runtimeFixture(t);
  const child = new FakeChild(1, { autoExit: false });
  const url = 'http://127.0.0.1:49001';
  calls.children.push(child);
  const owner = runtime.createAttempt();
  owner.child = child; owner.url = url; owner.succeeded = true;
  runtime._child = child; runtime._url = url;
  runtime.childAttempt = owner; runtime.urlAttempt = owner; runtime.activeAttempt = owner;
  runtime.startingAttempt = null;
  const metadata = { gossip: true, owner: 'C' };
  const record = runtime.installAuthorization(owner, child, url, metadata);
  const current = runtime.createAttempt(); // Newest attempt, but child === null.
  assert.equal(runtime.currentAttempt(), current);
  assert.equal(runtime.currentAuthorization(), record);
  const epoch = runtime.authEpoch, tail = runtime.executionTail;
  await runtime.stop({ attempt: current, child });
  assert.equal(current.invalid, false);
  assert.equal(current.controller.signal.aborted, false);
  assert.deepEqual(child.killCalls, []);
  assert.equal(runtime.child, child);
  assert.equal(runtime.url, url);
  assert.equal(runtime.childAttempt, owner);
  assert.equal(runtime.urlAttempt, owner);
  assert.equal(runtime.activeAttempt, owner);
  assert.equal(runtime.authorization, record);
  assert.equal(runtime.currentAuthorization(), record);
  assert.equal(runtime.started, metadata);
  assert.equal(runtime.authEpoch, epoch);
  assert.equal(runtime.executionTail, tail);
});

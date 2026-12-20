import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { registerHooks } from 'node:module';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const STATE_KEY = Symbol.for('frostbyte.ipfs-runtime-abort');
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
          const implementation = globalThis[Symbol.for('frostbyte.ipfs-runtime-abort')].spawn;
          if (!implementation) throw new Error('Unexpected Kubo spawn');
          return implementation(...args);
        }`),
    };
    return nextResolve(specifier, context);
  },
});

const { KuboRuntime } = await import('../src/main/ipfs-runtime.js');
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

class FakeChild extends EventEmitter {
  constructor(generation, autoExit = true) {
    super();
    this.generation = generation;
    this.autoExit = autoExit;
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
    this.exitCode = null;
    this.signalCode = null;
    this.killCalls = [];
  }
  kill(signal) {
    this.killCalls.push(signal);
    if (this.autoExit) queueMicrotask(() => this.exit(signal));
    return true;
  }
  exit(signal = 'SIGTERM') {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.signalCode = signal;
    this.emit('exit', 0, signal);
  }
}

async function runtimeFixture(t, { versionGate = null, autoExit = true } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'frostbyte-runtime-abort-'));
  const directory = path.join(root, 'node');
  const binaryDirectory = path.join(root, 'bin');
  await fs.mkdir(directory, { recursive: true });
  await fs.mkdir(binaryDirectory, { recursive: true });
  await fs.writeFile(path.join(directory, 'config'), '{}');
  const runtime = new KuboRuntime({ directory, binaryDirectory, isolated: true });
  const calls = { verify: 0, spawn: 0, json: [], children: [] };
  runtime.verify = async () => { calls.verify++; };
  runtime.command = async () => ({ stdout: '' });
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const command = new URL(url).pathname.split('/').at(-1);
    calls.json.push({ command, options, url: String(url) });
    if (command !== 'version') throw new Error(`Unexpected RPC ${command}`);
    if (versionGate) await new Promise((resolve, reject) => {
      const cleanup = () => options.signal?.removeEventListener('abort', onAbort);
      const onAbort = () => { cleanup(); reject(options.signal.reason); };
      options.signal?.addEventListener('abort', onAbort, { once: true });
      versionGate.promise.then(() => { cleanup(); resolve(); }, reject);
      if (options.signal?.aborted) onAbort();
    });
    return new Response(JSON.stringify({ Version: '0.43.0' }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  });
  state.spawn = () => {
    calls.spawn++;
    const child = new FakeChild(calls.spawn, autoExit);
    calls.children.push(child);
    queueMicrotask(() => fs.writeFile(path.join(directory, 'api'), '/ip4/127.0.0.1/tcp/12345\n').catch(() => {}));
    return child;
  };
  t.after(async () => {
    if (versionGate) versionGate.resolve();
    await runtime.stop().catch(() => {});
    state.spawn = null;
    await fs.rm(root, { recursive: true, force: true });
  });
  return { runtime, calls, directory };
}

test('already-aborted ensure and start perform no verification or spawn', async t => {
  const { runtime, calls } = await runtimeFixture(t);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(runtime.ensure({ signal: controller.signal }), abortMatcher);
  await assert.rejects(runtime.start({ signal: controller.signal }), abortMatcher);
  assert.equal(calls.verify, 0);
  assert.equal(calls.spawn, 0);
});

test('abort during pre-spawn verification prevents any child process', async t => {
  const gate = deferred();
  const { runtime, calls } = await runtimeFixture(t);
  const verifyStarted = deferred();
  runtime.verify = async () => { calls.verify++; verifyStarted.resolve(); await gate.promise; };
  const controller = new AbortController();
  const ensuring = runtime.ensure({ signal: controller.signal });
  await verifyStarted.promise;
  controller.abort();
  await assert.rejects(withTimeout(ensuring), abortMatcher);
  assert.equal(calls.spawn, 0);
  gate.resolve();
});

test('replacement waits for aborted pre-spawn IO without delaying the aborted caller', async t => {
  const gate = deferred();
  const { runtime, calls } = await runtimeFixture(t);
  const verifyStarted = deferred();
  runtime.verify = async () => {
    calls.verify++;
    if (calls.verify === 1) { verifyStarted.resolve(); await gate.promise; }
  };
  const first = new AbortController();
  const firstEnsure = runtime.ensure({ signal: first.signal });
  await verifyStarted.promise;
  first.abort();
  await assert.rejects(withTimeout(firstEnsure), abortMatcher);
  const secondEnsure = runtime.ensure();
  await delay(20);
  assert.equal(calls.verify, 1, 'old verification IO must retire before replacement starts');
  assert.equal(calls.spawn, 0);
  gate.resolve();
  await withTimeout(secondEnsure);
  assert.equal(calls.verify, 2);
  assert.equal(calls.spawn, 1);
});

test('abort during startup version RPC stops only the spawned child', async t => {
  const gate = deferred();
  const { runtime, calls } = await runtimeFixture(t, { versionGate: gate });
  const controller = new AbortController();
  const ensuring = runtime.ensure({ signal: controller.signal });
  await waitFor(() => calls.json.length > 0, 'startup version RPC');
  controller.abort();
  await assert.rejects(withTimeout(ensuring), abortMatcher);
  assert.equal(calls.children.length, 1);
  assert.ok(calls.children[0].killCalls.includes('SIGTERM'));
  assert.equal(runtime.child, null);
  assert.equal(runtime.url, null);
  assert.ok(calls.json[0].options.signal, 'startup RPC must receive the attempt signal');
  gate.resolve();
});

test('abort while polling for the api file reaps the spawned child', async t => {
  const { runtime, calls } = await runtimeFixture(t);
  state.spawn = () => {
    calls.spawn++;
    const child = new FakeChild(calls.spawn);
    calls.children.push(child);
    return child;
  };
  const controller = new AbortController();
  const ensuring = runtime.ensure({ signal: controller.signal });
  await waitFor(() => calls.spawn === 1, 'spawn before api file exists');
  controller.abort();
  await assert.rejects(withTimeout(ensuring), abortMatcher);
  assert.ok(calls.children[0].killCalls.includes('SIGTERM'));
  assert.equal(runtime.child, null);
  assert.equal(runtime.url, null);
});

test('first queued waiter abort is cleaned before the second starts a fresh generation', async t => {
  const firstGate = deferred();
  const { runtime, calls } = await runtimeFixture(t, { versionGate: firstGate });
  const first = new AbortController(), second = new AbortController();
  const firstEnsure = runtime.ensure({ signal: first.signal });
  const secondEnsure = runtime.ensure({ signal: second.signal });
  let secondSettled = false;
  secondEnsure.then(() => { secondSettled = true; }, () => { secondSettled = true; });
  await waitFor(() => calls.json.length > 0, 'first startup version RPC');
  assert.equal(calls.spawn, 1);

  first.abort();
  await assert.rejects(withTimeout(firstEnsure), abortMatcher);
  assert.ok(calls.children[0].killCalls.includes('SIGTERM'), 'the aborted attempt must reap its own child');
  assert.equal(secondSettled, false, 'the second caller must wait for old cleanup');

  firstGate.resolve();
  await withTimeout(secondEnsure);
  assert.equal(calls.spawn, 2, 'the second caller starts only after the aborted attempt is retired');
  assert.equal(runtime.child, calls.children[1]);
  assert.equal(calls.children[1].killCalls.length, 0);
  second.abort();
});

test('second queued waiter abort does not cancel the first attempt', async t => {
  const gate = deferred();
  const { runtime, calls } = await runtimeFixture(t, { versionGate: gate });
  const first = new AbortController(), second = new AbortController();
  const firstEnsure = runtime.ensure({ signal: first.signal });
  const secondEnsure = runtime.ensure({ signal: second.signal });
  await waitFor(() => calls.json.length > 0, 'first startup version RPC');
  second.abort();
  await assert.rejects(withTimeout(secondEnsure), abortMatcher);
  assert.equal(calls.children[0].killCalls.length, 0, 'the first caller still needs this startup');

  gate.resolve();
  await withTimeout(firstEnsure);
  assert.equal(calls.spawn, 1, 'the successful first attempt is reused without another spawn');
  assert.equal(runtime.child, calls.children[0]);
  assert.equal(calls.children[0].killCalls.length, 0);
  first.abort();
});

test('all waiters abort retires the attempt and a later ensure starts a fresh generation', async t => {
  const firstGate = deferred();
  const { runtime, calls } = await runtimeFixture(t, { versionGate: firstGate });
  const first = new AbortController(), second = new AbortController();
  const firstEnsure = runtime.ensure({ signal: first.signal });
  const secondEnsure = runtime.ensure({ signal: second.signal });
  await waitFor(() => calls.json.length > 0, 'first generation version RPC');
  first.abort(); second.abort();
  await assert.rejects(withTimeout(firstEnsure), abortMatcher);
  await assert.rejects(withTimeout(secondEnsure), abortMatcher);
  assert.ok(calls.children[0].killCalls.includes('SIGTERM'));

  firstGate.resolve();
  const third = new AbortController();
  const thirdEnsure = runtime.ensure({ signal: third.signal });
  await withTimeout(thirdEnsure);
  assert.equal(calls.spawn, 2, 'replacement must not join the retiring starting promise');
  assert.notEqual(runtime.child, calls.children[0]);
  assert.equal(runtime.child, calls.children[1]);
  third.abort();
});

test('targeted stop cannot kill or clear an unrelated replacement child', async t => {
  const { runtime } = await runtimeFixture(t);
  const original = new FakeChild(1), replacement = new FakeChild(2);
  runtime.child = original;
  runtime.url = 'http://127.0.0.1:10001';
  runtime.activeAttempt = { child: original };
  runtime.child = replacement;
  runtime.url = 'http://127.0.0.1:10002';
  runtime.activeAttempt = { child: replacement };

  await runtime.stop({ child: original });
  assert.deepEqual(original.killCalls, [], 'targeted stop is a complete no-op when another child is current');
  assert.deepEqual(replacement.killCalls, [], 'the replacement process must not be killed');
  assert.equal(runtime.child, replacement);
  assert.equal(runtime.url, 'http://127.0.0.1:10002');

  await runtime.stop({ child: replacement });
  assert.ok(replacement.killCalls.includes('SIGTERM'));
  assert.equal(runtime.child, null);
  assert.equal(runtime.url, null);
});

test('targeted stop refuses mismatched child and attempt identities', async t => {
  const { runtime } = await runtimeFixture(t);
  const owned = new FakeChild(1), replacement = new FakeChild(2);
  const attempt = { child: owned, controller: new AbortController() };
  runtime.child = replacement;
  runtime.url = 'http://127.0.0.1:10002';
  runtime.activeAttempt = { child: replacement };
  await runtime.stop({ child: replacement, attempt });
  assert.deepEqual(owned.killCalls, []);
  assert.deepEqual(replacement.killCalls, []);
  assert.equal(runtime.child, replacement);
  assert.equal(runtime.url, 'http://127.0.0.1:10002');
});

test('abort cleanup reaps only its own child and preserves an installed replacement', async t => {
  const gate = deferred();
  const { runtime, calls } = await runtimeFixture(t, { versionGate: gate });
  const controller = new AbortController();
  const ensuring = runtime.ensure({ signal: controller.signal });
  await waitFor(() => calls.json.length > 0, 'owned startup version RPC');
  const owned = calls.children[0], replacement = new FakeChild(2);
  runtime.child = replacement;
  runtime.url = 'http://127.0.0.1:10002';
  runtime.activeAttempt = { child: replacement };
  controller.abort();
  await assert.rejects(withTimeout(ensuring), abortMatcher);
  assert.ok(owned.killCalls.includes('SIGTERM'), 'abort reaps the attempt child even after replacement');
  assert.deepEqual(replacement.killCalls, []);
  assert.equal(runtime.child, replacement);
  assert.equal(runtime.url, 'http://127.0.0.1:10002');
  gate.resolve();
});

test('targeted stop can abort a pending attempt before spawn without waiting for ensure', async t => {
  const gate = deferred();
  const { runtime, calls } = await runtimeFixture(t);
  const verifyStarted = deferred();
  runtime.verify = async () => { calls.verify++; verifyStarted.resolve(); await gate.promise; };
  const ensuring = runtime.ensure();
  await verifyStarted.promise;
  const attempt = ensuring.attempt || runtime.startingAttempt;
  assert.ok(attempt, 'ensure must expose its attempt identity for startup cleanup');
  await runtime.stop({ attempt });
  await assert.rejects(withTimeout(ensuring), abortMatcher);
  assert.equal(calls.spawn, 0);
  gate.resolve();
});

test('abort after start commits but before ensure continuation reaps the owned child', async t => {
  const { runtime, calls } = await runtimeFixture(t);
  const committed = deferred(), release = deferred();
  const start = runtime.start.bind(runtime);
  runtime.start = async options => {
    await start(options);
    if (options.attempt) { committed.resolve(); await release.promise; }
  };
  const controller = new AbortController();
  const ensuring = runtime.ensure({ signal: controller.signal });
  await committed.promise;
  controller.abort();
  release.resolve();
  await assert.rejects(withTimeout(ensuring), abortMatcher);
  assert.ok(calls.children[0].killCalls.includes('SIGTERM'));
  assert.equal(runtime.child, null);
  assert.equal(runtime.url, null);
});

test('abort after successful ensure has no delayed effect on the healthy child', async t => {
  const { runtime, calls } = await runtimeFixture(t);
  const controller = new AbortController();
  await runtime.ensure({ signal: controller.signal });
  const child = runtime.child;
  controller.abort();
  await delay(30);
  assert.equal(runtime.child, child);
  assert.equal(runtime.url, 'http://127.0.0.1:12345');
  assert.deepEqual(child.killCalls, []);
  assert.equal(calls.spawn, 1);
});

test('normal unblocked ensure and legacy stop retain their behavior', async t => {
  const { runtime, calls } = await runtimeFixture(t);
  await runtime.ensure();
  assert.equal(calls.spawn, 1);
  assert.equal(runtime.child, calls.children[0]);
  assert.equal(runtime.url, 'http://127.0.0.1:12345');
  await runtime.stop();
  assert.ok(calls.children[0].killCalls.includes('SIGTERM'));
  assert.equal(runtime.child, null);
  assert.equal(runtime.url, null);
});

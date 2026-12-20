import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { registerHooks } from 'node:module';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import ssh2 from 'ssh2';
import { setNetworkActivityPolicy } from '../src/main/torrent-policy.js';

const STATE_KEY = Symbol.for('frostbyte.spark-transport-policy-race');
const state = globalThis[STATE_KEY] = {
  spawns: [], connects: [], Client: null,
  spawn: (real, ...args) => real(...args),
};
const hookSource = source => `data:text/javascript,${encodeURIComponent(source)}`;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (!context.parentURL?.includes('/src/main/spark.js')) return nextResolve(specifier, context);
    if (specifier === 'node:child_process') return {
      shortCircuit: true,
      url: hookSource(`import { spawn as realSpawn } from 'node:child_process';
        export function spawn(...args) { return globalThis[Symbol.for('frostbyte.spark-transport-policy-race')].spawn(realSpawn, ...args); }`),
    };
    if (specifier === 'ssh2') return {
      shortCircuit: true,
      url: hookSource(`import real from ${JSON.stringify(import.meta.resolve('ssh2'))};
        const state = globalThis[Symbol.for('frostbyte.spark-transport-policy-race')];
        class ControlledClient { constructor(...args) { return new (state.Client || real.Client)(...args); } }
        export default new Proxy(real, { get(target, property) {
          if (property === 'Client') return ControlledClient;
          return Reflect.get(target, property, target);
        } });`),
    };
    return nextResolve(specifier, context);
  },
});

const { sparkExecute, inspectSparkHost, sparkRequest, generateSparkKeyPair } = await import('../src/main/spark.js');
const { installSparkCompanion, SPARK_INSTALL_COMMAND } = await import('../src/main/spark-installer.js');
const allowNetwork = () => setNetworkActivityPolicy(() => ({ migration: false, restart: false }));
const blockNetwork = () => setNetworkActivityPolicy(() => ({ migration: true, restart: false }));
const direct = { mode: 'password', host: '127.0.0.1', username: 'fixture', port: 22, hostKey: '' };
const inspectionKey = ssh2.utils.parseKey(generateSparkKeyPair().private).getPublicSSH();

test.afterEach(() => {
  setNetworkActivityPolicy();
  state.spawns.length = 0; state.connects.length = 0; state.Client = null;
  state.spawn = (real, ...args) => real(...args);
});

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
  child.stdin = { on() {}, end() { queueMicrotask(() => child.emit('close', 0)); } };
  child.kill = () => {};
  return child;
}

class FakeClient extends EventEmitter {
  connect(options) {
    state.connects.push('connect');
    if (options.authHandler) options.hostVerifier(inspectionKey);
    else queueMicrotask(() => this.emit('ready'));
  }
  exec(command, callback) {
    const stream = new EventEmitter(); stream.stderr = new EventEmitter();
    stream.end = () => queueMicrotask(() => {
      stream.emit('data', Buffer.from(JSON.stringify({ ok: true, data: { command } })));
      stream.emit('close', 0);
    });
    callback(null, stream);
  }
  end() {} destroy() {}
}

test('native spawn rechecks policy at the final boundary and retains an unblocked control', async () => {
  let checks = 0;
  state.spawn = () => { state.spawns.push('spawn'); return fakeChild(); };
  // Entry, Promise-body, then the native-specific pre-spawn check.
  setNetworkActivityPolicy(() => ({ migration: ++checks >= 3, restart: false }));
  const denied = sparkExecute({ mode: 'ssh', host: 'fixture' }, 'controlled', { input: '{"action":"status"}\n' });
  await assert.rejects(denied, error => error.code === 'FROSTBYTE_NETWORK_MIGRATION_REQUIRED');
  assert.equal(state.spawns.length, 0);
  assert.equal(checks, 3, 'the denial must occur at the final pre-spawn check');

  allowNetwork();
  const result = await sparkExecute({ mode: 'ssh', host: 'fixture' }, 'controlled', { input: '{"action":"status"}\n' });
  assert.equal(result.code, 0);
  assert.equal(state.spawns.length, 1);
});

test('direct connect and host inspection recheck at their final pre-connect boundaries', async () => {
  state.Client = FakeClient;
  let directChecks = 0;
  setNetworkActivityPolicy(() => ({ migration: ++directChecks >= 3, restart: false }));
  await assert.rejects(sparkExecute(direct, 'controlled', { input: '{"action":"status"}\n' }), error => error.code === 'FROSTBYTE_NETWORK_MIGRATION_REQUIRED');
  assert.equal(directChecks, 3, 'entry and Promise-body checks pass; pre-connect check denies');
  let inspectChecks = 0;
  setNetworkActivityPolicy(() => ({ migration: ++inspectChecks >= 2, restart: false }));
  await assert.rejects(inspectSparkHost(direct), error => error.code === 'FROSTBYTE_NETWORK_MIGRATION_REQUIRED');
  assert.equal(inspectChecks, 2, 'inspection denies at its final pre-connect check');
  assert.equal(state.connects.length, 0);

  setNetworkActivityPolicy(() => { throw new Error('policy unavailable'); });
  assert.throws(() => sparkExecute(direct, 'controlled', { input: '{"action":"status"}\n' }), error => error.code === 'FROSTBYTE_NETWORK_MIGRATION_REQUIRED');
  assert.equal(state.connects.length, 0);

  allowNetwork();
  const executed = await sparkExecute(direct, 'controlled', { input: '{"action":"status"}\n' });
  assert.equal(executed.code, 0);
  const identity = await inspectSparkHost(direct);
  assert.equal(identity.hostKey, inspectionKey.toString('base64'));
  assert.equal(state.connects.length, 2);
});

test('a cached restricted pairing rechecks policy before completing without another SSH connection', async () => {
  // Use the real loopback composition in assistant-preflight-gate for pending
  // waiters; this controlled cached-request check isolates the completion gate.
  state.Client = FakeClient;
  allowNetwork();
  const profile = { ...direct, privateKey: generateSparkKeyPair().private, publicKey: generateSparkKeyPair().public, hostKey: inspectionKey.toString('base64') };
  // FakeClient's ordinary RPC response is sufficient for pairing ping only when
  // shaped as restricted; use a focused client for this cache scenario.
  class PairingClient extends FakeClient {
    exec(command, callback) {
      const stream = new EventEmitter(); stream.stderr = new EventEmitter();
      stream.end = () => queueMicrotask(() => {
        stream.emit('data', Buffer.from(JSON.stringify({ ok: true, data: { restricted: true } })));
        stream.emit('close', 0);
      });
      callback(null, stream);
    }
  }
  state.Client = PairingClient;
  // The public/private pair must match for pairingIdentity/normalization.
  const keys = generateSparkKeyPair();
  profile.privateKey = keys.private; profile.publicKey = keys.public;
  await sparkRequest(profile, { action: 'pairing:ping' });
  const before = state.connects.length;
  let checks = 0;
  setNetworkActivityPolicy(() => ({ migration: ++checks >= 3, restart: false }));
  await assert.rejects(sparkRequest(profile, { action: 'pairing:ping' }), error => error.code === 'FROSTBYTE_NETWORK_MIGRATION_REQUIRED');
  assert.equal(checks, 3, 'entry, preflight entry, and cached completion are all checked');
  assert.equal(state.connects.length, before);
});

test('aborting one shared pairing waiter does not cancel a surviving waiter', async () => {
  allowNetwork();
  let entered, release;
  const holding = new Promise(resolve => { entered = resolve; });
  let held = true, input = '';
  class WaiterClient extends FakeClient {
    exec(command, callback) {
      const stream = new EventEmitter(); stream.stderr = new EventEmitter(); input = '';
      stream.on('data', chunk => { input += chunk; });
      stream.end = () => {
        const respond = () => queueMicrotask(() => {
          stream.emit('data', Buffer.from(JSON.stringify({ ok: true, data: { restricted: true } })));
          stream.emit('close', 0);
        });
        if (held) { held = false; release = respond; entered(); }
        else respond();
      };
      callback(null, stream);
    }
  }
  state.Client = WaiterClient;
  const keys = generateSparkKeyPair();
  const profile = { ...direct, privateKey: keys.private, publicKey: keys.public, hostKey: inspectionKey.toString('base64') };
  const controller = new AbortController();
  const first = sparkRequest(profile, { action: 'pairing:ping' }, { signal: controller.signal });
  const firstFailure = assert.rejects(first, /cancel/i);
  const second = sparkRequest(profile, { action: 'pairing:ping' });
  await holding;
  controller.abort();
  await firstFailure;
  let secondSettled = false;
  second.finally(() => { secondSettled = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(secondSettled, false, 'the surviving waiter remains pending');
  release();
  await second;
  assert.equal(secondSettled, true);
});

async function bundle(t) {
  const directory = await fs.mkdtemp(path.join(import.meta.dirname, '.spark-policy-race-bundle-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const archive = Buffer.from('controlled archive'), installer = Buffer.from('controlled installer');
  const digest = value => crypto.createHash('sha256').update(value).digest('hex');
  await Promise.all([
    fs.writeFile(path.join(directory, 'manifest.json'), JSON.stringify({ schemaVersion: 1, archive: 'source.tar.gz', installer: 'onboard.py', version: '1.2.3', bytes: archive.length, sha256: digest(archive), installerSha256: digest(installer) })),
    fs.writeFile(path.join(directory, 'source.tar.gz'), archive),
    fs.writeFile(path.join(directory, 'onboard.py'), installer),
  ]);
  return directory;
}

function realInstallerExecutor(calls, remote, visit) {
  return async (command, options) => {
    assert.equal(command, SPARK_INSTALL_COMMAND);
    const payload = JSON.parse(options.input);
    calls.push(payload.action);
    await visit?.(payload.action, options);
    if (payload.action === 'finalize' && remote.failFinalize) return { code: 1, stdout: '', stderr: 'controlled finalize failure' };
    if (payload.action === 'build' && remote.failBuild) return { code: 1, stdout: '', stderr: 'controlled build failure' };
    return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, data: payload.action === 'activate' ? { status: { version: '1.2.3' } } : true }) };
  };
}

test('REAL installer cannot execute signal-less rollback after a gate flip; recovery journal remains retryable', async t => {
  allowNetwork();
  const bundleDir = await bundle(t), calls = [], remote = { activated: false, journal: false, failFinalize: true };
  const execute = realInstallerExecutor(calls, remote, action => {
    if (action === 'activate') { remote.activated = true; remote.journal = true; remote.recoverAfter = Date.now() + 60000; }
    if (action === 'finalize') blockNetwork();
  });
  await assert.rejects(installSparkCompanion({ execute, bundleDir, downloadDir: '/srv/models', sessionId: 'controlled-session' }), error => {
    assert.equal(error.code, 'FROSTBYTE_NETWORK_MIGRATION_REQUIRED');
    assert.equal(error instanceof AggregateError, true);
    return true;
  });
  assert.deepEqual(calls, ['prepare', 'build', 'activate', 'finalize']);
  assert.equal(remote.activated, true);
  assert.equal(remote.journal, true, 'blocked rollback must not delete remote recovery intent');

  // A later unblocked prepare is the installer's existing recovery entry point,
  // but only after the remote journal's recovery window has expired.
  assert.ok(remote.recoverAfter > Date.now());
  allowNetwork(); remote.failFinalize = false; remote.recoverAfter = 0; calls.length = 0;
  const retry = realInstallerExecutor(calls, remote, action => {
    if (action === 'prepare') { assert.equal(remote.journal, true); assert.equal(remote.recoverAfter <= Date.now(), true); remote.activated = false; remote.journal = false; }
  });
  await installSparkCompanion({ execute: retry, bundleDir, downloadDir: '/srv/models', sessionId: 'controlled-session' });
  assert.deepEqual(calls, ['prepare', 'build', 'activate', 'finalize']);
});

test('REAL installer defers blocked cleanup and preserves unblocked rollback safety', async t => {
  allowNetwork();
  const bundleDir = await bundle(t), calls = [], remote = { staged: false, failBuild: true };
  const execute = realInstallerExecutor(calls, remote, action => {
    if (action === 'prepare') remote.staged = true;
    if (action === 'build') blockNetwork();
    if (action === 'cleanup') remote.staged = false;
  });
  await assert.rejects(installSparkCompanion({ execute, bundleDir, downloadDir: '/srv/models', sessionId: 'controlled-session' }), error => error.code === 'FROSTBYTE_NETWORK_MIGRATION_REQUIRED');
  assert.deepEqual(calls, ['prepare', 'build']);
  assert.equal(remote.staged, true, 'blocked cleanup leaves the staged journal for retry');

  allowNetwork(); remote.failBuild = false; calls.length = 0; remote.failFinalize = true;
  const retry = realInstallerExecutor(calls, remote, action => {
    if (action === 'prepare') remote.staged = true;
    if (action === 'activate') remote.activated = true;
    if (action === 'rollback') { remote.activated = false; remote.restored = true; }
    if (action === 'cleanup') remote.staged = false;
  });
  await assert.rejects(installSparkCompanion({ execute: retry, bundleDir, downloadDir: '/srv/models', sessionId: 'controlled-session' }), /controlled finalize failure/);
  assert.deepEqual(calls, ['prepare', 'build', 'activate', 'finalize', 'rollback', 'cleanup']);
  assert.equal(remote.restored, true);
  assert.equal(remote.staged, false);
});

test('REAL installer policy evaluation errors fail closed before rollback or cleanup executors', async t => {
  allowNetwork();
  const bundleDir = await bundle(t), calls = [], remote = { failFinalize: true };
  const execute = realInstallerExecutor(calls, remote, action => {
    if (action === 'finalize') setNetworkActivityPolicy(() => { throw new Error('policy unavailable'); });
  });
  await assert.rejects(installSparkCompanion({ execute, bundleDir, downloadDir: '/srv/models', sessionId: 'controlled-session' }), error => error.code === 'FROSTBYTE_NETWORK_MIGRATION_REQUIRED');
  assert.deepEqual(calls, ['prepare', 'build', 'activate', 'finalize']);
});

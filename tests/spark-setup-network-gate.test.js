import test from 'node:test';
import assert from 'node:assert/strict';
import { SparkSetup, SPARK_PROBE_COMMAND, SPARK_PAIR_COMMAND } from '../src/main/spark-setup.js';
import { setNetworkActivityPolicy } from '../src/main/torrent-policy.js';

const device = { hostname: 'fixture-spark', architecture: 'aarch64', platform: 'linux', home: '/home/tester' };
const status = { version: '0.4.1', protocolVersion: 1, hostname: device.hostname, downloadDir: '/home/tester/FrostByte' };
const credentials = { mode: 'password', host: '192.0.2.2', username: 'tester', port: 22, password: 'fixture-secret' };
const probeResult = () => ({ code: 0, stderr: '', stdout: JSON.stringify({
  device, downloadDir: status.downloadDir,
  requirements: { dockerInstalled: true, dockerAccess: true, agentInstalled: false, containerConflict: false, desktopSession: true },
}) });
const allowNetwork = () => setNetworkActivityPolicy(() => ({ migration: false, restart: false }));
const blockNetwork = () => setNetworkActivityPolicy(() => ({ migration: true, restart: false }));
const pairingActions = calls => calls.filter(call => call.command === SPARK_PAIR_COMMAND)
  .map(call => JSON.parse(call.options.input).action);

test.afterEach(() => setNetworkActivityPolicy());

function harness(t, { installer, holdRemove = false, waitForAbort = true } = {}) {
  const calls = [], saved = [];
  let statusStarted, releaseStatus, removeStarted, releaseRemove, installerStarted;
  const statusEntered = new Promise(resolve => { statusStarted = resolve; });
  const statusHeld = new Promise(resolve => { releaseStatus = resolve; });
  const removeEntered = new Promise(resolve => { removeStarted = resolve; });
  const removeHeld = new Promise(resolve => { releaseRemove = resolve; });
  const installEntered = new Promise(resolve => { installerStarted = resolve; });
  const setup = new SparkSetup({
    bundleDir: '/bundled',
    inspect: async () => ({ hostKey: 'host-key', fingerprint: 'SHA256:fixture', hostKeyType: 'ssh-ed25519' }),
    generateKeyPair: () => ({ private: 'fixture-private-key', public: 'ssh-ed25519 fixture-public-key' }),
    encryptKey: () => 'encrypted-fixture',
    execute: async (profile, command, options = {}) => {
      calls.push({ profile, command, options });
      if (command === SPARK_PROBE_COMMAND) return probeResult();
      if (command === 'rollback') return { code: 0, stderr: '', stdout: '{}' };
      if (command === SPARK_PAIR_COMMAND) {
        if (JSON.parse(options.input).action === 'remove') {
          removeStarted();
          if (holdRemove) await removeHeld;
        }
        return { code: 0, stderr: '', stdout: '{}' };
      }
      throw new Error(`Unexpected command: ${command}`);
    },
    request: async (profile, request, options = {}) => {
      calls.push({ profile, request, options });
      assert.equal(request.action, 'status');
      statusStarted();
      if (waitForAbort) await new Promise(resolve => {
        if (options.signal?.aborted) resolve();
        else options.signal?.addEventListener('abort', resolve, { once: true });
      });
      await statusHeld;
      throw new Error('Device setup cancelled.');
    },
    saveConnection: (profile, host) => saved.push({ profile, host }),
    installer: installer || (async () => {}),
  });
  t.after(async () => {
    releaseStatus(); releaseRemove();
    await setup.shutdown();
  });
  return { setup, calls, saved, statusEntered, releaseStatus, removeEntered, releaseRemove,
    installEntered, markInstallerStarted: installerStarted };
}

async function trustedProbe(setup) {
  return setup.probe({ ...credentials, trustFingerprint: 'SHA256:fixture' });
}

async function busySetup(t, options) {
  allowNetwork();
  const context = harness(t, options);
  const probe = await trustedProbe(context.setup);
  const session = context.setup.sessions.get(probe.sessionId);
  const run = context.setup.install({ sessionId: probe.sessionId, downloadDir: '/models' });
  const runFailure = assert.rejects(run, /Device setup cancelled/);
  await context.statusEntered;
  return { ...context, id: probe.sessionId, session, runFailure };
}

function assertLocalTeardown(context) {
  assert.equal(context.session.controller.signal.aborted, true);
  assert.equal(context.session.profile, null);
  assert.equal(context.setup.sessions.size, 0);
  assert.equal(context.saved.length, 0);
}

test('blocked cancel completes local teardown without pairing removal or delayed cleanup', async t => {
  const context = await busySetup(t);
  blockNetwork();
  const cancelling = context.setup.cancel(context.id);
  assert.equal(context.session.controller.signal.aborted, true);
  context.releaseStatus();
  await context.runFailure;
  await cancelling;
  assertLocalTeardown(context);
  assert.deepEqual(pairingActions(context.calls), ['add']);

  allowNetwork();
  await context.setup.cancel(context.id);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(pairingActions(context.calls), ['add']);
});

test('unblocked cancel retains one signal-less pairing removal', async t => {
  const context = await busySetup(t);
  const cancelling = context.setup.cancel(context.id);
  context.releaseStatus();
  await context.runFailure;
  await cancelling;
  assertLocalTeardown(context);
  assert.deepEqual(pairingActions(context.calls), ['add', 'remove']);
  const removal = context.calls.filter(call => call.command === SPARK_PAIR_COMMAND).at(-1);
  assert.equal(removal.options.timeout, 15000);
  assert.equal(removal.options.signal, undefined);
});

test('unblocking while a blocked cancel is awaiting cannot release delayed removal', async t => {
  const context = await busySetup(t);
  blockNetwork();
  const cancelling = context.setup.cancel(context.id);
  assert.equal(context.session.controller.signal.aborted, true);
  allowNetwork();
  context.releaseStatus();
  await context.runFailure;
  await cancelling;
  assertLocalTeardown(context);
  assert.deepEqual(pairingActions(context.calls), ['add']);
});

test('blocking while an unblocked cancel is awaiting suppresses removal at the final boundary', async t => {
  const context = await busySetup(t);
  const cancelling = context.setup.cancel(context.id);
  assert.equal(context.session.controller.signal.aborted, true);
  blockNetwork();
  context.releaseStatus();
  await context.runFailure;
  await cancelling;
  assertLocalTeardown(context);
  assert.deepEqual(pairingActions(context.calls), ['add']);
});

test('policy evaluation failure fails closed while local cancel completes', async t => {
  const context = await busySetup(t);
  setNetworkActivityPolicy(() => { throw new Error('policy unavailable'); });
  const cancelling = context.setup.cancel(context.id);
  context.releaseStatus();
  await context.runFailure;
  await cancelling;
  assertLocalTeardown(context);
  assert.deepEqual(pairingActions(context.calls), ['add']);
});

test('an unblocked retry of a retained session re-evaluates cleanup policy', async t => {
  allowNetwork();
  const context = harness(t, { waitForAbort: false });
  const probe = await trustedProbe(context.setup);
  blockNetwork();
  const blockedRun = context.setup.install({ sessionId: probe.sessionId, downloadDir: '/models' });
  const blockedFailure = assert.rejects(blockedRun, /Device setup cancelled/);
  await context.statusEntered;
  context.releaseStatus();
  await blockedFailure;
  assert.deepEqual(pairingActions(context.calls), ['add']);
  assert.equal(context.setup.sessions.size, 1);

  allowNetwork();
  const retry = context.setup.install({ sessionId: probe.sessionId, downloadDir: '/models' });
  await assert.rejects(retry, /Device setup cancelled/);
  // The first blocked attempt's key is removed before the replacement is added.
  assert.deepEqual(pairingActions(context.calls), ['add', 'remove', 'add', 'remove']);
  const removals = context.calls.filter(call => call.command === SPARK_PAIR_COMMAND && JSON.parse(call.options.input).action === 'remove');
  const additions = context.calls.filter(call => call.command === SPARK_PAIR_COMMAND && JSON.parse(call.options.input).action === 'add');
  assert.equal(JSON.parse(removals[0].options.input).publicKey, JSON.parse(additions[0].options.input).publicKey);
  assert.equal(JSON.parse(removals[1].options.input).publicKey, JSON.parse(additions[1].options.input).publicKey);
  assert.equal(context.setup.sessions.size, 1);
});

test('a policy flip during pending removal cannot start another RPC or change abort semantics', async t => {
  const context = await busySetup(t, { holdRemove: true });
  const cancelling = context.setup.cancel(context.id);
  context.releaseStatus();
  await context.removeEntered;
  assert.deepEqual(pairingActions(context.calls), ['add', 'remove']);
  const removal = context.calls.filter(call => call.command === SPARK_PAIR_COMMAND).at(-1);
  assert.equal(removal.options.signal, undefined);

  blockNetwork();
  const repeatedCancel = context.setup.cancel(context.id);
  context.releaseRemove();
  await context.runFailure;
  await Promise.all([cancelling, repeatedCancel]);
  assertLocalTeardown(context);
  assert.deepEqual(pairingActions(context.calls), ['add', 'remove']);
});

test('blocked cancel still waits for signal-less installer rollback', async t => {
  allowNetwork();
  let context;
  context = harness(t, { installer: async ({ signal, execute }) => {
    context.markInstallerStarted();
    await new Promise(resolve => {
      if (signal.aborted) resolve();
      else signal.addEventListener('abort', resolve, { once: true });
    });
    await execute('rollback', {});
    throw new Error('cancelled');
  } });
  const probe = await trustedProbe(context.setup);
  const session = context.setup.sessions.get(probe.sessionId);
  const run = context.setup.install({ sessionId: probe.sessionId, downloadDir: '/models' });
  const runFailure = assert.rejects(run, /cancelled/);
  await context.installEntered;
  blockNetwork();
  const cancelling = context.setup.cancel(probe.sessionId);
  await runFailure;
  await cancelling;
  assert.equal(session.controller.signal.aborted, true);
  assert.equal(session.profile, null);
  assert.equal(context.setup.sessions.size, 0);
  const rollbacks = context.calls.filter(call => call.command === 'rollback');
  assert.equal(rollbacks.length, 1);
  assert.equal(rollbacks[0].options.signal, undefined);
  assert.deepEqual(pairingActions(context.calls), []);
});

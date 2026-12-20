import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  sparkExecute,
  sparkRequest,
  inspectSparkHost,
  setSparkEgressGuard,
  isSparkNetworkTransfer,
  assertSparkNetworkAllowed,
} from '../src/main/spark.js';
import { installSparkCompanion } from '../src/main/spark-installer.js';

const ERROR_CODE = 'FROSTBYTE_REMOTE_EGRESS_UNPROTECTED';
const validProfile = { mode: 'password', host: '127.0.0.1', username: 'frostbyte-test', port: 22 };

test.afterEach(() => setSparkEgressGuard(null));

function isEgressError(error) {
  assert.equal(error?.code, ERROR_CODE);
  assert.match(error?.message || '', /direct/i);
  assert.match(error?.message || '', /manually stop/i);
  assert.match(error?.message || '', /anonymous routing/i);
  return true;
}

function untouchedProfile() {
  return Object.defineProperty({}, 'mode', { get() { throw new Error('Profile was used before egress enforcement.'); } });
}

async function installerBundle(t) {
  const bundleDir = await fs.mkdtemp(path.join(import.meta.dirname, '.spark-egress-bundle-'));
  t.after(() => fs.rm(bundleDir, { recursive: true, force: true }));
  const archive = Buffer.from('controlled archive bytes');
  const installer = Buffer.from('controlled installer bytes');
  const digest = value => crypto.createHash('sha256').update(value).digest('hex');
  const manifest = {
    schemaVersion: 1,
    archive: 'source.tar.gz',
    installer: 'onboard.py',
    version: '1.2.3',
    bytes: archive.length,
    sha256: digest(archive),
    installerSha256: digest(installer),
  };
  await Promise.all([
    fs.writeFile(path.join(bundleDir, 'manifest.json'), JSON.stringify(manifest)),
    fs.writeFile(path.join(bundleDir, 'source.tar.gz'), archive),
    fs.writeFile(path.join(bundleDir, 'onboard.py'), installer),
  ]);
  return bundleDir;
}

function installerExecutor(calls, { onAction, failFinalize = false, failRollback = false } = {}) {
  return async (command, options) => {
    const payload = JSON.parse(options.input);
    calls.push(payload.action);
    await onAction?.(payload.action);
    if (payload.action === 'finalize' && failFinalize) return { code: 1, stdout: '', stderr: 'controlled finalize failure' };
    if (payload.action === 'rollback' && failRollback) return { code: 1, stdout: '', stderr: 'controlled rollback failure' };
    return {
      code: 0,
      stderr: '',
      stdout: JSON.stringify({ ok: true, data: payload.action === 'activate' ? { status: { version: '1.2.3' } } : true }),
    };
  };
}

test('only source-proven reads and non-starting stop/remove operations bypass an active guard', () => {
  const safe = [
    { action: 'status' },
    { action: 'files', root: '/models', relative: '' },
    { action: 'device:telemetry' },
    { action: 'device:recipes' },
    { action: 'assistant:models' },
    { action: 'host:folders', path: '/models' },
    { action: 'pairing:ping' },
    { action: 'pairing:revoke' },
    { action: 'assistant:chat:cancel', stream: 's_controlled' },
    { action: 'device:control', operation: 'check', recipeId: 'controlled' },
    { action: 'device:control', operation: 'stop', recipeId: 'controlled' },
    { action: 'ipfs:control', operation: 'pause', id: 'controlled' },
    { action: 'ipfs:control', operation: 'cancel', id: 'controlled' },
    { action: 'ipfs:control', operation: 'clear', id: 'controlled' },
    { action: 'hf:clear' },
    { action: 'hf:remove', id: 'controlled' },
  ];
  let callbackCalls = 0;
  setSparkEgressGuard(() => { callbackCalls++; return true; });
  for (const request of safe) {
    assert.equal(isSparkNetworkTransfer(request), false, request.action);
    assert.doesNotThrow(() => assertSparkNetworkAllowed(request), request.action);
  }
  assert.equal(callbackCalls, 0, 'allowlisted requests must not reach the blocking callback');
});

test('network, lifecycle, ambiguous, malformed, and future actions fail closed under an active guard', () => {
  const blocked = [
    { action: 'torrent:add' }, { action: 'torrent:pause' }, { action: 'torrent:resume' }, { action: 'torrent:remove' },
    { action: 'hf:add' }, { action: 'hf:pause' }, { action: 'hf:resume' }, { action: 'hf:restore' }, { action: 'hf:peer' },
    { action: 'ipfs:inspect' }, { action: 'ipfs:add' }, { action: 'ipfs:sharing', enabled: true }, { action: 'ipfs:sharing', enabled: false },
    { action: 'ipfs:control', operation: 'resume' }, { action: 'ipfs:control', operation: 'restore' },
    { action: 'ipfs:control', operation: 'remove' }, { action: 'ipfs:control', operation: 'kind' }, { action: 'ipfs:control' },
    { action: 'inventory:remove' }, { action: 'inventory:kind' },
    { action: 'inventory:sharing', enabled: true }, { action: 'inventory:sharing', enabled: false },
    { action: 'seed' }, { action: 'assistant:chat:start' },
    { action: 'device:control', operation: 'start' }, { action: 'device:control' }, { action: 'device:start' },
    { action: 'prepare' }, { action: 'build' }, { action: 'activate' }, { action: 'finalize' },
    { action: 'rollback' }, { action: 'cleanup' }, { action: 'watchdog' },
    { action: 'add' }, { action: 'remove' }, { action: 'migrate' },
    { action: 'future:action' }, { action: '' }, {}, null, [], undefined,
  ];
  setSparkEgressGuard(() => true);
  for (const request of blocked) {
    assert.equal(isSparkNetworkTransfer(request), true, JSON.stringify(request));
    assert.throws(() => assertSparkNetworkAllowed(request), isEgressError, JSON.stringify(request));
  }
});

test('guard callback controls transfers and null reset restores direct mode', () => {
  const request = { action: 'hf:add', id: 'controlled' };
  let callbackCalls = 0;
  setSparkEgressGuard(candidate => {
    callbackCalls++;
    assert.equal(candidate, request);
    return false;
  });
  assert.doesNotThrow(() => assertSparkNetworkAllowed(request));
  assert.equal(callbackCalls, 1);
  setSparkEgressGuard(null);
  assert.doesNotThrow(() => assertSparkNetworkAllowed({ action: 'future:action' }));
  assert.equal(callbackCalls, 1);
});

test('a false callback permits known and unknown transfers while active guards block them', () => {
  const transfers = [
    { action: 'hf:add' }, { action: 'device:start' }, { action: 'spark:inspect-host' },
    { action: 'device:control', operation: 'start' }, { action: 'ipfs:control', operation: 'resume' },
    { action: 'prepare' }, { action: 'add' }, { action: 'remove' }, { action: 'migrate' },
    { action: 'future:action' }, { action: 'spark:execute:unknown' }, null, {},
    { action: 'device:control', operation: 'future' }, { action: 'ipfs:control', operation: 'future' },
  ];
  let callbackCalls = 0;
  setSparkEgressGuard(() => { callbackCalls++; return false; });
  for (const request of transfers) {
    assert.equal(isSparkNetworkTransfer(request), true, JSON.stringify(request));
    assert.doesNotThrow(() => assertSparkNetworkAllowed(request), JSON.stringify(request));
  }
  assert.equal(callbackCalls, transfers.length);
  setSparkEgressGuard(() => true);
  for (const request of transfers) assert.throws(() => assertSparkNetworkAllowed(request), isEgressError, JSON.stringify(request));
});

test('password host inspection asserts before profile validation or SSH connection', () => {
  setSparkEgressGuard(() => true);
  const profile = Object.defineProperty({}, 'host', { get() { throw new Error('Profile was used before egress enforcement.'); } });
  assert.throws(() => inspectSparkHost(profile), isEgressError);
});

test('sparkRequest rejects add, resume, and unknown actions before touching the profile or transport', async () => {
  setSparkEgressGuard(() => true);
  for (const request of [{ action: 'hf:add' }, { action: 'torrent:resume' }, { action: 'future:action' }]) {
    await assert.rejects(sparkRequest(untouchedProfile(), request), isEgressError);
  }
});

test('sparkExecute rejects actual, unknown, and missing request payloads before profile or spawn work', () => {
  setSparkEgressGuard(() => true);
  for (const input of [JSON.stringify({ action: 'hf:add' }), JSON.stringify({ action: 'future:action' }), '{not json', undefined]) {
    assert.throws(() => sparkExecute(untouchedProfile(), 'controlled-command', { input }), isEgressError);
  }
});

test('no guard and guard reset preserve direct transport validation without network access', () => {
  const oversized = JSON.stringify({ action: 'hf:add', padding: 'x'.repeat(12 * 1024 ** 2) });
  assert.throws(() => sparkExecute(validProfile, 'controlled-command', { input: oversized }), /request is too large/);
  setSparkEgressGuard(() => true);
  assert.throws(() => sparkExecute(validProfile, 'controlled-command', { input: oversized }), isEgressError);
  setSparkEgressGuard(null);
  assert.throws(() => sparkExecute(validProfile, 'controlled-command', { input: oversized }), /request is too large/);
});

test('installer blocks activation before the injected executor and preserves the egress error', async t => {
  const bundleDir = await installerBundle(t);
  const calls = [];
  let startChecks = 0;
  setSparkEgressGuard(request => {
    if (request.action !== 'device:start') return false;
    startChecks++;
    return startChecks === 2; // Allow prepare recovery; block the following activation.
  });
  const execute = installerExecutor(calls);
  await assert.rejects(installSparkCompanion({ execute, bundleDir, downloadDir: '/srv/models', sessionId: 'controlled-session' }), isEgressError);
  assert.deepEqual(calls, ['prepare', 'build', 'cleanup']);
  assert.equal(calls.includes('activate'), false);
  assert.equal(startChecks, 3, 'activation and cleanup both require an explicit device:start decision');
});

test('installer preparation recovery is guarded before any remote executor call', async t => {
  const bundleDir = await installerBundle(t);
  const calls = [];
  setSparkEgressGuard(() => true);
  const execute = installerExecutor(calls);
  await assert.rejects(installSparkCompanion({ execute, bundleDir, downloadDir: '/srv/models', sessionId: 'controlled-session' }), isEgressError);
  assert.deepEqual(calls, []);
});

test('installer rollback cannot restart the previous companion without an egress decision', async t => {
  const bundleDir = await installerBundle(t);
  const calls = [];
  const execute = installerExecutor(calls, {
    failFinalize: true,
    onAction: action => { if (action === 'finalize') setSparkEgressGuard(() => true); },
  });
  await assert.rejects(installSparkCompanion({ execute, bundleDir, downloadDir: '/srv/models', sessionId: 'controlled-session' }), isEgressError);
  assert.deepEqual(calls, ['prepare', 'build', 'activate', 'finalize']);
  assert.equal(calls.includes('rollback'), false);
});

test('installer preserves an original egress error when rollback also fails', async t => {
  const bundleDir = await installerBundle(t);
  const calls = [];
  const execute = installerExecutor(calls, {
    failRollback: true,
    onAction: action => {
      if (action === 'activate') setSparkEgressGuard(request => request.action === 'hf:add');
      if (action === 'finalize') assertSparkNetworkAllowed({ action: 'hf:add' });
    },
  });
  await assert.rejects(installSparkCompanion({ execute, bundleDir, downloadDir: '/srv/models', sessionId: 'controlled-session' }), isEgressError);
  assert.deepEqual(calls, ['prepare', 'build', 'activate', 'finalize', 'rollback']);
});

test('installer cleanup egress failure is not hidden by an abort', async t => {
  const bundleDir = await installerBundle(t);
  const controller = new AbortController();
  const calls = [];
  let startChecks = 0;
  setSparkEgressGuard(request => request.action === 'device:start' ? ++startChecks > 1 : false);
  const execute = installerExecutor(calls, { onAction: action => { if (action === 'build') controller.abort(); } });
  await assert.rejects(installSparkCompanion({ execute, bundleDir, downloadDir: '/srv/models', sessionId: 'controlled-session', signal: controller.signal }), isEgressError);
  assert.deepEqual(calls, ['prepare', 'build']);
});

test('installer egress failure takes precedence over abort substitution', async t => {
  const bundleDir = await installerBundle(t);
  const controller = new AbortController();
  const calls = [];
  setSparkEgressGuard(request => request.action === 'hf:add');
  const execute = installerExecutor(calls, { onAction: action => {
    if (action !== 'prepare') return;
    controller.abort();
    assertSparkNetworkAllowed({ action: 'hf:add' });
  } });
  let rejection;
  await assert.rejects(installSparkCompanion({ execute, bundleDir, downloadDir: '/srv/models', sessionId: 'controlled-session', signal: controller.signal }), error => {
    rejection = error;
    return isEgressError(error);
  });
  assert.equal(rejection instanceof AggregateError, false, 'cleanup must not supply a second error that masks abort precedence');
  assert.deepEqual(calls, ['prepare', 'cleanup']);
});

test('installer build is denied before the injected executor', async t => {
  const bundleDir = await installerBundle(t);
  const calls = [];
  setSparkEgressGuard(request => request.action === 'build');
  const execute = installerExecutor(calls);
  await assert.rejects(installSparkCompanion({ execute, bundleDir, downloadDir: '/srv/models', sessionId: 'controlled-session' }), isEgressError);
  assert.deepEqual(calls, ['prepare', 'cleanup']);
  assert.equal(calls.includes('build'), false);
});

test('installer finalize is denied before the injected executor', async t => {
  const bundleDir = await installerBundle(t);
  const calls = [];
  setSparkEgressGuard(request => request.action === 'finalize');
  const execute = installerExecutor(calls);
  await assert.rejects(installSparkCompanion({ execute, bundleDir, downloadDir: '/srv/models', sessionId: 'controlled-session' }), isEgressError);
  assert.deepEqual(calls, ['prepare', 'build', 'activate', 'rollback', 'cleanup']);
  assert.equal(calls.includes('finalize'), false);
});

test('installer direct mode works after guard reset using only the injected executor', async t => {
  const bundleDir = await installerBundle(t);
  const calls = [];
  setSparkEgressGuard(() => true);
  setSparkEgressGuard(null);
  const execute = installerExecutor(calls);
  const result = await installSparkCompanion({ execute, bundleDir, downloadDir: '/srv/models', sessionId: 'controlled-session' });
  assert.deepEqual(result, { status: { version: '1.2.3' } });
  assert.deepEqual(calls, ['prepare', 'build', 'activate', 'finalize']);
});

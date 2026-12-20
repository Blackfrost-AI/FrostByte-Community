import { spawn } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import fs from 'node:fs';
import path from 'node:path';
import ssh2 from 'ssh2';
import { SPARK_PAIR_COMMAND, SPARK_RPC_COMMAND, pairingIdentity } from './spark-pairing.js';
import { sanitizeSparkResponse } from './spark-schema.js';
import { SPARK_HOSTD_COMMAND } from './spark-hostd.js';
import { assertSparkNetworkAllowed } from './spark-egress.js';
import { assertNetworkWorkAllowed } from './torrent-policy.js';
export { setSparkEgressGuard, isSparkNetworkTransfer, assertSparkNetworkAllowed } from './spark-egress.js';
const { Client, utils } = ssh2;
const MAX_OUTPUT = 8 * 1024 ** 2;
const MAX_ERROR_OUTPUT = 1024 * 1024;
const MAX_INPUT = 12 * 1024 ** 2;
const TRANSPORT_POLICY_CODES = new Set([
  'FROSTBYTE_NETWORK_MIGRATION_REQUIRED',
  'FROSTBYTE_NETWORK_RESTART_REQUIRED',
  'FROSTBYTE_REMOTE_EGRESS_UNPROTECTED',
]);

/** Fail closed at the final transport boundary, after any asynchronous preflight. */
export function assertSparkTransportAllowed(request) {
  assertNetworkWorkAllowed();
  assertSparkNetworkAllowed(request);
}

function checkSparkTransport(request, signal) {
  // Policy errors retain their stable codes even when a policy-aware signal also
  // reports aborted. Real cancellation is checked only after policy evaluation.
  assertSparkTransportAllowed(request);
  if (signal?.aborted) throw abortError();
}

function isTransportPolicyError(error) {
  return TRANSPORT_POLICY_CODES.has(error?.code);
}
// Successful restrictions are cached by pairing identity AND a key digest so
// re-pairing the same endpoint with a new key never inherits the old key's
// unrestricted/restricted state. Entries are bounded and expire; failed probes
// are never retained.
const restrictedPairings = new Map();
const RESTRICTED_TTL_MS = 10 * 60 * 1000;
const RESTRICTED_MAX_ENTRIES = 64;
function restrictedPairingKey(profile = {}) {
  // pairingIdentity now includes a digest of the private key as well as the
  // public endpoint fields, so a re-paired key cannot reuse a cached success.
  return pairingIdentity(profile);
}

/** Reject malformed or mismatched generated keys before storing or enrolling them. */
export function generateSparkKeyPair(comment = '', generate = utils.generateKeyPairSync) {
  // ssh2 1.17 can drop a leading zero from an Ed25519 public key while converting
  // its encoding. Regenerate with the same CSPRNG; never patch key bytes or accept
  // an invalid key. This also checks the private/public pair before remote setup.
  const challenge = Buffer.from('FrostByte pairing key validation');
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const keys = generate('ed25519', { comment });
      const privateKey = utils.parseKey(keys.private), publicKey = utils.parseKey(keys.public);
      if (privateKey?.type !== 'ssh-ed25519' || publicKey?.type !== 'ssh-ed25519' || !privateKey.isPrivateKey() || publicKey.isPrivateKey()
        || !privateKey.getPublicSSH().equals(publicKey.getPublicSSH())) continue;
      const signature = privateKey.sign(challenge);
      if (Buffer.isBuffer(signature) && publicKey.verify(challenge, signature) === true) return keys;
    } catch { /* Discard this candidate without retaining or logging key material. */ }
  }
  throw new Error('Could not generate a valid device connection key. Try setup again.');
}

/** Recover the public half for early-beta saved app keys and reject mismatches. */
export function normalizeManagedSparkProfile(profile) {
  if (!profile || profile.mode === 'ssh' || typeof profile.privateKey !== 'string') return profile;
  const parsed = utils.parseKey(profile.privateKey);
  if (parsed instanceof Error || parsed.type !== 'ssh-ed25519' || !parsed.isPrivateKey()) throw new Error('The saved FrostByte device key is invalid. Pair this device again.');
  const publicBlob = parsed.getPublicSSH();
  if (typeof profile.publicKey === 'string') {
    const saved = utils.parseKey(profile.publicKey);
    if (saved instanceof Error || saved.type !== 'ssh-ed25519' || saved.isPrivateKey() || !saved.getPublicSSH().equals(publicBlob)) throw new Error('The saved FrostByte device key does not match its public key. Pair this device again.');
    return profile;
  }
  return { ...profile, publicKey: `ssh-ed25519 ${publicBlob.toString('base64')} frostbyte-migrated` };
}

/** Prefer the operating system's OpenSSH; PATH fallbacks must be absolute executable files. */
export function resolveOpenSsh({ platform = process.platform, env = process.env, isExecutable } = {}) {
  const windows = platform === 'win32', paths = windows ? path.win32 : path.posix;
  const environment = name => Object.entries(env).find(([key]) => windows ? key.toLowerCase() === name.toLowerCase() : key === name)?.[1];
  const candidates = [];
  if (windows) {
    const systemRoot = environment('SystemRoot') || environment('WINDIR');
    if (systemRoot && paths.isAbsolute(systemRoot)) candidates.push(paths.join(systemRoot, 'System32', 'OpenSSH', 'ssh.exe'));
  } else candidates.push('/usr/bin/ssh');
  for (const entry of String(environment('PATH') || '').split(windows ? ';' : ':')) {
    const directory = entry.replace(/^"(.*)"$/, '$1');
    if (paths.isAbsolute(directory)) candidates.push(paths.join(directory, windows ? 'ssh.exe' : 'ssh'));
  }
  const available = isExecutable || (candidate => {
    try { fs.accessSync(candidate, windows ? fs.constants.F_OK : fs.constants.X_OK); return fs.statSync(candidate).isFile(); }
    catch { return false; }
  });
  for (const candidate of new Set(candidates)) if (available(candidate)) return candidate;
  throw new Error(windows
    ? 'Windows OpenSSH Client was not found. Enable it in Windows Optional Features, or connect using the device address and password.'
    : 'OpenSSH was not found. Install an SSH client, or connect using the device address and password.');
}

export function validateSparkHost(value) {
  const host = String(value || '').trim();
  if (!/^[a-z0-9][a-z0-9_.@:-]{0,199}$/i.test(host)) throw new Error('Enter your device SSH alias or user@hostname.');
  return host;
}
export function validateDirectProfile(value) {
  const host = String(value.host || '').trim();
  const username = String(value.username || '').trim();
  const port = Number(value.port || 22);
  if (!/^[a-z0-9][a-z0-9.:-]{0,252}$/i.test(host)) throw new Error('Enter the device IP address or hostname.');
  if (!/^[a-z_][a-z0-9_.-]{0,63}$/i.test(username)) throw new Error('Enter your account username on the device.');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('SSH port must be between 1 and 65535.');
  return { host, username, port };
}
export const keyFingerprint = key => 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
const abortError = () => new Error('Device setup cancelled.');
const connectError = error => {
  if (error.level === 'client-authentication') return new Error('Device sign-in failed. Check the account username and password, or use an existing SSH connection.');
  if (['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'ETIMEDOUT'].includes(error.code)) return new Error('Cannot reach the device over SSH. Check the address, network, and that SSH is enabled.');
  return error;
};

/** Obtain only the public host key. Authentication is rejected before any credentials are sent. */
export function inspectSparkHost(profile, { signal, timeout = 15000 } = {}) {
  assertSparkTransportAllowed({ action: 'spark:inspect-host' });
  const address = validateDirectProfile(profile);
  return new Promise((resolve, reject) => {
    const client = new Client();
    let keyInfo, settled = false;
    const finish = (error) => {
      if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener('abort', abort); client.destroy();
      if (keyInfo) resolve(keyInfo); else reject(error || new Error('The device did not provide its SSH identity.'));
    };
    const abort = () => { keyInfo = null; finish(abortError()); };
    const timer = setTimeout(() => finish(new Error('Timed out checking the device identity.')), timeout);
    signal?.addEventListener('abort', abort, { once: true });
    client.on('error', error => finish(connectError(error)));
    client.on('close', () => finish());
    try { checkSparkTransport({ action: 'spark:inspect-host' }, signal); }
    catch (error) { return finish(error); }
    client.connect({ ...address, readyTimeout: timeout, hostVerifier: key => {
      keyInfo = { hostKey: key.toString('base64'), fingerprint: keyFingerprint(key), hostKeyType: utils.parseKey(key).type || 'SSH' };
      queueMicrotask(() => finish());
      return false;
    }, authHandler: () => false });
  });
}

function sparkExecuteRequest(input) {
  if (typeof input === 'string' && Buffer.byteLength(input) <= MAX_INPUT) {
    try {
      const request = JSON.parse(input);
      if (request && typeof request === 'object' && !Array.isArray(request) && typeof request.action === 'string') return request;
    } catch { /* Direct mode retains the transport's existing malformed-input behavior. */ }
  }
  return { action: 'spark:execute:unknown' };
}

/** Internal executor: callers supply fixed commands and put variable data on stdin. */
export function sparkExecute(profile, command, { input, signal, onOutput, timeout = 40000 } = {}) {
  const request = sparkExecuteRequest(input);
  assertSparkTransportAllowed(request);
  const native = typeof profile === 'string' || profile?.mode === 'ssh';
  if (native) profile = { mode: 'ssh', host: validateSparkHost(typeof profile === 'string' ? profile : profile.host) };
  else validateDirectProfile(profile || {});
  if (input !== undefined && (typeof input !== 'string' || Buffer.byteLength(input) > MAX_INPUT)) throw new Error('The device request is too large.');
  const sshExecutable = native ? resolveOpenSsh() : undefined;
  return new Promise((resolve, reject) => {
    let stdout = '', stderr = '', stdoutBytes = 0, stderrBytes = 0, settled = false, child, client;
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    const finish = (error, code = 0) => {
      if (settled) return; settled = true; clearTimeout(timer); signal?.removeEventListener('abort', abort);
      if (error) { child?.kill(); client?.destroy(); reject(error); }
      else {
        const tailOut = stdoutDecoder.end(), tailErr = stderrDecoder.end();
        if (tailOut) { stdout += tailOut; onOutput?.(tailOut, 'stdout'); }
        if (tailErr) { stderr = (stderr + tailErr).slice(-16000); onOutput?.(tailErr, 'stderr'); }
        client?.end(); resolve({ stdout, stderr, code });
      }
    };
    const abort = () => finish(abortError());
    const timer = setTimeout(() => finish(new Error('Device operation timed out. Check the connection and try again.')), timeout);
    const output = (data, isError = false) => {
      if (isError) stderrBytes += data.length;
      else stdoutBytes += data.length;
      if (stdoutBytes > MAX_OUTPUT || stderrBytes > MAX_ERROR_OUTPUT) {
        finish(new Error('The device response is too large.'));
        return;
      }
      const text = (isError ? stderrDecoder : stdoutDecoder).write(data);
      if (isError) stderr = (stderr + text).slice(-16000); else stdout += text;
      onOutput?.(text, isError ? 'stderr' : 'stdout');
    };
    signal?.addEventListener('abort', abort, { once: true });
    try { checkSparkTransport(request, signal); }
    catch (error) { return finish(error); }
    if (native) {
      try { checkSparkTransport(request, signal); }
      catch (error) { return finish(error); }
      child = spawn(sshExecutable, ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=8', '--', profile.host, command], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      child.on('error', error => finish(error));
      child.stdout.on('data', data => output(data)); child.stderr.on('data', data => output(data, true));
      child.on('close', code => finish(null, code ?? 1));
      child.stdin.on('error', () => {}); child.stdin.end(input);
    } else {
      client = new Client();
      let hostRejected = false;
      client.on('error', error => finish(hostRejected ? new Error('The device SSH identity changed. Verify the device and set up the connection again.') : connectError(error)));
      client.on('close', () => { if (!settled) finish(new Error('The device SSH connection closed.')); });
      client.on('ready', () => {
        try { checkSparkTransport(request, signal); }
        catch (error) { return finish(error); }
        client.exec(command, (error, stream) => {
        if (error) return finish(error);
        stream.on('data', data => output(data)); stream.stderr.on('data', data => output(data, true));
        stream.on('error', error => finish(error)); stream.on('close', code => finish(null, code ?? 1));
        stream.end(input);
        });
      });
      const connectOptions = { ...validateDirectProfile(profile), password: profile.password, privateKey: profile.privateKey,
        readyTimeout: Math.min(timeout, 20000), keepaliveInterval: 15000, keepaliveCountMax: 3,
        hostVerifier: key => {
          const expected = Buffer.from(profile.hostKey || '', 'base64');
          const valid = key.length === expected.length && timingSafeEqual(key, expected);
          hostRejected = !valid; return valid;
        },
      };
      try { checkSparkTransport(request, signal); }
      catch (error) { return finish(error); }
      client.connect(connectOptions);
    }
  });
}

function parseSparkResult({ stdout, stderr, code }) {
  if (code) throw new Error(stderr.trim() || 'Cannot contact the companion. Open Devices to check the installation.');
  let result;
  try { result = JSON.parse(stdout); } catch { throw new Error('The device returned an unreadable response. Check the companion version.'); }
  if (!result?.ok) throw new Error(typeof result?.error === 'string' && result.error.length <= 4096 ? result.error : 'Device operation failed.');
  return result.data;
}

async function restrictedRpc(profile, request, options = {}, transportRequest = request) {
  checkSparkTransport(transportRequest, options.signal);
  return parseSparkResult(await sparkExecute(profile, SPARK_RPC_COMMAND, { ...options, input: encodeSparkRequest(request) }));
}

function encodeSparkRequest(request) {
  let body;
  try { body = JSON.stringify(request); } catch { throw new Error('Invalid companion request.'); }
  if (!body || Buffer.byteLength(body) + 1 > MAX_INPUT) throw new Error('The device request is too large.');
  return body + '\n';
}

/** Upgrade beta.11-beta.15 app keys before using them for another operation. */
async function ensureRestrictedPairing(profile, options = {}, request = { action: 'pairing:ping' }) {
  const key = restrictedPairingKey(profile);
  if (!key) return false;
  checkSparkTransport(request, options.signal);
  const cached = restrictedPairings.get(key);
  if (cached && !(cached instanceof Promise)) {
    if (Date.now() - cached.at < RESTRICTED_TTL_MS) {
      checkSparkTransport(request, options.signal);
      return true;
    }
    restrictedPairings.delete(key);
  }
  if (!restrictedPairings.has(key)) {
    const controller = new AbortController();
    const task = (async () => {
      try {
        const ping = sanitizeSparkResponse('pairing:ping', await restrictedRpc(profile, { action: 'pairing:ping' }, { signal: controller.signal, timeout: 20000 }, request));
        if (ping?.restricted === true) {
          checkSparkTransport(request, controller.signal);
          return true;
        }
      } catch (error) {
        // Only a genuine legacy RPC failure may enter migration. Policy, egress,
        // and cancellation failures must never trigger another SSH operation.
        if (isTransportPolicyError(error) || controller.signal.aborted) throw error;
        checkSparkTransport(request, controller.signal);
      }
      checkSparkTransport(request, controller.signal);
      const migrated = await sparkExecute(profile, SPARK_PAIR_COMMAND, {
        signal: controller.signal, timeout: 20000,
        input: JSON.stringify({ action: 'migrate', publicKey: profile.publicKey }) + '\n',
      });
      if (migrated.code) throw new Error(migrated.stderr.trim() || 'Could not restrict the legacy FrostByte device key. Pair this device again.');
      const ping = sanitizeSparkResponse('pairing:ping', await restrictedRpc(profile, { action: 'pairing:ping' }, { signal: controller.signal, timeout: 20000 }, request));
      if (ping?.restricted !== true) throw new Error('The device did not confirm its restricted FrostByte key. Pair this device again.');
      checkSparkTransport(request, controller.signal);
      return true;
    })();
    // Share the operation, not any one caller's abort lifetime.
    task.controller = controller; task.ownerSignal = options.signal; task.ownerAction = request.action; task.waiters = 0; task.settled = false;
    task.then(
      () => { task.settled = true; },
      () => { task.settled = true; if (restrictedPairings.get(key) === task) restrictedPairings.delete(key); },
    );
    if (restrictedPairings.size >= RESTRICTED_MAX_ENTRIES) {
      for (const [entryKey, entry] of restrictedPairings) {
        if (!(entry instanceof Promise)) { restrictedPairings.delete(entryKey); break; }
      }
    }
    restrictedPairings.set(key, task);
  }
  const task = restrictedPairings.get(key);
  task.waiters += 1;
  let abort;
  const cancelled = options.signal ? new Promise((resolve, reject) => {
    abort = () => reject(abortError());
    if (options.signal.aborted) abort();
    else options.signal.addEventListener('abort', abort, { once: true });
  }) : null;
  // Cancel belongs to the chat start whose signal owns this preflight. Let that
  // start's abort release cancel locally without cancelling other waiters.
  let ownerAbort, ownerCancelled;
  if (request.action === 'assistant:chat:cancel' && task.ownerAction === 'assistant:chat:start' && task.ownerSignal && task.ownerSignal !== options.signal) {
    ownerCancelled = new Promise((resolve, reject) => {
      ownerAbort = () => reject(abortError());
      if (task.ownerSignal.aborted) ownerAbort();
      else task.ownerSignal.addEventListener('abort', ownerAbort, { once: true });
    });
  }
  try { await Promise.race([task, cancelled, ownerCancelled].filter(Boolean)); }
  catch (error) {
    // A shared task may reject with the first caller's abort. Re-evaluate this
    // waiter's current policy so a gate flip keeps its coded failure closed.
    checkSparkTransport(request, options.signal);
    throw error;
  }
  finally {
    if (abort) options.signal.removeEventListener('abort', abort);
    if (ownerAbort) task.ownerSignal.removeEventListener('abort', ownerAbort);
    task.waiters -= 1;
    if (task.waiters === 0 && !task.settled) {
      // Do not let a fresh caller join an already-aborted task during the
      // rejection-handler microtask window. Identity checks protect replacements.
      if (restrictedPairings.get(key) === task) restrictedPairings.delete(key);
      task.controller.abort();
    }
  }
  // Each waiter revalidates after shared preflight. Cache success only after this
  // waiter's final check; a blocked waiter can never inherit an earlier approval.
  checkSparkTransport(request, options.signal);
  if (restrictedPairings.get(key) === task) restrictedPairings.set(key, { at: Date.now() });
  return true;
}

export async function sparkRequest(profile, request, options = {}) {
  if (!request || typeof request !== 'object' || Array.isArray(request) || typeof request.action !== 'string') throw new Error('Invalid companion request.');
  assertSparkTransportAllowed(request);
  profile = normalizeManagedSparkProfile(profile);
  // Hashing model weights can take minutes. Model lifecycle requests also need
  // enough time for hostd's bounded Docker operation; status reads stay short.
  const sharing = request.action === 'ipfs:sharing' || request.action === 'seed' || request.action === 'hf:peer' || (request.action === 'inventory:sharing' && request.enabled === true);
  const requestTimeout = sharing || request.action === 'assistant:chat:start' ? { timeout: 30 * 60 * 1000 } : request.action === 'device:control' ? { timeout: 90_000 } : {};
  const managed = await ensureRestrictedPairing(profile, options, request);
  if (managed) {
    try {
      if (request.action === 'assistant:chat:start') {
        // Chat streaming emits one NDJSON frame per line on stdout; parsing the
        // whole stream as a single JSON envelope would always fail.
        const result = await sparkExecute(profile, SPARK_RPC_COMMAND, { ...requestTimeout, ...options, input: encodeSparkRequest(request) });
        if (result.code) throw new Error(result.stderr.trim() || 'The device could not start this chat. Update its companion.');
        return result;
      }
      const data = await restrictedRpc(profile, request, { ...requestTimeout, ...options });
      return sanitizeSparkResponse(request.action, data);
    }
    finally { if (request.action === 'pairing:revoke') restrictedPairings.delete(restrictedPairingKey(profile)); }
  }
  const deviceManagement = ['device:telemetry', 'device:recipes', 'device:control'].includes(request.action) && profile?.runtime !== 'mac-native';
  const command = deviceManagement ? SPARK_HOSTD_COMMAND : (profile?.runtime === 'mac-native'
    ? 'FROSTBYTE_AGENT_HOME="$HOME/.local/share/frostbyte-beta/state" "$HOME/.local/share/frostbyte-beta/current/runtime/bin/node" "$HOME/.local/share/frostbyte-beta/current/src/agent/client.js"'
    : 'docker exec -i frostbyte-beta node /app/src/agent/client.js') + (sharing ? ' --wait-for-sharing' : '');
  if (request.action === 'assistant:chat:start') return sparkExecute(profile, command, { ...requestTimeout, ...options, input: encodeSparkRequest(request) });
  const data = parseSparkResult(await sparkExecute(profile, command, { ...requestTimeout, ...options, input: encodeSparkRequest(request) }));
  return sanitizeSparkResponse(request.action, data);
}

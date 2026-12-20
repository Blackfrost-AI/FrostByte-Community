// Process-local policy for companion operations while anonymous routing is active.
// The desktop transport still uses direct SSH; this guard prevents new direct work
// when the installed callback blocks it. Unknown actions are transfers by default.
let sparkEgressGuard = null;

// These actions only inspect local/device state or return fixed capabilities.
// ipfs:inspect is deliberately absent: it starts the IPFS reader and searches peers.
const READ_ONLY_ACTIONS = new Set([
  'status',
  'files',
  'host:folders',
  'device:telemetry',
  'device:recipes',
  'assistant:models',
  'pairing:ping',
]);

// These operations disconnect/remove local state or abort work without a queue pump.
// Torrent and inventory removal are absent because their transaction rollback can
// restore and resume a session. IPFS remove/restore and sharing-off are also absent
// because they can restart publisher machinery. hf:pause is absent because aborting
// an active row calls pump() and can start the next queued direct download.
const NON_STARTING_ACTIONS = new Set([
  'pairing:revoke',
  'assistant:chat:cancel',
  'hf:clear',
  'hf:remove',
]);

export function setSparkEgressGuard(guard) {
  if (guard !== null && typeof guard !== 'function') throw new TypeError('Spark egress guard must be a function or null.');
  sparkEgressGuard = guard;
}

export function isSparkNetworkTransfer(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request) || typeof request.action !== 'string') return true;
  if (READ_ONLY_ACTIONS.has(request.action) || NON_STARTING_ACTIONS.has(request.action)) return false;
  // Model check is a read/preflight and stop only terminates the selected runtime.
  // Every other operation, including start and unrecognized future values, is closed.
  if (request.action === 'device:control') return !['check', 'stop'].includes(request.operation);
  // Current IPFS clear only marks a completed, non-running row cleared. Pause and
  // cancel abort and await the existing worker; neither calls start() or sharing().
  if (request.action === 'ipfs:control') return !['pause', 'cancel', 'clear'].includes(request.operation);
  return true;
}

function unprotectedEgressError() {
  const error = new Error('Spark companion traffic is direct and unprotected while anonymous routing is active. Manually stop the remote companion traffic or turn off anonymous routing before continuing.');
  error.code = 'FROSTBYTE_REMOTE_EGRESS_UNPROTECTED';
  return error;
}

export function assertSparkNetworkAllowed(request) {
  const guard = sparkEgressGuard;
  if (!guard || !isSparkNetworkTransfer(request)) return;
  if (guard(request)) throw unprotectedEgressError();
}

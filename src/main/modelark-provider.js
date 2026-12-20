/**
 * Local ModelArk verified-export client (RFC-003, modelark.export.v1).
 * JSON-line Unix domain socket returning { ok, data | error, code? }.
 *
 * ModelArk owns offline archive reading, isolated decompression, and original-byte
 * SHA-256 verification. FrostByte remains authoritative for sharing consent,
 * v2.0.0 format-safety screening (integrity-service), and BitTorrent/IPFS seeding.
 */
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_RESPONSE = 8 * 1024 * 1024;
const MAX_TRACKED_HOLDS = 64;
const MAX_TRACKED_JOBS = 128;
const MAX_ID_LENGTH = 512;

export function defaultSocketPath({ env = process.env, homedir = os.homedir() } = {}) {
  if (typeof env.MODELARK_EXPORT_SOCKET === 'string' && env.MODELARK_EXPORT_SOCKET.trim()) {
    return env.MODELARK_EXPORT_SOCKET.trim();
  }
  if (env.XDG_RUNTIME_DIR) return path.join(env.XDG_RUNTIME_DIR, 'modelark-export.sock');
  const state = env.XDG_STATE_HOME || path.join(homedir, '.local', 'state');
  return path.join(state, 'modelark', 'export-provider.sock');
}

export function resolveSocketPath(settings, runtime) {
  const custom = typeof settings?.modelarkSocket === 'string' ? settings.modelarkSocket.trim() : '';
  if (custom) return custom;
  return defaultSocketPath(runtime);
}

export function validateModelarkId(value, label = 'identifier') {
  if (typeof value !== 'string') {
    throw new Error(`ModelArk ${label} must be a non-empty string.`);
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_ID_LENGTH || /[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error(`ModelArk ${label} is invalid.`);
  }
  return trimmed;
}

export function modelarkRequest(socketPath, request, { timeout = 30_000 } = {}) {
  if (typeof socketPath !== 'string' || !socketPath || socketPath.includes('\0')) {
    return Promise.reject(new Error('Choose a local ModelArk socket path.'));
  }
  if (!request || typeof request !== 'object' || Array.isArray(request) || typeof request.action !== 'string') {
    return Promise.reject(new Error('ModelArk request needs an action.'));
  }
  // Serialize synchronously BEFORE connecting so unserializable inputs reject
  // cleanly inside the promise instead of throwing inside an async socket callback.
  let serialized;
  try {
    serialized = `${JSON.stringify(request)}\n`;
  } catch (error) {
    return Promise.reject(new Error(`ModelArk request could not be serialized: ${error.message}`));
  }
  if (Buffer.byteLength(serialized, 'utf8') > MAX_REQUEST_BYTES) {
    return Promise.reject(new Error('ModelArk request is too large.'));
  }

  return new Promise((resolve, reject) => {
    const sock = net.connect(socketPath);
    let buf = Buffer.alloc(0);
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error('ModelArk did not answer in time.')), timeout);
    sock.on('connect', () => {
      sock.write(serialized);
    });
    sock.on('data', chunk => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length > MAX_RESPONSE) return finish(new Error('ModelArk response is too large.'));
      const nl = buf.indexOf(0x0a);
      if (nl < 0) return;
      let parsed;
      try { parsed = JSON.parse(buf.subarray(0, nl).toString('utf8')); }
      catch { return finish(new Error('ModelArk returned invalid JSON.')); }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.ok !== 'boolean') {
        return finish(new Error('ModelArk returned an invalid envelope.'));
      }
      if (!parsed.ok) {
        const err = new Error(parsed.error || 'ModelArk request failed.');
        if (typeof parsed.code === 'string' && parsed.code) err.code = parsed.code;
        return finish(err);
      }
      finish(null, parsed.data);
    });
    sock.on('error', error => {
      if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') {
        finish(new Error('No local ModelArk archive is listening.'));
      } else {
        finish(error);
      }
    });
    sock.on('end', () => {
      if (!settled) finish(new Error('ModelArk closed the connection.'));
    });
  });
}

export function socketExists(socketPath) {
  try {
    return fs.lstatSync(socketPath).isSocket();
  } catch {
    return false;
  }
}

function normalizePathForCompare(value) {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isDescendantRelative(rel) {
  return Boolean(rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

export function pathsOverlap(rootA, rootB) {
  if (typeof rootA !== 'string' || typeof rootB !== 'string' || !rootA || !rootB) return false;
  if (!path.isAbsolute(rootA) || !path.isAbsolute(rootB)) return false;
  const a = normalizePathForCompare(rootA);
  const b = normalizePathForCompare(rootB);
  if (a === b) return true;
  if (isDescendantRelative(path.relative(a, b))) return true;
  return isDescendantRelative(path.relative(b, a));
}

/**
 * Main-process authoritative job & hold registry.
 * - Renderer code supplies only hold/job IDs (never arbitrary filesystem paths).
 * - Each job and hold is bound to the exact socket path that created it so
 *   subsequent socket setting changes cannot misroute poll/cancel/release calls.
 * - Share display metadata (artifactId) is bound to the hold record in main.
 * - Active share-review/seeding reference counts prevent releasing a hold in use.
 */
export class ModelArkHoldTracker {
  constructor() {
    this._holds = new Map();
    this._jobs = new Map();
    this._activeJobs = new Set();
    this._pendingPrepares = 0;
    this._activeShares = new Map();
    this._latestId = null;
  }

  rememberJob(jobId, socketPath, artifactId = '', { active = false } = {}) {
    if (typeof jobId !== 'string' || !jobId.trim()) return;
    if (typeof socketPath !== 'string' || !socketPath) return;
    const cleanId = jobId.trim();
    this._jobs.delete(cleanId);
    this._jobs.set(cleanId, {
      id: cleanId,
      socketPath,
      artifactId: typeof artifactId === 'string' ? artifactId : '',
    });
    if (active) this._activeJobs.add(cleanId);
    else this._activeJobs.delete(cleanId);
    while (this._jobs.size > MAX_TRACKED_JOBS) {
      const oldest = this._jobs.keys().next().value;
      this._jobs.delete(oldest);
      this._activeJobs.delete(oldest);
    }
  }

  socketForJob(jobId) {
    if (typeof jobId !== 'string' || !jobId.trim()) return null;
    return this._jobs.get(jobId.trim())?.socketPath || null;
  }

  forgetJob(jobId) {
    if (typeof jobId !== 'string' || !jobId.trim()) return;
    const cleanId = jobId.trim();
    this._jobs.delete(cleanId);
    this._activeJobs.delete(cleanId);
  }

  reservePrepareSlot() {
    if (this._holds.size + this._pendingPrepares + this._activeJobs.size >= MAX_TRACKED_HOLDS) {
      throw new Error(`Too many prepared ModelArk holds are open (${MAX_TRACKED_HOLDS}). Release an older hold first.`);
    }
    this._pendingPrepares += 1;
  }

  releasePrepareSlot() {
    this._pendingPrepares = Math.max(0, this._pendingPrepares - 1);
  }

  reconcileFromProvider(holds, socketPath = '') {
    if (!Array.isArray(holds)) return this.list();
    for (const hold of holds) {
      if (
        !hold || typeof hold !== 'object'
        || typeof hold.root !== 'string' || !path.isAbsolute(hold.root) || hold.root.includes('\0')
      ) continue;
      let id;
      try { id = validateModelarkId(hold.id, 'hold id'); } catch { continue; }
      const existing = this._holds.get(id);
      if (existing) continue;
      this._holds.set(id, {
        id,
        root: hold.root,
        artifactId: typeof hold.artifactId === 'string' ? hold.artifactId : '',
        manifestDigest: typeof hold.manifestDigest === 'string' ? hold.manifestDigest : '',
        managed: hold.managed !== false,
        fileCount: typeof hold.fileCount === 'number' ? hold.fileCount : 0,
        socketPath: typeof socketPath === 'string' ? socketPath : '',
      });
      this._latestId = id;
    }
    return this.list();
  }

  rememberFromResponse(data, socketPath = '') {
    if (data && typeof data === 'object' && typeof data.id === 'string' && data.id && socketPath) {
      const isActive = ['queued', 'preparing'].includes(data.status);
      // Retain job -> originating socket routing even on terminal responses so
      // any late status/cancel poll stays bound to the originating provider.
      this.rememberJob(data.id, socketPath, data.artifactId || '', { active: isActive });
    }
    const hold = data?.envelope?.hold;
    if (
      hold && typeof hold === 'object'
      && typeof hold.root === 'string' && path.isAbsolute(hold.root) && !hold.root.includes('\0')
    ) {
      let id = '';
      try { id = validateModelarkId(hold.id, 'hold id'); } catch { id = ''; }
      if (id) {
        const record = {
          id,
          root: hold.root,
          artifactId: typeof data.envelope.artifactId === 'string' ? data.envelope.artifactId : '',
          manifestDigest: typeof data.envelope.manifestDigest === 'string' ? data.envelope.manifestDigest : '',
          managed: hold.managed !== false,
          fileCount: Array.isArray(data.envelope.files) ? data.envelope.files.length : 0,
          socketPath: typeof socketPath === 'string' ? socketPath : '',
        };
        this._holds.delete(id);
        this._holds.set(id, record);
        this._latestId = id;
      }
    }
    return data;
  }

  get(id) {
    if (typeof id === 'string' && id.trim()) {
      return this._holds.get(id.trim()) || null;
    }
    return this._latestId ? (this._holds.get(this._latestId) || null) : null;
  }

  beginShare(id) {
    const clean = validateModelarkId(id, 'hold id');
    this._activeShares.set(clean, (this._activeShares.get(clean) || 0) + 1);
  }

  endShare(id) {
    if (typeof id !== 'string' || !id.trim()) return;
    const clean = id.trim();
    const count = (this._activeShares.get(clean) || 0) - 1;
    if (count <= 0) this._activeShares.delete(clean);
    else this._activeShares.set(clean, count);
  }

  isSharePending(id) {
    if (typeof id !== 'string' || !id.trim()) return false;
    return (this._activeShares.get(id.trim()) || 0) > 0;
  }

  assertCanRelease(hold, { liveTorrents = [], persistedTransfers = [], library = [] } = {}) {
    if (!hold || typeof hold.id !== 'string' || typeof hold.root !== 'string') {
      throw new Error('Unknown ModelArk hold.');
    }
    if (this.isSharePending(hold.id)) {
      throw new Error('This ModelArk hold is currently being reviewed or shared. Finish or cancel sharing before releasing it.');
    }
    for (const entry of liveTorrents) {
      if (pathsOverlap(hold.root, entry?.dataPath) || pathsOverlap(hold.root, entry?.path)) {
        throw new Error('Stop and remove the active torrent using this ModelArk hold before releasing its staged files.');
      }
    }
    for (const entry of persistedTransfers) {
      if (pathsOverlap(hold.root, entry?.path) || pathsOverlap(hold.root, entry?.dataPath)) {
        throw new Error('Remove the saved transfer referencing this ModelArk hold before releasing its staged files.');
      }
    }
    for (const entry of library) {
      if (pathsOverlap(hold.root, entry?.path)) {
        throw new Error('Remove the shared library item referencing this ModelArk hold before releasing its staged files.');
      }
    }
  }

  delete(id) {
    if (typeof id !== 'string' || !id.trim()) return false;
    const clean = id.trim();
    const removed = this._holds.delete(clean);
    if (this._latestId === clean) {
      const keys = [...this._holds.keys()];
      this._latestId = keys.length ? keys[keys.length - 1] : null;
    }
    return removed;
  }

  list() {
    return [...this._holds.values()].map(item => ({
      id: item.id,
      artifactId: item.artifactId,
      fileCount: item.fileCount,
      managed: item.managed,
    }));
  }
}

async function describeHoldItem(root, { statFn = fs.promises.stat, listFolderFiles }) {
  const st = await statFn(root);
  return st.isDirectory()
    ? { path: root, files: await listFolderFiles(root) }
    : { path: path.dirname(root), files: [{ path: path.basename(root), size: st.size }] };
}

/**
 * Enforce FrostByte v2.0.0's format-safety share gate + explicit user confirmation +
 * post-review TOCTOU re-scan on a ModelArk hold before seeding.
 *
 * Share name is bound authoritatively to ``hold.artifactId`` (never arbitrary
 * caller selection) so preparing A and selecting B cannot mislabel A as B.
 */
export async function assertHoldSafeToShare({
  hold,
  integrity,
  listFolderFiles,
  integrityBlocksSharing,
  INTEGRITY_SHARE_BLOCKED,
  folderIntegrityId,
  confirmShare,
  note = () => {},
  statFn = fs.promises.stat,
}) {
  if (!hold || typeof hold.root !== 'string' || !path.isAbsolute(hold.root) || hold.root.includes('\0')) {
    throw new Error('Prepare a ModelArk artifact first.');
  }
  const p = hold.root;
  const shareName = (typeof hold.artifactId === 'string' && hold.artifactId.trim()) || path.basename(p);
  const gateId = folderIntegrityId(p);

  // Pre-dialog format-safety scan: block confirmed risky-format payloads before prompting.
  let preScan = null;
  try {
    const item = await describeHoldItem(p, { statFn, listFolderFiles });
    preScan = await integrity.ensure(gateId, { item, force: true });
    if (integrityBlocksSharing(preScan)) throw new Error(INTEGRITY_SHARE_BLOCKED);
  } catch (error) {
    if (String(error?.message || '').includes(INTEGRITY_SHARE_BLOCKED)) throw error;
    note(`Could not scan prepared ModelArk files before sharing: ${error.message}`, 'warn');
  }

  const approved = await confirmShare({ name: shareName, location: p });
  if (!approved) return { cancelled: true, path: p, name: shareName };

  // Post-dialog TOCTOU re-scan: verify current bytes still match the pre-review scan and stay safe.
  let recheck = null;
  try {
    const item = await describeHoldItem(p, { statFn, listFolderFiles });
    recheck = await integrity.ensure(gateId, { item, force: true });
  } catch (error) {
    if (!preScan) {
      note(`Could not re-scan prepared ModelArk files before sharing: ${error.message}`, 'warn');
    } else {
      throw new Error(`The prepared folder changed while the share review was open (${error.message}). Nothing was shared — prepare it again.`);
    }
  }
  if (recheck) {
    if (recheck.status !== 'done') {
      throw new Error('The prepared folder changed while the share review was open. Nothing was shared — prepare it again.');
    }
    if (preScan?.status === 'done' && recheck.fingerprint !== preScan.fingerprint) {
      throw new Error('The prepared folder changed while the share review was open. Nothing was shared — prepare it again.');
    }
    if (integrityBlocksSharing(recheck)) throw new Error(INTEGRITY_SHARE_BLOCKED);
  }

  return { cancelled: false, path: p, name: shareName, integrity: recheck || preScan };
}

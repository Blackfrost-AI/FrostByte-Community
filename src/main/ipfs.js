import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { KuboRuntime, readPrivateJson, ensureWithOwnership } from './ipfs-runtime.js';
import { parseIpfsSource } from '../shared/ipfs-source.js';
import { validatePortableRelativePath, validatePortablePathSet, filesystemPathKey } from './portable-path.js';
import { contentKind } from '../shared/content-kind.js';
import { writeJson } from './store.js';
import { checkOrigin, recordedFile } from './aeon-origin-check.js';
import { normalizeOriginResult, originBlocksSharing, ORIGIN_SHARE_BLOCKED } from '../shared/aeon-origin-status.js';
import { integrityBlocksSharing, INTEGRITY_SHARE_BLOCKED } from './integrity-service.js';
import { assertNetworkWorkAllowed, networkWorkBlocked } from './torrent-policy.js';

/** Import parameters fixed by the AEON Model Share protocol. Spelled out so
 * the same files produce the same CID on FrostByte and on an Orb, whatever
 * defaults a Kubo release ships. */
export const SHARE_IMPORT = Object.freeze({ 'cid-version': 1, 'raw-leaves': true, chunker: 'size-1048576', hash: 'sha2-256' });

const MAX_FILES = 5000, MAX_JOBS = 500, MAX_BYTES = 16 * 1024 ** 4;
const integer = n => Number.isSafeInteger(n) && n >= 0 && n <= MAX_BYTES;
const identity = stat => ({ dev: stat.dev, ino: stat.ino });
const same = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino;
const key = value => filesystemPathKey(value, 'portable');
const digest = value => createHash('sha256').update(value).digest('hex');
function relative(value) { return validatePortableRelativePath(value, { platform: 'portable', label: 'IPFS file' }); }
const NO_HARDLINK_CODES = new Set(['EPERM', 'ENOTSUP', 'ENOSYS', 'EOPNOTSUPP', 'EXDEV']);
// Hardlink publication proves identity; filesystems without hardlinks (exFAT,
// FAT32, many network mounts) publish by a no-replace byte-verified copy.
async function publishNoReplace(source, target) {
  try { await fs.link(source, target); return { linked: true }; }
  catch (error) { if (!NO_HARDLINK_CODES.has(error?.code)) throw error; }
  await fs.copyFile(source, target, fsSync.constants.COPYFILE_EXCL);
  return { linked: false };
}
async function directory(target, expected) {
  const stat = await fs.lstat(target);
  if (!stat.isDirectory() || stat.isSymbolicLink() || expected && !same(stat, expected) || await fs.realpath(target) !== target) throw new Error('The selected IPFS storage folder changed or is unavailable.');
  return identity(stat);
}
// `links` normally insists on one name so an in-progress publication cannot
// be swapped underneath us. Completed files that the user later hard-linked
// are still the same verified bytes, so callers may pass `links: null`.
async function regular(target, expected, links = 1) {
  const stat = await fs.lstat(target);
  const validLinks = links === null ? stat.nlink >= 1 : stat.nlink === links;
  if (!stat.isFile() || stat.isSymbolicLink() || !validLinks || expected && !same(stat, expected)) throw new Error('The IPFS file changed or is linked.');
  return stat;
}
async function fileHash(target, length, { signal, expected, links = 1 } = {}) {
  signal?.throwIfAborted();
  const before = await regular(target, expected, links), handle = await fs.open(target, 'r');
  try {
    const held = await handle.stat(); if (!same(before, held)) throw new Error('IPFS file changed while opening.');
    const hash = createHash('sha256');
    if (length !== 0) for await (const chunk of handle.createReadStream({ autoClose: false, ...(length === undefined ? {} : { start: 0, end: length - 1 }) })) { signal?.throwIfAborted(); hash.update(chunk); }
    const end = await regular(target, held, links);
    if (end.size !== held.size || end.mtimeMs !== held.mtimeMs || end.ctimeMs !== held.ctimeMs) throw new Error('IPFS file changed while verifying.');
    return hash.digest('hex');
  } finally { await handle.close(); }
}
async function drainGc(response) {
  const decoder = new TextDecoder(); let pending = '';
  const check = text => { if (!text.trim()) return; const row = JSON.parse(text); if (row.Error) throw new Error('IPFS could not clear cached blocks. Sharing remains stopped.'); };
  for await (const chunk of response.body) {
    pending += decoder.decode(chunk, { stream: true });
    const lines = pending.split('\n'); pending = lines.pop();
    for (const line of lines) check(line);
    if (pending.length > 64 * 1024) throw new Error('Invalid IPFS cache response.');
  }
  check(pending + decoder.decode());
}
function normalizedJob(raw) {
  if (!raw || !/^ipfs:[a-f0-9]{64}$/.test(raw.id || '') || !path.isAbsolute(raw.destination || '') || path.resolve(raw.destination) !== raw.destination) throw new Error('Invalid saved IPFS job.');
  const source = parseIpfsSource(raw.source).source;
  const folder = relative(raw.folder); if (folder.includes('/')) throw new Error('Invalid IPFS folder.');
  if (typeof raw.name !== 'string' || raw.name.length > 255 || /[\x00-\x1f\x7f]/.test(raw.name)) throw new Error('Invalid IPFS name.');
  if (!Array.isArray(raw.files) || !raw.files.length || raw.files.length > MAX_FILES) throw new Error('Invalid IPFS file list.');
  const files = raw.files.map(file => {
    const name = relative(file.path), cid = parseIpfsSource(file.cid).cid;
    if (!integer(file.size) || !integer(file.downloaded || 0) || file.downloaded > file.size) throw new Error('Invalid IPFS file size.');
    return { path: name, cid, size: file.size, downloaded: file.downloaded || 0,
      checkpointBytes: file.downloaded || 0,
      done: file.done === true, hash: /^[a-f0-9]{64}$/.test(file.hash || '') ? file.hash : '',
      partialHash: /^[a-f0-9]{64}$/.test(file.partialHash || '') ? file.partialHash : '',
      identity: file.identity && { dev: file.identity.dev, ino: file.identity.ino } };
  });
  validatePortablePathSet(files.map(f => f.path), { platform: 'portable', artifactSuffixes: ['.frostipfs'] });
  const total = files.reduce((sum, f) => sum + f.size, 0); if (!integer(total)) throw new Error('IPFS download exceeds the size limit.');
  if (raw.id !== 'ipfs:' + digest(source + '\0' + key(raw.destination))) throw new Error('IPFS job identity does not match its destination.');
  return { id: raw.id, source, folder, name: raw.name, destination: raw.destination, files, total,
    status: ['done', 'error', 'cancelled'].includes(raw.status) ? raw.status : 'paused',
    kind: contentKind({ ...raw, files: files.map(f => ({ path: f.path })) }),
    error: '', cleared: raw.status === 'done' && raw.cleared === true, removed: raw.removed === true, updatedAt: integer(raw.updatedAt) ? raw.updatedAt : 0,
    rootIdentity: raw.rootIdentity, folderIdentity: raw.folderIdentity,
    sharing: false, shareCid: raw.shareCid ? parseIpfsSource(raw.shareCid).cid : '', origin: normalizeOriginResult(raw.origin) };
}

/** A local copy (not an IPFS download) that was imported for sharing. Its
 * files are exact paths under `root`; hashes are taken during each import. */
function normalizedMirror(raw) {
  if (!raw || !/^(?:torrent|hf):[a-f0-9]{40,64}$/.test(raw.id || '') || !path.isAbsolute(raw.root || '') || path.resolve(raw.root) !== raw.root) throw new Error('Invalid saved IPFS mirror.');
  if (typeof raw.name !== 'string' || raw.name.length > 500 || /[\x00-\x1f\x7f]/.test(raw.name)) throw new Error('Invalid IPFS mirror name.');
  if (!Array.isArray(raw.files) || !raw.files.length || raw.files.length > MAX_FILES) throw new Error('Invalid IPFS mirror file list.');
  const files = raw.files.map(file => {
    if (!integer(file.size)) throw new Error('Invalid IPFS mirror file size.');
    return { path: relative(file.path), size: file.size, hash: /^[a-f0-9]{64}$/.test(file.hash || '') ? file.hash : '' };
  });
  validatePortablePathSet(files.map(f => f.path), { platform: 'portable' });
  const total = files.reduce((sum, f) => sum + f.size, 0); if (!integer(total)) throw new Error('IPFS mirror exceeds the size limit.');
  return { id: raw.id, root: raw.root, name: raw.name, files, total, sharing: false,
    shareCid: raw.shareCid ? parseIpfsSource(raw.shareCid).cid : '', updatedAt: integer(raw.updatedAt) ? raw.updatedAt : 0 };
}

export class IpfsTransfers extends EventEmitter {
  constructor({ directory: home, binaryDirectory, isolated = false, requireDestination = async value => value, requireIntegrity = !isolated }) {
    super(); this.home = home; this.stateFile = path.join(home, 'transfers.json');
    this.reader = new KuboRuntime({ directory: path.join(home, 'receive'), binaryDirectory, isolated });
    this.publisher = new KuboRuntime({ directory: path.join(home, 'publish'), binaryDirectory, isolated });
    this.jobs = new Map(); this.previews = new Map(); this.running = new Map(); this.inspections = new Map(); this.requireDestination = requireDestination;
    // Local copies shared over IPFS in addition to their own network. Like
    // downloads, none is served after a restart until it is turned on again.
    this.mirrors = new Map(); this.mirrorFile = path.join(home, 'mirrors.json'); this.mirrorsSaved = '[]';
    // CIDs the publisher keeps pinned besides shared collections. Empty unless the
    // user joined the AEON Model Share index; never a reason to keep the node running.
    this.keepPins = new Set();
    // Assigned by the app after construction; null in standalone/test use.
    // Non-isolated (app and companion) instances fail closed without it.
    this.integrity = null; this.requireIntegrity = requireIntegrity;
    this.shareTail = Promise.resolve(); this.stopping = false; this.stats = { uploadSpeed: 0, uploaded: 0, peers: 0 }; this.polling = false;
    this.publisherGeneration = 0; this.publisherWork = null; this.publisherRetirement = null;
  }
  async load() {
    try {
    const data = await readPrivateJson(this.stateFile);
    if (data !== null && (!Array.isArray(data) || data.length > MAX_JOBS)) throw new Error('Invalid saved IPFS transfer state.');
    for (const raw of data || []) { const job = normalizedJob(raw); this.jobs.set(job.id, job); }
    // A mirror record only remembers a CID; an unreadable one is dropped, never trusted.
    try {
      const saved = await readPrivateJson(this.mirrorFile, 4 * 1024 * 1024);
      for (const raw of Array.isArray(saved) ? saved.slice(0, MAX_JOBS) : []) { try { const mirror = normalizedMirror(raw); this.mirrors.set(mirror.id, mirror); } catch { /* skip one bad record */ } }
    } catch { this.mirrors.clear(); }
    this.mirrorsSaved = JSON.stringify([...this.mirrors.values()]);
    // Restored shares require an explicit On action. No cached block is served
    // merely because a previous process or image left it behind.
    } catch (error) { this.loadError = 'IPFS transfer state needs recovery: ' + error.message; throw error; }
  }
  persist() {
    // Other jobs can persist while this one is writing. Only serialize a
    // byte count whose prefix checksum has completed, never live progress
    // paired with an older checksum. Uncheckpointed bytes remain recoverable
    // from Kubo's block cache after an abrupt process exit.
    const rows = [...this.jobs.values()].map(({ controller, speedBps, ...job }) => ({ ...job,
      files: job.files.map(({ checkpointBytes, ...file }) => ({ ...file, downloaded: checkpointBytes ?? file.downloaded })) }));
    if (Buffer.byteLength(JSON.stringify(rows)) > 16 * 1024 * 1024) throw new Error('IPFS transfer records exceed the storage limit.');
    if (this.loadError) throw new Error(this.loadError);
    writeJson(this.stateFile, rows, { maxBytes: 16 * 1024 * 1024 });
    const mirrors = JSON.stringify([...this.mirrors.values()]);
    if (mirrors !== this.mirrorsSaved) { writeJson(this.mirrorFile, [...this.mirrors.values()], { maxBytes: 4 * 1024 * 1024 }); this.mirrorsSaved = mirrors; }
    this.emit('change', this.snapshot());
  }
  snapshot() {
    return { available: !this.loadError, error: this.loadError || '', downloads: [...this.jobs.values()].map(job => ({ ...job, controller: undefined,
      dest: path.join(job.destination, job.folder), downloaded: job.files.reduce((sum, f) => sum + f.downloaded, 0),
      sharing: job.sharing === true && this.publisher.publishing && !!this.publisher.url,
      speedBps: job.speedBps || 0 })),
      mirrors: [...this.mirrors.values()].map(mirror => ({ id: mirror.id, name: mirror.name, root: mirror.root, shareCid: mirror.shareCid, fileCount: mirror.files.length, total: mirror.total,
        sharing: mirror.sharing === true && this.publisher.publishing && !!this.publisher.url })),
      stats: { ...this.stats, ...(!this.publisher.publishing || !this.publisher.url ? { uploadSpeed: 0, peers: 0 } : {}) } };
  }
  inspect(source) {
    if (this.loadError) return Promise.reject(new Error(this.loadError));
    if (this.stopping) return Promise.reject(new Error('IPFS is stopping.'));
    try { assertNetworkWorkAllowed(); } catch (error) { return Promise.reject(error); }
    const controller = new AbortController();
    const work = this.inspectSource(source, AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]));
    this.inspections.set(controller, work);
    return work.finally(() => this.inspections.delete(controller));
  }
  async inspectSource(source, signal) {
    const parsed = parseIpfsSource(source); await this.reader.ensure();
    const root = await this.reader.json('files/stat', { arg: parsed.argument }, { signal });
    const files = [], visited = new Set(); let pathBytes = 0;
    const visit = async (cid, filePath, stat, depth = 0) => {
      if (depth > 24 || visited.size > MAX_FILES || files.length >= MAX_FILES) throw new Error('This IPFS collection is too large or deeply nested. Choose a smaller folder.');
      if (stat.Type === 'file' || stat.Type === 'raw') {
        relative(filePath); if (!integer(stat.Size)) throw new Error('Invalid IPFS file size.');
        pathBytes += Buffer.byteLength(filePath); if (pathBytes > 512 * 1024) throw new Error('IPFS file names exceed the limit.');
        files.push({ path: filePath, size: stat.Size, cid: parseIpfsSource(cid).cid }); return;
      }
      if (stat.Type !== 'directory') throw new Error('Only ordinary files and folders can be downloaded from IPFS.');
      const seen = `${cid}\0${filePath}`; if (visited.has(seen)) throw new Error('Repeated IPFS directory.'); visited.add(seen);
      const listing = await this.reader.json('ls', { arg: cid, 'resolve-type': true, size: true }, { signal });
      const links = listing.Objects?.[0]?.Links;
      if (!Array.isArray(links) || links.length > MAX_FILES - files.length) throw new Error('IPFS directory exceeds the file limit.');
      for (const link of links) {
        const name = filePath ? filePath + '/' + link.Name : link.Name;
        relative(name);
        const child = link.Type === 2 ? { Type: 'file', Size: link.Size } : link.Type === 1 ? { Type: 'directory' } : await this.reader.json('files/stat', { arg: '/ipfs/' + parseIpfsSource(link.Hash).cid }, { signal });
        await visit(link.Hash, name, child, depth + 1);
      }
    };
    const name = parsed.path.split('/').pop() || parsed.cid.slice(0, 18);
    await visit(root.Hash, root.Type === 'directory' ? '' : name, root);
    if (!files.length) throw new Error('This IPFS folder contains no downloadable files.');
    validatePortablePathSet(files.map(f => f.path), { platform: 'portable', artifactSuffixes: ['.frostipfs'] });
    const total = files.reduce((n, f) => n + f.size, 0); if (!integer(total)) throw new Error('IPFS selection exceeds the size limit.');
    const preview = { id: randomUUID(), source: parsed.source, name, files, total, expires: Date.now() + 10 * 60_000 };
    for (const [id, old] of this.previews) if (old.expires < Date.now()) this.previews.delete(id);
    while (this.previews.size >= 8) this.previews.delete(this.previews.keys().next().value);
    this.previews.set(preview.id, preview); return structuredClone(preview);
  }
  selection({ previewId, selectedPaths, name }) {
    const preview = this.previews.get(previewId);
    if (!preview || preview.expires < Date.now()) throw new Error('Preview this IPFS source again before downloading.');
    const paths = selectedPaths ?? preview.files.map(f => f.path);
    if (!Array.isArray(paths) || !paths.length || paths.length > preview.files.length || new Set(paths).size !== paths.length) throw new Error('Choose the IPFS files to download.');
    const files = paths.map(p => { const file = preview.files.find(f => f.path === p); if (!file) throw new Error('The IPFS file selection changed.'); return { ...file }; });
    const label = name?.trim() || preview.name;
    if (label.includes('/') || label.length > 120) throw new Error('Choose a short folder name without slashes.'); relative(label);
    return { previewId, source: preview.source, name: label, files, total: files.reduce((n, f) => n + f.size, 0) };
  }
  async add(request) {
    if (this.loadError) throw new Error(this.loadError);
    if (this.stopping) throw new Error('IPFS is stopping.');
    assertNetworkWorkAllowed();
    const selected = this.selection(request), approved = await this.requireDestination(request.destination);
    if (!path.isAbsolute(approved) || path.resolve(approved) !== approved) throw new Error('Choose an absolute IPFS destination.');
    const rootLink = await fs.lstat(approved);
    if (!rootLink.isDirectory() || rootLink.isSymbolicLink()) throw new Error('Choose an available, unlinked IPFS folder.');
    const destination = await fs.realpath(approved);
    const rootIdentity = await directory(destination), id = 'ipfs:' + digest(selected.source + '\0' + key(destination));
    if (this.jobs.has(id)) {
      const previous = this.jobs.get(id);
      if (!previous.removed || JSON.stringify(previous.files.map(f => [f.path, f.cid, f.size]).sort()) !== JSON.stringify(selected.files.map(f => [f.path, f.cid, f.size]).sort())) throw new Error('This IPFS source already has a transfer or retained files here. Restore its transfer or choose another folder for a different selection.');
      await this.checkFolders(previous, previous.files[0].path);
      await this.control('restore', id);
      if (previous.status !== 'done') this.start(previous);
      return id;
    }
    if (this.jobs.size >= MAX_JOBS) throw new Error('The IPFS transfer history is full.');
    const disk = await fs.statfs(destination);
    const cacheDisk = await fs.statfs(this.home);
    const needed = selected.total + 128 * 1024 * 1024;
    const sharedDisk = disk.type === cacheDisk.type && rootIdentity.dev === (await fs.stat(this.home)).dev;
    if (disk.bavail * disk.bsize < needed * (sharedDisk ? 2 : 1) || cacheDisk.bavail * cacheDisk.bsize < needed) throw new Error('Not enough space for the selected files and the IPFS block cache. Choose another drive or clear the cache.');
    const folder = `${selected.name} (${id.slice(-10)})`; relative(folder);
    await directory(destination, rootIdentity);
    await fs.mkdir(path.join(destination, folder), { mode: 0o700 }); // exclusive; existing data is never replaced
    const folderIdentity = await directory(path.join(destination, folder));
    const job = { id, source: selected.source, name: selected.name, folder, destination, rootIdentity, folderIdentity,
      files: selected.files.map(f => ({ ...f, downloaded: 0, checkpointBytes: 0, done: false, hash: '', partialHash: '' })),
      total: selected.total, kind: contentKind({ kind: request.kind, files: selected.files }),
      status: 'paused', error: '', sharing: false, shareCid: '', origin: null, updatedAt: Date.now(), cleared: false };
    this.jobs.set(id, job);
    try { this.persist(); } catch (error) { this.jobs.delete(id); throw error; }
    this.previews.delete(request.previewId); this.start(job); return id;
  }
  record(id) { const job = this.jobs.get(id); if (!job) throw new Error('This IPFS transfer no longer exists.'); return job; }
  async checkFolders(job, filePath) {
    await this.requireDestination(job.destination); await directory(job.destination, job.rootIdentity);
    const base = path.join(job.destination, job.folder); await directory(base, job.folderIdentity);
    let current = base;
    for (const part of filePath.split('/').slice(0, -1)) {
      current = path.join(current, part);
      try { await fs.mkdir(current, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
      await directory(current);
    }
    return path.join(base, filePath);
  }
  start(job) {
    if (this.running.has(job.id) || this.stopping) throw new Error('This IPFS transfer is already changing.');
    assertNetworkWorkAllowed();
    const previous = { status: job.status, error: job.error, cleared: job.cleared, updatedAt: job.updatedAt };
    job.controller = new AbortController(); job.status = 'active'; job.error = ''; job.cleared = false;
    try { this.persist(); }
    catch (error) {
      // Do not leave an "active" row with no worker attached. Restore the
      // previous state so the renderer can present the failed start honestly.
      job.status = previous.status; job.error = previous.error; job.cleared = previous.cleared; job.updatedAt = previous.updatedAt;
      job.controller = null;
      throw error;
    }
    const work = this.download(job).catch(error => {
      if (job.status === 'active') { job.status = job.controller.signal.aborted ? 'paused' : 'error'; job.error = job.controller.signal.aborted ? '' : error.message; }
    }).finally(() => { delete job.controller; job.speedBps = 0; this.running.delete(job.id); job.updatedAt = Date.now(); this.persist(); });
    this.running.set(job.id, work); work.catch(error => this.emit('failure', error));
  }
  async download(job) {
    await this.reader.ensure();
    for (const file of job.files) {
      const signal = job.controller.signal; signal.throwIfAborted();
      const target = await this.checkFolders(job, file.path), part = target + '.frostipfs';
      if (file.done) { if (await fileHash(target, undefined, { signal, links: null }) !== file.hash) throw new Error('A completed IPFS file changed. Your file was preserved.'); continue; }
      if (await this.recoverPublication(job, file, target, part, signal)) continue;
      let before;
      try { before = await regular(part, file.identity); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (before && (!file.identity || before.size < file.downloaded || !file.partialHash || await fileHash(part, file.downloaded) !== file.partialHash)) throw new Error('The partial IPFS file changed. It was preserved.');
      if (!before && file.downloaded) throw new Error('The partial IPFS file is missing.');
      const handle = await fs.open(part, before ? 'r+' : 'wx', 0o600);
      try {
        const held = await handle.stat(); await regular(part, held); if (before && !same(before, held)) throw new Error('The partial IPFS file changed while opening.');
        file.identity = identity(held);
        if (before && before.size > file.downloaded) await handle.truncate(file.downloaded);
        if (!before) file.partialHash = digest('');
        this.persist();
        let start = Date.now(), recent = 0;
        if (file.downloaded < file.size) {
          const response = await this.reader.request('cat', { arg: file.cid, offset: file.downloaded, length: file.size - file.downloaded }, { signal, timeout: 24 * 60 * 60_000 });
          const stream = response.body.getReader();
          try {
            for (;;) {
              let timer;
              const next = await Promise.race([stream.read(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('IPFS peers stopped responding. Resume to retry.')), 60_000); })]).finally(() => clearTimeout(timer));
              if (next.done) break;
              signal.throwIfAborted(); const chunk = next.value;
              if (file.downloaded + chunk.length > file.size) throw new Error('IPFS returned more bytes than the verified file size.');
              await this.checkFolders(job, file.path); await regular(part, held);
              let used = 0;
              while (used < chunk.length) { const { bytesWritten } = await handle.write(chunk, used, chunk.length - used, file.downloaded); if (!bytesWritten) throw new Error('Could not write the IPFS file.'); used += bytesWritten; file.downloaded += bytesWritten; }
              recent += chunk.length;
              if (Date.now() - start >= 500) { job.speedBps = recent * 1000 / (Date.now() - start); recent = 0; start = Date.now(); this.emit('change', this.snapshot()); }
            }
          } finally { await stream.cancel().catch(() => {}); }
        }
        if (file.downloaded !== file.size) throw new Error('IPFS returned an incomplete file. Resume to retry.');
        await handle.sync(); await this.checkFolders(job, file.path); await regular(part, held);
      } finally {
        await handle.close();
        file.partialHash = await fileHash(part);
        file.checkpointBytes = file.downloaded;
        this.persist();
      }
      job.controller.signal.throwIfAborted();
      await this.checkFolders(job, file.path); await regular(part, file.identity);
      const publication = await publishNoReplace(part, target);
      const published = await fs.lstat(target), original = await fs.lstat(part);
      if (publication.linked) {
        if (!published.isFile() || published.isSymbolicLink() || published.nlink !== 2 || !same(published, file.identity) || !same(original, file.identity) || original.isSymbolicLink()) throw new Error('The IPFS destination changed during publication. Files were preserved.');
      } else {
        // A copy has a distinct inode. Prove the copied bytes equal the
        // verified partial before making it the completed file.
        if (!published.isFile() || published.isSymbolicLink() || published.nlink !== 1 || published.size !== file.size || !same(original, file.identity) || original.isSymbolicLink()) throw new Error('The IPFS destination changed during publication. Files were preserved.');
        if (await fileHash(target, undefined, { signal, expected: identity(published), links: 1 }) !== file.partialHash) throw new Error('The IPFS destination did not match the downloaded bytes. Files were preserved.');
      }
      await fs.unlink(part);
      await regular(target, publication.linked ? file.identity : identity(published));
      file.done = true; file.hash = file.partialHash; file.partialHash = ''; delete file.identity;
      this.persist();
    }
    // Every file above was hashed from disk in this run. A read error here
    // leaves the result open; enabling sharing checks again and fails closed.
    try { job.origin = await this.checkOrigin(job, job.controller.signal); } catch { job.origin = null; job.controller.signal.throwIfAborted(); }
    job.status = 'done'; job.updatedAt = Date.now();
  }
  /** Hold the completed files to the AEON origin statement in their model card, if any. */
  async checkOrigin(job, signal) {
    await this.checkFolders(job, job.files[0].path);
    return checkOrigin(path.join(job.destination, job.folder), job.files.map(file => ({ path: file.path, size: file.size })),
      { hashes: new Map(job.files.map(file => [file.path, file.hash])), signal });
  }
  /** The CID these exact files are being shared under, or '' when they are not shared here. */
  sharedCid(files) {
    const list = rows => rows.map(file => `${file.sha256} ${file.size} ${file.path}`).sort().join('\n');
    const wanted = list(files);
    for (const record of [...this.jobs.values(), ...(this.mirrors?.values() ?? [])]) {
      if (record.sharing === true && record.shareCid && this.publisher.publishing && this.publisher.url && list(record.files.map(file => ({ ...file, sha256: file.hash }))) === wanted) return record.shareCid;
    }
    return '';
  }
  /** Every record the publisher may serve: IPFS downloads and local mirrors. */
  shared() { return [...this.jobs.values(), ...this.mirrors.values()].filter(record => record.sharing === true); }
  async recoverPublication(job, file, target, part, signal) {
    let published;
    try { published = await fs.lstat(target); } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    // The saved full-file checkpoint and inode identify our interrupted
    // no-replace publication. Never adopt an unrelated existing file.
    const conflict = () => new Error('A file already exists at the IPFS destination. It was preserved.');
    if (!file.identity || file.downloaded !== file.size || !file.partialHash || !published.isFile()
      || published.isSymbolicLink() || published.size !== file.size || ![1, 2].includes(published.nlink)) throw conflict();
    let original;
    try { original = await fs.lstat(part); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (published.nlink === 2) {
      if (!original || !original.isFile() || original.isSymbolicLink() || !same(original, file.identity) || original.nlink !== 2) throw conflict();
    } else if (original) {
      // Copy fallback may have completed before the partial was removed.
      if (!original.isFile() || original.isSymbolicLink() || !same(original, file.identity) || original.nlink !== 1) throw conflict();
    }
    const publishedIdentity = identity(published);
    if (await fileHash(target, undefined, { signal, expected: publishedIdentity, links: published.nlink }) !== file.partialHash) throw conflict();
    await this.checkFolders(job, file.path);
    await regular(target, publishedIdentity, published.nlink);
    if (original) { await regular(part, file.identity, original.nlink); await fs.unlink(part); }
    await regular(target, publishedIdentity);
    file.done = true; file.hash = file.partialHash; file.partialHash = ''; delete file.identity;
    this.persist(); return true;
  }
  async control(action, id) {
    if (this.stopping || this.loadError) throw new Error(this.loadError || 'IPFS is stopping.');
    const job = this.record(id);
    if (action === 'pause' || action === 'cancel') {
      if (job.status === 'done') return;
      job.status = action === 'cancel' ? 'cancelled' : 'paused'; job.controller?.abort();
      await this.running.get(id); this.persist(); return;
    }
    if (action === 'resume') {
      if (job.status === 'done' || this.running.has(id)) return;
      await this.checkFolders(job, job.files[0].path); this.start(job); return;
    }
    if (action === 'clear' && !this.running.has(id) && job.status === 'done') { const previous = job.cleared; job.cleared = true; try { this.persist(); } catch (error) { job.cleared = previous; throw error; } return; }
    if (['remove', 'restore'].includes(action) && !this.running.has(id)) {
      if (job.sharing) await this.sharing(id, false);
      const previous = { removed: job.removed, cleared: job.cleared };
      job.removed = action === 'remove'; job.cleared = false;
      try { this.persist(); } catch (error) { Object.assign(job, previous); throw error; } return;
    }
    throw new Error('Unsupported IPFS transfer action.');
  }
  sharing(id, enabled) {
    if (typeof enabled !== 'boolean') throw new Error('Choose an IPFS sharing state.');
    const work = this.shareTail.then(() => this.changeSharing(id, enabled));
    this.shareTail = work.catch(() => {}); return work;
  }
  async changeSharing(id, enabled) {
    if (this.stopping || this.loadError) throw new Error(this.loadError || 'IPFS is stopping.');
    if (enabled) assertNetworkWorkAllowed();
    this.shareController = new AbortController();
    const signal = this.shareController.signal;
    const job = this.record(id);
    if (job.status !== 'done') throw new Error('Finish this IPFS download before sharing.');
    if (enabled) {
      // A copy that fails its origin statement is never published. Checked
      // before the serving node is touched, so other shares stay online.
      job.origin = await this.checkOrigin(job, signal); this.persist();
      if (originBlocksSharing(job.origin)) throw new Error(ORIGIN_SHARE_BLOCKED);
      // File-integrity gate: scan the exact finished collection before the
      // serving node is touched. A risky format is never published. A
      // non-isolated instance (the app or a Spark companion) with no wired
      // gate fails closed instead of publishing unscanned bytes.
      if (!this.integrity) {
        if (this.requireIntegrity) throw new Error('Sharing is blocked because the file-integrity gate is unavailable. ' + INTEGRITY_SHARE_BLOCKED);
      } else if (integrityBlocksSharing(await this.integrity.ensure(id, {
        item: { path: path.join(job.destination, job.folder), files: job.files.map(file => ({ path: file.path, size: file.size })) },
        signal,
      }))) throw new Error(INTEGRITY_SHARE_BLOCKED);
    }
    await this.applySharing(job, enabled, () => job.files.map(file => ({ path: file.path,
      resolve: async () => {
        const target = await this.checkFolders(job, file.path);
        if (await fileHash(target, undefined, { signal, links: null }) !== file.hash) throw new Error('An IPFS file changed. Download it again before sharing.');
        return target;
      },
      done: hash => { if (hash !== file.hash) throw new Error('The shared file changed during import.'); } })), signal);
  }
  /** Share, or stop sharing, exact local files that were not downloaded over
   * IPFS: a finished torrent or Hugging Face copy. `spec` is
   * `{ root, name, files: [{ path, size }] }` with paths relative to `root`.
   * The caller has already applied the origin and integrity gates. */
  mirror(id, enabled, spec) {
    if (typeof enabled !== 'boolean') throw new Error('Choose an IPFS sharing state.');
    const work = this.shareTail.then(() => this.changeMirror(id, enabled, spec));
    this.shareTail = work.catch(() => {}); return work;
  }
  async changeMirror(id, enabled, spec) {
    if (this.stopping || this.loadError) throw new Error(this.loadError || 'IPFS is stopping.');
    if (enabled) assertNetworkWorkAllowed();
    this.shareController = new AbortController();
    const signal = this.shareController.signal, previous = this.mirrors.get(id);
    if (!enabled) { if (previous?.sharing) await this.applySharing(previous, false, null, signal); return; }
    // Hashes are taken again on every import, so a stale record is never trusted.
    const record = normalizedMirror({ id, root: spec?.root, name: spec?.name, files: spec?.files, shareCid: previous?.shareCid, updatedAt: Date.now() });
    if (!previous && this.mirrors.size >= MAX_JOBS) throw new Error('The IPFS sharing list is full.');
    await fs.mkdir(this.home, { recursive: true, mode: 0o700 });
    const cache = await fs.statfs(this.home);
    if (cache.bavail * cache.bsize < record.total + 128 * 1024 * 1024) throw new Error('Not enough space for a second copy in the IPFS publishing cache. Free space or clear the cache.');
    this.mirrors.set(id, record);
    try {
      await this.applySharing(record, true, () => record.files.map(file => ({ path: file.path,
        resolve: async () => {
          const found = await recordedFile(record.root, file.path);
          if (found.stat.size !== file.size) throw new Error('A file changed since it was downloaded. It was not shared.');
          return found.target;
        },
        done: hash => { file.hash = hash; } })), signal);
    } catch (error) {
      if (previous) this.mirrors.set(id, { ...previous, sharing: false }); else this.mirrors.delete(id);
      this.persist(); throw error;
    }
  }
  beginPublisherOperation() {
    const ownedAttempt = this.publisher.startingAttempt || this.publisher.activeAttempt || null;
    const operation = { generation: this.publisherGeneration, interrupted: false, ensurePromise: null,
      ownedChild: ownedAttempt ? ownedAttempt.child : this.publisher.child, ownedAttempt,
      controller: new AbortController(), ensureSettled: false, retired: null, previousRetirement: this.publisherRetirement || Promise.resolve() };
    this.publisherWork = operation;
    return operation;
  }
  publisherInterrupted(operation) { return operation.interrupted || operation.generation !== this.publisherGeneration; }
  ensurePublisher(operation) {
    let ensuring;
    try {
      if (this.publisherInterrupted(operation) || this.stopping || operation.controller.signal.aborted) throw new Error('IPFS publisher operation was interrupted.');
      ensuring = ensureWithOwnership(this.publisher, { signal: operation.controller.signal }, operation, true);
    } catch (error) { ensuring = Promise.reject(error); }
    operation.ensurePromise = ensuring;
    operation.ownedAttempt = ensuring.attempt || operation.ownedAttempt;
    ensuring.then(() => {
      operation.ensureSettled = true;
      operation.ownedAttempt = ensuring.attempt || operation.ownedAttempt;
      // A real attempt owns only the child it created. A null attempt child
      // means a healthy external child was reused, not adopted by this operation.
      operation.ownedChild = operation.ownedAttempt ? operation.ownedAttempt.child : operation.ownedChild;
    }, () => { operation.ensureSettled = true; }).catch(() => {});
    return ensuring;
  }
  stopOwnedPublisher(operation) {
    // Identity is read synchronously before stop()'s first await. Unknown
    // ownership fails closed; it never falls back to stopping a replacement.
    const attempt = operation?.ensurePromise?.attempt || operation?.ownedAttempt || null;
    const child = attempt ? attempt.child : operation?.ownedChild || null;
    if (operation?.legacyConflict) return Promise.resolve();
    if (!attempt?.synthetic && !child && !(attempt?.controller && attempt?.signal)) return Promise.resolve();
    if (attempt?.synthetic && !child && operation.ensureSettled) return Promise.resolve();
    return Promise.resolve(operation?.legacyStop ? operation.legacyStop({ child, attempt }) : this.publisher.stop({ child, attempt }));
  }
  /** Interrupt without discarding durable shares. Every later publisher
   * operation waits for this barrier, so late cleanup cannot kill a replacement. */
  interruptPublisher() {
    this.publisherGeneration++;
    const operation = this.publisherWork;
    if (operation) { operation.interrupted = true; operation.controller.abort(); }
    this.shareController?.abort();
    this.publisher.publishing = false; this.stats.uploadSpeed = 0; this.stats.peers = 0;
    const unownedAttempt = operation ? null : this.publisher.startingAttempt || this.publisher.activeAttempt || null;
    const unownedChild = operation ? null : unownedAttempt ? unownedAttempt.child : this.publisher.child;
    const clearing = () => {
      this.publisher.publishing = false; this.stats.uploadSpeed = 0; this.stats.peers = 0;
      if (operation) return this.stopOwnedPublisher(operation);
      if (!unownedChild && !(unownedAttempt?.controller && unownedAttempt?.signal)) return Promise.resolve();
      // Capture happens at interruption, not when this deferred callback runs.
      return Promise.resolve(this.publisher.stop({ child: unownedChild, attempt: unownedAttempt }));
    };
    const prior = [this.publisherRetirement, operation?.retired, operation?.previousRetirement].filter(Boolean);
    const previous = prior.length ? Promise.allSettled(prior).then(() => {}) : Promise.resolve();
    const ensuring = operation?.ensurePromise || Promise.resolve();
    const stopping = Promise.resolve().then(clearing);
    stopping.catch(() => {});
    const retired = Promise.allSettled([previous, ensuring, stopping]).then(clearing, clearing);
    retired.catch(() => {});
    if (operation) { operation.interruptStop = stopping; operation.retired = retired; }
    this.publisherRetirement = retired;
    this.emit('change', this.snapshot());
    return stopping;
  }
  /** Restart the serving node. `recovery` is Model Share's explicit post-gate
   * retry and may start a stopped publisher for durable shared records. */
  restartPublisher({ recovery = false } = {}) {
    // Preserve the existing prototype-method-on-a-lightweight-manager contract.
    this.beginPublisherOperation ||= IpfsTransfers.prototype.beginPublisherOperation;
    this.publisherInterrupted ||= IpfsTransfers.prototype.publisherInterrupted;
    this.ensurePublisher ||= IpfsTransfers.prototype.ensurePublisher;
    this.stopOwnedPublisher ||= IpfsTransfers.prototype.stopOwnedPublisher;
    const work = this.shareTail.then(async () => {
      if (this.stopping) return;
      const operation = this.beginPublisherOperation();
      const interrupted = () => this.publisherInterrupted(operation);
      try {
        await operation.previousRetirement.catch(() => {});
        let blocked = networkWorkBlocked() || interrupted();
        if (!blocked && !recovery && !this.publisher.child) return;
        if (interrupted()) await this.stopOwnedPublisher(operation);
        else await this.publisher.stop();
        if (networkWorkBlocked() || interrupted()) blocked = true;
        if (blocked) {
          this.publisher.publishing = false; this.stats.uploadSpeed = 0; this.stats.peers = 0;
          this.emit('change', this.snapshot()); return;
        }
        let failure = null;
        if (this.shared().length && !this.stopping) {
          this.publisher.publishing = true;
          const ensuring = this.ensurePublisher(operation);
          try { await ensuring; }
          catch (error) {
            if (!networkWorkBlocked() && !interrupted()) throw error;
            blocked = true; failure = error;
          }
          if (networkWorkBlocked() || interrupted()) blocked = true;
          if (blocked) {
            this.publisher.publishing = false; this.stats.uploadSpeed = 0; this.stats.peers = 0;
            await Promise.allSettled([ensuring, operation.interruptStop || Promise.resolve()]);
            if (failure) await this.stopOwnedPublisher(operation).catch(() => {});
            else await this.stopOwnedPublisher(operation);
          }
        }
        this.emit('change', this.snapshot());
        if (failure) throw failure;
      } finally {
        if (interrupted()) await operation.retired?.catch(() => {});
        if (this.publisherWork === operation) this.publisherWork = null;
      }
    });
    this.shareTail = work.catch(() => {}); return work;
  }
  /** Forget a mirror whose item is gone. Its sharing is stopped first. */
  async forgetMirror(id) {
    if (!this.mirrors.has(id)) return;
    await this.mirror(id, false);
    this.mirrors.delete(id); this.persist();
  }
  /** Import exact files as one directory with the protocol's fixed
   * parameters and return its CID. Each entry resolves its own verified path
   * as its turn comes and is told the SHA-256 of the bytes that were sent. */
  async importCollection(entries, signal) {
    const boundary = 'frostbyte-' + randomUUID();
    let failure;
    async function* body() {
      try { yield* parts(); } catch (error) { failure = error; throw error; }
    }
    async function* parts() {
      for (const entry of entries) {
        signal.throwIfAborted();
        const target = await entry.resolve();
        const stat = await regular(target, undefined, null), handle = await fs.open(target, 'r');
        try {
          if (!same(stat, await handle.stat())) throw new Error('The shared file changed while opening.');
          yield Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${encodeURIComponent(entry.path)}"\r\nContent-Type: application/octet-stream\r\n\r\n`);
          const sum = createHash('sha256');
          for await (const chunk of handle.createReadStream({ autoClose: false })) { signal.throwIfAborted(); sum.update(chunk); yield chunk; }
          entry.done(sum.digest('hex'));
          yield Buffer.from('\r\n');
        } finally { await handle.close(); }
      }
      yield Buffer.from(`--${boundary}--\r\n`);
    }
    // A file refused while streaming reaches fetch as a generic failure; report the real reason.
    const response = await this.publisher.request('add', { pin: true, 'wrap-with-directory': true, ...SHARE_IMPORT, progress: false }, { signal, body: body(), headers: { 'Content-Type': 'multipart/form-data; boundary=' + boundary }, timeout: 24 * 60 * 60_000 })
      .catch(error => { throw failure || error; });
    let text = '';
    for await (const chunk of response.body) { text += Buffer.from(chunk).toString(); if (text.length > 4 * 1024 * 1024) throw new Error('IPFS publish response exceeds the limit.'); }
    const rows = text.trim().split('\n').map(line => JSON.parse(line));
    return parseIpfsSource(rows.at(-1)?.Hash).cid;
  }
  /** Change one record's sharing and rebuild what the publisher may serve.
   * The serving node is offline while its allowed content set changes, and
   * any failure leaves it stopped. */
  async applySharing(record, enabled, entries, signal) {
    this.beginPublisherOperation ||= IpfsTransfers.prototype.beginPublisherOperation;
    this.publisherInterrupted ||= IpfsTransfers.prototype.publisherInterrupted;
    this.ensurePublisher ||= IpfsTransfers.prototype.ensurePublisher;
    this.stopOwnedPublisher ||= IpfsTransfers.prototype.stopOwnedPublisher;
    const operation = this.beginPublisherOperation();
    try {
      await operation.previousRetirement.catch(() => {});
      return await this.applySharingTracked(record, enabled, entries, signal, operation);
    } finally {
      if (this.publisherInterrupted(operation)) await operation.retired?.catch(() => {});
      if (this.publisherWork === operation) this.publisherWork = null;
    }
  }
  async applySharingTracked(record, enabled, entries, signal, operation) {
    // Once a gate is observed, this serialized operation remains in teardown
    // mode even if policy clears while a local stop is awaiting. This prevents
    // a late recovery path from restarting Kubo after the blocked path returns.
    let blocked = networkWorkBlocked(), blockedError = null;
    const observeNetwork = () => { if (networkWorkBlocked() || this.stopping || this.publisherInterrupted(operation)) blocked = true; };
    const checkNetwork = () => {
      observeNetwork();
      if (!blocked) return;
      if (!blockedError) {
        try { assertNetworkWorkAllowed(); } catch (error) { blockedError = error; }
        blockedError ||= new Error('IPFS network activity was blocked during this operation.');
      }
      throw blockedError;
    };
    if (this.publisherInterrupted(operation)) await this.stopOwnedPublisher(operation);
    else await this.publisher.stop();
    this.publisher.publishing = false; this.stats.uploadSpeed = 0;
    observeNetwork();
    if (blocked && !enabled) {
      record.sharing = false; this.stats.peers = 0;
      this.persist(); return; // persist() emits the local change.
    }
    try {
      checkNetwork();
      // Preserve the original unblocked disable ordering: its durable local
      // state is saved before the serving node is restarted for other shares.
      if (!enabled) { record.sharing = false; this.persist(); }
      await this.ensurePublisher(operation); checkNetwork();
      if (enabled) { record.shareCid = await this.importCollection(entries(), signal); checkNetwork(); }
      record.sharing = enabled;
      const permitted = new Set(this.shared().map(row => row.shareCid));
      checkNetwork();
      const pins = await this.publisher.json('pin/ls', { type: 'recursive' }); checkNetwork();
      for (const cid of Object.keys(pins.Keys || {})) if (!permitted.has(cid) && !this.keepPins.has(cid)) {
        checkNetwork(); await this.publisher.json('pin/rm', { arg: cid }); checkNetwork();
      }
      if (enabled) { checkNetwork(); await this.publisher.json('pin/add', { arg: record.shareCid }); checkNetwork(); }
      checkNetwork();
      const gc = await this.publisher.request('repo/gc', {}, { signal, timeout: 30 * 60_000 });
      await drainGc(gc); checkNetwork();
      this.persist(); await this.publisher.stop(); checkNetwork();
      if (permitted.size && !this.stopping) {
        this.publisher.publishing = true; checkNetwork();
        await this.ensurePublisher(operation); checkNetwork();
      }
    } catch (error) {
      // Only an interruption raised by our own gate check may complete an
      // explicit disable as local teardown. Preserve earlier RPC, abort, and
      // persistence failures even if policy closes during cleanup/recovery.
      const gateInterrupted = blocked && error === blockedError;
      observeNetwork();
      record.sharing = false;
      if (blocked || this.publisherInterrupted(operation)) await this.stopOwnedPublisher(operation).catch(() => {});
      else await this.publisher.stop().catch(() => {});
      observeNetwork();
      this.publisher.publishing = false; this.stats.uploadSpeed = 0;
      if (blocked) this.stats.peers = 0;
      // An explicit disable remains a successful local teardown if the gate
      // closes while an RPC that was already in flight is settling.
      if (gateInterrupted && !enabled) { this.persist(); return; }
      // A failure enabling one share must not take every other share offline
      // while their records still say sharing is on: restore the publisher
      // for remaining shares, or normalize them consistently offline. A
      // persistence failure here must not mask the original error. A blocked
      // operation never takes either recovery path that can start Kubo.
      try { this.persist(); } catch { /* preserve the sharing error */ }
      if (!blocked && this.shared().length && !this.stopping) {
        try {
          this.publisher.publishing = true; checkNetwork();
          await this.ensurePublisher(operation); checkNetwork();
        } catch {
          this.publisher.publishing = false; observeNetwork();
          if (blocked) {
            // ensure() may have started Kubo before the gate closed. The
            // recovery catch must tear it down too, not merely clear a flag.
            await this.stopOwnedPublisher(operation).catch(() => {});
            this.stats.peers = 0;
          } else {
            for (const row of this.shared()) row.sharing = false;
            try { this.persist(); } catch { /* preserve the sharing error */ }
          }
        }
      }
      this.emit('change', this.snapshot());
      throw error;
    }
    this.emit('change', this.snapshot());
  }
  async clearCache() {
    if (this.stopping || this.loadError) throw new Error(this.loadError || 'IPFS is stopping.');
    if (this.running.size) throw new Error('Pause IPFS downloads before clearing their block cache.');
    assertNetworkWorkAllowed();
    await this.reader.ensure(); const result = await this.reader.request('repo/gc', {}, { timeout: 30 * 60_000 });
    await drainGc(result);
  }
  async sampleInventory() {
    if (this.checkingInventory || this.stopping) return;
    this.checkingInventory = true;
    try {
      for (const job of this.jobs.values()) {
        if (job.status !== 'done') continue;
        try {
          await this.requireDestination(job.destination); await directory(job.destination, job.rootIdentity);
          await directory(path.join(job.destination, job.folder), job.folderIdentity);
          let missing = 0;
          for (const file of job.files) {
            try {
              // A user may hard-link a completed file into another folder.
              // Its bytes are still the ones we verified; count it present.
              const stat = await regular(path.join(job.destination, job.folder, file.path), undefined, null);
              if (stat.size !== file.size) missing++;
            } catch { missing++; }
          }
          job.available = missing === 0; job.missingFiles = missing;
        } catch { job.available = false; job.missingFiles = job.files.length; }
      }
    } finally { this.checkingInventory = false; }
  }
  // Background polling uses this throttled wrapper; callers that explicitly
  // refresh (including tests and the inventory probe) stay authoritative.
  async sampleInventoryLazy() {
    if (this.checkingInventory || this.stopping) return;
    const now = Date.now();
    if (now - (this.lastInventorySample || 0) < 30_000) return;
    this.lastInventorySample = now;
    await this.sampleInventory();
  }
  async sampleStats() {
    if (networkWorkBlocked() || !this.publisher.url || !this.publisher.publishing || this.polling) return;
    this.polling = true;
    try { const [bw, peers] = await Promise.all([this.publisher.json('stats/bw', {}, { timeout: 2000 }), this.publisher.json('swarm/peers', {}, { timeout: 2000 })]); this.stats = { uploadSpeed: Math.max(0, bw.RateOut || 0), uploaded: Math.max(0, bw.TotalOut || 0), peers: peers.Peers?.length || 0 }; }
    catch { this.stats.uploadSpeed = 0; } finally { this.polling = false; }
  }
  async close() {
    if (this.closing) return this.closing;
    this.stopping = true;
    this.shareController?.abort();
    for (const controller of this.inspections.keys()) controller.abort();
    for (const job of this.jobs.values()) job.controller?.abort();
    this.closing = (async () => {
      await Promise.allSettled([...this.running.values(), ...this.inspections.values()]);
      // Never hold close() behind an uncancellable publisher ensure/shareTail.
      const stopping = this.interruptPublisher().catch(() => {});
      await stopping;
      await Promise.all([this.reader.stop(), this.publisher.stop()]); if (!this.loadError) this.persist();
    })();
    return this.closing;
  }
}

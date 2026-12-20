import fs from 'node:fs';
import path from 'node:path';
import { normalizeHfTransferRecord, validateHfFilePath, validateHfRepoId } from './hf.js';

const MAX_SIDECAR_BYTES = 64 * 1024;
const MAX_PARTIAL_BYTES = 16 * 1024 ** 4;
const MANIFEST_TEMP = /^\.manifest-\d+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;
const NOFOLLOW = process.platform === 'win32' ? 0 : (fs.constants.O_NOFOLLOW || 0);
const snapshot = stat => [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs];
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function beneath(root, target) {
  const relative = path.relative(root, target);
  return relative !== '' && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
}

function parents(root, target) {
  const rootEntry = fs.lstatSync(root);
  if (rootEntry.isSymbolicLink() || !rootEntry.isDirectory()) throw new Error('The partial download root is linked.');
  fs.realpathSync(root);
  if (!beneath(path.resolve(root), path.resolve(target))) throw new Error('A partial download escaped its folder.');
  let current = root;
  const components = path.relative(root, path.dirname(target)).split(path.sep).filter(Boolean);
  for (const component of ['', ...components]) {
    current = component ? path.join(current, component) : current;
    let stat; try { stat = fs.lstatSync(current); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('A partial download parent changed. Files were preserved.');
  }
}

function file(target) {
  let stat; try { stat = fs.lstatSync(target); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error('A partial download is linked or not a regular file.');
  return snapshot(stat);
}

function directory(target) {
  let stat; try { stat = fs.lstatSync(target); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('A partial download folder is linked or not a directory.');
  return snapshot(stat);
}

function validateSidecarSchema(data, row) {
  if (!data || typeof data !== 'object' || Array.isArray(data) || Object.getPrototypeOf(data) !== Object.prototype) {
    throw new Error('The resume sidecar is invalid.');
  }
  const keys = Object.keys(data);
  if (keys.length !== 5 || keys.some(key => !['repoId', 'revision', 'filePath', 'etag', 'total'].includes(key))
    || typeof data.etag !== 'string' || data.etag.length > 200
    || typeof data.revision !== 'string' || !data.revision || data.revision.length > 200 || data.revision.includes('\0')
    || !Number.isSafeInteger(data.total) || data.total < 0 || data.total > MAX_PARTIAL_BYTES) {
    throw new Error('The resume sidecar is invalid.');
  }
  let repoId, filePath;
  try {
    repoId = validateHfRepoId(data.repoId);
    filePath = validateHfFilePath(data.filePath);
  } catch {
    throw new Error('The resume sidecar is invalid.');
  }
  if (repoId !== row.repoId || data.revision !== row.revision || filePath !== row.filePath) {
    throw new Error('A partial belongs to another download. It was preserved.');
  }
}

function readSidecar(target, expectedIdentity, row) {
  if (!expectedIdentity) return null;
  if (expectedIdentity[2] > MAX_SIDECAR_BYTES) throw new Error('The resume sidecar is invalid.');
  let fd;
  try {
    fd = fs.openSync(target, fs.constants.O_RDONLY | NOFOLLOW);
    const before = fs.fstatSync(fd);
    if (!before.isFile() || before.nlink !== 1 || !equal(snapshot(before), expectedIdentity)) {
      throw new Error('A partial belongs to another download. It was preserved.');
    }
    const buffer = Buffer.alloc(MAX_SIDECAR_BYTES + 1);
    let total = 0;
    while (total <= MAX_SIDECAR_BYTES) {
      const bytes = fs.readSync(fd, buffer, total, Math.min(8192, MAX_SIDECAR_BYTES + 1 - total), total);
      if (!bytes) break;
      total += bytes;
    }
    if (total > MAX_SIDECAR_BYTES) throw new Error('The resume sidecar is invalid.');
    const after = fs.fstatSync(fd);
    const linked = fs.lstatSync(target);
    if (!after.isFile() || after.nlink !== 1 || linked.isSymbolicLink() || !equal(snapshot(after), expectedIdentity)
      || after.ino !== linked.ino || after.dev !== linked.dev || after.size !== linked.size) {
      throw new Error('A partial belongs to another download. It was preserved.');
    }
    let data;
    try { data = JSON.parse(buffer.subarray(0, total).toString('utf8')); }
    catch { throw new Error('The resume sidecar is invalid.'); }
    validateSidecarSchema(data, row);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('A partial belongs to another download. It was preserved.');
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function planHybrid(row) {
  const directoryPath = row.dest + '.frosthybrid';
  const directoryIdentity = directory(directoryPath);
  if (!directoryIdentity) return null;
  parents(row.baseDir, path.join(directoryPath, 'data'));
  const directorySnapshot = directoryIdentity;
  const dataDirectory = path.join(directoryPath, 'data');
  const dataDirectoryIdentity = directory(dataDirectory);
  if (!dataDirectoryIdentity) throw new Error('A hybrid partial folder is incomplete. It was preserved.');
  const manifestFile = path.join(directoryPath, 'manifest.json');
  const dataFile = path.join(dataDirectory, path.basename(row.filePath));
  const manifestIdentity = file(manifestFile);
  const dataFileIdentity = file(dataFile);
  const entries = fs.readdirSync(directoryPath).sort();
  const dataEntries = fs.readdirSync(dataDirectory).sort();
  if (entries.some(name => !['data', 'manifest.json'].includes(name) && !MANIFEST_TEMP.test(name))
    || dataEntries.some(name => name !== path.basename(row.filePath))) {
    throw new Error('A hybrid partial folder contains unexpected files. It was preserved.');
  }
  const temporary = entries.filter(name => MANIFEST_TEMP.test(name)).map(name => {
    const target = path.join(directoryPath, name);
    if (!file(target)) throw new Error('A hybrid partial folder contains unexpected files. It was preserved.');
    return target;
  });
  return {
    temporary,
    directory: directoryPath, directoryIdentity: directorySnapshot,
    dataDirectory, dataDirectoryIdentity,
    manifest: manifestFile, manifestIdentity,
    dataFile, dataFileIdentity,
  };
}

function validateHybrid(row) {
  if (!row.hybrid) return;
  const currentDirectory = directory(row.hybrid.directory);
  if (!equal(currentDirectory, row.hybrid.directoryIdentity)) throw new Error('Partial files changed during review. Review cleanup again.');
  const currentData = directory(row.hybrid.dataDirectory);
  if (!equal(currentData, row.hybrid.dataDirectoryIdentity)) throw new Error('Partial files changed during review. Review cleanup again.');
  if (!equal(file(row.hybrid.manifest), row.hybrid.manifestIdentity)
    || !equal(file(row.hybrid.dataFile), row.hybrid.dataFileIdentity)) {
    throw new Error('Partial files changed during review. Review cleanup again.');
  }
  const entries = fs.readdirSync(row.hybrid.directory).sort();
  const dataEntries = fs.readdirSync(row.hybrid.dataDirectory).sort();
  if (entries.some(name => !['data', 'manifest.json'].includes(name) && !MANIFEST_TEMP.test(name))
    || dataEntries.some(name => name !== path.basename(row.hybrid.dataFile))) {
    throw new Error('Partial files changed during review. Review cleanup again.');
  }
  for (const temporary of row.hybrid.temporary) {
    if (!file(temporary)) throw new Error('Partial files changed during review. Review cleanup again.');
  }
}

export function planHfPartials(records) {
  return records.filter(row => row.status !== 'done').map(raw => {
    const row = normalizeHfTransferRecord(raw);
    if (['active', 'queued'].includes(row.status)) throw new Error('Pause this download before cleaning its partial files.');
    const part = row.dest + '.frostpart', sidecar = row.dest + '.frostpart.json';
    parents(row.baseDir, part);
    const partIdentity = file(part), sidecarIdentity = file(sidecar);
    if (partIdentity && !sidecarIdentity && partIdentity[2] !== 0) {
      throw new Error('A partial has no ownership sidecar. It was preserved for manual recovery.');
    }
    if (sidecarIdentity) readSidecar(sidecar, sidecarIdentity, row);
    const hybrid = row.source === 'hybrid' ? planHybrid(row) : null;
    return { root: row.baseDir, part, sidecar, partIdentity, sidecarIdentity, hybrid,
      owner: { repoId: row.repoId, revision: row.revision, filePath: row.filePath } };
  });
}

export function deleteHfPartials(plans) {
  const validate = row => {
    parents(row.root, row.part);
    if (!equal(file(row.part), row.partIdentity) || !equal(file(row.sidecar), row.sidecarIdentity)) {
      throw new Error('Partial files changed during review. Review cleanup again.');
    }
    if (row.sidecarIdentity) readSidecar(row.sidecar, row.sidecarIdentity, row.owner);
    validateHybrid(row);
  };
  for (const row of plans) validate(row);
  for (const row of plans) {
    validate(row);
    if (row.hybrid) {
      for (const temporary of row.hybrid.temporary) try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (row.hybrid.dataFileIdentity) fs.unlinkSync(row.hybrid.dataFile);
      fs.rmdirSync(row.hybrid.dataDirectory);
      if (row.hybrid.manifestIdentity) fs.unlinkSync(row.hybrid.manifest);
      fs.rmdirSync(row.hybrid.directory);
    }
    if (row.partIdentity) fs.unlinkSync(row.part);
    if (row.sidecarIdentity) fs.unlinkSync(row.sidecar);
  }
}

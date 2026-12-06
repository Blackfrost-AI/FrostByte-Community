/**
 * Zero-copy local runner bridges for Ollama and LM Studio.
 *
 * Eliminates the 2x disk-space penalty of local AI workflows: models downloaded
 * and seeded in FrostByte are exposed to Ollama (`Modelfile` + `ollama create`)
 * or LM Studio (`~/.lmstudio/models/<publisher>/<model>/`) via filesystem hard
 * links or macOS APFS copy-on-write clonefiles (`cp -c`) — consuming 0 extra bytes.
 *
 * Security boundaries:
 *   - Absolute-path binary resolution only (never bare PATH hijacking).
 *   - Strict path containment & symlink refusal on every source/target file.
 *   - Never overwrites existing unrelated files; tracks created paths for clean unlink.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolvePrimaryGguf } from './llama-bench.js';

const execFileAsync = promisify(execFile);
const MAX_LINKED_FILES = 512;

export function sanitizeOllamaTag(value) {
  const clean = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._:-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/:+/g, ':');
  const [rawName, rawTag] = clean.split(':');
  const name = (rawName || 'frostbyte-model').slice(0, 64).replace(/[-._]+$/, '') || 'frostbyte-model';
  const tag = rawTag ? rawTag.replace(/[^a-z0-9._-]+/g, '-').slice(0, 32).replace(/^[^a-z0-9]+|[-._]+$/g, '') : '';
  return tag ? `${name}:${tag}` : name;
}

export function sanitizeSegment(value, fallback = 'local') {
  const clean = String(value || '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^\.+|\.+$/g, '')
    .slice(0, 120);
  if (!clean || clean === '.' || clean === '..') return fallback;
  return clean;
}

export function findOllamaBinary({ platform = process.platform, env = process.env, existsSync = fs.existsSync } = {}) {
  const candidates = platform === 'darwin'
    ? ['/opt/homebrew/bin/ollama', '/usr/local/bin/ollama', '/Applications/Ollama.app/Contents/Resources/ollama']
    : platform === 'win32'
      ? [
          env.LOCALAPPDATA ? path.win32.join(env.LOCALAPPDATA, 'Programs', 'Ollama', 'ollama.exe') : '',
          'C:\\Program Files\\Ollama\\ollama.exe',
        ].filter(Boolean)
      : ['/usr/local/bin/ollama', '/usr/bin/ollama', '/opt/ollama/bin/ollama'];
  return candidates.find(candidate => {
    try { return existsSync(candidate); } catch { return false; }
  }) || null;
}

export function detectLmStudioModelsDir({ platform = process.platform, homeDir = os.homedir(), existsSync = fs.existsSync } = {}) {
  const candidates = [
    path.join(homeDir, '.lmstudio', 'models'),
    path.join(homeDir, '.cache', 'lm-studio', 'models'),
  ];
  const existing = candidates.find(dir => {
    try { return existsSync(dir); } catch { return false; }
  });
  return {
    path: existing || candidates[0],
    detected: Boolean(existing),
    platform,
  };
}

export async function detectLocalRunners(opts = {}) {
  const ollamaBin = findOllamaBinary(opts);
  const lmStudio = detectLmStudioModelsDir(opts);
  let ollamaRunning = false;
  try {
    const res = await fetch('http://127.0.0.1:11434/api/tags', { signal: AbortSignal.timeout(800) });
    ollamaRunning = res.ok;
  } catch { ollamaRunning = false; }
  return {
    ollama: { installed: Boolean(ollamaBin), binary: ollamaBin, running: ollamaRunning },
    lmstudio: lmStudio,
  };
}

/**
 * Zero-copy link a single regular file using:
 *   1. Hardlink (`fs.linkSync`) — 0 extra bytes, same filesystem (macOS/Linux/Win)
 *   2. APFS clonefile (`/bin/cp -c`) — 0 extra bytes on macOS APFS
 *   3. Optional symlink (`allowSymlink`) — 0 extra bytes across volumes
 * Never silently duplicates multi-GB weights unless `allowCopy: true`.
 */
export async function zeroCopyLinkFile(src, dst, { allowSymlink = false, allowCopy = false, platform = process.platform, run = execFileAsync } = {}) {
  const srcPath = path.resolve(src);
  const dstPath = path.resolve(dst);
  const srcStat = fs.lstatSync(srcPath);
  if (!srcStat.isFile() || srcStat.isSymbolicLink()) {
    throw new Error(`Refusing to link non-regular file: ${path.basename(srcPath)}`);
  }

  // Idempotent: if destination already points to the exact same inode, succeed cleanly.
  try {
    const existing = fs.lstatSync(dstPath);
    if (existing.isFile() && existing.ino && srcStat.ino && existing.dev === srcStat.dev && existing.ino === srcStat.ino) {
      return { method: 'hardlink', extraBytes: 0, savedBytes: srcStat.size, existed: true };
    }
    throw new Error(`Destination already exists and is a different file: ${path.basename(dstPath)}`);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  // 1. Hardlink (0 extra bytes)
  try {
    fs.linkSync(srcPath, dstPath);
    return { method: 'hardlink', extraBytes: 0, savedBytes: srcStat.size, existed: false };
  } catch (error) {
    if (error.code !== 'EXDEV' && error.code !== 'EPERM' && error.code !== 'ENOTSUP') throw error;
  }

  // 2. macOS APFS CoW clonefile (0 extra bytes)
  if (platform === 'darwin') {
    try {
      await run('/bin/cp', ['-c', srcPath, dstPath], { timeout: 15_000 });
      return { method: 'clonefile', extraBytes: 0, savedBytes: srcStat.size, existed: false };
    } catch { /* cross-volume or non-APFS */ }
  }

  // 3. Explicit symlink across volumes (0 extra bytes)
  if (allowSymlink) {
    fs.symlinkSync(srcPath, dstPath);
    return { method: 'symlink', extraBytes: 0, savedBytes: srcStat.size, existed: false };
  }

  // 4. Explicit full copy only if caller opted in
  if (allowCopy) {
    fs.copyFileSync(srcPath, dstPath, fs.constants.COPYFILE_EXCL);
    return { method: 'copy', extraBytes: srcStat.size, savedBytes: 0, existed: false };
  }

  throw new Error('Zero-copy link requires the same filesystem (or APFS). Enable symlink fallback for cross-drive linking.');
}

/**
 * Build a minimal, safe Ollama Modelfile and optionally register it with local Ollama.
 */
export async function exportToOllama({
  targetPath,
  allowedFiles = null,
  modelTag = '',
  execute = true,
  ollamaBin = null,
  run = execFileAsync,
} = {}) {
  const { path: ggufPath, stat } = resolvePrimaryGguf(targetPath, allowedFiles);
  if (/[\r\n\0]/.test(ggufPath)) throw new Error('Model path contains unsupported characters for Ollama Modelfile.');
  const tag = sanitizeOllamaTag(modelTag || path.basename(ggufPath, path.extname(ggufPath)));
  const escapedPath = ggufPath.replace(/"/g, '\\"');
  const modelfile = `FROM "${escapedPath}"\n`;
  const binary = ollamaBin || findOllamaBinary();

  if (!execute || !binary) {
    return {
      imported: false,
      tag,
      ggufPath,
      fileSizeBytes: stat.size,
      modelfile,
      command: `printf '%s\\n' 'FROM "${escapedPath}"' | ollama create ${tag} -f -`,
      reason: binary ? 'preview-only' : 'ollama-not-installed',
    };
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'frostbyte-ollama-'));
  const mfPath = path.join(tempDir, 'Modelfile');
  try {
    fs.writeFileSync(mfPath, modelfile, { mode: 0o600 });
    const { stdout, stderr } = await run(binary, ['create', tag, '-f', mfPath], { timeout: 180_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true });
    return {
      imported: true,
      tag,
      ggufPath,
      fileSizeBytes: stat.size,
      modelfile,
      command: `ollama run ${tag}`,
      output: String(stdout || stderr || '').trim().slice(0, 1000),
    };
  } finally {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
}

/**
 * Zero-copy link a local model folder or single GGUF file into LM Studio's
 * models directory (`<modelsDir>/<publisher>/<model>/`).
 */
export async function exportToLmStudio({
  targetPath,
  allowedFiles = null,
  repoId = '',
  modelName = '',
  lmStudioModelsDir = '',
  allowSymlink = true,
  platform = process.platform,
  run = execFileAsync,
} = {}) {
  const resolved = path.resolve(targetPath);
  const rootStat = fs.lstatSync(resolved);
  if (rootStat.isSymbolicLink()) throw new Error('Refusing to bridge a symbolic link.');

  const baseModelsDir = path.resolve(lmStudioModelsDir || detectLmStudioModelsDir({ platform }).path);
  let publisher = 'frostbyte';
  let name = sanitizeSegment(modelName || path.basename(resolved, path.extname(resolved)), 'model');
  if (repoId && repoId.includes('/')) {
    const [owner, repo] = repoId.split('/');
    publisher = sanitizeSegment(owner, 'frostbyte');
    name = sanitizeSegment(repo, name);
  }

  const targetDir = path.resolve(baseModelsDir, publisher, name);
  if (!targetDir.startsWith(baseModelsDir + path.sep)) {
    throw new Error('Invalid LM Studio export destination.');
  }

  const filesToLink = [];
  if (rootStat.isFile()) {
    filesToLink.push({ src: resolved, rel: path.basename(resolved), size: rootStat.size });
  } else if (rootStat.isDirectory()) {
    if (Array.isArray(allowedFiles) && allowedFiles.length) {
      for (const item of allowedFiles.slice(0, MAX_LINKED_FILES)) {
        const rel = String(typeof item === 'string' ? item : (item?.relative || item?.path || '')).replace(/\\/g, '/');
        if (!rel || rel.startsWith('/') || rel.includes('..')) continue;
        const abs = path.resolve(resolved, rel);
        if (!abs.startsWith(resolved + path.sep)) continue;
        const st = fs.lstatSync(abs);
        if (st.isFile() && !st.isSymbolicLink()) filesToLink.push({ src: abs, rel, size: st.size });
      }
    } else {
      for (const entry of fs.readdirSync(resolved, { withFileTypes: true }).slice(0, MAX_LINKED_FILES)) {
        if (!entry.isFile() || entry.name.startsWith('.')) continue;
        const abs = path.join(resolved, entry.name);
        const st = fs.lstatSync(abs);
        if (st.isFile() && !st.isSymbolicLink()) filesToLink.push({ src: abs, rel: entry.name, size: st.size });
      }
    }
  } else {
    throw new Error('Model path is not a regular file or directory.');
  }

  if (!filesToLink.length) throw new Error('No eligible model files found to link to LM Studio.');

  fs.mkdirSync(targetDir, { recursive: true });
  const linked = [];
  let extraBytes = 0;
  let savedBytes = 0;
  const methods = new Set();

  for (const file of filesToLink) {
    const dst = path.resolve(targetDir, ...file.rel.split('/'));
    if (!dst.startsWith(targetDir + path.sep)) throw new Error('Unsafe relative file path.');
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    const res = await zeroCopyLinkFile(file.src, dst, { allowSymlink, allowCopy: false, platform, run });
    methods.add(res.method);
    extraBytes += res.extraBytes;
    savedBytes += res.savedBytes;
    linked.push({ src: file.src, dst, rel: file.rel, method: res.method, size: file.size });
  }

  return {
    runner: 'lmstudio',
    targetDir,
    publisher,
    modelName: name,
    files: linked,
    fileCount: linked.length,
    methods: [...methods],
    extraBytes,
    savedBytes,
    exportedAt: Date.now(),
  };
}

/** Remove only the linked files created by a previous LM Studio export; never touches original files. */
export function unlinkLmStudioExport(record) {
  if (!record?.targetDir || !Array.isArray(record.files)) return { removed: 0 };
  const root = path.resolve(record.targetDir);
  let removed = 0;
  for (const file of record.files) {
    const dst = path.resolve(file.dst);
    if (!dst.startsWith(root + path.sep)) continue;
    try {
      fs.unlinkSync(dst);
      removed++;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  try { fs.rmdirSync(root); } catch { /* leave non-empty directory alone */ }
  return { removed };
}

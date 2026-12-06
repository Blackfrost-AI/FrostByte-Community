/**
 * Worker-thread offload for format-safety scans so inspecting large Zip64,
 * safetensors, or GGUF headers never stalls the Electron main event loop.
 *
 * Uses a single idle-reaped worker thread (`unref()`'d so tests and app shutdown
 * are never held open) with transparent fallback to direct execution if worker
 * creation is restricted.
 */
import { isMainThread, parentPort, Worker } from 'node:worker_threads';
import { analyzeFileSafety } from './format-safety.js';

if (!isMainThread && parentPort) {
  parentPort.on('message', async msg => {
    const id = msg?.id;
    try {
      const result = await analyzeFileSafety(msg?.filePath);
      parentPort.postMessage({ id, ok: true, result });
    } catch (error) {
      parentPort.postMessage({ id, ok: false, error: String(error?.message || error) });
    }
  });
}

let worker = null;
let idleTimer = null;
let nextId = 1;
const pending = new Map();
const IDLE_SHUTDOWN_MS = 5000;

function scheduleIdleShutdown() {
  if (idleTimer) clearTimeout(idleTimer);
  if (pending.size > 0 || !worker) return;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (pending.size === 0 && worker) {
      const w = worker;
      worker = null;
      w.terminate().catch(() => {});
    }
  }, IDLE_SHUTDOWN_MS);
  idleTimer.unref?.();
}

function getWorker() {
  if (worker) return worker;
  const w = new Worker(new URL('./format-safety-worker.js', import.meta.url));
  w.unref();
  w.on('message', msg => {
    const entry = pending.get(msg?.id);
    if (!entry) return;
    pending.delete(msg.id);
    if (msg.ok) entry.resolve(msg.result);
    else entry.reject(new Error(msg.error || 'Worker scan failed.'));
    scheduleIdleShutdown();
  });
  const failAll = err => {
    if (worker === w) worker = null;
    for (const entry of pending.values()) entry.reject(err);
    pending.clear();
  };
  w.on('error', err => failAll(err));
  w.on('exit', code => {
    if (worker === w) worker = null;
    if (pending.size > 0) failAll(new Error(`Format safety worker exited (${code}).`));
  });
  worker = w;
  return w;
}

/** Run `analyzeFileSafety(filePath)` off the main thread, falling back cleanly if unavailable. */
export async function analyzeFileSafetyInWorker(filePath) {
  if (!isMainThread) return analyzeFileSafety(filePath);
  try {
    const w = getWorker();
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    const id = nextId++;
    return await new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      w.postMessage({ id, filePath: String(filePath) });
    });
  } catch {
    return analyzeFileSafety(filePath);
  }
}

export async function shutdownFormatSafetyWorker() {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  if (!worker) return;
  const w = worker;
  worker = null;
  await w.terminate().catch(() => {});
}

/** Window bounds persistence. Kept independent of Electron so it can be
 * exercised directly. The caller supplies display work areas; the module only
 * validates geometry and preserves a usable on-screen window. */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const MIN_WIDTH = 980;
const MIN_HEIGHT = 600;
const MAX_DIMENSION = 16384;

function bounded(value, fallback, minimum) {
  return Number.isSafeInteger(value) && value >= minimum && value <= MAX_DIMENSION ? value : fallback;
}
function position(value) {
  return Number.isSafeInteger(value) && Math.abs(value) <= 65536 ? value : null;
}
function visibleOn(area, x, y, width, height) {
  if (!area) return false;
  const left = Math.max(x, area.x);
  const right = Math.min(x + width, area.x + area.width);
  const top = Math.max(y, area.y);
  const bottom = Math.min(y + height, area.y + area.height);
  return right - left >= 120 && bottom - top >= 80;
}

export function normalizeWindowState(value, { displays = [], fallback = { width: 1400, height: 900 } } = {}) {
  const base = {
    width: bounded(fallback.width, 1400, MIN_WIDTH),
    height: bounded(fallback.height, 900, MIN_HEIGHT),
  };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ...base, maximized: false };
  const width = bounded(value.width, base.width, MIN_WIDTH);
  const height = bounded(value.height, base.height, MIN_HEIGHT);
  const x = position(value.x);
  const y = position(value.y);
  const result = { width, height, maximized: value.maximized === true };
  if (x === null || y === null) return result;
  const areas = (Array.isArray(displays) ? displays : []).filter(area =>
    Number.isFinite(area?.x) && Number.isFinite(area?.y)
    && Number.isFinite(area?.width) && Number.isFinite(area?.height));
  // Keep enough of the window visible after a monitor is disconnected.
  if (!areas.length || areas.some(area => visibleOn(area, x, y, width, height))) { result.x = x; result.y = y; }
  return result;
}

export function readWindowState(file, options) {
  try { return normalizeWindowState(JSON.parse(fs.readFileSync(file, 'utf8')), options); }
  catch { return normalizeWindowState(null, options); }
}

export function saveWindowState(file, value, options) {
  const state = normalizeWindowState(value, options);
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  let fd;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const noFollow = process.platform === 'win32' ? 0 : (fs.constants.O_NOFOLLOW || 0);
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow;
    fd = fs.openSync(temporary, flags, 0o600);
    fs.writeFileSync(fd, JSON.stringify(state));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temporary, file);
  } catch {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    try { fs.rmSync(temporary, { force: true }); } catch { /* best effort */ }
  }
  return state;
}

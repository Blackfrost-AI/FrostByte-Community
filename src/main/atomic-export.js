import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export function atomicExport(target, data) {
  const temporary = path.join(path.dirname(target), '.' + path.basename(target) + '.' + randomUUID() + '.tmp');
  let fd;
  let primaryError;
  try {
    fd = fs.openSync(temporary, 'wx', 0o600); fs.writeFileSync(fd, data); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
    fs.renameSync(temporary, target);
    // Node cannot flush a directory handle on Windows (EPERM). The file above
    // is still flushed before atomic replacement on every platform. Do not
    // report a successfully saved export as failed by flushing a Win32 folder.
    if (process.platform !== 'win32') {
      // The rename already made the export visible. A directory flush failure
      // on a network/odd filesystem must not report a successfully written
      // export as failed — mirrors store.writeJson's best-effort behavior.
      let directory;
      try { directory = fs.openSync(path.dirname(target), 'r'); fs.fsyncSync(directory); }
      catch { /* durability best-effort after a successful atomic rename */ }
      finally { if (directory !== undefined) { try { fs.closeSync(directory); } catch { /* ignore */ } } }
    }
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    // Always attempt both cleanup steps; one failing must not skip the other.
    let cleanupError = null;
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (error) { cleanupError = error; }
    }
    try { fs.unlinkSync(temporary); }
    catch (error) { if (error.code !== 'ENOENT' && !cleanupError) cleanupError = error; }
    if (cleanupError && !primaryError) throw cleanupError;
  }
}

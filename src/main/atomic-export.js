import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export function atomicExport(target, data) {
  const temporary = path.join(path.dirname(target), '.' + path.basename(target) + '.' + randomUUID() + '.tmp');
  let fd;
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
  } finally { if (fd !== undefined) fs.closeSync(fd); try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
}

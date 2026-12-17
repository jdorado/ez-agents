import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

// The one atomic file writer: a uniquely named temp beside the target, renamed
// (or linked, when `exclusive`: fails with EEXIST if the target exists) into place.
// The temp never outlives the call, success or failure.
// `prepare(temp)` runs before publication (e.g. chown); `sync` fsyncs the data first.
export async function writeAtomic(file, data, { mode = 0o600, sync = false, exclusive = false, prepare } = {}) {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    const handle = await fs.open(temp, 'wx', mode);
    try { await handle.writeFile(data); if (sync) await handle.sync(); } finally { await handle.close(); }
    await prepare?.(temp);
    if (exclusive) await fs.link(temp, file); else await fs.rename(temp, file);
  } finally { await fs.rm(temp, { force: true }); }
}

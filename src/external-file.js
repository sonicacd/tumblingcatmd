// A metadata version is deliberately cheap to poll. Native paths use nanosecond
// timestamps; browser handles expose lastModified in milliseconds. It detects
// ordinary external saves/replacements, not an adversary preserving metadata.
export const FILE_CHANGED_MESSAGE = '磁盘文件已被外部修改，请重新载入或另存为其他文件。';

export function browserFileVersion(file) {
  return file && Number.isFinite(file.lastModified) && Number.isFinite(file.size)
    ? `${file.size}:${file.lastModified}` : null;
}

// Read a stable native snapshot. Never associate old bytes with a newer version.
export async function readStableFile(readVersion, readBytes, attempts = 3) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const before = await readVersion();
    const bytes = await readBytes();
    const after = await readVersion();
    if (before !== null && before === after) return { bytes, fileVersion: after };
  }
  throw new Error('文件正在被其他程序修改，请稍后重新打开。');
}

export function isSameNativePath(left, right) {
  if (!left || !right) return false;
  const windows = /^[a-z]:[\\/]|^\\\\/i.test(left) || /^[a-z]:[\\/]|^\\\\/i.test(right);
  const normalize = (value) => windows ? value.replaceAll('/', '\\').replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '').toLowerCase() : value;
  return normalize(left) === normalize(right);
}

// Native save also guards the actual atomic replacement; this browser check
// happens immediately before opening the writable handle and again before commit.
export async function assertBrowserVersion(handle, expectedVersion) {
  if (expectedVersion == null) return;
  try {
    if (browserFileVersion(await handle.getFile()) === expectedVersion) return;
  } catch (error) {
    throw new Error(FILE_CHANGED_MESSAGE, { cause: error });
  }
  throw new Error(FILE_CHANGED_MESSAGE);
}

// Single in-flight check; the caller supplies a snapshot of document identity,
// revision and saved file version, and validates it again after every await.
export function createExternalFileMonitor({ context, readVersion, reload, conflict, clearConflict, canCheck = () => true }) {
  let busy = false;
  return {
    async check() {
      if (busy || !canCheck()) return;
      const snapshot = context();
      if (snapshot.fileVersion == null) return;
      busy = true;
      try {
        let observed;
        try { observed = await readVersion(snapshot); }
        catch { observed = null; }
        const current = context();
        if (!canCheck() || current.documentId !== snapshot.documentId || current.fileVersion !== snapshot.fileVersion) return;
        if (observed === current.fileVersion) { clearConflict(); return; }
        if (observed == null || current.isDirty) { conflict(observed == null ? 'unavailable' : 'changed'); return; }
        await reload(current, observed);
      } finally { busy = false; }
    }
  };
}

// Limit comparison to the first and last changed region. This is a preview,
// not a merge engine: only inspect the full file if the user opens it separately.
export function differencePreview(local, disk, limit = 5500) {
  local = String(local); disk = String(disk);
  let start = 0;
  while (start < Math.min(local.length, disk.length) && local[start] === disk[start]) start++;
  if (start === local.length && start === disk.length) return { equal: true };
  let end = 0;
  while (end < Math.min(local.length, disk.length) - start && local[local.length - 1 - end] === disk[disk.length - 1 - end]) end++;
  const lineStart = start > 0 ? local.lastIndexOf('\n', start - 1) + 1 : 0;
  const line = local.slice(0, lineStart).split('\n').length;
  function extract(text) {
    const part = text.slice(lineStart, text.length - end);
    return { text: part.length > limit ? `${part.slice(0, limit)}\n…（其余差异已省略）` : part, length: part.length };
  }
  return { equal: false, line, local: extract(local), disk: extract(disk) };
}

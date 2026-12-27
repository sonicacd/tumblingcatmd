import test from 'node:test';
import assert from 'node:assert/strict';
import { browserFileVersion, readStableFile, isSameNativePath, assertBrowserVersion, createExternalFileMonitor, FILE_CHANGED_MESSAGE, differencePreview } from '../src/external-file.js';

test('native stable reads retry when a replacement occurs during read', async () => {
  const versions = ['x', 'y', 'y', 'y'];
  let reads = 0;
  assert.deepEqual(await readStableFile(async () => versions.shift(), async () => ++reads), { bytes: 2, fileVersion: 'y' });
  await assert.rejects(readStableFile(async () => Math.random(), async () => 0, 2), /正在被其他程序修改/);
});
test('same Windows path is protected even if case, slash or verbatim prefix differs', () => {
  assert.ok(isSameNativePath('C:/Notes/read.md', 'c:\\notes\\READ.md'));
  assert.ok(isSameNativePath('\\\\?\\C:\\notes\\x.md', 'C:\\notes\\x.md'));
  assert.ok(isSameNativePath('\\\\?\\UNC\\server\\share\\x.md', '\\\\server\\share\\X.md'));
  assert.equal(isSameNativePath('/home/Notes', '/home/notes'), false);
  assert.equal(isSameNativePath('C:\\one.md', 'C:\\two.md'), false);
});
test('browser metadata uses size and mtime and refuses changed/missing files', async () => {
  const file = { size: 100, lastModified: 4 };
  const handle = { getFile: async () => file };
  assert.equal(browserFileVersion(file), '100:4');
  await assertBrowserVersion(handle, '100:4');
  await assert.rejects(assertBrowserVersion(handle, '100:3'), {message: FILE_CHANGED_MESSAGE});
  await assert.rejects(assertBrowserVersion({getFile: async () => { throw Error('missing'); }}, '100:4'), {message: FILE_CHANGED_MESSAGE});
});
test('monitor reloads only a clean document, preserves dirty content and handles missing files', async () => {
  const ctx = { documentId: 1, fileVersion: '1', isDirty: false };
  let version = '2'; const calls = [];
  const monitor = createExternalFileMonitor({ context: () => ({...ctx}), readVersion: async () => version,
    reload: async (snapshot, seen) => { calls.push(['reload', snapshot.documentId, seen]); ctx.fileVersion = seen; },
    conflict: reason => calls.push(['conflict', reason]), clearConflict: () => calls.push(['clear']) });
  await monitor.check(); assert.deepEqual(calls.pop(), ['reload',1,'2']);
  await monitor.check(); assert.deepEqual(calls.pop(), ['clear']);
  ctx.isDirty = true; version = '3'; await monitor.check(); assert.deepEqual(calls.pop(), ['conflict','changed']);
  version = null; await monitor.check(); assert.deepEqual(calls.pop(), ['conflict','unavailable']);
});
test('monitor discards stale results after changing documents or saving and deduplicates checks', async () => {
  const ctx = { documentId: 1, fileVersion: '1', isDirty: false }; let resolve, count = 0, calls = 0;
  const monitor = createExternalFileMonitor({ context: () => ({...ctx}), readVersion: () => { count++; return new Promise(r => { resolve = r; }); },
    reload: async () => { calls++; }, conflict: () => { calls++; }, clearConflict: () => { calls++; } });
  const first = monitor.check(); await monitor.check(); ctx.documentId = 2; resolve('2'); await first;
  assert.equal(count, 1); assert.equal(calls, 0);
  const second = monitor.check(); ctx.fileVersion = '2'; resolve('3'); await second; assert.equal(calls, 0);
});
test('difference preview preserves both versions and caps long display text', () => {
  const result = differencePreview('a\nold\nz','a\nnew\nz');
  assert.equal(result.line, 2); assert.equal(result.local.text, 'old'); assert.equal(result.disk.text, 'new');
  assert.deepEqual(differencePreview('same','same'), {equal: true});
  assert.ok(differencePreview('x'.repeat(8000),'y').local.text.includes('其余差异已省略'));
});

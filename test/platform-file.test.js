import assert from 'node:assert/strict';
import test from 'node:test';

import {
  canOverwriteOpenedFile,
  getFileDisplayName,
  isUriBackedFilePath,
  writeNativeDocument
} from '../src/platform-file.js';

test('recognizes Android and iOS document URIs without misclassifying desktop paths', () => {
  assert.equal(isUriBackedFilePath('content://provider/document/notes.md'), true);
  assert.equal(isUriBackedFilePath('file:///storage/emulated/0/notes.md'), true);
  assert.equal(isUriBackedFilePath('C:\\notes\\draft.md'), false);
  assert.equal(isUriBackedFilePath('/home/user/draft.md'), false);
});

test('opened document URIs require a save destination before they can be overwritten', () => {
  assert.equal(canOverwriteOpenedFile('content://provider/document/notes.md'), false);
  assert.equal(canOverwriteOpenedFile('content://provider/document/notes.textpack'), false);
  assert.equal(canOverwriteOpenedFile('file:///storage/notes.textpack'), false);
  assert.equal(canOverwriteOpenedFile('C:\\notes\\draft.md'), true);
  assert.equal(canOverwriteOpenedFile('C:\\notes\\draft.textpack'), true);
  assert.equal(canOverwriteOpenedFile(null), false);
});

test('extracts readable names from Android storage-provider URIs', () => {
  assert.equal(
    getFileDisplayName(
      'content://com.android.providers.downloads.documents/document/primary%3ADownload%2F%E7%AC%94%E8%AE%B0.md'
    ),
    '笔记.md'
  );
  assert.equal(getFileDisplayName('C:\\notes\\draft.md'), 'draft.md');
  assert.equal(getFileDisplayName(null), '未命名.md');
});

test('Windows canonical and UNC paths retain their actual document names', () => {
  assert.equal(getFileDisplayName('\\\\?\\C:\\notes\\发布说明.md'), '发布说明.md');
  assert.equal(getFileDisplayName('\\\\?\\UNC\\server\\share\\发布说明.md'), '发布说明.md');
  assert.equal(getFileDisplayName('\\\\server\\share\\发布说明.md'), '发布说明.md');
  assert.equal(getFileDisplayName('C:notes.md'), 'notes.md');
});

test('native filenames keep literal hash and percent characters', () => {
  assert.equal(getFileDisplayName('C:\\notes\\章节#2.md'), '章节#2.md');
  assert.equal(getFileDisplayName('C:\\notes\\literal%20name.md'), 'literal%20name.md');
  assert.equal(getFileDisplayName('/notes/a:b?c#d.md'), 'a:b?c#d.md');
});

test('URI query stripping preserves encoded filename punctuation', () => {
  assert.equal(getFileDisplayName('content://docs/document/primary%3ADownload%2F%E7%AC%94%E8%AE%B0%23%3F.md?token=1#view'), '笔记#?.md');
  assert.equal(getFileDisplayName('file:///C:/notes/Chapter%232.md?download=1'), 'Chapter#2.md');
  assert.equal(getFileDisplayName('content://docs/invalid%name.md?token=1'), 'invalid%name.md');
});

test('writes document URIs through the filesystem plugin', async () => {
  const calls = [];

  const route = await writeNativeDocument({
    filePath: 'content://provider/document/notes.md',
    content: '你好 Android',
    writeFile: async (path, bytes) => calls.push(['writeFile', path, bytes]),
    invoke: async (...args) => calls.push(['invoke', ...args])
  });

  assert.equal(route, 'document-uri');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'writeFile');
  assert.equal(calls[0][1], 'content://provider/document/notes.md');
  assert.equal(new TextDecoder().decode(calls[0][2]), '你好 Android');
});

test('keeps atomic replacement for ordinary desktop paths', async () => {
  const calls = [];

  const route = await writeNativeDocument({
    filePath: 'C:\\notes\\draft.md',
    content: 'desktop',
    writeFile: async (...args) => calls.push(['writeFile', ...args]),
    invoke: async (...args) => calls.push(['invoke', ...args])
  });

  assert.equal(route, 'atomic-path');
  assert.deepEqual(calls, [[
    'invoke',
    'write_text_file_atomic',
    { path: 'C:\\notes\\draft.md', content: 'desktop' }
  ]]);
});

test('writes TextPack bytes to document URIs without UTF-8 encoding or including unrelated buffer data', async () => {
  for (const filePath of [
    'content://provider/document/notes.textpack',
    'file:///storage/notes.textpack'
  ]) {
    const calls = [];
    const content = new Uint8Array([99, 0x50, 0x4b, 0, 0xff, 0x80, 99]).subarray(1, 6);

    const route = await writeNativeDocument({
      filePath,
      content,
      writeFile: async (...args) => calls.push(args),
      invoke: async () => assert.fail('document URIs must use the filesystem plugin')
    });

    assert.equal(route, 'document-uri');
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], filePath);
    assert.deepEqual([...calls[0][1]], [0x50, 0x4b, 0, 0xff, 0x80]);
  }
});

test('writes binary desktop documents through authorized atomic replacement', async () => {
  const calls = [];
  const content = new Uint8Array([99, 0x50, 0x4b, 0, 0xff, 0x80, 99]).subarray(1, 6);

  const route = await writeNativeDocument({
    filePath: 'C:\\notes\\draft.textpack',
    content,
    writeFile: async () => assert.fail('native paths must use atomic replacement'),
    invoke: async (...args) => calls.push(args)
  });

  assert.equal(route, 'atomic-path');
  assert.deepEqual(calls, [[
    'write_binary_file_atomic',
    { path: 'C:\\notes\\draft.textpack', content: [0x50, 0x4b, 0, 0xff, 0x80] }
  ]]);
});

test('passes an expected native version into the atomic save and returns metadata to the caller', async () => {
  let command, payload, version;
  const route = await writeNativeDocument({ filePath:'C:\\notes\\draft.md', content:'draft', expectedVersion:'old',
    writeFile: async () => assert.fail('native atomic write expected'),
    invoke: async (c,p) => { command=c; payload=p; return 'new'; }, onVersion: v => version=v });
  assert.equal(route, 'atomic-path'); assert.equal(command, 'write_text_file_atomic');
  assert.equal(payload.expectedVersion, 'old'); assert.equal(version,'new');
});

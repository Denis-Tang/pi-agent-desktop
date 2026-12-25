import assert from 'node:assert/strict';
import test from 'node:test';
import JSZip from 'jszip';
import { createJiti } from 'jiti';
const jiti = createJiti(import.meta.url);
const { captureArchiveDrop, prepareArchive } = await jiti.import('./chat-archive-drop.ts');
const { composeMessageWithAttachedFiles, splitMessageForComposer } = await jiti.import('./chat-attachments.ts');
const entry = file => ({ isFile: true, name: file.name, file: resolve => resolve(file) });
const folder = (name, ...batches) => ({ isDirectory: true, name, createReader: () => ({ readEntries: resolve => resolve(batches.shift() ?? []) }) });

test('a folder placeholder never becomes an @mention; nested files and later reader batches reach the ZIP', async () => {
  const dir = folder('聊天记录', [entry(new File(['聊天'], '记录.html'))], [folder('附件', [entry(new File([Uint8Array.of(0, 255)], '图片.png'))])]);
  const doc = new File(['a'], 'a.txt');
  const { archives, files } = captureArchiveDrop([new File([], dir.name), doc], [{kind:'file', webkitGetAsEntry: () => dir}, {kind:'file', getAsFile: () => doc}]);
  assert.deepEqual(files, [doc]);
  const attachment = await prepareArchive(archives[0], async blob => {
    const zip = await JSZip.loadAsync(await blob.arrayBuffer());
    assert.equal(await zip.file('记录.html').async('text'), '聊天');
    assert.deepEqual(await zip.file('附件/图片.png').async('uint8array'), Uint8Array.of(0, 255));
    return 'C:\\temp\\unique\\attachment.zip';
  });
  assert.equal(attachment.name, '聊天记录.zip');
  const sent = composeMessageWithAttachedFiles('总结', [attachment]);
  const restored = splitMessageForComposer(sent);
  assert.equal(restored.text, '总结');
  assert.equal(restored.files[0].name, attachment.name);
  assert.match(restored.files[0].text, /unique.*attachment\.zip/);
  assert.ok(!sent.includes('@聊天记录'));
});

test('existing ZIP is not re-packed, including a chat export without a suffix', async () => {
  const data = await new JSZip().file('notes.txt','record').generateAsync({type:'uint8array'});
  for (const name of ['聊天记录', '聊天记录.zip']) {
    const file = new File([data], name);
    const { archives, files } = captureArchiveDrop([file], []);
    assert.equal(files.length, 0);
    const result = await prepareArchive(archives[0], async blob => {
      assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), data);
      return '/tmp/attachment.zip';
    });
    assert.equal(result.name, '聊天记录.zip');
  }
});

test('picker and drop keep PDF and large text bytes, but inline small documents', async () => {
  const pdf = new File(['%PDF-1.4'], 'report.PDF', { type: 'application/pdf' });
  const large = new File([new Uint8Array(300000)], 'large.csv');
  const notes = new File(['notes'], 'notes.txt');
  const input = [pdf, large, notes];
  for (const items of [[], input.map(file => ({ kind: 'file', getAsFile: () => file }))]) {
    const { files, archives } = captureArchiveDrop(input, items);
    assert.deepEqual(files, [notes]);
    assert.deepEqual(archives, [pdf, large]);
    for (const file of archives) {
      const attachment = await prepareArchive(file, async (body, ext) => {
        assert.equal(body, file);
        assert.equal(ext, file === pdf ? 'pdf' : 'csv');
        return `/tmp/unique/attachment.${ext}`;
      });
      assert.equal(attachment.name, file.name);
      assert.ok(attachment.text.startsWith(`Local file attachment (${file.size} bytes).`));
    }
  }
});

test('a broken, empty, unsafe or oversized folder never uploads a partial archive', async () => {
  for (const dir of [folder('empty'), folder('bad', [entry(new File(['x'], '../x'))]), folder('over', [entry({ name: 'large', size: 26*1024*1024 })]), folder('broken', [{isFile:true, name:'bad', file: (_, reject) => reject(new Error('unreadable'))}])]) {
    let sent = false;
    await assert.rejects(prepareArchive(dir, async () => { sent = true; }));
    assert.equal(sent, false);
  }
});

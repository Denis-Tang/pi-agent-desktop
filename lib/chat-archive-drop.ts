import { CHAT_ATTACHMENT_MAX_FILE_BYTES, CHAT_ATTACHMENT_EXTRACT_MAX_BYTES, isChatDocxAttachment, isChatTextAttachment, type ChatTextAttachment } from './chat-attachments';
import { PROJECT_UPLOAD_MAX_FILE_BYTES } from './project-file-upload-client';

export type ArchiveSource = FileSystemDirectoryEntry | File;

function isRecordOrZip(file: File) {
  return /\.zip$/i.test(file.name) || /^(?:.*的)?聊天记录(?:\s*\(\d+\))?(?:\.(?:html?|txt))?$/u.test(file.name)
    || /^application\/(?:x-zip-compressed|zip)$/.test(file.type);
}

// Entry handles must be taken inside the drop event, before the data store is protected.
export function captureArchiveDrop(fallback: File[], items: ArrayLike<DataTransferItem> = []) {
  const files: File[] = [];
  const archives: ArchiveSource[] = [];
  const entries = Array.from(items).filter(item => item.kind === 'file');
  function collect(file: File) {
    if (isRecordOrZip(file)) archives.push(file);
    else if (file.type.startsWith('image/') || (isChatDocxAttachment(file) && file.size <= CHAT_ATTACHMENT_EXTRACT_MAX_BYTES)
      || (isChatTextAttachment(file) && file.size <= CHAT_ATTACHMENT_MAX_FILE_BYTES)) files.push(file);
    else archives.push(file); // Preserve original bytes for files that cannot be inlined.
  }
  if (!entries.length) fallback.forEach(collect);
  entries.forEach((item, index) => {
    const entry = item.webkitGetAsEntry?.();
    if (entry?.isDirectory) archives.push(entry as FileSystemDirectoryEntry);
    else {
      const file = item.getAsFile() ?? fallback[index];
      if (file) collect(file);
    }
  });
  return { files, archives };
}

function checkName(name: string) {
  if (!name || name === '.' || name === '..' || /[\\/:\x00-\x1f]/u.test(name)) throw new Error('Invalid archive entry');
}

async function packageSource(source: ArchiveSource): Promise<Blob> {
  if (!('isDirectory' in source)) {
    if (!source.size || source.size > PROJECT_UPLOAD_MAX_FILE_BYTES) throw new Error('Invalid size');
    const header = new Uint8Array(await source.slice(0, 4).arrayBuffer());
    if (header[0] === 80 && header[1] === 75 && ((header[2] === 3 && header[3] === 4) || (header[2] === 5 && header[3] === 6))) return source;
    if (/\.zip$/i.test(source.name)) throw new Error('Invalid ZIP');
  }
  const { default: JSZip } = await import('jszip');
  const zip = new JSZip();
  let bytes = 0;
  let count = 0;
  async function add(file: File, path: string) {
    bytes += file.size;
    if (bytes > PROJECT_UPLOAD_MAX_FILE_BYTES || zip.file(path)) throw new Error('Invalid archive contents');
    zip.file(path, await file.arrayBuffer(), { createFolders: false });
  }
  async function visit(dir: FileSystemDirectoryEntry, prefix: string, depth: number) {
    if (depth > 32) throw new Error('Folder too deep');
    const reader = dir.createReader();
    for (;;) {
      const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
      if (!batch.length) return;
      for (const entry of batch) {
        if (++count > 1000) throw new Error('Too many entries');
        checkName(entry.name);
        const path = prefix + entry.name;
        if (entry.isDirectory) await visit(entry as FileSystemDirectoryEntry, path + '/', depth + 1);
        else if (entry.isFile) await add(await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject)), path);
        else throw new Error('Unreadable entry');
      }
    }
  }
  if ('isDirectory' in source) await visit(source, '', 0);
  else await add(source, source.name);
  if (!Object.keys(zip.files).length) throw new Error('Empty folder');
  return zip.generateAsync({ type: 'blob', compression: 'STORE' });
}

async function stageArchive(blob: Blob, extension?: string): Promise<string> {
  const headers: Record<string, string> = extension ? { 'Content-Type': 'application/octet-stream', 'x-pi-file-extension': extension } : { 'Content-Type': 'application/zip' };
  const response = await fetch('/api/chat-attachments/archive', { method: 'POST', headers, body: blob });
  if (!response.ok) throw new Error('Could not save attachment');
  const { path } = await response.json();
  if (typeof path !== 'string' || !path) throw new Error('Missing attachment path');
  return path;
}

export async function prepareArchive(source: ArchiveSource, stage = stageArchive): Promise<ChatTextAttachment> {
  checkName(source.name);
  const archive = 'isDirectory' in source || isRecordOrZip(source);
  const blob = archive ? await packageSource(source) : source;
  if (!blob.size || blob.size > PROJECT_UPLOAD_MAX_FILE_BYTES) throw new Error('Invalid attachment size');
  const extension = /\.([a-z0-9]{1,12})$/i.exec(source.name)?.[1].toLowerCase() ?? 'bin';
  const path = await stage(blob, archive ? undefined : extension);
  const base = 'isDirectory' in source ? source.name : source.name.replace(/\.(?:html?|txt)$/i, '');
  const name = !archive || /\.zip$/i.test(base) ? source.name : `${base}.zip`;
  const text = `Local ${archive ? 'ZIP' : 'file'} attachment (${blob.size} bytes). Use local tools to inspect this attachment at: ${path}`;
  return { id: crypto.randomUUID(), name, text, size: new TextEncoder().encode(text).length };
}

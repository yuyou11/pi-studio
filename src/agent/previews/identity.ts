// Worker-side TOCTOU guard: reopen a file through an already-validated identity and confirm
// dev/ino/size, realpath and regular-file status before parsing it.
import fs from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import type { PreviewFileIdentity } from '@shared/preview';
import { PreviewOperationError } from './errors';

export const PREVIEW_OPEN_FLAGS =
  fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0) | (fs.constants.O_NOFOLLOW || 0);

function corrupt(message: string): PreviewOperationError {
  return new PreviewOperationError('corrupt', message);
}

export async function openVerifiedIdentity(identity: PreviewFileIdentity): Promise<FileHandle> {
  if (!identity || typeof identity.realPath !== 'string' || !identity.realPath) throw corrupt('Invalid file identity');
  let handle: FileHandle;
  try {
    handle = await fs.open(identity.realPath, PREVIEW_OPEN_FLAGS);
  } catch {
    throw corrupt('File can no longer be opened');
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw corrupt('Not a file');
    if (stat.dev !== identity.dev || stat.ino !== identity.ino || stat.size !== identity.size)
      throw corrupt('File changed since it was validated');
    let currentReal: string;
    try {
      currentReal = await fs.realpath(identity.realPath);
    } catch {
      throw corrupt('Cannot resolve file');
    }
    if (currentReal !== identity.realPath) throw corrupt('File path changed since it was validated');
    return handle;
  } catch (err) {
    await handle.close().catch(() => undefined);
    throw err;
  }
}

export async function verifyFileIdentity(identity: PreviewFileIdentity): Promise<void> {
  const handle = await openVerifiedIdentity(identity);
  await handle.close().catch(() => undefined);
}

export async function readVerifiedBuffer(identity: PreviewFileIdentity, maxBytes: number): Promise<Buffer> {
  if (identity.size > maxBytes) throw new PreviewOperationError('tooLarge', 'File is too large');
  const handle = await openVerifiedIdentity(identity);
  try {
    let buffer: Buffer;
    try {
      buffer = await handle.readFile();
    } catch {
      throw corrupt('Cannot read file');
    }
    if (buffer.length > maxBytes) throw new PreviewOperationError('tooLarge', 'File is too large');
    if (buffer.length !== identity.size) throw corrupt('File changed while reading');
    return buffer;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

// Central-directory-only ZIP preflight for OOXML previews. Never decompresses anything:
// a hostile archive cannot make the worker allocate its declared expansion.
import zlib from 'node:zlib';
import { PREVIEW_ZIP_MAX_COMPRESSION_RATIO, PREVIEW_ZIP_MAX_ENTRIES } from '@shared/preview';

const EOCD_SIGNATURE = 0x06054b50;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const ZIP64_EOCD_SIGNATURE = 0x06064b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const EOCD_SIZE = 22;
const ZIP64_LOCATOR_SIZE = 20;
const CENTRAL_HEADER_SIZE = 46;
const LOCAL_HEADER_SIZE = 30;
const EOCD_SEARCH = EOCD_SIZE + 0xffff;
/** The OLE Compound File magic marks an encrypted OOXML package. */
const CFB_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const ZIP_METHOD_STORED = 0;
const ZIP_METHOD_DEFLATE = 8;
/** Small repetitive XML entries are harmless even at a high ratio; only large expansions matter. */
const RATIO_MIN_UNCOMPRESSED_BYTES = 1024 * 1024;

export type ZipBudgetErrorCode = 'encrypted' | 'corrupt' | 'entries' | 'uncompressed' | 'ratio';

export class ZipBudgetError extends Error {
  constructor(
    readonly code: ZipBudgetErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ZipBudgetError';
  }
}

export interface ZipEntryInfo {
  name: string;
  method: number;
  compressedSize: number;
  size: number;
  offset: number;
}

export interface ZipBudgetLimits {
  maxEntries?: number;
  maxUncompressedBytes: number;
  maxCompressionRatio?: number;
}

export interface ZipBudgetResult {
  entries: Map<string, ZipEntryInfo>;
  entryCount: number;
  uncompressedBytes: number;
}

function need(buffer: Buffer, at: number, length: number) {
  if (at < 0 || length < 0 || at + length > buffer.length) throw new ZipBudgetError('corrupt', 'Truncated ZIP');
}

function readUInt64(buffer: Buffer, at: number): number {
  need(buffer, at, 8);
  const value = buffer.readBigUInt64LE(at);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new ZipBudgetError('corrupt', 'ZIP field too large');
  return Number(value);
}

function decodeName(buffer: Buffer, at: number, length: number, utf8: boolean): string {
  need(buffer, at, length);
  const bytes = buffer.subarray(at, at + length);
  const name = bytes.toString('utf8');
  if (utf8 || Buffer.from(name, 'utf8').equals(bytes)) return name;
  return bytes.toString('latin1');
}

function zip64Extra(extra: Buffer, entry: ZipEntryInfo): ZipEntryInfo {
  let at = 0;
  while (at + 4 <= extra.length) {
    const id = extra.readUInt16LE(at);
    const length = extra.readUInt16LE(at + 2);
    if (at + 4 + length > extra.length) break;
    if (id === 0x0001) {
      const body = extra.subarray(at + 4, at + 4 + length);
      let field = 0;
      if (entry.size === 0xffffffff && field + 8 <= body.length) {
        entry.size = readUInt64(body, field);
        field += 8;
      }
      if (entry.compressedSize === 0xffffffff && field + 8 <= body.length) {
        entry.compressedSize = readUInt64(body, field);
        field += 8;
      }
      if (entry.offset === 0xffffffff && field + 8 <= body.length) entry.offset = readUInt64(body, field);
      return entry;
    }
    at += 4 + length;
  }
  return entry;
}

function findDirectory(buffer: Buffer): { offset: number; size: number; count: number } {
  if (buffer.length >= CFB_MAGIC.length && buffer.subarray(0, CFB_MAGIC.length).equals(CFB_MAGIC))
    throw new ZipBudgetError('encrypted', 'Password-protected OOXML package');
  const tailSize = Math.min(buffer.length, EOCD_SEARCH);
  const start = buffer.length - tailSize;
  let eocd = -1;
  for (let at = buffer.length - EOCD_SIZE; at >= start; at--) {
    if (buffer.readUInt32LE(at) === EOCD_SIGNATURE) {
      eocd = at;
      break;
    }
  }
  if (eocd < 0) throw new ZipBudgetError('corrupt', 'Not a ZIP archive');
  let count = buffer.readUInt16LE(eocd + 10);
  let size = buffer.readUInt32LE(eocd + 12);
  let offset = buffer.readUInt32LE(eocd + 16);
  if (count === 0xffff || size === 0xffffffff || offset === 0xffffffff) {
    const locator = eocd - ZIP64_LOCATOR_SIZE;
    if (locator < 0 || buffer.readUInt32LE(locator) !== ZIP64_LOCATOR_SIGNATURE)
      throw new ZipBudgetError('corrupt', 'Broken ZIP64 locator');
    const zip64Offset = readUInt64(buffer, locator + 8);
    need(buffer, zip64Offset, 56);
    if (buffer.readUInt32LE(zip64Offset) !== ZIP64_EOCD_SIGNATURE)
      throw new ZipBudgetError('corrupt', 'Broken ZIP64 record');
    count = readUInt64(buffer, zip64Offset + 32);
    size = readUInt64(buffer, zip64Offset + 40);
    offset = readUInt64(buffer, zip64Offset + 48);
  }
  return { offset, size, count };
}

/** Read and validate the central directory without extracting any entry. */
export function checkZipBudget(buffer: Buffer, limits: ZipBudgetLimits): ZipBudgetResult {
  const maxEntries = limits.maxEntries ?? PREVIEW_ZIP_MAX_ENTRIES;
  const maxRatio = limits.maxCompressionRatio ?? PREVIEW_ZIP_MAX_COMPRESSION_RATIO;
  const directory = findDirectory(buffer);
  if (directory.count > maxEntries) throw new ZipBudgetError('entries', `ZIP has more than ${maxEntries} entries`);
  if (directory.size > buffer.length) throw new ZipBudgetError('corrupt', 'ZIP directory is out of bounds');
  need(buffer, directory.offset, directory.size);
  const directoryBuffer = buffer.subarray(directory.offset, directory.offset + directory.size);
  const entries = new Map<string, ZipEntryInfo>();
  let at = 0;
  let uncompressedBytes = 0;
  for (let i = 0; i < directory.count; i++) {
    need(directoryBuffer, at, CENTRAL_HEADER_SIZE);
    if (directoryBuffer.readUInt32LE(at) !== CENTRAL_SIGNATURE)
      throw new ZipBudgetError('corrupt', 'Broken ZIP central directory');
    const flags = directoryBuffer.readUInt16LE(at + 8);
    if (flags & 0x0001) throw new ZipBudgetError('encrypted', 'Encrypted ZIP entry');
    const method = directoryBuffer.readUInt16LE(at + 10);
    if (method !== ZIP_METHOD_STORED && method !== ZIP_METHOD_DEFLATE)
      throw new ZipBudgetError('corrupt', `Unsupported ZIP compression method ${method}`);
    const nameLength = directoryBuffer.readUInt16LE(at + 28);
    const extraLength = directoryBuffer.readUInt16LE(at + 30);
    const commentLength = directoryBuffer.readUInt16LE(at + 32);
    need(directoryBuffer, at + CENTRAL_HEADER_SIZE, nameLength + extraLength + commentLength);
    const name = decodeName(directoryBuffer, at + CENTRAL_HEADER_SIZE, nameLength, (flags & 0x800) !== 0);
    const entry: ZipEntryInfo = {
      name,
      method,
      compressedSize: directoryBuffer.readUInt32LE(at + 20),
      size: directoryBuffer.readUInt32LE(at + 24),
      offset: directoryBuffer.readUInt32LE(at + 42),
    };
    const extraAt = at + CENTRAL_HEADER_SIZE + nameLength;
    if (entry.size === 0xffffffff || entry.compressedSize === 0xffffffff || entry.offset === 0xffffffff)
      zip64Extra(directoryBuffer.subarray(extraAt, extraAt + extraLength), entry);
    if (entry.offset >= buffer.length) throw new ZipBudgetError('corrupt', 'ZIP entry offset out of bounds');
    if (entry.size > limits.maxUncompressedBytes)
      throw new ZipBudgetError('uncompressed', 'ZIP uncompressed size exceeds the preview budget');
    uncompressedBytes += entry.size;
    if (!Number.isSafeInteger(uncompressedBytes) || uncompressedBytes > limits.maxUncompressedBytes)
      throw new ZipBudgetError('uncompressed', 'ZIP uncompressed size exceeds the preview budget');
    if (entry.method === ZIP_METHOD_DEFLATE && entry.size >= RATIO_MIN_UNCOMPRESSED_BYTES) {
      if (entry.compressedSize === 0 || entry.size / entry.compressedSize > maxRatio)
        throw new ZipBudgetError('ratio', `Zip entry ${name} has an extreme compression ratio`);
    }
    if (!name.endsWith('/')) entries.set(name, entry);
    at += CENTRAL_HEADER_SIZE + nameLength + extraLength + commentLength;
  }
  return { entries, entryCount: directory.count, uncompressedBytes };
}

/** Decompress one already-preflighted entry, bounded by `maxBytes`. */
export function readZipEntry(buffer: Buffer, budget: ZipBudgetResult, name: string, maxBytes: number): Buffer | null {
  const entry = budget.entries.get(name);
  if (!entry) return null;
  if (entry.size > maxBytes) throw new ZipBudgetError('uncompressed', `${name} exceeds the read budget`);
  need(buffer, entry.offset, LOCAL_HEADER_SIZE);
  if (buffer.readUInt32LE(entry.offset) !== LOCAL_SIGNATURE)
    throw new ZipBudgetError('corrupt', `Broken local header for ${name}`);
  const nameLength = buffer.readUInt16LE(entry.offset + 26);
  const extraLength = buffer.readUInt16LE(entry.offset + 28);
  const dataAt = entry.offset + LOCAL_HEADER_SIZE + nameLength + extraLength;
  need(buffer, dataAt, entry.compressedSize);
  const raw = buffer.subarray(dataAt, dataAt + entry.compressedSize);
  if (entry.method === ZIP_METHOD_STORED) {
    if (raw.length < entry.size) throw new ZipBudgetError('corrupt', `Truncated entry ${name}`);
    return raw.subarray(0, entry.size);
  }
  let inflated: Buffer;
  try {
    inflated = zlib.inflateRawSync(raw, { maxOutputLength: Math.max(1, entry.size) });
  } catch {
    throw new ZipBudgetError('corrupt', `Cannot inflate ${name}`);
  }
  if (inflated.length !== entry.size) throw new ZipBudgetError('corrupt', `Entry ${name} size mismatch`);
  return inflated;
}

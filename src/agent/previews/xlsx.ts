// XLSX/XLSM preview: read only the first 20 sheets with read-excel-file, normalize cached
// values/cell dates, enforce workbook-wide row/column/cell caps, and keep parsed rows in the
// worker behind a docId so the host only ever receives metadata and bounded row chunks.
import {
  PREVIEW_DOC_MAX_HANDLES,
  PREVIEW_DOC_TTL_MS,
  PREVIEW_XLSX_CHUNK_MAX_BYTES,
  PREVIEW_XLSX_MAX_CELL_CHARS,
  PREVIEW_XLSX_MAX_CELLS,
  PREVIEW_XLSX_MAX_COLS,
  PREVIEW_XLSX_MAX_ROWS,
  PREVIEW_XLSX_MAX_SHEETS,
  PREVIEW_XLSX_MAX_SHEET_NAME_CHARS,
  PREVIEW_XLSX_MAX_UNCOMPRESSED_BYTES,
  PREVIEW_ZIP_MAX_ENTRIES,
  isEmptyXlsxCell,
  type PreviewProblem,
  type XlsxCell,
  type XlsxChunk,
  type XlsxSheetMeta,
} from '@shared/preview';
import { PreviewOperationError } from './errors';
import { ZipBudgetError, checkZipBudget, readZipEntry } from './zip-budget';

export type XlsxParseResult =
  | {
      ok: true;
      sheets: XlsxSheetMeta[];
      rowsBySheet: XlsxCell[][][];
      sheetsTruncated: boolean;
      truncated: boolean;
      cellsTruncated: boolean;
    }
  | { ok: false; problem: PreviewProblem };

export type XlsxOpenResult =
  | {
      ok: true;
      sheets: XlsxSheetMeta[];
      sheetsTruncated: boolean;
      chunk: XlsxChunk;
      truncated: boolean;
      cellsTruncated: boolean;
    }
  | { ok: false; problem: PreviewProblem };

export type XlsxSheetResult = { ok: true; chunk: XlsxChunk } | { ok: false; problem: PreviewProblem };

const CFB_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

function mapZipError(err: unknown): PreviewProblem {
  if (!(err instanceof ZipBudgetError)) return { kind: 'corrupt' };
  if (err.code === 'encrypted') return { kind: 'encrypted' };
  if (err.code === 'uncompressed' || err.code === 'ratio')
    return {
      kind: 'outputTooLarge',
      limit: { limit: PREVIEW_XLSX_MAX_UNCOMPRESSED_BYTES, unit: 'bytes' },
    };
  return { kind: 'corrupt' };
}

function toCell(value: unknown): XlsxCell {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'string') return { t: 's', v: value.slice(0, PREVIEW_XLSX_MAX_CELL_CHARS) };
  if (typeof value === 'number') return Number.isFinite(value) ? { t: 'n', v: value } : null;
  if (typeof value === 'boolean') return { t: 'b', v: value };
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : { t: 'd', v: value.toISOString() };
  return { t: 's', v: String(value).slice(0, PREVIEW_XLSX_MAX_CELL_CHARS) };
}

function workbookSheetCount(buffer: Buffer, budget: ReturnType<typeof checkZipBudget>): number {
  const workbook = readZipEntry(buffer, budget, 'xl/workbook.xml', 4 * 1024 * 1024);
  if (!workbook) return 0;
  const xml = workbook.toString('utf8');
  const matches = xml.match(/<(?:[A-Za-z_][\w.-]*:)?sheet\b[^>]*>/g);
  return matches?.length ?? 0;
}

function clampChunkBytes(maxChunkBytes: number | undefined): number {
  if (maxChunkBytes === undefined || !Number.isFinite(maxChunkBytes)) return PREVIEW_XLSX_CHUNK_MAX_BYTES;
  return Math.max(0, Math.min(Math.floor(maxChunkBytes), PREVIEW_XLSX_CHUNK_MAX_BYTES));
}

/**
 * Slice rows from `startRow` into one JSON chunk under `maxChunkBytes`. Returns `overflow` when
 * even the first row cannot fit the budget (the caller turns that into an output-too-large problem).
 */
export function buildXlsxChunk(
  rowsBySheet: XlsxCell[][][],
  sheet: number,
  startRow: number,
  maxChunkBytes = PREVIEW_XLSX_CHUNK_MAX_BYTES,
): { chunk: XlsxChunk; overflow: boolean } {
  const rows = rowsBySheet[sheet] ?? [];
  const total = rows.length;
  if (startRow >= total) {
    return { chunk: { sheet, startRow, nextRow: startRow, rows: [], done: true }, overflow: false };
  }
  const limit = clampChunkBytes(maxChunkBytes);
  const emptyChunk: XlsxChunk = { sheet, startRow, nextRow: startRow, rows: [], done: false };
  // Worst-case metadata (longest nextRow and done spelling) so accumulated row bytes stay exact.
  const base = Buffer.byteLength(
    JSON.stringify({ sheet, startRow, nextRow: Number.MAX_SAFE_INTEGER, rows: [], done: true }),
    'utf8',
  );
  const rowBudget = limit - base;
  if (rowBudget < 0) return { chunk: emptyChunk, overflow: true };
  const out: XlsxCell[][] = [];
  let bytes = 0;
  for (let i = startRow; i < total; i++) {
    const row = rows[i] ?? [];
    const rowBytes = Buffer.byteLength(JSON.stringify(row), 'utf8') + 1;
    if (bytes + rowBytes > rowBudget) {
      if (out.length === 0) return { chunk: emptyChunk, overflow: true };
      break;
    }
    out.push(row);
    bytes += rowBytes;
  }
  const nextRow = startRow + out.length;
  const chunk: XlsxChunk = { sheet, startRow, nextRow, rows: out, done: nextRow >= total };
  if (Buffer.byteLength(JSON.stringify(chunk), 'utf8') > limit) return { chunk: emptyChunk, overflow: true };
  return { chunk, overflow: false };
}

function outputTooLarge(limit: number): PreviewProblem {
  return { kind: 'outputTooLarge', limit: { limit, unit: 'bytes' } };
}

interface StoredWorkbook {
  parsed: Extract<XlsxParseResult, { ok: true }>;
  lastUsed: number;
}

/** Worker-side LRU/TTL of parsed workbooks, keyed by the host's docId. */
export class XlsxWorkbooks {
  private readonly docs = new Map<string, StoredWorkbook>();
  private readonly now: () => number;
  private readonly maxHandles: number;
  private readonly ttlMs: number;

  constructor(options: { now?: () => number; maxHandles?: number; ttlMs?: number } = {}) {
    this.now = options.now ?? (() => Date.now());
    this.maxHandles = options.maxHandles ?? PREVIEW_DOC_MAX_HANDLES;
    this.ttlMs = options.ttlMs ?? PREVIEW_DOC_TTL_MS;
  }

  private prune() {
    const now = this.now();
    for (const [key, doc] of this.docs) {
      if (now - doc.lastUsed > this.ttlMs) this.docs.delete(key);
    }
    while (this.docs.size > this.maxHandles) {
      const oldest = this.docs.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.docs.delete(oldest);
    }
  }

  open(docKey: string, parsed: Extract<XlsxParseResult, { ok: true }>) {
    this.prune();
    while (this.docs.size >= this.maxHandles) {
      const oldest = this.docs.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.docs.delete(oldest);
    }
    this.docs.set(docKey, { parsed, lastUsed: this.now() });
  }

  chunk(docKey: string, sheet: number, startRow: number, maxChunkBytes?: number): XlsxSheetResult {
    this.prune();
    const doc = this.docs.get(docKey);
    if (!doc) throw new PreviewOperationError('expired', 'Preview document expired');
    if (!Number.isInteger(sheet) || sheet < 0 || sheet >= doc.parsed.sheets.length)
      throw new PreviewOperationError('invalid-sheet', 'Sheet out of range');
    if (!Number.isInteger(startRow) || startRow < 0) throw new PreviewOperationError('invalid-row', 'Row out of range');
    doc.lastUsed = this.now();
    this.docs.delete(docKey);
    this.docs.set(docKey, doc);
    const limit = clampChunkBytes(maxChunkBytes);
    const { chunk, overflow } = buildXlsxChunk(doc.parsed.rowsBySheet, sheet, startRow, limit);
    if (overflow) return { ok: false, problem: outputTooLarge(limit) };
    return { ok: true, chunk };
  }

  close(docKey: string) {
    this.docs.delete(docKey);
  }

  dispose() {
    this.docs.clear();
  }
}

export async function parseXlsx(buffer: Buffer): Promise<XlsxParseResult> {
  if (buffer.length >= CFB_MAGIC.length && buffer.subarray(0, CFB_MAGIC.length).equals(CFB_MAGIC))
    return { ok: false, problem: { kind: 'encrypted' } };
  let budget: ReturnType<typeof checkZipBudget>;
  try {
    budget = checkZipBudget(buffer, {
      maxEntries: PREVIEW_ZIP_MAX_ENTRIES,
      maxUncompressedBytes: PREVIEW_XLSX_MAX_UNCOMPRESSED_BYTES,
    });
  } catch (err) {
    return { ok: false, problem: mapZipError(err) };
  }

  let totalSheets: number;
  try {
    totalSheets = workbookSheetCount(buffer, budget);
  } catch {
    return { ok: false, problem: { kind: 'corrupt' } };
  }
  if (totalSheets <= 0) return { ok: false, problem: { kind: 'corrupt' } };
  const sheetCount = Math.min(totalSheets, PREVIEW_XLSX_MAX_SHEETS);
  const sheetsTruncated = totalSheets > PREVIEW_XLSX_MAX_SHEETS;
  const indexes = Array.from({ length: sheetCount }, (_, i) => i + 1);

  let read: Array<{ sheet: string; data: unknown[][] }>;
  try {
    const mod = await import('read-excel-file/node');
    const readXlsxFile = mod.default;
    read = (await readXlsxFile(buffer, { sheets: indexes } as never)) as unknown as Array<{
      sheet: string;
      data: unknown[][];
    }>;
  } catch {
    return { ok: false, problem: { kind: 'corrupt' } };
  }

  const sheets: XlsxSheetMeta[] = [];
  const rowsBySheet: XlsxCell[][][] = [];
  let cellsTruncated = false;
  let cellsUsed = 0;
  for (let i = 0; i < sheetCount && i < read.length; i++) {
    const parsed = read[i];
    const rawRows = Array.isArray(parsed?.data) ? parsed.data : [];
    let originalCols = 0;
    for (const row of rawRows) if (Array.isArray(row) && row.length > originalCols) originalCols = row.length;
    const rowsTruncated = rawRows.length > PREVIEW_XLSX_MAX_ROWS;
    const colsTruncated = originalCols > PREVIEW_XLSX_MAX_COLS;
    const rowLimit = Math.min(rawRows.length, PREVIEW_XLSX_MAX_ROWS);
    const colLimit = Math.min(originalCols, PREVIEW_XLSX_MAX_COLS);
    const sheetRows: XlsxCell[][] = [];
    for (let r = 0; r < rowLimit; r++) {
      const source = Array.isArray(rawRows[r]) ? rawRows[r] : [];
      const out: XlsxCell[] = Array.from({ length: colLimit }, () => null);
      for (let c = 0; c < colLimit; c++) {
        const cell = toCell(source[c]);
        if (isEmptyXlsxCell(cell)) {
          out[c] = null;
          continue;
        }
        if (cellsUsed >= PREVIEW_XLSX_MAX_CELLS) {
          cellsTruncated = true;
          out[c] = null;
          continue;
        }
        cellsUsed++;
        out[c] = cell;
      }
      sheetRows.push(out);
    }
    const name = [...String(parsed?.sheet ?? `Sheet${i + 1}`)].slice(0, PREVIEW_XLSX_MAX_SHEET_NAME_CHARS).join('');
    sheets.push({
      name,
      rows: rowLimit,
      cols: colLimit,
      rowsTruncated,
      colsTruncated,
      sheetsTruncated,
    });
    rowsBySheet.push(sheetRows);
  }
  const truncated =
    sheetsTruncated || cellsTruncated || sheets.some((sheet) => sheet.rowsTruncated || sheet.colsTruncated);
  return { ok: true, sheets, rowsBySheet, sheetsTruncated, truncated, cellsTruncated };
}

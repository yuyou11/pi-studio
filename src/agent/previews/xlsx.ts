// XLSX/XLSM preview: read only the first 20 sheets with read-excel-file, normalize cached
// values/cell dates, and enforce workbook-wide row/column/cell caps.
import {
  PREVIEW_XLSX_MAX_CELL_CHARS,
  PREVIEW_XLSX_MAX_CELLS,
  PREVIEW_XLSX_MAX_COLS,
  PREVIEW_XLSX_MAX_ROWS,
  PREVIEW_XLSX_MAX_SHEETS,
  PREVIEW_XLSX_MAX_UNCOMPRESSED_BYTES,
  PREVIEW_ZIP_MAX_ENTRIES,
  isEmptyXlsxCell,
  type PreviewProblem,
  type XlsxCell,
  type XlsxSheetMeta,
} from '@shared/preview';
import { ZipBudgetError, checkZipBudget, readZipEntry } from './zip-budget';

export type XlsxParseResult =
  | {
      ok: true;
      sheets: XlsxSheetMeta[];
      rowsBySheet: XlsxCell[][][];
      truncated: boolean;
      cellsTruncated: boolean;
    }
  | { ok: false; problem: PreviewProblem };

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
    sheets.push({
      name: String(parsed?.sheet ?? `Sheet${i + 1}`),
      rows: rowLimit,
      cols: colLimit,
      rowsTruncated,
      colsTruncated,
    });
    rowsBySheet.push(sheetRows);
  }
  const sheetsTruncated = totalSheets > PREVIEW_XLSX_MAX_SHEETS;
  const truncated =
    sheetsTruncated || cellsTruncated || sheets.some((sheet) => sheet.rowsTruncated || sheet.colsTruncated);
  return { ok: true, sheets, rowsBySheet, truncated, cellsTruncated };
}

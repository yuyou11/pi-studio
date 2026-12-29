import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  PREVIEW_DOCX_MAX_HTML_BYTES,
  PREVIEW_DOCX_MAX_UNCOMPRESSED_BYTES,
  PREVIEW_PDF_MAX_PAGES,
  PREVIEW_PDF_PAGE_MAX_EDGE,
  PREVIEW_RESPONSE_MAX_BYTES,
  PREVIEW_XLSX_MAX_COLS,
  PREVIEW_XLSX_MAX_ROWS,
  PREVIEW_XLSX_MAX_SHEETS,
  stripPreviewProblem,
} from '../src/shared/preview';
import { checkZipBudget, ZipBudgetError } from '../src/agent/previews/zip-budget';
import { parseDocx, truncateDocxHtml } from '../src/agent/previews/docx';
import { parseXlsx } from '../src/agent/previews/xlsx';
import { PreviewService } from '../src/agent/previews/service';
import { makePdf } from './helpers/pdf';
import { makeDocx, makeTestZip, makeXlsx, makeZipBomb } from './helpers/zip';

let temp: string;
beforeAll(() => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-preview-formats-'));
});
afterAll(() => {
  fs.rmSync(temp, { recursive: true, force: true });
});

describe('ZIP preflight', () => {
  it('accepts a small ordinary archive and reads no entries during preflight', () => {
    const zip = makeTestZip([{ name: 'a.txt', data: 'hello', deflate: true }]);
    const budget = checkZipBudget(zip, { maxUncompressedBytes: 1024 * 1024 });
    expect(budget.entryCount).toBe(1);
    expect(budget.entries.get('a.txt')?.size).toBe(5);
  });

  it('rejects a fake central directory declaring an enormous uncompressed entry', () => {
    const bomb = makeZipBomb(PREVIEW_DOCX_MAX_UNCOMPRESSED_BYTES + 1);
    expect(() => checkZipBudget(bomb, { maxUncompressedBytes: PREVIEW_DOCX_MAX_UNCOMPRESSED_BYTES })).toThrow(
      ZipBudgetError,
    );
    let code = '';
    try {
      checkZipBudget(bomb, { maxUncompressedBytes: PREVIEW_DOCX_MAX_UNCOMPRESSED_BYTES });
    } catch (err) {
      code = (err as ZipBudgetError).code;
    }
    expect(code).toBe('uncompressed');
  });

  it('rejects too many entries, extreme compression ratios, encryption and non-zips', () => {
    const many = makeTestZip(Array.from({ length: 4 }, (_, i) => ({ name: `${i}.txt`, data: 'x' })));
    expect(() => checkZipBudget(many, { maxEntries: 2, maxUncompressedBytes: 1e9 })).toThrow(/more than 2 entries/);

    // A deflated entry large enough for the ratio check whose central directory claims 50 MiB.
    const ratioBomb = makeTestZip([{ name: 'big.xml', data: Buffer.alloc(2 * 1024 * 1024, 97), deflate: true }]);
    const central = ratioBomb.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    ratioBomb.writeUInt32LE(50 * 1024 * 1024, central + 24);
    ratioBomb.writeUInt32LE(1024, central + 20);
    expect(() => checkZipBudget(ratioBomb, { maxUncompressedBytes: 128 * 1024 * 1024 })).toThrow(
      /extreme compression ratio/,
    );

    const cfb = Buffer.alloc(128);
    Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(cfb);
    expect(() => checkZipBudget(cfb, { maxUncompressedBytes: 1 })).toThrow(/Password-protected/);
    expect(() => checkZipBudget(Buffer.from('not a zip'), { maxUncompressedBytes: 1 })).toThrow(ZipBudgetError);
  });
});

describe('DOCX preview', () => {
  it('converts a document to HTML', async () => {
    const result = await parseDocx(makeDocx(['Hello world', 'Second paragraph']));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.html).toContain('Hello world');
    expect(result.html).toContain('Second paragraph');
    expect(result.truncated).toBe(false);
    expect(result.imagesSkipped).toBe(false);
  });

  it('truncates only at a top-level closing block and refuses an oversized first block', () => {
    const html = '<p>one</p><table><tr><td>two</td></tr></table><p>three</p>';
    const limit = Buffer.byteLength('<p>one</p><table><tr><td>two</td></tr></table>', 'utf8');
    expect(truncateDocxHtml(html, limit)).toBe('<p>one</p><table><tr><td>two</td></tr></table>');
    expect(truncateDocxHtml(html, 9)).toBeNull();
    expect(truncateDocxHtml('<p>whole</p>', 100)).toBe('<p>whole</p>');
  });

  it('maps encrypted, bomb and corrupt archives to problems without HTML', async () => {
    const cfb = Buffer.alloc(64);
    Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(cfb);
    expect(await parseDocx(cfb)).toMatchObject({ ok: false, problem: { kind: 'encrypted' } });
    expect(await parseDocx(makeZipBomb(PREVIEW_DOCX_MAX_UNCOMPRESSED_BYTES + 1))).toMatchObject({
      ok: false,
      problem: { kind: 'outputTooLarge', limit: { limit: PREVIEW_DOCX_MAX_UNCOMPRESSED_BYTES, unit: 'bytes' } },
    });
    const corrupt = await parseDocx(Buffer.from('definitely not a zip'));
    expect(corrupt).toMatchObject({ ok: false, problem: { kind: 'corrupt' } });
    expect('html' in corrupt).toBe(false);
    expect(PREVIEW_DOCX_MAX_HTML_BYTES).toBe(8 * 1024 * 1024);
  });

  it('blocks huge HTML with outputTooLarge instead of returning a partial first block', async () => {
    const hugeParagraph = 'x'.repeat(512 * 1024);
    const docx = makeDocx(
      Array.from({ length: Math.ceil(PREVIEW_DOCX_MAX_HTML_BYTES / hugeParagraph.length) + 2 }, () => hugeParagraph),
    );
    const result = await parseDocx(docx);
    expect(result.ok || result.problem.kind === 'outputTooLarge').toBe(true);
    if (!result.ok) return;
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.html, 'utf8')).toBeLessThanOrEqual(PREVIEW_DOCX_MAX_HTML_BYTES);
  });
});

describe('XLSX preview', () => {
  it('reads cached cell values, dates and multiple sheets', async () => {
    const workbook = makeXlsx([
      {
        name: 'Data',
        rows: [
          ['Name', 'Count', 'Active', 'When'],
          ['Alpha', 42, true, new Date('2024-01-02T00:00:00.000Z')],
          ['', null, false, null],
        ],
      },
      { name: 'Second', rows: [['tail']] },
    ]);
    const result = await parseXlsx(workbook);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.sheets.map((s) => s.name)).toEqual(['Data', 'Second']);
    expect(result.sheets[0].rows).toBe(3);
    expect(result.sheets[0].cols).toBe(4);
    expect(result.rowsBySheet[0][0]).toEqual([
      { t: 's', v: 'Name' },
      { t: 's', v: 'Count' },
      { t: 's', v: 'Active' },
      { t: 's', v: 'When' },
    ]);
    expect(result.rowsBySheet[0][1][1]).toEqual({ t: 'n', v: 42 });
    expect(result.rowsBySheet[0][1][2]).toEqual({ t: 'b', v: true });
    expect(result.rowsBySheet[0][1][3]).toEqual({ t: 'd', v: '2024-01-02T00:00:00.000Z' });
    expect(result.rowsBySheet[1][0][0]).toEqual({ t: 's', v: 'tail' });
  });

  it('keeps at most 20 sheets and flags truncation', async () => {
    const sheets = Array.from({ length: PREVIEW_XLSX_MAX_SHEETS + 2 }, (_, i) => ({
      name: `S${i + 1}`,
      rows: [[i + 1]],
    }));
    const result = await parseXlsx(makeXlsx(sheets));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.sheets).toHaveLength(PREVIEW_XLSX_MAX_SHEETS);
    expect(result.sheets.at(-1)?.name).toBe(`S${PREVIEW_XLSX_MAX_SHEETS}`);
    expect(result.truncated).toBe(true);
    expect(result.cellsTruncated).toBe(false);
  });

  it('truncates rows and columns per sheet and maps hostile packages', async () => {
    const longRows = Array.from({ length: PREVIEW_XLSX_MAX_ROWS + 2 }, (_, i) => [i]);
    const wideRows = [Array.from({ length: PREVIEW_XLSX_MAX_COLS + 3 }, (_, i) => i)];
    const result = await parseXlsx(
      makeXlsx([
        { name: 'Long', rows: longRows },
        { name: 'Wide', rows: wideRows },
      ]),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.sheets[0]).toMatchObject({ rows: PREVIEW_XLSX_MAX_ROWS, cols: 1, rowsTruncated: true });
    expect(result.sheets[1]).toMatchObject({ rows: 1, cols: PREVIEW_XLSX_MAX_COLS, colsTruncated: true });
    expect(result.rowsBySheet[0]).toHaveLength(PREVIEW_XLSX_MAX_ROWS);
    expect(result.rowsBySheet[1][0]).toHaveLength(PREVIEW_XLSX_MAX_COLS);
    expect(result.truncated).toBe(true);

    expect(await parseXlsx(Buffer.from('not a zip'))).toMatchObject({ ok: false, problem: { kind: 'corrupt' } });
    expect(await parseXlsx(makeZipBomb(129 * 1024 * 1024, 'xl/workbook.xml'))).toMatchObject({
      ok: false,
      problem: { kind: 'outputTooLarge' },
    });
  });

  it('ignores cells beyond the workbook-wide non-empty cell budget', async () => {
    // 2000 x 100 = 200,000 non-empty cells on the first sheet, plus one extra on the second.
    const row = Array.from({ length: 100 }, () => 'x');
    const first = Array.from({ length: PREVIEW_XLSX_MAX_ROWS }, () => [...row]);
    const result = await parseXlsx(
      makeXlsx([
        { name: 'Full', rows: first },
        { name: 'Extra', rows: [['beyond']] },
      ]),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.cellsTruncated).toBe(true);
    expect(result.truncated).toBe(true);
    expect(result.rowsBySheet[1][0][0]).toBeNull();
  });
});

describe('PDF preview and service limits', () => {
  it('renders one page lazily, caps the long edge and caches pages', async () => {
    const file = path.join(temp, 'doc.pdf');
    fs.writeFileSync(file, makePdf({ pageCount: 2, width: 3000, height: 3000 }));
    const service = new PreviewService({ docMaxHandles: 2, docTtlMs: 60_000 });
    try {
      const opened = await service.openLocalFile(file);
      expect(opened?.kind).toBe('pdf');
      if (!opened || opened.kind !== 'pdf') return;
      expect(opened.pageCount).toBe(2);
      expect(opened.truncated).toBe(false);
      expect(opened.problem).toBeUndefined();
      const page = await service.previewPage('local', opened.docId, 1);
      expect(page.ok).toBe(true);
      if (!page.ok) return;
      expect(page.width).toBeLessThanOrEqual(PREVIEW_PDF_PAGE_MAX_EDGE);
      expect(page.height).toBeLessThanOrEqual(PREVIEW_PDF_PAGE_MAX_EDGE);
      expect(page.image.startsWith('data:image/')).toBe(true);
      await expect(service.previewPage('local', opened.docId, 3)).rejects.toThrow('preview/invalid-page');
      await expect(service.previewPage('local', opened.docId, 0)).rejects.toThrow('preview/invalid-page');
      service.previewClose('local', opened.docId);
      service.previewClose('local', opened.docId);
      await expect(service.previewPage('local', opened.docId, 1)).rejects.toThrow('preview/expired');
    } finally {
      service.dispose();
    }
  });

  it('opens at most 500 pages without exposing the real page count', async () => {
    const file = path.join(temp, 'many.pdf');
    fs.writeFileSync(file, makePdf({ pageCount: PREVIEW_PDF_MAX_PAGES + 1 }));
    const service = new PreviewService();
    try {
      const opened = await service.openLocalFile(file);
      expect(opened).toMatchObject({ kind: 'pdf', pageCount: PREVIEW_PDF_MAX_PAGES, truncated: true });
      if (opened?.kind === 'pdf') service.previewClose('local', opened.docId);
    } finally {
      service.dispose();
    }
  });

  it('returns stripped problem limits without leaking actual sizes', async () => {
    const file = path.join(temp, 'big.txt');
    fs.writeFileSync(file, '');
    fs.truncateSync(file, 20 * 1024 * 1024 + 1);
    const service = new PreviewService();
    try {
      const result = await service.openLocalFile(file);
      expect(result?.kind).toBe('text');
      if (!result || result.kind !== 'text') return;
      expect(result.problem).toEqual({
        kind: 'tooLarge',
        limit: { limit: 20 * 1024 * 1024, unit: 'bytes' },
      });
      expect(result.problem && 'limit' in result.problem && 'actual' in result.problem.limit).toBeFalsy();
    } finally {
      service.dispose();
    }
  });

  it('strips actual from helper problems and exposes response cap', () => {
    expect(stripPreviewProblem({ kind: 'tooLarge', limit: { limit: 10, unit: 'bytes', actual: 99 } })).toEqual({
      kind: 'tooLarge',
      limit: { limit: 10, unit: 'bytes' },
    });
    expect(PREVIEW_RESPONSE_MAX_BYTES).toBe(24 * 1024 * 1024);
  });
});

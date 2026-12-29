import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  PREVIEW_IMAGE_MAX_PIXELS,
  type PreviewProblem,
  PREVIEW_INLINE_MAX_BYTES,
  PREVIEW_RESPONSE_MAX_BYTES,
  PREVIEW_XLSX_CHUNK_MAX_BYTES,
  PREVIEW_XLSX_MAX_CELLS,
  type XlsxCell,
  type XlsxSheetMeta,
} from '../src/shared/preview';
import { PreviewService } from '../src/agent/previews/service';
import type {
  PreviewWorker,
  PreviewWorkerMethod,
  PreviewWorkerRequestOptions,
} from '../src/agent/previews/worker-client';

let temp: string;
beforeAll(() => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-preview-service-'));
});
afterAll(() => {
  fs.rmSync(temp, { recursive: true, force: true });
});

const PNG_1X1 = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex');

function pngWithSize(width: number, height: number): Buffer {
  const base = Buffer.from(PNG_1X1.subarray(0, 24));
  base.writeUInt32BE(width, 16);
  base.writeUInt32BE(height, 20);
  return base;
}

class FakeWorker implements PreviewWorker {
  readonly calls: { method: PreviewWorkerMethod; args: unknown[] }[] = [];
  disposed = false;
  handlers: Partial<Record<PreviewWorkerMethod, (args: unknown[], options?: PreviewWorkerRequestOptions) => unknown>> =
    {};

  async request<T>(method: PreviewWorkerMethod, args: unknown[], options?: PreviewWorkerRequestOptions): Promise<T> {
    this.calls.push({ method, args });
    if (options?.signal?.aborted) throw new Error('preview/cancelled');
    const handler = this.handlers[method];
    if (!handler) throw new Error(`no fake handler for ${method}`);
    return (await handler(args, options)) as T;
  }

  dispose() {
    this.disposed = true;
  }
}

function limitOf(problem: PreviewProblem | undefined) {
  return problem && 'limit' in problem ? problem.limit : undefined;
}

describe('PreviewService text/image/media', () => {
  it('returns text, rejects binaries and maps unsupported extensions', async () => {
    const service = new PreviewService({ worker: new FakeWorker() });
    try {
      fs.writeFileSync(path.join(temp, 'note.md'), '# Hello\n');
      const text = await service.openSessionFile(temp, 'note.md');
      expect(text).toMatchObject({ kind: 'text', text: '# Hello\n' });
      expect(text.revision.length).toBeGreaterThan(0);
      fs.writeFileSync(path.join(temp, 'binary.txt'), Buffer.from([97, 0, 98]));
      fs.writeFileSync(path.join(temp, 'invalid.txt'), Buffer.from([0xff, 0xfe, 0xfd]));
      expect(await service.openSessionFile(temp, 'binary.txt')).toMatchObject({
        kind: 'text',
        text: null,
        problem: { kind: 'corrupt' },
      });
      expect(await service.openSessionFile(temp, 'invalid.txt')).toMatchObject({
        kind: 'text',
        text: null,
        problem: { kind: 'corrupt' },
      });
      fs.writeFileSync(path.join(temp, 'old.doc'), 'legacy');
      expect(await service.openSessionFile(temp, 'old.doc')).toMatchObject({
        kind: 'text',
        text: null,
        problem: { kind: 'unsupported', ext: 'doc' },
      });
    } finally {
      service.dispose();
    }
  });

  it('checks image magic, header dimensions and inline vs stream decisions', async () => {
    const service = new PreviewService({ worker: new FakeWorker() });
    try {
      fs.writeFileSync(path.join(temp, 'tiny.png'), PNG_1X1);
      const local = await service.openSessionFile(temp, 'tiny.png');
      expect(local).toMatchObject({ kind: 'image', mimeType: 'image/png', sizeBytes: PNG_1X1.length });
      if (local.kind !== 'image') throw new Error('expected image');
      expect(local.inlineSrc?.startsWith('data:image/png;base64,')).toBe(true);

      const remote = await service.openSessionFile(temp, 'tiny.png', [], { maxInlineBytes: 10 });
      expect(remote).toMatchObject({
        kind: 'image',
        inlineSrc: null,
        problem: { kind: 'tooLarge', limit: { limit: 10, unit: 'bytes' } },
      });
      expect(limitOf(remote.problem) && 'actual' in (limitOf(remote.problem) as object)).toBeFalsy();

      const remoteOk = await service.openSessionFile(temp, 'tiny.png', [], { maxInlineBytes: 1024 });
      if (remoteOk.kind !== 'image') throw new Error('expected image');
      expect(remoteOk.inlineSrc).toContain('data:image/png;base64,');

      fs.writeFileSync(path.join(temp, 'fake.png'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
      expect(await service.openSessionFile(temp, 'fake.png')).toMatchObject({
        kind: 'image',
        inlineSrc: null,
        problem: { kind: 'unsupported', ext: 'png' },
      });

      fs.writeFileSync(path.join(temp, 'huge.png'), pngWithSize(100_000, 100_000));
      const huge = await service.openSessionFile(temp, 'huge.png');
      expect(huge).toMatchObject({
        kind: 'image',
        inlineSrc: null,
        problem: { kind: 'tooManyPixels', limit: { limit: PREVIEW_IMAGE_MAX_PIXELS, unit: 'pixels' } },
      });
      expect(limitOf(huge.problem) && 'actual' in (limitOf(huge.problem) as object)).toBeFalsy();

      // Above the inline cap local images are left for the stream protocol instead of erroring.
      fs.writeFileSync(path.join(temp, 'large.png'), PNG_1X1);
      fs.truncateSync(path.join(temp, 'large.png'), PREVIEW_INLINE_MAX_BYTES + 1);
      const large = await service.openSessionFile(temp, 'large.png');
      expect(large).toMatchObject({ kind: 'image', inlineSrc: null, mimeType: 'image/png' });
      expect(large.problem).toBeUndefined();
    } finally {
      service.dispose();
    }
  });

  it('never inlines local media but returns a small data URL in remote inline mode', async () => {
    const service = new PreviewService({ worker: new FakeWorker() });
    try {
      fs.writeFileSync(path.join(temp, 'clip.mp4'), Buffer.from([0, 0, 0, 8, 0x66, 0x74, 0x79, 0x70]));
      const local = await service.openSessionFile(temp, 'clip.mp4');
      expect(local).toMatchObject({
        kind: 'media',
        mediaKind: 'video',
        mimeType: 'video/mp4',
        inlineSrc: null,
        sizeBytes: 8,
      });
      const remoteFail = await service.openSessionFile(temp, 'clip.mp4', [], { maxInlineBytes: 4 });
      expect(remoteFail).toMatchObject({
        kind: 'media',
        inlineSrc: null,
        problem: { kind: 'tooLarge', limit: { limit: 4, unit: 'bytes' } },
      });
      const remoteOk = await service.openSessionFile(temp, 'clip.mp4', [], { maxInlineBytes: 12 });
      if (remoteOk.kind !== 'media') throw new Error('expected media');
      expect(remoteOk.inlineSrc?.startsWith('data:video/mp4;base64,')).toBe(true);
    } finally {
      service.dispose();
    }
  });

  it('rejects text whose JSON escaping would exceed the response data cap', async () => {
    const service = new PreviewService({ worker: new FakeWorker() });
    try {
      const file = path.join(temp, 'quotes.txt');
      fs.writeFileSync(file, Buffer.alloc(13 * 1024 * 1024, 0x22));
      const result = await service.openLocalFile(file);
      expect(result).toMatchObject({
        kind: 'text',
        text: null,
        problem: { kind: 'outputTooLarge', limit: { limit: PREVIEW_RESPONSE_MAX_BYTES, unit: 'bytes' } },
      });
    } finally {
      service.dispose();
    }
  });
});

describe('PreviewService document handles', () => {
  const sheetMeta = (name: string, rows: number, cols: number): XlsxSheetMeta => ({
    name,
    rows,
    cols,
    rowsTruncated: false,
    colsTruncated: false,
  });

  function xlsxResult(rows: XlsxCell[][], sheetCount = 1) {
    const sheets = Array.from({ length: sheetCount }, (_, i) =>
      sheetMeta(`S${i + 1}`, rows.length, rows[0]?.length ?? 0),
    );
    return {
      ok: true,
      sheets,
      rowsBySheet: sheets.map((_, i) => (i === 0 ? rows : [])),
      truncated: false,
      cellsTruncated: false,
    };
  }

  it('chunks large sheets below 6 MiB and validates sheet/row handles', async () => {
    const worker = new FakeWorker();
    worker.handlers.xlsxOpen = () =>
      xlsxResult(
        Array.from({ length: 700 }, () => Array.from({ length: 200 }, () => ({ t: 's' as const, v: 'x'.repeat(40) }))),
      );
    const service = new PreviewService({ worker });
    try {
      const file = path.join(temp, 'big.xlsx');
      fs.writeFileSync(file, Buffer.from('fake xlsx'));
      const opened = await service.openSessionFile(temp, 'big.xlsx', [], { sessionId: 's1' });
      expect(opened.kind).toBe('xlsx');
      if (opened.kind !== 'xlsx') return;
      expect(opened.chunk.startRow).toBe(0);
      expect(Buffer.byteLength(JSON.stringify(opened.chunk), 'utf8')).toBeLessThanOrEqual(PREVIEW_XLSX_CHUNK_MAX_BYTES);
      expect(opened.chunk.done).toBe(false);
      const seen: number[] = [];
      let chunk = opened.chunk;
      let guard = 0;
      while (!chunk.done && guard++ < 50) {
        const next = await service.previewSheet('s1', opened.docId, 0, chunk.nextRow);
        expect(next.ok).toBe(true);
        if (!next.ok) break;
        chunk = next.chunk;
        expect(Buffer.byteLength(JSON.stringify(chunk), 'utf8')).toBeLessThanOrEqual(PREVIEW_XLSX_CHUNK_MAX_BYTES);
        seen.push(chunk.rows.length);
      }
      expect(chunk.done).toBe(true);
      expect(opened.chunk.rows.length + seen.reduce((a, b) => a + b, 0)).toBe(700);
      expect(seen.length).toBeGreaterThan(0);

      await expect(service.previewSheet('s2', opened.docId, 0, 0)).rejects.toThrow('preview/expired');
      await expect(service.previewSheet('s1', opened.docId, 2, 0)).rejects.toThrow('preview/invalid-sheet');
      await expect(service.previewSheet('s1', opened.docId, 0, -1)).rejects.toThrow('preview/invalid-row');
      await expect(service.previewSheet('s1', opened.docId, 0, 1.5)).rejects.toThrow('preview/invalid-row');

      service.previewClose('s1', opened.docId);
      service.previewClose('s1', opened.docId);
      await expect(service.previewSheet('s1', opened.docId, 0, 0)).rejects.toThrow('preview/expired');
      expect(PREVIEW_XLSX_MAX_CELLS).toBe(200_000);
    } finally {
      service.dispose();
    }
  });

  it('evicts document handles by LRU and TTL and closes worker PDF documents', async () => {
    let now = 1000;
    const worker = new FakeWorker();
    worker.handlers.pdfOpen = () => ({ pageCount: 2, truncated: false });
    worker.handlers.pdfPage = () => ({ page: 1, width: 1, height: 1, image: 'data:image/png;base64,AAAA' });
    const service = new PreviewService({ worker, now: () => now, docMaxHandles: 2, docTtlMs: 500 });
    try {
      for (const name of ['a.pdf', 'b.pdf', 'c.pdf']) fs.writeFileSync(path.join(temp, name), 'fake pdf');
      const a = await service.openSessionFile(temp, 'a.pdf');
      const b = await service.openSessionFile(temp, 'b.pdf');
      if (a.kind !== 'pdf' || b.kind !== 'pdf') return;
      // Touch a so b is least recently used.
      await service.previewPage('local', a.docId, 1);
      now += 10;
      const c = await service.openSessionFile(temp, 'c.pdf');
      if (c.kind !== 'pdf') return;
      await expect(service.previewPage('local', b.docId, 1)).rejects.toThrow('preview/expired');
      expect(worker.calls.some((call) => call.method === 'pdfClose' && call.args[0] === b.docId)).toBe(true);
      now += 1000;
      await expect(service.previewPage('local', c.docId, 1)).rejects.toThrow('preview/expired');
      service.previewClose('local', a.docId);
      expect(worker.calls.some((call) => call.method === 'pdfClose' && call.args[0] === a.docId)).toBe(true);
    } finally {
      service.dispose();
    }
  });

  it('caches PDF pages under the page cache byte cap', async () => {
    let pageCalls = 0;
    const worker = new FakeWorker();
    worker.handlers.pdfOpen = () => ({ pageCount: 3, truncated: false });
    worker.handlers.pdfPage = (args) => {
      pageCalls++;
      return {
        page: args[2],
        width: 1,
        height: 1,
        image: `data:image/png;base64,${String(args[2]).repeat(20)}`,
      };
    };
    const file = path.join(temp, 'cache.pdf');
    fs.writeFileSync(file, 'fake pdf');
    // Each data URL is 42 bytes; 90 bytes fits two pages.
    const service = new PreviewService({ worker, pageCacheMaxBytes: 90, docTtlMs: 60_000 });
    try {
      const opened = await service.openLocalFile(file);
      if (!opened || opened.kind !== 'pdf') throw new Error('expected pdf preview');
      await service.previewPage('s1', opened.docId, 1);
      await service.previewPage('s1', opened.docId, 2);
      expect(pageCalls).toBe(2);
      await service.previewPage('s1', opened.docId, 1);
      expect(pageCalls).toBe(2);
      await service.previewPage('s1', opened.docId, 3);
      expect(pageCalls).toBe(3);
      // Page 2 was least recently used and was evicted by page 3.
      await service.previewPage('s1', opened.docId, 2);
      expect(pageCalls).toBe(4);
      service.previewClose('s1', opened.docId);
    } finally {
      service.dispose();
    }
  });

  it('maps worker open errors to problems and returns docx output', async () => {
    const worker = new FakeWorker();
    const encrypted = Object.assign(new Error('locked'), { code: 'encrypted' });
    worker.handlers.pdfOpen = () => {
      throw encrypted;
    };
    const service = new PreviewService({ worker, docTtlMs: 60_000 });
    try {
      fs.writeFileSync(path.join(temp, 'locked.pdf'), 'fake');
      const pdf = await service.openSessionFile(temp, 'locked.pdf');
      expect(pdf).toMatchObject({ kind: 'pdf', docId: '', pageCount: 0, problem: { kind: 'encrypted' } });

      worker.handlers.docxOpen = () => ({
        ok: true,
        html: '<p>hi</p>',
        truncated: true,
        imagesSkipped: false,
      });
      fs.writeFileSync(path.join(temp, 'doc.docx'), 'fake docx');
      const docx = await service.openSessionFile(temp, 'doc.docx');
      expect(docx).toMatchObject({
        kind: 'docx',
        html: '<p>hi</p>',
        truncated: true,
        imagesSkipped: false,
      });

      worker.handlers.xlsxOpen = () => ({
        ok: false,
        problem: { kind: 'outputTooLarge', limit: { limit: 1, unit: 'bytes', actual: 9 } },
      });
      fs.writeFileSync(path.join(temp, 'bad.xlsx'), 'fake xlsx');
      const xlsx = await service.openSessionFile(temp, 'bad.xlsx');
      expect(xlsx).toMatchObject({
        kind: 'xlsx',
        docId: '',
        problem: { kind: 'outputTooLarge', limit: { limit: 1, unit: 'bytes' } },
      });
      expect(xlsx.kind).toBe('xlsx');
      expect(limitOf(xlsx.problem) && 'actual' in (limitOf(xlsx.problem) as object)).toBeFalsy();
    } finally {
      service.dispose();
    }
  });
});

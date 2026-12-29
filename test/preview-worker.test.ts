import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ForkPreviewWorker } from '../src/agent/previews/worker-client';

let temp: string;
let fakeWorker: string;

beforeAll(() => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-preview-worker-'));
  fakeWorker = path.join(temp, 'fake-worker.cjs');
  fs.writeFileSync(
    fakeWorker,
    `
process.on('message', (msg) => {
  if (!msg || msg.type !== 'request') return;
  const reply = (value) => process.send({ type: 'result', id: msg.id, ok: true, value });
  if (msg.method === 'pdfOpen') return reply({ pageCount: 1, truncated: false, pid: process.pid });
  if (msg.method === 'pdfClose') return reply(null);
  if (msg.method === 'docxOpen') {
    return process.send({ type: 'result', id: msg.id, ok: false, error: 'boom', code: 'corrupt' });
  }
  if (msg.method === 'xlsxOpen') {
    if (msg.args[0] === 'hang') return;
    if (msg.args[0] === 'big') return reply('x'.repeat(500));
    return reply({ ok: true, pid: process.pid, arg: msg.args[0] });
  }
});
`,
  );
});
afterAll(() => {
  fs.rmSync(temp, { recursive: true, force: true });
});

describe('ForkPreviewWorker', () => {
  it('reuses one child for serial calls and surfaces worker error codes', async () => {
    const worker = new ForkPreviewWorker({ workerPath: fakeWorker, timeoutMs: 500, idleMs: 5000 });
    try {
      const first = await worker.request<{ pid: number }>('pdfOpen', ['d', '/tmp/x.pdf']);
      const second = await worker.request<{ pid: number }>('pdfOpen', ['d', '/tmp/x.pdf']);
      expect(second.pid).toBe(first.pid);
      await expect(worker.request('docxOpen', ['/tmp/x.docx'])).rejects.toMatchObject({
        message: 'boom',
        code: 'corrupt',
      });
      const close = await worker.request('pdfClose', ['d']);
      expect(close).toBeNull();
    } finally {
      worker.dispose();
    }
  });

  it('kills the child on timeout, rejects pending calls and restarts on the next request', async () => {
    const worker = new ForkPreviewWorker({
      workerPath: fakeWorker,
      timeoutMs: 120,
      cancelGraceMs: 80,
      idleMs: 5000,
    });
    try {
      const first = await worker.request<{ pid: number }>('pdfOpen', ['d', '/tmp/x.pdf']);
      const hanging = worker.request('xlsxOpen', ['hang']);
      const queued = worker.request<{ pid: number }>('pdfOpen', ['d', '/tmp/x.pdf']);
      await expect(hanging).rejects.toThrow('preview/worker-timeout');
      await expect(queued).rejects.toThrow('preview/worker-timeout');
      const restarted = await worker.request<{ pid: number }>('pdfOpen', ['d', '/tmp/x.pdf']);
      expect(restarted.pid).not.toBe(first.pid);
    } finally {
      worker.dispose();
    }
  });

  it('aborts queued calls immediately and cancels the active one without losing the worker', async () => {
    const worker = new ForkPreviewWorker({
      workerPath: fakeWorker,
      timeoutMs: 2000,
      cancelGraceMs: 100,
      idleMs: 5000,
    });
    try {
      const abortActive = new AbortController();
      const active = worker.request('xlsxOpen', ['hang'], { signal: abortActive.signal });
      const activeError = active.then(
        () => null,
        (err: Error) => err,
      );
      const abortQueued = new AbortController();
      const queued = worker.request('docxOpen', ['/tmp/x.docx'], { signal: abortQueued.signal });
      abortQueued.abort();
      await expect(queued).rejects.toThrow('preview/cancelled');
      abortActive.abort();
      expect((await activeError)?.message).toBe('preview/cancelled');
      // The fake worker ignores cancel, so the grace timer kills it; a fresh call still works.
      await new Promise((resolve) => setTimeout(resolve, 160));
      const after = await worker.request<{ pid: number }>('pdfOpen', ['d', '/tmp/x.pdf']);
      expect(typeof after.pid).toBe('number');
    } finally {
      worker.dispose();
    }
  });

  it('rejects an oversized worker reply before it can flood the host', async () => {
    const worker = new ForkPreviewWorker({
      workerPath: fakeWorker,
      timeoutMs: 500,
      idleMs: 5000,
      maxMessageBytes: 200,
    });
    try {
      await expect(worker.request('xlsxOpen', ['big'])).rejects.toMatchObject({
        message: /exceeds the IPC size cap/,
        code: 'corrupt',
      });
      // The child stays usable for the next bounded request.
      const next = await worker.request<{ pid: number }>('pdfOpen', ['d', '/tmp/x.pdf']);
      expect(typeof next.pid).toBe('number');
    } finally {
      worker.dispose();
    }
  });

  it('stops an idle child and reports a missing worker', async () => {
    const worker = new ForkPreviewWorker({ workerPath: fakeWorker, timeoutMs: 500, idleMs: 60 });
    try {
      const first = await worker.request<{ pid: number }>('pdfOpen', ['d', '/tmp/x.pdf']);
      await new Promise((resolve) => setTimeout(resolve, 160));
      const second = await worker.request<{ pid: number }>('pdfOpen', ['d', '/tmp/x.pdf']);
      expect(second.pid).not.toBe(first.pid);
    } finally {
      worker.dispose();
    }
    const missing = new ForkPreviewWorker({ workerPath: path.join(temp, 'missing.cjs'), timeoutMs: 200 });
    await expect(missing.request('pdfOpen', [])).rejects.toThrow(/Preview worker not found/);
    missing.dispose();
  });
});

// @vitest-environment jsdom
import './renderer-dom';
import { invoke } from './renderer-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import { useState, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { PreviewProblem } from '../src/shared/preview';
import type { FileDetail, SessionView } from '../src/renderer/src/store/types';

vi.mock('../src/renderer/src/components/common/ReviewCodeView', async () => {
  const React = await import('react');
  return {
    ReviewCodeView: React.forwardRef(function Review({ items }: { items: Array<{ text?: string }> }, _ref: unknown) {
      return React.createElement('pre', { 'data-testid': 'review' }, items.map((item) => item.text ?? '').join(''));
    }),
  };
});
vi.mock('../src/renderer/src/components/common/Markdown', async () => {
  const React = await import('react');
  return {
    Markdown: ({ text }: { text: string }) => React.createElement('div', { 'data-testid': 'markdown' }, text),
  };
});
vi.mock('../src/renderer/src/components/common/HtmlPreview', async () => {
  const React = await import('react');
  return {
    HtmlPreview: ({ html }: { html: string }) => React.createElement('iframe', { title: 'html preview', srcDoc: html }),
  };
});
vi.mock('../src/renderer/src/components/common/SelectableContent', async () => {
  const React = await import('react');
  return {
    SelectableContent: ({ children }: { children?: ReactNode }) => React.createElement('div', null, children),
  };
});
vi.mock('../src/renderer/src/components/common/ZoomImage', async () => {
  const React = await import('react');
  return {
    ZoomImage: ({ src, alt }: { src: string; alt: string }) =>
      React.createElement('img', { src, alt, 'data-testid': 'zoom-image' }),
  };
});

const { FileBody } = await import('../src/renderer/src/components/workspace/FileBody');
const { PdfViewer, PreviewProblemNotice } = await import('../src/renderer/src/components/workspace/DocumentPreview');
const { TooltipProvider } = await import('../src/renderer/src/components/ui/tooltip');
const { translate } = await import('../src/shared/i18n');
const { formatPreviewLimit, previewProblemMessage } = await import('../src/renderer/src/lib/preview');
const { setActiveLocale } = await import('../src/shared/i18n/runtime');
const { PREVIEW_PDF_MAX_PAGES } = await import('../src/shared/preview');

const session = { meta: { id: 's1', kind: 'code' } } as SessionView;
const file = (over: Partial<FileDetail>): FileDetail => ({
  type: 'file',
  path: 'file',
  line: 1,
  loading: false,
  ...over,
});
function renderBody(detail: FileDetail) {
  return render(
    <TooltipProvider>
      <FileBody s={session} d={detail} source={false} />
    </TooltipProvider>,
  );
}

describe('PDF preview', () => {
  it('flips pages, zooms with CSS only and keeps the latest page request', async () => {
    const pageImage = (page: number) => `data:image/png;base64,PAGE${page}`;
    invoke.mockImplementation(async (channel, ...args) => {
      if (channel === 'sessions:previewPage') {
        const page = Number(args[2]);
        return { ok: true, page, width: 600, height: 800, image: pageImage(page) };
      }
      throw new Error(`Unexpected ${channel}`);
    });
    renderBody(
      file({
        path: 'doc.pdf',
        document: { kind: 'pdf', docId: 'pdf1', pageCount: 3, truncated: false },
      }),
    );
    const first = await screen.findByRole('img', { name: 'Page 1' });
    expect(first.getAttribute('src')).toBe(pageImage(1));
    expect(screen.getByText('1 / 3')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Previous page' }).hasAttribute('disabled')).toBe(true);
    expect(invoke).toHaveBeenCalledWith('sessions:previewPage', 's1', 'pdf1', 1);

    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    const second = await screen.findByRole('img', { name: 'Page 2' });
    expect(second.getAttribute('src')).toBe(pageImage(2));
    expect(invoke).toHaveBeenCalledWith('sessions:previewPage', 's1', 'pdf1', 2);
    const pageRequests = invoke.mock.calls.length;

    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    expect(screen.getByRole('img', { name: 'Page 2' }).style.width).toBe('750px');
    fireEvent.click(screen.getByRole('button', { name: 'Zoom out' }));
    expect(screen.getByRole('img', { name: 'Page 2' }).style.width).toBe('600px');
    fireEvent.click(screen.getByRole('button', { name: 'Fit width' }));
    expect(screen.getByRole('img', { name: 'Page 2' }).style.width).toBe('100%');
    expect(invoke.mock.calls.length).toBe(pageRequests);
  });

  it('shows the page truncation banner', async () => {
    invoke.mockImplementation(async (channel) => {
      if (channel === 'sessions:previewPage')
        return { ok: true, page: 1, width: 10, height: 10, image: 'data:image/png;base64,AA' };
      throw new Error(`Unexpected ${channel}`);
    });
    renderBody(
      file({
        path: 'long.pdf',
        document: {
          kind: 'pdf',
          docId: 'long',
          pageCount: PREVIEW_PDF_MAX_PAGES,
          truncated: true,
        },
      }),
    );
    expect(await screen.findByText(`Only the first ${PREVIEW_PDF_MAX_PAGES} pages are shown`)).toBeTruthy();
    await screen.findByRole('img', { name: 'Page 1' });
  });

  it('shows a failure with retry and recovers on the next request', async () => {
    let attempts = 0;
    invoke.mockImplementation(async (channel) => {
      if (channel === 'sessions:previewPage') {
        attempts++;
        if (attempts === 1) throw new Error('offline');
        return { ok: true, page: 1, width: 100, height: 100, image: 'data:image/png;base64,OK' };
      }
      throw new Error(`Unexpected ${channel}`);
    });
    renderBody(
      file({
        path: 'retry.pdf',
        document: { kind: 'pdf', docId: 'retry', pageCount: 1, truncated: false },
      }),
    );
    expect(await screen.findByText('Unable to load this page')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('img', { name: 'Page 1' })).toBeTruthy();
    expect(attempts).toBe(2);
  });

  it('shows a page problem returned by the host', async () => {
    invoke.mockImplementation(async (channel) => {
      if (channel === 'sessions:previewPage') return { ok: false, problem: { kind: 'encrypted' } };
      throw new Error(`Unexpected ${channel}`);
    });
    renderBody(
      file({
        path: 'locked.pdf',
        document: { kind: 'pdf', docId: 'locked', pageCount: 1, truncated: false },
      }),
    );
    expect(await screen.findByText('Password-protected files cannot be previewed')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });

  it('reopens an expired document once and stops when it expires again', async () => {
    function Harness({ reopen }: { reopen: () => Promise<unknown> }) {
      const [doc, setDoc] = useState({
        kind: 'pdf' as const,
        docId: 'old',
        pageCount: 1,
        truncated: false,
      });
      return (
        <PdfViewer
          sid="s1"
          path="a.pdf"
          doc={doc}
          onReopen={async () => {
            const next = await reopen();
            if (next) setDoc({ kind: 'pdf', docId: 'new', pageCount: 1, truncated: false });
            return next;
          }}
        />
      );
    }

    const reopen = vi.fn<() => Promise<boolean>>(async () => true);
    invoke.mockImplementation(async (channel, ...args) => {
      if (channel === 'sessions:previewPage') {
        if (args[1] === 'old')
          throw new Error("Error invoking remote method 'sessions:previewPage': Error: preview/expired");
        return { ok: true, page: 1, width: 10, height: 10, image: 'data:image/png;base64,NEW' };
      }
      throw new Error(`Unexpected ${channel}`);
    });
    render(
      <TooltipProvider>
        <Harness reopen={reopen} />
      </TooltipProvider>,
    );
    await screen.findByRole('img', { name: 'Page 1' });
    expect(reopen).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith('sessions:previewPage', 's1', 'new', 1);
  });

  it('stops after one automatic reopen when the new handle also expires', async () => {
    function Harness({ reopen }: { reopen: () => Promise<unknown> }) {
      const [doc, setDoc] = useState({
        kind: 'pdf' as const,
        docId: 'old',
        pageCount: 1,
        truncated: false,
      });
      return (
        <PdfViewer
          sid="s1"
          path="a.pdf"
          doc={doc}
          onReopen={async () => {
            const next = await reopen();
            if (next) setDoc({ kind: 'pdf', docId: 'new', pageCount: 1, truncated: false });
            return next;
          }}
        />
      );
    }
    const reopen = vi.fn<() => Promise<boolean>>(async () => true);
    invoke.mockImplementation(async (channel) => {
      if (channel === 'sessions:previewPage') throw new Error('preview/expired');
      throw new Error(`Unexpected ${channel}`);
    });
    render(
      <TooltipProvider>
        <Harness reopen={reopen} />
      </TooltipProvider>,
    );
    expect(await screen.findByText('Preview expired. Reopen the file to continue.')).toBeTruthy();
    expect(reopen).toHaveBeenCalledTimes(1);
    expect(invoke.mock.calls.filter(([channel]) => channel === 'sessions:previewPage')).toHaveLength(2);
  });

  it('ignores a late page response after moving on', async () => {
    let releasePage1!: (value: unknown) => void;
    const page1 = new Promise((resolve) => {
      releasePage1 = resolve;
    });
    invoke.mockImplementation((channel, ...args) => {
      if (channel === 'sessions:previewPage') {
        if (Number(args[2]) === 1) return page1;
        return Promise.resolve({
          ok: true,
          page: 2,
          width: 10,
          height: 10,
          image: 'data:image/png;base64,PAGE2',
        });
      }
      return Promise.reject(new Error(`Unexpected ${channel}`));
    });
    renderBody(
      file({
        path: 'race.pdf',
        document: { kind: 'pdf', docId: 'race', pageCount: 2, truncated: false },
      }),
    );
    // While page 1 is pending the Next button is still available.
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(await screen.findByRole('img', { name: 'Page 2' })).toBeTruthy();
    releasePage1({ ok: true, page: 1, width: 10, height: 10, image: 'data:image/png;base64,PAGE1' });
    await Promise.resolve();
    expect(screen.getByRole('img', { name: 'Page 2' }).getAttribute('src')).toBe('data:image/png;base64,PAGE2');
  });
});

describe('DOCX preview', () => {
  it('renders static HTML in a script-free sandboxed iframe and shows truncation hints', () => {
    renderBody(
      file({
        path: 'report.docx',
        document: {
          kind: 'docx',
          html: '<h1>Title</h1><p>Body</p>',
          truncated: true,
          imagesSkipped: true,
        },
      }),
    );
    const frame = screen.getByTitle('report.docx');
    expect(frame.tagName).toBe('IFRAME');
    expect(frame.getAttribute('sandbox')).toBe('');
    expect(frame.getAttribute('csp')).toBe("default-src 'none'; img-src data:; style-src 'unsafe-inline'");
    const srcDoc = frame.getAttribute('srcdoc') ?? '';
    expect(srcDoc).toContain('<h1>Title</h1>');
    expect(srcDoc).toContain('<style>');
    expect(srcDoc).not.toMatch(/@import|url\(/i);
    expect(srcDoc.toLowerCase()).not.toContain('<script');
    expect(screen.getByText('Only the beginning of this document is shown')).toBeTruthy();
    expect(screen.getByText('Some embedded images were omitted')).toBeTruthy();
  });
});

describe('XLSX preview', () => {
  it('renders typed cells with row numbers, loads more rows and switches sheets', async () => {
    invoke.mockImplementation(async (channel, ...args) => {
      if (channel === 'sessions:previewSheet') {
        const sheet = Number(args[2]);
        const startRow = Number(args[3]);
        if (sheet === 0 && startRow === 2)
          return {
            ok: true,
            chunk: {
              sheet: 0,
              startRow: 2,
              nextRow: 3,
              rows: [[{ t: 's', v: 'more' }]],
              done: true,
            },
          };
        if (sheet === 1)
          return {
            ok: true,
            chunk: {
              sheet: 1,
              startRow: 0,
              nextRow: 1,
              rows: [[{ t: 's', v: 'second' }]],
              done: true,
            },
          };
      }
      throw new Error(`Unexpected ${channel}`);
    });
    renderBody(
      file({
        path: 'data.xlsx',
        document: {
          kind: 'xlsx',
          docId: 'xlsx1',
          sheets: [
            {
              name: 'First',
              rows: 3,
              cols: 2,
              rowsTruncated: false,
              colsTruncated: false,
              sheetsTruncated: false,
            },
            {
              name: 'Second',
              rows: 1,
              cols: 1,
              rowsTruncated: false,
              colsTruncated: false,
              sheetsTruncated: false,
            },
          ],
          sheetsTruncated: false,
          chunk: {
            sheet: 0,
            startRow: 0,
            nextRow: 2,
            done: false,
            rows: [
              [
                { t: 's', v: 'text' },
                { t: 'n', v: 42 },
              ],
              [
                { t: 'b', v: true },
                { t: 'd', v: '2024-05-06T00:00:00.000Z' },
              ],
            ],
          },
          truncated: false,
          cellsTruncated: false,
        },
      }),
    );
    expect(screen.getByText('text')).toBeTruthy();
    expect(screen.getByText('42')).toBeTruthy();
    expect(screen.getByText('TRUE')).toBeTruthy();
    expect(screen.getByText('2024-05-06T00:00:00.000Z')).toBeTruthy();
    const rowNumbers = () => Array.from(document.querySelectorAll('tbody th')).map((cell) => cell.textContent);
    expect(rowNumbers()).toEqual(['1', '2']);

    fireEvent.click(screen.getByRole('button', { name: 'Load more rows' }));
    expect(await screen.findByText('more')).toBeTruthy();
    expect(invoke).toHaveBeenCalledWith('sessions:previewSheet', 's1', 'xlsx1', 0, 2);
    expect(rowNumbers()).toEqual(['1', '2', '3']);
    expect(screen.queryByRole('button', { name: 'Load more rows' })).toBeNull();

    fireEvent.change(screen.getByRole('combobox', { name: 'Sheet' }), { target: { value: '1' } });
    expect(await screen.findByText('second')).toBeTruthy();
    expect(screen.queryByText('text')).toBeNull();
    expect(invoke).toHaveBeenCalledWith('sessions:previewSheet', 's1', 'xlsx1', 1, 0);
  });

  it('shows an empty sheet message', () => {
    renderBody(
      file({
        path: 'empty.xlsx',
        document: {
          kind: 'xlsx',
          docId: 'empty',
          sheets: [
            {
              name: 'Empty',
              rows: 0,
              cols: 0,
              rowsTruncated: false,
              colsTruncated: false,
              sheetsTruncated: false,
            },
          ],
          sheetsTruncated: false,
          chunk: { sheet: 0, startRow: 0, nextRow: 0, rows: [], done: true },
          truncated: false,
          cellsTruncated: false,
        },
      }),
    );
    expect(screen.getByText('This sheet is empty')).toBeTruthy();
  });

  it('shows sheet-count, row, column and cell truncation hints from explicit flags', () => {
    const sheets = Array.from({ length: 20 }, (_, index) => ({
      name: `Sheet${index + 1}`,
      rows: 1,
      cols: 1,
      rowsTruncated: false,
      colsTruncated: false,
      sheetsTruncated: true,
    }));
    const document = {
      kind: 'xlsx' as const,
      docId: 'hints',
      sheets,
      sheetsTruncated: true,
      chunk: { sheet: 0, startRow: 0, nextRow: 1, rows: [[{ t: 's' as const, v: 'x' }]], done: true },
      truncated: true,
      cellsTruncated: false,
    };
    const view = renderBody(file({ path: 'hints.xlsx', document }));
    expect(screen.getByText('Only the first 20 sheets are shown')).toBeTruthy();
    expect(screen.queryByText(/rows are shown/)).toBeNull();
    view.unmount();

    const cellsView = renderBody(
      file({
        path: 'cells.xlsx',
        document: {
          ...document,
          docId: 'cells',
          sheets: [sheets[0]],
          sheetsTruncated: false,
          cellsTruncated: true,
        },
      }),
    );
    expect(screen.getByText('Reached the 200,000 cell limit')).toBeTruthy();
    expect(screen.queryByText('Only the first 20 sheets are shown')).toBeNull();
    cellsView.unmount();

    renderBody(
      file({
        path: 'limits.xlsx',
        document: {
          ...document,
          docId: 'limits',
          sheets: [{ ...sheets[0], rowsTruncated: true, colsTruncated: true }],
          sheetsTruncated: false,
        },
      }),
    );
    expect(screen.getByText('Only the first 2,000 rows are shown')).toBeTruthy();
    expect(screen.getByText('Only the first 200 columns are shown')).toBeTruthy();
    expect(screen.queryByText('Only the first 20 sheets are shown')).toBeNull();
  });

  it('hides the sheet-count hint when only cells or rows are truncated', () => {
    const view = renderBody(
      file({
        path: 'only-cells.xlsx',
        document: {
          kind: 'xlsx',
          docId: 'only-cells',
          sheets: [
            { name: 'One', rows: 1, cols: 1, rowsTruncated: false, colsTruncated: false, sheetsTruncated: false },
          ],
          sheetsTruncated: false,
          chunk: { sheet: 0, startRow: 0, nextRow: 1, rows: [[{ t: 's', v: 'x' }]], done: true },
          truncated: true,
          cellsTruncated: true,
        },
      }),
    );
    expect(screen.getByText('Reached the 200,000 cell limit')).toBeTruthy();
    expect(screen.queryByText('Only the first 20 sheets are shown')).toBeNull();
    view.unmount();
  });

  it('keeps the selected sheet across a reopened handle and falls back to sheet 0 when missing', async () => {
    invoke.mockImplementation(async (channel, ...args) => {
      if (channel === 'sessions:previewSheet') {
        const docId = String(args[1]);
        const sheet = Number(args[2]);
        const text = docId === 'd1' ? 'selected' : docId === 'd2' ? 'reopened-sheet' : 'fallback-sheet';
        return {
          ok: true,
          chunk: { sheet, startRow: 0, nextRow: 1, rows: [[{ t: 's', v: text }]], done: true },
        };
      }
      throw new Error(`Unexpected ${channel}`);
    });
    const sheets = [
      { name: 'One', rows: 1, cols: 1, rowsTruncated: false, colsTruncated: false, sheetsTruncated: false },
      { name: 'Two', rows: 1, cols: 1, rowsTruncated: false, colsTruncated: false, sheetsTruncated: false },
    ];
    const document = (docId: string, list = sheets) => ({
      kind: 'xlsx' as const,
      docId,
      sheets: list,
      sheetsTruncated: false,
      chunk: {
        sheet: 0,
        startRow: 0,
        nextRow: 1,
        rows: [[{ t: 's' as const, v: 'first' }]],
        done: true,
      },
      truncated: false,
      cellsTruncated: false,
    });
    const view = renderBody(file({ path: 'reopen.xlsx', document: document('d1') }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Sheet' }), { target: { value: '1' } });
    expect(await screen.findByText('selected')).toBeTruthy();

    view.rerender(
      <TooltipProvider>
        <FileBody s={session} d={file({ path: 'reopen.xlsx', document: document('d2') })} source={false} />
      </TooltipProvider>,
    );
    expect(await screen.findByText('reopened-sheet')).toBeTruthy();
    expect(invoke).toHaveBeenCalledWith('sessions:previewSheet', 's1', 'd2', 1, 0);

    view.rerender(
      <TooltipProvider>
        <FileBody s={session} d={file({ path: 'reopen.xlsx', document: document('d3', [sheets[0]]) })} source={false} />
      </TooltipProvider>,
    );
    expect(await screen.findByText('fallback-sheet')).toBeTruthy();
    expect((screen.getByRole('combobox', { name: 'Sheet' }) as HTMLSelectElement).value).toBe('0');
    expect(invoke).toHaveBeenCalledWith('sessions:previewSheet', 's1', 'd3', 0, 0);
  });

  it('shows a sheet load failure with a retry action', async () => {
    let calls = 0;
    invoke.mockImplementation(async (channel) => {
      if (channel === 'sessions:previewSheet') {
        calls++;
        if (calls === 1) throw new Error('offline');
        return {
          ok: true,
          chunk: { sheet: 1, startRow: 0, nextRow: 1, rows: [[{ t: 's', v: 'recovered' }]], done: true },
        };
      }
      throw new Error(`Unexpected ${channel}`);
    });
    renderBody(
      file({
        path: 'retry.xlsx',
        document: {
          kind: 'xlsx',
          docId: 'retry-xlsx',
          sheets: [
            {
              name: 'One',
              rows: 1,
              cols: 1,
              rowsTruncated: false,
              colsTruncated: false,
              sheetsTruncated: false,
            },
            {
              name: 'Two',
              rows: 1,
              cols: 1,
              rowsTruncated: false,
              colsTruncated: false,
              sheetsTruncated: false,
            },
          ],
          sheetsTruncated: false,
          chunk: { sheet: 0, startRow: 0, nextRow: 1, rows: [[{ t: 's', v: 'first' }]], done: true },
          truncated: false,
          cellsTruncated: false,
        },
      }),
    );
    fireEvent.change(screen.getByRole('combobox', { name: 'Sheet' }), { target: { value: '1' } });
    expect(await screen.findByText('Unable to load the preview.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('recovered')).toBeTruthy();
  });
});

describe('preview problems', () => {
  const cases: Array<[PreviewProblem, string]> = [
    [{ kind: 'unsupported', ext: 'doc' }, 'Preview is not supported for .doc files'],
    [{ kind: 'unsupported' }, 'Preview is not supported for this file type'],
    [
      { kind: 'tooLarge', limit: { limit: 20 * 1024 * 1024, unit: 'bytes', actual: 123456789 } },
      'Too large to preview (limit 20 MiB)',
    ],
    [
      { kind: 'tooManyPixels', limit: { limit: 40_000_000, unit: 'pixels', actual: 876543210 } },
      'Image has too many pixels (limit 40,000,000 pixels)',
    ],
    [
      { kind: 'outputTooLarge', limit: { limit: 24 * 1024 * 1024, unit: 'bytes', actual: 123456789 } },
      'Preview output is too large (limit 24 MiB)',
    ],
    [{ kind: 'encrypted' }, 'Password-protected files cannot be previewed'],
    [{ kind: 'corrupt' }, 'Unable to read this file. It may be corrupt.'],
  ];

  it.each(cases)('renders %j', (problem, message) => {
    renderBody(file({ path: 'problem.bin', problem }));
    expect(screen.getByText(message)).toBeTruthy();
  });

  it.each([
    [{ kind: 'tooLarge', limit: { limit: 20 * 1024 * 1024, unit: 'bytes', actual: 123456789 } }, '123456789'],
    [{ kind: 'tooManyPixels', limit: { limit: 40_000_000, unit: 'pixels', actual: 876543210 } }, '876543210'],
    [{ kind: 'outputTooLarge', limit: { limit: 24 * 1024 * 1024, unit: 'bytes', actual: 123456789 } }, '123456789'],
  ] as Array<[PreviewProblem, string]>)('never exposes the actual size %j', (problem, actual) => {
    const view = renderBody(file({ path: 'problem.bin', problem }));
    expect(view.container.textContent).not.toContain(actual);
  });

  it('formats row, column, cell and pixel limits with thousands separators', () => {
    try {
      setActiveLocale('zh');
      expect(formatPreviewLimit({ limit: 2000, unit: 'rows' })).toBe('2,000');
      expect(formatPreviewLimit({ limit: 200, unit: 'cols' })).toBe('200');
      expect(formatPreviewLimit({ limit: 200_000, unit: 'cells' })).toBe('200,000');
      expect(formatPreviewLimit({ limit: 40_000_000, unit: 'pixels' })).toBe('40,000,000');
      setActiveLocale('en');
      expect(formatPreviewLimit({ limit: 2000, unit: 'rows' })).toBe('2,000');
      expect(formatPreviewLimit({ limit: 40_000_000, unit: 'pixels' })).toBe('40,000,000');
    } finally {
      setActiveLocale('en');
    }
  });

  it('uses remote wording for too-large files and localizes limits in Chinese', () => {
    const problem: PreviewProblem = {
      kind: 'tooLarge',
      limit: { limit: 12 * 1024 * 1024, unit: 'bytes', actual: 123456789 },
    };
    const view = render(
      <TooltipProvider>
        <PreviewProblemNotice problem={problem} remote />
      </TooltipProvider>,
    );
    expect(screen.getByText('Too large to display remotely (limit 12 MiB)')).toBeTruthy();
    expect(view.container.textContent).not.toContain('123456789');
    const info = previewProblemMessage(problem, true);
    expect(translate('zh', info.key, info.params)).toBe('内容过大，无法在远程显示（上限 12 MiB）');
  });
});

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { ChevronLeftIcon, ChevronRightIcon, ZoomInIcon, ZoomOutIcon } from 'lucide-react';
import {
  PREVIEW_PDF_MAX_PAGES,
  PREVIEW_XLSX_MAX_CELLS,
  PREVIEW_XLSX_MAX_COLS,
  PREVIEW_XLSX_MAX_ROWS,
  PREVIEW_XLSX_MAX_SHEETS,
  type PreviewProblem,
  type XlsxCell,
} from '@shared/preview';
import { Button } from '@/components/ui/button';
import { call, errText, isRemote } from '@/lib/api';
import { useT } from '@/lib/i18n';
import { formatPreviewLimit, previewProblemMessage } from '@/lib/preview';
import type { FileDocument } from '@/store/types';
import { Empty } from './Empty';
import { IconBtn } from './PanelToolbar';

type PdfDocument = Extract<FileDocument, { kind: 'pdf' }>;
type DocxDocument = Extract<FileDocument, { kind: 'docx' }>;
type XlsxDocument = Extract<FileDocument, { kind: 'xlsx' }>;

const EXPIRED_ERROR = 'preview/expired';
const PDF_SCALE_STEP = 0.25;
const PDF_MIN_SCALE = 0.25;
const PDF_MAX_SCALE = 4;

const DOCX_STYLES = `
body{margin:0;padding:24px;background:#fff;color:#18181b;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;line-height:1.6;overflow-wrap:break-word}
body>div{max-width:820px;margin:0 auto}
img{max-width:100%;height:auto}
table{border-collapse:collapse;margin:1em 0}
td,th{border:1px solid #d4d4d8;padding:4px 8px;vertical-align:top;text-align:left}
h1,h2,h3,h4{line-height:1.25}
`;
/** Static DOCX preview iframe: no scripts, no network, only inline styles and data: images. */
const DOCX_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'";

function docxDocumentHtml(html: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><style>${DOCX_STYLES}</style></head><body>${html}</body></html>`;
}

export function PreviewProblemNotice({ problem, remote = isRemote }: { problem: PreviewProblem; remote?: boolean }) {
  const t = useT();
  const { key, params } = previewProblemMessage(problem, remote);
  return (
    <div
      role="status"
      className="flex h-full items-center justify-center p-6 text-center text-sm text-muted-foreground"
    >
      {t(key, params)}
    </div>
  );
}

/** A single-line preview of a worksheet cell, by its stored type. */
function cellText(cell: XlsxCell | undefined): string {
  if (!cell) return '';
  switch (cell.t) {
    case 's':
      return cell.v;
    case 'n':
      return Number.isFinite(cell.v) ? String(cell.v) : '';
    case 'b':
      return cell.v ? 'TRUE' : 'FALSE';
    case 'd':
      return cell.v;
  }
}

type PdfError = 'failed' | 'expired' | PreviewProblem;

/** One PDF page at a time, rendered by the host on demand; zooming is CSS-only. */
export function PdfViewer({
  sid,
  path,
  doc,
  onReopen,
}: {
  sid: string;
  path: string;
  doc: PdfDocument;
  /** Reopen this preview after the host's handle expired; resolves null when it could not be reopened. */
  onReopen?: () => Promise<unknown>;
}) {
  const t = useT();
  const [page, setPage] = useState(1);
  const [fit, setFit] = useState(true);
  const [scale, setScale] = useState(1);
  const [retry, setRetry] = useState(0);
  const [view, setView] = useState<{
    loading: boolean;
    image?: string;
    width?: number;
    height?: number;
    error?: PdfError;
  }>({ loading: true });
  const request = useRef(0);
  const reopenedFor = useRef<string | null>(null);
  const reopen = useRef(onReopen);
  reopen.current = onReopen;

  useEffect(() => {
    if (doc.pageCount < 1) {
      setView({ loading: false, error: 'failed' });
      return;
    }
    const ticket = ++request.current;
    let active = true;
    setView({ loading: true });
    call('sessions:previewPage', sid, doc.docId, page).then(
      (result) => {
        if (!active || request.current !== ticket) return;
        if (result.ok) setView({ loading: false, image: result.image, width: result.width, height: result.height });
        else setView({ loading: false, error: result.problem });
      },
      async (err) => {
        if (!active || request.current !== ticket) return;
        if (errText(err) === EXPIRED_ERROR && reopen.current && reopenedFor.current !== path) {
          reopenedFor.current = path;
          const next = await reopen.current().catch(() => null);
          if (!active || request.current !== ticket) return;
          // A successful reopen replaces the detail with a new docId, re-running this effect.
          if (!next) setView({ loading: false, error: 'expired' });
          return;
        }
        setView({ loading: false, error: errText(err) === EXPIRED_ERROR ? 'expired' : 'failed' });
      },
    );
    return () => {
      active = false;
    };
  }, [sid, doc.docId, doc.pageCount, page, retry, path]);

  useEffect(() => {
    if (doc.pageCount > 0 && page > doc.pageCount) setPage(doc.pageCount);
  }, [doc.pageCount, page]);

  const zoom = (delta: number) => {
    setFit(false);
    setScale((current) => Math.min(PDF_MAX_SCALE, Math.max(PDF_MIN_SCALE, (fit ? 1 : current) + delta)));
  };
  const retryPage = () => {
    reopenedFor.current = null;
    setRetry((value) => value + 1);
  };
  const problem = view.error && typeof view.error === 'object' ? view.error : undefined;
  const problemInfo = problem ? previewProblemMessage(problem, isRemote) : null;
  const failure = problemInfo
    ? t(problemInfo.key, problemInfo.params)
    : view.error === 'expired'
      ? t('preview.expired')
      : t('preview.pdfPageFailed');

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {doc.truncated && (
        <div role="status" className="border-b bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground">
          {t('preview.pdfTruncated', { limit: PREVIEW_PDF_MAX_PAGES })}
        </div>
      )}
      <div className="flex items-center gap-0.5 border-b px-2 py-1">
        <IconBtn
          title={t('preview.pdfPrev')}
          disabled={page <= 1}
          onClick={() => setPage((value) => Math.max(1, value - 1))}
        >
          <ChevronLeftIcon className="size-3.5" />
        </IconBtn>
        <span className="min-w-14 text-center text-xs tabular-nums">
          {t('preview.pdfPageStatus', { page, total: doc.pageCount })}
        </span>
        <IconBtn
          title={t('preview.pdfNext')}
          disabled={page >= doc.pageCount}
          onClick={() => setPage((value) => Math.min(doc.pageCount, value + 1))}
        >
          <ChevronRightIcon className="size-3.5" />
        </IconBtn>
        <span className="mx-1 h-4 w-px bg-border" aria-hidden />
        <IconBtn title={t('preview.pdfZoomOut')} onClick={() => zoom(-PDF_SCALE_STEP)}>
          <ZoomOutIcon className="size-3.5" />
        </IconBtn>
        <IconBtn title={t('preview.pdfZoomIn')} onClick={() => zoom(PDF_SCALE_STEP)}>
          <ZoomInIcon className="size-3.5" />
        </IconBtn>
        <Button
          variant="ghost"
          size="xs"
          aria-pressed={fit}
          onClick={() => {
            setFit(true);
            setScale(1);
          }}
        >
          {t('preview.pdfFitWidth')}
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto bg-muted/30 p-4">
        {view.loading ? (
          <Empty>{t('preview.pdfPageLoading')}</Empty>
        ) : view.error ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-sm text-muted-foreground">
            <div role="status">{failure}</div>
            <Button variant="outline" size="xs" onClick={retryPage}>
              {t('preview.retry')}
            </Button>
          </div>
        ) : view.image ? (
          <img
            src={view.image}
            alt={t('preview.pdfPageAlt', { page })}
            style={
              fit
                ? { width: '100%', height: 'auto' }
                : { width: view.width ? Math.round(view.width * scale) : undefined, maxWidth: 'none' }
            }
            className="mx-auto block bg-white shadow-sm"
          />
        ) : null}
      </div>
    </div>
  );
}

/** A Word document converted to static HTML, sandboxed without scripts. */
export function DocxViewer({ path, doc }: { path: string; doc: DocxDocument }) {
  const t = useT();
  const srcDoc = useMemo(() => docxDocumentHtml(doc.html), [doc.html]);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {(doc.truncated || doc.imagesSkipped) && (
        <div className="space-y-1 border-b bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground">
          {doc.truncated && <p role="status">{t('preview.docxTruncated')}</p>}
          {doc.imagesSkipped && <p role="status">{t('preview.docxImagesSkipped')}</p>}
        </div>
      )}
      <iframe
        title={path}
        srcDoc={srcDoc}
        {...{ sandbox: '', csp: DOCX_CSP }}
        className="min-h-0 flex-1 border-0 bg-white"
      />
    </div>
  );
}

type XlsxError = 'failed' | 'expired' | PreviewProblem;

/** A worksheet table with row numbers, on-demand chunks and sheet switching. */
export function XlsxViewer({
  sid,
  doc,
  onReopen,
}: {
  sid: string;
  doc: XlsxDocument;
  /** Reopen this preview after the host's handle expired; resolves null when it could not be reopened. */
  onReopen?: () => Promise<unknown>;
}) {
  const t = useT();
  const selectId = useId();
  const [sheetIndex, setSheetIndex] = useState(() => doc.chunk.sheet ?? 0);
  const [state, setState] = useState<{
    rows: XlsxCell[][];
    nextRow: number;
    done: boolean;
    loading: boolean;
    error: XlsxError | null;
  }>(() => ({
    rows: doc.chunk.rows,
    nextRow: doc.chunk.nextRow,
    done: doc.chunk.done,
    loading: false,
    error: null,
  }));
  const request = useRef(0);
  const loadedDocId = useRef(doc.docId);
  const pending = useRef<{ kind: 'sheet'; sheet: number } | { kind: 'more' } | null>(null);

  const loadSheet = (sheet: number) => {
    const ticket = ++request.current;
    pending.current = { kind: 'sheet', sheet };
    setSheetIndex(sheet);
    setState({ rows: [], nextRow: 0, done: false, loading: true, error: null });
    call('sessions:previewSheet', sid, doc.docId, sheet, 0).then(
      (result) => {
        if (request.current !== ticket) return;
        if (result.ok)
          setState({
            rows: result.chunk.rows,
            nextRow: result.chunk.nextRow,
            done: result.chunk.done,
            loading: false,
            error: null,
          });
        else setState({ rows: [], nextRow: 0, done: false, loading: false, error: result.problem });
      },
      (err) => {
        if (request.current !== ticket) return;
        setState({
          rows: [],
          nextRow: 0,
          done: false,
          loading: false,
          error: errText(err) === EXPIRED_ERROR ? 'expired' : 'failed',
        });
      },
    );
  };

  // Reopening a handle keeps the current sheet when the new workbook has it, otherwise sheet 0.
  useEffect(() => {
    if (loadedDocId.current === doc.docId) return;
    loadedDocId.current = doc.docId;
    loadSheet(doc.sheets[sheetIndex] ? sheetIndex : 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc.docId]);

  const loadMore = () => {
    if (state.loading || state.done) return;
    const ticket = ++request.current;
    const startRow = state.nextRow;
    pending.current = { kind: 'more' };
    setState((previous) => ({ ...previous, loading: true, error: null }));
    call('sessions:previewSheet', sid, doc.docId, sheetIndex, startRow).then(
      (result) => {
        if (request.current !== ticket) return;
        if (result.ok)
          setState((previous) => ({
            rows: [...previous.rows, ...result.chunk.rows],
            nextRow: result.chunk.nextRow,
            done: result.chunk.done,
            loading: false,
            error: null,
          }));
        else setState((previous) => ({ ...previous, loading: false, error: result.problem }));
      },
      (err) => {
        if (request.current !== ticket) return;
        setState((previous) => ({
          ...previous,
          loading: false,
          error: errText(err) === EXPIRED_ERROR ? 'expired' : 'failed',
        }));
      },
    );
  };

  const retry = () => {
    if (state.error === 'expired' && onReopen) {
      setState((previous) => ({ ...previous, loading: true, error: null }));
      void onReopen()
        .then((next) => {
          if (!next) setState((previous) => ({ ...previous, loading: false, error: 'expired' }));
        })
        .catch(() => setState((previous) => ({ ...previous, loading: false, error: 'failed' })));
      return;
    }
    const last = pending.current;
    if (last?.kind === 'sheet') loadSheet(last.sheet);
    else if (last?.kind === 'more') loadMore();
    else loadSheet(sheetIndex);
  };

  const currentSheet = doc.sheets[sheetIndex] ?? doc.sheets[0];
  const sheetsTruncated = doc.sheetsTruncated;
  const problem = state.error && typeof state.error === 'object' ? state.error : undefined;
  const problemInfo = problem ? previewProblemMessage(problem, isRemote) : null;
  const failure = problemInfo
    ? t(problemInfo.key, problemInfo.params)
    : state.error === 'expired'
      ? t('preview.expired')
      : t('preview.loadFailed');

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {(sheetsTruncated || doc.cellsTruncated || currentSheet?.rowsTruncated || currentSheet?.colsTruncated) && (
        <div className="space-y-1 border-b bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground">
          {sheetsTruncated && (
            <p role="status">
              {t('preview.sheetsTruncated', {
                limit: formatPreviewLimit({ limit: PREVIEW_XLSX_MAX_SHEETS, unit: 'sheets' }),
              })}
            </p>
          )}
          {doc.cellsTruncated && (
            <p role="status">
              {t('preview.cellsTruncated', {
                limit: formatPreviewLimit({ limit: PREVIEW_XLSX_MAX_CELLS, unit: 'cells' }),
              })}
            </p>
          )}
          {currentSheet?.rowsTruncated && (
            <p role="status">
              {t('preview.rowsTruncated', {
                limit: formatPreviewLimit({ limit: PREVIEW_XLSX_MAX_ROWS, unit: 'rows' }),
              })}
            </p>
          )}
          {currentSheet?.colsTruncated && (
            <p role="status">
              {t('preview.colsTruncated', {
                limit: formatPreviewLimit({ limit: PREVIEW_XLSX_MAX_COLS, unit: 'cols' }),
              })}
            </p>
          )}
        </div>
      )}
      <div className="flex items-center gap-2 border-b px-2 py-1">
        <label htmlFor={selectId} className="text-xs text-muted-foreground">
          {t('preview.sheet')}
        </label>
        <select
          id={selectId}
          aria-label={t('preview.sheet')}
          value={sheetIndex}
          onChange={(event) => loadSheet(Number(event.target.value))}
          className="h-7 max-w-60 min-w-0 rounded-md border bg-background px-2 text-xs"
        >
          {doc.sheets.map((sheet, index) => (
            <option key={`${index}:${sheet.name}`} value={index}>
              {sheet.name}
            </option>
          ))}
        </select>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {state.loading && state.rows.length === 0 ? (
          <Empty>{t('preview.loading')}</Empty>
        ) : state.error && state.rows.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-sm text-muted-foreground">
            <div role="status">{failure}</div>
            <Button variant="outline" size="xs" onClick={retry}>
              {t('preview.retry')}
            </Button>
          </div>
        ) : state.rows.length === 0 ? (
          <Empty>{t('preview.sheetEmpty')}</Empty>
        ) : (
          <table className="border-collapse text-xs">
            <tbody>
              {state.rows.map((row, rowIndex) => (
                <tr key={rowIndex}>
                  <th
                    scope="row"
                    className="sticky left-0 border-r border-b bg-muted px-2 py-1 text-right font-mono font-normal text-muted-foreground"
                  >
                    {rowIndex + 1}
                  </th>
                  {row.map((cell, cellIndex) => (
                    <td key={cellIndex} className="border-r border-b px-2 py-1 align-top whitespace-pre-wrap">
                      {cellText(cell)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {state.rows.length > 0 && (state.error || !state.done) && (
        <div className="flex items-center gap-2 border-t px-2 py-1.5">
          {state.error ? (
            <>
              <span role="status" className="text-xs text-muted-foreground">
                {failure}
              </span>
              <Button variant="outline" size="xs" onClick={retry}>
                {t('preview.retry')}
              </Button>
            </>
          ) : (
            <Button variant="outline" size="xs" disabled={state.loading} onClick={loadMore}>
              {state.loading ? t('preview.loading') : t('preview.loadMoreRows')}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

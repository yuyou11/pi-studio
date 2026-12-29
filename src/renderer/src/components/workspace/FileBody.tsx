import { useMemo, type Ref } from 'react';
import { HtmlPreview } from '@/components/common/HtmlPreview';
import { Markdown } from '@/components/common/Markdown';
import { ReviewCodeView, type ReviewHandle, type ReviewItem } from '@/components/common/ReviewCodeView';
import { SelectableContent } from '@/components/common/SelectableContent';
import { ZoomImage } from '@/components/common/ZoomImage';
import { useT } from '@/lib/i18n';
import { fname } from '@/lib/format';
import { reloadPreviewDetail } from '@/store/actions';
import type { FileDetail, SessionView } from '@/store/types';
import { DocxViewer, PdfViewer, PreviewProblemNotice, XlsxViewer } from './DocumentPreview';
import { Empty } from './Empty';

export const HTML_FILE = /\.html?$/i;
export const MARKDOWN_FILE = /\.(md|markdown|mdx)$/i;
/** Files that open rendered, with a toggle for the source. */
export const hasRenderedView = (path: string) => HTML_FILE.test(path) || MARKDOWN_FILE.test(path);
/** A file opens at its top; only a line past the first is a place to jump to. */
export const FIRST_LINE = 1;

/** The body of a file preview: documents, images, media, rendered Markdown/HTML or code. */
export function FileBody({
  s,
  d,
  source,
  viewRef,
}: {
  s: SessionView;
  d: FileDetail;
  source: boolean;
  viewRef?: Ref<ReviewHandle>;
}) {
  const t = useT();
  const target = useMemo(() => (d.line > FIRST_LINE ? { id: d.path, line: d.line } : null), [d.path, d.line]);
  const items = useMemo<ReviewItem[]>(
    () => (d.text != null ? [{ id: d.path, kind: 'file', path: d.path, text: d.text }] : []),
    [d.path, d.text],
  );
  if (d.loading) return <Empty>{t('file.loading')}</Empty>;
  if (d.error)
    return (
      <div className="p-4 text-sm text-destructive">
        {t('file.unable')}
        <pre className="mt-2 text-xs whitespace-pre-wrap">{d.error}</pre>
      </div>
    );
  if (d.problem) return <PreviewProblemNotice problem={d.problem} />;
  if (d.document) {
    if (d.document.kind === 'pdf')
      return (
        <PdfViewer
          sid={s.meta.id}
          path={d.path}
          doc={d.document}
          onReopen={() => reloadPreviewDetail(s.meta.id, d.path)}
        />
      );
    if (d.document.kind === 'docx') return <DocxViewer path={d.path} doc={d.document} />;
    return (
      <XlsxViewer
        key={d.document.docId}
        sid={s.meta.id}
        doc={d.document}
        onReopen={() => reloadPreviewDetail(s.meta.id, d.path)}
      />
    );
  }
  if (d.image !== undefined) {
    return d.image ? (
      <ZoomImage
        src={d.image}
        alt={fname(d.path)}
        className="min-h-0 flex-1 bg-[repeating-conic-gradient(var(--muted)_0_25%,transparent_0_50%)] bg-[length:20px_20px] p-4"
      />
    ) : (
      <Empty>{t('file.noImage')}</Empty>
    );
  }
  if (d.media !== undefined) {
    if (!d.media) return <Empty>{t('file.noMedia')}</Empty>;
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-4">
        {d.media.kind === 'video' ? (
          // A user-supplied file preview; captions are not available.
          // oxlint-disable-next-line jsx-a11y/media-has-caption
          <video key={d.path} src={d.media.src} controls className="max-h-full max-w-full" />
        ) : (
          // oxlint-disable-next-line jsx-a11y/media-has-caption
          <audio key={d.path} src={d.media.src} controls className="w-full max-w-md" />
        )}
      </div>
    );
  }
  if (d.text == null) return <Empty>{t('file.noPreview')}</Empty>;
  if (MARKDOWN_FILE.test(d.path) && !source) {
    return (
      <SelectableContent key={d.path} sid={s.meta.id} path={d.path} className="flex-1">
        <div className="p-4">
          <Markdown text={d.text} className="text-sm" />
        </div>
      </SelectableContent>
    );
  }
  if (HTML_FILE.test(d.path) && !source) {
    return <HtmlPreview key={d.path} sid={s.meta.id} path={d.path} html={d.text} title={fname(d.path)} />;
  }
  return (
    <ReviewCodeView
      key={d.path}
      ref={viewRef}
      sid={s.meta.id}
      className="flex-1"
      items={items}
      target={target}
      hideHeader
    />
  );
}

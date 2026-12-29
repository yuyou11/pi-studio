// Document handle ownership for file previews: opening a PDF/XLSX creates a host handle that
// must be released whenever its detail is replaced, discarded or its session is dropped.
import type { Detail, FileDetail, SessionView } from './types';

/** The preview document handle a detail holds, if any. */
export function previewDocId(detail: FileDetail | Detail | null | undefined): string | undefined {
  if (!detail || detail.type !== 'file') return undefined;
  const document = detail.document;
  return document && (document.kind === 'pdf' || document.kind === 'xlsx') ? document.docId : undefined;
}

/** Release one preview document handle; safe to call from outside a mounted window. */
export function closePreviewDoc(id: string, docId: string | undefined) {
  if (!docId) return;
  try {
    const bridge = typeof window === 'undefined' ? undefined : window.piDesktop;
    if (!bridge) return;
    void Promise.resolve(bridge.invoke('sessions:previewClose', id, docId)).catch(() => undefined);
  } catch {
    // The host closing right away makes the release moot.
  }
}

/** Release the handle on a detail that is being discarded. */
export function closePreviewDetail(id: string, detail: FileDetail | Detail | null | undefined) {
  closePreviewDoc(id, previewDocId(detail));
}

/** Release the previous document handle when a detail is replaced by one with a different handle. */
export function closeReplacedDoc(
  id: string,
  previous: FileDetail | Detail | null | undefined,
  next: FileDetail | Detail | null | undefined,
) {
  const old = previewDocId(previous);
  if (old && old !== previewDocId(next)) closePreviewDoc(id, old);
}

/** Every document handle currently referenced by a session's detail slots. */
export function sessionPreviewDocIds(session: SessionView | undefined): string[] {
  if (!session) return [];
  const ids = new Set<string>();
  const add = (detail: FileDetail | Detail | null | undefined) => {
    const docId = previewDocId(detail);
    if (docId) ids.add(docId);
  };
  add(session.detail);
  add(session.fileDetail);
  for (const resource of session.workspaceResources) if (resource.kind === 'file') add(resource.detail);
  return [...ids];
}

/** Release every document handle a session still holds (session removed or replayed away). */
export function closeSessionPreviewDocs(id: string, session: SessionView | undefined) {
  for (const docId of sessionPreviewDocIds(session)) closePreviewDoc(id, docId);
}

import { useEffect, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { LIMITS, formatMiB } from '@shared/attachments';
import { useT } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import { useDrafts } from '@/store/drafts';
import { importFiles } from './ComposerInput';

const hasFiles = (e: DragEvent<HTMLElement>) => [...e.dataTransfer.types].includes('Files');

/** The document drop mark shown over the conversation while files are dragged in. */
function DropFileIcon({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 1024 1024"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M0 0h1024v1024H0V0z" fill="#202425" opacity=".01" />
      <path
        d="M102.4 68.266667a34.133333 34.133333 0 0 1 34.133333-34.133334h750.933334a34.133333 34.133333 0 0 1 34.133333 34.133334v634.402133a34.133333 34.133333 0 0 1-10.001067 24.132267l-253.064533 253.064533a34.133333 34.133333 0 0 1-24.132267 10.001067H136.533333a34.133333 34.133333 0 0 1-34.133333-34.133334V68.266667z"
        fill="#11AA66"
      />
      <path
        d="M238.933333 238.933333a34.133333 34.133333 0 0 1 34.133334-34.133333h477.866666a34.133333 34.133333 0 1 1 0 68.266667H273.066667a34.133333 34.133333 0 0 1-34.133334-34.133334z m0 204.8a34.133333 34.133333 0 0 1 34.133334-34.133333h477.866666a34.133333 34.133333 0 1 1 0 68.266667H273.066667a34.133333 34.133333 0 0 1-34.133334-34.133334z m34.133334 170.666667a34.133333 34.133333 0 1 0 0 68.266667h204.8a34.133333 34.133333 0 1 0 0-68.266667H273.066667z"
        fill="#FFFFFF"
      />
      <path
        d="M648.533333 750.933333a34.133333 34.133333 0 0 1 34.133334-34.133333h230.7072a3.413333 3.413333 0 0 1 2.389333 5.802667l-261.393067 261.461333a3.413333 3.413333 0 0 1-5.8368-2.423467V750.933333z"
        fill="#FFAA44"
      />
    </svg>
  );
}

/**
 * Accepts OS file drops anywhere in the conversation pane. The overlay stays mounted so its blur
 * and opacity can animate in and out; internal drags (session rows, workspace tabs, personas)
 * carry no `Files` type and leave it alone.
 */
function FileDropZone({
  children,
  className,
  enabled = true,
}: {
  children: ReactNode;
  className?: string;
  enabled?: boolean;
}) {
  const t = useT();
  const active = useDrafts((st) => st.active);
  const sending = useDrafts((st) => (st.active ? !!st.drafts[st.active]?.sending : false));
  const accepts = enabled && !!active && !sending;
  const [over, setOver] = useState(false);
  const overlay = useRef<HTMLDivElement>(null);
  const warmed = useRef(false);

  // Chromium builds the backdrop layer and compiles the blur shader the first time the glass
  // paints. Show it once, imperceptibly, after mount so that first drag does not stutter; a drag
  // that starts first clears the warm-up and shows the glass with its normal transition.
  useEffect(() => {
    warmed.current = false;
  }, [enabled]);

  useEffect(() => {
    const el = overlay.current;
    if (!enabled || !el || over || warmed.current) return;
    let timer = window.setTimeout(() => {
      if (el.hasAttribute('data-open')) return;
      el.dataset.warm = '';
      timer = window.setTimeout(() => {
        el.dataset.warm = 'off';
        timer = window.setTimeout(() => {
          delete el.dataset.warm;
          warmed.current = true;
        }, 50);
      }, 50);
    }, 300);
    return () => {
      window.clearTimeout(timer);
      delete el.dataset.warm;
    };
  }, [enabled, over]);

  // A draft can lock (the message was sent) while a drag is still hovering.
  useEffect(() => {
    if (!accepts) setOver(false);
  }, [accepts]);

  // Leaving the window can skip the pane's own dragleave; drop/dragend/blur clear it too.
  useEffect(() => {
    if (!over) return;
    const onLeave = (e: globalThis.DragEvent) => {
      if (!e.relatedTarget) setOver(false);
    };
    const clear = () => setOver(false);
    window.addEventListener('dragleave', onLeave);
    window.addEventListener('drop', clear);
    window.addEventListener('dragend', clear);
    window.addEventListener('blur', clear);
    return () => {
      window.removeEventListener('dragleave', onLeave);
      window.removeEventListener('drop', clear);
      window.removeEventListener('dragend', clear);
      window.removeEventListener('blur', clear);
    };
  }, [over]);

  return (
    <div
      data-testid="file-drop-zone"
      className={cn('relative flex min-h-0 flex-1 flex-col', className)}
      onDragEnter={(e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        if (accepts) setOver(true);
      }}
      onDragOver={(e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        if (!accepts) {
          e.dataTransfer.dropEffect = 'none';
          return;
        }
        e.dataTransfer.dropEffect = 'copy';
        setOver(true);
      }}
      onDragLeave={(e) => {
        const next = e.relatedTarget as Node | null;
        if (next && e.currentTarget.contains(next)) return;
        setOver(false);
      }}
      onDrop={(e) => {
        if (!hasFiles(e)) return;
        // Always swallow the drop: an unhandled File drop would navigate the window to the file.
        e.preventDefault();
        setOver(false);
        const key = active;
        if (!accepts || !key) return;
        const files = [...e.dataTransfer.files];
        if (!files.length) return;
        void importFiles(key, files);
      }}
    >
      {children}
      <div
        ref={overlay}
        aria-hidden="true"
        data-testid="file-drop-overlay"
        data-open={over ? '' : undefined}
        className="file-drop-overlay pointer-events-none absolute inset-0 z-30 flex items-center justify-center"
      >
        <div className="drop-hint flex max-w-md flex-col items-center gap-2 px-6 text-center">
          <DropFileIcon className="mb-1 size-20 shrink-0" />
          <p className="text-xl font-medium">{t('drop.addFiles')}</p>
          <p className="text-sm text-muted-foreground">
            {t('drop.imageLimit', { n: LIMITS.count, size: formatMiB(LIMITS.imageBytes) })}
          </p>
        </div>
      </div>
    </div>
  );
}

export { FileDropZone };

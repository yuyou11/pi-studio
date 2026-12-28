// The card of files the model declared with `pidesk_present_files` in one turn. It is drawn once at the
// end of that turn, from the deliverables snapshotted onto its footer, so the card is in the same place
// no matter when the model called the tool.
import { memo, useState } from 'react';
import { FileBoxIcon, FolderOpenIcon } from 'lucide-react';
import { fdir, fname } from '@/lib/format';
import { useT } from '@/lib/i18n';
import { openFileRef, openLocalPath } from '@/store/actions';
import type { FileOutput } from '@/store/types';

/** Beyond this many deliverables the card folds the rest away. */
const MAX_INLINE_DELIVERABLES = 5;

const isAbsolutePath = (path: string) => /^(?:[A-Za-z]:[\\/]|[\\/])/.test(path);
const absolute = (cwd: string, path: string) => (isAbsolutePath(path) ? path : `${cwd.replace(/[\\/]+$/, '')}/${path}`);

export const Deliverables = memo(function Deliverables({ files, cwd }: { files: readonly FileOutput[]; cwd: string }) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  if (!files.length) return null;
  const initial = files.slice(0, MAX_INLINE_DELIVERABLES);
  const extra = files.slice(MAX_INLINE_DELIVERABLES);
  const renderFile = (file: FileOutput) => {
    const openable = absolute(cwd, file.path);
    return (
      <li key={file.path} className="flex items-center gap-1 rounded-md hover:bg-accent">
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-1.5 py-1 text-left"
          title={file.path}
          onClick={() => void (isAbsolutePath(file.path) ? openLocalPath(openable, 'folder') : openFileRef(file.path))}
        >
          <FileBoxIcon className="size-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-medium">{fname(file.path)}</span>
            <span className="block truncate text-xs text-muted-foreground">
              {file.description || fdir(file.path) || '.'}
            </span>
          </span>
        </button>
        <button
          type="button"
          className="shrink-0 rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
          title={t('thread.showInFolder')}
          aria-label={t('thread.showInFolder')}
          onClick={() => void openLocalPath(openable, 'folder')}
        >
          <FolderOpenIcon className="size-3.5" />
        </button>
      </li>
    );
  };
  return (
    <section data-deliverables className="rounded-xl surface-flat bg-card/60 px-3.5 py-2.5">
      <div className="mb-2 flex items-center gap-2 text-sm font-medium">
        <FileBoxIcon className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1">{t('thread.deliverables')}</span>
        <span className="shrink-0 text-xs font-normal text-muted-foreground tabular-nums">{files.length}</span>
        {!!extra.length && (
          <button
            type="button"
            className="shrink-0 text-xs font-normal text-muted-foreground hover:text-foreground"
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
          >
            {t(expanded ? 'thread.filesCollapse' : 'thread.filesShowAll')}
          </button>
        )}
      </div>
      <ul className="space-y-0.5">
        {initial.map(renderFile)}
        {!!extra.length && (
          <li className="list-none">
            <div
              className={
                expanded
                  ? 'grid grid-rows-[1fr] overflow-hidden transition-[grid-template-rows] duration-200 ease-out motion-reduce:transition-none'
                  : 'grid grid-rows-[0fr] overflow-hidden transition-[grid-template-rows] duration-200 ease-out motion-reduce:transition-none'
              }
            >
              <div className="min-h-0 overflow-hidden">
                <ul className="space-y-0.5">{extra.map(renderFile)}</ul>
              </div>
            </div>
          </li>
        )}
      </ul>
    </section>
  );
});

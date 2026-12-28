import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { createPortal } from 'react-dom';
import { ExternalLinkIcon, FolderOpenIcon } from 'lucide-react';
import { toast } from 'sonner';
import { workspaceHttpUrl } from '@shared/workspace-web';
import { useT } from '@/lib/i18n';
import { openConversationLink, openLocalPath, openSessionPath } from '@/store/actions';

type LinkMenuTarget =
  | { kind: 'url'; url: string }
  | { kind: 'path'; path: string }
  | { kind: 'file'; sid?: string; path: string };

interface LinkMenuState {
  x: number;
  y: number;
  target: LinkMenuTarget;
}

const MENU_MARGIN = 8;

function targetOf(node: EventTarget | null, sid?: string): LinkMenuTarget | null {
  if (!(node instanceof Element)) return null;
  const file = node.closest<HTMLElement>('[data-md-file]');
  if (file?.dataset.mdFile) {
    const ref = file.dataset.mdFile;
    const at = ref.lastIndexOf(':');
    return { kind: 'file', sid, path: at >= 0 ? ref.slice(0, at) : ref };
  }
  const path = node.closest<HTMLElement>('[data-md-path]');
  if (path?.dataset.mdPath) return { kind: 'path', path: path.dataset.mdPath };
  const link = node.closest<HTMLAnchorElement>('a[href]');
  const url = link && workspaceHttpUrl(link.getAttribute('href') ?? '');
  return url ? { kind: 'url', url } : null;
}

export function useMarkdownLinkMenu(sid?: string) {
  const [menu, setMenu] = useState<LinkMenuState | null>(null);
  const close = useCallback(() => setMenu(null), []);
  const onContextMenu = useCallback(
    (event: ReactMouseEvent<HTMLElement>) => {
      const target = targetOf(event.target, sid);
      if (!target) return;
      event.preventDefault();
      event.stopPropagation();
      setMenu({ x: event.clientX, y: event.clientY, target });
    },
    [sid],
  );
  return { menu, close, onContextMenu };
}

/** The right-click menu for links inside rendered Markdown, including cached snapshot HTML. */
export function MarkdownLinkMenu({ menu, onClose }: { menu: LinkMenuState | null; onClose: () => void }) {
  const t = useT();
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menu) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key === 'Tab') {
        onClose();
        return;
      }
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      const items = [...(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
      if (!items.length) return;
      event.preventDefault();
      const current = items.indexOf(document.activeElement as HTMLElement);
      const next =
        current < 0
          ? event.key === 'ArrowDown'
            ? 0
            : items.length - 1
          : event.key === 'ArrowDown'
            ? (current + 1) % items.length
            : (current - 1 + items.length) % items.length;
      items[next]?.focus();
    };
    const onScroll = () => onClose();
    const onResize = () => onClose();
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
    window.addEventListener('blur', onScroll);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('blur', onScroll);
    };
  }, [menu, onClose]);

  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!menu || !el) return;
    const rect = el.getBoundingClientRect();
    el.style.left = `${Math.max(MENU_MARGIN, Math.min(menu.x, window.innerWidth - rect.width - MENU_MARGIN))}px`;
    el.style.top = `${Math.max(MENU_MARGIN, Math.min(menu.y, window.innerHeight - rect.height - MENU_MARGIN))}px`;
    el.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
  }, [menu]);

  if (!menu) return null;

  const openDefault = () => {
    if (menu.target.kind === 'url') {
      void openConversationLink(menu.target.url, undefined, true).catch(() => toast.error(t('md.openLinkFailed')));
    } else if (menu.target.kind === 'path') {
      void openLocalPath(menu.target.path, 'default');
    } else {
      void openSessionPath(menu.target.sid, menu.target.path, false);
    }
  };
  const openFolder = () => {
    if (menu.target.kind === 'path') void openLocalPath(menu.target.path, 'folder');
    else if (menu.target.kind === 'file') void openSessionPath(menu.target.sid, menu.target.path, true);
  };
  const itemClass =
    'flex w-full cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm outline-hidden select-none hover:bg-accent focus:bg-accent focus:text-accent-foreground';

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      tabIndex={-1}
      aria-label={t('md.linkActions')}
      className="fixed z-50 min-w-44 rounded-md border bg-popover p-1 text-popover-foreground shadow-md"
      style={{ left: menu.x, top: menu.y }}
      onContextMenu={(event) => event.preventDefault()}
    >
      <button
        type="button"
        role="menuitem"
        className={itemClass}
        onClick={() => {
          onClose();
          openDefault();
        }}
      >
        <ExternalLinkIcon className="size-4 shrink-0 text-muted-foreground" />
        {t('md.openDefault')}
      </button>
      {menu.target.kind !== 'url' && (
        <button
          type="button"
          role="menuitem"
          className={itemClass}
          onClick={() => {
            onClose();
            openFolder();
          }}
        >
          <FolderOpenIcon className="size-4 shrink-0 text-muted-foreground" />
          {t('md.openFolder')}
        </button>
      )}
    </div>,
    document.body,
  );
}

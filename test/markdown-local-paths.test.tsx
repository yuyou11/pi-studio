// @vitest-environment jsdom
import './renderer-dom';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { invoke } from './renderer-dom';

const { MarkdownBlocks } = await import('@/components/common/Markdown');

const path = '/home/shark/输出/报告.md';
const openCalls = () => invoke.mock.calls.filter(([channel]) => channel === 'app:openLocalPath');
const pathLinks = (container: HTMLElement) =>
  [...container.querySelectorAll('button')].filter((button) => button.title.includes('Ctrl+click'));
const pathLink = (container: HTMLElement) => pathLinks(container)[0]!;

describe('local paths in replies', () => {
  it('links an absolute path in prose', () => {
    const r = render(<MarkdownBlocks text={`已保存到 ${path}，可以打开。`} />);
    expect(pathLink(r.container).textContent).toBe(path);
    expect(pathLink(r.container).title).toContain('Ctrl+click');
    r.unmount();
  });

  it('opens the containing folder on a plain click', async () => {
    const r = render(<MarkdownBlocks text={`见 ${path}。`} />);
    fireEvent.click(pathLink(r.container));
    await waitFor(() => expect(openCalls()).toEqual([['app:openLocalPath', path, 'folder']]));
    r.unmount();
  });

  it('asks the system how to open it on Ctrl+click', async () => {
    const r = render(<MarkdownBlocks text={`见 ${path}。`} />);
    fireEvent.click(pathLink(r.container), { ctrlKey: true });
    await waitFor(() => expect(openCalls()).toEqual([['app:openLocalPath', path, 'with']]));
    r.unmount();
  });

  it('offers default-app and containing-folder actions on right-click', async () => {
    const r = render(<MarkdownBlocks text={`见 ${path}。`} />);
    fireEvent.contextMenu(pathLink(r.container), { clientX: 40, clientY: 40 });
    expect(screen.getByRole('menu', { name: 'Link actions' })).toBeTruthy();

    fireEvent.click(screen.getByRole('menuitem', { name: 'Open with default app' }));
    await waitFor(() => expect(openCalls()).toEqual([['app:openLocalPath', path, 'default']]));
    expect(screen.queryByRole('menu')).toBeNull();

    fireEvent.contextMenu(pathLink(r.container), { clientX: 40, clientY: 40 });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Open containing folder' }));
    await waitFor(() =>
      expect(openCalls()).toEqual([
        ['app:openLocalPath', path, 'default'],
        ['app:openLocalPath', path, 'folder'],
      ]),
    );
    r.unmount();
  });

  it('offers system actions on a right-clicked file reference', async () => {
    const r = render(<MarkdownBlocks text="见 /home/shark/out/a.md:12 这一行。" sessionId="s1" />);
    const viewerLink = [...r.container.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('/home/shark/out/a.md'),
    );
    expect(viewerLink).toBeTruthy();
    fireEvent.contextMenu(viewerLink!, { clientX: 40, clientY: 40 });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Open with default app' }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('sessions:openPath', 's1', '/home/shark/out/a.md', false));
    r.unmount();
  });

  it('opens a right-clicked URL in the system browser', async () => {
    const r = render(<MarkdownBlocks text="见 https://example.com/a.png" />);
    fireEvent.contextMenu(r.container.querySelector('a')!, { clientX: 40, clientY: 40 });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Open with default app' }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('app:openExternal', 'https://example.com/a.png'));
    r.unmount();
  });

  it('links an absolute path written as inline code', () => {
    const r = render(<MarkdownBlocks text={`临时文件在 \`${path}\` 里。`} />);
    expect(pathLink(r.container).textContent).toBe(path);
    r.unmount();
  });

  it('links ~ paths and Windows drive paths', () => {
    const r = render(<MarkdownBlocks text={'下载好了：~/Downloads/报告.pdf，另外是 C:\\Users\\me\\a.txt'} />);
    expect(pathLinks(r.container)).toHaveLength(2);
    r.unmount();
  });

  it('leaves URLs, relative names and code fences alone', () => {
    const r = render(
      <MarkdownBlocks text={'见 https://example.com/a.png 和 example.com/b.png，以及\n\n```\n/home/shark/a.md\n```'} />,
    );
    expect(pathLinks(r.container)).toHaveLength(0);
    expect(r.container.querySelector('a')?.getAttribute('href')).toBe('https://example.com/a.png');
    r.unmount();
  });

  it('leaves path:line references to the file viewer', async () => {
    const r = render(<MarkdownBlocks text={'改的是 /home/shark/out/a.md:12 这一行。'} />);
    expect(pathLinks(r.container)).toHaveLength(0);
    const viewerLink = [...r.container.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('/home/shark/out/a.md'),
    );
    expect(viewerLink).toBeTruthy();
    fireEvent.click(viewerLink!);
    await waitFor(() => expect(openCalls()).toEqual([]));
    r.unmount();
  });

  it('keeps a Markdown link label while opening its absolute file target at the line', async () => {
    const r = render(<MarkdownBlocks text={`见 [报告](${path}:12)。`} sessionId="s1" />);
    const link = r.container.querySelector<HTMLButtonElement>('button[data-md-file]');
    expect(link?.textContent).toBe('报告');
    expect(link?.dataset.mdFile).toBe(`${path}:12`);
    expect(r.container.querySelector('a[href]')).toBeNull();
    fireEvent.contextMenu(link!, { clientX: 40, clientY: 40 });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Open with default app' }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('sessions:openPath', 's1', path, false));
    r.unmount();
  });

  it('opens a Markdown file link without a line from the top', () => {
    const r = render(<MarkdownBlocks text={`见 [报告](${path})。`} sessionId="s1" />);
    const link = r.container.querySelector<HTMLButtonElement>('button[data-md-file]');
    expect(link?.textContent).toBe('报告');
    expect(link?.dataset.mdFile).toBe(`${path}:0`);
    r.unmount();
  });

  it('opens a Markdown file target that contains an encoded space', () => {
    const r = render(
      <MarkdownBlocks
        text={'见 [截图](/home/shark/输出/%E5%B1%8F%E5%B9%95%20%E6%88%AA%E5%9B%BE.png)。'}
        sessionId="s1"
      />,
    );
    const link = r.container.querySelector<HTMLButtonElement>('button[data-md-file]');
    expect(link?.textContent).toBe('截图');
    expect(link?.dataset.mdFile).toBe('/home/shark/输出/屏幕 截图.png:0');
    r.unmount();
  });
});

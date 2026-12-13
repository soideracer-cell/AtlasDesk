import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { BoardState } from '@atlasdesk/shared';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import type { NoteActions } from '../api/use-board.js';
import { beginWrite, installDesktopCloseStatus } from '../desktop-close.js';
import { MarkdownPreview } from './MarkdownPreview.js';
import { NoteEditor, type EditorTarget } from './NoteEditor.js';

afterEach(cleanup);

const needsDialogShim = typeof HTMLDialogElement.prototype.showModal !== 'function';
beforeAll(() => {
  if (!needsDialogShim) return;
  // jsdom lacks the modal API. Playwright covers native dialog behavior.
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.open = true;
      },
    },
    close: {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.open = false;
      },
    },
  });
});
afterAll(() => {
  if (!needsDialogShim) return;
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'close');
});

const node = {
  id: '123e4567-e89b-42d3-a456-426614174001',
  contentId: '123e4567-e89b-42d3-a456-426614174002',
  kind: 'markdown' as const,
  x: 30,
  y: 20,
  width: 320,
  height: 220,
  zoneId: null,
};
const board: BoardState = {
  schemaVersion: 1,
  boardId: '123e4567-e89b-42d3-a456-426614174000',
  revision: 0,
  nodes: [node],
  zones: [],
};

function boardActions(overrides: Partial<NoteActions> = {}): NoteActions {
  return {
    createMarkdown: vi.fn().mockResolvedValue({ kind: 'saved', revision: 1 }),
    loadMarkdown: vi.fn().mockResolvedValue({ contentId: node.contentId, markdown: '最初内容' }),
    updateMarkdown: vi.fn().mockResolvedValue({ kind: 'saved', revision: 1 }),
    deleteNode: vi.fn().mockResolvedValue({ kind: 'saved', revision: 1 }),
    loadNoteVersions: vi.fn().mockResolvedValue({ revision: 0, items: [] }),
    loadNoteVersion: vi.fn(),
    restoreNoteVersion: vi.fn(),
    ...overrides,
  };
}

it('renders Markdown without raw HTML, images or non-HTTP links', () => {
  const { container } = render(
    <MarkdownPreview
      text={[
        '# 显示的标题',
        '',
        '<section>原始 HTML 文本</section>',
        '',
        '![外部图片](https://example.test/asset.png)',
        '',
        '[网页](https://example.test/note) [邮件](mailto:test@example.test) [相对路径](/internal)',
      ].join('\n')}
    />,
  );
  expect(screen.getByRole('heading', { name: '显示的标题' })).toBeTruthy();
  expect(screen.queryByText('原始 HTML 文本')).toBeNull();
  expect(container.querySelector('img, section')).toBeNull();
  expect(screen.getAllByRole('link')).toHaveLength(1);
  expect(screen.getByRole('link', { name: '网页' }).getAttribute('rel')).toBe(
    'noopener noreferrer',
  );
  expect(screen.getByRole('link', { name: '网页' }).getAttribute('href')).toBe(
    'https://example.test/note',
  );
});

it('reports native close safety without saving or discarding a draft', async () => {
  const uninstall = installDesktopCloseStatus();
  const status = () => window.atlasDeskCloseStatus?.();
  const close = vi.fn();
  const target: EditorTarget = {
    kind: 'create',
    id: node.id,
    position: { x: 30, y: 20 },
    revision: 0,
  };
  let conflict!: () => void;
  const actions = boardActions({
    createMarkdown: () =>
      new Promise((resolve) => {
        conflict = () => resolve({ kind: 'conflict', revision: 1 });
      }),
  });
  try {
    expect(status()).toBe('ready');
    const view = render(
      <NoteEditor target={target} board={board} actions={actions} close={close} />,
    );
    fireEvent.click(screen.getByRole('button', { name: '分栏' }));
    const source = screen.getByLabelText<HTMLTextAreaElement>('Markdown 原文');
    fireEvent.change(source, { target: { value: '草稿' } });
    expect(status()).toBe('editing');
    fireEvent.click(screen.getByRole('button', { name: '保存便签' }));
    expect(status()).toBe('busy');
    conflict();
    await screen.findByRole('alert');
    expect(status()).toBe('editing');
    expect(source.value).toBe('草稿');
    expect(close).not.toHaveBeenCalled();
    const finishImport = beginWrite();
    const finishUpload = beginWrite();
    view.unmount();
    finishUpload();
    expect(status()).toBe('busy');
    finishImport();
    expect(status()).toBe('ready');
  } finally {
    uninstall();
  }
  expect(status()).toBeUndefined();
});

it('updates preview while typing and persists only after explicit Save', async () => {
  const actor = userEvent.setup();
  const actions = boardActions();
  const close = vi.fn();
  const target: EditorTarget = {
    kind: 'create',
    id: node.id,
    position: { x: 30, y: 20 },
    revision: 0,
  };
  render(<NoteEditor target={target} board={board} actions={actions} close={close} />);
  fireEvent.click(screen.getByRole('button', { name: '分栏' }));
  fireEvent.change(screen.getByLabelText('Markdown 原文'), { target: { value: '# 今天' } });
  expect(
    within(screen.getByRole('region', { name: '实时预览' })).getByRole('heading', { name: '今天' }),
  ).toBeTruthy();
  expect(actions.createMarkdown).not.toHaveBeenCalled();
  await actor.click(screen.getByRole('button', { name: '保存便签' }));
  expect(actions.createMarkdown).toHaveBeenCalledWith({
    id: node.id,
    x: 30,
    y: 20,
    markdown: '# 今天',
    expectedRevision: 0,
  });
  expect(close).toHaveBeenCalledOnce();
});

it('preserves the draft on conflict and requires comparing the new note before saving over it', async () => {
  const actor = userEvent.setup();
  const currentId = '123e4567-e89b-42d3-a456-426614174099';
  const updateMarkdown = vi
    .fn()
    .mockResolvedValueOnce({ kind: 'conflict', revision: 1 })
    .mockResolvedValueOnce({ kind: 'saved', revision: 2 });
  const loadMarkdown = vi.fn((_, contentId: string) =>
    Promise.resolve({
      contentId,
      markdown: contentId === currentId ? '其他窗口的内容' : '最初内容',
    }),
  );
  const actions = boardActions({ updateMarkdown, loadMarkdown });
  const target: EditorTarget = { kind: 'edit', node, revision: 0 };
  const close = vi.fn();
  const view = render(<NoteEditor target={target} board={board} actions={actions} close={close} />);
  await actor.click(screen.getByRole('button', { name: '源码' }));
  const source = await screen.findByLabelText<HTMLTextAreaElement>('Markdown 原文');
  fireEvent.change(source, { target: { value: '我的草稿' } });
  await actor.click(screen.getByRole('button', { name: '保存便签' }));
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(source.value).toBe('我的草稿');
  expect(screen.queryByRole('button', { name: '保存草稿到当前版本' })).toBeNull();
  view.rerender(
    <NoteEditor
      target={target}
      board={{ ...board, revision: 1, nodes: [{ ...node, contentId: currentId }] }}
      actions={actions}
      close={close}
    />,
  );
  await actor.click(screen.getByRole('button', { name: '查看最新原文' }));
  expect((await screen.findByLabelText('最新原文')).textContent).toBe('其他窗口的内容');
  expect(source.value).toBe('我的草稿');
  await actor.click(screen.getByRole('button', { name: '保存草稿到当前版本' }));
  expect(updateMarkdown.mock.calls).toEqual([
    [node.id, { markdown: '我的草稿', expectedRevision: 0 }],
    [node.id, { markdown: '我的草稿', expectedRevision: 1 }],
  ]);
  expect(close).toHaveBeenCalledOnce();
});

import { MAX_LINK_TITLE_LENGTH, parseCardUrl } from '@atlasdesk/shared';
import { useRef, useState, type FormEvent, type ReactNode, type Ref } from 'react';
import type { CanvasMode } from './interaction-mode.js';
import { usePopupDismissal } from '../workspace/use-popup-dismissal.js';

export function CanvasToolbar({
  children,
  mode,
  changeMode,
  shareControlHost,
  organizeTrigger,
  disabled,
  drawingZone,
  selecting,
  toggleSelection,
  snap,
  addFiles,
  addLink,
  importBookmarks,
  newMarkdown,
  drawZone,
  groupZones,
  arrangeBoard,
  toggleSnap,
  retryIcons,
}: {
  children: ReactNode;
  mode: CanvasMode;
  changeMode: (mode: CanvasMode) => void;
  shareControlHost: (host: HTMLDivElement | null) => void;
  organizeTrigger: Ref<HTMLButtonElement>;
  disabled: boolean;
  drawingZone: boolean;
  selecting: boolean;
  toggleSelection: () => void;
  snap: boolean;
  addFiles: (files: File[]) => void;
  importBookmarks: (file: File) => void;
  addLink: (url: string, title?: string) => void;
  newMarkdown: () => void;
  drawZone: () => void;
  groupZones: () => void;
  arrangeBoard: () => void;
  toggleSnap: () => void;
  retryIcons?: () => void;
}) {
  const [menu, setMenu] = useState<'import' | 'link' | 'organize' | null>(null);
  const bookmarkPicker = useRef<HTMLInputElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const anchor = usePopupDismissal(menu !== null, () => setMenu(null));
  const importOpen = menu === 'import' || menu === 'link';

  function submitLink(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled) return;
    const data = new FormData(event.currentTarget);
    const url = String(data.get('url') ?? '').trim();
    if (!parseCardUrl(url)) {
      const field = event.currentTarget.querySelector<HTMLInputElement>('input[name="url"]');
      field?.setCustomValidity('请输入有效的 HTTP 或 HTTPS 网址。');
      field?.reportValidity();
      return;
    }
    setMenu(null);
    addLink(url, String(data.get('title') ?? '').trim() || undefined);
  }

  return (
    <div className="workspace-toolbar" role="group" aria-label="画布工具栏">
      {children}
      <div className="canvas-mode-switch" role="group" aria-label="画布交互模式">
        <button
          type="button"
          title="编辑模式 (V)"
          aria-label="编辑模式"
          aria-keyshortcuts="V"
          aria-pressed={mode === 'edit'}
          onClick={() => changeMode('edit')}
        >
          <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor">
            <path d="M5 3l15 10-7 1-3 7L5 3z" strokeLinejoin="round" strokeWidth="1.7" />
          </svg>
        </button>
        <button
          type="button"
          title="浏览模式 (H)，按住空格临时平移"
          aria-label="浏览模式"
          aria-keyshortcuts="H"
          aria-pressed={mode === 'browse'}
          onClick={() => changeMode('browse')}
        >
          <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor">
            <path
              d="M8 13V6a1.5 1.5 0 0 1 3 0v5-7a1.5 1.5 0 0 1 3 0v7-5a1.5 1.5 0 0 1 3 0v6-3a1.5 1.5 0 0 1 3 0v5c0 5-2 8-6 8-3 0-5-1-7-4l-3-4a1.5 1.5 0 0 1 2-2l2 1z"
              strokeLinejoin="round"
              strokeWidth="1.6"
            />
          </svg>
        </button>
      </div>
      <button
        type="button"
        aria-pressed={selecting}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && selecting) toggleSelection();
        }}
        onClick={toggleSelection}
        disabled={disabled}
      >
        框选
      </button>
      <div className="workspace-action" ref={importOpen ? anchor : undefined}>
        <button
          type="button"
          className="workspace-primary"
          aria-expanded={importOpen}
          onClick={() => setMenu(importOpen ? null : 'import')}
          disabled={disabled}
        >
          <span aria-hidden="true">＋</span> 导入
        </button>
        <input
          ref={picker}
          type="file"
          multiple
          hidden
          onChange={(event) => {
            const files = Array.from(event.currentTarget.files ?? []);
            event.currentTarget.value = '';
            if (files.length) addFiles(files);
          }}
        />
        <input
          ref={bookmarkPicker}
          aria-label="书签 HTML 文件"
          type="file"
          accept=".html,.htm"
          hidden
          onChange={(e) => {
            const file = e.currentTarget.files?.[0];
            e.currentTarget.value = '';
            if (file) importBookmarks(file);
          }}
        />
        {menu === 'import' && (
          <div className="workspace-popup workspace-menu" role="group" aria-label="导入选项">
            <button
              type="button"
              onClick={() => {
                setMenu(null);
                picker.current?.click();
              }}
            >
              导入文件
            </button>
            <button type="button" onClick={() => setMenu('link')}>
              添加网址
            </button>
            <button
              type="button"
              onClick={() => {
                setMenu(null);
                bookmarkPicker.current?.click();
              }}
            >
              导入 HTML 书签
            </button>
            {retryIcons && (
              <button
                type="button"
                onClick={() => {
                  setMenu(null);
                  retryIcons();
                }}
              >
                补全图标
              </button>
            )}
          </div>
        )}
        {menu === 'link' && (
          <form
            className="workspace-popup workspace-form"
            onSubmit={submitLink}
            data-desktop-editing
          >
            <label>
              网址
              <input
                name="url"
                type="url"
                placeholder="https://"
                maxLength={2048}
                required
                autoFocus
                onInput={(event) => event.currentTarget.setCustomValidity('')}
              />
            </label>
            <label>
              自定义标题 <span>可选</span>
              <input name="title" maxLength={MAX_LINK_TITLE_LENGTH} />
            </label>
            <button type="submit" className="workspace-primary" disabled={disabled}>
              添加网址
            </button>
          </form>
        )}
      </div>
      <div className="workspace-action" ref={menu === 'organize' ? anchor : undefined}>
        <button
          type="button"
          ref={organizeTrigger}
          aria-expanded={menu === 'organize'}
          onClick={() => setMenu(menu === 'organize' ? null : 'organize')}
        >
          整理 <span className="workspace-chevron" aria-hidden="true" />
        </button>
        {menu === 'organize' && (
          <div className="workspace-popup workspace-menu" role="group" aria-label="整理选项">
            <button
              type="button"
              disabled={disabled}
              onClick={() => {
                setMenu(null);
                arrangeBoard();
              }}
            >
              整板整理
            </button>
            <button
              type="button"
              disabled={disabled}
              onClick={() => {
                setMenu(null);
                groupZones();
              }}
            >
              分区编组
            </button>
            <button
              type="button"
              disabled={disabled || mode === 'browse'}
              title={mode === 'browse' ? '新建分区需切到编辑模式 (V)' : undefined}
              aria-pressed={drawingZone}
              onClick={() => {
                setMenu(null);
                drawZone();
              }}
            >
              新建分区
            </button>
            <button
              type="button"
              aria-pressed={snap}
              title="邻卡边缘和中心优先于网格，拖动时按住 Alt 可暂停吸附"
              onClick={() => {
                toggleSnap();
                setMenu(null);
              }}
            >
              网格对齐
              {snap && <span aria-hidden="true">✓</span>}
            </button>
            <div
              className="workspace-share-command"
              ref={shareControlHost}
              onClickCapture={() => setMenu(null)}
            />
          </div>
        )}
      </div>
      <button type="button" disabled={disabled} onClick={newMarkdown}>
        新建便签
      </button>
    </div>
  );
}

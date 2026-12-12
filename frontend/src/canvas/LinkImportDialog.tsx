import {
  classifyUrls,
  MAX_LINK_BATCH,
  MAX_LINK_TITLE_LENGTH,
  type BoardState,
  type LinkBatch,
  type Point,
} from '@atlasdesk/shared';
import { useEffect, useRef } from 'react';

type Link = LinkBatch['links'][number];
export type PendingLinks = {
  links: Link[];
  position?: { point: Point; zoneId?: string };
  revision: number;
};

export async function bookmarks(file: File): Promise<Link[]> {
  if (file.size > 8 * 1024 * 1024) throw new Error('书签文件超过 8 MiB。');
  // Template contents stay inert. Never insert the imported markup into the page.
  const template = document.createElement('template');
  template.innerHTML = await file.text();
  const entries = template.content.querySelectorAll('a[href]');
  if (!entries.length) throw new Error('没有找到书签网址。');
  if (entries.length > MAX_LINK_BATCH)
    throw new Error(`一次最多导入 ${MAX_LINK_BATCH} 条书签，请分批导入。`);
  return Array.from(entries, (a) => ({
    url: a.getAttribute('href')!.trim(),
    title: a.textContent.trim().slice(0, MAX_LINK_TITLE_LENGTH) || undefined,
  }));
}

export function LinkImportDialog({
  pending,
  board,
  close,
  locate,
  accept,
}: {
  pending: PendingLinks;
  board: BoardState;
  close: () => void;
  locate: (id: string) => void;
  accept: (links: Link[], skipped: number, failed: number) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  const { links, revision } = pending;
  const matches = classifyUrls(
    board.nodes,
    links.map((l) => l.url),
  );
  const fresh = links.filter((_, i) => matches[i]!.kind === 'new');
  const valid = links.filter((_, i) => matches[i]!.kind !== 'invalid');
  const failed = links.length - valid.length;
  const duplicates = valid.length - fresh.length;
  const stale = revision !== board.revision;
  return (
    <dialog
      ref={dialog}
      className="selection-dialog tag-dialog url-review"
      aria-label="核对网址"
      onCancel={close}
    >
      <header>
        <h2>{links.length === 1 && duplicates ? '网址已存在' : '核对网址'}</h2>
        <button type="button" onClick={close}>
          取消
        </button>
      </header>
      <p>
        新网址 {fresh.length} · 重复 {duplicates} · 无效 {failed}
      </p>
      <ol>
        {links.map(({ title, url }, i) => {
          const match = matches[i]!;
          return (
            <li key={i}>
              {title && <strong>{title}</strong>}
              <div>{url}</div>
              {match.kind === 'existing' ? (
                <button type="button" onClick={() => locate(match.nodeId)}>
                  定位已有卡片
                </button>
              ) : match.kind === 'batch' ? (
                `与本批第 ${match.index + 1} 条重复`
              ) : match.kind === 'invalid' ? (
                '无效或不受支持的网址'
              ) : (
                '可添加'
              )}
            </li>
          );
        })}
      </ol>
      {stale ? (
        <p role="alert">画布已更新，请重新导入。</p>
      ) : (
        <div className="tag-options">
          <button type="button" onClick={() => accept(fresh, duplicates, failed)}>
            {duplicates ? (fresh.length ? '跳过重复并添加新网址' : '跳过') : '添加有效网址'}
          </button>
          {!!duplicates && (
            <button type="button" onClick={() => accept(valid, 0, failed)}>
              仍然添加{links.length > 1 ? '全部有效网址' : ''}
            </button>
          )}
        </div>
      )}
    </dialog>
  );
}

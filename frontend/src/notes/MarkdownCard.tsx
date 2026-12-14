import { markdownFileName, type MarkdownCardPreview, type MarkdownNode } from '@atlasdesk/shared';
import { memo, useEffect, useState } from 'react';
import type { BoardActions } from '../api/use-board.js';
type LoadResult = { body: boolean; contentId: string; preview: MarkdownCardPreview | null };

export const MarkdownCard = memo(function MarkdownCard({
  node,
  load,
  loadBody,
  edit,
  reveal,
  rename,
  remove,
}: {
  node: MarkdownNode;
  load: BoardActions['loadMarkdownPreview'];
  loadBody?: BoardActions['loadMarkdown'];
  edit: (node: MarkdownNode) => void;
  reveal: (id: string) => Promise<void>;
  rename: (node: MarkdownNode) => void;
  remove: (id: string) => void;
}) {
  const [result, setResult] = useState<LoadResult | null>(null);
  const { id, contentId } = node;
  useEffect(() => {
    const abort = new AbortController();
    const request = loadBody
      ? loadBody(id, contentId, abort.signal).then(({ contentId, markdown }) => ({
          contentId,
          title: null,
          excerpt: markdown,
        }))
      : load(id, abort.signal);
    void request.then(
      (response) => {
        if (!abort.signal.aborted && response.contentId === contentId) {
          setResult({ body: !!loadBody, contentId, preview: response });
        }
      },
      () => {
        if (!abort.signal.aborted) setResult({ body: !!loadBody, contentId, preview: null });
      },
    );
    return () => abort.abort();
  }, [id, contentId, load, loadBody]);

  const preview =
    result?.contentId === contentId && result.body === !!loadBody ? result.preview : undefined;
  return (
    <>
      <div className="note-card-heading">
        <span className="card-kind-mark" aria-hidden="true">
          MD
        </span>
        <span className="managed-file-name" title={markdownFileName(node)}>
          {markdownFileName(node)}
        </span>
        <button type="button" onClick={() => void reveal(node.id)} aria-label="在资源管理器中显示">
          文件夹
        </button>
        <button type="button" onClick={() => rename(node)}>
          改名
        </button>
        <button type="button" onClick={() => remove(node.id)} aria-label="删除便签">
          删除
        </button>
        <button type="button" onClick={() => edit(node)}>
          编辑
        </button>
      </div>
      {loadBody && preview?.excerpt ? (
        <div className="note-card-body" tabIndex={0} aria-label="便签正文">
          {preview.excerpt}
        </div>
      ) : preview && (preview.title || preview.excerpt) ? (
        <div className="note-card-preview">
          <h2>{preview.title ?? markdownFileName(node)}</h2>
          {preview.excerpt && <p>{preview.excerpt}</p>}
        </div>
      ) : (
        <p className="note-card-message">
          {preview === undefined ? '正在加载便签' : preview === null ? '便签读取失败' : '空白便签'}
        </p>
      )}
    </>
  );
});

import { markdownFileName, type MarkdownNode } from '@atlasdesk/shared';
import { memo, useEffect, useState } from 'react';
import type { BoardActions } from '../api/use-board.js';
import { MarkdownPreview } from './MarkdownPreview.js';

type LoadResult = { contentId: string; text: string | null };

export const MarkdownCard = memo(function MarkdownCard({
  node,
  load,
  edit,
  exportNote,
}: {
  node: MarkdownNode;
  load: BoardActions['loadMarkdown'];
  edit: (node: MarkdownNode) => void;
  exportNote: (id: string) => void;
}) {
  const [result, setResult] = useState<LoadResult | null>(null);
  const { id, contentId } = node;
  useEffect(() => {
    const abort = new AbortController();
    void load(id, contentId, abort.signal).then(
      (response) => {
        if (!abort.signal.aborted && response.contentId === contentId) {
          setResult({ contentId, text: response.markdown });
        }
      },
      () => {
        if (!abort.signal.aborted) setResult({ contentId, text: null });
      },
    );
    return () => abort.abort();
  }, [id, contentId, load]);

  const text = result?.contentId === contentId ? result.text : undefined;
  return (
    <>
      <div className="note-card-heading">
        <span className="managed-file-name" title={markdownFileName(node)}>
          {markdownFileName(node)}
        </span>
        <button type="button" onClick={() => exportNote(node.id)}>
          导出 MD
        </button>
        <button type="button" onClick={() => edit(node)}>
          编辑
        </button>
      </div>
      {text ? (
        <MarkdownPreview text={text} />
      ) : (
        <p className="note-card-message">
          {text === undefined ? '正在加载便签' : text === null ? '便签读取失败' : '空白便签'}
        </p>
      )}
    </>
  );
});

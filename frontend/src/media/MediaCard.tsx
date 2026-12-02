import { parseCardUrl, type ImageNode, type LinkNode } from '@atlasdesk/shared';
import { memo, useEffect, useState } from 'react';
import type { BoardActions } from '../api/use-board.js';

const AssetImage = memo(function AssetImage({
  assetId,
  load,
  alt,
}: {
  assetId: string;
  load: BoardActions['loadAsset'];
  alt: string;
}) {
  const [result, setResult] = useState<{ id: string; src: string | null } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    let objectUrl: string | undefined;
    void load(assetId, controller.signal).then(
      (blob) => {
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        setResult({ id: assetId, src: objectUrl });
      },
      () => {
        if (!controller.signal.aborted) setResult({ id: assetId, src: null });
      },
    );
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [assetId, load]);

  const src = result?.id === assetId ? result.src : undefined;
  if (src) return <img src={src} alt={alt} draggable={false} />;
  return alt ? (
    <p className="note-card-message">{src === null ? '无法读取图片' : '正在加载图片'}</p>
  ) : null;
});

export const MediaCard = memo(function MediaCard({
  node,
  load,
  refresh,
}: {
  node: ImageNode | LinkNode;
  load: BoardActions['loadAsset'];
  refresh: (id: string) => void;
}) {
  if (node.kind === 'image')
    return <AssetImage assetId={node.asset.id} load={load} alt="画布图片" />;

  const url = parseCardUrl(node.url);
  const domain = url ? new URL(url).hostname : '网址不可用';
  return (
    <>
      <div className="link-card-main">
        <span className="link-card-icon" aria-hidden="true">
          {domain.slice(0, 1).toUpperCase()}
          {node.favicon && <AssetImage assetId={node.favicon.id} load={load} alt="" />}
        </span>
        {url ? (
          <a href={url} target="_blank" rel="noopener noreferrer">
            {node.title ?? domain}
          </a>
        ) : (
          <span>{domain}</span>
        )}
      </div>
      <div className="link-card-footer">
        {node.title && url && <span>{domain}</span>}
        <button type="button" onClick={() => refresh(node.id)} aria-label="刷新网页预览">
          刷新预览
        </button>
      </div>
    </>
  );
});

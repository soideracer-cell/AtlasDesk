import {
  imageFileName,
  parseCardUrl,
  type FileNode,
  type ImageNode,
  type LinkNode,
} from '@atlasdesk/shared';
import { memo, useEffect, useState } from 'react';
import type { BoardActions } from '../api/use-board.js';

const AssetImage = memo(function AssetImage({
  assetId,
  load,
  alt,
  fallback,
}: {
  assetId: string;
  load: BoardActions['loadAsset'];
  alt: string;
  fallback?: string;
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
  ) : (
    (fallback ?? null)
  );
});

export const LinkBadge = memo(function LinkBadge({
  node,
  load,
}: {
  node: LinkNode;
  load: BoardActions['loadAsset'];
}) {
  const site = new URL(node.url).hostname.replace(/^www\./, '');
  const initial = site.slice(0, 1).toUpperCase();
  return (
    <span className="canvas-link-mark" aria-hidden="true">
      {node.favicon ? (
        <AssetImage assetId={node.favicon.id} load={load} alt="" fallback={initial} />
      ) : (
        initial
      )}
    </span>
  );
});

function FileCard({
  node,
  load,
  reveal,
  remove,
}: {
  node: FileNode;
  load: BoardActions['loadAsset'];
  reveal: BoardActions['revealFile'];
  remove: (id: string, kind: 'link' | 'file') => void;
}) {
  const [status, setStatus] = useState<'ready' | 'loading' | 'revealing'>('ready');
  const [failure, setFailure] = useState('');

  async function download() {
    setStatus('loading');
    setFailure('');
    try {
      const blob = await load(node.asset.id, AbortSignal.timeout(30_000));
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = node.name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      setFailure('下载失败，请重试。');
    } finally {
      setStatus('ready');
    }
  }

  async function openExplorer() {
    setStatus('revealing');
    setFailure('');
    try {
      await reveal(node.id);
    } catch {
      setFailure('无法在资源管理器中显示文件。');
    } finally {
      setStatus('ready');
    }
  }

  return (
    <>
      <div className="link-card-main">
        <span className="file-card-name" title={node.name}>
          {node.name}
        </span>
        <span className="file-card-size">{node.bytes.toLocaleString('zh-CN')} 字节</span>
      </div>
      {failure && (
        <span className="file-card-error" role="alert">
          {failure}
        </span>
      )}
      <div className="link-card-footer">
        <button type="button" onClick={() => void download()} disabled={status !== 'ready'}>
          {status === 'loading' ? '正在下载' : '下载文件'}
        </button>
        <button type="button" onClick={() => void openExplorer()} disabled={status !== 'ready'}>
          {status === 'revealing' ? '正在打开…' : '在资源管理器中显示'}
        </button>
        <button
          className="media-delete"
          type="button"
          aria-label="删除文件附件"
          onClick={() => remove(node.id, 'file')}
          disabled={status !== 'ready'}
        >
          删除
        </button>
      </div>
    </>
  );
}

export const MediaCard = memo(function MediaCard({
  node,
  load,
  reveal,
  remove,
  exportImage,
  refresh,
  previewing,
}: {
  node: ImageNode | LinkNode | FileNode;
  load: BoardActions['loadAsset'];
  reveal: BoardActions['revealFile'];
  remove: (id: string, kind: 'link' | 'file' | 'image') => void;
  exportImage: (id: string) => void;
  refresh: (id: string) => void;
  previewing: boolean;
}) {
  if (node.kind === 'image') {
    const name = node.name ?? imageFileName(node);
    return (
      <>
        <div className="canvas-image-content">
          <AssetImage assetId={node.asset.id} load={load} alt="画布图片" />
        </div>
        <div className="canvas-image-actions">
          <span className="managed-file-name" title={name}>
            {name}
          </span>
          <button type="button" onClick={() => exportImage(node.id)}>
            导出图片
          </button>
          <button
            className="media-delete"
            type="button"
            aria-label="删除图片"
            onClick={() => remove(node.id, 'image')}
          >
            删除
          </button>
        </div>
      </>
    );
  }
  if (node.kind === 'file')
    return <FileCard node={node} load={load} reveal={reveal} remove={remove} />;

  const url = parseCardUrl(node.url);
  const parsed = url ? new URL(url) : undefined;
  const domain = parsed?.hostname ?? '网址不可用';
  const site = domain.replace(/^www\./, '');
  const title = node.title ?? domain;
  const pathname = parsed?.pathname;
  const caption =
    node.description ?? (node.title ? domain : pathname && pathname !== '/' ? pathname : '');
  const tone =
    Array.from(site).reduce(
      (hash, letter) => (Math.imul(hash, 31) + letter.charCodeAt(0)) >>> 0,
      0,
    ) % 4;
  const hasPreview = Boolean(node.title || node.description || node.favicon);
  const previewLabel = hasPreview ? '刷新网页预览' : '获取网页预览';

  return (
    <div className="web-card" data-tone={tone} data-compact={node.height < 130}>
      <span className="web-card-icon" aria-hidden="true">
        {node.favicon ? (
          <AssetImage
            assetId={node.favicon.id}
            load={load}
            alt=""
            fallback={site.slice(0, 1).toUpperCase()}
          />
        ) : (
          site.slice(0, 1).toUpperCase()
        )}
      </span>
      <div className="web-card-copy">
        {url ? (
          <a
            className="web-card-title"
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            title={title}
          >
            <span>{title}</span>
            <span aria-hidden="true">↗</span>
          </a>
        ) : (
          <span className="web-card-title">{domain}</span>
        )}
        {caption && (
          <p className="web-card-caption" title={caption}>
            {caption}
          </p>
        )}
      </div>
      <div className="web-card-actions">
        <span className="web-card-origin">
          {node.description ? domain : parsed?.protocol === 'https:' ? 'HTTPS' : ''}
        </span>
        <div className="web-card-controls">
          {url && (
            <button
              type="button"
              onClick={() => refresh(node.id)}
              aria-label={previewLabel}
              title="从网站获取公开的标题、简介和图标"
              disabled={previewing}
            >
              <span aria-hidden="true">{hasPreview ? '↻' : '✦'}</span>
              {previewing ? '获取中…' : hasPreview ? '刷新预览' : '获取预览'}
            </button>
          )}
          <button
            className="media-delete"
            type="button"
            aria-label="删除网页卡片"
            onClick={() => remove(node.id, 'link')}
            disabled={previewing}
          >
            删除
          </button>
        </div>
      </div>
    </div>
  );
});

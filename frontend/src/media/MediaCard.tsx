import {
  attachmentPreviewKind,
  fileDisplayName,
  imageFileName,
  linkTitles,
  parseCardUrl,
  type FileNode,
  type ImageNode,
  type LinkNode,
} from '@atlasdesk/shared';
import { memo, useCallback, useEffect, useState, type ReactNode } from 'react';
import type { BoardActions } from '../api/use-board.js';

const AssetImage = memo(function AssetImage({
  assetId,
  load,
  alt,
  fallback,
}: {
  assetId: string;
  load: (id: string, signal: AbortSignal) => Promise<Blob | null>;
  alt: string;
  fallback?: ReactNode;
}) {
  const [result, setResult] = useState<{ id: string; src: string | null } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    let objectUrl: string | undefined;
    void load(assetId, controller.signal).then(
      (blob) => {
        if (controller.signal.aborted) return;
        if (blob) objectUrl = URL.createObjectURL(blob);
        setResult({ id: assetId, src: objectUrl ?? null });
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
  if (fallback !== undefined) return fallback;
  return alt ? (
    <p className="note-card-message">{src === null ? '无法读取图片' : '正在加载图片'}</p>
  ) : null;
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
  loadPreview,
  reveal,
  editFileName,
  openAttachment,
  remove,
}: {
  node: FileNode;
  loadPreview: BoardActions['loadAttachmentPreview'];
  reveal: (id: string) => Promise<void>;
  editFileName: (node: FileNode | ImageNode) => void;
  openAttachment: (id: string) => void;
  remove: (id: string, kind: 'link' | 'file') => void;
}) {
  const [status, setStatus] = useState<'ready' | 'revealing'>('ready');
  const [failure, setFailure] = useState('');
  const loadThumbnail = useCallback(
    (assetId: string, signal: AbortSignal) => loadPreview(node.id, assetId, signal),
    [loadPreview, node.id],
  );
  const kind = attachmentPreviewKind(node.name);
  const formatBadge = (
    <span className="card-kind-mark" aria-hidden="true">
      {/\.([a-z0-9]{1,5})$/i.exec(node.name)?.[1]?.toUpperCase() ?? '文件'}
    </span>
  );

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
        {kind ? (
          <span className="file-preview-media">
            <AssetImage
              assetId={node.asset.id}
              load={loadThumbnail}
              alt={kind === 'pdf' ? 'PDF 首页缩略图' : '电子书封面'}
              fallback={formatBadge}
            />
          </span>
        ) : (
          formatBadge
        )}
        <div className="file-card-info">
          <span className="file-card-name" title={fileDisplayName(node)}>
            {fileDisplayName(node)}
          </span>
          <span className="file-card-size" title={node.name}>
            {node.displayName && `${node.name} · `}
            {node.bytes.toLocaleString('zh-CN')} 字节
          </span>
        </div>
      </div>
      {failure && (
        <span className="file-card-error" role="alert">
          {failure}
        </span>
      )}
      <div className="link-card-footer">
        <button type="button" onClick={() => openAttachment(node.id)} disabled={status !== 'ready'}>
          打开
        </button>
        <button type="button" onClick={() => editFileName(node)} disabled={status !== 'ready'}>
          改名
        </button>
        <button
          type="button"
          onClick={() => void openExplorer()}
          disabled={status !== 'ready'}
          aria-label="在资源管理器中显示"
          title="在资源管理器中选中托管文件"
        >
          {status === 'revealing' ? '打开中…' : '文件夹'}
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
  loadPreview,
  reveal,
  remove,
  refresh,
  editLinkTitle,
  editFileName,
  openAttachment,
  previewing,
}: {
  node: ImageNode | LinkNode | FileNode;
  load: BoardActions['loadAsset'];
  loadPreview: BoardActions['loadAttachmentPreview'];
  reveal: (id: string) => Promise<void>;
  remove: (id: string, kind: 'link' | 'file' | 'image') => void;
  refresh: (id: string) => void;
  editLinkTitle: (node: LinkNode) => void;
  editFileName: (node: FileNode | ImageNode) => void;
  openAttachment: (id: string) => void;
  previewing: boolean;
}) {
  if (node.kind === 'image') {
    const name = fileDisplayName(node);
    return (
      <>
        <div className="canvas-image-content">
          <AssetImage assetId={node.asset.id} load={load} alt="画布图片" />
        </div>
        <div className="canvas-image-actions">
          <span
            className="managed-file-name"
            title={node.displayName ? `原文件名：${node.name ?? imageFileName(node)}` : name}
          >
            {name}
          </span>
          <button type="button" onClick={() => openAttachment(node.id)}>
            打开
          </button>
          <button
            type="button"
            onClick={() => void reveal(node.id)}
            aria-label="在资源管理器中显示"
          >
            文件夹
          </button>
          <button type="button" onClick={() => editFileName(node)}>
            改名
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
    return (
      <FileCard
        node={node}
        loadPreview={loadPreview}
        reveal={reveal}
        editFileName={editFileName}
        openAttachment={openAttachment}
        remove={remove}
      />
    );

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
  const { page, legacy } = linkTitles(node);
  const hasPreview = Boolean(page || legacy || node.description || node.favicon);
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
            draggable={false}
            target="_blank"
            rel="noopener noreferrer"
            title={node.originalUrl ? `${title}\n原始网址：${node.originalUrl}` : title}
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
            type="button"
            aria-label="网址标题与摘要"
            onClick={() => editLinkTitle(node)}
            disabled={previewing}
          >
            标题
          </button>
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

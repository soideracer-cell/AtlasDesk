import {
  dragPosition,
  decodeMarkdown,
  GRID_SIZE,
  IMAGE_NODE_SIZE,
  importFileKind,
  intersects,
  LINK_NODE_SIZE,
  MARKDOWN_NODE_SIZE,
  MAX_MARKDOWN_BYTES,
  parseCardUrl,
  screenToWorld,
  snapToGrid,
  visibleWorld,
  zoomAt,
  type BoardState,
  type Camera,
  type CanvasNode,
  type MarkdownNode,
  type Point,
  type Zone,
} from '@atlasdesk/shared';
import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import type { BoardActions, SaveResult } from '../api/use-board.js';
import { LinkBadge, MediaCard } from '../media/MediaCard.js';
import { MarkdownCard } from '../notes/MarkdownCard.js';
import { NoteEditor, type EditorTarget } from '../notes/NoteEditor.js';
import {
  arrangementFor,
  findDropZone,
  plus,
  translateZone,
  type DragIntent,
} from './arrangement.js';

type Gesture =
  | { kind: 'pan'; pointerId: number; anchor: Point }
  | {
      kind: 'drag';
      pointerId: number;
      anchor: Point;
      start: Point;
      item: CanvasNode | Zone;
      origin: Point;
      revision: number;
    };

type PendingMove = { move: DragIntent; result: SaveResult | null };
type RemovableMedia = 'link' | 'file' | 'image';
const snapPreference = 'atlasdesk.grid-snap';
const isMarkdown = (file: File) => importFileKind(file.name) === 'markdown';
const isImage = (file: File) =>
  file.type.startsWith('image/') || importFileKind(file.name) === 'image';

interface CanvasProps {
  board: BoardState;
  actions: BoardActions;
}

const initialCamera: Camera = { offset: { x: 0, y: 0 }, zoom: 1 };
const nodeLabels = { markdown: 'Markdown 便签', image: '图片', link: '网站卡片', file: '文件附件' };

function localPoint(
  event: Pick<PointerEvent | WheelEvent, 'clientX' | 'clientY'>,
  element: HTMLElement,
): Point {
  const bounds = element.getBoundingClientRect();
  return { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
}

function displayedPosition(element: HTMLElement, node: Point): Point {
  const transform = getComputedStyle(element).transform;
  if (transform === 'none') return node;
  const matrix = new DOMMatrixReadOnly(transform);
  return { x: matrix.m41, y: matrix.m42 };
}

export function Canvas({ board, actions }: CanvasProps) {
  const viewport = useRef<HTMLDivElement>(null);
  const workingCamera = useRef(initialCamera);
  const dragPoint = useRef<DragIntent | null>(null);
  const gesture = useRef<Gesture | null>(null);
  const frame = useRef<number | null>(null);
  const [camera, setCamera] = useState(initialCamera);
  const [drag, setDrag] = useState<DragIntent | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [pending, setPending] = useState<PendingMove | null>(null);
  const [editor, setEditor] = useState<EditorTarget | null>(null);
  const mediaRunning = useRef(false);
  const [mediaBusy, setMediaBusy] = useState(false);
  const [mediaMessage, setMediaMessage] = useState('');
  const [previewingId, setPreviewingId] = useState<string | null>(null);
  const [zoneName, setZoneName] = useState<string | null>(null);
  const [snap, setSnap] = useState(() => {
    try {
      return localStorage.getItem(snapPreference) === '1';
    } catch {
      return false;
    }
  });

  const waiting =
    pending && (pending.result?.kind !== 'saved' || pending.result.revision > board.revision)
      ? pending
      : null;
  const preview = drag ?? waiting?.move;
  const groupPreview =
    preview?.kind === 'zone' ? translateZone(board, preview.id, preview.delta) : undefined;
  const movingNode =
    drag?.kind === 'node' ? board.nodes.find((node) => node.id === drag.id) : undefined;
  const candidateZone =
    movingNode && drag?.kind === 'node'
      ? findDropZone(board.zones, movingNode, drag.position)
      : null;

  const editMarkdown = useCallback(
    (node: MarkdownNode) => {
      if (!waiting && !mediaRunning.current)
        setEditor({ kind: 'edit', node, revision: board.revision });
    },
    [board.revision, waiting],
  );

  function newMarkdown() {
    if (mediaRunning.current) return;
    const center = { x: size.width / 2, y: size.height / 2 };
    const position = placement(center, MARKDOWN_NODE_SIZE);
    setEditor({ kind: 'create', id: crypto.randomUUID(), position, revision: board.revision });
  }

  const runMedia = useCallback(
    async (job: () => Promise<string>) => {
      if (waiting || editor || gesture.current || mediaRunning.current) return;
      mediaRunning.current = true;
      setMediaBusy(true);
      setMediaMessage('');
      try {
        setMediaMessage(await job());
      } finally {
        mediaRunning.current = false;
        setMediaBusy(false);
      }
    },
    [editor, waiting],
  );

  function placement(point: Point, size: { width: number; height: number }) {
    const position = dragPosition(point, workingCamera.current, {
      x: size.width / 2,
      y: size.height / 2,
    });
    return snap ? snapToGrid(position) : position;
  }

  function addLink(url: string, point: Point) {
    const meta = {
      ...placement(point, LINK_NODE_SIZE),
      id: crypto.randomUUID(),
      expectedRevision: board.revision,
    };
    void runMedia(async () => {
      const saved = await actions.createLink({ ...meta, url });
      return saved.kind === 'saved' ? '' : mediaError(saved);
    });
  }

  function addFiles(files: File[], point: Point) {
    const supported = files.filter((file) => isMarkdown(file) || isImage(file));
    const scale = workingCamera.current.zoom;
    void runMedia(async () => {
      if (!supported.length) return '请选择 Markdown 或 PNG、JPEG、WebP 图片。';
      let expectedRevision = board.revision;
      for (const [index, file] of supported.entries()) {
        const markdownFile = isMarkdown(file);
        const position = placement(
          {
            x: point.x + (index % 3) * (IMAGE_NODE_SIZE.width + GRID_SIZE) * scale,
            y: point.y + Math.floor(index / 3) * (IMAGE_NODE_SIZE.height + GRID_SIZE) * scale,
          },
          markdownFile ? MARKDOWN_NODE_SIZE : IMAGE_NODE_SIZE,
        );
        const meta = { ...position, id: crypto.randomUUID(), expectedRevision };
        let saved: SaveResult;
        if (markdownFile) {
          if (file.size > MAX_MARKDOWN_BYTES) return `${file.name} 超过 128 KiB。`;
          let markdown: string;
          try {
            markdown = decodeMarkdown(new Uint8Array(await file.arrayBuffer()));
          } catch {
            return `无法读取 ${file.name}，请确认文件采用 UTF-8 编码。`;
          }
          saved = await actions.createMarkdown({ ...meta, markdown, name: file.name });
        } else {
          saved = await actions.createImage(meta, file);
        }
        if (saved.kind !== 'saved') return mediaError(saved);
        expectedRevision = saved.revision;
      }
      return files.length > supported.length ? '已导入支持的文件，其余文件格式不受支持。' : '';
    });
  }

  const refreshLink = useCallback(
    (id: string) => {
      void runMedia(async () => {
        setPreviewingId(id);
        try {
          return previewMessage(await actions.refreshLink(id, board.revision, true), true);
        } finally {
          setPreviewingId(null);
        }
      });
    },
    [actions, board.revision, runMedia],
  );

  const deleteMedia = useCallback(
    (id: string, kind: RemovableMedia) => {
      void runMedia(async () => {
        const label = nodeLabels[kind];
        if (!window.confirm(`要从画布移除这张${label}吗？`)) return '';
        const result = await actions.deleteNode(id, board.revision);
        if (result.kind === 'saved') return '';
        return result.kind === 'conflict' ? '画布已有更新，请重试删除。' : result.message;
      });
    },
    [actions, board.revision, runMedia],
  );

  const exportNode = useCallback(
    (id: string) => {
      void runMedia(async () => {
        try {
          const file = await actions.exportNode(id);
          return `已导出到 exports/${file.name}`;
        } catch {
          return '导出失败，请稍后重试。';
        }
      });
    },
    [actions, runMedia],
  );

  function onPaste(event: ReactClipboardEvent<HTMLDivElement>) {
    if (
      event.target instanceof HTMLElement &&
      event.target.closest('input, textarea, [contenteditable="true"]')
    )
      return;
    const file = Array.from(event.clipboardData.files).find((file) =>
      file.type.startsWith('image/'),
    );
    const url = file ? undefined : parseCardUrl(event.clipboardData.getData('text/plain').trim());
    if (!file && !url) return;
    event.preventDefault();
    const center = { x: size.width / 2, y: size.height / 2 };
    if (file) addFiles([file], center);
    else if (url) addLink(url, center);
  }

  function onDrop(event: ReactDragEvent<HTMLDivElement>) {
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    const files = Array.from(event.dataTransfer.files);
    if (files.length) addFiles(files, localPoint(event, event.currentTarget));
  }

  const paint = useCallback(() => {
    if (frame.current !== null) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = null;
      setCamera(workingCamera.current);
      setDrag(dragPoint.current);
    });
  }, []);

  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setSize({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
    observer.observe(element);

    function wheel(event: WheelEvent) {
      if (!element) return;
      event.preventDefault();
      if (gesture.current) return;
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? element.clientHeight : 1;
      const current = workingCamera.current;
      workingCamera.current = zoomAt(
        current,
        localPoint(event, element),
        current.zoom * Math.exp(-event.deltaY * unit * 0.002),
      );
      paint();
    }
    element.addEventListener('wheel', wheel, { passive: false });
    return () => {
      observer.disconnect();
      element.removeEventListener('wheel', wheel);
      if (frame.current !== null) cancelAnimationFrame(frame.current);
      frame.current = null;
    };
  }, [paint]);

  function onPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (!event.isPrimary || (event.button !== 0 && event.button !== 1) || gesture.current) return;
    const element = event.target instanceof Element ? event.target : null;
    const zoneHandle = element?.closest<HTMLElement>('[data-zone-handle]');
    if (event.button === 0 && element?.closest('button, a') && !zoneHandle) return;
    event.currentTarget.focus({ preventScroll: true });
    const target = element?.closest<HTMLElement>('[data-node-id]');
    const node =
      event.button === 0 ? board.nodes.find(({ id }) => id === target?.dataset.nodeId) : null;
    const zone =
      event.button === 0 && zoneHandle
        ? board.zones.find(({ id }) => id === zoneHandle.dataset.zoneHandle)
        : undefined;
    const item = node ?? zone;
    const capture = (node ? target : zoneHandle) ?? event.currentTarget;
    const point = localPoint(event, event.currentTarget);
    const current = workingCamera.current;
    if (item) {
      if (waiting || mediaRunning.current) return;
      const world = screenToWorld(point, current);
      const position = node ? displayedPosition(capture, node) : item;
      gesture.current = {
        kind: 'drag',
        pointerId: event.pointerId,
        item,
        origin: position,
        revision: board.revision,
        start: point,
        anchor: { x: world.x - position.x, y: world.y - position.y },
      };
      dragPoint.current = node
        ? { kind: 'node', id: node.id, position }
        : { kind: 'zone', id: item.id, delta: { x: 0, y: 0 } };
      paint();
    } else {
      gesture.current = {
        kind: 'pan',
        pointerId: event.pointerId,
        anchor: { x: point.x - current.offset.x, y: point.y - current.offset.y },
      };
    }
    capture.setPointerCapture(event.pointerId);
    event.preventDefault();
  }

  function updatePointer(event: ReactPointerEvent<HTMLDivElement>, active: Gesture) {
    const point = localPoint(event, event.currentTarget);
    if (active.kind === 'pan') {
      workingCamera.current = {
        ...workingCamera.current,
        offset: { x: point.x - active.anchor.x, y: point.y - active.anchor.y },
      };
    } else {
      const raw = dragPosition(point, workingCamera.current, active.anchor);
      const position = snap ? snapToGrid(raw) : raw;
      dragPoint.current =
        'kind' in active.item
          ? { kind: 'node', id: active.item.id, position }
          : {
              kind: 'zone',
              id: active.item.id,
              delta: { x: position.x - active.origin.x, y: position.y - active.origin.y },
            };
    }
    paint();
  }

  function onPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    const active = gesture.current;
    if (active?.pointerId === event.pointerId) updatePointer(event, active);
  }

  async function commit(move: DragIntent, revision: number) {
    const request = arrangementFor(board, move, revision);
    if (!request) return;
    setPending({ move, result: null });
    const result = await actions.saveArrangement(request);
    setPending({ move, result });
  }

  function onPointerUp(event: ReactPointerEvent<HTMLDivElement>) {
    const active = gesture.current;
    if (active?.pointerId !== event.pointerId) return;
    updatePointer(event, active);
    const move = dragPoint.current;
    clearGesture();
    if (active.kind === 'drag' && move) {
      const end = localPoint(event, event.currentTarget);
      const distance = Math.hypot(end.x - active.start.x, end.y - active.start.y);
      if (distance > 2) void commit(move, active.revision);
    }
  }

  function clearGesture() {
    gesture.current = null;
    dragPoint.current = null;
    setDrag(null);
  }

  function onPointerCancel(event: ReactPointerEvent<HTMLDivElement>) {
    if (gesture.current?.pointerId === event.pointerId) clearGesture();
  }

  function setZoom(factor: number) {
    if (gesture.current) return;
    const current = workingCamera.current;
    workingCamera.current = zoomAt(
      current,
      { x: size.width / 2, y: size.height / 2 },
      current.zoom * factor,
    );
    paint();
  }

  const world = visibleWorld(camera, size);
  const gridSize = GRID_SIZE * (camera.zoom < 0.35 ? 4 : 1) * camera.zoom;
  const conflict = waiting?.result?.kind === 'conflict' ? waiting.result : null;
  const failure = waiting?.result?.kind === 'failed' ? waiting.result : null;
  const canRetry =
    waiting &&
    (waiting.move.kind === 'node' ? board.nodes : board.zones).some(
      ({ id }) => id === waiting.move.id,
    );

  function createZone(name: string) {
    const title = name.trim();
    if (!title) return;
    const position = placement(
      { x: size.width / 2, y: size.height / 2 },
      { width: 480, height: 320 },
    );
    void runMedia(async () => {
      const result = await actions.saveArrangement({
        expectedRevision: board.revision,
        zoneOps: [
          {
            op: 'upsert',
            zone: { id: crypto.randomUUID(), title, ...position, width: 480, height: 320 },
          },
        ],
        moves: [],
      });
      if (result.kind === 'saved') setZoneName(null);
      return result.kind === 'saved' ? '' : mediaError(result);
    });
  }

  return (
    <div className="canvas-frame">
      <div
        className="canvas-viewport"
        data-snap={snap}
        aria-label="画布"
        role="region"
        tabIndex={0}
        ref={viewport}
        onPaste={onPaste}
        onDragOver={(event) => {
          if (event.dataTransfer.types.includes('Files')) {
            event.preventDefault();
            event.dataTransfer.dropEffect = 'copy';
          }
        }}
        onDrop={onDrop}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onLostPointerCapture={onPointerCancel}
        style={{
          backgroundSize: `${gridSize}px ${gridSize}px`,
          backgroundPosition: `${camera.offset.x % gridSize}px ${camera.offset.y % gridSize}px`,
        }}
      >
        <div
          className="canvas-world"
          style={{
            transform: `translate(${camera.offset.x}px, ${camera.offset.y}px) scale(${camera.zoom})`,
          }}
        >
          {board.zones
            .map((zone) =>
              groupPreview?.zone.id === zone.id
                ? { ...zone, ...plus(zone, groupPreview.delta) }
                : zone,
            )
            .filter((zone) => zone.id === groupPreview?.zone.id || intersects(zone, world))
            .map((zone) => (
              <div
                key={zone.id}
                className="canvas-zone"
                role="group"
                aria-label={zone.title}
                data-drop-target={candidateZone === zone.id}
                style={{ left: zone.x, top: zone.y, width: zone.width, height: zone.height }}
              >
                <button
                  type="button"
                  className="zone-handle"
                  data-zone-handle={zone.id}
                  aria-label={`移动分区 ${zone.title}`}
                  onKeyDown={(event) => {
                    const step = {
                      ArrowUp: { x: 0, y: -GRID_SIZE },
                      ArrowDown: { x: 0, y: GRID_SIZE },
                      ArrowLeft: { x: -GRID_SIZE, y: 0 },
                      ArrowRight: { x: GRID_SIZE, y: 0 },
                    }[event.key];
                    if (!step || waiting || mediaRunning.current || gesture.current) return;
                    event.preventDefault();
                    void commit({ kind: 'zone', id: zone.id, delta: step }, board.revision);
                  }}
                >
                  {zone.title}
                </button>
              </div>
            ))}
          {board.nodes.map((node) => {
            const override =
              preview?.kind === 'node' && preview.id === node.id
                ? preview.position
                : groupPreview && node.zoneId === groupPreview.zone.id
                  ? plus(node, groupPreview.delta)
                  : undefined;
            const editing = editor?.kind === 'edit' && editor.node.id === node.id;
            const visible = intersects(node, world);
            if (!editing && !override && !visible) return null;
            return (
              <NodeCard
                key={node.id}
                node={node}
                x={override?.x ?? node.x}
                y={override?.y ?? node.y}
                direct={!!override || !visible}
                simple={camera.zoom < 0.35}
                loadMarkdown={actions.loadMarkdown}
                editMarkdown={editMarkdown}
                loadAsset={actions.loadAsset}
                revealFile={actions.revealFile}
                deleteMedia={deleteMedia}
                exportNode={exportNode}
                refreshLink={refreshLink}
                previewing={previewingId === node.id}
              />
            );
          })}
        </div>
        {board.nodes.length === 0 && (
          <p className="canvas-empty">拖入 Markdown 或图片，也可粘贴图片和网址</p>
        )}
      </div>

      <div className="canvas-create">
        <button
          type="button"
          className="note-primary"
          disabled={!!waiting || mediaBusy}
          onClick={newMarkdown}
        >
          新建便签
        </button>
      </div>

      <div className="canvas-tools" aria-label="缩放控制">
        <button
          type="button"
          disabled={!!waiting || mediaBusy}
          onClick={() => setZoneName(zoneName === null ? '' : null)}
        >
          新建分区
        </button>
        <button
          type="button"
          aria-label="缩小"
          onClick={() => setZoom(0.8)}
          disabled={camera.zoom <= 0.1}
        >
          −
        </button>
        <output aria-label="当前缩放">{Math.round(camera.zoom * 100)}%</output>
        <button
          type="button"
          aria-label="放大"
          onClick={() => setZoom(1.25)}
          disabled={camera.zoom >= 4}
        >
          +
        </button>
        <button
          type="button"
          onClick={() => {
            if (!gesture.current) {
              workingCamera.current = initialCamera;
              paint();
            }
          }}
        >
          复位
        </button>
        <button
          type="button"
          aria-pressed={snap}
          onClick={() => {
            const next = !snap;
            setSnap(next);
            try {
              localStorage.setItem(snapPreference, next ? '1' : '0');
            } catch {
              /* The current tab still works. */
            }
          }}
        >
          网格对齐
        </button>
      </div>
      {zoneName !== null && (
        <form
          className="zone-form"
          onSubmit={(event) => {
            event.preventDefault();
            createZone(zoneName);
          }}
        >
          <label>
            分区名称{' '}
            <input
              value={zoneName}
              maxLength={80}
              onChange={(event) => setZoneName(event.target.value)}
            />
          </label>
          <button type="submit" disabled={!zoneName.trim() || mediaBusy || !!waiting}>
            创建分区
          </button>
          <button type="button" onClick={() => setZoneName(null)}>
            取消
          </button>
        </form>
      )}

      {waiting && (
        <div className="canvas-message" role="status">
          {conflict
            ? '画布已被其他窗口更新，拖拽位置仍保留。'
            : (failure?.message ?? '正在确认保存…')}
          {(conflict || failure) && (
            <button type="button" onClick={() => setPending(null)}>
              放弃移动
            </button>
          )}
          {conflict && (
            <button
              type="button"
              disabled={board.revision < conflict.revision || !canRetry}
              onClick={() => {
                void commit(waiting.move, board.revision);
              }}
            >
              按当前位置重试
            </button>
          )}
        </div>
      )}
      {!waiting && (mediaBusy || mediaMessage) && (
        <div className="canvas-message" role="status">
          {mediaBusy ? '正在处理导入或预览…' : mediaMessage}
          {!mediaBusy && (
            <button type="button" onClick={() => setMediaMessage('')}>
              关闭提示
            </button>
          )}
        </div>
      )}
      {editor && (
        <NoteEditor board={board} target={editor} actions={actions} close={() => setEditor(null)} />
      )}
    </div>
  );
}

const NodeCard = memo(function NodeCard({
  node,
  x,
  y,
  direct,
  simple,
  loadMarkdown,
  editMarkdown,
  loadAsset,
  revealFile,
  deleteMedia,
  exportNode,
  refreshLink,
  previewing,
}: {
  node: CanvasNode;
  x: number;
  y: number;
  direct: boolean;
  simple: boolean;
  loadMarkdown: BoardActions['loadMarkdown'];
  editMarkdown: (node: MarkdownNode) => void;
  loadAsset: BoardActions['loadAsset'];
  revealFile: BoardActions['revealFile'];
  deleteMedia: (id: string, kind: RemovableMedia) => void;
  exportNode: (id: string) => void;
  refreshLink: (id: string) => void;
  previewing: boolean;
}) {
  const label =
    node.kind === 'file' || (node.kind === 'markdown' && node.name)
      ? node.name
      : node.kind === 'link' && node.title
        ? node.title
        : nodeLabels[node.kind];
  return (
    <article
      aria-label={label}
      className={`canvas-node canvas-node-${node.kind}`}
      data-node-id={node.id}
      data-zone-id={node.zoneId ?? undefined}
      data-appearance={node.kind === 'markdown' ? (node.appearance ?? 'paper') : undefined}
      data-direct={direct}
      data-simple={simple}
      style={{ width: node.width, height: node.height, transform: `translate(${x}px, ${y}px)` }}
      onDoubleClick={(event) => {
        const element = event.target instanceof Element ? event.target : null;
        if (node.kind === 'markdown' && !element?.closest('a, button')) editMarkdown(node);
      }}
    >
      {node.kind === 'markdown' && !simple ? (
        <MarkdownCard node={node} load={loadMarkdown} edit={editMarkdown} exportNote={exportNode} />
      ) : node.kind !== 'markdown' && !simple ? (
        <MediaCard
          node={node}
          load={loadAsset}
          reveal={revealFile}
          remove={deleteMedia}
          exportImage={exportNode}
          refresh={refreshLink}
          previewing={previewing}
        />
      ) : simple && node.kind === 'link' ? (
        <LinkBadge node={node} load={loadAsset} />
      ) : (
        label
      )}
    </article>
  );
});

function mediaError(result: Exclude<SaveResult, { kind: 'saved' }>) {
  return result.kind === 'conflict' ? '画布已有更新，请重试导入。' : result.message;
}

function previewMessage(result: SaveResult, requested: boolean) {
  if (result.kind !== 'saved') return '链接已保留，可以重试网页预览。';
  if (result.outcome === 'unavailable') return '无法获取网页预览，链接仍可使用。';
  if (result.outcome === 'unchanged' && requested) return '预览已是当前版本。';
  return '';
}

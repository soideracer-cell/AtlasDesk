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
  worldToScreen,
  zoomAt,
  type BoardState,
  type Camera,
  type CanvasNode,
  type MarkdownNode,
  type Point,
  type Rect,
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
  zoneMembers,
  zonePlacement,
  zoneRemoval,
  type DragIntent,
} from './arrangement.js';
import { drawZone, resizeZone, zoneHandles, type ZoneEdge } from './zone-geometry.js';

type Gesture =
  | { kind: 'pan'; pointerId: number; anchor: Point }
  | { kind: 'draw-zone'; pointerId: number; anchor: Point; start: Point }
  | {
      kind: 'resize-zone';
      pointerId: number;
      id: string;
      edge: ZoneEdge;
      anchor: Point;
      start: Point;
      revision: number;
    }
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
  const draftBox = useRef<Rect | null>(null);
  const zoneNameInput = useRef<HTMLInputElement>(null);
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
  const [drawingZone, setDrawingZone] = useState(false);
  const [dragBox, setDragBox] = useState<Rect | null>(null);
  const [zoneDraft, setZoneDraft] = useState<Rect | null>(null);
  const [selectedZoneId, setSelectedZoneId] = useState<string | null>(null);
  const [confirmZoneRemoval, setConfirmZoneRemoval] = useState(false);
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
  const selectedZone = board.zones.find(({ id }) => id === selectedZoneId);
  const resizePreview =
    preview?.kind === 'resize-zone' ? board.zones.find(({ id }) => id === preview.id) : undefined;
  const resizedBounds =
    preview?.kind === 'resize-zone' && resizePreview
      ? resizeZone(resizePreview, preview.edge, preview.delta, preview.snap)
      : undefined;
  const drawnBounds = dragBox ?? zoneDraft;
  const editedBounds = drawnBounds ?? resizedBounds;
  const prospectiveMembers = editedBounds
    ? new Set(
        zoneMembers(board.nodes, editedBounds, resizedBounds ? resizePreview?.id : undefined).map(
          ({ id }) => id,
        ),
      )
    : undefined;
  const movingNode =
    drag?.kind === 'node' ? board.nodes.find((node) => node.id === drag.id) : undefined;
  const candidateZone =
    movingNode && drag?.kind === 'node'
      ? findDropZone(board.zones, movingNode, drag.position)
      : null;
  const candidateTitle = board.zones.find(({ id }) => id === candidateZone)?.title;
  const previousTitle = board.zones.find(({ id }) => id === movingNode?.zoneId)?.title;
  const selectedMembers =
    selectedZone && board.nodes.filter((node) => node.zoneId === selectedZone.id).length;
  const nameVisible = zoneDraft !== null;
  useEffect(() => {
    if (nameVisible) zoneNameInput.current?.focus();
  }, [nameVisible]);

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
      setDragBox(draftBox.current);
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
    const point = localPoint(event, event.currentTarget);
    const current = workingCamera.current;
    const worldPoint = screenToWorld(point, current);
    const resizeHandle = element?.closest<HTMLElement>('[data-zone-resize]');
    const resizeEdge = resizeHandle?.dataset.zoneResize as ZoneEdge | undefined;
    if (event.button === 0 && drawingZone) {
      if (waiting || mediaRunning.current) return;
      event.currentTarget.focus({ preventScroll: true });
      gesture.current = {
        kind: 'draw-zone',
        pointerId: event.pointerId,
        anchor: worldPoint,
        start: point,
      };
      draftBox.current = drawZone(worldPoint, worldPoint, snap);
      event.currentTarget.setPointerCapture(event.pointerId);
      event.preventDefault();
      paint();
      return;
    }
    if (event.button === 0 && resizeEdge && selectedZone) {
      if (waiting || mediaRunning.current) return;
      event.currentTarget.focus({ preventScroll: true });
      gesture.current = {
        kind: 'resize-zone',
        pointerId: event.pointerId,
        id: selectedZone.id,
        edge: resizeEdge,
        start: point,
        anchor: worldPoint,
        revision: board.revision,
      };
      event.currentTarget.setPointerCapture(event.pointerId);
      event.preventDefault();
      return;
    }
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
    if (event.button === 0 && !zoneDraft) {
      const areaId = element?.closest<HTMLElement>('[data-zone-region]')?.dataset.zoneRegion;
      setSelectedZoneId(node?.zoneId ?? zone?.id ?? areaId ?? null);
      setConfirmZoneRemoval(false);
    }
    const item = node ?? zone;
    const capture = (node ? target : zoneHandle) ?? event.currentTarget;
    if (item) {
      if (waiting || mediaRunning.current) return;
      const position = node ? displayedPosition(capture, node) : item;
      gesture.current = {
        kind: 'drag',
        pointerId: event.pointerId,
        item,
        origin: position,
        revision: board.revision,
        start: point,
        anchor: { x: worldPoint.x - position.x, y: worldPoint.y - position.y },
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
    } else if (active.kind === 'draw-zone') {
      draftBox.current = drawZone(active.anchor, screenToWorld(point, workingCamera.current), snap);
    } else if (active.kind === 'resize-zone') {
      const worldPoint = screenToWorld(point, workingCamera.current);
      dragPoint.current = {
        kind: 'resize-zone',
        id: active.id,
        edge: active.edge,
        delta: { x: worldPoint.x - active.anchor.x, y: worldPoint.y - active.anchor.y },
        snap,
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
    const box = draftBox.current;
    clearGesture();
    if (active.kind === 'draw-zone' && box) {
      const end = localPoint(event, event.currentTarget);
      if (
        Math.abs(end.x - active.start.x) < 8 ||
        Math.abs(end.y - active.start.y) < 8 ||
        !box.width ||
        !box.height
      )
        return;
      setDrawingZone(false);
      setZoneDraft(box);
      setZoneName(`分区 ${board.zones.length + 1}`);
    } else if ((active.kind === 'drag' || active.kind === 'resize-zone') && move) {
      const end = localPoint(event, event.currentTarget);
      const distance = Math.hypot(end.x - active.start.x, end.y - active.start.y);
      if (distance > 2) void commit(move, active.revision);
    }
  }

  function clearGesture() {
    gesture.current = null;
    dragPoint.current = null;
    draftBox.current = null;
    setDrag(null);
    setDragBox(null);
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
    if (!title || !zoneDraft) return;
    void runMedia(async () => {
      const zone = { id: crypto.randomUUID(), title, ...zoneDraft };
      const result = await actions.saveArrangement(zonePlacement(board, zone, board.revision));
      if (result.kind === 'saved') {
        cancelDraw();
        setSelectedZoneId(zone.id);
      }
      return result.kind === 'conflict'
        ? '画布已有更新，请重新确认分区范围。'
        : result.kind === 'saved'
          ? ''
          : result.message;
    });
  }

  function cancelDraw() {
    if (gesture.current?.kind === 'draw-zone') clearGesture();
    setDrawingZone(false);
    setZoneDraft(null);
    setZoneName(null);
  }

  function removeSelectedZone() {
    if (!selectedZone) return;
    void runMedia(async () => {
      const result = await actions.saveArrangement(zoneRemoval(board, selectedZone.id));
      if (result.kind === 'saved') {
        setSelectedZoneId(null);
        setConfirmZoneRemoval(false);
      }
      return result.kind === 'conflict'
        ? '画布已有更新，请重新确认删除分区。'
        : result.kind === 'saved'
          ? ''
          : result.message;
    });
  }

  const selectedBounds =
    selectedZone &&
    (resizedBounds ??
      (groupPreview?.zone.id === selectedZone.id
        ? { ...selectedZone, ...plus(selectedZone, groupPreview.delta) }
        : selectedZone));
  const resizeOverlay =
    selectedBounds && !drawingZone && !zoneDraft
      ? worldToScreen(selectedBounds, camera)
      : undefined;
  const missingIcons = board.nodes.some((node) => node.kind === 'link' && !node.favicon);
  const zoneHint = drawingZone
    ? '拖框划定分区 · Esc 取消'
    : movingNode && candidateTitle
      ? movingNode.zoneId === candidateZone
        ? `留在「${candidateTitle}」`
        : `松手加入「${candidateTitle}」`
      : movingNode && previousTitle
        ? `松手移出「${previousTitle}」`
        : '';

  return (
    <div className="canvas-frame">
      <div
        className="canvas-viewport"
        data-snap={snap}
        data-zone-drawing={drawingZone}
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
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return;
          if (drawingZone || zoneDraft) cancelDraw();
          else if (gesture.current?.kind === 'resize-zone') clearGesture();
          else {
            setSelectedZoneId(null);
            setConfirmZoneRemoval(false);
          }
        }}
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
                : resizedBounds && resizePreview?.id === zone.id
                  ? { ...zone, ...resizedBounds }
                  : zone,
            )
            .filter(
              (zone) =>
                zone.id === groupPreview?.zone.id ||
                zone.id === resizePreview?.id ||
                intersects(zone, world),
            )
            .map((zone) => (
              <div
                key={zone.id}
                className="canvas-zone"
                role="group"
                aria-label={zone.title}
                data-zone-region={zone.id}
                data-selected-zone={selectedZoneId === zone.id}
                data-drop-target={candidateZone === zone.id}
                style={{ left: zone.x, top: zone.y, width: zone.width, height: zone.height }}
              >
                <button
                  type="button"
                  className="zone-handle"
                  data-zone-handle={zone.id}
                  aria-label={`移动分区 ${zone.title}`}
                  onClick={() => {
                    setSelectedZoneId(zone.id);
                    setConfirmZoneRemoval(false);
                  }}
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
                zoneHighlight={
                  prospectiveMembers?.has(node.id)
                    ? 'prospective'
                    : selectedZoneId !== null &&
                        node.zoneId === selectedZoneId &&
                        !prospectiveMembers
                      ? 'selected'
                      : undefined
                }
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
          {drawnBounds && (
            <div
              className="zone-draft"
              data-zone-preview
              aria-hidden="true"
              style={{
                left: drawnBounds.x,
                top: drawnBounds.y,
                width: drawnBounds.width,
                height: drawnBounds.height,
              }}
            />
          )}
        </div>
        {resizeOverlay && selectedBounds && (
          <div
            className="zone-resize-overlay"
            aria-label="调整分区边界"
            style={{
              left: resizeOverlay.x,
              top: resizeOverlay.y,
              width: selectedBounds.width * camera.zoom,
              height: selectedBounds.height * camera.zoom,
            }}
          >
            {(Object.keys(zoneHandles) as ZoneEdge[]).map((edge) => (
              <span
                key={edge}
                className="zone-resize-handle"
                data-zone-resize={edge}
                title={`拖动${zoneHandles[edge]}边界调整分区`}
                aria-hidden="true"
              />
            ))}
          </div>
        )}
        {board.nodes.length === 0 && (
          <p className="canvas-empty">拖入 Markdown 或图片，也可粘贴图片和网址</p>
        )}
      </div>

      <div className="canvas-create">
        {missingIcons && (
          <button
            type="button"
            disabled={!!waiting || mediaBusy}
            onClick={() =>
              void runMedia(async () => {
                try {
                  const { queued, missing } = await actions.retryIcons();
                  return queued
                    ? `已安排补全 ${queued} 张网页图标，正在后台处理。`
                    : missing
                      ? '缺失的网页图标已在处理中。'
                      : '当前画布没有待补全的网页图标。';
                } catch {
                  return '未能安排图标补全，请稍后重试。';
                }
              })
            }
          >
            补全图标
          </button>
        )}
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
          aria-pressed={drawingZone}
          onClick={() => {
            if (drawingZone || zoneDraft) return cancelDraw();
            setDrawingZone(true);
            setSelectedZoneId(null);
            setConfirmZoneRemoval(false);
            viewport.current?.focus({ preventScroll: true });
          }}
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
      {zoneHint && (
        <output className="zone-hint" aria-live="polite">
          {zoneHint}
          {drawingZone && prospectiveMembers ? ` · ${prospectiveMembers.size} 张卡片` : ''}
        </output>
      )}
      {selectedZone && !drawingZone && !zoneDraft && (
        <div className="zone-selection" role="group" aria-label={`分区设置 ${selectedZone.title}`}>
          <strong>{selectedZone.title}</strong>
          <span>{resizedBounds ? prospectiveMembers?.size : selectedMembers} 张卡片</span>
          {confirmZoneRemoval ? (
            <>
              <span>卡片会留在原位。</span>
              <button
                type="button"
                className="media-delete"
                disabled={!!waiting || mediaBusy}
                onClick={removeSelectedZone}
              >
                确认删除分区
              </button>
              <button type="button" onClick={() => setConfirmZoneRemoval(false)}>
                取消
              </button>
            </>
          ) : (
            <>
              <span>拖标题移动 · 拖边或角调大小</span>
              <button
                type="button"
                className="media-delete"
                disabled={!!waiting || mediaBusy}
                onClick={() => setConfirmZoneRemoval(true)}
              >
                删除分区
              </button>
            </>
          )}
        </div>
      )}
      {zoneName !== null && zoneDraft !== null && (
        <form
          className="zone-form"
          onSubmit={(event) => {
            event.preventDefault();
            createZone(zoneName);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && !mediaBusy) {
              event.preventDefault();
              cancelDraw();
            }
          }}
        >
          <label>
            分区名称{' '}
            <input
              ref={zoneNameInput}
              value={zoneName}
              maxLength={80}
              onChange={(event) => setZoneName(event.target.value)}
            />
          </label>
          <span>{prospectiveMembers?.size ?? 0} 张卡片将加入</span>
          <button type="submit" disabled={!zoneName.trim() || mediaBusy || !!waiting}>
            创建分区
          </button>
          <button type="button" disabled={mediaBusy} onClick={cancelDraw}>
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
  zoneHighlight,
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
  zoneHighlight?: 'prospective' | 'selected';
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
      data-zone-highlight={zoneHighlight}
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

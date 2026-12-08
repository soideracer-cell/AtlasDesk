import {
  dragPosition,
  fileDisplayName,
  compactZone,
  GRID_SIZE,
  FILE_NODE_SIZE,
  IMAGE_NODE_SIZE,
  IMPORT_FILE_LIMITS,
  importFileKind,
  intersects,
  LINK_NODE_SIZE,
  MARKDOWN_NODE_SIZE,
  parseCardUrl,
  loadBoardArrangement,
  loadLocalReflow,
  screenToWorld,
  snapToGrid,
  visibleWorld,
  worldToScreen,
  zoomAt,
  type BoardState,
  type BatchArrangeRequest,
  type Camera,
  type CanvasNode,
  type FileNode,
  type ImageNode,
  type LinkNode,
  type LayoutPlan,
  type LocalReflowPlan,
  type MarkdownNode,
  type Point,
  type Rect,
  type SearchHit,
} from '@atlasdesk/shared';
import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import type { BoardActions, SaveResult } from '../api/use-board.js';
import {
  droppedFileHandles,
  removeImportedOriginal,
  type DroppedFileHandle,
} from './dropped-files.js';
import { LinkBadge, MediaCard } from '../media/MediaCard.js';
import { MarkdownCard } from '../notes/MarkdownCard.js';
import type { EditorTarget } from '../notes/NoteEditor.js';
import {
  arrangementFor,
  findDropZone,
  plus,
  translateZones,
  zoneMoveKeys,
  zoneMembers,
  zonePlacement,
  zoneRemoval,
  type DragIntent,
} from './arrangement.js';
import { CanvasSearch } from './CanvasSearch.js';
import { CanvasToolbar } from './CanvasToolbar.js';
import { groupFrames, ZoneGroupFrames } from './ZoneGroups.js';
import { drawZone, resizeZone, zoneHandles, type ZoneEdge } from './zone-geometry.js';

const BoardArrangement = lazy(() => import('./BoardArrangement.js'));
const FileNameEditor = lazy(() => import('../media/FileNameEditor.js'));
const LinkTitleEditor = lazy(() =>
  import('../media/LinkTitleEditor.js').then((module) => ({ default: module.LinkTitleEditor })),
);
const ZoneGroupForm = lazy(() => import('./ZoneGroupForm.js'));
const NoteEditor = lazy(() =>
  import('../notes/NoteEditor.js').then((module) => ({ default: module.NoteEditor })),
);
const loadLocalPreview = () => import('./LocalReflowPreview.js');
const LocalReflowGhosts = lazy(() =>
  loadLocalPreview().then((module) => ({ default: module.LocalReflowGhosts })),
);
const LocalReflowPreview = lazy(() =>
  loadLocalPreview().then((module) => ({ default: module.LocalReflowPreview })),
);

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
      item: Exclude<DragIntent, { kind: 'resize-zone' }>;
      origin: Point;
      revision: number;
    };

type PendingMove = { move: DragIntent; result: SaveResult | null };
type StagedCard = { nodeId: string; zoneId: string; revision: number };
type LayoutUndo = { revision: number } & (
  { kind: 'local'; plan: LocalReflowPlan } | { kind: 'board'; plan: LayoutPlan }
);
type RemovableMedia = CanvasNode['kind'];
const snapPreference = 'atlasdesk.grid-snap';
const importSizes = { markdown: MARKDOWN_NODE_SIZE, image: IMAGE_NODE_SIZE, file: FILE_NODE_SIZE };
const fileLimitLabels = { markdown: '128 KiB', image: '10 MiB', file: '25 MiB' };

interface CanvasProps {
  board: BoardState;
  actions: BoardActions;
  boardControls: ReactNode;
  sessionControls: ReactNode;
}

const initialCamera: Camera = { offset: { x: 0, y: 0 }, zoom: 1 };
const nodeLabels = { markdown: 'Markdown 便签', image: '图片', link: '网站卡片', file: '文件附件' };

function nodeLabel(node: CanvasNode): string {
  if (node.kind === 'file' || node.kind === 'image') return fileDisplayName(node);
  if (node.kind === 'markdown') return node.name ?? nodeLabels.markdown;
  return node.title || nodeLabels.link;
}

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

export function Canvas({ board, actions, boardControls, sessionControls }: CanvasProps) {
  const viewport = useRef<HTMLDivElement>(null);
  const workingCamera = useRef(initialCamera);
  const dragPoint = useRef<DragIntent | null>(null);
  const draftBox = useRef<Rect | null>(null);
  const zoneNameInput = useRef<HTMLInputElement>(null);
  const gesture = useRef<Gesture | null>(null);
  const frame = useRef<number | null>(null);
  const [camera, setCamera] = useState(initialCamera);
  const [settledOverview, setSettledOverview] = useState(false);
  const [located, setLocated] = useState<Pick<SearchHit, 'id' | 'kind'> | null>(null);
  const [drag, setDrag] = useState<DragIntent | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [pending, setPending] = useState<PendingMove | null>(null);
  const [editor, setEditor] = useState<EditorTarget | null>(null);
  const [linkTitleTarget, setLinkTitleTarget] = useState<LinkNode | null>(null);
  const [fileNameTarget, setFileNameTarget] = useState<FileNode | ImageNode | MarkdownNode | null>(
    null,
  );
  const [pendingDrop, setPendingDrop] = useState<{
    handles: DroppedFileHandle[];
    point: Point;
    zoneId?: string;
  } | null>(null);
  const [stagedCards, setStagedCards] = useState<StagedCard[]>([]);
  const [reflowPlan, setReflowPlan] = useState<LocalReflowPlan | null>(null);
  const [layoutUndo, setLayoutUndo] = useState<LayoutUndo | null>(null);
  const [boardArrangementOpen, setBoardArrangementOpen] = useState(false);
  const [worldElement, setWorldElement] = useState<HTMLDivElement | null>(null);
  const mediaRunning = useRef(false);
  const [mediaBusy, setMediaBusy] = useState(false);
  const [mediaMessage, setMediaMessage] = useState('');
  const [previewingId, setPreviewingId] = useState<string | null>(null);
  const [zoneName, setZoneName] = useState<string | null>(null);
  const [drawingZone, setDrawingZone] = useState(false);
  const [dragBox, setDragBox] = useState<Rect | null>(null);
  const [zoneDraft, setZoneDraft] = useState<Rect | null>(null);
  const [selectedZoneId, setSelectedZoneId] = useState<string | null>(null);
  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(null);
  const [groupFormOpen, setGroupFormOpen] = useState(false);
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
  const translation =
    preview?.kind === 'zone' || preview?.kind === 'zone-group'
      ? translateZones(board, preview)
      : undefined;
  const selectedZone = board.zones.find(({ id }) => id === selectedZoneId);
  const selectedGroup = board.zoneGroups?.find(({ id }) => id === selectedGroupId);
  const resizePreview =
    preview?.kind === 'resize-zone' ? board.zones.find(({ id }) => id === preview.id) : undefined;
  const resizedBounds =
    preview?.kind === 'resize-zone' && resizePreview
      ? resizeZone(resizePreview, preview.edge, preview.delta, preview.snap)
      : undefined;
  const displayedZones = board.zones.map((zone) =>
    translation?.ids.has(zone.id)
      ? { ...zone, ...plus(zone, translation.delta) }
      : resizedBounds && resizePreview?.id === zone.id
        ? { ...zone, ...resizedBounds }
        : zone,
  );
  const frames = groupFrames(board.zoneGroups ?? [], displayedZones);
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

  function viewportCenter() {
    return { x: size.width / 2, y: size.height / 2 };
  }

  function newMarkdown() {
    if (mediaRunning.current) return;
    const position = placement(viewportCenter(), MARKDOWN_NODE_SIZE);
    setEditor({
      kind: 'create',
      id: crypto.randomUUID(),
      position,
      revision: board.revision,
      zone: selectedZone,
    });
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

  function recordStaged(nodeId: string, result: Extract<SaveResult, { kind: 'saved' }>) {
    if (!result.stagedForZoneId) return false;
    const card = { nodeId, zoneId: result.stagedForZoneId, revision: result.revision };
    setStagedCards((previous) => [...previous.filter((entry) => entry.nodeId !== nodeId), card]);
    return true;
  }

  function addLink(url: string, point: Point, title?: string, zoneId?: string) {
    const meta = {
      ...placement(point, LINK_NODE_SIZE),
      id: crypto.randomUUID(),
      expectedRevision: board.revision,
    };
    void runMedia(async () => {
      const saved = await actions.createLink({
        ...meta,
        url,
        title,
        zoneId,
        stageIfFull: zoneId ? true : undefined,
      });
      if (saved.kind !== 'saved') return mediaError(saved);
      recordStaged(meta.id, saved);
      return '';
    });
  }

  function addFiles(files: File[], point: Point, zoneId?: string, originals?: DroppedFileHandle[]) {
    const scale = workingCamera.current.zoom;
    void runMedia(async () => {
      let expectedRevision = board.revision;
      for (const [index, file] of files.entries()) {
        const kind = importFileKind(file.name);
        const completed = index ? `已导入 ${index} 个文件。` : '';
        if (!/\.pdf$/i.test(file.name) && file.size > IMPORT_FILE_LIMITS[kind]) {
          return `${completed}「${file.name}」超过 ${fileLimitLabels[kind]}。`;
        }
        const position = placement(
          {
            x: point.x + (index % 3) * (IMAGE_NODE_SIZE.width + GRID_SIZE) * scale,
            y: point.y + Math.floor(index / 3) * (IMAGE_NODE_SIZE.height + GRID_SIZE) * scale,
          },
          importSizes[kind],
        );
        const meta = {
          ...position,
          id: crypto.randomUUID(),
          expectedRevision,
          zoneId,
          ...(zoneId && { stageIfFull: true as const }),
        };
        const saved = await actions.importManagedFile({ ...meta, name: file.name }, file);
        if (saved.kind !== 'saved') {
          return `${completed}「${file.name}」导入失败。${mediaError(saved)}`;
        }
        const original = originals?.[index];
        if (original && !(await removeImportedOriginal(original, file).catch(() => false)))
          return `「${file.name}」已存入画布，原件因变化或权限限制仍留在原处。`;
        if (recordStaged(meta.id, saved) && index + 1 < files.length)
          return `已保存前 ${index + 1} 个文件。请处理暂存卡片后继续导入。`;
        expectedRevision = saved.revision;
      }
      return '';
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
        if (
          !window.confirm(
            kind === 'link' ? `要从画布移除这张${label}吗？` : `要删除这张${label}及其托管文件吗？`,
          )
        )
          return '';
        const result = await actions.deleteNode(id, board.revision);
        if (result.kind === 'saved') return '';
        return result.kind === 'conflict' ? '画布已有更新，请重试删除。' : result.message;
      });
    },
    [actions, board.revision, runMedia],
  );

  const openManagedFile = useCallback(
    (id: string) => {
      void runMedia(async () => {
        try {
          await actions.openManagedFile(id);
          return '';
        } catch {
          return '无法打开托管文件。';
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
    const center = viewportCenter();
    if (file) addFiles([file], center, selectedZone?.id);
    else if (url) addLink(url, center, undefined, selectedZone?.id);
  }

  function onDrop(event: ReactDragEvent<HTMLDivElement>) {
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    if (mediaRunning.current) return;
    setMediaMessage('');
    const point = localPoint(event, event.currentTarget);
    const zoneId =
      findDropZone(
        board.zones,
        { width: 0, height: 0, zoneId: null },
        screenToWorld(point, workingCamera.current),
      ) ?? undefined;
    void droppedFileHandles(event.dataTransfer)
      .then(async (handles) => {
        if (!handles) {
          setMediaMessage(
            '当前浏览器无法移走拖入的原件。请使用支持本地文件访问的 Chrome 或 Edge。',
          );
          return;
        }
        const permissions = await Promise.all(
          handles.map((handle) => handle.queryPermission({ mode: 'readwrite' })),
        );
        if (permissions.every((permission) => permission === 'granted'))
          addFiles(
            await Promise.all(handles.map((handle) => handle.getFile())),
            point,
            zoneId,
            handles,
          );
        else setPendingDrop({ handles, point, zoneId });
      })
      .catch(() => setMediaMessage('无法读取拖入的本地文件。'));
  }

  async function confirmDrop() {
    if (!pendingDrop) return;
    const { handles, point, zoneId } = pendingDrop;
    setPendingDrop(null);
    try {
      const permissions = await Promise.all(
        handles.map((handle) => handle.requestPermission({ mode: 'readwrite' })),
      );
      if (permissions.some((permission) => permission !== 'granted')) {
        setMediaMessage('缺少移动权限，原件仍留在原处。');
        return;
      }
      addFiles(
        await Promise.all(handles.map((handle) => handle.getFile())),
        point,
        zoneId,
        handles,
      );
    } catch {
      setMediaMessage('浏览器未授予移动文件的权限，原件仍留在原处。');
    }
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
    if (located) setLocated(null);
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
    const groupHandle = element?.closest<HTMLElement>('[data-zone-group-handle]');
    if (event.button === 0 && element?.closest('button, a') && !zoneHandle && !groupHandle) return;
    event.currentTarget.focus({ preventScroll: true });
    const target = element?.closest<HTMLElement>('[data-node-id]');
    const node =
      event.button === 0 ? board.nodes.find(({ id }) => id === target?.dataset.nodeId) : null;
    const zone =
      event.button === 0 && zoneHandle
        ? board.zones.find(({ id }) => id === zoneHandle.dataset.zoneHandle)
        : undefined;
    const group =
      event.button === 0 && groupHandle
        ? frames.find(({ group }) => group.id === groupHandle.dataset.zoneGroupHandle)
        : undefined;
    if (event.button === 0 && !zoneDraft) {
      const areaId = element?.closest<HTMLElement>('[data-zone-region]')?.dataset.zoneRegion;
      setSelectedGroupId(group?.group.id ?? null);
      setSelectedZoneId(group ? null : (node?.zoneId ?? zone?.id ?? areaId ?? null));
      setConfirmZoneRemoval(false);
    }
    const original = node ?? zone ?? group?.bounds;
    const capture = (node ? target : group ? groupHandle : zoneHandle) ?? event.currentTarget;
    if (original) {
      if (waiting || mediaRunning.current) return;
      const position = node ? displayedPosition(capture, node) : original;
      const item = node
        ? { kind: 'node' as const, id: node.id, position }
        : group
          ? {
              kind: 'zone-group' as const,
              id: group.group.id,
              zoneIds: group.group.zoneIds,
              delta: { x: 0, y: 0 },
            }
          : { kind: 'zone' as const, id: zone!.id, delta: { x: 0, y: 0 } };
      gesture.current = {
        kind: 'drag',
        pointerId: event.pointerId,
        item,
        origin: position,
        revision: board.revision,
        start: point,
        anchor: { x: worldPoint.x - position.x, y: worldPoint.y - position.y },
      };
      dragPoint.current = item;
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
        active.item.kind === 'node'
          ? { ...active.item, position }
          : {
              ...active.item,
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
    if (!request) {
      if (move.kind === 'zone-group') setMediaMessage('编组已变更，请重新选择后移动。');
      return;
    }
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

  function frameRect(item: Rect, preferredZoom: number) {
    const element = viewport.current;
    if (!element) return;

    const { clientWidth, clientHeight } = element;
    const zoom = Math.max(
      0.1,
      Math.min(preferredZoom, (clientWidth - 48) / item.width, (clientHeight - 48) / item.height),
    );
    workingCamera.current = {
      zoom,
      offset: {
        x: clientWidth / 2 - (item.x + item.width / 2) * zoom,
        y: clientHeight / 2 - (item.y + item.height / 2) * zoom,
      },
    };
    paint();
  }

  function locateSearchHit(hit: SearchHit) {
    const items = hit.kind === 'zone' ? board.zones : board.nodes;
    const item = items.find(({ id }) => id === hit.id);
    if (!item) return;
    frameRect(item, Math.max(workingCamera.current.zoom, hit.kind === 'zone' ? 0.1 : 0.65));
    setLocated({ id: hit.id, kind: hit.kind });
    viewport.current?.focus({ preventScroll: true });
  }

  const world = visibleWorld(camera, size);
  const gridSize = GRID_SIZE * (camera.zoom < 0.35 ? 4 : 1) * camera.zoom;
  const conflict = waiting?.result?.kind === 'conflict' ? waiting.result : null;
  const failure = waiting?.result?.kind === 'failed' ? waiting.result : null;
  const canRetry =
    waiting &&
    (waiting.move.kind === 'zone-group'
      ? !!translateZones(board, waiting.move)
      : (waiting.move.kind === 'node' ? board.nodes : board.zones).some(
          ({ id }) => id === waiting.move.id,
        ));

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

  function startZoneDraft() {
    setGroupFormOpen(false);
    if (drawingZone || zoneDraft) return cancelDraw();
    setDrawingZone(true);
    setSelectedZoneId(null);
    setSelectedGroupId(null);
    setConfirmZoneRemoval(false);
    viewport.current?.focus({ preventScroll: true });
  }

  function toggleSnap() {
    const next = !snap;
    setSnap(next);
    try {
      localStorage.setItem(snapPreference, next ? '1' : '0');
    } catch {
      /* The current tab still works. */
    }
  }

  function retryLinkIcons() {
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
    });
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

  function compactSelectedZone() {
    if (!selectedZone) return;
    void runMedia(async () => {
      const plan = compactZone(selectedZone, board.nodes);
      if (plan.kind !== 'ready')
        return plan.kind === 'too-small'
          ? '分区空间不足。请手动调整分区边界后再试。'
          : '整理位置被其他卡片占用。请移开挡住的卡片后再试。';
      if (plan.moves.length === 0) return '分区内卡片已收紧。';
      const result = await actions.saveArrangement({
        expectedRevision: board.revision,
        zoneOps: [],
        moves: plan.moves,
      });
      if (result.kind === 'conflict') return '画布已有更新，请核对分区后重新收紧。';
      return result.kind === 'saved' ? `已收紧「${selectedZone.title}」。` : result.message;
    });
  }

  function selectGroup(id: string) {
    setSelectedGroupId(id);
    setSelectedZoneId(null);
    setConfirmZoneRemoval(false);
  }

  function createGroup(title: string, zoneIds: string[]) {
    void runMedia(async () => {
      const group = { id: crypto.randomUUID(), title, zoneIds };
      const result = await actions.updateZoneGroups({
        op: 'create',
        expectedRevision: board.revision,
        group,
      });
      if (result.kind === 'conflict') return '画布已有更新，请重新确认要编组的分区。';
      if (result.kind === 'failed') return result.message;
      setGroupFormOpen(false);
      selectGroup(group.id);
      return `已创建编组「${title}」。`;
    });
  }

  function dissolveGroup() {
    if (!selectedGroup) return;
    void runMedia(async () => {
      const result = await actions.updateZoneGroups({
        op: 'delete',
        expectedRevision: board.revision,
        groupId: selectedGroup.id,
      });
      if (result.kind === 'conflict') return '画布已有更新，请重新确认编组。';
      if (result.kind === 'failed') return result.message;
      setSelectedGroupId(null);
      return `已解散编组「${selectedGroup.title}」。`;
    });
  }

  function openReflow(stage: Pick<StagedCard, 'zoneId' | 'nodeId'>) {
    void runMedia(async () => {
      const reflow = await loadLocalReflow().catch(() => undefined);
      if (!reflow) return '局部重排加载失败。';
      const result = reflow.planLocalReflow(board, stage.zoneId, stage.nodeId);
      if (result.kind !== 'ready') {
        setReflowPlan(null);
        const blocker = result.blocker ? `「${result.blocker}」` : '当前分区';
        return result.kind === 'missing'
          ? '分区或暂存卡片已变更。'
          : result.kind === 'blocked'
            ? `${blocker}被固定对象挡住。`
            : `${blocker}没有扩展空间。`;
      }
      const { plan } = result;
      frameLayout([
        plan.destination,
        ...plan.zones.flatMap(({ before, after }) => [before, after]),
      ]);
      setReflowPlan(plan);
      return '';
    });
  }

  function frameLayout(rectangles: readonly Rect[]) {
    const x = Math.min(...rectangles.map((rect) => rect.x));
    const y = Math.min(...rectangles.map((rect) => rect.y));
    const width = Math.max(...rectangles.map((rect) => rect.x + rect.width)) - x;
    const height = Math.max(...rectangles.map((rect) => rect.y + rect.height)) - y;
    frameRect({ x, y, width, height }, workingCamera.current.zoom);
  }

  function applyReflow() {
    if (!reflowPlan || reflowPlan.base.revision !== board.revision) return;
    void runMedia(async () => {
      const result = await actions.saveArrangement(reflowPlan.batch);
      if (result.kind === 'conflict') return '画布已更新，请重新预览。';
      if (result.kind === 'failed') return result.message;
      setStagedCards((previous) => previous.filter(({ nodeId }) => nodeId !== reflowPlan.cardId));
      setLayoutUndo({ kind: 'local', plan: reflowPlan, revision: result.revision });
      setReflowPlan(null);
      return '已应用局部重排。';
    });
  }

  function undoArrangement() {
    if (!layoutUndo || board.revision < layoutUndo.revision) return;
    void runMedia(async () => {
      let batch: BatchArrangeRequest | undefined;
      if (layoutUndo.kind === 'board') {
        const arrangement = await loadBoardArrangement().catch(() => undefined);
        if (!arrangement) return '整板整理加载失败。';
        batch = arrangement.undoLayout(board, layoutUndo.plan);
      } else {
        const reflow = await loadLocalReflow().catch(() => undefined);
        if (!reflow) return '局部重排加载失败。';
        batch = reflow.undoLocalReflow(board, layoutUndo.plan);
      }
      if (!batch) return '受影响的布局或原位置已有变动，无法安全撤销。';
      const result = await actions.saveArrangement(batch);
      if (result.kind === 'conflict') return '画布已更新，请重试撤销。';
      if (result.kind === 'failed') return result.message;
      setLayoutUndo(null);
      if (layoutUndo.kind === 'board') return '已撤销整板布局。';
      const { cardId, zoneId } = layoutUndo.plan;
      setStagedCards((previous) => [
        { nodeId: cardId, zoneId, revision: result.revision },
        ...previous,
      ]);
      return '已撤销布局，新卡片保留在暂存位置。';
    });
  }

  const layoutPreviewOpen = boardArrangementOpen || reflowPlan !== null || groupFormOpen;
  const selectedBounds =
    selectedZone &&
    (resizedBounds ??
      (translation?.ids.has(selectedZone.id)
        ? { ...selectedZone, ...plus(selectedZone, translation.delta) }
        : selectedZone));
  const resizeOverlay =
    selectedBounds && !drawingZone && !zoneDraft && !layoutPreviewOpen
      ? worldToScreen(selectedBounds, camera)
      : undefined;
  const missingIcons = board.nodes.some((node) => node.kind === 'link' && !node.favicon);
  const currentLink = linkTitleTarget && board.nodes.find(({ id }) => id === linkTitleTarget.id);
  const currentFile = fileNameTarget && board.nodes.find(({ id }) => id === fileNameTarget.id);
  const zoneHint = drawingZone
    ? '拖框划定分区 · Esc 取消'
    : movingNode && candidateTitle
      ? movingNode.zoneId === candidateZone
        ? `留在「${candidateTitle}」`
        : `松手加入「${candidateTitle}」`
      : movingNode && previousTitle
        ? `松手移出「${previousTitle}」`
        : '';

  const staged = stagedCards.find(
    ({ nodeId, revision }) =>
      revision > board.revision ||
      board.nodes.some((node) => node.id === nodeId && node.zoneId === null),
  );
  const stagingZone = staged && board.zones.find(({ id }) => id === staged.zoneId);
  const reflowBusy = mediaBusy || !!waiting;
  const overviewScale = camera.zoom < 0.35;
  const distantScale = camera.zoom < 0.25;
  useEffect(() => {
    // Avoid replacing every preview while the wheel repeatedly crosses the overview threshold.
    const timer = window.setTimeout(
      () => setSettledOverview(overviewScale),
      overviewScale && !distantScale ? 220 : 0,
    );
    return () => window.clearTimeout(timer);
  }, [distantScale, overviewScale]);
  const overview = overviewScale && (distantScale || settledOverview);
  const surface = (
    <div className="canvas-frame">
      <div
        className="canvas-viewport"
        data-snap={snap}
        data-overview={overview}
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
          if (layoutPreviewOpen && !mediaRunning.current) {
            setReflowPlan(null);
            setBoardArrangementOpen(false);
            setGroupFormOpen(false);
            return;
          }
          if (located) setLocated(null);
          if (drawingZone || zoneDraft) cancelDraw();
          else if (gesture.current?.kind === 'resize-zone') clearGesture();
          else {
            setSelectedZoneId(null);
            setSelectedGroupId(null);
            setConfirmZoneRemoval(false);
          }
        }}
        style={
          {
            '--canvas-grid': `${gridSize}px ${gridSize}px`,
            '--canvas-grid-offset': `${camera.offset.x % gridSize}px ${camera.offset.y % gridSize}px`,
            '--canvas-inverse-zoom': 1 / camera.zoom,
          } as CSSProperties
        }
      >
        <div
          className="canvas-world"
          ref={setWorldElement}
          style={{
            transform: `translate(${camera.offset.x}px, ${camera.offset.y}px) scale(${camera.zoom})`,
          }}
        >
          {displayedZones
            .filter(
              (zone) =>
                (preview?.kind === 'zone' && zone.id === preview.id) ||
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
                data-search-highlight={located?.kind === 'zone' && located.id === zone.id}
                data-selected-zone={!layoutPreviewOpen && selectedZoneId === zone.id}
                data-drop-target={candidateZone === zone.id}
                style={
                  {
                    left: zone.x,
                    top: zone.y,
                    width: zone.width,
                    height: zone.height,
                    '--zone-color': zone.color,
                    '--zone-background': zone.color
                      ? `color-mix(in srgb, ${zone.color} 25%, transparent)`
                      : undefined,
                    '--zone-label-width': `${Math.min(240, Math.max(88, zone.width * camera.zoom - 16))}px`,
                  } as CSSProperties
                }
              >
                <button
                  type="button"
                  className="zone-handle"
                  data-zone-handle={zone.id}
                  title={zone.title}
                  aria-label={`移动分区 ${zone.title}`}
                  onClick={() => {
                    setSelectedZoneId(zone.id);
                    setSelectedGroupId(null);
                    setConfirmZoneRemoval(false);
                  }}
                  onKeyDown={(event) => {
                    const step = zoneMoveKeys[event.key];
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
                : node.zoneId && translation?.ids.has(node.zoneId)
                  ? plus(node, translation.delta)
                  : undefined;
            const editing = editor?.kind === 'edit' && editor.node.id === node.id;
            const visible = intersects(node, world);
            if (
              !editing &&
              !visible &&
              !(override && intersects({ ...node, ...override }, world)) &&
              !(preview?.kind === 'node' && preview.id === node.id)
            )
              return null;
            return (
              <NodeCard
                key={node.id}
                node={node}
                x={override?.x ?? node.x}
                y={override?.y ?? node.y}
                direct={!!override || !visible}
                simple={overview}
                searchHighlight={located?.kind === node.kind && located.id === node.id}
                zoneHighlight={
                  prospectiveMembers?.has(node.id)
                    ? 'prospective'
                    : !layoutPreviewOpen &&
                        selectedZoneId !== null &&
                        node.zoneId === selectedZoneId &&
                        !prospectiveMembers
                      ? 'selected'
                      : undefined
                }
                loadMarkdownPreview={actions.loadMarkdownPreview}
                editMarkdown={editMarkdown}
                loadAsset={actions.loadAsset}
                loadAttachmentPreview={actions.loadAttachmentPreview}
                revealFile={actions.revealFile}
                deleteMedia={deleteMedia}
                refreshLink={refreshLink}
                editLinkTitle={setLinkTitleTarget}
                editFileName={setFileNameTarget}
                openAttachment={openManagedFile}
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
          <ZoneGroupFrames
            frames={frames}
            world={world}
            selectedId={layoutPreviewOpen ? undefined : selectedGroup?.id}
            select={selectGroup}
            move={(group, delta) => {
              if (!waiting && !mediaRunning.current && !gesture.current) {
                void commit(
                  { kind: 'zone-group', id: group.id, zoneIds: group.zoneIds, delta },
                  board.revision,
                );
              }
            }}
          />
          {reflowPlan && (
            <Suspense fallback={null}>
              <LocalReflowGhosts plan={reflowPlan} />
            </Suspense>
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
          <div className="canvas-empty">
            <h2>这张画布还没有卡片</h2>
            <p>拖入 Markdown 或图片，也可粘贴图片和网址</p>
          </div>
        )}
      </div>

      <div className="canvas-tools" aria-label="缩放控制">
        {overview && <span className="canvas-view-mode">总览</span>}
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
      </div>
      {zoneHint && (
        <output className="zone-hint" aria-live="polite">
          {zoneHint}
          {drawingZone && prospectiveMembers ? ` · ${prospectiveMembers.size} 张卡片` : ''}
        </output>
      )}
      {selectedGroup && !drawingZone && !zoneDraft && !layoutPreviewOpen && (
        <div className="zone-selection" role="group" aria-label={`编组设置 ${selectedGroup.title}`}>
          <strong>{selectedGroup.title}</strong>
          <span>{selectedGroup.zoneIds.length} 个分区</span>
          <button type="button" disabled={reflowBusy} onClick={dissolveGroup}>
            解组
          </button>
        </div>
      )}
      {selectedZone && !drawingZone && !zoneDraft && !layoutPreviewOpen && (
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
                disabled={!selectedMembers || !!waiting || mediaBusy}
                onClick={compactSelectedZone}
              >
                收紧分区
              </button>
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
          {mediaBusy ? '正在处理画布…' : mediaMessage}
          {!mediaBusy && (
            <button type="button" onClick={() => setMediaMessage('')}>
              关闭提示
            </button>
          )}
        </div>
      )}
      {groupFormOpen ? (
        <Suspense fallback={null}>
          <ZoneGroupForm
            board={board}
            selectedZoneId={selectedZoneId}
            busy={reflowBusy}
            create={createGroup}
            close={() => setGroupFormOpen(false)}
          />
        </Suspense>
      ) : boardArrangementOpen ? (
        <Suspense
          fallback={
            <p className="local-reflow-panel" role="status">
              正在加载整板整理…
            </p>
          }
        >
          <BoardArrangement
            board={board}
            busy={reflowBusy}
            world={worldElement}
            save={actions.saveArrangement}
            run={runMedia}
            frame={frameLayout}
            label={nodeLabel}
            close={() => setBoardArrangementOpen(false)}
            applied={(plan, revision) => setLayoutUndo({ kind: 'board', plan, revision })}
          />
        </Suspense>
      ) : reflowPlan ? (
        <Suspense fallback={null}>
          <LocalReflowPreview
            plan={reflowPlan}
            stale={reflowPlan.base.revision !== board.revision}
            busy={reflowBusy}
            apply={applyReflow}
            refresh={() => openReflow({ zoneId: reflowPlan.zoneId, nodeId: reflowPlan.cardId })}
            cancel={() => setReflowPlan(null)}
          />
        </Suspense>
      ) : (
        (staged || layoutUndo) && (
          <section className="local-reflow-panel" aria-label="布局操作">
            {staged && (
              <>
                <p>
                  {stagingZone
                    ? `「${stagingZone.title}」的新卡片已暂放在分区外。`
                    : '新卡片已暂放在分区外。'}
                </p>
                <div className="local-reflow-actions">
                  <button
                    type="button"
                    onClick={() =>
                      setStagedCards((previous) =>
                        previous.filter(({ nodeId }) => nodeId !== staged.nodeId),
                      )
                    }
                  >
                    关闭暂存提示
                  </button>
                  <button
                    type="button"
                    className="note-primary"
                    disabled={reflowBusy || !stagingZone || staged.revision > board.revision}
                    onClick={() => openReflow(staged)}
                  >
                    预览局部重排
                  </button>
                </div>
              </>
            )}
            {layoutUndo && (
              <button
                type="button"
                disabled={reflowBusy || board.revision < layoutUndo.revision}
                onClick={undoArrangement}
              >
                {layoutUndo.kind === 'board' ? '撤销整板布局' : '撤销局部重排'}
              </button>
            )}
          </section>
        )
      )}
      {editor && (
        <Suspense fallback={null}>
          <NoteEditor
            board={board}
            target={editor}
            actions={actions}
            onCreated={recordStaged}
            close={() => setEditor(null)}
          />
        </Suspense>
      )}
      {linkTitleTarget && (
        <Suspense fallback={null}>
          <LinkTitleEditor
            initial={linkTitleTarget}
            latest={currentLink?.kind === 'link' ? currentLink : undefined}
            revision={board.revision}
            save={actions.updateLinkTitle}
            close={() => setLinkTitleTarget(null)}
          />
        </Suspense>
      )}
      {fileNameTarget && (
        <Suspense fallback={null}>
          <FileNameEditor
            initial={fileNameTarget}
            latest={currentFile && currentFile.kind !== 'link' ? currentFile : undefined}
            revision={board.revision}
            save={actions.renameManagedFile}
            close={() => setFileNameTarget(null)}
          />
        </Suspense>
      )}
      {pendingDrop && (
        <div className="canvas-message" role="group" aria-label="移动拖入的文件">
          <span>授权后将 {pendingDrop.handles.length} 个文件移入画布。</span>
          <button type="button" onClick={() => void confirmDrop()}>
            移动到画布
          </button>
          <button type="button" onClick={() => setPendingDrop(null)}>
            取消
          </button>
        </div>
      )}
    </div>
  );

  return (
    <>
      <header className="desktop-header workspace-header">
        {boardControls}
        <CanvasToolbar
          disabled={!!waiting || mediaBusy}
          drawingZone={drawingZone}
          snap={snap}
          addFiles={(files) => addFiles(files, viewportCenter(), selectedZone?.id)}
          addLink={(url, title) => addLink(url, viewportCenter(), title, selectedZone?.id)}
          newMarkdown={newMarkdown}
          drawZone={startZoneDraft}
          groupZones={() => {
            cancelDraw();
            setReflowPlan(null);
            setBoardArrangementOpen(false);
            setGroupFormOpen(true);
          }}
          arrangeBoard={() => {
            setReflowPlan(null);
            setGroupFormOpen(false);
            setBoardArrangementOpen(true);
          }}
          toggleSnap={toggleSnap}
          retryIcons={missingIcons ? retryLinkIcons : undefined}
        >
          <CanvasSearch
            boardId={board.boardId}
            revision={board.revision}
            search={actions.searchBoard}
            locate={locateSearchHit}
          />
        </CanvasToolbar>
        {sessionControls}
      </header>
      {surface}
    </>
  );
}

const NodeCard = memo(function NodeCard({
  node,
  x,
  y,
  direct,
  simple,
  loadMarkdownPreview,
  editMarkdown,
  loadAsset,
  loadAttachmentPreview,
  revealFile,
  deleteMedia,
  refreshLink,
  editLinkTitle,
  editFileName,
  openAttachment,
  previewing,
  zoneHighlight,
  searchHighlight,
}: {
  node: CanvasNode;
  x: number;
  y: number;
  direct: boolean;
  simple: boolean;
  loadMarkdownPreview: BoardActions['loadMarkdownPreview'];
  editMarkdown: (node: MarkdownNode) => void;
  loadAsset: BoardActions['loadAsset'];
  loadAttachmentPreview: BoardActions['loadAttachmentPreview'];
  revealFile: BoardActions['revealFile'];
  deleteMedia: (id: string, kind: RemovableMedia) => void;
  refreshLink: (id: string) => void;
  editLinkTitle: (node: LinkNode) => void;
  editFileName: (node: FileNode | ImageNode | MarkdownNode) => void;
  openAttachment: (id: string) => void;
  previewing: boolean;
  zoneHighlight?: 'prospective' | 'selected';
  searchHighlight: boolean;
}) {
  const label = nodeLabel(node);
  return (
    <article
      aria-label={label}
      className={`canvas-node canvas-node-${node.kind}`}
      data-node-id={node.id}
      data-zone-id={node.zoneId ?? undefined}
      data-zone-highlight={zoneHighlight}
      data-search-highlight={searchHighlight}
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
        <MarkdownCard
          node={node}
          load={loadMarkdownPreview}
          edit={editMarkdown}
          reveal={revealFile}
          rename={editFileName}
          remove={(id) => deleteMedia(id, 'markdown')}
        />
      ) : node.kind !== 'markdown' && !simple ? (
        <MediaCard
          node={node}
          load={loadAsset}
          loadPreview={loadAttachmentPreview}
          reveal={revealFile}
          remove={deleteMedia}
          refresh={refreshLink}
          editLinkTitle={editLinkTitle}
          editFileName={editFileName}
          openAttachment={openAttachment}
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

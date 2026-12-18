import {
  blocksCanvasShortcut,
  canvasInteractiveTarget,
  readCanvasMode,
  rememberCanvasMode,
  type CanvasMode,
} from './interaction-mode.js';
import {
  appendPositionInZone,
  dragPosition,
  compactZone,
  constrainCardTranslation,
  enclosingRect,
  lockedZoneIds,
  MAX_BOX_SIZE,
  MAX_AXIS,
  GRID_SIZE,
  FILE_NODE_SIZE,
  IMAGE_NODE_SIZE,
  IMPORT_FILE_LIMITS,
  importFileKind,
  intersects,
  LINK_NODE_SIZE,
  MARKDOWN_NODE_SIZE,
  classifyUrls,
  parseCardUrl,
  loadLocalReflow,
  screenToWorld,
  snapToGrid,
  visibleWorld,
  worldToScreen,
  zoomAt,
  type BoardState,
  type ZoneGroup,
  type Camera,
  type CanvasNode,
  type FileNode,
  type ImageNode,
  type LinkNode,
  type LocalReflowPlan,
  type MarkdownNode,
  type Point,
  type Rect,
  type RegionSettings,
  type SearchHit,
} from '@atlasdesk/shared';
import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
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
import { RelationDialog, RelationLines } from './Relations.js';
import { useReferences } from '../notes/ReferencePicker.js';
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
import { alignCards, alignments, snapCards, type Alignment, type Guide } from './alignment.js';
import {
  BookmarkReceipt,
  LinkImportDialog,
  bookmarks,
  type PendingLinks,
} from './LinkImportDialog.js';
import { CanvasSearch } from './CanvasSearch.js';
import { initialCamera, useCameraViews } from './camera-views.js';
import { MapControls } from './MapControls.js';
import { CardResults, Sidebar, ViewBar, type Navigation } from './CardBrowser.js';
import { allCards, nodeLabel, nodeLabels, useCardBrowser, type Filter } from './card-browser.js';
import { CanvasToolbar } from './CanvasToolbar.js';
import { beginWrite } from '../desktop-close.js';
import { groupFrames, ZoneGroupFrames } from './ZoneGroups.js';
import {
  RegionControls,
  RegionDetails,
  RegionIcon,
  RegionTitle,
  regionSummaries,
} from './RegionControls.js';
import { notePosition } from '../notes/note-placement.js';
import { ShareSelection } from './ShareSelection.js';
import { SelectionToolbar, type SelectionCommand } from './SelectionToolbar.js';
import { drawZone, resizeZone, zoneHandles, type ZoneEdge } from './zone-geometry.js';

const MaterialHealthDialog = lazy(() => import('./MaterialHealthDialog.js'));
const TagDialog = lazy(() =>
  import('./TagDialog.js').then((module) => ({ default: module.TagDialog })),
);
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
  | {
      kind: 'pan';
      pointerId: number;
      anchor: Point;
      start: Point;
      moved: boolean;
      protectClick: boolean;
    }
  | { kind: 'draw-zone'; pointerId: number; anchor: Point; start: Point }
  | { kind: 'select-box'; pointerId: number; anchor: Point; add: boolean }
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
      link?: HTMLAnchorElement;
      linkDragged?: boolean;
      origin: Point;
      snapping?: { bounds: Rect; neighbors: readonly Rect[] };
      revision: number;
    };

type DragPreview = DragIntent & { guides?: Guide[] };
type PendingMove = { move: DragIntent; result: SaveResult | null };
type StagedCard = { nodeId: string; zoneId: string; revision: number };
type LayoutUndo = { revision: number } & (
  { kind: 'local'; cardId: string; zoneId: string } | { kind: 'board' }
);
function BoardUndoNotice({
  disabled,
  undo,
  dismiss,
}: {
  disabled: boolean;
  undo: () => void;
  dismiss: () => void;
}) {
  const actions = useRef<HTMLDivElement>(null);
  const expire = useEffectEvent(dismiss);
  useEffect(() => {
    const panel = actions.current?.closest('section');
    if (!panel || disabled) return;
    let timer: number;
    function restart() {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (!panel?.matches(':hover, :focus-within')) expire();
      }, 10000);
    }
    restart();
    panel.addEventListener('mouseleave', restart);
    panel.addEventListener('focusout', restart);
    return () => {
      window.clearTimeout(timer);
      panel.removeEventListener('mouseleave', restart);
      panel.removeEventListener('focusout', restart);
    };
  }, [disabled]);

  return (
    <div ref={actions} className="local-reflow-actions">
      <button type="button" disabled={disabled} onClick={undo}>
        撤销整板布局
      </button>
      <button type="button" onClick={dismiss}>
        关闭撤销提示
      </button>
    </div>
  );
}

type RemovableMedia = CanvasNode['kind'];
type FocusView = {
  kind: 'zone' | 'group';
  id: string;
  previousCamera: Camera;
  isolated: boolean;
};
const snapPreference = 'atlasdesk.grid-snap';
const importSizes = { markdown: MARKDOWN_NODE_SIZE, image: IMAGE_NODE_SIZE, file: FILE_NODE_SIZE };
const fileLimitLabels = { markdown: '128 KiB', image: '10 MiB', file: '25 MiB' };

interface CanvasProps {
  openTransfer?: (mode: 'copy' | 'move', ids: readonly string[], sourceZoneId?: string) => void;
  token: string;
  board: BoardState;
  actions: BoardActions;
  navigation: Navigation;
  boardControls: (fromSelection: ((mode: 'copy' | 'move') => void) | null) => ReactNode;
  sessionControls: ReactNode;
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

export function Canvas({
  openTransfer,
  token,
  board,
  actions,
  boardControls,
  sessionControls,
  navigation,
}: CanvasProps) {
  const browser = useCardBrowser(board);
  const { opened: recordOpen } = browser;
  const [relationsOpen, showRelations] = useState(false);
  const [lines, showLines] = useState(false);
  const access = { boards: navigation.boards, load: actions.references };
  const index = useReferences(
    actions.references,
    relationsOpen || lines ? board.boardId : '',
    board.revision,
  );
  const [healthOpen, setHealthOpen] = useState(false);
  const [tagsOpen, setTagsOpen] = useState(false);
  const inCanvas = browser.view === 'canvas';
  const viewport = useRef<HTMLDivElement>(null);
  const views = useCameraViews(board.boardId);
  const { camera, setCamera, remember } = views;
  const workingCamera = useRef(camera);
  const dragPoint = useRef<DragPreview | null>(null);
  const draftBox = useRef<Rect | null>(null);
  const zoneNameInput = useRef<HTMLInputElement>(null);
  const gesture = useRef<Gesture | null>(null);
  const frame = useRef<number | null>(null);

  const [settledOverview, setSettledOverview] = useState(false);
  const [located, setLocated] = useState<Pick<SearchHit, 'id' | 'kind'> | null>(null);
  const [drag, setDrag] = useState<DragPreview | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [pending, setPending] = useState<PendingMove | null>(null);
  const [editor, setEditor] = useState<EditorTarget | null>(null);
  const [linkTitleTarget, setLinkTitleTarget] = useState<LinkNode | null>(null);
  const [fileNameTarget, setFileNameTarget] = useState<FileNode | ImageNode | MarkdownNode | null>(
    null,
  );
  const [pendingLinks, setPendingLinks] = useState<PendingLinks | null>(null);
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
  const [mediaMessage, setMediaMessage] = useState<ReactNode>('');
  const [previewingId, setPreviewingId] = useState<string | null>(null);
  const [zoneName, setZoneName] = useState<string | null>(null);
  const [drawingZone, setDrawingZone] = useState(false);
  const [mode, setMode] = useState(readCanvasMode);
  const [spacePan, setSpacePan] = useState(false);
  const [panning, setPanning] = useState(false);
  const captureOwner = useRef<Element | null>(null);
  const panOnly = mode === 'browse' || spacePan;
  const [dragBox, setDragBox] = useState<Rect | null>(null);
  const [selectionBox, setSelectionBox] = useState<Rect | null>(null);
  const [selecting, setSelecting] = useState(false);
  const shareManager = useRef<React.ComponentRef<typeof ShareSelection>>(null);
  const organizeTrigger = useRef<HTMLButtonElement>(null);
  const [shareTriggerHost, setShareTriggerHost] = useState<HTMLDivElement | null>(null);
  const [cardSelection, setCardSelection] = useState<ReadonlySet<string>>(() => new Set());
  const [selectionAnchor, setSelectionAnchor] = useState<string | null>(null);
  const [zoneSelection, setZoneSelection] = useState<{
    revision: number;
    cards: CanvasNode[];
  } | null>(null);
  const [zoneDraft, setZoneDraft] = useState<Rect | null>(null);
  const [selectedZoneId, setSelectedZoneId] = useState<string | null>(null);
  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(null);
  const [focusView, setFocusView] = useState<FocusView | null>(null);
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
  const summaries = useMemo(() => regionSummaries(board), [board]);
  const locked = useMemo(() => lockedZoneIds(board), [board]);
  const foldedGroupZones = useMemo(
    () =>
      new Set(
        board.zoneGroups
          ?.filter(({ settings }) => settings?.collapsed)
          .flatMap(({ zoneIds }) => zoneIds),
      ),
    [board.zoneGroups],
  );
  const focusedRegion =
    focusView?.kind === 'zone'
      ? board.zones.find(({ id }) => id === focusView.id)
      : board.zoneGroups?.find(({ id }) => id === focusView?.id);
  const isolatedZones =
    focusView?.isolated && focusedRegion
      ? new Set('zoneIds' in focusedRegion ? focusedRegion.zoneIds : [focusedRegion.id])
      : undefined;
  const locatedZoneId =
    located?.kind === 'zone'
      ? located.id
      : located && board.nodes.find(({ id }) => id === located.id)?.zoneId;
  const selectedZoneLocked = !!selectedZone && locked.has(selectedZone.id);
  function outsideFocus(zoneId: string | null) {
    return !!isolatedZones && (zoneId === null || !isolatedZones.has(zoneId));
  }
  function insideFoldedGroup(zoneId: string) {
    return foldedGroupZones.has(zoneId) && !(focusView?.kind === 'zone' && focusView.id === zoneId);
  }
  const foldedZones = new Set(
    board.zones.filter(({ settings }) => settings?.collapsed).map(({ id }) => id),
  );
  const dropZones = board.zones.filter(
    ({ id }) => !outsideFocus(id) && !insideFoldedGroup(id) && !foldedZones.has(id),
  );
  const selectedCards = useMemo(
    () => browser.cards.filter(({ id }) => cardSelection.has(id)),
    [browser.cards, cardSelection],
  );
  const transferSelection = openTransfer
    ? (mode: 'copy' | 'move') =>
        openTransfer(
          mode,
          selectedCards.map(({ id }) => id),
        )
    : null;
  const selectionLocked = selectedCards.some(({ zoneId }) => zoneId !== null && locked.has(zoneId));
  const translatingSelection = preview?.kind === 'selection' ? preview : undefined;
  const translatingIds = new Set(translatingSelection?.nodeIds);
  const translatingCards = translatingSelection
    ? board.nodes.filter(({ id }) => translatingIds.has(id))
    : [];
  const selectionDelta =
    translatingSelection && translatingCards.length
      ? constrainCardTranslation(translatingCards, translatingSelection.delta)
      : undefined;
  const selectedZoneExpanded = !!selectedZone && dropZones.includes(selectedZone);
  const insertionZone = selectedZoneExpanded && !selectedZoneLocked ? selectedZone : undefined;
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
  const visibleFrames = isolatedZones
    ? frames.filter(({ group }) => focusView?.kind === 'group' && group.id === focusView.id)
    : frames;
  const drawnBounds = dragBox ?? zoneDraft;
  const editedBounds = drawnBounds ?? resizedBounds;
  const prospectiveMembers = zoneSelection
    ? new Set(zoneSelection.cards.map((card) => card.id))
    : editedBounds
      ? new Set(
          zoneMembers(board.nodes, editedBounds, resizedBounds ? resizePreview?.id : undefined).map(
            ({ id }) => id,
          ),
        )
      : undefined;
  const movingNode =
    drag?.kind === 'node' ? board.nodes.find((node) => node.id === drag.id) : undefined;
  const candidateZone =
    movingNode && drag?.kind === 'node' ? findDropZone(dropZones, movingNode, drag.position) : null;
  const candidateTitle = board.zones.find(({ id }) => id === candidateZone)?.title;
  const previousTitle = board.zones.find(({ id }) => id === movingNode?.zoneId)?.title;
  const selectedSummary = selectedZone && summaries.zones.get(selectedZone.id);
  const selectedMembers = selectedSummary?.total;
  const selectedGroupSummary = selectedGroup && summaries.groups.get(selectedGroup.id);
  const nameVisible = zoneDraft !== null;
  useEffect(() => {
    if (nameVisible) zoneNameInput.current?.focus();
  }, [nameVisible]);

  const editMarkdown = useCallback(
    (node: MarkdownNode) => {
      if (!waiting && !mediaRunning.current) {
        recordOpen(node.id);
        setEditor({ kind: 'edit', node, revision: board.revision });
      }
    },
    [board.revision, setEditor, waiting, recordOpen],
  );

  function viewportCenter() {
    return { x: size.width / 2, y: size.height / 2 };
  }

  function cardIsShown(node: CanvasNode) {
    return (
      browser.ids.has(node.id) &&
      !outsideFocus(node.zoneId) &&
      (node.zoneId === null ||
        located?.id === node.id ||
        (!insideFoldedGroup(node.zoneId) && !foldedZones.has(node.zoneId)))
    );
  }

  function clearSelection() {
    setCardSelection(new Set());
    setSelectionAnchor(null);
  }

  function selectCard(id: string, toggle: boolean, range: boolean, fromResults = false) {
    const ids = new Set(toggle ? selectedCards.map((card) => card.id) : []);
    if (range && selectionAnchor) {
      const order = fromResults ? browser.cards : browser.cards.filter(cardIsShown);
      const start = order.findIndex((card) => card.id === selectionAnchor);
      const end = order.findIndex((card) => card.id === id);
      if (start >= 0 && end >= 0) {
        for (const card of order.slice(Math.min(start, end), Math.max(start, end) + 1))
          ids.add(card.id);
        setCardSelection(ids);
        return;
      }
    }
    if (toggle && ids.has(id)) ids.delete(id);
    else ids.add(id);
    setCardSelection(ids);
    setSelectionAnchor(id);
  }

  function newMarkdown() {
    if (mediaRunning.current) return;
    const view = {
      ...screenToWorld({ x: 0, y: 0 }, workingCamera.current),
      width: size.width / workingCamera.current.zoom,
      height: size.height / workingCamera.current.zoom,
    };
    const position = insertionZone
      ? appendPositionInZone(insertionZone, board.nodes, MARKDOWN_NODE_SIZE)
      : notePosition(board, view, placement(viewportCenter(), MARKDOWN_NODE_SIZE));
    if (!position || (selectedZone && !insertionZone)) {
      setMediaMessage(
        selectedZone
          ? '当前分区无法放入便签，请选择其他分区或点击空白处重新选定落点。'
          : '当前视口没有足够空位，请平移或缩小画布后重新选择落点。',
      );
      return;
    }
    setMediaMessage('');
    setEditor({
      kind: 'create',
      id: crypto.randomUUID(),
      position,
      revision: board.revision,
      view,
      zone: insertionZone,
    });
  }

  const { revealFile: requestRevealFile } = actions;
  const revealFile = useCallback(
    async (id: string) => setMediaMessage(await requestRevealFile(id)),
    [requestRevealFile, setMediaMessage],
  );

  const runMedia = useCallback(
    async (job: () => Promise<ReactNode>) => {
      if (waiting || editor || gesture.current || mediaRunning.current) return;
      mediaRunning.current = true;
      const finish = beginWrite();
      setMediaBusy(true);
      setMediaMessage('');
      try {
        setMediaMessage(await job());
      } finally {
        mediaRunning.current = false;
        finish();
        setMediaBusy(false);
      }
    },
    [editor, setMediaMessage, waiting],
  );

  function alignSelection(mode: Alignment) {
    if (selectionLocked) return;
    void runMedia(async () => {
      const moves = alignCards(selectedCards, mode);
      if (!moves)
        return mode === 'spaceX' || mode === 'spaceY'
          ? '首尾之间空间不足，请先拉开距离。'
          : '对齐位置超出画布范围。';
      const result = await actions.saveArrangement({
        expectedRevision: board.revision,
        zoneOps: [],
        moves,
      });
      if (result.kind === 'conflict') return '画布有变化，请重新核对选区。';
      return result.kind === 'saved' ? '已应用' + alignments[mode] + '。' : result.message;
    });
  }

  function runSelection(command: SelectionCommand) {
    void runMedia(async () => {
      try {
        if (command.action === 'export') {
          const result = await actions.exportSelection(command);
          return `已导出 ${result.count} 项到 ${result.directory}。`;
        }
        if (command.action === 'open') {
          const { opened, failed } = await actions.openSelection(command);
          if (opened) recordOpen(command.nodeIds.filter((id) => !failed.includes(id)));
          const missing = selectedCards.filter(({ id }) => failed.includes(id)).map(nodeLabel);
          return failed.length
            ? `已打开 ${opened} 项，无法打开 ${failed.length} 项${missing.length ? `（${missing.join('、')}）` : ''}。`
            : `已打开 ${opened} 项。`;
        }
        const result = await actions.mutateSelection(command);
        if (result.kind === 'conflict') return '画布有变化，请重新核对选区。';
        if (result.kind === 'failed') return result.message;
        if (command.action === 'delete') clearSelection();
        return {
          copy: '已复制选区。',
          delete: '已将选区移到回收站。',
          join: '已更新选区归属。',
          resize: '已调整选区尺寸。',
        }[command.action];
      } catch (error) {
        return error instanceof Error ? error.message : '选区操作失败。';
      }
    });
  }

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
    if (classifyUrls(board.nodes, [url])[0]!.kind === 'existing') {
      setPendingLinks({
        links: [{ url, title }],
        position: { point, zoneId },
        revision: board.revision,
      });
      return;
    }
    saveLink(url, point, title, zoneId);
  }

  function saveLink(url: string, point: Point, title?: string, zoneId?: string) {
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
        if (!window.confirm(`要将这张${label}移入回收站吗？`)) return '';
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
          recordOpen(id);
          return '';
        } catch {
          return '无法打开托管文件。';
        }
      });
    },
    [actions, runMedia, recordOpen],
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
    const url = event.clipboardData.getData('text/plain').trim();
    if (!file && !parseCardUrl(url)) return;
    event.preventDefault();
    const center = viewportCenter();
    if (file) addFiles([file], center, insertionZone?.id);
    else if (url) addLink(url, center, undefined, insertionZone?.id);
  }

  function onDrop(event: ReactDragEvent<HTMLDivElement>) {
    const files = event.dataTransfer.types.includes('Files');
    const url = (
      event.dataTransfer
        .getData('text/uri-list')
        .split(/\r?\n/)
        .find((line) => line && !line.startsWith('#')) ?? event.dataTransfer.getData('text/plain')
    ).trim();
    event.preventDefault();
    if (!files && !parseCardUrl(url)) return;
    if (mediaRunning.current) return;
    setMediaMessage('');
    const point = localPoint(event, event.currentTarget);
    const zoneId =
      findDropZone(
        dropZones,
        { width: 0, height: 0, zoneId: null },
        screenToWorld(point, workingCamera.current),
      ) ?? undefined;
    if (!files) {
      addLink(url, point, undefined, zoneId);
      return;
    }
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
      const boxSelecting = gesture.current?.kind === 'select-box';
      setDragBox(boxSelecting ? null : draftBox.current);
      setSelectionBox(boxSelecting ? draftBox.current : null);
    });
  }, [setCamera]);

  useEffect(() => {
    const element = viewport.current;
    let lastWheel = -Infinity;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setSize({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
    observer.observe(element);

    function wheel(event: WheelEvent) {
      if (!element) return;
      if (
        !gesture.current &&
        event.target instanceof Element &&
        event.target.closest('.note-card-body') &&
        event.shiftKey
      ) {
        event.preventDefault();
        event.target.closest('.note-card-body')?.scrollBy(0, event.deltaY || event.deltaX);
        return;
      }
      event.preventDefault();
      if (gesture.current && gesture.current.kind !== 'drag') return;
      if (event.timeStamp - lastWheel > 350) remember(workingCamera.current);
      lastWheel = event.timeStamp;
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
  }, [paint, remember]);

  const suppressLinkClick = useRef<HTMLAnchorElement | undefined>(undefined);
  const suppressDragClick = useRef(false);
  const suppressDragDoubleClick = useRef(false);

  function capturePointer(owner: Element, id: number) {
    captureOwner.current = owner;
    owner.setPointerCapture(id);
  }

  function startPan(event: ReactPointerEvent<HTMLDivElement>, point: Point, protectClick = false) {
    const { offset } = workingCamera.current;
    gesture.current = {
      kind: 'pan',
      pointerId: event.pointerId,
      anchor: { x: point.x - offset.x, y: point.y - offset.y },
      start: point,
      moved: false,
      protectClick,
    };
    // Leave click defaults and target resolution alone until this is actually a drag.
    if (!protectClick) {
      capturePointer(event.currentTarget, event.pointerId);
      event.preventDefault();
    }
  }

  function changeMode(next: CanvasMode) {
    if (gesture.current) clearGesture(true);
    setSpacePan(false);
    setSelecting(false);
    cancelDraw();
    setMode(next);
    rememberCanvasMode(next);
  }

  const handleModeKey = useEffectEvent((event: KeyboardEvent) => {
    if (!inCanvas || editor || blocksCanvasShortcut(event)) return;
    const key = event.key.toLowerCase();
    if (key === 'h' || key === 'v') {
      event.preventDefault();
      if (!event.repeat) changeMode(key === 'h' ? 'browse' : 'edit');
    } else if (event.code === 'Space' || event.key === ' ') {
      event.preventDefault();
      if (event.repeat) return;
      if (gesture.current && gesture.current.kind !== 'pan') clearGesture(true);
      setSpacePan(true);
    }
  });
  const resetModeGesture = useEffectEvent(() => {
    setSpacePan(false);
    if (gesture.current) clearGesture(true);
  });
  useEffect(() => {
    function keydown(event: KeyboardEvent) {
      handleModeKey(event);
    }
    function keyup(event: KeyboardEvent) {
      if (event.code === 'Space' || event.key === ' ') setSpacePan(false);
    }
    function reset() {
      resetModeGesture();
    }
    window.addEventListener('keydown', keydown);
    window.addEventListener('keyup', keyup);
    window.addEventListener('blur', reset);
    window.addEventListener('pagehide', reset);
    document.addEventListener('visibilitychange', reset);
    return () => {
      window.removeEventListener('keydown', keydown);
      window.removeEventListener('keyup', keyup);
      window.removeEventListener('blur', reset);
      window.removeEventListener('pagehide', reset);
      document.removeEventListener('visibilitychange', reset);
    };
  }, []);

  useEffect(() => {
    const frameId = requestAnimationFrame(() => resetModeGesture());
    return () => cancelAnimationFrame(frameId);
  }, [board.boardId, inCanvas]);

  function onPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.isPrimary) {
      suppressLinkClick.current = undefined;
      suppressDragClick.current = false;
    }
    if (!event.isPrimary || (event.button !== 0 && event.button !== 1) || gesture.current) return;
    const element = event.target instanceof Element ? event.target : null;
    if (located && !element?.closest('[data-node-id], [data-zone-region]')) setLocated(null);
    const point = localPoint(event, event.currentTarget);
    const current = workingCamera.current;
    const worldPoint = screenToWorld(point, current);
    if (event.button === 1) {
      event.currentTarget.focus({ preventScroll: true });
      startPan(event, point);
      return;
    }
    const zoneHandle = element?.closest<HTMLElement>('[data-zone-handle]');
    const groupHandle = element?.closest<HTMLElement>('[data-zone-group-handle]');
    const link = element?.closest<HTMLAnchorElement>('a.web-card-title[href]') ?? undefined;
    if (panOnly) {
      const handle = zoneHandle ?? groupHandle;
      const control = element?.closest(canvasInteractiveTarget);
      if (control && control !== handle && control !== link) return;
      if (link && (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)) return;
      const card = element?.closest<HTMLElement>('[data-node-id]');
      const id = card?.dataset.nodeId;
      const toggle = event.ctrlKey || event.metaKey;
      if (!spacePan && id && (toggle || event.shiftKey)) {
        selectCard(id, toggle, event.shiftKey);
        event.preventDefault();
        return;
      }
      (link ?? handle ?? event.currentTarget).focus({ preventScroll: true });
      // Box selection is an explicit, non-mutating tool, even in browse mode.
      if (!spacePan && selecting && !handle && !link && !card) {
        startSelectionBox(event, worldPoint, toggle || event.shiftKey);
        return;
      }
      startPan(event, point, true);
      return;
    }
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
      capturePointer(event.currentTarget, event.pointerId);
      event.preventDefault();
      paint();
      return;
    }
    if (event.button === 0 && resizeEdge && selectedZone && !selectedZoneLocked) {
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
      capturePointer(event.currentTarget, event.pointerId);
      event.preventDefault();
      return;
    }
    // Other controls retain their native interaction. Modified link clicks still open as links.
    if (
      event.button === 0 &&
      element?.closest('button, a') &&
      !zoneHandle &&
      !groupHandle &&
      (!link || event.ctrlKey || event.metaKey || event.shiftKey)
    )
      return;
    (link ?? event.currentTarget).focus({ preventScroll: true });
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
    const toggle = event.ctrlKey || event.metaKey;
    if (node && (toggle || event.shiftKey)) {
      if (waiting || mediaRunning.current) return;
      selectCard(node.id, toggle, event.shiftKey);
      event.preventDefault();
      return;
    }
    if (event.button === 0 && !zone && !group && !node && (selecting || event.shiftKey)) {
      if (waiting || mediaRunning.current) return;
      startSelectionBox(event, worldPoint, toggle || event.shiftKey);
      return;
    }
    if (event.button === 0 && !zoneDraft) {
      const areaId = element?.closest<HTMLElement>('[data-zone-region]')?.dataset.zoneRegion;
      setSelectedGroupId(group?.group.id ?? null);
      setSelectedZoneId(group ? null : (node?.zoneId ?? zone?.id ?? areaId ?? null));
      setConfirmZoneRemoval(false);
    }
    const original = node ?? zone ?? group?.bounds;
    const capture =
      (node ? (link ?? target) : group ? groupHandle : zoneHandle) ?? event.currentTarget;
    if (original) {
      if (waiting || mediaRunning.current) return;
      const alreadySelected = node && cardSelection.has(node.id) && browser.ids.has(node.id);
      const dragSelection = node && (alreadySelected || selecting);
      if (node && selecting && !alreadySelected) selectCard(node.id, false, false);
      else if (node && !alreadySelected && selectedCards.length) clearSelection();
      if (alreadySelected && selectionLocked) {
        setMediaMessage('选区包含已锁定的卡片，请解锁后移动整批。');
        return;
      }
      if (
        (node?.zoneId && locked.has(node.zoneId)) ||
        (zone && locked.has(zone.id)) ||
        group?.group.zoneIds.some((id) => locked.has(id))
      )
        return;
      const position = node ? displayedPosition(target!, node) : original;
      const item = dragSelection
        ? {
            kind: 'selection' as const,
            id: node.id,
            nodeIds: alreadySelected ? selectedCards.map(({ id }) => id) : [node.id],
            delta: { x: 0, y: 0 },
          }
        : node
          ? { kind: 'node' as const, id: node.id, position }
          : group
            ? {
                kind: 'zone-group' as const,
                id: group.group.id,
                zoneIds: group.group.zoneIds,
                delta: { x: 0, y: 0 },
              }
            : { kind: 'zone' as const, id: zone!.id, delta: { x: 0, y: 0 } };
      const moving = alreadySelected ? selectedCards : node ? [node] : [];
      const snapping = node
        ? {
            bounds: enclosingRect(moving[0]!, moving.slice(1)),
            neighbors: browser.cards.filter(
              (card) =>
                card.id !== node.id &&
                (!alreadySelected || !cardSelection.has(card.id)) &&
                cardIsShown(card) &&
                intersects(card, world),
            ),
          }
        : undefined;
      const origin = item.kind === 'selection' && snapping ? snapping.bounds : position;
      gesture.current = {
        kind: 'drag',
        snapping,
        link,
        pointerId: event.pointerId,
        item,
        origin,
        revision: board.revision,
        start: point,
        anchor: { x: worldPoint.x - origin.x, y: worldPoint.y - origin.y },
      };
      dragPoint.current = item;
      paint();
    } else {
      if (event.button === 0 && selectedCards.length) clearSelection();
      startPan(event, point);
      return;
    }
    capturePointer(capture, event.pointerId);
    event.preventDefault();
  }

  function startSelectionBox(
    event: ReactPointerEvent<HTMLDivElement>,
    anchor: Point,
    add: boolean,
  ) {
    gesture.current = { kind: 'select-box', pointerId: event.pointerId, anchor, add };
    capturePointer(event.currentTarget, event.pointerId);
    event.preventDefault();
  }

  function updatePointer(event: ReactPointerEvent<HTMLDivElement>, active: Gesture) {
    const point = localPoint(event, event.currentTarget);
    if (active.kind === 'pan') {
      if (!active.moved) {
        if (Math.hypot(point.x - active.start.x, point.y - active.start.y) <= 2) return;
        active.moved = true;
        remember(workingCamera.current);
        setPanning(true);
        if (active.protectClick) capturePointer(event.currentTarget, active.pointerId);
      }
      workingCamera.current = {
        ...workingCamera.current,
        offset: { x: point.x - active.anchor.x, y: point.y - active.anchor.y },
      };
    } else if (active.kind === 'draw-zone') {
      draftBox.current = drawZone(
        active.anchor,
        screenToWorld(point, workingCamera.current),
        snap && !event.altKey,
      );
    } else if (active.kind === 'select-box') {
      const end = screenToWorld(point, workingCamera.current);
      draftBox.current = {
        x: Math.min(active.anchor.x, end.x),
        y: Math.min(active.anchor.y, end.y),
        width: Math.abs(active.anchor.x - end.x),
        height: Math.abs(active.anchor.y - end.y),
      };
    } else if (active.kind === 'resize-zone') {
      const worldPoint = screenToWorld(point, workingCamera.current);
      dragPoint.current = {
        kind: 'resize-zone',
        id: active.id,
        edge: active.edge,
        delta: { x: worldPoint.x - active.anchor.x, y: worldPoint.y - active.anchor.y },
        snap: snap && !event.altKey,
      };
    } else {
      if (active.link && !active.linkDragged) {
        if (Math.hypot(point.x - active.start.x, point.y - active.start.y) <= 2) return;
        active.linkDragged = true;
      }
      const raw = dragPosition(point, workingCamera.current, active.anchor);
      let position = snap && !event.altKey ? snapToGrid(raw) : raw;
      let guides: Guide[] = [];
      if (active.snapping && !event.altKey) {
        const { bounds, neighbors } = active.snapping;
        const result = snapCards(
          { ...bounds, ...raw },
          neighbors,
          workingCamera.current.zoom,
          snap,
        );
        guides = result.guides;
        position = result.position;
      }
      dragPoint.current =
        active.item.kind === 'node'
          ? { ...active.item, position, guides }
          : {
              ...active.item,
              guides,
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
    if (move.kind === 'selection') {
      setPending({ move, result: null });
      const result = await actions.mutateSelection({
        action: 'move',
        expectedRevision: revision,
        nodeIds: move.nodeIds,
        dx: move.delta.x,
        dy: move.delta.y,
      });
      setPending({ move, result });
      return;
    }
    const request = arrangementFor(board, move, revision, dropZones);
    if (!request) {
      if (move.kind === 'zone-group') setMediaMessage('编组已变更，请重新选择后移动。');
      return;
    }
    if (
      request.moves.some(({ zoneId }) => zoneId && locked.has(zoneId)) ||
      (move.kind === 'node' &&
        board.nodes.some(
          ({ id, zoneId }) => id === move.id && zoneId !== null && locked.has(zoneId),
        ))
    ) {
      setMediaMessage('分区或编组已持久锁定，请解锁后重试。');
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
    if (active.kind === 'pan' && active.moved && active.protectClick)
      suppressDragClick.current = true;
    if (active.kind === 'drag' && active.linkDragged) suppressLinkClick.current = active.link;
    const move = dragPoint.current;
    const box = draftBox.current;
    clearGesture();
    if (active.kind === 'select-box' && box) {
      const ids = new Set(active.add ? selectedCards.map(({ id }) => id) : []);
      if (box.width * workingCamera.current.zoom > 2 && box.height * workingCamera.current.zoom > 2)
        for (const card of board.nodes)
          if (cardIsShown(card) && intersects(card, box)) ids.add(card.id);
      setCardSelection(ids);
      setSelectionAnchor([...ids].at(-1) ?? null);
    } else if (active.kind === 'draw-zone' && box) {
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

  function clearGesture(cancelled = false) {
    const active = gesture.current;
    const owner = captureOwner.current;
    gesture.current = null;
    captureOwner.current = null;
    if (cancelled && active) {
      suppressDragClick.current = true;
      if (owner?.hasPointerCapture(active.pointerId)) owner.releasePointerCapture(active.pointerId);
    }
    setPanning(false);
    dragPoint.current = null;
    draftBox.current = null;
    setDrag(null);
    setDragBox(null);
    setSelectionBox(null);
  }

  function onPointerCancel(event: ReactPointerEvent<HTMLDivElement>) {
    if (gesture.current?.pointerId !== event.pointerId) return;
    if (event.type === 'lostpointercapture' && event.target !== captureOwner.current) return;
    clearGesture(true);
    setSpacePan(false);
  }

  function jumpCamera(next: Camera) {
    if (gesture.current) return;
    remember(workingCamera.current);
    workingCamera.current = next;
    paint();
  }

  function setZoom(factor: number) {
    if (gesture.current) return;
    const current = workingCamera.current;
    remember(current);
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

    remember(workingCamera.current);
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

  function changeFilter(filter: Filter, savedId?: string) {
    clearSelection();
    setLocated(null);
    setSelectedZoneId(null);
    setSelectedGroupId(null);
    if (focusView?.isolated) setFocusView({ ...focusView, isolated: false });
    if (filter.scope !== browser.filter.scope) {
      if (filter.scope === 'recent') browser.setOrder('recent');
      const zone = board.zones.find((z) => z.id === filter.scope);
      if (zone) frameRect(zone, 1);
    }
    browser.setFilter(filter, savedId);
  }

  function recordWebsiteOpen(target: EventTarget) {
    if (!(target instanceof Element)) return;
    const id = target.closest('a.web-card-title[href]')?.closest<HTMLElement>('[data-node-id]')
      ?.dataset.nodeId;
    if (id) recordOpen(id);
  }

  function locateSearchHit(hit: Pick<SearchHit, 'id' | 'kind'>) {
    const items = hit.kind === 'zone' ? board.zones : board.nodes;
    const item = items.find(({ id }) => id === hit.id);
    if (!item) return;
    browser.setView('canvas');
    if (hit.kind !== 'zone') browser.visit(hit.id);
    if (window.matchMedia('(max-width: 700px)').matches) browser.setOpen(false);
    if (focusView?.isolated && outsideFocus('zoneId' in item ? item.zoneId : item.id))
      setFocusView({ ...focusView, isolated: false });
    frameRect(item, Math.max(workingCamera.current.zoom, hit.kind === 'zone' ? 0.1 : 0.65));
    setLocated({ id: hit.id, kind: hit.kind });
    requestAnimationFrame(() => viewport.current?.focus({ preventScroll: true }));
  }

  function followReference(boardId: string, id: string) {
    showRelations(false);
    if (boardId !== board.boardId) {
      if (navigation.boards.some((b) => b.id === boardId)) navigation.selectBoard(boardId, id);
      return;
    }
    const node = board.nodes.find((card) => card.id === id);
    if (!node) {
      setMediaMessage('引用卡片不可用。');
      return;
    }
    if (!browser.ids.has(id)) changeFilter(allCards);
    locateSearchHit(node);
  }
  const locateInitial = useEffectEvent(() => {
    if (navigation.initialCard) followReference(board.boardId, navigation.initialCard);
  });
  useEffect(() => {
    const frame = requestAnimationFrame(() => locateInitial());
    return () => cancelAnimationFrame(frame);
  }, []);

  function focusRegion(kind: FocusView['kind'], id: string) {
    if (gesture.current) return;
    const zone = kind === 'zone' ? board.zones.find((item) => item.id === id) : undefined;
    const frame = kind === 'group' ? frames.find(({ group }) => group.id === id) : undefined;
    const bounds = zone ?? frame?.bounds;
    if (!bounds) return;
    const collapsed = zone?.settings?.collapsed ?? frame?.group.settings?.collapsed;
    const ids = new Set(frame?.group.zoneIds ?? [id]);
    const previousCamera = focusView?.previousCamera ?? workingCamera.current;
    setFocusView({ kind, id, previousCamera, isolated: focusView?.isolated ?? false });
    setLocated(null);
    if (kind === 'group') selectGroup(id);
    else selectZone(id);
    if (collapsed) frameRect({ x: bounds.x, y: bounds.y, width: 250, height: 105 }, 1);
    else
      frameRect(
        enclosingRect(
          bounds,
          board.nodes.filter(({ zoneId }) => zoneId && ids.has(zoneId)),
        ),
        1,
      );
    viewport.current?.focus({ preventScroll: true });
  }

  function exitFocus() {
    if (!focusView) return;
    const active = gesture.current;
    if (active) clearGesture(true);
    workingCamera.current = focusView.previousCamera;
    setFocusView(null);
    setLocated(null);
    paint();
  }

  const world = visibleWorld(camera, size);
  // Keep the grid legible even when fitting a very wide board below the manual zoom range.
  const gridSize =
    GRID_SIZE *
    4 ** Math.max(0, Math.ceil(Math.log(0.35 / camera.zoom) / Math.log(4))) *
    camera.zoom;
  const conflict = waiting?.result?.kind === 'conflict' ? waiting.result : null;
  const failure = waiting?.result?.kind === 'failed' ? waiting.result : null;
  const canRetry =
    waiting &&
    (waiting.move.kind === 'zone-group'
      ? !!translateZones(board, waiting.move)
      : waiting.move.kind === 'selection'
        ? waiting.move.nodeIds.every((id) => board.nodes.some((node) => node.id === id))
        : (waiting.move.kind === 'node' ? board.nodes : board.zones).some(
            ({ id }) => id === waiting.move.id,
          ));

  function draftSelectedZone() {
    if (!selectedCards.length || selectionLocked) return;
    const box = enclosingRect(selectedCards[0]!, selectedCards.slice(1));
    const bounds = {
      x: box.x - GRID_SIZE,
      y: box.y - 2 * GRID_SIZE,
      width: box.width + 2 * GRID_SIZE,
      height: box.height + 3 * GRID_SIZE,
    };
    if (
      bounds.x < -MAX_AXIS ||
      bounds.y < -MAX_AXIS ||
      Math.max(bounds.width, bounds.height) > MAX_BOX_SIZE
    ) {
      setMediaMessage('选区超出分区尺寸或画布边界，请缩小选区或移离边界。');
      return;
    }
    setSelecting(false);
    setZoneSelection({ revision: board.revision, cards: selectedCards });
    setZoneDraft(bounds);
    setZoneName('分区 ' + (board.zones.length + 1));
  }

  function createZone(name: string) {
    const title = name.trim();
    if (!title || !zoneDraft) return;
    void runMedia(async () => {
      const zone = { id: crypto.randomUUID(), title, ...zoneDraft };
      const result = await actions.saveArrangement(
        zoneSelection
          ? {
              expectedRevision: zoneSelection.revision,
              zoneOps: [{ op: 'upsert', zone }],
              moves: zoneSelection.cards.map(({ id, x, y }) => ({
                nodeId: id,
                x,
                y,
                zoneId: zone.id,
              })),
            }
          : zonePlacement(board, zone, board.revision),
      );
      if (zoneSelection && result.kind === 'conflict') cancelDraw();
      if (zoneSelection && result.kind === 'saved') clearSelection();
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
    if (gesture.current?.kind === 'draw-zone') clearGesture(true);
    setDrawingZone(false);
    setZoneSelection(null);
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

  function selectZone(id: string) {
    setSelectedZoneId(id);
    setSelectedGroupId(null);
    setConfirmZoneRemoval(false);
  }

  function saveRegion(
    kind: FocusView['kind'],
    id: string,
    settings: RegionSettings,
    onSaved?: () => void,
  ) {
    void runMedia(async () => {
      const result = await actions.updateRegionSettings({
        expectedRevision: board.revision,
        kind,
        id,
        settings,
      });
      if (result.kind === 'conflict') return '画布已有更新，请核对当前分区设置后重试。';
      if (result.kind === 'failed') return result.message;
      onSaved?.();
      return '';
    });
  }

  function saveGroup(title: string, zoneIds: string[], id?: string) {
    void runMedia(async () => {
      const group = { id: id ?? crypto.randomUUID(), title, zoneIds };
      const result = await actions.updateZoneGroups({
        op: id ? 'update' : 'create',
        expectedRevision: board.revision,
        group,
      });
      if (result.kind === 'conflict') return '画布已有更新，请重新确认要编组的分区。';
      if (result.kind === 'failed') return result.message;
      setGroupFormOpen(false);
      selectGroup(group.id);
      return `已${id ? '更新' : '创建'}编组「${title}」。`;
    });
  }

  function dissolveGroup(group: ZoneGroup) {
    void runMedia(async () => {
      const result = await actions.updateZoneGroups({
        op: 'delete',
        expectedRevision: board.revision,
        groupId: group.id,
      });
      if (result.kind === 'conflict') return '画布已有更新，请重新确认编组。';
      if (result.kind === 'failed') return result.message;
      setGroupFormOpen(false);
      setSelectedGroupId(null);
      return `已解散编组「${group.title}」。`;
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
      setLayoutUndo({
        kind: 'local',
        cardId: reflowPlan.cardId,
        zoneId: reflowPlan.zoneId,
        revision: result.revision,
      });
      setReflowPlan(null);
      return '已应用局部重排。';
    });
  }

  function undoArrangement() {
    if (!layoutUndo || board.revision < layoutUndo.revision) return;
    void runMedia(async () => {
      const result = await actions.applyHistory({
        action: 'undo',
        expectedRevision: board.revision,
        operationRevision: layoutUndo.revision,
      });
      if (result.kind === 'conflict') return '画布已更新，请重试撤销。';
      if (result.kind === 'failed')
        return result.code === 'UNDO_CONFLICT'
          ? '受影响的布局或原位置已有变动，无法安全撤销。'
          : result.message;
      setLayoutUndo(null);
      if (layoutUndo.kind === 'board') return '已撤销整板布局。';
      const { cardId, zoneId } = layoutUndo;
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
    selectedBounds &&
    !panOnly &&
    !selectedZoneLocked &&
    selectedZoneExpanded &&
    !drawingZone &&
    !zoneDraft &&
    !layoutPreviewOpen
      ? worldToScreen(selectedBounds, camera)
      : undefined;
  const missingIcons = board.nodes.some((node) => node.kind === 'link' && !node.favicon);
  const currentLink = linkTitleTarget && board.nodes.find(({ id }) => id === linkTitleTarget.id);
  const currentFile = fileNameTarget && board.nodes.find(({ id }) => id === fileNameTarget.id);
  const zoneHint = drawingZone
    ? '拖框划定分区 · Esc 取消'
    : movingNode && candidateZone && locked.has(candidateZone)
      ? '目标分区已持久锁定'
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
  const navigationBusy =
    reflowBusy || layoutPreviewOpen || drawingZone || !!zoneDraft || !!drag || !!selectionBox;
  const controls = { browser, change: changeFilter, busy: navigationBusy };
  const results =
    browser.open || !inCanvas ? (
      <CardResults
        browser={browser}
        selected={cardSelection}
        select={(id, toggle, range) => selectCard(id, toggle, range, true)}
        busy={navigationBusy}
        locate={(node) => {
          if (!cardSelection.has(node.id)) selectCard(node.id, false, false);
          locateSearchHit(node);
        }}
      />
    ) : null;
  const surface = (
    <div
      className="canvas-frame"
      data-view={browser.view}
      data-desktop-editing={
        !!(
          drag ||
          waiting ||
          pendingDrop ||
          pendingLinks ||
          zoneDraft ||
          linkTitleTarget ||
          fileNameTarget ||
          tagsOpen ||
          layoutPreviewOpen
        )
      }
    >
      {!inCanvas && results}
      <div
        className="canvas-viewport"
        data-snap={snap}
        data-overview={overview}
        data-detail={overview ? 'overview' : camera.zoom < 0.75 ? 'preview' : 'detail'}
        data-zone-drawing={drawingZone && !spacePan}
        data-canvas-mode={mode}
        data-pan-only={panOnly}
        data-panning={panning}
        data-box-selecting={selecting && !spacePan}
        aria-label="画布"
        role="region"
        tabIndex={0}
        ref={viewport}
        onClickCapture={(event) => {
          const suppress = suppressDragClick.current;
          suppressDragClick.current = false;
          if (event.detail > 0 && suppress) {
            suppressDragDoubleClick.current = true;
            event.preventDefault();
            event.stopPropagation();
            return;
          }
          if (event.detail === 1) suppressDragDoubleClick.current = false;
          const link = suppressLinkClick.current;
          suppressLinkClick.current = undefined;
          if (
            link &&
            event.detail > 0 &&
            event.target instanceof Node &&
            link.contains(event.target)
          ) {
            event.preventDefault();
            event.stopPropagation();
          }
        }}
        onDoubleClickCapture={(event) => {
          if (!suppressDragDoubleClick.current) return;
          suppressDragDoubleClick.current = false;
          event.preventDefault();
          event.stopPropagation();
        }}
        onClick={(event) => {
          if (event.button === 0) recordWebsiteOpen(event.target);
        }}
        onAuxClick={(event) => {
          if (event.button === 1) recordWebsiteOpen(event.target);
        }}
        onPaste={onPaste}
        onDragOver={(event) => {
          if (
            event.dataTransfer.types.some((t) =>
              ['Files', 'text/uri-list', 'text/plain'].includes(t),
            )
          ) {
            event.preventDefault();
            event.dataTransfer.dropEffect = 'copy';
          }
        }}
        onDrop={onDrop}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerLeave={(event) => {
          const active = gesture.current;
          if (
            active?.kind === 'pan' &&
            !active.moved &&
            active.protectClick &&
            active.pointerId === event.pointerId
          )
            clearGesture(true);
        }}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onLostPointerCapture={onPointerCancel}
        onKeyDown={(event) => {
          if (
            event.target === event.currentTarget &&
            selectedCards.length > 0 &&
            !panOnly &&
            !waiting &&
            !mediaRunning.current &&
            !gesture.current &&
            !layoutPreviewOpen
          ) {
            const delta = zoneMoveKeys[event.key];
            if (delta) {
              event.preventDefault();
              if (selectionLocked) setMediaMessage('选区包含已锁定的卡片，请解锁后移动整批。');
              else
                void commit(
                  {
                    kind: 'selection',
                    id: selectedCards[0]!.id,
                    nodeIds: selectedCards.map(({ id }) => id),
                    delta,
                  },
                  board.revision,
                );
              return;
            }
          }
          if (event.key !== 'Escape') return;
          if (layoutPreviewOpen && !mediaRunning.current) {
            setReflowPlan(null);
            setBoardArrangementOpen(false);
            setGroupFormOpen(false);
            return;
          }
          if (located) setLocated(null);
          if (drawingZone || zoneDraft) cancelDraw();
          else if (
            gesture.current?.kind === 'resize-zone' ||
            gesture.current?.kind === 'select-box'
          )
            clearGesture(true);
          else if (selectedCards.length || selecting) {
            clearSelection();
            setSelecting(false);
          } else if (focusView) exitFocus();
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
          {lines && index && <RelationLines board={board} index={index} visible={cardIsShown} />}
          {displayedZones
            .filter(
              (zone) =>
                !outsideFocus(zone.id) &&
                (!insideFoldedGroup(zone.id) || locatedZoneId === zone.id) &&
                ((preview?.kind === 'zone' && zone.id === preview.id) ||
                  zone.id === resizePreview?.id ||
                  intersects(zone, world)),
            )
            .map((zone) => (
              <div
                key={zone.id}
                className="canvas-zone"
                role="group"
                aria-label={zone.title}
                data-zone-region={zone.id}
                data-collapsed={!!zone.settings?.collapsed}
                data-locked={locked.has(zone.id)}
                data-search-highlight={located?.kind === 'zone' && located.id === zone.id}
                data-selected-zone={!layoutPreviewOpen && selectedZoneId === zone.id}
                data-drop-target={candidateZone === zone.id}
                style={
                  {
                    left: zone.x,
                    top: zone.y,
                    width: zone.settings?.collapsed ? 0 : zone.width,
                    height: zone.settings?.collapsed ? 0 : zone.height,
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
                  title={zone.settings?.description ?? zone.title}
                  aria-label={`${panOnly ? '选择分区' : '移动分区'} ${zone.title}`}
                  onClick={() => selectZone(zone.id)}
                  onDoubleClick={() => focusRegion('zone', zone.id)}
                  onKeyDown={(event) => {
                    const step = zoneMoveKeys[event.key];
                    if (
                      !step ||
                      panOnly ||
                      locked.has(zone.id) ||
                      waiting ||
                      mediaRunning.current ||
                      gesture.current
                    )
                      return;
                    event.preventDefault();
                    void commit({ kind: 'zone', id: zone.id, delta: step }, board.revision);
                  }}
                >
                  <RegionTitle
                    region={zone}
                    summary={summaries.zones.get(zone.id)}
                    locked={locked.has(zone.id)}
                  />
                  {overview && !zone.settings?.collapsed && (
                    <span className="overview-count">
                      {summaries.zones.get(zone.id)?.total ?? 0} 张
                    </span>
                  )}
                </button>
              </div>
            ))}
          {inCanvas &&
            board.nodes.map((node) => {
              if (!cardIsShown(node)) return null;
              const override =
                preview?.kind === 'node' && preview.id === node.id
                  ? preview.position
                  : selectionDelta && translatingIds.has(node.id)
                    ? plus(node, selectionDelta)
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
                  tags={browser.tagsByCard.get(node.id)}
                  x={override?.x ?? node.x}
                  y={override?.y ?? node.y}
                  direct={!!override || !visible}
                  simple={overview}
                  selected={
                    cardSelection.has(node.id) || !!(selectionBox && intersects(node, selectionBox))
                  }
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
                  loadBody={camera.zoom >= 1.25 ? actions.loadMarkdown : undefined}
                  editMarkdown={editMarkdown}
                  loadAsset={actions.loadAsset}
                  loadAttachmentPreview={actions.loadAttachmentPreview}
                  revealFile={revealFile}
                  deleteMedia={deleteMedia}
                  refreshLink={refreshLink}
                  editLinkTitle={setLinkTitleTarget}
                  editFileName={setFileNameTarget}
                  openAttachment={openManagedFile}
                  previewing={previewingId === node.id}
                />
              );
            })}
          {selectionBox && (
            <div
              className="selection-marquee"
              aria-hidden="true"
              style={{
                left: selectionBox.x,
                top: selectionBox.y,
                width: selectionBox.width,
                height: selectionBox.height,
              }}
            />
          )}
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
            frames={visibleFrames}
            world={world}
            selectedId={layoutPreviewOpen ? undefined : selectedGroup?.id}
            summaries={summaries.groups}
            locked={locked}
            canMove={!panOnly}
            select={selectGroup}
            focus={(id) => focusRegion('group', id)}
            move={(group, delta) => {
              if (!waiting && !mediaRunning.current && !gesture.current) {
                void commit(
                  { kind: 'zone-group', id: group.id, zoneIds: group.zoneIds, delta },
                  board.revision,
                );
              }
            }}
          />
          {drag?.guides?.map(({ axis, value, from, to }) => (
            <div
              key={axis}
              aria-hidden="true"
              className="alignment-guide"
              data-axis={axis}
              style={
                axis === 'x'
                  ? { left: value, top: from, height: to - from, width: 1 / camera.zoom }
                  : { top: value, left: from, width: to - from, height: 1 / camera.zoom }
              }
            />
          ))}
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

      {inCanvas && (
        <MapControls
          board={board}
          state={views}
          size={size}
          disabled={navigationBusy}
          jump={jumpCamera}
        />
      )}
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
        <output aria-label="当前缩放">
          {camera.zoom < 0.005 ? '<1' : Math.round(camera.zoom * 100)}%
        </output>
        <button
          type="button"
          aria-label="放大"
          onClick={() => setZoom(1.25)}
          disabled={camera.zoom >= 4}
        >
          +
        </button>
        <button type="button" onClick={() => jumpCamera(initialCamera)}>
          复位
        </button>
      </div>
      {focusView && (
        <div
          className="focus-controls"
          role="group"
          aria-label="聚焦视图"
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              exitFocus();
              viewport.current?.focus({ preventScroll: true });
            }
          }}
        >
          {focusedRegion && (
            <strong>
              <RegionIcon settings={focusedRegion.settings} />
              {focusedRegion.title}
            </strong>
          )}
          {focusedRegion && (
            <label>
              <input
                type="checkbox"
                checked={focusView.isolated}
                onChange={(event) => {
                  setFocusView({ ...focusView, isolated: event.currentTarget.checked });
                  if (focusView.kind === 'zone') selectZone(focusView.id);
                  else selectGroup(focusView.id);
                }}
              />
              隐藏其他区域
            </label>
          )}
          <button
            type="button"
            onClick={() => {
              exitFocus();
              viewport.current?.focus({ preventScroll: true });
            }}
          >
            退出聚焦
          </button>
        </div>
      )}
      {zoneHint && (
        <output className="zone-hint" aria-live="polite">
          {zoneHint}
          {drawingZone && prospectiveMembers ? ` · ${prospectiveMembers.size} 张卡片` : ''}
        </output>
      )}
      {selectedGroup && !drawingZone && !zoneDraft && !layoutPreviewOpen && (
        <div className="zone-selection" role="group" aria-label={`编组设置 ${selectedGroup.title}`}>
          <strong>
            <RegionIcon settings={selectedGroup.settings} />
            {selectedGroup.title}
          </strong>
          <span>{selectedGroup.zoneIds.length} 个分区</span>
          {selectedGroupSummary && <RegionDetails summary={selectedGroupSummary} />}
          <RegionControls
            key={selectedGroup.id}
            settings={selectedGroup.settings}
            busy={reflowBusy}
            focus={() => focusRegion('group', selectedGroup.id)}
            save={(settings, done) => saveRegion('group', selectedGroup.id, settings, done)}
          />
          <button type="button" disabled={reflowBusy} onClick={() => setGroupFormOpen(true)}>
            管理编组
          </button>
          <button
            type="button"
            disabled={reflowBusy || selectedGroup.zoneIds.some((id) => locked.has(id))}
            onClick={() => dissolveGroup(selectedGroup)}
          >
            解组
          </button>
        </div>
      )}
      {selectedZone && !drawingZone && !zoneDraft && !layoutPreviewOpen && (
        <div className="zone-selection" role="group" aria-label={`分区设置 ${selectedZone.title}`}>
          <strong>
            <RegionIcon settings={selectedZone.settings} />
            {selectedZone.title}
          </strong>
          {selectedSummary && (
            <RegionDetails
              summary={selectedSummary}
              count={resizedBounds ? prospectiveMembers?.size : selectedMembers}
            />
          )}
          {confirmZoneRemoval ? (
            <>
              <span>卡片会留在原位。</span>
              <button
                type="button"
                className="media-delete"
                disabled={selectedZoneLocked || reflowBusy}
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
              <button
                type="button"
                disabled={!selectedMembers || reflowBusy}
                onClick={() => {
                  const ids = browser.cards
                    .filter(({ zoneId }) => zoneId === selectedZone.id)
                    .map(({ id }) => id);
                  setCardSelection(new Set(ids));
                  setSelectionAnchor(ids[0] ?? null);
                }}
              >
                {browser.filtered ? '全选分区内匹配卡片' : '全选分区卡片'}
              </button>
              {openTransfer &&
                (['copy', 'move'] as const).map((mode) => (
                  <button
                    key={mode}
                    title={
                      !selectedMembers
                        ? '空分区没有可传输的卡片'
                        : mode === 'move' && selectedZoneLocked
                          ? '请先解锁分区'
                          : '可选择仅传卡片或包含整个分区'
                    }
                    type="button"
                    disabled={
                      !selectedMembers || reflowBusy || (mode === 'move' && selectedZoneLocked)
                    }
                    onClick={() =>
                      openTransfer(
                        mode,
                        board.nodes
                          .filter((node) => node.zoneId === selectedZone.id)
                          .map((node) => node.id),
                        selectedZone.id,
                      )
                    }
                  >
                    {mode === 'copy' ? '复制' : '移动'}全区卡片到画布
                  </button>
                ))}
              <RegionControls
                key={selectedZone.id}
                settings={selectedZone.settings}
                inheritedLock={selectedZoneLocked && !selectedZone.settings?.locked}
                busy={reflowBusy}
                focus={() => focusRegion('zone', selectedZone.id)}
                save={(settings, done) => saveRegion('zone', selectedZone.id, settings, done)}
              />
              <button
                type="button"
                disabled={
                  !selectedMembers || selectedZoneLocked || !selectedZoneExpanded || reflowBusy
                }
                onClick={compactSelectedZone}
              >
                收紧分区
              </button>
              <button
                type="button"
                className="media-delete"
                disabled={selectedZoneLocked || reflowBusy}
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
          {zoneSelection?.cards.some((card) => card.zoneId !== null) && (
            <span>
              其中 {zoneSelection.cards.filter((card) => card.zoneId !== null).length}{' '}
              张将迁出原分区
            </span>
          )}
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
      {relationsOpen && (
        <RelationDialog
          board={board}
          index={index}
          access={access}
          selected={cardSelection}
          lines={lines}
          toggle={() => showLines(!lines)}
          close={() => showRelations(false)}
          locate={followReference}
        />
      )}
      {healthOpen && (
        <Suspense fallback={null}>
          <MaterialHealthDialog
            board={board}
            times={browser.times}
            reveal={actions.revealInbox}
            inspect={actions.inspectMaterials}
            check={actions.checkLink}
            close={() => setHealthOpen(false)}
            locate={(hit) => {
              setHealthOpen(false);
              if (browser.filtered && (hit.kind === 'zone' || !browser.ids.has(hit.id)))
                changeFilter(allCards);
              locateSearchHit(hit);
            }}
          />
        </Suspense>
      )}
      {tagsOpen && (
        <Suspense fallback={null}>
          <TagDialog
            board={board}
            cards={selectedCards}
            filter={browser.filter}
            actions={actions}
            close={() => setTagsOpen(false)}
            merged={(from, to) => {
              if (browser.filter.tagId === from)
                browser.setFilter({ ...browser.filter, tagId: to });
            }}
          />
        </Suspense>
      )}
      <ShareSelection
        ref={shareManager}
        triggerHost={shareTriggerHost}
        onManageClose={() => organizeTrigger.current?.focus()}
        key={board.boardId}
        token={token}
        boardId={board.boardId}
        openAuthorization={(source) => navigation.manageAuthorization?.(source)}
        locate={(ids, source) => {
          if (source && source !== board.boardId) {
            if (ids[0]) navigation.selectBoard(source, ids[0]);
            return;
          }
          const selected = new Set(ids);
          const cards = board.nodes.filter((node) => selected.has(node.id));
          if (!cards.length) return;
          if (cards.some((node) => !browser.ids.has(node.id))) changeFilter(allCards);
          browser.setView('canvas');
          setFocusView(null);
          frameLayout(cards);
          setCardSelection(new Set(cards.map((c) => c.id)));
          setSelectionAnchor(cards[0]!.id);
        }}
      />
      {selectedCards.length > 0 && !layoutPreviewOpen && !drawingZone && !zoneDraft && (
        <SelectionToolbar
          openTransfer={transferSelection ?? undefined}
          share={(selection) => shareManager.current?.open(selection)}
          cards={selectedCards}
          locked={locked}
          zones={board.zones}
          revision={board.revision}
          busy={!!waiting || mediaBusy || !!drag}
          clear={clearSelection}
          createZone={draftSelectedZone}
          execute={runSelection}
          align={alignSelection}
          tag={() => setTagsOpen(true)}
        />
      )}
      {groupFormOpen ? (
        <Suspense fallback={null}>
          <ZoneGroupForm
            board={board}
            selectedZoneId={selectedZoneId}
            busy={reflowBusy}
            key={board.revision}
            initialGroup={selectedGroup}
            locked={locked}
            locate={(id) => {
              setGroupFormOpen(false);
              focusRegion('group', id);
            }}
            save={saveGroup}
            dissolve={dissolveGroup}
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
            applied={(revision) => setLayoutUndo({ kind: 'board', revision })}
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
            {layoutUndo?.kind === 'board' ? (
              <BoardUndoNotice
                key={layoutUndo.revision}
                disabled={reflowBusy || board.revision < layoutUndo.revision}
                undo={undoArrangement}
                dismiss={() => setLayoutUndo(null)}
              />
            ) : (
              layoutUndo && (
                <button
                  type="button"
                  disabled={reflowBusy || board.revision < layoutUndo.revision}
                  onClick={undoArrangement}
                >
                  撤销局部重排
                </button>
              )
            )}
          </section>
        )
      )}
      {editor && (
        <Suspense fallback={null}>
          <NoteEditor
            references={access}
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
            times={browser.times.get(linkTitleTarget.id)}
            latest={currentLink?.kind === 'link' ? currentLink : undefined}
            revision={board.revision}
            pageCopy={actions.pageCopy}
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
      {pendingLinks && (
        <LinkImportDialog
          board={board}
          pending={pendingLinks}
          close={() => setPendingLinks(null)}
          locate={(id) => {
            setPendingLinks(null);
            if (browser.filtered && !browser.ids.has(id)) changeFilter(allCards);
            locateSearchHit({ kind: 'link', id });
          }}
          accept={(links, skipped, failed) => {
            const { position, revision } = pendingLinks;
            setPendingLinks(null);
            const summary = `新增 ${links.length} · 跳过 ${skipped} · 失败 ${failed}`;
            const receipt = position ? (
              summary
            ) : (
              <BookmarkReceipt links={pendingLinks.links} added={links} summary={summary} />
            );
            if (!links.length) {
              setMediaMessage(receipt);
              return;
            }
            if (position) {
              const { url, title } = links[0]!;
              saveLink(url, position.point, title, position.zoneId);
            } else
              void runMedia(async () => {
                const saved = await actions.importLinks({
                  expectedRevision: revision,
                  links: links.map(({ url, title }) => ({ url, title })),
                });
                return saved.kind === 'saved' ? receipt : mediaError(saved);
              });
          }}
        />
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
        {boardControls(transferSelection)}
        <CanvasToolbar
          mode={mode}
          changeMode={(next) => {
            changeMode(next);
            viewport.current?.focus({ preventScroll: true });
          }}
          shareControlHost={setShareTriggerHost}
          organizeTrigger={organizeTrigger}
          disabled={!!waiting || mediaBusy || !inCanvas}
          drawingZone={drawingZone}
          selecting={selecting}
          toggleSelection={() => {
            if (gesture.current) clearGesture(true);
            setSpacePan(false);
            cancelDraw();
            setSelecting(!selecting);
          }}
          snap={snap}
          addFiles={(files) => addFiles(files, viewportCenter(), insertionZone?.id)}
          importBookmarks={(file) =>
            void runMedia(async () => {
              try {
                setPendingLinks({ links: await bookmarks(file), revision: board.revision });
                return '';
              } catch (error) {
                return error instanceof Error ? error.message : '无法读取书签。';
              }
            })
          }
          addLink={(url, title) => addLink(url, viewportCenter(), title, insertionZone?.id)}
          newMarkdown={newMarkdown}
          drawZone={() => {
            if (mode !== 'edit') return;
            if (gesture.current) clearGesture(true);
            setSpacePan(false);
            setSelecting(false);
            exitFocus();
            startZoneDraft();
          }}
          groupZones={() => {
            setSelectedGroupId(null);
            cancelDraw();
            setReflowPlan(null);
            setBoardArrangementOpen(false);
            setGroupFormOpen(true);
          }}
          arrangeBoard={() => {
            exitFocus();
            setReflowPlan(null);
            setGroupFormOpen(false);
            setBoardArrangementOpen(true);
          }}
          toggleSnap={toggleSnap}
          retryIcons={missingIcons ? retryLinkIcons : undefined}
        >
          <button
            type="button"
            className="sidebar-toggle"
            aria-expanded={browser.open}
            aria-label={browser.open ? '收起侧栏' : '展开侧栏'}
            title="侧栏与视图"
            onClick={() => browser.setOpen(!browser.open)}
          >
            ◧
          </button>
          <CanvasSearch
            board={board}
            revision={board.revision}
            search={actions.searchBoard}
            locate={(hit) => {
              if (browser.filtered && (hit.kind === 'zone' || !browser.ids.has(hit.id)))
                changeFilter(allCards);
              locateSearchHit(hit);
            }}
          />
        </CanvasToolbar>
        {sessionControls}
      </header>
      <div className="board-browser">
        {(browser.open || !inCanvas || browser.filtered || browser.order !== 'position') && (
          <ViewBar {...controls} />
        )}
        <div className="board-body">
          {browser.open && (
            <Sidebar
              {...controls}
              relations={() => showRelations(true)}
              inspect={() => setHealthOpen(true)}
              manageTags={() => setTagsOpen(true)}
              navigation={navigation}
              boardId={board.boardId}
            >
              {inCanvas && results}
            </Sidebar>
          )}
          {surface}
        </div>
      </div>
    </>
  );
}

const NodeCard = memo(function NodeCard({
  tags,
  node,
  x,
  y,
  direct,
  simple,
  selected,
  loadMarkdownPreview,
  loadBody,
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
  tags?: ReturnType<typeof useCardBrowser>['tags'];
  node: CanvasNode;
  x: number;
  y: number;
  direct: boolean;
  simple: boolean;
  selected: boolean;
  loadMarkdownPreview: BoardActions['loadMarkdownPreview'];
  loadBody?: BoardActions['loadMarkdown'];
  editMarkdown: (node: MarkdownNode) => void;
  loadAsset: BoardActions['loadAsset'];
  loadAttachmentPreview: BoardActions['loadAttachmentPreview'];
  revealFile: (id: string) => Promise<void>;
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
      data-selected-card={selected}
      style={{ width: node.width, height: node.height, transform: `translate(${x}px, ${y}px)` }}
      onDoubleClick={(event) => {
        const element = event.target instanceof Element ? event.target : null;
        if (node.kind === 'markdown' && !element?.closest('a, button')) editMarkdown(node);
      }}
    >
      {!simple && tags && (
        <span
          className="card-tag-dots"
          aria-label={'标签 ' + tags.map((t) => t.name).join('、')}
          title={tags.map((t) => t.name).join('、')}
        >
          {tags.slice(0, 6).map((t) => (
            <i key={t.id} style={{ backgroundColor: t.color }} />
          ))}
        </span>
      )}
      {node.kind === 'markdown' && !simple ? (
        <MarkdownCard
          node={node}
          load={loadMarkdownPreview}
          loadBody={loadBody}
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

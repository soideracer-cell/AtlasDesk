import { hasPageCopy, readPageCopy, writePageCopy } from './page-copy.js';
import type { PageCopy, PageCopyRequest } from '@atlasdesk/shared';
import { randomUUID } from 'node:crypto';
import { applyTags, forgetTags } from './board-tags.js';
import { tagPatch } from './history-patch.js';
import { constants, createReadStream } from 'node:fs';
import {
  copyFile,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rmdir,
  stat,
  unlink,
} from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { Readable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import {
  applyArrangement,
  appendPositionInZone,
  compactZone,
  changesLockedLayout,
  lockedZoneIds,
  BoardState,
  FileName,
  FILE_NODE_SIZE,
  GRID_SIZE,
  IMAGE_NODE_SIZE,
  LINK_NODE_SIZE,
  MARKDOWN_NODE_SIZE,
  MAX_BOARD_BYTES,
  MAX_ATTACHMENT_BYTES,
  MAX_AXIS,
  MAX_MARKDOWN_BYTES,
  MAX_IMAGE_BYTES,
  MAX_NODES,
  MAX_ZONES,
  enclosingRect,
  IMPORT_FILE_LIMITS,
  fitsZoneContent,
  intersects,
  decodeMarkdown,
  effectiveLinkTitle,
  externalAttachmentFormat,
  imageFileName,
  isManagedFile,
  hasSeparateFileFields,
  importFileKind,
  linkTitles,
  markdownFileName,
  classifyUrls,
  parseCardUrl,
  referencedAssets,
  supportsExternalEdit,
  zoneLayout,
  type TagRequest,
  type ApplyHistoryRequest,
  type AttachmentRef,
  type AttachmentMeta,
  type AssetRef,
  type BatchArrangeRequest,
  type CardSelection,
  type SelectionMutation,
  type BoardCopyMapping,
  type BoardCopyPreview,
  type BoardCopyRequest,
  type BoardCopyResult,
  type BoardCopySelection,
  type BoardMovePreview,
  type BoardMoveRequest,
  type BoardMoveResult,
  type BoardMoveSelection,
  type BoardTransferUndoResult,
  CanvasNode,
  type CreateLinkRequest,
  type CreateMarkdownRequest,
  type ExternalAttachmentRequest,
  type ExternalEditApply,
  type ExternalEditApplyResult,
  type ExternalEditCheck,
  type FileNode,
  type ImageMeta,
  type ImageNode,
  type HistorySource,
  type LinkNode,
  type ManagedFileNode,
  type FileCardNode,
  type MarkdownContent,
  type MarkdownNode,
  type MutationResult,
  type NoteVersion,
  type PreviewOutcome,
  type Point,
  type Rect,
  type UpdateLinkTitleRequest,
  type UpdateFileDisplayNameRequest,
  type UpdateMarkdownRequest,
  type IncrementalMarkdownRequest,
  type TrashActionRequest,
  type Zone,
  type ZoneGroupRequest,
  type RegionSettings,
  type RegionSettingsRequest,
} from '@atlasdesk/shared';
import type { PreviewScan } from '../media/link-preview.js';
import {
  activeGrant,
  agentContext,
  allowedZone,
  roleAllows,
  assertAgentActive,
  assertVisibleNode,
  denyAgent,
  mergeAgentLayout,
  requireContent,
  visibleBoard,
  wholeBoard,
} from '../mcp/access-context.js';
import { normalizeRaster, RasterError, type Raster } from '../media/raster.js';
import { MAX_IMPORT_BYTES, type ImportRequest } from '../mcp/import-request.js';
import {
  atomicWrite,
  diskOperations,
  type DiskOperations,
  ReplacedFileSyncError,
  writeImmutableFile,
} from './atomic-write.js';
import { acquireLock, LOCK_NAME } from './directory-lock.js';
import { exportFile, exportSelection, safeFileName, type ExportSource } from './export-file.js';
import {
  archiveLegacyNotes,
  legacyNotePath,
  migrateLegacyNotes,
  originalMarkdownNodes,
} from './legacy-markdown.js';
import {
  discardManagedFile,
  fileStamp,
  isSafeManagedName,
  managedFileInspector,
  managedFilePath,
  ManagedDestinationExistsError,
  ManagedMarkdownConflictError,
  prepareManagedMarkdown,
  readMarkdownBytes,
  recoverManagedOperations,
  stageManagedFile,
  startManagedOperation,
} from './managed-files.js';
import {
  listExternalSessions,
  readExternalSession,
  readStableExternalCopy,
  writeExternalCopy,
} from './external-copy.js';
import type { ReadImportFile } from './import-directory.js';
import { checkedDirectory, checkedFile, checkedFileInfo, hasCode } from './paths.js';
import { ChangeLog } from './change-log.js';
import { regionActivity } from './region-activity.js';
import {
  fingerprint,
  layoutPatch,
  linkTitlePatch,
  restorePatch,
  type FileNameHistory,
  type CardSetPatch,
  type HistoryPatch,
  type MarkdownHistory,
} from './history-patch.js';
import { appendHistory, OperationHistory, type HistoryChange } from './operation-history.js';
import { BoardRecovery, type RecoveryChange, type TrashRecord } from './board-recovery.js';
import { copyOffset, selectionMoves } from './selection-layout.js';
import { SnapshotReader } from './snapshot-reader.js';
import { readBoardManifest } from './board-manifest.js';
import { BoardSearch, type SearchOptions } from './board-search.js';
import {
  captureMoveUndo,
  loadMoveUndo,
  restoreMoveNodes,
  saveMoveUndo,
  transferNodeDigest,
} from './transfer-undo.js';

const BOARD_FILE = 'board.json';
const BACKUP_FILE = 'board.json.bak';

type BoardErrorCode =
  | 'REVISION_CONFLICT'
  | 'ID_EXISTS'
  | 'NOT_FOUND'
  | 'PAYLOAD_TOO_LARGE'
  | 'BAD_REQUEST'
  | 'FILE_IMPORT_DISABLED'
  | 'UNSUPPORTED_MEDIA'
  | 'BUSY'
  | 'VALIDATION_ERROR'
  | 'BOARD_LIMIT_EXCEEDED'
  | 'ZONE_NO_SPACE'
  | 'ZONE_GROUP_CONFLICT'
  | 'REGION_LOCKED'
  | 'COPY_CONFLICT'
  | 'COPY_EDITS_PENDING'
  | 'MOVE_COMPACTION_BLOCKED'
  | 'MOVE_PAGE_COPY_BLOCKED'
  | 'MOVE_SOURCE_CHANGED'
  | 'MOVE_TARGET_CHANGED'
  | 'MOVE_TARGET_NOT_SAVED'
  | 'UNDO_CONFLICT'
  | 'UNDO_UNAVAILABLE'
  | 'TRASH_ZONE_MISSING'
  | 'TRASH_FILENAME_CONFLICT'
  | 'AGENT_ACCESS_DENIED'
  | 'STORAGE_UNAVAILABLE'
  | 'COMMIT_UNCERTAIN';

export class BoardError extends Error {
  constructor(
    readonly code: BoardErrorCode,
    message: string,
    readonly currentRevision?: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

type ArrangementPlan = ReturnType<typeof applyArrangement> & {
  beforeAutomaticGrowth?: readonly Zone[];
};

function overlapArea(a: Rect, b: Rect) {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return width > 0 && height > 0 ? width * height : 0;
}

function assertAutomaticGrowthFits(before: readonly Zone[], candidate: BoardState) {
  const baselines = new Map(before.map((zone) => [zone.id, zone]));
  for (const zone of candidate.zones) {
    const baseline = baselines.get(zone.id);
    if (!baseline || (zone.width <= baseline.width && zone.height <= baseline.height)) continue;
    // Check the merged board, including hidden objects, without identifying any blocker.
    if (
      candidate.zones.some(
        (other) =>
          other.id !== zone.id &&
          overlapArea(zone, other) > overlapArea(baseline, baselines.get(other.id) ?? other),
      ) ||
      candidate.nodes.some(
        (card) => card.zoneId !== zone.id && overlapArea(zone, card) > overlapArea(baseline, card),
      )
    )
      throw new BoardError(
        'ZONE_NO_SPACE',
        'Automatic zone expansion cannot fit. Choose a different placement or resize the zone yourself.',
      );
  }
}

function rejectLockedRegion(): never {
  throw new BoardError('REGION_LOCKED', 'A locked region prevents this layout change');
}

function selectedCards(board: BoardState, { expectedRevision, nodeIds }: CardSelection) {
  assertRevision(board, expectedRevision);
  const byId = new Map(board.nodes.map((node) => [node.id, node]));
  return nodeIds.map((id) => {
    const card = byId.get(id);
    if (!card) throw new BoardError('NOT_FOUND', 'A selected card no longer exists');
    return card;
  });
}

function assertUnlockedCards(board: BoardState, cards: readonly CanvasNode[]) {
  const locked = lockedZoneIds(board);
  if (cards.some(({ zoneId }) => zoneId !== null && locked.has(zoneId))) rejectLockedRegion();
}

// Undoing a text edit restores the body but generates a new content ID and file stamp.
function historyCardDigest(node: CanvasNode, kind: CardSetPatch['kind']) {
  if (kind !== 'create-markdown') return transferNodeDigest([node]);
  return fingerprint({ ...CanvasNode.parse(node), contentId: undefined, managed: undefined });
}

function cardSetPatch(
  board: BoardState,
  ids: ReadonlySet<string>,
  kind: CardSetPatch['kind'],
  markdown?: string,
): CardSetPatch {
  return {
    kind,
    batchId: randomUUID(),
    cards: board.nodes.flatMap((card, index) =>
      ids.has(card.id)
        ? [
            {
              id: card.id,
              index,
              digest: historyCardDigest(card, kind),
              ...(markdown !== undefined && { bodyDigest: fingerprint(markdown) }),
            },
          ]
        : [],
    ),
  };
}

type StoredAsset = { ref: AssetRef | AttachmentRef; bytes: Buffer };

interface Mutation<T extends object> {
  candidate: BoardState;
  fields: T;
  assets?: StoredAsset[];
}

function assertNewNode(board: BoardState, id: string) {
  if (board.nodes.some((node) => node.id === id))
    throw new BoardError('ID_EXISTS', 'Node ID already exists');
  if (board.nodes.length >= MAX_NODES)
    throw new BoardError('BOARD_LIMIT_EXCEEDED', 'Board node limit has been reached');
}

function assertRevision(board: BoardState, expectedRevision: number) {
  if (board.revision !== expectedRevision) {
    throw new BoardError('REVISION_CONFLICT', 'Board revision has changed', board.revision);
  }
}

type Placement = Point & { zoneId?: string };

function stagingPosition(board: BoardState, zone: Rect, size: Pick<Rect, 'width' | 'height'>) {
  const obstacles = [...board.zones, ...board.nodes];
  const gap = GRID_SIZE / 2;
  for (const point of [
    { x: zone.x + zone.width + gap, y: zone.y },
    { x: zone.x - size.width - gap, y: zone.y },
    { x: zone.x, y: zone.y + zone.height + gap },
    { x: zone.x, y: zone.y - size.height - gap },
  ]) {
    if (
      point.x >= -MAX_AXIS &&
      point.y >= -MAX_AXIS &&
      point.x + size.width <= MAX_AXIS &&
      point.y + size.height <= MAX_AXIS &&
      !obstacles.some((other) => intersects({ ...point, ...size }, other))
    )
      return point;
  }
  const point = importPositions(obstacles).next().value;
  return point && point.y + size.height <= MAX_AXIS ? point : undefined;
}

function creationPosition(
  board: BoardState,
  { x, y, zoneId, stageIfFull }: Placement & { stageIfFull?: true },
  size: Pick<Rect, 'width' | 'height'>,
): { position: Placement; stagedForZoneId?: string } {
  if (!zoneId) return { position: { x, y } };
  const zone = board.zones.find(({ id }) => id === zoneId);
  if (lockedZoneIds(board).has(zoneId)) rejectLockedRegion();
  if (!zone) throw new BoardError('NOT_FOUND', 'Zone not found');
  const position = appendPositionInZone(zone, board.nodes, size);
  if (position) return { position: { ...position, zoneId } };
  if (stageIfFull) {
    const staged = stagingPosition(board, zone, size);
    if (staged) return { position: staged, stagedForZoneId: zoneId };
  }
  throw new BoardError('ZONE_NO_SPACE', 'Zone has no room for another card');
}

function linkNode({
  id,
  x,
  y,
  url,
  title,
  zoneId,
}: Pick<CreateLinkRequest, 'id' | 'url' | 'title'> & Placement): LinkNode {
  const normalized = parseCardUrl(url);
  if (!normalized) throw new BoardError('VALIDATION_ERROR', 'Invalid URL');
  return {
    id,
    x,
    y,
    kind: 'link',
    zoneId: zoneId ?? null,
    ...LINK_NODE_SIZE,
    url: normalized,
    ...(url !== normalized && { originalUrl: url }),
    title: title ?? null,
    ...(title && { titles: { custom: title } }),
    favicon: null,
  };
}

type NamedPosition = Placement & { id: string; name?: string };

function createAttachmentAt(
  { id, x, y, zoneId, name }: NamedPosition & { name: string },
  bytes: Buffer,
) {
  if (!FileName.safeParse(name).success)
    throw new BoardError('VALIDATION_ERROR', 'Invalid attachment filename');
  if (bytes.length > MAX_ATTACHMENT_BYTES)
    throw new BoardError('PAYLOAD_TOO_LARGE', 'Attachment exceeds 25 MiB');
  const ref: AttachmentRef = { id: randomUUID(), ext: 'bin' };
  const node: FileNode = {
    id,
    x,
    y,
    zoneId: zoneId ?? null,
    name,
    ...FILE_NODE_SIZE,
    kind: 'file',
    bytes: bytes.length,
    asset: ref,
  };
  return { node, asset: { ref, bytes } };
}

async function importThumbnail(
  bytes: Buffer,
  decode: (bytes: Buffer) => Promise<Raster>,
  name?: string,
): Promise<Raster | undefined> {
  try {
    return await decode(bytes);
  } catch (error) {
    // Keep named imports as opaque files when a safe image cannot be produced.
    if (name && bytes.length <= MAX_IMAGE_BYTES && error instanceof RasterError) return undefined;
    throw error;
  }
}

async function managedNodeData(
  name: string,
  bytes: number,
  readBytes: () => Promise<Buffer>,
  decodeImage: (bytes: Buffer) => Promise<Raster>,
  appearance?: MarkdownNode['appearance'],
) {
  const kind = importFileKind(name);
  const limit = IMPORT_FILE_LIMITS[kind];
  if (extname(name).toLowerCase() !== '.pdf' && bytes > limit)
    throw new BoardError('PAYLOAD_TOO_LARGE', 'File exceeds byte limit');
  if (kind === 'markdown') {
    try {
      decodeMarkdown(await readBytes());
    } catch (cause) {
      throw new BoardError('VALIDATION_ERROR', 'Markdown must be UTF-8', undefined, { cause });
    }
    return {
      ...MARKDOWN_NODE_SIZE,
      kind,
      contentId: randomUUID(),
      ...(appearance && appearance !== 'paper' && { appearance }),
    };
  }
  const image =
    kind === 'image' ? await importThumbnail(await readBytes(), decodeImage, name) : undefined;
  if (image)
    return {
      ...IMAGE_NODE_SIZE,
      kind: 'image' as const,
      asset: { id: randomUUID(), ext: image.ext },
    };
  return {
    ...FILE_NODE_SIZE,
    kind: 'file' as const,
    asset: { id: randomUUID(), ext: 'bin' as const },
    bytes,
  };
}

function createImageAt({ name, ...position }: NamedPosition, bytes: Buffer, image?: Raster) {
  if (!image) {
    if (!name) throw new BoardError('VALIDATION_ERROR', 'Attachment filename is required');
    const { node, asset } = createAttachmentAt({ ...position, name }, bytes);
    return { node, assets: [asset] };
  }
  const ref = { id: randomUUID(), ext: image.ext };
  const originalAsset: AttachmentRef = { id: randomUUID(), ext: 'bin' };
  const node: ImageNode = {
    ...position,
    ...IMAGE_NODE_SIZE,
    kind: 'image',
    zoneId: position.zoneId ?? null,
    asset: ref,
    originalAsset,
    name: name ?? `图片-${position.id.slice(0, 8)}.${image.ext}`,
  };
  return {
    node,
    assets: [
      { ref, bytes: image.bytes },
      { ref: originalAsset, bytes },
    ],
  };
}

function* importPositions(
  obstacles: readonly Rect[],
  footprint?: Pick<Rect, 'width' | 'height'>,
): Generator<Point> {
  const sizes = [FILE_NODE_SIZE, LINK_NODE_SIZE, MARKDOWN_NODE_SIZE, IMAGE_NODE_SIZE];
  const width = footprint?.width ?? Math.max(...sizes.map((size) => size.width));
  const height = footprint?.height ?? Math.max(...sizes.map((size) => size.height));
  for (let y = 32; y <= MAX_AXIS; y += height + 24) {
    for (let column = 0; column < 4; column++) {
      const x = 32 + column * (width + 24);
      if (!obstacles.some((obstacle) => intersects(obstacle, { x, y, width, height })))
        yield { x, y };
    }
  }
}

function prepareCopy(source: BoardState, target: BoardState, request: BoardCopySelection) {
  if (source.boardId === target.boardId || request.targetBoardId !== target.boardId)
    throw new BoardError('VALIDATION_ERROR', 'Select a different target board');
  assertRevision(source, request.sourceRevision);
  if (target.nodes.length + request.nodeIds.length > MAX_NODES)
    throw new BoardError('BOARD_LIMIT_EXCEEDED', 'The target board does not have enough capacity');
  const byId = new Map(source.nodes.map((node) => [node.id, node]));
  const zone = target.zones.find(({ id }) => id === request.targetZoneId) ?? null;
  if (request.targetZoneId && !zone) throw new BoardError('NOT_FOUND', 'Target zone not found');
  if (zone && lockedZoneIds(target).has(zone.id)) rejectLockedRegion();

  const originals = request.nodeIds.map((id) => {
    const node = byId.get(id);
    if (!node) throw new BoardError('NOT_FOUND', 'Source card not found');
    return node;
  });
  if (request.sourceZoneId) {
    const original = source.zones.find((z) => z.id === request.sourceZoneId);
    if (
      !original ||
      zone ||
      originals.some((n) => n.zoneId !== original.id) ||
      source.nodes.filter((n) => n.zoneId === original.id).length !== originals.length
    )
      throw new BoardError('VALIDATION_ERROR', 'Select one complete zone');
    if (lockedZoneIds(source).has(original.id)) rejectLockedRegion();
    if (target.zones.length >= MAX_ZONES)
      throw new BoardError('BOARD_LIMIT_EXCEEDED', 'No more zones');
    const bounds = enclosingRect(original, originals);
    const point = importPositions([...target.zones, ...target.nodes], bounds).next().value;
    if (!point || point.y + bounds.height > MAX_AXIS || point.x + bounds.width > MAX_AXIS)
      throw new BoardError('ZONE_NO_SPACE', 'No space for zone');
    const dx = point.x - bounds.x,
      dy = point.y - bounds.y;
    return {
      originals,
      zone: { ...original, x: original.x + dx, y: original.y + dy },
      placements: originals.map(({ id, x, y, width, height }) => ({
        sourceNodeId: id,
        x: x + dx,
        y: y + dy,
        width,
        height,
      })),
    };
  }
  const occupied = [...target.nodes];
  const positions = importPositions([...target.zones, ...occupied], {
    width: Math.max(...originals.map(({ width }) => width)),
    height: Math.max(...originals.map(({ height }) => height)),
  });
  const placements: BoardCopyPreview['placements'] = [];
  for (const node of originals) {
    const size = { width: node.width, height: node.height };
    const position = zone ? appendPositionInZone(zone, occupied, size) : positions.next().value;
    if (!position || position.y + size.height > MAX_AXIS)
      throw new BoardError('ZONE_NO_SPACE', 'The destination does not have a free position');
    if (zone) occupied.push({ ...node, ...position, zoneId: zone.id });
    placements.push({ sourceNodeId: node.id, ...size, ...position });
  }
  return { originals, placements, zone };
}

function prepareMoveSource(board: BoardState, request: BoardMoveSelection) {
  if (board.revision !== request.sourceRevision)
    throw new BoardError('MOVE_SOURCE_CHANGED', 'The source board has changed', board.revision);
  const { sourceZoneId } = request;
  if (
    sourceZoneId &&
    (request.sourceLayout !== 'keep' ||
      board.zoneGroups?.some((g) => g.zoneIds.includes(sourceZoneId)))
  )
    throw new BoardError('VALIDATION_ERROR', 'Ungroup the zone before moving it');
  const selected = new Set(request.nodeIds);
  const removed = board.nodes.filter(({ id }) => selected.has(id));
  if (removed.length !== selected.size)
    throw new BoardError('MOVE_SOURCE_CHANGED', 'A source card no longer exists', board.revision);
  const locked = lockedZoneIds(board);
  if (removed.some(({ zoneId }) => zoneId !== null && locked.has(zoneId))) rejectLockedRegion();
  let nodes = board.nodes.filter(({ id }) => !selected.has(id));
  let compactedCards = 0;
  if (request.sourceLayout === 'compact') {
    const affected = new Set(removed.map(({ zoneId }) => zoneId));
    for (const zone of board.zones) {
      if (!affected.has(zone.id)) continue;
      const plan = compactZone(zone, nodes);
      if (plan.kind !== 'ready')
        throw new BoardError('MOVE_COMPACTION_BLOCKED', 'A source zone cannot be compacted');
      const movements = new Map(plan.moves.map(({ nodeId, x, y }) => [nodeId, { x, y }]));
      nodes = nodes.map((node) =>
        movements.has(node.id) ? { ...node, ...movements.get(node.id) } : node,
      );
      compactedCards += movements.size;
    }
  }
  return { nodes, compactedCards, removed };
}

type StoredExternalSession = Awaited<ReturnType<typeof readExternalSession>>;
type ReadExternalCopy = Extract<
  Awaited<ReturnType<typeof readStableExternalCopy>>,
  { outcome: 'read' }
>;

function externalSessionApplied(board: BoardState, session: StoredExternalSession) {
  return board.nodes.some(
    (node) =>
      node.kind === 'file' &&
      (node.id === session.id ||
        (node.id === session.nodeId &&
          node.previousVersions?.some((version) => version.replacedBySession === session.id))),
  );
}

function inspectExternalEdit(
  board: BoardState,
  session: StoredExternalSession,
  copy: ReadExternalCopy,
): ExternalEditCheck {
  if (externalSessionApplied(board, session)) return { outcome: 'applied' };
  const node = board.nodes.find(({ id }) => id === session.nodeId);
  const info = { digest: copy.digest, bytes: copy.bytes.length };
  if (node?.kind !== 'file') return { outcome: 'deleted', ...info };
  if (session.baseDigest === copy.digest) return { outcome: 'unchanged' };
  return { outcome: node.asset.id === session.baseAssetId ? 'changed' : 'conflict', ...info };
}

function findLink(board: BoardState, id: string): LinkNode {
  const node = board.nodes.find((node) => node.id === id);
  if (node?.kind !== 'link') throw new BoardError('NOT_FOUND', 'Link node not found');
  return node;
}

function findMarkdown(board: BoardState, id: string): MarkdownNode {
  const node = board.nodes.find((node) => node.id === id);
  if (node?.kind !== 'markdown') throw new BoardError('NOT_FOUND', 'Markdown node not found');
  return node;
}

function checkMarkdownLength(markdown: string) {
  if (Buffer.byteLength(markdown, 'utf8') > MAX_MARKDOWN_BYTES) {
    throw new BoardError('PAYLOAD_TOO_LARGE', 'Markdown exceeds 128 KiB of UTF-8');
  }
}

function serialize(board: BoardState) {
  const text = `${JSON.stringify(board, null, 2)}\n`;
  if (Buffer.byteLength(text) > MAX_BOARD_BYTES) {
    throw new BoardError('BOARD_LIMIT_EXCEEDED', 'Board exceeds the file size limit');
  }
  return text;
}

async function validateReferences(root: string, board: BoardState) {
  const assets = await checkedDirectory(root, 'assets');
  const managed = board.nodes.filter(isManagedFile);
  if (managed.length) {
    // Missing files can still have cards. Invalid or redirected paths remain errors.
    await checkInBatches(managed, await managedFileInspector(root));
  }
  const noteIds = new Set<string>();
  const assetNames = new Set<string>();
  for (const node of board.nodes) {
    if (isManagedFile(node)) continue;
    if (node.kind === 'markdown') noteIds.add(node.contentId);
    for (const asset of referencedAssets(node)) assetNames.add(`${asset.id}.${asset.ext}`);
  }
  await checkInBatches([...noteIds], (id) => legacyNotePath(root, id));
  await checkInBatches([...assetNames], (name) => checkedFile(root, assets, name));
}

async function checkInBatches<T>(items: readonly T[], check: (item: T) => Promise<unknown>) {
  const batchSize = 24;
  for (let offset = 0; offset < items.length; offset += batchSize) {
    await Promise.all(items.slice(offset, offset + batchSize).map(check));
  }
}

async function loadBoard(root: string, filename = BOARD_FILE, recoverFiles = false) {
  const file = await checkedFile(root, root, filename);
  const board = await readBoardManifest(file);
  if (recoverFiles) await recoverManagedOperations(root, board);
  await validateReferences(root, board);
  return board;
}

export function inspectStoredBoard(root: string) {
  return loadBoard(root);
}

export class BoardStore {
  private onLinksAdded?: (links: readonly LinkNode[]) => void;
  private writes = Promise.resolve();
  private closing?: Promise<void>;
  private frozen = false;
  private readonly changes = new ChangeLog();
  private readonly snapshots = new SnapshotReader();
  private readonly markdownBeingSaved = new Map<string, MarkdownContent>();

  private constructor(
    private readonly root: string,
    private current: BoardState | undefined,
    private readonly release: () => Promise<void>,
    private readonly disk: DiskOperations,
    private readonly history: OperationHistory,
    private readonly recovery: BoardRecovery,
  ) {}

  static async open(
    directory: string,
    {
      init = false,
      recoverLegacyLock = false,
      disk = diskOperations,
      boardId,
      beforeMigration,
    }: {
      init?: boolean;
      recoverLegacyLock?: boolean;
      disk?: DiskOperations;
      boardId?: string;
      beforeMigration?: (board: BoardState) => Promise<void>;
    } = {},
  ) {
    if (init) await mkdir(directory, { recursive: true, mode: 0o700 });
    const root = await realpath(directory);
    if (!(await stat(root)).isDirectory()) throw new Error('The data path must be a directory.');
    const release = await acquireLock(root, recoverLegacyLock);
    try {
      if (init) {
        const entries = await readdir(root);
        if (entries.some((name) => name !== LOCK_NAME)) {
          throw new Error('--init requires an empty data directory.');
        }
        await mkdir(join(root, 'assets'), { mode: 0o700 });
        const empty: BoardState = {
          schemaVersion: 1,
          boardId: boardId ?? randomUUID(),
          revision: 0,
          nodes: [],
          zones: [],
        };
        await atomicWrite(join(root, BOARD_FILE), serialize(empty), disk);
      }
      // Reconcile interrupted file transactions (including temporary hard links)
      // before the upgrade backup inspects the data, but before any migration.
      const original = await loadBoard(root, BOARD_FILE, true);
      if (beforeMigration && !init) await beforeMigration(original);
      const history = await OperationHistory.open(root, original, disk);
      const recovery = new BoardRecovery(root, disk);
      await recovery.settle(original, history);
      const current = await migrateLegacyNotes(root, original, disk);
      if (current !== original) {
        // The migration preserves card IDs, contents, positions and the logical revision.
        await atomicWrite(join(root, BOARD_FILE), serialize(current), disk);
      }
      await archiveLegacyNotes(root, disk);
      return new BoardStore(root, current, release, disk, history, recovery);
    } catch (error) {
      await release();
      throw error;
    }
  }

  get ready() {
    return !this.frozen && !this.closing;
  }

  read(): BoardState {
    if (!this.current)
      throw new BoardError('STORAGE_UNAVAILABLE', 'No validated board is available');
    return this.current;
  }

  changesSince(since: number) {
    const { revision } = this.read();
    if (since > revision)
      throw new BoardError(
        'REVISION_CONFLICT',
        'Requested revision is ahead of the board',
        revision,
      );
    const grant = activeGrant();
    return this.changes.since(
      since,
      revision,
      grant && !wholeBoard(grant) ? (zoneId) => allowedZone(grant, zoneId) : undefined,
    );
  }

  private async pendingCopyEdits(source: BoardStore) {
    const [origin, destination] = await Promise.all([
      source.listExternalEdits(),
      this.listExternalEdits(),
    ]);
    return [...origin, ...destination].some((edit) => !edit.applied);
  }

  async previewCopy(source: BoardStore, request: BoardCopySelection): Promise<BoardCopyPreview> {
    const board = this.read();
    const { placements, zone } = prepareCopy(source.read(), board, request);
    return {
      targetRevision: board.revision,
      targetZone: zone ? zoneLayout(zone) : null,
      placements,
      pendingEdits: await this.pendingCopyEdits(source),
    };
  }

  private async protectPageCopies(nodes: readonly CanvasNode[], undo = false) {
    const blocked = () =>
      undo
        ? new BoardError('UNDO_CONFLICT', 'A target card has an offline page copy; keep the card')
        : new BoardError(
            'MOVE_PAGE_COPY_BLOCKED',
            'Offline page copies do not transfer. Keep the source cards and choose Copy.',
          );
    for (const node of nodes) {
      if (node.kind !== 'link') continue;
      const present = await hasPageCopy(this.root, node.id).catch(() => {
        throw blocked();
      });
      if (present) throw blocked();
    }
  }

  async previewMove(
    source: BoardStore,
    request: BoardMoveSelection,
    checkPageCopies = true,
  ): Promise<BoardMovePreview> {
    const origin = source.read();
    const { compactedCards, removed } = prepareMoveSource(origin, request);
    if (checkPageCopies) await source.protectPageCopies(removed);
    return { ...(await this.previewCopy(source, request)), compactedCards };
  }

  async copyCards(
    source: BoardStore,
    request: BoardCopyRequest | BoardMoveRequest,
    mappings: BoardCopyMapping[],
  ): Promise<BoardCopyResult> {
    const { operationId, targetBoardId } = request;
    const installed: ManagedFileNode[] = [];
    const { copiedRevision } = await this.mutate(undefined, async (board) => {
      const receipt = board.copyReceipts?.find((entry) => entry.operationId === operationId);
      if (receipt) return { candidate: board, fields: { copiedRevision: receipt.revision } };
      assertRevision(board, request.targetRevision);
      const origin = source.read();
      const { originals, placements, zone } = prepareCopy(origin, board, request);
      // The reserved operation ID also identifies the new zone across retries.
      const newZone = request.sourceZoneId && zone ? { ...zone, id: operationId } : undefined;
      if (newZone && board.zones.some((z) => z.id === operationId))
        throw new BoardError('COPY_CONFLICT', 'Zone ID already used');
      if ('sourceLayout' in request) {
        prepareMoveSource(origin, request);
        await source.protectPageCopies(originals);
      }
      if (!request.savedOnly && (await this.pendingCopyEdits(source)))
        throw new BoardError(
          'COPY_EDITS_PENDING',
          'Confirm that only saved versions should be copied',
        );

      const assets: StoredAsset[] = [];
      const remapped = new Map<string, string>();
      let remaining = MAX_IMPORT_BYTES;
      function account(bytes: number) {
        remaining -= bytes;
        if (remaining < 0)
          throw new BoardError('PAYLOAD_TOO_LARGE', 'Copied contents exceed 100 MiB');
      }
      async function copyAsset<T extends AssetRef | AttachmentRef>(ref: T): Promise<T> {
        const existing = remapped.get(ref.id);
        if (existing) return { ...ref, id: existing };
        const bytes = await source.readAssetBytes(ref);
        account(bytes.length);
        const next = { ...ref, id: randomUUID() };
        remapped.set(ref.id, next.id);
        assets.push({ ref: next, bytes });
        return next;
      }

      const copies: CanvasNode[] = [];
      for (const [index, node] of originals.entries()) {
        const { x, y } = placements[index]!;
        const copy = {
          ...node,
          id: mappings[index]!.targetNodeId,
          x,
          y,
          zoneId: newZone?.id ?? zone?.id ?? null,
        };
        assertNewNode(board, copy.id);
        if (isManagedFile(node) && isManagedFile(copy)) {
          if (copy.kind === 'markdown') copy.contentId = randomUUID();
          else copy.asset = { ...copy.asset, id: randomUUID() };
          const saved = await this.copyManagedFile(source, node, copy);
          installed.push(saved);
          copies.push(saved);
          continue;
        }
        switch (copy.kind) {
          case 'markdown': {
            const bytes = await readMarkdownBytes(
              await legacyNotePath(source.root, copy.contentId),
            );
            account(bytes.length);
            copy.name ??= markdownFileName({ id: node.id, name: copy.name });
            copy.contentId = randomUUID();
            const saved = await this.installFile(copy, bytes);
            installed.push(saved);
            copies.push(saved);
            continue;
          }
          case 'file':
            copy.asset = await copyAsset(copy.asset);
            if (copy.previousVersions) {
              const versions: typeof copy.previousVersions = [];
              for (const version of copy.previousVersions)
                versions.push({
                  ...version,
                  asset: await copyAsset(version.asset),
                  replacedBySession: randomUUID(),
                });
              copy.previousVersions = versions;
            }
            break;
          case 'image':
            copy.name ??= imageFileName({ ...copy, id: node.id });
            copy.asset = await copyAsset(copy.asset);
            if (copy.originalAsset) copy.originalAsset = await copyAsset(copy.originalAsset);
            break;
          case 'link':
            if (copy.favicon) copy.favicon = await copyAsset(copy.favicon);
            break;
        }
        copies.push(copy);
      }
      assertRevision(source.read(), request.sourceRevision);
      const revision = board.revision + 1;
      const candidate: BoardState = {
        ...board,
        zones: newZone ? [...board.zones, newZone] : board.zones,
        nodes: [...board.nodes, ...copies],
        copyReceipts: [
          ...(board.copyReceipts ?? []),
          { operationId, revision, undoDigest: transferNodeDigest(copies) },
        ],
      };
      return { candidate, fields: { copiedRevision: revision }, assets };
    }).catch(async (error: unknown) => {
      await this.discardFailedCopies(installed, error);
      throw error;
    });
    return { operationId, targetBoardId, revision: copiedRevision, mappings };
  }

  async finishMove(
    target: BoardStore,
    request: BoardMoveRequest,
    mappings: BoardCopyMapping[],
    disposition: 'move' | 'copy',
  ): Promise<BoardMoveResult> {
    const { operationId, targetBoardId } = request;
    const sourceId = this.read().boardId;
    if (sourceId === targetBoardId || target.read().boardId !== targetBoardId)
      throw new BoardError('VALIDATION_ERROR', 'Select a different target board');

    return this.withBoardWrite(target, async () => {
      const board = this.read();
      const receipt = target
        .read()
        .copyReceipts?.find((entry) => entry.operationId === operationId);
      if (!receipt)
        throw new BoardError('MOVE_TARGET_NOT_SAVED', 'The target copy has no commit receipt');
      const result = { operationId, targetBoardId, revision: receipt.revision, mappings };
      const settled = board.moveReceipts?.find((entry) => entry.operationId === operationId);
      if (settled) return { ...result, outcome: settled.outcome };

      let persisted: BoardState;
      try {
        persisted = await loadBoard(target.root);
      } catch (error) {
        throw new BoardError(
          'STORAGE_UNAVAILABLE',
          'Could not verify the saved target board',
          undefined,
          { cause: error },
        );
      }
      const targetIds = new Set(persisted.nodes.map(({ id }) => id));
      if (
        persisted.boardId !== targetBoardId ||
        !persisted.copyReceipts?.some(
          (entry) => entry.operationId === operationId && entry.revision === receipt.revision,
        ) ||
        mappings.some(({ targetNodeId }) => !targetIds.has(targetNodeId)) ||
        (disposition === 'move' && persisted.revision !== receipt.revision)
      )
        throw new BoardError(
          'MOVE_TARGET_CHANGED',
          'The target board changed after saving the copies',
        );

      let nodes = board.nodes;
      let removed: CanvasNode[] = [];
      let undoDigest: string | undefined;
      if (disposition === 'move') {
        if (request.sourceZoneId && !persisted.zones.some((z) => z.id === operationId))
          throw new BoardError('MOVE_TARGET_CHANGED', 'Missing destination zone');
        ({ nodes, removed } = prepareMoveSource(board, request));
        // Page writes use the source queue too, but don't advance the board revision.
        await this.protectPageCopies(removed);
        if (!(await this.managedFilesCurrent(removed)))
          throw new BoardError(
            'MOVE_SOURCE_CHANGED',
            'A source file was edited outside the canvas',
          );
        if (
          !(await target.managedFilesCurrent(
            persisted.nodes.filter(({ id }) =>
              mappings.some(({ targetNodeId }) => targetNodeId === id),
            ),
          ))
        )
          throw new BoardError(
            'MOVE_TARGET_CHANGED',
            'A target file was edited outside the canvas',
          );
        if (!request.savedOnly && (await target.pendingCopyEdits(this)))
          throw new BoardError('COPY_EDITS_PENDING', 'An external edit is pending');
        const snapshot = captureMoveUndo(board, nodes, request.nodeIds);
        undoDigest = await saveMoveUndo(this.root, operationId, snapshot, this.disk).catch(
          (error: unknown) => {
            throw new BoardError(
              'STORAGE_UNAVAILABLE',
              'Could not preserve the original move positions',
              undefined,
              { cause: error },
            );
          },
        );
      }
      const outcome = disposition === 'move' ? 'moved' : 'copied';
      await this.commitWithRemovals(
        board,
        {
          ...board,
          nodes,
          zones:
            outcome === 'moved' && request.sourceZoneId
              ? board.zones.filter((z) => z.id !== request.sourceZoneId)
              : board.zones,
          moveReceipts: [
            ...(board.moveReceipts ?? []),
            {
              operationId,
              revision: board.revision + 1,
              outcome,
              ...(undoDigest && { undoDigest }),
            },
          ],
        },
        removed,
      );
      return { ...result, outcome };
    });
  }

  async undoTransfer(
    target: BoardStore,
    request: BoardCopyRequest | BoardMoveRequest,
    mappings: BoardCopyMapping[],
  ): Promise<BoardTransferUndoResult> {
    const { operationId } = request;
    if (target === this || target.read().boardId !== request.targetBoardId)
      throw new BoardError('VALIDATION_ERROR', 'Invalid transfer target');
    return this.withBoardWrite(target, async () => {
      const board = this.read();
      const destination = target.read();
      const copied = destination.copyReceipts?.find((entry) => entry.operationId === operationId);
      const moved = board.moveReceipts?.find((entry) => entry.operationId === operationId);
      if (!copied || ('sourceLayout' in request && !moved))
        throw new BoardError('UNDO_UNAVAILABLE', 'The transfer has not been finalized');
      const result: BoardTransferUndoResult = {
        operationId,
        kind: moved?.outcome === 'moved' ? 'move' : 'copy',
      };
      if (
        destination.undoReceipts?.some(
          (entry) => entry.operationId === operationId && entry.phase === 'done',
        )
      )
        return result;

      const targetIds = new Set(mappings.map(({ targetNodeId }) => targetNodeId));
      const copies = destination.nodes.filter(({ id }) => targetIds.has(id));
      if (
        request.sourceZoneId &&
        (destination.revision !== copied.revision ||
          !destination.zones.some((z) => z.id === operationId))
      )
        throw new BoardError('UNDO_CONFLICT', 'Destination changed after zone transfer');
      await target.protectPageCopies(copies, true);
      const targetLocks = lockedZoneIds(destination);
      if (copies.some(({ zoneId }) => zoneId !== null && targetLocks.has(zoneId)))
        rejectLockedRegion();
      const baseline =
        copied.undoDigest ??
        (await target.legacyCopyDigest(destination, operationId, copied.revision, targetIds));
      if (
        copies.length !== targetIds.size ||
        !(await target.matchesTransferDigest(copies, baseline)) ||
        !(await target.managedFilesCurrent(copies))
      )
        throw new BoardError('UNDO_CONFLICT', 'A target card changed after the transfer');
      if (
        (await target.listExternalEdits()).some(
          ({ applied, nodeId }) => !applied && targetIds.has(nodeId),
        )
      )
        throw new BoardError('UNDO_CONFLICT', 'A target card has an unfinished external edit');

      if (moved?.outcome === 'moved' && 'sourceLayout' in request) {
        const restored = board.undoReceipts?.find(
          (entry) => entry.operationId === operationId && entry.phase === 'restored',
        );
        if (!restored) {
          const original = await (async () => {
            if (moved.undoDigest) return loadMoveUndo(this.root, operationId, moved.undoDigest);
            const backup = await loadBoard(this.root, BACKUP_FILE);
            if (backup.boardId !== board.boardId) throw new Error('Invalid source backup');
            return captureMoveUndo(
              backup,
              prepareMoveSource(backup, request).nodes,
              request.nodeIds,
            );
          })().catch((error: unknown) => {
            throw new BoardError(
              'UNDO_UNAVAILABLE',
              'Could not verify the original source positions',
              undefined,
              { cause: error },
            );
          });
          const selected = new Set(request.nodeIds);
          if (
            original.boardId !== board.boardId ||
            original.revision !== request.sourceRevision ||
            original.nodes.length !== selected.size ||
            original.nodes.some(({ id }) => !selected.has(id))
          )
            throw new BoardError(
              'UNDO_UNAVAILABLE',
              'The original source record does not match the operation',
            );
          const zone = original.zones.find((z) => z.id === request.sourceZoneId);
          if (
            request.sourceZoneId &&
            (!zone ||
              board.zones.length >= MAX_ZONES ||
              board.zones.some(
                (z) =>
                  z.id === zone.id || (board.revision !== moved.revision && intersects(z, zone)),
              ))
          )
            throw new BoardError('UNDO_CONFLICT', 'Source zone space unavailable');
          const zones = zone ? [...board.zones, zone] : board.zones;
          const nodes = restoreMoveNodes({ ...board, zones }, original, zone);
          if (!nodes)
            throw new BoardError('UNDO_CONFLICT', 'A source position, zone or card has changed');
          if (changesLockedLayout(board, { ...board, nodes })) rejectLockedRegion();
          const recreated: ManagedFileNode[] = [];
          try {
            for (const node of original.nodes) {
              if (!isManagedFile(node)) {
                if (node.kind === 'markdown')
                  recreated.push(
                    await this.installFile(
                      node,
                      await readMarkdownBytes(await legacyNotePath(this.root, node.contentId)),
                    ),
                  );
                continue;
              }
              const mapped = mappings.find(({ sourceNodeId }) => sourceNodeId === node.id);
              const from = copies.find(({ id }) => id === mapped?.targetNodeId);
              if (!from || !isManagedFile(from))
                throw new BoardError('UNDO_CONFLICT', 'The managed target file is missing');
              recreated.push(await this.copyManagedFile(target, from, node));
            }
            const byId = new Map(recreated.map((node) => [node.id, node]));
            const restored = nodes.map((node) => byId.get(node.id) ?? node);
            await this.commit(board, {
              ...board,
              zones,
              nodes: restored,
              undoReceipts: [
                ...(board.undoReceipts ?? []),
                {
                  operationId,
                  revision: board.revision + 1,
                  phase: 'restored',
                  digest: transferNodeDigest(restored.filter(({ id }) => selected.has(id))),
                },
              ],
            });
          } catch (error) {
            await this.discardFailedCopies(recreated, error);
            throw error;
          }
        }
        // A failed or interrupted restore must never result in deletion on the other board.
        const persisted = await loadBoard(this.root).catch((error: unknown) => {
          throw new BoardError(
            'STORAGE_UNAVAILABLE',
            'Could not verify the restored source board',
            undefined,
            { cause: error },
          );
        });
        const proof = persisted.undoReceipts?.find((entry) => entry.operationId === operationId);
        const sourceIds = new Set(request.nodeIds);
        const restoredNodes = persisted.nodes.filter(({ id }) => sourceIds.has(id));
        if (
          persisted.boardId !== board.boardId ||
          proof?.phase !== 'restored' ||
          (request.sourceZoneId && persisted.revision !== proof.revision) ||
          restoredNodes.length !== sourceIds.size ||
          !(await this.matchesTransferDigest(restoredNodes, proof.digest)) ||
          !(await this.managedFilesCurrent(restoredNodes))
        )
          throw new BoardError('UNDO_CONFLICT', 'The restored source cards have changed');
      }

      await target.commitWithRemovals(
        destination,
        {
          ...destination,
          zones: request.sourceZoneId
            ? destination.zones.filter((z) => z.id !== operationId)
            : destination.zones,
          nodes: destination.nodes.filter(({ id }) => !targetIds.has(id)),
          undoReceipts: [
            ...(destination.undoReceipts ?? []),
            { operationId, revision: destination.revision + 1, phase: 'done' },
          ],
        },
        copies,
      );
      return result;
    });
  }

  private async legacyCopyDigest(
    board: BoardState,
    operationId: string,
    revision: number,
    ids: ReadonlySet<string>,
  ) {
    const snapshot =
      board.revision === revision
        ? board
        : await loadBoard(this.root, BACKUP_FILE).catch(() => undefined);
    if (
      !snapshot ||
      snapshot.boardId !== board.boardId ||
      snapshot.revision !== revision ||
      !snapshot.copyReceipts?.some(
        (entry) => entry.operationId === operationId && entry.revision === revision,
      )
    )
      throw new BoardError(
        'UNDO_UNAVAILABLE',
        'The original target card versions cannot be verified',
      );
    return transferNodeDigest(snapshot.nodes.filter(({ id }) => ids.has(id)));
  }

  private async matchesTransferDigest(nodes: CanvasNode[], digest: string | undefined) {
    if (transferNodeDigest(nodes) === digest) return true;
    if (!nodes.some((node) => node.kind === 'markdown' && isManagedFile(node))) return false;
    // A migrated note can still match a receipt issued before it acquired a managed path.
    const originals = new Map(
      (await originalMarkdownNodes(this.root)).map((node) => [node.id, node]),
    );
    const legacy = nodes.map((node) => {
      const original = originals.get(node.id);
      if (!original || node.kind !== 'markdown' || !isManagedFile(node)) return node;
      const migrated = {
        ...original,
        name: safeFileName(markdownFileName(original)),
        managed: node.managed,
      };
      return transferNodeDigest([node]) === transferNodeDigest([migrated]) ? original : node;
    });
    return transferNodeDigest(legacy) === digest;
  }

  private withBoardWrite<T>(other: BoardStore, write: () => Promise<T>): Promise<T> {
    return BoardStore.withStableBoards([this, other], write);
  }

  static withStableBoards<T>(
    boards: readonly BoardStore[],
    operation: () => Promise<T>,
  ): Promise<T> {
    const sorted = [...new Set(boards)].sort((first, second) =>
      first.read().boardId < second.read().boardId ? -1 : 1,
    );
    return sorted.reduceRight<() => Promise<T>>(
      (next, board) => () => board.enqueueWrite(next),
      operation,
    )();
  }

  snapshot(select: (board: BoardState) => BoardState = (board) => board) {
    return this.enqueueWrite(() =>
      this.snapshots.capture(select(this.read()), (contentId) =>
        this.readMarkdownVersion(contentId),
      ),
    );
  }

  private readonly searchReader = new BoardSearch();
  search(query: string, signal: AbortSignal, options: SearchOptions = {}) {
    requireContent();
    const board = visibleBoard(this.read());
    if (options.since && !this.history.available)
      throw new BoardError('STORAGE_UNAVAILABLE', 'History unavailable');
    return this.searchReader.search(
      board,
      query,
      (contentId) => this.readMarkdownVersion(contentId),
      signal,
      {
        ...options,
        active: options.since ? this.history.activeSince(options.since) : undefined,
      },
    );
  }

  scheduleLinkPreviews(schedule: ((links: readonly LinkNode[]) => void) | undefined) {
    this.onLinksAdded = schedule;
  }

  operationHistory() {
    if (!this.history.available || !this.ready)
      throw new BoardError('STORAGE_UNAVAILABLE', 'Operation history is unavailable');
    return this.history.list();
  }

  applyHistory({ action, expectedRevision, id, operationRevision }: ApplyHistoryRequest) {
    return this.enqueueWrite(async () => {
      const board = this.read();
      assertRevision(board, expectedRevision);
      if (!this.history.available)
        throw new BoardError('STORAGE_UNAVAILABLE', 'Operation history is unavailable');
      const entry = this.history.select(action, id, operationRevision);
      if (!entry) throw new BoardError('UNDO_UNAVAILABLE', 'Operation is not available');
      const change = {
        type: 'reverse',
        id: entry.id,
        action,
        revision: board.revision + 1,
      } as const;
      const { patch } = entry;
      if ('cards' in patch) {
        const remove = (patch.kind !== 'delete-cards') === (action === 'undo');
        return remove
          ? this.removeCardSet(board, patch, change)
          : this.restoreCardSet(board, patch, change);
      }
      if (patch.kind === 'markdown') {
        const current = board.nodes.find(({ id }) => id === patch.id);
        if (!current || current.kind !== 'markdown' || !isManagedFile(current))
          throw new BoardError('UNDO_CONFLICT', 'The note no longer exists');
        const expected = action === 'undo' ? patch.after : patch.before;
        const target = action === 'undo' ? patch.before : patch.after;
        const { revision, changed } = await this.saveMarkdown(
          board,
          patch.id,
          target.markdown,
          target.appearance,
          { expected, change },
        );
        return { revision, changed };
      }
      if (patch.kind === 'file-name') {
        const expected = action === 'undo' ? patch.after : patch.before;
        const target = action === 'undo' ? patch.before : patch.after;
        const node = board.nodes.find(({ id }) => id === patch.id);
        const displayName = node && 'displayName' in node ? node.displayName : undefined;
        if (
          !node ||
          !isManagedFile(node) ||
          node.name !== expected.name ||
          displayName !== expected.displayName
        )
          throw new BoardError('UNDO_CONFLICT', 'The filename has changed');
        return this.saveFileName(board, node, target, change);
      }
      const candidate = restorePatch(board, patch, action);
      if (!candidate) throw new BoardError('UNDO_CONFLICT', 'Affected board objects have changed');
      return this.commit(board, candidate, undefined, change);
    });
  }

  arrange(batch: BatchArrangeRequest): Promise<MutationResult> {
    return this.arrangeAtRevision(batch.expectedRevision, (board) =>
      applyArrangement(board, batch),
    );
  }

  // Bind suggestions to the immutable revision. Any commit or restart expires them.
  private readonly proposedTags = new WeakMap<BoardState, Map<string, string[]>>();

  suggestTags(nodeId: string, expectedRevision: number, names: string[]) {
    const board = this.read();
    assertVisibleNode(board, nodeId);
    selectedCards(board, { expectedRevision, nodeIds: [nodeId] });
    const items = this.proposedTags.get(board) ?? new Map<string, string[]>();
    if (items.size >= 100 && !items.has(nodeId))
      throw new BoardError('BOARD_LIMIT_EXCEEDED', 'Too many pending suggestions');
    items.set(nodeId, names);
    this.proposedTags.set(board, items);
    return { revision: board.revision, proposed: names.length, changed: false };
  }
  tagSuggestions() {
    const board = this.read();
    return {
      revision: board.revision,
      items: Array.from(this.proposedTags.get(board) ?? [], ([nodeId, names]) => ({
        nodeId,
        names,
      })),
    };
  }
  updateTags(request: TagRequest) {
    return this.mutate(
      request.expectedRevision,
      (board) => {
        if (!this.history.available)
          throw new BoardError('STORAGE_UNAVAILABLE', 'Operation history is unavailable');
        if ('nodeIds' in request) selectedCards(board, request);
        return { candidate: applyTags(board, request), fields: {} };
      },
      tagPatch,
    );
  }

  mutateSelection(request: SelectionMutation): Promise<MutationResult> {
    return this.withRecovery(async (board) => {
      const cards = selectedCards(board, request);
      assertUnlockedCards(board, cards);
      if (!this.history.available)
        throw new BoardError('STORAGE_UNAVAILABLE', 'Operation history is unavailable');
      if (request.action === 'delete') {
        const patch = cardSetPatch(board, new Set(request.nodeIds), 'delete-cards');
        return this.removeCardSet(board, patch, appendHistory(patch, 'ui', board.revision + 1));
      }
      if (request.action === 'copy') return this.copyCardSet(board, cards);
      if (request.action === 'join' && request.zoneId && lockedZoneIds(board).has(request.zoneId))
        rejectLockedRegion();
      const result = applyArrangement(board, {
        expectedRevision: board.revision,
        zoneOps: [],
        moves: selectionMoves(board, cards, request),
      });
      if ('code' in result) throw new BoardError(result.code, result.message);
      if (result.candidate === board) return { revision: board.revision, changed: false };
      return this.commit(
        board,
        result.candidate,
        undefined,
        appendHistory(layoutPatch(board, result.candidate), 'ui', board.revision + 1),
      );
    });
  }

  private async removeCardSet(board: BoardState, patch: CardSetPatch, history: HistoryChange) {
    const byId = new Map(board.nodes.map((card) => [card.id, card]));
    const records: TrashRecord[] = [];
    const deletedAt = new Date().toISOString();
    for (const { id, digest, bodyDigest } of patch.cards) {
      const node = byId.get(id);
      if (
        !node ||
        historyCardDigest(node, patch.kind) !== digest ||
        (await this.recovery.reserved(id))
      )
        throw new BoardError('UNDO_CONFLICT', 'A selected card has changed');
      const hasManagedFile = isManagedFile(node) && (await this.managedFileExists(id, node.name));
      if (isManagedFile(node) && hasManagedFile && !(await this.managedFilesCurrent([node])))
        throw new BoardError('UNDO_CONFLICT', 'A selected file changed outside the canvas');
      if (
        patch.kind === 'create-markdown' &&
        (!hasManagedFile ||
          node.kind !== 'markdown' ||
          fingerprint((await this.readMarkdown(id)).markdown) !== bodyDigest)
      )
        throw new BoardError('UNDO_CONFLICT', 'The created note has changed');
      records.push({
        node,
        deletionId: patch.batchId,
        deletedAt,
        source: 'ui',
        zoneTitle: board.zones.find(({ id: zoneId }) => zoneId === node.zoneId)?.title,
        hasManagedFile,
      });
      byId.delete(id);
    }
    return this.commit(board, { ...board, nodes: [...byId.values()] }, undefined, history, {
      kind: 'batch-delete',
      records,
    });
  }

  private async restoreCardSet(board: BoardState, patch: CardSetPatch, history: HistoryChange) {
    if (board.nodes.length + patch.cards.length > MAX_NODES)
      throw new BoardError('BOARD_LIMIT_EXCEEDED', 'The board does not have space for these cards');
    const ids = new Set(board.nodes.map(({ id }) => id));
    const zoneIds = new Set(board.zones.map(({ id }) => id));
    const nodes = [...board.nodes];
    const records: TrashRecord[] = [];
    for (const { id, index, digest } of patch.cards) {
      const record = await this.recovery.getTrash(id);
      if (
        !record ||
        record.deletionId !== patch.batchId ||
        ids.has(id) ||
        historyCardDigest(record.node, patch.kind) !== digest ||
        (record.node.zoneId !== null && !zoneIds.has(record.node.zoneId)) ||
        !(await this.recovery.checkTrashFile(record))
      )
        throw new BoardError('UNDO_CONFLICT', 'A deleted card or its original zone has changed');
      if (isManagedFile(record.node) && (await this.managedFileExists(id, record.node.name)))
        throw new BoardError('TRASH_FILENAME_CONFLICT', 'The restored filename is already in use');
      nodes.splice(index, 0, record.node);
      records.push(record);
    }
    return this.commit(board, { ...board, nodes }, undefined, history, {
      kind: 'batch-restore',
      records,
    });
  }

  private async copyCardSet(board: BoardState, cards: CanvasNode[]) {
    if (board.nodes.length + cards.length > MAX_NODES)
      throw new BoardError('BOARD_LIMIT_EXCEEDED', 'The board does not have space for the copies');
    const delta = copyOffset(cards);
    const files: Extract<RecoveryChange, { kind: 'batch-copy' }>['files'] = [];
    const stagedPaths: string[] = [];
    try {
      const copies: CanvasNode[] = [];
      for (const card of cards) {
        const copy = {
          ...card,
          id: randomUUID(),
          x: card.x + delta.x,
          y: card.y + delta.y,
          zoneId: null,
        };
        if (isManagedFile(card) || card.kind === 'markdown') {
          if (copy.kind === 'link') throw new Error('Expected a file copy');
          const name = safeFileName(this.fileName(card));
          let source: Readable;
          if (isManagedFile(card)) {
            if (!(await this.managedFilesCurrent([card])))
              throw new BoardError('UNDO_CONFLICT', 'A selected file changed outside the canvas');
            source = createReadStream(await managedFilePath(this.root, card.id, card.name));
          } else {
            source = Readable.from(
              await readMarkdownBytes(await legacyNotePath(this.root, card.contentId)),
            );
          }
          const staged = await stageManagedFile(this.root, source, this.disk);
          stagedPaths.push(staged);
          if (isManagedFile(card) && !(await this.managedFilesCurrent([card])))
            throw new BoardError('UNDO_CONFLICT', 'A selected file changed while copying');
          const { stamp } = await fileStamp(staged);
          copy.name = name;
          copy.managed = { stamp };
          if (copy.kind === 'markdown') copy.contentId = randomUUID();
          else copy.asset = { ...copy.asset, id: randomUUID() };
          files.push({ id: copy.id, name, staged: basename(staged), stamp });
        }
        copies.push(copy);
      }
      const candidate = { ...board, nodes: [...board.nodes, ...copies] };
      const patch = cardSetPatch(candidate, new Set(copies.map(({ id }) => id)), 'copy-cards');
      return await this.commit(
        board,
        candidate,
        undefined,
        appendHistory(patch, 'ui', board.revision + 1),
        files.length ? { kind: 'batch-copy', files } : undefined,
      );
    } catch (error) {
      if (!(error instanceof BoardError && error.code === 'COMMIT_UNCERTAIN')) {
        for (const path of stagedPaths) await unlink(path).catch(() => undefined);
      }
      throw error;
    }
  }

  arrangeAtRevision(
    expectedRevision: number,
    plan: (board: BoardState, locked: ReadonlySet<string>) => ArrangementPlan,
    source: HistorySource = 'ui',
  ): Promise<MutationResult> {
    return this.mutate(
      expectedRevision,
      (board) => {
        const view = visibleBoard(board);
        const result = plan(view, lockedZoneIds(board));
        if ('code' in result) throw new BoardError(result.code, result.message);
        const candidate = mergeAgentLayout(board, view, result.candidate);
        if (result.beforeAutomaticGrowth)
          assertAutomaticGrowthFits(result.beforeAutomaticGrowth, candidate);
        return { candidate, fields: {} };
      },
      layoutPatch,
      source,
    );
  }

  updateZoneGroups(request: ZoneGroupRequest): Promise<MutationResult> {
    return this.mutate(
      request.expectedRevision,
      (board) => {
        const groups = board.zoneGroups ?? [];
        const id = request.op === 'delete' ? request.groupId : request.group.id;
        const current = groups.find((group) => group.id === id);
        if (request.op === 'create' && current)
          throw new BoardError('ID_EXISTS', 'Zone group ID already exists');
        if (request.op !== 'create' && !current)
          throw new BoardError('NOT_FOUND', 'Zone group not found');
        const locked = lockedZoneIds(board);
        if (current?.zoneIds.some((member) => locked.has(member))) rejectLockedRegion();
        if (request.op === 'delete') {
          return {
            candidate: { ...board, zoneGroups: groups.filter((group) => group !== current) },
            fields: {},
          };
        }
        const { group } = request;
        if (group.zoneIds.some((member) => locked.has(member))) rejectLockedRegion();
        const known = new Set(board.zones.map(({ id }) => id));
        const grouped = new Set(
          groups.filter((item) => item !== current).flatMap(({ zoneIds }) => zoneIds),
        );
        if (group.zoneIds.some((id) => !known.has(id) || grouped.has(id))) {
          throw new BoardError('ZONE_GROUP_CONFLICT', 'Every member must exist and be ungrouped');
        }
        return {
          candidate: {
            ...board,
            schemaVersion: board.schemaVersion < 3 ? 3 : board.schemaVersion,
            zoneGroups: current
              ? groups.map((item) => (item === current ? { ...item, ...group } : item))
              : [...groups, group],
          },
          fields: {},
        };
      },
      layoutPatch,
    );
  }

  updateRegionSettings({ expectedRevision, kind, id, settings }: RegionSettingsRequest) {
    const normalized = Object.keys(settings).length ? settings : undefined;
    return this.mutate(
      expectedRevision,
      (board) => {
        function update<T extends { id: string; settings?: RegionSettings }>(items: T[]) {
          const original = items.find((item) => item.id === id);
          if (!original) throw new BoardError('NOT_FOUND', 'Region not found');
          if (isDeepStrictEqual(original.settings, normalized)) return items;
          const next = { ...original };
          if (normalized) next.settings = normalized;
          else delete next.settings;
          return items.map((item) => (item === original ? next : item));
        }
        const groups = board.zoneGroups ?? [];
        const zones = kind === 'zone' ? update(board.zones) : board.zones;
        const zoneGroups = kind === 'group' ? update(groups) : groups;
        const candidate =
          zones === board.zones && zoneGroups === groups
            ? board
            : { ...board, zones, ...(board.zoneGroups && { zoneGroups }) };
        return { candidate, fields: {} };
      },
      layoutPatch,
    );
  }

  importItems(
    { expectedRevision, items: requested, duplicates }: ImportRequest,
    readFile?: ReadImportFile,
    decodeImage: (bytes: Buffer) => Promise<Raster> = normalizeRaster,
  ) {
    return this.enqueueWrite(async () => {
      const board = this.read();
      const grant = activeGrant();
      if (
        grant &&
        (!grant.unassigned || (requested.some(({ kind }) => kind === 'file') && !grant.files))
      )
        denyAgent();
      assertRevision(board, expectedRevision);
      const visible = visibleBoard(board);
      const urls = requested.flatMap((item) => (item.kind === 'link' ? [item.url] : []));
      const matches = classifyUrls(visible.nodes, urls);
      let positionInLinks = 0;
      const skipped: number[] = [],
        failed: number[] = [];
      const items = Array.from(requested.entries()).filter(([index, item]) => {
        if (item.kind !== 'link') return true;
        const match = matches[positionInLinks++]!;
        if (match.kind === 'invalid') {
          if (!duplicates)
            throw new BoardError('VALIDATION_ERROR', `Item ${index + 1}: Invalid URL`);
          failed.push(index);
          return false;
        }
        if (duplicates === 'skip' && match.kind !== 'new') {
          skipped.push(index);
          return false;
        }
        return true;
      });
      const counts = duplicates
        ? {
            added: items.length,
            skipped: skipped.length,
            failed: failed.length,
            skippedIndices: skipped,
            failedIndices: failed,
          }
        : {};
      if (!items.length) return { revision: board.revision, changed: false, nodes: [], ...counts };
      if (board.nodes.length + items.length > MAX_NODES)
        throw new BoardError('BOARD_LIMIT_EXCEEDED', 'Board node limit has been reached');
      const positions = importPositions(visible.nodes);
      const nodes: CanvasNode[] = [];
      const files: {
        path: string;
        source: Awaited<ReturnType<ReadImportFile>>;
        node: FileCardNode;
        index: number;
      }[] = [];
      const seen = new Set<string>();
      let remaining = MAX_IMPORT_BYTES;
      for (const [index, item] of items) {
        const slot = positions.next();
        if (slot.done) throw new BoardError('BOARD_LIMIT_EXCEEDED', 'No free import position');
        const position = slot.value;
        const id = randomUUID();
        if (item.kind === 'link') {
          nodes.push(linkNode({ id, ...position, url: item.url, title: item.title }));
          continue;
        }
        if (!readFile)
          throw new BoardError(
            'FILE_IMPORT_DISABLED',
            'Start AtlasDesk with --import-root to allow local file imports',
          );
        const kind = importFileKind(item.path);
        const limit =
          extname(item.path).toLowerCase() === '.pdf' ? remaining : IMPORT_FILE_LIMITS[kind];
        try {
          const source = await readFile(item.path, Math.min(remaining, limit));
          if (seen.has(source.identity))
            throw new BoardError('VALIDATION_ERROR', 'The same file appears more than once');
          seen.add(source.identity);
          remaining -= source.bytes.length;
          const name = safeFileName(source.name);
          const data = await managedNodeData(
            name,
            source.bytes.length,
            async () => source.bytes,
            decodeImage,
          );
          const node = { ...position, ...data, id, name, zoneId: null };
          files.push({ path: item.path, source, node, index: nodes.length });
          nodes.push(node);
        } catch (error) {
          if (!(error instanceof BoardError || error instanceof RasterError)) throw error;
          throw new BoardError(error.code, `Item ${index + 1}: ${error.message}`, undefined, {
            cause: error,
          });
        }
      }
      const installed: ManagedFileNode[] = [];
      let saved: MutationResult;
      try {
        for (const { node, source, index } of files) {
          const managed = await this.installFile(node, source.bytes);
          installed.push(managed);
          nodes[index] = managed;
        }
        if (installed.length) await this.disk.syncDirectory(join(this.root, 'files'));
        saved = await this.commit(board, { ...board, nodes: [...board.nodes, ...nodes] });
      } catch (error) {
        await this.discardFailedCopies(installed, error);
        throw error;
      }
      const fileMoves = [];
      // The committed cards stay in place if a source cannot be removed.
      for (const [index, { path, source, node }] of files.entries()) {
        const managed = installed[index]!;
        const outcome = (await this.managedFilesCurrent([managed]))
          ? await source.removeOriginal()
          : 'managed-file-unavailable';
        fileMoves.push({ path, nodeId: node.id, outcome });
      }
      agentContext.exit(() => this.onLinksAdded?.(nodes.filter((node) => node.kind === 'link')));
      return { ...saved, nodes, ...counts, ...(fileMoves.length && { fileMoves }) };
    });
  }

  private async installFile(node: FileCardNode, bytes: Buffer): Promise<ManagedFileNode> {
    const name = safeFileName(this.fileName(node));
    const path = await managedFilePath(this.root, node.id, name, true);
    try {
      await writeImmutableFile(path, bytes, this.disk);
      return { ...node, name, managed: { stamp: (await fileStamp(path)).stamp } };
    } catch (error) {
      if (!hasCode(error, 'EEXIST')) await unlink(path).catch(() => undefined);
      await rmdir(dirname(path)).catch(() => undefined);
      throw new BoardError('STORAGE_UNAVAILABLE', 'Could not store the managed file', undefined, {
        cause: error,
      });
    }
  }

  async createManagedMarkdown(request: CreateMarkdownRequest) {
    checkMarkdownLength(request.markdown);
    return this.importManagedFile(
      { ...request, name: request.name ?? markdownFileName(request) },
      Readable.from([Buffer.from(request.markdown, 'utf8')]),
      request.appearance,
    );
  }

  async importManagedFile(
    request: AttachmentMeta & { markdown?: string },
    stream: Readable,
    appearance?: MarkdownNode['appearance'],
  ) {
    const grant = activeGrant();
    if (
      grant &&
      (!roleAllows(grant, 'edit') ||
        !grant.content ||
        !allowedZone(grant, request.zoneId ?? null) ||
        request.markdown === undefined)
    )
      denyAgent();
    const incoming = await stageManagedFile(this.root, stream, this.disk).catch(
      (cause: unknown) => {
        throw new BoardError('STORAGE_UNAVAILABLE', 'Could not store imported file', undefined, {
          cause,
        });
      },
    );
    let published: ManagedFileNode | undefined;
    try {
      return await this.mutate(
        request.expectedRevision,
        async (board) => {
          if (grant) {
            if (board.boardId !== grant.boardId) denyAgent();
            const zone = board.zones.find(({ id }) => id === request.zoneId);
            const card = { x: request.x, y: request.y, ...MARKDOWN_NODE_SIZE };
            if (request.zoneId && !zone) denyAgent();
            if (zone && lockedZoneIds(board).has(zone.id)) rejectLockedRegion();
            if (zone && !fitsZoneContent(zone, card))
              throw new BoardError(
                'ZONE_NO_SPACE',
                'The 320×220 note does not fit in the target zone content area. Choose a different position or resize the zone.',
              );
            if (board.zones.some((other) => other !== zone && intersects(other, card))) denyAgent();
            if (!this.history.available)
              throw new BoardError('STORAGE_UNAVAILABLE', 'Operation history is unavailable');
            if (await this.recovery.reserved(request.id))
              throw new BoardError('ID_EXISTS', 'Node ID is reserved');
          }
          assertNewNode(board, request.id);
          const name = safeFileName(request.name);
          const managed = await fileStamp(incoming);
          const data = await managedNodeData(
            name,
            managed.size,
            () => readFile(incoming),
            normalizeRaster,
            appearance,
          );
          const { position, stagedForZoneId } = grant
            ? {
                position: { x: request.x, y: request.y, zoneId: request.zoneId },
                stagedForZoneId: undefined,
              }
            : creationPosition(board, request, data);
          const destination = await managedFilePath(this.root, request.id, name, true);
          if (grant) {
            // Client-supplied IDs must not replace a file missing from the manifest.
            await copyFile(incoming, destination, constants.COPYFILE_EXCL).catch(
              (error: unknown) => {
                if (hasCode(error, 'EEXIST'))
                  throw new BoardError('ID_EXISTS', 'Note file already exists');
                throw error;
              },
            );
          } else await this.disk.rename(incoming, destination);
          published = {
            ...position,
            ...data,
            name,
            id: request.id,
            zoneId: position.zoneId ?? null,
            managed: { stamp: (await fileStamp(destination)).stamp },
          };
          if (grant) {
            const handle = await open(destination, 'r+');
            try {
              await handle.sync();
            } finally {
              await handle.close();
            }
          }
          await this.disk.syncDirectory(dirname(destination));
          return {
            candidate: { ...board, nodes: [...board.nodes, published] },
            fields: { node: published, ...(stagedForZoneId && { stagedForZoneId }) },
          };
        },
        grant
          ? (_, after) =>
              cardSetPatch(after, new Set([request.id]), 'create-markdown', request.markdown)
          : undefined,
        grant ? 'agent' : 'ui',
      );
    } catch (error) {
      if (published && !(error instanceof BoardError && error.code === 'COMMIT_UNCERTAIN'))
        await discardManagedFile(this.root, published.id, published.name).catch(() => undefined);
      throw error;
    } finally {
      await unlink(incoming).catch(() => undefined);
    }
  }

  createAttachment(request: AttachmentMeta, bytes: Buffer) {
    return this.mutate(request.expectedRevision, (board) => {
      assertNewNode(board, request.id);
      const { position, stagedForZoneId } = creationPosition(board, request, FILE_NODE_SIZE);
      const { node, asset } = createAttachmentAt(
        { id: request.id, name: request.name, ...position },
        bytes,
      );
      return {
        candidate: { ...board, nodes: [...board.nodes, node] },
        fields: { node, ...(stagedForZoneId && { stagedForZoneId }) },
        assets: [asset],
      };
    });
  }

  readMarkdown(id: string): Promise<MarkdownContent> {
    return this.readMarkdownVersion(findMarkdown(this.read(), id).contentId);
  }

  async readNote(id: string) {
    assertVisibleNode(this.read(), id);
    requireContent();
    const node = findMarkdown(this.read(), id);
    return {
      nodeId: node.id,
      name: markdownFileName(node),
      ...(await this.readMarkdownVersion(node.contentId)),
    };
  }

  readNodeDetails(id: string, includeBody: boolean) {
    return this.enqueueWrite(async () => {
      const board = this.read();
      assertVisibleNode(board, id);
      if (includeBody) requireContent();
      const node = board.nodes.find((entry) => entry.id === id);
      if (!node) throw new BoardError('NOT_FOUND', 'Node not found');
      if (includeBody && node.kind !== 'markdown')
        throw new BoardError('VALIDATION_ERROR', 'Only Markdown nodes have a text body');
      if (node.kind === 'link' || node.kind === 'file') return { node };
      try {
        const path = isManagedFile(node)
          ? await managedFilePath(this.root, node.id, node.name)
          : node.kind === 'markdown'
            ? await legacyNotePath(this.root, node.contentId)
            : await this.assetPath(node.originalAsset ?? node.asset);
        const { size: bytes } = await stat(path);
        const body =
          node.kind === 'markdown' && includeBody
            ? (await this.readMarkdownVersion(node.contentId)).markdown
            : undefined;
        return { node, bytes, body };
      } catch (cause) {
        throw new BoardError('STORAGE_UNAVAILABLE', 'Could not read node details', undefined, {
          cause,
        });
      }
    });
  }

  updateMarkdown(id: string, request: UpdateMarkdownRequest | IncrementalMarkdownRequest) {
    checkMarkdownLength(request.markdown);
    return this.enqueueWrite(async () => {
      const board = this.read();
      assertVisibleNode(board, id);
      requireContent();
      assertRevision(board, request.expectedRevision);
      return 'expectedContentId' in request
        ? this.saveMarkdown(board, id, request, undefined)
        : this.saveMarkdown(board, id, request.markdown, request.appearance);
    });
  }

  private async saveMarkdown(
    board: BoardState,
    id: string,
    input: string | IncrementalMarkdownRequest,
    appearance: UpdateMarkdownRequest['appearance'],
    reverse?: { expected: MarkdownHistory['before']; change: HistoryChange },
  ) {
    const current = findMarkdown(board, id);
    if (!isManagedFile(current))
      throw new BoardError('STORAGE_UNAVAILABLE', 'Markdown has not been migrated');
    if (typeof input !== 'string' && input.expectedContentId !== current.contentId)
      throw new BoardError(
        'REVISION_CONFLICT',
        'Markdown content version has changed',
        board.revision,
      );
    const { path, stamp } = await managedFilePath(this.root, id, current.name)
      .then(async (path) => ({ path, ...(await fileStamp(path)) }))
      .catch((cause: unknown) => {
        if (reverse)
          throw new BoardError('UNDO_CONFLICT', 'The note file is unavailable', undefined, {
            cause,
          });
        throw cause;
      });
    if (stamp !== current.managed.stamp)
      throw new BoardError(
        reverse ? 'UNDO_CONFLICT' : 'REVISION_CONFLICT',
        'Markdown was changed outside the canvas',
        board.revision + 1,
      );
    const { original, previous } = await readMarkdownBytes(path)
      .then((original) => ({
        original,
        previous: { contentId: current.contentId, markdown: decodeMarkdown(original) },
      }))
      .catch((cause: unknown) => {
        if (hasCode(cause, 'ENOENT'))
          throw new BoardError(
            reverse ? 'UNDO_CONFLICT' : 'REVISION_CONFLICT',
            'Markdown was changed outside the canvas',
            board.revision + 1,
            { cause },
          );
        throw new BoardError('STORAGE_UNAVAILABLE', 'Could not read Markdown content', undefined, {
          cause,
        });
      });
    let markdown: string;
    if (typeof input === 'string') {
      markdown = input;
    } else {
      if ((await fileStamp(path)).stamp !== stamp)
        throw new BoardError(
          'REVISION_CONFLICT',
          'Markdown was changed outside the canvas',
          board.revision + 1,
        );
      const { find } = input;
      if (find === undefined) {
        markdown = previous.markdown + input.markdown;
      } else {
        const at = previous.markdown.indexOf(find);
        if (!find || at < 0 || previous.markdown.indexOf(find, at + 1) !== -1)
          throw new BoardError('VALIDATION_ERROR', 'Expected exactly one literal Markdown match');
        markdown =
          previous.markdown.slice(0, at) +
          input.markdown +
          previous.markdown.slice(at + find.length);
      }
      checkMarkdownLength(markdown);
    }
    const contentChanged = markdown !== previous.markdown;
    const currentAppearance = current.appearance ?? 'paper';
    if (
      reverse &&
      (reverse.expected.markdown !== previous.markdown ||
        reverse.expected.appearance !== currentAppearance)
    )
      throw new BoardError('UNDO_CONFLICT', 'The note has changed');
    const nextAppearance = appearance ?? currentAppearance;
    if (!contentChanged && nextAppearance === currentAppearance)
      return { node: current, revision: board.revision, changed: false };
    const contentId = contentChanged ? randomUUID() : current.contentId;
    const node = { ...current, contentId };
    if (nextAppearance === 'paper') delete node.appearance;
    else node.appearance = nextAppearance;
    let pending: Awaited<ReturnType<typeof prepareManagedMarkdown>> | undefined;
    let saved: MutationResult;
    try {
      if (contentChanged) {
        assertAgentActive();
        this.markdownBeingSaved.set(current.contentId, previous);
        pending = await prepareManagedMarkdown(
          this.root,
          current,
          contentId,
          original,
          markdown,
          this.disk,
        );
        node.managed = await pending.publish(assertAgentActive);
      }
      const candidate = {
        ...board,
        nodes: board.nodes.map((entry) => (entry.id === id ? node : entry)),
      };
      const change =
        reverse?.change ??
        (this.history.available
          ? appendHistory(
              {
                kind: 'markdown',
                id,
                before: { markdown: previous.markdown, appearance: currentAppearance },
                after: { markdown, appearance: nextAppearance },
              },
              activeGrant() ? 'agent' : 'ui',
              board.revision + 1,
            )
          : undefined);
      // Check the existing archive before publishing a note that depends on it.
      await this.recovery.readVersions(id);
      saved = await this.commit(
        board,
        candidate,
        undefined,
        change,
        {
          kind: 'version',
          id,
          version: {
            id: randomUUID(),
            savedAt: new Date().toISOString(),
            appearance: currentAppearance,
            bytes: Buffer.byteLength(previous.markdown),
            markdown: previous.markdown,
          },
        },
        pending?.assertCurrent,
      );
    } catch (error) {
      if (error instanceof BoardError && error.code === 'COMMIT_UNCERTAIN') throw error;
      if (!pending && error instanceof ReplacedFileSyncError)
        throw this.markdownCommitUncertain(error);
      try {
        await pending?.finish(false);
      } catch (cause) {
        throw this.markdownCommitUncertain(cause);
      }
      if (error instanceof ManagedMarkdownConflictError)
        throw new BoardError(
          reverse ? 'UNDO_CONFLICT' : 'REVISION_CONFLICT',
          'Markdown was changed outside the canvas',
          board.revision + 1,
          { cause: error },
        );
      if (error instanceof BoardError) throw error;
      throw new BoardError(
        'STORAGE_UNAVAILABLE',
        'Could not update the managed Markdown file',
        undefined,
        { cause: error },
      );
    } finally {
      this.markdownBeingSaved.delete(current.contentId);
    }
    try {
      await pending?.finish(true);
    } catch (cause) {
      throw this.markdownCommitUncertain(cause);
    }
    return { ...saved, node };
  }

  private markdownCommitUncertain(cause: unknown) {
    this.frozen = true;
    return new BoardError(
      'COMMIT_UNCERTAIN',
      'Restart to reconcile the managed Markdown file',
      undefined,
      { cause },
    );
  }

  listNoteVersions(id: string) {
    return this.withRecovery(async (board) => {
      findMarkdown(board, id);
      return { revision: board.revision, items: await this.recovery.listVersions(id) };
    });
  }

  readNoteVersion(id: string, versionId: string): Promise<NoteVersion> {
    return this.withRecovery(async (board) => {
      findMarkdown(board, id);
      const version = (await this.recovery.readVersions(id)).find((item) => item.id === versionId);
      if (!version) throw new BoardError('NOT_FOUND', 'Note version not found');
      return version;
    });
  }

  restoreNoteVersion(id: string, versionId: string, expectedRevision: number) {
    return this.withRecovery(async (board) => {
      assertRevision(board, expectedRevision);
      findMarkdown(board, id);
      const version = (await this.recovery.readVersions(id)).find((item) => item.id === versionId);
      if (!version) throw new BoardError('NOT_FOUND', 'Note version not found');
      checkMarkdownLength(version.markdown);
      return this.saveMarkdown(board, id, version.markdown, version.appearance);
    });
  }

  private withRecovery<T>(operation: (board: BoardState) => Promise<T>): Promise<T> {
    return this.enqueueWrite(async () => {
      try {
        return await operation(this.read());
      } catch (cause) {
        if (cause instanceof BoardError) throw cause;
        throw new BoardError(
          'STORAGE_UNAVAILABLE',
          'Could not access board recovery data',
          undefined,
          {
            cause,
          },
        );
      }
    });
  }

  listTrash(offset: number) {
    return this.withRecovery(async (board) => ({
      revision: board.revision,
      ...(await this.recovery.listTrash(offset)),
    }));
  }

  deleteNode(id: string, expectedRevision: number, source: HistorySource = 'ui') {
    return this.withRecovery(async (board) => {
      assertVisibleNode(board, id);
      assertRevision(board, expectedRevision);
      const node = board.nodes.find((node) => node.id === id);
      if (!node) throw new BoardError('NOT_FOUND', 'Node not found');
      if (await this.recovery.reserved(id))
        throw new BoardError('ID_EXISTS', 'This card already has a trash record');
      const hasManagedFile = isManagedFile(node) && (await this.managedFileExists(id, node.name));
      const candidate = { ...board, nodes: board.nodes.filter((node) => node.id !== id) };
      return this.commit(board, candidate, undefined, undefined, {
        kind: 'delete',
        record: {
          node,
          deletionId: randomUUID(),
          deletedAt: new Date().toISOString(),
          source,
          zoneTitle: board.zones.find((zone) => zone.id === node.zoneId)?.title,
          hasManagedFile,
        },
      });
    });
  }

  applyTrash(id: string, request: TrashActionRequest) {
    return this.withRecovery(async (board) => {
      assertRevision(board, request.expectedRevision);
      const record = await this.recovery.getTrash(id);
      if (!record || record.deletionId !== request.deletionId)
        throw new BoardError('NOT_FOUND', 'Deleted card not found');
      if (board.nodes.some((node) => node.id === id))
        throw new BoardError('ID_EXISTS', 'A live card already has this ID');
      if (request.action === 'purge') {
        if (!this.history.available)
          throw new BoardError('STORAGE_UNAVAILABLE', 'Operation history is unavailable');
        const removed = record.node;
        const otherCards = (await this.recovery.records())
          .filter(({ node }) => node.id !== id)
          .map(({ node }) => node);
        const retainedAssets = [...board.nodes, ...otherCards]
          .filter((node) => !isManagedFile(node))
          .flatMap(referencedAssets);
        const assets = isManagedFile(removed)
          ? []
          : referencedAssets(removed)
              .filter((asset) => !retainedAssets.some(({ id }) => id === asset.id))
              .map(({ id, ext }) => `${id}.${ext}`);
        return this.commit(board, forgetTags(board, id), undefined, undefined, {
          kind: 'purge',
          record,
          assets,
        });
      }
      assertNewNode(board, id);
      const node = { ...record.node };
      if (request.placement === 'unassigned') node.zoneId = null;
      else if (node.zoneId && !board.zones.some((zone) => zone.id === node.zoneId))
        throw new BoardError('TRASH_ZONE_MISSING', 'The original zone no longer exists');
      if (isManagedFile(node)) {
        if (request.filename !== undefined) {
          if (
            !isSafeManagedName(request.filename) ||
            extname(request.filename).toLowerCase() !== extname(node.name).toLowerCase()
          )
            throw new BoardError(
              'VALIDATION_ERROR',
              'Choose a safe filename with the original extension',
            );
          node.name = request.filename;
        }
        if (await this.managedFileExists(id, node.name))
          throw new BoardError(
            'TRASH_FILENAME_CONFLICT',
            'The restored filename is already in use',
          );
      } else if (request.filename !== undefined) {
        throw new BoardError('VALIDATION_ERROR', 'This card has no managed filename');
      }
      const candidate = { ...board, nodes: [...board.nodes, node] };
      return this.commit(board, candidate, undefined, undefined, {
        kind: 'restore',
        record,
        filename: isManagedFile(node) ? node.name : undefined,
      });
    });
  }

  private async managedFileExists(id: string, name: string) {
    try {
      await managedFilePath(this.root, id, name);
      return true;
    } catch (error) {
      if (hasCode(error, 'ENOENT')) return false;
      throw error;
    }
  }

  async createImage(request: ImageMeta, bytes: Buffer) {
    if (bytes.length > MAX_IMAGE_BYTES)
      throw new BoardError('PAYLOAD_TOO_LARGE', 'Image exceeds byte limit');
    const image = await importThumbnail(bytes, normalizeRaster, request.name);
    return this.mutate(request.expectedRevision, (board) => {
      const { id, name } = request;
      assertNewNode(board, id);
      const { position, stagedForZoneId } = creationPosition(
        board,
        request,
        image ? IMAGE_NODE_SIZE : FILE_NODE_SIZE,
      );
      const { node, assets } = createImageAt({ id, ...position, name }, bytes, image);
      return {
        candidate: { ...board, nodes: [...board.nodes, node] },
        fields: { node, ...(stagedForZoneId && { stagedForZoneId }) },
        assets,
      };
    });
  }

  async readAsset(id: string, canvasPreview = false) {
    const managed = this.read().nodes.find(
      (node) =>
        node.kind !== 'link' &&
        node.kind !== 'markdown' &&
        node.asset.id === id &&
        isManagedFile(node),
    );
    if (managed && isManagedFile(managed) && managed.kind !== 'markdown') {
      const path = await managedFilePath(this.root, managed.id, managed.name);
      if (managed.kind === 'image') {
        if ((await stat(path)).size > MAX_IMAGE_BYTES)
          throw new BoardError('PAYLOAD_TOO_LARGE', 'Image exceeds byte limit');
        return normalizeRaster(await readFile(path), false, canvasPreview ? 768 : undefined);
      }
      if ((await stat(path)).size > MAX_ATTACHMENT_BYTES)
        throw new BoardError(
          'PAYLOAD_TOO_LARGE',
          'Use the managed file path for large attachments',
        );
      return { ext: managed.asset.ext, bytes: await readFile(path) };
    }
    const ref = this.read()
      .nodes.flatMap(referencedAssets)
      .find((asset) => asset.id === id);
    if (!ref) throw new BoardError('NOT_FOUND', 'Asset not found');
    return { ext: ref.ext, bytes: await this.readAssetBytes(ref) };
  }

  async readImage(id: string) {
    assertVisibleNode(this.read(), id);
    requireContent();
    const node = this.read().nodes.find((candidate) => candidate.id === id);
    if (node?.kind !== 'image') throw new BoardError('NOT_FOUND', 'Image node not found');
    return {
      nodeId: node.id,
      name: node.name ?? imageFileName(node),
      bytes: (await this.readAsset(node.asset.id)).bytes,
    };
  }

  async managedPreviewPath(node: FileNode) {
    return isManagedFile(node) ? managedFilePath(this.root, node.id, node.name) : undefined;
  }

  private async managedFilesCurrent(nodes: readonly CanvasNode[]) {
    for (const node of nodes.filter(isManagedFile)) {
      const stamp = await managedFilePath(this.root, node.id, node.name)
        .then(fileStamp)
        .catch(() => undefined);
      if (stamp?.stamp !== node.managed.stamp) return false;
    }
    return true;
  }

  private async copyManagedFile(
    source: BoardStore,
    original: ManagedFileNode,
    destination: ManagedFileNode,
  ) {
    const from = await managedFilePath(source.root, original.id, original.name);
    if ((await fileStamp(from)).stamp !== original.managed.stamp)
      throw new BoardError(
        'REVISION_CONFLICT',
        'Source file changed outside the canvas',
        source.read().revision,
      );
    const incoming = await stageManagedFile(this.root, createReadStream(from), this.disk);
    try {
      if ((await fileStamp(from)).stamp !== original.managed.stamp)
        throw new BoardError(
          'REVISION_CONFLICT',
          'Source file changed while copying',
          source.read().revision,
        );
      const to = await managedFilePath(this.root, destination.id, destination.name, true);
      await this.disk.rename(incoming, to);
      try {
        await this.disk.syncDirectory(dirname(to));
        return { ...destination, managed: { stamp: (await fileStamp(to)).stamp } };
      } catch (error) {
        await unlink(to).catch(() => undefined);
        throw error;
      }
    } finally {
      await unlink(incoming).catch(() => undefined);
    }
  }

  private async discardFailedCopies(nodes: ManagedFileNode[], error: unknown) {
    if (error instanceof BoardError && error.code === 'COMMIT_UNCERTAIN') return;
    for (const node of nodes)
      await discardManagedFile(this.root, node.id, node.name).catch(() => undefined);
  }

  private async commitWithRemovals(board: BoardState, next: BoardState, nodes: CanvasNode[]) {
    const pending: Awaited<ReturnType<typeof startManagedOperation>>[] = [];
    let result: MutationResult;
    try {
      for (const node of nodes.filter(isManagedFile))
        pending.push(
          await startManagedOperation(
            this.root,
            node,
            { before: node.name, after: null },
            this.disk,
          ),
        );
      result = await this.commit(board, next);
    } catch (error) {
      if (!(error instanceof BoardError && error.code === 'COMMIT_UNCERTAIN')) {
        for (const item of pending.reverse()) await item.finish(false);
      }
      throw error;
    }
    for (const item of pending) await item.finish(true);
    return result;
  }

  private async legacySources(node: FileCardNode) {
    if (node.kind === 'markdown') return [await legacyNotePath(this.root, node.contentId)];
    const source = await this.assetPath(
      node.kind === 'image' ? (node.originalAsset ?? node.asset) : node.asset,
    );
    return node.kind === 'image' && node.originalAsset
      ? [source, await this.assetPath(node.asset)]
      : [source];
  }

  private async releaseLegacySource(node: FileCardNode, board: BoardState) {
    if (node.kind === 'markdown') return; // Keep the archive available for historical undo.
    const records = await this.recovery.records().catch(() => undefined);
    if (!records) return;
    const others = [...board.nodes, ...records.map(({ node }) => node)].filter(
      (other) => !isManagedFile(other),
    );
    const referenced = others
      .flatMap(referencedAssets)
      .some(
        ({ id }) =>
          id === node.asset.id || (node.kind === 'image' && id === node.originalAsset?.id),
      );
    if (!referenced) {
      const paths = await this.legacySources(node).catch(() => []);
      for (const path of paths) await unlink(path).catch(() => undefined);
    }
  }

  private async manageExisting(
    board: BoardState,
    node: FileCardNode,
    name: string,
    renameSource?: HistorySource,
  ) {
    const [source] = await this.legacySources(node);
    const incoming = await stageManagedFile(this.root, createReadStream(source!), this.disk);
    const path = await managedFilePath(this.root, node.id, name, true);
    let installed = false;
    try {
      await this.disk.rename(incoming, path);
      installed = true;
      const stamp = (await fileStamp(path)).stamp;
      const next: ManagedFileNode = { ...node, name, managed: { stamp } };
      if (renameSource && next.kind !== 'markdown') delete next.displayName;
      if (next.kind === 'image') delete next.originalAsset;
      const candidate = {
        ...board,
        nodes: board.nodes.map((entry) => (entry.id === node.id ? next : entry)),
      };
      const original = this.fileName(node);
      const displayName = node.kind === 'markdown' ? undefined : node.displayName;
      const change =
        renameSource &&
        this.history.available &&
        isSafeManagedName(original) &&
        (name !== original || displayName)
          ? appendHistory(
              {
                kind: 'file-name',
                id: node.id,
                before: { name: original, displayName },
                after: { name },
              },
              renameSource,
              board.revision + 1,
            )
          : undefined;
      const result = await this.commit(board, candidate, undefined, change);
      await this.releaseLegacySource(node, candidate);
      return { ...result, path };
    } catch (error) {
      if (installed && !(error instanceof BoardError && error.code === 'COMMIT_UNCERTAIN')) {
        await unlink(path).catch(() => undefined);
      }
      throw error;
    } finally {
      await unlink(incoming).catch(() => undefined);
    }
  }

  async inspectOriginals(board: BoardState, signal: AbortSignal) {
    const missing: string[] = [],
      unreadable: string[] = [];
    await checkInBatches(board.nodes, async (node) => {
      signal.throwIfAborted();
      if (node.kind === 'link') return;
      try {
        if (isManagedFile(node)) await managedFilePath(this.root, node.id, node.name);
        else if (node.kind === 'markdown') await legacyNotePath(this.root, node.contentId);
        else
          await this.assetPath(
            node.kind === 'image' ? (node.originalAsset ?? node.asset) : node.asset,
          );
      } catch (error) {
        (hasCode(error, 'ENOENT', 'ENOTDIR') ? missing : unreadable).push(node.id);
      }
    });
    return { missing, unreadable };
  }

  async attachmentSource(board: BoardState, id: string) {
    assertVisibleNode(board, id);
    const node = board.nodes.find((entry) => entry.id === id);
    if (node?.kind !== 'file') return;
    const path = isManagedFile(node)
      ? await managedFilePath(this.root, id, node.name)
      : await this.assetPath(node.asset);
    return { path, name: node.name, inspect: () => checkedFileInfo(this.root, path) };
  }

  managedPath(id: string): Promise<string> {
    return this.enqueueWrite(async () => {
      const board = this.read();
      const node = board.nodes.find((entry) => entry.id === id);
      if (!node || node.kind === 'link') throw new BoardError('NOT_FOUND', 'File card not found');
      if (isManagedFile(node)) return managedFilePath(this.root, id, node.name);
      return (await this.manageExisting(board, node, safeFileName(this.fileName(node)))).path;
    });
  }

  private fileName(node: FileCardNode) {
    if (node.kind === 'markdown') return markdownFileName(node);
    return node.kind === 'image' ? (node.name ?? imageFileName(node)) : node.name;
  }

  renameManagedFile(
    id: string,
    expectedRevision: number,
    name: string,
    source: HistorySource = 'ui',
  ) {
    return this.enqueueWrite(async () => {
      const board = this.read();
      assertVisibleNode(board, id);
      assertRevision(board, expectedRevision);
      const node = board.nodes.find((entry) => entry.id === id);
      if (!node || node.kind === 'link') throw new BoardError('NOT_FOUND', 'File card not found');
      const original = this.fileName(node);
      if (
        !isSafeManagedName(name) ||
        extname(original).toLowerCase() !== extname(name).toLowerCase()
      )
        throw new BoardError('VALIDATION_ERROR', 'File name is invalid or its extension changed');
      if (!isManagedFile(node)) return this.manageExisting(board, node, name, source);
      if (original === name) return { revision: board.revision, changed: false };
      const target = { name };
      const change = this.history.available
        ? appendHistory(
            {
              kind: 'file-name',
              id,
              before: {
                name: original,
                displayName: node.kind === 'markdown' ? undefined : node.displayName,
              },
              after: target,
            },
            source,
            board.revision + 1,
          )
        : undefined;
      return this.saveFileName(board, node, target, change);
    });
  }

  private saveFileName(
    board: BoardState,
    node: ManagedFileNode,
    target: FileNameHistory['after'],
    change?: HistoryChange,
  ) {
    if (
      !isSafeManagedName(target.name) ||
      extname(node.name).toLowerCase() !== extname(target.name).toLowerCase()
    )
      throw new BoardError('UNDO_CONFLICT', 'The previous filename cannot be restored');
    const renamed = { ...node, name: target.name };
    if (renamed.kind !== 'markdown') {
      if (target.displayName === undefined) delete renamed.displayName;
      else renamed.displayName = target.displayName;
    }
    const candidate = {
      ...board,
      nodes: board.nodes.map((entry) => (entry.id === node.id ? renamed : entry)),
    };
    return node.name === target.name
      ? this.commit(board, candidate, undefined, change)
      : this.commitManagedOperation(board, candidate, node, target.name, change);
  }

  private async commitManagedOperation(
    board: BoardState,
    next: BoardState,
    node: ManagedFileNode,
    name: string | null,
    historyChange?: HistoryChange,
  ) {
    let pending: Awaited<ReturnType<typeof startManagedOperation>>;
    try {
      pending = await startManagedOperation(
        this.root,
        node,
        { before: node.name, after: name },
        this.disk,
      );
    } catch (cause) {
      if (
        historyChange?.type === 'reverse' &&
        (cause instanceof ManagedDestinationExistsError || hasCode(cause, 'ENOENT'))
      )
        throw new BoardError('UNDO_CONFLICT', 'The original filename is unavailable', undefined, {
          cause,
        });
      if (name === null && hasCode(cause, 'ENOENT')) {
        const missing = await managedFilePath(this.root, node.id, node.name).then(
          () => false,
          (error: unknown) => hasCode(error, 'ENOENT'),
        );
        if (missing) return this.commit(board, next);
      }
      throw new BoardError('STORAGE_UNAVAILABLE', 'Could not move the managed file', undefined, {
        cause,
      });
    }
    let saved: MutationResult;
    try {
      const stamp = name
        ? (await managedFilePath(this.root, node.id, name).then(fileStamp)).stamp
        : undefined;
      const candidate = stamp
        ? {
            ...next,
            nodes: next.nodes.map((entry) =>
              entry.id === node.id && isManagedFile(entry)
                ? { ...entry, managed: { stamp } }
                : entry,
            ),
          }
        : next;
      saved = await this.commit(board, candidate, undefined, historyChange);
    } catch (error) {
      if (!(error instanceof BoardError && error.code === 'COMMIT_UNCERTAIN'))
        await pending.finish(false);
      throw error;
    }
    await pending.finish(true);
    return saved;
  }

  private lastManagedRefresh = 0;
  private managedRefresh?: Promise<unknown>;

  async refreshManagedFiles() {
    if (this.managedRefresh) return this.managedRefresh;
    if (this.closing || Date.now() - this.lastManagedRefresh < 1000) return;
    const files = this.read().nodes.filter(isManagedFile);
    if (!files.length) return;
    this.managedRefresh = this.scanManagedChanges(files).finally(() => {
      this.lastManagedRefresh = Date.now();
      this.managedRefresh = undefined;
    });
    return this.managedRefresh;
  }

  private async scanManagedChanges(files: ManagedFileNode[]) {
    const inspect = await managedFileInspector(this.root);
    const changes = new Map<string, ManagedFileNode>();
    await checkInBatches(files, async (node) => {
      const info = await inspect(node).catch(() => undefined);
      if (info && info.stamp !== node.managed.stamp) changes.set(node.id, node);
    });
    if (!changes.size || this.closing) return;
    await this.mutate(undefined, async (board) => {
      let changed = false;
      const nodes = [...board.nodes];
      for (const [index, node] of nodes.entries()) {
        const previous = changes.get(node.id);
        if (
          !previous ||
          !isManagedFile(node) ||
          node.name !== previous.name ||
          node.managed.stamp !== previous.managed.stamp
        )
          continue;
        // Recheck only changed files while holding the normal board write queue.
        const info = await managedFilePath(this.root, node.id, node.name)
          .then(fileStamp)
          .catch(() => undefined);
        if (!info || node.managed.stamp === info.stamp) continue;
        changed = true;
        const managed = { stamp: info.stamp };
        if (node.kind === 'markdown') nodes[index] = { ...node, managed, contentId: randomUUID() };
        else if (node.kind === 'file')
          nodes[index] = {
            ...node,
            managed,
            bytes: info.size,
            asset: { ...node.asset, id: randomUUID() },
          };
        else nodes[index] = { ...node, managed, asset: { ...node.asset, id: randomUUID() } };
      }
      return { candidate: changed ? { ...board, nodes } : board, fields: {} };
    });
  }

  async exportNode(id: string, attachmentOnly = false) {
    const node = this.read().nodes.find((candidate) => candidate.id === id);
    if (
      !node ||
      node.kind === 'link' ||
      isManagedFile(node) ||
      (attachmentOnly && node.kind !== 'file')
    )
      throw new BoardError('NOT_FOUND', 'Exportable canvas node not found');
    try {
      const { name, body } = await this.exportSource(node);
      return await exportFile(
        this.root,
        name,
        Buffer.isBuffer(body) || typeof body === 'string' ? body : await readFile(body.path),
        this.disk,
      );
    } catch (error) {
      throw new BoardError('STORAGE_UNAVAILABLE', 'Could not export canvas node', undefined, {
        cause: error,
      });
    }
  }

  private async exportSource(node: CanvasNode): Promise<ExportSource> {
    if (node.kind === 'link')
      return {
        name: `${node.title || '网页链接'}.url`,
        body: `[InternetShortcut]\r\nURL=${new URL(node.url).href}\r\n`,
      };
    if (isManagedFile(node))
      return {
        name: node.name,
        body: { path: await managedFilePath(this.root, node.id, node.name) },
      };
    if (node.kind === 'file' || node.kind === 'image')
      return {
        name: node.kind === 'file' ? node.name : imageFileName(node),
        body: await this.readAssetBytes(
          node.kind === 'image' ? (node.originalAsset ?? node.asset) : node.asset,
        ),
      };
    const stem = markdownFileName(node).replace(/\.(?:md|markdown)$/i, '');
    return {
      name: `${stem || 'Markdown 便签'}.md`,
      body: (await this.readMarkdownVersion(node.contentId)).markdown,
    };
  }

  exportCardSelection(request: CardSelection) {
    return this.withRecovery((board) => {
      const cards = selectedCards(board, request);
      const source = this.exportSource.bind(this);
      async function* sources() {
        for (const card of cards) {
          const file = await source(card);
          if (typeof file.body === 'object' && !Buffer.isBuffer(file.body)) {
            const path = file.body.path;
            const before = await fileStamp(path);
            yield file;
            if ((await fileStamp(path)).stamp !== before.stamp)
              throw new BoardError('UNDO_CONFLICT', 'A selected file changed while exporting');
          } else yield file;
        }
      }
      return exportSelection(this.root, sources(), this.disk);
    });
  }

  openCardSelection(request: CardSelection) {
    return this.withRecovery(async (board) => {
      const cards = selectedCards(board, request);
      const targets: {
        id: string;
        target?: string;
        format?: ReturnType<typeof externalAttachmentFormat>;
      }[] = [];
      for (const card of cards) {
        if (card.kind === 'link') {
          targets.push({ id: card.id, target: parseCardUrl(card.url) });
          continue;
        }
        const format = card.name ? externalAttachmentFormat(card.name) : undefined;
        const extension = extname(card.name ?? '').toLowerCase();
        if (
          (!format && card.kind === 'file') ||
          (extension && card.kind === 'markdown' && !['.md', '.markdown'].includes(extension)) ||
          (extension &&
            card.kind === 'image' &&
            !['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.avif'].includes(extension))
        ) {
          targets.push({ id: card.id });
          continue;
        }
        const target = await (
          isManagedFile(card)
            ? managedFilePath(this.root, card.id, card.name)
            : this.exportNode(card.id).then(({ path }) => path)
        ).catch(() => undefined);
        targets.push({ id: card.id, target, format });
      }
      return targets;
    });
  }

  createExternalAttachmentCopy(id: string, request: ExternalAttachmentRequest) {
    // Publish edit sessions in the same queue used to check them during a transfer undo.
    if (request.mode === 'edit')
      return this.enqueueWrite(() => this.writeAttachmentCopy(id, request));
    return this.writeAttachmentCopy(id, request);
  }

  private async writeAttachmentCopy(id: string, { assetId, mode }: ExternalAttachmentRequest) {
    const board = this.read();
    const node = board.nodes.find((candidate) => candidate.id === id);
    if (node?.kind !== 'file') throw new BoardError('NOT_FOUND', 'Attachment not found');
    if (isManagedFile(node))
      throw new BoardError('VALIDATION_ERROR', 'Open a managed file directly');
    if (node.asset.id !== assetId)
      throw new BoardError('REVISION_CONFLICT', 'Attachment has changed', board.revision);
    const format = externalAttachmentFormat(node.name);
    if (!format || (mode === 'edit' && !supportsExternalEdit(format)))
      throw new BoardError('UNSUPPORTED_MEDIA', 'Unsupported external attachment format');

    try {
      const bytes = await this.readAssetBytes(node.asset);
      const copy = await writeExternalCopy(
        this.root,
        node.name,
        bytes,
        mode === 'edit'
          ? { mode, boardId: board.boardId, nodeId: node.id, baseAssetId: node.asset.id }
          : { mode },
        this.disk,
      );
      return { ...copy, format };
    } catch (error) {
      throw new BoardError('STORAGE_UNAVAILABLE', 'Could not create attachment copy', undefined, {
        cause: error,
      });
    }
  }

  async listExternalEdits(nodeId?: string) {
    const records = await listExternalSessions(this.root, this.read().boardId);
    const board = this.read();
    return records
      .filter((record) => !nodeId || record.nodeId === nodeId)
      .map((record) => ({
        id: record.id,
        nodeId: record.nodeId,
        name: record.name,
        path: record.path,
        createdAt: record.createdAt,
        applied: externalSessionApplied(board, record),
      }));
  }

  private async externalSession(id: string) {
    return readExternalSession(this.root, this.read().boardId, id).catch((error: unknown) => {
      if (hasCode(error, 'ENOENT')) throw new BoardError('NOT_FOUND', 'Edit copy not found');
      throw new BoardError('STORAGE_UNAVAILABLE', 'Could not read edit copy metadata', undefined, {
        cause: error,
      });
    });
  }

  async checkExternalEdit(id: string): Promise<ExternalEditCheck> {
    const session = await this.externalSession(id);
    if (externalSessionApplied(this.read(), session)) return { outcome: 'applied' };
    const copy = await readStableExternalCopy(session.path);
    if (copy.outcome !== 'read') return { outcome: copy.outcome };
    return inspectExternalEdit(this.read(), session, copy);
  }

  async applyExternalEdit(
    id: string,
    { action, digest }: ExternalEditApply,
  ): Promise<ExternalEditApplyResult> {
    const session = await this.externalSession(id);
    if (externalSessionApplied(this.read(), session)) return { outcome: 'applied' };
    const copy = await readStableExternalCopy(session.path);
    if (copy.outcome !== 'read') return { outcome: copy.outcome };
    if (copy.digest !== digest) return { outcome: 'stale-check' };

    const saved = await this.mutate<{
      result: ExternalEditCheck | { outcome: 'saved'; node: FileNode };
    }>(undefined, (board) => {
      const status = inspectExternalEdit(board, session, copy);
      if (
        action === 'new-card' &&
        (status.outcome === 'deleted' || status.outcome === 'conflict')
      ) {
        assertNewNode(board, session.id);
        const position = importPositions([...board.nodes, ...board.zones]).next().value;
        if (!position)
          throw new BoardError('BOARD_LIMIT_EXCEEDED', 'No attachment position available');
        const { node, asset } = createAttachmentAt(
          { id: session.id, name: session.name, ...position },
          copy.bytes,
        );
        return {
          candidate: { ...board, nodes: [...board.nodes, node] },
          fields: { result: { outcome: 'saved', node } },
          assets: [asset],
        };
      }
      const current = board.nodes.find(({ id }) => id === session.nodeId);
      if (action !== 'replace' || status.outcome !== 'changed' || current?.kind !== 'file')
        return { candidate: board, fields: { result: status } };

      const asset: AttachmentRef = { id: randomUUID(), ext: 'bin' };
      const node: FileNode = {
        ...current,
        asset,
        bytes: copy.bytes.length,
        previousVersions: [
          ...(current.previousVersions ?? []),
          {
            asset: current.asset,
            bytes: current.bytes,
            replacedBySession: session.id,
          },
        ],
      };
      return {
        candidate: {
          ...board,
          nodes: board.nodes.map((entry) => (entry.id === current.id ? node : entry)),
        },
        fields: { result: { outcome: 'saved', node } },
        assets: [{ ref: asset, bytes: copy.bytes }],
      };
    });
    return saved.result.outcome === 'saved'
      ? { ...saved.result, revision: saved.revision, changed: saved.changed }
      : saved.result;
  }

  async exportAttachmentVersion(id: string, assetId: string) {
    const node = this.read().nodes.find((entry) => entry.id === id);
    const version =
      node?.kind === 'file'
        ? node.previousVersions?.find(({ asset }) => asset.id === assetId)
        : undefined;
    if (node?.kind !== 'file' || !version)
      throw new BoardError('NOT_FOUND', 'Attachment version not found');
    try {
      return await exportFile(
        this.root,
        node.name,
        await this.readAssetBytes(version.asset),
        this.disk,
      );
    } catch (error) {
      throw new BoardError(
        'STORAGE_UNAVAILABLE',
        'Could not export attachment version',
        undefined,
        { cause: error },
      );
    }
  }

  updateFileDisplayName(
    id: string,
    { expectedRevision, displayName }: UpdateFileDisplayNameRequest,
  ) {
    return this.mutate(expectedRevision, (board) => {
      const node = board.nodes.find((candidate) => candidate.id === id);
      if (node?.kind !== 'file' && node?.kind !== 'image')
        throw new BoardError('NOT_FOUND', 'File or image card not found');
      if ((node.displayName ?? null) === displayName) return { candidate: board, fields: {} };
      const next = { ...node };
      if (displayName === null) delete next.displayName;
      else next.displayName = displayName;
      return {
        candidate: {
          ...board,
          nodes: board.nodes.map((entry) => (entry.id === id ? next : entry)),
        },
        fields: {},
      };
    });
  }

  createLink(request: CreateLinkRequest) {
    return this.mutate(request.expectedRevision, (board) => {
      assertNewNode(board, request.id);
      const { position, stagedForZoneId } = creationPosition(board, request, LINK_NODE_SIZE);
      const node = linkNode({
        id: request.id,
        title: request.title,
        url: request.url,
        ...position,
      });
      return {
        candidate: { ...board, nodes: [...board.nodes, node] },
        fields: { node, ...(stagedForZoneId && { stagedForZoneId }) },
      };
    }).then((result) => {
      this.onLinksAdded?.([result.node]);
      return result;
    });
  }

  updateLinkTitle(
    id: string,
    { expectedRevision, title, personalDescription }: UpdateLinkTitleRequest,
    source: HistorySource = 'ui',
  ) {
    return this.mutate(
      expectedRevision,
      (board) => {
        assertVisibleNode(board, id);
        const current = findLink(board, id);
        const node = { ...current };
        const titles = { ...linkTitles(current) };
        if (title !== undefined && (title !== null || titles.custom || titles.legacy)) {
          if (title === null) {
            delete titles.custom;
            delete titles.legacy;
          } else titles.custom = title;
          node.titles = titles;
          node.title = effectiveLinkTitle(titles);
        }
        if (personalDescription === null) delete node.personalDescription;
        else if (personalDescription !== undefined) node.personalDescription = personalDescription;
        if (isDeepStrictEqual(current, node))
          return { candidate: board, fields: { node: current } };
        return {
          candidate: {
            ...board,
            nodes: board.nodes.map((entry) => (entry.id === id ? node : entry)),
          },
          fields: { node },
        };
      },
      (before, after) => linkTitlePatch(findLink(before, id), findLink(after, id)),
      source,
    );
  }

  pageCopy(id: string) {
    return this.enqueueWrite(() => readPageCopy(this.root, findLink(this.read(), id)));
  }

  updatePageCopy(
    id: string,
    request: PageCopyRequest,
    source: string,
    patch: Pick<PageCopy, 'article' | 'screenshot'>,
  ) {
    return this.enqueueWrite(async () => {
      const node = this.linkAtRevision(id, request.expectedRevision);
      const copy = await readPageCopy(this.root, node);
      if (node.url !== source || copy.version !== request.version)
        throw new BoardError('REVISION_CONFLICT', 'Page copy changed', this.read().revision);
      if (request.action === 'remove') delete copy[request.part];
      return writePageCopy(this.root, id, { ...copy, ...patch, version: randomUUID() }, this.disk);
    });
  }

  linkAtRevision(id: string, expectedRevision: number): LinkNode {
    const board = this.read();
    assertRevision(board, expectedRevision);
    return findLink(board, id);
  }

  refreshLink(id: string, expectedRevision: number, scan: PreviewScan) {
    return this.mutate<{ node: LinkNode; outcome: PreviewOutcome }>(expectedRevision, (board) =>
      this.prepareLinkPreview(board, findLink(board, id), scan),
    );
  }

  async refreshAddedLink(link: LinkNode, scan: PreviewScan) {
    if (scan.outcome !== 'available') return;
    await this.mutate<object>(undefined, (board) => {
      const current = board.nodes.find((node) => node.id === link.id);
      if (current?.kind !== 'link' || current.url !== link.url)
        return { candidate: board, fields: {} };
      return this.prepareLinkPreview(board, current, scan);
    });
  }

  private async prepareLinkPreview(
    board: BoardState,
    current: LinkNode,
    scan: PreviewScan,
  ): Promise<Mutation<{ node: LinkNode; outcome: PreviewOutcome }>> {
    if (scan.outcome !== 'available')
      return { candidate: board, fields: { node: current, outcome: scan.outcome } };
    const previousTitles = linkTitles(current);
    const page = scan.title ?? previousTitles.page;
    const original = scan.title ? scan.originalTitle : previousTitles.original;
    const description = scan.description ?? current.description;
    let favicon = current.favicon;
    let assets: StoredAsset[] | undefined;
    if (
      scan.icon &&
      (!favicon ||
        favicon.ext !== scan.icon.ext ||
        !(await this.readAssetBytes(favicon)).equals(scan.icon.bytes))
    ) {
      favicon = { id: randomUUID(), ext: scan.icon.ext };
      assets = [{ ref: favicon, bytes: scan.icon.bytes }];
    }
    if (
      favicon === current.favicon &&
      page === previousTitles.page &&
      original === previousTitles.original &&
      description === current.description
    ) {
      return { candidate: board, fields: { node: current, outcome: 'unchanged' } };
    }
    const titles = { ...previousTitles, page, original };
    const node = {
      ...current,
      ...(page && { titles }),
      title: effectiveLinkTitle(titles),
      ...(description && { description }),
      favicon,
    };
    return {
      candidate: {
        ...board,
        nodes: board.nodes.map((existing) => (existing.id === current.id ? node : existing)),
      },
      fields: { node, outcome: 'updated' },
      assets,
    };
  }

  close() {
    this.closing ??= Promise.allSettled([this.writes, this.managedRefresh]).then(this.release);
    return this.closing;
  }

  private async readMarkdownVersion(contentId: string): Promise<MarkdownContent> {
    const previous = this.markdownBeingSaved.get(contentId);
    if (previous) return previous;
    try {
      const managed = this.read().nodes.find(
        (node) => node.kind === 'markdown' && node.contentId === contentId && isManagedFile(node),
      );
      const path =
        managed && isManagedFile(managed)
          ? await managedFilePath(this.root, managed.id, managed.name)
          : await legacyNotePath(this.root, contentId);
      const markdown = decodeMarkdown(await readMarkdownBytes(path));
      return this.markdownBeingSaved.get(contentId) ?? { contentId, markdown };
    } catch (error) {
      const pending = this.markdownBeingSaved.get(contentId);
      if (pending) return pending;
      throw new BoardError('STORAGE_UNAVAILABLE', 'Could not read Markdown content', undefined, {
        cause: error,
      });
    }
  }

  private async assetPath(ref: AssetRef | AttachmentRef) {
    const directory = await checkedDirectory(this.root, 'assets');
    return checkedFile(this.root, directory, `${ref.id}.${ref.ext}`);
  }

  private async readAssetBytes(ref: AssetRef | AttachmentRef): Promise<Buffer> {
    try {
      const path = await this.assetPath(ref);
      const handle = await open(path, 'r');
      try {
        const maxBytes = ref.ext === 'bin' ? MAX_ATTACHMENT_BYTES : MAX_IMAGE_BYTES;
        if ((await handle.stat()).size > maxBytes) throw new Error('Asset file exceeds byte limit');
        const bytes = await handle.readFile();
        if (bytes.length > maxBytes) throw new Error('Asset file exceeds byte limit');
        return bytes;
      } finally {
        await handle.close();
      }
    } catch (error) {
      throw new BoardError('STORAGE_UNAVAILABLE', 'Could not read asset', undefined, {
        cause: error,
      });
    }
  }

  private mutate<T extends object>(
    expectedRevision: number | undefined,
    prepare: (board: BoardState) => Mutation<T> | Promise<Mutation<T>>,
    capture?: (before: BoardState, after: BoardState) => HistoryPatch,
    source: HistorySource = 'ui',
  ): Promise<T & MutationResult> {
    return this.enqueueWrite(async () => {
      const board = this.read();
      if (expectedRevision !== undefined) assertRevision(board, expectedRevision);
      const { candidate, fields, assets } = await prepare(board);
      if (candidate === board) return { ...fields, revision: board.revision, changed: false };
      const change =
        capture && this.history.available
          ? appendHistory(capture(board, candidate), source, board.revision + 1)
          : undefined;
      const mutation = await this.commit(board, candidate, assets, change);
      return { ...fields, ...mutation };
    });
  }

  private enqueueWrite<T>(write: () => Promise<T>): Promise<T> {
    if (this.closing)
      return Promise.reject(new BoardError('STORAGE_UNAVAILABLE', 'Board is closing'));
    const result = this.writes.then(async () => {
      if (this.frozen) throw new BoardError('STORAGE_UNAVAILABLE', 'Writes require a restart');
      assertAgentActive();
      return write();
    });
    this.writes = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async commit(
    board: BoardState,
    candidate: BoardState,
    assets?: StoredAsset[],
    historyChange?: HistoryChange,
    recoveryChange?: RecoveryChange,
    beforePrimary?: () => Promise<void>,
  ): Promise<MutationResult> {
    assertAgentActive();
    if (changesLockedLayout(board, candidate)) rejectLockedRegion();
    if (board.revision === Number.MAX_SAFE_INTEGER) {
      throw new BoardError('BOARD_LIMIT_EXCEEDED', 'Board revision limit has been reached');
    }
    if (
      candidate.nodes.length > board.nodes.length &&
      recoveryChange?.kind !== 'restore' &&
      recoveryChange?.kind !== 'batch-restore'
    ) {
      const currentIds = new Set(board.nodes.map(({ id }) => id));
      for (const { id } of candidate.nodes) {
        if (!currentIds.has(id) && (await this.recovery.reserved(id)))
          throw new BoardError('ID_EXISTS', 'Node ID is reserved by a deleted card');
      }
    }
    let schemaVersion = candidate.schemaVersion;
    const copying = candidate.copyReceipts !== board.copyReceipts;
    const finishingMove = candidate.moveReceipts !== board.moveReceipts;
    const undoing = candidate.undoReceipts !== board.undoReceipts;
    const activity = regionActivity(board, candidate, new Date().toISOString());
    if (
      schemaVersion === 12 ||
      candidate.labeling ||
      candidate.nodes.some(
        (node) => node.kind === 'link' && (node.originalUrl || node.personalDescription),
      )
    )
      schemaVersion = 12;
    else if (schemaVersion === 11 || activity) schemaVersion = 11;
    else if (schemaVersion === 10 || candidate.zones.some(({ color }) => color !== undefined))
      schemaVersion = 10;
    else if (candidate.nodes.some(isManagedFile)) schemaVersion = 9;
    else if (copying || undoing || (finishingMove && candidate.moveReceipts?.at(-1)?.undoDigest))
      schemaVersion = Math.max(schemaVersion, 8) as typeof schemaVersion;
    else if (candidate.moveReceipts && schemaVersion < 7) schemaVersion = 7;
    else if (candidate.copyReceipts && schemaVersion < 6) schemaVersion = 6;
    else if (
      schemaVersion < 5 &&
      candidate.nodes.some((node) => node.kind === 'file' && node.previousVersions)
    )
      schemaVersion = 5;
    else if (schemaVersion < 4 && candidate.nodes.some(hasSeparateFileFields)) schemaVersion = 4;
    else if (
      schemaVersion === 1 &&
      candidate.nodes.some((node) => node.kind === 'link' && node.titles)
    )
      schemaVersion = 2;
    const next = { ...candidate, schemaVersion, revision: board.revision + 1 } satisfies BoardState;
    if (activity) next.regionActivity = activity;
    else delete next.regionActivity;
    if (copying || finishingMove || undoing || recoveryChange?.kind === 'restore')
      BoardState.parse(next);
    const nextText = serialize(next);
    let writingPrimary = false;
    try {
      const backup = await checkedFile(this.root, this.root, BACKUP_FILE, true);
      const primary = await checkedFile(this.root, this.root, BOARD_FILE);
      if (assets?.length) {
        const directory = await checkedDirectory(this.root, 'assets');
        for (const { ref, bytes } of assets) {
          await writeImmutableFile(join(directory, `${ref.id}.${ref.ext}`), bytes, this.disk);
        }
      }
      if (copying || undoing || recoveryChange?.kind === 'restore')
        await validateReferences(this.root, next);
      await this.history.stage(next, historyChange);
      if (recoveryChange) await this.recovery.stage(board, next, recoveryChange);
      await atomicWrite(backup, serialize(board), this.disk);
      if (beforePrimary) {
        await beforePrimary();
        assertAgentActive();
      }
      writingPrimary = true;
      await atomicWrite(primary, nextText, this.disk);
    } catch (error) {
      if (writingPrimary && error instanceof ReplacedFileSyncError) {
        this.frozen = true;
        this.current = undefined;
        this.current = await loadBoard(this.root).catch(() => undefined);
        throw new BoardError(
          'COMMIT_UNCERTAIN',
          'Commit durability could not be verified',
          undefined,
          { cause: error },
        );
      }
      if (recoveryChange) {
        try {
          await this.recovery.settle(board, this.history);
        } catch (cause) {
          this.frozen = true;
          throw new BoardError(
            'COMMIT_UNCERTAIN',
            'Restart to reconcile the recovery files',
            undefined,
            {
              cause,
            },
          );
        }
      }
      if (
        error instanceof ManagedMarkdownConflictError ||
        (beforePrimary && error instanceof BoardError)
      )
        throw error;
      throw new BoardError('STORAGE_UNAVAILABLE', 'Could not save board', undefined, {
        cause: error,
      });
    }
    this.changes.record(board, next);
    this.history.publish(historyChange);
    this.current = next;
    if (recoveryChange) {
      try {
        await this.recovery.settle(next, this.history);
      } catch (cause) {
        this.frozen = true;
        throw new BoardError(
          'COMMIT_UNCERTAIN',
          'Restart to finish the recovery operation',
          undefined,
          {
            cause,
          },
        );
      }
    }
    return { revision: next.revision, changed: true };
  }
}

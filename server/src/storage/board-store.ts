import { randomUUID } from 'node:crypto';
import { mkdir, open, readdir, realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  applyArrangement,
  BoardState,
  FILE_NODE_SIZE,
  IMAGE_NODE_SIZE,
  LINK_NODE_SIZE,
  MARKDOWN_NODE_SIZE,
  MAX_BOARD_BYTES,
  MAX_ATTACHMENT_BYTES,
  MAX_AXIS,
  MAX_MARKDOWN_BYTES,
  MAX_IMAGE_BYTES,
  MAX_NODES,
  intersects,
  decodeMarkdown,
  imageFileName,
  importFileKind,
  markdownFileName,
  parseCardUrl,
  referencedAsset,
  type AttachmentRef,
  type AssetRef,
  type BatchArrangeRequest,
  type CanvasNode,
  type CreateLinkRequest,
  type CreateMarkdownRequest,
  type ImageMeta,
  type ImageNode,
  type LinkNode,
  type MarkdownContent,
  type MarkdownNode,
  type MutationResult,
  type PreviewOutcome,
  type Point,
  type UpdateMarkdownRequest,
} from '@atlasdesk/shared';
import type { PreviewScan } from '../media/link-preview.js';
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
import { exportFile } from './export-file.js';
import type { ReadImportFile } from './import-directory.js';
import { checkedDirectory, checkedFile } from './paths.js';
import { SnapshotReader } from './snapshot-reader.js';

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

type StoredAsset = { ref: AssetRef | AttachmentRef; bytes: Buffer };

interface Mutation<T extends object> {
  candidate: BoardState;
  fields: T;
  notes?: MarkdownContent[];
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

function linkNode(
  { id, x, y, url }: Pick<CreateLinkRequest, 'id' | 'x' | 'y' | 'url'>,
  title: string | null,
): LinkNode {
  return { id, x, y, kind: 'link', zoneId: null, ...LINK_NODE_SIZE, url, title, favicon: null };
}

type NamedPosition = { id: string; x: number; y: number; name?: string };

function createNoteAt({ name, ...position }: NamedPosition, markdown: string) {
  const note = { contentId: randomUUID(), markdown };
  const node: MarkdownNode = {
    ...position,
    ...MARKDOWN_NODE_SIZE,
    kind: 'markdown',
    zoneId: null,
    contentId: note.contentId,
    ...(name && { name }),
  };
  return { node, note };
}

function createImageAt({ name, ...position }: NamedPosition, image: Raster) {
  const ref = { id: randomUUID(), ext: image.ext };
  const node: ImageNode = {
    ...position,
    ...IMAGE_NODE_SIZE,
    kind: 'image',
    zoneId: null,
    asset: ref,
    ...(name && { name }),
  };
  return { node, asset: { ref, bytes: image.bytes } };
}

function* importPositions(nodes: readonly CanvasNode[]): Generator<Point> {
  const sizes = [FILE_NODE_SIZE, LINK_NODE_SIZE, MARKDOWN_NODE_SIZE, IMAGE_NODE_SIZE];
  const width = Math.max(...sizes.map((size) => size.width));
  const height = Math.max(...sizes.map((size) => size.height));
  for (let y = 32; y <= MAX_AXIS; y += height + 24) {
    for (let column = 0; column < 4; column++) {
      const x = 32 + column * (width + 24);
      if (!nodes.some((node) => intersects(node, { x, y, width, height }))) yield { x, y };
    }
  }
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
  const notes = await checkedDirectory(root, 'notes');
  const assets = await checkedDirectory(root, 'assets');
  const noteIds = new Set<string>();
  const assetNames = new Set<string>();
  for (const node of board.nodes) {
    if (node.kind === 'markdown') noteIds.add(node.contentId);
    const asset = referencedAsset(node);
    if (asset) assetNames.add(`${asset.id}.${asset.ext}`);
  }
  for (const id of noteIds) await checkedFile(root, notes, `${id}.md`);
  for (const name of assetNames) await checkedFile(root, assets, name);
}

async function loadBoard(root: string) {
  const file = await checkedFile(root, root, BOARD_FILE);
  const handle = await open(file, 'r');
  let raw: unknown;
  try {
    if ((await handle.stat()).size > MAX_BOARD_BYTES)
      throw new Error('board.json exceeds the file size limit.');
    const data = await handle.readFile();
    if (data.length > MAX_BOARD_BYTES) throw new Error('board.json exceeds the file size limit.');
    try {
      raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
    } catch (error) {
      throw new Error('board.json is not valid UTF-8 JSON.', { cause: error });
    }
  } finally {
    await handle.close();
  }
  if (raw && typeof raw === 'object' && 'schemaVersion' in raw && raw.schemaVersion !== 1) {
    throw new Error('Unsupported board.json schemaVersion.');
  }
  const parsed = BoardState.safeParse(raw);
  if (!parsed.success)
    throw new Error('board.json failed board schema validation.', { cause: parsed.error });
  await validateReferences(root, parsed.data);
  return parsed.data;
}

export class BoardStore {
  private onLinksAdded?: (links: readonly LinkNode[]) => void;
  private writes = Promise.resolve();
  private closing?: Promise<void>;
  private frozen = false;
  private readonly snapshots = new SnapshotReader();

  private constructor(
    private readonly root: string,
    private current: BoardState | undefined,
    private readonly release: () => Promise<void>,
    private readonly disk: DiskOperations,
  ) {}

  static async open(
    directory: string,
    {
      init = false,
      recoverLegacyLock = false,
      disk = diskOperations,
      boardId,
    }: {
      init?: boolean;
      recoverLegacyLock?: boolean;
      disk?: DiskOperations;
      boardId?: string;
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
        await mkdir(join(root, 'notes'), { mode: 0o700 });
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
      return new BoardStore(root, await loadBoard(root), release, disk);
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

  snapshot() {
    return this.snapshots.capture(this.read(), (contentId) => this.readMarkdownVersion(contentId));
  }

  scheduleLinkPreviews(schedule: ((links: readonly LinkNode[]) => void) | undefined) {
    this.onLinksAdded = schedule;
  }

  arrange(batch: BatchArrangeRequest): Promise<MutationResult> {
    return this.mutate(batch.expectedRevision, (board) => {
      const result = applyArrangement(board, batch);
      if ('code' in result) throw new BoardError(result.code, result.message);
      return { candidate: result.candidate, fields: {} };
    });
  }

  importItems(
    { expectedRevision, items }: ImportRequest,
    readFile?: ReadImportFile,
    decodeImage: (bytes: Buffer) => Promise<Raster> = normalizeRaster,
  ) {
    return this.mutate(expectedRevision, async (board) => {
      if (board.nodes.length + items.length > MAX_NODES)
        throw new BoardError('BOARD_LIMIT_EXCEEDED', 'Board node limit has been reached');
      const positions = importPositions(board.nodes);
      const nodes: CanvasNode[] = [];
      const notes: MarkdownContent[] = [];
      const assets: StoredAsset[] = [];
      let remaining = MAX_IMPORT_BYTES;
      for (const [index, item] of items.entries()) {
        const slot = positions.next();
        if (slot.done) throw new BoardError('BOARD_LIMIT_EXCEEDED', 'No free import position');
        const position = slot.value;
        const id = randomUUID();
        if (item.kind === 'link') {
          const url = parseCardUrl(item.url);
          if (!url) throw new BoardError('VALIDATION_ERROR', `Item ${index + 1}: Invalid URL`);
          nodes.push(linkNode({ id, ...position, url }, item.title ?? null));
          continue;
        }
        if (!readFile)
          throw new BoardError(
            'FILE_IMPORT_DISABLED',
            'Start AtlasDesk with --import-root to allow local file imports',
          );
        const kind = importFileKind(item.path);
        const limit =
          kind === 'markdown'
            ? MAX_MARKDOWN_BYTES
            : kind === 'image'
              ? MAX_IMAGE_BYTES
              : MAX_ATTACHMENT_BYTES;
        try {
          const file = await readFile(item.path, Math.min(remaining, limit));
          remaining -= file.bytes.length;
          switch (kind) {
            case 'markdown': {
              let markdown: string;
              try {
                markdown = decodeMarkdown(file.bytes);
              } catch (error) {
                throw new BoardError(
                  'VALIDATION_ERROR',
                  'Markdown must be valid UTF-8',
                  undefined,
                  { cause: error },
                );
              }
              const { node, note } = createNoteAt({ id, ...position, name: file.name }, markdown);
              nodes.push(node);
              notes.push(note);
              break;
            }
            case 'image': {
              const { node, asset } = createImageAt(
                { id, ...position, name: file.name },
                await decodeImage(file.bytes),
              );
              remaining -= Math.max(0, asset.bytes.length - file.bytes.length);
              if (remaining < 0)
                throw new BoardError(
                  'PAYLOAD_TOO_LARGE',
                  'Batch exceeds the normalized byte limit',
                );
              nodes.push(node);
              assets.push(asset);
              break;
            }
            case 'file': {
              const ref = { id: randomUUID(), ext: 'bin' } as const;
              assets.push({ ref, bytes: file.bytes });
              nodes.push({
                id,
                ...position,
                ...FILE_NODE_SIZE,
                kind: 'file',
                zoneId: null,
                name: file.name,
                bytes: file.bytes.length,
                asset: ref,
              });
              break;
            }
          }
        } catch (error) {
          if (!(error instanceof BoardError || error instanceof RasterError)) throw error;
          throw new BoardError(error.code, `Item ${index + 1}: ${error.message}`, undefined, {
            cause: error,
          });
        }
      }
      return {
        candidate: { ...board, nodes: [...board.nodes, ...nodes] },
        fields: { nodes },
        notes,
        assets,
      };
    }).then((result) => {
      this.onLinksAdded?.(result.nodes.filter((node) => node.kind === 'link'));
      return result;
    });
  }

  createMarkdown(request: CreateMarkdownRequest) {
    const { id, x, y, markdown, name, appearance, expectedRevision } = request;
    checkMarkdownLength(markdown);
    return this.mutate(expectedRevision, (board) => {
      assertNewNode(board, id);
      const created = createNoteAt({ id, x, y, name }, markdown);
      const node =
        appearance && appearance !== 'paper' ? { ...created.node, appearance } : created.node;
      return {
        candidate: { ...board, nodes: [...board.nodes, node] },
        fields: { node },
        notes: [created.note],
      };
    });
  }

  readMarkdown(id: string): Promise<MarkdownContent> {
    return this.readMarkdownVersion(findMarkdown(this.read(), id).contentId);
  }

  async readNote(id: string) {
    const node = findMarkdown(this.read(), id);
    return {
      nodeId: node.id,
      name: markdownFileName(node),
      ...(await this.readMarkdownVersion(node.contentId)),
    };
  }

  updateMarkdown(id: string, { expectedRevision, markdown, appearance }: UpdateMarkdownRequest) {
    checkMarkdownLength(markdown);
    return this.mutate(expectedRevision, async (board) => {
      const current = findMarkdown(board, id);
      const previous = await this.readMarkdownVersion(current.contentId);
      const contentChanged = markdown !== previous.markdown;
      const currentAppearance = current.appearance ?? 'paper';
      const nextAppearance = appearance ?? currentAppearance;
      if (!contentChanged && nextAppearance === currentAppearance)
        return { candidate: board, fields: { node: current } };
      const contentId = contentChanged ? randomUUID() : current.contentId;
      const node = { ...current, contentId };
      if (nextAppearance === 'paper') delete node.appearance;
      else node.appearance = nextAppearance;
      return {
        candidate: {
          ...board,
          nodes: board.nodes.map((existing) => (existing.id === id ? node : existing)),
        },
        fields: { node },
        notes: contentChanged ? [{ contentId, markdown }] : [],
      };
    });
  }

  deleteNode(id: string, expectedRevision: number): Promise<MutationResult> {
    return this.mutate(expectedRevision, (board) => {
      const nodes = board.nodes.filter((node) => node.id !== id);
      if (nodes.length === board.nodes.length) throw new BoardError('NOT_FOUND', 'Node not found');
      return { candidate: { ...board, nodes }, fields: {} };
    });
  }

  createImage({ id, x, y, name, expectedRevision }: ImageMeta, image: Raster) {
    return this.mutate(expectedRevision, (board) => {
      assertNewNode(board, id);
      const { node, asset } = createImageAt({ id, x, y, name }, image);
      return {
        candidate: { ...board, nodes: [...board.nodes, node] },
        fields: { node },
        assets: [asset],
      };
    });
  }

  async readAsset(id: string) {
    const ref = this.read()
      .nodes.map(referencedAsset)
      .find((asset) => asset?.id === id);
    if (!ref) throw new BoardError('NOT_FOUND', 'Asset not found');
    return { ext: ref.ext, bytes: await this.readAssetBytes(ref) };
  }

  async readImage(id: string) {
    const node = this.read().nodes.find((candidate) => candidate.id === id);
    if (node?.kind !== 'image') throw new BoardError('NOT_FOUND', 'Image node not found');
    return {
      nodeId: node.id,
      name: node.name ?? imageFileName(node),
      bytes: await this.readAssetBytes(node.asset),
    };
  }

  async attachmentPath(id: string) {
    const node = this.read().nodes.find((candidate) => candidate.id === id);
    if (node?.kind !== 'file') throw new BoardError('NOT_FOUND', 'Attachment not found');
    try {
      return await this.assetPath(node.asset);
    } catch (error) {
      throw new BoardError('STORAGE_UNAVAILABLE', 'Could not locate attachment', undefined, {
        cause: error,
      });
    }
  }

  async exportNode(id: string) {
    const node = this.read().nodes.find((candidate) => candidate.id === id);
    if (node?.kind !== 'image' && node?.kind !== 'markdown')
      throw new BoardError('NOT_FOUND', 'Exportable canvas node not found');
    try {
      if (node.kind === 'image')
        return await exportFile(
          this.root,
          imageFileName(node),
          await this.readAssetBytes(node.asset),
          this.disk,
        );
      const stem = markdownFileName(node).replace(/\.(?:md|markdown)$/i, '');
      const filename = `${stem || 'Markdown 便签'}.md`;
      const { markdown } = await this.readMarkdownVersion(node.contentId);
      return await exportFile(this.root, filename, markdown, this.disk);
    } catch (error) {
      throw new BoardError('STORAGE_UNAVAILABLE', 'Could not export canvas node', undefined, {
        cause: error,
      });
    }
  }

  createLink({ id, x, y, url, expectedRevision }: CreateLinkRequest) {
    return this.mutate(expectedRevision, (board) => {
      assertNewNode(board, id);
      const node = linkNode({ id, x, y, url }, null);
      return { candidate: { ...board, nodes: [...board.nodes, node] }, fields: { node } };
    }).then((result) => {
      this.onLinksAdded?.([result.node]);
      return result;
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
    const title = scan.title ?? current.title;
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
      title === current.title &&
      description === current.description
    ) {
      return { candidate: board, fields: { node: current, outcome: 'unchanged' } };
    }
    const node = { ...current, title, ...(description && { description }), favicon };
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
    this.closing ??= this.writes.then(this.release);
    return this.closing;
  }

  private async readMarkdownVersion(contentId: string): Promise<MarkdownContent> {
    try {
      const directory = await checkedDirectory(this.root, 'notes');
      const path = await checkedFile(this.root, directory, `${contentId}.md`);
      const handle = await open(path, 'r');
      try {
        if ((await handle.stat()).size > MAX_MARKDOWN_BYTES)
          throw new Error('Markdown exceeds the file size limit');
        const bytes = await handle.readFile();
        if (bytes.length > MAX_MARKDOWN_BYTES)
          throw new Error('Markdown exceeds the file size limit');
        const markdown = decodeMarkdown(bytes);
        return { contentId, markdown };
      } finally {
        await handle.close();
      }
    } catch (error) {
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
  ): Promise<T & MutationResult> {
    if (this.closing)
      return Promise.reject(new BoardError('STORAGE_UNAVAILABLE', 'Board is closing'));
    const result = this.writes.then(async () => {
      if (this.frozen) throw new BoardError('STORAGE_UNAVAILABLE', 'Writes require a restart');
      const board = this.read();
      if (expectedRevision !== undefined) assertRevision(board, expectedRevision);
      const { candidate, fields, notes, assets } = await prepare(board);
      if (candidate === board) return { ...fields, revision: board.revision, changed: false };
      const mutation = await this.commit(board, candidate, notes, assets);
      return { ...fields, ...mutation };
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
    notes?: MarkdownContent[],
    assets?: StoredAsset[],
  ): Promise<MutationResult> {
    if (board.revision === Number.MAX_SAFE_INTEGER) {
      throw new BoardError('BOARD_LIMIT_EXCEEDED', 'Board revision limit has been reached');
    }
    const next = { ...candidate, revision: board.revision + 1 };
    const nextText = serialize(next);
    let writingPrimary = false;
    try {
      const backup = await checkedFile(this.root, this.root, BACKUP_FILE, true);
      const primary = await checkedFile(this.root, this.root, BOARD_FILE);
      if (notes?.length) {
        const directory = await checkedDirectory(this.root, 'notes');
        for (const { contentId, markdown } of notes) {
          await writeImmutableFile(join(directory, `${contentId}.md`), markdown, this.disk);
        }
      }
      if (assets?.length) {
        const directory = await checkedDirectory(this.root, 'assets');
        for (const { ref, bytes } of assets) {
          await writeImmutableFile(join(directory, `${ref.id}.${ref.ext}`), bytes, this.disk);
        }
      }
      await atomicWrite(backup, serialize(board), this.disk);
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
      throw new BoardError('STORAGE_UNAVAILABLE', 'Could not save board', undefined, {
        cause: error,
      });
    }
    this.current = next;
    return { revision: next.revision, changed: true };
  }
}

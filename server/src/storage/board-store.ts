import { randomUUID } from 'node:crypto';
import { mkdir, open, readdir, realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  applyArrangement,
  BoardState,
  IMAGE_NODE_SIZE,
  LINK_NODE_SIZE,
  MARKDOWN_NODE_SIZE,
  MAX_BOARD_BYTES,
  MAX_MARKDOWN_BYTES,
  MAX_IMAGE_BYTES,
  MAX_NODES,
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
  type UpdateMarkdownRequest,
} from '@atlasdesk/shared';
import type { PreviewScan } from '../media/link-preview.js';
import type { Raster } from '../media/raster.js';
import {
  atomicWrite,
  diskOperations,
  type DiskOperations,
  ReplacedFileSyncError,
  writeImmutableFile,
} from './atomic-write.js';
import { acquireLock, LOCK_NAME } from './directory-lock.js';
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

interface Mutation<T extends object> {
  candidate: BoardState;
  fields: T;
  note?: MarkdownContent;
  asset?: { ref: AssetRef; bytes: Buffer };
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

function referencedAsset(node: CanvasNode): AssetRef | null {
  return node.kind === 'image' ? node.asset : node.kind === 'link' ? node.favicon : null;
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

  static async open(directory: string, { init = false, disk = diskOperations } = {}) {
    if (init) await mkdir(directory, { recursive: true, mode: 0o700 });
    const root = await realpath(directory);
    if (!(await stat(root)).isDirectory()) throw new Error('The data path must be a directory.');
    const release = await acquireLock(root);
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
          boardId: randomUUID(),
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

  arrange(batch: BatchArrangeRequest): Promise<MutationResult> {
    return this.mutate(batch.expectedRevision, (board) => {
      const result = applyArrangement(board, batch);
      if ('code' in result) throw new BoardError(result.code, result.message);
      return { candidate: result.candidate, fields: {} };
    });
  }

  createMarkdown(request: CreateMarkdownRequest) {
    const { id, x, y, markdown, expectedRevision } = request;
    checkMarkdownLength(markdown);
    return this.mutate(expectedRevision, (board) => {
      assertNewNode(board, id);
      const contentId = randomUUID();
      const node: MarkdownNode = {
        id,
        x,
        y,
        contentId,
        kind: 'markdown',
        zoneId: null,
        ...MARKDOWN_NODE_SIZE,
      };
      return {
        candidate: { ...board, nodes: [...board.nodes, node] },
        fields: { node },
        note: { contentId, markdown },
      };
    });
  }

  readMarkdown(id: string): Promise<MarkdownContent> {
    return this.readMarkdownVersion(findMarkdown(this.read(), id).contentId);
  }

  updateMarkdown(id: string, { expectedRevision, markdown }: UpdateMarkdownRequest) {
    checkMarkdownLength(markdown);
    return this.mutate(expectedRevision, async (board) => {
      const current = findMarkdown(board, id);
      const previous = await this.readMarkdownVersion(current.contentId);
      if (markdown === previous.markdown) return { candidate: board, fields: { node: current } };
      const contentId = randomUUID();
      const node = { ...current, contentId };
      return {
        candidate: {
          ...board,
          nodes: board.nodes.map((existing) => (existing.id === id ? node : existing)),
        },
        fields: { node },
        note: { contentId, markdown },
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

  createImage({ id, x, y, expectedRevision }: ImageMeta, image: Raster) {
    return this.mutate(expectedRevision, (board) => {
      assertNewNode(board, id);
      const ref = { id: randomUUID(), ext: image.ext };
      const node: ImageNode = {
        id,
        x,
        y,
        kind: 'image',
        zoneId: null,
        ...IMAGE_NODE_SIZE,
        asset: ref,
      };
      return {
        candidate: { ...board, nodes: [...board.nodes, node] },
        fields: { node },
        asset: { ref, bytes: image.bytes },
      };
    });
  }

  async readAsset(id: string): Promise<Raster> {
    const ref = this.read()
      .nodes.map(referencedAsset)
      .find((asset) => asset?.id === id);
    if (!ref) throw new BoardError('NOT_FOUND', 'Asset not found');
    return { ext: ref.ext, bytes: await this.readAssetBytes(ref) };
  }

  createLink({ id, x, y, url, expectedRevision }: CreateLinkRequest) {
    return this.mutate(expectedRevision, (board) => {
      assertNewNode(board, id);
      const node: LinkNode = {
        id,
        x,
        y,
        kind: 'link',
        zoneId: null,
        ...LINK_NODE_SIZE,
        url,
        title: null,
        favicon: null,
      };
      return { candidate: { ...board, nodes: [...board.nodes, node] }, fields: { node } };
    });
  }

  linkAtRevision(id: string, expectedRevision: number): LinkNode {
    const board = this.read();
    assertRevision(board, expectedRevision);
    return findLink(board, id);
  }

  refreshLink(id: string, expectedRevision: number, scan: PreviewScan) {
    return this.mutate<{ node: LinkNode; outcome: PreviewOutcome }>(
      expectedRevision,
      async (board) => {
        const current = findLink(board, id);
        if (scan.outcome !== 'available')
          return { candidate: board, fields: { node: current, outcome: scan.outcome } };
        const title = scan.title ?? current.title;
        let favicon = current.favicon;
        let asset: Mutation<object>['asset'];
        if (
          scan.icon &&
          (!favicon ||
            favicon.ext !== scan.icon.ext ||
            !(await this.readAssetBytes(favicon)).equals(scan.icon.bytes))
        ) {
          favicon = { id: randomUUID(), ext: scan.icon.ext };
          asset = { ref: favicon, bytes: scan.icon.bytes };
        }
        if (favicon === current.favicon && title === current.title) {
          return { candidate: board, fields: { node: current, outcome: 'unchanged' } };
        }
        const node = { ...current, title, favicon };
        return {
          candidate: {
            ...board,
            nodes: board.nodes.map((existing) => (existing.id === id ? node : existing)),
          },
          fields: { node, outcome: 'updated' },
          asset,
        };
      },
    );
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
        const markdown = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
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

  private async readAssetBytes(ref: AssetRef): Promise<Buffer> {
    try {
      const directory = await checkedDirectory(this.root, 'assets');
      const path = await checkedFile(this.root, directory, `${ref.id}.${ref.ext}`);
      const handle = await open(path, 'r');
      try {
        if ((await handle.stat()).size > MAX_IMAGE_BYTES)
          throw new Error('Asset file exceeds byte limit');
        const bytes = await handle.readFile();
        if (bytes.length > MAX_IMAGE_BYTES) throw new Error('Asset file exceeds byte limit');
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
    expectedRevision: number,
    prepare: (board: BoardState) => Mutation<T> | Promise<Mutation<T>>,
  ): Promise<T & MutationResult> {
    if (this.closing)
      return Promise.reject(new BoardError('STORAGE_UNAVAILABLE', 'Board is closing'));
    const result = this.writes.then(async () => {
      if (this.frozen) throw new BoardError('STORAGE_UNAVAILABLE', 'Writes require a restart');
      const board = this.read();
      assertRevision(board, expectedRevision);
      const { candidate, fields, note, asset } = await prepare(board);
      if (candidate === board) return { ...fields, revision: board.revision, changed: false };
      const mutation = await this.commit(board, candidate, note, asset);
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
    note?: MarkdownContent,
    asset?: Mutation<object>['asset'],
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
      if (note) {
        const directory = await checkedDirectory(this.root, 'notes');
        await writeImmutableFile(join(directory, `${note.contentId}.md`), note.markdown, this.disk);
      }
      if (asset) {
        const directory = await checkedDirectory(this.root, 'assets');
        await writeImmutableFile(
          join(directory, `${asset.ref.id}.${asset.ref.ext}`),
          asset.bytes,
          this.disk,
        );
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

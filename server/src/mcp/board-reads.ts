import { createHash, createHmac } from 'node:crypto';
import { extname } from 'node:path';
import {
  MAX_MARKDOWN_BYTES,
  MAX_SEARCH_RESULTS,
  hasSeparateFileFields,
  Id,
  imageFileName,
  markdownFileName,
  lockedZoneIds,
  MAX_NODES,
  MAX_SEARCH_QUERY_LENGTH,
  MAX_ZONES,
  zoneLayout,
  type BoardState,
  type CanvasNode,
} from '@atlasdesk/shared';
import { z } from 'zod';
import { searchableNames } from '../storage/board-search.js';
import { BoardError, type BoardStore } from '../storage/board-store.js';
import {
  denyAgent,
  requireContent,
  activeGrant,
  agentContext,
  visibleBoard,
} from './access-context.js';

export const Cursor = z.string().regex(/^\d{1,16}\.\d{1,7}\.[0-9a-f]{24}$/);
const pageFields = {
  compact: z.boolean().optional(),
  limit: z.int().min(1).max(MAX_NODES).optional(),
  cursor: Cursor.optional(),
};
const NodeField = z.enum([
  'id',
  'kind',
  'name',
  'title',
  'url',
  'zoneId',
  'x',
  'y',
  'width',
  'height',
  'description',
  'favicon',
  'bytes',
  'ext',
  'contentId',
  'appearance',
  'asset',
  'displayName',
  'originalAsset',
]);
const Fields = z
  .array(NodeField)
  .min(1)
  .max(NodeField.options.length)
  .refine((fields) => new Set(fields).size === fields.length, 'Duplicate card field')
  .optional();
export const ListInput = z.strictObject({
  ...pageFields,
  countOnly: z.boolean().optional(),
  zoneId: Id.nullable().optional(),
  kind: z.enum(['link', 'file', 'markdown', 'image']).optional(),
  fields: Fields,
});
export const SearchInput = ListInput.extend({
  fullText: z.boolean().optional(),
  tag: z.string().trim().min(1).max(48).optional(),
  // Validate locally without repeating a large calendar regex in every tools/list.
  since: z
    .string()
    .refine((date) => z.iso.date().safeParse(date).success, 'Expected YYYY-MM-DD')
    .optional(),
  query: z.string().trim().min(1).max(MAX_SEARCH_QUERY_LENGTH),
});
export async function agentSearch(
  store: BoardStore,
  args: z.infer<typeof SearchInput>,
  signal: AbortSignal,
) {
  const { query, fullText, tag, since, zoneId, kind, cursor, countOnly, fields } = args;
  const board = visibleBoard(store.read());
  if (!fullText && !tag && !since) return agentList(board, args, query);
  if (fields)
    throw new BoardError('VALIDATION_ERROR', 'Full text search returns snippets, omit fields');
  const limit = Math.min(args.limit ?? 10, MAX_SEARCH_RESULTS);
  const { start, token } = pageStart(board, cursor, [
    'fullText',
    query,
    tag,
    since,
    zoneId === undefined ? 'all' : zoneId,
    kind,
    limit,
    countOnly,
  ]);
  const { hits, total, incomplete, revision, truncated } = await store.search(query, signal, {
    tag,
    since,
    zoneId: zoneId === null ? 'loose' : zoneId,
    kind,
    offset: start,
    limit,
  });
  if (cursor && start >= total) throw new BoardError('VALIDATION_ERROR', 'Invalid page offset');
  if (countOnly) return { revision, total, incomplete };
  return {
    revision,
    total,
    incomplete,
    items: hits,
    nextCursor: truncated ? token(start + hits.length) : null,
  };
}
export const SnapshotInput = z.strictObject({
  ...pageFields,
  zoneIds: z.array(Id).max(MAX_ZONES).optional(),
  includeSummaries: z.boolean().optional(),
  includeCoordinates: z.boolean().optional(),
  includeDescriptions: z.boolean().optional(),
  includeFavicons: z.boolean().optional(),
  fields: Fields,
});
export const GetInput = z.strictObject({
  nodeId: Id.optional(),
  nodeIds: z.array(Id).min(1).max(100).optional(),
  shareId: Id.optional(),
  cursor: z.string().max(80).optional(),
  body: z.boolean().optional(),
  compact: z.boolean().optional(),
});
export const RevisionInput = z.strictObject({
  overview: z.boolean().optional(),
  zones: z.boolean().optional(),
});

export function agentRevision(
  board: BoardState,
  { overview, zones }: z.infer<typeof RevisionInput>,
) {
  const { revision } = board;
  if (!overview && !zones) return { revision };
  const kinds = { link: 0, markdown: 0, file: 0, image: 0 };
  const counts = new Map<string | null, number>();
  const locked = zones ? lockedZoneIds(board) : undefined;
  for (const { kind, zoneId } of board.nodes) {
    kinds[kind]++;
    counts.set(zoneId, (counts.get(zoneId) ?? 0) + 1);
  }
  return {
    revision,
    nodeCount: board.nodes.length,
    zoneCount: board.zones.length,
    kinds,
    unassigned: counts.get(null) ?? 0,
    ...(zones && {
      ...(board.zoneGroups?.length && { zoneGroups: board.zoneGroups.map(groupLayout) }),
      zones: board.zones.map(({ id, title }) => ({
        id,
        title,
        count: counts.get(id) ?? 0,
        ...(locked?.has(id) && { locked: true }),
      })),
    }),
  };
}

function groupLayout({ id, title, zoneIds }: NonNullable<BoardState['zoneGroups']>[number]) {
  return { id, title, zoneIds };
}

export const MarkdownInput = z.strictObject({
  nodeId: Id,
  limit: z.int().min(1).max(MAX_MARKDOWN_BYTES).optional(),
  cursor: z
    .string()
    .regex(/^[0-9a-f-]{36}\.\d{1,6}$/)
    .optional(),
});
export const ScopedMarkdownInput = MarkdownInput.extend({
  cursor: z
    .string()
    .regex(/^[0-9a-f-]{36}\.\d{1,6}\.[0-9a-f]{32}$/)
    .optional(),
});

export async function agentMarkdown(
  store: BoardStore,
  { nodeId, limit, cursor }: z.infer<typeof MarkdownInput>,
) {
  const note = await store.readNote(nodeId);
  if (limit === undefined && cursor === undefined) return note;
  const scope = agentContext.getStore()?.cursorScope;
  const [version, offset, tag] = cursor?.split('.') ?? [note.contentId, '0'];
  const signature = (position: number) =>
    scope &&
    createHash('sha256')
      .update(JSON.stringify([scope, nodeId, note.contentId, position]))
      .digest('hex')
      .slice(0, 32);
  if (version !== note.contentId || (cursor !== undefined && tag !== signature(Number(offset))))
    throw new BoardError('VALIDATION_ERROR', 'Note changed or cursor mismatch. Restart reading.');
  const chars = Array.from(note.markdown);
  const start = Number(offset);
  if (cursor && (start < 1 || start >= chars.length))
    throw new BoardError('VALIDATION_ERROR', 'Invalid note offset');
  const end = start + (limit ?? 1000);
  return {
    ...note,
    markdown: chars.slice(start, end).join(''),
    nextCursor:
      end < chars.length
        ? [note.contentId, end, ...(scope ? [signature(end)] : [])].join('.')
        : null,
  };
}

type PageInput = z.infer<typeof ListInput>;
type SnapshotOptions = z.infer<typeof SnapshotInput>;
type NodeField = z.infer<typeof NodeField>;
const layoutKinds = ['link', 'markdown', 'file', 'image'] as const;

export function usesLayoutRows(args: SnapshotOptions) {
  return (
    args.fields === undefined &&
    (args.includeCoordinates ?? !args.compact) === false &&
    (args.includeSummaries ?? !args.compact) === false &&
    (args.includeDescriptions ?? !args.compact) === false &&
    (args.includeFavicons ?? !args.compact) === false
  );
}

function page<T>(
  board: BoardState,
  items: T[],
  limit: number,
  cursor: string | undefined,
  scope: unknown[],
) {
  const { start, end, nextCursor } = pageWindow(board, items.length, limit, cursor, scope);
  return { items: items.slice(start, end), nextCursor };
}

export function pageStart(board: BoardState, cursor: string | undefined, scope: unknown[]) {
  const connection = agentContext.getStore()?.cursorScope;
  const key = createHash('sha256')
    .update(JSON.stringify([board.boardId, ...(connection ? [connection] : []), ...scope]))
    .digest('hex')
    .slice(0, 24);
  let start = 0;
  if (cursor !== undefined) {
    const [revision, offset, signature] = cursor.split('.');
    if (key !== signature)
      throw new BoardError('VALIDATION_ERROR', 'Cursor does not match this request');
    if (Number(revision) !== board.revision)
      throw new BoardError(
        'REVISION_CONFLICT',
        'Board changed. Start pagination again',
        board.revision,
      );
    start = Number(offset);
    if (start < 1) throw new BoardError('VALIDATION_ERROR', 'Invalid page offset');
  }
  return { start, token: (offset: number) => `${board.revision}.${offset}.${key}` };
}

export function pageWindow(
  board: BoardState,
  total: number,
  limit: number,
  cursor: string | undefined,
  scope: unknown[],
) {
  if (cursor === undefined && total <= limit) return { start: 0, end: total, nextCursor: null };
  const { start, token } = pageStart(board, cursor, scope);
  if (cursor && start >= total) throw new BoardError('VALIDATION_ERROR', 'Invalid page offset');
  const end = start + limit;
  return {
    start,
    end,
    nextCursor: end < total ? token(end) : null,
  };
}

function byId(a: { id: string }, b: { id: string }) {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function sortedNodes(board: BoardState) {
  return [...board.nodes].sort(byId);
}

function fileName(node: Exclude<CanvasNode, { kind: 'link' }>) {
  if (node.kind === 'markdown') return markdownFileName(node);
  return node.kind === 'file' ? node.name : (node.name ?? imageFileName(node));
}

export function agentNode(node: CanvasNode) {
  if (node.kind !== 'link') {
    const current = { ...node };
    delete current.managed;
    if (current.kind === 'file') delete current.previousVersions;
    return current;
  }
  const legacy = { ...node };
  delete legacy.titles;
  delete legacy.originalUrl;
  delete legacy.personalDescription;
  return legacy;
}

function withoutCoordinates<T extends { x: number; y: number; width: number; height: number }>(
  item: T,
) {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- Strip the four geometry fields from the response.
  const { x, y, width, height, ...metadata } = item;
  return metadata;
}

function fileExtension(name: string) {
  return extname(name).slice(1).toLowerCase() || null;
}

function projectNode(
  node: CanvasNode,
  data: object,
  fields: ReadonlySet<NodeField>,
  name?: string,
) {
  const selected: Partial<Record<NodeField, unknown>> = {};
  for (const field of fields) {
    if (field === 'name') selected.name = name ?? searchableNames(node)[0];
    else if (field === 'ext' && node.kind !== 'link') selected.ext = fileExtension(fileName(node));
    else if (Object.hasOwn(data, field)) selected[field] = (data as Record<string, unknown>)[field];
  }
  return selected;
}

export async function agentSnapshot(store: BoardStore, args: SnapshotOptions) {
  const legacy = Object.keys(args).length === 0;
  const {
    zoneIds,
    cursor,
    limit = MAX_NODES,
    includeSummaries: requestedSummaries = legacy,
    includeCoordinates = !args.compact ||
      !!args.fields?.some((field) => ['x', 'y', 'width', 'height'].includes(field)),
    includeDescriptions = !args.compact || !!args.fields?.includes('description'),
    includeFavicons = !args.compact || !!args.fields?.includes('favicon'),
    fields,
  } = args;
  const includeSummaries = (activeGrant()?.content ?? true) && requestedSummaries;
  const layoutRows = usesLayoutRows(args);
  const selectedFields = fields && new Set(fields);
  const projection =
    fields || !includeDescriptions || !includeFavicons
      ? [includeDescriptions, includeFavicons, layoutRows, fields && [...fields].sort()]
      : [];
  const scope = zoneIds === undefined ? undefined : [...new Set(zoneIds)].sort();
  const zoneSet = scope === undefined ? undefined : new Set(scope);
  let nextCursor: string | null = null;
  const select = (raw: BoardState) => {
    const board = visibleBoard(raw);
    if (legacy) return board;
    const nodes = sortedNodes(board).filter(
      ({ zoneId }) => !zoneSet || (zoneId !== null && zoneSet.has(zoneId)),
    );
    const paginated = page(board, nodes, limit, cursor, [
      'snapshot',
      scope,
      includeSummaries,
      includeCoordinates,
      ...projection,
    ]);
    nextCursor = paginated.nextCursor;
    return {
      ...board,
      nodes: paginated.items,
      zones: board.zones.filter(({ id }) => !zoneSet || zoneSet.has(id)).sort(byId),
      zoneGroups: board.zoneGroups
        ?.filter(({ zoneIds }) => !zoneSet || zoneIds.every((id) => zoneSet.has(id)))
        .sort(byId),
    };
  };
  const { board, markdownSummaries } = includeSummaries
    ? await store.snapshot(select)
    : { board: select(store.read()), markdownSummaries: [] };
  const { zoneGroups, boardId, revision } = board;
  const schemaVersion =
    !legacy && board.zones.some(({ color }) => color !== undefined)
      ? 10
      : board.nodes.some(hasSeparateFileFields)
        ? 4
        : zoneGroups?.length
          ? 3
          : 1;
  const zones = board.zones.map((current) => {
    const zone = zoneLayout(current);
    if (legacy) delete zone.color;
    return zone;
  });
  const zoneIndices = new Map(zones.map(({ id }, index) => [id, index]));
  const nodes = layoutRows
    ? board.nodes.map(({ id, kind, zoneId }) => [
        id,
        layoutKinds.indexOf(kind),
        zoneId === null ? null : (zoneIndices.get(zoneId) ?? null),
      ])
    : board.nodes.map((node) => {
        const current = agentNode(node);
        const data: Record<string, unknown> = {
          ...(includeCoordinates ? current : withoutCoordinates(current)),
        };
        if (!includeDescriptions) delete data.description;
        if (!includeFavicons) delete data.favicon;
        return selectedFields ? projectNode(node, data, selectedFields) : data;
      });
  return {
    board: {
      schemaVersion,
      boardId,
      revision,
      nodes,
      ...(layoutRows && { nodeFields: ['id', 'kindIndex', 'zoneIndex'], nodeKinds: layoutKinds }),
      zones: includeCoordinates ? zones : zones.map(withoutCoordinates),
      ...(zoneGroups?.length && { zoneGroups: zoneGroups.map(groupLayout) }),
    },
    markdownSummaries,
    ...(!legacy && { nextCursor }),
  };
}

async function singleGet(
  store: BoardStore,
  { nodeId, body = false }: { nodeId: string; body?: boolean },
) {
  const details = await store.readNodeDetails(nodeId, body);
  const { node } = details;
  if (node.kind === 'link') {
    const result = { ...node };
    if (activeGrant()?.content === false) delete result.personalDescription;
    return result;
  }
  const name = fileName(node);
  return {
    ...agentNode(node),
    name,
    ext: fileExtension(name),
    ...(details.bytes !== undefined && { bytes: details.bytes }),
    ...(details.body !== undefined && { markdown: details.body }),
  };
}

type Entry = { node: CanvasNode; name: string; terms: string[] };
type Index = { entries: Entry[]; byCharacter: Map<string, Entry[]> };
const indexes = new WeakMap<BoardState, Index>();

function index(board: BoardState) {
  const existing = indexes.get(board);
  if (existing) return existing;
  const byCharacter = new Map<string, Entry[]>();
  const entries = sortedNodes(board).map((node) => {
    const [name, ...alternates] = searchableNames(node);
    const entry = { node, name, terms: [name, ...alternates].map((term) => term.toLowerCase()) };
    for (const character of new Set(entry.terms.join(''))) {
      const matches = byCharacter.get(character);
      if (matches) matches.push(entry);
      else byCharacter.set(character, [entry]);
    }
    return entry;
  });
  const current = { entries, byCharacter };
  indexes.set(board, current);
  return current;
}

export function agentList(board: BoardState, args: PageInput, query?: string) {
  const {
    kind,
    zoneId,
    cursor,
    limit = args.compact ? 10 : query === undefined ? 50 : 20,
    fields = args.compact ? ['id', 'name'] : undefined,
  } = args;
  const selectedFields = fields && new Set(fields);
  const term = query?.toLowerCase();
  const { entries, byCharacter } = index(board);
  let candidates = entries;
  if (term) {
    for (const character of new Set(term)) {
      const matches = byCharacter.get(character) ?? [];
      if (matches.length < candidates.length) candidates = matches;
    }
  }
  const matches = candidates.filter(
    ({ node, terms }) =>
      (kind === undefined || node.kind === kind) &&
      (zoneId === undefined || node.zoneId === zoneId) &&
      (term === undefined || terms.some((value) => value.includes(term))),
  );
  if (args.countOnly) {
    if (cursor) throw new BoardError('VALIDATION_ERROR', 'Counts do not accept a cursor');
    return { revision: board.revision, total: matches.length };
  }
  const scope = [
    term === undefined ? 'list' : 'search',
    term,
    kind,
    zoneId === null ? 'unassigned' : zoneId,
    ...(fields ? [[...fields].sort()] : []),
  ];
  const { items, nextCursor } = page(board, matches, limit, cursor, scope);
  return {
    ...(args.compact && { revision: board.revision, total: matches.length }),
    items: items.map(({ node, name }) =>
      selectedFields
        ? projectNode(node, agentNode(node), selectedFields, name)
        : {
            id: node.id,
            kind: node.kind,
            name,
            zoneId: node.zoneId,
            ...(node.kind === 'link' && { url: node.url }),
          },
    ),
    nextCursor,
  };
}

const batchPageBytes = 64 * 1024;
const batchItemBytes = 32 * 1024;
const noteChunk = 3000;

export function batchSelection(
  board: BoardState,
  nodeIds: string[] | undefined,
  shareId: string | undefined,
) {
  const visible = visibleBoard(board);
  const resolveShare = () =>
    shareId ? (agentContext.getStore()?.batchShare?.(board, shareId) ?? denyAgent()) : undefined;
  const share = resolveShare();
  const ids = [...new Set(share?.nodeIds ?? nodeIds)];
  const nodes = new Map(visible.nodes.map((n) => [n.id, n]));
  if (ids.some((id) => !nodes.has(id))) denyAgent();
  return { share, ids, nodes, resolveShare };
}

export async function agentGet(store: BoardStore, args: z.infer<typeof GetInput>, key: Buffer) {
  const { nodeId, nodeIds, shareId, cursor, body = false, compact = true } = args;
  if ([nodeId, nodeIds, shareId].filter(Boolean).length !== 1 || (nodeId && cursor !== undefined))
    throw new BoardError(
      'VALIDATION_ERROR',
      'Choose nodeId, nodeIds or shareId. Cursor requires batch.',
    );
  if (nodeId) return singleGet(store, { nodeId, body });
  if (body) requireContent();
  const board = store.read();
  const { share, ids, nodes, resolveShare } = batchSelection(board, nodeIds, shareId);

  const scope = JSON.stringify([
    board.boardId,
    board.revision,
    shareId,
    share?.generation,
    ids,
    body,
    compact,
  ]);
  const token = (index: number, offset: number) => {
    const position = index + '.' + offset;
    return (
      position +
      '.' +
      createHmac('sha256', key).update(scope).update(position).digest('hex').slice(0, 32)
    );
  };
  let index = 0,
    offset = 0;
  if (cursor !== undefined) {
    const parts = cursor.split('.');
    index = Number(parts[0]);
    offset = Number(parts[1]);
    if (cursor !== token(index, offset))
      throw new BoardError('VALIDATION_ERROR', 'Batch changed or invalid cursor. Restart reading.');
  }
  const items: Record<string, unknown>[] = [];
  // Reserve space for the envelope and cursor, counting escaped MCP text.
  let remaining = batchPageBytes - 512;
  while (index < ids.length && items.length < 20) {
    const id = ids[index]!;
    const node = nodes.get(id)!;
    const details: Record<string, unknown> = await singleGet(store, {
      nodeId: id,
      body: body && node.kind === 'markdown',
    });
    const item: Record<string, unknown> = compact
      ? {
          id,
          kind: node.kind,
          zoneId: node.zoneId,
          ...(node.kind === 'link'
            ? { title: node.title, url: node.url }
            : { name: details.name, ext: details.ext, bytes: details.bytes }),
        }
      : details;
    let more = false;
    if (typeof details.markdown === 'string') {
      const chars = Array.from(details.markdown);
      item.markdown = chars.slice(offset, offset + noteChunk).join('');
      more = offset + noteChunk < chars.length;
      if (offset || more) Object.assign(item, { offset, more });
    }
    const bytes = Buffer.byteLength(JSON.stringify(JSON.stringify(item))) + 1;
    if (bytes > batchItemBytes)
      throw new BoardError('VALIDATION_ERROR', 'Batch item too large. Use single get.');
    if (bytes > remaining) break;
    remaining -= bytes;
    items.push(item);
    if (more) {
      offset += noteChunk;
      break;
    }
    index++;
    offset = 0;
  }
  if (store.read().revision !== board.revision)
    throw new BoardError('REVISION_CONFLICT', 'Board changed. Restart reading.');
  if (resolveShare()?.generation !== share?.generation) denyAgent();
  return {
    revision: board.revision,
    total: ids.length,
    ...(share && share.initial !== ids.length && { initial: share.initial }),
    items,
    nextCursor: index < ids.length ? token(index, offset) : null,
  };
}

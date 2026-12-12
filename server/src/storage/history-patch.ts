import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import {
  BoardTag,
  SavedFilter,
  Labeling,
  applyArrangement,
  BoardState,
  effectiveLinkTitle,
  Id,
  FileName,
  FileNode,
  LinkTitle,
  PersonalDescription,
  linkTitles,
  MarkdownContent,
  MAX_MARKDOWN_BYTES,
  MAX_NODES,
  MAX_ZONES,
  NodeMove,
  NoteAppearance,
  Zone,
  ZoneGroup,
  type CanvasNode,
  type HistoryAction,
  type LinkNode,
  type Rect,
} from '@atlasdesk/shared';
import { z } from 'zod';

const Placement = NodeMove.pick({ x: true, y: true }).extend({
  zoneId: Id.nullable(),
  width: Zone.shape.width,
  height: Zone.shape.height,
});
const Title = z.strictObject({
  personalDescription: PersonalDescription.optional(),
  custom: LinkTitle.optional(),
  legacy: LinkTitle.optional(),
});
const Note = z.strictObject({
  markdown: MarkdownContent.shape.markdown.refine(
    (text) => Buffer.byteLength(text) <= MAX_MARKDOWN_BYTES,
  ),
  appearance: NoteAppearance,
});
const FileLabel = z.strictObject({ name: FileName, displayName: FileNode.shape.displayName });
const Fingerprint = z.string().regex(/^[a-f0-9]{64}$/);
const Context = z.strictObject({
  neighbors: z.array(Fingerprint).max(MAX_NODES + MAX_ZONES),
  members: Fingerprint,
});
const indexed = <T extends z.ZodType>(value: T) =>
  z.strictObject({ index: z.int().nonnegative(), value });
const pair = <T extends z.ZodType>(value: T) => ({ id: Id, before: value, after: value });

export const HistoryPatch = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('layout'),
    nodes: z.array(z.strictObject(pair(Placement))).max(MAX_NODES),
    zones: z.array(z.strictObject(pair(indexed(Zone).nullable()))).max(MAX_ZONES * 2),
    groups: z.array(z.strictObject(pair(indexed(ZoneGroup).nullable()))).max(MAX_ZONES),
    before: Context,
    after: Context,
  }),
  z.strictObject({
    kind: z.literal('tags'),
    count: z.int().nonnegative(),
    tags: z.array(z.strictObject(pair(indexed(BoardTag).nullable()))).max(8),
    filters: z.array(z.strictObject(pair(indexed(SavedFilter).nullable()))).max(64),
  }),
  z.strictObject({ kind: z.literal('link-title'), ...pair(Title) }),
  z.strictObject({ kind: z.literal('markdown'), ...pair(Note) }),
  z.strictObject({ kind: z.literal('file-name'), ...pair(FileLabel) }),
  z.strictObject({
    kind: z.enum(['create-markdown', 'copy-cards', 'delete-cards']),
    batchId: Id,
    cards: z
      .array(
        z.strictObject({
          id: Id,
          index: z.int().nonnegative(),
          digest: Fingerprint,
          bodyDigest: Fingerprint.optional(),
        }),
      )
      .min(1)
      .max(MAX_NODES),
  }),
]);
export type HistoryPatch = z.infer<typeof HistoryPatch>;
export type MarkdownHistory = Extract<HistoryPatch, { kind: 'markdown' }>;
export type FileNameHistory = Extract<HistoryPatch, { kind: 'file-name' }>;

function position({ x, y, width, height, zoneId }: CanvasNode) {
  return { x, y, width, height, zoneId };
}

function userTitle(node: LinkNode) {
  const { custom, legacy } = linkTitles(node);
  return {
    ...(node.personalDescription && { personalDescription: node.personalDescription }),
    ...(custom !== undefined && { custom }),
    ...(legacy !== undefined && { legacy }),
  };
}

function diff<T extends { id: string }>(before: T[], after: T[]) {
  const old = new Map(before.map((value, index) => [value.id, { value, index }]));
  const next = new Map(after.map((value, index) => [value.id, { value, index }]));
  return [...new Set([...old.keys(), ...next.keys()])].flatMap((id) => {
    const a = old.get(id) ?? null;
    const b = next.get(id) ?? null;
    return isDeepStrictEqual(a?.value, b?.value) ? [] : [{ id, before: a, after: b }];
  });
}

export function tagPatch(before: BoardState, after: BoardState): HistoryPatch {
  const tags = diff(before.labeling?.tags ?? [], after.labeling?.tags ?? []);
  const affected = new Set<string>();
  for (const tag of tags) {
    const a = new Set(tag.before?.value.nodeIds),
      b = new Set(tag.after?.value.nodeIds);
    for (const id of a) if (!b.has(id)) affected.add(id);
    for (const id of b) if (!a.has(id)) affected.add(id);
  }
  return {
    kind: 'tags',
    tags,
    count: affected.size,
    filters: diff(before.labeling?.filters ?? [], after.labeling?.filters ?? []),
  };
}

export function layoutPatch(before: BoardState, after: BoardState): HistoryPatch {
  const nodes = new Map(before.nodes.map((node) => [node.id, node]));
  const changes = {
    nodes: after.nodes.flatMap((node) => {
      const original = nodes.get(node.id);
      if (!original) return [];
      const a = position(original);
      const b = position(node);
      return isDeepStrictEqual(a, b) ? [] : [{ id: node.id, before: a, after: b }];
    }),
    zones: diff(before.zones, after.zones),
    groups: diff(before.zoneGroups ?? [], after.zoneGroups ?? []),
  };
  return {
    kind: 'layout',
    ...changes,
    before: layoutContext(before, changes),
    after: layoutContext(after, changes),
  };
}

export const fingerprint = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

export type CardSetPatch = Extract<
  HistoryPatch,
  { kind: 'create-markdown' | 'copy-cards' | 'delete-cards' }
>;

function overlaps(a: Rect, b: Rect) {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

function layoutContext(
  board: BoardState,
  changes: Pick<Extract<HistoryPatch, { kind: 'layout' }>, 'nodes' | 'zones'>,
) {
  const nodeIds = new Set(changes.nodes.map(({ id }) => id));
  const movedZones = new Set(changes.zones.map(({ id }) => id));
  const zoneIds = new Set(movedZones);
  for (const { before, after } of changes.nodes) {
    if (before.zoneId) zoneIds.add(before.zoneId);
    if (after.zoneId) zoneIds.add(after.zoneId);
  }
  const members = board.nodes.filter(({ zoneId }) => zoneId !== null && zoneIds.has(zoneId));
  const groups = (board.zoneGroups ?? []).filter(({ zoneIds: group }) =>
    group.some((id) => zoneIds.has(id)),
  );
  const changed = [
    ...board.nodes.filter(({ id }) => nodeIds.has(id)),
    ...board.zones.filter(({ id }) => movedZones.has(id)),
  ];
  const outsiders = [
    ...board.nodes.filter(
      ({ id, zoneId }) => !nodeIds.has(id) && (zoneId === null || !zoneIds.has(zoneId)),
    ),
    ...board.zones.filter(({ id }) => !zoneIds.has(id)),
  ];
  return {
    members: fingerprint([
      board.zones.filter(({ id }) => zoneIds.has(id)).sort((a, b) => a.id.localeCompare(b.id)),
      members
        .map((node) => [node.id, position(node)])
        .sort(([a], [b]) => String(a).localeCompare(String(b))),
      groups
        .map(({ id, zoneIds }) => [id, [...zoneIds].sort()])
        .sort(([a], [b]) => String(a).localeCompare(String(b))),
    ]),
    neighbors: outsiders
      .filter((box) => changed.some((area) => overlaps(area, box)))
      .map((box) => fingerprint(['zoneId' in box, box.id, box.x, box.y, box.width, box.height])),
  };
}

export function linkTitlePatch(before: LinkNode, after: LinkNode): HistoryPatch {
  return { kind: 'link-title', id: before.id, before: userTitle(before), after: userTitle(after) };
}

type Indexed<T> = { index: number; value: T } | null;
type IndexedChange<T> = { id: string; before: Indexed<T>; after: Indexed<T> };

function applyIndexed<T extends { id: string }>(
  original: T[],
  changes: IndexedChange<T>[],
  from: 'before' | 'after',
  to: 'before' | 'after',
) {
  const current = new Map(original.map((item) => [item.id, item]));
  if (changes.some((change) => !isDeepStrictEqual(current.get(change.id), change[from]?.value)))
    return undefined;
  const targets = new Map(changes.map((change) => [change.id, change[to]]));
  const result = original.flatMap((item) => {
    const target = targets.get(item.id);
    return target === undefined ? [item] : target ? [target.value] : [];
  });
  for (const target of changes
    .flatMap((change) => (!change[from] && change[to] ? [change[to]!] : []))
    .sort((a, b) => a.index - b.index)) {
    result.splice(target.index, 0, target.value);
  }
  return result;
}

export function restorePatch(
  board: BoardState,
  patch: Extract<HistoryPatch, { kind: 'layout' | 'link-title' | 'tags' }>,
  action: HistoryAction,
) {
  const from = action === 'undo' ? 'after' : 'before';
  const to = action === 'undo' ? 'before' : 'after';
  if (patch.kind === 'tags') {
    const tags = applyIndexed(board.labeling?.tags ?? [], patch.tags, from, to);
    const filters = applyIndexed(board.labeling?.filters ?? [], patch.filters, from, to);
    const data = Labeling.safeParse({ tags, filters });
    return data.success ? { ...board, labeling: data.data } : undefined;
  }
  if (patch.kind === 'link-title') {
    const current = board.nodes.find(({ id }) => id === patch.id);
    if (current?.kind !== 'link' || !isDeepStrictEqual(userTitle(current), patch[from]))
      return undefined;
    const { page, original } = linkTitles(current);
    const { personalDescription, ...user } = patch[to];
    const titles = { ...(page && { page }), ...(original && { original }), ...user };
    const node = { ...current, titles, title: effectiveLinkTitle(titles) };
    if (personalDescription) node.personalDescription = personalDescription;
    else delete node.personalDescription;
    return { ...board, nodes: board.nodes.map((entry) => (entry === current ? node : entry)) };
  }

  const current = new Map(board.nodes.map((node) => [node.id, node]));
  for (const change of patch.nodes) {
    const node = current.get(change.id);
    if (!node || !isDeepStrictEqual(position(node), change[from])) return undefined;
  }
  if (layoutContext(board, patch).members !== patch[from].members) return undefined;
  const zones = applyIndexed(board.zones, patch.zones, from, to);
  const groups = applyIndexed(board.zoneGroups ?? [], patch.groups, from, to);
  if (!zones || !groups) return undefined;
  const zoneOps = patch.zones.map((change) => {
    const target = change[to];
    return target
      ? { op: 'upsert' as const, zone: target.value }
      : { op: 'delete' as const, zoneId: change.id };
  });
  const applied = applyArrangement(board, {
    expectedRevision: board.revision,
    zoneOps,
    moves: patch.nodes.map((change) => ({ nodeId: change.id, ...change[to] })),
  });
  if ('code' in applied) return undefined;
  const candidate = {
    ...applied.candidate,
    zones,
    ...((board.zoneGroups || groups.length) && { zoneGroups: groups }),
  };
  const allowed = new Set(patch[to].neighbors);
  if (layoutContext(candidate, patch).neighbors.some((neighbor) => !allowed.has(neighbor)))
    return undefined;
  const validated = BoardState.safeParse(candidate);
  return validated.success ? validated.data : undefined;
}

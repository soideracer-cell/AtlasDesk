import { z } from 'zod';
import { MAX_AXIS } from './geometry.js';

export const MAX_BOARD_BYTES = 8 * 1024 * 1024;
export const MAX_NODES = 2_000;
export const MAX_ZONES = 128;
export const MAX_BOX_SIZE = 20_000;
export const Id = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
export const Revision = z.int().nonnegative();
export const Axis = z.number().min(-MAX_AXIS).max(MAX_AXIS);
const Size = z.number().positive().max(MAX_BOX_SIZE);
export const AssetRef = z.strictObject({ id: Id, ext: z.enum(['png', 'jpg', 'webp']) });
export type AssetRef = z.infer<typeof AssetRef>;
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
export const AttachmentRef = z.strictObject({ id: Id, ext: z.literal('bin') });
export type AttachmentRef = z.infer<typeof AttachmentRef>;
const HttpUrl = z.url({ protocol: /^https?$/ }).max(2048);

const Box = z.strictObject({ x: Axis, y: Axis, width: Size, height: Size });
const NodeBase = Box.extend({ id: Id, zoneId: Id.nullable() });

export const RegionSettings = z.strictObject({
  collapsed: z.boolean().optional(),
  locked: z.boolean().optional(),
  icon: z.string().trim().min(1).max(16).optional(),
  description: z.string().trim().min(1).max(500).optional(),
});
export type RegionSettings = z.infer<typeof RegionSettings>;

export const ZoneLayout = Box.extend({
  id: Id,
  title: z.string().trim().min(1).max(80),
  color: z
    .string()
    .regex(/^#[0-9a-f]{6}$/i)
    .optional(),
});
export const Zone = ZoneLayout.extend({ settings: RegionSettings.optional() });
export type Zone = z.infer<typeof Zone>;

export function zoneLayout(zone: Zone): z.infer<typeof ZoneLayout> {
  const result = { ...zone };
  delete result.settings;
  return result;
}
export const ZoneGroup = z.strictObject({
  id: Id,
  title: Zone.shape.title,
  zoneIds: z
    .array(Id)
    .min(2)
    .max(MAX_ZONES)
    .refine((ids) => new Set(ids).size === ids.length, 'Duplicate group member'),
  settings: RegionSettings.optional(),
});
export type ZoneGroup = z.infer<typeof ZoneGroup>;

export const ZoneGroupRequest = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.enum(['create', 'update']),
    expectedRevision: Revision,
    group: ZoneGroup.omit({ settings: true }),
  }),
  z.strictObject({ op: z.literal('delete'), expectedRevision: Revision, groupId: Id }),
]);
export type ZoneGroupRequest = z.infer<typeof ZoneGroupRequest>;

export const RegionSettingsRequest = z.strictObject({
  expectedRevision: Revision,
  kind: z.enum(['zone', 'group']),
  id: Id,
  settings: RegionSettings,
});
export type RegionSettingsRequest = z.infer<typeof RegionSettingsRequest>;
// eslint-disable-next-line no-control-regex -- File labels cannot contain filesystem separators or control characters.
const validFileLabel = /^[^\\/:*?"<>|\u0000-\u001f]+$/;
export const FileName = z.string().min(1).max(255).regex(validFileLabel);
export const MAX_FILE_DISPLAY_NAME_LENGTH = 160;
// eslint-disable-next-line no-control-regex -- Display names appear on one line.
const validDisplayName = /^[^\u0000-\u001f]+$/;
const FileDisplayName = z
  .string()
  .trim()
  .min(1)
  .max(MAX_FILE_DISPLAY_NAME_LENGTH)
  .regex(validDisplayName);
export const NoteAppearance = z.enum(['paper', 'ruled', 'grid']);
export type NoteAppearance = z.infer<typeof NoteAppearance>;
const ManagedFile = z.strictObject({ stamp: z.string().min(1).max(160) });
export const MarkdownNode = NodeBase.extend({
  kind: z.literal('markdown'),
  contentId: Id,
  name: FileName.optional(),
  appearance: NoteAppearance.optional(),
  managed: ManagedFile.optional(),
});
export type MarkdownNode = z.infer<typeof MarkdownNode>;
export const ImageNode = NodeBase.extend({
  kind: z.literal('image'),
  asset: AssetRef,
  name: FileName.optional(),
  displayName: FileDisplayName.optional(),
  originalAsset: AttachmentRef.optional(),
  managed: ManagedFile.optional(),
});
export type ImageNode = z.infer<typeof ImageNode>;
export const MAX_LINK_TITLE_LENGTH = 160;
export const MAX_PERSONAL_DESCRIPTION = 1000;
export const PersonalDescription = z.string().trim().min(1).max(MAX_PERSONAL_DESCRIPTION);
export const LinkTitle = z.string().trim().min(1).max(MAX_LINK_TITLE_LENGTH);
export const LinkTitles = z.strictObject({
  custom: LinkTitle.optional(),
  legacy: LinkTitle.optional(),
  page: LinkTitle.optional(),
  original: LinkTitle.optional(),
});
export type LinkTitles = z.infer<typeof LinkTitles>;

export const LinkNode = NodeBase.extend({
  kind: z.literal('link'),
  url: HttpUrl,
  originalUrl: HttpUrl.optional(),
  personalDescription: PersonalDescription.optional(),
  title: LinkTitle.nullable(),
  titles: LinkTitles.optional(),
  description: z.string().trim().min(1).max(240).optional(),
  favicon: AssetRef.nullable(),
});
export type LinkNode = z.infer<typeof LinkNode>;

export function linkTitles(node: Pick<LinkNode, 'title' | 'titles'>): LinkTitles {
  return node.titles ?? (node.title ? { legacy: node.title } : {});
}

export function effectiveLinkTitle(titles: LinkTitles) {
  return titles.custom ?? titles.legacy ?? titles.page ?? null;
}
const AttachmentVersion = z.strictObject({
  asset: AttachmentRef,
  bytes: z.int().nonnegative().max(MAX_ATTACHMENT_BYTES),
  replacedBySession: Id,
});
export const FileNode = NodeBase.extend({
  kind: z.literal('file'),
  name: z
    .string()
    .min(1)
    .max(255)
    .regex(/^[^\\/:]+$/),
  bytes: z.int().nonnegative(),
  asset: AttachmentRef,
  displayName: FileDisplayName.optional(),
  previousVersions: z.array(AttachmentVersion).min(1).optional(),
  managed: ManagedFile.optional(),
});
export type FileNode = z.infer<typeof FileNode>;
export const CanvasNode = z.discriminatedUnion('kind', [
  MarkdownNode,
  ImageNode,
  LinkNode,
  FileNode,
]);
export type CanvasNode = z.infer<typeof CanvasNode>;
export type FileCardNode = Exclude<CanvasNode, LinkNode>;
export type ManagedFileNode = FileCardNode & { managed: z.infer<typeof ManagedFile>; name: string };

export function isManagedFile(node: CanvasNode): node is ManagedFileNode {
  return node.kind !== 'link' && node.managed !== undefined && node.name !== undefined;
}

export function referencedAssets(node: CanvasNode): (AssetRef | AttachmentRef)[] {
  if (node.kind === 'image')
    return node.originalAsset ? [node.asset, node.originalAsset] : [node.asset];
  if (node.kind === 'file')
    return [node.asset, ...(node.previousVersions ?? []).map((version) => version.asset)];
  return node.kind === 'link' && node.favicon ? [node.favicon] : [];
}

export function hasSeparateFileFields(node: CanvasNode): boolean {
  if (node.kind === 'image')
    return node.displayName !== undefined || node.originalAsset !== undefined;
  return node.kind === 'file' && node.displayName !== undefined;
}

export const BoardSchemaVersion = z.union([
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4),
  z.literal(5),
  z.literal(6),
  z.literal(7),
  z.literal(8),
  z.literal(9),
  z.literal(10),
  z.literal(11),
  z.literal(12),
]);

export const tagKey = (name: string) => name.trim().normalize('NFKC').toLowerCase();
export const TagName = z
  .string()
  .trim()
  .min(1)
  .max(48)
  .regex(/^[^,，\r\n]+$/);
export const TagColor = z.string().regex(/^#[0-9a-f]{6}$/i);
export const BoardTag = z.strictObject({
  id: Id,
  name: TagName,
  color: TagColor,
  nodeIds: z
    .array(Id)
    .max(MAX_NODES)
    .refine((ids) => ids.length === new Set(ids).size),
});
export type BoardTag = z.infer<typeof BoardTag>;
export const SavedFilter = z.strictObject({
  id: Id,
  name: z.string().trim().min(1).max(64),
  scope: z.union([Id, z.enum(['all', 'recent', 'favorites', 'loose'])]),
  kind: z.enum(['', 'markdown', 'image', 'link', 'file']),
  query: z.string().max(256),
  tagId: Id.optional(),
  domain: z.string().min(1).max(253).optional(),
});
export type SavedFilter = z.infer<typeof SavedFilter>;
export const Labeling = z
  .strictObject({
    tags: z.array(BoardTag).max(256),
    filters: z.array(SavedFilter).max(64),
  })
  .refine(({ tags, filters }) => {
    const unique = (items: { id: string; name: string }[]) =>
      new Set(items.map((item) => item.id)).size === items.length &&
      new Set(items.map((item) => tagKey(item.name))).size === items.length;
    return (
      unique(tags) &&
      unique(filters) &&
      filters.every((f) => !f.tagId || tags.some((t) => t.id === f.tagId))
    );
  }, 'Invalid tag or filter reference');
export type Labeling = z.infer<typeof Labeling>;
const OperationReceipt = z.strictObject({ operationId: Id, revision: Revision });
const TransferDigest = z.string().regex(/^[0-9a-f]{64}$/);
export const BoardState = z
  .strictObject({
    schemaVersion: BoardSchemaVersion,
    labeling: Labeling.optional(),
    boardId: Id,
    revision: Revision,
    nodes: z.array(CanvasNode).max(MAX_NODES),
    zones: z.array(Zone).max(MAX_ZONES),
    regionActivity: z
      .strictObject({
        zones: z.record(Id, z.iso.datetime()),
        groups: z.record(Id, z.iso.datetime()),
      })
      .optional(),
    copyReceipts: z
      .array(OperationReceipt.extend({ undoDigest: TransferDigest.optional() }))
      .min(1)
      .optional(),
    moveReceipts: z
      .array(
        OperationReceipt.extend({
          outcome: z.enum(['moved', 'copied']),
          undoDigest: TransferDigest.optional(),
        }),
      )
      .min(1)
      .optional(),
    undoReceipts: z
      .array(
        z.discriminatedUnion('phase', [
          OperationReceipt.extend({ phase: z.literal('restored'), digest: TransferDigest }),
          OperationReceipt.extend({ phase: z.literal('done') }),
        ]),
      )
      .min(1)
      .optional(),
    zoneGroups: z
      .array(ZoneGroup)
      .max(MAX_ZONES / 2)
      .optional(),
  })
  .superRefine((board, ctx) => {
    if (
      board.schemaVersion < 12 &&
      (board.labeling || board.nodes.some((n) => n.kind === 'link' && n.personalDescription))
    )
      ctx.addIssue({
        code: 'custom',
        path: ['schemaVersion'],
        message: 'Tags and personal descriptions require schema version 12',
      });
    if (
      board.schemaVersion < 11 &&
      (board.regionActivity ||
        board.zones.some(({ settings }) => settings) ||
        board.zoneGroups?.some(({ settings }) => settings))
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['schemaVersion'],
        message: 'Region settings and activity require schema version 11',
      });
    }
    for (const [key, schemaVersion] of [
      ['copyReceipts', 6],
      ['moveReceipts', 7],
      ['undoReceipts', 8],
    ] as const) {
      const receipts = board[key];
      if (
        receipts &&
        (board.schemaVersion < schemaVersion ||
          new Set(receipts.map(({ operationId }) => operationId)).size !== receipts.length ||
          receipts.some(({ revision }) => revision < 1 || revision > board.revision))
      ) {
        ctx.addIssue({ code: 'custom', path: [key], message: 'Invalid transfer receipts' });
      }
    }
    if (
      board.schemaVersion < 8 &&
      [...(board.copyReceipts ?? []), ...(board.moveReceipts ?? [])].some(
        ({ undoDigest }) => undoDigest,
      )
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['copyReceipts'],
        message: 'Undo metadata requires schema version 8',
      });
    }
    const zoneIds = new Set(board.zones.map((zone) => zone.id));
    if (zoneIds.size !== board.zones.length) {
      ctx.addIssue({ code: 'custom', path: ['zones'], message: 'Duplicate zone ID' });
    }
    if (board.schemaVersion < 10 && board.zones.some(({ color }) => color !== undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: ['zones'],
        message: 'Zone colors require schema version 10',
      });
    }
    if (board.zoneGroups !== undefined && board.schemaVersion < 3) {
      ctx.addIssue({
        code: 'custom',
        path: ['zoneGroups'],
        message: 'Zone groups require schema version 3',
      });
    }
    const groupIds = new Set<string>();
    const groupedZones = new Set<string>();
    for (const [index, group] of (board.zoneGroups ?? []).entries()) {
      if (groupIds.has(group.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['zoneGroups', index, 'id'],
          message: 'Duplicate group ID',
        });
      }
      groupIds.add(group.id);
      for (const [member, zoneId] of group.zoneIds.entries()) {
        if (!zoneIds.has(zoneId) || groupedZones.has(zoneId)) {
          ctx.addIssue({
            code: 'custom',
            path: ['zoneGroups', index, 'zoneIds', member],
            message: 'Group members must be existing zones belonging to only one group',
          });
        }
        groupedZones.add(zoneId);
      }
    }
    const nodeIds = new Set<string>();
    const assets = new Map<string, (AssetRef | AttachmentRef)['ext']>();
    for (const [index, node] of board.nodes.entries()) {
      if (node.kind === 'file' && node.previousVersions) {
        const versions = new Set([
          node.asset.id,
          ...node.previousVersions.map(({ asset }) => asset.id),
        ]);
        const sessions = new Set(
          node.previousVersions.map(({ replacedBySession }) => replacedBySession),
        );
        if (
          board.schemaVersion < 5 ||
          versions.size !== node.previousVersions.length + 1 ||
          sessions.size !== node.previousVersions.length
        ) {
          ctx.addIssue({
            code: 'custom',
            path: ['nodes', index, 'previousVersions'],
            message: 'Invalid attachment version history',
          });
        }
      }
      if (board.schemaVersion < 4 && hasSeparateFileFields(node)) {
        ctx.addIssue({
          code: 'custom',
          path: ['nodes', index],
          message: 'Separate file names and image originals require schema version 4',
        });
      }
      if (node.kind !== 'link' && node.managed && (!node.name || board.schemaVersion < 9)) {
        ctx.addIssue({
          code: 'custom',
          path: ['nodes', index, 'managed'],
          message: 'Managed files require a name and schema version 9',
        });
      }
      if (node.kind === 'image' && node.originalAsset && !node.name) {
        ctx.addIssue({
          code: 'custom',
          path: ['nodes', index, 'name'],
          message: 'Image originals require a filename',
        });
      }
      if (
        node.kind === 'link' &&
        node.titles &&
        (board.schemaVersion === 1 || node.title !== effectiveLinkTitle(node.titles))
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['nodes', index, 'titles'],
          message: 'Invalid link titles',
        });
      }
      if (
        node.kind === 'link' &&
        node.originalUrl !== undefined &&
        (board.schemaVersion < 12 ||
          !URL.canParse(node.originalUrl) ||
          new URL(node.originalUrl).href !== node.url)
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['nodes', index, 'originalUrl'],
          message: 'Invalid original URL',
        });
      }
      if (nodeIds.has(node.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['nodes', index, 'id'],
          message: 'Duplicate node ID',
        });
      }
      nodeIds.add(node.id);
      if (node.zoneId !== null && !zoneIds.has(node.zoneId)) {
        ctx.addIssue({ code: 'custom', path: ['nodes', index, 'zoneId'], message: 'Unknown zone' });
      }
      for (const asset of referencedAssets(node)) {
        const ext = assets.get(asset.id);
        if (ext !== undefined && ext !== asset.ext) {
          ctx.addIssue({
            code: 'custom',
            path: ['nodes', index],
            message: 'Conflicting asset type',
          });
        }
        assets.set(asset.id, asset.ext);
      }
    }
  });
export type BoardState = z.infer<typeof BoardState>;

export const NodeMove = z.strictObject({
  nodeId: Id,
  x: Axis,
  y: Axis,
  zoneId: Id.nullable().optional(),
});
export type NodeMove = z.infer<typeof NodeMove>;

const ZoneOp = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('upsert'), zone: ZoneLayout }),
  z.strictObject({ op: z.literal('delete'), zoneId: Id }),
]);

export const BatchArrangeRequest = z
  .strictObject({
    expectedRevision: Revision,
    zoneOps: z
      .array(ZoneOp)
      .max(MAX_ZONES)
      .refine((ops) => {
        const ids = ops.map((operation) =>
          operation.op === 'upsert' ? operation.zone.id : operation.zoneId,
        );
        return new Set(ids).size === ids.length;
      }, 'Duplicate zone operation'),
    moves: z
      .array(NodeMove)
      .max(MAX_NODES)
      .refine(
        (moves) => new Set(moves.map(({ nodeId }) => nodeId)).size === moves.length,
        'Duplicate node move',
      ),
  })
  .refine((batch) => batch.zoneOps.length + batch.moves.length > 0, 'Empty arrangement');
export type BatchArrangeRequest = z.infer<typeof BatchArrangeRequest>;

export const MutationResult = z.strictObject({ revision: Revision, changed: z.boolean() });
export type MutationResult = z.infer<typeof MutationResult>;

export const CreationResult = MutationResult.extend({ stagedForZoneId: Id.optional() });

export const BoardSnapshot = z.strictObject({
  board: BoardState,
  markdownSummaries: z
    .array(
      z.strictObject({
        nodeId: Id,
        text: z.string().refine((text) => Array.from(text).length <= 240),
      }),
    )
    .max(MAX_NODES),
});
export type BoardSnapshot = z.infer<typeof BoardSnapshot>;

export function lockedZoneIds(board: BoardState): Set<string> {
  const ids = new Set(board.zones.filter(({ settings }) => settings?.locked).map(({ id }) => id));
  for (const group of board.zoneGroups ?? []) {
    if (group.settings?.locked) for (const id of group.zoneIds) ids.add(id);
  }
  return ids;
}

function sameBounds(previous: BoxBounds, next: BoxBounds | undefined) {
  return (
    previous.x === next?.x &&
    previous.y === next?.y &&
    previous.width === next?.width &&
    previous.height === next?.height
  );
}

type BoxBounds = z.infer<typeof Box>;

export function changesLockedLayout(before: BoardState, after: BoardState): boolean {
  const locked = lockedZoneIds(before);
  if (!locked.size) return false;
  const nextZones = new Map(after.zones.map((zone) => [zone.id, zone]));
  if (before.zones.some((zone) => locked.has(zone.id) && !sameBounds(zone, nextZones.get(zone.id))))
    return true;
  const nextGroups = new Map(after.zoneGroups?.map((group) => [group.id, group]));
  if (
    before.zoneGroups?.some(({ id, settings, zoneIds }) => {
      if (!settings?.locked) return false;
      const next = nextGroups.get(id);
      return (
        next?.zoneIds.length !== zoneIds.length ||
        zoneIds.some((zone) => !next.zoneIds.includes(zone))
      );
    })
  )
    return true;
  const members = (state: BoardState) =>
    state.nodes.filter(({ zoneId }) => zoneId !== null && locked.has(zoneId));
  const nextNodes = new Map(members(after).map((node) => [node.id, node]));
  const original = members(before);
  return (
    original.length !== nextNodes.size ||
    original.some((node) => {
      const next = nextNodes.get(node.id);
      return node.zoneId !== next?.zoneId || !sameBounds(node, next);
    })
  );
}

type Arrangement =
  | { candidate: BoardState }
  | { code: 'VALIDATION_ERROR' | 'BOARD_LIMIT_EXCEEDED' | 'ZONE_GROUP_CONFLICT'; message: string };

function sameZone(previous: Zone | undefined, next: Zone) {
  return (
    previous?.title === next.title &&
    previous.color === next.color &&
    previous.x === next.x &&
    previous.y === next.y &&
    previous.width === next.width &&
    previous.height === next.height
  );
}

type LayoutMove = NodeMove & Partial<Pick<CanvasNode, 'width' | 'height'>>;
type LayoutBatch = Omit<BatchArrangeRequest, 'moves'> & { moves: LayoutMove[] };

export function applyArrangement(board: BoardState, batch: LayoutBatch): Arrangement {
  const originalZones = new Map(board.zones.map((zone) => [zone.id, zone]));
  const zones = new Map(originalZones);
  let changed = false;
  for (const operation of batch.zoneOps) {
    if (operation.op === 'delete') {
      if (!zones.delete(operation.zoneId))
        return { code: 'VALIDATION_ERROR', message: 'Zone to delete does not exist' };
      changed = true;
    } else if (!sameZone(zones.get(operation.zone.id), operation.zone)) {
      const { id } = operation.zone;
      const settings = originalZones.get(id)?.settings;
      zones.set(id, { ...zoneLayout(operation.zone), ...(settings && { settings }) });
      changed = true;
    }
  }
  if (zones.size > MAX_ZONES)
    return { code: 'BOARD_LIMIT_EXCEEDED', message: 'Board zone limit has been reached' };

  const pending = new Map(batch.moves.map((move) => [move.nodeId, move]));
  const nodes = board.nodes.map((node) => {
    const move = pending.get(node.id);
    if (!move) return node;
    pending.delete(node.id);
    const zoneId = move.zoneId === undefined ? node.zoneId : move.zoneId;
    const width = move.width ?? node.width;
    const height = move.height ?? node.height;
    if (sameBounds(node, { ...move, width, height }) && node.zoneId === zoneId) return node;
    changed = true;
    return { ...node, x: move.x, y: move.y, zoneId, width, height };
  });
  if (pending.size > 0)
    return { code: 'VALIDATION_ERROR', message: 'Move references an unknown node' };
  if (nodes.some((node) => node.zoneId !== null && !zones.has(node.zoneId))) {
    return { code: 'VALIDATION_ERROR', message: 'Node membership references a missing zone' };
  }
  if (!changed) return { candidate: board };

  const groupedZoneIds = new Set(board.zoneGroups?.flatMap(({ zoneIds }) => zoneIds));
  if (groupedZoneIds.size) {
    const movedZones = new Map<string, { x: number; y: number }>();
    for (const id of groupedZoneIds) {
      const before = originalZones.get(id);
      const after = zones.get(id);
      if (!before || !after || before.width !== after.width || before.height !== after.height)
        continue;
      if (before.x !== after.x || before.y !== after.y) {
        movedZones.set(id, { x: after.x - before.x, y: after.y - before.y });
      }
    }
    const updatedNodes = new Map(nodes.map((node) => [node.id, node]));
    for (const before of board.nodes) {
      if (before.zoneId === null) continue;
      const delta = movedZones.get(before.zoneId);
      if (!delta) continue;
      const after = updatedNodes.get(before.id);
      // The browser computes positions at fractional zoom levels.
      if (
        after?.zoneId !== before.zoneId ||
        Math.abs(after.x - before.x - delta.x) > 1e-7 ||
        Math.abs(after.y - before.y - delta.y) > 1e-7
      ) {
        return {
          code: 'ZONE_GROUP_CONFLICT',
          message: 'Move a grouped zone and all of its cards together in the same batch',
        };
      }
    }
  }
  const zoneGroups = board.zoneGroups?.flatMap((group) => {
    const zoneIds = group.zoneIds.filter((id) => zones.has(id));
    return zoneIds.length < 2 ? [] : [{ ...group, zoneIds }];
  });
  return {
    candidate: { ...board, nodes, zones: [...zones.values()], ...(zoneGroups && { zoneGroups }) },
  };
}

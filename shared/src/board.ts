import { z } from 'zod';
import { MAX_AXIS } from './geometry.js';

export const MAX_BOARD_BYTES = 8 * 1024 * 1024;
export const MAX_NODES = 2_000;
export const MAX_ZONES = 128;
export const MAX_BOX_SIZE = 20_000;
export const Id = z.uuidv4().regex(/^[0-9a-f-]{36}$/);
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

export const Zone = Box.extend({ id: Id, title: z.string().trim().min(1).max(80) });
export type Zone = z.infer<typeof Zone>;
// eslint-disable-next-line no-control-regex -- File labels cannot contain filesystem separators or control characters.
const validFileLabel = /^[^\\/:*?"<>|\u0000-\u001f]+$/;
export const FileName = z.string().min(1).max(255).regex(validFileLabel);
export const NoteAppearance = z.enum(['paper', 'ruled', 'grid']);
export type NoteAppearance = z.infer<typeof NoteAppearance>;
export const MarkdownNode = NodeBase.extend({
  kind: z.literal('markdown'),
  contentId: Id,
  name: FileName.optional(),
  appearance: NoteAppearance.optional(),
});
export type MarkdownNode = z.infer<typeof MarkdownNode>;
export const ImageNode = NodeBase.extend({
  kind: z.literal('image'),
  asset: AssetRef,
  name: FileName.optional(),
});
export type ImageNode = z.infer<typeof ImageNode>;
export const LinkNode = NodeBase.extend({
  kind: z.literal('link'),
  url: HttpUrl,
  title: z.string().trim().min(1).max(160).nullable(),
  description: z.string().trim().min(1).max(240).optional(),
  favicon: AssetRef.nullable(),
});
export type LinkNode = z.infer<typeof LinkNode>;
export const FileNode = NodeBase.extend({
  kind: z.literal('file'),
  name: z
    .string()
    .min(1)
    .max(255)
    .regex(/^[^\\/:]+$/),
  bytes: z.int().nonnegative().max(MAX_ATTACHMENT_BYTES),
  asset: AttachmentRef,
});
export type FileNode = z.infer<typeof FileNode>;
export const CanvasNode = z.discriminatedUnion('kind', [
  MarkdownNode,
  ImageNode,
  LinkNode,
  FileNode,
]);
export type CanvasNode = z.infer<typeof CanvasNode>;

export function referencedAsset(node: CanvasNode): AssetRef | AttachmentRef | null {
  if (node.kind === 'image' || node.kind === 'file') return node.asset;
  return node.kind === 'link' ? node.favicon : null;
}

export const BoardState = z
  .strictObject({
    schemaVersion: z.literal(1),
    boardId: Id,
    revision: Revision,
    nodes: z.array(CanvasNode).max(MAX_NODES),
    zones: z.array(Zone).max(MAX_ZONES),
  })
  .superRefine((board, ctx) => {
    const zoneIds = new Set(board.zones.map((zone) => zone.id));
    if (zoneIds.size !== board.zones.length) {
      ctx.addIssue({ code: 'custom', path: ['zones'], message: 'Duplicate zone ID' });
    }
    const nodeIds = new Set<string>();
    const assets = new Map<string, (AssetRef | AttachmentRef)['ext']>();
    for (const [index, node] of board.nodes.entries()) {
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
      const asset = referencedAsset(node);
      if (asset) {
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
  z.strictObject({ op: z.literal('upsert'), zone: Zone }),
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

type Arrangement =
  | { candidate: BoardState }
  | { code: 'VALIDATION_ERROR' | 'BOARD_LIMIT_EXCEEDED'; message: string };

function sameZone(previous: Zone | undefined, next: Zone) {
  return (
    previous?.title === next.title &&
    previous.x === next.x &&
    previous.y === next.y &&
    previous.width === next.width &&
    previous.height === next.height
  );
}

export function applyArrangement(board: BoardState, batch: BatchArrangeRequest): Arrangement {
  const zones = new Map(board.zones.map((zone) => [zone.id, zone]));
  let changed = false;
  for (const operation of batch.zoneOps) {
    if (operation.op === 'delete') {
      if (!zones.delete(operation.zoneId))
        return { code: 'VALIDATION_ERROR', message: 'Zone to delete does not exist' };
      changed = true;
    } else if (!sameZone(zones.get(operation.zone.id), operation.zone)) {
      zones.set(operation.zone.id, operation.zone);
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
    if (node.x === move.x && node.y === move.y && node.zoneId === zoneId) return node;
    changed = true;
    return { ...node, x: move.x, y: move.y, zoneId };
  });
  if (pending.size > 0)
    return { code: 'VALIDATION_ERROR', message: 'Move references an unknown node' };
  if (nodes.some((node) => node.zoneId !== null && !zones.has(node.zoneId))) {
    return { code: 'VALIDATION_ERROR', message: 'Node membership references a missing zone' };
  }
  return { candidate: changed ? { ...board, nodes, zones: [...zones.values()] } : board };
}

import { z } from 'zod';
import { Axis, Id, Revision, ZoneLayout } from './board.js';

export const BOARD_COPY_PATH = '/api/v1/board/copy';
export const BOARD_MOVE_PATH = '/api/v1/board/move';
export const BOARD_TRANSFER_UNDO_PATH = '/api/v1/board/transfer-undo';
export const MAX_COPY_CARDS = 200;

export const BoardCopySelection = z.strictObject({
  sourceZoneId: Id.optional(),
  targetBoardId: Id,
  targetZoneId: Id.nullable(),
  sourceRevision: Revision,
  nodeIds: z
    .array(Id)
    .min(1)
    .max(MAX_COPY_CARDS)
    .refine((ids) => new Set(ids).size === ids.length, 'Duplicate source card'),
});
export type BoardCopySelection = z.infer<typeof BoardCopySelection>;

export const BoardCopyRequest = BoardCopySelection.extend({
  targetRevision: Revision,
  operationId: Id,
  savedOnly: z.boolean(),
});
export type BoardCopyRequest = z.infer<typeof BoardCopyRequest>;

const CopyPlacement = z.strictObject({
  sourceNodeId: Id,
  x: Axis,
  y: Axis,
  width: ZoneLayout.shape.width,
  height: ZoneLayout.shape.height,
});
export const BoardCopyPreview = z.strictObject({
  targetRevision: Revision,
  targetZone: ZoneLayout.nullable(),
  placements: z.array(CopyPlacement),
  pendingEdits: z.boolean(),
});
export type BoardCopyPreview = z.infer<typeof BoardCopyPreview>;

export const BoardCopyMapping = z.strictObject({ sourceNodeId: Id, targetNodeId: Id });
export type BoardCopyMapping = z.infer<typeof BoardCopyMapping>;
export const BoardCopyResult = z.strictObject({
  operationId: Id,
  targetBoardId: Id,
  revision: Revision,
  mappings: z.array(BoardCopyMapping),
});
export type BoardCopyResult = z.infer<typeof BoardCopyResult>;

const SourceLayout = z.enum(['keep', 'compact']);
export const BoardMoveSelection = BoardCopySelection.extend({ sourceLayout: SourceLayout });
export type BoardMoveSelection = z.infer<typeof BoardMoveSelection>;
export const BoardMoveRequest = BoardCopyRequest.extend({ sourceLayout: SourceLayout });
export type BoardMoveRequest = z.infer<typeof BoardMoveRequest>;
export const PendingBoardMoves = z.array(BoardMoveRequest);
export const BoardMoveConfirmation = z.strictObject({
  request: BoardMoveRequest,
  disposition: z.enum(['move', 'copy']),
});
export const BoardMovePreview = BoardCopyPreview.extend({ compactedCards: z.int().nonnegative() });
export type BoardMovePreview = z.infer<typeof BoardMovePreview>;
export const BoardMoveResult = BoardCopyResult.extend({
  outcome: z.enum(['target-saved', 'moved', 'copied']),
});
export type BoardMoveResult = z.infer<typeof BoardMoveResult>;

export const BoardTransferUndoRequest = z.strictObject({ operationId: Id });
const TransferKind = z.enum(['copy', 'move']);
export const BoardTransferUndoItem = BoardTransferUndoRequest.extend({
  kind: TransferKind,
  sourceBoardId: Id,
  targetBoardId: Id,
  createdAt: z.iso.datetime(),
  wholeZone: z.boolean().optional(),
  count: z.int().positive(),
  sourceRestored: z.boolean(),
});
export type BoardTransferUndoItem = z.infer<typeof BoardTransferUndoItem>;
export const BoardTransferUndoHistory = z.array(BoardTransferUndoItem);
export const BoardTransferUndoResult = BoardTransferUndoRequest.extend({ kind: TransferKind });
export type BoardTransferUndoResult = z.infer<typeof BoardTransferUndoResult>;

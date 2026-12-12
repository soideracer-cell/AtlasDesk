import { z } from 'zod';
import { Id, Revision } from './board.js';

export const OPERATION_HISTORY_PATH = '/api/v1/board/history';
export const MAX_HISTORY_ENTRIES = 64;
export const HistorySource = z.enum(['ui', 'agent']);
export type HistorySource = z.infer<typeof HistorySource>;
export const HistoryAction = z.enum(['undo', 'redo']);
export type HistoryAction = z.infer<typeof HistoryAction>;

export const OperationHistoryItem = z.strictObject({
  id: Id,
  source: HistorySource,
  kind: z.enum([
    'layout',
    'link-title',
    'markdown',
    'file-name',
    'create-markdown',
    'copy-cards',
    'delete-cards',
    'tags',
  ]),
  createdAt: z.iso.datetime(),
  revision: Revision,
  lastRevision: Revision,
  state: z.enum(['applied', 'undone']),
  nodes: z.int().nonnegative(),
  zones: z.int().nonnegative(),
  groups: z.int().nonnegative(),
});
export type OperationHistoryItem = z.infer<typeof OperationHistoryItem>;
export const OperationHistoryItems = z.array(OperationHistoryItem).max(MAX_HISTORY_ENTRIES);
export const OperationHistoryResponse = z.strictObject({
  revision: Revision,
  items: OperationHistoryItems,
});
export type OperationHistoryResponse = z.infer<typeof OperationHistoryResponse>;
export const ApplyHistoryRequest = z
  .strictObject({
    action: HistoryAction,
    expectedRevision: Revision,
    id: Id.optional(),
    operationRevision: Revision.optional(),
  })
  .refine(({ id, operationRevision }) => id === undefined || operationRevision === undefined);
export type ApplyHistoryRequest = z.infer<typeof ApplyHistoryRequest>;

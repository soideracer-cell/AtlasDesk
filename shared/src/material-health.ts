import { z } from 'zod';
import { Id, Revision, MAX_NODES, MAX_ZONES } from './board.js';
export const MATERIAL_HEALTH_PATH = '/api/v1/board/material-health';
export const MaterialHealth = z.strictObject({
  boardId: Id,
  revision: Revision,
  canReveal: z.boolean(),
  inbox: z.strictObject({
    state: z.enum(['disabled', 'missing', 'partial', 'ready']),
    paths: z.array(z.string()).max(MAX_NODES),
  }),
  missing: z.array(Id).max(MAX_NODES),
  unreadable: z.array(Id).max(MAX_NODES),
  overlaps: z
    .array(z.strictObject({ id: Id, other: Id, count: z.int().positive() }))
    .max(MAX_NODES + MAX_ZONES),
});
export type MaterialHealth = z.infer<typeof MaterialHealth>;
export const RevealInboxRequest = z.strictObject({ path: z.string().min(1).max(32767) });
export const LinkCheckRequest = z.strictObject({ nodeId: Id, expectedRevision: Revision });
export const LinkCheck = z.strictObject({
  outcome: z.enum(['ok', 'timeout', 'login', 'restricted', 'broken', 'unknown', 'busy']),
  status: z.int().optional(),
});
export type LinkCheck = z.infer<typeof LinkCheck>;

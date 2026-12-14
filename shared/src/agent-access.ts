import { z } from 'zod';
import { Id, MAX_ZONES, Zone } from './board.js';

export const AGENT_ACCESS_PATH = '/api/v1/agent-access';
export const ShareSelectionParams = z.strictObject({ connection: Id, id: Id });
export const SHARE_SELECTION_PATH = AGENT_ACCESS_PATH + '/selection';
export const ShareName = z.strictObject({ name: z.string().trim().min(1).max(60) });
export const PERSISTENT_SHARES_PATH = SHARE_SELECTION_PATH + '/grants';
export const PersistentShare = ShareName.extend({
  id: Id,
  grantId: Id,
  label: z.string(),
  expiresAt: z.iso.datetime().nullable(),
  online: z.boolean(),
  initial: z.int().nonnegative(),
  available: z.int().nonnegative(),
});
export type PersistentShare = z.infer<typeof PersistentShare>;
export const PersistentSharesResponse = z.strictObject({
  incomplete: z.boolean(),
  boards: z.array(z.strictObject({ id: Id, title: z.string(), shares: z.array(PersistentShare) })),
});
export type PersistentSharesResponse = z.infer<typeof PersistentSharesResponse>;
export const ShareWindow = z.strictObject({ id: Id });
export const ShareUpdate = z.strictObject({ id: Id, nodeIds: z.array(Id).nullable() });
export const AgentRole = z.enum(['read', 'organize', 'edit', 'manage']);
export type AgentRole = z.infer<typeof AgentRole>;
export const AgentGrantsLimit = 64;
const uniqueIds = z
  .array(Id)
  .max(MAX_ZONES)
  .refine((ids) => new Set(ids).size === ids.length);
export const GrantScope = z.strictObject({
  role: AgentRole,
  zoneIds: uniqueIds.nullable(),
  unassigned: z.boolean(),
  content: z.boolean(),
  files: z.boolean(),
  attachments: z.boolean().optional(),
  targets: uniqueIds,
});
export type GrantScope = z.infer<typeof GrantScope>;
export const CreateAgentGrant = GrantScope.extend({
  label: z.string().trim().min(1).max(80),
  minutes: z
    .int()
    .min(1)
    .max(30 * 24 * 60)
    .nullable(),
});
export type CreateAgentGrant = z.infer<typeof CreateAgentGrant>;
export const AgentGrant = GrantScope.extend({
  id: Id,
  boardId: Id,
  label: CreateAgentGrant.shape.label,
  expiresAt: z.iso.datetime().nullable(),
});
export type AgentGrant = z.infer<typeof AgentGrant>;
export const AgentGrantToken = z.string().regex(/^[0-9a-f]{64}$/);
export const IssueAgentGrant = z.strictObject({ grant: AgentGrant, token: AgentGrantToken });
export const SetLegacyAgentAccess = z.strictObject({ enabled: z.boolean() });
export const AgentAccessResponse = z.strictObject({
  legacyEnabled: z.boolean(),
  fileImportAvailable: z.boolean(),
  grants: z.array(AgentGrant).max(AgentGrantsLimit),
  zones: z.array(Zone.pick({ id: true, title: true })).max(MAX_ZONES),
  targets: z.array(z.strictObject({ id: Id, title: z.string() })),
  connections: z.array(
    z.strictObject({
      id: Id,
      grantId: Id.nullable(),
      toolSet: z.enum(['full', 'organize', 'scoped']),
      connectedAt: z.iso.datetime(),
    }),
  ),
});
export type AgentAccessResponse = z.infer<typeof AgentAccessResponse>;

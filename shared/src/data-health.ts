import { z } from 'zod';
import { Id } from './board.js';

export const DATA_HEALTH_PATH = '/api/v1/data-health';
export const MAX_HEALTH_ISSUES = 200;
export const HealthIssueKind = z.enum([
  'missing-reference',
  'corrupt-manifest',
  'orphan-file',
  'unsafe-path',
  'pending-operation',
  'missing-backup-object',
]);
const Bytes = z.int().nonnegative();
export const DataHealthReport = z.strictObject({
  scannedAt: z.iso.datetime(),
  areas: z.array(
    z.strictObject({ area: z.enum(['board', 'inbox', 'settings']), bytes: Bytes, files: Bytes }),
  ),
  backups: z.strictObject({
    points: Bytes,
    bytes: Bytes,
    latest: z
      .strictObject({ id: Id, createdAt: z.iso.datetime(), mode: z.enum(['full', 'incremental']) })
      .nullable(),
  }),
  totalIssues: Bytes,
  issues: z
    .array(
      z.strictObject({ kind: HealthIssueKind, path: z.string().min(1), nodeId: Id.optional() }),
    )
    .max(MAX_HEALTH_ISSUES),
});
export type DataHealthReport = z.infer<typeof DataHealthReport>;

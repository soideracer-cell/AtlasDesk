import { z } from 'zod';
import { Id } from './board.js';

export const LOOPBACK_HOST = '127.0.0.1';
export const DEFAULT_API_PORT = 47321;
export const DEV_UI_PORT = 5173;
export const HEALTH_PATH = '/api/v1/health';
export const BOARD_PATH = '/api/v1/board';
export const BOARD_SEARCH_PATH = `${BOARD_PATH}/search`;
export const BOARDS_PATH = '/api/v1/boards';
export const BOARD_HEADER = 'x-atlasdesk-board';
export const ARRANGE_PATH = '/api/v1/board/layout';
export const ZONE_GROUPS_PATH = '/api/v1/board/zone-groups';
export const REGION_SETTINGS_PATH = '/api/v1/board/region-settings';
export const RETRY_ICONS_PATH = '/api/v1/board/retry-icons';
export const AGENT_SETUP_PATH = '/api/v1/agent-setup';
export const AGENT_DIAGNOSTICS_PATH = '/api/v1/agent-diagnostics';

export interface AgentDiagnosticMetrics {
  operation: string;
  calls: number;
  errors: number;
  requestBytes: number;
  responseBytes: number;
  maxResponseBytes: number;
  elapsedMs: number;
  fullSnapshots: number;
  retries: number;
  repeats: number;
  internalRetries: number;
}

export interface AgentDiagnosticReport {
  version: 1;
  byteScope: 'json-rpc-utf8-without-newline';
  connections: { id: number; active: boolean; operations: AgentDiagnosticMetrics[] }[];
}

export const AgentSetup = z.strictObject({
  name: z.string().regex(/^atlasdesk-[0-9a-f]{12}$/),
  command: z.string().min(1),
  args: z.array(z.string().min(1)).min(3),
  fileImportEnabled: z.boolean(),
});
export type AgentSetup = z.infer<typeof AgentSetup>;

const BoardTitle = z.string().trim().min(1).max(80);
export const CreateBoardRequest = z.strictObject({ title: BoardTitle });
export const RenameBoardRequest = CreateBoardRequest.extend({ expectedTitle: BoardTitle });
export type RenameBoardRequest = z.infer<typeof RenameBoardRequest>;
export const BoardSummary = CreateBoardRequest.extend({ id: Id });
export type BoardSummary = z.infer<typeof BoardSummary>;
export const BoardList = z.strictObject({ defaultBoardId: Id, boards: z.array(BoardSummary) });
export const BoardTitleConflict = z.strictObject({
  error: z.strictObject({
    code: z.literal('TITLE_CONFLICT'),
    message: z.string(),
    currentTitle: BoardTitle,
  }),
});
export const IconRetryResult = z.strictObject({
  queued: z.int().nonnegative(),
  missing: z.int().nonnegative(),
});

export const HealthResponse = z.strictObject({ status: z.literal('ok') });
export type HealthResponse = z.infer<typeof HealthResponse>;

export * from './board.js';
export * from './board-copy.js';
export * from './board-selection.js';
export * from './tags.js';
export * from './operation-history.js';
export * from './recovery.js';
export * from './agent-access.js';
export * from './data-health.js';
export * from './geometry.js';
export * from './zone-layout.js';
export type { LocalReflowPlan } from './local-reflow.js';
export const loadLocalReflow = () => import('./local-reflow.js');
export type { LayoutPlan } from './layout-plan.js';
export type { BoardArrangementPlan, BoardLayoutMode } from './board-arrangement.js';
export const loadBoardArrangement = () => import('./board-arrangement.js');
export * from './markdown.js';
export * from './media.js';
export * from './url-import.js';
export * from './search.js';
export * from './material-health.js';
export * from './references.js';
export * from './page-copy.js';

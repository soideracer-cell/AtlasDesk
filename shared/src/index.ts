import { z } from 'zod';
import { Id } from './board.js';

export const LOOPBACK_HOST = '127.0.0.1';
export const DEFAULT_API_PORT = 47321;
export const DEV_UI_PORT = 5173;
export const HEALTH_PATH = '/api/v1/health';
export const BOARD_PATH = '/api/v1/board';
export const BOARDS_PATH = '/api/v1/boards';
export const BOARD_HEADER = 'x-atlasdesk-board';
export const ARRANGE_PATH = '/api/v1/board/layout';
export const RETRY_ICONS_PATH = '/api/v1/board/retry-icons';
export const AGENT_SETUP_PATH = '/api/v1/agent-setup';

export const AgentSetup = z.strictObject({
  name: z.string().regex(/^atlasdesk-[0-9a-f]{12}$/),
  command: z.string().min(1),
  args: z.array(z.string().min(1)).min(3),
  fileImportEnabled: z.boolean(),
});
export type AgentSetup = z.infer<typeof AgentSetup>;

export const CreateBoardRequest = z.strictObject({ title: z.string().trim().min(1).max(80) });
export const BoardSummary = CreateBoardRequest.extend({ id: Id });
export type BoardSummary = z.infer<typeof BoardSummary>;
export const BoardList = z.strictObject({ defaultBoardId: Id, boards: z.array(BoardSummary) });
export const IconRetryResult = z.strictObject({
  queued: z.int().nonnegative(),
  missing: z.int().nonnegative(),
});

export const HealthResponse = z.strictObject({ status: z.literal('ok') });
export type HealthResponse = z.infer<typeof HealthResponse>;

export * from './board.js';
export * from './geometry.js';
export * from './markdown.js';
export * from './media.js';

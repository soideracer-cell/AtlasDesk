import { z } from 'zod';

export const LOOPBACK_HOST = '127.0.0.1';
export const DEFAULT_API_PORT = 47321;
export const DEV_UI_PORT = 5173;
export const HEALTH_PATH = '/api/v1/health';
export const BOARD_PATH = '/api/v1/board';
export const ARRANGE_PATH = '/api/v1/board/layout';
export const AGENT_SETUP_PATH = '/api/v1/agent-setup';

export const AgentSetup = z.strictObject({
  name: z.string().regex(/^atlasdesk-[0-9a-f]{12}$/),
  command: z.string().min(1),
  args: z.array(z.string().min(1)).min(3),
  fileImportEnabled: z.boolean(),
});
export type AgentSetup = z.infer<typeof AgentSetup>;

export const HealthResponse = z.strictObject({ status: z.literal('ok') });
export type HealthResponse = z.infer<typeof HealthResponse>;

export * from './board.js';
export * from './geometry.js';
export * from './markdown.js';
export * from './media.js';

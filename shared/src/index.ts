import { z } from 'zod';

export const LOOPBACK_HOST = '127.0.0.1';
export const DEFAULT_API_PORT = 47321;
export const DEV_UI_PORT = 5173;
export const HEALTH_PATH = '/api/v1/health';
export const BOARD_PATH = '/api/v1/board';
export const SNAPSHOT_PATH = '/api/v1/snapshot';
export const ARRANGE_PATH = '/api/v1/batch-arrange';

export const HealthResponse = z.strictObject({ status: z.literal('ok') });
export type HealthResponse = z.infer<typeof HealthResponse>;

export * from './board.js';
export * from './geometry.js';
export * from './markdown.js';
export * from './media.js';

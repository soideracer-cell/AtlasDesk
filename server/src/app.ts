import {
  HEALTH_PATH,
  type AgentSetup,
  type DataHealthReport,
  type ExternalAttachmentFormat,
  type HealthResponse,
  type LinkNode,
} from '@atlasdesk/shared';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import Fastify from 'fastify';
import { LinkPreview, type PreviewOptions } from './media/link-preview.js';
import { RasterError, RasterSlots } from './media/raster.js';
import { schedulePreviews } from './media/preview-queue.js';
import { boardRoutes } from './routes/board.js';
import { registerUiSession } from './routes/ui-session.js';
import type { ExplorerReveal } from './windows/desktop.js';
import { BoardError, type BoardStore } from './storage/board-store.js';
import type { BoardLibrary } from './storage/board-library.js';
import type { AgentRegistry } from './mcp/agent-registry.js';

const boardStatus = {
  REVISION_CONFLICT: 409,
  ID_EXISTS: 409,
  NOT_FOUND: 404,
  PAYLOAD_TOO_LARGE: 413,
  BAD_REQUEST: 400,
  FILE_IMPORT_DISABLED: 403,
  UNSUPPORTED_MEDIA: 415,
  BUSY: 503,
  VALIDATION_ERROR: 422,
  BOARD_LIMIT_EXCEEDED: 422,
  ZONE_NO_SPACE: 422,
  ZONE_GROUP_CONFLICT: 409,
  REGION_LOCKED: 409,
  COPY_CONFLICT: 409,
  COPY_EDITS_PENDING: 409,
  MOVE_COMPACTION_BLOCKED: 422,
  MOVE_PAGE_COPY_BLOCKED: 409,
  MOVE_SOURCE_CHANGED: 409,
  MOVE_TARGET_CHANGED: 409,
  MOVE_TARGET_NOT_SAVED: 409,
  UNDO_CONFLICT: 409,
  UNDO_UNAVAILABLE: 409,
  TRASH_ZONE_MISSING: 409,
  TRASH_FILENAME_CONFLICT: 409,
  AGENT_ACCESS_DENIED: 403,
  STORAGE_UNAVAILABLE: 503,
  COMMIT_UNCERTAIN: 503,
} as const;

const contentSecurityPolicy = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' blob:",
  "connect-src 'self'",
  "object-src 'none'",
  "frame-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ');

interface AppOptions {
  importDirectory?: import('./storage/import-directory.js').ImportDirectory;
  allowedHosts: readonly string[];
  staticRoot?: string;
  store: BoardStore;
  uiToken: string;
  agentSetup?: AgentSetup;
  agentRegistry?: AgentRegistry;
  inspectData?: () => Promise<DataHealthReport>;
  library?: BoardLibrary;
  revealFile?: (path: string) => Promise<ExplorerReveal | void>;
  openAttachment?: (path: string, format: ExternalAttachmentFormat) => Promise<void>;
  desktopKey?: string;
  autoPreview?: boolean;
  slots?: RasterSlots;
  preview?: PreviewOptions;
}

export function buildApp({
  allowedHosts,
  staticRoot,
  store,
  uiToken,
  agentSetup,
  agentRegistry,
  inspectData,
  importDirectory,
  library,
  revealFile,
  openAttachment,
  desktopKey,
  autoPreview,
  slots = new RasterSlots(),
  preview = {},
}: AppOptions) {
  const app = Fastify();
  const allowedOrigins = new Set(allowedHosts.map((host) => `http://${host}`));

  app.addHook('onRequest', async (request, reply) => {
    const { host, origin } = request.headers;
    if (
      !host ||
      !allowedHosts.includes(host) ||
      (origin !== undefined && !allowedOrigins.has(origin))
    ) {
      return reply.code(403).send({
        error: { code: 'FORBIDDEN', message: 'Host or origin is not allowed' },
      });
    }
  });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof BoardError || error instanceof RasterError) {
      return reply.code(boardStatus[error.code]).send({
        error: {
          code: error.code,
          message: error.message,
          currentRevision: error instanceof BoardError ? error.currentRevision : undefined,
        },
      });
    }
    switch ((error as { statusCode?: number }).statusCode) {
      case 400:
        return reply
          .code(400)
          .send({ error: { code: 'BAD_REQUEST', message: 'Invalid request body' } });
      case 413:
        return reply
          .code(413)
          .send({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body is too large' } });
      case 415:
        return reply.code(415).send({
          error: { code: 'UNSUPPORTED_MEDIA', message: 'Unsupported request media type' },
        });
      default:
        return reply
          .code(500)
          .send({ error: { code: 'INTERNAL_ERROR', message: 'Unexpected server error' } });
    }
  });

  app.get(HEALTH_PATH, (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!store.ready) throw new BoardError('STORAGE_UNAVAILABLE', 'Board storage is not ready');
    return reply.send({ status: 'ok' } satisfies HealthResponse);
  });

  app.register(multipart);
  const hasSession = registerUiSession(app, allowedOrigins, desktopKey);
  const linkPreview = new LinkPreview(preview, slots);
  const previewWorkers = new Map<BoardStore, ReturnType<typeof schedulePreviews>>();
  function previewWorker(selected: BoardStore) {
    const worker = previewWorkers.get(selected);
    if (worker) return worker;
    const started = schedulePreviews(selected, linkPreview, autoPreview ?? false);
    previewWorkers.set(selected, started);
    return started;
  }
  const onBoardOpen = (selected: BoardStore) => {
    if (autoPreview) previewWorker(selected);
  };
  onBoardOpen(store);
  boardRoutes(app, store, uiToken, linkPreview, slots, {
    agentSetup,
    agentRegistry,
    inspectData,
    importDirectory,
    revealFile,
    openAttachment,
    hasSession,
    library,
    onBoardOpen,
    retryIcons: (selected) => {
      const links = selected
        .read()
        .nodes.filter((node): node is LinkNode => node.kind === 'link' && !node.favicon);
      return { queued: previewWorker(selected).enqueue(links), missing: links.length };
    },
  });
  app.addHook('onClose', async () => {
    const previews = await Promise.allSettled(
      [...previewWorkers.values()].map((worker) => worker.close()),
    );
    const storage = await Promise.allSettled([store.close(), library?.close()]);
    const failure = [...previews, ...storage].find((result) => result.status === 'rejected');
    if (failure) throw failure.reason;
  });

  if (staticRoot) {
    app.addHook('onSend', async (_request, reply) => {
      reply.header('Content-Security-Policy', contentSecurityPolicy);
    });
    app.register(fastifyStatic, { root: staticRoot });
  }

  return app;
}

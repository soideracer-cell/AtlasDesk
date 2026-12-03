import { timingSafeEqual } from 'node:crypto';
import {
  AGENT_SETUP_PATH,
  ARRANGE_PATH,
  ASSETS_PATH,
  AssetParams,
  BOARD_PATH,
  CREATE_IMAGE_PATH,
  CREATE_LINK_PATH,
  CreateLinkRequest,
  MAX_IMAGE_BYTES,
  CREATE_MARKDOWN_PATH,
  NODES_PATH,
  CreateMarkdownRequest,
  BatchArrangeRequest,
  NodeParams,
  RefreshLinkRequest,
  RevisionRequest,
  UpdateMarkdownRequest,
  type AgentSetup,
} from '@atlasdesk/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { LinkPreview } from '../media/link-preview.js';
import { normalizeRaster, rasterMime, type RasterSlots } from '../media/raster.js';
import { BoardError, type BoardStore } from '../storage/board-store.js';
import { readImageUpload } from './image-upload.js';

function nodeId(params: unknown) {
  const parsed = NodeParams.safeParse(params);
  if (!parsed.success) throw new BoardError('VALIDATION_ERROR', 'Invalid node ID');
  return parsed.data.id;
}

export function boardRoutes(
  app: FastifyInstance,
  store: BoardStore,
  uiToken: string,
  preview: LinkPreview,
  slots: RasterSlots,
  {
    agentSetup,
    revealFile,
    hasSession,
  }: {
    agentSetup?: AgentSetup;
    revealFile?: (path: string) => Promise<void>;
    hasSession: (request: FastifyRequest) => boolean;
  },
) {
  const ui = Buffer.from(`Bearer ${uiToken}`);
  const requireToken = async (request: FastifyRequest, reply: FastifyReply) => {
    const provided = Buffer.from(request.headers.authorization ?? '');
    const isUi = provided.length === ui.length && timingSafeEqual(provided, ui);
    reply.header('Cache-Control', 'private, no-store');
    if (!isUi && !hasSession(request))
      return reply
        .header('WWW-Authenticate', 'Bearer')
        .code(401)
        .send({
          error: { code: 'UNAUTHENTICATED', message: 'A valid bearer token is required' },
        });
  };

  if (agentSetup) app.get(AGENT_SETUP_PATH, { onRequest: requireToken }, () => agentSetup);

  app.get(BOARD_PATH, { onRequest: requireToken }, (request, reply) => {
    const board = store.read();
    const etag = `"${board.boardId}.${board.revision}"`;
    reply.header('ETag', etag);
    const match = request.headers['if-none-match']?.split(',').some((tag) => {
      const candidate = tag.trim().replace(/^W\//, '');
      return candidate === '*' || candidate === etag;
    });
    return match ? reply.code(304).send() : reply.send(board);
  });

  app.post(ARRANGE_PATH, { onRequest: requireToken }, async (request, reply) => {
    const batch = BatchArrangeRequest.safeParse(request.body);
    if (!batch.success) throw new BoardError('VALIDATION_ERROR', 'Invalid arrangement batch');
    return reply.send(await store.arrange(batch.data));
  });

  app.post(CREATE_MARKDOWN_PATH, { onRequest: requireToken }, async (request, reply) => {
    const parsed = CreateMarkdownRequest.safeParse(request.body);
    if (!parsed.success) throw new BoardError('VALIDATION_ERROR', 'Invalid Markdown node');
    return reply.code(201).send(await store.createMarkdown(parsed.data));
  });

  app.get(`${NODES_PATH}/:id/markdown`, { onRequest: requireToken }, async (request) => {
    return store.readMarkdown(nodeId(request.params));
  });

  app.put(`${NODES_PATH}/:id/markdown`, { onRequest: requireToken }, async (request) => {
    const id = nodeId(request.params);
    const parsed = UpdateMarkdownRequest.safeParse(request.body);
    if (!parsed.success) throw new BoardError('VALIDATION_ERROR', 'Invalid Markdown content');
    return store.updateMarkdown(id, parsed.data);
  });

  app.delete(`${NODES_PATH}/:id`, { onRequest: requireToken }, async (request) => {
    const id = nodeId(request.params);
    const parsed = RevisionRequest.safeParse(request.body);
    if (!parsed.success) throw new BoardError('VALIDATION_ERROR', 'Invalid expected revision');
    return store.deleteNode(id, parsed.data.expectedRevision);
  });

  app.post(`${NODES_PATH}/:id/export`, { onRequest: requireToken }, async (request, reply) => {
    return reply.code(201).send(await store.exportNode(nodeId(request.params)));
  });

  if (revealFile)
    app.post(
      `${NODES_PATH}/:id/reveal-file`,
      { onRequest: requireToken },
      async (request, reply) => {
        const path = await store.attachmentPath(nodeId(request.params));
        await revealFile(path).catch((error: unknown) => {
          throw new BoardError('STORAGE_UNAVAILABLE', 'Could not open File Explorer', undefined, {
            cause: error,
          });
        });
        return reply.code(204).send();
      },
    );

  app.post(
    CREATE_IMAGE_PATH,
    { onRequest: requireToken, bodyLimit: MAX_IMAGE_BYTES + 8192 },
    async (request, reply) => {
      const created = await slots.run(async () => {
        const { meta, bytes } = await readImageUpload(request);
        return store.createImage(meta, await normalizeRaster(bytes));
      });
      if (!created) {
        reply.header('Connection', 'close');
        throw new BoardError('BUSY', 'Image processing capacity is full');
      }
      return reply.code(201).send(created);
    },
  );

  app.get(`${ASSETS_PATH}/:assetId`, { onRequest: requireToken }, async (request, reply) => {
    const parsed = AssetParams.safeParse(request.params);
    if (!parsed.success) throw new BoardError('VALIDATION_ERROR', 'Invalid asset ID');
    const asset = await store.readAsset(parsed.data.assetId);
    if (asset.ext === 'bin') reply.header('Content-Disposition', 'attachment');
    return reply
      .type(asset.ext === 'bin' ? 'application/octet-stream' : rasterMime[asset.ext])
      .header('Content-Length', asset.bytes.length)
      .header('X-Content-Type-Options', 'nosniff')
      .send(asset.bytes);
  });

  app.post(CREATE_LINK_PATH, { onRequest: requireToken }, async (request, reply) => {
    const parsed = CreateLinkRequest.safeParse(request.body);
    if (!parsed.success) throw new BoardError('VALIDATION_ERROR', 'Invalid link');
    return reply.code(201).send(await store.createLink(parsed.data));
  });

  app.post(
    `${NODES_PATH}/:id/refresh-preview`,
    { onRequest: requireToken },
    async (request, reply) => {
      const id = nodeId(request.params);
      const parsed = RefreshLinkRequest.safeParse(request.body);
      if (!parsed.success) throw new BoardError('VALIDATION_ERROR', 'Invalid expected revision');
      const revision = parsed.data.expectedRevision;
      const link = store.linkAtRevision(id, revision);
      const scan = await preview.scan(link.url, parsed.data.requested);
      return reply.send(await store.refreshLink(id, revision, scan));
    },
  );
}

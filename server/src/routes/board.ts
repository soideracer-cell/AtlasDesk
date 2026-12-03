import { timingSafeEqual } from 'node:crypto';
import {
  AGENT_SETUP_PATH,
  ARRANGE_PATH,
  RETRY_ICONS_PATH,
  ASSETS_PATH,
  AssetParams,
  BOARD_HEADER,
  BOARD_PATH,
  BOARDS_PATH,
  CreateBoardRequest,
  CREATE_IMAGE_PATH,
  CREATE_LINK_PATH,
  CreateLinkRequest,
  MAX_IMAGE_BYTES,
  CREATE_MARKDOWN_PATH,
  NODES_PATH,
  CreateMarkdownRequest,
  BatchArrangeRequest,
  Id,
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
import type { BoardLibrary } from '../storage/board-library.js';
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
    library,
    onBoardOpen,
    retryIcons,
  }: {
    agentSetup?: AgentSetup;
    revealFile?: (path: string) => Promise<void>;
    hasSession: (request: FastifyRequest) => boolean;
    library?: BoardLibrary;
    onBoardOpen: (selected: BoardStore) => void;
    retryIcons: (selected: BoardStore) => { queued: number; missing: number };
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

  async function selectBoard(request: FastifyRequest) {
    const header = request.headers[BOARD_HEADER];
    if (header === undefined) return { store, agentSetup };
    const id = Id.safeParse(header);
    if (!id.success) throw new BoardError('VALIDATION_ERROR', 'Invalid board ID');
    if (id.data === store.read().boardId) return { store, agentSetup };
    if (!library) throw new BoardError('NOT_FOUND', 'Board not found');
    const selected = await library.open(id.data);
    onBoardOpen(selected.store);
    return selected;
  }

  app.get(BOARDS_PATH, { onRequest: requireToken }, async () => {
    if (library) return library.list();
    const id = store.read().boardId;
    return { defaultBoardId: id, boards: [{ id, title: '默认画布' }] };
  });
  if (library)
    app.post(BOARDS_PATH, { onRequest: requireToken }, async (request, reply) => {
      const input = CreateBoardRequest.safeParse(request.body);
      if (!input.success) throw new BoardError('VALIDATION_ERROR', 'Invalid board title');
      return reply.code(201).send(await library.create(input.data.title));
    });

  if (agentSetup || library)
    app.get(
      AGENT_SETUP_PATH,
      { onRequest: requireToken },
      async (request) => (await selectBoard(request)).agentSetup,
    );

  app.get(BOARD_PATH, { onRequest: requireToken }, async (request, reply) => {
    const board = (await selectBoard(request)).store.read();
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
    return reply.send(await (await selectBoard(request)).store.arrange(batch.data));
  });

  app.post(RETRY_ICONS_PATH, { onRequest: requireToken }, async (request, reply) => {
    return reply.code(202).send(retryIcons((await selectBoard(request)).store));
  });

  app.post(CREATE_MARKDOWN_PATH, { onRequest: requireToken }, async (request, reply) => {
    const parsed = CreateMarkdownRequest.safeParse(request.body);
    if (!parsed.success) throw new BoardError('VALIDATION_ERROR', 'Invalid Markdown node');
    return reply
      .code(201)
      .send(await (await selectBoard(request)).store.createMarkdown(parsed.data));
  });

  app.get(`${NODES_PATH}/:id/markdown`, { onRequest: requireToken }, async (request) => {
    return (await selectBoard(request)).store.readMarkdown(nodeId(request.params));
  });

  app.put(`${NODES_PATH}/:id/markdown`, { onRequest: requireToken }, async (request) => {
    const id = nodeId(request.params);
    const parsed = UpdateMarkdownRequest.safeParse(request.body);
    if (!parsed.success) throw new BoardError('VALIDATION_ERROR', 'Invalid Markdown content');
    return (await selectBoard(request)).store.updateMarkdown(id, parsed.data);
  });

  app.delete(`${NODES_PATH}/:id`, { onRequest: requireToken }, async (request) => {
    const id = nodeId(request.params);
    const parsed = RevisionRequest.safeParse(request.body);
    if (!parsed.success) throw new BoardError('VALIDATION_ERROR', 'Invalid expected revision');
    return (await selectBoard(request)).store.deleteNode(id, parsed.data.expectedRevision);
  });

  app.post(`${NODES_PATH}/:id/export`, { onRequest: requireToken }, async (request, reply) => {
    return reply
      .code(201)
      .send(await (await selectBoard(request)).store.exportNode(nodeId(request.params)));
  });

  if (revealFile)
    app.post(
      `${NODES_PATH}/:id/reveal-file`,
      { onRequest: requireToken },
      async (request, reply) => {
        const path = await (
          await selectBoard(request)
        ).store.attachmentPath(nodeId(request.params));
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
      const { store: selected } = await selectBoard(request);
      const created = await slots.run(async () => {
        const { meta, bytes } = await readImageUpload(request);
        return selected.createImage(meta, await normalizeRaster(bytes));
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
    const asset = await (await selectBoard(request)).store.readAsset(parsed.data.assetId);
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
    return reply.code(201).send(await (await selectBoard(request)).store.createLink(parsed.data));
  });

  app.post(
    `${NODES_PATH}/:id/refresh-preview`,
    { onRequest: requireToken },
    async (request, reply) => {
      const id = nodeId(request.params);
      const parsed = RefreshLinkRequest.safeParse(request.body);
      if (!parsed.success) throw new BoardError('VALIDATION_ERROR', 'Invalid expected revision');
      const revision = parsed.data.expectedRevision;
      const { store: selected } = await selectBoard(request);
      const link = selected.linkAtRevision(id, revision);
      const scan = await preview.scan(link.url, parsed.data.requested);
      return reply.send(await selected.refreshLink(id, revision, scan));
    },
  );
}

import { PassThrough } from 'node:stream';
import { timingSafeEqual } from 'node:crypto';
import {
  TAGS_PATH,
  TagRequest,
  ApplyHistoryRequest,
  OPERATION_HISTORY_PATH,
  TRASH_PATH,
  NOTE_VERSIONS_SUFFIX,
  TrashActionRequest,
  TrashQuery,
  AGENT_DIAGNOSTICS_PATH,
  AGENT_SETUP_PATH,
  AGENT_ACCESS_PATH,
  SHARE_SELECTION_PATH,
  ShareSelectionParams,
  PERSISTENT_SHARES_PATH,
  ShareName,
  ShareWindow,
  DATA_HEALTH_PATH,
  type DataHealthReport,
  CreateAgentGrant,
  SetLegacyAgentAccess,
  ARRANGE_PATH,
  ZONE_GROUPS_PATH,
  ZoneGroupRequest,
  REGION_SETTINGS_PATH,
  RegionSettingsRequest,
  RETRY_ICONS_PATH,
  ASSETS_PATH,
  AssetParams,
  attachmentPreviewKind,
  BOARD_HEADER,
  BOARD_PATH,
  BOARD_SEARCH_PATH,
  BOARD_COPY_PATH,
  BoardCopySelection,
  BoardCopyRequest,
  BOARD_MOVE_PATH,
  BoardMoveConfirmation,
  BoardMoveRequest,
  BoardMoveSelection,
  BOARD_TRANSFER_UNDO_PATH,
  BoardTransferUndoRequest,
  type BoardTransferUndoItem,
  EXTERNAL_EDITS_PATH,
  ExternalAttachmentRequest,
  ExternalEditApply,
  BOARDS_PATH,
  BoardSearchQuery,
  REFERENCES_PATH,
  PAGE_COPY_SUFFIX,
  PageCopyRequest,
  MAX_SCREENSHOT_BASE64,
  type PageCopy,
  MATERIAL_HEALTH_PATH,
  LinkCheckRequest,
  RevealInboxRequest,
  CreateBoardRequest,
  CREATE_ATTACHMENT_PATH,
  CREATE_MANAGED_FILE_PATH,
  RenameManagedFileRequest,
  externalAttachmentFormat,
  CREATE_IMAGE_PATH,
  AttachmentMeta,
  ImageMeta,
  CREATE_LINK_PATH,
  LinkBatch,
  MAX_BOARD_BYTES,
  CreateLinkRequest,
  MAX_IMAGE_BYTES,
  MAX_ATTACHMENT_BYTES,
  CREATE_MARKDOWN_PATH,
  NODES_PATH,
  CreateMarkdownRequest,
  BatchArrangeRequest,
  CardSelection,
  SelectionMutation,
  SELECTION_PATH,
  Id,
  NodeParams,
  RefreshLinkRequest,
  RenameBoardRequest,
  RevisionRequest,
  UpdateLinkTitleRequest,
  UpdateFileDisplayNameRequest,
  UpdateMarkdownRequest,
  type AgentSetup,
  type ExternalAttachmentFormat,
  type MarkdownCardPreview,
} from '@atlasdesk/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { referenceIndex } from '../storage/references.js';
import { inspectMaterials } from '../storage/material-health.js';
import type { LinkPreview } from '../media/link-preview.js';
import { diagnosticsFor } from '../mcp/diagnostics.js';
import { normalizeRaster, rasterMime, type RasterSlots } from '../media/raster.js';
import { BoardError, BoardStore } from '../storage/board-store.js';
import { AttachmentPreviews } from '../media/attachment-previews.js';
import { summarizeMarkdownCard } from '../media/markdown-summary.js';
import type { BoardLibrary } from '../storage/board-library.js';
import type { AgentRegistry } from '../mcp/agent-registry.js';
import { readFileUpload } from './file-upload.js';
import { openSystemTarget, openWindowsDocument, type ExplorerReveal } from '../windows/desktop.js';
import { hasCode } from '../storage/paths.js';

function nodeId(params: unknown) {
  const parsed = NodeParams.safeParse(params);
  if (!parsed.success) throw new BoardError('VALIDATION_ERROR', 'Invalid node ID');
  return parsed.data.id;
}

const versionParams = NodeParams.extend(AssetParams.shape);
const noteVersionParams = NodeParams.extend({ versionId: Id });
const externalEditsQuery = NodeParams.partial();

export function boardRoutes(
  app: FastifyInstance,
  store: BoardStore,
  uiToken: string,
  preview: LinkPreview,
  slots: RasterSlots,
  {
    agentSetup,
    agentRegistry,
    inspectData,
    importDirectory,
    revealFile,
    openAttachment,
    hasSession,
    library,
    onBoardOpen,
    retryIcons,
  }: {
    agentSetup?: AgentSetup;
    agentRegistry?: AgentRegistry;
    inspectData?: () => Promise<DataHealthReport>;
    importDirectory?: import('../storage/import-directory.js').ImportDirectory;
    revealFile?: (path: string) => Promise<ExplorerReveal | void>;
    openAttachment?: (path: string, format: ExternalAttachmentFormat) => Promise<void>;
    hasSession: (request: FastifyRequest) => boolean;
    library?: BoardLibrary;
    onBoardOpen: (selected: BoardStore) => void;
    retryIcons: (selected: BoardStore) => { queued: number; missing: number };
  },
) {
  const attachmentPreviews = new AttachmentPreviews();
  app.addHook('onClose', () => attachmentPreviews.close());
  const notePreviews = new Map<string, MarkdownCardPreview>();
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

  async function boardById(id: string) {
    if (id === store.read().boardId) return { store, agentSetup, agentRegistry };
    if (!library) throw new BoardError('NOT_FOUND', 'Board not found');
    const selected = await library.open(id);
    onBoardOpen(selected.store);
    return selected;
  }

  async function selectBoard(request: FastifyRequest) {
    const header = request.headers[BOARD_HEADER];
    if (header === undefined) return { store, agentSetup, agentRegistry };
    const id = Id.safeParse(header);
    if (!id.success) throw new BoardError('VALIDATION_ERROR', 'Invalid board ID');
    return boardById(id.data);
  }

  app.get(BOARDS_PATH, { onRequest: requireToken }, async () => {
    if (library) return library.list();
    const id = store.read().boardId;
    return { defaultBoardId: id, boards: [{ id, title: '默认画布' }] };
  });

  if (inspectData) {
    let scanning: Promise<DataHealthReport> | undefined;
    app.get(DATA_HEALTH_PATH, { onRequest: requireToken }, () => {
      scanning ??= inspectData().finally(() => {
        scanning = undefined;
      });
      return scanning;
    });
  }
  if (library) {
    app.get(BOARD_TRANSFER_UNDO_PATH, { onRequest: requireToken }, async (request) => {
      const boardId = (await selectBoard(request)).store.read().boardId;
      const history: BoardTransferUndoItem[] = [];
      for (const { intent, modified } of await library.transferHistory(boardId)) {
        const { sourceBoardId, request: transfer, mappings } = intent;
        const { targetBoardId, operationId } = transfer;
        const source = await boardById(sourceBoardId).catch(() => undefined);
        const target = await boardById(targetBoardId).catch(() => undefined);
        if (!source?.store.ready || !target?.store.ready) continue;
        const origin = source.store.read();
        const destination = target.store.read();
        const move = origin.moveReceipts?.find((receipt) => receipt.operationId === operationId);
        if (
          ('sourceLayout' in transfer && !move) ||
          !destination.copyReceipts?.some((receipt) => receipt.operationId === operationId) ||
          destination.undoReceipts?.some((receipt) => receipt.operationId === operationId)
        )
          continue;
        history.push({
          operationId,
          kind: move?.outcome === 'moved' ? 'move' : 'copy',
          sourceBoardId,
          targetBoardId,
          createdAt: new Date(modified).toISOString(),
          count: mappings.length,
          ...(transfer.sourceZoneId && { wholeZone: true }),
          sourceRestored:
            origin.undoReceipts?.some(
              (receipt) => receipt.operationId === operationId && receipt.phase === 'restored',
            ) ?? false,
        });
      }
      return history;
    });
    app.post(
      BOARD_TRANSFER_UNDO_PATH,
      { onRequest: requireToken, bodyLimit: 1024 },
      async (request) => {
        const input = BoardTransferUndoRequest.safeParse(request.body);
        if (!input.success) throw new BoardError('VALIDATION_ERROR', 'Invalid undo request');
        const boardId = (await selectBoard(request)).store.read().boardId;
        const intent = await library.transferIntent(input.data.operationId);
        if (intent.sourceBoardId !== boardId && intent.request.targetBoardId !== boardId)
          throw new BoardError('NOT_FOUND', 'Transfer not found on this board');
        const source = (await boardById(intent.sourceBoardId)).store;
        const target = (await boardById(intent.request.targetBoardId)).store;
        return source.undoTransfer(target, intent.request, intent.mappings);
      },
    );
    app.get(BOARD_MOVE_PATH, { onRequest: requireToken }, async (request) => {
      const source = (await selectBoard(request)).store;
      const board = source.read();
      const settled = new Set(board.moveReceipts?.map(({ operationId }) => operationId));
      const pending = await library.pendingMoves(board.boardId, settled);
      const confirmed: typeof pending = [];
      for (const move of pending) {
        const selected = await boardById(move.targetBoardId).catch(() => undefined);
        if (!selected?.store.ready) continue;
        if (
          selected.store
            .read()
            .copyReceipts?.some(({ operationId }) => operationId === move.operationId) &&
          !source.read().moveReceipts?.some(({ operationId }) => operationId === move.operationId)
        )
          confirmed.push(move);
      }
      return confirmed;
    });
    app.post(
      `${BOARD_MOVE_PATH}/preview`,
      { onRequest: requireToken, bodyLimit: 16 * 1024 },
      async (request) => {
        const input = BoardMoveSelection.safeParse(request.body);
        if (!input.success) throw new BoardError('VALIDATION_ERROR', 'Invalid move selection');
        const source = (await selectBoard(request)).store;
        const target = (await boardById(input.data.targetBoardId)).store;
        return target.previewMove(source, input.data);
      },
    );
    app.post(
      BOARD_MOVE_PATH,
      { onRequest: requireToken, bodyLimit: 16 * 1024 },
      async (request) => {
        const input = BoardMoveRequest.safeParse(request.body);
        if (!input.success) throw new BoardError('VALIDATION_ERROR', 'Invalid move request');
        const source = (await selectBoard(request)).store;
        const target = (await boardById(input.data.targetBoardId)).store;
        if (source === target)
          throw new BoardError('VALIDATION_ERROR', 'Select a different target board');
        const staged = await slots.run(async () => {
          const mappings = await library.reserveCopy(source.read().boardId, input.data);
          const copied = await target.copyCards(source, input.data, mappings);
          const settled = source
            .read()
            .moveReceipts?.find(({ operationId }) => operationId === copied.operationId);
          return { ...copied, outcome: settled?.outcome ?? 'target-saved' };
        });
        if (!staged) throw new BoardError('BUSY', 'File processing capacity is full');
        return staged;
      },
    );
    app.post(
      `${BOARD_MOVE_PATH}/finish`,
      { onRequest: requireToken, bodyLimit: 16 * 1024 },
      async (request) => {
        const input = BoardMoveConfirmation.safeParse(request.body);
        if (!input.success) throw new BoardError('VALIDATION_ERROR', 'Invalid move confirmation');
        const { request: move, disposition } = input.data;
        const source = (await selectBoard(request)).store;
        const target = (await boardById(move.targetBoardId)).store;
        const mappings = await library.reserveCopy(source.read().boardId, move);
        return source.finishMove(target, move, mappings, disposition);
      },
    );
    app.post(
      `${BOARD_COPY_PATH}/preview`,
      { onRequest: requireToken, bodyLimit: 16 * 1024 },
      async (request) => {
        const input = BoardCopySelection.safeParse(request.body);
        if (!input.success) throw new BoardError('VALIDATION_ERROR', 'Invalid card selection');
        const source = (await selectBoard(request)).store;
        const target = (await boardById(input.data.targetBoardId)).store;
        return target.previewCopy(source, input.data);
      },
    );
    app.post(
      BOARD_COPY_PATH,
      { onRequest: requireToken, bodyLimit: 16 * 1024 },
      async (request) => {
        const input = BoardCopyRequest.safeParse(request.body);
        if (!input.success) throw new BoardError('VALIDATION_ERROR', 'Invalid copy request');
        const source = (await selectBoard(request)).store;
        const target = (await boardById(input.data.targetBoardId)).store;
        if (source === target)
          throw new BoardError('VALIDATION_ERROR', 'Select a different target board');
        const copied = await slots.run(async () => {
          const mappings = await library.reserveCopy(source.read().boardId, input.data);
          return target.copyCards(source, input.data, mappings);
        });
        if (!copied) throw new BoardError('BUSY', 'File processing capacity is full');
        return copied;
      },
    );
    app.post(BOARDS_PATH, { onRequest: requireToken }, async (request, reply) => {
      const input = CreateBoardRequest.safeParse(request.body);
      if (!input.success) throw new BoardError('VALIDATION_ERROR', 'Invalid board title');
      return reply.code(201).send(await library.create(input.data.title));
    });
    app.patch<{ Params: { id: string } }>(
      `${BOARDS_PATH}/:id`,
      { onRequest: requireToken },
      async (request, reply) => {
        const id = Id.safeParse(request.params.id);
        const input = RenameBoardRequest.safeParse(request.body);
        if (!id.success || !input.success)
          throw new BoardError('VALIDATION_ERROR', 'Invalid board rename request');
        const { board, conflict } = await library.rename(id.data, input.data);
        if (conflict)
          return reply.code(409).send({
            error: {
              code: 'TITLE_CONFLICT',
              message: 'Board title has changed',
              currentTitle: board.title,
            },
          });
        return board;
      },
    );
  }

  if (agentSetup || library)
    app.get(
      AGENT_SETUP_PATH,
      { onRequest: requireToken },
      async (request) => (await selectBoard(request)).agentSetup,
    );

  if (agentRegistry) {
    async function agentBoard(request: FastifyRequest) {
      const selected = await selectBoard(request);
      if (!selected.agentRegistry)
        throw new BoardError('STORAGE_UNAVAILABLE', 'Agent authorization is unavailable');
      return {
        registry: selected.agentRegistry,
        store: selected.store,
        agentSetup: selected.agentSetup,
      };
    }
    async function access(request: FastifyRequest) {
      const { registry, store, agentSetup } = await agentBoard(request);
      const board = store.read();
      const targets =
        (await library?.list())?.boards.filter(({ id }) => id !== board.boardId) ?? [];
      return {
        registry,
        board,
        targets,
        fileImportAvailable: agentSetup?.fileImportEnabled ?? false,
      };
    }

    // Persistent shares are owned by the grant, not the browser feed or STDIO connection.
    app.get(PERSISTENT_SHARES_PATH, { onRequest: requireToken }, async () => {
      const current = store.read();
      const list = await library?.list();
      const boards = list?.boards ?? [{ id: current.boardId, title: '默认画布' }];
      const other = await library?.sharedBoards(boards);
      const defaultBoard = boards.find(({ id }) => id === current.boardId);
      const groups = (other?.opened ?? []).flatMap(({ summary, board }) => {
        const shares = board.agentRegistry?.persistentShares(board.store.read()) ?? [];
        return shares.length ? [{ ...summary, shares }] : [];
      });
      const shares = agentRegistry.persistentShares(store.read());
      if (defaultBoard && shares.length) groups.unshift({ ...defaultBoard, shares });
      return { boards: groups, incomplete: other?.incomplete ?? false };
    });
    app.post(PERSISTENT_SHARES_PATH, { onRequest: requireToken }, async (request) => {
      const input = CardSelection.extend({ grantId: Id, name: ShareName.shape.name }).safeParse(
        request.body,
      );
      if (!input.success) throw new BoardError('VALIDATION_ERROR', 'Invalid persistent share');
      const { store: source, registry } = await agentBoard(request);
      const { grantId, name, ...selection } = input.data;
      return BoardStore.withStableBoards([source], () =>
        registry.createPersistentShare(grantId, source.read(), selection, name),
      );
    });
    app.delete(PERSISTENT_SHARES_PATH, { onRequest: requireToken }, async (request, reply) => {
      const { registry } = await agentBoard(request);
      await registry.stopPersistentShares();
      return reply.code(204).send();
    });
    const persistentPath = PERSISTENT_SHARES_PATH + '/:id';
    function shareId(params: unknown) {
      const parsed = ShareWindow.safeParse(params);
      if (!parsed.success) throw new BoardError('VALIDATION_ERROR', 'Invalid share ID');
      return parsed.data.id;
    }
    app.get(persistentPath, { onRequest: requireToken }, async (request) => {
      const { registry, store: source } = await agentBoard(request);
      const id = shareId(request.params);
      return { id, nodeIds: registry.persistentCards(id, source.read()) };
    });
    app.put(persistentPath, { onRequest: requireToken }, async (request, reply) => {
      const { registry } = await agentBoard(request);
      const input = ShareName.safeParse(request.body);
      if (!input.success) throw new BoardError('VALIDATION_ERROR', 'Invalid share name');
      await registry.renamePersistentShare(shareId(request.params), input.data.name);
      return reply.code(204).send();
    });
    app.delete(persistentPath, { onRequest: requireToken }, async (request, reply) => {
      const { registry } = await agentBoard(request);
      await registry.stopPersistentShare(shareId(request.params));
      return reply.code(204).send();
    });

    // Multiplex shares so an HTTP/1 browser retains sockets for canvas edits.
    type WindowStream = {
      registry: AgentRegistry;
      add: (connection: string, id: string, nodeIds: string[]) => () => void;
    };
    const windows = new Map<string, WindowStream>();
    const shareStreams = new Set<PassThrough>();
    // End long-lived feeds before Fastify waits for HTTP connections to close.
    // Normal mutations and rollback still finish through the existing queue.
    app.addHook('preClose', (done) => {
      for (const stream of shareStreams) stream.end();
      done();
    });
    app.post(SHARE_SELECTION_PATH + '/:id', { onRequest: requireToken }, async (request, reply) => {
      const params = ShareWindow.safeParse(request.params);
      if (!params.success || windows.has(params.data.id))
        throw new BoardError('VALIDATION_ERROR', 'Invalid window');
      const { id: owner } = params.data;
      const { registry, store } = await agentBoard(request);
      if (reply.raw.destroyed) return reply;
      if (windows.has(owner)) throw new BoardError('ID_EXISTS', 'Window already exists');
      const stream = new PassThrough();
      shareStreams.add(stream);
      reply.raw.once('close', () => shareStreams.delete(stream));
      const active = new Map<string, { connection: string; nodeIds: string[] }>();
      let revision = store.read().revision;
      windows.set(owner, {
        registry,
        add(connection, id, nodeIds) {
          active.set(id, { connection, nodeIds });
          return () => {
            active.delete(id);
            if (!stream.destroyed) stream.write(JSON.stringify({ id, nodeIds: null }) + '\n');
          };
        },
      });
      const timer = setInterval(() => {
        const board = store.read();
        for (const [id, share] of active) {
          const { connection } = share;
          if (!registry.isConnected(connection)) registry.stopShare(connection, id);
          else if (board.revision !== revision) {
            const nodeIds = registry.shareCards(connection, id, board);
            if (
              nodeIds.length === share.nodeIds.length &&
              nodeIds.every((node, i) => node === share.nodeIds[i])
            )
              continue;
            share.nodeIds = nodeIds;
            stream.write(JSON.stringify({ id, nodeIds }) + '\n');
          }
        }
        revision = board.revision;
        stream.write('\n');
      }, 2000);
      reply.raw.once('close', () => {
        clearInterval(timer);
        windows.delete(owner);
        for (const [id, { connection }] of active) registry.stopShare(connection, id);
      });
      stream.write('\n');
      return reply.header('Cache-Control', 'no-store').type('application/x-ndjson').send(stream);
    });
    const sharePath = SHARE_SELECTION_PATH + '/:connection/:id';
    app.put(sharePath, { onRequest: requireToken }, async (request, reply) => {
      const params = ShareSelectionParams.safeParse(request.params);
      const input = ShareName.safeParse(request.body);
      if (!params.success || !input.success)
        throw new BoardError('VALIDATION_ERROR', 'Invalid share');
      const { registry } = await agentBoard(request);
      registry.renameShare(params.data.connection, params.data.id, input.data.name);
      return reply.code(204).send();
    });
    app.post(sharePath, { onRequest: requireToken }, async (request, reply) => {
      const params = ShareSelectionParams.safeParse(request.params);
      const input = CardSelection.extend({
        windowId: Id.optional(),
        name: ShareName.shape.name.optional(),
      }).safeParse(request.body);
      if (!params.success || !input.success)
        throw new BoardError('VALIDATION_ERROR', 'Invalid selection');
      const { registry, store } = await agentBoard(request);
      const board = store.read();
      const { connection, id } = params.data;
      if (reply.raw.destroyed) return reply;
      if (input.data.windowId) {
        const owner = windows.get(input.data.windowId);
        if (!owner || owner.registry !== registry)
          throw new BoardError('AGENT_ACCESS_DENIED', 'Window unavailable');

        const nodeIds = registry.share(
          connection,
          id,
          board,
          input.data,
          () => close(),
          input.data.name,
        );
        const close = owner.add(connection, id, nodeIds);
        return { id, nodeIds };
      }
      // Older browser clients own one share per response.
      const stream = new PassThrough();
      shareStreams.add(stream);
      reply.raw.once('close', () => shareStreams.delete(stream));
      const ids = registry.share(
        connection,
        id,
        board,
        input.data,
        () => stream.end(),
        input.data.name,
      );
      const stop = () => registry.stopShare(connection, id);
      const timer = setInterval(() => {
        if (!registry.isConnected(connection)) stop();
        else stream.write(' ');
      }, 3000);
      reply.raw.once('close', () => {
        clearInterval(timer);
        stop();
      });
      reply.header('X-Shared-Count', String(ids.length));
      stream.write(' ');
      return reply.header('Cache-Control', 'no-store').type('text/plain').send(stream);
    });
    app.delete(sharePath, { onRequest: requireToken }, async (request, reply) => {
      const params = ShareSelectionParams.safeParse(request.params);
      if (!params.success) throw new BoardError('VALIDATION_ERROR', 'Invalid share');
      const { registry } = await agentBoard(request);
      registry.stopShare(params.data.connection, params.data.id);
      return reply.code(204).send();
    });

    app.get(AGENT_ACCESS_PATH, { onRequest: requireToken }, async (request) => {
      const { registry, board, targets, fileImportAvailable } = await access(request);
      return {
        ...registry.list(),
        zones: board.zones.map(({ id, title }) => ({ id, title })),
        targets,
        fileImportAvailable,
      };
    });

    app.post(
      AGENT_ACCESS_PATH,
      { onRequest: requireToken, bodyLimit: 16 * 1024 },
      async (request, reply) => {
        const parsed = CreateAgentGrant.safeParse(request.body);
        if (!parsed.success) throw new BoardError('VALIDATION_ERROR', 'Invalid Agent grant');
        const { registry, board, targets, fileImportAvailable } = await access(request);
        const { zoneIds, files, targets: targetIds } = parsed.data;
        if (
          zoneIds?.some((id) => !board.zones.some((zone) => zone.id === id)) ||
          targetIds.some((id) => !targets.some((target) => target.id === id)) ||
          (files && !fileImportAvailable)
        )
          throw new BoardError(
            'VALIDATION_ERROR',
            'Choose available zones, boards and file access',
          );
        return reply.code(201).send(await registry.issue(parsed.data));
      },
    );

    app.delete(`${AGENT_ACCESS_PATH}/:id`, { onRequest: requireToken }, async (request, reply) => {
      const { registry } = await access(request);
      await registry.revoke(nodeId(request.params));
      return reply.code(204).send();
    });

    app.put(
      `${AGENT_ACCESS_PATH}/legacy`,
      { onRequest: requireToken, bodyLimit: 1024 },
      async (request, reply) => {
        const parsed = SetLegacyAgentAccess.safeParse(request.body);
        if (!parsed.success)
          throw new BoardError('VALIDATION_ERROR', 'Invalid legacy Agent policy');
        const { registry } = await access(request);
        await registry.setLegacy(parsed.data.enabled);
        return reply.code(204).send();
      },
    );
  }

  app.get(AGENT_DIAGNOSTICS_PATH, { onRequest: requireToken }, async (request) =>
    diagnosticsFor((await selectBoard(request)).store).report(),
  );
  app.delete(AGENT_DIAGNOSTICS_PATH, { onRequest: requireToken }, async (request) => {
    const diagnostics = diagnosticsFor((await selectBoard(request)).store);
    diagnostics.clear();
    return diagnostics.report();
  });

  app.get(BOARD_PATH, { onRequest: requireToken }, async (request, reply) => {
    const selected = (await selectBoard(request)).store;
    void selected.refreshManagedFiles().catch((error: unknown) => {
      request.log.debug({ err: error }, 'Could not check managed files for external changes');
    });
    const board = selected.read();
    const etag = `"${board.boardId}.${board.revision}"`;
    reply.header('ETag', etag);
    const match = request.headers['if-none-match']?.split(',').some((tag) => {
      const candidate = tag.trim().replace(/^W\//, '');
      return candidate === '*' || candidate === etag;
    });
    return match ? reply.code(304).send() : reply.send(board);
  });

  if (revealFile && importDirectory)
    app.post(
      `${MATERIAL_HEALTH_PATH}/reveal`,
      { onRequest: requireToken },
      async (request, reply) => {
        const input = RevealInboxRequest.safeParse(request.body);
        if (!input.success) throw new BoardError('VALIDATION_ERROR', 'Invalid inbox path');
        const path = await importDirectory.checkedPath(input.data.path);
        await revealFile(path);
        return reply.code(204).send();
      },
    );

  app.get(`${NODES_PATH}/:id${PAGE_COPY_SUFFIX}`, { onRequest: requireToken }, async (request) => {
    const { store: selected } = await selectBoard(request);
    return selected.pageCopy(nodeId(request.params));
  });
  app.post(
    `${NODES_PATH}/:id${PAGE_COPY_SUFFIX}`,
    { onRequest: requireToken, bodyLimit: MAX_SCREENSHOT_BASE64 + 1024 },
    async (request, reply) => {
      const parsed = PageCopyRequest.safeParse(request.body);
      if (!parsed.success) throw new BoardError('VALIDATION_ERROR', 'Invalid page copy request');
      const input = parsed.data;
      const { store: selected } = await selectBoard(request);
      const id = nodeId(request.params);
      const { url } = selected.linkAtRevision(id, input.expectedRevision);
      const patch: Pick<PageCopy, 'article' | 'screenshot'> = {};
      if (input.action === 'capture') {
        const controller = new AbortController();
        const cancel = () => controller.abort();
        reply.raw.once('close', cancel);
        try {
          const article = await preview.captureArticle(url, controller.signal);
          patch.article = { ...article, savedAt: new Date().toISOString() };
        } catch {
          throw new BoardError('VALIDATION_ERROR', 'Could not capture page');
        } finally {
          reply.raw.off('close', cancel);
        }
      } else if (input.action === 'upload') {
        const image = await slots.run(() => normalizeRaster(Buffer.from(input.data, 'base64')));
        if (!image) throw new BoardError('BUSY', 'Image processing is busy');
        patch.screenshot = {
          url,
          savedAt: new Date().toISOString(),
          ext: image.ext,
          data: image.bytes.toString('base64'),
        };
      }
      return selected.updatePageCopy(id, input, url, patch);
    },
  );

  app.get(REFERENCES_PATH, { onRequest: requireToken }, async (request, reply) => {
    const { store: selected } = await selectBoard(request);
    const controller = new AbortController();
    const cancel = () => controller.abort();
    reply.raw.once('close', cancel);
    try {
      const index = await referenceIndex(selected, controller.signal);
      if (selected.read().revision !== index.revision) return reply.code(409).send();
      return index;
    } finally {
      reply.raw.off('close', cancel);
    }
  });

  app.route({
    url: MATERIAL_HEALTH_PATH,
    method: ['GET', 'POST'],
    onRequest: requireToken,
    handler: async (request, reply) => {
      const { store: selected } = await selectBoard(request);
      const controller = new AbortController();
      const cancel = () => controller.abort();
      reply.raw.once('close', cancel);
      try {
        if (request.method === 'GET')
          return await inspectMaterials(
            selected,
            importDirectory,
            controller.signal,
            !!revealFile && !!importDirectory,
          );
        const input = LinkCheckRequest.safeParse(request.body);
        if (!input.success) throw new BoardError('VALIDATION_ERROR', 'Invalid link check');
        const node = selected.linkAtRevision(input.data.nodeId, input.data.expectedRevision);
        return await preview.check(node.url, controller.signal);
      } catch (error) {
        if (!controller.signal.aborted) throw error;
        return reply;
      } finally {
        reply.raw.off('close', cancel);
      }
    },
  });

  app.get(BOARD_SEARCH_PATH, { onRequest: requireToken }, async (request, reply) => {
    const input = BoardSearchQuery.safeParse(request.query);
    if (!input.success) throw new BoardError('VALIDATION_ERROR', 'Invalid board search query');
    const controller = new AbortController();
    const abort = () => controller.abort();
    reply.raw.once('close', abort);
    try {
      const { store: selected } = await selectBoard(request);
      const { q, ...options } = input.data;
      return await selected.search(q, controller.signal, options);
    } catch (error) {
      if (!controller.signal.aborted) throw error;
      return reply;
    } finally {
      reply.raw.off('close', abort);
    }
  });

  app.post(ARRANGE_PATH, { onRequest: requireToken }, async (request, reply) => {
    const batch = BatchArrangeRequest.safeParse(request.body);
    if (!batch.success) throw new BoardError('VALIDATION_ERROR', 'Invalid arrangement batch');
    return reply.send(await (await selectBoard(request)).store.arrange(batch.data));
  });

  app.get(TAGS_PATH, { onRequest: requireToken }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    return (await selectBoard(request)).store.tagSuggestions();
  });
  app.post(TAGS_PATH, { onRequest: requireToken }, async (request) => {
    const input = TagRequest.safeParse(request.body);
    if (!input.success) throw new BoardError('VALIDATION_ERROR', 'Invalid tag request');
    return (await selectBoard(request)).store.updateTags(input.data);
  });

  app.post(SELECTION_PATH, { onRequest: requireToken }, async (request) => {
    const input = SelectionMutation.safeParse(request.body);
    if (!input.success) throw new BoardError('VALIDATION_ERROR', 'Invalid selection operation');
    return (await selectBoard(request)).store.mutateSelection(input.data);
  });

  app.post(`${SELECTION_PATH}/export`, { onRequest: requireToken }, async (request) => {
    const input = CardSelection.safeParse(request.body);
    if (!input.success) throw new BoardError('VALIDATION_ERROR', 'Invalid selection');
    return (await selectBoard(request)).store.exportCardSelection(input.data);
  });

  app.post(`${SELECTION_PATH}/open`, { onRequest: requireToken }, async (request) => {
    const input = CardSelection.safeParse(request.body);
    if (!input.success) throw new BoardError('VALIDATION_ERROR', 'Invalid selection');
    const targets = await (await selectBoard(request)).store.openCardSelection(input.data);
    const failed: string[] = [];
    for (const { id, target, format } of targets) {
      if (!target) {
        failed.push(id);
        continue;
      }
      try {
        await (format && openAttachment
          ? openAttachment(target, format)
          : openSystemTarget(target));
      } catch {
        failed.push(id);
      }
    }
    return { opened: targets.length - failed.length, failed };
  });

  app.get(OPERATION_HISTORY_PATH, { onRequest: requireToken }, async (request) => {
    const { store } = await selectBoard(request);
    return { revision: store.read().revision, items: store.operationHistory() };
  });

  app.post(OPERATION_HISTORY_PATH, { onRequest: requireToken }, async (request) => {
    const change = ApplyHistoryRequest.safeParse(request.body);
    if (!change.success) throw new BoardError('VALIDATION_ERROR', 'Invalid history request');
    return (await selectBoard(request)).store.applyHistory(change.data);
  });

  app.get(TRASH_PATH, { onRequest: requireToken }, async (request) => {
    const query = TrashQuery.safeParse(request.query);
    if (!query.success) throw new BoardError('VALIDATION_ERROR', 'Invalid trash page');
    return (await selectBoard(request)).store.listTrash(query.data.offset);
  });

  app.post(`${TRASH_PATH}/:id`, { onRequest: requireToken, bodyLimit: 2048 }, async (request) => {
    const input = TrashActionRequest.safeParse(request.body);
    if (!input.success) throw new BoardError('VALIDATION_ERROR', 'Invalid trash action');
    return (await selectBoard(request)).store.applyTrash(nodeId(request.params), input.data);
  });

  app.post(ZONE_GROUPS_PATH, { onRequest: requireToken }, async (request) => {
    const change = ZoneGroupRequest.safeParse(request.body);
    if (!change.success) throw new BoardError('VALIDATION_ERROR', 'Invalid zone group change');
    return (await selectBoard(request)).store.updateZoneGroups(change.data);
  });

  app.post(REGION_SETTINGS_PATH, { onRequest: requireToken, bodyLimit: 4096 }, async (request) => {
    const change = RegionSettingsRequest.safeParse(request.body);
    if (!change.success) throw new BoardError('VALIDATION_ERROR', 'Invalid region settings');
    return (await selectBoard(request)).store.updateRegionSettings(change.data);
  });

  app.post(RETRY_ICONS_PATH, { onRequest: requireToken }, async (request, reply) => {
    return reply.code(202).send(retryIcons((await selectBoard(request)).store));
  });

  app.post(CREATE_MARKDOWN_PATH, { onRequest: requireToken }, async (request, reply) => {
    const parsed = CreateMarkdownRequest.safeParse(request.body);
    if (!parsed.success) throw new BoardError('VALIDATION_ERROR', 'Invalid Markdown node');
    return reply
      .code(201)
      .send(await (await selectBoard(request)).store.createManagedMarkdown(parsed.data));
  });

  app.get(`${NODES_PATH}/:id/markdown`, { onRequest: requireToken }, async (request) => {
    return (await selectBoard(request)).store.readMarkdown(nodeId(request.params));
  });

  const versionsPath = `${NODES_PATH}/:id${NOTE_VERSIONS_SUFFIX}`;
  app.get(versionsPath, { onRequest: requireToken }, async (request) => {
    return (await selectBoard(request)).store.listNoteVersions(nodeId(request.params));
  });

  app.get(`${versionsPath}/:versionId`, { onRequest: requireToken }, async (request) => {
    const params = noteVersionParams.safeParse(request.params);
    if (!params.success) throw new BoardError('VALIDATION_ERROR', 'Invalid note version');
    return (await selectBoard(request)).store.readNoteVersion(
      params.data.id,
      params.data.versionId,
    );
  });

  app.post(
    `${versionsPath}/:versionId`,
    { onRequest: requireToken, bodyLimit: 1024 },
    async (request) => {
      const params = noteVersionParams.safeParse(request.params);
      const input = RevisionRequest.safeParse(request.body);
      if (!params.success || !input.success)
        throw new BoardError('VALIDATION_ERROR', 'Invalid note version restore request');
      return (await selectBoard(request)).store.restoreNoteVersion(
        params.data.id,
        params.data.versionId,
        input.data.expectedRevision,
      );
    },
  );

  app.get(
    `${NODES_PATH}/:id/markdown-preview`,
    { onRequest: requireToken },
    async (request, reply) => {
      const { store: selected } = await selectBoard(request);
      const id = nodeId(request.params);
      const board = selected.read();
      const node = board.nodes.find((candidate) => candidate.id === id);
      if (node?.kind !== 'markdown') throw new BoardError('NOT_FOUND', 'Markdown node not found');
      const key = `${board.boardId}:${node.contentId}`;
      const cached = notePreviews.get(key);
      reply.header('Cache-Control', 'no-store');
      if (cached) return cached;
      const { contentId, markdown } = await selected.readMarkdown(id);
      const preview = { contentId, ...summarizeMarkdownCard(markdown) };
      if (notePreviews.size >= 256) notePreviews.delete(notePreviews.keys().next().value!);
      notePreviews.set(`${board.boardId}:${contentId}`, preview);
      return preview;
    },
  );

  app.get(
    `${NODES_PATH}/:id/file-preview/:assetId`,
    { onRequest: requireToken },
    async (request, reply) => {
      const parsed = NodeParams.extend(AssetParams.shape).safeParse(request.params);
      if (!parsed.success) throw new BoardError('VALIDATION_ERROR', 'Invalid preview identifiers');
      const { id, assetId } = parsed.data;
      const { store: selected } = await selectBoard(request);
      const board = selected.read();
      const node = board.nodes.find((candidate) => candidate.id === id);
      if (node?.kind !== 'file' || node.asset.id !== assetId)
        throw new BoardError('NOT_FOUND', 'File version not found');
      reply.header('Cache-Control', 'no-store');
      const kind = attachmentPreviewKind(node.name);
      if (!kind) return reply.code(204).send();
      const task = attachmentPreviews.get(
        `${board.boardId}:${assetId}:${kind}`,
        kind,
        async () =>
          (kind === 'pdf' ? await selected.managedPreviewPath(node) : undefined) ??
          (await selected.readAsset(assetId)).bytes,
      );
      if (!task) throw new BoardError('BUSY', 'File preview capacity is full');
      const png = await task;
      if (!png) return reply.code(204).send();
      return reply.type('image/png').header('X-Content-Type-Options', 'nosniff').send(png);
    },
  );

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
    const { name } = await (await selectBoard(request)).store.exportNode(nodeId(request.params));
    return reply.code(201).send({ name });
  });

  app.post(
    `${NODES_PATH}/:id/versions/:assetId/export`,
    { onRequest: requireToken },
    async (request, reply) => {
      const params = versionParams.safeParse(request.params);
      if (!params.success) throw new BoardError('VALIDATION_ERROR', 'Invalid version reference');
      const { id, assetId } = params.data;
      const { name } = await (
        await selectBoard(request)
      ).store.exportAttachmentVersion(id, assetId);
      return reply.code(201).send({ name });
    },
  );

  app.get(EXTERNAL_EDITS_PATH, { onRequest: requireToken }, async (request) => {
    const query = externalEditsQuery.safeParse(request.query);
    if (!query.success) throw new BoardError('VALIDATION_ERROR', 'Invalid edit session filter');
    return (await selectBoard(request)).store.listExternalEdits(query.data.id);
  });

  app.post(
    `${EXTERNAL_EDITS_PATH}/:id/check`,
    { onRequest: requireToken, bodyLimit: 1024 },
    async (request) => {
      const id = nodeId(request.params);
      const { store: selected } = await selectBoard(request);
      const checked = await slots.run(() => selected.checkExternalEdit(id));
      if (!checked) throw new BoardError('BUSY', 'File processing capacity is full');
      return checked;
    },
  );

  app.post(
    `${EXTERNAL_EDITS_PATH}/:id/apply`,
    { onRequest: requireToken, bodyLimit: 1024 },
    async (request) => {
      const id = nodeId(request.params);
      const input = ExternalEditApply.safeParse(request.body);
      if (!input.success) throw new BoardError('VALIDATION_ERROR', 'Invalid edit confirmation');
      const { store: selected } = await selectBoard(request);
      const result = await slots.run(() => selected.applyExternalEdit(id, input.data));
      if (!result) throw new BoardError('BUSY', 'File processing capacity is full');
      return result;
    },
  );

  if (openAttachment)
    app.post(
      `${NODES_PATH}/:id/external-copy`,
      { onRequest: requireToken, bodyLimit: 1024 },
      async (request, reply) => {
        const input = ExternalAttachmentRequest.safeParse(request.body);
        if (!input.success)
          throw new BoardError('VALIDATION_ERROR', 'Invalid external copy request');
        const id = nodeId(request.params);
        const { store: selected } = await selectBoard(request);
        const copy = await slots.run(() => selected.createExternalAttachmentCopy(id, input.data));
        if (!copy) throw new BoardError('BUSY', 'File processing capacity is full');
        const opened = await openAttachment(copy.path, copy.format).then(
          () => true,
          () => false,
        );
        return reply
          .code(201)
          .send({ path: copy.path, opened, ...(copy.sessionId && { sessionId: copy.sessionId }) });
      },
    );

  if (revealFile)
    app.post(
      `${NODES_PATH}/:id/reveal-file`,
      { onRequest: requireToken },
      async (request, reply) => {
        const { store: selected } = await selectBoard(request);
        const path = await selected.managedPath(nodeId(request.params)).catch((error: unknown) => {
          if (hasCode(error, 'ENOENT', 'ENOTDIR'))
            throw new BoardError('NOT_FOUND', 'The original file can no longer be found');
          throw error;
        });
        const result = await revealFile(path).catch((error: unknown) => {
          throw new BoardError('STORAGE_UNAVAILABLE', 'Could not open File Explorer', undefined, {
            cause: error,
          });
        });
        if (result && (result.action === 'folder' || !result.foreground)) return reply.send(result);
        return reply.code(204).send();
      },
    );

  if (openAttachment)
    app.post(`${NODES_PATH}/:id/open-file`, { onRequest: requireToken }, async (request, reply) => {
      const selected = (await selectBoard(request)).store;
      const id = nodeId(request.params);
      const node = selected.read().nodes.find((entry) => entry.id === id);
      if (!node || node.kind === 'link') throw new BoardError('NOT_FOUND', 'File card not found');
      const format = node.name ? externalAttachmentFormat(node.name) : undefined;
      if (!format && node.kind === 'file')
        throw new BoardError(
          'UNSUPPORTED_MEDIA',
          'Use File Explorer to choose an editor for this format',
        );
      const path = await selected.managedPath(id);
      await (format ? openAttachment(path, format) : openWindowsDocument(path)).catch(
        (cause: unknown) => {
          throw new BoardError(
            'STORAGE_UNAVAILABLE',
            'Could not open the managed file',
            undefined,
            { cause },
          );
        },
      );
      return reply.code(204).send();
    });

  app.put(`${NODES_PATH}/:id/filename`, { onRequest: requireToken }, async (request) => {
    const parsed = RenameManagedFileRequest.safeParse(request.body);
    if (!parsed.success) throw new BoardError('VALIDATION_ERROR', 'Invalid filename');
    return (await selectBoard(request)).store.renameManagedFile(
      nodeId(request.params),
      parsed.data.expectedRevision,
      parsed.data.name,
    );
  });

  app.post(
    CREATE_MANAGED_FILE_PATH,
    { onRequest: requireToken, bodyLimit: Number.MAX_SAFE_INTEGER },
    async (request, reply) => {
      const selected = (await selectBoard(request)).store;
      const created = await slots.run(async () => {
        const part = await request.file({
          limits: { files: 1, fields: 1, fieldSize: 2048, fileSize: Number.MAX_SAFE_INTEGER },
        });
        if (!part || part.fieldname !== 'file')
          throw new BoardError('BAD_REQUEST', 'Expected a file');
        const field = part.fields.meta;
        if (
          !field ||
          Array.isArray(field) ||
          field.type !== 'field' ||
          typeof field.value !== 'string'
        ) {
          part.file.resume();
          throw new BoardError('BAD_REQUEST', 'Expected metadata before the file');
        }
        let meta: unknown;
        try {
          meta = JSON.parse(field.value);
        } catch {
          part.file.resume();
          throw new BoardError('BAD_REQUEST', 'Invalid file metadata');
        }
        const parsed = AttachmentMeta.safeParse(meta);
        if (!parsed.success) {
          part.file.resume();
          throw new BoardError('VALIDATION_ERROR', 'Invalid file metadata');
        }
        return selected.importManagedFile(parsed.data, part.file);
      });
      if (!created) throw new BoardError('BUSY', 'File processing capacity is full');
      return reply.code(201).send(created);
    },
  );

  app.post(
    CREATE_ATTACHMENT_PATH,
    { onRequest: requireToken, bodyLimit: MAX_ATTACHMENT_BYTES + 8192 },
    async (request, reply) => {
      const { store: selected } = await selectBoard(request);
      const created = await slots.run(async () => {
        const { meta, bytes } = await readFileUpload(request, MAX_ATTACHMENT_BYTES);
        const parsed = AttachmentMeta.safeParse(meta);
        if (!parsed.success)
          throw new BoardError('VALIDATION_ERROR', 'Invalid attachment metadata');
        return selected.createAttachment(parsed.data, bytes);
      });
      if (!created) {
        reply.header('Connection', 'close');
        throw new BoardError('BUSY', 'File processing capacity is full');
      }
      return reply.code(201).send(created);
    },
  );

  app.post(
    CREATE_IMAGE_PATH,
    { onRequest: requireToken, bodyLimit: MAX_IMAGE_BYTES + 8192 },
    async (request, reply) => {
      const { store: selected } = await selectBoard(request);
      const created = await slots.run(async () => {
        const { meta, bytes } = await readFileUpload(request, MAX_IMAGE_BYTES);
        const parsed = ImageMeta.safeParse(meta);
        if (!parsed.success) throw new BoardError('VALIDATION_ERROR', 'Invalid image metadata');
        return selected.createImage(parsed.data, bytes);
      });
      if (!created) {
        reply.header('Connection', 'close');
        throw new BoardError('BUSY', 'Image processing capacity is full');
      }
      return reply.code(201).send(created);
    },
  );

  app.get<{ Querystring: { view?: string } }>(
    `${ASSETS_PATH}/:assetId`,
    { onRequest: requireToken },
    async (request, reply) => {
      const parsed = AssetParams.safeParse(request.params);
      if (!parsed.success) throw new BoardError('VALIDATION_ERROR', 'Invalid asset ID');
      const asset = await (
        await selectBoard(request)
      ).store.readAsset(parsed.data.assetId, request.query.view === 'canvas');
      if (asset.ext === 'bin') reply.header('Content-Disposition', 'attachment');
      return reply
        .type(asset.ext === 'bin' ? 'application/octet-stream' : rasterMime[asset.ext])
        .header('Content-Length', asset.bytes.length)
        .header('X-Content-Type-Options', 'nosniff')
        .send(asset.bytes);
    },
  );

  app.post(
    `${CREATE_LINK_PATH}/batch`,
    { onRequest: requireToken, bodyLimit: MAX_BOARD_BYTES },
    async (request) => {
      const input = LinkBatch.safeParse(request.body);
      if (!input.success) throw new BoardError('VALIDATION_ERROR', 'Invalid links');
      const { links, expectedRevision } = input.data;
      const { revision, changed } = await (
        await selectBoard(request)
      ).store.importItems({
        expectedRevision,
        items: links.map((link) => ({ ...link, kind: 'link' })),
      });
      return { revision, changed };
    },
  );

  app.post(CREATE_LINK_PATH, { onRequest: requireToken }, async (request, reply) => {
    const parsed = CreateLinkRequest.safeParse(request.body);
    if (!parsed.success) throw new BoardError('VALIDATION_ERROR', 'Invalid link');
    return reply.code(201).send(await (await selectBoard(request)).store.createLink(parsed.data));
  });

  app.put(`${NODES_PATH}/:id/link-title`, { onRequest: requireToken }, async (request) => {
    const id = nodeId(request.params);
    const parsed = UpdateLinkTitleRequest.safeParse(request.body);
    if (!parsed.success) throw new BoardError('VALIDATION_ERROR', 'Invalid link title');
    return (await selectBoard(request)).store.updateLinkTitle(id, parsed.data);
  });

  app.put(`${NODES_PATH}/:id/display-name`, { onRequest: requireToken }, async (request) => {
    const parsed = UpdateFileDisplayNameRequest.safeParse(request.body);
    if (!parsed.success) throw new BoardError('VALIDATION_ERROR', 'Invalid file card display name');
    return (await selectBoard(request)).store.updateFileDisplayName(
      nodeId(request.params),
      parsed.data,
    );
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

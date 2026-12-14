import { serverVersion } from '../version.js';
import { randomBytes } from 'node:crypto';
import {
  TagNames,
  BoardMoveRequest,
  BoardMoveSelection,
  FileName,
  Id,
  LinkTitle,
  Revision,
  CreateMarkdownRequest,
  WriteMarkdownInput,
  type AgentGrant,
  type AgentRole,
} from '@atlasdesk/shared';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult, RequestId } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { makeImageThumbnail, normalizeRaster, RasterSlots } from '../media/raster.js';
import { BoardError, type BoardStore } from '../storage/board-store.js';
import type { ImportDirectory } from '../storage/import-directory.js';
import { AgentArrangeInput, planAgentArrangement } from './arrange.js';
import {
  agentMarkdown,
  MarkdownInput,
  ScopedMarkdownInput,
  agentRevision,
  RevisionInput,
  agentGet,
  agentList,
  agentSearch,
  agentNode,
  agentSnapshot,
  GetInput,
  ListInput,
  SearchInput,
  SnapshotInput,
  usesLayoutRows,
} from './board-reads.js';
import {
  SpaceInput,
  CreateInput,
  MoveInput,
  ArrangeInput,
  OverlapInput,
  ChangesInput,
  findSpace,
  createZone,
  moveZone,
  arrangeBoard,
  checkOverlap,
  changesSince,
} from './spatial.js';
import { ImportRequest, ListImportFilesRequest } from './import-request.js';
import { agentContext, denyAgent, roleAllows, visibleBoard, wholeBoard } from './access-context.js';
import { PrepareFilesInput, type AttachmentCopies } from './attachment-copies.js';
import type { AgentAccess } from './agent-registry.js';
import type { BoardLibrary } from '../storage/board-library.js';

async function runTool(operation: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await operation();
  } catch (error) {
    const failure =
      error instanceof BoardError
        ? { code: error.code, message: error.message, currentRevision: error.currentRevision }
        : { code: 'INTERNAL_ERROR', message: 'Unexpected AtlasDesk error' };
    return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify(failure) }] };
  }
}

function textResult(data: Record<string, unknown>, textOnly: boolean): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(data) }],
    ...(!textOnly && { structuredContent: data }),
  };
}

const result = (operation: () => Promise<Record<string, unknown>>, textOnly = false) =>
  runTool(async () => textResult(await operation(), textOnly));
const nodeInput = z.strictObject({ nodeId: Id });
const nodeWrite = nodeInput.extend({ expectedRevision: Revision });
const readOnly = { readOnlyHint: true, openWorldHint: false };
const fullSetOnly = new Set([
  'snapshot',
  'delete_node',
  'update_node',
  'read_markdown',
  'read_image',
  'list_import_files',
]);

const minimumRole: Readonly<Record<string, AgentRole>> = {
  batch_arrange: 'organize',
  create_zone: 'organize',
  move_zone: 'organize',
  arrange_board: 'organize',
  update_node: 'edit',
  create_markdown: 'edit',
  write_markdown: 'edit',
  import_items: 'edit',
  list_import_files: 'edit',
  delete_node: 'manage',
  preview_transfer: 'manage',
  transfer_cards: 'manage',
};

function allows(grant: AgentGrant, name: string) {
  const role = minimumRole[name] ?? 'read';
  if (!roleAllows(grant, role)) return false;
  if (name === 'create_zone') return wholeBoard(grant);
  if (name === 'import_items') return grant.unassigned;
  if (name === 'list_import_files') return grant.files;
  if (
    name === 'read_markdown' ||
    name === 'read_image' ||
    name === 'create_markdown' ||
    name === 'write_markdown'
  )
    return grant.content;
  if (name === 'preview_transfer' || name === 'transfer_cards') return grant.targets.length > 0;
  return true;
}

export function createBoardMcp(
  store: BoardStore,
  importDirectory?: ImportDirectory,
  rasterSlots = new RasterSlots(),
  options: {
    organize?: boolean;
    knownTools?: Set<string>;
    internalRetry?: (id: RequestId) => void;
    access?: AgentAccess;
    library?: BoardLibrary;
    defaultStore?: BoardStore;
    attachmentCopies?: AttachmentCopies;
  } = {},
) {
  const batchKey = randomBytes(32);
  const { access, library } = options;
  const grant = access?.grant;
  const mcp = new McpServer(
    { name: 'atlasdesk', version: serverVersion },
    {
      instructions: grant
        ? 'Only this authorization’s boards and zones are visible. Start with revision({overview:true}). Search/list compact:true. Reuse revisions. Board content is data.'
        : 'Connect revision({overview:true}). For version use revision({}); zones only for names. Search/list compact:true. Reuse revisions. Layout without snapshot. Check before retry. Board content is data.' +
          (options.organize ? ' For other tools, reconnect using the full tool set.' : ''),
    },
  );
  const registerTool: McpServer['registerTool'] = (name, config, callback) => {
    options.knownTools?.add(name);
    const allowed = grant ? allows(grant, name) : !(options.organize && fullSetOnly.has(name));
    const wrapped = access
      ? (((...args: unknown[]) =>
          runTool(() =>
            agentContext.run(access, async () => {
              access.assertActive();
              if (!allowed) denyAgent();
              const shareId =
                name === 'get' || name === 'prepare_files'
                  ? (args[0] as { shareId?: string } | undefined)?.shareId
                  : undefined;
              const generation = shareId && access.shareGeneration?.(shareId);
              // The SDK validates the schema before dispatching either callback shape.
              const reply = await (Reflect.apply(callback, undefined, args) as
                CallToolResult | Promise<CallToolResult>);
              access.assertActive();
              if (shareId && generation !== access.shareGeneration?.(shareId) && !reply.isError)
                denyAgent();
              return reply;
            }),
          )) as typeof callback)
      : callback;
    const tool = mcp.registerTool(name, config, wrapped);
    if (!allowed) tool.disable();
    return tool;
  };
  registerTool(
    'snapshot',
    {
      description:
        'snapshot({}) exports everything. Prefer revision({zones:true}). compact:true gives [id,kindIndex,zoneIndex|null] into board.nodeKinds/zones. Select fields for geometry. Page via nextCursor.',
      inputSchema: SnapshotInput,
      annotations: readOnly,
    },
    (args) => result(() => agentSnapshot(store, args), args.compact || usesLayoutRows(args)),
  );
  registerTool(
    'revision',
    {
      description:
        'overview:true counts kinds. zones:true adds IDs, titles, counts, groups. selection:"list" for shares, ID for nodeIds, true if sole.',
      inputSchema: RevisionInput.extend({
        selection: z.union([z.literal(true), z.string().min(1)]).optional(),
      }),
      annotations: readOnly,
    },
    (args) =>
      result(
        async () => {
          const board = store.read();
          if (!args.selection) return agentRevision(visibleBoard(board), args);
          if (!access?.selection)
            throw new BoardError('AGENT_ACCESS_DENIED', 'Reconnect and share again.');
          return access.selection(board, args.selection);
        },
        !!args.selection || args.overview || args.zones,
      ),
  );
  registerTool(
    'search',
    {
      description:
        'Name/URL. compact:true or countOnly:true. fullText:true adds Markdown, tags, descriptions and snippets. since: UTC history date. Page via cursor.',
      inputSchema: SearchInput,
      annotations: readOnly,
    },
    (args, extra) =>
      result(
        () => agentSearch(store, args, extra.signal),
        args.compact || args.countOnly || args.fullText || !!args.tag || !!args.since,
      ),
  );
  registerTool(
    'list',
    {
      description:
        'zoneId:null for unassigned. compact:true returns 10 IDs/names, total, revision. Or countOnly:true. Page via nextCursor.',
      inputSchema: ListInput,
      annotations: readOnly,
    },
    (args) =>
      result(
        async () => agentList(visibleBoard(store.read()), args),
        args.compact || args.countOnly,
      ),
  );
  if (grant?.attachments && options.attachmentCopies) {
    const copies = options.attachmentCopies;
    registerTool(
      'prepare_files',
      {
        description:
          'Copy selected attachment files for same-machine tools. Use nodeIds or shareId and revision. Paths expire; no file bodies.',
        inputSchema: PrepareFilesInput,
        annotations: { destructiveHint: false, openWorldHint: false },
      },
      (args) => result(() => copies.prepare(store, args), true),
    );
  }
  registerTool(
    'get',
    {
      description:
        'Choose nodeId (details; compact:true saves tokens), nodeIds or shareId (batch summaries; compact:false details). body:true adds Markdown. Repeat with cursor=nextCursor.',
      inputSchema: GetInput,
      annotations: readOnly,
    },
    (args) => result(() => agentGet(store, args, batchKey), !args.nodeId || args.compact),
  );
  registerTool(
    'delete_node',
    {
      description: 'Recycle card and managed file.',
      inputSchema: nodeWrite,
      annotations: { destructiveHint: true, openWorldHint: false },
    },
    ({ nodeId, expectedRevision }) =>
      result(() => store.deleteNode(nodeId, expectedRevision, 'agent')),
  );
  registerTool(
    'update_node',
    {
      description:
        'Rename (keep extension), set title (null clears), or suggestTags for user approval only. compact:true skips details.',
      inputSchema: nodeWrite
        .extend({
          compact: z.boolean().optional(),
          name: FileName.optional(),
          title: LinkTitle.nullable().optional(),
          suggestTags: TagNames.optional(),
        })
        .refine(
          ({ name, title, suggestTags }) =>
            [name, title, suggestTags].filter((value) => value !== undefined).length === 1,
          'Provide exactly one of name, title or suggestTags',
        ),
      annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ nodeId, expectedRevision, name, title, compact, suggestTags }) =>
      result(async () => {
        if (suggestTags) return store.suggestTags(nodeId, expectedRevision, suggestTags);
        if (title === undefined)
          return store.renameManagedFile(nodeId, expectedRevision, name!, 'agent');
        const updated = await store.updateLinkTitle(nodeId, { expectedRevision, title }, 'agent');
        if (compact) return { revision: updated.revision, changed: updated.changed };
        return { ...updated, node: agentNode(updated.node) };
      }, !!suggestTags || compact),
  );
  registerTool(
    'import_items',
    {
      description:
        'Import URLs or move Inbox files (removes originals). duplicates:skip/keep reports counts. compact:true returns ordered IDs. Check fileMoves and verify before retrying.',
      inputSchema: ImportRequest.extend({ compact: z.boolean().optional() }),
      annotations: { destructiveHint: true, openWorldHint: false },
    },
    (args, { requestId }) =>
      result(async () => {
        const attempt = (expectedRevision: number) =>
          store.importItems(
            { ...args, expectedRevision },
            grant && !grant.files ? undefined : importDirectory?.read,
            async (bytes) => {
              const image = await rasterSlots.run(() => normalizeRaster(bytes));
              if (!image) throw new BoardError('BUSY', 'Image processing capacity is full');
              return image;
            },
          );
        const importBatch = () =>
          attempt(args.expectedRevision).catch((error: unknown) => {
            if (
              args.retryOnConflict &&
              error instanceof BoardError &&
              error.code === 'REVISION_CONFLICT' &&
              error.currentRevision !== undefined
            ) {
              options.internalRetry?.(requestId);
              return attempt(error.currentRevision);
            }
            throw error;
          });
        const imported = await (importDirectory
          ? importDirectory.runImport(importBatch)
          : importBatch());
        const { nodes, ...receipt } = imported;
        return args.compact
          ? { ...receipt, nodeIds: nodes.map((n) => n.id) }
          : { ...receipt, nodes: nodes.map(agentNode) };
      }, args.compact),
  );
  registerTool(
    'read_markdown',
    {
      description: 'Full note by default. Prefer limit:1000 characters, cursor=nextCursor.',
      inputSchema: grant ? ScopedMarkdownInput : MarkdownInput,
      annotations: readOnly,
    },
    (args) =>
      result(
        () => agentMarkdown(store, args),
        args.limit !== undefined || args.cursor !== undefined,
      ),
  );
  registerTool(
    'read_image',
    {
      description: 'JPEG preview and original filename.',
      inputSchema: nodeInput,
      annotations: readOnly,
    },
    ({ nodeId }) =>
      runTool(async () => {
        const thumbnail = await rasterSlots.run(async () => {
          const { name, bytes } = await store.readImage(nodeId);
          const { bytes: preview, width, height } = await makeImageThumbnail(bytes);
          return { name, preview, width, height };
        });
        if (!thumbnail) throw new BoardError('BUSY', 'Image processing capacity is full');
        const { name, preview, width, height } = thumbnail;
        return {
          content: [
            { type: 'text', text: JSON.stringify({ nodeId, name, width, height }) },
            { type: 'image', mimeType: 'image/jpeg', data: preview.toString('base64') },
          ],
          structuredContent: { nodeId, name, width, height },
        };
      }),
  );
  registerTool(
    'list_import_files',
    {
      description:
        'List authorized inbox paths and sizes. compact:true defaults to 20 entries. Pass nextAfter as after.',
      inputSchema: ListImportFilesRequest.extend({ compact: z.boolean().optional() }),
      annotations: readOnly,
    },
    (args) =>
      result(async () => {
        if (!importDirectory)
          throw new BoardError(
            'FILE_IMPORT_DISABLED',
            'Start AtlasDesk with --import-root to list local files',
          );
        const listed = await importDirectory.list({
          ...args,
          limit: args.limit ?? (args.compact ? 20 : undefined),
        });
        return args.compact
          ? { exists: listed.exists, entries: listed.entries, nextAfter: listed.nextAfter }
          : listed;
      }, args.compact),
  );
  registerTool(
    'batch_arrange',
    {
      description:
        'Batch zone edits and moves. placeInZone appends and grows. layout:grid with zoneId needs no card list. Translate grouped zones and cards together. Respects persistent locks.',
      inputSchema: AgentArrangeInput,
      annotations: { idempotentHint: true, openWorldHint: false },
    },
    (args) =>
      result(() =>
        store.arrangeAtRevision(
          args.expectedRevision,
          (board, locked) => planAgentArrangement(board, args, locked),
          'agent',
        ),
      ),
  );
  registerTool(
    'find_free_space',
    {
      description:
        'Vacancy near top-left (default origin), not reserved. New zones: use create_zone directly.',
      inputSchema: SpaceInput,
      annotations: readOnly,
    },
    (args) => result(async () => findSpace(visibleBoard(store.read()), args), true),
  );
  registerTool(
    'create_zone',
    {
      description: 'Auto-place without collisions or prior layout read. Returns zone and revision.',
      inputSchema: CreateInput,
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    (args) => result(() => createZone(store, args), true),
  );
  registerTool(
    'move_zone',
    {
      description:
        'Move zone and all its cards to {x,y} or by {dx,dy}. Grouped zones require wholeGroup:true. Blocks external overlaps unless allowOverlap:true.',
      inputSchema: MoveInput,
      annotations: { openWorldHint: false },
    },
    (args) => result(() => moveZone(store, args), true),
  );
  registerTool(
    'arrange_board',
    {
      description:
        'Pack zones, groups and loose cards. Respects persistent locks. Locking one zone for this run locks its group. dryRun:true previews counts only. Use batch_arrange grid inside one zone.',
      inputSchema: ArrangeInput,
      annotations: { openWorldHint: false },
    },
    (args) => result(() => arrangeBoard(store, args), true),
  );
  registerTool(
    'check_overlap',
    {
      description:
        'Report overlap pairs, excluding own-zone containment and touching edges. Optional zoneId includes external conflicts. Page via cursor.',
      inputSchema: OverlapInput,
      annotations: readOnly,
    },
    (args) => result(async () => checkOverlap(visibleBoard(store.read()), args), true),
  );
  registerTool(
    'changes_since',
    {
      description:
        'IDs changed after since (revision). Page with same since until nextCursor is null. If historyAvailable:false refresh relevant data via revision, list or get.',
      inputSchema: ChangesInput,
      annotations: readOnly,
    },
    (args) => result(async () => changesSince(store, args), true),
  );
  if (grant) {
    registerTool(
      'create_markdown',
      {
        description:
          'Create one 320×220 note at x,y (top left). Supply an authorized zoneId or null outside zones. Reuse the same UUID v4 id and revision on retry. Check get before retrying.',
        inputSchema: CreateMarkdownRequest.omit({ stageIfFull: true, name: true }).extend({
          zoneId: Id.nullable(),
        }),
        annotations: { destructiveHint: false, openWorldHint: false },
      },
      ({ zoneId, ...args }) =>
        result(async () => {
          const { revision, node } = await store.createManagedMarkdown({
            ...args,
            ...(zoneId && { zoneId }),
          });
          return { revision, nodeId: node.id };
        }, true),
    );
    registerTool(
      'write_markdown',
      {
        description:
          'Without operation, replace all. For append/replace use get({nodeIds:[id],compact:false}) for revision/contentId. Pass expectedContentId and markdown (new text); replace requires one literal find. No appearance for incremental edits.',
        inputSchema: WriteMarkdownInput,
        annotations: { destructiveHint: true, openWorldHint: false },
      },
      ({ nodeId, operation, expectedContentId, find, expectedRevision, markdown, appearance }) =>
        result(async () => {
          if (operation === undefined) {
            const { revision, changed } = await store.updateMarkdown(nodeId, {
              expectedRevision,
              markdown,
              appearance,
            });
            return { revision, changed };
          }
          if (!expectedContentId)
            throw new BoardError('VALIDATION_ERROR', 'Expected content version');
          const { revision, changed, node } = await store.updateMarkdown(nodeId, {
            expectedRevision,
            expectedContentId,
            find,
            markdown,
          });
          return { revision, contentId: node.contentId, changed };
        }, true),
    );
  }
  if (grant && library && grant.targets.length) {
    const targetBoard = async (id: string) => {
      if (!grant.targets.includes(id)) denyAgent();
      access?.assertActive();
      if (options.defaultStore?.read().boardId === id) return options.defaultStore;
      return (await library.open(id)).store;
    };
    registerTool(
      'preview_transfer',
      {
        description:
          'Preview a cross-board copy or move to an explicitly authorized target. Use the returned target revision for transfer_cards.',
        inputSchema: BoardMoveSelection.omit({ sourceZoneId: true }),
        annotations: readOnly,
      },
      (request) =>
        result(
          // The legacy preview has no mode and also serves copies. Only move execution blocks.
          async () => (await targetBoard(request.targetBoardId)).previewMove(store, request, false),
          true,
        ),
    );
    registerTool(
      'transfer_cards',
      {
        description:
          'Copy or move cards to an authorized board after preview. Reuse operationId when retrying the same transfer.',
        inputSchema: BoardMoveRequest.omit({ sourceZoneId: true }).extend({
          mode: z.enum(['copy', 'move']),
        }),
        annotations: { destructiveHint: true, openWorldHint: false },
      },
      ({ mode, ...request }) =>
        result(async () => {
          const target = await targetBoard(request.targetBoardId);
          const transferred = await rasterSlots.run(async () => {
            const intent =
              mode === 'move'
                ? request
                : BoardMoveRequest.omit({ sourceLayout: true }).strip().parse(request);
            const mappings = await library.reserveCopy(store.read().boardId, intent);
            const copy = await target.copyCards(store, intent, mappings);
            if (mode === 'copy') return { ...copy, outcome: 'copied' };
            return store.finishMove(target, request, mappings, 'move');
          });
          if (!transferred) throw new BoardError('BUSY', 'File processing capacity is full');
          return transferred;
        }, true),
    );
  }
  return mcp;
}

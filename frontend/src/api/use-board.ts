import {
  TAGS_PATH,
  PageCopy,
  PAGE_COPY_SUFFIX,
  type PageCopyRequest,
  ReferenceIndex,
  REFERENCES_PATH,
  MaterialHealth,
  MATERIAL_HEALTH_PATH,
  LinkCheck,
  TagSuggestions,
  type TagRequest,
  type LinkBatch,
  ARRANGE_PATH,
  ZONE_GROUPS_PATH,
  SELECTION_PATH,
  REGION_SETTINGS_PATH,
  zoneLayout,
  RETRY_ICONS_PATH,
  ASSETS_PATH,
  BOARD_PATH,
  BOARD_SEARCH_PATH,
  BoardSearchResult,
  type SearchFilters,
  BoardState,
  CREATE_MANAGED_FILE_PATH,
  CREATE_MARKDOWN_PATH,
  CREATE_LINK_PATH,
  ManagedFileMutationResult,
  IconRetryResult,
  LinkMutationResult,
  LinkPreviewResult,
  MarkdownContent,
  MarkdownCardPreview,
  MarkdownMutationResult,
  MutationResult,
  NODES_PATH,
  OPERATION_HISTORY_PATH,
  OperationHistoryResponse,
  TRASH_PATH,
  TrashResponse,
  NOTE_VERSIONS_SUFFIX,
  NoteVersionsResponse,
  NoteVersion,
  type ApplyHistoryRequest,
  type TrashActionRequest,
  type BatchArrangeRequest,
  type CardSelection,
  type SelectionMutation,
  type AttachmentMeta,
  type CreateMarkdownRequest,
  type CreateLinkRequest,
  type UpdateLinkTitleRequest,
  type RenameManagedFileRequest,
  type UpdateMarkdownRequest,
  type PreviewOutcome,
  type ZoneGroupRequest,
  type RegionSettingsRequest,
} from '@atlasdesk/shared';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { localHeaders } from './local-headers.js';
import { beginWrite } from '../desktop-close.js';
import { PreviewImageCache } from './preview-image-cache.js';

export type SaveResult =
  | { kind: 'saved'; revision: number; outcome?: PreviewOutcome; stagedForZoneId?: string }
  | { kind: 'conflict'; revision: number }
  | {
      kind: 'failed';
      message: string;
      code?: 'UNDO_CONFLICT' | 'TRASH_ZONE_MISSING' | 'TRASH_FILENAME_CONFLICT';
    };

export interface NoteActions {
  loadMarkdown: (id: string, contentId: string, signal?: AbortSignal) => Promise<MarkdownContent>;
  createMarkdown: (request: CreateMarkdownRequest) => Promise<SaveResult>;
  updateMarkdown: (id: string, request: UpdateMarkdownRequest) => Promise<SaveResult>;
  deleteNode: (id: string, expectedRevision: number) => Promise<SaveResult>;
  loadNoteVersions: (id: string, signal: AbortSignal) => Promise<NoteVersionsResponse>;
  loadNoteVersion: (id: string, version: string, signal: AbortSignal) => Promise<NoteVersion>;
  restoreNoteVersion: (
    id: string,
    version: string,
    expectedRevision: number,
  ) => Promise<SaveResult>;
}

export interface BoardActions extends NoteActions {
  updateTags: (request: TagRequest) => Promise<SaveResult>;
  tagSuggestions: (signal: AbortSignal) => Promise<TagSuggestions>;
  loadHistory: (signal: AbortSignal) => Promise<OperationHistoryResponse>;
  applyHistory: (request: ApplyHistoryRequest) => Promise<SaveResult>;
  loadTrash: (offset: number, signal: AbortSignal) => Promise<TrashResponse>;
  applyTrash: (id: string, request: TrashActionRequest) => Promise<SaveResult>;
  saveArrangement: (request: BatchArrangeRequest) => Promise<SaveResult>;
  mutateSelection: (request: SelectionMutation) => Promise<SaveResult>;
  exportSelection: (request: CardSelection) => Promise<{ directory: string; count: number }>;
  openSelection: (request: CardSelection) => Promise<{ opened: number; failed: string[] }>;
  updateZoneGroups: (request: ZoneGroupRequest) => Promise<SaveResult>;
  updateRegionSettings: (request: RegionSettingsRequest) => Promise<SaveResult>;
  revealInbox: (path: string) => Promise<void>;
  pageCopy: (id: string, signal: AbortSignal, body?: PageCopyRequest) => Promise<PageCopy>;
  references: (id: string, signal: AbortSignal) => Promise<ReferenceIndex>;
  inspectMaterials: (signal: AbortSignal) => Promise<MaterialHealth>;
  checkLink: (nodeId: string, expectedRevision: number, signal: AbortSignal) => Promise<LinkCheck>;
  searchBoard: (
    query: string,
    signal: AbortSignal,
    filters: SearchFilters,
    offset: number,
  ) => Promise<BoardSearchResult>;
  loadAsset: (id: string, signal: AbortSignal) => Promise<Blob>;
  loadAttachmentPreview: (id: string, assetId: string, signal: AbortSignal) => Promise<Blob | null>;
  loadMarkdownPreview: (id: string, signal: AbortSignal) => Promise<MarkdownCardPreview>;
  revealFile: (id: string) => Promise<string>;
  openManagedFile: (id: string) => Promise<void>;
  renameManagedFile: (id: string, request: RenameManagedFileRequest) => Promise<SaveResult>;
  importManagedFile: (meta: AttachmentMeta, file: File) => Promise<SaveResult>;
  importLinks: (request: LinkBatch) => Promise<SaveResult>;
  createLink: (request: CreateLinkRequest) => Promise<SaveResult>;
  updateLinkTitle: (id: string, request: UpdateLinkTitleRequest) => Promise<SaveResult>;
  refreshLink: (id: string, expectedRevision: number, requested?: true) => Promise<SaveResult>;
  retryIcons: () => Promise<ReturnType<typeof IconRetryResult.parse>>;
}

type Connection = 'connecting' | 'ready' | 'unavailable';
const refreshInterval = 750;

function noteVersionsPath(id: string) {
  return `${NODES_PATH}/${id}${NOTE_VERSIONS_SUFFIX}`;
}

export function useBoard(token: string, onExpired: () => void, selectedBoardId: string) {
  const [board, setBoard] = useState<BoardState | null>(null);
  const [connection, setConnection] = useState<Connection>('connecting');
  const refresh = useRef<() => void>(() => undefined);
  const minimumRevision = useRef(0);
  const writing = useRef(false);
  const notes = useRef(new Map<string, MarkdownContent>());
  const { images, headers: previewHeaders } = useMemo(
    () => ({ images: new PreviewImageCache(), headers: localHeaders(token, selectedBoardId) }),
    [token, selectedBoardId],
  );
  useEffect(() => () => images.clear(), [images]);

  useEffect(() => {
    const controller = new AbortController();
    let etag: string | null = null;
    let revision = -1;
    let boardId: string | undefined;
    let delay = refreshInterval;
    let timeout: number | undefined;
    let inFlight = false;
    let needsRefresh = false;

    async function poll() {
      window.clearTimeout(timeout);
      if (controller.signal.aborted || document.hidden) return;
      if (inFlight) {
        needsRefresh = true;
        return;
      }
      inFlight = true;
      try {
        const headers = localHeaders(token, selectedBoardId);
        if (etag) headers.set('If-None-Match', etag);
        const response = await fetch(BOARD_PATH, {
          headers,
          cache: 'no-store',
          signal: controller.signal,
        });
        if (response.status === 401) {
          controller.abort();
          onExpired();
          return;
        }
        if (response.status !== 304) {
          if (!response.ok) throw new Error('Board unavailable');
          const next = BoardState.parse(await response.json());
          if (controller.signal.aborted) return;
          if (
            boardId === next.boardId &&
            next.revision < Math.max(minimumRevision.current, revision)
          )
            return;
          boardId = next.boardId;
          revision = next.revision;
          etag = response.headers.get('ETag');
          setBoard(next);
        }
        if (controller.signal.aborted) return;
        delay = refreshInterval;
        setConnection('ready');
      } catch {
        if (!controller.signal.aborted) {
          delay = Math.min(delay * 2, 8_000);
          setConnection('unavailable');
        }
      } finally {
        inFlight = false;
        if (!controller.signal.aborted && !document.hidden) {
          const nextDelay = needsRefresh ? 0 : delay;
          needsRefresh = false;
          timeout = window.setTimeout(kick, nextDelay);
        }
      }
    }

    const kick = () => {
      void poll();
    };
    refresh.current = kick;
    document.addEventListener('visibilitychange', kick);
    kick();
    return () => {
      controller.abort();
      window.clearTimeout(timeout);
      document.removeEventListener('visibilitychange', kick);
    };
  }, [token, onExpired, selectedBoardId]);

  const loadMarkdown = useCallback(
    async (id: string, contentId: string, signal?: AbortSignal) => {
      const cached = notes.current.get(contentId);
      if (cached) return cached;
      const response = await fetch(`${NODES_PATH}/${id}/markdown`, {
        headers: localHeaders(token, selectedBoardId),
        cache: 'no-store',
        signal,
      });
      if (response.status === 401 && !signal?.aborted) onExpired();
      if (response.status === 404) refresh.current();
      if (!response.ok) throw new Error('Could not load Markdown');
      const content = MarkdownContent.parse(await response.json());
      if (!signal?.aborted) {
        const oldest = notes.current.keys().next().value;
        if (notes.current.size >= 64 && oldest) notes.current.delete(oldest);
        notes.current.set(content.contentId, content);
        if (content.contentId !== contentId) refresh.current();
      }
      return content;
    },
    [token, onExpired, selectedBoardId],
  );

  const loadAsset = useCallback(
    async (id: string, signal: AbortSignal) => {
      const path = `${ASSETS_PATH}/${id}?view=canvas`;
      const blob = await images.read(path, signal, async (requestSignal) => {
        const response = await fetch(path, {
          headers: previewHeaders,
          cache: 'no-store',
          signal: requestSignal,
        });
        if (response.status === 401 && !requestSignal.aborted) onExpired();
        if (response.status === 404 && !requestSignal.aborted) refresh.current();
        if (!response.ok) throw new Error('Could not load local asset');
        return response.blob();
      });
      if (!blob) throw new Error('Could not load local asset');
      return blob;
    },
    [images, onExpired, previewHeaders],
  );

  const loadAttachmentPreview = useCallback(
    async (id: string, assetId: string, signal: AbortSignal) => {
      const path = `${NODES_PATH}/${id}/file-preview/${assetId}`;
      return images.read(path, signal, async (requestSignal) => {
        const response = await fetch(path, {
          headers: previewHeaders,
          signal: requestSignal,
        });
        if (response.status === 401 && !requestSignal.aborted) onExpired();
        if (response.status === 204) return null;
        if (!response.ok) throw new Error('Could not load attachment preview');
        return response.blob();
      });
    },
    [images, onExpired, previewHeaders],
  );

  const loadMarkdownPreview = useCallback(
    async (id: string, signal: AbortSignal) => {
      const response = await fetch(`${NODES_PATH}/${id}/markdown-preview`, {
        headers: localHeaders(token, selectedBoardId),
        signal,
      });
      if (response.status === 401 && !signal.aborted) onExpired();
      if (!response.ok) throw new Error('Could not load note preview');
      return MarkdownCardPreview.parse(await response.json());
    },
    [token, onExpired, selectedBoardId],
  );

  const pageCopy = useCallback(
    async (id: string, signal: AbortSignal, body?: PageCopyRequest) => {
      const headers = localHeaders(token, selectedBoardId);
      if (body) headers.set('Content-Type', 'application/json');
      const response = await fetch(NODES_PATH + '/' + id + PAGE_COPY_SUFFIX, {
        headers,
        signal,
        cache: 'no-store',
        method: body ? 'POST' : 'GET',
        body: body ? JSON.stringify(body) : undefined,
      });
      if (response.status === 401 && !signal.aborted) onExpired();
      if (!response.ok)
        throw new Error(
          response.status === 409
            ? '画布或副本有变化，请重新打开。'
            : '无法读取或保存副本，请检查网页或文件后重试。',
        );
      return PageCopy.parse(await response.json());
    },
    [token, selectedBoardId, onExpired],
  );
  const references = useCallback(
    async (id: string, signal: AbortSignal) => {
      const response = await fetch(REFERENCES_PATH, {
        headers: localHeaders(token, id),
        cache: 'no-store',
        signal,
      });
      if (response.status === 401 && !signal.aborted) onExpired();
      if (!response.ok) throw new Error('Cannot load references');
      const result = ReferenceIndex.parse(await response.json());
      if (result.boardId !== id) throw new Error('Unexpected board');
      return result;
    },
    [token, onExpired],
  );
  const healthRequest = useCallback(
    async (signal: AbortSignal, body?: { nodeId: string; expectedRevision: number }) => {
      const headers = localHeaders(token, selectedBoardId);
      if (body) headers.set('Content-Type', 'application/json');
      const response = await fetch(MATERIAL_HEALTH_PATH, {
        headers,
        method: body ? 'POST' : 'GET',
        body: body ? JSON.stringify(body) : undefined,
        cache: 'no-store',
        signal,
      });
      if (response.status === 401 && !signal.aborted) onExpired();
      if (!response.ok) throw new Error('Unable to inspect materials');
      return response.json() as Promise<unknown>;
    },
    [token, selectedBoardId, onExpired],
  );
  const inspectMaterials = useCallback(
    async (signal: AbortSignal) => MaterialHealth.parse(await healthRequest(signal)),
    [healthRequest],
  );
  const checkLink = useCallback(
    async (nodeId: string, expectedRevision: number, signal: AbortSignal) =>
      LinkCheck.parse(await healthRequest(signal, { nodeId, expectedRevision })),
    [healthRequest],
  );

  const searchBoard = useCallback(
    async (query: string, signal: AbortSignal, filters: SearchFilters, offset: number) => {
      const response = await fetch(
        `${BOARD_SEARCH_PATH}?${new URLSearchParams({ q: query, ...filters, offset: String(offset) })}`,
        {
          headers: localHeaders(token, selectedBoardId),
          cache: 'no-store',
          signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
        },
      );
      if (response.status === 401 && !signal.aborted) onExpired();
      if (!response.ok) throw new Error('Could not search board');
      return BoardSearchResult.parse(await response.json());
    },
    [token, onExpired, selectedBoardId],
  );

  const revealFile = useCallback(
    async (id: string) => {
      try {
        const response = await fetch(`${NODES_PATH}/${id}/reveal-file`, {
          method: 'POST',
          headers: localHeaders(token, selectedBoardId),
          signal: AbortSignal.timeout(8500),
        });
        if (response.status === 204) return '';
        if (response.status === 401) {
          onExpired();
          return '连接已失效，请重新连接画布。';
        }
        if (response.status === 404) return '找不到原文件，文件可能已移走或删除。';
        if (response.ok) {
          const { action, foreground } = await response.json();
          if (action === 'folder')
            return foreground
              ? '文件路径太长，已打开所在文件夹，未选中文件。'
              : '文件路径太长，已请求打开所在文件夹。未看到窗口时，请查看任务栏。';
          if (action === 'file' && foreground === false)
            return '已请求定位文件。未看到资源管理器窗口时，请查看任务栏。';
        }
        return '未能打开资源管理器，请重试。';
      } catch {
        return '未收到文件定位结果，请重试。';
      }
    },
    [token, onExpired, selectedBoardId],
  );

  async function mutate(
    path: string,
    method: 'POST' | 'PUT' | 'DELETE',
    body: object,
    schema: {
      parse: (data: unknown) => {
        revision: number;
        outcome?: PreviewOutcome;
        stagedForZoneId?: string;
      };
    } = MutationResult,
  ): Promise<SaveResult> {
    if (writing.current) return { kind: 'failed', message: '已有写入正在保存，请稍后重试。' };
    writing.current = true;
    const finish = beginWrite();
    try {
      const multipart = body instanceof FormData;
      const headers = localHeaders(token, selectedBoardId);
      if (!multipart) headers.set('Content-Type', 'application/json');
      const response = await fetch(path, {
        method,
        headers,
        body: multipart ? body : JSON.stringify(body),
      });
      if (response.status === 401) {
        onExpired();
        return { kind: 'failed', message: '本机凭据已失效。' };
      }
      if (response.status === 409) {
        const body = (await response.json()) as {
          error?: { code?: unknown; currentRevision?: unknown };
        };
        if (body.error?.code === 'ID_EXISTS')
          return { kind: 'failed', message: '该节点 ID 已存在，请核对画布。' };
        if (body.error?.code === 'ZONE_GROUP_CONFLICT')
          return { kind: 'failed', message: '编组或区内卡片已有变化，请核对当前分区后重试。' };
        if (body.error?.code === 'REGION_LOCKED')
          return { kind: 'failed', message: '分区或编组已持久锁定，请解锁后重试。' };
        if (body.error?.code === 'UNDO_CONFLICT')
          return {
            kind: 'failed',
            code: 'UNDO_CONFLICT',
            message: '受影响的对象或位置已有变化，已保留当前画布。',
          };
        if (body.error?.code === 'UNDO_UNAVAILABLE')
          return { kind: 'failed', message: '没有可执行的历史操作。' };
        if (body.error?.code === 'TRASH_ZONE_MISSING')
          return {
            kind: 'failed',
            code: body.error.code,
            message: '原分区已删除。可以按原坐标恢复为散卡。',
          };
        if (body.error?.code === 'TRASH_FILENAME_CONFLICT')
          return {
            kind: 'failed',
            code: body.error.code,
            message: '原文件名已被占用。请输入新的文件名并保留扩展名。',
          };
        const revision = body.error?.currentRevision;
        if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) {
          throw new Error('Invalid conflict response');
        }
        minimumRevision.current = Math.max(minimumRevision.current, revision);
        return { kind: 'conflict', revision };
      }
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as {
          error?: { code?: string };
        } | null;
        if (body?.error?.code === 'BOARD_LIMIT_EXCEEDED')
          return { kind: 'failed', message: '当前画布已达到容量上限，请移除部分卡片或切换画布。' };
        if (body?.error?.code === 'ZONE_NO_SPACE')
          return {
            kind: 'failed',
            message: '分区已没有安全空位。请先收紧卡片或手动调整分区边界。',
          };
        if (response.status === 422 && path === TAGS_PATH)
          return {
            kind: 'failed',
            message: '请检查名称、筛选条件和容量，标签或筛选名称不能重复。',
          };
        if (response.status === 422 && path.startsWith(`${TRASH_PATH}/`))
          return { kind: 'failed', message: '请使用有效的文件名并保留原扩展名。' };
        if (response.status === 413)
          return {
            kind: 'failed',
            message: multipart ? '文件超过该格式的大小限制。' : '便签超过 128 KiB。',
          };
        if (multipart && (response.status === 415 || response.status === 422))
          return { kind: 'failed', message: '无法导入文件，请核对文件名和格式。' };
        return { kind: 'failed', message: '未收到保存确认，请核对画布后再试。' };
      }
      const result = schema.parse(await response.json());
      minimumRevision.current = Math.max(minimumRevision.current, result.revision);
      return {
        kind: 'saved',
        revision: result.revision,
        outcome: result.outcome,
        ...(result.stagedForZoneId && { stagedForZoneId: result.stagedForZoneId }),
      };
    } catch {
      return { kind: 'failed', message: '与本机服务通信失败，请核对画布后再试。' };
    } finally {
      writing.current = false;
      finish();
      refresh.current();
    }
  }

  function upload(meta: AttachmentMeta, file: File) {
    const form = new FormData();
    form.append('meta', JSON.stringify(meta));
    form.append('file', file, 'upload');
    return form;
  }

  const readBoardData = useCallback(
    async <T>(path: string, schema: { parse: (value: unknown) => T }, signal: AbortSignal) => {
      const response = await fetch(path, {
        headers: localHeaders(token, selectedBoardId),
        signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      });
      if (response.status === 401 && !signal.aborted) onExpired();
      if (!response.ok) throw new Error('Could not load board data');
      return schema.parse(await response.json());
    },
    [onExpired, selectedBoardId, token],
  );
  const loadHistory = useCallback(
    (signal: AbortSignal) =>
      readBoardData(OPERATION_HISTORY_PATH, OperationHistoryResponse, signal),
    [readBoardData],
  );

  async function selectionOutput<T>(action: 'export' | 'open', request: CardSelection) {
    const headers = localHeaders(token, selectedBoardId);
    headers.set('Content-Type', 'application/json');
    const response = await fetch(`${SELECTION_PATH}/${action}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        expectedRevision: request.expectedRevision,
        nodeIds: request.nodeIds,
      }),
    });
    if (response.status === 401) onExpired();
    if (response.status === 409) throw new Error('画布已更新或文件已变化，请重新核对选区。');
    if (!response.ok)
      throw new Error(
        action === 'export' ? '无法导出选区，请检查文件是否仍能读取。' : '无法打开选区。',
      );
    return (await response.json()) as T;
  }
  const loadTrash = useCallback(
    (offset: number, signal: AbortSignal) =>
      readBoardData(`${TRASH_PATH}?offset=${offset}`, TrashResponse, signal),
    [readBoardData],
  );
  const loadNoteVersions = useCallback(
    (id: string, signal: AbortSignal) =>
      readBoardData(noteVersionsPath(id), NoteVersionsResponse, signal),
    [readBoardData],
  );
  const loadNoteVersion = useCallback(
    (id: string, version: string, signal: AbortSignal) =>
      readBoardData(`${noteVersionsPath(id)}/${version}`, NoteVersion, signal),
    [readBoardData],
  );

  const actions: BoardActions = {
    loadHistory,
    applyHistory: (request) => mutate(OPERATION_HISTORY_PATH, 'POST', request),
    updateTags: (request) => mutate(TAGS_PATH, 'POST', request),
    tagSuggestions: async (signal) => {
      const response = await fetch(TAGS_PATH, {
        signal,
        headers: localHeaders(token, selectedBoardId),
        cache: 'no-store',
      });
      if (response.status === 401) onExpired();
      if (!response.ok) throw new Error('Tag suggestions unavailable');
      return TagSuggestions.parse(await response.json());
    },
    mutateSelection: (request) => mutate(SELECTION_PATH, 'POST', request),
    exportSelection: (request) => selectionOutput('export', request),
    openSelection: (request) => selectionOutput('open', request),
    loadTrash,
    applyTrash: (id, request) => mutate(`${TRASH_PATH}/${id}`, 'POST', request),
    loadNoteVersions,
    loadNoteVersion,
    restoreNoteVersion: (id, version, expectedRevision) =>
      mutate(
        `${noteVersionsPath(id)}/${version}`,
        'POST',
        { expectedRevision },
        MarkdownMutationResult,
      ),
    saveArrangement: (request) =>
      mutate(ARRANGE_PATH, 'POST', {
        ...request,
        zoneOps: request.zoneOps.map((op) =>
          op.op === 'upsert' ? { op: 'upsert', zone: zoneLayout(op.zone) } : op,
        ),
      }),
    updateZoneGroups: (request) => mutate(ZONE_GROUPS_PATH, 'POST', request),
    updateRegionSettings: (request) => mutate(REGION_SETTINGS_PATH, 'POST', request),
    revealInbox: async (path) => {
      const headers = localHeaders(token, selectedBoardId);
      headers.set('Content-Type', 'application/json');
      const response = await fetch(`${MATERIAL_HEALTH_PATH}/reveal`, {
        headers,
        method: 'POST',
        body: JSON.stringify({ path }),
        signal: AbortSignal.timeout(8000),
      });
      if (response.status === 401) onExpired();
      if (!response.ok) throw new Error('Could not reveal inbox file');
    },
    pageCopy,
    references,
    inspectMaterials,
    checkLink,
    searchBoard,
    loadMarkdown,
    loadAsset,
    loadAttachmentPreview,
    loadMarkdownPreview,
    retryIcons: async () => {
      const response = await fetch(RETRY_ICONS_PATH, {
        method: 'POST',
        headers: localHeaders(token, selectedBoardId),
        signal: AbortSignal.timeout(8000),
      });
      if (response.status === 401) onExpired();
      if (!response.ok) throw new Error('Could not queue missing website icons');
      return IconRetryResult.parse(await response.json());
    },
    revealFile,
    openManagedFile: async (id) => {
      const response = await fetch(`${NODES_PATH}/${id}/open-file`, {
        method: 'POST',
        headers: localHeaders(token, selectedBoardId),
        signal: AbortSignal.timeout(15000),
      });
      if (response.status === 401) onExpired();
      if (!response.ok) throw new Error('Could not open managed file');
      refresh.current();
    },
    renameManagedFile: (id, request) => mutate(`${NODES_PATH}/${id}/filename`, 'PUT', request),
    importManagedFile: (meta, file) =>
      mutate(CREATE_MANAGED_FILE_PATH, 'POST', upload(meta, file), ManagedFileMutationResult),
    importLinks: (request) => mutate(`${CREATE_LINK_PATH}/batch`, 'POST', request),
    createLink: (request) => mutate(CREATE_LINK_PATH, 'POST', request, LinkMutationResult),
    updateLinkTitle: (id, request) =>
      mutate(`${NODES_PATH}/${id}/link-title`, 'PUT', request, LinkMutationResult),
    refreshLink: (id, expectedRevision, requested) =>
      mutate(
        `${NODES_PATH}/${id}/refresh-preview`,
        'POST',
        { expectedRevision, requested },
        LinkPreviewResult,
      ),
    createMarkdown: (request) =>
      mutate(CREATE_MARKDOWN_PATH, 'POST', request, MarkdownMutationResult),
    updateMarkdown: (id, request) =>
      mutate(`${NODES_PATH}/${id}/markdown`, 'PUT', request, MarkdownMutationResult),
    deleteNode: (id, expectedRevision) =>
      mutate(`${NODES_PATH}/${id}`, 'DELETE', { expectedRevision }),
  };
  return { board, connection, actions };
}

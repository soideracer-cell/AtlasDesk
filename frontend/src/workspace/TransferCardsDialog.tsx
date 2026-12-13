import {
  BOARD_COPY_PATH,
  BOARD_MOVE_PATH,
  BOARD_PATH,
  BoardCopyPreview,
  BoardCopyRequest,
  BoardCopyResult,
  BoardMovePreview,
  BoardMoveRequest,
  BoardMoveResult,
  PendingBoardMoves,
  BoardState,
  enclosingRect,
  fileDisplayName,
  intersects,
  markdownFileName,
  MAX_COPY_CARDS,
  lockedZoneIds,
  type BoardCopySelection,
  type BoardMoveSelection,
  type BoardSummary,
  type CanvasNode,
} from '@atlasdesk/shared';
import { useEffect, useMemo, useRef, useState } from 'react';
import { localHeaders } from '../api/local-headers.js';
import { beginWrite } from '../desktop-close.js';

function cardLabel(node: CanvasNode) {
  if (node.kind === 'markdown') return markdownFileName(node);
  if (node.kind === 'link') return node.title ?? node.url;
  return fileDisplayName(node);
}

const errors: Record<string, string> = {
  REGION_LOCKED: '分区已锁定，请先解锁或调整选择。',
  REVISION_CONFLICT: '源或目标画布已更新，请重新预览。',
  BOARD_LIMIT_EXCEEDED: '目标画布容量不足。',
  ZONE_NO_SPACE: '目标位置没有足够空位，可选择另一个分区或画布空白处。',
  NOT_FOUND: '卡片、目标画布或分区已移除，请重新选择。',
  COPY_EDITS_PENDING: '有尚未回存的编辑副本，请处理后重试，或在预览时确认使用已保存版本。',
  COPY_CONFLICT: '该操作已绑定到另一份请求，请重新预览。',
  PAYLOAD_TOO_LARGE: '本次涉及的文件超过 100 MiB，可分批处理。',
  MOVE_PAGE_COPY_BLOCKED: '离线正文和截图不会随卡片转移。请保留源卡，改用「复制到画布」。',
  MOVE_COMPACTION_BLOCKED: '源分区暂时无法收紧。可先整理源分区，或选择保留空位。',
  MOVE_SOURCE_CHANGED: '源画布已更新，请核对卡片。',
  MOVE_TARGET_CHANGED: '目标画布已更新。请核对两边卡片。',
  MOVE_TARGET_NOT_SAVED: '尚未找到目标的保存回执，请重试原操作。',
};

class CopyError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

type PendingTransfer = {
  request: BoardCopyRequest | BoardMoveRequest;
  targetSaved: boolean;
  disposition: 'move' | 'copy';
};

function pendingRequest(key: string, mode: 'copy' | 'move'): PendingTransfer | null {
  try {
    const stored = JSON.parse(localStorage.getItem(key) ?? 'null') as {
      request?: unknown;
      targetSaved?: unknown;
      disposition?: unknown;
    } | null;
    const value = (mode === 'move' ? BoardMoveRequest : BoardCopyRequest).safeParse(
      stored?.request ?? stored,
    );
    return value.success
      ? {
          request: value.data,
          targetSaved: mode === 'move' && stored?.targetSaved === true,
          disposition: stored?.disposition === 'copy' ? 'copy' : 'move',
        }
      : null;
  } catch {
    return null;
  }
}

function rememberRequest(key: string, request: PendingTransfer | null) {
  try {
    if (request) localStorage.setItem(key, JSON.stringify(request));
    else localStorage.removeItem(key);
  } catch {
    /* The dialog can still retry within this session. */
  }
}

function PlacementPreview({
  plan,
  target,
  labels,
}: {
  plan: BoardCopyPreview;
  target: BoardState | null;
  labels: Map<string, string>;
}) {
  const first = plan.targetZone ?? plan.placements[0];
  if (!first) return null;
  const bounds = enclosingRect(first, plan.placements);
  const frame = {
    x: bounds.x - 20,
    y: bounds.y - 20,
    width: bounds.width + 40,
    height: bounds.height + 40,
  };
  const occupied =
    target?.revision === plan.targetRevision
      ? target.nodes.filter((node) => intersects(frame, node))
      : [];
  return (
    <svg
      className="copy-placement-preview"
      role="img"
      aria-label="目标落位预览"
      viewBox={`${frame.x} ${frame.y} ${frame.width} ${frame.height}`}
    >
      {plan.targetZone && (
        <rect
          className="copy-preview-zone"
          x={plan.targetZone.x}
          y={plan.targetZone.y}
          width={plan.targetZone.width}
          height={plan.targetZone.height}
        />
      )}
      {occupied.map(({ id, x, y, width, height }) => (
        <rect
          className="copy-preview-occupied"
          key={id}
          x={x}
          y={y}
          width={width}
          height={height}
        />
      ))}
      {plan.placements.map(({ sourceNodeId, x, y, width, height }) => (
        <rect
          className="copy-preview-card"
          key={sourceNodeId}
          x={x}
          y={y}
          width={width}
          height={height}
          rx={3}
        >
          <title>{labels.get(sourceNodeId)}</title>
        </rect>
      ))}
    </svg>
  );
}

export default function TransferCardsDialog({
  mode,
  initialIds,
  sourceZoneId,
  board,
  boards,
  token,
  onExpired,
  close,
  openBoard,
}: {
  mode: 'copy' | 'move';
  initialIds: readonly string[];
  sourceZoneId: string | undefined;
  board: BoardState;
  boards: readonly BoardSummary[];
  token: string;
  onExpired: () => void;
  close: () => void;
  openBoard: (id: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const moving = mode === 'move';
  const transferLabel = moving ? '移动' : '复制';
  const path = moving ? BOARD_MOVE_PATH : BOARD_COPY_PATH;
  const key = `atlasdesk.pending-${mode}.${board.boardId}`;
  const [retry, setRetry] = useState(() => pendingRequest(key, mode));
  const [loadingMoves, setLoadingMoves] = useState(moving);
  const [selected, setSelected] = useState<Set<string>>(() => new Set(initialIds));
  const [targetId, setTargetId] = useState(() => boards[0]?.id ?? '');
  const [zoneId, setZoneId] = useState('');
  const [sourceLayout, setSourceLayout] = useState<BoardMoveSelection['sourceLayout']>('keep');
  const [target, setTarget] = useState<BoardState | null>(null);
  const [lastPreview, setPreview] = useState<{
    request: BoardCopySelection | BoardMoveSelection;
    plan: BoardCopyPreview | BoardMovePreview;
  } | null>(null);
  const [savedOnly, setSavedOnly] = useState(false);
  const [result, setResult] = useState<BoardCopyResult | BoardMoveResult | null>(null);
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState('');
  const preview = lastPreview?.request.sourceRevision === board.revision ? lastPreview : null;
  const { labels, groups } = useMemo(() => {
    const labels = new Map<string, string>();
    const members = new Map<string | null, string[]>();
    for (const node of board.nodes) {
      labels.set(node.id, cardLabel(node));
      const ids = members.get(node.zoneId) ?? [];
      ids.push(node.id);
      members.set(node.zoneId, ids);
    }
    const groups = [...board.zones, { id: null, title: '未分区' }]
      .map(({ id, title }) => ({ id, title, ids: members.get(id) ?? [] }))
      .filter((group) => group.ids.length);
    return { labels, groups };
  }, [board.nodes, board.zones]);
  const [expanded, setExpanded] = useState(
    () => new Set(groups.filter(({ ids }) => ids.length <= 20).map(({ id }) => id)),
  );
  function changeSelection(ids: readonly string[], checked: boolean) {
    const next = new Set(selected);
    for (const id of ids) {
      if (checked) next.add(id);
      else next.delete(id);
    }
    setSelected(next);
    resetPreview();
  }
  const [whole, setWhole] = useState(false);
  const origin = board.zones.find((z) => z.id === sourceZoneId);
  const group = board.zoneGroups?.find((g) => origin && g.zoneIds.includes(origin.id));
  const nodeIds = board.nodes
    .filter(({ id, zoneId }) => (whole ? zoneId === sourceZoneId : selected.has(id)))
    .map(({ id }) => id);
  const blocked =
    whole &&
    (!origin
      ? '来源分区已移除，请重新选择。'
      : lockedZoneIds(board).has(origin.id)
        ? '请先解锁分区或编组。'
        : moving && group
          ? '请先解除来源编组，或选择仅传输卡片。'
          : !nodeIds.length
            ? '空分区没有可传输的卡片。'
            : '');
  const availableTarget = target?.boardId === targetId ? target : null;

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  useEffect(() => {
    if (!moving) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch(BOARD_MOVE_PATH, {
          headers: localHeaders(token, board.boardId),
          signal: controller.signal,
        });
        if (response.status === 401) onExpired();
        if (!response.ok) throw new Error('Could not read pending moves');
        const requests = PendingBoardMoves.parse(await response.json());
        if (!controller.signal.aborted) {
          setRetry((current) => {
            const request = current
              ? requests.find(({ operationId }) => operationId === current.request.operationId)
              : requests[0];
            return request
              ? { request, targetSaved: true, disposition: current?.disposition ?? 'move' }
              : current;
          });
        }
      } catch {
        if (!controller.signal.aborted)
          setProblem('暂时无法核对待完成的移动，可重新打开此窗口重试。');
      } finally {
        if (!controller.signal.aborted) setLoadingMoves(false);
      }
    })();
    return () => controller.abort();
  }, [board.boardId, moving, onExpired, token]);

  useEffect(() => {
    if (!targetId) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch(BOARD_PATH, {
          headers: localHeaders(token, targetId),
          signal: controller.signal,
        });
        if (response.status === 401) onExpired();
        if (!response.ok) throw new Error('Could not read target board');
        const next = BoardState.parse(await response.json());
        if (!controller.signal.aborted) setTarget(next);
      } catch {
        if (!controller.signal.aborted) setProblem('无法读取目标画布，请重新选择。');
      }
    })();
    return () => controller.abort();
  }, [targetId, token, onExpired]);

  async function post(url: string, body: object) {
    const headers = localHeaders(token, board.boardId);
    headers.set('Content-Type', 'application/json');
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(45_000),
    });
    if (response.status === 401) onExpired();
    if (!response.ok) {
      const details = (await response.json().catch(() => null)) as {
        error?: { code?: string };
      } | null;
      const code = details?.error?.code;
      throw new CopyError(
        response.status,
        (code && errors[code]) || `服务尚未确认${transferLabel}结果，请重试原操作。`,
      );
    }
    return response.json() as Promise<unknown>;
  }

  function resetPreview() {
    setPreview(null);
    setSavedOnly(false);
    setProblem('');
  }

  async function showPreview() {
    if (!nodeIds.length || nodeIds.length > MAX_COPY_CARDS || !availableTarget) return;
    const request = {
      targetBoardId: targetId,
      targetZoneId: whole ? null : zoneId || null,
      ...(whole && origin && { sourceZoneId: origin.id }),
      sourceRevision: board.revision,
      nodeIds,
      ...(moving && { sourceLayout: whole ? ('keep' as const) : sourceLayout }),
    };
    setPending(true);
    resetPreview();
    try {
      const plan = (moving ? BoardMovePreview : BoardCopyPreview).parse(
        await post(`${path}/preview`, request),
      );
      setPreview({ request, plan });
    } catch (error) {
      setProblem(error instanceof CopyError ? error.message : '读取落位预览失败，请重试。');
    } finally {
      setPending(false);
    }
  }

  async function confirm(disposition: 'move' | 'copy' = retry?.disposition ?? 'move') {
    const request =
      retry?.request ??
      (preview && {
        ...preview.request,
        targetRevision: preview.plan.targetRevision,
        operationId: crypto.randomUUID(),
        savedOnly,
      });
    if (!request) return;
    let targetSaved = retry?.targetSaved ?? false;
    const updateRetry = () => {
      const next = { request, targetSaved, disposition };
      rememberRequest(key, next);
      setRetry(next);
    };
    updateRetry();
    setPending(true);
    const finish = beginWrite();
    setProblem('');
    try {
      const response = await post(path, request);
      if (moving) {
        const staged = BoardMoveResult.parse(response);
        if (staged.outcome === 'target-saved') {
          targetSaved = true;
          updateRetry();
          setResult(BoardMoveResult.parse(await post(`${path}/finish`, { request, disposition })));
        } else setResult(staged);
      } else setResult(BoardCopyResult.parse(response));
      setWhole(Boolean(request.sourceZoneId));
      setRetry(null);
      rememberRequest(key, null);
    } catch (error) {
      if (!targetSaved && error instanceof CopyError && error.status < 500) {
        setRetry(null);
        rememberRequest(key, null);
        resetPreview();
      }
      setProblem(
        error instanceof CopyError ? error.message : `未收到${transferLabel}回执，请重试原操作。`,
      );
    } finally {
      setPending(false);
      finish();
    }
  }

  return (
    <dialog
      ref={dialog}
      className="link-title-dialog copy-cards-dialog"
      aria-labelledby="copy-cards-heading"
      onCancel={(event) => {
        event.preventDefault();
        if (!pending) close();
      }}
    >
      <header className="link-title-heading">
        <h2 id="copy-cards-heading">{transferLabel}到画布</h2>
        <button type="button" disabled={pending} onClick={close}>
          关闭
        </button>
      </header>
      {result ? (
        <>
          <p role="status">
            已{'outcome' in result && result.outcome === 'moved' ? '移动' : '复制'}{' '}
            {whole && '分区及 '}
            {result.mappings.length} 张卡片。
          </p>
          <button type="button" onClick={() => openBoard(result.targetBoardId)}>
            打开目标画布
          </button>
        </>
      ) : loadingMoves ? (
        <p role="status">正在核对待完成的移动…</p>
      ) : retry ? (
        <>
          <p>
            {retry.request.sourceZoneId && '完整分区及全部卡片。'}
            {retry.targetSaved
              ? '目标已保存，源侧结果待核对。'
              : `有一笔${transferLabel}等待确认，重试会核对原操作。`}
          </p>
          <div className="link-title-actions">
            <button type="button" disabled={pending} onClick={() => void confirm()}>
              重试原操作
            </button>
            {retry.targetSaved && (
              <button type="button" disabled={pending} onClick={() => void confirm('copy')}>
                保留为复制
              </button>
            )}
          </div>
        </>
      ) : (
        <>
          {sourceZoneId && (
            <label className="copy-source-layout">
              传输范围
              <select
                disabled={pending}
                value={whole ? 'zone' : 'cards'}
                onChange={(event) => {
                  setWhole(event.target.value === 'zone');
                  resetPreview();
                }}
              >
                <option value="cards">仅传输卡片</option>
                <option value="zone">包含分区及其全部内容</option>
              </select>
            </label>
          )}
          {whole ? (
            <div>
              <strong>
                {origin?.title} · {nodeIds.length} 张卡片
              </strong>
              <p>
                目标画布将新建同名分区，保留原布局。{moving && '移动成功后移除来源分区及成员。'}
                {group && '不携带来源编组。'}
              </p>
              <p>
                便签引用保留原画布和卡片 ID，不会指向同名副本。
                {moving && '指向被移动卡片的引用将失效。'}
              </p>
              {blocked && <p role="alert">{blocked}</p>}
            </div>
          ) : (
            <fieldset className="copy-card-options" disabled={pending}>
              <legend>仅卡片 · 已选 {nodeIds.length} 张</legend>
              {groups.map(({ id, title, ids }) => {
                const count = ids.reduce((sum, key) => sum + Number(selected.has(key)), 0);
                return (
                  <div key={id ?? 'outside'}>
                    <div className="copy-group">
                      <label>
                        <input
                          type="checkbox"
                          aria-label={`全选 ${title}`}
                          checked={count === ids.length}
                          ref={(input) => {
                            if (input) input.indeterminate = count > 0 && count < ids.length;
                          }}
                          onChange={(event) => changeSelection(ids, event.currentTarget.checked)}
                        />
                        <strong>{title}</strong>{' '}
                        <span>
                          {count}/{ids.length}
                        </span>
                      </label>
                      <button
                        type="button"
                        aria-expanded={expanded.has(id)}
                        aria-label={`${expanded.has(id) ? '收起' : '展开'} ${title}`}
                        onClick={() => {
                          const next = new Set(expanded);
                          if (next.has(id)) next.delete(id);
                          else next.add(id);
                          setExpanded(next);
                        }}
                      >
                        {expanded.has(id) ? '收起' : '展开'}
                      </button>
                    </div>
                    {expanded.has(id) &&
                      ids.map((key) => (
                        <label key={key} className="copy-member">
                          <input
                            type="checkbox"
                            checked={selected.has(key)}
                            onChange={(event) =>
                              changeSelection([key], event.currentTarget.checked)
                            }
                          />
                          <span>{labels.get(key)}</span>
                        </label>
                      ))}
                  </div>
                );
              })}
            </fieldset>
          )}
          {nodeIds.length > MAX_COPY_CARDS && (
            <p role="alert">
              已选 {nodeIds.length} 张，每次最多 {MAX_COPY_CARDS} 张。
              {whole ? '请改用仅传输卡片分批操作。' : '请取消部分卡片后分批操作。'}
            </p>
          )}
          <p>
            网页链接的离线正文和截图不会随行。
            {moving
              ? '包含离线副本的卡片不能移动；请保留源卡，改用复制。'
              : '请保留源卡，以便继续访问。'}
          </p>
          <div className="copy-destination">
            <label>
              目标画布
              <select
                value={targetId}
                disabled={pending}
                onChange={(event) => {
                  setTargetId(event.target.value);
                  setZoneId('');
                  resetPreview();
                }}
              >
                {boards.map(({ id, title }) => (
                  <option key={id} value={id}>
                    {title}
                  </option>
                ))}
              </select>
            </label>
            {!whole && (
              <label>
                目标分区
                <select
                  value={zoneId}
                  disabled={pending || !availableTarget}
                  onChange={(event) => {
                    setZoneId(event.target.value);
                    resetPreview();
                  }}
                >
                  <option value="">画布空白处</option>
                  {availableTarget?.zones.map(({ id, title }) => (
                    <option key={id} value={id}>
                      {title}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
          {moving && !whole && (
            <label className="copy-source-layout">
              源分区处理
              <select
                value={sourceLayout}
                disabled={pending}
                onChange={(event) => {
                  setSourceLayout(event.target.value === 'compact' ? 'compact' : 'keep');
                  resetPreview();
                }}
              >
                <option value="keep">保留空位</option>
                <option value="compact">收紧源分区</option>
              </select>
            </label>
          )}
          {preview && (
            <>
              <PlacementPreview plan={preview.plan} target={availableTarget} labels={labels} />
              {whole && preview.plan.targetZone && (
                <span>
                  新分区落点（{preview.plan.targetZone.x}，{preview.plan.targetZone.y}）
                </span>
              )}
              {!whole && 'compactedCards' in preview.plan && sourceLayout === 'compact' && (
                <p>源分区将重新排放 {preview.plan.compactedCards} 张剩余卡片。</p>
              )}
              {preview.plan.pendingEdits && (
                <label className="copy-saved-choice">
                  <input
                    type="checkbox"
                    checked={savedOnly}
                    onChange={(event) => setSavedOnly(event.target.checked)}
                  />
                  <span>有尚未回存的外部编辑副本，只{transferLabel}画布已保存的版本</span>
                </label>
              )}
            </>
          )}
          <div className="link-title-actions">
            <button
              type="button"
              disabled={
                pending ||
                !!blocked ||
                !availableTarget ||
                !nodeIds.length ||
                nodeIds.length > MAX_COPY_CARDS
              }
              onClick={() => void showPreview()}
            >
              预览落位
            </button>
            {preview && (
              <button
                type="button"
                className="workspace-primary"
                disabled={pending || (preview.plan.pendingEdits && !savedOnly)}
                onClick={() => void confirm()}
              >
                确认{transferLabel}
              </button>
            )}
          </div>
        </>
      )}
      {pending && <p role="status">正在处理{transferLabel}请求…</p>}
      {problem && <p role="alert">{problem}</p>}
    </dialog>
  );
}

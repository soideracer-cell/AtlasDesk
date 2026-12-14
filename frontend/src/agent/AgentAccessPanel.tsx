import {
  AGENT_ACCESS_PATH,
  AgentAccessResponse,
  AgentRole,
  IssueAgentGrant,
  type AgentSetup,
  type CreateAgentGrant,
} from '@atlasdesk/shared';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { localHeaders } from '../api/local-headers.js';
import { beginWrite } from '../desktop-close.js';
import { connectionText, type AgentClient } from './connection-text.js';

const roles = { read: '只读', organize: '整理', edit: '编辑', manage: '完整管理' };

function selection(ids: string[], id: string, included: boolean) {
  return included ? [...ids, id] : ids.filter((item) => item !== id);
}

export function AgentAccessPanel({
  token,
  boardId,
  setup,
  client,
  onExpired,
}: {
  token: string;
  boardId: string;
  setup: AgentSetup;
  client: AgentClient;
  onExpired: () => void;
}) {
  const [status, setStatus] = useState<AgentAccessResponse>();
  const [reload, setReload] = useState(0);
  const [issued, setIssued] = useState<ReturnType<typeof IssueAgentGrant.parse>>();
  const [problem, setProblem] = useState('');
  const [pending, setPending] = useState(false);
  const [copied, setCopied] = useState(false);
  const [label, setLabel] = useState('');
  const [role, setRole] = useState<AgentRole>('read');
  const [zones, setZones] = useState<string[]>([]);
  const [allZones, setAllZones] = useState(true);
  const [unassigned, setUnassigned] = useState(true);
  const [choice, setContent] = useState<boolean>();
  const [attachments, setAttachments] = useState(false);
  const [files, setFiles] = useState(false);
  const [targets, setTargets] = useState<string[]>([]);
  const [minutes, setMinutes] = useState('60');
  const field = useRef<HTMLTextAreaElement>(null);
  const edit = role === 'edit' || role === 'manage';
  const content = choice ?? edit;
  const scope = [
    allZones
      ? '所有分区'
      : status?.zones
          .filter((z) => zones.includes(z.id))
          .map((z) => z.title)
          .join('、'),
    unassigned && '未分区卡片',
  ]
    .filter(Boolean)
    .join('、');
  const canImport = edit && unassigned && status?.fileImportAvailable;
  const canTransfer = role === 'manage' && allZones && unassigned && content;

  useEffect(() => {
    const controller = new AbortController();
    async function refresh() {
      try {
        const response = await fetch(AGENT_ACCESS_PATH, {
          headers: localHeaders(token, boardId),
          cache: 'no-store',
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
        });
        if (controller.signal.aborted) return;
        if (response.status === 401) return onExpired();
        if (!response.ok) throw new Error('Could not load Agent grants');
        const next = AgentAccessResponse.parse(await response.json());
        if (!controller.signal.aborted) setStatus(next);
      } catch {
        if (!controller.signal.aborted) setProblem('暂时无法读取 Agent 授权。');
      }
    }
    void refresh();
    const timer = window.setInterval(() => void refresh(), 3000);
    return () => {
      window.clearInterval(timer);
      controller.abort();
    };
  }, [token, boardId, onExpired, reload]);

  async function mutate(path: string, method: 'POST' | 'PUT' | 'DELETE', data?: object) {
    if (pending) return;
    setPending(true);
    const finish = beginWrite();
    setProblem('');
    try {
      const headers = localHeaders(token, boardId);
      if (data) headers.set('Content-Type', 'application/json');
      const response = await fetch(AGENT_ACCESS_PATH + path, {
        headers,
        method,
        body: data && JSON.stringify(data),
        signal: AbortSignal.timeout(8000),
      });
      if (response.status === 401) return onExpired();
      if (!response.ok) throw new Error('Could not change Agent grants');
      if (method === 'POST') {
        setIssued(IssueAgentGrant.parse(await response.json()));
        setAttachments(false);
        setCopied(false);
      }
      if (method === 'DELETE' && path === `/${issued?.grant.id}`) setIssued(undefined);
      setReload((value) => value + 1);
    } catch {
      setProblem('无法保存 Agent 授权，请核对当前状态后再试。');
    } finally {
      setPending(false);
      finish();
    }
  }

  function create(event: FormEvent) {
    event.preventDefault();
    const request: CreateAgentGrant = {
      label,
      role,
      zoneIds: allZones ? null : zones,
      unassigned,
      content,
      ...(attachments && { attachments: true }),
      files: Boolean(canImport && files),
      targets: canTransfer ? targets : [],
      minutes: minutes === 'permanent' ? null : Number(minutes),
    };
    void mutate('', 'POST', request);
  }

  const config = issued && connectionText(setup, client, 'full', issued).config;

  async function copyConfig() {
    if (!config) return;
    try {
      await navigator.clipboard.writeText(config);
      setCopied(true);
    } catch {
      field.current?.focus();
      field.current?.select();
    }
  }

  return (
    <section className="agent-access" aria-label="授权与连接管理">
      {problem && <p role="alert">{problem}</p>}
      {!status ? (
        <p>正在读取授权…</p>
      ) : (
        <>
          <form onSubmit={create}>
            <label>
              连接名称{' '}
              <input
                value={label}
                onChange={(event) => setLabel(event.target.value)}
                maxLength={80}
                required
              />
            </label>
            <label>
              权限档位{' '}
              <select
                value={role}
                onChange={(event) => {
                  const next = AgentRole.parse(event.target.value);
                  if (AgentRole.options.indexOf(next) < AgentRole.options.indexOf(role)) {
                    setContent(choice === false ? false : undefined);
                    setFiles(false);
                    setTargets([]);
                  }
                  setRole(next);
                }}
              >
                {AgentRole.options.map((value) => (
                  <option key={value} value={value}>
                    {roles[value]}
                  </option>
                ))}
              </select>
            </label>
            <div className="agent-levels">
              {AgentRole.options.map((key) => (
                <div key={key} aria-current={key === role}>
                  <b>{roles[key]}</b>
                  {
                    {
                      read: '查看卡片信息、搜索',
                      organize: '另可移动卡片、整理分区',
                      edit: '另可修改卡片信息，开启正文后可写便签',
                      manage: '另可删除卡片（移入回收站）',
                    }[key]
                  }
                </div>
              ))}
            </div>
            <fieldset>
              <legend>可访问的分区</legend>
              <label>
                <input
                  type="checkbox"
                  checked={allZones}
                  onChange={(event) => {
                    setAllZones(event.target.checked);
                    setTargets([]);
                  }}
                />{' '}
                所有分区
              </label>
              {!allZones &&
                status.zones.map(({ id, title }) => (
                  <label key={id}>
                    <input
                      type="checkbox"
                      checked={zones.includes(id)}
                      onChange={(event) => setZones(selection(zones, id, event.target.checked))}
                    />{' '}
                    {title}
                  </label>
                ))}
              <label>
                <input
                  type="checkbox"
                  checked={unassigned}
                  onChange={(event) => {
                    setUnassigned(event.target.checked);
                    setFiles(false);
                    setTargets([]);
                  }}
                />{' '}
                未分区的卡片
              </label>
            </fieldset>
            <label>
              <input
                type="checkbox"
                checked={content}
                onChange={(event) => {
                  setContent(event.target.checked);
                  setTargets([]);
                }}
              />{' '}
              正文与图片内容
            </label>
            <label>
              <input
                type="checkbox"
                checked={attachments}
                disabled={pending}
                onChange={(event) => setAttachments(event.target.checked)}
              />{' '}
              允许获取附件副本
            </label>
            <label>
              <input
                type="checkbox"
                checked={Boolean(canImport && files)}
                disabled={!canImport}
                onChange={(event) => setFiles(event.target.checked)}
              />{' '}
              收件箱文件导入
            </label>
            {canTransfer && status.targets.length > 0 && (
              <fieldset>
                <legend>允许转移到的画布</legend>
                {status.targets.map(({ id, title }) => (
                  <label key={id}>
                    <input
                      type="checkbox"
                      checked={targets.includes(id)}
                      onChange={(event) => setTargets(selection(targets, id, event.target.checked))}
                    />{' '}
                    {title}
                  </label>
                ))}
              </fieldset>
            )}
            <label>
              有效期{' '}
              <select value={minutes} onChange={(event) => setMinutes(event.target.value)}>
                <option value="15">15 分钟</option>
                <option value="60">1 小时</option>
                <option value="1440">1 天</option>
                <option value="permanent">直到手动撤销</option>
              </select>
            </label>
            <div role="status" className="agent-summary">
              <strong>
                {roles[role]} · {scope || '请选择范围'}
              </strong>
              <div>
                {content
                  ? '可读正文与图片' + (edit ? '，可改写正文和新建便签' : '')
                  : '不可读正文与图片，不能读写正文或新建便签'}
              </div>
              {role === 'manage' && <strong>可删除卡片</strong>}
              {attachments ? (
                <div>
                  <strong>可获取授权范围内的附件副本。</strong>
                  修改副本不会改动原件。停止共享不等于撤销授权，二者都无法收回 Agent
                  已读或自行复制的内容。
                </div>
              ) : (
                <div>不可获取附件副本</div>
              )}
              {canImport && files && <div>允许导入收件箱文件</div>}
              {canTransfer && targets.length > 0 && (
                <div>
                  可转移到{' '}
                  {status.targets
                    .filter((t) => targets.includes(t.id))
                    .map((t) => t.title)
                    .join('、')}
                </div>
              )}
            </div>
            <button
              type="submit"
              disabled={pending || !label.trim() || (!allZones && !unassigned && !zones.length)}
            >
              生成授权配置
            </button>
          </form>
          {config && (
            <>
              <p>配置中的令牌仅在生成时显示。请只交给需要授权的本机客户端。</p>
              <textarea
                ref={field}
                aria-label="授权 MCP 配置"
                readOnly
                spellCheck={false}
                value={config}
              />
              <button type="button" onClick={() => void copyConfig()}>
                {copied ? '已复制授权配置' : '复制授权配置'}
              </button>
            </>
          )}
          <h3>有效授权</h3>
          <p>离线不等于未授权。停止共享不取消按原授权访问；撤销授权会使该授权的所有共享失效。</p>
          {!status.grants.length && <p>当前没有单独授权。</p>}
          <ul className="operation-history-list">
            {status.grants.map((grant) => (
              <li key={grant.id}>
                <div>
                  <strong>{grant.label}</strong>
                  <p>
                    授权 {grant.id.slice(0, 8)} ·{' '}
                    {status.connections.some(({ grantId }) => grantId === grant.id)
                      ? '在线'
                      : '离线'}
                  </p>
                  <p>
                    {roles[grant.role]} ·{' '}
                    {grant.expiresAt
                      ? new Date(grant.expiresAt).toLocaleString('zh-CN')
                      : '长期有效'}
                  </p>
                  <p>
                    {grant.zoneIds === null
                      ? '所有分区'
                      : grant.zoneIds
                          .map(
                            (id) =>
                              status.zones.find((zone) => zone.id === id)?.title ?? '已删除分区',
                          )
                          .join('、') || '未选分区'}
                    {grant.unassigned && ' · 未分区卡片'}
                    {grant.content && ' · 正文与图片'}
                    {grant.attachments && ' · 附件副本'}
                    {grant.files && ' · 收件箱'}
                  </p>
                </div>
                <button
                  type="button"
                  disabled={pending}
                  onClick={() => void mutate(`/${grant.id}`, 'DELETE')}
                >
                  撤销授权
                </button>
              </li>
            ))}
          </ul>
          <h3>当前连接</h3>
          {status.connections.length ? (
            <ul>
              {status.connections.map(({ id, grantId, toolSet }) => (
                <li key={id}>
                  {grantId
                    ? status.grants.find((grant) => grant.id === grantId)?.label
                    : toolSet === 'organize'
                      ? '旧版轻量整理'
                      : '旧版完整工具集'}{' '}
                  · {id.slice(0, 8)}
                </li>
              ))}
            </ul>
          ) : (
            <p>当前没有连接。</p>
          )}
          <label>
            <input
              type="checkbox"
              checked={status.legacyEnabled}
              disabled={pending}
              onChange={(event) => void mutate('/legacy', 'PUT', { enabled: event.target.checked })}
            />{' '}
            允许旧版连接
          </label>
          <p>
            旧版配置沿用原工具集和本机导入授权。关闭后，已有旧版连接和新建旧版连接均会失去访问权限。
          </p>
        </>
      )}
    </section>
  );
}

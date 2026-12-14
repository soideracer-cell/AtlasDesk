import { AGENT_SETUP_PATH, AgentSetup } from '@atlasdesk/shared';
import { useEffect, useRef, useState } from 'react';
import { localHeaders } from '../api/local-headers.js';
import { AgentDiagnostics } from './AgentDiagnostics.js';
import { AgentAccessPanel } from './AgentAccessPanel.js';
import {
  agentClients,
  connectionText,
  type AgentClient,
  type AgentToolSet,
} from './connection-text.js';

const formats = {
  prompt: '连接指令',
  config: 'MCP 配置',
  executable: '可执行文件',
  arguments: '参数',
} as const;
type Format = keyof typeof formats;

export function AgentConnection({
  token,
  boardId,
  boardTitle,
  initialAccess = false,
  onExpired,
  close,
}: {
  token: string;
  boardId: string;
  boardTitle: string;
  initialAccess?: boolean;
  onExpired: () => void;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const textField = useRef<HTMLTextAreaElement>(null);
  const [setup, setSetup] = useState<AgentSetup | null>(null);
  const [failed, setFailed] = useState(false);
  const [view, setView] = useState<Format>('prompt');
  const [client, setClient] = useState<AgentClient>('generic');
  const [toolSet, setToolSet] = useState<AgentToolSet>('full');
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [showAccess, setShowAccess] = useState(initialAccess);
  const [feedback, setFeedback] = useState('');

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      try {
        const response = await fetch(AGENT_SETUP_PATH, {
          headers: localHeaders(token, boardId),
          cache: 'no-store',
          signal,
        });
        if (signal.aborted) return;
        if (response.status === 401) return onExpired();
        if (!response.ok) throw new Error('Could not load Agent setup');
        const data = AgentSetup.parse(await response.json());
        if (!signal.aborted) setSetup(data);
      } catch {
        if (!signal.aborted) setFailed(true);
      }
    }
    void load();
    return () => controller.abort();
  }, [token, onExpired, boardId]);

  const value = setup ? connectionText(setup, client, toolSet)[view] : '';
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setFeedback('已复制');
    } catch {
      textField.current?.focus();
      textField.current?.select();
      setFeedback('已选中文本，请手动复制。');
    }
  }

  return (
    <dialog
      ref={dialog}
      className="agent-connection"
      aria-labelledby="agent-connection-title"
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
    >
      <div className="agent-connection-heading">
        <h2 id="agent-connection-title">连接 Agent</h2>
        <button type="button" onClick={close}>
          关闭
        </button>
      </div>
      {setup ? (
        <>
          <p>当前画布为「{boardTitle}」。</p>
          <button
            type="button"
            aria-expanded={showAccess}
            onClick={() => setShowAccess(!showAccess)}
          >
            授权与连接管理
          </button>
          {showAccess && (
            <AgentAccessPanel
              token={token}
              boardId={boardId}
              setup={setup}
              client={client}
              onExpired={onExpired}
            />
          )}
          <p>
            把连接指令发给在同一台电脑上运行、支持本机 MCP 的 Agent。保持 AtlasDesk
            运行。首次注册后，客户端可能需要重启或开启新会话。
          </p>
          <p>下方为旧版配置，权限由旧版工具集和本机收件目录设置决定。</p>
          <label>
            工具集{' '}
            <select
              value={toolSet}
              onChange={(event) => {
                setToolSet(event.target.value as AgentToolSet);
                setFeedback('');
              }}
            >
              <option value="full">完整工具集</option>
              <option value="organize">轻量整理</option>
            </select>
          </label>
          {toolSet === 'organize' && (
            <p>支持查找、收藏网页、布局和增量核对。其他操作请连接完整工具集。</p>
          )}
          <p>
            {setup.fileImportEnabled
              ? '已授权从收件目录导入文件。'
              : '当前可导入网页。启动 AtlasDesk 时指定 --import-root 可开启文件导入。'}
          </p>
          <div className="agent-connection-formats" role="group" aria-label="连接格式">
            <label>
              客户端{' '}
              <select
                value={client}
                onChange={(event) => {
                  setClient(event.target.value as AgentClient);
                  setFeedback('');
                }}
              >
                {Object.entries(agentClients).map(([key, option]) => (
                  <option key={key} value={key}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
            <p>{agentClients[client].help}</p>
            {(Object.keys(formats) as Format[]).map((format) => (
              <button
                key={format}
                type="button"
                aria-pressed={view === format}
                onClick={() => {
                  setView(format);
                  setFeedback('');
                }}
              >
                {formats[format]}
              </button>
            ))}
          </div>
          <textarea
            ref={textField}
            value={value}
            readOnly
            spellCheck={false}
            aria-label={
              view === 'prompt'
                ? '给 Agent 的连接指令'
                : view === 'config'
                  ? 'MCP JSON 配置'
                  : formats[view]
            }
          />
          <div className="agent-connection-actions">
            <button type="button" onClick={() => void copy()}>
              {view === 'prompt'
                ? '复制给 Agent'
                : `复制${view === 'config' ? '配置' : formats[view]}`}
            </button>
            <span role="status">{feedback}</span>
          </div>
          <div className="agent-connection-actions">
            <button
              type="button"
              aria-expanded={showDiagnostics}
              onClick={() => setShowDiagnostics(!showDiagnostics)}
            >
              消耗诊断
            </button>
          </div>
          {showDiagnostics && (
            <AgentDiagnostics key={boardId} token={token} boardId={boardId} onExpired={onExpired} />
          )}
        </>
      ) : failed ? (
        <p role="alert">无法读取连接信息，请关闭后重试。</p>
      ) : (
        <p role="status">正在读取连接信息…</p>
      )}
    </dialog>
  );
}

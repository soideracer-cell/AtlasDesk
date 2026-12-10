import { AGENT_DIAGNOSTICS_PATH, type AgentDiagnosticReport } from '@atlasdesk/shared';
import { useCallback, useEffect, useState } from 'react';
import { localHeaders } from '../api/local-headers.js';

const columns = [
  ['calls', '调用'],
  ['errors', '错误'],
  ['requestBytes', '请求字节'],
  ['responseBytes', '响应字节'],
  ['maxResponseBytes', '最大响应'],
  ['elapsedMs', '总耗时 (ms)'],
  ['fullSnapshots', '全量快照'],
  ['retries', '失败后重发'],
  ['repeats', '普通重复'],
  ['internalRetries', '服务端重试'],
] as const;

export function AgentDiagnostics({
  token,
  boardId,
  onExpired,
}: {
  token: string;
  boardId: string;
  onExpired: () => void;
}) {
  const [report, setReport] = useState<AgentDiagnosticReport>();
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(true);
  const load = useCallback(
    (method: 'GET' | 'DELETE', signal?: AbortSignal) => {
      void fetch(AGENT_DIAGNOSTICS_PATH, {
        method,
        headers: localHeaders(token, boardId),
        signal,
      })
        .then(async (response) => {
          if (signal?.aborted) return;
          if (response.status === 401) return onExpired();
          if (!response.ok) throw new Error('Could not load Agent diagnostics');
          const data = (await response.json()) as AgentDiagnosticReport;
          if (!signal?.aborted) {
            setReport(data);
            setFailed(false);
          }
        })
        .catch(() => {
          if (!signal?.aborted) setFailed(true);
        })
        .finally(() => {
          if (!signal?.aborted) setBusy(false);
        });
    },
    [boardId, onExpired, token],
  );

  useEffect(() => {
    const controller = new AbortController();
    load('GET', controller.signal);
    return () => controller.abort();
  }, [load]);

  function update(method: 'GET' | 'DELETE') {
    setBusy(true);
    setFailed(false);
    load(method);
  }

  function download() {
    const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'atlasdesk-agent-diagnostics.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }

  return (
    <section aria-label="Agent 消耗统计" className="agent-diagnostics">
      <p>统计当前画布的本机 MCP 连接，服务关闭后清空。字节含 JSON-RPC 外层，省略换行。</p>
      <div className="agent-connection-actions">
        <button type="button" disabled={busy} onClick={() => update('GET')}>
          刷新统计
        </button>
        <button type="button" disabled={busy || !report} onClick={download}>
          导出脱敏统计
        </button>
        <button type="button" disabled={busy || !report} onClick={() => update('DELETE')}>
          清空统计
        </button>
      </div>
      {failed && <p role="alert">无法更新消耗统计，请重试。</p>}
      {!busy && report?.connections.length === 0 && <p>当前没有调用记录。</p>}
      {report?.connections.map(({ id, active, operations }) => (
        <details key={id} open={report.connections.length === 1}>
          <summary>
            连接 {id}（{active ? '在线' : '已结束'}）
          </summary>
          <div
            className="agent-diagnostics-scroll"
            tabIndex={0}
            role="region"
            aria-label={`连接 ${id} 的统计`}
          >
            <table>
              <thead>
                <tr>
                  <th scope="col">操作</th>
                  {columns.map(([key, label]) => (
                    <th key={key} scope="col">
                      {label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {operations.map((metrics) => (
                  <tr key={metrics.operation}>
                    <th scope="row">{metrics.operation}</th>
                    {columns.map(([key]) => (
                      <td key={key}>{metrics[key]}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      ))}
    </section>
  );
}

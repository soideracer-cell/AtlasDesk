import { DATA_HEALTH_PATH, DataHealthReport } from '@atlasdesk/shared';
import { useEffect, useRef, useState } from 'react';
import { localHeaders } from '../api/local-headers.js';

const names = { board: '画布数据', inbox: '收件箱', settings: '设置' };
const labels = {
  'missing-reference': '缺失引用',
  'corrupt-manifest': '损坏清单',
  'orphan-file': '疑似无主文件',
  'unsafe-path': '无法安全读取',
  'pending-operation': '待完成的文件事务',
  'missing-backup-object': '备份文件缺失或大小不符',
} satisfies Record<DataHealthReport['issues'][number]['kind'], string>;
const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
const amount = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });

function size(bytes: number) {
  const unit = Math.min(
    units.length - 1,
    bytes > 0 ? Math.floor(Math.log(bytes) / Math.log(1024)) : 0,
  );
  return `${amount.format(bytes / 1024 ** unit)} ${units[unit]}`;
}

export function DataHealthDialog({
  token,
  onExpired,
  close,
}: {
  token: string;
  onExpired: () => void;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [scan, setScan] = useState(0);
  const [result, setResult] = useState<{ scan: number; report?: DataHealthReport }>();

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch(DATA_HEALTH_PATH, {
          headers: localHeaders(token),
          cache: 'no-store',
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]),
        });
        if (controller.signal.aborted) return;
        if (response.status === 401) return onExpired();
        if (!response.ok) throw new Error('Data health is unavailable');
        const report = DataHealthReport.parse(await response.json());
        if (!controller.signal.aborted) setResult({ scan, report });
      } catch {
        if (!controller.signal.aborted) setResult({ scan });
      }
    }
    void load();
    return () => controller.abort();
  }, [token, onExpired, scan]);

  const waiting = result?.scan !== scan;
  const report = result?.report;
  return (
    <dialog
      ref={dialog}
      className="link-title-dialog"
      aria-labelledby="data-health-title"
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
    >
      <div className="link-title-heading">
        <h2 id="data-health-title">数据健康</h2>
        <button type="button" onClick={close}>
          关闭
        </button>
      </div>
      {waiting ? (
        <p role="status">正在扫描数据目录…</p>
      ) : (
        !report && <p role="alert">暂时无法读取数据健康报告。</p>
      )}
      {report && (
        <>
          <dl className="data-health-usage">
            {report.areas.map(({ area, bytes, files }) => (
              <div key={area}>
                <dt>{names[area]}</dt>
                <dd>
                  {size(bytes)} · {files} 个文件
                </dd>
              </div>
            ))}
            <div>
              <dt>已保留的备份</dt>
              <dd>
                {size(report.backups.bytes)} · {report.backups.points} 个恢复点
              </dd>
            </div>
          </dl>
          <h3>最近成功备份</h3>
          {report.backups.latest ? (
            <div>
              <p>
                {new Date(report.backups.latest.createdAt).toLocaleString('zh-CN')} ·{' '}
                {report.backups.latest.mode === 'incremental' ? '增量' : '完整'}
              </p>
              <p>
                <code>{report.backups.latest.id}</code>
              </p>
            </div>
          ) : (
            <p>当前画布集暂无成功备份。</p>
          )}
          <h3>异常文件</h3>
          {report.totalIssues === 0 ? (
            <p>未发现异常文件。</p>
          ) : (
            <>
              <p>
                发现 {report.totalIssues} 项异常
                {report.totalIssues > report.issues.length && `，显示前 ${report.issues.length} 项`}
                。
              </p>
              <ul className="operation-history-list">
                {report.issues.map(({ kind, path }) => (
                  <li key={`${kind}:${path}`}>
                    <div>
                      <strong>{labels[kind]}</strong>
                      <p>
                        <code>{path}</code>
                      </p>
                    </div>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
      <button type="button" disabled={waiting} onClick={() => setScan(scan + 1)}>
        重新扫描
      </button>
    </dialog>
  );
}

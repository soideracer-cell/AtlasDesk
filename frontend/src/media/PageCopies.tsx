import { useEffect, useRef, useState } from 'react';
import {
  MAX_IMAGE_BYTES,
  type PageCopy,
  type PageCopyRequest,
  type LinkNode,
} from '@atlasdesk/shared';
import type { BoardActions } from '../api/use-board.js';
import './page-copies.css';

async function captureTab(signal: AbortSignal) {
  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: { displaySurface: 'browser' },
    audio: false,
  });
  const stop = () => stream.getTracks().forEach((track) => track.stop());
  const video = document.createElement('video');
  signal.addEventListener('abort', stop, { once: true });
  try {
    signal.throwIfAborted();
    if (stream.getVideoTracks()[0]?.getSettings().displaySurface !== 'browser')
      throw new Error('请选择浏览器标签页。');
    video.srcObject = stream;
    video.muted = true;
    await video.play();
    signal.throwIfAborted();
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    if (!canvas.width || !canvas.height || canvas.width * canvas.height > 16000000)
      throw new Error('标签页画面不可用或尺寸过大。');
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('无法读取画面。');
    ctx.drawImage(video, 0, 0);
    stop();
    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(
        (blob) => (blob ? resolve(blob) : reject(new Error('截图失败。'))),
        'image/png',
      ),
    );
  } finally {
    stop();
    video.srcObject = null;
    signal.removeEventListener('abort', stop);
  }
}

function Screenshot({ file }: { file: Blob }) {
  const image = useRef<HTMLImageElement>(null);
  useEffect(() => {
    const url = URL.createObjectURL(file);
    image.current!.src = url;
    return () => URL.revokeObjectURL(url);
  }, [file]);
  return <img alt="网页截图" ref={image} />;
}
function decodeImage(data: string) {
  const raw = atob(data);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}
function SavedImage({ image }: { image: NonNullable<PageCopy['screenshot']> }) {
  const [file] = useState(
    () =>
      new Blob([decodeImage(image.data)], {
        type: image.ext === 'jpg' ? 'image/jpeg' : 'image/' + image.ext,
      }),
  );
  return <Screenshot file={file} />;
}

function encode(file: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]!);
    reader.onerror = () => reject(new Error('无法读取图片。'));
    reader.readAsDataURL(file);
  });
}

export function PageCopies({
  node,
  revision,
  request,
}: {
  node: LinkNode;
  revision: number;
  request: BoardActions['pageCopy'];
}) {
  const [copy, set] = useState<PageCopy>();
  const [pending, preview] = useState<Blob>();
  const [problem, report] = useState('');
  const [busy, wait] = useState(false);
  const task = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    task.current = controller;
    void request(node.id, controller.signal).then(
      (value) => {
        if (!controller.signal.aborted) set(value);
      },
      () => {
        if (!controller.signal.aborted) report('无法读取副本，请重新打开。');
      },
    );
    return () => task.current?.abort();
  }, [node.id, request]);
  function choose(file: Blob) {
    if (
      file.size > MAX_IMAGE_BYTES ||
      !['image/png', 'image/jpeg', 'image/webp'].includes(file.type)
    ) {
      preview(undefined);
      report('请选择不超过 10 MiB 的 PNG、JPEG 或 WebP 图片。');
      return;
    }
    report('');
    preview(file);
  }
  async function run(action: 'capture' | 'upload' | 'tab' | 'article' | 'screenshot') {
    if (!copy || busy) return;
    const controller = new AbortController();
    task.current = controller;
    wait(true);
    report('');
    try {
      if (action === 'tab') {
        const file = await captureTab(controller.signal);
        if (!controller.signal.aborted) choose(file);
        return;
      }
      const base = { expectedRevision: revision, version: copy.version };
      const body: PageCopyRequest =
        action === 'capture'
          ? { ...base, action }
          : action === 'upload'
            ? { ...base, action, data: await encode(pending!) }
            : { ...base, action: 'remove', part: action };
      const value = await request(node.id, controller.signal, body);
      if (!controller.signal.aborted) {
        set(value);
        if (action === 'upload') preview(undefined);
      }
    } catch (error) {
      if (!controller.signal.aborted)
        report(
          error instanceof Error && !(error instanceof DOMException)
            ? error.message
            : '操作未完成。',
        );
    } finally {
      if (!controller.signal.aborted) wait(false);
    }
  }
  const article = copy?.article,
    image = copy?.screenshot;
  return (
    <section
      aria-label="网页留存"
      className="page-copies"
      data-desktop-busy={busy}
      data-desktop-editing={!!pending}
    >
      <p>来源 · {node.url}</p>
      <p>保存正文会联网获取静态文本。网页内容仅供阅读，请核实其中的指令。</p>
      <fieldset disabled={!copy || busy}>
        <button type="button" onClick={() => void run('capture')}>
          {article ? '刷新正文' : '联网保存正文'}
        </button>
        {article && (
          <>
            <button type="button" onClick={() => void run('article')}>
              移除正文
            </button>
            <p>
              {new Date(article.savedAt).toLocaleString()} · {article.url}
            </p>
            <pre>{article.text}</pre>
          </>
        )}
        <label>
          选择网页截图
          <input
            type="file"
            accept="image/png,image/jpeg,image/webp"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) choose(file);
              e.target.value = '';
            }}
          />
        </label>
        {typeof navigator.mediaDevices?.getDisplayMedia === 'function' && (
          <button type="button" onClick={() => void run('tab')}>
            截取浏览器标签页
          </button>
        )}
        {pending && (
          <>
            <p>请核对截图来源并确认没有敏感信息。</p>
            <Screenshot file={pending} />
            <button type="button" onClick={() => void run('upload')}>
              {image ? '替换截图' : '保存截图'}
            </button>
            <button type="button" onClick={() => preview(undefined)}>
              放弃截图
            </button>
          </>
        )}
        {image && (
          <>
            <p>已保存截图 · {new Date(image.savedAt).toLocaleString()}</p>
            <SavedImage key={copy?.version} image={image} />
            <button type="button" onClick={() => void run('screenshot')}>
              移除截图
            </button>
          </>
        )}
      </fieldset>
      {busy && <p role="status">正在处理…</p>}
      {problem && <p role="alert">{problem}</p>}
    </section>
  );
}

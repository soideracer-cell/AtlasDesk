import { Worker } from 'node:worker_threads';
import type { attachmentPreviewKind } from '@atlasdesk/shared';

type PreviewKind = NonNullable<ReturnType<typeof attachmentPreviewKind>>;
const workerUrl = new URL(
  import.meta.url.endsWith('.ts')
    ? './attachment-preview-worker.ts'
    : './attachment-preview-worker.js',
  import.meta.url,
);

export class AttachmentPreviews {
  private readonly cache = new Map<string, Buffer | null>();
  private readonly pending = new Map<string, Promise<Buffer | null>>();
  private readonly queue: (() => void)[] = [];
  private readonly workers = new Set<Worker>();
  private readonly idle: Worker[] = [];
  private closed = false;
  private bytes = 0;
  private active = 0;

  get(key: string, kind: PreviewKind, read: () => Promise<Buffer | string>) {
    if (this.closed) return undefined;
    const cached = this.cache.get(key);
    if (cached !== undefined) {
      this.cache.delete(key);
      this.cache.set(key, cached);
      return Promise.resolve(cached);
    }
    const pending = this.pending.get(key);
    if (pending) return pending;
    if (this.pending.size >= 32) return undefined;

    const task = this.run(kind, read)
      .then((preview) => {
        this.cache.set(key, preview);
        this.bytes += preview?.length ?? 0;
        while (this.cache.size > 128 || this.bytes > 16 * 1024 * 1024) {
          const [oldest, data] = this.cache.entries().next().value!;
          this.cache.delete(oldest);
          this.bytes -= data?.length ?? 0;
        }
        return preview;
      })
      .finally(() => this.pending.delete(key));
    this.pending.set(key, task);
    return task;
  }

  async close() {
    this.closed = true;
    await Promise.all([...this.workers].map((worker) => worker.terminate()));
  }

  private acquireWorker() {
    const idle = this.idle.pop();
    if (idle) {
      idle.ref();
      return idle;
    }
    const worker = new Worker(workerUrl, {
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 128 },
    });
    this.workers.add(worker);
    worker.on('error', () => undefined); // The running request handles failures. An idle exit is removed below.
    worker.once('exit', () => {
      this.workers.delete(worker);
      const index = this.idle.indexOf(worker);
      if (index >= 0) this.idle.splice(index, 1);
    });
    return worker;
  }

  private async generate(kind: PreviewKind, source: Buffer | string) {
    if (this.closed) return null;
    const worker = this.acquireWorker();
    let reusable = false;
    try {
      return await new Promise<Buffer | null>((resolve) => {
        const finish = (preview: Buffer | null) => {
          clearTimeout(deadline);
          worker.off('message', receive);
          worker.off('exit', failed);
          worker.off('error', failed);
          resolve(preview);
        };
        const failed = () => finish(null);
        const receive = (data: unknown) => {
          reusable = true;
          finish(
            data instanceof Uint8Array && data.byteLength <= 1024 * 1024 ? Buffer.from(data) : null,
          );
        };
        const deadline = setTimeout(failed, 10_000);
        worker.once('message', receive);
        worker.once('exit', failed);
        worker.once('error', failed);
        try {
          worker.postMessage({ kind, source });
        } catch {
          failed();
        }
      });
    } finally {
      if (reusable && !this.closed && this.workers.has(worker)) {
        this.idle.push(worker);
        worker.unref();
      } else {
        await worker.terminate();
      }
    }
  }

  private async run(kind: PreviewKind, read: () => Promise<Buffer | string>) {
    if (this.active < 2) this.active++;
    else await new Promise<void>((start) => this.queue.push(start));
    try {
      if (this.closed) return null;
      return await this.generate(kind, await read());
    } catch {
      return null;
    } finally {
      const next = this.queue.shift();
      if (next) next();
      else this.active--;
    }
  }
}

type Preview = Blob | null;
type Pending = {
  controller: AbortController;
  promise: Promise<Preview>;
  consumers: number;
  expiry?: ReturnType<typeof setTimeout>;
};

const maxEntries = 256;
const maxBytes = 32 * 1024 * 1024;
const idleGraceMs = 300;
const previewLifetimeMs = 30_000;

export class PreviewImageCache {
  private readonly saved = new Map<string, { blob: Preview; until: number }>();
  private readonly loading = new Map<string, Pending>();
  private bytes = 0;

  async read(path: string, signal: AbortSignal, load: (signal: AbortSignal) => Promise<Preview>) {
    signal.throwIfAborted();
    const cached = this.saved.get(path);
    if (cached) {
      this.saved.delete(path);
      if (cached.until > Date.now()) {
        this.saved.set(path, cached);
        return cached.blob;
      }
      this.bytes -= cached.blob?.size ?? 0;
    }
    let job = this.loading.get(path);
    if (!job) {
      const controller = new AbortController();
      const pending: Pending = {
        controller,
        consumers: 0,
        promise: load(controller.signal)
          .then((blob) => {
            if (!controller.signal.aborted) this.store(path, blob);
            return blob;
          })
          .finally(() => {
            clearTimeout(pending.expiry);
            if (this.loading.get(path) === pending) this.loading.delete(path);
          }),
      };
      job = pending;
      this.loading.set(path, job);
    }
    const pending = job;
    clearTimeout(pending.expiry);
    pending.consumers++;
    return new Promise<Preview>((resolve, reject) => {
      const release = () => {
        signal.removeEventListener('abort', abort);
        pending.consumers--;
        if (!pending.consumers && this.loading.get(path) === pending) {
          pending.expiry = setTimeout(() => {
            this.loading.delete(path);
            pending.controller.abort();
          }, idleGraceMs);
        }
      };
      const abort = () => {
        release();
        reject(signal.reason);
      };
      signal.addEventListener('abort', abort, { once: true });
      void pending.promise.then(
        (blob) => {
          if (signal.aborted) return;
          release();
          resolve(blob);
        },
        (error: unknown) => {
          if (signal.aborted) return;
          release();
          reject(error);
        },
      );
    });
  }

  private store(path: string, blob: Preview) {
    this.saved.set(path, { blob, until: Date.now() + previewLifetimeMs });
    this.bytes += blob?.size ?? 0;
    while (this.saved.size > maxEntries || this.bytes > maxBytes) {
      const [oldest, previous] = this.saved.entries().next().value!;
      this.saved.delete(oldest);
      this.bytes -= previous.blob?.size ?? 0;
    }
  }

  clear() {
    for (const { controller, expiry } of this.loading.values()) {
      clearTimeout(expiry);
      controller.abort();
    }
    this.loading.clear();
    this.saved.clear();
    this.bytes = 0;
  }
}

// Polite HTTP helper: per-pool rate limit + concurrency cap + retry with backoff.

export class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export class Limiter {
  private active = 0;
  private queue: (() => void)[] = [];
  private nextSlot = 0;
  constructor(private perSecond: number, private concurrency: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    await new Promise<void>((resolve) => {
      const tryStart = () => {
        if (this.active < this.concurrency) { this.active++; resolve(); } else this.queue.push(tryStart);
      };
      tryStart();
    });
    try {
      const wait = Math.max(0, this.nextSlot - Date.now());
      this.nextSlot = Math.max(Date.now(), this.nextSlot) + 1000 / this.perSecond;
      if (wait) await sleep(wait);
      return await fn();
    } finally {
      this.active--;
      const next = this.queue.shift();
      if (next) next();
    }
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface FetchOpts { headers?: Record<string, string>; signal?: AbortSignal; retries?: number }

/**
 * GET JSON. Returns null on 404 (the record does not exist).
 * Retries 429/5xx and network errors with exponential backoff; other errors propagate
 * so the caller can record them against the entry instead of silently skipping.
 */
export async function getJson<T>(limiter: Limiter, url: string, opts: FetchOpts = {}): Promise<T | null> {
  const retries = opts.retries ?? 4;
  let delay = 1000;
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await limiter.run(() => fetch(url, { headers: opts.headers, signal: opts.signal }));
      if (res.status === 404) return null;
      if (res.ok) return (await res.json()) as T;
      if ((res.status === 429 || res.status >= 500) && attempt < retries) {
        const ra = Number(res.headers.get('retry-after'));
        await sleep(Number.isFinite(ra) && ra > 0 ? ra * 1000 : delay);
        delay *= 2;
        continue;
      }
      throw new HttpError(res.status, `${res.status} ${res.statusText} from ${new URL(url).host}`);
    } catch (e) {
      if (opts.signal?.aborted) throw e;
      if (e instanceof HttpError) throw e;
      // network/CORS failure: retry a couple of times, then propagate
      if (attempt < Math.min(retries, 2)) { await sleep(delay); delay *= 2; continue; }
      throw new HttpError(0, `Network error contacting ${new URL(url).host}: ${(e as Error).message}`);
    }
  }
}

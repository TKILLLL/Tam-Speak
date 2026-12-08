/**
 * Bounded LRU cache with concurrent in-flight request deduplication.
 * Transient errors and non-cacheable fallback values are returned without poisoning the cache.
 */
export class BoundedAsyncCache<T> {
  private readonly cache = new Map<string, { value: T; expiresAt?: number }>();
  private readonly inFlight = new Map<string, Promise<T>>();

  constructor(
    private readonly maxEntries: number,
    private readonly ttlMs?: number
  ) {}

  public has(key: string): boolean {
    const entry = this.cache.get(key);
    if (!entry) return false;
    if (entry.expiresAt !== undefined && entry.expiresAt <= Date.now()) {
      this.cache.delete(key);
      return false;
    }
    return true;
  }

  public get(key: string): T | undefined {
    const entry = this.cache.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt !== undefined && entry.expiresAt <= Date.now()) {
      this.cache.delete(key);
      return undefined;
    }
    this.cache.delete(key);
    this.cache.set(key, entry);
    return entry.value;
  }

  public set(key: string, value: T): void {
    if (this.maxEntries <= 0) return;
    if (this.cache.has(key)) {
      this.cache.delete(key);
    } else if (this.cache.size >= this.maxEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) {
        this.cache.delete(oldestKey);
      }
    }
    this.cache.set(key, {
      value,
      expiresAt: this.ttlMs !== undefined ? Date.now() + this.ttlMs : undefined,
    });
  }

  public async getOrFetch(
    key: string,
    fetcher: () => Promise<{ value: T; cacheable: boolean }>
  ): Promise<T> {
    if (this.has(key)) {
      return this.get(key)!;
    }

    const existing = this.inFlight.get(key);
    if (existing) {
      return existing;
    }

    const promise = (async () => {
      const { value, cacheable } = await fetcher();
      if (cacheable) {
        this.set(key, value);
      }
      return value;
    })().finally(() => {
      if (this.inFlight.get(key) === promise) {
        this.inFlight.delete(key);
      }
    });

    this.inFlight.set(key, promise);
    return promise;
  }
}

/**
 * Shared in-flight request deduplication and short-TTL read cache for Supabase repositories.
 * Version-stamped invalidation prevents pre-mutation in-flight reads from writing stale data.
 */
export class RepositoryReadCache {
  private readonly cache = new Map<string, { value: unknown; expiresAt: number }>();
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private version = 0;

  constructor(private readonly defaultTtlMs = 5_000) {}

  public invalidateAll(): void {
    this.version += 1;
    this.cache.clear();
    this.inFlight.clear();
  }

  public async getOrLoad<T>(
    key: string,
    loader: (isCurrentVersion: () => boolean) => Promise<{ value: T; cacheable: boolean }>,
    ttlMs = this.defaultTtlMs
  ): Promise<T> {
    const now = Date.now();
    const cached = this.cache.get(key);
    if (cached) {
      if (cached.expiresAt > now) {
        return cached.value as T;
      }
      this.cache.delete(key);
    }

    const existingFlight = this.inFlight.get(key);
    if (existingFlight) {
      return (await existingFlight) as T;
    }

    const startVersion = this.version;
    const isCurrentVersion = (): boolean => this.version === startVersion;

    const promise = (async () => {
      const result = await loader(isCurrentVersion);
      if (result.cacheable && isCurrentVersion()) {
        this.cache.set(key, {
          value: result.value,
          expiresAt: Date.now() + ttlMs,
        });
      }
      return result.value;
    })().finally(() => {
      if (this.inFlight.get(key) === promise) {
        this.inFlight.delete(key);
      }
    });

    this.inFlight.set(key, promise);
    return await promise;
  }
}

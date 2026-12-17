import type { IRateLimitStore } from '../../../domain/contracts/rate-limit-store.interface';

interface StoreEntry {
  value: string;
  expiresAt: number;
}

export interface InMemoryStoreOptions {
  /**
   * If set, a `setInterval` is started that evicts expired entries every
   * `cleanupIntervalMs` milliseconds. The timer is unref'd so it does not
   * prevent the Node.js process from exiting.
   *
   * Without this option, expired entries are only removed lazily on access.
   * For long-running processes with high key churn (e.g. many unique IPs),
   * set this to prevent unbounded memory growth — e.g. `cleanupIntervalMs: 60_000`.
   */
  cleanupIntervalMs?: number;
}

export class InMemoryStore implements IRateLimitStore {
  private readonly entries = new Map<string, StoreEntry>();
  private cleanupTimer: ReturnType<typeof setInterval> | undefined;

  constructor(opts: InMemoryStoreOptions = {}) {
    if (opts.cleanupIntervalMs && opts.cleanupIntervalMs > 0) {
      this.cleanupTimer = setInterval(
        () => this.cleanup(),
        opts.cleanupIntervalMs,
      ).unref();
    }
  }

  /** Stops the background cleanup timer (if one was started). */
  destroy(): void {
    if (this.cleanupTimer !== undefined) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = undefined;
    }
  }

  private isAlive(entry: StoreEntry): boolean {
    return Date.now() < entry.expiresAt;
  }

  private getLive(key: string): StoreEntry | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (!this.isAlive(entry)) {
      this.entries.delete(key);
      return undefined;
    }
    return entry;
  }

  async increment(key: string, ttlSeconds: number): Promise<number> {
    const entry = this.getLive(key);

    if (!entry) {
      this.entries.set(key, {
        value: '1',
        expiresAt: Date.now() + ttlSeconds * 1000,
      });
      return 1;
    }

    // Do not update expiresAt — mirrors Redis INCR which never resets TTL.
    const next = parseInt(entry.value, 10) + 1;
    entry.value = String(next);
    return next;
  }

  async get(key: string): Promise<string | null> {
    return this.getLive(key)?.value ?? null;
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    this.entries.set(key, {
      value,
      expiresAt: Date.now() + ttlSeconds * 1000,
    });
  }

  async del(...keys: string[]): Promise<void> {
    for (const key of keys) {
      this.entries.delete(key);
    }
  }

  async setNX(key: string, value: string, ttlSeconds: number): Promise<boolean> {
    if (this.getLive(key) !== undefined) return false;
    await this.set(key, value, ttlSeconds);
    return true;
  }

  /**
   * Returns the remaining TTL of `key` in milliseconds.
   * - Key exists with TTL: remaining ms (>= 0, floored to 0 if past due).
   * - Key does not exist (or is expired): -2.
   *
   * Fulfils the optional `IRateLimitStore.getRemainingTtl` contract so that
   * SlidingWindow, FixedWindow, and LeakyBucket return accurate `retryAfter`
   * values (actual remaining wait, not the full window length).
   */
  async getRemainingTtl(key: string): Promise<number> {
    const entry = this.getLive(key);
    if (!entry) return -2;
    return Math.max(0, entry.expiresAt - Date.now());
  }

  /**
   * Test helper — writes a key with an **absolute** expiry timestamp (ms since
   * epoch) rather than a relative TTL. Use this in tests where you need to
   * pre-populate the store at a precise point in the fake-timer timeline
   * without calling `set()` and relying on `Date.now()`.
   *
   * Prefixed with `_` to signal it is not part of the production API.
   *
   * @example
   * ```typescript
   * jest.useFakeTimers();
   * store._setWithExpiry('key', 'value', Date.now() + 30_000); // expires in 30 s
   * jest.advanceTimersByTime(30_001);
   * expect(await store.get('key')).toBeNull();
   * ```
   */
  _setWithExpiry(key: string, value: string, expiresAt: number): void {
    this.entries.set(key, { value, expiresAt });
  }

  /**
   * Evicts all expired entries in a single pass.
   *
   * Lazy eviction (on individual key access) is sufficient for correctness,
   * but long-running processes accumulate stale entries that lazy eviction
   * alone will never visit. Either pass `cleanupIntervalMs` to the constructor
   * for automatic periodic cleanup, or call this manually on a schedule.
   */
  cleanup(): void {
    const now = Date.now();
    for (const [key, entry] of this.entries) {
      if (now >= entry.expiresAt) {
        this.entries.delete(key);
      }
    }
  }
}

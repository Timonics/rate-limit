import type { IRateLimitStore } from '../contracts/rate-limit-store.interface';

export interface SlidingWindowOptions {
  /**
   * Maximum number of allowed requests within the rolling time window.
   * Must be a positive integer.
   */
  limit: number;

  /**
   * Length of the rolling window in seconds.
   * Must be a positive integer.
   */
  windowSeconds: number;

  /**
   * Prefix applied to all rate limit keys, e.g., 'login:ip' or 'api:user'.
   * This prevents collisions between different rate limiters using the same store.
   */
  keyPrefix: string;
}

export interface RateLimitResult {
  /**
   * Whether the request is allowed (i.e., current count <= limit).
   */
  allowed: boolean;

  /**
   * Current number of requests counted in the rolling window.
   */
  count: number;

  /**
   * Number of requests still allowed before hitting the limit.
   * Equals `max(0, limit - count)`.
   */
  remaining: number;

  /**
   * Seconds to wait until the window resets, but only when `allowed` is false.
   * For allowed requests this field is `undefined`.
   *
   * When the backing store implements `getRemainingTtl`, this reflects the
   * actual remaining TTL of the key (accurate to the second). Otherwise it
   * falls back to the full `windowSeconds` (conservative upper bound).
   */
  retryAfter?: number;
}

/**
 * ⚠ **Naming note**: Despite the name, this is a **fixed-window counter**, not
 * a true sliding window. The window anchors to the first request in a period.
 *
 * **Boundary burst vulnerability**: a caller can send `limit` requests just
 * before a window closes and `limit` more just after it opens, landing
 * `2 × limit` requests within a very short window. For the `loginIpWindow`
 * preset (limit=20, window=10 min), this allows 40 login attempts in under
 * 2 seconds at the boundary.
 *
 * **Mitigation**: always pair this limiter with {@link FailureCounter} on
 * authentication endpoints. `SlidingWindow` is the first coarse line of
 * defence; `FailureCounter` is the authoritative per-account lockout.
 *
 * A true sliding window using sorted sets (ZADD / ZREMRANGEBYSCORE / ZCARD) would
 * eliminate this gap but requires O(log N) per request and cannot be implemented
 * via the current `IRateLimitStore` interface without a breaking change.
 *
 * **Memory**: one counter key per identifier, O(1) per check.
 *
 * @example
 * ```typescript
 * const store = new RedisStore(redisClient);
 * const limiter = new SlidingWindow(store, {
 *   limit: 5,
 *   windowSeconds: 60,
 *   keyPrefix: 'login:ip'
 * });
 *
 * const result = await limiter.check('192.168.1.1');
 * if (!result.allowed) {
 *   throw new Error(`Rate limit exceeded. Retry after ${result.retryAfter}s`);
 * }
 * ```
 */
/**
 * Fixed-window counter (formerly named `SlidingWindow` — see deprecation note below).
 *
 * ⚠ **Naming note**: Despite the original name, this is a **fixed-window counter**,
 * not a true sliding window. The window anchors to the first request in a period.
 * Use `FixedWindowCounter` in new code; the `SlidingWindow` alias is retained for
 * backwards compatibility and will be removed in a future major release.
 */
export class FixedWindowCounter {
  private readonly store: IRateLimitStore;
  private readonly opts: Readonly<SlidingWindowOptions>;

  constructor(store: IRateLimitStore, opts: SlidingWindowOptions) {
    if (!opts.limit || opts.limit <= 0) {
      throw new Error(
        `SlidingWindow: 'limit' must be a positive integer (got ${opts.limit})`,
      );
    }
    if (!opts.windowSeconds || opts.windowSeconds <= 0) {
      throw new Error(
        `SlidingWindow: 'windowSeconds' must be a positive integer (got ${opts.windowSeconds})`,
      );
    }
    this.store = store;
    this.opts = { ...opts }; // defensive copy
  }

  /**
   * Checks the rate limit for a given identifier (e.g., IP address, user ID).
   *
   * The identifier is combined with the configured `keyPrefix` to form the
   * storage key. This method is the main entry point for middleware/guards.
   *
   * @param identifier - Unique string identifying the client (e.g., IP, user id).
   * @returns A promise that resolves to the rate limit decision.
   */
  async check(identifier: string): Promise<RateLimitResult> {
    const key = `${this.opts.keyPrefix}:${identifier}`;
    return this.checkKey(key);
  }

  /**
   * Checks the rate limit directly against a fully qualified key.
   *
   * This method is useful when the caller has already constructed a key,
   * for example when combining multiple dimensions (IP + user agent) or
   * when the store is shared across different limiters with custom keys.
   *
   * @param key - Complete rate limit key (including any prefix).
   * @returns A promise that resolves to the rate limit decision.
   */
  async checkKey(key: string): Promise<RateLimitResult> {
    // Increment returns the new count; the store sets TTL only on first increment.
    const count = await this.store.increment(key, this.opts.windowSeconds);

    const allowed = count <= this.opts.limit;
    const remaining = Math.max(0, this.opts.limit - count);

    let retryAfter: number | undefined;
    if (!allowed) {
      if (typeof this.store.getRemainingTtl === 'function') {
        // Use accurate remaining TTL when the store supports it.
        const remainingMs = await this.store.getRemainingTtl(key);
        retryAfter = remainingMs >= 0
          ? Math.max(1, Math.ceil(remainingMs / 1000))
          : this.opts.windowSeconds;
      } else {
        // Conservative fallback: tell the client to wait the full window.
        retryAfter = this.opts.windowSeconds;
      }
    }

    return {
      allowed,
      count,
      remaining,
      retryAfter,
    };
  }
}

/** Type alias kept for backwards compatibility. Use {@link SlidingWindowOptions} in new code. */
export type FixedWindowCounterOptions = SlidingWindowOptions;

/**
 * @deprecated Renamed to {@link FixedWindowCounter}. "SlidingWindow" was a misnomer —
 * this is a fixed-window counter, not a true sliding window. This alias will be
 * removed in a future major version.
 */
export { FixedWindowCounter as SlidingWindow };

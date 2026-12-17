import type { IRateLimitStore } from '../contracts/rate-limit-store.interface';

export interface LeakyBucketOptions {
  /**
   * Minimum number of seconds that must elapse between two consecutive
   * actions from the same identifier. No burst is allowed.
   * Must be a positive integer.
   */
  intervalSeconds: number;

  /**
   * Prefix applied to all rate limit keys, e.g., 'sms:user' or 'email:ip'.
   * Prevents key collisions between different limiters using the same store.
   */
  keyPrefix: string;
}

export interface LeakyBucketResult {
  /**
   * Whether the action is allowed now.
   * - true: the key was not present, so we set it with TTL = intervalSeconds.
   * - false: the key already exists → the interval has not yet elapsed.
   */
  allowed: boolean;

  /**
   * Seconds to wait until the next allowed attempt.
   * Present only when `allowed` is false.
   *
   * When the backing store implements `getRemainingTtl`, this reflects the
   * actual remaining TTL of the key (accurate to the second). Otherwise
   * equals the full `intervalSeconds` (conservative upper bound).
   */
  retryAfter?: number;
}

/**
 * Leaky Bucket rate limiter that enforces a strict, burst‑free interval.
 *
 * The algorithm is extremely simple: it uses `setNX` (SET if Not eXists)
 * with a TTL equal to the required interval. If the key does not exist,
 * we create it and allow the request. If it already exists, the interval
 * has not yet elapsed, so the request is blocked.
 *
 * This is the correct choice for SMS sending, password reset emails,
 * or any operation where even a single extra request in quick succession
 * creates cost or security risk. Users do not accumulate "credits" during
 * idle periods – they always wait the full interval.
 *
 * Because it relies on `setNX`, the check is atomic on both Redis
 * (via `SET ... NX EX`) and the in‑memory store (which implements
 * the same atomic semantics). No race condition exists between checking
 * and setting the key.
 *
 * @example
 * ```typescript
 * const store = new RedisStore(redisClient);
 * const smsLimiter = new LeakyBucket(store, {
 *   intervalSeconds: 30,   // one SMS per 30 seconds
 *   keyPrefix: 'sms:user'
 * });
 *
 * const result = await smsLimiter.check('user-123');
 * if (!result.allowed) {
 *   throw new Error(`Please wait ${result.retryAfter} seconds before sending another SMS.`);
 * }
 * // Send SMS...
 * ```
 */
export class LeakyBucket {
  private readonly store: IRateLimitStore;
  private readonly opts: Readonly<LeakyBucketOptions>;

  constructor(store: IRateLimitStore, opts: LeakyBucketOptions) {
    if (!opts.intervalSeconds || opts.intervalSeconds <= 0) {
      throw new Error(
        `LeakyBucket: 'intervalSeconds' must be a positive integer (got ${opts.intervalSeconds})`,
      );
    }
    this.store = store;
    this.opts = { ...opts }; // defensive copy
  }

  /**
   * Checks whether an action is allowed for the given identifier.
   *
   * The identifier is combined with `keyPrefix` to form the storage key.
   * This method is the main entry point for middlewares / guards.
   *
   * @param identifier - Unique string identifying the client (e.g., user ID, IP).
   * @returns Result object with `allowed` flag and optional `retryAfter`.
   */
  async check(identifier: string): Promise<LeakyBucketResult> {
    const key = `${this.opts.keyPrefix}:${identifier}`;
    return this.checkKey(key);
  }

  /**
   * Checks the rate limit directly against a fully qualified key.
   *
   * Useful when the caller has pre‑constructed the key, for example
   * when combining multiple dimensions (IP + user agent) or when
   * the store is shared across different limiters.
   *
   * @param key - Complete rate limit key (including any prefix).
   * @returns Result object with `allowed` flag and optional `retryAfter`.
   */
  async checkKey(key: string): Promise<LeakyBucketResult> {
    // Atomic: set key = "1" only if it does not exist, with TTL = intervalSeconds.
    const set = await this.store.setNX(key, '1', this.opts.intervalSeconds);

    if (set) {
      return { allowed: true };
    }

    // Key already exists — interval has not elapsed.
    // Use accurate remaining TTL if the store supports it.
    let retryAfter = this.opts.intervalSeconds;
    if (typeof this.store.getRemainingTtl === 'function') {
      const remainingMs = await this.store.getRemainingTtl(key);
      if (remainingMs >= 0) {
        retryAfter = Math.max(1, Math.ceil(remainingMs / 1000));
      }
    }

    return { allowed: false, retryAfter };
  }
}

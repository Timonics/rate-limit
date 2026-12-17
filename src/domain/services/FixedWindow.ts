import type { IRateLimitStore } from '../contracts/rate-limit-store.interface';

export interface FixedWindowOptions {
  /**
   * Maximum number of allowed requests within the fixed time window.
   * Must be a positive integer.
   */
  limit: number;

  /**
   * Length of the fixed window in seconds. The window is anchored to the
   * first request: the TTL is set once on the initial increment and never
   * extended. When the key expires a new window begins automatically.
   * Must be a positive integer.
   */
  windowSeconds: number;

  /**
   * Prefix applied to all rate limit keys, e.g., 'sms:phone' or 'api:user'.
   * Prevents key collisions between different limiters sharing the same store.
   */
  keyPrefix: string;
}

export interface FixedWindowResult {
  /**
   * Whether the request is allowed (i.e., current count <= limit).
   */
  allowed: boolean;

  /**
   * Current number of requests counted in the window. This value includes
   * the current call — even when `allowed` is false — because the counter
   * increments unconditionally. See class documentation for the rationale.
   */
  count: number;

  /**
   * Number of requests still allowed before hitting the limit.
   * Equals `max(0, limit - count)`.
   */
  remaining: number;

  /**
   * Seconds to wait until the window resets, but only when `allowed` is false.
   *
   * When the backing store implements `getRemainingTtl`, this reflects the
   * actual remaining TTL of the key. Otherwise falls back to the full
   * `windowSeconds` (conservative upper bound).
   */
  retryAfter?: number;
}

/**
 * Fixed window rate limiter for hard caps within a discrete time period.
 *
 * The window is anchored to the **first** request: on the initial call the
 * store creates the counter with a TTL of `windowSeconds`. Every subsequent
 * call within the same window increments that counter without resetting the
 * TTL. When the key expires the counter disappears and the next call starts
 * a fresh window.
 *
 * **Increment-on-block is intentional.** The counter increments on every
 * call, including blocked ones. If someone is hammering the endpoint they
 * burn through their daily cap faster — this is the correct behaviour for
 * toll fraud prevention and SMS abuse scenarios.
 *
 * Use this limiter when the business rule is itself stated as a fixed window:
 * "no more than 10 SMS per day per phone number". For smoothed traffic shaping
 * prefer {@link SlidingWindow}; for strict burst-free intervals prefer
 * {@link LeakyBucket}.
 *
 * @example
 * ```typescript
 * const store = new RedisStore(redisClient);
 * const limiter = new FixedWindow(store, {
 *   limit: 10,
 *   windowSeconds: 86400, // 1 day
 *   keyPrefix: 'sms:phone'
 * });
 *
 * const result = await limiter.check('+2348012345678');
 * if (!result.allowed) {
 *   throw new Error('Daily SMS limit reached.');
 * }
 * // Send SMS…
 * ```
 */
export class FixedWindow {
  private readonly store: IRateLimitStore;
  private readonly opts: Readonly<FixedWindowOptions>;

  constructor(store: IRateLimitStore, opts: FixedWindowOptions) {
    if (!opts.limit || opts.limit <= 0) {
      throw new Error(
        `FixedWindow: 'limit' must be a positive integer (got ${opts.limit})`,
      );
    }
    if (!opts.windowSeconds || opts.windowSeconds <= 0) {
      throw new Error(
        `FixedWindow: 'windowSeconds' must be a positive integer (got ${opts.windowSeconds})`,
      );
    }
    this.store = store;
    this.opts = { ...opts }; // defensive copy
  }

  /**
   * Checks the rate limit for a given identifier (e.g., phone number, user ID).
   *
   * The identifier is combined with the configured `keyPrefix` to form the
   * storage key. This method is the main entry point for middleware/guards.
   *
   * @param identifier - Unique string identifying the client (e.g., phone number, user ID).
   * @returns A promise that resolves to the rate limit decision.
   */
  async check(identifier: string): Promise<FixedWindowResult> {
    const key = `${this.opts.keyPrefix}:${identifier}`;
    return this.checkKey(key);
  }

  /**
   * Checks the rate limit directly against a fully qualified key.
   *
   * Useful when the caller has pre-constructed the key, for example when
   * combining multiple dimensions (phone + country code) or when the store
   * is shared across different limiters with custom key schemes.
   *
   * @param key - Complete rate limit key (including any prefix).
   * @returns A promise that resolves to the rate limit decision.
   */
  async checkKey(key: string): Promise<FixedWindowResult> {
    // increment() sets the TTL only on the first call (count === 1), anchoring
    // the window boundary. Subsequent increments do not reset the TTL.
    const count = await this.store.increment(key, this.opts.windowSeconds);

    const allowed = count <= this.opts.limit;
    const remaining = Math.max(0, this.opts.limit - count);

    let retryAfter: number | undefined;
    if (!allowed) {
      if (typeof this.store.getRemainingTtl === 'function') {
        const remainingMs = await this.store.getRemainingTtl(key);
        retryAfter = remainingMs >= 0
          ? Math.max(1, Math.ceil(remainingMs / 1000))
          : this.opts.windowSeconds;
      } else {
        retryAfter = this.opts.windowSeconds;
      }
    }

    return { allowed, count, remaining, retryAfter };
  }
}

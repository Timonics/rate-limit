import type { IRateLimitStore } from '../contracts/rate-limit-store.interface';

interface BucketState {
  /** Current token count. May be fractional — tracked internally for accurate accumulation. */
  tokens: number;
  /** Unix timestamp (ms) of the last state write. Used to compute elapsed time for lazy refill. */
  lastRefill: number;
}

export interface TokenBucketOptions {
  /**
   * Maximum tokens the bucket can hold.
   * Equals the maximum burst size — a client starting from idle may make
   * this many requests immediately before being throttled.
   */
  capacity: number;

  /**
   * Tokens added to the bucket per second of idle time.
   * Determines the sustained request rate: `refillRate` requests per second.
   * E.g. `refillRate: 5` with `capacity: 20` allows bursts of 20 then
   * a steady 5 req/s.
   */
  refillRate: number;

  /**
   * Prefix applied to all rate limit keys, e.g. `'api:user'` or `'api:project'`.
   * Prevents key collisions when multiple limiters share the same store.
   */
  keyPrefix: string;
}

export interface TokenBucketResult {
  /**
   * Whether the request is allowed (bucket had at least one token).
   */
  allowed: boolean;

  /**
   * Token count after lazy refill but **before** this request's deduction.
   * Floored to an integer — fractional tokens are tracked internally for
   * accurate accumulation but not meaningful to callers.
   * Useful for `X-RateLimit-Limit` style diagnostics.
   */
  tokens: number;

  /**
   * Token count remaining **after** this request's deduction.
   * Always 0 when `allowed` is false (< 1 token was available).
   * Use this for the `X-RateLimit-Remaining` response header.
   */
  remaining: number;
}

/**
 * Token bucket rate limiter for burst-tolerant API throttling.
 *
 * Tokens accumulate while the client is idle (up to `capacity`) and are
 * consumed one per request. A client that has been idle will absorb a burst
 * of up to `capacity` requests before being throttled to the sustained rate
 * of `refillRate` requests per second.
 *
 * Use this algorithm for **post-authentication** API endpoints where a
 * legitimate authenticated user may reasonably burst a few requests in quick
 * succession (e.g. a dashboard loading three parallel API calls). For auth
 * gate protection use {@link LeakyBucket} (zero-burst) or
 * {@link FailureCounter} (account lockout). For hard per-period caps use
 * {@link FixedWindow}.
 *
 * ## Lazy refill
 *
 * There is no background timer or scheduled job. On every `check` call the
 * stored state is read, `elapsed × refillRate` tokens are credited (capped at
 * `capacity`), one token is deducted if the bucket is not empty, and the new
 * state is written back.
 *
 * State is stored as a single JSON value `{ tokens, lastRefill }` so only one
 * key per identifier is required.
 *
 * ## Atomicity
 *
 * When the backing store implements the optional `atomicTokenBucketCheck`
 * method (e.g. {@link RedisStore} via Lua), `checkKey` delegates to it and
 * the entire GET → compute → SET runs as a single atomic Redis command.
 * This eliminates the double-allow race that can occur when two requests arrive
 * simultaneously with exactly 1 token remaining.
 *
 * {@link InMemoryStore} does not implement `atomicTokenBucketCheck` because
 * Node.js's single-threaded event loop already provides the equivalent guarantee.
 *
 * @example
 * ```typescript
 * const store = new RedisStore(redisClient);
 * const limiter = new TokenBucket(store, {
 *   capacity: 20,
 *   refillRate: 5,  // 5 tokens/s = sustained 5 req/s, burst up to 20
 *   keyPrefix: 'api:user',
 * });
 *
 * const result = await limiter.check(req.user.id);
 * if (!result.allowed) {
 *   res.set('X-RateLimit-Remaining', '0');
 *   throw new TooManyRequestsException();
 * }
 * res.set('X-RateLimit-Remaining', String(result.remaining));
 * ```
 */
export class TokenBucket {
  private readonly store: IRateLimitStore;
  private readonly opts: Readonly<TokenBucketOptions>;

  constructor(store: IRateLimitStore, opts: TokenBucketOptions) {
    if (opts.capacity <= 0) {
      throw new Error(`TokenBucket: 'capacity' must be a positive number (got ${opts.capacity})`);
    }
    if (opts.refillRate <= 0) {
      throw new Error(`TokenBucket: 'refillRate' must be a positive number (got ${opts.refillRate})`);
    }
    this.store = store;
    this.opts = { ...opts }; // defensive copy
  }

  /**
   * Checks the rate limit for a given identifier (e.g., user ID, API key).
   *
   * The identifier is combined with `keyPrefix` to form the storage key.
   * This method is the main entry point for middleware/guards.
   *
   * @param identifier - Unique string identifying the client.
   * @returns A promise that resolves to the rate limit decision.
   */
  async check(identifier: string): Promise<TokenBucketResult> {
    const key = `${this.opts.keyPrefix}:${identifier}`;
    return this.checkKey(key);
  }

  /**
   * Checks the rate limit directly against a fully qualified key.
   *
   * When the backing store provides `atomicTokenBucketCheck`, the operation
   * runs atomically (single Redis Lua call). Otherwise the non-atomic
   * GET → compute → SET path is used, which is safe for InMemoryStore
   * (single-threaded) but may allow an occasional extra request at the
   * capacity boundary in Redis under high concurrency.
   *
   * @param key - Complete rate limit key (including any prefix).
   * @returns A promise that resolves to the rate limit decision.
   */
  async checkKey(key: string): Promise<TokenBucketResult> {
    // Prefer the atomic store method when available (e.g. RedisStore via Lua).
    if (typeof this.store.atomicTokenBucketCheck === 'function') {
      const now = Date.now();
      const ttl = Math.ceil(this.opts.capacity / this.opts.refillRate);
      return this.store.atomicTokenBucketCheck(
        key,
        this.opts.capacity,
        this.opts.refillRate,
        now,
        ttl,
      );
    }

    // Non-atomic fallback: safe for InMemoryStore (Node.js is single-threaded).
    return this._checkKeyNonAtomic(key);
  }

  private async _checkKeyNonAtomic(key: string): Promise<TokenBucketResult> {
    const now = Date.now();
    const raw = await this.store.get(key);

    let tokens: number;

    if (raw === null) {
      // Fresh bucket: start at full capacity so new clients are not immediately throttled.
      tokens = this.opts.capacity;
    } else {
      let state: BucketState | undefined;
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (
          typeof parsed === 'object' &&
          parsed !== null &&
          typeof (parsed as BucketState).tokens === 'number' &&
          typeof (parsed as BucketState).lastRefill === 'number' &&
          Number.isFinite((parsed as BucketState).tokens) &&
          Number.isFinite((parsed as BucketState).lastRefill)
        ) {
          state = parsed as BucketState;
        }
      } catch {
        // JSON parse error — treat as missing key (reset to full capacity).
      }

      if (!state) {
        // Corrupted or unrecognised state: reset to full capacity.
        tokens = this.opts.capacity;
      } else {
        const elapsedSeconds = (now - state.lastRefill) / 1000;
        // Lazy refill: credit elapsed × refillRate tokens, capped at capacity.
        tokens = Math.min(
          this.opts.capacity,
          state.tokens + elapsedSeconds * this.opts.refillRate,
        );
      }
    }

    const allowed = tokens >= 1;
    const newTokens = allowed ? tokens - 1 : tokens;

    // Only write state when the request is allowed. Skipping the write on
    // blocked requests means the key TTL is not reset — the bucket expires
    // naturally `capacity/refillRate` seconds after the last allowed request,
    // which is exactly correct. Tokens accumulate from the last write's
    // `lastRefill` timestamp, so no refill precision is lost.
    if (allowed) {
      // TTL: time for a completely empty bucket to fully refill.
      const ttl = Math.ceil(this.opts.capacity / this.opts.refillRate);
      const state: BucketState = { tokens: newTokens, lastRefill: now };
      await this.store.set(key, JSON.stringify(state), ttl);
    }

    return {
      allowed,
      // Fractional tokens are tracked internally for accurate accumulation;
      // floor to integers for caller-facing values (HTTP headers, logs).
      tokens: Math.floor(tokens),
      remaining: Math.floor(newTokens),
    };
  }
}

export interface IRateLimitStore {
  /**
   * Atomically increments the counter at `key`. Sets the TTL only on the
   * very first increment (count === 1) so the window is never extended by
   * subsequent requests.
   */
  increment(key: string, ttlSeconds: number): Promise<number>;

  /** Returns the raw string value at `key`, or null if missing / expired. */
  get(key: string): Promise<string | null>;

  /** Unconditionally writes `value` at `key` with a fresh TTL. */
  set(key: string, value: string, ttlSeconds: number): Promise<void>;

  /** Removes one or more keys. Non-existent keys are silently ignored. */
  del(...keys: string[]): Promise<void>;

  /**
   * Sets `key` to `value` with `ttlSeconds` only when the key does not
   * already exist (SET … NX semantics). Returns `true` if the key was
   * written, `false` if it already existed.
   *
   * **Atomicity requirement**: the existence check and the write MUST be
   * a single atomic operation. A non-atomic implementation (GET then SET)
   * creates a race window where two concurrent callers can both see the
   * key as absent and both write it — breaking {@link LeakyBucket}'s
   * one-request-per-interval guarantee.
   *
   * Built-in implementations satisfy this:
   * - `RedisStore` uses Redis `SET … NX EX` (atomic at the server level).
   * - `InMemoryStore` runs in Node.js's single-threaded event loop, so
   *   no concurrent JavaScript can interleave between the check and write.
   *
   * Third-party store implementations must use an equivalent atomic
   * primitive (e.g. a database `INSERT … ON CONFLICT DO NOTHING` with a
   * TTL side-effect, or a compare-and-swap operation).
   */
  setNX(key: string, value: string, ttlSeconds: number): Promise<boolean>;

  /**
   * Returns the remaining TTL of `key` in **milliseconds**.
   *
   * Optional capability used by SlidingWindow, FixedWindow, and LeakyBucket to
   * return an accurate `retryAfter` value instead of the conservative
   * full-window approximation.
   *
   * - If the key exists and has a TTL: returns remaining ms (>= 0).
   * - If the key exists but has no TTL (persistent): returns -1.
   * - If the key does not exist: returns -2.
   *
   * When not implemented (undefined), callers fall back to returning the full
   * `windowSeconds` / `intervalSeconds` as `retryAfter`.
   */
  getRemainingTtl?(key: string): Promise<number>;

  /**
   * Atomically checks and updates a token bucket state.
   *
   * Optional capability for stores that can perform the full
   * GET → compute → SET sequence in a single atomic operation (e.g., Redis
   * via Lua). When implemented, `TokenBucket` uses this instead of the
   * non-atomic three-step path to prevent double-allow races at the
   * capacity boundary.
   *
   * `InMemoryStore` does not need to implement this — Node.js's single-
   * threaded event loop provides the same atomicity guarantee.
   *
   * @param key        - Fully-qualified store key.
   * @param capacity   - Maximum token count.
   * @param refillRate - Tokens added per second of idle time.
   * @param nowMs      - Current Unix time in milliseconds (`Date.now()`).
   * @param ttlSeconds - Key expiry: time for an empty bucket to fully refill.
   * @returns allowed flag, token count before deduction, and remaining count after.
   */
  atomicTokenBucketCheck?(
    key: string,
    capacity: number,
    refillRate: number,
    nowMs: number,
    ttlSeconds: number,
  ): Promise<{ allowed: boolean; tokens: number; remaining: number }>;

  /**
   * Atomically increments the failure counter and, when the threshold is
   * reached, writes the lock key in the same Lua transaction.
   *
   * Optional capability for Redis-backed stores. Eliminates the gap between
   * the INCR and the SET lock commands in `FailureCounter.recordFailure`:
   * if the process crashes between those two calls the account stays unlocked
   * despite passing the failure threshold. When this method is present,
   * `FailureCounter` uses it instead of the two-step path.
   *
   * `InMemoryStore` does not implement this — Node.js's event loop already
   * provides the equivalent guarantee for single-process deployments.
   *
   * @param counterKey  - Fully-qualified failure counter key.
   * @param lockKey     - Fully-qualified lock flag key.
   * @param counterTtl  - Failure-counter window in seconds.
   * @param maxFailures - Failure threshold that triggers the lock.
   * @param lockTtl     - Lock duration in seconds (pre-computed by the caller
   *                      as `backoff(maxFailures)` — conservative initial TTL).
   *
   * **Redis Cluster note**: `counterKey` and `lockKey` must share the same
   * hash tag (e.g. `{login}:fail:email` and `{login}:lock:email`) so that
   * both keys land on the same cluster slot and the multi-key Lua operation
   * does not raise a CROSSSLOT error.
   */
  atomicIncrementAndLock?(
    counterKey: string,
    lockKey: string,
    counterTtl: number,
    maxFailures: number,
    lockTtl: number,
  ): Promise<{ failures: number; locked: boolean }>;
}

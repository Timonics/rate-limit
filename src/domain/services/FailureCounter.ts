import type { IRateLimitStore } from '../contracts/rate-limit-store.interface';

/**
 * Default exponential backoff: lock duration doubles every 5 cumulative failures,
 * starting at 30 s and capped at 1 hour.
 *
 * failures | lock TTL
 * ---------|----------
 *   1–4    | 15 s  (below a typical maxFailures; included for safety)
 *   5–9    | 30 s
 *  10–14   | 60 s
 *  15–19   | 120 s
 *  20–24   | 240 s
 *  25–29   | 480 s
 *  30–34   | 960 s
 *  35–39   | 1920 s
 *    40+   | 3600 s (cap)
 *
 * Note: this formula produces 15 s for failures 1–4. If your `maxFailures`
 * is below 5, the first lockout will be only 15 s. Either increase
 * `maxFailures` to at least 5, or supply a custom `backoff` function.
 */
const DEFAULT_BACKOFF = (failures: number): number =>
  Math.min(30 * 2 ** (Math.floor(failures / 5) - 1), 3600);

export interface FailureCounterOptions {
  /**
   * Number of failures after which the identifier is locked.
   */
  maxFailures: number;

  /**
   * Lifetime of the failure counter key in seconds.
   * The window anchors to the first failure; if no further failures occur
   * within this period the counter expires and the slate is wiped automatically.
   */
  windowSeconds: number;

  /**
   * Key prefix for the failure counter, e.g. `'fail:login'` or `'fail:otp'`.
   * The full key is `${keyPrefix}:${identifier}`.
   */
  keyPrefix: string;

  /**
   * Key prefix for the lock flag, e.g. `'lock:login'` or `'lock:otp'`.
   * The full key is `${lockKeyPrefix}:${identifier}`.
   * Must be distinct from `keyPrefix` to avoid collisions.
   */
  lockKeyPrefix: string;

  /**
   * Returns the number of seconds the lock should be held given the current
   * cumulative failure count. Defaults to the built-in exponential schedule.
   *
   * For a flat lockout (e.g. OTP — 15 min regardless of history)
   * pass `backoff: () => 900`.
   */
  backoff?: (failures: number) => number;
}

export interface RecordFailureResult {
  /**
   * Whether the identifier is now locked (failures >= maxFailures).
   */
  locked: boolean;

  /**
   * Total cumulative failures recorded in the current window, including
   * this call. Continues to increment beyond maxFailures as the caller
   * keeps recording — each extra failure extends the lock with a higher
   * backoff value, burning through the window faster for repeat abusers.
   */
  failures: number;
}

/**
 * Failure-counting rate limiter for account lockout and brute-force protection.
 *
 * Maintains **two independent store keys** per identifier:
 *
 * | Key | Purpose | TTL |
 * |-----|---------|-----|
 * | `keyPrefix:id` | Cumulative failure count | `windowSeconds` from first failure |
 * | `lockKeyPrefix:id` | Lock flag | `backoff(failures)` at time of lock |
 *
 * ## Caller responsibility — read this before wiring
 *
 * **The guard/middleware calls only {@link isLocked}.** It must never call
 * {@link recordFailure} because at guard time the credentials have not yet been
 * verified; the guard cannot know whether the attempt would have succeeded.
 *
 * The auth service (or use-case layer) calls {@link recordFailure} after a
 * confirmed credential failure, and {@link reset} after a confirmed success.
 *
 * ```typescript
 * // Cerberus LoginUseCase pattern:
 * async validateLogin(email: string, password: string) {
 *   if (await this.accountLock.isLocked(email)) {
 *     throw new TooManyRequestsException();
 *   }
 *   const valid = await this.checkPassword(email, password);
 *   if (!valid) {
 *     await this.accountLock.recordFailure(email);
 *     throw new UnauthorizedException();
 *   }
 *   await this.accountLock.reset(email);
 *   return this.issueTokens(email);
 * }
 * ```
 *
 * ## Backoff
 *
 * The lock TTL grows with cumulative failures so repeat abusers face
 * progressively longer lockouts within the same `windowSeconds` period.
 * Inject a custom `backoff` for flat or non-standard schedules.
 *
 * ## Low maxFailures warning
 *
 * With the default exponential backoff, `maxFailures < 5` produces a first
 * lockout of only 15 seconds. The constructor emits a warning for this
 * combination unless a custom `backoff` is provided.
 *
 * @example
 * ```typescript
 * const store = new RedisStore(redisClient);
 *
 * // Default exponential lockout (Cerberus login)
 * const loginLock = new FailureCounter(store, {
 *   maxFailures: 5,
 *   windowSeconds: 3600,
 *   keyPrefix: 'fail:login',
 *   lockKeyPrefix: 'lock:login',
 * });
 *
 * // Flat 15-min OTP lockout
 * const otpLock = new FailureCounter(store, {
 *   maxFailures: 5,
 *   windowSeconds: 3600,
 *   keyPrefix: 'fail:otp',
 *   lockKeyPrefix: 'lock:otp',
 *   backoff: () => 900,
 * });
 * ```
 */
export class FailureCounter {
  private readonly store: IRateLimitStore;
  private readonly opts: Readonly<FailureCounterOptions>;
  private readonly backoff: (failures: number) => number;

  constructor(store: IRateLimitStore, opts: FailureCounterOptions) {
    this.store = store;
    this.opts = { ...opts }; // defensive copy
    this.backoff = opts.backoff ?? DEFAULT_BACKOFF;

    if (opts.maxFailures < 5 && !opts.backoff) {
      console.warn(
        `[FailureCounter] maxFailures=${opts.maxFailures} with the default exponential ` +
        `backoff produces only a 15 s initial lockout (the formula is optimised for ` +
        `maxFailures >= 5). Consider raising maxFailures or supplying a custom backoff.`,
      );
    }

    // Warn when one prefix uses a Redis Cluster hash tag {…} and the other
    // doesn't, or when they use *different* hash tags. In both cases the two
    // keys land on different hash slots and any Lua script that touches both
    // (atomicIncrementAndLock) will throw CROSSSLOT at runtime.
    const tagOf = (prefix: string) => (prefix.match(/\{([^}]*)\}/) ?? [])[1];
    const counterTag = tagOf(opts.keyPrefix);
    const lockTag    = tagOf(opts.lockKeyPrefix);
    const eitherHasTag = counterTag !== undefined || lockTag !== undefined;
    if (eitherHasTag && counterTag !== lockTag) {
      console.warn(
        `[FailureCounter] hash tag mismatch: keyPrefix="${opts.keyPrefix}" has tag ` +
        `"${counterTag ?? '(none)'}" but lockKeyPrefix="${opts.lockKeyPrefix}" has tag ` +
        `"${lockTag ?? '(none)'}". On a Redis Cluster both keys must share the same ` +
        `hash tag (e.g. {login}) so they land on the same slot. ` +
        `atomicIncrementAndLock will throw CROSSSLOT at runtime.`,
      );
    }
  }

  /**
   * Returns `true` when the identifier is currently locked out.
   *
   * This is the **only** method a guard or middleware should call.
   * Reject the request immediately if locked — do not attempt credential
   * verification and do not call {@link recordFailure}.
   *
   * @param identifier - Unique string identifying the subject (e.g., email, phone).
   */
  async isLocked(identifier: string): Promise<boolean> {
    const lockKey = `${this.opts.lockKeyPrefix}:${identifier}`;
    return (await this.store.get(lockKey)) !== null;
  }

  /**
   * Records a failure for the identifier and returns the updated state.
   *
   * Call this **only after a confirmed credential failure** (wrong password,
   * invalid OTP). Never call it inside a guard — see class documentation.
   *
   * When `failures >= maxFailures` the lock key is written (or refreshed) with
   * a TTL of `backoff(failures)`. Each additional failure beyond the threshold
   * extends the lock with a longer TTL, so attackers who keep hammering burn
   * through their window faster.
   *
   * @param identifier - Unique string identifying the subject.
   * @returns The current failure count and whether the identifier is now locked.
   * @throws If the lock write fails (store error) — caller must handle / retry.
   */
  async recordFailure(identifier: string): Promise<RecordFailureResult> {
    const counterKey = `${this.opts.keyPrefix}:${identifier}`;
    const lockKey = `${this.opts.lockKeyPrefix}:${identifier}`;

    if (typeof this.store.atomicIncrementAndLock === 'function') {
      // Atomic path: single Lua transaction — no gap between INCR and SET lock.
      // The Lua script uses backoff(maxFailures) as the initial lock TTL, which is
      // correct on the first lockout. For repeat hammerers (failures > maxFailures)
      // the returned failures count lets us compute the accurate backoff and refresh
      // the lock with the correct (longer) TTL. The lock is already set by Lua so
      // a crash here only means a slightly shorter lockout — not a missing lock.
      const initialLockTtl = this.backoff(this.opts.maxFailures);
      const result = await this.store.atomicIncrementAndLock(
        counterKey, lockKey, this.opts.windowSeconds, this.opts.maxFailures, initialLockTtl,
      );
      if (result.locked && result.failures > this.opts.maxFailures) {
        const accurateLockTtl = this.backoff(result.failures);
        if (accurateLockTtl !== initialLockTtl) {
          await this.store.set(lockKey, '1', accurateLockTtl);
        }
      }
      return result;
    }

    // Non-atomic fallback for stores without Lua support (e.g. InMemoryStore).
    // Node.js's single-threaded event loop makes this safe in-process.
    const failures = await this.store.increment(counterKey, this.opts.windowSeconds);

    if (failures >= this.opts.maxFailures) {
      const lockTtl = this.backoff(failures);
      try {
        await this.store.set(lockKey, '1', lockTtl);
      } catch (err) {
        // Surface the store failure explicitly — silent drop would leave the
        // account unlocked despite exceeding the threshold.
        throw new Error(
          `FailureCounter: lock write failed for key '${lockKey}' after ${failures} failures. ` +
          `The account is NOT locked. Original error: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return { locked: true, failures };
    }

    return { locked: false, failures };
  }

  /**
   * Guard-facing check: returns `allowed: false` when the identifier is currently
   * locked, `allowed: true` otherwise. Does **not** record a failure.
   *
   * The identifier is combined with `lockKeyPrefix` to form the store key, matching
   * the key written by {@link recordFailure}. Use this as the primary entry point
   * in guards/middleware where you only want to inspect — not modify — lock state.
   *
   * **Relationship to {@link isLocked}**: both inspect the same lock key.
   * `isLocked` returns a plain boolean and is the idiomatic choice for
   * application code. `check` returns `{ allowed }` to conform to the shared
   * `{ checkKey(key) }` interface expected by the guard and middleware factories,
   * which call `checkKey` uniformly across all algorithm types.
   *
   * @param identifier - Unique string identifying the subject (e.g., email, userId).
   */
  async check(identifier: string): Promise<{ allowed: boolean }> {
    const lockKey = `${this.opts.lockKeyPrefix}:${identifier}`;
    return this.checkKey(lockKey);
  }

  /**
   * Guard-facing check directly against a fully-qualified lock key.
   *
   * Useful when the caller has pre-constructed the key via {@link buildKey}.
   * Returns `allowed: false` when the lock key exists in the store.
   *
   * @param lockKey - Complete lock key (including prefix), e.g. `'lock:login:alice@example.com'`.
   */
  async checkKey(lockKey: string): Promise<{ allowed: boolean }> {
    const locked = (await this.store.get(lockKey)) !== null;
    return { allowed: !locked };
  }

  /**
   * Clears both the failure counter and the lock for the identifier.
   *
   * Call this after a **confirmed successful** credential verification.
   * This unblocks the identifier and resets the failure count so the
   * next failure starts a fresh window.
   *
   * Keys are deleted sequentially rather than in a single multi-key DEL so
   * that this method works on Redis Cluster regardless of whether the two
   * keys share a hash tag. The window between the two deletes is negligible
   * in practice — if a crash occurs mid-reset the lock TTL will eventually
   * expire on its own.
   *
   * @param identifier - Unique string identifying the subject.
   */
  async reset(identifier: string): Promise<void> {
    const counterKey = `${this.opts.keyPrefix}:${identifier}`;
    const lockKey = `${this.opts.lockKeyPrefix}:${identifier}`;
    await this.store.del(counterKey);
    await this.store.del(lockKey);
  }
}

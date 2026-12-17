import type { IRateLimitStore } from './domain/contracts/rate-limit-store.interface';
import { FixedWindowCounter } from './domain/services/SlidingWindow';
import { FixedWindow } from './domain/services/FixedWindow';
import { LeakyBucket } from './domain/services/LeakyBucket';
import { FailureCounter } from './domain/services/FailureCounter';
import { TokenBucket } from './domain/services/TokenBucket';

/**
 * Static facade that exposes named factory methods for every Timonics
 * rate limiting configuration.
 *
 * Instead of requiring each service to know which algorithm, key prefix, and
 * numeric limits to wire together, this class centralises all presets in one
 * place. Services that need non-standard limits can still instantiate the
 * algorithm classes directly — all are re-exported from the package root.
 *
 * ## Emergency limit overrides
 *
 * All numeric limits can be overridden at startup via environment variables
 * without a code change. This is useful during incidents or traffic spikes
 * where you need to tighten a limit without deploying a new build:
 *
 * | Env variable                        | Default | Controls                        |
 * |-------------------------------------|---------|---------------------------------|
 * | `TIMONICS_RATE_LOGIN_IP_LIMIT`       | 20      | loginIpWindow requests per window |
 * | `TIMONICS_RATE_LOGIN_IP_WINDOW`      | 600     | loginIpWindow window seconds    |
 * | `TIMONICS_RATE_LOGIN_MAX_FAILURES`   | 5       | loginAccountLock threshold      |
 * | `TIMONICS_RATE_SMS_PHONE_MIN_LIMIT`  | 3       | smsPhoneMinuteCap per 10 min    |
 * | `TIMONICS_RATE_SMS_PHONE_DAY_LIMIT`  | 10      | smsPhoneDayCap per 24 h         |
 * | `TIMONICS_RATE_SMS_IP_INTERVAL`      | 30      | smsIpLeaky interval seconds     |
 * | `TIMONICS_RATE_OTP_MAX_FAILURES`     | 5       | otpVerifyCounter threshold      |
 * | `TIMONICS_RATE_API_CAPACITY`         | 20      | apiTokenBucket burst capacity   |
 * | `TIMONICS_RATE_API_REFILL_RATE`      | 5       | apiTokenBucket tokens/second    |
 *
 * ## Usage
 *
 * ```typescript
 * import { TimonicsRateLimit } from '@timonics/rate-limit';
 *
 * // In a NestJS guard:
 * private readonly loginLimit = TimonicsRateLimit.loginIpWindow(this.store);
 * private readonly accountLock = TimonicsRateLimit.loginAccountLock(this.store);
 *
 * // In a resolver:
 * private readonly otpGuard = TimonicsRateLimit.otpVerifyCounter(this.store);
 * ```
 *
 * ## Key namespace map
 *
 * | Method               | Store keys                                          |
 * |----------------------|-----------------------------------------------------|
 * | loginIpWindow        | `login:ip:{ip}`                                     |
 * | loginAccountLock     | `{login}:fail:{email}`, `{login}:lock:{email}`      |
 * | smsPhoneMinuteCap    | `sms:phone:min:{phone}`                             |
 * | smsPhoneDayCap       | `sms:phone:day:{phone}`                             |
 * | smsIpLeaky           | `sms:ip:{ip}`                                       |
 * | otpVerifyCounter     | `{otp}:attempts:{id}`, `{otp}:lock:{id}`            |
 * | apiTokenBucket       | `api:user:{userId}`                                 |
 */
export class TimonicsRateLimit {
  // Static-only class. A private constructor prevents accidental instantiation
  // and signals intent to TypeScript and IDEs.
  private constructor() {}

  // ---------------------------------------------------------------------------
  // Login
  // ---------------------------------------------------------------------------

  /**
   * Fixed-window counter for login attempts by source IP.
   *
   * **20 requests per 10 minutes** per IP address (overridable via env).
   * Attach to the login endpoint before credential verification to slow
   * down password-spraying attacks from a single IP while allowing
   * legitimate users on shared IPs (offices, universities) through.
   *
   * Key: `login:ip:{ip}`
   *
   * @example
   * ```typescript
   * const ipLimit = TimonicsRateLimit.loginIpWindow(store);
   * const result = await ipLimit.check(clientIp);
   * if (!result.allowed) throw new TooManyRequestsException();
   * ```
   */
  static loginIpWindow(store: IRateLimitStore): FixedWindowCounter {
    return new FixedWindowCounter(store, {
      limit: envInt('TIMONICS_RATE_LOGIN_IP_LIMIT', 20),
      windowSeconds: envInt('TIMONICS_RATE_LOGIN_IP_WINDOW', 600),
      keyPrefix: 'login:ip',
    });
  }

  /**
   * Failure-counting account lockout for Cerberus login.
   *
   * **5 bad passwords** within a 1-hour window triggers an exponential lock:
   * - 5 failures  → 30 s lock
   * - 10 failures → 60 s lock
   * - 15 failures → 120 s lock (doubles every 5 failures, max 1 hour)
   *
   * The guard calls `isLocked(email)`. The auth service calls
   * `recordFailure(email)` after a wrong password and `reset(email)` after
   * a correct one. Do not call `recordFailure` inside the guard — see
   * {@link FailureCounter} class documentation for the caller pattern.
   *
   * Keys: `{login}:fail:{email}`, `{login}:lock:{email}`
   *
   * @example
   * ```typescript
   * const lock = TimonicsRateLimit.loginAccountLock(store);
   * if (await lock.isLocked(email)) throw new TooManyRequestsException();
   * // ... verify password ...
   * if (!valid) { await lock.recordFailure(email); throw new UnauthorizedException(); }
   * await lock.reset(email);
   * ```
   */
  static loginAccountLock(store: IRateLimitStore): FailureCounter {
    return new FailureCounter(store, {
      maxFailures: envInt('TIMONICS_RATE_LOGIN_MAX_FAILURES', 5),
      windowSeconds: 3600,
      // Hash tags ensure counterKey and lockKey land on the same Redis Cluster
      // slot, which is required for the atomic Lua INCR+SET and multi-key DEL.
      keyPrefix: '{login}:fail',
      lockKeyPrefix: '{login}:lock',
    });
  }

  // ---------------------------------------------------------------------------
  // SMS
  // ---------------------------------------------------------------------------

  /**
   * Fixed window cap on SMS sends per phone number per 10-minute period.
   *
   * **3 SMS per 10 minutes** per phone number (overridable via env).
   * Prevents a burst of messages in a short window — e.g. a user
   * accidentally tapping "Resend" multiple times in quick succession.
   *
   * Key: `sms:phone:min:{phone}`
   */
  static smsPhoneMinuteCap(store: IRateLimitStore): FixedWindow {
    return new FixedWindow(store, {
      limit: envInt('TIMONICS_RATE_SMS_PHONE_MIN_LIMIT', 3),
      windowSeconds: 600,
      keyPrefix: 'sms:phone:min',
    });
  }

  /**
   * Fixed window hard cap on SMS sends per phone number per day.
   *
   * **10 SMS per 24 hours** per phone number (overridable via env).
   * The daily ceiling prevents toll fraud regardless of how many
   * individual flows (login, OTP, notification) are triggered.
   *
   * Key: `sms:phone:day:{phone}`
   */
  static smsPhoneDayCap(store: IRateLimitStore): FixedWindow {
    return new FixedWindow(store, {
      limit: envInt('TIMONICS_RATE_SMS_PHONE_DAY_LIMIT', 10),
      windowSeconds: 86400,
      keyPrefix: 'sms:phone:day',
    });
  }

  /**
   * Leaky bucket interval enforcer on SMS sends per source IP.
   *
   * **1 SMS per 30 seconds** per IP address (overridable via env).
   * Prevents a single IP from flooding the SMS gateway by cycling through
   * many different phone numbers (which would bypass the per-phone caps).
   *
   * Key: `sms:ip:{ip}`
   */
  static smsIpLeaky(store: IRateLimitStore): LeakyBucket {
    return new LeakyBucket(store, {
      intervalSeconds: envInt('TIMONICS_RATE_SMS_IP_INTERVAL', 30),
      keyPrefix: 'sms:ip',
    });
  }

  // ---------------------------------------------------------------------------
  // OTP
  // ---------------------------------------------------------------------------

  /**
   * Failure-counting lockout for OTP verification attempts.
   *
   * **5 wrong OTP codes** within a 15-minute window triggers a **flat 15-minute
   * lock** (no exponential growth — the OTP expires anyway, so a fixed cooldown
   * is sufficient and avoids punishing legitimate users disproportionately).
   *
   * Keys: `{otp}:attempts:{identifier}`, `{otp}:lock:{identifier}`
   *
   * @example
   * ```typescript
   * const otpGuard = TimonicsRateLimit.otpVerifyCounter(store);
   * if (await otpGuard.isLocked(userId)) throw new TooManyRequestsException();
   * if (!validateOtp(userId, code)) {
   *   await otpGuard.recordFailure(userId);
   *   throw new UnauthorizedException();
   * }
   * await otpGuard.reset(userId);
   * ```
   */
  static otpVerifyCounter(store: IRateLimitStore): FailureCounter {
    return new FailureCounter(store, {
      maxFailures: envInt('TIMONICS_RATE_OTP_MAX_FAILURES', 5),
      windowSeconds: 900,
      // Hash tags ensure counterKey and lockKey land on the same Redis Cluster
      // slot, which is required for the atomic Lua INCR+SET and multi-key DEL.
      keyPrefix: '{otp}:attempts',
      lockKeyPrefix: '{otp}:lock',
      backoff: () => 900, // flat 15 min regardless of failure count
    });
  }

  // ---------------------------------------------------------------------------
  // API throttling
  // ---------------------------------------------------------------------------

  /**
   * Token bucket throttle for authenticated API endpoints.
   *
   * **Default**: capacity 20, refillRate 5 tokens/s — allows a burst of 20
   * requests immediately, then a sustained rate of 5 req/s per user.
   *
   * Pass custom `capacity` and/or `refillRate` to tune per-endpoint.
   * Heavier read endpoints (e.g. `/projects`) may warrant lower capacity;
   * lightweight reads (e.g. `/profile`) can use the defaults.
   *
   * Defaults are overridable via `TIMONICS_RATE_API_CAPACITY` and
   * `TIMONICS_RATE_API_REFILL_RATE` env variables.
   *
   * Key: `api:user:{userId}`
   *
   * @param store - Backing store (RedisStore for production, InMemoryStore for tests).
   * @param opts.capacity  - Maximum burst size. Default: `20` (or env override).
   * @param opts.refillRate - Tokens added per second. Default: `5` (or env override).
   *
   * @example
   * ```typescript
   * // Default (20 burst, 5 req/s)
   * const apiLimit = TimonicsRateLimit.apiTokenBucket(store);
   *
   * // Tighter limit for a heavy endpoint
   * const projectsLimit = TimonicsRateLimit.apiTokenBucket(store, { capacity: 5, refillRate: 1 });
   * ```
   */
  static apiTokenBucket(
    store: IRateLimitStore,
    opts: { capacity?: number; refillRate?: number } = {},
  ): TokenBucket {
    return new TokenBucket(store, {
      capacity: opts.capacity ?? envInt('TIMONICS_RATE_API_CAPACITY', 20),
      refillRate: opts.refillRate ?? envInt('TIMONICS_RATE_API_REFILL_RATE', 5),
      keyPrefix: 'api:user',
    });
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Reads an integer from an environment variable, falling back to `defaultValue`. */
function envInt(name: string, defaultValue: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return defaultValue;
  const parsed = parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    console.warn(
      `[TimonicsRateLimit] env ${name}="${raw}" is not a positive integer — using default ${defaultValue}`,
    );
    return defaultValue;
  }
  return parsed;
}

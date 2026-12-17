import type { IRateLimitStore } from '../../domain/contracts/rate-limit-store.interface';
import { FixedWindowCounter } from '../../domain/services/SlidingWindow';
import { LeakyBucket } from '../../domain/services/LeakyBucket';
import { FixedWindow } from '../../domain/services/FixedWindow';
import { FailureCounter } from '../../domain/services/FailureCounter';
import { TokenBucket } from '../../domain/services/TokenBucket';
import { extractIdentifiers, buildKey } from './identifiers';
import type { RateLimitConfig } from '../../nestjs/decorators/rate-limit.decorator';

/** Minimal response shape the middleware needs — satisfies Express.Response. */
interface ResponseLike {
  set(name: string, value: string): this;
  status(code: number): this;
  json(body: unknown): this;
}

/** Minimal next function — satisfies Express.NextFunction. */
type NextFn = (err?: unknown) => void;

interface RateLimitDecision {
  allowed: boolean;
  retryAfter?: number;
}

/**
 * Controls middleware behaviour when the backing store throws.
 * - `'allow'` (default) — fail open: passes the request through so a Redis
 *   outage does not take the service down.
 * - `'block'` — fail closed: returns 429. Prefer this for security-critical
 *   paths where a degraded store is a greater risk than unavailability.
 */
export interface MiddlewareOptions {
  onError?: 'allow' | 'block';
}

/**
 * Express middleware factory that applies a rate limit algorithm to every
 * request that passes through it.
 *
 * On block: sets `Retry-After` header and returns `429 Too Many Requests`.
 * On allow: attaches `req.rateLimitIds`, `req.rateLimitKey`, and
 * `req.rateLimitResult` for downstream use.
 *
 * Store errors are caught and forwarded to Express error handling via
 * `next(err)` when `onError === 'allow'` (default), or produce a 429 when
 * `onError === 'block'`. Either way, the promise never rejects so Node 18+
 * unhandled-rejection crashes are avoided.
 *
 * Multiple instances can be stacked on a single route:
 * ```typescript
 * router.post('/request-otp',
 *   rateLimitMiddleware(store, { algorithm: 'leaky-bucket', intervalSeconds: 30, identifierCombo: 'ip', keyPrefix: 'otp:ip' }),
 *   rateLimitMiddleware(store, { algorithm: 'fixed-window', limit: 5, windowSeconds: 3600, identifierCombo: 'phone', keyPrefix: 'otp:phone' }),
 *   otpController.requestOtp,
 * );
 * ```
 *
 * @param store   - Backing store (RedisStore for production, InMemoryStore for tests).
 * @param config  - Rate limit config — same interface used by the NestJS `@RateLimit()` decorator.
 * @param options - Optional middleware behaviour; see {@link MiddlewareOptions}.
 */
export function rateLimitMiddleware(
  store: IRateLimitStore,
  config: RateLimitConfig,
  options: MiddlewareOptions = {},
): (req: Record<string, unknown>, res: ResponseLike, next: NextFn) => Promise<void> {
  const { onError = 'allow' } = options;
  const limiter = createLimiter(store, config);

  return async (req, res, next) => {
    try {
      const ids = extractIdentifiers(req, { trustProxy: config.trustProxy ?? false });
      const key = buildKey(config.keyPrefix, config.identifierCombo, ids);
      const result = (await limiter.checkKey(key)) as RateLimitDecision;

      req.rateLimitIds = ids;
      req.rateLimitKey = key;
      req.rateLimitResult = result;

      if (!result.allowed) {
        const retryAfter = result.retryAfter ?? getDefaultRetryAfter(config);
        res
          .set('Retry-After', String(retryAfter))
          .status(429)
          .json({ message: 'Too many requests', retryAfter });
        return;
      }

      next();
    } catch (err) {
      if (onError === 'block') {
        // Store error — the request was NOT rate-limited; returning 429 would be
        // semantically wrong and would leak rate-limit metadata to an attacker.
        // 503 signals infrastructure failure without disclosing limit details.
        res.status(503).json({ message: 'Service temporarily unavailable' });
        return;
      }
      // onError === 'allow': forward to Express error handler for 500 logging,
      // but do not block the request — availability over strict enforcement.
      next(err);
    }
  };
}

function createLimiter(
  store: IRateLimitStore,
  config: RateLimitConfig,
): { checkKey(key: string): Promise<RateLimitDecision> } {
  const { algorithm, limit, windowSeconds, intervalSeconds, maxFailures, keyPrefix } = config;

  switch (algorithm) {
    case 'sliding-window':
      if (!limit || limit <= 0 || !windowSeconds || windowSeconds <= 0) {
        throw new Error(`rateLimitMiddleware: sliding-window requires positive 'limit' and 'windowSeconds'`);
      }
      return new FixedWindowCounter(store, { limit, windowSeconds, keyPrefix });

    case 'leaky-bucket':
      if (!intervalSeconds || intervalSeconds <= 0) {
        throw new Error(`rateLimitMiddleware: leaky-bucket requires positive 'intervalSeconds'`);
      }
      return new LeakyBucket(store, { intervalSeconds, keyPrefix });

    case 'fixed-window':
      if (!limit || limit <= 0 || !windowSeconds || windowSeconds <= 0) {
        throw new Error(`rateLimitMiddleware: fixed-window requires positive 'limit' and 'windowSeconds'`);
      }
      return new FixedWindow(store, { limit, windowSeconds, keyPrefix });

    case 'failure-counter': {
      if (!maxFailures || maxFailures <= 0) {
        throw new Error(`rateLimitMiddleware: failure-counter requires positive 'maxFailures'`);
      }
      const { backoff } = config;
      if (backoff !== undefined && backoff !== 'exponential' && backoff !== 'flat') {
        throw new Error(
          `rateLimitMiddleware: failure-counter 'backoff' must be 'exponential' or 'flat' (got ${String(backoff)})`,
        );
      }
      // keyPrefix is the LOCK key prefix (e.g. 'lock:login') — the value that
      // buildKey produces and that the middleware checks via checkKey.
      // The counter key prefix must be distinct; derive it with a 'fail:' namespace
      // so recordFailure (called by the auth service) never collides with the lock key.
      // The middleware itself only calls checkKey and never calls recordFailure.
      const backoffFn = backoff === 'flat' ? () => windowSeconds ?? 900 : undefined;
      return new FailureCounter(store, {
        maxFailures,
        windowSeconds: windowSeconds ?? 3600,
        keyPrefix: `fail:${keyPrefix}`,
        lockKeyPrefix: keyPrefix,
        backoff: backoffFn,
      });
    }

    case 'token-bucket':
      if (!limit || limit <= 0) {
        throw new Error(`rateLimitMiddleware: token-bucket requires positive 'limit' (capacity)`);
      }
      return new TokenBucket(store, {
        capacity: limit,
        refillRate: config.refillRate && config.refillRate > 0 ? config.refillRate : 5,
        keyPrefix,
      });

    default:
      throw new Error(`rateLimitMiddleware: unknown algorithm: ${String(algorithm)}`);
  }
}

function getDefaultRetryAfter(config: RateLimitConfig): number {
  switch (config.algorithm) {
    case 'sliding-window':
    case 'fixed-window': return config.windowSeconds!;
    case 'failure-counter': return config.windowSeconds ?? 300;
    case 'token-bucket': return Math.ceil((config.limit ?? 20) / (config.refillRate ?? 5));
    default:
      // leaky-bucket always returns its own retryAfter; this path is a safety net only.
      return config.intervalSeconds ?? 60;
  }
}

import {
  Injectable,
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Inject,
  Optional,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { IRateLimitStore } from '../domain/contracts/rate-limit-store.interface';
import { FixedWindowCounter } from '../domain/services/SlidingWindow';
import { LeakyBucket } from '../domain/services/LeakyBucket';
import { FixedWindow } from '../domain/services/FixedWindow';
import { FailureCounter } from '../domain/services/FailureCounter';
import { TokenBucket } from '../domain/services/TokenBucket';
import { extractIdentifiers, buildKey } from '../infrastructure/http/identifiers';
import {
  RATE_LIMIT_METADATA_KEY,
  RATE_LIMIT_STORE_TOKEN,
  RATE_LIMIT_GUARD_OPTIONS_TOKEN,
} from './rate-limit.constants';
import type { RateLimitConfig } from './decorators/rate-limit.decorator';

/** Minimal common shape returned by every algorithm's checkKey method. */
interface RateLimitDecision {
  allowed: boolean;
  retryAfter?: number;
}

/**
 * Controls `RateLimitGuard` behaviour when the backing store throws an error
 * (e.g. Redis connection lost, OOM, timeout).
 *
 * - `'allow'` (default) — fail open: the request is passed through. A Redis
 *   outage does not take the entire service down, but rate limiting is
 *   temporarily suspended.
 * - `'block'` — fail closed: returns 429 Too Many Requests. Choose this for
 *   security-critical endpoints where a degraded store is a greater risk
 *   than unavailability (e.g. OTP verification, payment confirmation).
 *
 * Provide globally via the DI token:
 * ```typescript
 * providers: [
 *   { provide: RATE_LIMIT_GUARD_OPTIONS_TOKEN, useValue: { onError: 'allow' } },
 * ]
 * ```
 */
export interface RateLimitGuardOptions {
  onError?: 'allow' | 'block';
}

/**
 * NestJS guard that enforces rate limits using the configured algorithm and store.
 *
 * The guard reads metadata attached by the `@RateLimit()` decorator. If no metadata
 * is found, it passes through immediately (no‑op). It works for both HTTP/REST and
 * GraphQL requests, automatically unwrapping the appropriate `Request` object.
 *
 * When a request exceeds the limit, the guard throws an `HttpException` with status
 * `429 Too Many Requests` and includes a `retryAfter` value (seconds) both in the
 * response body and as a `Retry-After` HTTP header.
 *
 * Additionally, the guard attaches the following properties to the request object
 * (useful for downstream guards or interceptors):
 * - `req.rateLimitIds`    – extracted identifiers (ip, userId, email, phone)
 * - `req.rateLimitKey`    – the full store key used for this rate limit check
 * - `req.rateLimitResult` – the result from the algorithm (allowed, retryAfter, …)
 *
 * @example Global registration (in AppModule)
 * ```typescript
 * import { RateLimitModule } from '@timonics/rate-limit';
 *
 * @Module({
 *   imports: [RateLimitModule.forRoot({ store: new RedisStore(redisClient) })],
 *   providers: [{ provide: APP_GUARD, useClass: RateLimitGuard }],
 * })
 * export class AppModule {}
 * ```
 *
 * @example Per‑controller or per‑handler registration
 * ```typescript
 * @UseGuards(RateLimitGuard)
 * @Controller('api')
 * export class ApiController { ... }
 * ```
 *
 * @public
 */
@Injectable()
export class RateLimitGuard implements CanActivate {
  // Keyed on the handler function reference — stable across requests, unlike
  // the config object which may be re-constructed on each reflector call.
  // eslint-disable-next-line @typescript-eslint/ban-types
  private readonly limiterCache = new WeakMap<
    Function,
    { checkKey(key: string): Promise<RateLimitDecision> }
  >();

  constructor(
    private readonly reflector: Reflector,
    @Inject(RATE_LIMIT_STORE_TOKEN) private readonly store: IRateLimitStore,
    @Optional() @Inject(RATE_LIMIT_GUARD_OPTIONS_TOKEN)
    private readonly guardOptions?: RateLimitGuardOptions,
  ) {}

  /**
   * Determines whether the current request is allowed to proceed.
   *
   * @param context - NestJS execution context (HTTP or GraphQL).
   * @returns `true` if the request is allowed, otherwise throws a 429 exception.
   * @throws {HttpException} When rate limit is exceeded (status 429).
   * @throws {HttpException} When a required identifier is missing from the request (status 400).
   */
  async canActivate(context: ExecutionContext): Promise<boolean> {
    // 1. Retrieve metadata from handler or class (handler-level wins)
    const config = this.reflector.getAllAndOverride<RateLimitConfig>(
      RATE_LIMIT_METADATA_KEY,
      [context.getHandler(), context.getClass()],
    );

    // No @RateLimit() metadata → guard is a no-op
    if (!config) {
      return true;
    }

    // 2. Validate config and create/retrieve the cached limiter instance.
    //    This is intentionally OUTSIDE the try/catch below: config validation
    //    errors (bad decorator arguments, unknown algorithm) are programming
    //    mistakes that must surface as 500s during development. They must NOT
    //    be silently swallowed by the onError store-error handler.
    const limiter = this.getCachedLimiter(context.getHandler(), config);

    try {
      // 3. Get the underlying request object (supports HTTP and GraphQL)
      const req = await this.getRequest(context);

      // 4. Extract identifiers from the request
      const ids = extractIdentifiers(req, { trustProxy: config.trustProxy ?? false });

      // 5. Build the fully-qualified store key.
      //    Throws if a required identifier is absent (e.g. email on a route
      //    that doesn't require auth). Convert to 400 so the client gets a
      //    meaningful error instead of a 500.
      let key: string;
      try {
        key = buildKey(config.keyPrefix, config.identifierCombo, ids);
      } catch (err) {
        throw new HttpException(
          {
            statusCode: HttpStatus.BAD_REQUEST,
            message: `Rate limit identifier missing: ${err instanceof Error ? err.message : String(err)}`,
          },
          HttpStatus.BAD_REQUEST,
        );
      }

      // 6. Perform the rate limit check using the pre-built key
      const result = (await limiter.checkKey(key)) as RateLimitDecision;

      // 7. Attach metadata to request for downstream use (logging, failure recording)
      (req as Record<string, unknown>).rateLimitIds = ids;
      (req as Record<string, unknown>).rateLimitKey = key;
      (req as Record<string, unknown>).rateLimitResult = result;

      // 8. If not allowed, throw a structured 429 with Retry-After header
      if (!result.allowed) {
        const retryAfter = result.retryAfter ?? this.getDefaultRetryAfter(config);
        this.throwTooManyRequests(retryAfter, context);
      }

      return true;
    } catch (err) {
      // Re-throw intentional HttpExceptions (429, 400) — do not catch our own throws.
      if (err instanceof HttpException) throw err;

      // Store error (Redis down, timeout, etc.): apply the onError policy.
      // Config validation errors never reach here (getCachedLimiter is outside).
      const onError = this.guardOptions?.onError ?? 'allow';
      if (onError === 'block') {
        // Store error — the request was NOT rate-limited; returning 429 would be
        // semantically wrong and would leak rate-limit metadata to an attacker.
        // 503 signals infrastructure failure without disclosing limit details.
        throw new HttpException(
          { statusCode: HttpStatus.SERVICE_UNAVAILABLE, message: 'Service temporarily unavailable' },
          HttpStatus.SERVICE_UNAVAILABLE,
        );
      }
      // onError === 'allow': fail open — do not block the request on store errors.
      return true;
    }
  }

  /**
   * Extracts the Express/HTTP request object from the execution context,
   * handling both REST and GraphQL contexts.
   *
   * `@nestjs/graphql` is a true optional peer dependency: it is only
   * `require()`-d at runtime when the context type is `'graphql'`. Services
   * that do not use GraphQL never load it.
   *
   * @param context - NestJS execution context.
   * @returns The request object.
   */
  private async getRequest(context: ExecutionContext): Promise<Record<string, unknown>> {
    const ctxType = context.getType<string>();

    if (ctxType === 'graphql') {
      // Dynamic require keeps @nestjs/graphql as a true optional peer dep.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { GqlExecutionContext } = require('@nestjs/graphql') as typeof import('@nestjs/graphql');
      return GqlExecutionContext.create(context).getContext<{ req: Record<string, unknown> }>().req;
    }

    return context.switchToHttp().getRequest<Record<string, unknown>>();
  }

  /**
   * Returns the cached limiter for the given handler/config, creating it on
   * first use. Keyed on the handler function reference — stable across all
   * requests to the same endpoint, unlike a config object which may be
   * re-constructed on each `Reflector.getAllAndOverride` call.
   */
  private getCachedLimiter(
    // eslint-disable-next-line @typescript-eslint/ban-types
    handler: Function,
    config: RateLimitConfig,
  ): { checkKey(key: string): Promise<RateLimitDecision> } {
    const cached = this.limiterCache.get(handler);
    if (cached) return cached;
    const limiter = this.createLimiter(config);
    this.limiterCache.set(handler, limiter);
    return limiter;
  }

  /**
   * Factory that creates the appropriate algorithm instance from the decorator config.
   *
   * The returned instance is used via `checkKey(key)` where `key` is already
   * fully-qualified (built by `buildKey`), so the algorithm's `keyPrefix`
   * constructor option is irrelevant for guard-driven checks.
   *
   * @throws {Error} When required config fields are missing, invalid, or the algorithm is unknown.
   */
  private createLimiter(config: RateLimitConfig): { checkKey(key: string): Promise<RateLimitDecision> } {
    const { algorithm, limit, windowSeconds, intervalSeconds, maxFailures, backoff, keyPrefix } = config;

    switch (algorithm) {
      case 'sliding-window':
        if (!limit || limit <= 0 || !windowSeconds || windowSeconds <= 0) {
          throw new Error(`@RateLimit sliding-window requires positive 'limit' and 'windowSeconds'`);
        }
        return new FixedWindowCounter(this.store, { limit, windowSeconds, keyPrefix });

      case 'leaky-bucket':
        if (!intervalSeconds || intervalSeconds <= 0) {
          throw new Error(`@RateLimit leaky-bucket requires positive 'intervalSeconds'`);
        }
        return new LeakyBucket(this.store, { intervalSeconds, keyPrefix });

      case 'fixed-window':
        if (!limit || limit <= 0 || !windowSeconds || windowSeconds <= 0) {
          throw new Error(`@RateLimit fixed-window requires positive 'limit' and 'windowSeconds'`);
        }
        return new FixedWindow(this.store, { limit, windowSeconds, keyPrefix });

      case 'failure-counter': {
        if (!maxFailures || maxFailures <= 0) {
          throw new Error(`@RateLimit failure-counter requires positive 'maxFailures'`);
        }
        if (backoff !== undefined && backoff !== 'exponential' && backoff !== 'flat') {
          throw new Error(
            `@RateLimit failure-counter: 'backoff' must be 'exponential' or 'flat' (got ${String(backoff)})`,
          );
        }
        // keyPrefix is the LOCK key prefix (e.g. 'lock:login') — the value that
        // buildKey produces and that the guard checks via checkKey.
        // The counter key prefix must be distinct; derive it with a 'fail:' namespace
        // so recordFailure (called by the auth service) never collides with the lock key.
        // The guard itself only calls checkKey and never calls recordFailure.
        const backoffFn = backoff === 'flat' ? () => windowSeconds ?? 900 : undefined;
        return new FailureCounter(this.store, {
          maxFailures,
          windowSeconds: windowSeconds ?? 3600,
          keyPrefix: `fail:${keyPrefix}`,
          lockKeyPrefix: keyPrefix,
          backoff: backoffFn,
        });
      }

      case 'token-bucket':
        if (!limit || limit <= 0) {
          throw new Error(`@RateLimit token-bucket requires positive 'limit' (capacity)`);
        }
        return new TokenBucket(this.store, {
          capacity: limit,
          refillRate: config.refillRate && config.refillRate > 0 ? config.refillRate : 5,
          keyPrefix,
        });

      default:
        throw new Error(`@RateLimit unknown algorithm: ${String(algorithm)}`);
    }
  }

  /**
   * Returns a sensible default `retryAfter` value when the algorithm result
   * does not include one (e.g. FixedWindow, TokenBucket).
   */
  private getDefaultRetryAfter(config: RateLimitConfig): number {
    switch (config.algorithm) {
      case 'leaky-bucket':
        return config.intervalSeconds!;
      case 'sliding-window':
      case 'fixed-window':
        return config.windowSeconds!;
      case 'failure-counter':
        return config.windowSeconds ?? 300;
      case 'token-bucket': {
        const capacity = config.limit ?? 20;
        const rate = config.refillRate ?? 5;
        return Math.ceil(capacity / rate);
      }
      default:
        return 60;
    }
  }

  /**
   * Throws a 429 Too Many Requests exception with a `Retry-After` header.
   *
   * For HTTP contexts, sets the `Retry-After` header on the response before
   * throwing. For GraphQL contexts, the header is omitted (GraphQL responses
   * use the `errors` array, not HTTP headers).
   *
   * @throws {HttpException} Always.
   */
  private throwTooManyRequests(retryAfter: number, context: ExecutionContext): never {
    const responseBody = {
      statusCode: HttpStatus.TOO_MANY_REQUESTS,
      message: 'Too many requests',
      retryAfter,
    };

    if (context.getType<string>() !== 'graphql') {
      const res = context.switchToHttp().getResponse<{ header(name: string, value: string): void }>();
      res.header('Retry-After', String(retryAfter));
    }

    throw new HttpException(responseBody, HttpStatus.TOO_MANY_REQUESTS);
  }
}

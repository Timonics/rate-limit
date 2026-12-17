import { SetMetadata } from '@nestjs/common';
import { RATE_LIMIT_METADATA_KEY } from '../rate-limit.constants';

/**
 * Supported rate limiting algorithms.
 */
export type AlgorithmType =
  | 'sliding-window'
  | 'leaky-bucket'
  | 'fixed-window'
  | 'failure-counter'
  | 'token-bucket';

/**
 * Configuration for a rate‑limited endpoint.
 */
export interface RateLimitConfig {
  /**
   * The algorithm to apply.
   *
   * @example 'sliding-window'
   */
  algorithm: AlgorithmType;

  /**
   * Maximum number of allowed requests (for sliding-window, fixed-window, token-bucket).
   * For failure-counter this is `maxFailures`.
   * Must be a positive integer.
   */
  limit?: number;

  /**
   * Time window in seconds (sliding-window, fixed-window, failure-counter window).
   * Must be a positive integer.
   */
  windowSeconds?: number;

  /**
   * Fixed interval in seconds between allowed actions (leaky-bucket only).
   * Must be a positive integer.
   */
  intervalSeconds?: number;

  /**
   * Maximum number of failed attempts before lockout (failure-counter only).
   * Must be a positive integer.
   */
  maxFailures?: number;

  /**
   * Backoff strategy for failure-counter.
   * - `'exponential'` (default, same as omitting) – progressive lock times
   *   (5 failures → 30s, 10 → 60s, doubles every 5 failures, max 1 hour).
   * - `'flat'` – constant lockout equal to `windowSeconds` (defaults to 900s if unset).
   */
  backoff?: 'exponential' | 'flat';

  /**
   * How to derive the rate limit key from the request.
   * Built‑on top of `extractIdentifiers` and `buildKey`.
   *
   * @example 'ip'          → key = "{keyPrefix}:1.2.3.4"
   * @example 'ip+user'     → key = "{keyPrefix}:1.2.3.4:user-123"
   */
  identifierCombo: 'ip' | 'user' | 'email' | 'phone' | 'ip+user' | 'ip+email' | 'ip+phone';

  /**
   * Namespace prefix prepended to every store key for this limit.
   *
   * Choose a prefix that is unique per endpoint and algorithm so that
   * different rate limiters on different routes never share keys.
   *
   * **Avoid embedding colons (`:`) in the prefix itself.** The library
   * appends `:<identifier>` to this value, so a prefix that already
   * contains a colon (e.g. `'a:b'`) produces keys like `'a:b:id'` which
   * is fine, but a prefix ending with a colon (e.g. `'a:'`) would yield
   * double colons (`'a::id'`) and could collide with other prefixes.
   *
   * For `failure-counter`, pass the **lock** key prefix (e.g. `'lock:login'`).
   * The guard only checks the lock flag; recording failures is the auth
   * service's responsibility.
   *
   * @example 'login:ip'    → store key: `'login:ip:1.2.3.4'`
   * @example 'lock:login'  → store key: `'lock:login:alice@example.com'`
   */
  keyPrefix: string;

  /**
   * Tokens added per second (token-bucket only).
   * Determines the sustained request rate after an initial burst.
   * Must be a positive number. Defaults to `5` when omitted.
   */
  refillRate?: number;

  /**
   * IP resolution mode for identifier extraction.
   *
   * - `true` (default): reads `x-forwarded-for` and `x-real-ip` headers.
   *   Requires `app.set('trust proxy', 1)` in Express / `app.enable('trust proxy')`
   *   in NestJS. Without it, clients can spoof the IP header and bypass IP limits.
   * - `false`: uses only `req.socket.remoteAddress` / `req.ip`, ignoring all
   *   forwarding headers. Choose this when the app is not behind a proxy or when
   *   the proxy does not set these headers.
   */
  trustProxy?: boolean;
}

/**
 * Decorator that attaches rate limit configuration to a controller or a specific route handler.
 *
 * If no configuration is present, the `RateLimitGuard` silently passes through (no rate limiting).
 *
 * @example
 * ```typescript
 * @Controller('auth')
 * export class AuthController {
 *   @Post('login')
 *   @RateLimit({
 *     algorithm: 'sliding-window',
 *     limit: 20,
 *     windowSeconds: 600,
 *     identifierCombo: 'ip'
 *   })
 *   async login(@Body() dto: LoginDto) { ... }
 * }
 * ```
 *
 * @param config - Rate limit configuration.
 * @returns A custom metadata decorator.
 */
export const RateLimit = (config: RateLimitConfig) =>
  SetMetadata(RATE_LIMIT_METADATA_KEY, config);

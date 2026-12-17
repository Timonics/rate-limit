/**
 * Unique Symbol used to attach rate limit configuration metadata to a
 * controller or route handler via @RateLimit().
 *
 * Using a Symbol (rather than a plain string) prevents silent collisions
 * with other packages that call SetMetadata('rateLimit', ...).
 *
 * @internal
 */
export const RATE_LIMIT_METADATA_KEY: unique symbol = Symbol(
  '@timonics/rate-limit/metadata',
);

/**
 * DI injection token for the IRateLimitStore implementation.
 *
 * Always use this Symbol when providing or injecting the store — do not use
 * the plain string 'IRateLimitStore'. Symbols are unique by identity, so no
 * other module can accidentally collide with this token.
 *
 * @example
 * ```typescript
 * // Providing directly (without RateLimitModule):
 * providers: [{ provide: RATE_LIMIT_STORE_TOKEN, useValue: new RedisStore(redis) }]
 *
 * // Injecting in a custom provider:
 * constructor(@Inject(RATE_LIMIT_STORE_TOKEN) private readonly store: IRateLimitStore) {}
 * ```
 */
export const RATE_LIMIT_STORE_TOKEN: unique symbol = Symbol(
  '@timonics/rate-limit/store',
);

/**
 * DI injection token for RateLimitGuardOptions.
 *
 * Provide this token to configure the guard's onError behaviour globally:
 *
 * @example
 * ```typescript
 * providers: [
 *   { provide: RATE_LIMIT_GUARD_OPTIONS_TOKEN, useValue: { onError: 'allow' } },
 * ]
 * ```
 *
 * @internal
 */
export const RATE_LIMIT_GUARD_OPTIONS_TOKEN: unique symbol = Symbol(
  '@timonics/rate-limit/guard-options',
);

import { DynamicModule, Module } from '@nestjs/common';
import type { IRateLimitStore } from '../domain/contracts/rate-limit-store.interface';
import { RateLimitGuard } from './rate-limit.guard';
import { RATE_LIMIT_STORE_TOKEN } from './rate-limit.constants';

export interface RateLimitModuleOptions {
  /** Backing store instance (RedisStore for production, InMemoryStore for tests). */
  store: IRateLimitStore;
}

/**
 * Dynamic NestJS module that registers the rate limit store for injection
 * and exports `RateLimitGuard` so it can be used as `APP_GUARD` or
 * `@UseGuards(RateLimitGuard)`.
 *
 * The store is provided under the Symbol token {@link RATE_LIMIT_STORE_TOKEN},
 * which prevents accidental collisions with other modules that might use the
 * plain string `'IRateLimitStore'`.
 *
 * @example
 * ```typescript
 * // AppModule — global guard
 * @Module({
 *   imports: [RateLimitModule.forRoot({ store: new RedisStore(redisClient) })],
 *   providers: [{ provide: APP_GUARD, useClass: RateLimitGuard }],
 * })
 * export class AppModule {}
 *
 * // Feature module — guard on selected controllers
 * @Module({
 *   imports: [RateLimitModule.forRoot({ store: new InMemoryStore() })],
 * })
 * export class AuthModule {}
 * ```
 */
@Module({})
export class RateLimitModule {
  static forRoot(options: RateLimitModuleOptions): DynamicModule {
    return {
      module: RateLimitModule,
      providers: [
        {
          provide: RATE_LIMIT_STORE_TOKEN,
          useValue: options.store,
        },
        RateLimitGuard,
      ],
      exports: [RATE_LIMIT_STORE_TOKEN, RateLimitGuard],
    };
  }
}

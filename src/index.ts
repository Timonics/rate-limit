// Timonics preset facade
export { TimonicsRateLimit } from './TimonicsRateLimit';

// Domain contracts
export type { IRateLimitStore } from './domain/contracts/rate-limit-store.interface';

// Domain services (algorithms)
export { FixedWindowCounter, SlidingWindow } from './domain/services/SlidingWindow';
export type { SlidingWindowOptions, FixedWindowCounterOptions, RateLimitResult } from './domain/services/SlidingWindow';

export { LeakyBucket } from './domain/services/LeakyBucket';
export type { LeakyBucketOptions, LeakyBucketResult } from './domain/services/LeakyBucket';

export { FixedWindow } from './domain/services/FixedWindow';
export type { FixedWindowOptions, FixedWindowResult } from './domain/services/FixedWindow';

export { FailureCounter } from './domain/services/FailureCounter';
export type { FailureCounterOptions, RecordFailureResult } from './domain/services/FailureCounter';

export { TokenBucket } from './domain/services/TokenBucket';
export type { TokenBucketOptions, TokenBucketResult } from './domain/services/TokenBucket';

// Infrastructure implementations
export { RedisStore } from './infrastructure/stores/redis/redis.store';
export { InMemoryStore } from './infrastructure/stores/memory/in-memory.store';
export type { InMemoryStoreOptions } from './infrastructure/stores/memory/in-memory.store';

// HTTP / GraphQL identifier utilities
export { extractIdentifiers, buildKey } from './infrastructure/http/identifiers';
export type {
  RequestLike,
  ExtractedIdentifiers,
  IdentifierCombo,
  IdentifierOptions,
} from './infrastructure/http/identifiers';

// Express middleware factory
export { rateLimitMiddleware } from './infrastructure/http/middleware';
export type { MiddlewareOptions } from './infrastructure/http/middleware';

// NestJS integration (guard, module, decorator, tokens)
export { RateLimitGuard } from './nestjs/rate-limit.guard';
export type { RateLimitGuardOptions } from './nestjs/rate-limit.guard';
export { RateLimitModule } from './nestjs/rate-limit.module';
export type { RateLimitModuleOptions } from './nestjs/rate-limit.module';
export { RateLimit } from './nestjs/decorators/rate-limit.decorator';
export type { RateLimitConfig, AlgorithmType } from './nestjs/decorators/rate-limit.decorator';
export {
  RATE_LIMIT_STORE_TOKEN,
  RATE_LIMIT_GUARD_OPTIONS_TOKEN,
} from './nestjs/rate-limit.constants';

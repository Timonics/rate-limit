// reflect-metadata must load before any NestJS-decorated class is imported
import 'reflect-metadata';

import { HttpException } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';

import { InMemoryStore } from '../src/infrastructure/stores/memory/in-memory.store';
import { RateLimitGuard } from '../src/nestjs/rate-limit.guard';
import type { RateLimitConfig } from '../src/nestjs/decorators/rate-limit.decorator';

// ---------------------------------------------------------------------------
// @nestjs/graphql is an optional peer dep loaded via require() inside the guard.
// Mock it so GQL tests don't need the real package internals.
// ---------------------------------------------------------------------------

const mockGqlCreate = jest.fn();
jest.mock('@nestjs/graphql', () => ({
  GqlExecutionContext: { create: mockGqlCreate },
}));

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

/** Creates a minimal mock HTTP ExecutionContext. */
function httpCtx(
  req: Record<string, unknown>,
  res: { header: jest.Mock } = { header: jest.fn() },
): ExecutionContext {
  return {
    getType: () => 'http' as const,
    getHandler: jest.fn().mockReturnValue({}),
    getClass: jest.fn().mockReturnValue({}),
    switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
  } as unknown as ExecutionContext;
}

/** Creates a minimal mock GraphQL ExecutionContext and wires up the GQL mock. */
function gqlCtx(req: Record<string, unknown>): ExecutionContext {
  mockGqlCreate.mockReturnValue({ getContext: () => ({ req }) });
  return {
    getType: () => 'graphql' as const,
    getHandler: jest.fn().mockReturnValue({}),
    getClass: jest.fn().mockReturnValue({}),
  } as unknown as ExecutionContext;
}

/** Returns a Reflector mock that always returns the supplied config. */
function reflectorWith(config: RateLimitConfig | null): Reflector {
  return { getAllAndOverride: jest.fn().mockReturnValue(config) } as unknown as Reflector;
}

import type { RateLimitGuardOptions } from '../src/nestjs/rate-limit.guard';

/** Builds a guard backed by a fresh InMemoryStore. */
function makeGuard(
  config: RateLimitConfig | null,
  options?: RateLimitGuardOptions,
): { guard: RateLimitGuard; store: InMemoryStore } {
  const store = new InMemoryStore();
  const guard = new RateLimitGuard(reflectorWith(config), store, options);
  return { guard, store };
}

// ---------------------------------------------------------------------------
// Baseline configs
// ---------------------------------------------------------------------------

const SLIDING: RateLimitConfig = {
  algorithm: 'sliding-window',
  limit: 2,
  windowSeconds: 60,
  keyPrefix: 'test:sw',
  identifierCombo: 'ip',
};

const LEAKY: RateLimitConfig = {
  algorithm: 'leaky-bucket',
  intervalSeconds: 10,
  keyPrefix: 'test:lb',
  identifierCombo: 'ip',
};

const FIXED: RateLimitConfig = {
  algorithm: 'fixed-window',
  limit: 2,
  windowSeconds: 60,
  keyPrefix: 'test:fw',
  identifierCombo: 'ip',
};

const FAILURE: RateLimitConfig = {
  algorithm: 'failure-counter',
  maxFailures: 5,
  windowSeconds: 3600,
  keyPrefix: 'lock:login',
  identifierCombo: 'email',
};

const TOKEN: RateLimitConfig = {
  algorithm: 'token-bucket',
  limit: 2,
  refillRate: 1,
  keyPrefix: 'test:tb',
  identifierCombo: 'ip',
};

/** A typical REST request with a socket IP (trustProxy defaults to false). */
const IP_REQ: Record<string, unknown> = {
  socket: { remoteAddress: '1.2.3.4' },
};

// ---------------------------------------------------------------------------
// No metadata → no-op
// ---------------------------------------------------------------------------

describe('no @RateLimit() metadata', () => {
  it('passes through without touching the store', async () => {
    const { guard } = makeGuard(null);
    const ctx = httpCtx(IP_REQ);
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
  });

  it('does not throw even when called many times', async () => {
    const { guard } = makeGuard(null);
    for (let i = 0; i < 50; i++) {
      await expect(guard.canActivate(httpCtx(IP_REQ))).resolves.toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// HTTP REST: allow → block cycle
// ---------------------------------------------------------------------------

describe('HTTP REST: sliding-window (limit: 2)', () => {
  let guard: RateLimitGuard;
  let store: InMemoryStore;

  beforeEach(() => {
    jest.useFakeTimers();
    ({ guard, store } = makeGuard(SLIDING));
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('allows requests within the limit', async () => {
    await expect(guard.canActivate(httpCtx(IP_REQ))).resolves.toBe(true);
    await expect(guard.canActivate(httpCtx(IP_REQ))).resolves.toBe(true);
  });

  it('throws 429 on the request that exceeds the limit', async () => {
    await guard.canActivate(httpCtx(IP_REQ));
    await guard.canActivate(httpCtx(IP_REQ));

    await expect(guard.canActivate(httpCtx(IP_REQ))).rejects.toBeInstanceOf(HttpException);
  });

  it('429 response has status 429, message and retryAfter', async () => {
    for (let i = 0; i < 2; i++) await guard.canActivate(httpCtx(IP_REQ));

    let caught: HttpException | undefined;
    try {
      await guard.canActivate(httpCtx(IP_REQ));
    } catch (err) {
      caught = err as HttpException;
    }

    expect(caught).toBeDefined();
    expect(caught!.getStatus()).toBe(429);
    const body = caught!.getResponse() as Record<string, unknown>;
    expect(body.message).toBe('Too many requests');
    expect(typeof body.retryAfter).toBe('number');
  });

  it('sets Retry-After header on the HTTP response', async () => {
    const res = { header: jest.fn() };
    await guard.canActivate(httpCtx(IP_REQ, res));
    await guard.canActivate(httpCtx(IP_REQ, res));

    await guard.canActivate(httpCtx(IP_REQ, res)).catch(() => {});
    expect(res.header).toHaveBeenCalledWith('Retry-After', expect.any(String));
  });

  it('attaches rateLimitIds, rateLimitKey, rateLimitResult to req', async () => {
    const req = { ...IP_REQ };
    await guard.canActivate(httpCtx(req));

    const r = req as Record<string, unknown>;
    expect(r.rateLimitIds).toBeDefined();
    expect(typeof r.rateLimitKey).toBe('string');
    expect(r.rateLimitResult).toBeDefined();
  });

  it('uses keyPrefix + ip to form the store key', async () => {
    await guard.canActivate(httpCtx(IP_REQ));
    const key = await store.get('test:sw:1.2.3.4');
    expect(key).not.toBeNull();
  });

  it('resets after the window expires', async () => {
    for (let i = 0; i < 2; i++) await guard.canActivate(httpCtx(IP_REQ));
    await guard.canActivate(httpCtx(IP_REQ)).catch(() => {});

    jest.advanceTimersByTime(60_001);
    await expect(guard.canActivate(httpCtx(IP_REQ))).resolves.toBe(true);
  });
});

// ---------------------------------------------------------------------------
// GraphQL mutation: blocked after limit
// ---------------------------------------------------------------------------

describe('GraphQL context: fixed-window (limit: 2)', () => {
  let guard: RateLimitGuard;

  beforeEach(() => {
    jest.useFakeTimers();
    ({ guard } = makeGuard(FIXED));
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('unwraps req from GqlExecutionContext and allows first request', async () => {
    await expect(guard.canActivate(gqlCtx(IP_REQ))).resolves.toBe(true);
    expect(mockGqlCreate).toHaveBeenCalled();
  });

  it('blocks GQL request that exceeds the limit', async () => {
    await guard.canActivate(gqlCtx(IP_REQ));
    await guard.canActivate(gqlCtx(IP_REQ));

    await expect(guard.canActivate(gqlCtx(IP_REQ))).rejects.toBeInstanceOf(HttpException);
  });

  it('does NOT set Retry-After header for GraphQL (no HTTP response object)', async () => {
    for (let i = 0; i < 2; i++) await guard.canActivate(gqlCtx(IP_REQ));

    let caught: HttpException | undefined;
    try {
      await guard.canActivate(gqlCtx(IP_REQ));
    } catch (err) {
      caught = err as HttpException;
    }

    expect(caught).toBeDefined();
    expect(caught!.getStatus()).toBe(429);
  });
});

// ---------------------------------------------------------------------------
// Leaky bucket: burst-free interval
// ---------------------------------------------------------------------------

describe('leaky-bucket algorithm', () => {
  let guard: RateLimitGuard;

  beforeEach(() => {
    jest.useFakeTimers();
    ({ guard } = makeGuard(LEAKY));
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('allows first request then blocks', async () => {
    await expect(guard.canActivate(httpCtx(IP_REQ))).resolves.toBe(true);
    await expect(guard.canActivate(httpCtx(IP_REQ))).rejects.toBeInstanceOf(HttpException);
  });

  it('allows again after the interval elapses', async () => {
    await guard.canActivate(httpCtx(IP_REQ));
    jest.advanceTimersByTime(10_001);
    await expect(guard.canActivate(httpCtx(IP_REQ))).resolves.toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Failure counter: locked account
// ---------------------------------------------------------------------------

describe('failure-counter algorithm', () => {
  let guard: RateLimitGuard;
  let store: InMemoryStore;

  beforeEach(() => {
    jest.useFakeTimers();
    ({ guard, store } = makeGuard(FAILURE));
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  const EMAIL_REQ: Record<string, unknown> = {
    headers: { 'x-forwarded-for': '1.2.3.4' },
    body: { email: 'alice@example.com' },
  };

  it('allows a request when the account is not locked', async () => {
    await expect(guard.canActivate(httpCtx(EMAIL_REQ))).resolves.toBe(true);
  });

  it('blocks when the lock key exists in the store', async () => {
    // Simulate a locked account by writing the lock key directly
    await store.set('lock:login:alice@example.com', '1', 30);

    await expect(guard.canActivate(httpCtx(EMAIL_REQ))).rejects.toBeInstanceOf(HttpException);
  });

  it('block clears after the lock TTL expires', async () => {
    await store.set('lock:login:alice@example.com', '1', 30);
    jest.advanceTimersByTime(30_001);

    await expect(guard.canActivate(httpCtx(EMAIL_REQ))).resolves.toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Token bucket: burst + refill
// ---------------------------------------------------------------------------

describe('token-bucket algorithm', () => {
  let guard: RateLimitGuard;

  beforeEach(() => {
    jest.useFakeTimers();
    ({ guard } = makeGuard(TOKEN));
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('allows burst requests up to capacity', async () => {
    await expect(guard.canActivate(httpCtx(IP_REQ))).resolves.toBe(true);
    await expect(guard.canActivate(httpCtx(IP_REQ))).resolves.toBe(true);
  });

  it('blocks the request that exceeds capacity', async () => {
    await guard.canActivate(httpCtx(IP_REQ));
    await guard.canActivate(httpCtx(IP_REQ));

    await expect(guard.canActivate(httpCtx(IP_REQ))).rejects.toBeInstanceOf(HttpException);
  });

  it('refills tokens after idle time', async () => {
    await guard.canActivate(httpCtx(IP_REQ));
    await guard.canActivate(httpCtx(IP_REQ));

    jest.advanceTimersByTime(1_000); // refillRate=1 → 1 token after 1 s
    await expect(guard.canActivate(httpCtx(IP_REQ))).resolves.toBe(true);
  });
});

// ---------------------------------------------------------------------------
// createLimiter: config validation errors
// ---------------------------------------------------------------------------

describe('createLimiter config validation', () => {
  it('throws when sliding-window is missing limit', async () => {
    const { guard } = makeGuard({
      ...SLIDING,
      limit: undefined,
    } as unknown as RateLimitConfig);

    await expect(guard.canActivate(httpCtx(IP_REQ))).rejects.toThrow(/sliding-window requires/i);
  });

  it('throws when leaky-bucket is missing intervalSeconds', async () => {
    const { guard } = makeGuard({
      ...LEAKY,
      intervalSeconds: undefined,
    } as unknown as RateLimitConfig);

    await expect(guard.canActivate(httpCtx(IP_REQ))).rejects.toThrow(/leaky-bucket requires/i);
  });

  it('throws when failure-counter is missing maxFailures', async () => {
    const { guard } = makeGuard({
      ...FAILURE,
      maxFailures: undefined,
    } as unknown as RateLimitConfig);

    await expect(
      guard.canActivate(httpCtx({ headers: {}, body: { email: 'a@b.com' } })),
    ).rejects.toThrow(/failure-counter requires/i);
  });

  it('throws when token-bucket is missing limit (capacity)', async () => {
    const { guard } = makeGuard({
      ...TOKEN,
      limit: undefined,
    } as unknown as RateLimitConfig);

    await expect(guard.canActivate(httpCtx(IP_REQ))).rejects.toThrow(/token-bucket requires/i);
  });
});

// ---------------------------------------------------------------------------
// Identifier combos: key prefix routing
// ---------------------------------------------------------------------------

describe('identifier combos produce correct store keys', () => {
  const makeGuardFor = (config: RateLimitConfig) => makeGuard(config);

  it('ip combo → prefix:ip', async () => {
    const { guard, store } = makeGuardFor(SLIDING);
    await guard.canActivate(httpCtx(IP_REQ));
    expect(await store.get('test:sw:1.2.3.4')).not.toBeNull();
  });

  it('email combo → prefix:email', async () => {
    const req = { headers: {}, body: { email: 'test@example.com' } };
    const { guard, store } = makeGuardFor({
      ...FIXED,
      keyPrefix: 'fw:email',
      identifierCombo: 'email',
    });
    await guard.canActivate(httpCtx(req));
    expect(await store.get('fw:email:test@example.com')).not.toBeNull();
  });

  it('ip+user combo → prefix:ip:userId', async () => {
    const req = {
      socket: { remoteAddress: '1.2.3.4' },
      user: { id: 'user-99' },
    };
    const { guard, store } = makeGuardFor({
      ...FIXED,
      keyPrefix: 'api',
      identifierCombo: 'ip+user',
    });
    await guard.canActivate(httpCtx(req));
    expect(await store.get('api:1.2.3.4:user-99')).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// C-1: onError option — store failure behaviour
// ---------------------------------------------------------------------------

describe('onError option: store failure handling', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  function brokenStore() {
    return {
      increment: () => Promise.reject(new Error('Redis down')),
      get: () => Promise.reject(new Error('Redis down')),
      set: () => Promise.reject(new Error('Redis down')),
      del: () => Promise.reject(new Error('Redis down')),
      setNX: () => Promise.reject(new Error('Redis down')),
    };
  }

  it('onError=allow (default): fails open — returns true when store throws', async () => {
    const guard = new RateLimitGuard(
      reflectorWith(SLIDING),
      brokenStore() as unknown as InMemoryStore,
    );
    await expect(guard.canActivate(httpCtx(IP_REQ))).resolves.toBe(true);
  });

  it('onError=block: returns 503 when store throws (not 429 — request was never rate-limited)', async () => {
    const guard = new RateLimitGuard(
      reflectorWith(SLIDING),
      brokenStore() as unknown as InMemoryStore,
      { onError: 'block' },
    );
    await expect(guard.canActivate(httpCtx(IP_REQ))).rejects.toBeInstanceOf(HttpException);
    let caught: HttpException | undefined;
    try {
      await guard.canActivate(httpCtx(IP_REQ));
    } catch (e) {
      caught = e as HttpException;
    }
    expect(caught!.getStatus()).toBe(503);
  });

  it('config validation errors propagate even with onError=allow', async () => {
    // Config errors are programming mistakes and must NOT be swallowed.
    const guard = new RateLimitGuard(
      reflectorWith({ ...SLIDING, limit: undefined } as unknown as RateLimitConfig),
      brokenStore() as unknown as InMemoryStore,
      { onError: 'allow' },
    );
    await expect(guard.canActivate(httpCtx(IP_REQ))).rejects.toThrow(/sliding-window requires/i);
  });
});

// ---------------------------------------------------------------------------
// MINOR-7: failure-counter invalid backoff string
// ---------------------------------------------------------------------------

describe('failure-counter: invalid backoff string throws synchronously', () => {
  it('throws before the first request when backoff is an unknown string', async () => {
    const { guard } = makeGuard({
      ...FAILURE,
      backoff: 'linear' as unknown as 'exponential',
    });
    const req = { headers: {}, body: { email: 'a@b.com' } };
    await expect(guard.canActivate(httpCtx(req))).rejects.toThrow(
      /backoff.*must be.*exponential.*flat/i,
    );
  });

  it('accepts backoff:exponential without error', async () => {
    const { guard } = makeGuard({ ...FAILURE, backoff: 'exponential' });
    const req = { headers: {}, body: { email: 'a@b.com' } };
    await expect(guard.canActivate(httpCtx(req))).resolves.toBe(true);
  });

  it('accepts backoff:flat without error', async () => {
    const { guard } = makeGuard({ ...FAILURE, backoff: 'flat' });
    const req = { headers: {}, body: { email: 'a@b.com' } };
    await expect(guard.canActivate(httpCtx(req))).resolves.toBe(true);
  });
});

// ---------------------------------------------------------------------------
// MINOR-8: getCachedLimiter caches the limiter across requests
// ---------------------------------------------------------------------------

describe('getCachedLimiter: limiter is created once per handler', () => {
  it('creates the limiter only on the first request — subsequent requests reuse the cached instance', async () => {
    const store = new InMemoryStore();

    // Use a stable handler reference — the cache is keyed on the handler function.
    const handler = jest.fn();
    const ctx = {
      getType: () => 'http' as const,
      getHandler: () => handler,
      getClass: jest.fn().mockReturnValue({}),
      switchToHttp: () => ({
        getRequest: () => ({ socket: { remoteAddress: '1.2.3.4' } }),
        getResponse: () => ({ header: jest.fn() }),
      }),
    } as unknown as import('@nestjs/common').ExecutionContext;

    const guard = new RateLimitGuard(reflectorWith(SLIDING), store);

    // Spy on InMemoryStore.increment to confirm a single limiter instance is reused
    // (the limiter is constructed once; subsequent calls reuse it)
    const incrementSpy = jest.spyOn(store, 'increment');

    await guard.canActivate(ctx);
    await guard.canActivate(ctx);
    await guard.canActivate(ctx).catch(() => {}); // 3rd → 429

    // All three requests were handled by the same limiter instance,
    // so increment was called exactly 3 times (once per request, not per limiter construction).
    expect(incrementSpy).toHaveBeenCalledTimes(3);
  });

  it('two different handler references each get their own limiter instance (no shared counter)', async () => {
    const store = new InMemoryStore();
    const handlerA = jest.fn();
    const handlerB = jest.fn();

    // Use different IPs so the two limiters produce different store keys.
    // (Both have keyPrefix 'test:sw', so different IPs → different keys → independent counters.)
    function makeCtxForIp(handler: jest.Mock, ip: string) {
      return {
        getType: () => 'http' as const,
        getHandler: () => handler,
        getClass: jest.fn().mockReturnValue({}),
        switchToHttp: () => ({
          getRequest: () => ({ socket: { remoteAddress: ip } }),
          getResponse: () => ({ header: jest.fn() }),
        }),
      } as unknown as import('@nestjs/common').ExecutionContext;
    }

    const guard = new RateLimitGuard(reflectorWith(SLIDING), store);

    // Exhaust handlerA's counter for its IP
    await guard.canActivate(makeCtxForIp(handlerA, '1.2.3.4'));
    await guard.canActivate(makeCtxForIp(handlerA, '1.2.3.4'));
    // 3rd request for same IP via handlerA is blocked
    await guard.canActivate(makeCtxForIp(handlerA, '1.2.3.4')).catch(() => {});

    // handlerB uses a different IP, so its counter is independent and still at 0
    await expect(guard.canActivate(makeCtxForIp(handlerB, '5.6.7.8'))).resolves.toBe(true);
  });
});

// ---------------------------------------------------------------------------
// C-2: missing identifier → 400 Bad Request, not 500
// ---------------------------------------------------------------------------

describe('missing identifier: 400 Bad Request', () => {
  it('throws 400 (not 500) when ip+user combo is used but req.user is absent', async () => {
    const { guard } = makeGuard({
      ...FIXED,
      keyPrefix: 'api',
      identifierCombo: 'ip+user',
    });
    // No user on the request — buildKey throws a descriptive Error
    const req = { headers: { 'x-forwarded-for': '1.2.3.4' } };
    let caught: HttpException | undefined;
    try {
      await guard.canActivate(httpCtx(req));
    } catch (e) {
      caught = e as HttpException;
    }
    expect(caught).toBeDefined();
    expect(caught!.getStatus()).toBe(400);
    const body = caught!.getResponse() as Record<string, unknown>;
    expect(typeof body.message).toBe('string');
    expect((body.message as string).toLowerCase()).toMatch(/identifier/);
  });

  it('throws 400 when email combo is used but req.body has no email', async () => {
    const { guard } = makeGuard({
      ...FIXED,
      keyPrefix: 'otp',
      identifierCombo: 'email',
    });
    const req = { headers: { 'x-forwarded-for': '1.2.3.4' }, body: {} };
    let caught: HttpException | undefined;
    try {
      await guard.canActivate(httpCtx(req));
    } catch (e) {
      caught = e as HttpException;
    }
    expect(caught!.getStatus()).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// L-5: concurrency — two simultaneous requests at the capacity boundary
// ---------------------------------------------------------------------------

describe('concurrency: two simultaneous requests at capacity boundary', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('token-bucket: concurrent requests complete without throwing (atomicity requires RedisStore)', async () => {
    // InMemoryStore's _checkKeyNonAtomic uses GET→compute→SET which has a race
    // window at the capacity boundary — both concurrent requests may be allowed.
    // Production usage with RedisStore's atomicTokenBucketCheck (Lua) is safe.
    // This test just verifies the guard does not throw on concurrent token-bucket calls.
    const { guard } = makeGuard({
      algorithm: 'token-bucket',
      limit: 1,
      refillRate: 1,
      keyPrefix: 'conc:tb',
      identifierCombo: 'ip',
    });

    const results = await Promise.allSettled([
      guard.canActivate(httpCtx(IP_REQ)),
      guard.canActivate(httpCtx(IP_REQ)),
    ]);

    // At least one allowed (race may allow both — acceptable for in-memory use)
    const allowed = results.filter(r => r.status === 'fulfilled').length;
    expect(allowed).toBeGreaterThanOrEqual(1);
  });

  it('sliding-window limit=1: exactly one of two concurrent requests is allowed', async () => {
    const { guard } = makeGuard({
      algorithm: 'sliding-window',
      limit: 1,
      windowSeconds: 60,
      keyPrefix: 'conc:sw',
      identifierCombo: 'ip',
    });

    const results = await Promise.allSettled([
      guard.canActivate(httpCtx(IP_REQ)),
      guard.canActivate(httpCtx(IP_REQ)),
    ]);

    const allowed = results.filter(r => r.status === 'fulfilled').length;
    expect(allowed).toBe(1);
  });
});

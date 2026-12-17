import { InMemoryStore } from '../src/infrastructure/stores/memory/in-memory.store';
import { rateLimitMiddleware } from '../src/infrastructure/http/middleware';
import type { RateLimitConfig } from '../src/nestjs/decorators/rate-limit.decorator';
import type { MiddlewareOptions } from '../src/infrastructure/http/middleware';

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

/** Minimal mock request with a socket IP (trustProxy defaults to false). */
function makeReq(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    socket: { remoteAddress: '1.2.3.4' },
    ...overrides,
  };
}

/** Minimal mock response that records calls. */
function makeRes() {
  const res = {
    _status: 0,
    _body: null as unknown,
    _headers: {} as Record<string, string>,
    set(name: string, value: string) { res._headers[name] = value; return res; },
    status(code: number) { res._status = code; return res; },
    json(body: unknown) { res._body = body; return res; },
  };
  return res;
}

/** Runs middleware and returns { next, nextErr, res }. */
async function run(
  store: InMemoryStore,
  config: RateLimitConfig,
  req: Record<string, unknown> = makeReq(),
  options?: MiddlewareOptions,
) {
  const mw = rateLimitMiddleware(store, config, options);
  const res = makeRes();
  let nextErr: unknown = undefined;
  let nextCalled = false;
  await mw(req, res, (err?: unknown) => { nextCalled = true; nextErr = err; });
  return { res, nextCalled, nextErr };
}

// ---------------------------------------------------------------------------
// Baseline configs
// ---------------------------------------------------------------------------

const SLIDING: RateLimitConfig = {
  algorithm: 'sliding-window',
  limit: 2,
  windowSeconds: 60,
  identifierCombo: 'ip',
  keyPrefix: 'mw:sw',
};

const LEAKY: RateLimitConfig = {
  algorithm: 'leaky-bucket',
  intervalSeconds: 10,
  identifierCombo: 'ip',
  keyPrefix: 'mw:lb',
};

const FIXED: RateLimitConfig = {
  algorithm: 'fixed-window',
  limit: 2,
  windowSeconds: 60,
  identifierCombo: 'ip',
  keyPrefix: 'mw:fw',
};

const FAILURE: RateLimitConfig = {
  algorithm: 'failure-counter',
  maxFailures: 5,
  windowSeconds: 3600,
  identifierCombo: 'email',
  keyPrefix: 'lock:mw',
};

const TOKEN: RateLimitConfig = {
  algorithm: 'token-bucket',
  limit: 2,
  refillRate: 1,
  identifierCombo: 'ip',
  keyPrefix: 'mw:tb',
};

// ---------------------------------------------------------------------------
// Single middleware: allow then block
// ---------------------------------------------------------------------------

describe('single middleware: sliding-window (limit 2)', () => {
  let store: InMemoryStore;

  beforeEach(() => { jest.useFakeTimers(); store = new InMemoryStore(); });
  afterEach(() => jest.useRealTimers());

  it('calls next() for requests within the limit', async () => {
    const { nextCalled } = await run(store, SLIDING);
    expect(nextCalled).toBe(true);
  });

  it('allows exactly limit requests in sequence', async () => {
    const r1 = await run(store, SLIDING);
    const r2 = await run(store, SLIDING);
    expect(r1.nextCalled).toBe(true);
    expect(r2.nextCalled).toBe(true);
  });

  it('returns 429 on the request that exceeds the limit', async () => {
    await run(store, SLIDING);
    await run(store, SLIDING);
    const { res, nextCalled } = await run(store, SLIDING);

    expect(nextCalled).toBe(false);
    expect(res._status).toBe(429);
  });

  it('429 response body has message and retryAfter', async () => {
    await run(store, SLIDING); await run(store, SLIDING);
    const { res } = await run(store, SLIDING);

    const body = res._body as Record<string, unknown>;
    expect(body.message).toBe('Too many requests');
    expect(typeof body.retryAfter).toBe('number');
  });

  it('sets Retry-After header on blocked response', async () => {
    await run(store, SLIDING); await run(store, SLIDING);
    const { res } = await run(store, SLIDING);

    expect(res._headers['Retry-After']).toBeDefined();
    expect(Number(res._headers['Retry-After'])).toBeGreaterThan(0);
  });

  it('attaches rateLimitIds, rateLimitKey, rateLimitResult to req on allow', async () => {
    const req = makeReq();
    await run(store, SLIDING, req);

    expect(req.rateLimitIds).toBeDefined();
    expect(typeof req.rateLimitKey).toBe('string');
    expect(req.rateLimitResult).toBeDefined();
  });

  it('uses keyPrefix + ip to form store key', async () => {
    await run(store, SLIDING);
    expect(await store.get('mw:sw:1.2.3.4')).not.toBeNull();
  });

  it('allows again after window expires', async () => {
    await run(store, SLIDING); await run(store, SLIDING);
    await run(store, SLIDING); // blocked

    jest.advanceTimersByTime(60_001);
    const { nextCalled } = await run(store, SLIDING);
    expect(nextCalled).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Stacked middleware: leaky-bucket + fixed-window enforce independently
// ---------------------------------------------------------------------------

describe('stacked middleware: leaky-bucket + fixed-window (both enforce independently)', () => {
  let store: InMemoryStore;

  beforeEach(() => { jest.useFakeTimers(); store = new InMemoryStore(); });
  afterEach(() => jest.useRealTimers());

  /** Runs both middlewares sequentially, simulating Express stack behaviour. */
  async function runStack(req: Record<string, unknown> = makeReq()) {
    const mwLeaky = rateLimitMiddleware(store, LEAKY);
    const mwFixed = rateLimitMiddleware(store, FIXED);
    const res = makeRes();

    let blocked = false;
    let leakyNext = false;

    // First middleware
    await mwLeaky(req, res, (err?: unknown) => {
      if (err !== undefined) { blocked = true; }
      else { leakyNext = true; }
    });

    if (!leakyNext) return { blocked: true, blockedBy: 'leaky', res };

    // Second middleware (only runs if first passed)
    let fixedNext = false;
    await mwFixed(req, res, (err?: unknown) => {
      if (err !== undefined) { blocked = true; }
      else { fixedNext = true; }
    });

    if (!fixedNext) return { blocked: true, blockedBy: 'fixed', res };
    return { blocked: false, blockedBy: null, res };
  }

  it('first request passes both middlewares', async () => {
    const { blocked } = await runStack();
    expect(blocked).toBe(false);
  });

  it('leaky-bucket blocks the second immediate request', async () => {
    await runStack(); // first passes both
    const { blocked, blockedBy, res } = await runStack();

    expect(blocked).toBe(true);
    expect(blockedBy).toBe('leaky');
    expect(res._status).toBe(429);
  });

  it('after leaky interval, fixed-window independently limits its own count', async () => {
    // Let leaky-bucket pass: first request, then wait for interval
    await runStack(); // request 1 — passes leaky (uses 1 fixed slot) and fixed (count=1)
    jest.advanceTimersByTime(10_001); // leaky resets
    await runStack(); // request 2 — passes leaky (resets), fixed count=2
    jest.advanceTimersByTime(10_001); // leaky resets again
    const { blocked, blockedBy, res } = await runStack(); // request 3 — leaky passes, fixed BLOCKS

    expect(blocked).toBe(true);
    expect(blockedBy).toBe('fixed');
    expect(res._status).toBe(429);
  });

  it('each middleware sets its own store keys independently', async () => {
    await runStack();

    expect(await store.get('mw:lb:1.2.3.4')).not.toBeNull();
    expect(await store.get('mw:fw:1.2.3.4')).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Leaky bucket: burst-free
// ---------------------------------------------------------------------------

describe('leaky-bucket middleware', () => {
  let store: InMemoryStore;

  beforeEach(() => { jest.useFakeTimers(); store = new InMemoryStore(); });
  afterEach(() => jest.useRealTimers());

  it('allows first request', async () => {
    const { nextCalled } = await run(store, LEAKY);
    expect(nextCalled).toBe(true);
  });

  it('blocks immediately on second request', async () => {
    await run(store, LEAKY);
    const { res, nextCalled } = await run(store, LEAKY);

    expect(nextCalled).toBe(false);
    expect(res._status).toBe(429);
  });

  it('allows again after interval', async () => {
    await run(store, LEAKY);
    jest.advanceTimersByTime(10_001);
    const { nextCalled } = await run(store, LEAKY);
    expect(nextCalled).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Failure counter: locked account
// ---------------------------------------------------------------------------

describe('failure-counter middleware', () => {
  let store: InMemoryStore;

  beforeEach(() => { jest.useFakeTimers(); store = new InMemoryStore(); });
  afterEach(() => jest.useRealTimers());

  const EMAIL_REQ = () => makeReq({ body: { email: 'alice@example.com' } });

  it('allows request when account is not locked', async () => {
    const { nextCalled } = await run(store, FAILURE, EMAIL_REQ());
    expect(nextCalled).toBe(true);
  });

  it('blocks when lock key exists in store', async () => {
    await store.set('lock:mw:alice@example.com', '1', 30);
    const { res, nextCalled } = await run(store, FAILURE, EMAIL_REQ());

    expect(nextCalled).toBe(false);
    expect(res._status).toBe(429);
  });

  it('allows again after lock expires', async () => {
    await store.set('lock:mw:alice@example.com', '1', 30);
    jest.advanceTimersByTime(30_001);
    const { nextCalled } = await run(store, FAILURE, EMAIL_REQ());
    expect(nextCalled).toBe(true);
  });

});

// ---------------------------------------------------------------------------
// Token bucket: burst + refill
// ---------------------------------------------------------------------------

describe('token-bucket middleware', () => {
  let store: InMemoryStore;

  beforeEach(() => { jest.useFakeTimers(); store = new InMemoryStore(); });
  afterEach(() => jest.useRealTimers());

  it('allows burst up to capacity', async () => {
    const r1 = await run(store, TOKEN);
    const r2 = await run(store, TOKEN);
    expect(r1.nextCalled).toBe(true);
    expect(r2.nextCalled).toBe(true);
  });

  it('blocks when capacity is exhausted', async () => {
    await run(store, TOKEN); await run(store, TOKEN);
    const { res, nextCalled } = await run(store, TOKEN);

    expect(nextCalled).toBe(false);
    expect(res._status).toBe(429);
  });

  it('refills tokens after idle time', async () => {
    await run(store, TOKEN); await run(store, TOKEN);
    jest.advanceTimersByTime(1_000);
    const { nextCalled } = await run(store, TOKEN);
    expect(nextCalled).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// onError behaviour
// ---------------------------------------------------------------------------

describe('onError option', () => {
  it('onError=allow (default): calls next(err) on store failure, does not return 429', async () => {
    const brokenStore = {
      increment: () => Promise.reject(new Error('Redis down')),
      get: () => Promise.reject(new Error('Redis down')),
      set: () => Promise.reject(new Error('Redis down')),
      del: () => Promise.reject(new Error('Redis down')),
      setNX: () => Promise.reject(new Error('Redis down')),
    };

    const mw = rateLimitMiddleware(brokenStore, SLIDING);
    const res = makeRes();
    let nextErr: unknown;
    await mw(makeReq(), res, (err?: unknown) => { nextErr = err; });

    expect(nextErr).toBeInstanceOf(Error);
    expect(res._status).toBe(0); // no status set
  });

  it('onError=block: returns 503 on store failure (not 429 — request was never rate-limited)', async () => {
    const brokenStore = {
      increment: () => Promise.reject(new Error('Redis down')),
      get: () => Promise.reject(new Error('Redis down')),
      set: () => Promise.reject(new Error('Redis down')),
      del: () => Promise.reject(new Error('Redis down')),
      setNX: () => Promise.reject(new Error('Redis down')),
    };

    const { res, nextCalled } = await run(
      brokenStore as unknown as InMemoryStore,
      SLIDING,
      makeReq(),
      { onError: 'block' },
    );

    expect(nextCalled).toBe(false);
    expect(res._status).toBe(503);
  });
});

// ---------------------------------------------------------------------------
// Config validation errors
// ---------------------------------------------------------------------------

describe('config validation errors', () => {
  it('throws synchronously when sliding-window is missing limit', () => {
    expect(() =>
      rateLimitMiddleware(new InMemoryStore(), { ...SLIDING, limit: undefined } as unknown as RateLimitConfig),
    ).toThrow(/sliding-window requires/i);
  });

  it('throws synchronously when leaky-bucket is missing intervalSeconds', () => {
    expect(() =>
      rateLimitMiddleware(new InMemoryStore(), { ...LEAKY, intervalSeconds: undefined } as unknown as RateLimitConfig),
    ).toThrow(/leaky-bucket requires/i);
  });

  it('throws synchronously when fixed-window is missing windowSeconds', () => {
    expect(() =>
      rateLimitMiddleware(new InMemoryStore(), { ...FIXED, windowSeconds: undefined } as unknown as RateLimitConfig),
    ).toThrow(/fixed-window requires/i);
  });

  it('throws synchronously when failure-counter is missing maxFailures', () => {
    expect(() =>
      rateLimitMiddleware(new InMemoryStore(), { ...FAILURE, maxFailures: undefined } as unknown as RateLimitConfig),
    ).toThrow(/failure-counter requires/i);
  });

  it('throws synchronously when token-bucket is missing limit', () => {
    expect(() =>
      rateLimitMiddleware(new InMemoryStore(), { ...TOKEN, limit: undefined } as unknown as RateLimitConfig),
    ).toThrow(/token-bucket requires/i);
  });

  it('throws synchronously for an unknown algorithm', () => {
    expect(() =>
      rateLimitMiddleware(new InMemoryStore(), { ...SLIDING, algorithm: 'unknown' } as unknown as RateLimitConfig),
    ).toThrow(/unknown algorithm/i);
  });
});

// ---------------------------------------------------------------------------
// failure-counter: backoff variants (MINOR-6, MINOR-7)
// ---------------------------------------------------------------------------

describe('failure-counter backoff variants', () => {
  it('backoff:flat uses windowSeconds as constant lock TTL', async () => {
    jest.useFakeTimers();
    const store = new InMemoryStore();
    const lockKey = 'lock:flat-mw:alice@example.com';
    const config: RateLimitConfig = {
      algorithm: 'failure-counter',
      maxFailures: 5,
      windowSeconds: 300,
      backoff: 'flat',
      identifierCombo: 'email',
      keyPrefix: 'lock:flat-mw',
    };

    // Pre-populate the lock as if recordFailure already ran
    await store.set(lockKey, '1', 300);

    const { res, nextCalled } = await run(store, config, makeReq({ body: { email: 'alice@example.com' } }));
    expect(nextCalled).toBe(false);
    expect(res._status).toBe(429);

    jest.useRealTimers();
  });

  it('backoff:exponential is accepted without error (same as omitting backoff)', () => {
    expect(() =>
      rateLimitMiddleware(new InMemoryStore(), { ...FAILURE, backoff: 'exponential' }),
    ).not.toThrow();
  });

  it('throws synchronously when backoff is an invalid string', () => {
    expect(() =>
      rateLimitMiddleware(
        new InMemoryStore(),
        { ...FAILURE, backoff: 'linear' } as unknown as RateLimitConfig,
      ),
    ).toThrow(/backoff.*must be.*exponential.*flat/i);
  });
});

// ---------------------------------------------------------------------------
// Identifier combos
// ---------------------------------------------------------------------------

describe('identifier combos produce correct store keys', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('email combo → prefix:email', async () => {
    const store = new InMemoryStore();
    const req = makeReq({ body: { email: 'user@example.com' } });
    await run(store, { ...FIXED, keyPrefix: 'fw:e', identifierCombo: 'email' }, req);
    expect(await store.get('fw:e:user@example.com')).not.toBeNull();
  });

  it('ip+user combo → prefix:ip:userId', async () => {
    const store = new InMemoryStore();
    const req = makeReq({ user: { id: 'u-42' } });
    await run(store, { ...FIXED, keyPrefix: 'api', identifierCombo: 'ip+user' }, req);
    expect(await store.get('api:1.2.3.4:u-42')).not.toBeNull();
  });
});

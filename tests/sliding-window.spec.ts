import { InMemoryStore } from '../src/infrastructure/stores/memory/in-memory.store';
import { SlidingWindow, SlidingWindowOptions, RateLimitResult } from '../src/domain/services/SlidingWindow';
import type { IRateLimitStore } from '../src/domain/contracts/rate-limit-store.interface';

describe('SlidingWindow', () => {
  let store: IRateLimitStore;
  let limiter: SlidingWindow;
  const defaultOpts: SlidingWindowOptions = {
    limit: 3,
    windowSeconds: 10,
    keyPrefix: 'test:rl',
  };

  beforeEach(() => {
    store = new InMemoryStore();
    limiter = new SlidingWindow(store, defaultOpts);
  });

  afterEach(async () => {
    // Clean up all keys used in tests
    await store.del('test:rl:user1', 'test:rl:user2', 'custom:key');
  });

  // ---------------------------------------------------------------------------
  // check(identifier)
  // ---------------------------------------------------------------------------

  describe('check(identifier)', () => {
    it('first request is allowed, count = 1, remaining = limit-1', async () => {
      const result = await limiter.check('user1');

      expect(result).toMatchObject({
        allowed: true,
        count: 1,
        remaining: defaultOpts.limit - 1,
        retryAfter: undefined,
      });
    });

    it('allows requests up to the limit', async () => {
      for (let i = 1; i <= defaultOpts.limit; i++) {
        const result = await limiter.check('user1');
        expect(result.allowed).toBe(true);
        expect(result.count).toBe(i);
        expect(result.remaining).toBe(defaultOpts.limit - i);
      }
    });

    it('blocks requests above the limit', async () => {
      // Reach the limit
      for (let i = 1; i <= defaultOpts.limit; i++) {
        await limiter.check('user1');
      }

      // Next request should be blocked
      const result = await limiter.check('user1');
      expect(result).toMatchObject({
        allowed: false,
        count: defaultOpts.limit + 1,
        remaining: 0,
        retryAfter: defaultOpts.windowSeconds,
      });
    });

    it('resets the window after inactivity (TTL expiry)', async () => {
      // Exhaust the limit
      for (let i = 1; i <= defaultOpts.limit; i++) {
        await limiter.check('user1');
      }

      // Advance time past the window
      jest.useFakeTimers();
      jest.advanceTimersByTime(defaultOpts.windowSeconds * 1000 + 1);

      // New request should start a fresh window
      const result = await limiter.check('user1');
      expect(result).toMatchObject({
        allowed: true,
        count: 1,
        remaining: defaultOpts.limit - 1,
      });

      jest.useRealTimers();
    });

    it('different identifiers are isolated', async () => {
      const result1 = await limiter.check('user1');
      const result2 = await limiter.check('user2');

      expect(result1.count).toBe(1);
      expect(result2.count).toBe(1);
    });

    it('uses keyPrefix + identifier to build the key', async () => {
      await limiter.check('user1');
      // Check that the underlying store contains the prefixed key
      const rawValue = await store.get('test:rl:user1');
      expect(rawValue).toBe('1');
    });
  });

  // ---------------------------------------------------------------------------
  // checkKey(key)
  // ---------------------------------------------------------------------------

  describe('checkKey(key)', () => {
    it('works with a fully custom key', async () => {
      const result = await limiter.checkKey('custom:key');
      expect(result).toMatchObject({
        allowed: true,
        count: 1,
        remaining: defaultOpts.limit - 1,
      });
      expect(await store.get('custom:key')).toBe('1');
    });

    it('respects the same limit for a custom key', async () => {
      for (let i = 1; i <= defaultOpts.limit + 1; i++) {
        const result = await limiter.checkKey('custom:key');
        if (i <= defaultOpts.limit) {
          expect(result.allowed).toBe(true);
        } else {
          expect(result.allowed).toBe(false);
          expect(result.retryAfter).toBe(defaultOpts.windowSeconds);
        }
      }
    });
  });

  // ---------------------------------------------------------------------------
  // Edge cases & documentation examples
  // ---------------------------------------------------------------------------

  it('remaining is never negative', async () => {
    // Reach far beyond limit
    for (let i = 0; i < defaultOpts.limit + 10; i++) {
      await limiter.check('user1');
    }
    const result = await limiter.check('user1');
    expect(result.remaining).toBe(0);
  });

  it('retryAfter is undefined when allowed', async () => {
    const result = await limiter.check('user1');
    expect(result.retryAfter).toBeUndefined();
  });

  it('works with limit = 1 (strictly one request per window)', async () => {
    const strictLimiter = new SlidingWindow(store, {
      limit: 1,
      windowSeconds: 5,
      keyPrefix: 'strict',
    });

    const first = await strictLimiter.check('key');
    expect(first.allowed).toBe(true);
    expect(first.count).toBe(1);

    const second = await strictLimiter.check('key');
    expect(second.allowed).toBe(false);
    expect(second.count).toBe(2);
    expect(second.remaining).toBe(0);
  });

  it('works with large windowSeconds (e.g., 1 day)', async () => {
    const dayLimiter = new SlidingWindow(store, {
      limit: 100,
      windowSeconds: 86400,
      keyPrefix: 'daily',
    });

    const result = await dayLimiter.check('user');
    expect(result.allowed).toBe(true);
    // The store will set a TTL of 86400 seconds on first increment
    const ttl = (store as InMemoryStore)['entries']?.get?.('daily:user')?.expiresAt;
    if (ttl) {
      const diffSeconds = (ttl - Date.now()) / 1000;
      expect(diffSeconds).toBeGreaterThan(86390);
    }
  });

  // -------------------------------------------------------------------------
  // M-6: accurate retryAfter via getRemainingTtl
  // -------------------------------------------------------------------------

  describe('accurate retryAfter (M-6)', () => {
    let tightLimiter: SlidingWindow;

    beforeEach(() => {
      jest.useFakeTimers();
      tightLimiter = new SlidingWindow(store, { limit: 1, windowSeconds: 60, keyPrefix: 'accu:sw' });
    });

    afterEach(() => jest.useRealTimers());

    it('retryAfter is at most windowSeconds on first block', async () => {
      await tightLimiter.check('u');
      const blocked = await tightLimiter.check('u');
      expect(blocked.allowed).toBe(false);
      expect(blocked.retryAfter).toBeDefined();
      expect(blocked.retryAfter!).toBeGreaterThan(0);
      expect(blocked.retryAfter!).toBeLessThanOrEqual(60);
    });

    it('retryAfter decreases as the window elapses', async () => {
      await tightLimiter.check('v');
      // Advance 45 s into a 60 s window
      jest.advanceTimersByTime(45_000);

      const stillBlocked = await tightLimiter.check('v');
      expect(stillBlocked.allowed).toBe(false);
      // Should report ~15 s remaining (≤16 with ceiling rounding), not 60 s
      expect(stillBlocked.retryAfter!).toBeGreaterThan(0);
      expect(stillBlocked.retryAfter!).toBeLessThanOrEqual(16);
    });
  });

  // -------------------------------------------------------------------------
  // m-6: getRemainingTtl = -1 (key exists but has no TTL) falls back to windowSeconds
  // -------------------------------------------------------------------------

  it('retryAfter falls back to windowSeconds when getRemainingTtl returns -1 (persistent key)', async () => {
    const stubStore: IRateLimitStore = {
      increment: jest.fn().mockResolvedValue(4), // count=4, over limit=3
      get: jest.fn().mockResolvedValue(null),
      set: jest.fn().mockResolvedValue(undefined),
      del: jest.fn().mockResolvedValue(undefined),
      setNX: jest.fn().mockResolvedValue(false),
      getRemainingTtl: jest.fn().mockResolvedValue(-1),
    };
    const lim = new SlidingWindow(stubStore, { limit: 3, windowSeconds: 60, keyPrefix: 'test' });

    const result = await lim.checkKey('key:no-ttl');

    expect(result.allowed).toBe(false);
    expect(result.retryAfter).toBe(60);
    expect(stubStore.getRemainingTtl).toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // M-7: negative and zero config values are rejected at construction
  // -------------------------------------------------------------------------

  it('throws when limit is 0', () => {
    expect(() => new SlidingWindow(store, { limit: 0, windowSeconds: 60, keyPrefix: 'bad' }))
      .toThrow(/limit.*positive/i);
  });

  it('throws when limit is negative', () => {
    expect(() => new SlidingWindow(store, { limit: -1, windowSeconds: 60, keyPrefix: 'bad' }))
      .toThrow(/limit.*positive/i);
  });

  it('throws when windowSeconds is 0', () => {
    expect(() => new SlidingWindow(store, { limit: 5, windowSeconds: 0, keyPrefix: 'bad' }))
      .toThrow(/windowSeconds.*positive/i);
  });

  it('throws when windowSeconds is negative', () => {
    expect(() => new SlidingWindow(store, { limit: 5, windowSeconds: -60, keyPrefix: 'bad' }))
      .toThrow(/windowSeconds.*positive/i);
  });

  // -------------------------------------------------------------------------
  // MINOR-10: FixedWindowCounter is the canonical export; SlidingWindow is an alias
  // -------------------------------------------------------------------------

  it('SlidingWindow is the same constructor as FixedWindowCounter (deprecated alias)', async () => {
    // Import both names and confirm they are identical references
    const { FixedWindowCounter } = await import('../src/domain/services/SlidingWindow');
    expect(SlidingWindow).toBe(FixedWindowCounter);
  });

  it('instanceof check works across both names', () => {
    const { FixedWindowCounter } = require('../src/domain/services/SlidingWindow');
    expect(limiter).toBeInstanceOf(FixedWindowCounter);
  });
});
import { InMemoryStore } from '../src/infrastructure/stores/memory/in-memory.store';
import { FixedWindow, FixedWindowOptions } from '../src/domain/services/FixedWindow';
import type { IRateLimitStore } from '../src/domain/contracts/rate-limit-store.interface';

describe('FixedWindow', () => {
  let store: IRateLimitStore;
  let limiter: FixedWindow;
  const defaultOpts: FixedWindowOptions = {
    limit: 3,
    windowSeconds: 10,
    keyPrefix: 'test:fw',
  };

  beforeEach(() => {
    store = new InMemoryStore();
    limiter = new FixedWindow(store, defaultOpts);
  });

  afterEach(async () => {
    await store.del('test:fw:user1', 'test:fw:user2', 'custom:key');
  });

  // ---------------------------------------------------------------------------
  // check(identifier)
  // ---------------------------------------------------------------------------

  describe('check(identifier)', () => {
    it('first request is allowed, count = 1, remaining = limit - 1', async () => {
      const result = await limiter.check('user1');

      expect(result).toEqual({
        allowed: true,
        count: 1,
        remaining: defaultOpts.limit - 1,
      });
    });

    it('allows requests up to and including the limit', async () => {
      for (let i = 1; i <= defaultOpts.limit; i++) {
        const result = await limiter.check('user1');
        expect(result.allowed).toBe(true);
        expect(result.count).toBe(i);
        expect(result.remaining).toBe(defaultOpts.limit - i);
      }
    });

    it('blocks the first request that exceeds the limit', async () => {
      for (let i = 1; i <= defaultOpts.limit; i++) {
        await limiter.check('user1');
      }

      const result = await limiter.check('user1');

      expect(result).toMatchObject({
        allowed: false,
        count: defaultOpts.limit + 1,
        remaining: 0,
      });
    });

    it('counter keeps incrementing beyond the limit (attacker burns cap faster)', async () => {
      for (let i = 0; i < defaultOpts.limit + 5; i++) {
        await limiter.check('user1');
      }

      const result = await limiter.check('user1');

      expect(result.allowed).toBe(false);
      expect(result.remaining).toBe(0);
      expect(result.count).toBe(defaultOpts.limit + 6);
    });

    it('resets to a fresh window when the TTL expires', async () => {
      jest.useFakeTimers();

      for (let i = 1; i <= defaultOpts.limit; i++) {
        await limiter.check('user1');
      }

      jest.advanceTimersByTime(defaultOpts.windowSeconds * 1000 + 1);

      const result = await limiter.check('user1');

      expect(result).toEqual({
        allowed: true,
        count: 1,
        remaining: defaultOpts.limit - 1,
      });

      jest.useRealTimers();
    });

    it('different identifiers are isolated', async () => {
      const result1 = await limiter.check('user1');
      const result2 = await limiter.check('user2');

      expect(result1).toEqual({ allowed: true, count: 1, remaining: defaultOpts.limit - 1 });
      expect(result2).toEqual({ allowed: true, count: 1, remaining: defaultOpts.limit - 1 });
    });

    it('uses keyPrefix + identifier to build the store key', async () => {
      await limiter.check('user1');

      expect(await store.get('test:fw:user1')).toBe('1');
    });
  });

  // ---------------------------------------------------------------------------
  // checkKey(key)
  // ---------------------------------------------------------------------------

  describe('checkKey(key)', () => {
    it('works with a fully custom key', async () => {
      const result = await limiter.checkKey('custom:key');

      expect(result).toEqual({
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
          expect(result.remaining).toBe(0);
        }
      }
    });
  });

  // ---------------------------------------------------------------------------
  // Edge cases
  // ---------------------------------------------------------------------------

  it('remaining is never negative', async () => {
    for (let i = 0; i < defaultOpts.limit + 10; i++) {
      await limiter.check('user1');
    }

    const result = await limiter.check('user1');

    expect(result.remaining).toBe(0);
  });

  it('works with limit = 1 (one request per window)', async () => {
    const strictLimiter = new FixedWindow(store, {
      limit: 1,
      windowSeconds: 5,
      keyPrefix: 'strict',
    });

    const first = await strictLimiter.check('key');
    expect(first).toEqual({ allowed: true, count: 1, remaining: 0 });

    const second = await strictLimiter.check('key');
    expect(second).toMatchObject({ allowed: false, count: 2, remaining: 0 });
  });

  it('works with large windowSeconds (e.g., 1 day = 86400 s)', async () => {
    const dayLimiter = new FixedWindow(store, {
      limit: 10,
      windowSeconds: 86400,
      keyPrefix: 'daily',
    });

    const result = await dayLimiter.check('+2348012345678');

    expect(result).toEqual({ allowed: true, count: 1, remaining: 9, retryAfter: undefined });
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
    const lim = new FixedWindow(stubStore, { limit: 3, windowSeconds: 60, keyPrefix: 'test' });

    const result = await lim.checkKey('key:no-ttl');

    expect(result.allowed).toBe(false);
    expect(result.retryAfter).toBe(60);
    expect(stubStore.getRemainingTtl).toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // M-7: negative and zero config values rejected at construction
  // -------------------------------------------------------------------------

  it('throws when limit is 0', () => {
    expect(() => new FixedWindow(store, { limit: 0, windowSeconds: 60, keyPrefix: 'bad' }))
      .toThrow(/limit.*positive/i);
  });

  it('throws when limit is negative', () => {
    expect(() => new FixedWindow(store, { limit: -5, windowSeconds: 60, keyPrefix: 'bad' }))
      .toThrow(/limit.*positive/i);
  });

  it('throws when windowSeconds is 0', () => {
    expect(() => new FixedWindow(store, { limit: 10, windowSeconds: 0, keyPrefix: 'bad' }))
      .toThrow(/windowSeconds.*positive/i);
  });

  it('throws when windowSeconds is negative', () => {
    expect(() => new FixedWindow(store, { limit: 10, windowSeconds: -86400, keyPrefix: 'bad' }))
      .toThrow(/windowSeconds.*positive/i);
  });
});

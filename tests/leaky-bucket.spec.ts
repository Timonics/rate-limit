import { InMemoryStore } from '../src/infrastructure/stores/memory/in-memory.store';
import { LeakyBucket, LeakyBucketOptions } from '../src/domain/services/LeakyBucket';
import type { IRateLimitStore } from '../src/domain/contracts/rate-limit-store.interface';

describe('LeakyBucket', () => {
  let store: IRateLimitStore;
  let limiter: LeakyBucket;
  const defaultOpts: LeakyBucketOptions = {
    intervalSeconds: 5,
    keyPrefix: 'leaky:sms',
  };

  beforeEach(() => {
    store = new InMemoryStore();
    limiter = new LeakyBucket(store, defaultOpts);
  });

  afterEach(async () => {
    // Clean up keys used in tests
    await store.del('leaky:sms:user1', 'leaky:sms:user2', 'custom:key');
  });

  // ---------------------------------------------------------------------------
  // check(identifier)
  // ---------------------------------------------------------------------------

  describe('check(identifier)', () => {
    it('first request is always allowed', async () => {
      const result = await limiter.check('user1');

      expect(result).toEqual({
        allowed: true,
        retryAfter: undefined,
      });
    });

    it('second request within interval is blocked', async () => {
      await limiter.check('user1');
      const result = await limiter.check('user1');

      expect(result).toEqual({
        allowed: false,
        retryAfter: defaultOpts.intervalSeconds,
      });
    });

    it('request after interval elapses is allowed again', async () => {
      await limiter.check('user1');

      // Advance time past the interval
      jest.useFakeTimers();
      jest.advanceTimersByTime(defaultOpts.intervalSeconds * 1000 + 1);

      const result = await limiter.check('user1');
      expect(result).toEqual({
        allowed: true,
        retryAfter: undefined,
      });

      jest.useRealTimers();
    });

    it('different identifiers are independent', async () => {
      // First call for each identifier is independently allowed
      const result1 = await limiter.check('user1');
      const result2 = await limiter.check('user2');

      expect(result1.allowed).toBe(true);
      expect(result2.allowed).toBe(true);

      // Block user1 (second call within interval is blocked)
      const result1again = await limiter.check('user1');
      expect(result1again.allowed).toBe(false);

      // user2's own state is unchanged by user1's block — its second call is
      // blocked by user2's own prior call, not by user1
      const result2again = await limiter.check('user2');
      expect(result2again.allowed).toBe(false);

      // A completely fresh identifier is still allowed — state does not leak across keys
      const result3 = await limiter.check('user3');
      expect(result3.allowed).toBe(true);
    });

    it('uses keyPrefix + identifier to build the key', async () => {
      await limiter.check('user1');
      const rawValue = await store.get('leaky:sms:user1');
      expect(rawValue).toBe('1');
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
        retryAfter: undefined,
      });
      expect(await store.get('custom:key')).toBe('1');
    });

    it('respects the same interval for a custom key', async () => {
      await limiter.checkKey('custom:key');
      const second = await limiter.checkKey('custom:key');
      expect(second.allowed).toBe(false);
      expect(second.retryAfter).toBe(defaultOpts.intervalSeconds);
    });
  });

  // ---------------------------------------------------------------------------
  // Edge cases & documentation examples
  // ---------------------------------------------------------------------------

  it('works with intervalSeconds = 1 (very strict)', async () => {
    const strictLimiter = new LeakyBucket(store, {
      intervalSeconds: 1,
      keyPrefix: 'strict',
    });

    expect((await strictLimiter.check('key')).allowed).toBe(true);
    expect((await strictLimiter.check('key')).allowed).toBe(false);

    jest.useFakeTimers();
    jest.advanceTimersByTime(1001);
    expect((await strictLimiter.check('key')).allowed).toBe(true);
    jest.useRealTimers();
  });

  it('does not accumulate "credits" – idle period does not grant earlier allowance', async () => {
    // First request allowed
    await limiter.check('user1');

    // Wait longer than interval (e.g., 10 seconds for a 5s interval)
    jest.useFakeTimers();
    jest.advanceTimersByTime(10_000);

    // Still must wait another full interval after the next request?
    // Actually, because the key expired completely, the next request
    // will be allowed immediately. That is correct – the bucket is empty,
    // so the first request after idle is allowed.
    const afterIdle = await limiter.check('user1');
    expect(afterIdle.allowed).toBe(true);

    // But the second request right after will be blocked – that's the strict interval.
    const immediate = await limiter.check('user1');
    expect(immediate.allowed).toBe(false);
    jest.useRealTimers();
  });

  it('retryAfter reflects accurate remaining TTL when blocked', async () => {
    jest.useFakeTimers();
    try {
      // Use a 30 s interval so the key is still live after a 20 s advance
      const longLimiter = new LeakyBucket(store, { intervalSeconds: 30, keyPrefix: 'leaky:ttl' });
      await longLimiter.check('ttl-user');
      // Advance 20 s into the 30 s interval
      jest.advanceTimersByTime(20_000);

      const blocked = await longLimiter.check('ttl-user');
      expect(blocked.allowed).toBe(false);
      // Should report ~10 s remaining, not the full 30 s
      expect(blocked.retryAfter!).toBeGreaterThan(0);
      expect(blocked.retryAfter!).toBeLessThanOrEqual(11);
    } finally {
      jest.useRealTimers();
    }
  });

  // -------------------------------------------------------------------------
  // m-6: getRemainingTtl = -1 (key exists but has no TTL) falls back to intervalSeconds
  // -------------------------------------------------------------------------

  it('retryAfter falls back to intervalSeconds when getRemainingTtl returns -1 (persistent key)', async () => {
    const stubStore: IRateLimitStore = {
      increment: jest.fn().mockResolvedValue(1),
      get: jest.fn().mockResolvedValue(null),
      set: jest.fn().mockResolvedValue(undefined),
      del: jest.fn().mockResolvedValue(undefined),
      setNX: jest.fn().mockResolvedValue(false), // key exists → blocked
      getRemainingTtl: jest.fn().mockResolvedValue(-1),
    };
    const lim = new LeakyBucket(stubStore, { intervalSeconds: 30, keyPrefix: 'test' });

    const result = await lim.checkKey('key:no-ttl');

    expect(result.allowed).toBe(false);
    expect(result.retryAfter).toBe(30);
    expect(stubStore.getRemainingTtl).toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // M-7: negative and zero config values rejected at construction
  // -------------------------------------------------------------------------

  it('throws when intervalSeconds is 0', () => {
    expect(() => new LeakyBucket(store, { intervalSeconds: 0, keyPrefix: 'bad' }))
      .toThrow(/intervalSeconds.*positive/i);
  });

  it('throws when intervalSeconds is negative', () => {
    expect(() => new LeakyBucket(store, { intervalSeconds: -10, keyPrefix: 'bad' }))
      .toThrow(/intervalSeconds.*positive/i);
  });
});
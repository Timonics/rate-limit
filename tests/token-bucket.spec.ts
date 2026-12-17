import { InMemoryStore } from '../src/infrastructure/stores/memory/in-memory.store';
import { TokenBucket, TokenBucketOptions } from '../src/domain/services/TokenBucket';
import type { IRateLimitStore } from '../src/domain/contracts/rate-limit-store.interface';

describe('TokenBucket', () => {
  let store: IRateLimitStore;
  let bucket: TokenBucket;

  // capacity = 5, refillRate = 1 token/s → refill time = 5 s.
  // TTL set on the store key = ceil(5 / 1) = 5 s, well within fake-timer control.
  const defaultOpts: TokenBucketOptions = {
    capacity: 5,
    refillRate: 1,
    keyPrefix: 'api:user',
  };

  beforeEach(() => {
    // Fake timers give stable Date.now() for the refill calculation and
    // deterministic TTL expiry in InMemoryStore — essential for all tests here.
    jest.useFakeTimers();
    store = new InMemoryStore();
    bucket = new TokenBucket(store, defaultOpts);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  // ---------------------------------------------------------------------------
  // check(identifier)
  // ---------------------------------------------------------------------------

  describe('check(identifier)', () => {
    it('first request on a fresh bucket is allowed with tokens = capacity', async () => {
      const result = await bucket.check('user1');

      expect(result).toEqual({
        allowed: true,
        tokens: defaultOpts.capacity,
        remaining: defaultOpts.capacity - 1,
      });
    });

    it('allows all requests in a burst up to capacity', async () => {
      for (let i = 0; i < defaultOpts.capacity; i++) {
        const result = await bucket.check('user1');

        expect(result.allowed).toBe(true);
        expect(result.tokens).toBe(defaultOpts.capacity - i);
        expect(result.remaining).toBe(defaultOpts.capacity - i - 1);
      }
    });

    it('blocks the first request that exceeds the burst capacity', async () => {
      for (let i = 0; i < defaultOpts.capacity; i++) {
        await bucket.check('user1');
      }

      const result = await bucket.check('user1');

      expect(result).toEqual({
        allowed: false,
        tokens: 0,
        remaining: 0,
      });
    });

    it('remains blocked on repeated calls with no idle time', async () => {
      for (let i = 0; i < defaultOpts.capacity + 3; i++) {
        await bucket.check('user1');
      }

      const result = await bucket.check('user1');
      expect(result.allowed).toBe(false);
      expect(result.tokens).toBe(0);
      expect(result.remaining).toBe(0);
    });

    it('refills tokens proportionally to elapsed idle time', async () => {
      // Drain completely
      for (let i = 0; i < defaultOpts.capacity; i++) {
        await bucket.check('user1');
      }

      // 3 s of idle → 3 tokens refilled (refillRate = 1 token/s)
      jest.advanceTimersByTime(3_000);

      const result = await bucket.check('user1');

      expect(result.allowed).toBe(true);
      expect(result.tokens).toBe(3);    // 3 available on arrival
      expect(result.remaining).toBe(2); // 2 after consuming one
    });

    it('refill is capped at capacity regardless of how long the client was idle', async () => {
      // Drain completely
      for (let i = 0; i < defaultOpts.capacity; i++) {
        await bucket.check('user1');
      }

      // Idle for far longer than the full refill time (capacity / refillRate = 5 s)
      jest.advanceTimersByTime(defaultOpts.capacity * 10 * 1000);

      const result = await bucket.check('user1');

      expect(result.allowed).toBe(true);
      expect(result.tokens).toBe(defaultOpts.capacity);    // never exceeds capacity
      expect(result.remaining).toBe(defaultOpts.capacity - 1);
    });

    it('different identifiers have completely isolated buckets', async () => {
      // Exhaust user1
      for (let i = 0; i < defaultOpts.capacity; i++) {
        await bucket.check('user1');
      }
      expect((await bucket.check('user1')).allowed).toBe(false);

      // user2 is untouched — full bucket
      const result = await bucket.check('user2');
      expect(result).toEqual({
        allowed: true,
        tokens: defaultOpts.capacity,
        remaining: defaultOpts.capacity - 1,
      });
    });

    it('uses keyPrefix + identifier to form the storage key', async () => {
      await bucket.check('user1');

      const raw = await store.get('api:user:user1');
      expect(raw).not.toBeNull();
    });
  });

  // ---------------------------------------------------------------------------
  // checkKey(key)
  // ---------------------------------------------------------------------------

  describe('checkKey(key)', () => {
    it('works with a fully custom key', async () => {
      const result = await bucket.checkKey('custom:key');

      expect(result).toEqual({
        allowed: true,
        tokens: defaultOpts.capacity,
        remaining: defaultOpts.capacity - 1,
      });
      expect(await store.get('custom:key')).not.toBeNull();
    });

    it('respects the same capacity for a custom key', async () => {
      for (let i = 0; i < defaultOpts.capacity; i++) {
        await bucket.checkKey('custom:key');
      }

      expect((await bucket.checkKey('custom:key')).allowed).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------
  // Refill precision
  // ---------------------------------------------------------------------------

  it('allows exactly one request after exactly one token refills', async () => {
    // Drain completely
    for (let i = 0; i < defaultOpts.capacity; i++) {
      await bucket.check('user1');
    }

    // Exactly 1 s → exactly 1 token at refillRate = 1
    jest.advanceTimersByTime(1_000);

    const first = await bucket.check('user1');
    expect(first.allowed).toBe(true);
    expect(first.tokens).toBe(1);
    expect(first.remaining).toBe(0);

    // No additional time — bucket is empty again
    const second = await bucket.check('user1');
    expect(second.allowed).toBe(false);
    expect(second.tokens).toBe(0);
    expect(second.remaining).toBe(0);
  });

  it('works with a high refillRate (10 tokens/s, 0.5 s of idle → 5 tokens)', async () => {
    const fastBucket = new TokenBucket(store, {
      capacity: 10,
      refillRate: 10,
      keyPrefix: 'fast:user',
    });

    // Drain
    for (let i = 0; i < 10; i++) {
      await fastBucket.check('user1');
    }

    // 0.5 s → 5 tokens refilled
    jest.advanceTimersByTime(500);

    const result = await fastBucket.check('user1');
    expect(result.allowed).toBe(true);
    expect(result.tokens).toBe(5);
    expect(result.remaining).toBe(4);
  });

  it('accumulates fractional tokens across multiple blocked requests', async () => {
    const slowBucket = new TokenBucket(store, {
      capacity: 5,
      refillRate: 2, // 2 tokens/s → 1 token every 500 ms
      keyPrefix: 'slow:user',
    });

    // Drain
    for (let i = 0; i < 5; i++) {
      await slowBucket.check('user1');
    }

    // 300 ms → 0.6 tokens (not enough to serve a request)
    jest.advanceTimersByTime(300);
    expect((await slowBucket.check('user1')).allowed).toBe(false);

    // 200 ms more → 0.6 + 0.4 = 1.0 tokens (just enough)
    jest.advanceTimersByTime(200);
    expect((await slowBucket.check('user1')).allowed).toBe(true);
  });

  // ---------------------------------------------------------------------------
  // State serialisation
  // ---------------------------------------------------------------------------

  it('stores state as a JSON object with tokens and lastRefill fields', async () => {
    await bucket.check('user1');

    const raw = await store.get('api:user:user1');
    expect(typeof raw).toBe('string');

    const state = JSON.parse(raw!);
    expect(Object.keys(state).sort()).toEqual(['lastRefill', 'tokens']);
    expect(typeof state.tokens).toBe('number');
    expect(typeof state.lastRefill).toBe('number');
  });

  it('stored token count decrements with each allowed request', async () => {
    await bucket.check('user1');
    const raw1 = JSON.parse((await store.get('api:user:user1'))!);

    await bucket.check('user1');
    const raw2 = JSON.parse((await store.get('api:user:user1'))!);

    expect(raw2.tokens).toBe(raw1.tokens - 1);
  });

  it('stored token count does not go below 0 when blocked', async () => {
    for (let i = 0; i < defaultOpts.capacity + 5; i++) {
      await bucket.check('user1');
    }

    const state = JSON.parse((await store.get('api:user:user1'))!);
    expect(state.tokens).toBeGreaterThanOrEqual(0);
  });

  // -------------------------------------------------------------------------
  // H-2: corrupted JSON state is handled gracefully (resets to full capacity)
  // -------------------------------------------------------------------------

  describe('corrupted state recovery (H-2)', () => {
    it('recovers from invalid JSON — resets to full capacity', async () => {
      await store.set('api:user:corrupt1', 'NOT_VALID_JSON', 60);
      const result = await bucket.check('corrupt1');
      // Should be allowed (full bucket) despite the corrupt state
      expect(result.allowed).toBe(true);
      expect(result.tokens).toBe(defaultOpts.capacity);
    });

    it('recovers from JSON with non-numeric tokens — resets to full capacity', async () => {
      await store.set('api:user:corrupt2', JSON.stringify({ tokens: 'lots', lastRefill: 12345 }), 60);
      const result = await bucket.check('corrupt2');
      expect(result.allowed).toBe(true);
      expect(result.tokens).toBe(defaultOpts.capacity);
    });

    it('recovers from JSON with NaN tokens — resets to full capacity', async () => {
      await store.set('api:user:corrupt3', '{"tokens":null,"lastRefill":0}', 60);
      const result = await bucket.check('corrupt3');
      expect(result.allowed).toBe(true);
    });

    it('recovers from empty object — resets to full capacity', async () => {
      await store.set('api:user:corrupt4', '{}', 60);
      const result = await bucket.check('corrupt4');
      expect(result.allowed).toBe(true);
      expect(result.tokens).toBe(defaultOpts.capacity);
    });
  });

  // -------------------------------------------------------------------------
  // M-7: negative and zero config values rejected at construction
  // -------------------------------------------------------------------------

  it('throws when capacity is 0', () => {
    expect(() => new TokenBucket(store, { capacity: 0, refillRate: 1, keyPrefix: 'bad' }))
      .toThrow(/capacity.*positive/i);
  });

  it('throws when capacity is negative', () => {
    expect(() => new TokenBucket(store, { capacity: -5, refillRate: 1, keyPrefix: 'bad' }))
      .toThrow(/capacity.*positive/i);
  });

  it('throws when refillRate is 0', () => {
    expect(() => new TokenBucket(store, { capacity: 10, refillRate: 0, keyPrefix: 'bad' }))
      .toThrow(/refillRate.*positive/i);
  });
});

// ---------------------------------------------------------------------------
// M-2: blocked requests must not reset the key TTL
// ---------------------------------------------------------------------------

describe('TokenBucket: TTL is not reset on blocked requests (M-2)', () => {
  let store: InMemoryStore;
  let bucket: TokenBucket;
  const capacity = 2;

  beforeEach(() => {
    jest.useFakeTimers();
    store = new InMemoryStore();
    bucket = new TokenBucket(store, { capacity, refillRate: 1, keyPrefix: 'tb:ttl' });
  });

  afterEach(() => jest.useRealTimers());

  it('does not call store.set() when the request is blocked', async () => {
    const setSpy = jest.spyOn(store, 'set');

    // Drain the bucket
    for (let i = 0; i < capacity; i++) await bucket.check('u');
    setSpy.mockClear();

    const result = await bucket.check('u');
    expect(result.allowed).toBe(false);
    expect(setSpy).not.toHaveBeenCalled();
  });

  it('key expires after capacity/refillRate seconds of no allowed requests', async () => {
    // Exhaust bucket — key written with ttl = capacity/refillRate = 2s from T0.
    for (let i = 0; i < capacity; i++) await bucket.check('u');

    // Advance 500 ms: tokens = 0 + 0.5*1 = 0.5 < 1 → still blocked, no write.
    jest.advanceTimersByTime(500);
    const blocked = await bucket.check('u');
    expect(blocked.allowed).toBe(false);

    // Advance to T0+2001 ms — past the original 2 s TTL (set at T0).
    jest.advanceTimersByTime(1_501);
    expect(await store.get('tb:ttl:u')).toBeNull();
  });

  it('after expiry the next request starts a fresh full bucket', async () => {
    for (let i = 0; i < capacity; i++) await bucket.check('u');

    // Let the key expire (ttl = capacity / refillRate = 2s)
    jest.advanceTimersByTime(2_001);

    const result = await bucket.check('u');
    expect(result.allowed).toBe(true);
    expect(result.tokens).toBe(capacity);
  });
});

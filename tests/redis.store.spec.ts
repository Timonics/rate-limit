import type { Redis } from 'ioredis';
import type { IRateLimitStore } from '../src/domain/contracts/rate-limit-store.interface';
import { RedisStore } from '../src/infrastructure/stores/redis/redis.store';

type RedisSubset = Pick<Redis, 'get' | 'set' | 'del'> & {
  eval: jest.Mock;
  pttl: jest.Mock;
};

function makeMockRedis(): jest.Mocked<RedisSubset> {
  return {
    eval: jest.fn(),
    pttl: jest.fn(),
    get: jest.fn(),
    set: jest.fn(),
    del: jest.fn(),
  };
}

describe('RedisStore', () => {
  let store: IRateLimitStore;
  let redis: jest.Mocked<RedisSubset>;

  beforeEach(() => {
    redis = makeMockRedis();
    store = new RedisStore(redis as unknown as Redis);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('satisfies the IRateLimitStore interface', () => {
    expect(store).toBeDefined();
  });

  // ---------------------------------------------------------------------------
  // increment (now atomic via Lua eval — M-3 fix)
  // ---------------------------------------------------------------------------

  describe('increment', () => {
    it('calls eval (not incr+expire separately) to ensure atomicity', async () => {
      redis.eval.mockResolvedValue(1);

      await store.increment('rl:user:1', 60);

      expect(redis.eval).toHaveBeenCalledTimes(1);
    });

    it('passes the key as the first KEYS arg and ttlSeconds as ARGV[1]', async () => {
      redis.eval.mockResolvedValue(1);

      await store.increment('rl:user:1', 60);

      const [, numkeys, key, ttl] = redis.eval.mock.calls[0];
      expect(numkeys).toBe(1);
      expect(key).toBe('rl:user:1');
      expect(ttl).toBe('60');
    });

    it('returns the count returned by eval', async () => {
      redis.eval.mockResolvedValue(5);

      const result = await store.increment('rl:user:1', 60);

      expect(result).toBe(5);
    });

    it('forwards the correct key on a different key name', async () => {
      redis.eval.mockResolvedValue(1);

      await store.increment('login:ip:1.2.3.4', 300);

      const [, , key, ttl] = redis.eval.mock.calls[0];
      expect(key).toBe('login:ip:1.2.3.4');
      expect(ttl).toBe('300');
    });
  });

  // ---------------------------------------------------------------------------
  // get
  // ---------------------------------------------------------------------------

  describe('get', () => {
    it('returns the stored string value', async () => {
      redis.get.mockResolvedValue('42');

      expect(await store.get('rl:user:1')).toBe('42');
      expect(redis.get).toHaveBeenCalledWith('rl:user:1');
    });

    it('returns null for a missing key', async () => {
      redis.get.mockResolvedValue(null);

      expect(await store.get('missing')).toBeNull();
    });
  });

  // ---------------------------------------------------------------------------
  // set
  // ---------------------------------------------------------------------------

  describe('set', () => {
    it('calls SET with the EX option', async () => {
      redis.set.mockResolvedValue('OK');

      await store.set('key:1', 'value', 30);

      expect(redis.set).toHaveBeenCalledWith('key:1', 'value', 'EX', 30);
    });
  });

  // ---------------------------------------------------------------------------
  // del
  // ---------------------------------------------------------------------------

  describe('del', () => {
    it('calls DEL with a single key', async () => {
      redis.del.mockResolvedValue(1);

      await store.del('key:1');

      expect(redis.del).toHaveBeenCalledWith('key:1');
    });

    it('calls DEL with multiple keys spread as individual arguments', async () => {
      redis.del.mockResolvedValue(2);

      await store.del('key:1', 'key:2');

      expect(redis.del).toHaveBeenCalledWith('key:1', 'key:2');
    });

    it('does not call DEL when zero keys are provided', async () => {
      await store.del();

      expect(redis.del).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // setNX
  // ---------------------------------------------------------------------------

  describe('setNX', () => {
    it('uses the atomic SET … NX EX command', async () => {
      redis.set.mockResolvedValue('OK');

      await store.setNX('key:1', 'value', 60);

      expect(redis.set).toHaveBeenCalledWith('key:1', 'value', 'EX', 60, 'NX');
    });

    it('returns true when Redis confirms the key was written (OK)', async () => {
      redis.set.mockResolvedValue('OK');

      expect(await store.setNX('key:1', 'value', 60)).toBe(true);
    });

    it('returns false when Redis indicates the key already existed (null)', async () => {
      redis.set.mockResolvedValue(null);

      expect(await store.setNX('key:1', 'value', 60)).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------
  // atomicTokenBucketCheck (M-5 — Lua script coverage)
  // ---------------------------------------------------------------------------

  describe('atomicTokenBucketCheck', () => {
    it('passes key and all parameters to Redis eval in the correct order', async () => {
      redis.eval.mockResolvedValue([1, 10, 9]);
      await (store as RedisStore).atomicTokenBucketCheck!(
        'tb:user:1', 10, 2, 1_700_000_000_000, 5,
      );

      const [, numkeys, key, capacity, refillRate, nowMs, ttl] = redis.eval.mock.calls[0];
      expect(numkeys).toBe(1);
      expect(key).toBe('tb:user:1');
      expect(capacity).toBe('10');
      expect(refillRate).toBe('2');
      expect(nowMs).toBe('1700000000000');
      expect(ttl).toBe('5');
    });

    it('returns { allowed: true, tokens, remaining } when bucket has tokens', async () => {
      redis.eval.mockResolvedValue([1, 5, 4]);
      const result = await (store as RedisStore).atomicTokenBucketCheck!(
        'tb:u:1', 5, 1, 0, 5,
      );
      expect(result).toEqual({ allowed: true, tokens: 5, remaining: 4 });
    });

    it('returns allowed=true and remaining=0 when exactly 1 token remains (last consumed)', async () => {
      redis.eval.mockResolvedValue([1, 1, 0]);
      const result = await (store as RedisStore).atomicTokenBucketCheck!(
        'tb:u:1', 5, 1, 0, 5,
      );
      expect(result).toEqual({ allowed: true, tokens: 1, remaining: 0 });
    });

    it('returns { allowed: false, tokens: 0, remaining: 0 } when bucket is empty', async () => {
      redis.eval.mockResolvedValue([0, 0, 0]);
      const result = await (store as RedisStore).atomicTokenBucketCheck!(
        'tb:u:1', 5, 1, 0, 5,
      );
      expect(result).toEqual({ allowed: false, tokens: 0, remaining: 0 });
    });

    it('maps Lua allowed=0 to boolean false', async () => {
      redis.eval.mockResolvedValue([0, 0, 0]);
      const result = await (store as RedisStore).atomicTokenBucketCheck!(
        'tb:u:1', 5, 1, 0, 5,
      );
      expect(result.allowed).toBe(false);
    });

    it('reports partially-refilled token count from elapsed-time lazy refill', async () => {
      // After 2 s at refillRate=1: empty bucket gains 2 tokens, allows 1, remaining=1
      redis.eval.mockResolvedValue([1, 2, 1]);
      const result = await (store as RedisStore).atomicTokenBucketCheck!(
        'tb:u:1', 5, 1, 2_000, 5,
      );
      expect(result).toEqual({ allowed: true, tokens: 2, remaining: 1 });
    });

    it('calls eval exactly once per check (single round-trip)', async () => {
      redis.eval.mockResolvedValue([1, 5, 4]);
      await (store as RedisStore).atomicTokenBucketCheck!('tb:u:1', 5, 1, 0, 5);
      expect(redis.eval).toHaveBeenCalledTimes(1);
    });
  });

  // ---------------------------------------------------------------------------
  // atomicIncrementAndLock (M-1 — Lua script coverage)
  // ---------------------------------------------------------------------------

  describe('atomicIncrementAndLock', () => {
    it('passes 2 keys and all parameters to Redis eval in the correct order', async () => {
      redis.eval.mockResolvedValue([1, 0]);
      await (store as RedisStore).atomicIncrementAndLock!(
        '{login}:fail:alice@example.com',
        '{login}:lock:alice@example.com',
        3600, 5, 30,
      );

      const [, numkeys, k1, k2, counterTtl, maxFailures, lockTtl] = redis.eval.mock.calls[0];
      expect(numkeys).toBe(2);
      expect(k1).toBe('{login}:fail:alice@example.com');
      expect(k2).toBe('{login}:lock:alice@example.com');
      expect(counterTtl).toBe('3600');
      expect(maxFailures).toBe('5');
      expect(lockTtl).toBe('30');
    });

    it('returns { failures: n, locked: false } when below threshold', async () => {
      redis.eval.mockResolvedValue([3, 0]);
      const result = await (store as RedisStore).atomicIncrementAndLock!(
        '{login}:fail:u', '{login}:lock:u', 3600, 5, 30,
      );
      expect(result).toEqual({ failures: 3, locked: false });
    });

    it('returns { failures: n, locked: true } when threshold is reached', async () => {
      redis.eval.mockResolvedValue([5, 1]);
      const result = await (store as RedisStore).atomicIncrementAndLock!(
        '{login}:fail:u', '{login}:lock:u', 3600, 5, 30,
      );
      expect(result).toEqual({ failures: 5, locked: true });
    });

    it('maps Lua locked=0 to boolean false', async () => {
      redis.eval.mockResolvedValue([4, 0]);
      const result = await (store as RedisStore).atomicIncrementAndLock!(
        '{login}:fail:u', '{login}:lock:u', 3600, 5, 30,
      );
      expect(result.locked).toBe(false);
    });

    it('maps Lua locked=1 to boolean true', async () => {
      redis.eval.mockResolvedValue([5, 1]);
      const result = await (store as RedisStore).atomicIncrementAndLock!(
        '{login}:fail:u', '{login}:lock:u', 3600, 5, 30,
      );
      expect(result.locked).toBe(true);
    });

    it('calls eval exactly once per invocation (single round-trip)', async () => {
      redis.eval.mockResolvedValue([2, 0]);
      await (store as RedisStore).atomicIncrementAndLock!(
        '{login}:fail:u', '{login}:lock:u', 3600, 5, 30,
      );
      expect(redis.eval).toHaveBeenCalledTimes(1);
    });
  });

  // ---------------------------------------------------------------------------
  // getRemainingTtl (M-6 capability)
  // ---------------------------------------------------------------------------

  describe('getRemainingTtl', () => {
    it('delegates to PTTL and returns the milliseconds value', async () => {
      redis.pttl.mockResolvedValue(45000);

      const result = await (store as RedisStore).getRemainingTtl!('rl:user:1');

      expect(redis.pttl).toHaveBeenCalledWith('rl:user:1');
      expect(result).toBe(45000);
    });

    it('returns -2 when Redis reports the key does not exist', async () => {
      redis.pttl.mockResolvedValue(-2);

      const result = await (store as RedisStore).getRemainingTtl!('missing');

      expect(result).toBe(-2);
    });

    it('returns -1 when key exists but has no TTL (persistent key)', async () => {
      redis.pttl.mockResolvedValue(-1);

      const result = await (store as RedisStore).getRemainingTtl!('no-ttl');

      expect(result).toBe(-1);
    });
  });

  // ---------------------------------------------------------------------------
  // m-8: Lua response shape validation — blind `as` casts replaced with guards
  // ---------------------------------------------------------------------------

  describe('atomicIncrementAndLock: validates Lua response shape', () => {
    it('throws when eval returns null', async () => {
      redis.eval.mockResolvedValue(null);
      await expect(
        (store as RedisStore).atomicIncrementAndLock!('k1', 'k2', 600, 5, 30),
      ).rejects.toThrow(/atomicIncrementAndLock.*unexpected Lua response/i);
    });

    it('throws when eval returns a non-array', async () => {
      redis.eval.mockResolvedValue(42);
      await expect(
        (store as RedisStore).atomicIncrementAndLock!('k1', 'k2', 600, 5, 30),
      ).rejects.toThrow(/atomicIncrementAndLock.*unexpected Lua response/i);
    });

    it('throws when eval returns an array with fewer than 2 elements', async () => {
      redis.eval.mockResolvedValue([3]);
      await expect(
        (store as RedisStore).atomicIncrementAndLock!('k1', 'k2', 600, 5, 30),
      ).rejects.toThrow(/atomicIncrementAndLock.*unexpected Lua response/i);
    });

    it('throws when either element is not a number', async () => {
      redis.eval.mockResolvedValue([3, 'yes']);
      await expect(
        (store as RedisStore).atomicIncrementAndLock!('k1', 'k2', 600, 5, 30),
      ).rejects.toThrow(/atomicIncrementAndLock.*unexpected Lua response/i);
    });
  });

  describe('atomicTokenBucketCheck: validates Lua response shape', () => {
    it('throws when eval returns null', async () => {
      redis.eval.mockResolvedValue(null);
      await expect(
        (store as RedisStore).atomicTokenBucketCheck!('tb:k', 10, 1, 0, 10),
      ).rejects.toThrow(/atomicTokenBucketCheck.*unexpected Lua response/i);
    });

    it('throws when eval returns a non-array', async () => {
      redis.eval.mockResolvedValue('ok');
      await expect(
        (store as RedisStore).atomicTokenBucketCheck!('tb:k', 10, 1, 0, 10),
      ).rejects.toThrow(/atomicTokenBucketCheck.*unexpected Lua response/i);
    });

    it('throws when eval returns an array with fewer than 3 elements', async () => {
      redis.eval.mockResolvedValue([1, 9]);
      await expect(
        (store as RedisStore).atomicTokenBucketCheck!('tb:k', 10, 1, 0, 10),
      ).rejects.toThrow(/atomicTokenBucketCheck.*unexpected Lua response/i);
    });

    it('throws when any element is not a number', async () => {
      redis.eval.mockResolvedValue([1, 9, null]);
      await expect(
        (store as RedisStore).atomicTokenBucketCheck!('tb:k', 10, 1, 0, 10),
      ).rejects.toThrow(/atomicTokenBucketCheck.*unexpected Lua response/i);
    });
  });
});

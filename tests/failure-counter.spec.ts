import { InMemoryStore } from '../src/infrastructure/stores/memory/in-memory.store';
import { FailureCounter, FailureCounterOptions } from '../src/domain/services/FailureCounter';
import type { IRateLimitStore } from '../src/domain/contracts/rate-limit-store.interface';

describe('FailureCounter', () => {
  let store: IRateLimitStore;
  let counter: FailureCounter;

  // maxFailures = 3 keeps tests short; windowSeconds = 600 ensures the counter
  // key outlives all test scenarios without manual time manipulation.
  const defaultOpts: FailureCounterOptions = {
    maxFailures: 3,
    windowSeconds: 600,
    keyPrefix: 'fail:login',
    lockKeyPrefix: 'lock:login',
  };

  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    store = new InMemoryStore();
    counter = new FailureCounter(store, defaultOpts);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterEach(async () => {
    await store.del(
      'fail:login:user1',
      'lock:login:user1',
      'fail:login:user2',
      'lock:login:user2',
    );
  });

  // ---------------------------------------------------------------------------
  // isLocked
  // ---------------------------------------------------------------------------

  describe('isLocked(identifier)', () => {
    it('returns false when no lock exists for the identifier', async () => {
      expect(await counter.isLocked('user1')).toBe(false);
    });

    it('returns true immediately after maxFailures is reached', async () => {
      for (let i = 0; i < defaultOpts.maxFailures; i++) {
        await counter.recordFailure('user1');
      }

      expect(await counter.isLocked('user1')).toBe(true);
    });

    it('returns false after the lock TTL has elapsed', async () => {
      jest.useFakeTimers();

      for (let i = 0; i < defaultOpts.maxFailures; i++) {
        await counter.recordFailure('user1');
      }

      // Default backoff with failures = maxFailures = 3:
      // Math.min(30 * 2^(floor(3/5) - 1), 3600) = Math.min(30 * 0.5, 3600) = 15 s
      jest.advanceTimersByTime(15_001);

      expect(await counter.isLocked('user1')).toBe(false);

      jest.useRealTimers();
    });

    it('remains true while still within the lock TTL', async () => {
      jest.useFakeTimers();

      for (let i = 0; i < defaultOpts.maxFailures; i++) {
        await counter.recordFailure('user1');
      }

      jest.advanceTimersByTime(14_999); // just before the 15 s expiry

      expect(await counter.isLocked('user1')).toBe(true);

      jest.useRealTimers();
    });
  });

  // ---------------------------------------------------------------------------
  // recordFailure
  // ---------------------------------------------------------------------------

  describe('recordFailure(identifier)', () => {
    it('returns locked: false and failures: 1 on the first call', async () => {
      const result = await counter.recordFailure('user1');

      expect(result).toEqual({ locked: false, failures: 1 });
    });

    it('increments failures on each call below the threshold', async () => {
      for (let i = 1; i < defaultOpts.maxFailures; i++) {
        const result = await counter.recordFailure('user1');
        expect(result).toEqual({ locked: false, failures: i });
      }
    });

    it('returns locked: true at exactly maxFailures', async () => {
      for (let i = 1; i < defaultOpts.maxFailures; i++) {
        await counter.recordFailure('user1');
      }

      const result = await counter.recordFailure('user1');

      expect(result).toEqual({ locked: true, failures: defaultOpts.maxFailures });
    });

    it('does not set the lock before maxFailures is reached', async () => {
      for (let i = 0; i < defaultOpts.maxFailures - 1; i++) {
        await counter.recordFailure('user1');
      }

      expect(await counter.isLocked('user1')).toBe(false);
    });

    it('continues returning locked: true and incrementing failures beyond the threshold', async () => {
      for (let i = 0; i < defaultOpts.maxFailures; i++) {
        await counter.recordFailure('user1');
      }

      // Each extra failure refreshes the lock with a higher-backoff TTL.
      const result = await counter.recordFailure('user1');

      expect(result).toEqual({ locked: true, failures: defaultOpts.maxFailures + 1 });
      expect(await counter.isLocked('user1')).toBe(true);
    });
  });

  // ---------------------------------------------------------------------------
  // reset
  // ---------------------------------------------------------------------------

  describe('reset(identifier)', () => {
    it('clears the lock key so isLocked returns false', async () => {
      for (let i = 0; i < defaultOpts.maxFailures; i++) {
        await counter.recordFailure('user1');
      }
      expect(await counter.isLocked('user1')).toBe(true);

      await counter.reset('user1');

      expect(await counter.isLocked('user1')).toBe(false);
    });

    it('clears the counter so the next recordFailure starts at failures: 1', async () => {
      for (let i = 0; i < defaultOpts.maxFailures; i++) {
        await counter.recordFailure('user1');
      }

      await counter.reset('user1');

      const result = await counter.recordFailure('user1');
      expect(result).toEqual({ locked: false, failures: 1 });
    });

    it('is a no-op when neither key exists', async () => {
      await expect(counter.reset('user1')).resolves.toBeUndefined();
    });

    it('does not affect other identifiers', async () => {
      for (let i = 0; i < defaultOpts.maxFailures; i++) {
        await counter.recordFailure('user1');
        await counter.recordFailure('user2');
      }

      await counter.reset('user1');

      expect(await counter.isLocked('user1')).toBe(false);
      expect(await counter.isLocked('user2')).toBe(true);
    });
  });

  // ---------------------------------------------------------------------------
  // Custom backoff
  // ---------------------------------------------------------------------------

  describe('custom backoff', () => {
    it('passes the current failure count to the backoff function', async () => {
      const backoffSpy = jest.fn(() => 60);
      const spyCounter = new FailureCounter(store, {
        ...defaultOpts,
        backoff: backoffSpy,
      });

      for (let i = 0; i < defaultOpts.maxFailures; i++) {
        await spyCounter.recordFailure('user1');
      }

      expect(backoffSpy).toHaveBeenCalledWith(defaultOpts.maxFailures);
    });

    it('uses the returned value as the lock TTL', async () => {
      jest.useFakeTimers();

      const FLAT_TTL = 900; // OTP: 15 min
      const flatCounter = new FailureCounter(store, {
        ...defaultOpts,
        backoff: () => FLAT_TTL,
      });

      for (let i = 0; i < defaultOpts.maxFailures; i++) {
        await flatCounter.recordFailure('user1');
      }

      // Lock is still active just before the TTL
      jest.advanceTimersByTime(FLAT_TTL * 1000 - 1);
      expect(await flatCounter.isLocked('user1')).toBe(true);

      // Lock expires after the TTL
      jest.advanceTimersByTime(2);
      expect(await flatCounter.isLocked('user1')).toBe(false);

      jest.useRealTimers();
    });

    it('applies a higher backoff for each additional failure beyond the threshold', async () => {
      jest.useFakeTimers();

      // Backoff grows with failure count: failures=3 → 10s, failures=4 → 20s
      const growingCounter = new FailureCounter(store, {
        ...defaultOpts,
        backoff: (failures) => failures * 10,
      });

      // Reach the threshold — lock TTL = 3 * 10 = 30s
      for (let i = 0; i < defaultOpts.maxFailures; i++) {
        await growingCounter.recordFailure('user1');
      }

      // One more failure — lock TTL refreshed to 4 * 10 = 40s
      await growingCounter.recordFailure('user1');

      // At 35s the old 30s lock would have expired but the refreshed 40s lock is still live
      jest.advanceTimersByTime(35_000);
      expect(await growingCounter.isLocked('user1')).toBe(true);

      jest.advanceTimersByTime(5_001); // past the 40s TTL
      expect(await growingCounter.isLocked('user1')).toBe(false);

      jest.useRealTimers();
    });
  });

  // ---------------------------------------------------------------------------
  // Default exponential backoff — exact values at 5 / 10 / 15 failures
  // ---------------------------------------------------------------------------
  //
  // Formula: Math.min(30 * 2 ** (Math.floor(failures / 5) - 1), 3600)
  //
  //  failures | floor(n/5) | exponent | lockTtl
  //  ---------|------------|----------|--------
  //     5     |     1      |    0     |  30 s
  //    10     |     2      |    1     |  60 s
  //    15     |     3      |    2     | 120 s
  //    40+    |    8+      |    7+    | 3600 s  (cap)

  describe('default exponential backoff values', () => {
    // maxFailures = 5 so the lock is first written at exactly the 5th failure.
    // windowSeconds is long enough that the counter key never expires mid-test.
    let exp: FailureCounter;

    beforeEach(() => {
      jest.useFakeTimers();
      store = new InMemoryStore();
      exp = new FailureCounter(store, {
        maxFailures: 5,
        windowSeconds: 3600,
        keyPrefix: 'fail:exp',
        lockKeyPrefix: 'lock:exp',
      });
    });

    afterEach(() => jest.useRealTimers());

    it('5 failures → 30 s lock', async () => {
      for (let i = 0; i < 5; i++) await exp.recordFailure('u1');

      expect(await exp.isLocked('u1')).toBe(true);

      jest.advanceTimersByTime(29_999);
      expect(await exp.isLocked('u1')).toBe(true);  // 1 ms before expiry — still locked

      jest.advanceTimersByTime(2);                   // past 30 s
      expect(await exp.isLocked('u1')).toBe(false);
    });

    it('10 failures → 60 s lock (TTL set by the 10th recordFailure)', async () => {
      for (let i = 0; i < 10; i++) await exp.recordFailure('u1');

      expect(await exp.isLocked('u1')).toBe(true);

      jest.advanceTimersByTime(59_999);
      expect(await exp.isLocked('u1')).toBe(true);  // 1 ms before expiry — still locked

      jest.advanceTimersByTime(2);                   // past 60 s
      expect(await exp.isLocked('u1')).toBe(false);
    });

    it('15 failures → 120 s lock (TTL set by the 15th recordFailure)', async () => {
      for (let i = 0; i < 15; i++) await exp.recordFailure('u1');

      expect(await exp.isLocked('u1')).toBe(true);

      jest.advanceTimersByTime(119_999);
      expect(await exp.isLocked('u1')).toBe(true);  // 1 ms before expiry — still locked

      jest.advanceTimersByTime(2);                   // past 120 s
      expect(await exp.isLocked('u1')).toBe(false);
    });

    it('40 failures → 3600 s lock (cap reached)', async () => {
      for (let i = 0; i < 40; i++) await exp.recordFailure('u1');

      // Lock TTL should be capped at 3600 s — verify it does not unlock before 1 hour
      jest.advanceTimersByTime(3_599_999);
      expect(await exp.isLocked('u1')).toBe(true);

      jest.advanceTimersByTime(2);                   // past 3600 s
      expect(await exp.isLocked('u1')).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------
  // Identifier isolation
  // ---------------------------------------------------------------------------

  it('different identifiers have independent counters and locks', async () => {
    for (let i = 0; i < defaultOpts.maxFailures; i++) {
      await counter.recordFailure('user1');
    }

    expect(await counter.isLocked('user1')).toBe(true);
    expect(await counter.isLocked('user2')).toBe(false);
  });

  // ---------------------------------------------------------------------------
  // L-2: low-maxFailures warning
  // ---------------------------------------------------------------------------

  describe('low-maxFailures warning (L-2)', () => {
    let warnSpy: jest.SpyInstance;

    beforeEach(() => {
      warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
      // Clear any calls recorded by the outer beforeEach before the spy was reset
      warnSpy.mockClear();
    });

    afterEach(() => {
      warnSpy.mockRestore();
    });

    it('warns when maxFailures < 5 and no custom backoff is provided', () => {
      new FailureCounter(store, {
        maxFailures: 3,
        windowSeconds: 600,
        keyPrefix: 'warn:test',
        lockKeyPrefix: 'warnlock:test',
      });
      expect(warnSpy).toHaveBeenCalled();
      expect(warnSpy.mock.calls[0][0]).toMatch(/maxFailures=3/i);
    });

    it('does NOT warn when maxFailures >= 5', () => {
      new FailureCounter(store, {
        maxFailures: 5,
        windowSeconds: 600,
        keyPrefix: 'warn:test',
        lockKeyPrefix: 'warnlock:test',
      });
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('does NOT warn when maxFailures < 5 but a custom backoff IS provided', () => {
      new FailureCounter(store, {
        maxFailures: 3,
        windowSeconds: 600,
        keyPrefix: 'warn:test',
        lockKeyPrefix: 'warnlock:test',
        backoff: () => 300,
      });
      expect(warnSpy).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // M-1: lock write error is surfaced with a descriptive message
  // ---------------------------------------------------------------------------

  describe('lock write error propagation (M-1)', () => {
    it('re-throws with a descriptive message when store.set fails during lock write', async () => {
      const brokenStore = new InMemoryStore();
      const origSet = brokenStore.set.bind(brokenStore);
      let callCount = 0;
      brokenStore.set = async (key, value, ttl) => {
        callCount++;
        // Let counter key writes through; fail lock key writes
        if (key.startsWith('lock:')) {
          throw new Error('Redis connection lost');
        }
        return origSet(key, value, ttl);
      };

      const brokenCounter = new FailureCounter(brokenStore, {
        maxFailures: 2,
        windowSeconds: 60,
        keyPrefix: 'fail:broken',
        lockKeyPrefix: 'lock:broken',
        backoff: () => 30,
      });

      // First failure — below threshold, no lock write
      await brokenCounter.recordFailure('u1');

      // Second failure — hits threshold, triggers lock write → should throw
      await expect(brokenCounter.recordFailure('u1')).rejects.toThrow(/lock write failed/i);
    });
  });

  // ---------------------------------------------------------------------------
  // MINOR-5: atomic path routing
  // ---------------------------------------------------------------------------

  describe('atomic path routing', () => {
    it('uses atomicIncrementAndLock when the store implements it', async () => {
      const atomicResult = { failures: 3, locked: true };
      const atomicStore: IRateLimitStore = {
        ...store,
        atomicIncrementAndLock: jest.fn().mockResolvedValue(atomicResult),
      };
      const atomicCounter = new FailureCounter(atomicStore, {
        ...defaultOpts,
        maxFailures: 3,
        backoff: () => 30,
      });

      const result = await atomicCounter.recordFailure('user1');

      expect(atomicStore.atomicIncrementAndLock).toHaveBeenCalledTimes(1);
      expect(result).toEqual(atomicResult);
    });

    it('passes correct args to atomicIncrementAndLock', async () => {
      const atomicStore: IRateLimitStore = {
        ...store,
        atomicIncrementAndLock: jest.fn().mockResolvedValue({ failures: 5, locked: true }),
      };
      const opts = {
        maxFailures: 5,
        windowSeconds: 600,
        keyPrefix: 'fail:test',
        lockKeyPrefix: 'lock:test',
        backoff: (n: number) => n * 10,
      };
      const atomicCounter = new FailureCounter(atomicStore, opts);

      await atomicCounter.recordFailure('u1');

      expect(atomicStore.atomicIncrementAndLock).toHaveBeenCalledWith(
        'fail:test:u1',
        'lock:test:u1',
        600,   // windowSeconds
        5,     // maxFailures
        50,    // backoff(maxFailures) = 5 * 10
      );
    });

    it('refreshes the lock TTL when failures > maxFailures and backoff values differ', async () => {
      const setSpy = jest.spyOn(store, 'set');
      const atomicStore: IRateLimitStore = {
        ...store,
        // Simulate the 10th failure (> maxFailures=5). Lua used backoff(5)=50; we refresh with backoff(10)=100.
        atomicIncrementAndLock: jest.fn().mockResolvedValue({ failures: 10, locked: true }),
      };
      const opts = {
        maxFailures: 5,
        windowSeconds: 600,
        keyPrefix: 'fail:refresh',
        lockKeyPrefix: 'lock:refresh',
        backoff: (n: number) => n * 10,
      };
      const atomicCounter = new FailureCounter(atomicStore, opts);

      await atomicCounter.recordFailure('u1');

      expect(setSpy).toHaveBeenCalledWith('lock:refresh:u1', '1', 100);
    });

    it('skips the TTL refresh when backoff(failures) === backoff(maxFailures)', async () => {
      const setSpy = jest.spyOn(store, 'set');
      const atomicStore: IRateLimitStore = {
        ...store,
        atomicIncrementAndLock: jest.fn().mockResolvedValue({ failures: 8, locked: true }),
      };
      const opts = {
        maxFailures: 5,
        windowSeconds: 600,
        keyPrefix: 'fail:noskip',
        lockKeyPrefix: 'lock:noskip',
        backoff: () => 30, // flat — same value for any failures count
      };
      const atomicCounter = new FailureCounter(atomicStore, opts);

      await atomicCounter.recordFailure('u1');

      // backoff(8) === backoff(5) === 30 → no redundant set()
      expect(setSpy).not.toHaveBeenCalled();
    });

    it('falls back to the non-atomic path when atomicIncrementAndLock is absent', async () => {
      const incrementSpy = jest.spyOn(store, 'increment');

      const result = await counter.recordFailure('user1');

      expect(incrementSpy).toHaveBeenCalled();
      expect(result).toEqual({ failures: 1, locked: false });
    });
  });

  // ---------------------------------------------------------------------------
  // Intended caller pattern (integration)
  // ---------------------------------------------------------------------------

  it('mirrors the Cerberus LoginUseCase pattern: isLocked → recordFailure → reset', async () => {
    // Under the limit — not locked yet
    await counter.recordFailure('user1');
    await counter.recordFailure('user1');
    expect(await counter.isLocked('user1')).toBe(false);

    // Third failure hits the threshold — now locked
    const { locked } = await counter.recordFailure('user1');
    expect(locked).toBe(true);
    expect(await counter.isLocked('user1')).toBe(true);

    // Successful login (e.g. support-assisted reset) clears all state
    await counter.reset('user1');
    expect(await counter.isLocked('user1')).toBe(false);

    // Next failure starts a fresh window
    const fresh = await counter.recordFailure('user1');
    expect(fresh).toEqual({ locked: false, failures: 1 });
  });
});

// ---------------------------------------------------------------------------
// M-7: reset() uses sequential deletes — safe on Redis Cluster regardless of hash tags
describe('FailureCounter: reset() uses sequential deletes (M-7)', () => {
  it('calls store.del once per key, not once with both keys', async () => {
    const store = new InMemoryStore();
    const counter = new FailureCounter(store, {
      maxFailures: 3,
      windowSeconds: 600,
      keyPrefix: 'fail:login',
      lockKeyPrefix: 'lock:login',
    });
    const delSpy = jest.spyOn(store, 'del');

    await counter.reset('alice');

    expect(delSpy).toHaveBeenCalledTimes(2);
    expect(delSpy).toHaveBeenNthCalledWith(1, 'fail:login:alice');
    expect(delSpy).toHaveBeenNthCalledWith(2, 'lock:login:alice');
    delSpy.mockRestore();
  });

  it('reset() works when keyPrefix and lockKeyPrefix have different hash tags', async () => {
    const store = new InMemoryStore();
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const counter = new FailureCounter(store, {
      maxFailures: 3,
      windowSeconds: 600,
      keyPrefix: '{login}:fail',
      lockKeyPrefix: '{otp}:lock', // intentional mismatch — real cluster would CROSSSLOT on multi-key DEL
    });
    warnSpy.mockRestore();

    // Pre-populate both keys
    await store.set('{login}:fail:bob', '3', 600);
    await store.set('{otp}:lock:bob', '1', 30);

    // reset() must complete without error even though keys have different tags
    await expect(counter.reset('bob')).resolves.toBeUndefined();
    expect(await store.get('{login}:fail:bob')).toBeNull();
    expect(await store.get('{otp}:lock:bob')).toBeNull();
  });
});

// M-7: constructor warns on Redis Cluster hash-tag mismatches
// ---------------------------------------------------------------------------

describe('FailureCounter: hash-tag mismatch warning (M-7)', () => {
  let store: InMemoryStore;
  let warnSpy: jest.SpyInstance;

  const base = { maxFailures: 5, windowSeconds: 600, backoff: () => 30 };

  beforeEach(() => {
    store = new InMemoryStore();
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => warnSpy.mockRestore());

  it('does not warn when neither prefix has a hash tag', () => {
    new FailureCounter(store, { ...base, keyPrefix: 'fail:login', lockKeyPrefix: 'lock:login' });
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('does not warn when both prefixes share the same hash tag', () => {
    new FailureCounter(store, { ...base, keyPrefix: '{login}:fail', lockKeyPrefix: '{login}:lock' });
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('warns when keyPrefix has a hash tag but lockKeyPrefix does not', () => {
    new FailureCounter(store, { ...base, keyPrefix: '{login}:fail', lockKeyPrefix: 'lock:login' });
    expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/hash tag mismatch/i));
  });

  it('warns when lockKeyPrefix has a hash tag but keyPrefix does not', () => {
    new FailureCounter(store, { ...base, keyPrefix: 'fail:login', lockKeyPrefix: '{login}:lock' });
    expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/hash tag mismatch/i));
  });

  it('warns when keyPrefix and lockKeyPrefix have different hash tags', () => {
    new FailureCounter(store, { ...base, keyPrefix: '{login}:fail', lockKeyPrefix: '{otp}:lock' });
    expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/hash tag mismatch/i));
  });

  it('warning message names both prefixes and mentions CROSSSLOT', () => {
    new FailureCounter(store, { ...base, keyPrefix: '{login}:fail', lockKeyPrefix: '{otp}:lock' });
    const msg: string = warnSpy.mock.calls[0][0];
    expect(msg).toMatch(/\{login\}/);
    expect(msg).toMatch(/\{otp\}/);
    expect(msg).toMatch(/CROSSSLOT/i);
  });
});

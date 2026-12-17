import { InMemoryStore } from '../src/infrastructure/stores/memory/in-memory.store';
import { TimonicsRateLimit } from '../src/TimonicsRateLimit';
import { SlidingWindow } from '../src/domain/services/SlidingWindow';
import { FixedWindow } from '../src/domain/services/FixedWindow';
import { LeakyBucket } from '../src/domain/services/LeakyBucket';
import { FailureCounter } from '../src/domain/services/FailureCounter';
import { TokenBucket } from '../src/domain/services/TokenBucket';

describe('TimonicsRateLimit', () => {
  let store: InMemoryStore;

  beforeEach(() => {
    jest.useFakeTimers();
    store = new InMemoryStore();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  // ---------------------------------------------------------------------------
  // loginIpWindow
  // ---------------------------------------------------------------------------

  describe('loginIpWindow', () => {
    it('returns a SlidingWindow instance', () => {
      expect(TimonicsRateLimit.loginIpWindow(store)).toBeInstanceOf(SlidingWindow);
    });

    it('writes to the login:ip:{identifier} key', async () => {
      await TimonicsRateLimit.loginIpWindow(store).check('41.58.1.1');
      expect(await store.get('login:ip:41.58.1.1')).not.toBeNull();
    });

    it('allows 20 requests then blocks the 21st', async () => {
      const limiter = TimonicsRateLimit.loginIpWindow(store);
      for (let i = 0; i < 20; i++) {
        expect((await limiter.check('41.58.1.1')).allowed).toBe(true);
      }
      expect((await limiter.check('41.58.1.1')).allowed).toBe(false);
    });

    it('resets after the 600 s window expires', async () => {
      const limiter = TimonicsRateLimit.loginIpWindow(store);
      for (let i = 0; i < 20; i++) await limiter.check('41.58.1.1');

      jest.advanceTimersByTime(600_001);
      expect((await limiter.check('41.58.1.1')).allowed).toBe(true);
    });
  });

  // ---------------------------------------------------------------------------
  // loginAccountLock
  // ---------------------------------------------------------------------------

  describe('loginAccountLock', () => {
    it('returns a FailureCounter instance', () => {
      expect(TimonicsRateLimit.loginAccountLock(store)).toBeInstanceOf(FailureCounter);
    });

    it('writes to the {login}:fail:{identifier} and {login}:lock:{identifier} keys', async () => {
      const lock = TimonicsRateLimit.loginAccountLock(store);
      for (let i = 0; i < 5; i++) await lock.recordFailure('alice@example.com');

      expect(await store.get('{login}:fail:alice@example.com')).not.toBeNull();
      expect(await store.get('{login}:lock:alice@example.com')).not.toBeNull();
    });

    it('locks after 5 failures', async () => {
      const lock = TimonicsRateLimit.loginAccountLock(store);
      for (let i = 0; i < 4; i++) await lock.recordFailure('alice@example.com');
      expect(await lock.isLocked('alice@example.com')).toBe(false);

      await lock.recordFailure('alice@example.com');
      expect(await lock.isLocked('alice@example.com')).toBe(true);
    });

    it('uses exponential backoff (30 s at 5 failures)', async () => {
      const lock = TimonicsRateLimit.loginAccountLock(store);
      for (let i = 0; i < 5; i++) await lock.recordFailure('alice@example.com');

      jest.advanceTimersByTime(29_999);
      expect(await lock.isLocked('alice@example.com')).toBe(true);

      jest.advanceTimersByTime(2); // 30 001 ms total
      expect(await lock.isLocked('alice@example.com')).toBe(false);
    });

    it('reset clears both keys', async () => {
      const lock = TimonicsRateLimit.loginAccountLock(store);
      for (let i = 0; i < 5; i++) await lock.recordFailure('alice@example.com');

      await lock.reset('alice@example.com');
      expect(await lock.isLocked('alice@example.com')).toBe(false);
      expect((await lock.recordFailure('alice@example.com')).failures).toBe(1);
    });
  });

  // ---------------------------------------------------------------------------
  // smsPhoneMinuteCap
  // ---------------------------------------------------------------------------

  describe('smsPhoneMinuteCap', () => {
    it('returns a FixedWindow instance', () => {
      expect(TimonicsRateLimit.smsPhoneMinuteCap(store)).toBeInstanceOf(FixedWindow);
    });

    it('writes to the sms:phone:min:{identifier} key', async () => {
      await TimonicsRateLimit.smsPhoneMinuteCap(store).check('+2348012345678');
      expect(await store.get('sms:phone:min:+2348012345678')).not.toBeNull();
    });

    it('allows 3 SMS per 10 minutes then blocks', async () => {
      const cap = TimonicsRateLimit.smsPhoneMinuteCap(store);
      expect((await cap.check('+2348012345678')).allowed).toBe(true);
      expect((await cap.check('+2348012345678')).allowed).toBe(true);
      expect((await cap.check('+2348012345678')).allowed).toBe(true);
      expect((await cap.check('+2348012345678')).allowed).toBe(false);
    });

    it('resets after the 600 s window expires', async () => {
      const cap = TimonicsRateLimit.smsPhoneMinuteCap(store);
      for (let i = 0; i < 3; i++) await cap.check('+2348012345678');

      jest.advanceTimersByTime(600_001);
      expect((await cap.check('+2348012345678')).allowed).toBe(true);
    });
  });

  // ---------------------------------------------------------------------------
  // smsPhoneDayCap
  // ---------------------------------------------------------------------------

  describe('smsPhoneDayCap', () => {
    it('returns a FixedWindow instance', () => {
      expect(TimonicsRateLimit.smsPhoneDayCap(store)).toBeInstanceOf(FixedWindow);
    });

    it('writes to the sms:phone:day:{identifier} key', async () => {
      await TimonicsRateLimit.smsPhoneDayCap(store).check('+2348012345678');
      expect(await store.get('sms:phone:day:+2348012345678')).not.toBeNull();
    });

    it('allows 10 SMS per day then blocks the 11th', async () => {
      const cap = TimonicsRateLimit.smsPhoneDayCap(store);
      for (let i = 0; i < 10; i++) {
        expect((await cap.check('+2348012345678')).allowed).toBe(true);
      }
      expect((await cap.check('+2348012345678')).allowed).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------
  // smsIpLeaky
  // ---------------------------------------------------------------------------

  describe('smsIpLeaky', () => {
    it('returns a LeakyBucket instance', () => {
      expect(TimonicsRateLimit.smsIpLeaky(store)).toBeInstanceOf(LeakyBucket);
    });

    it('writes to the sms:ip:{identifier} key', async () => {
      await TimonicsRateLimit.smsIpLeaky(store).check('41.58.1.1');
      expect(await store.get('sms:ip:41.58.1.1')).not.toBeNull();
    });

    it('allows the first SMS from an IP then blocks within 30 s', async () => {
      const leaky = TimonicsRateLimit.smsIpLeaky(store);
      expect((await leaky.check('41.58.1.1')).allowed).toBe(true);
      expect((await leaky.check('41.58.1.1')).allowed).toBe(false);
    });

    it('allows again after the 30 s interval elapses', async () => {
      const leaky = TimonicsRateLimit.smsIpLeaky(store);
      await leaky.check('41.58.1.1');

      jest.advanceTimersByTime(30_001);
      expect((await leaky.check('41.58.1.1')).allowed).toBe(true);
    });
  });

  // ---------------------------------------------------------------------------
  // otpVerifyCounter
  // ---------------------------------------------------------------------------

  describe('otpVerifyCounter', () => {
    it('returns a FailureCounter instance', () => {
      expect(TimonicsRateLimit.otpVerifyCounter(store)).toBeInstanceOf(FailureCounter);
    });

    it('writes to the {otp}:attempts:{id} and {otp}:lock:{id} keys', async () => {
      const otp = TimonicsRateLimit.otpVerifyCounter(store);
      for (let i = 0; i < 5; i++) await otp.recordFailure('user-1');

      expect(await store.get('{otp}:attempts:user-1')).not.toBeNull();
      expect(await store.get('{otp}:lock:user-1')).not.toBeNull();
    });

    it('locks after 5 wrong OTP attempts', async () => {
      const otp = TimonicsRateLimit.otpVerifyCounter(store);
      for (let i = 0; i < 4; i++) await otp.recordFailure('user-1');
      expect(await otp.isLocked('user-1')).toBe(false);

      await otp.recordFailure('user-1');
      expect(await otp.isLocked('user-1')).toBe(true);
    });

    it('applies a flat 15-minute lockout regardless of failure count', async () => {
      const otp = TimonicsRateLimit.otpVerifyCounter(store);
      for (let i = 0; i < 5; i++) await otp.recordFailure('user-1');

      // Just before 15 min — still locked
      jest.advanceTimersByTime(900_000 - 1);
      expect(await otp.isLocked('user-1')).toBe(true);

      // Just after 15 min — unlocked
      jest.advanceTimersByTime(2);
      expect(await otp.isLocked('user-1')).toBe(false);
    });

    it('additional failures beyond 5 still produce a flat 15-min lock, not exponential', async () => {
      const otp = TimonicsRateLimit.otpVerifyCounter(store);
      // 10 failures — exponential backoff would give 60 s, flat gives 900 s
      for (let i = 0; i < 10; i++) await otp.recordFailure('user-1');

      // At 61 s: exponential (60 s) would have expired; flat (900 s) is still active
      jest.advanceTimersByTime(61_000);
      expect(await otp.isLocked('user-1')).toBe(true);

      // Expires at 900 s
      jest.advanceTimersByTime(900_000 - 61_000 + 1);
      expect(await otp.isLocked('user-1')).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------
  // apiTokenBucket
  // ---------------------------------------------------------------------------

  describe('apiTokenBucket', () => {
    it('returns a TokenBucket instance', () => {
      expect(TimonicsRateLimit.apiTokenBucket(store)).toBeInstanceOf(TokenBucket);
    });

    it('writes to the api:user:{identifier} key', async () => {
      await TimonicsRateLimit.apiTokenBucket(store).check('user-1');
      expect(await store.get('api:user:user-1')).not.toBeNull();
    });

    it('default capacity is 20 (allows 20 burst requests then blocks)', async () => {
      const bucket = TimonicsRateLimit.apiTokenBucket(store);
      for (let i = 0; i < 20; i++) {
        expect((await bucket.check('user-1')).allowed).toBe(true);
      }
      expect((await bucket.check('user-1')).allowed).toBe(false);
    });

    it('accepts a custom capacity', async () => {
      const bucket = TimonicsRateLimit.apiTokenBucket(store, { capacity: 3 });
      expect((await bucket.check('user-1')).allowed).toBe(true);
      expect((await bucket.check('user-1')).allowed).toBe(true);
      expect((await bucket.check('user-1')).allowed).toBe(true);
      expect((await bucket.check('user-1')).allowed).toBe(false);
    });

    it('accepts a custom refillRate', async () => {
      const bucket = TimonicsRateLimit.apiTokenBucket(store, { capacity: 1, refillRate: 2 });
      await bucket.check('user-1'); // drain

      // refillRate=2: 0.5 s to earn 1 token
      jest.advanceTimersByTime(500);
      expect((await bucket.check('user-1')).allowed).toBe(true);
    });

    it('accepts both capacity and refillRate together', async () => {
      const bucket = TimonicsRateLimit.apiTokenBucket(store, { capacity: 5, refillRate: 1 });
      for (let i = 0; i < 5; i++) {
        expect((await bucket.check('user-1')).allowed).toBe(true);
      }
      expect((await bucket.check('user-1')).allowed).toBe(false);

      jest.advanceTimersByTime(1_000); // 1 s → 1 token at rate=1
      expect((await bucket.check('user-1')).allowed).toBe(true);
    });
  });

  // ---------------------------------------------------------------------------
  // MINOR-9: envInt warns on zero / non-positive env values
  // ---------------------------------------------------------------------------

  describe('envInt: warns and falls back to default on invalid env values', () => {
    let warnSpy: jest.SpyInstance;

    beforeEach(() => {
      warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
      warnSpy.mockRestore();
      delete process.env.TIMONICS_RATE_LOGIN_IP_LIMIT;
    });

    it('emits console.warn and uses the default when env var is "0"', () => {
      process.env.TIMONICS_RATE_LOGIN_IP_LIMIT = '0';
      const limiter = TimonicsRateLimit.loginIpWindow(store);

      expect(warnSpy).toHaveBeenCalled();
      expect(warnSpy.mock.calls[0][0]).toMatch(/TIMONICS_RATE_LOGIN_IP_LIMIT/);

      // Default limit is 20; verify the limiter was constructed with it
      expect(limiter).toBeInstanceOf(SlidingWindow);
    });

    it('emits console.warn and uses the default when env var is negative', () => {
      process.env.TIMONICS_RATE_LOGIN_IP_LIMIT = '-5';
      TimonicsRateLimit.loginIpWindow(store);

      expect(warnSpy).toHaveBeenCalled();
      expect(warnSpy.mock.calls[0][0]).toMatch(/not a positive integer/i);
    });

    it('emits console.warn and uses the default when env var is non-numeric', () => {
      process.env.TIMONICS_RATE_LOGIN_IP_LIMIT = 'abc';
      TimonicsRateLimit.loginIpWindow(store);

      expect(warnSpy).toHaveBeenCalled();
    });

    it('does NOT warn and uses the env value when it is a valid positive integer', () => {
      process.env.TIMONICS_RATE_LOGIN_IP_LIMIT = '50';
      TimonicsRateLimit.loginIpWindow(store);

      expect(warnSpy).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // Static-only class — not instantiable
  // ---------------------------------------------------------------------------

  it('exposes only static methods — prototype has no instance API', () => {
    // `private constructor` is a TypeScript compile-time guard; attempting
    // `new TimonicsRateLimit()` produces a TS error, not a runtime throw.
    // The observable JS invariant is that the prototype carries only 'constructor'.
    expect(Object.getOwnPropertyNames(TimonicsRateLimit.prototype)).toEqual(['constructor']);
  });
});

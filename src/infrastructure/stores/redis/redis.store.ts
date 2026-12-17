import type { Redis } from 'ioredis';
import type { IRateLimitStore } from '../../../domain/contracts/rate-limit-store.interface';

/**
 * Lua script for atomic INCR + conditional EXPIRE.
 *
 * Eliminates the race window between INCR and EXPIRE that could leave a key
 * with no TTL if the process crashes between the two commands. The script
 * sets the TTL only on the first increment (count == 1), preserving the
 * window-anchoring semantics of SlidingWindow and FixedWindow.
 *
 * KEYS[1] = rate limit key
 * ARGV[1] = TTL in seconds
 * Returns: new integer count
 */
const INCR_AND_EXPIRE_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return count
`;

/**
 * Lua script for atomic token-bucket check-and-update.
 *
 * Replaces the non-atomic GET → compute → SET sequence with a single
 * Redis command, preventing the double-allow race at the capacity boundary
 * when concurrent requests arrive with exactly 1 token remaining.
 *
 * KEYS[1]  = rate limit key
 * ARGV[1]  = capacity (integer)
 * ARGV[2]  = refill rate (tokens/second, may be fractional)
 * ARGV[3]  = current timestamp in milliseconds
 * ARGV[4]  = TTL in seconds
 *
 * Returns: {allowed (0|1), tokens_before (integer), tokens_after (integer)}
 */
const TOKEN_BUCKET_SCRIPT = `
local key        = KEYS[1]
local capacity   = tonumber(ARGV[1])
local refill     = tonumber(ARGV[2])
local now        = tonumber(ARGV[3])
local ttl        = tonumber(ARGV[4])

local raw = redis.call('GET', key)
local tokens, last_refill

if not raw then
  tokens      = capacity
  last_refill = now
else
  local ok, state = pcall(cjson.decode, raw)
  if not ok
    or type(state) ~= 'table'
    or type(state['tokens']) ~= 'number'
    or type(state['lastRefill']) ~= 'number'
  then
    -- Corrupted or unexpected state: reset to full capacity.
    tokens      = capacity
    last_refill = now
  else
    local elapsed = (now - state['lastRefill']) / 1000
    tokens      = math.min(capacity, state['tokens'] + elapsed * refill)
    last_refill = now
  end
end

local allowed    = (tokens >= 1) and 1 or 0
local new_tokens = (allowed == 1) and (tokens - 1) or tokens

-- Only write state when the request is allowed. Blocked requests must not
-- reset the TTL: the key should expire naturally so near-idle buckets evict.
if allowed == 1 then
  redis.call('SET', key,
    cjson.encode({tokens=new_tokens, lastRefill=last_refill}),
    'EX', ttl)
end

return {allowed, math.floor(tokens), math.floor(new_tokens)}
`;

/**
 * Lua script for atomic failure-counter increment + conditional lock write.
 *
 * Eliminates the race window between `INCR counterKey` and `SET lockKey` in
 * `FailureCounter.recordFailure`. Without this, a process crash between the
 * two commands leaves the account unlocked despite reaching the threshold.
 *
 * KEYS[1] = failure counter key (e.g. {login}:fail:alice@example.com)
 * KEYS[2] = lock flag key       (e.g. {login}:lock:alice@example.com)
 * ARGV[1] = counter TTL (windowSeconds)
 * ARGV[2] = maxFailures (lock threshold)
 * ARGV[3] = lockTtl (seconds, pre-computed by the caller as backoff(maxFailures))
 *
 * Returns: {failures (integer), locked (0|1)}
 *
 * Redis Cluster: KEYS[1] and KEYS[2] MUST share the same hash tag so both
 * keys land on the same slot (e.g. {login}:fail:id vs {login}:lock:id).
 */
const RECORD_FAILURE_SCRIPT = `
local failures = redis.call('INCR', KEYS[1])
if failures == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
local locked = 0
if failures >= tonumber(ARGV[2]) then
  redis.call('SET', KEYS[2], '1', 'EX', ARGV[3])
  locked = 1
end
return {failures, locked}
`;

export class RedisStore implements IRateLimitStore {
  constructor(private readonly redis: Redis) {}

  async increment(key: string, ttlSeconds: number): Promise<number> {
    // Atomic: single Lua script eliminates the INCR/EXPIRE race window.
    const result = await this.redis.eval(
      INCR_AND_EXPIRE_SCRIPT,
      1,
      key,
      String(ttlSeconds),
    );
    return result as number;
  }

  async get(key: string): Promise<string | null> {
    return this.redis.get(key);
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    await this.redis.set(key, value, 'EX', ttlSeconds);
  }

  async del(...keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    await this.redis.del(...(keys as [string, ...string[]]));
  }

  async setNX(key: string, value: string, ttlSeconds: number): Promise<boolean> {
    // SET … NX EX is a single atomic command — no race between existence
    // check and TTL assignment, unlike a SETNX + EXPIRE pair.
    const result = await this.redis.set(key, value, 'EX', ttlSeconds, 'NX');
    return result === 'OK';
  }

  /**
   * Returns the remaining TTL of `key` in milliseconds via Redis PTTL.
   *
   * - Key exists with TTL: remaining ms (>= 0).
   * - Key exists but has no TTL: -1.
   * - Key does not exist: -2.
   *
   * Fulfils the optional `IRateLimitStore.getRemainingTtl` contract used by
   * SlidingWindow, FixedWindow, and LeakyBucket for accurate `retryAfter`.
   */
  async getRemainingTtl(key: string): Promise<number> {
    return this.redis.pttl(key);
  }

  /**
   * Atomically increments the failure counter and conditionally writes the
   * lock key, all within a single Lua transaction.
   *
   * Fulfils the optional `IRateLimitStore.atomicIncrementAndLock` contract.
   * Eliminates the INCR → SET race in `FailureCounter.recordFailure`.
   *
   * Note: `counterKey` and `lockKey` must share a Redis hash tag when using
   * Redis Cluster (e.g. `{login}:fail:id` and `{login}:lock:id`).
   */
  async atomicIncrementAndLock(
    counterKey: string,
    lockKey: string,
    counterTtl: number,
    maxFailures: number,
    lockTtl: number,
  ): Promise<{ failures: number; locked: boolean }> {
    const raw = await this.redis.eval(
      RECORD_FAILURE_SCRIPT,
      2,
      counterKey,
      lockKey,
      String(counterTtl),
      String(maxFailures),
      String(lockTtl),
    );

    if (
      !Array.isArray(raw) ||
      raw.length < 2 ||
      typeof raw[0] !== 'number' ||
      typeof raw[1] !== 'number'
    ) {
      throw new Error(
        `[RedisStore] atomicIncrementAndLock: unexpected Lua response: ${JSON.stringify(raw)}`,
      );
    }

    return {
      failures: raw[0],
      locked: raw[1] === 1,
    };
  }

  /**
   * Atomically checks and updates a token bucket state via Lua.
   *
   * Fulfils the optional `IRateLimitStore.atomicTokenBucketCheck` contract.
   * Prevents the GET → compute → SET double-allow race by executing the
   * entire operation as a single Redis command.
   */
  async atomicTokenBucketCheck(
    key: string,
    capacity: number,
    refillRate: number,
    nowMs: number,
    ttlSeconds: number,
  ): Promise<{ allowed: boolean; tokens: number; remaining: number }> {
    const raw = await this.redis.eval(
      TOKEN_BUCKET_SCRIPT,
      1,
      key,
      String(capacity),
      String(refillRate),
      String(nowMs),
      String(ttlSeconds),
    );

    if (
      !Array.isArray(raw) ||
      raw.length < 3 ||
      typeof raw[0] !== 'number' ||
      typeof raw[1] !== 'number' ||
      typeof raw[2] !== 'number'
    ) {
      throw new Error(
        `[RedisStore] atomicTokenBucketCheck: unexpected Lua response: ${JSON.stringify(raw)}`,
      );
    }

    return {
      allowed: raw[0] === 1,
      tokens: raw[1],
      remaining: raw[2],
    };
  }
}

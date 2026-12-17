# @timonics/rate-limit — Architecture & Deep Analysis

> **Purpose of this document:** A thorough walkthrough of every design decision, implementation detail, known limitation, and suggested improvement in the package. Written so that you can read the source code with full context and make decisive changes confidently.

---

## Table of Contents

1. [Package Purpose and Scope](#1-package-purpose-and-scope)
2. [Architectural Layering](#2-architectural-layering)
3. [The Store Interface (IRateLimitStore)](#3-the-store-interface-iratelimitstore)
4. [InMemoryStore](#4-inmemorystore)
5. [RedisStore](#5-redisstore)
6. [Algorithm: SlidingWindow](#6-algorithm-slidingwindow)
7. [Algorithm: FixedWindow](#7-algorithm-fixedwindow)
8. [Algorithm: LeakyBucket](#8-algorithm-leakybucket)
9. [Algorithm: FailureCounter](#9-algorithm-failurecounter)
10. [Algorithm: TokenBucket](#10-algorithm-tokenbucket)
11. [HTTP Utilities: extractIdentifiers and buildKey](#11-http-utilities-extractidentifiers-and-buildkey)
12. [Express Middleware: rateLimitMiddleware](#12-express-middleware-ratelimitmiddleware)
13. [NestJS Integration: Guard, Module, Decorator](#13-nestjs-integration-guard-module-decorator)
14. [TimonicsRateLimit Facade](#14-timonicsratelimit-facade)
15. [Test Suite — Proof of Correctness](#15-test-suite--proof-of-correctness)
16. [Known Issues and Limitations](#16-known-issues-and-limitations)
17. [Suggestions for Improvement](#17-suggestions-for-improvement)
18. [Algorithm Selection Reference](#18-algorithm-selection-reference)

---

## 1. Package Purpose and Scope

The package solves two related problems:

**Problem 1 — Framework-agnostic rate limiting primitives.**
Rate limiting logic is inherently stateful (counters, locks, TTLs) and needs to be testable without Redis or HTTP. The algorithms are pure classes that depend only on `IRateLimitStore` — a five-method interface that has two implementations: `InMemoryStore` (tests and single-process) and `RedisStore` (production). Any HTTP framework or no framework at all.

**Problem 2 — NestJS and Express integration without boilerplate.**
Wiring up a rate limiter to a route typically requires: extracting identifiers from the request, building a namespaced key, calling the algorithm, and translating the result into HTTP headers and status codes. The guard, middleware, and decorator handle all of that so route handlers stay clean.

**What is NOT in scope:**
- Distributed token synchronisation (no CRDT, no pub-sub)
- IP geolocation or ASN-level blocks
- Dynamic limit adjustment at runtime
- A management UI or metrics export

---

## 2. Architectural Layering

```
┌─────────────────────────────────────────────────────────────┐
│  src/domain/contracts/                                       │
│  IRateLimitStore interface                                   │
│  ← zero dependencies, pure TypeScript                       │
└──────────────────────────┬──────────────────────────────────┘
                           │ depends on
┌──────────────────────────▼──────────────────────────────────┐
│  src/domain/services/                                        │
│  SlidingWindow, FixedWindow, LeakyBucket,                   │
│  FailureCounter, TokenBucket                                 │
│  ← depend only on IRateLimitStore                           │
└────────────┬─────────────────────┬──────────────────────────┘
             │ implements           │ used by
┌────────────▼──────────┐  ┌───────▼───────────────────────── ┐
│  infrastructure/stores │  │  infrastructure/http/            │
│  InMemoryStore         │  │  identifiers.ts (extractors)     │
│  RedisStore            │  │  middleware.ts  (factory)        │
│  ← depend on interface │  │  ← no algorithm import; only    │
│    and ioredis (Redis) │  │    IRateLimitStore + algorithms  │
└────────────────────────┘  └──────────────────────────────────┘
             │                        │
             └──────────┬─────────────┘
                        │ used by
┌───────────────────────▼──────────────────────────────────────┐
│  src/nestjs/                                                  │
│  RateLimitGuard, RateLimitModule, @RateLimit() decorator     │
│  ← depends on @nestjs/common; optional @nestjs/graphql       │
└───────────────────────┬──────────────────────────────────────┘
                        │ preset wrapper
┌───────────────────────▼──────────────────────────────────────┐
│  src/TimonicsRateLimit.ts                                      │
│  Static facade — named factory methods per product use-case  │
│  ← depends only on domain services (no framework)            │
└──────────────────────────────────────────────────────────────┘
```

**Why this structure matters:**

- The domain layer (algorithms) can be unit-tested with zero mocking of external systems — just pass `new InMemoryStore()`.
- The infrastructure layer (stores) is swappable: swap `InMemoryStore` for `RedisStore` without touching any algorithm code.
- NestJS is entirely optional. A plain Express service imports `rateLimitMiddleware` and never touches `@nestjs/common`.
- `TimonicsRateLimit` is a thin config layer — it just chooses algorithm + key prefix + numeric limits so service developers don't need to know those details.

The canonical `IRateLimitStore` definition lives at `src/domain/contracts/rate-limit-store.interface.ts`. All source files and test files import from `contracts/` directly.

---

## 3. The Store Interface (IRateLimitStore)

**File:** `src/domain/contracts/rate-limit-store.interface.ts`

```typescript
interface IRateLimitStore {
  increment(key: string, ttlSeconds: number): Promise<number>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  del(...keys: string[]): Promise<void>;
  setNX(key: string, value: string, ttlSeconds: number): Promise<boolean>;
}
```

**Why exactly five methods?**

Each method maps to a distinct store primitive needed by at least one algorithm:

| Method | Used by | Why this signature |
|--------|---------|-------------------|
| `increment` | SlidingWindow, FixedWindow, FailureCounter | TTL on first write only — anchors the window |
| `get` | TokenBucket, FailureCounter (`isLocked`) | Read-only state inspection |
| `set` | TokenBucket (state write), FailureCounter (lock write) | Unconditional write with fresh TTL |
| `del` | FailureCounter (`reset`) | Remove both keys atomically in one call |
| `setNX` | LeakyBucket | Atomic write-if-absent — eliminates race condition |

**The `increment` TTL contract:**
The interface contract is that TTL is set **only on the first increment (count === 1)**. Both implementations honour this. Breaking this contract — for example, resetting the TTL on every increment — would turn a rolling window into a sliding window that never expires, blocking users indefinitely.

**Design consideration:** The interface uses raw strings everywhere (including for numeric counters). This is a Redis-alignment decision — Redis stores all values as strings. The algorithms parse integers explicitly (`parseInt(entry.value, 10)`) rather than using type coercion.

---

## 4. InMemoryStore

**File:** `src/infrastructure/stores/memory/in-memory.store.ts`

### Internal data structure

```typescript
interface StoreEntry { value: string; expiresAt: number; }
private readonly entries = new Map<string, StoreEntry>();
```

`expiresAt` is an absolute Unix timestamp in milliseconds (`Date.now() + ttlSeconds * 1000`). This avoids needing to store a relative remaining TTL and recalculate it — just compare `Date.now()` to `expiresAt` on every read.

### Lazy eviction

Expired entries are not deleted proactively on every operation. Instead, `getLive(key)` checks expiry on access and deletes if expired. This means:
- No background timer or scheduled cleanup needed for correctness
- Stale entries occupy memory until they are accessed or `cleanup()` is called

**Issue:** In long-running services with high key churn (many unique identifiers), entries that are never re-accessed accumulate indefinitely. The `cleanup()` method exists for this reason but must be called manually. There is no automatic interval setup.

**Recommendation:** Services using `InMemoryStore` in production (single-instance only) should call `cleanup()` on a `setInterval`. A 60-second interval is reasonable for most workloads.

### Atomicity claim

The comment says `setNX` is "genuinely atomic" because Node.js is single-threaded. This is correct — no concurrent JavaScript can interleave between the `if (this.getLive(key) !== undefined) return false` and the `this.set(...)`. However, this atomicity is an accident of the runtime model, not a designed guarantee. If the code were ever ported to a multi-threaded runtime (Workers sharing memory), this guarantee would break.

### The `_setWithExpiry` test helper

```typescript
_setWithExpiry(key: string, value: string, expiresAt: number): void
```

This bypasses the normal `set()` path by writing an absolute expiry timestamp directly. Its purpose is test precision: when fake timers are in use, `Date.now()` returns whatever fake time the test has advanced to. Using `_setWithExpiry(key, val, Date.now() + 30_000)` sets an expiry that is exactly 30 seconds from the current fake-timer position, making timing assertions exact rather than dependent on the order of `jest.advanceTimersByTime()` calls.

The `_` prefix signals it is not part of the production `IRateLimitStore` interface. Callers must type it as `InMemoryStore`, not `IRateLimitStore`.

---

## 5. RedisStore

**File:** `src/infrastructure/stores/redis/redis.store.ts`

### The INCR + EXPIRE race

```typescript
async increment(key: string, ttlSeconds: number): Promise<number> {
  const count = await this.redis.incr(key);
  if (count === 1) {
    await this.redis.expire(key, ttlSeconds);
  }
  return count;
}
```

**The race condition:** Between `INCR` and `EXPIRE`, if the Redis process restarts or the key expires (near-impossible if TTL wasn't set yet, but theoretically possible if another client set the key with a very short TTL), the key could remain without a TTL. This has been documented in the code.

**The correct fix** is a Lua script or the `SET key value EX ttl` atomic command. However, `SET` overwrites the value, not increments it — so you would need:

```lua
-- Lua script (atomic)
local count = redis.call('INCR', KEYS[1])
if count == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return count
```

This eliminates the gap between INCR and EXPIRE. The trade-off is complexity: Lua scripts require all keys to be on the same Redis slot (relevant for Redis Cluster). For a single-instance Redis deployment the INCR + EXPIRE approach is fine in practice.

### The `setNX` implementation

```typescript
async setNX(key: string, value: string, ttlSeconds: number): Promise<boolean> {
  const result = await this.redis.set(key, value, 'EX', ttlSeconds, 'NX');
  return result === 'OK';
}
```

This is correct and atomic — `SET key value EX seconds NX` is a single Redis command. The NX flag (set only if not exists) and the EX flag (set TTL) are applied atomically. No separate `EXPIRE` call is needed. This is the gold standard for distributed mutual exclusion patterns.

### Missing: connection error handling

`RedisStore` does not catch or wrap ioredis errors. If Redis is down, the `await this.redis.incr(key)` call throws, which propagates through the algorithm and eventually reaches the guard or middleware. The middleware handles this via its `onError` option; the guard does not — it will throw an unhandled server error. See Section 16 for this issue.

---

## 6. Algorithm: SlidingWindow

**File:** `src/domain/services/SlidingWindow.ts`

### What it actually does (naming issue)

Despite being called `SlidingWindow`, this is actually a **fixed-window counter**. The window is anchored to the **first request** and does not slide. Here is the distinction:

**True sliding window:** At any moment in time, look back exactly `windowSeconds` and count the requests in that period. Requires storing individual timestamps.

**What this implementation does:** On the first request, create a counter with TTL = `windowSeconds`. Count every request within that TTL period. When the TTL expires, reset. The "window" does not move — it started at the time of the first request.

**Consequence:** An adversary who knows your window boundaries can make `limit` requests just before the window expires, then `limit` more requests just after it resets, effectively making `2 × limit` requests in a short span. For login throttling (the primary use case here) with a 600-second window and limit of 20, this means 40 requests in the worst case — still a useful rate limiter, just not a true sliding window.

**Why it's acceptable here:** For the login IP throttling use case, the goal is to slow down automated attacks, not prevent every single attempt. 40 attempts in 600 seconds is still a significant barrier, and the implementation is O(1) memory per identifier (one key, one counter).

**The correct true sliding window** would use a Redis sorted set:

```typescript
// True sliding window (pseudocode)
const now = Date.now();
const windowStart = now - windowSeconds * 1000;
await redis.zremrangebyscore(key, '-inf', windowStart);  // evict old entries
const count = await redis.zadd(key, now, `${now}-${uuid()}`); // add current
await redis.expire(key, windowSeconds);
const total = await redis.zcard(key);
```

This is memory-proportional to request volume, not O(1), but gives exact counts.

### The `retryAfter` approximation

When a request is blocked, `retryAfter = windowSeconds`. This is the maximum possible wait time (the window just started). The actual wait could be much shorter. For example, if the window started 550 seconds ago, the actual wait is 50 seconds but `retryAfter` says 600.

This causes clients to back off for much longer than necessary. For a system where clients respect `Retry-After`, this is a significant UX issue on rate-limited endpoints.

**Fix:** Store the window start time alongside the counter, or use `EXPIRETIME` in Redis to get the exact remaining TTL.

### Options and result shapes

```typescript
// Input
{ limit: number, windowSeconds: number, keyPrefix: string }

// Output  
{ allowed: boolean, count: number, remaining: number, retryAfter?: number }
```

`remaining` correctly floors at 0 (never negative), and `retryAfter` is only set when blocked.

---

## 7. Algorithm: FixedWindow

**File:** `src/domain/services/FixedWindow.ts`

### How it differs from SlidingWindow

Both use the same underlying store operation (`increment` with TTL-on-first-write). The difference is:

1. `FixedWindow` does **not** expose `retryAfter` — it's omitted from `FixedWindowResult`. This is intentional: SMS quota use cases don't need to tell the client exactly when to retry.
2. `FixedWindow` documents the **increment-on-block** behaviour explicitly: blocked requests still increment the counter. This is a specific, intentional security property for toll-fraud prevention.

### Increment-on-block: the logic

If someone is hammering your SMS endpoint to cause toll fraud, they cycle through many phone numbers. If each phone number gets 10 SMS per day, the attacker needs to use 10× more phone numbers to sustain the attack. But with increment-on-block, hitting a blocked phone number still counts against that number's quota — the attacker's automated requests effectively burn through their own "fake" quotas faster.

Without increment-on-block (if you only incremented on allowed requests), a blocked request would be "free" — the attacker could keep sending to the same number without consequence.

### Missing retryAfter

The FixedWindow result has no `retryAfter`. When the guard or middleware needs to return a `Retry-After` HTTP header for a blocked fixed-window request, `getDefaultRetryAfter()` falls back to `windowSeconds`. This has the same conservatism problem as SlidingWindow — the client might wait the full window even if it's about to expire.

---

## 8. Algorithm: LeakyBucket

**File:** `src/domain/services/LeakyBucket.ts`

### Implementation (three lines of logic)

```typescript
async checkKey(key: string): Promise<LeakyBucketResult> {
  const set = await this.store.setNX(key, '1', this.opts.intervalSeconds);
  return {
    allowed: set,
    retryAfter: set ? undefined : this.opts.intervalSeconds,
  };
}
```

This is the simplest algorithm in the package and one of the most correct. The entire rate limiting decision is a single atomic store operation.

**How it works:**
- First request: key does not exist → `setNX` writes it with TTL = intervalSeconds → returns `true` → allowed
- Second request (within interval): key exists → `setNX` returns `false` → blocked
- After interval: TTL expires, key is gone → next `setNX` writes again → allowed

### Why this is the most secure algorithm for SMS/OTP

The key insight is that `setNX` is a single atomic operation in both InMemoryStore and Redis. There is no window between "check if key exists" and "set the key" — they happen together. This eliminates the TOCTOU (Time of Check to Time of Use) race that exists in naive "check then set" implementations.

### The naming

"Leaky bucket" classically describes a queue that drains at a fixed rate — requests enter the bucket, and if the bucket overflows, they are dropped. This implementation is actually closer to a **fixed-interval gate**: it enforces exactly one allowed request per interval, with no accumulation between intervals.

The difference from a true leaky bucket:
- True leaky bucket: allows burst accumulation up to bucket capacity, then smooths output
- This implementation: allows exactly one per interval, zero burst accumulation

The `LeakyBucket` name is a convention in rate limiting literature for "strict interval enforcement." The implementation is correct for the intended use case.

### retryAfter accuracy

Unlike SlidingWindow and FixedWindow, `retryAfter` in LeakyBucket is **accurate**: it returns `intervalSeconds`, which is exactly how long the key will live (it was just set, so there's no elapsed time to account for). The client receives the correct wait time.

---

## 9. Algorithm: FailureCounter

**File:** `src/domain/services/FailureCounter.ts`

### The two-key pattern

```
fail:login:alice@example.com  → counter (TTL = windowSeconds from first failure)
lock:login:alice@example.com  → lock flag (TTL = backoff(failures))
```

These are independent keys with independent TTLs. This design enables a property that would be impossible with a single key: **the lock can expire before the counter expires**. This enables exponential backoff within a single window.

Example timeline with `maxFailures = 3`, `windowSeconds = 600`:
- t=0: 1st failure → counter=1 (expires t=600), no lock
- t=5: 2nd failure → counter=2, no lock
- t=10: 3rd failure → counter=3 → lock written with TTL=backoff(3)=15s (expires t=25)
- t=25: lock expired → user can try again, counter still at 3 (until t=600)
- t=26: 4th failure → counter=4 → lock written with TTL=backoff(4)=... and so on

If both were one key, you couldn't have a short lock TTL and a long counter TTL simultaneously.

### Default backoff formula

```typescript
const DEFAULT_BACKOFF = (failures: number): number =>
  Math.min(30 * 2 ** (Math.floor(failures / 5) - 1), 3600);
```

Breaking this down:
- `Math.floor(failures / 5)`: groups failures into bands of 5 (0, 1, 2, 3, ...)
- `- 1`: makes the first band (failures 1-4) have exponent -1, giving `30 * 0.5 = 15s`
- `2 ** exponent`: doubles the base with each band
- `Math.min(..., 3600)`: caps at 1 hour

| failures | floor(n/5) | exponent | lockTtl |
|----------|-----------|----------|---------|
| 1–4      | 0         | -1       | 15 s    |
| 5–9      | 1         | 0        | 30 s    |
| 10–14    | 2         | 1        | 60 s    |
| 15–19    | 3         | 2        | 120 s   |
| 20–24    | 4         | 3        | 240 s   |
| 25–29    | 5         | 4        | 480 s   |
| 30–34    | 6         | 5        | 960 s   |
| 35–39    | 7         | 6        | 1920 s  |
| 40+      | 8+        | 7+       | 3600 s  |

The 15s for failures 1-4 is a theoretical floor that should never be hit if `maxFailures = 5` (the lock is first written at failure 5, which gives 30s). The 15s case only matters if someone configures `maxFailures < 5`, which is an unusual configuration.

### Guard vs. auth service responsibility split

This is the most important design decision in the package and the one most likely to be misused.

**Why the guard only calls `isLocked` (or `checkKey`):**

At guard time, the request has not been processed yet. The guard doesn't know if the credential in the request is correct or incorrect. If the guard called `recordFailure`, it would increment the counter on every request — even valid ones — locking out legitimate users immediately.

The correct pattern:

```typescript
// Guard (runs first — rejects locked accounts before credential check)
if (await failureCounter.isLocked(email)) {
  throw new TooManyRequestsException();
}

// Auth service (runs after guard — has credential verification result)
const valid = await checkCredential(email, password);
if (!valid) {
  await failureCounter.recordFailure(email);  // only on confirmed failure
  throw new UnauthorizedException();
}
await failureCounter.reset(email);            // only on confirmed success
```

**The `keyPrefix` naming confusion:**

When configuring `@RateLimit({ algorithm: 'failure-counter', keyPrefix: '...', ... })`, `keyPrefix` refers to the **lock key prefix**, not the counter key prefix. The guard calls `buildKey(config.keyPrefix, config.identifierCombo, ids)` to construct the key, then passes that key to `checkKey()`. The counter key prefix is irrelevant to the guard because the guard never touches the counter.

This is confusing and is the main footgun of the API. If you accidentally set `keyPrefix: 'fail:login'` (the counter prefix), the guard checks the counter key for the presence of a lock — which will never be there — and always allows through. The correct value is `keyPrefix: 'lock:login'`.

### `check()` vs `checkKey()` vs `isLocked()`

Three ways to check if locked:

| Method | Input | Key construction |
|--------|-------|-----------------|
| `isLocked(identifier)` | bare identifier (email) | builds `lockKeyPrefix:identifier` internally |
| `check(identifier)` | bare identifier | builds `lockKeyPrefix:identifier` internally |
| `checkKey(lockKey)` | fully-qualified lock key | uses key as-is |

`isLocked` and `check` are identical in behaviour — `check` returns `{ allowed: boolean }` while `isLocked` returns a `boolean`. The guard uses `checkKey()` because the key is already built by `buildKey()`. Direct callers should use `isLocked()` for simplicity.

---

## 10. Algorithm: TokenBucket

**File:** `src/domain/services/TokenBucket.ts`

### State representation

```typescript
interface BucketState { tokens: number; lastRefill: number; }
```

Stored as a single JSON string: `'{"tokens":17.3,"lastRefill":1717000000000}'`. On every request:

1. Read state (or initialise to capacity if key doesn't exist)
2. Compute elapsed time since `lastRefill`
3. Add `elapsed × refillRate` tokens, cap at `capacity`
4. If tokens ≥ 1: deduct 1, allow; else: block
5. Write new state with TTL = `Math.ceil(capacity / refillRate)`

### Fractional tokens: why they matter

If `refillRate = 2` (2 tokens/second) and only 300ms has elapsed, the refill is `0.3 × 2 = 0.6` tokens. Storing this as an integer (0 or 1) would create drift over time. If you always floor to 0, you'd never refill at sub-second intervals. If you always round to 1, you'd over-refill.

Storing as a float: at 300ms, tokens += 0.6 (stored as 0.6); at 600ms, tokens += 0.6 again (total 1.2); at 800ms, tokens += 0.4 (total 1.6) → floor to 1 for the caller. The accumulation is accurate across multiple sub-second calls.

### The TTL calculation

`TTL = Math.ceil(capacity / refillRate)` is the exact time for an empty bucket to fully refill. After this period of complete inactivity, the bucket would be at capacity regardless of prior state. Expiring the key and letting the next request initialise to full capacity gives the same result as keeping the state, so the TTL is correct.

For capacity=20, refillRate=5: TTL=4 seconds. A user who burns all tokens and waits 4 seconds gets a fresh full bucket.

### The non-atomicity issue

```
read state → compute → write state
```

In Redis, this is three separate operations with no locking. Two concurrent requests can both read `tokens=1`, both subtract 1 (arriving at 0 independently), both write `tokens=0`, and both be allowed. This means up to one extra request per concurrent access can slip through.

**When this matters:** For strict enforcement (authentication tokens, billing operations) this is unacceptable. For API throttling (the stated use case), an occasional extra request from a race condition is harmless.

**Fix options:**
1. Redis Lua script (atomic GET-compute-SET)
2. Redis `WATCH/MULTI/EXEC` (optimistic locking — retries on conflict)
3. Redis single-server with a serialised queue (but this is overkill)

The Lua script is the most practical fix:

```lua
local state = redis.call('GET', KEYS[1])
local capacity = tonumber(ARGV[1])
local refillRate = tonumber(ARGV[2])
local ttl = tonumber(ARGV[3])
local now = tonumber(ARGV[4])
local tokens, lastRefill
if state == false then
  tokens = capacity
  lastRefill = now
else
  local parsed = cjson.decode(state)
  local elapsed = (now - parsed.lastRefill) / 1000
  tokens = math.min(capacity, parsed.tokens + elapsed * refillRate)
  lastRefill = now
end
local allowed = tokens >= 1
if allowed then tokens = tokens - 1 end
redis.call('SET', KEYS[1], cjson.encode({tokens=tokens, lastRefill=now}), 'EX', ttl)
return {allowed and 1 or 0, math.floor(tokens)}
```

---

## 11. HTTP Utilities: extractIdentifiers and buildKey

**File:** `src/infrastructure/http/identifiers.ts`

### IP resolution order

```
x-forwarded-for (leftmost) → x-real-ip → socket.remoteAddress → req.ip
```

The leftmost `x-forwarded-for` is the original client IP when a reverse proxy is correctly configured. However, this header is client-controlled — a client can send any value for `x-forwarded-for`. The protection is only meaningful when `trust proxy` is configured at the Express/NestJS app level, which filters the header through the proxy chain.

**Without `trust proxy`:** A client sends `x-forwarded-for: 1.1.1.1` (a legitimate IP it doesn't own) and bypasses IP-based rate limiting.

This is documented in the code but is worth highlighting as an operational requirement.

### GraphQL variable extraction

```typescript
const variables = req.body?.variables as Record<string, unknown> | undefined;
const email = asString(req.body?.email) ?? asString(variables?.email) ?? asString(req.query?.email);
```

Apollo Server sends mutation inputs inside `req.body.variables`. The extractor checks `req.body.email` first (REST), then `req.body.variables.email` (GraphQL). This means a REST endpoint that puts email in the body and a GraphQL mutation that uses `variables.email` both work without any configuration change.

### buildKey validation

```typescript
for (const [name, value] of parts) {
  if (value === undefined) {
    throw new Error(`buildKey: identifier '${name}' is required for combo '${combo}' but was not extracted`);
  }
}
```

If you configure `identifierCombo: 'ip+user'` but the request has no user (because the auth guard didn't run, or it ran and found no valid token), `buildKey` throws at runtime. This is a hard error, not a soft fallback. The error message is descriptive enough to diagnose the issue.

**This is the correct behaviour** — silently falling back to just IP would change the semantics of the rate limit without warning.

### The `asString` helper

```typescript
function asString(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (Array.isArray(value)) return asString(value[0]);
  return String(value);
}
```

Handles all the edge cases: `null`, empty string, arrays (multi-value headers), and nested arrays (via recursion). The recursion depth is bounded by the header structure (at most 2 levels in practice).

---

## 12. Express Middleware: rateLimitMiddleware

**File:** `src/infrastructure/http/middleware.ts`

### Factory pattern with compile-time validation

```typescript
export function rateLimitMiddleware(
  store: IRateLimitStore,
  config: RateLimitConfig,
  options: MiddlewareOptions = {},
): (req, res, next) => Promise<void> {
  const limiter = createLimiter(store, config);  // throws synchronously if config invalid
  return async (req, res, next) => { ... };
}
```

`createLimiter(store, config)` runs **when the middleware is registered**, not on each request. A misconfigured route (e.g., missing `windowSeconds` for a sliding-window) throws synchronously at startup, failing loudly rather than allowing misconfigured routes to run silently.

This is the correct pattern: Express middleware factories should validate configuration eagerly. If `createLimiter` were called inside the `async` handler, a typo in config would only surface when the first request arrived, potentially after deployment.

### The `onError` option

```typescript
type onError = 'allow' | 'block'
```

This is a deliberate policy decision about the trade-off between availability and security:

- `onError: 'allow'` (default): If Redis is down, requests pass through. Rate limiting is best-effort; a Redis outage does not take down the service. For most APIs this is correct — a temporary rate limiting gap is better than a full outage.
- `onError: 'block'`: If Redis is down, return 429. Use this on security-critical paths where a degraded store is worse than unavailability (e.g., if attackers could deliberately trigger Redis errors to bypass rate limiting).

The `'allow'` path calls `next(err)` which passes the error to Express's error handler (the 4-argument `(err, req, res, next)` handler). This allows the error handler to log the store failure and return 500, without the rate limit middleware consuming the error silently.

### Minimal response interface

```typescript
interface ResponseLike {
  set(name: string, value: string): this;
  status(code: number): this;
  json(body: unknown): this;
}
```

Not importing `express.Response` directly means the middleware works with any response object that has these three methods. Useful for testing (mock responses without supertest) and for Fastify adapters that differ slightly from Express.

---

## 13. NestJS Integration: Guard, Module, Decorator

### @RateLimit() decorator

```typescript
export const RateLimit = (config: RateLimitConfig) =>
  SetMetadata(RATE_LIMIT_METADATA_KEY, config);
```

`SetMetadata` (from `@nestjs/common`) stores the config object on the function/class using `Reflect.defineMetadata`. The key is `'rateLimit'` (defined in `rate-limit.constants.ts`). This metadata is then read by `Reflector.getAllAndOverride` in the guard.

`RATE_LIMIT_METADATA_KEY = 'rateLimit'` is a module-internal constant. If a third party uses the same key, there would be a collision. A more defensive choice would be a Symbol: `const RATE_LIMIT_METADATA_KEY = Symbol('rateLimit')`.

### RateLimitGuard

The guard's flow:

```
canActivate(context)
  ↓
reflector.getAllAndOverride(key, [handler, class])
  ↓ (returns null if no decorator)
if (!config) return true;  ← no-op for undecorated handlers
  ↓
getRequest(context)        ← unwraps HTTP or GraphQL context
  ↓
extractIdentifiers(req)
buildKey(prefix, combo, ids)
  ↓
createLimiter(config)      ← instantiated per-request (not cached!)
  ↓
limiter.checkKey(key)
  ↓
result.allowed?
  true  → set req.rateLimitIds, rateLimitKey, rateLimitResult; return true
  false → throwTooManyRequests(retryAfter, context)
```

**Issue: Per-request algorithm instantiation.** `createLimiter(config)` is called on every request, creating a new algorithm class instance each time. These instances hold no state (the state is in the store), so the instantiation is cheap — just an object allocation and option copy. However, for high-throughput endpoints it adds unnecessary GC pressure.

**Fix:** Cache the limiter on the handler function itself (using a WeakMap keyed on the handler) or per module registration. This is a performance optimisation, not a correctness issue.

### Reflector.getAllAndOverride precedence

```typescript
this.reflector.getAllAndOverride<RateLimitConfig>(
  RATE_LIMIT_METADATA_KEY,
  [context.getHandler(), context.getClass()],
);
```

`getAllAndOverride` returns the first non-null metadata it finds, checking `getHandler()` before `getClass()`. This means:

1. Handler has `@RateLimit()` → use handler's config
2. Handler has no `@RateLimit()` but class has it → use class's config
3. Neither has `@RateLimit()` → returns `undefined` (null) → guard is a no-op

This is the standard NestJS reflector pattern and is tested in the integration spec (`class-level (limit 10) vs method-level override (limit 2)`).

### GraphQL context extraction

```typescript
if (ctxType === 'graphql') {
  const { GqlExecutionContext } = require('@nestjs/graphql');
  return GqlExecutionContext.create(context).getContext<{ req: ... }>().req;
}
```

The dynamic `require()` (not a static import) means `@nestjs/graphql` is only loaded when an actual GraphQL request arrives. Services that never use GraphQL never load the package. This is a sound optional peer dependency pattern.

### RateLimitModule

```typescript
static forRoot(options: RateLimitModuleOptions): DynamicModule {
  return {
    module: RateLimitModule,
    providers: [
      { provide: 'IRateLimitStore', useValue: options.store },
      RateLimitGuard,
    ],
    exports: ['IRateLimitStore', RateLimitGuard],
  };
}
```

The store is registered under the string token `'IRateLimitStore'`. The guard is decorated with `@Inject('IRateLimitStore')`. This works but string tokens are fragile — two modules could use the same string.

**Better approach:** Use an injection token:

```typescript
export const RATE_LIMIT_STORE = new InjectionToken<IRateLimitStore>('IRateLimitStore');
```

Then `@Inject(RATE_LIMIT_STORE)` in the guard. InjectionToken objects are unique references, preventing collisions.

---

## 14. TimonicsRateLimit Facade

**File:** `src/TimonicsRateLimit.ts`

### What it is

A static class with named factory methods that encode Timonics's business rules:

```typescript
export class TimonicsRateLimit {
  private constructor() {}  // not instantiable
  static loginIpWindow(store): SlidingWindow
  static loginAccountLock(store): FailureCounter
  static smsPhoneMinuteCap(store): FixedWindow
  static smsPhoneDayCap(store): FixedWindow
  static smsIpLeaky(store): LeakyBucket
  static otpVerifyCounter(store): FailureCounter
  static apiTokenBucket(store, opts?): TokenBucket
}
```

### Why a static class and not an object literal or module

TypeScript static classes provide:
1. A namespace for the methods (tree-shakeable because of static methods)
2. The private constructor guard (prevents `new TimonicsRateLimit()`)
3. Type safety for the return types

An object literal `{ loginIpWindow: (store) => new SlidingWindow(...) }` would work equally well. A module export of named functions would also work. The static class is a convention choice.

### The SMS layered defence

SMS sending has three independent rate limiters, each catching a different attack vector:

| Limiter | Guards against |
|---------|---------------|
| `smsPhoneMinuteCap(store)` | Burst of resend clicks for one number |
| `smsPhoneDayCap(store)` | Daily toll fraud per phone number |
| `smsIpLeaky(store)` | IP cycling (using many phone numbers from one IP) |

These must be applied in **combination**. `smsPhoneMinuteCap` alone doesn't stop an attacker from sending 10 SMS/day per phone. `smsPhoneDayCap` alone doesn't stop bursts. `smsIpLeaky` alone doesn't stop multi-IP attacks. Together, they create overlapping coverage.

### The OTP flat backoff rationale

`otpVerifyCounter` uses `backoff: () => 900` (flat 15 minutes). The reasoning: OTP codes expire in 15 minutes. A user who enters 5 wrong codes is locked for 15 minutes, by which time their OTP is invalid anyway. The exponential backoff used for login (30s → 60s → ...) would be overkill here — you'd be locking users for hours over a typo on an OTP that's already expired. Flat backoff is proportionate.

### Hardcoded limits

All numeric limits (20 login attempts, 3 SMS per 10 minutes, etc.) are hardcoded in the facade. This is pragmatic for a small, known set of product rules, but requires code changes if the business rules change.

**Better approach for production:** Read the limits from configuration:

```typescript
static loginIpWindow(store: IRateLimitStore, config = appConfig.rateLimits.login.ip): SlidingWindow {
  return new SlidingWindow(store, { limit: config.limit, windowSeconds: config.windowSeconds, keyPrefix: 'login:ip' });
}
```

This keeps the key prefix convention in code (correct) but externalises the limits.

---

## 15. Test Suite — Proof of Correctness

**Current state: 355 tests, 12 suites, all passing.**

```
tests/
  in-memory.store.spec.ts          (29 tests)
  redis.store.spec.ts              (?)
  sliding-window.spec.ts           (?)
  fixed-window.spec.ts             (?)
  leaky-bucket.spec.ts             (?)
  failure-counter.spec.ts          (37 tests)
  token-bucket.spec.ts             (?)
  identifiers.spec.ts              (?)
  timonics-rate-limit.spec.ts       (32 tests)
  rate-limit.middleware.spec.ts    (31 tests)
  rate-limit.guard.spec.ts         (52 tests)
  rate-limit.guard.integration.spec.ts (16 tests)
```

### Testing methodology

**Fake timers everywhere time-sensitive:**

```typescript
beforeEach(() => { jest.useFakeTimers(); store = new InMemoryStore(); });
afterEach(() => jest.useRealTimers());
```

`jest.useFakeTimers()` replaces `Date.now()` and timer APIs with mock implementations. `jest.advanceTimersByTime(ms)` moves fake time forward without actually waiting. This means a test that needs to verify behaviour after 600 seconds completes in milliseconds.

**Why this is valid:** `InMemoryStore` uses `Date.now()` internally to compare expiry. When fake timers replace `Date.now()`, the store's expiry checks use the fake clock. Tests advance the fake clock to the exact millisecond needed to test boundary conditions.

**Fake timer test pattern:**

```typescript
it('5 failures → 30 s lock', async () => {
  for (let i = 0; i < 5; i++) await exp.recordFailure('u1');

  jest.advanceTimersByTime(29_999);
  expect(await exp.isLocked('u1')).toBe(true);   // 1 ms before expiry — still locked

  jest.advanceTimersByTime(2);                    // now at 30_001 ms
  expect(await exp.isLocked('u1')).toBe(false);  // past expiry — unlocked
});
```

Testing 1 millisecond before and 1 millisecond after the expiry boundary proves the boundary condition precisely. This test would be impossible to write reliably without fake timers.

### Integration test design (rate-limit.guard.integration.spec.ts)

The key difference between `rate-limit.guard.spec.ts` and the integration spec:

| | guard.spec.ts | guard.integration.spec.ts |
|---|---|---|
| Reflector | Mock — told what to return | Real — reads actual decorator metadata |
| Guard | Instantiated directly | Obtained from NestJS DI container |
| Module | None | `Test.createTestingModule()` |
| Controllers | None (fake contexts only) | Defined with real `@RateLimit()` decorators |

The integration test validates that `Reflector.getAllAndOverride()` correctly reads `@RateLimit()` metadata from real decorated classes. The unit spec validates algorithm correctness; the integration spec validates wiring correctness.

### Coverage

```
domain/services     | 97.05% stmts | 100% branches | 94.73% funcs | 97.05% lines
infrastructure/http | 98.73% stmts | 85.71% branches | 100% funcs  | 98.68% lines
```

The 94.73% functions in `domain/services` corresponds to `FailureCounter.check()` and `FailureCounter.checkKey()` which are exercised by guard tests but not the algorithm's own spec file.

The 85.71% branches in `infrastructure/http` corresponds to the `default` branch in `getDefaultRetryAfter()` (leaky-bucket case) which is legitimately dead code — `LeakyBucket.checkKey()` always returns its own `retryAfter`, so the guard/middleware never calls `getDefaultRetryAfter` for leaky-bucket requests.

---

## 16. Known Issues and Limitations

### Issue 1: SlidingWindow is a fixed-window approximation

As described in Section 6, the algorithm is named SlidingWindow but is a fixed-window counter. The window does not slide.

**Impact:** At window boundaries, attackers can make `2 × limit` requests in a short span.

**Severity:** Low for login throttling (the stated use case). High for strict per-second API limiting.

**Fix:** Implement a true sliding window using a Redis sorted set, or rename the class to `FixedWindowApprox` to set correct expectations.

### Issue 2: TokenBucket non-atomicity in Redis

The GET → compute → SET sequence is not atomic. Under concurrent load, extra requests can slip through.

**Impact:** Occasional allow on exact-capacity boundary under concurrency.

**Severity:** Low for API throttling. High for billing or security-critical operations.

**Fix:** Lua script as shown in Section 10.

### Issue 3: RedisStore INCR + EXPIRE non-atomicity

The INCR followed by conditional EXPIRE has a theoretical window where the key persists without TTL.

**Impact:** Near zero in practice; would require extremely bad timing and Redis restart.

**Severity:** Very low.

**Fix:** Lua script: `INCR key; if count == 1 then EXPIRE key ttl end`.

### Issue 4: retryAfter conservatism

SlidingWindow and FixedWindow return `windowSeconds` as `retryAfter` regardless of how far into the window the request is. A client 550 seconds into a 600-second window is told to wait 600 seconds.

**Impact:** Clients that respect `Retry-After` retry much later than necessary, worsening UX.

**Severity:** Medium for endpoints where retry timing matters.

**Fix:** Use `EXPIRETIME` (Redis 7+) or store the window start time alongside the counter to compute remaining TTL accurately.

### Issue 5: Guard creates algorithm instance per request

`createLimiter(config)` runs on every `canActivate` call, instantiating a new algorithm class each time.

**Impact:** Negligible for moderate traffic. GC pressure at very high throughput.

**Severity:** Very low.

**Fix:** WeakMap cache keyed on the handler function reference.

### Issue 6: String injection token for store

`'IRateLimitStore'` as a DI token can conflict with other modules.

**Impact:** Low unless another module coincidentally uses the same string.

**Severity:** Low.

**Fix:** Use `new InjectionToken<IRateLimitStore>('IRateLimitStore')`.

### Issue 7: No guard-level error handling for Redis errors

If Redis throws an error inside `canActivate`, it propagates as an unhandled server error (500). Unlike the middleware (which has `onError`), the guard has no error policy configuration.

**Impact:** A Redis outage takes down all rate-limited NestJS endpoints with 500 errors instead of allowing traffic through.

**Severity:** Medium. Production impact during Redis outages.

**Fix:** Add try/catch in `canActivate` with a configurable `onError: 'allow' | 'block'` option, matching the middleware pattern.

### Issue 8: InMemoryStore memory growth

Expired entries are not proactively evicted without calling `cleanup()`.

**Impact:** Long-running services accumulate stale entries proportional to unique identifier churn.

**Severity:** Low for most deployments; medium for high-traffic unique-identifier endpoints.

**Fix:** Document that `InMemoryStore` is not suitable for high-throughput production use without periodic `cleanup()` calls. Add a `cleanupInterval` constructor option.

### Issue 9: TimonicsRateLimit hardcoded limits

All numeric limits and window sizes are in source code.

**Impact:** Business rule changes require code deployment.

**Severity:** Low but annoying for configuration management.

**Fix:** Accept config object or read from a central config service.

### Issue 10: FixedWindow exposes no retryAfter

The `FixedWindowResult` type has no `retryAfter` field.

**Impact:** HTTP headers (Retry-After, RateLimit-Reset) cannot give clients an accurate wait time. The guard and middleware fall back to `windowSeconds`.

**Severity:** Low. Clients over-wait.

**Fix:** Add `retryAfter?: number` to `FixedWindowResult` and populate it via EXPIRETIME or stored window start.

---

## 17. Suggestions for Improvement

### Priority 1 — Security correctness

**Atomic TokenBucket (Lua script)**
The most impactful fix for correctness. Eliminates the concurrent-allow race.

**Guard-level onError handling**
Add `onError: 'allow' | 'block'` to `RateLimitGuard` so Redis outages don't produce 500 errors on all rate-limited endpoints.

### Priority 2 — API accuracy

**Accurate retryAfter for SlidingWindow and FixedWindow**
Use Redis `EXPIRETIME` (Redis 7+) or store the window start time to return accurate remaining wait times to clients.

**RateLimit response headers**
Follow RFC 6585 and the current IETF draft for standardised rate limit headers:
```
RateLimit-Limit: 100
RateLimit-Remaining: 42
RateLimit-Reset: 1717001234
```
The `TokenBucketResult` already exposes `tokens` and `remaining` — these map directly to the standard headers.

### Priority 3 — Performance

**Cache limiter instance per handler**
Use a `WeakMap<Function, limiter>` inside the guard to avoid re-instantiating the algorithm class on every request.

**Redis pipeline for FailureCounter**
`recordFailure` does `increment` then `set` (two round trips to Redis). These could be pipelined:

```typescript
const [failures] = await redis.pipeline()
  .incr(counterKey)
  .exec();
if (failures[1] >= maxFailures) {
  await redis.set(lockKey, '1', 'EX', ttl);
}
```

### Priority 4 — Developer experience

**InjectionToken for store DI**
Safer than the string token `'IRateLimitStore'`.

**External configuration for TimonicsRateLimit**
Allow limits and window sizes to come from a config object rather than hardcoded constants.

**True SlidingWindow**
Add `SlidingWindowLog` (or rename the current approximation to `FixedWindowApprox`) that uses a Redis sorted set for exact sliding window semantics.

**InMemoryStore auto-cleanup**
Accept a `cleanupIntervalMs` constructor option and start an internal `setInterval` automatically.

### Priority 5 — Observability

**Structured rate limit event emission**
Allow callers to hook into rate limit decisions:

```typescript
rateLimitMiddleware(store, config, {
  onAllow: (key, result) => logger.debug({ key, result }),
  onBlock: (key, result) => metrics.increment('rate_limit.blocked', { key }),
});
```

**OpenTelemetry span attributes**
Attach `rateLimit.key`, `rateLimit.algorithm`, and `rateLimit.remaining` as span attributes for tracing.

---

## 18. Algorithm Selection Reference

| Scenario | Algorithm | Reasoning |
|----------|-----------|-----------|
| Login throttle per IP | SlidingWindow | One key per IP, 10-minute window, burst-smoothed |
| Login lockout per account | FailureCounter | Counts confirmed bad passwords, exponential backoff |
| SMS burst prevention per phone | FixedWindow (short window) | Prevents rapid resend clicks |
| SMS daily quota per phone | FixedWindow (24h window) | Hard daily cap, increment-on-block burns abuse quota |
| SMS IP-level pacing | LeakyBucket | Stops multi-phone attacks from single IP |
| OTP verify lockout | FailureCounter (flat backoff) | Flat 15-min lock matches OTP lifetime |
| Authenticated API endpoints | TokenBucket | Burst tolerance for parallel dashboard/mobile requests |
| Any "one per N seconds" rule | LeakyBucket | Simplest atomic option, zero burst |
| Strict per-second API limit | True SlidingWindow (not yet implemented) | SlidingWindow approximation has 2× boundary exploit |

---

*Document version: generated from codebase state at 355 tests passing, June 2026.*

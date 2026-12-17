import express from 'express';
import {
  InMemoryStore,
  SlidingWindow,
  FixedWindow,
  LeakyBucket,
  TokenBucket,
  FailureCounter,
} from '@timonics/rate-limit';

const app = express();
app.use(express.json());

const store = new InMemoryStore({ cleanupIntervalMs: 30_000 });

// ── 1. Login by IP ── sliding window: 5 req / 30s
const loginIpLimit = new SlidingWindow(store, {
  limit: 5,
  windowSeconds: 30,
  keyPrefix: 'demo:login:ip',
});

// ── 2. Login account lockout ── failure counter: 3 failures → 10s lock
const loginLock = new FailureCounter(store, {
  maxFailures: 3,
  windowSeconds: 60,
  keyPrefix: 'demo:fail:login',
  lockKeyPrefix: 'demo:lock:login',
  backoff: () => 10,
});

// ── 3. SMS per phone ── fixed window: 3 / 30s
const smsPhoneCap = new FixedWindow(store, {
  limit: 3,
  windowSeconds: 30,
  keyPrefix: 'demo:sms:phone',
});

// ── 4. SMS per IP ── leaky bucket: 1 per 3s
const smsIpLeaky = new LeakyBucket(store, {
  intervalSeconds: 3,
  keyPrefix: 'demo:sms:ip',
});

// ── 5. OTP verification ── failure counter: 3 wrong → 10s lock
const otpLock = new FailureCounter(store, {
  maxFailures: 3,
  windowSeconds: 60,
  keyPrefix: 'demo:otp:attempts',
  lockKeyPrefix: 'demo:otp:lock',
  backoff: () => 10,
});

// ── 6. API throttle ── token bucket: burst 3, refill 1 token/s
const apiThrottle = new TokenBucket(store, {
  capacity: 3,
  refillRate: 1,
  keyPrefix: 'demo:api:user',
});

const getIp = (req: express.Request): string =>
  (req.headers['x-forwarded-for'] as string | undefined)?.split(',')[0].trim() ??
  req.socket.remoteAddress ??
  '127.0.0.1';

// ── POST /login ──────────────────────────────────────────────────────────────
app.post('/login', async (req, res) => {
  const ip = getIp(req);
  const result = await loginIpLimit.check(ip);
  if (!result.allowed) {
    res.setHeader('Retry-After', String(result.retryAfter ?? 30));
    return void res.status(429).json({
      error: 'Too Many Requests',
      limiter: 'sliding-window',
      message: `IP ${ip} exceeded 5 login attempts / 30s`,
      retryAfter: result.retryAfter,
    });
  }
  res.json({ success: true, remaining: result.remaining, ip });
});

// ── POST /login/attempt ──────────────────────────────────────────────────────
// Simulates password check. Correct password = "correct123"
app.post('/login/attempt', async (req, res) => {
  const { email, password } = req.body as { email?: string; password?: string };
  if (!email) return void res.status(400).json({ error: 'email is required' });

  if (await loginLock.isLocked(email)) {
    return void res.status(429).json({
      error: 'Account Locked',
      limiter: 'failure-counter',
      message: `${email} is temporarily locked — too many failed attempts`,
    });
  }

  if (password !== 'correct123') {
    const { locked, failures } = await loginLock.recordFailure(email);
    return void res.status(401).json({
      error: 'Invalid credentials',
      failures,
      locked,
      message: locked
        ? `Locked for 10s after ${failures} failures`
        : `Wrong password (${failures}/3 before lockout)`,
    });
  }

  await loginLock.reset(email);
  res.json({ success: true, message: `Welcome back, ${email}` });
});

// ── POST /sms ────────────────────────────────────────────────────────────────
app.post('/sms', async (req, res) => {
  const { phone } = req.body as { phone?: string };
  if (!phone) return void res.status(400).json({ error: 'phone is required' });
  const ip = getIp(req);

  // IP leaky bucket checked first — catches multi-phone cycling
  const ipResult = await smsIpLeaky.check(ip);
  if (!ipResult.allowed) {
    res.setHeader('Retry-After', String(ipResult.retryAfter ?? 3));
    return void res.status(429).json({
      error: 'Too Many Requests',
      limiter: 'leaky-bucket',
      message: `IP ${ip} must wait ${ipResult.retryAfter}s between SMS sends`,
      retryAfter: ipResult.retryAfter,
    });
  }

  // Per-phone fixed window cap
  const phoneResult = await smsPhoneCap.check(phone);
  if (!phoneResult.allowed) {
    res.setHeader('Retry-After', String(phoneResult.retryAfter ?? 30));
    return void res.status(429).json({
      error: 'Too Many Requests',
      limiter: 'fixed-window',
      message: `${phone} has hit the 3 SMS / 30s cap`,
      retryAfter: phoneResult.retryAfter,
    });
  }

  res.json({ success: true, message: `OTP sent to ${phone}`, phoneRemaining: phoneResult.remaining });
});

// ── POST /otp/verify ─────────────────────────────────────────────────────────
// Correct code = "123456"
app.post('/otp/verify', async (req, res) => {
  const { userId, code } = req.body as { userId?: string; code?: string };
  if (!userId || !code) return void res.status(400).json({ error: 'userId and code are required' });

  if (await otpLock.isLocked(userId)) {
    return void res.status(429).json({
      error: 'Account Locked',
      limiter: 'failure-counter',
      message: `${userId} is locked out for 10s — too many wrong OTP attempts`,
    });
  }

  if (code !== '123456') {
    const { locked, failures } = await otpLock.recordFailure(userId);
    return void res.status(401).json({
      error: 'Wrong OTP',
      failures,
      locked,
      message: locked
        ? `Locked for 10s after ${failures} wrong attempts`
        : `Wrong code (${failures}/3 before lockout)`,
    });
  }

  await otpLock.reset(userId);
  res.json({ success: true, message: `OTP verified for ${userId}` });
});

// ── GET /api/data ────────────────────────────────────────────────────────────
app.get('/api/data', async (req, res) => {
  const userId = (req.headers['x-user-id'] as string | undefined) ?? 'demo-user';
  const result = await apiThrottle.check(userId);
  if (!result.allowed) {
    res.setHeader('Retry-After', '1');
    return void res.status(429).json({
      error: 'Too Many Requests',
      limiter: 'token-bucket',
      message: `Bucket empty for ${userId} — refills at 1 token/s`,
      remaining: 0,
    });
  }
  res.json({
    success: true,
    data: { records: ['record-A', 'record-B', 'record-C'] },
    tokensRemaining: result.remaining,
  });
});

const PORT = 3001;
app.listen(PORT, () => {
  console.log('\n┌─────────────────────────────────────────────────┐');
  console.log('│     @timonics/rate-limit — Demo Server       │');
  console.log('└─────────────────────────────────────────────────┘\n');
  console.log(`Listening on http://localhost:${PORT}\n`);
  console.log('Endpoints:');
  console.log('  POST /login              sliding-window  5 req / 30s per IP');
  console.log('  POST /login/attempt      failure-counter 3 fails → 10s lock  (password: correct123)');
  console.log('  POST /sms                fixed-window    3 SMS / 30s per phone');
  console.log('                           leaky-bucket    1 SMS / 3s per IP');
  console.log('  POST /otp/verify         failure-counter 3 wrong → 10s lock  (code: 123456)');
  console.log('  GET  /api/data           token-bucket    burst 3, refill 1/s');
  console.log('\nRun `npm run runner` in a second terminal to start the demo.\n');
});

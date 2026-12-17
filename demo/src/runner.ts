// Automated demo runner for @timonics/rate-limit
// Run `npm run server` first, then `npm run runner` in a second terminal.

const BASE = 'http://localhost:3001';

// ── ANSI colours ──────────────────────────────────────────────────────────────
const c = {
  reset:  '\x1b[0m',
  bold:   '\x1b[1m',
  dim:    '\x1b[2m',
  green:  '\x1b[32m',
  red:    '\x1b[31m',
  yellow: '\x1b[33m',
  cyan:   '\x1b[36m',
  white:  '\x1b[37m',
  blue:   '\x1b[34m',
};

// ── Helpers ───────────────────────────────────────────────────────────────────
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function req(
  method: string,
  path: string,
  body?: Record<string, unknown>,
  headers?: Record<string, string>,
): Promise<{ status: number; body: unknown; retryAfter?: string }> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return {
    status: res.status,
    body: json,
    retryAfter: res.headers.get('retry-after') ?? undefined,
  };
}

function line(status: number, label: string, detail: string, retryAfter?: string) {
  const ok = status < 400;
  const icon   = ok ? `${c.green}✅` : `${c.red}❌`;
  const code   = ok ? `${c.green}${status}` : `${c.red}${status}`;
  const suffix = retryAfter ? `${c.yellow}  Retry-After: ${retryAfter}s` : '';
  console.log(`  ${icon} ${code}${c.reset}  ${c.dim}${label.padEnd(30)}${c.reset} ${detail}${suffix}${c.reset}`);
}

function section(title: string, sub: string) {
  console.log(`\n${c.bold}${c.cyan}── ${title} ${'─'.repeat(Math.max(0, 50 - title.length))}${c.reset}`);
  console.log(`${c.dim}   ${sub}${c.reset}\n`);
}

function note(msg: string) {
  console.log(`${c.yellow}  ↳ ${msg}${c.reset}`);
}

// ── Main ──────────────────────────────────────────────────────────────────────
async function run() {
  console.log('\n' + c.bold + c.white);
  console.log('╔═══════════════════════════════════════════════════╗');
  console.log('║      @timonics/rate-limit  —  Live Demo        ║');
  console.log('╚═══════════════════════════════════════════════════╝');
  console.log(c.reset);

  await sleep(500);

  // ── 1. Login IP ── Sliding Window ─────────────────────────────────────────
  section('1. LOGIN IP RATE LIMIT', 'SlidingWindow — 5 requests / 30s per IP');

  for (let i = 1; i <= 6; i++) {
    const r = await req('POST', '/login');
    const body = r.body as any;
    const detail = r.status < 400
      ? `remaining: ${body.remaining}`
      : body.message;
    line(r.status, `Request ${i}`, detail, r.retryAfter);
    await sleep(150);
  }
  note('Request 6 blocked — window exhausted. Retry-After tells clients exactly how long to wait.');

  await sleep(800);

  // ── 2. Login Account Lockout ── Failure Counter ───────────────────────────
  section('2. LOGIN ACCOUNT LOCKOUT', 'FailureCounter — 3 failures → 10s lock');

  const email = 'user@example.com';

  for (let i = 1; i <= 3; i++) {
    const r = await req('POST', '/login/attempt', { email, password: 'wrong' });
    const body = r.body as any;
    line(r.status, `Wrong password ${i}/3`, body.message ?? body.error, r.retryAfter);
    await sleep(200);
  }

  // 4th attempt — should be locked now
  const locked = await req('POST', '/login/attempt', { email, password: 'wrong' });
  const lockedBody = locked.body as any;
  line(locked.status, 'Attempt while locked', lockedBody.message ?? lockedBody.error);
  note('Account locked. Correct password is irrelevant until the lock expires.');

  await sleep(400);

  // Correct password after lock expires
  note('Waiting 10s for lock to expire...');
  await sleep(10_500);
  const unlocked = await req('POST', '/login/attempt', { email, password: 'correct123' });
  const unlockedBody = unlocked.body as any;
  line(unlocked.status, 'Correct password (after lock)', unlockedBody.message ?? unlockedBody.error);
  note('Lock expired → successful login → failure counter reset.');

  await sleep(800);

  // ── 3. SMS Rate Limiting ── Fixed Window + Leaky Bucket ───────────────────
  section('3. SMS RATE LIMITING', 'FixedWindow (3/30s per phone)  +  LeakyBucket (1/3s per IP)');

  const phone = '+2348012345678';

  // Fire 3 allowed SMS to same phone
  for (let i = 1; i <= 3; i++) {
    const r = await req('POST', '/sms', { phone });
    const body = r.body as any;
    line(r.status, `SMS to ${phone} (${i}/3)`, body.message ?? body.error, r.retryAfter);
    await sleep(3_200); // wait past leaky bucket interval
  }

  // 4th hits fixed window cap
  const overPhoneCap = await req('POST', '/sms', { phone });
  const overPhoneBody = overPhoneCap.body as any;
  line(overPhoneCap.status, 'SMS to same phone (4th)', overPhoneBody.message ?? overPhoneBody.error, overPhoneCap.retryAfter);
  note('Per-phone cap hit (FixedWindow). Blocks toll fraud even when switching IPs.');

  await sleep(400);

  // Show IP leaky bucket — different phone, too soon
  const phone2 = '+2348087654321';
  note('Trying a different phone number immediately (leaky bucket catches IP cycling)...');
  const tooSoon = await req('POST', '/sms', { phone: phone2 });
  const tooSoonBody = tooSoon.body as any;
  line(tooSoon.status, `SMS to ${phone2} (too soon)`, tooSoonBody.message ?? tooSoonBody.error, tooSoon.retryAfter);
  note('LeakyBucket blocked. The per-IP interval prevents cycling through phone numbers.');

  await sleep(800);

  // ── 4. OTP Verification ── Failure Counter ────────────────────────────────
  section('4. OTP VERIFICATION LOCKOUT', 'FailureCounter — 3 wrong attempts → 10s lock');

  const userId = 'user-abc-123';

  for (let i = 1; i <= 3; i++) {
    const r = await req('POST', '/otp/verify', { userId, code: '000000' });
    const body = r.body as any;
    line(r.status, `Wrong OTP ${i}/3`, body.message ?? body.error, r.retryAfter);
    await sleep(200);
  }

  const otpLocked = await req('POST', '/otp/verify', { userId, code: '000000' });
  const otpLockedBody = otpLocked.body as any;
  line(otpLocked.status, 'Attempt while locked', otpLockedBody.message ?? otpLockedBody.error);
  note('OTP locked. Correct code "123456" is blocked until the 10s cooldown expires.');

  await sleep(400);
  note('Waiting 10s for OTP lock to expire...');
  await sleep(10_500);

  const otpCorrect = await req('POST', '/otp/verify', { userId, code: '123456' });
  const otpCorrectBody = otpCorrect.body as any;
  line(otpCorrect.status, 'Correct OTP (after lock)', otpCorrectBody.message ?? otpCorrectBody.error);
  note('Lock expired → correct OTP accepted → counter reset.');

  await sleep(800);

  // ── 5. API Token Bucket ───────────────────────────────────────────────────
  section('5. API TOKEN BUCKET', 'TokenBucket — burst 3, refill 1 token/s');

  const uid = 'demo-user';

  // Burst: 3 rapid requests drain the bucket
  for (let i = 1; i <= 3; i++) {
    const r = await req('GET', '/api/data', undefined, { 'x-user-id': uid });
    const body = r.body as any;
    line(r.status, `Burst request ${i}`, `tokensRemaining: ${body.tokensRemaining ?? 0}`, r.retryAfter);
    await sleep(50);
  }

  // 4th is blocked
  const drained = await req('GET', '/api/data', undefined, { 'x-user-id': uid });
  const drainedBody = drained.body as any;
  line(drained.status, 'Request 4 (bucket empty)', drainedBody.message ?? drainedBody.error, drained.retryAfter);
  note('Bucket drained. Refills at 1 token/s — waiting 2s...');

  await sleep(2_100);

  // After 2s refill — 2 tokens available
  for (let i = 1; i <= 2; i++) {
    const r = await req('GET', '/api/data', undefined, { 'x-user-id': uid });
    const body = r.body as any;
    line(r.status, `After refill (${i})`, `tokensRemaining: ${body.tokensRemaining ?? 0}`);
    await sleep(50);
  }
  note('2 tokens refilled after 2s — requests allowed again at a sustained rate.');

  // ── Done ──────────────────────────────────────────────────────────────────
  console.log(`\n${c.bold}${c.green}`);
  console.log('╔═══════════════════════════════════════════════════╗');
  console.log('║              All scenarios complete  ✓            ║');
  console.log('╚═══════════════════════════════════════════════════╝');
  console.log(c.reset + '\n');
  console.log(`${c.dim}Algorithms demonstrated:`);
  console.log('  SlidingWindow   — loginIpWindow');
  console.log('  FailureCounter  — loginAccountLock, otpVerifyCounter');
  console.log('  FixedWindow     — smsPhoneCap');
  console.log('  LeakyBucket     — smsIpLeaky');
  console.log('  TokenBucket     — apiTokenBucket' + c.reset + '\n');
}

run().catch(err => {
  console.error(`\n${c.red}Runner error: ${err.message}${c.reset}`);
  process.exit(1);
});

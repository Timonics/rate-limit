import {
  extractIdentifiers,
  buildKey,
  type RequestLike,
  type ExtractedIdentifiers,
} from '../src/infrastructure/http/identifiers';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Builds a minimal RequestLike stub with only the provided fields. */
function req(overrides: Partial<RequestLike> = {}): RequestLike {
  return overrides;
}

// ---------------------------------------------------------------------------
// extractIdentifiers
// ---------------------------------------------------------------------------

describe('extractIdentifiers', () => {
  // -------------------------------------------------------------------------
  // IP extraction
  // -------------------------------------------------------------------------

  describe('IP extraction', () => {
    it('extracts IP from x-forwarded-for (single IP)', () => {
      expect(extractIdentifiers(req({ headers: { 'x-forwarded-for': '41.58.1.1' } }), { trustProxy: true }).ip).toBe(
        '41.58.1.1',
      );
    });

    it('takes the leftmost IP when x-forwarded-for is a proxy chain', () => {
      const r = req({ headers: { 'x-forwarded-for': '41.58.1.1, 10.0.0.1, 192.168.1.1' } });
      expect(extractIdentifiers(r, { trustProxy: true }).ip).toBe('41.58.1.1');
    });

    it('trims whitespace from the leftmost x-forwarded-for entry', () => {
      const r = req({ headers: { 'x-forwarded-for': '  41.58.1.1  , 10.0.0.1' } });
      expect(extractIdentifiers(r, { trustProxy: true }).ip).toBe('41.58.1.1');
    });

    it('handles x-forwarded-for as a string array (NestJS raw header representation)', () => {
      const r = req({
        headers: { 'x-forwarded-for': ['41.58.1.1', '10.0.0.1'] as unknown as string },
      });
      expect(extractIdentifiers(r, { trustProxy: true }).ip).toBe('41.58.1.1');
    });

    it('falls back to x-real-ip when x-forwarded-for is absent', () => {
      expect(extractIdentifiers(req({ headers: { 'x-real-ip': '41.58.1.2' } }), { trustProxy: true }).ip).toBe(
        '41.58.1.2',
      );
    });

    it('falls back to socket.remoteAddress when x-forwarded-for and x-real-ip are absent', () => {
      expect(extractIdentifiers(req({ socket: { remoteAddress: '41.58.1.3' } })).ip).toBe(
        '41.58.1.3',
      );
    });

    it('falls back to req.ip as the last resort', () => {
      expect(extractIdentifiers(req({ ip: '41.58.1.4' })).ip).toBe('41.58.1.4');
    });

    it('x-forwarded-for takes priority over x-real-ip', () => {
      const r = req({
        headers: { 'x-forwarded-for': '41.58.1.1', 'x-real-ip': '41.58.1.99' },
      });
      expect(extractIdentifiers(r, { trustProxy: true }).ip).toBe('41.58.1.1');
    });

    it('x-real-ip takes priority over socket.remoteAddress', () => {
      const r = req({
        headers: { 'x-real-ip': '41.58.1.2' },
        socket: { remoteAddress: '41.58.1.3' },
      });
      expect(extractIdentifiers(r, { trustProxy: true }).ip).toBe('41.58.1.2');
    });

    it('socket.remoteAddress takes priority over req.ip', () => {
      const r = req({ socket: { remoteAddress: '41.58.1.3' }, ip: '41.58.1.4' });
      expect(extractIdentifiers(r).ip).toBe('41.58.1.3');
    });

    it('returns undefined when no IP source is present', () => {
      expect(extractIdentifiers(req()).ip).toBeUndefined();
    });
  });

  // -------------------------------------------------------------------------
  // userId extraction
  // -------------------------------------------------------------------------

  describe('userId extraction', () => {
    it('extracts userId from req.user.id', () => {
      expect(extractIdentifiers(req({ user: { id: 'user-123' } })).userId).toBe('user-123');
    });

    it('falls back to req.user.sub when id is absent (JWT payload shape)', () => {
      expect(extractIdentifiers(req({ user: { sub: 'user-456' } })).userId).toBe('user-456');
    });

    it('prefers req.user.id over req.user.sub when both are present', () => {
      expect(extractIdentifiers(req({ user: { id: 'db-id', sub: 'jwt-sub' } })).userId).toBe(
        'db-id',
      );
    });

    it('stringifies a numeric id (database integer IDs)', () => {
      expect(extractIdentifiers(req({ user: { id: 42 } })).userId).toBe('42');
    });

    it('stringifies a numeric sub (JWT numeric subject)', () => {
      expect(extractIdentifiers(req({ user: { sub: 7 } })).userId).toBe('7');
    });

    it('returns undefined when req.user is absent', () => {
      expect(extractIdentifiers(req()).userId).toBeUndefined();
    });

    it('returns undefined when both id and sub are undefined', () => {
      expect(extractIdentifiers(req({ user: {} })).userId).toBeUndefined();
    });
  });

  // -------------------------------------------------------------------------
  // email extraction
  // -------------------------------------------------------------------------

  describe('email extraction', () => {
    it('extracts email from req.body (REST request)', () => {
      const r = req({ body: { email: 'alice@example.com' } });
      expect(extractIdentifiers(r).email).toBe('alice@example.com');
    });

    it('extracts email from req.body.variables (GraphQL / Apollo Server)', () => {
      const r = req({ body: { query: '{ login }', variables: { email: 'bob@example.com' } } });
      expect(extractIdentifiers(r).email).toBe('bob@example.com');
    });

    it('extracts email from req.query when body is absent', () => {
      const r = req({ query: { email: 'carol@example.com' } });
      expect(extractIdentifiers(r).email).toBe('carol@example.com');
    });

    it('req.body takes priority over req.body.variables', () => {
      const r = req({
        body: { email: 'direct@example.com', variables: { email: 'nested@example.com' } },
      });
      expect(extractIdentifiers(r).email).toBe('direct@example.com');
    });

    it('req.body.variables takes priority over req.query', () => {
      const r = req({
        body: { variables: { email: 'variables@example.com' } },
        query: { email: 'query@example.com' },
      });
      expect(extractIdentifiers(r).email).toBe('variables@example.com');
    });

    it('returns undefined when email is absent from all sources', () => {
      expect(extractIdentifiers(req()).email).toBeUndefined();
    });

    it('returns undefined when email is an empty string in body', () => {
      const r = req({ body: { email: '' }, query: { email: 'fallback@example.com' } });
      expect(extractIdentifiers(r).email).toBe('fallback@example.com');
    });
  });

  // -------------------------------------------------------------------------
  // phone extraction
  // -------------------------------------------------------------------------

  describe('phone extraction', () => {
    it('extracts phone from req.body (REST request)', () => {
      const r = req({ body: { phone: '+2348012345678' } });
      expect(extractIdentifiers(r).phone).toBe('+2348012345678');
    });

    it('extracts phone from req.body.variables (GraphQL / Apollo Server)', () => {
      const r = req({ body: { variables: { phone: '+2348012345678' } } });
      expect(extractIdentifiers(r).phone).toBe('+2348012345678');
    });

    it('extracts phone from req.query when body is absent', () => {
      const r = req({ query: { phone: '+2348099999999' } });
      expect(extractIdentifiers(r).phone).toBe('+2348099999999');
    });

    it('returns undefined when phone is absent from all sources', () => {
      expect(extractIdentifiers(req()).phone).toBeUndefined();
    });
  });

  // -------------------------------------------------------------------------
  // Full request fixture
  // -------------------------------------------------------------------------

  it('extracts all four identifiers from a complete request', () => {
    const r = req({
      headers: { 'x-forwarded-for': '41.58.1.1, 10.0.0.1' },
      user: { sub: 'user-789' },
      body: { email: 'dave@example.com', phone: '+2348011111111' },
    });

    expect(extractIdentifiers(r, { trustProxy: true })).toEqual({
      ip: '41.58.1.1',
      userId: 'user-789',
      email: 'dave@example.com',
      phone: '+2348011111111',
    });
  });
});

// ---------------------------------------------------------------------------
// buildKey
// ---------------------------------------------------------------------------

describe('buildKey', () => {
  const ids: ExtractedIdentifiers = {
    ip: '41.58.1.1',
    userId: 'user-123',
    email: 'alice@example.com',
    phone: '+2348012345678',
  };

  // -------------------------------------------------------------------------
  // Single-segment combos
  // -------------------------------------------------------------------------

  it("combo 'ip' → prefix:ip", () => {
    expect(buildKey('login', 'ip', ids)).toBe('login:41.58.1.1');
  });

  it("combo 'user' → prefix:userId", () => {
    expect(buildKey('login', 'user', ids)).toBe('login:user-123');
  });

  it("combo 'email' → prefix:email", () => {
    expect(buildKey('login', 'email', ids)).toBe('login:alice@example.com');
  });

  it("combo 'phone' → prefix:phone", () => {
    expect(buildKey('sms', 'phone', ids)).toBe('sms:+2348012345678');
  });

  // -------------------------------------------------------------------------
  // Composite combos
  // -------------------------------------------------------------------------

  it("combo 'ip+user' → prefix:ip:userId", () => {
    expect(buildKey('login', 'ip+user', ids)).toBe('login:41.58.1.1:user-123');
  });

  it("combo 'ip+email' → prefix:ip:email", () => {
    expect(buildKey('login', 'ip+email', ids)).toBe('login:41.58.1.1:alice@example.com');
  });

  it("combo 'ip+phone' → prefix:ip:phone", () => {
    expect(buildKey('otp', 'ip+phone', ids)).toBe('otp:41.58.1.1:+2348012345678');
  });

  // -------------------------------------------------------------------------
  // Determinism
  // -------------------------------------------------------------------------

  it('produces the same key on repeated calls with identical inputs', () => {
    const key1 = buildKey('login', 'ip+user', ids);
    const key2 = buildKey('login', 'ip+user', ids);
    expect(key1).toBe(key2);
  });

  it('different prefixes produce different keys', () => {
    expect(buildKey('login', 'ip', ids)).not.toBe(buildKey('otp', 'ip', ids));
  });

  // -------------------------------------------------------------------------
  // Error handling — missing identifiers
  // -------------------------------------------------------------------------

  it('throws when the single-combo identifier is missing', () => {
    expect(() => buildKey('login', 'user', { ip: '41.58.1.1' })).toThrow(
      "buildKey: identifier 'user' is required for combo 'user' but was not extracted from the request",
    );
  });

  it('throws naming the first missing part of a composite combo', () => {
    expect(() =>
      buildKey('login', 'ip+user', { ip: undefined, userId: 'user-123' }),
    ).toThrow("identifier 'ip' is required for combo 'ip+user'");
  });

  it('throws naming the second missing part of a composite combo', () => {
    expect(() =>
      buildKey('login', 'ip+user', { ip: '41.58.1.1', userId: undefined }),
    ).toThrow("identifier 'user' is required for combo 'ip+user'");
  });

  it('throws for missing email in ip+email combo', () => {
    expect(() => buildKey('login', 'ip+email', { ip: '41.58.1.1', email: undefined })).toThrow(
      "identifier 'email' is required for combo 'ip+email'",
    );
  });

  it('throws for missing phone in ip+phone combo', () => {
    expect(() => buildKey('sms', 'ip+phone', { ip: '41.58.1.1', phone: undefined })).toThrow(
      "identifier 'phone' is required for combo 'ip+phone'",
    );
  });
});

// ---------------------------------------------------------------------------
// C-3: identifier length cap — oversized values are truncated, not rejected
// ---------------------------------------------------------------------------

describe('identifier length cap (C-3)', () => {
  it('truncates an oversized x-forwarded-for header to 512 chars', () => {
    const longIp = 'A'.repeat(10_000);
    const ids = extractIdentifiers({ headers: { 'x-forwarded-for': longIp } }, { trustProxy: true });
    // Identifier must be truncated — never the full 10KB value
    expect(ids.ip).toBeDefined();
    expect(ids.ip!.length).toBe(512);
  });

  it('truncates an oversized email to 512 chars', () => {
    const longEmail = 'a'.repeat(600) + '@example.com';
    const ids = extractIdentifiers({ body: { email: longEmail } });
    expect(ids.email!.length).toBe(512);
  });

  it('passes values within the limit unchanged', () => {
    const normalIp = '192.168.1.100';
    const ids = extractIdentifiers({ headers: { 'x-forwarded-for': normalIp } }, { trustProxy: true });
    expect(ids.ip).toBe(normalIp);
  });

  it('resulting key length is bounded regardless of input size', () => {
    const longIp = 'B'.repeat(10_000);
    const ids = extractIdentifiers({ headers: { 'x-forwarded-for': longIp } }, { trustProxy: true });
    const key = buildKey('test:prefix', 'ip', ids);
    // key = 'test:prefix:' + 512 chars = 524 chars max
    expect(key.length).toBeLessThanOrEqual(524);
  });
});

// ---------------------------------------------------------------------------
// H-3: trustProxy option — strict mode ignores forwarding headers
// ---------------------------------------------------------------------------

describe('trustProxy option (H-3)', () => {
  it('defaults to false — XFF headers are ignored without explicit opt-in', () => {
    const ids = extractIdentifiers(
      { headers: { 'x-forwarded-for': '9.9.9.9' }, socket: { remoteAddress: '127.0.0.1' } },
    );
    expect(ids.ip).toBe('127.0.0.1');
  });

  it('trustProxy=true: reads x-forwarded-for', () => {
    const ids = extractIdentifiers(
      { headers: { 'x-forwarded-for': '9.9.9.9' }, socket: { remoteAddress: '127.0.0.1' } },
      { trustProxy: true },
    );
    expect(ids.ip).toBe('9.9.9.9');
  });

  it('trustProxy=false: ignores x-forwarded-for and uses socket address', () => {
    const ids = extractIdentifiers(
      { headers: { 'x-forwarded-for': '9.9.9.9' }, socket: { remoteAddress: '127.0.0.1' } },
      { trustProxy: false },
    );
    expect(ids.ip).toBe('127.0.0.1');
  });

  it('trustProxy=false: also ignores x-real-ip', () => {
    const ids = extractIdentifiers(
      { headers: { 'x-forwarded-for': '9.9.9.9', 'x-real-ip': '8.8.8.8' }, socket: { remoteAddress: '10.0.0.1' } },
      { trustProxy: false },
    );
    expect(ids.ip).toBe('10.0.0.1');
  });
});

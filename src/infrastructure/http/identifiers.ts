/**
 * Minimal structural type that covers the request shapes used by all Timonics services:
 * - Express `Request`
 * - NestJS HTTP context (`req` extracted from `ExecutionContext`)
 * - Apollo Server GraphQL context (`req.body = { query, variables, operationName }`)
 *
 * Pre-process the request before passing it in if your service uses non-standard
 * field names (e.g. `req.user.userId` instead of `req.user.id`).
 */
export interface RequestLike {
  /** Trust-proxy-resolved client IP set by Express/Fastify when `trust proxy` is enabled. */
  ip?: string;
  socket?: { remoteAddress?: string };
  headers?: Record<string, string | string[] | undefined>;
  /**
   * Populated by authentication guards (e.g. Passport JWT strategy).
   * `id` covers database-backed user records; `sub` covers raw JWT claim shapes.
   */
  user?: { id?: unknown; sub?: unknown };
  /**
   * REST requests: `{ field: value, … }`.
   * GraphQL (Apollo): `{ query: '…', variables: { field: value, … }, operationName: '…' }`.
   */
  body?: Record<string, unknown>;
  query?: Record<string, string | string[] | undefined>;
}

export interface ExtractedIdentifiers {
  /** Resolved client IP, or `undefined` if no source provided one. */
  ip: string | undefined;
  /** Stringified user ID derived from `req.user.id` or `req.user.sub`. */
  userId?: string;
  email?: string;
  phone?: string;
}

/**
 * Supported identifier combinations for {@link buildKey}.
 * Composite combos produce multi-segment keys (`prefix:ip:userId`).
 */
export type IdentifierCombo =
  | 'ip'
  | 'user'
  | 'email'
  | 'phone'
  | 'ip+user'
  | 'ip+email'
  | 'ip+phone';

export interface IdentifierOptions {
  /**
   * Controls how the client IP is resolved.
   *
   * - `false` (default): uses only `req.socket.remoteAddress` and the
   *   framework-resolved `req.ip`, ignoring forwarding headers entirely.
   *   Safe by default — IP spoofing via X-Forwarded-For is impossible.
   * - `true`: reads `x-forwarded-for` and `x-real-ip` headers.
   *   **Only safe when `app.set('trust proxy', 1)` is configured at the
   *   application level.** Without trust-proxy, clients can spoof these
   *   headers and bypass IP-based rate limits.
   */
  trustProxy?: boolean;
}

/**
 * Maximum length (bytes) of any single identifier value.
 *
 * Identifiers that exceed this limit are silently truncated. This caps the
 * Redis key size and prevents memory exhaustion via oversized header values
 * (e.g. a 50KB X-Forwarded-For string would otherwise become a 50KB+ Redis key).
 *
 * 512 bytes accommodates the longest realistic values:
 * - IPv6 address:  39 chars
 * - Email address: 254 chars (RFC 5321 limit)
 * - Phone number:  15 chars (E.164)
 * - UUID user ID:  36 chars
 */
const MAX_IDENTIFIER_BYTES = 512;

/**
 * Coerces any scalar to `string`, or the first element of an array to `string`.
 * Returns `undefined` for `null`, `undefined`, empty string, and empty arrays.
 * Recursively unwraps single-element arrays, which handles multi-value headers
 * and query params without polluting the call sites with Array.isArray checks.
 *
 * Values longer than MAX_IDENTIFIER_BYTES are silently truncated to prevent
 * Redis key exhaustion via attacker-controlled oversized header values.
 */
function asString(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (Array.isArray(value)) return asString(value[0]);
  const s = String(value);
  if (s.length === 0) return undefined;
  return s.length > MAX_IDENTIFIER_BYTES ? s.slice(0, MAX_IDENTIFIER_BYTES) : s;
}

/**
 * Extracts rate-limit identifiers from an HTTP or GraphQL request.
 *
 * **IP resolution order** (first non-empty value wins):
 *
 * When `trustProxy` is `false` (default):
 * - Only `req.socket.remoteAddress` and `req.ip` are used. Forwarding headers
 *   are ignored, making IP spoofing impossible regardless of proxy config.
 *
 * When `trustProxy` is `true`:
 * 1. `x-forwarded-for` — leftmost IP in the proxy chain, trimmed.
 *    ⚠ Only trustworthy when `trust proxy` is configured at the app level
 *    (`app.set('trust proxy', 1)` in Express / `app.enable('trust proxy')` in NestJS).
 *    Without it, a client can spoof this header and bypass per-IP limits entirely.
 * 2. `x-real-ip` — set by Nginx reverse proxies.
 * 3. `req.socket.remoteAddress` — direct TCP peer address.
 * 4. `req.ip` — Express/Fastify trust-proxy-resolved value.
 *
 * When `trustProxy` is `false`:
 * - Only `req.socket.remoteAddress` and `req.ip` are used. Forwarding headers
 *   are ignored, making IP spoofing impossible regardless of proxy config.
 *
 * **userId**: `req.user?.id` with fallback to `req.user?.sub`.
 * Covers both database-integer-id and JWT `sub` claim shapes (Cerberus uses `sub`).
 *
 * **email / phone**: checked in `req.body`, then `req.body.variables`
 * (Apollo GraphQL puts field values inside `variables`), then `req.query`.
 *
 * @param req  - Express req, NestJS HTTP req, or any `RequestLike`-conforming object.
 * @param opts - Optional settings; see {@link IdentifierOptions}.
 * @returns Plain object with `ip` always present (possibly `undefined`) and
 *          optional `userId`, `email`, `phone`.
 */
export function extractIdentifiers(
  req: RequestLike,
  opts: IdentifierOptions = {},
): ExtractedIdentifiers {
  const { trustProxy = false } = opts;

  let ip: string | undefined;

  if (trustProxy) {
    // x-forwarded-for may carry a comma-separated proxy chain: "client, proxy1, proxy2".
    // Always take the leftmost (client) IP. The header may also be an array in some
    // framework representations — asString normalises both forms to the first string value.
    const rawXFF = asString(req.headers?.['x-forwarded-for']);
    const forwardedIp = rawXFF?.split(',')[0]?.trim();

    ip =
      forwardedIp ??
      asString(req.headers?.['x-real-ip']) ??
      asString(req.socket?.remoteAddress) ??
      asString(req.ip);
  } else {
    // Strict mode: never read forwarding headers, use only the TCP peer.
    ip = asString(req.socket?.remoteAddress) ?? asString(req.ip);
  }

  // id is preferred; sub is the JWT standard claim and Cerberus's JWT payload shape.
  const userId = asString(req.user?.id) ?? asString(req.user?.sub);

  // Apollo GQL requests: body = { query, variables: { email, phone, … }, operationName }
  const variables = req.body?.variables as Record<string, unknown> | undefined;

  const email =
    asString(req.body?.email) ??
    asString(variables?.email) ??
    asString(req.query?.email);

  const phone =
    asString(req.body?.phone) ??
    asString(variables?.phone) ??
    asString(req.query?.phone);

  return { ip, userId, email, phone };
}

// Each combo maps to an ordered list of [fieldName, value] pairs.
// fieldName is used only in error messages — it is not part of the key.
const COMBO_EXTRACTORS: Record<
  IdentifierCombo,
  (ids: ExtractedIdentifiers) => Array<[name: string, value: string | undefined]>
> = {
  ip:         (ids) => [['ip', ids.ip]],
  user:       (ids) => [['user', ids.userId]],
  email:      (ids) => [['email', ids.email]],
  phone:      (ids) => [['phone', ids.phone]],
  'ip+user':  (ids) => [['ip', ids.ip], ['user', ids.userId]],
  'ip+email': (ids) => [['ip', ids.ip], ['email', ids.email]],
  'ip+phone': (ids) => [['ip', ids.ip], ['phone', ids.phone]],
};

/**
 * Builds a deterministic, colon-delimited store key from a prefix, identifier
 * combo, and extracted identifiers.
 *
 * ```
 * buildKey('login',  'ip',       ids) → 'login:41.58.1.1'
 * buildKey('login',  'ip+user',  ids) → 'login:41.58.1.1:user-123'
 * buildKey('sms',    'ip+phone', ids) → 'sms:41.58.1.1:+2348012345678'
 * buildKey('otp',    'email',    ids) → 'otp:alice@example.com'
 * ```
 *
 * @throws {Error} If any identifier required by the combo is `undefined` in `ids`.
 *   Do not use the `'user'` combo on unauthenticated routes; do not use `'email'`
 *   or `'phone'` combos unless the relevant field is guaranteed to be in the request.
 */
export function buildKey(
  prefix: string,
  combo: IdentifierCombo,
  ids: ExtractedIdentifiers,
): string {
  const parts = COMBO_EXTRACTORS[combo](ids);

  for (const [name, value] of parts) {
    if (value === undefined) {
      throw new Error(
        `buildKey: identifier '${name}' is required for combo '${combo}' but was not extracted from the request`,
      );
    }
  }

  return [prefix, ...parts.map(([, v]) => v!)].join(':');
}

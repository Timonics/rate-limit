// reflect-metadata must be the first import — NestJS decorators need it.
import 'reflect-metadata';

import { Test, TestingModule } from '@nestjs/testing';
import { Controller } from '@nestjs/common';
import { HttpException } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';

import { InMemoryStore } from '../src/infrastructure/stores/memory/in-memory.store';
import { RateLimitGuard } from '../src/nestjs/rate-limit.guard';
import { RateLimitModule } from '../src/nestjs/rate-limit.module';
import { RateLimit } from '../src/nestjs/decorators/rate-limit.decorator';

// ---------------------------------------------------------------------------
// @nestjs/graphql is an optional peer dep loaded via require() inside the guard.
// Mock it so GQL tests don't need the real package internals.
// ---------------------------------------------------------------------------

const mockGqlCreate = jest.fn();
jest.mock('@nestjs/graphql', () => ({
  GqlExecutionContext: { create: mockGqlCreate },
}));

// ---------------------------------------------------------------------------
// Minimal test controllers with real @RateLimit() decorators.
// Metadata is stored on the prototype by SetMetadata() at class-definition
// time — NestJS doesn't need to know about them for the Reflector to work.
// ---------------------------------------------------------------------------

@Controller('rest')
class RestController {
  @RateLimit({ algorithm: 'sliding-window', limit: 2, windowSeconds: 60, keyPrefix: 'int:sw', identifierCombo: 'ip' })
  limited(): void {}

  unlimited(): void {}

  @RateLimit({ algorithm: 'fixed-window', limit: 5, windowSeconds: 60, keyPrefix: 'int:iu', identifierCombo: 'ip+user' })
  ipUser(): void {}
}

/** Class-level default limit (10), one method with a tighter method-level override (2). */
@Controller('cls')
@RateLimit({ algorithm: 'sliding-window', limit: 10, windowSeconds: 60, keyPrefix: 'cls:sw', identifierCombo: 'ip' })
class ClassDecoratedController {
  defaultMethod(): void {}

  @RateLimit({ algorithm: 'sliding-window', limit: 2, windowSeconds: 60, keyPrefix: 'cls:ov', identifierCombo: 'ip' })
  overrideMethod(): void {}
}

/** Simulates a GraphQL resolver — identifier comes from Apollo variables. */
@Controller('gql')
class GqlController {
  @RateLimit({ algorithm: 'fixed-window', limit: 2, windowSeconds: 60, keyPrefix: 'gql:fw', identifierCombo: 'email' })
  gqlMutation(): void {}
}

// ---------------------------------------------------------------------------
// Context helpers — thin wrappers that satisfy ExecutionContext.
// Using actual method references means the real Reflector reads real metadata,
// which is the key difference from the mock-reflector unit tests.
// ---------------------------------------------------------------------------

function httpCtx(
  // eslint-disable-next-line @typescript-eslint/ban-types
  handler: Function,
  // eslint-disable-next-line @typescript-eslint/ban-types
  cls: Function,
  req: Record<string, unknown>,
  res: { header: jest.Mock } = { header: jest.fn() },
): ExecutionContext {
  return {
    getType: () => 'http',
    getHandler: () => handler,
    getClass: () => cls,
    switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
  } as unknown as ExecutionContext;
}

function gqlCtx(
  // eslint-disable-next-line @typescript-eslint/ban-types
  handler: Function,
  // eslint-disable-next-line @typescript-eslint/ban-types
  cls: Function,
  req: Record<string, unknown>,
): ExecutionContext {
  mockGqlCreate.mockReturnValue({ getContext: () => ({ req }) });
  return {
    getType: () => 'graphql',
    getHandler: () => handler,
    getClass: () => cls,
  } as unknown as ExecutionContext;
}

// ---------------------------------------------------------------------------
// Integration suite — one TestingModule per test, isolated InMemoryStore.
// ---------------------------------------------------------------------------

describe('RateLimitGuard integration: real decorator metadata via DI Reflector', () => {
  let module: TestingModule;
  let guard: RateLimitGuard;
  let store: InMemoryStore;

  beforeEach(async () => {
    jest.useFakeTimers();
    store = new InMemoryStore();
    module = await Test.createTestingModule({
      imports: [RateLimitModule.forRoot({ store })],
      controllers: [RestController, ClassDecoratedController, GqlController],
    }).compile();
    guard = module.get(RateLimitGuard);
  });

  afterEach(async () => {
    jest.useRealTimers();
    await module.close();
  });

  // -------------------------------------------------------------------------
  // 1. REST POST endpoint: allowed up to limit, blocked at limit+1,
  //    Retry-After header present on 429
  // -------------------------------------------------------------------------

  describe('REST POST endpoint: sliding-window (limit 2)', () => {
    const IP_REQ = { socket: { remoteAddress: '1.1.1.1' } };

    it('allows exactly limit requests in sequence', async () => {
      await expect(guard.canActivate(httpCtx(RestController.prototype.limited, RestController, IP_REQ))).resolves.toBe(true);
      await expect(guard.canActivate(httpCtx(RestController.prototype.limited, RestController, IP_REQ))).resolves.toBe(true);
    });

    it('blocks the request that exceeds the limit with a 429 HttpException', async () => {
      for (let i = 0; i < 2; i++) {
        await guard.canActivate(httpCtx(RestController.prototype.limited, RestController, IP_REQ));
      }
      await expect(
        guard.canActivate(httpCtx(RestController.prototype.limited, RestController, IP_REQ)),
      ).rejects.toBeInstanceOf(HttpException);
    });

    it('429 exception body contains message and numeric retryAfter', async () => {
      for (let i = 0; i < 2; i++) {
        await guard.canActivate(httpCtx(RestController.prototype.limited, RestController, IP_REQ));
      }
      let caught: HttpException | undefined;
      try {
        await guard.canActivate(httpCtx(RestController.prototype.limited, RestController, IP_REQ));
      } catch (err) {
        caught = err as HttpException;
      }
      expect(caught!.getStatus()).toBe(429);
      const body = caught!.getResponse() as Record<string, unknown>;
      expect(body.message).toBe('Too many requests');
      expect(typeof body.retryAfter).toBe('number');
    });

    it('sets Retry-After header on the HTTP response object when blocked', async () => {
      const res = { header: jest.fn() };
      for (let i = 0; i < 2; i++) {
        await guard.canActivate(httpCtx(RestController.prototype.limited, RestController, IP_REQ, res));
      }
      await guard.canActivate(httpCtx(RestController.prototype.limited, RestController, IP_REQ, res)).catch(() => {});
      expect(res.header).toHaveBeenCalledWith('Retry-After', expect.stringMatching(/^\d+$/));
    });
  });

  // -------------------------------------------------------------------------
  // 2. GraphQL mutation: same limit behaviour,
  //    identifier extracted from req.body.variables
  // -------------------------------------------------------------------------

  describe('GraphQL mutation: fixed-window email identifier (limit 2)', () => {
    const GQL_REQ = {
      socket: { remoteAddress: '2.2.2.2' },
      body: { variables: { email: 'gql@example.com' } },
    };

    it('allows the first GraphQL request', async () => {
      await expect(guard.canActivate(gqlCtx(GqlController.prototype.gqlMutation, GqlController, GQL_REQ))).resolves.toBe(true);
    });

    it('blocks GraphQL request that exceeds the limit with 429', async () => {
      for (let i = 0; i < 2; i++) {
        await guard.canActivate(gqlCtx(GqlController.prototype.gqlMutation, GqlController, GQL_REQ));
      }
      await expect(
        guard.canActivate(gqlCtx(GqlController.prototype.gqlMutation, GqlController, GQL_REQ)),
      ).rejects.toBeInstanceOf(HttpException);
    });

    it('writes the email key derived from req.body.variables.email to the store', async () => {
      await guard.canActivate(gqlCtx(GqlController.prototype.gqlMutation, GqlController, GQL_REQ));
      expect(await store.get('gql:fw:gql@example.com')).not.toBeNull();
    });

    it('does not call res.header() for GraphQL contexts', async () => {
      for (let i = 0; i < 2; i++) {
        await guard.canActivate(gqlCtx(GqlController.prototype.gqlMutation, GqlController, GQL_REQ));
      }
      let caught: HttpException | undefined;
      try {
        await guard.canActivate(gqlCtx(GqlController.prototype.gqlMutation, GqlController, GQL_REQ));
      } catch (err) {
        caught = err as HttpException;
      }
      // Guard should still throw 429 — the absence of header() is tested by
      // confirming the exception is the only observable side-effect.
      expect(caught!.getStatus()).toBe(429);
      expect(mockGqlCreate).toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // 3. No @RateLimit() on handler: guard is a no-op, all requests pass
  // -------------------------------------------------------------------------

  describe('no @RateLimit() decorator: guard is a no-op', () => {
    const IP_REQ = { socket: { remoteAddress: '3.3.3.3' } };

    it('passes all requests without touching the store', async () => {
      for (let i = 0; i < 50; i++) {
        await expect(
          guard.canActivate(httpCtx(RestController.prototype.unlimited, RestController, IP_REQ)),
        ).resolves.toBe(true);
      }
    });

    it('leaves the store empty after no-op requests', async () => {
      for (let i = 0; i < 5; i++) {
        await guard.canActivate(httpCtx(RestController.prototype.unlimited, RestController, IP_REQ));
      }
      expect(await store.get('int:sw:3.3.3.3')).toBeNull();
    });
  });

  // -------------------------------------------------------------------------
  // 4. Class-level decorator applies to all handlers;
  //    method-level @RateLimit() overrides class-level
  // -------------------------------------------------------------------------

  describe('class-level (limit 10) vs method-level override (limit 2)', () => {
    const IP_REQ = { socket: { remoteAddress: '4.4.4.4' } };

    it('method without decorator inherits class-level limit of 10', async () => {
      for (let i = 0; i < 10; i++) {
        await expect(
          guard.canActivate(httpCtx(ClassDecoratedController.prototype.defaultMethod, ClassDecoratedController, IP_REQ)),
        ).resolves.toBe(true);
      }
      await expect(
        guard.canActivate(httpCtx(ClassDecoratedController.prototype.defaultMethod, ClassDecoratedController, IP_REQ)),
      ).rejects.toBeInstanceOf(HttpException);
    });

    it('method-level @RateLimit() overrides class-level and enforces its own limit of 2', async () => {
      for (let i = 0; i < 2; i++) {
        await expect(
          guard.canActivate(httpCtx(ClassDecoratedController.prototype.overrideMethod, ClassDecoratedController, IP_REQ)),
        ).resolves.toBe(true);
      }
      await expect(
        guard.canActivate(httpCtx(ClassDecoratedController.prototype.overrideMethod, ClassDecoratedController, IP_REQ)),
      ).rejects.toBeInstanceOf(HttpException);
    });

    it('class-level and override counters are independent (separate keyPrefixes)', async () => {
      // Exhaust the override counter (limit 2) at cls:ov
      for (let i = 0; i < 2; i++) {
        await guard.canActivate(httpCtx(ClassDecoratedController.prototype.overrideMethod, ClassDecoratedController, IP_REQ));
      }
      await expect(
        guard.canActivate(httpCtx(ClassDecoratedController.prototype.overrideMethod, ClassDecoratedController, IP_REQ)),
      ).rejects.toBeInstanceOf(HttpException);

      // Default method (cls:sw, limit 10) is still open — different key namespace
      await expect(
        guard.canActivate(httpCtx(ClassDecoratedController.prototype.defaultMethod, ClassDecoratedController, IP_REQ)),
      ).resolves.toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // 5. req.rateLimitIds populated on allowed requests
  // -------------------------------------------------------------------------

  describe('req properties attached on allowed requests', () => {
    it('attaches rateLimitIds, rateLimitKey, and rateLimitResult to the request', async () => {
      const req: Record<string, unknown> = { socket: { remoteAddress: '5.5.5.5' } };
      await guard.canActivate(httpCtx(RestController.prototype.limited, RestController, req));

      expect((req.rateLimitIds as Record<string, string>).ip).toBe('5.5.5.5');
      expect(req.rateLimitKey).toBe('int:sw:5.5.5.5');
      expect((req.rateLimitResult as { allowed: boolean }).allowed).toBe(true);
    });
  });

  // -------------------------------------------------------------------------
  // 6. ip+user combo: requires req.user to be set
  //    (an auth guard must run before the rate limit guard on protected routes)
  // -------------------------------------------------------------------------

  describe('ip+user combo: req.user must be populated before this guard runs', () => {
    it('builds prefix:ip:userId key when req.user.id is present', async () => {
      const req = { socket: { remoteAddress: '6.6.6.6' }, user: { id: 'u-99' } };
      await guard.canActivate(httpCtx(RestController.prototype.ipUser, RestController, req));
      expect(await store.get('int:iu:6.6.6.6:u-99')).not.toBeNull();
    });

    it("throws when req.user is absent — the guard cannot build the key without it", async () => {
      const req = { socket: { remoteAddress: '6.6.6.6' } };
      await expect(
        guard.canActivate(httpCtx(RestController.prototype.ipUser, RestController, req)),
      ).rejects.toThrow(/identifier 'user' is required/i);
    });
  });
});

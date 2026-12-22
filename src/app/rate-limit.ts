import { type CanActivate, type ExecutionContext, HttpException, Inject, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { SERVICES, type Services } from './services.js';

/** Fixed-window counter per client key. In-process: with several API replicas the effective limit is per replica. */
export class FixedWindowLimiter {
  private readonly hits = new Map<string, { windowStart: number; n: number }>();
  constructor(private readonly limit: number, private readonly windowMs: number) {}

  remaining(key: string, nowMs: number): number {
    const e = this.hits.get(key);
    if (!e || nowMs - e.windowStart >= this.windowMs) return this.limit;
    return Math.max(0, this.limit - e.n);
  }

  resetSeconds(key: string, nowMs: number): number {
    const e = this.hits.get(key);
    if (!e) return Math.ceil(this.windowMs / 1000);
    return Math.max(0, Math.ceil((e.windowStart + this.windowMs - nowMs) / 1000));
  }

  /** Returns seconds to wait when over the limit, else 0. */
  take(key: string, nowMs: number): number {
    const e = this.hits.get(key);
    if (!e || nowMs - e.windowStart >= this.windowMs) {
      this.hits.set(key, { windowStart: nowMs, n: 1 });
      if (this.hits.size > 50_000) this.prune(nowMs);
      return 0;
    }
    if (e.n >= this.limit) return Math.ceil((e.windowStart + this.windowMs - nowMs) / 1000);
    e.n++;
    return 0;
  }

  private prune(nowMs: number): void {
    for (const [k, e] of this.hits) if (nowMs - e.windowStart >= this.windowMs) this.hits.delete(k);
  }
}

export const STRICT_RATE_LIMIT_KEY = 'strictRateLimit';
/** Marks a route for stricter rate limiting (issue #64). */
export const StrictRateLimit = () => SetMetadata(STRICT_RATE_LIMIT_KEY, true);

@Injectable()
export class RateLimitGuard implements CanActivate {
  private readonly strictLimiter: FixedWindowLimiter;
  private readonly anonymousLimiter: FixedWindowLimiter;
  private readonly roleLimiters: Map<string, FixedWindowLimiter>;
  
  constructor(
    @Inject(SERVICES) private readonly s: Services,
    @Inject(Reflector) private readonly reflector: Reflector,
  ) {
    this.roleLimiters = new Map([
      ['ADMIN', new FixedWindowLimiter(s.env.RATE_LIMIT_ADMIN_PER_MIN, 60_000)],
      ['ARBITER', new FixedWindowLimiter(s.env.RATE_LIMIT_ARBITER_PER_MIN, 60_000)],
      ['SUPPLIER', new FixedWindowLimiter(s.env.RATE_LIMIT_SUPPLIER_PER_MIN, 60_000)],
      ['TRADER', new FixedWindowLimiter(s.env.RATE_LIMIT_TRADER_PER_MIN, 60_000)],
    ]);
    // Stricter limit for auth endpoints (issue #64): 20 per minute by default
    const strictLimit = s.env.RATE_LIMIT_AUTH_PER_MIN ?? 20;
    this.strictLimiter = new FixedWindowLimiter(strictLimit, 60_000);
    this.anonymousLimiter = new FixedWindowLimiter(s.env.RATE_LIMIT_PER_MIN, 60_000);
  }
  
  canActivate(ctx: ExecutionContext): boolean {
    const http = ctx.switchToHttp();
    const req = http.getRequest<{ ip?: string; path?: string; user?: { roles?: string[] } }>();
    const res = http.getResponse<{ setHeader(name: string, value: number | string): void }>();
    // Liveness and readiness probes (#144) are exempt along with the original /health.
    if (/\/health(\/(live|ready))?$/.test(req.path ?? '')) return true;
    
    // Check if this route requires strict rate limiting (issue #64)
    const isStrict = this.reflector.getAllAndOverride<boolean>(STRICT_RATE_LIMIT_KEY, [ctx.getHandler(), ctx.getClass()]);
    const roles = req.user?.roles ?? [];
    const role = ['ADMIN', 'ARBITER', 'SUPPLIER', 'TRADER'].find((candidate) => roles.includes(candidate));
    const limiter = isStrict ? this.strictLimiter : (role ? this.roleLimiters.get(role)! : this.anonymousLimiter);
    const key = `${role ?? 'anonymous'}:${req.ip ?? 'unknown'}`;
    
    const now = this.s.now().getTime();
    const wait = limiter.take(key, now);
    const roleLimits: Record<string, number> = {
      ADMIN: this.s.env.RATE_LIMIT_ADMIN_PER_MIN,
      ARBITER: this.s.env.RATE_LIMIT_ARBITER_PER_MIN,
      SUPPLIER: this.s.env.RATE_LIMIT_SUPPLIER_PER_MIN,
      TRADER: this.s.env.RATE_LIMIT_TRADER_PER_MIN,
    };
    const limit = isStrict ? this.s.env.RATE_LIMIT_AUTH_PER_MIN : (role ? roleLimits[role]! : this.s.env.RATE_LIMIT_PER_MIN);
    res.setHeader('X-RateLimit-Limit', limit);
    res.setHeader('X-RateLimit-Remaining', limiter.remaining(key, now));
    res.setHeader('X-RateLimit-Reset', limiter.resetSeconds(key, now));
    if (wait > 0) throw new HttpException({ error: 'RATE_LIMITED', message: `Too many requests; retry in ${wait}s`, retryAfterSecs: wait }, 429);
    return true;
  }
}

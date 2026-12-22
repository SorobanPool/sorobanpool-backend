# Rate limiting

Rate limits protect the API from abusive clients. The implementation is a fixed-window counter keyed by client IP
(`FixedWindowLimiter` in `src/app/rate-limit.ts`). Counters are in-process: with multiple API replicas the effective
limit is per-replica, not per-deployment-wide.

## How the window works

Each IP gets a counter that resets at the start of each one-minute window. The first request in a window opens it.
Once the counter hits the limit, every subsequent request in the same window returns `429`. The counter is not
decremented by time-within-window; it resets atomically when `now - windowStart >= 60 000 ms`.

Counters are pruned when the in-process map exceeds 50 000 entries (expired windows are dropped). No external store
is needed; `REDIS_URL` is validated by the schema but rate-limit state is not written there today.

## Route table

Every route is covered by exactly one limit tier. The tier is set by the `@StrictRateLimit()` decorator on the
handler; routes without it use the standard tier.

| Route | Method | Auth required | Limit tier | Env var | Default |
|---|---|---|---|---|---|
| `/v1/health` | GET | no | **exempt** | — | — |
| `/v1/health/live` | GET | no | **exempt** | — | — |
| `/v1/health/ready` | GET | no | **exempt** | — | — |
| `/v1/auth/otp/request` | POST | no | **strict** | `RATE_LIMIT_AUTH_PER_MIN` | 20 |
| `/v1/auth/otp/verify` | POST | no | **strict** | `RATE_LIMIT_AUTH_PER_MIN` | 20 |
| `/v1/auth/passkey/login/options` | POST | no | **strict** | `RATE_LIMIT_AUTH_PER_MIN` | 20 |
| `/v1/auth/passkey/login/verify` | POST | no | **strict** | `RATE_LIMIT_AUTH_PER_MIN` | 20 |
| All other `/v1/*` routes | any | varies | **role tier** | role env var | see below |

Authenticated requests use the highest applicable role tier: ADMIN (600), ARBITER (400), SUPPLIER (300), or TRADER
(200). Anonymous and otherwise unclassified requests use `RATE_LIMIT_PER_MIN` (300). The active limit is returned in
`X-RateLimit-Limit`, with `X-RateLimit-Remaining` and `X-RateLimit-Reset`. Configure the tiers with
`RATE_LIMIT_ADMIN_PER_MIN`, `RATE_LIMIT_ARBITER_PER_MIN`, `RATE_LIMIT_SUPPLIER_PER_MIN`, and
`RATE_LIMIT_TRADER_PER_MIN`.

The `@StrictRateLimit()` decorator is applied in `src/app/auth.controller.ts` (OTP routes) and
`src/app/passkey.controller.ts` (passkey login routes). The guard (`RateLimitGuard`) checks the route's metadata
at request time and picks the matching limiter.

## OTP-specific limits

`POST /auth/otp/request` has an additional per-phone layer enforced by `OtpService`
(`src/auth/otp.service.ts`), independent of the IP-based guard:

| Check | Trigger | Error code | Status | Env var | Default |
|---|---|---|---|---|---|
| Resend cooldown | Second request within cooldown window | `OTP_COOLDOWN` | 429 | `OTP_RESEND_COOLDOWN_SECONDS` | 30 s |
| Hourly limit | More than N requests in a rolling hour | `OTP_RATE_LIMITED` | 429 | `OTP_HOURLY_LIMIT` | 5 |
| 15-min window | More than 3 requests in 15 minutes | `OTP_RATE_LIMITED` | 429 | (constant) | 3 / 15 min |

The 15-minute window (3 requests per 15 minutes) is a fixed constant kept for backwards compatibility alongside the
configurable hourly limit. `POST /auth/otp/verify` enforces `OTP_MAX_ATTEMPTS` (default 5) wrong-attempt lockout on
the challenge; after that the challenge is invalidated and the user must request a new code.

## Env vars

| Variable | Default | Description |
|---|---|---|
| `RATE_LIMIT_PER_MIN` | `300` | Standard limit: requests per IP per minute for all non-exempt, non-strict routes. |
| `RATE_LIMIT_AUTH_PER_MIN` | `20` | Strict limit: requests per IP per minute for auth and passkey-login routes. |
| `OTP_RESEND_COOLDOWN_SECONDS` | `30` | Minimum seconds between OTP requests for the same phone number. |
| `OTP_HOURLY_LIMIT` | `5` | Maximum OTP requests per phone per hour. |
| `OTP_MAX_ATTEMPTS` | `5` | Wrong-code attempts before the challenge is invalidated (user must re-request). |

## 429 response shape

All rate-limit 429s share the same body shape:

```json
{
  "error": "RATE_LIMITED",
  "message": "Too many requests; retry in 42s",
  "retryAfterSecs": 42,
  "requestId": "01HZ..."
}
```

OTP-specific errors use their own codes:

```json
{
  "error": "OTP_COOLDOWN",
  "message": "Wait before requesting another code",
  "retryAfterSecs": 18,
  "requestId": "01HZ..."
}
```

```json
{
  "error": "OTP_RATE_LIMITED",
  "message": "Too many codes requested. Try again later",
  "retryAfterSecs": 3600,
  "requestId": "01HZ..."
}
```

Every `retryAfterSecs` value is also sent as a `Retry-After: <seconds>` HTTP header on OTP responses.
The IP-based guard (`RATE_LIMITED`) throws an `HttpException` directly, which does not go through
`ApiExceptionFilter`'s `Retry-After` header path; clients should read `retryAfterSecs` from the body.

## Client handling

Branch on `error`, not on `message` (messages may be reworded). Recommended logic:

```typescript
async function apiCall(url: string, options?: RequestInit): Promise<Response> {
  const res = await fetch(url, options);
  if (res.status === 429) {
    const body = await res.json();
    const wait = body.retryAfterSecs ?? Number(res.headers.get('Retry-After')) ?? 60;
    await new Promise((r) => setTimeout(r, wait * 1000));
    return fetch(url, options); // one automatic retry
  }
  return res;
}
```

For OTP flows, check `body.error`:

- `OTP_COOLDOWN` — show a countdown; do not retry automatically.
- `OTP_RATE_LIMITED` — show a "try again in an hour" message; `retryAfterSecs` is the full hour window.
- `RATE_LIMITED` — generic back-off, usually a client bug (too many rapid requests).

## Tuning

**Raise the standard limit** when legitimate API consumers (mobile app, server-to-server integrations) hit 429 at
normal traffic volumes. Each API replica applies its own counter, so the effective ceiling across N replicas is
`N × RATE_LIMIT_PER_MIN`. Scale replicas before raising the limit.

```bash
RATE_LIMIT_PER_MIN=600   # double the standard limit per replica
```

**Lower the auth limit** to tighten credential-stuffing defences. Values below 5 will block legitimate users on
slow mobile networks who retry after a timeout.

```bash
RATE_LIMIT_AUTH_PER_MIN=10
```

**OTP cooldown** trades user experience against SMS cost. 30 seconds is usually enough to prevent accidental double
taps without frustrating users who genuinely need a resend.

```bash
OTP_RESEND_COOLDOWN_SECONDS=60   # stricter: one resend per minute
OTP_HOURLY_LIMIT=3               # stricter: three codes per hour
```

**Behind a proxy**: Express trusts `X-Forwarded-For` only when `trust proxy` is set. Without it, all requests
arrive with the proxy's IP and the limiter treats them as one client. Set `trust proxy` in `src/main.ts` or the
equivalent platform configuration so the real client IP is extracted.

## Limitations

- **In-process only**: each API replica has its own counters. A client hitting two replicas gets twice the limit.
  For strict per-deployment limits, replace `FixedWindowLimiter` with a Redis-backed counter using `REDIS_URL`.
- **IP-based**: shared NAT or proxies can aggregate many users under one IP, causing legitimate users to be blocked
  when one abusive client on the same network exhausts the window.
- **Fixed window**: a client can send 2× the limit in a short burst by exhausting one window and immediately starting
  the next. A sliding-window or token-bucket counter removes this edge.

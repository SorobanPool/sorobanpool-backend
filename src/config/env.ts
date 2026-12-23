import { z } from 'zod';

const bool = z.enum(['true', 'false']).transform((v) => v === 'true');
const rpcUrlList = z.string().refine((value) => {
  const urls = value.split(',').map((url) => url.trim());
  return urls.length > 0
    && urls.every((url) => z.string().url().safeParse(url).success)
    && new Set(urls).size === urls.length;
}, 'must be a comma-separated list of distinct endpoint URLs');

/** Default for the indexer lag alert and the degraded /health signal (#85). */
export const DEFAULT_INDEXER_LAG_ALERT_LEDGERS = 20;

/** Bounds for one indexer poll and its RPC retries (#87). */
export const DEFAULT_INDEXER_BATCH_LEDGERS = 1000;
export const DEFAULT_INDEXER_BATCH_MIN_LEDGERS = 100;
export const DEFAULT_INDEXER_BATCH_TARGET_MS = 5000;
export const DEFAULT_INDEXER_EVENT_PAGE_SIZE = 200;
export const DEFAULT_INDEXER_EVENT_MAX_PAGES = 50;
export const DEFAULT_INDEXER_RETRIES = 3;
export const DEFAULT_INDEXER_RETRY_BASE_MS = 200;
export const DEFAULT_INDEXER_RETRY_MAX_MS = 10_000;
export const DEFAULT_INDEXER_RETRY_JITTER = 0.2;
export const DEFAULT_INDEXER_PROGRESS_LOG_LEDGERS = 1000;
/** Raw ChainEvents for final pools are dropped after this many days (#90). */
export const DEFAULT_CHAIN_EVENT_RETENTION_DAYS = 180;
export const DEFAULT_DB_POOL_MAX = 10;
export const DEFAULT_SLOW_QUERY_THRESHOLD_MS = 1_000;

export const envSchema = z.object({
  ROLE: z.enum(['api', 'worker', 'indexer']).default('api'),
  PORT: z.coerce.number().int().default(3000),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.string().min(1),
  /** Maximum PostgreSQL connections per process. */
  DB_POOL_MAX: z.coerce.number().int().positive().default(DEFAULT_DB_POOL_MAX),
  /** Log query shapes exceeding this duration; parameters are never logged. */
  SLOW_QUERY_THRESHOLD_MS: z.coerce.number().int().positive().default(DEFAULT_SLOW_QUERY_THRESHOLD_MS),
  /**
   * Optional read replica for public GET endpoints. When set, catalog and pool list/detail reads are routed here;
   * the primary is used for writes and authenticated reads. Falls back to the primary on connection failure.
   * Leave unset (or empty) to use the primary for all reads.
   */
  DATABASE_REPLICA_URL: z.string().default(''),
  REDIS_URL: z.string().min(1),
  S3_ENDPOINT: z.string().url(),
  S3_BUCKET_PUBLIC: z.string().min(1),
  S3_BUCKET_EVIDENCE: z.string().min(1),
  S3_ACCESS_KEY_REF: z.string().min(1),
  S3_SECRET_KEY_REF: z.string().min(1),
  JWT_SECRET: z.string().min(32),
  JWT_SECRET_PREVIOUS: z.string().default(''),
  JWT_REFRESH_SECRET: z.string().min(32),
  OTP_HMAC_SECRET: z.string().min(32),
  ENCRYPTION_KEY_ID: z.string().min(1),
  STELLAR_NETWORK: z.enum(['local', 'testnet', 'mainnet']).default('testnet'),
  RPC_URL: rpcUrlList,
  HORIZON_URL: z.string().url(),
  NETWORK_PASSPHRASE: z.string().min(1),
  DEPLOYMENTS_FILE: z.string().default('deployments/testnet.json'),
  SPONSOR_SECRET_REF: z.string().min(1),
  ATTESTOR_SECRET_REF: z.string().min(1),
  KYC_PROVIDER: z.string().default('sandbox'),
  KYC_API_KEY_REF: z.string().default(''),
  SMS_PROVIDER: z.string().default('console'),
  SMS_API_KEY_REF: z.string().default(''),
  WHATSAPP_API_KEY_REF: z.string().default(''),
  ANCHOR_DOMAIN: z.string().default(''),
  ANCHOR_WEBHOOK_SECRET_REF: z.string().default(''),
  ANCHOR_WEBHOOK_SECRET_PREVIOUS_REF: z.string().default(''),
  WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS: z.coerce.number().int().positive().max(3600).default(300),
  FX_SOURCES: z.string().default(''),
  WEBAUTHN_RP_ID: z.string().min(1),
  WEBAUTHN_ORIGIN: z.string().url(),
  PUBLIC_APP_URL: z.string().url(),
  SENTRY_DSN: z.string().default(''),
  OTEL_EXPORTER_OTLP_ENDPOINT: z.string().default(''),
  MAINNET_ENABLED: bool.default(false),
  FEATURE_POOL_DISCOVERY_V2: bool.default(false),
  FEATURE_RISK_SCORING_V2: bool.default(false),
  /** Dev only: return the OTP in the API response. Refused in production. */
  OTP_DEV_ECHO: bool.default(false),
  /** Dev only: phones that receive ADMIN / ARBITER on first login. Refused in production. */
  BOOTSTRAP_ADMIN_PHONES: z.string().default(''),
  BOOTSTRAP_ARBITER_PHONES: z.string().default(''),
  INDEXER_EMBEDDED: bool.default(false),
  METRICS_TOKEN: z.string().min(16).optional(),
  RATE_LIMIT_PER_MIN: z.coerce.number().int().positive().default(300),
  RATE_LIMIT_AUTH_PER_MIN: z.coerce.number().int().positive().default(20),
  RATE_LIMIT_ADMIN_PER_MIN: z.coerce.number().int().positive().default(600),
  RATE_LIMIT_ARBITER_PER_MIN: z.coerce.number().int().positive().default(400),
  RATE_LIMIT_SUPPLIER_PER_MIN: z.coerce.number().int().positive().default(300),
  RATE_LIMIT_TRADER_PER_MIN: z.coerce.number().int().positive().default(200),
  OFFER_MAX_TIERS: z.coerce.number().int().positive().default(5),
  SPONSOR_MIN_XLM: z.coerce.number().positive().default(100),
  SPONSOR_MIN_RUNWAY_DAYS: z.coerce.number().positive().default(7),
  KEEPER_EMBEDDED: bool.default(false),
  OBJECT_STORE: z.enum(['local', 's3']).default('local'),
  /** Uploads are scanned before they are stored. `disabled` is refused in production (#41). */
  MALWARE_SCANNER: z.enum(['clamav', 'disabled']).default('disabled'),
  CLAMAV_HOST: z.string().default('127.0.0.1'),
  CLAMAV_PORT: z.coerce.number().int().positive().default(3310),
  S3_REGION: z.string().default('auto'),
  EVIDENCE_DIR: z.string().default('.evidence'),
  /** Comma separated NGN-per-USD rates used by the static FX provider (testnet/dev). */
  FX_STATIC: z.string().default('1500,1505'),
  /** First ledger for a fresh indexer. Unset = the oldest ledger the RPC still retains (see Indexer StartLedger). */
  /** registry.attest calls allowed per UTC day (brief 7.8 attestor daily cap); alerts at 80%. */
  ATTESTOR_DAILY_CAP: z.coerce.number().int().positive().default(500),
  /** Spike alert when today's attestations exceed this multiple of the trailing 7-day daily average (#130). */
  ATTESTOR_SPIKE_MULTIPLE: z.coerce.number().min(1).max(100).default(3),
  INDEXER_START_LEDGER: z.coerce.number().int().positive().optional(),
  /** Ledgers behind the RPC tip at which the indexer alert fires and /health reports `indexer: degraded` (#85). */
  INDEXER_LAG_ALERT_LEDGERS: z.coerce.number().int().positive().default(DEFAULT_INDEXER_LAG_ALERT_LEDGERS),
  /** Maximum ledgers scanned by one adaptive indexer tick (#87). */
  INDEXER_BATCH_LEDGERS: z.coerce.number().int().positive().default(DEFAULT_INDEXER_BATCH_LEDGERS),
  /** Minimum ledgers scanned by one adaptive indexer tick. */
  INDEXER_BATCH_MIN_LEDGERS: z.coerce.number().int().positive().default(DEFAULT_INDEXER_BATCH_MIN_LEDGERS),
  /** Target RPC response time for adaptive indexer batches. */
  INDEXER_BATCH_TARGET_MS: z.coerce.number().int().positive().default(DEFAULT_INDEXER_BATCH_TARGET_MS),
  /** Events requested per RPC getEvents page; the RPC caps this at 200 (#87). */
  INDEXER_EVENT_PAGE_SIZE: z.coerce.number().int().min(1).max(200).default(DEFAULT_INDEXER_EVENT_PAGE_SIZE),
  /** Hard cap on RPC pages per getEvents call, so a hot ledger range cannot exhaust memory (#87). */
  INDEXER_EVENT_MAX_PAGES: z.coerce.number().int().positive().default(DEFAULT_INDEXER_EVENT_MAX_PAGES),
  /** Extra attempts after a failed RPC call; backoff doubles between them (#87). */
  INDEXER_RETRIES: z.coerce.number().int().nonnegative().default(DEFAULT_INDEXER_RETRIES),
  /** First retry delay in ms; doubles up to INDEXER_RETRY_MAX_MS (#87). */
  INDEXER_RETRY_BASE_MS: z.coerce.number().int().positive().default(DEFAULT_INDEXER_RETRY_BASE_MS),
  /** Upper bound for a single backoff delay in ms (#87). */
  INDEXER_RETRY_MAX_MS: z.coerce.number().int().positive().default(DEFAULT_INDEXER_RETRY_MAX_MS),
  /** Symmetric jitter fraction (0..1) applied to each backoff delay (#87). */
  INDEXER_RETRY_JITTER: z.coerce.number().min(0).max(1).default(DEFAULT_INDEXER_RETRY_JITTER),
  /** Emit a progress log each time the cursor crosses a multiple of this many ledgers (#87). */
  INDEXER_PROGRESS_LOG_LEDGERS: z.coerce.number().int().positive().default(DEFAULT_INDEXER_PROGRESS_LOG_LEDGERS),
  /** Max JSON request body (body-parser syntax, e.g. "100kb"); larger bodies get a 413 (#171). */
  JSON_BODY_LIMIT: z.string().min(1).default('100kb'),
  /** Max raw upload body for media and evidence (image/*, video/mp4, application/pdf) (#171). */
  UPLOAD_BODY_LIMIT: z.string().min(1).default('16mb'),
  /** Seconds a cached public pool preview stays fresh before it is rebuilt (#75). */
  POOL_PREVIEW_CACHE_TTL_SECONDS: z.coerce.number().int().positive().default(5),
  /** Maximum number of cached public pool previews per API process (#75). */
  POOL_PREVIEW_CACHE_MAX_ENTRIES: z.coerce.number().int().positive().default(1000),
  /** Milliseconds an identical prepare call reuses its pre-flight simulation; 0 disables the cache (#264). */
  SIM_CACHE_TTL_MS: z.coerce.number().int().min(0).default(3000),
  /** Ledgers per simulation cache window; a new window always re-simulates (#264). */
  SIM_CACHE_LEDGER_WINDOW: z.coerce.number().int().positive().default(1),
  /** Maximum cached pre-flight simulations per API process (#264). */
  SIM_CACHE_MAX_ENTRIES: z.coerce.number().int().positive().default(500),
  /** Refuse to start when the contract artifacts list an event the decoder does not know (#261). */
  EVENT_REGISTRY_STRICT: bool.default(false),
  /** Max member share of a pool in basis points, used by the commit pre-check (#78). */
  COMMIT_MAX_MEMBER_SHARE_BP: z.coerce.number().int().min(1).max(10_000).default(5000),
  /** Max listed members per pool, used by the commit pre-check (#78). */
  COMMIT_MAX_MEMBERS_PER_POOL: z.coerce.number().int().positive().default(200),
  /** Comma-separated stroops caps for trader tiers 0, 1 and 2, used by the commit pre-check (#78). */
  COMMIT_TRADER_TIER_CAPS_STROOPS: z.string().regex(/^\d+(,\d+){2}$/).default('500000000,5000000000,25000000000'),
  /** JSON GET responses at or above this size are compressed (brotli, else gzip) (#174). */
  COMPRESSION_THRESHOLD_BYTES: z.coerce.number().int().nonnegative().default(1024),
  /** Idempotency keys older than this are deleted by the maintenance job (#173). */
  IDEMPOTENCY_RETENTION_DAYS: z.coerce.number().positive().default(7),
  /** Raw ChainEvents for final pools older than this are pruned in bounded batches (#90). */
  CHAIN_EVENT_RETENTION_DAYS: z.coerce.number().positive().default(DEFAULT_CHAIN_EVENT_RETENTION_DAYS),
  /** Minutes before a pending two-person admin action expires. */
  ADMIN_ACTION_EXPIRY_MINUTES: z.coerce.number().int().min(1).max(10_080).default(30),
  /** Minutes before a pending anchor transfer is marked as expired. */
  ANCHOR_TRANSFER_EXPIRY_MINUTES: z.coerce.number().int().min(1).default(1440), // 24 hours default
  /** Minimum seconds between OTP requests for the same phone number. */
  OTP_RESEND_COOLDOWN_SECONDS: z.coerce.number().int().nonnegative().default(30),
  /** Maximum OTP requests allowed per phone per hour. */
  OTP_HOURLY_LIMIT: z.coerce.number().int().positive().default(5),
  /** Maximum wrong OTP attempts before invalidating the challenge. */
  OTP_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
  /** When true, keeper logs intended actions without submitting transactions (#275). */
  KEEPER_DRY_RUN: z.coerce.boolean().default(false),
});

export type Env = z.infer<typeof envSchema>;

function issueMessage(issue: z.ZodIssue): string {
  // Never include received values; they may be secrets.
  if (issue.code === 'invalid_type' && issue.input === undefined) return 'is required';
  return issue.message;
}

/** Fails fast with every problem listed; values are never echoed (some are secrets). */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => {
      const path = i.path.join('.') || '(root)';
      return `  - ${path}: ${issueMessage(i)}`;
    });
    throw new Error(`Invalid environment (${lines.length} issue${lines.length === 1 ? '' : 's'}):\n${lines.join('\n')}`);
  }
  const d = parsed.data;
  if (d.INDEXER_BATCH_MIN_LEDGERS > d.INDEXER_BATCH_LEDGERS) {
    throw new Error('Invalid environment: INDEXER_BATCH_MIN_LEDGERS must not exceed INDEXER_BATCH_LEDGERS');
  }
  if (d.NODE_ENV === 'production' && (d.OTP_DEV_ECHO || d.BOOTSTRAP_ADMIN_PHONES || d.BOOTSTRAP_ARBITER_PHONES)) {
    throw new Error('OTP_DEV_ECHO and BOOTSTRAP_*_PHONES are development-only and are refused when NODE_ENV=production');
  }
  if (parsed.data.STELLAR_NETWORK === 'mainnet' && !parsed.data.MAINNET_ENABLED) {
    throw new Error('STELLAR_NETWORK=mainnet requires MAINNET_ENABLED=true (testnet only until the audit is complete)');
  }
  return parsed.data;
}

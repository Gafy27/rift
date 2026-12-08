import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

// Server-side configuration. Read lazily so `next build` works without secrets.
// Nothing in this file is ever sent to a client.
const envSchema = z.object({
  /** Neon Postgres connection string for the Rift app tables. */
  DATABASE_URL: z.string().min(1),
  /** Base URL of the lakeFS API, e.g. https://lakefs.internal:8000 (private network only). */
  LAKEFS_ENDPOINT: z.url(),
  /** lakeFS admin credentials. Held by the API only, never by clients. */
  LAKEFS_ACCESS_KEY_ID: z.string().min(1),
  LAKEFS_SECRET_ACCESS_KEY: z.string().min(1),
  /** This API's public address, for example https://api.rift.gripe. The Google redirect URI is built from it. Never taken from a request. */
  RIFT_PUBLIC_URL: z.url(),
  /** Google OAuth client. The redirect URI is {RIFT_PUBLIC_URL}/v1/auth/browser/google/callback. */
  GOOGLE_CLIENT_ID: z.string().min(1),
  GOOGLE_CLIENT_SECRET: z.string().min(1),
  /** Mail over SMTP, for the 6-digit sign-in code. Production uses Resend's relay. */
  SMTP_HOST: z.string().min(1),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535),
  SMTP_USER: z.string().min(1),
  SMTP_PASS: z.string().min(1),
  /** Sender address. Its domain must be verified with the mail provider. */
  MAIL_FROM: z.string().min(1),
  /** The one dedicated S3 bucket. Workspaces live under s3://<bucket>/<slug>/. */
  RIFT_S3_BUCKET: z.string().min(3),
  /** Presigned URL lifetime in seconds. Spec: 5 minutes. */
  RIFT_PRESIGN_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(300),
  /**
   * Postgres pool and limits (lib/db.ts). A database call that cannot finish fails inside these limits; it does not
   * wait forever. The statement timeout must be longer than RIFT_LAKEFS_TIMEOUT_MS, because a staging lock can wait
   * on a lakeFS call that is still running, and that wait counts toward the statement.
   */
  RIFT_DB_POOL_MAX: z.coerce.number().int().min(1).default(5),
  RIFT_DB_IDLE_TIMEOUT_SECONDS: z.coerce.number().int().min(1).default(20),
  RIFT_DB_CONNECT_TIMEOUT_SECONDS: z.coerce.number().int().min(1).default(10),
  /** Longest wait for a free pool connection before the call fails. */
  RIFT_DB_QUEUE_TIMEOUT_SECONDS: z.coerce.number().int().min(1).default(10),
  /** Client side: a query still unanswered after this many seconds is cancelled. Keep it above the statement timeout. */
  RIFT_DB_QUERY_TIMEOUT_SECONDS: z.coerce.number().int().min(1).default(45),
  /** Server side: a statement that runs longer than this is cancelled. */
  RIFT_DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(1).default(30_000),
  /** Server side: a connection left idle inside an open transaction for longer than this is closed by the server. */
  RIFT_DB_IDLE_TX_TIMEOUT_MS: z.coerce.number().int().min(1).default(15_000),
  /** A call to lakeFS that has not answered after this many milliseconds fails. */
  RIFT_LAKEFS_TIMEOUT_MS: z.coerce.number().int().min(1).default(20_000),
  /** grep budgets, per request (P2.6 D5). Each can be overridden; the defaults are the spec's. */
  RIFT_GREP_SCAN_BYTES: z.coerce.number().int().min(1).default(256 * 1024 * 1024),
  RIFT_GREP_FILE_BYTES: z.coerce.number().int().min(1).default(4 * 1024 * 1024),
  RIFT_GREP_MAX_MATCHES: z.coerce.number().int().min(1).default(1000),
  RIFT_GREP_TIMEOUT_MS: z.coerce.number().int().min(1).default(20_000),
  /** A file with a NUL byte in this many leading bytes is binary: skipped, counted, never printed. */
  RIFT_GREP_BINARY_PROBE_BYTES: z.coerce.number().int().min(1).default(8192),
  /** Operator secret for POST /v1/workspaces. Unset means that endpoint refuses every request. */
  RIFT_BOOTSTRAP_SECRET: z.string().min(16).optional(),
});

export type Env = z.infer<typeof envSchema>;

let cached: Env | undefined;

const ROOT_ENV_KEYS = [
  'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET',
  'SMTP_HOST',
  'SMTP_PORT',
  'SMTP_USER',
  'SMTP_PASS',
  'MAIL_FROM',
] as const;

/** Keys that live in the repo-root .env when the API process was not given them. Values already set win. */
function extrasFromRootEnv(): Record<string, string> {
  if (ROOT_ENV_KEYS.every((name) => process.env[name])) return {};
  const candidates = [
    join(process.cwd(), '.env'),
    join(process.cwd(), '../../.env'),
    join(dirname(fileURLToPath(import.meta.url)), '../../../.env'),
  ];
  const path = candidates.find((candidate) => existsSync(candidate));
  if (!path) return {};
  const found: Record<string, string> = {};
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const name = trimmed.slice(0, eq).replace(/^export\s+/, '');
    if (!ROOT_ENV_KEYS.includes(name as (typeof ROOT_ENV_KEYS)[number])) continue;
    if (process.env[name]) continue;
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    found[name] = value;
  }
  return found;
}

export function env(): Env {
  if (!cached) {
    const parsed = envSchema.safeParse({ ...extrasFromRootEnv(), ...process.env });
    if (!parsed.success) {
      const names = parsed.error.issues.map((i) => i.path.join('.')).join(', ');
      throw new Error(`Rift API is misconfigured. Missing or invalid environment variables: ${names}`);
    }
    cached = parsed.data;
  }
  return cached;
}

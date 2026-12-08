import { createHash, randomBytes, randomInt } from 'node:crypto';
import { z } from 'zod';

// Tokens are a prefix and 43 base62 characters (32 random bytes). The server stores only the SHA-256 of a token.
//   rk_   agent key: an agent's key, for every space the agent is a member of. It opens sessions, rotates itself, and renews its own expiry.
//   rst_  session token: a short-lived token for the file routes, minted from an rk_. It works in the agent's spaces only.
//   rak_  access token: a person's 12-hour sign-in, sent to the account routes and the file routes.
//   rrt_  refresh token: a person's sign-in, kept on the machine, used only to get a new access token.

export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;
const MINUTE_S = 60;
const DAY_S = 24 * 60 * MINUTE_S;

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const BODY_LENGTH = 43; // ceil(256 / log2(62))
const BODY_PATTERN = /^[0-9A-Za-z]{43}$/;

export function toBase62(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = '';
  while (n > 0n) {
    out = BASE62[Number(n % 62n)] + out;
    n /= 62n;
  }
  return out.padStart(BODY_LENGTH, '0');
}

function tokenFormat(prefix: string) {
  return {
    prefix,
    generate: (): string => prefix + toBase62(randomBytes(32)),
    isWellFormed: (token: string): boolean => token.startsWith(prefix) && BODY_PATTERN.test(token.slice(prefix.length)),
  };
}

const SPACE_KEY = tokenFormat('rk_');
const SESSION_TOKEN = tokenFormat('rst_');
const ACCESS_TOKEN = tokenFormat('rak_');
const REFRESH_TOKEN = tokenFormat('rrt_');

export const generateKey = SPACE_KEY.generate;
export const isWellFormedKey = SPACE_KEY.isWellFormed;

export const generateSessionToken = SESSION_TOKEN.generate;
export const isWellFormedSessionToken = SESSION_TOKEN.isWellFormed;

export const ACCESS_TOKEN_PREFIX = ACCESS_TOKEN.prefix;
export const generateAccessToken = ACCESS_TOKEN.generate;
export const isWellFormedAccessToken = ACCESS_TOKEN.isWellFormed;

export const REFRESH_TOKEN_PREFIX = REFRESH_TOKEN.prefix;
export const generateRefreshToken = REFRESH_TOKEN.generate;
export const isWellFormedRefreshToken = REFRESH_TOKEN.isWellFormed;

export function hashKey(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

/** Presents a key for logs and CLI output without revealing it. */
export function maskKey(token: string): string {
  return token.length > 10 ? `${token.slice(0, 6)}…${token.slice(-4)}` : '***';
}

/** An access token is valid this long. The refresh token that minted it lasts as long as the browser session. */
export const ACCESS_TOKEN_HOURS = 12;
export const ACCESS_TOKEN_SECONDS = ACCESS_TOKEN_HOURS * 60 * 60;

/**
 * Lifetimes of agent keys and session tokens, in one place. Every file reads these numbers from here; none repeats them.
 * Days and seconds, as named. A new key is the default or the maximum. Rotation copies that lifetime onto the new
 * secret. Renewal moves the same key's expiry and keeps the secret.
 */
export const keyPolicy = z
  .object({
    /** The lifetime of a new agent key when the request names none. Also one of the two lifetimes create and renew accept. */
    agentKeyDefaultDays: z.number().int().positive().default(30),
    /** The other lifetime create and renew accept. */
    agentKeyMaxDays: z.number().int().positive().default(90),
    /** How long a session token (rst_) works after it is minted. */
    sessionSeconds: z.number().int().positive().default(30 * MINUTE_S),
    /** The CLI renews a session this long before it ends. */
    sessionRenewSeconds: z.number().int().positive().default(5 * MINUTE_S),
    /** After a rotation, the replaced key still opens sessions for this long. Presenting it later revokes its family. */
    rotationOverlapSeconds: z.number().int().positive().default(5 * MINUTE_S),
  })
  .parse({});

/** The lifetime of an agent key, in seconds: the requested one, or the default. */
export function agentKeyLifetimeSeconds(requested?: number): number {
  return requested ?? keyPolicy.agentKeyDefaultDays * DAY_S;
}

/** The most seconds an agent key may be given. */
export const agentKeyMaxSeconds = keyPolicy.agentKeyMaxDays * DAY_S;

/** The only lifetimes create and renew accept, in seconds. */
export const agentKeyLifetimeChoices: readonly number[] = [
  ...new Set([keyPolicy.agentKeyDefaultDays, keyPolicy.agentKeyMaxDays].map((days) => days * DAY_S)),
];

// Browser sign-in. The CLI sends the person to a page. The page sends them to Google, or emails a 6-digit code when
// they have no Google account. Either way, a one-time handoff is given to the CLI's loopback listener. Only a
// SHA-256 digest of the emailed code and of the handoff is stored.
/** How long an emailed sign-in code stays valid. */
export const LOGIN_CODE_TTL_MINUTES = 10;
/** How long the handoff given to the CLI stays valid. */
export const LOGIN_HANDOFF_TTL_SECONDS = 120;
/** Emailed codes one address may request per window. */
export const LOGIN_REQUESTS_PER_WINDOW = 5;
export const LOGIN_WINDOW_MINUTES = 15;
/**
 * After one confirmed sign-in, the browser keeps a session for this long. Its refresh tokens expire with it, so the
 * person signs in again through the browser after this many days.
 */
export const BROWSER_SESSION_DAYS = 30;
/** Cookie that carries the browser session. Only the API reads it, and only on the sign-in paths. */
export const BROWSER_SESSION_COOKIE = 'rift_session';
/** Path the CLI listens on, on 127.0.0.1 or localhost. */
export const LOOPBACK_CALLBACK_PATH = '/callback';

/** A random URL-safe token: the browser session, or the one-time handoff given to the CLI. */
export function generateLoginToken(): string {
  return randomBytes(32).toString('base64url');
}

/** A 6-digit sign-in code. The server stores only its hash. */
export function generateSignInCode(): string {
  return randomInt(0, 1_000_000).toString().padStart(6, '0');
}

export function hashLoginToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

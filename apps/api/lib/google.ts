import { createPublicKey, createVerify } from 'node:crypto';
import { env } from './env';
import { HttpError, unauthorized } from './http';

// Google's authorization-code flow for browser sign-in. The code is exchanged here, server-side, and the ID token
// is checked against Google's published keys. Nothing from Google is logged: the code, the token and the secret
// stay in memory.

const INVALID = 'Google did not complete the sign-in; start the sign-in again from the terminal';
const AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const CERTS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com']);

export interface GoogleCerts {
  keys: Array<JsonWebKey & { kid?: string }>;
}

/** The redirect URI registered on the Google client: {RIFT_PUBLIC_URL}/v1/auth/browser/google/callback. */
export function googleRedirectUri(): string {
  return new URL('/v1/auth/browser/google/callback', env().RIFT_PUBLIC_URL).toString();
}

/** Where the browser goes when the person clicks Continue with Google. `nonce` is the OAuth state. */
export function googleAuthorizeUrl(nonce: string): string {
  const url = new URL(AUTHORIZE_URL);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', env().GOOGLE_CLIENT_ID);
  url.searchParams.set('redirect_uri', googleRedirectUri());
  url.searchParams.set('scope', 'openid email');
  url.searchParams.set('state', nonce);
  return url.toString();
}

/**
 * The verified email, lowercased. Rejects a token whose signature, issuer, audience, expiry or email_verified
 * claim is wrong. `aud` must be this API's Google client id.
 */
export function emailFromIdToken(idToken: string, certs: GoogleCerts, clientId: string, now = Date.now()): string {
  const parts = idToken.split('.');
  if (parts.length !== 3) throw unauthorized(INVALID);
  const [h, p, sig] = parts as [string, string, string];
  let header: { alg?: string; kid?: string };
  let payload: { iss?: string; aud?: string; exp?: number; email?: string; email_verified?: boolean };
  try {
    header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
    payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
  } catch {
    throw unauthorized(INVALID);
  }
  if (header.alg !== 'RS256' || typeof header.kid !== 'string') throw unauthorized(INVALID);
  const jwk = certs.keys.find((key) => key.kid === header.kid);
  if (!jwk) throw unauthorized(INVALID);
  let signed = false;
  try {
    const verifier = createVerify('RSA-SHA256');
    verifier.update(`${h}.${p}`);
    signed = verifier.verify(createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(sig, 'base64url'));
  } catch {
    throw unauthorized(INVALID);
  }
  if (!signed) throw unauthorized(INVALID);
  if (typeof payload.iss !== 'string' || !ISSUERS.has(payload.iss)) throw unauthorized(INVALID);
  if (payload.aud !== clientId) throw unauthorized(INVALID);
  if (typeof payload.exp !== 'number' || payload.exp * 1000 <= now) throw unauthorized(INVALID);
  if (payload.email_verified !== true || typeof payload.email !== 'string') throw unauthorized(INVALID);
  const email = payload.email.trim().toLowerCase();
  if (!email.includes('@')) throw unauthorized(INVALID);
  return email;
}

/** Exchanges the authorization code, then verifies the ID token. Returns the verified email. */
export async function googleEmailFromCode(code: string): Promise<string> {
  try {
    const config = env();
    const body = new URLSearchParams({
      code,
      client_id: config.GOOGLE_CLIENT_ID,
      client_secret: config.GOOGLE_CLIENT_SECRET,
      redirect_uri: googleRedirectUri(),
      grant_type: 'authorization_code',
    });
    const tokenRes = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    });
    if (!tokenRes.ok) throw unauthorized(INVALID);
    const tokenJson = (await tokenRes.json()) as { id_token?: unknown };
    if (typeof tokenJson.id_token !== 'string') throw unauthorized(INVALID);
    const certRes = await fetch(CERTS_URL);
    if (!certRes.ok) throw unauthorized(INVALID);
    const certs = (await certRes.json()) as GoogleCerts;
    return emailFromIdToken(tokenJson.id_token, certs, config.GOOGLE_CLIENT_ID);
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw unauthorized(INVALID);
  }
}

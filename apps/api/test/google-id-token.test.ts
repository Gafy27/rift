import { createSign, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { emailFromIdToken, type GoogleCerts } from '../lib/google';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = publicKey.export({ format: 'jwk' }) as JsonWebKey & { kid?: string };
jwk.kid = 'kid-1';
const certs: GoogleCerts = { keys: [jwk] };
const CLIENT = 'client-id.apps.googleusercontent.com';

function jwt(payload: Record<string, unknown>, opts: { kid?: string; tamper?: boolean } = {}): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: opts.kid ?? 'kid-1', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${body}`);
  let sig = signer.sign(privateKey).toString('base64url');
  if (opts.tamper) sig = sig.slice(0, -2) + (sig.endsWith('a') ? 'b' : 'a');
  return `${header}.${body}.${sig}`;
}

function claims(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: 'https://accounts.google.com',
    aud: CLIENT,
    exp: Math.floor(Date.now() / 1000) + 600,
    email: 'Ana@Example.com',
    email_verified: true,
    ...over,
  };
}

function rejected(token: string): void {
  expect(() => emailFromIdToken(token, certs, CLIENT)).toThrow(expect.objectContaining({ status: 401 }));
}

describe('Google ID token', () => {
  it('returns the verified email, lowercased', () => {
    expect(emailFromIdToken(jwt(claims()), certs, CLIENT)).toBe('ana@example.com');
    expect(emailFromIdToken(jwt(claims({ iss: 'accounts.google.com' })), certs, CLIENT)).toBe('ana@example.com');
  });

  it('rejects a bad signature, the wrong key, or a token that is not three parts', () => {
    rejected(jwt(claims(), { tamper: true }));
    rejected(jwt(claims(), { kid: 'other' }));
    rejected('not-a-token');
  });

  it('rejects the wrong issuer, audience, an expired token, or an unverified email', () => {
    rejected(jwt(claims({ iss: 'https://evil.example' })));
    rejected(jwt(claims({ aud: 'other-client' })));
    rejected(jwt(claims({ exp: Math.floor(Date.now() / 1000) - 10 })));
    rejected(jwt(claims({ email_verified: false })));
    const unverified = claims();
    delete unverified.email_verified;
    rejected(jwt(unverified));
  });
});

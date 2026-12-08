import { describe, expect, it } from 'vitest';
import {
  accessGrantRequest,
  browserExchangeRequest,
  browserLoginRequest,
  generateLoginToken,
  generateSignInCode,
  hashLoginToken,
  isLoopbackCallback,
} from '../src';

const STATE = 'a'.repeat(22);

describe('login tokens', () => {
  it('a sign-in code is 6 digits', () => {
    expect(generateSignInCode()).toMatch(/^\d{6}$/);
    expect(generateSignInCode()).toMatch(/^\d{6}$/);
  });

  it('are 43 url-safe characters and differ on every call', () => {
    const a = generateLoginToken();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(generateLoginToken()).not.toBe(a);
  });

  it('hash to a stable SHA-256 hex digest that never equals the token', () => {
    const t = generateLoginToken();
    expect(hashLoginToken(t)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashLoginToken(t)).toBe(hashLoginToken(t));
    expect(hashLoginToken(t)).not.toContain(t);
  });
});

describe('loopback callbacks', () => {
  it('accept http on 127.0.0.1 or localhost with a port, at /callback', () => {
    expect(isLoopbackCallback('http://127.0.0.1:53124/callback')).toBe(true);
    expect(isLoopbackCallback('http://localhost:8080/callback')).toBe(true);
  });

  it('refuse other hosts, https, missing ports and other paths', () => {
    expect(isLoopbackCallback('http://evil.example/callback')).toBe(false);
    expect(isLoopbackCallback('http://127.0.0.1.evil.example:1/callback')).toBe(false);
    expect(isLoopbackCallback('https://127.0.0.1:1/callback')).toBe(false);
    expect(isLoopbackCallback('http://127.0.0.1/callback')).toBe(false);
    expect(isLoopbackCallback('http://127.0.0.1:1/other')).toBe(false);
    expect(isLoopbackCallback('not a url')).toBe(false);
  });
});

describe('browser login requests', () => {
  const base = { state: STATE, callback: 'http://127.0.0.1:4000/callback' };

  it('accept the CLI state and its loopback callback', () => {
    expect(browserLoginRequest.parse(base)).toEqual(base);
  });

  it('lowercase an optional email', () => {
    expect(browserLoginRequest.parse({ ...base, email: 'Ana@Example.com' }).email).toBe('ana@example.com');
  });

  it('reject a short state and a non-loopback callback', () => {
    expect(browserLoginRequest.safeParse({ ...base, state: 'short' }).success).toBe(false);
    expect(browserLoginRequest.safeParse({ ...base, callback: 'https://example.com/callback' }).success).toBe(false);
  });

  it('exchange needs a well-formed code and the state', () => {
    const code = generateLoginToken();
    expect(browserExchangeRequest.safeParse({ code, state: STATE }).success).toBe(true);
    expect(browserExchangeRequest.safeParse({ code: '123456', state: STATE }).success).toBe(false);
    expect(browserExchangeRequest.safeParse({ code }).success).toBe(false);
  });
});

describe('access grants', () => {
  it('accept admin or creator, lowercase the email, and refuse other roles', () => {
    expect(accessGrantRequest.parse({ email: 'Juan@Example.com', role: 'creator' })).toEqual({
      email: 'juan@example.com',
      role: 'creator',
    });
    expect(accessGrantRequest.safeParse({ email: 'a@example.com', role: 'admin' }).success).toBe(true);
    expect(accessGrantRequest.safeParse({ email: 'a@example.com', role: 'write' }).success).toBe(false);
  });
});

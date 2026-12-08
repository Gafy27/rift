import { describe, expect, it } from 'vitest';
import {
  ACCESS_TOKEN_PREFIX,
  ACCESS_TOKEN_SECONDS,
  REFRESH_TOKEN_PREFIX,
  generateAccessToken,
  generateKey,
  generateRefreshToken,
  generateSessionToken,
  isWellFormedAccessToken,
  isWellFormedKey,
  isWellFormedRefreshToken,
  isWellFormedSessionToken,
} from '../src';

const families = [
  { name: 'space key', prefix: 'rk_', mint: generateKey, ok: isWellFormedKey },
  { name: 'session token', prefix: 'rst_', mint: generateSessionToken, ok: isWellFormedSessionToken },
  { name: 'access token', prefix: ACCESS_TOKEN_PREFIX, mint: generateAccessToken, ok: isWellFormedAccessToken },
  { name: 'refresh token', prefix: REFRESH_TOKEN_PREFIX, mint: generateRefreshToken, ok: isWellFormedRefreshToken },
];

describe('tokens', () => {
  it.each(families)('a $name has its prefix and 43 base62 characters after it', ({ prefix, mint, ok }) => {
    const t = mint();
    expect(t.startsWith(prefix)).toBe(true);
    expect(t.slice(prefix.length)).toMatch(/^[0-9A-Za-z]{43}$/);
    expect(ok(t)).toBe(true);
  });

  it.each(families)('a $name is never accepted as another kind', ({ mint, ok }) => {
    for (const other of families) {
      if (other.mint === mint) continue;
      expect(ok(other.mint())).toBe(false);
    }
  });

  it.each(families)('a malformed $name is refused', ({ prefix, ok }) => {
    expect(ok(`${prefix}short`)).toBe(false);
    expect(ok(`${prefix}${'a'.repeat(42)}!`)).toBe(false);
    expect(ok('')).toBe(false);
  });

  it('never repeats', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 2000; i++) seen.add(generateAccessToken());
    expect(seen.size).toBe(2000);
  });
});

describe('access token lifetime', () => {
  it('is 12 hours, and the API reports it in seconds', () => {
    expect(ACCESS_TOKEN_SECONDS).toBe(12 * 60 * 60);
  });
});

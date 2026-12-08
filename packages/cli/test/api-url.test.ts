import { afterEach, describe, expect, it, vi } from 'vitest';
import { secureApiUrl } from '../src/client';

afterEach(() => vi.unstubAllEnvs());

describe('secureApiUrl', () => {
  it('accepts https', () => {
    vi.stubEnv('RIFT_INSECURE', '');
    expect(secureApiUrl('https://api.example.com')).toBe('https://api.example.com');
  });

  it('refuses http unless RIFT_INSECURE=1 (what --insecure sets)', () => {
    vi.stubEnv('RIFT_INSECURE', '');
    expect(() => secureApiUrl('http://localhost:3000')).toThrow(/must start with https:\/\/.*--insecure/);
    vi.stubEnv('RIFT_INSECURE', '1');
    expect(secureApiUrl('http://localhost:3000')).toBe('http://localhost:3000');
  });

  it('refuses anything that is not a URL', () => {
    vi.stubEnv('RIFT_INSECURE', '1');
    expect(() => secureApiUrl('api.example.com')).toThrow();
  });
});

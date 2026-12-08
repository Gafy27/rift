import { describe, expect, it, vi } from 'vitest';

const login = vi.hoisted(() => ({
  complete: vi.fn(async () => ({
    email: 'ana@example.com',
    callback: 'http://127.0.0.1:50000/callback',
    state: 'd'.repeat(32),
    code: 'handoff-token-handoff-token-handoff-token',
    sessionToken: 'session-token-session-token-session-token',
  })),
}));

vi.mock('../lib/login', () => ({
  completeBrowserLogin: login.complete,
}));

import { GET, POST } from '../app/v1/auth/browser/verify/route';

describe('GET /v1/auth/browser/verify', () => {
  it('asks for the typed code', async () => {
    const res = GET(new Request('https://api.example.test/v1/auth/browser/verify?email=ana@example.com'));
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain('Check your email');
    expect(html).toContain('name="code"');
    expect(html).toContain('ana@example.com');
    expect(html).not.toContain('sign-in link');
    expect(html).not.toContain('<script');
  });

  it('offers Resend and Back when the sign-in is linked to a terminal', async () => {
    const state = 'e'.repeat(32);
    const callback = 'http://127.0.0.1:50001/callback';
    const url = new URL('https://api.example.test/v1/auth/browser/verify');
    url.search = new URLSearchParams({ email: 'ana@example.com', state, callback }).toString();
    const html = await GET(new Request(url)).text();
    expect(html).toContain('Resend code');
    expect(html).toContain('action="/v1/auth/browser/login"');
    expect(html).toContain('Use another address');
    expect(html).toContain(`value="${state}"`);
  });

  it('leaves out Resend and Back when no sign-in is linked', async () => {
    const html = await GET(new Request('https://api.example.test/v1/auth/browser/verify?email=ana@example.com')).text();
    expect(html).not.toContain('Resend code');
    expect(html).not.toContain('Use another address');
  });
});

describe('POST /v1/auth/browser/verify', () => {
  it('spends the code and redirects to the CLI', async () => {
    const body = new URLSearchParams({ email: 'Ana@Example.com', code: '123456' });
    const res = await POST(
      new Request('https://api.example.test/v1/auth/browser/verify', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body,
      }),
    );
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toContain('http://127.0.0.1:50000/callback');
    expect(login.complete).toHaveBeenCalledWith('ana@example.com', '123456');
  });
});

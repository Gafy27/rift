import { afterEach, describe, expect, it, vi } from 'vitest';

const login = vi.hoisted(() => ({
  remembered: null as { id: string; email: string } | null,
  begin: vi.fn(async () => 'https://accounts.google.com/o/oauth2/v2/auth?response_type=code'),
  startEmail: vi.fn(async () => undefined),
}));

vi.mock('../lib/login', () => ({
  rememberedSession: async () => login.remembered,
  beginGoogleLogin: login.begin,
  startBrowserLogin: login.startEmail,
}));

import { GET, POST } from '../app/v1/auth/browser/login/route';

const STATE = 'd'.repeat(32);
const CALLBACK = 'http://127.0.0.1:50000/callback';

function loginUrl(fresh = false): string {
  const url = new URL('https://api.example.test/v1/auth/browser/login');
  url.searchParams.set('state', STATE);
  url.searchParams.set('callback', CALLBACK);
  if (fresh) url.searchParams.set('fresh', '1');
  return url.toString();
}

afterEach(() => {
  login.remembered = null;
  login.begin.mockClear();
  login.startEmail.mockClear();
});

describe('GET /v1/auth/browser/login', () => {
  it('asks for an email first (a code), with Google below it', async () => {
    const res = await GET(new Request(loginUrl()));
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain('type="email"');
    expect(html).toContain('>Continue</button>');
    expect(html).toContain('Continue with Google');
    expect(html.indexOf('type="email"')).toBeLessThan(html.indexOf('Continue with Google'));
  });

  it('serves the page without scripts or outside resources', async () => {
    const res = await GET(new Request(loginUrl()));
    const html = await res.text();
    expect(html).not.toContain('<script');
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
  });

  it('a remembered browser gets the confirm page, and fresh=1 shows Google again', async () => {
    login.remembered = { id: 'session', email: 'ana@example.com' };
    const confirm = await GET(new Request(loginUrl()));
    expect(await confirm.text()).toContain('ana@example.com');
    const again = await GET(new Request(loginUrl(true)));
    expect(await again.text()).toContain('Continue with Google');
  });
});

describe('POST /v1/auth/browser/login', () => {
  it('redirects to Google when the form has no email', async () => {
    const body = new URLSearchParams({ state: STATE, callback: CALLBACK });
    const res = await POST(
      new Request(loginUrl(), { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body }),
    );
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('https://accounts.google.com/o/oauth2/v2/auth?response_type=code');
    expect(login.begin).toHaveBeenCalledWith({ state: STATE, callback: CALLBACK });
    expect(login.startEmail).not.toHaveBeenCalled();
  });

  it('mails a code and sends the browser to the verify page', async () => {
    const body = new URLSearchParams({ email: 'Ana@Example.com', state: STATE, callback: CALLBACK });
    const res = await POST(
      new Request(loginUrl(), { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body }),
    );
    expect(res.status).toBe(303);
    const to = new URL(res.headers.get('location') ?? '', 'https://api.example.test');
    expect(to.pathname).toBe('/v1/auth/browser/verify');
    expect(to.searchParams.get('email')).toBe('ana@example.com');
    expect(to.searchParams.get('state')).toBe(STATE);
    expect(to.searchParams.get('callback')).toBe(CALLBACK);
    expect(login.startEmail).toHaveBeenCalledWith({ email: 'ana@example.com', state: STATE, callback: CALLBACK });
    expect(login.begin).not.toHaveBeenCalled();
  });
});

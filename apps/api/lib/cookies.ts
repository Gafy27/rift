import { BROWSER_SESSION_COOKIE, BROWSER_SESSION_DAYS, loginToken } from '@rift/shared';

// The browser-session cookie. It is sent only to the sign-in paths, and only with SameSite=Lax, so a page on another
// site cannot make the browser post to them with it.

const COOKIE_PATH = '/v1/auth/browser';
const SECONDS_PER_DAY = 24 * 60 * 60;

/** The session token the browser presented, or null when there is none or it is not well formed. */
export function readSessionCookie(req: Request): string | null {
  const header = req.headers.get('cookie') ?? '';
  for (const part of header.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name !== BROWSER_SESSION_COOKIE) continue;
    const parsed = loginToken.safeParse(rest.join('='));
    return parsed.success ? parsed.data : null;
  }
  return null;
}

export function sessionCookie(token: string): string {
  return `${BROWSER_SESSION_COOKIE}=${token}; Path=${COOKIE_PATH}; Max-Age=${BROWSER_SESSION_DAYS * SECONDS_PER_DAY}; HttpOnly; Secure; SameSite=Lax`;
}

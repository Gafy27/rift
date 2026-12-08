// The pages a person sees during browser sign-in. The design lives in @rift/shared; this file adds the response headers.

import { escapeHtml, signInDocument, signInNotice } from '@rift/shared';
import { toHttpError } from './guard';

export { escapeHtml };

/**
 * A complete page. `card` is the markup of the panes inside the card. The content policy allows forms to post to this
 * site, to Google (the "Continue with Google" redirect; browsers apply form-action to that redirect too), and to a
 * loopback address (the CLI's listener), because a sign-in ends with a redirect there.
 */
export function htmlPage(status: number, title: string, card: string): Response {
  return new Response(signInDocument(title, card), {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy':
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://accounts.google.com http://127.0.0.1:* http://localhost:*; base-uri 'none'; frame-ancestors 'none'",
    },
  });
}

/** A failed step as a page. Server faults show the generic message, never the cause. */
export function failurePage(err: unknown): Response {
  const httpErr = toHttpError(err);
  if (httpErr.status >= 500) console.error('[rift] browser sign-in failed', err);
  const title = 'Sign-in did not finish';
  return htmlPage(httpErr.status, title, signInNotice(false, title, httpErr.message));
}

/**
 * Sends the browser back to the CLI's listener with the one-time code. `setCookie` keeps the browser signed in
 * (the session cookie) when a link was just confirmed.
 */
export function cliRedirect(done: { callback: string; state: string; code: string }, setCookie?: string): Response {
  const target = new URL(done.callback);
  target.searchParams.set('code', done.code);
  target.searchParams.set('state', done.state);
  const headers: Record<string, string> = { Location: target.toString(), 'Cache-Control': 'no-store' };
  if (setCookie) headers['Set-Cookie'] = setCookie;
  return new Response(null, { status: 303, headers });
}

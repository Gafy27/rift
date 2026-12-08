import { LOGIN_CODE_TTL_MINUTES, emailAddress, loginCode } from '@rift/shared';
import { z } from 'zod';
import { sessionCookie } from '@/lib/cookies';
import { parseWith } from '@/lib/http';
import { completeBrowserLogin } from '@/lib/login';
import { cliRedirect, escapeHtml, failurePage, htmlPage } from '@/lib/pages';

const codeForm = z.object({
  email: emailAddress,
  code: loginCode,
});

// GET /v1/auth/browser/verify?email=&state=&callback=: the page where a person types the code from the email.
// state and callback come along so Resend and Back can return to this sign-in.
export function GET(req: Request): Response {
  const params = new URL(req.url).searchParams;
  return codePage(params.get('email') ?? '', params.get('state') ?? '', params.get('callback') ?? '');
}

function codePage(email: string, state: string, callback: string): Response {
  const e = escapeHtml(email);
  const who = email ? `<strong>${e}</strong>` : 'your address';
  const addressField = email
    ? `<input type="hidden" name="email" value="${e}">`
    : `<div><label for="email">Email</label><input id="email" type="email" name="email" placeholder="you@example.com" required autocomplete="email"></div>`;
  const linked = state !== '' && callback !== '';
  const hidden = linked
    ? `<input type="hidden" name="state" value="${escapeHtml(state)}">
<input type="hidden" name="callback" value="${escapeHtml(callback)}">`
    : '';
  const resend =
    email && linked
      ? `<form class="muted" method="post" action="/v1/auth/browser/login">
<input type="hidden" name="email" value="${e}">${hidden}
Didn't get it? <button class="link" type="submit">Resend code</button>
</form>`
      : '';
  const back = linked
    ? `<p class="muted"><a href="/v1/auth/browser/login?${escapeHtml(new URLSearchParams({ state, callback, email }).toString())}">Use another address</a></p>`
    : '';
  return htmlPage(
    200,
    'Check your email',
    `<div class="pane">
<h1>Check your email</h1>
<p class="lede">We sent a 6-digit code to ${who}. It expires in ${LOGIN_CODE_TTL_MINUTES} minutes and works once.</p>
<form id="verify" class="actions" method="post" action="/v1/auth/browser/verify">
${addressField}
<input class="code" id="code" name="code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" required
  autocomplete="one-time-code" aria-label="6-digit code" placeholder="000000" autofocus>
<button class="primary" type="submit">Confirm sign-in</button>
</form>
</div>
${resend || back ? `<div class="pane actions">${resend}${back}</div>` : ''}`,
  );
}

// POST /v1/auth/browser/verify: spends the code, remembers this browser, and sends it back to the CLI.
export async function POST(req: Request): Promise<Response> {
  try {
    const form = await req.formData();
    const body = parseWith(codeForm, {
      email: String(form.get('email') ?? ''),
      code: String(form.get('code') ?? '').trim(),
    });
    const done = await completeBrowserLogin(body.email, body.code);
    return cliRedirect(done, sessionCookie(done.sessionToken));
  } catch (err) {
    return failurePage(err);
  }
}

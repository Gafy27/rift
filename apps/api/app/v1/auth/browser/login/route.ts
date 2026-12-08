import { GOOGLE_MARK, browserLoginRequest } from '@rift/shared';
import { readSessionCookie } from '@/lib/cookies';
import { badRequest, parseQuery, parseWith } from '@/lib/http';
import { beginGoogleLogin, rememberedSession, startBrowserLogin } from '@/lib/login';
import { escapeHtml, failurePage, htmlPage } from '@/lib/pages';

const startRequest = browserLoginRequest.pick({ state: true, callback: true });

// GET /v1/auth/browser/login?state=&callback=&email=: the sign-in page. `rift login` opens it.
// The email field is the first step (a 6-digit code). Google is the other way in, below it.
// A browser that already confirmed is offered one button. `fresh=1` skips that.
export async function GET(req: Request): Promise<Response> {
  try {
    const query = parseQuery(req, browserLoginRequest);
    const fresh = new URL(req.url).searchParams.has('fresh');
    const remembered = fresh ? null : await rememberedSession(readSessionCookie(req));
    if (remembered && (query.email === undefined || query.email === remembered.email)) {
      return confirmPage(query.state, query.callback, remembered.email);
    }
    return loginPage(query.state, query.callback, query.email ?? '');
  } catch (err) {
    return failurePage(err);
  }
}

function hiddenFields(state: string, callback: string): string {
  return `<input type="hidden" name="state" value="${escapeHtml(state)}">
<input type="hidden" name="callback" value="${escapeHtml(callback)}">`;
}

function confirmPage(state: string, callback: string, email: string): Response {
  const again = new URLSearchParams({ state, callback, fresh: '1' });
  return htmlPage(
    200,
    'Sign in to Rift',
    `<div class="pane">
<h1>Sign in to Rift</h1>
<p class="lede">Sign in to the Rift CLI as <strong>${escapeHtml(email)}</strong>?</p>
<form class="actions" method="post" action="/v1/auth/browser/session">
${hiddenFields(state, callback)}
<button class="primary" type="submit">Sign in</button>
</form>
</div>
<div class="pane center"><p class="muted"><a href="/v1/auth/browser/login?${escapeHtml(again.toString())}">Use another address</a></p></div>`,
  );
}

function loginPage(state: string, callback: string, email: string): Response {
  return htmlPage(
    200,
    'Sign in to Rift',
    `<div class="pane">
<h1>Sign in to Rift</h1>
<p class="lede">Enter your email to receive a sign-in code.</p>
<form id="email-login" class="actions" method="post" action="/v1/auth/browser/login">
<div>
<label for="email">Email</label>
<input id="email" type="email" name="email" value="${escapeHtml(email)}" placeholder="you@example.com" required autocomplete="email" autofocus>
</div>
${hiddenFields(state, callback)}
</form>
</div>
<div class="pane actions">
<button class="primary" type="submit" form="email-login">Continue</button>
<div class="divider">or</div>
<form method="post" action="/v1/auth/browser/login">
${hiddenFields(state, callback)}
<button class="secondary" type="submit">${GOOGLE_MARK}Continue with Google</button>
</form>
</div>`,
  );
}

// POST /v1/auth/browser/login: Google when the form has no email, otherwise mail a code.
export async function POST(req: Request): Promise<Response> {
  try {
    const form = await req.formData();
    const email = String(form.get('email') ?? '').trim();
    const state = String(form.get('state') ?? '');
    const callback = String(form.get('callback') ?? '');
    if (email) {
      const body = parseWith(browserLoginRequest, { email, state, callback });
      if (!body.email) throw badRequest('email is required');
      await startBrowserLogin({ email: body.email, state: body.state, callback: body.callback });
      const next = new URLSearchParams({ email: body.email, state: body.state, callback: body.callback });
      return new Response(null, {
        status: 303,
        headers: { Location: `/v1/auth/browser/verify?${next}`, 'Cache-Control': 'no-store' },
      });
    }
    const body = parseWith(startRequest, { state, callback });
    return new Response(null, {
      status: 303,
      headers: { Location: await beginGoogleLogin(body), 'Cache-Control': 'no-store' },
    });
  } catch (err) {
    return failurePage(err);
  }
}

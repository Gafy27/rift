import { browserLoginRequest } from '@rift/shared';
import { readSessionCookie } from '@/lib/cookies';
import { parseWith } from '@/lib/http';
import { confirmRememberedLogin } from '@/lib/login';
import { cliRedirect, failurePage } from '@/lib/pages';

// POST /v1/auth/browser/session { state, callback }: the browser's own sign-in, with no email. It needs the session
// cookie, which SameSite=Lax keeps off cross-site posts. Sends the browser back to the CLI with a one-time code.
export async function POST(req: Request): Promise<Response> {
  try {
    const form = await req.formData();
    const body = parseWith(browserLoginRequest.pick({ state: true, callback: true }), {
      state: String(form.get('state') ?? ''),
      callback: String(form.get('callback') ?? ''),
    });
    return cliRedirect(await confirmRememberedLogin(readSessionCookie(req), body));
  } catch (err) {
    return failurePage(err);
  }
}

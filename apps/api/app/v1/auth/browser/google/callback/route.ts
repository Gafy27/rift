import { sessionCookie } from '@/lib/cookies';
import { unauthorized } from '@/lib/http';
import { completeGoogleLogin } from '@/lib/login';
import { cliRedirect, failurePage } from '@/lib/pages';

const INVALID = 'Google did not complete the sign-in; start the sign-in again from the terminal';

// GET /v1/auth/browser/google/callback: Google redirects here with the authorization code and the nonce.
export async function GET(req: Request): Promise<Response> {
  try {
    const params = new URL(req.url).searchParams;
    const code = params.get('code');
    const state = params.get('state');
    if (params.get('error') || !code || !state) throw unauthorized(INVALID);
    const done = await completeGoogleLogin(code, state);
    return cliRedirect(done, sessionCookie(done.sessionToken));
  } catch (err) {
    return failurePage(err);
  }
}

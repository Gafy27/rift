import { browserExchangeRequest } from '@rift/shared';
import { toHttpError } from '@/lib/guard';
import { errorResponse, json, parseBody } from '@/lib/http';
import { exchangeHandoff } from '@/lib/login';

// POST /v1/auth/browser/exchange { code, state }: the CLI's one-time trade for an account key (rak_). Shown once.
export async function POST(req: Request): Promise<Response> {
  try {
    const body = await parseBody(req, browserExchangeRequest);
    return json(await exchangeHandoff(body.code, body.state));
  } catch (err) {
    const httpErr = toHttpError(err);
    if (httpErr.status >= 500) console.error('[rift] browser sign-in exchange failed', err);
    return errorResponse(httpErr);
  }
}

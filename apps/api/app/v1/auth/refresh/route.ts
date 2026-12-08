import { refreshRequest, refreshResponse } from '@rift/shared';
import { db } from '@/lib/db';
import { toHttpError } from '@/lib/guard';
import { errorResponse, json, parseBody } from '@/lib/http';
import { refreshAccess } from '@/lib/tokens';

// POST /v1/auth/refresh { refresh_token }: a new access token for the same sign-in. The refresh token stays valid
// until it expires, is logged out, or its browser session or access grant is removed.
export async function POST(req: Request): Promise<Response> {
  try {
    const body = await parseBody(req, refreshRequest);
    return json(refreshResponse.parse(await refreshAccess(db(), body.refresh_token)));
  } catch (err) {
    const httpErr = toHttpError(err);
    if (httpErr.status >= 500) console.error('[rift] token refresh failed', err);
    return errorResponse(httpErr);
  }
}

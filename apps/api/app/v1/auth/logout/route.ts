import { logoutResponse } from '@rift/shared';
import { accountRoute } from '@/lib/guard';
import { json } from '@/lib/http';
import { endLogin } from '@/lib/tokens';

// POST /v1/auth/logout (access token): ends this login. Its refresh token and its access tokens stop at once.
export const POST = accountRoute(async (ctx) => {
  await endLogin(ctx.sql, ctx.account.keyId);
  return json(logoutResponse.parse({ revoked: true }));
});

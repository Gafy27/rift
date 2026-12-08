import { accountView } from '@rift/shared';
import { accountRoute } from '@/lib/guard';
import { json } from '@/lib/http';

// GET /v1/account: the account this account key belongs to.
export const GET = accountRoute(async (ctx) => {
  return json(
    accountView.parse({ id: ctx.account.principalId, name: ctx.account.principalName, email: ctx.account.email }),
  );
});

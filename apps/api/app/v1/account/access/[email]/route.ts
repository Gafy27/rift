import { emailAddress, revokeAccessResponse } from '@rift/shared';
import { assertAdmin, revokeAccess } from '@/lib/access';
import { accountRoute } from '@/lib/guard';
import { json, parseWith } from '@/lib/http';

// DELETE /v1/account/access/{email}: removes the grant and the account keys of that address. Administrators only.
export const DELETE = accountRoute(async (ctx) => {
  await assertAdmin(ctx.sql, ctx.account.email);
  const email = parseWith(emailAddress, ctx.params.email ?? '');
  ctx.note({ revoked: email });
  await revokeAccess(ctx.sql, email);
  return json(revokeAccessResponse.parse({ email, revoked: true }));
});

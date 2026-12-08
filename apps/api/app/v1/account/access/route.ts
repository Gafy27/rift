import { accessGrantRequest, listAccessResponse, accessEntry } from '@rift/shared';
import { assertAdmin, grantAccess, listAccess } from '@/lib/access';
import { accountRoute } from '@/lib/guard';
import { json, parseBody } from '@/lib/http';

// GET /v1/account/access: who may sign in and create spaces. Administrators only.
export const GET = accountRoute(async (ctx) => {
  await assertAdmin(ctx.sql, ctx.account.email);
  return json(listAccessResponse.parse({ results: await listAccess(ctx.sql) }));
});

// POST /v1/account/access { email, role }: grants a role, or changes the role an address already holds.
export const POST = accountRoute(async (ctx, req) => {
  await assertAdmin(ctx.sql, ctx.account.email);
  const body = await parseBody(req, accessGrantRequest);
  ctx.note({ granted: body.email, role: body.role });
  const entry = await grantAccess(ctx.sql, { email: body.email, role: body.role, grantedBy: ctx.account.email });
  return json(accessEntry.parse(entry));
});

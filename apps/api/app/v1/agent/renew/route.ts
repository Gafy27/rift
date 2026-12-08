import { renewAgentKeyRequest, renewAgentKeyResponse } from '@rift/shared';
import { extendKey, liveKey, refuseReplaced } from '@/lib/agent-keys';
import { keyRoute } from '@/lib/guard';
import { json, parseBody } from '@/lib/http';

// POST /v1/agent/renew { expires_in? }: the key moves its own expiry. The id and the secret stay. The same checks as
// session and rotate (liveKey): an expired, revoked, or long-replaced key is refused here. A key replaced inside the
// overlap is 409 with the live key's id. The audit row records the key id and the new expiry.
export const POST = keyRoute(async (ctx, req) => {
  const key = await liveKey(ctx);
  if (key.replaced_at) await refuseReplaced(ctx.sql, key.family_id);
  const body = await parseBody(req, renewAgentKeyRequest);
  const expires_at = (await extendKey(ctx.sql, key.id, body.expires_in)).toISOString();
  ctx.note({ key_id: key.id, expires_at });
  return json(renewAgentKeyResponse.parse({ expires_at }));
});

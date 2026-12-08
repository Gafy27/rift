import { rotateKeyResponse } from '@rift/shared';
import { liveKey, rotateKey } from '@/lib/agent-keys';
import { keyRoute } from '@/lib/guard';
import { json } from '@/lib/http';

// POST /v1/agent/rotate: an agent key (rk_) is replaced by a new one with the same lifetime, counted from now. The old key
// keeps opening sessions for the overlap window, then presenting it again revokes the family. Rotating a key that was
// already replaced is refused with 409, and that refusal revokes nothing.
export const POST = keyRoute(async (ctx) => {
  const key = await liveKey(ctx);
  const next = await rotateKey(ctx.sql, key);
  ctx.note({ key_id: key.id, new_key_id: next.id });
  return json(rotateKeyResponse.parse({ id: next.id, token: next.token, expires_at: next.expires_at.toISOString() }), 201);
});

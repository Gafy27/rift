import { startSession, liveKey } from '@/lib/agent-keys';
import { keyRoute } from '@/lib/guard';
import { json } from '@/lib/http';

// POST /v1/agent/session: an agent key (rk_) gets a session token (rst_) for every space the agent is a member of. The file
// routes take the session, not the key. A key replaced within the overlap still gets one; a key replaced longer ago revokes its family.
export const POST = keyRoute(async (ctx) => {
  const key = await liveKey(ctx);
  ctx.note({ key_id: key.id });
  return json(await startSession(ctx.sql, key), 201);
});

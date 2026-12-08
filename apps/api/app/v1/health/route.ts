import { buildCommit } from '@rift/shared';
import { json } from '@/lib/http';

// Unauthenticated liveness check. Reveals nothing about storage or identity. `version` is the commit the image was built from.
export function GET() {
  return json({ ok: true, service: 'rift-api', version: buildCommit(process.env.RIFT_BUILD_COMMIT) });
}

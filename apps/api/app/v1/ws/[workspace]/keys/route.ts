import { badRequest, errorResponse } from '@/lib/http';

// Agent keys moved to POST /v1/spaces/{slug}/agents (P1.3). This route refuses every request, so an old client is told
// where the call went instead of getting a bare 404.
export function POST(_req: Request, _segment?: unknown) {
  return errorResponse(badRequest('agent keys are made with rift agent create (POST /v1/spaces/{slug}/agents)'));
}

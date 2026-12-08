import { createHash } from 'node:crypto';
import { applyEdits, editConflictMessage, editLimits, editRequest, looksBinary } from '@rift/shared';
import { lakefs } from '@/lib/lakefs';
import { workspaceRoute } from '@/lib/guard';
import { HttpError, json, notFound, parseBody } from '@/lib/http';
import { linkStaged, requireChecksum } from '@/lib/transfer';

// Server-side partial edit (P2.8). The server reads the file, replaces each `old` once, and links the result as one
// uncommitted change. Every refusal before step 6 writes nothing.
export const POST = workspaceRoute(async (ctx, req) => {
  const body = await parseBody(req, editRequest, editLimits.maxRequestBytes);
  const { branch, path } = body;
  ctx.require('edit', { branch, label: `${branch}:${path}` });

  // 1. Stat, and check the caller's checksum before any bytes are read.
  const current = await lakefs.statObject(ctx.repo, branch, path);
  if (!current) throw notFound(`no object at ${path} on ${branch}`);
  if (body.if_match !== undefined) requireChecksum(branch, path, current, body.if_match);

  // 2. Too large to edit here. Refused from the stat, so the file is not read.
  if ((current.size_bytes ?? 0) > editLimits.maxFileBytes) throw tooLarge(path);

  // 3. Read. A NUL in the leading bytes makes the file binary, which is never edited as text.
  const original = await lakefs.readObject(ctx.repo, branch, path, editLimits.maxFileBytes);
  if (!original) throw tooLarge(path);
  if (looksBinary(original, editLimits.binaryProbeBytes)) {
    throw new HttpError(415, 'unsupported_media_type', `${path} is binary; replace it with rift put`);
  }

  // 4. Apply the edits in order. A miss or an ambiguous match stops here.
  const outcome = applyEdits(original, body.edits);
  if (!outcome.ok) throw new HttpError(409, 'conflict', editConflictMessage(outcome.index, outcome.count));
  const { bytes } = outcome;
  if (bytes.byteLength > editLimits.maxFileBytes) throw tooLarge(path);
  // The audit row gets counts only, never the text.
  ctx.note({ edits: body.edits.length, size_bytes: bytes.byteLength });

  // 5. The bytes did not change: report the current checksum and write nothing.
  if (bytes.equals(original)) {
    return json({ path, checksum: current.checksum, size_bytes: current.size_bytes ?? bytes.byteLength });
  }

  // 6. Stage the result, then link it. The link re-checks the checksum read in step 1, so a concurrent change is a 412.
  const checksum = createHash('md5').update(bytes).digest('hex');
  const physical = await lakefs.stageBytes(ctx.repo, branch, path, bytes);
  await linkStaged(ctx, branch, { path, checksum, size: bytes.byteLength, if_match: current.checksum }, physical);
  return json({ path, checksum, size_bytes: bytes.byteLength });
});

function tooLarge(path: string): HttpError {
  return new HttpError(413, 'payload_too_large', `${path} is larger than ${editLimits.maxFileBytes} bytes; replace it with rift put`);
}

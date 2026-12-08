import { type TreeEntry, dirPrefix, treeQuery } from '@rift/shared';
import { lakefs } from '@/lib/lakefs';
import { nameMatches } from '@/lib/glob';
import { workspaceRoute } from '@/lib/guard';
import { json, parseQuery } from '@/lib/http';

export const GET = workspaceRoute(async (ctx, req) => {
  const q = parseQuery(req, treeQuery);
  ctx.require('tree_list');
  const prefix = dirPrefix(q.path);
  // find (P2.6 D1): a glob lists every path under the prefix and keeps the names that match.
  const page = await lakefs.listObjects(ctx.repo, q.ref, {
    prefix,
    recursive: q.recursive || q.glob !== undefined,
    after: q.cursor,
    amount: q.limit,
  });
  const results: TreeEntry[] = page.results
    .filter((o) => q.glob === undefined || nameMatches(q.glob, o.path, prefix))
    .map((o) =>
      o.path_type === 'common_prefix'
        ? { path: o.path, type: 'prefix', size_bytes: null, checksum: null, mtime: null }
        : { path: o.path, type: 'object', size_bytes: o.size_bytes ?? 0, checksum: o.checksum, mtime: o.mtime ?? 0 },
    );
  return json({
    ref: q.ref,
    prefix,
    results,
    next_cursor: page.pagination.has_more ? page.pagination.next_offset : null,
  });
});

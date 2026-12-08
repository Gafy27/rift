import { Agent, fetch as lakeFetch } from 'undici';
import { z } from 'zod';
import { env } from './env';
import { atOrAfter, listAfter } from './grep';
import { timed } from './timing';

// The only module that talks to lakeFS. It runs on the server; clients never see
// these credentials or this endpoint. Response shapes are checked with zod.
// Verified against the lakeFS 1.86.0 OpenAPI spec.

/**
 * Keep-alive for lakeFS calls (P2.12 D3). Calls share one agent, so a warm function reuses its sockets instead of
 * opening a TCP (and TLS) connection per call. An idle socket is closed after keepAliveMs. A socket that dies anyway
 * fails that one call; nothing retries it.
 */
const lakefsHttp = z
  .object({
    keepAliveMs: z.number().int().positive().default(20_000),
    /** Entries per listing page. Every list call pages with this. */
    pageSize: z.number().int().positive().default(1000),
  })
  .parse({});
const lakeAgent = new Agent({ keepAliveTimeout: lakefsHttp.keepAliveMs, keepAliveMaxTimeout: lakefsHttp.keepAliveMs });

export class LakeFSError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const pagination = z.object({
  has_more: z.boolean(),
  next_offset: z.string(),
  results: z.number().optional(),
  max_per_page: z.number().optional(),
});

const branchSchema = z.object({ id: z.string(), commit_id: z.string() });

const objectStats = z.object({
  path: z.string(),
  path_type: z.enum(['object', 'common_prefix']),
  physical_address: z.string(),
  physical_address_expiry: z.number().nullish(),
  checksum: z.string(),
  size_bytes: z.number().nullish(),
  mtime: z.number().nullish(),
  content_type: z.string().nullish(),
});
export type LakeObjectStats = z.infer<typeof objectStats>;

const deleteResult = z.object({
  errors: z.array(z.object({ path: z.string(), status_code: z.number(), message: z.string() })).default([]),
});

const stagingLocation = z.object({
  physical_address: z.string(),
  presigned_url: z.string().nullish(),
  presigned_url_expiry: z.number().nullish(),
});
export type StagingLocation = z.infer<typeof stagingLocation>;

const commitSchema = z.object({
  id: z.string(),
  parents: z.array(z.string()),
  committer: z.string(),
  message: z.string(),
  creation_date: z.number(),
  metadata: z.record(z.string(), z.string()).nullish(),
});
export type LakeCommit = z.infer<typeof commitSchema>;

const diffSchema = z.object({
  type: z.enum(['added', 'removed', 'changed', 'conflict', 'prefix_changed']),
  path: z.string(),
  path_type: z.enum(['object', 'common_prefix']),
  size_bytes: z.number().nullish(),
});
export type LakeDiff = z.infer<typeof diffSchema>;

// lakeFS 1.86 answers with *_commit_id fields.
const mergeBaseSchema = z.object({
  base_commit_id: z.string(),
  source_commit_id: z.string().optional(),
  destination_commit_id: z.string().optional(),
});

const mergeResultSchema = z.object({ reference: z.string() });

export interface Page<T> {
  results: T[];
}

function basicAuth(): string {
  const { LAKEFS_ACCESS_KEY_ID, LAKEFS_SECRET_ACCESS_KEY } = env();
  return 'Basic ' + Buffer.from(`${LAKEFS_ACCESS_KEY_ID}:${LAKEFS_SECRET_ACCESS_KEY}`).toString('base64');
}

interface CallOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  headers?: Record<string, string>;
  /** Return null instead of throwing when lakeFS answers 404. */
  allowNotFound?: boolean;
  /** Parse nothing; return null on success (used for 204 responses). */
  noBody?: boolean;
}

/** Calls lakeFS. Returns null only when `allowNotFound` is set and lakeFS answers 404. */
async function call<T>(path: string, schema: z.ZodType<T>, opts: CallOptions & { allowNotFound: true }): Promise<T | null>;
async function call<T>(path: string, schema: z.ZodType<T> | null, opts?: CallOptions): Promise<T>;
async function call<T>(
  path: string,
  schema: z.ZodType<T> | null,
  opts: CallOptions = {},
): Promise<T | null> {
  const url = new URL(`/api/v1${path}`, env().LAKEFS_ENDPOINT);
  for (const [k, v] of Object.entries(opts.query ?? {})) {
    if (v !== undefined) url.searchParams.set(k, String(v));
  }
  const headers: Record<string, string> = { Authorization: basicAuth(), ...opts.headers };
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';

  // Only the fetch is timed (P2.3 D3). Nested calls such as createBranch -> getBranch do not overlap, so sums stay exact.
  // The timeout covers the whole call, body included, so a lakeFS that stops answering fails here instead of hanging.
  const res = await timed('lakefs', () =>
    lakeFetch(url, {
      method: opts.method ?? 'GET',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      dispatcher: lakeAgent,
      signal: AbortSignal.timeout(env().RIFT_LAKEFS_TIMEOUT_MS),
    }),
  );

  if (res.status === 404 && opts.allowNotFound) return null;
  if (!res.ok) {
    let message = res.statusText || `lakeFS responded ${res.status}`;
    try {
      const body = (await res.json()) as { message?: string };
      if (body.message) message = body.message;
    } catch {
      /* not JSON */
    }
    throw new LakeFSError(res.status, message);
  }
  if (opts.noBody || schema === null) return null;
  const raw: unknown = await res.json();
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const snippet = JSON.stringify(raw).slice(0, 300);
    throw new LakeFSError(502, `unexpected lakeFS response for ${path} (${res.status}): ${parsed.error.issues[0]?.message}; body ${snippet}`);
  }
  return parsed.data;
}

/** Repository names have no slashes; encode them as-is. */
const seg = encodeURIComponent;

/**
 * lakeFS branch ids cannot contain "/". Rift names look like agent/<name>/<topic>, so "/" is stored as "--".
 * shared/schemas guarantees segments never contain "--", so this round-trips exactly.
 */
export function toLakeRef(name: string): string {
  return name.replaceAll('/', '--');
}
export function fromLakeRef(id: string): string {
  return id.replaceAll('--', '/');
}
const refSeg = (name: string) => encodeURIComponent(toLakeRef(name));

/** Follows lakeFS pagination until the end, with a hard cap to protect the function. */
async function allPages<T>(
  fetchPage: (after: string | undefined) => Promise<{ pagination: z.infer<typeof pagination>; results: T[] }>,
  maxItems = 100_000,
): Promise<T[]> {
  const out: T[] = [];
  let after: string | undefined;
  for (;;) {
    const page = await fetchPage(after);
    out.push(...page.results);
    if (!page.pagination.has_more || out.length >= maxItems) return out;
    after = page.pagination.next_offset;
  }
}

export const lakefs = {
  // --- repositories -------------------------------------------------------

  async createRepository(name: string, storageNamespace: string, defaultBranch: string): Promise<void> {
    await call('/repositories', null, {
      method: 'POST',
      body: { name, storage_namespace: storageNamespace, default_branch: defaultBranch },
      noBody: true,
    });
  },

  /** Removes a repository and its branches. Used only to undo a create that this API started. */
  async deleteRepository(repo: string): Promise<void> {
    await call(`/repositories/${seg(repo)}`, null, { method: 'DELETE', noBody: true });
  },

  async setBranchProtection(repo: string, patterns: string[]): Promise<void> {
    await call(`/repositories/${seg(repo)}/settings/branch_protection`, null, {
      method: 'PUT',
      body: patterns.map((pattern) => ({ pattern })),
      noBody: true,
    });
  },

  // --- branches -----------------------------------------------------------

  async listBranches(repo: string): Promise<Array<{ id: string; commit_id: string }>> {
    return allPages(async (after) => {
      const page = await call(
        `/repositories/${seg(repo)}/branches`,
        z.object({ pagination, results: z.array(branchSchema) }),
        { query: { amount: lakefsHttp.pageSize, after } },
      );
      return page;
    });
  },

  async getBranch(repo: string, branch: string) {
    return call(`/repositories/${seg(repo)}/branches/${refSeg(branch)}`, branchSchema, { allowNotFound: true });
  },

  /** lakeFS answers the create with a bare string, so the branch is read back for its commit id. */
  async createBranch(repo: string, name: string, source: string) {
    await call(`/repositories/${seg(repo)}/branches`, null, {
      method: 'POST',
      body: { name: toLakeRef(name), source: toLakeRef(source) },
      noBody: true,
    });
    const created = await lakefs.getBranch(repo, name);
    if (!created) throw new LakeFSError(502, `branch ${name} was not found after creation`);
    return created;
  },

  async deleteBranch(repo: string, branch: string): Promise<void> {
    await call(`/repositories/${seg(repo)}/branches/${refSeg(branch)}`, null, { method: 'DELETE', noBody: true });
  },

  // --- reads --------------------------------------------------------------

  /** One level (delimiter "/") or everything under `prefix` (recursive). */
  async listObjects(
    repo: string,
    ref: string,
    opts: { prefix?: string; recursive?: boolean; after?: string; amount?: number },
  ) {
    return call(
      `/repositories/${seg(repo)}/refs/${refSeg(ref)}/objects/ls`,
      z.object({ pagination, results: z.array(objectStats) }),
      {
        query: {
          prefix: opts.prefix,
          delimiter: opts.recursive ? '' : '/',
          after: opts.after,
          amount: opts.amount ?? lakefsHttp.pageSize,
        },
      },
    );
  },

  /**
   * Every file under `prefix` at `ref`, in path order, one lakeFS page at a time (grep reads them as it goes). With
   * `from`, starts at that path, inclusive (the resume cursor, P2.15 D2).
   */
  async *listFiles(repo: string, ref: string, prefix: string, from = ''): AsyncGenerator<{ path: string; size: number }> {
    let after = listAfter(from);
    do {
      const page = await lakefs.listObjects(repo, ref, { prefix, recursive: true, after, amount: lakefsHttp.pageSize });
      for (const o of page.results) {
        if (o.path_type === 'object' && atOrAfter(o.path, from)) yield { path: o.path, size: o.size_bytes ?? 0 };
      }
      after = page.pagination.has_more ? page.pagination.next_offset : undefined;
    } while (after !== undefined);
  },

  /**
   * Reads an object through its presigned URL, so the bytes come from S3. Stops as soon as the object passes
   * maxBytes and returns null, so a large object is never held in memory.
   */
  async readObject(repo: string, ref: string, path: string, maxBytes: number): Promise<Uint8Array | null> {
    const stats = await lakefs.presignDownload(repo, ref, path);
    if (!stats) throw new LakeFSError(404, `no object at ${path} in ${ref}`);
    return lakefs.readPresigned(stats.physical_address, maxBytes);
  },

  /** Reads the bytes behind a presigned GET (from storage, not lakeFS), up to maxBytes. Null when the object is larger. */
  async readPresigned(url: string, maxBytes: number): Promise<Buffer | null> {
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok || !res.body) throw new LakeFSError(502, `could not read from storage (HTTP ${res.status})`);
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  },

  async statObject(repo: string, ref: string, path: string): Promise<LakeObjectStats | null> {
    return call(`/repositories/${seg(repo)}/refs/${refSeg(ref)}/objects/stat`, objectStats, {
      query: { path },
      allowNotFound: true,
    });
  },

  /** A presigned GET for the object at `ref`. lakeFS returns the URL in physical_address when presign=true. */
  async presignDownload(repo: string, ref: string, path: string): Promise<LakeObjectStats | null> {
    return call(`/repositories/${seg(repo)}/refs/${refSeg(ref)}/objects/stat`, objectStats, {
      query: { path, presign: true },
      allowNotFound: true,
    });
  },

  // --- writes (staging) ---------------------------------------------------

  /** A presigned PUT target. The client uploads bytes straight to S3. */
  async stagingLocation(repo: string, branch: string, path: string): Promise<StagingLocation> {
    const loc = await call(`/repositories/${seg(repo)}/branches/${refSeg(branch)}/staging/backing`, stagingLocation, {
      query: { path, presign: true },
    });
    return loc;
  },

  /**
   * Uploads bytes the server already holds to a new staging location for `path`, and returns the staged address
   * for linkStaging. A refused upload throws, so nothing is linked.
   */
  async stageBytes(repo: string, branch: string, path: string, bytes: Buffer): Promise<string> {
    const loc = await lakefs.stagingLocation(repo, branch, path);
    if (!loc.presigned_url) throw new LakeFSError(502, 'lakeFS returned no upload URL');
    const res = await fetch(loc.presigned_url, { method: 'PUT', body: new Uint8Array(bytes), cache: 'no-store' });
    if (!res.ok) throw new LakeFSError(502, `could not upload the edited file (HTTP ${res.status})`);
    return loc.physical_address;
  },

  /** Links an uploaded object into the branch. lakeFS enforces If-Match / If-None-Match itself, atomically. */
  async linkStaging(
    repo: string,
    branch: string,
    path: string,
    args: {
      physicalAddress: string;
      checksum: string;
      sizeBytes: number;
      ifMatch?: string;
      ifNoneMatch?: '*';
    },
  ): Promise<LakeObjectStats> {
    const headers: Record<string, string> = {};
    if (args.ifMatch !== undefined) headers['If-Match'] = args.ifMatch;
    if (args.ifNoneMatch !== undefined) headers['If-None-Match'] = args.ifNoneMatch;
    const stats = await call(`/repositories/${seg(repo)}/branches/${refSeg(branch)}/staging/backing`, objectStats, {
      method: 'PUT',
      query: { path },
      headers,
      body: {
        staging: { physical_address: args.physicalAddress },
        checksum: args.checksum,
        size_bytes: args.sizeBytes,
      },
    });
    return stats;
  },

  /** Copies an object inside the repository. lakeFS does it in storage metadata; no bytes move. */
  async copyObject(repo: string, branch: string, path: string, src: { ref: string; path: string }): Promise<LakeObjectStats> {
    return call(`/repositories/${seg(repo)}/branches/${refSeg(branch)}/objects/copy`, objectStats, {
      method: 'POST',
      query: { dest_path: path },
      body: { src_path: src.path, src_ref: toLakeRef(src.ref) },
    });
  },

  /** Deletes up to one page of paths. lakeFS answers 200 with the paths it could not delete. */
  async deleteObjects(repo: string, branch: string, paths: string[]) {
    const { errors } = await call(`/repositories/${seg(repo)}/branches/${refSeg(branch)}/objects/delete`, deleteResult, {
      method: 'POST',
      body: { paths },
    });
    return errors;
  },

  /**
   * Uncommitted changes on a branch (everything staged since the last commit). With `prefix`, only the paths that start
   * with it, so a check of one path does not read the whole staged set.
   */
  async uncommittedChanges(repo: string, branch: string, prefix?: string): Promise<LakeDiff[]> {
    return allPages(async (after) => {
      const page = await call(
        `/repositories/${seg(repo)}/branches/${refSeg(branch)}/diff`,
        z.object({ pagination, results: z.array(diffSchema) }),
        { query: { amount: lakefsHttp.pageSize, after, prefix } },
      );
      return page;
    });
  },

  async commit(
    repo: string,
    branch: string,
    message: string,
    metadata: Record<string, string>,
  ): Promise<LakeCommit> {
    const c = await call(`/repositories/${seg(repo)}/branches/${refSeg(branch)}/commits`, commitSchema, {
      method: 'POST',
      body: { message, metadata },
    });
    return c;
  },

  async log(repo: string, ref: string, amount: number): Promise<LakeCommit[]> {
    const page = await call(
      `/repositories/${seg(repo)}/refs/${refSeg(ref)}/commits`,
      z.object({ pagination, results: z.array(commitSchema) }),
      { query: { amount } },
    );
    return page.results;
  },

  /** Two-dot diff between refs. Paginated fully. */
  async diffRefs(repo: string, left: string, right: string): Promise<LakeDiff[]> {
    return allPages(async (after) => {
      const page = await call(
        `/repositories/${seg(repo)}/refs/${refSeg(left)}/diff/${refSeg(right)}`,
        z.object({ pagination, results: z.array(diffSchema) }),
        { query: { amount: lakefsHttp.pageSize, after } },
      );
      return page;
    });
  },

  /**
   * True when commit `ancestor` is in the history of `ref`. An unknown commit is false, not an error. `ancestor` may be
   * a prefix of the commit id. The merge base of a commit and a ref that contains it is that commit.
   */
  async isAncestor(repo: string, ancestor: string, ref: string): Promise<boolean> {
    try {
      return (await lakefs.findMergeBase(repo, ancestor, ref)).startsWith(ancestor);
    } catch (err) {
      if (err instanceof LakeFSError && (err.status === 404 || err.status === 400)) return false;
      throw err;
    }
  },

  async findMergeBase(repo: string, source: string, destination: string): Promise<string> {
    const r = await call(
      `/repositories/${seg(repo)}/refs/${refSeg(source)}/merge/${refSeg(destination)}`,
      mergeBaseSchema,
    );
    return r.base_commit_id;
  },

  /** Returns the merge result, or throws LakeFSError(409) when the merge conflicts. */
  async merge(
    repo: string,
    source: string,
    destination: string,
    message: string | undefined,
    metadata: Record<string, string>,
  ): Promise<string> {
    const r = await call(
      `/repositories/${seg(repo)}/refs/${refSeg(source)}/merge/${refSeg(destination)}`,
      mergeResultSchema,
      { method: 'POST', body: { message: message ?? `merge ${source} into ${destination}`, metadata } },
    );
    return r.reference;
  },

  /** Drops one path's uncommitted change (a put or a delete). The bytes stay in storage; only the staging entry goes. */
  async resetObject(repo: string, branch: string, path: string): Promise<void> {
    await call(`/repositories/${seg(repo)}/branches/${refSeg(branch)}/reset`, null, {
      method: 'PUT',
      body: { type: 'object', path },
      noBody: true,
    });
  },

  async revert(repo: string, branch: string, ref: string): Promise<void> {
    await call(`/repositories/${seg(repo)}/branches/${refSeg(branch)}/revert`, null, {
      method: 'POST',
      body: { ref: toLakeRef(ref), parent_number: 0 },
      noBody: true,
    });
  },
};

import {
  type AccessEntry,
  type AccessRole,
  type AgentKeyView,
  type CreateAgentRequest,
  type CreateAgentResponse,
  type RenewAgentKeyRequest,
  type RenewAgentKeyResponse,
  type DeleteTreeResponse,
  type RotateKeyResponse,
  type SessionResponse,
  accessEntry,
  createAgentRequest,
  renewAgentKeyRequest,
  renewAgentKeyResponse,
  createAgentResponse,
  deleteTreeRequest,
  deleteTreeResponse,
  keyPolicy,
  listAccessResponse,
  listAgentsResponse,
  revokeAccessResponse,
  removeAgentMembershipResponse,
  revokeAgentKeyResponse,
  rotateKeyResponse,
  sessionResponse,
} from '@rift/shared';
import {
  type AccountView,
  type CreateSpaceResponse,
  type MemberView,
  type SpaceView,
  accountView,
  createSpaceResponse,
  listMembersResponse,
  listSpacesResponse,
  logoutResponse,
  memberView,
  refreshResponse,
  removeMemberResponse,
  type RefreshResponse,
  type Change,
  type CommitView,
  type DownloadUrlResponse,
  type EditRequest,
  type EditResponse,
  editRequest,
  editResponse,
  type ErrorBody,
  type StatResponse,
  type TreeEntry,
  type UploadUrlResponse,
  type WhoamiResponse,
  changesResponse,
  commitView,
  downloadUrlResponse,
  errorBody,
  listBranchesResponse,
  logResponse,
  mergeResponse,
  statResponse,
  treeResponse,
  uploadUrlResponse,
  whoamiResponse,
  branchView,
  createBranchRequest,
  commitRequest,
  copyRequest,
  linkRequest,
  mergeRequest,
  revertRequest,
  uploadUrlRequest,
  downloadUrlRequest,
  type MergeResponse,
  type GrepEvent,
  type GrepRequest,
  grepEvent,
  type LinkDelete,
  type LinkPut,
  type LinkResult,
  linkBatchRequest,
  linkBatchResponse,
  downloadUrlsRequest,
  downloadUrlsResponse,
  uploadUrlsRequest,
  uploadUrlsResponse,
  putRequest,
} from '@rift/shared';
import { z } from 'zod';
import { type Session, type SessionCache, keyHash } from './session-cache';

/**
 * The API address must be https, so keys never travel in clear. `--insecure` (or RIFT_INSECURE=1) allows http,
 * for a local server only. main.ts turns the flag into the variable.
 */
export function secureApiUrl(raw: string): string {
  const allowHttp = process.env.RIFT_INSECURE === '1';
  const check = z.url({
    protocol: allowHttp ? /^https?$/ : /^https$/,
    error: 'the Rift API address must start with https://. For a local http server, pass --insecure or set RIFT_INSECURE=1',
  });
  const result = check.safeParse(raw);
  if (!result.success) throw new Error(result.error.issues[0]?.message ?? 'invalid Rift API address');
  return raw;
}

/** A batch answer must list the requested paths, in the same order. Anything else is a broken answer. */
function inOrder<T extends { path: string }>(paths: string[], results: T[]): T[] {
  const same = results.length === paths.length && results.every((r, i) => r.path === paths[i]);
  if (!same) throw new Error('the Rift API answered for different paths than it was asked for');
  return results;
}

/** A non-2xx answer from the Rift API, with its code and message. */
export class RiftApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly conflicts: string[];
  readonly deletes: string[];
  constructor(status: number, body: ErrorBody | null, fallback: string) {
    super(body?.message ?? fallback);
    this.status = status;
    this.code = body?.code ?? 'internal';
    this.conflicts = body?.conflicts ?? [];
    this.deletes = body?.deletes ?? [];
  }
}

/** The error for a non-2xx answer: its JSON body when it has one, else the status. */
async function apiError(res: Response): Promise<RiftApiError> {
  let parsed: ErrorBody | null = null;
  try {
    const candidate = errorBody.safeParse(JSON.parse(await res.text()));
    if (candidate.success) parsed = candidate.data;
  } catch {
    /* not JSON */
  }
  return new RiftApiError(res.status, parsed, `HTTP ${res.status}`);
}

/** Reads an API answer: throws RiftApiError on non-2xx, otherwise parses the body with the schema. */
async function readJson<T>(res: Response, method: string, path: string, schema: z.ZodType<T>): Promise<T> {
  if (!res.ok) throw await apiError(res);
  const text = await res.text();
  const parsed = schema.safeParse(text ? JSON.parse(text) : null);
  if (!parsed.success) {
    throw new Error(`unexpected response from ${method} ${path}: ${parsed.error.issues[0]?.message}`);
  }
  return parsed.data;
}

/**
 * Who a request speaks for: the token to send, and how to get a new one when the server says the last has expired.
 * A static credential (an agent's key) cannot be renewed.
 */
export interface Credential {
  token(): Promise<string>;
  renew?(): Promise<string>;
  /** Called when the server refused the token for a reason other than expiry: drop whatever was kept of it. */
  forget?(): Promise<void>;
}

/** A credential whose token never changes: an agent's key, or a token given in RIFT_KEY. */
export const staticCredential = (token: string): Credential => ({ token: async () => token });

interface Call {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  url: string;
  body?: unknown;
  accept: 'application/json' | 'application/x-ndjson';
  /** Null for the sign-in calls, which need no token. */
  credential: Credential | null;
}

async function isTokenExpired(res: Response): Promise<boolean> {
  const body: unknown = await res.clone().json().catch(() => null);
  return (body as { code?: unknown } | null)?.code === 'token_expired';
}

/**
 * One HTTP call. A 401 with code token_expired renews the credential and retries the call once. A second 401 is an
 * error, so a broken refresh cannot loop. Any other 401, and a 401 on the retry, makes the credential forget its token.
 */
async function exchange(call: Call): Promise<Response> {
  const send = (token: string | null) =>
    fetch(call.url, {
      method: call.method,
      headers: {
        Accept: call.accept,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(call.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: call.body !== undefined ? JSON.stringify(call.body) : undefined,
    });
  const cred = call.credential;
  if (!cred) return send(null);
  const res = await send(await cred.token());
  if (res.status !== 401) return res;
  if (cred.renew && (await isTokenExpired(res))) {
    const retry = await send(await cred.renew());
    if (retry.status === 401) await cred.forget?.();
    return retry;
  }
  await cred.forget?.();
  return res;
}

/** A JSON call. The answer is parsed with the schema, or the error is raised. */
async function callJson<T>(call: Omit<Call, 'accept'>, schema: z.ZodType<T>): Promise<T> {
  const res = await exchange({ ...call, accept: 'application/json' });
  return readJson(res, call.method, new URL(call.url).pathname, schema);
}

/** A call that needs no token: the browser sign-in exchange, and the refresh. */
export async function postPublic<T>(apiUrl: string, path: string, body: unknown, schema: z.ZodType<T>): Promise<T> {
  return callJson({ method: 'POST', url: new URL(path, secureApiUrl(apiUrl)).toString(), body, credential: null }, schema);
}

export interface TreeRemoval {
  deleted: number;
  failed: DeleteTreeResponse['failed'];
}

/** Calls `page` with each reply's `after` until `more` is false, and adds up the replies. */
export async function deleteAllPages(page: (after?: string) => Promise<DeleteTreeResponse>): Promise<TreeRemoval> {
  const total: TreeRemoval = { deleted: 0, failed: [] };
  let after: string | undefined;
  for (let more = true; more; ) {
    const reply = await page(after);
    total.deleted += reply.deleted;
    total.failed.push(...reply.failed);
    ({ after, more } = reply);
  }
  return total;
}

/** Talks only to the Rift API. Every response is parsed with the shared zod schemas. */
export class RiftClient {
  readonly apiUrl: string;

  constructor(
    apiUrl: string,
    readonly workspace: string,
    private readonly credential: Credential,
  ) {
    this.apiUrl = secureApiUrl(apiUrl);
  }

  private url(path: string, query?: Record<string, string | number | boolean | undefined>): string {
    const u = new URL(`/v1/ws/${encodeURIComponent(this.workspace)}${path}`, this.apiUrl);
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v !== undefined) u.searchParams.set(k, String(v));
    }
    return u.toString();
  }

  private call<T>(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    schema: z.ZodType<T>,
    opts: { query?: Record<string, string | number | boolean | undefined>; body?: unknown } = {},
  ): Promise<T> {
    return callJson({ method, url: this.url(path, opts.query), body: opts.body, credential: this.credential }, schema);
  }

  // --- identity -------------------------------------------------------------

  whoami(): Promise<WhoamiResponse> {
    return this.call('GET', '/whoami', whoamiResponse);
  }

  // --- branches and history --------------------------------------------------

  async listBranches(): Promise<Array<{ name: string; commit_id: string }>> {
    return (await this.call('GET', '/branches', listBranchesResponse)).results;
  }

  /** One lookup by name (P2.3 D2). The exact-name check stays here as a second guard. */
  async getBranch(name: string): Promise<{ name: string; commit_id: string } | undefined> {
    const { results } = await this.call('GET', '/branches', listBranchesResponse, { query: { name } });
    return results.find((b) => b.name === name);
  }

  async createBranch(name: string, from: string): Promise<{ name: string; commit_id: string }> {
    createBranchRequest.parse({ name, from });
    return this.call('POST', '/branches', branchView, { body: { name, from } });
  }

  async deleteBranch(name: string): Promise<void> {
    await this.call('DELETE', '/branches', z.unknown(), { query: { name } });
  }

  async log(ref: string, amount = 50): Promise<CommitView[]> {
    return (await this.call('GET', '/log', logResponse, { query: { ref, amount } })).results;
  }

  async commit(branch: string, message: string): Promise<CommitView> {
    commitRequest.parse({ branch, message });
    return this.call('POST', '/commit', commitView, { body: { branch, message } });
  }

  async merge(
    source: string,
    destination: string,
    opts: { message?: string; allowDeletes?: boolean } = {},
  ): Promise<MergeResponse> {
    const body = { source, destination, message: opts.message, allow_deletes: opts.allowDeletes ?? false };
    mergeRequest.parse(body);
    return this.call('POST', '/merge', mergeResponse, { body });
  }

  async revert(branch: string, commit: string): Promise<void> {
    revertRequest.parse({ branch, commit });
    await this.call('POST', '/revert', z.unknown(), { body: { branch, commit } });
  }

  async diff(left: string, right: string): Promise<Change[]> {
    return (await this.call('GET', '/diff', changesResponse, { query: { left, right } })).results;
  }

  async changes(branch: string): Promise<Change[]> {
    return (await this.call('GET', '/changes', changesResponse, { query: { branch } })).results;
  }

  // --- objects --------------------------------------------------------------

  /**
   * One level under `prefix`, or everything under it when recursive. A glob keeps only the names that match
   * (find). Follows the cursor to the end.
   */
  async tree(ref: string, prefix = '', recursive = false, glob?: string): Promise<TreeEntry[]> {
    const out: TreeEntry[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.call('GET', '/tree', treeResponse, {
        query: { ref, path: prefix, recursive: String(recursive), glob, cursor, limit: 1000 },
      });
      out.push(...page.results);
      cursor = page.next_cursor ?? undefined;
    } while (cursor);
    return out;
  }

  async stat(ref: string, path: string): Promise<StatResponse> {
    return this.call('GET', '/stat', statResponse, { query: { ref, path } });
  }

  /** A presigned GET, or with `inline` the bytes themselves when the object is small (P2.12). */
  async downloadUrl(ref: string, path: string, inline = false): Promise<DownloadUrlResponse> {
    const body = { ref, path, inline };
    downloadUrlRequest.parse(body);
    return this.call('POST', '/download-url', downloadUrlResponse, { body });
  }

  async uploadUrl(branch: string, path: string): Promise<UploadUrlResponse> {
    uploadUrlRequest.parse({ branch, path });
    return this.call('POST', '/upload-url', uploadUrlResponse, { body: { branch, path } });
  }

  /** A file up to inlineLimits.putMaxBytes in one call: the bytes travel in the body and the server stages and links them. */
  async putInline(branch: string, path: string, bytes: Buffer, ifMatch?: string): Promise<StatResponse> {
    const body = {
      branch,
      path,
      content_base64: bytes.toString('base64'),
      ...(ifMatch !== undefined ? { if_match: ifMatch } : {}),
    };
    putRequest.parse(body);
    return this.call('POST', '/put', statResponse, { body });
  }

  // --- batches (P2.7): the sync commands send chunks of paths, not one request per file ----

  /** Presigned GETs for many paths at one ref, in one call. Throws if a path is not there. */
  async downloadUrls(ref: string, paths: string[]): Promise<Map<string, string>> {
    downloadUrlsRequest.parse({ ref, paths });
    const { results } = await this.call('POST', '/download-urls', downloadUrlsResponse, { body: { ref, paths } });
    const urls = new Map<string, string>();
    for (const r of inOrder(paths, results)) {
      if ('error' in r) throw new Error(`${r.path} is not on ${ref}`);
      urls.set(r.path, r.url);
    }
    return urls;
  }

  /** Presigned PUTs for many paths on one branch, in one call. Each path comes with the upload_id its link must name. */
  async uploadUrls(branch: string, paths: string[]): Promise<Map<string, { url: string; uploadId: string }>> {
    uploadUrlsRequest.parse({ branch, paths });
    const { results } = await this.call('POST', '/upload-urls', uploadUrlsResponse, { body: { branch, paths } });
    return new Map(inOrder(paths, results).map((r) => [r.path, { url: r.url, uploadId: r.upload_id }]));
  }

  /** Links staged files and removes paths in one call. Each result says whether that item landed. */
  async linkBatch(branch: string, puts: LinkPut[], deletes: LinkDelete[]): Promise<LinkResult[]> {
    const body = { branch, puts, deletes };
    linkBatchRequest.parse(body);
    return (await this.call('POST', '/link-batch', linkBatchResponse, { body })).results;
  }

  async link(args: {
    branch: string;
    path: string;
    checksum: string;
    size: number;
    uploadId: string;
    ifMatch?: string | 'absent';
  }): Promise<StatResponse> {
    const body = {
      branch: args.branch,
      path: args.path,
      checksum: args.checksum,
      size: args.size,
      upload_id: args.uploadId,
      ...(args.ifMatch !== undefined ? { if_match: args.ifMatch } : {}),
    };
    linkRequest.parse(body);
    return this.call('POST', '/link', statResponse, { body });
  }

  /** Server-side partial edit: the server replaces each `old` once and links the result, uncommitted. */
  async edit(body: EditRequest): Promise<EditResponse> {
    editRequest.parse(body);
    return this.call('POST', '/edit', editResponse, { body });
  }

  /** Server-side copy. The new path is an uncommitted change on dst.ref. */
  async copy(src: { ref: string; path: string }, dst: { ref: string; path: string }): Promise<StatResponse> {
    const body = { src_ref: src.ref, src_path: src.path, branch: dst.ref, path: dst.path };
    copyRequest.parse(body);
    return this.call('POST', '/copy', statResponse, { body });
  }

  async deleteObject(branch: string, path: string): Promise<void> {
    await this.call('DELETE', '/object', z.unknown(), { query: { branch, path } });
  }

  /** Removes every file under the folder `prefix` (P2.17), a page per call, until the server has no more. */
  async deleteTree(branch: string, prefix: string): Promise<TreeRemoval> {
    return deleteAllPages(async (after) => {
      const body = { branch, prefix, after };
      deleteTreeRequest.parse(body);
      return this.call('POST', '/delete-tree', deleteTreeResponse, { body });
    });
  }

  /** POST /grep as NDJSON: yields each hit as it arrives, then the summary. Every line is checked with the schema. */
  async *grep(body: GrepRequest): AsyncGenerator<GrepEvent> {
    const res = await exchange({
      method: 'POST',
      url: this.url('/grep'),
      body,
      accept: 'application/x-ndjson',
      credential: this.credential,
    });
    if (!res.ok || !res.body) throw await apiError(res);
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffered = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffered += value;
      for (let nl = buffered.indexOf('\n'); nl !== -1; nl = buffered.indexOf('\n')) {
        const line = buffered.slice(0, nl);
        buffered = buffered.slice(nl + 1);
        if (line.trim() !== '') yield parseGrepLine(line);
      }
    }
    if (buffered.trim() !== '') yield parseGrepLine(buffered);
  }
}

function parseGrepLine(line: string): GrepEvent {
  const parsed = grepEvent.safeParse(JSON.parse(line));
  if (!parsed.success) throw new Error(`unexpected grep line from the API: ${parsed.error.issues[0]?.message}`);
  return parsed.data;
}

/** Calls the account routes with an account key (rak_): spaces only, never files. */
export class AccountClient {
  readonly apiUrl: string;

  constructor(
    apiUrl: string,
    private readonly credential: Credential,
  ) {
    this.apiUrl = secureApiUrl(apiUrl);
  }

  private call<T>(method: Call['method'], path: string, schema: z.ZodType<T>, body?: unknown): Promise<T> {
    return callJson({ method, url: new URL(path, this.apiUrl).toString(), body, credential: this.credential }, schema);
  }

  account(): Promise<AccountView> {
    return this.call('GET', '/v1/account', accountView);
  }

  logout(): Promise<void> {
    return this.call('POST', '/v1/auth/logout', logoutResponse).then(() => undefined);
  }

  spaces(): Promise<SpaceView[]> {
    return this.call('GET', '/v1/spaces', listSpacesResponse).then((r) => r.results);
  }

  createSpace(slug: string): Promise<CreateSpaceResponse> {
    return this.call('POST', '/v1/spaces', createSpaceResponse, { slug });
  }

  members(slug: string): Promise<MemberView[]> {
    return this.call('GET', `/v1/spaces/${encodeURIComponent(slug)}/members`, listMembersResponse).then((r) => r.results);
  }

  addMember(slug: string, email: string, role: string): Promise<MemberView> {
    return this.call('POST', `/v1/spaces/${encodeURIComponent(slug)}/members`, memberView, { email, role });
  }

  setMemberRole(slug: string, email: string, role: string): Promise<MemberView> {
    return this.call('PATCH', memberPath(slug, email), memberView, { role });
  }

  async removeMember(slug: string, email: string): Promise<void> {
    await this.call('DELETE', memberPath(slug, email), removeMemberResponse);
  }

  /** Who may sign in and create spaces. Administrators only. */
  listAccess(): Promise<AccessEntry[]> {
    return this.call('GET', '/v1/account/access', listAccessResponse).then((r) => r.results);
  }

  grantAccess(email: string, role: AccessRole): Promise<AccessEntry> {
    return this.call('POST', '/v1/account/access', accessEntry, { email, role });
  }

  async revokeAccess(email: string): Promise<void> {
    await this.call('DELETE', `/v1/account/access/${encodeURIComponent(email)}`, revokeAccessResponse);
  }

  // --- agents: made and listed by a person (access token), per space ---

  createAgent(slug: string, body: CreateAgentRequest): Promise<CreateAgentResponse> {
    createAgentRequest.parse(body);
    return this.call('POST', `/v1/spaces/${encodeURIComponent(slug)}/agents`, createAgentResponse, body);
  }

  /** The owner or a space admin moves that key's expiry. The secret is not in the answer. */
  renewAgent(slug: string, id: string, body: RenewAgentKeyRequest): Promise<RenewAgentKeyResponse> {
    renewAgentKeyRequest.parse(body);
    const path = `/v1/spaces/${encodeURIComponent(slug)}/agents/${encodeURIComponent(id)}/renew`;
    return this.call('POST', path, renewAgentKeyResponse, body);
  }

  listAgents(slug: string): Promise<AgentKeyView[]> {
    return this.call('GET', `/v1/spaces/${encodeURIComponent(slug)}/agents`, listAgentsResponse).then((r) => r.results);
  }

  revokeAgentKey(slug: string, id: string) {
    return this.call('DELETE', `/v1/spaces/${encodeURIComponent(slug)}/agents/${encodeURIComponent(id)}`, revokeAgentKeyResponse);
  }

  /** Takes an agent out of the space (a space admin or the agent's owner). Its keys there are revoked. */
  removeAgentMembership(slug: string, id: string) {
    const path = `/v1/spaces/${encodeURIComponent(slug)}/agents/${encodeURIComponent(id)}/membership`;
    return this.call('DELETE', path, removeAgentMembershipResponse);
  }
}

function memberPath(slug: string, email: string): string {
  return `/v1/spaces/${encodeURIComponent(slug)}/members/${encodeURIComponent(email)}`;
}

/** The refresh call, for the credential of a signed-in person. */
export function refreshAccessToken(apiUrl: string, refreshToken: string): Promise<RefreshResponse> {
  return postPublic(apiUrl, '/v1/auth/refresh', { refresh_token: refreshToken }, refreshResponse);
}

// --- agent keys: an agent's key (rk_) mints a session (rst_), rotates itself, or renews its own expiry ---

/** A session token. It works in every space the agent is a member of. The key is sent here and nowhere else. */
export function mintSession(apiUrl: string, key: string): Promise<SessionResponse> {
  return callJson(
    { method: 'POST', url: new URL('/v1/agent/session', secureApiUrl(apiUrl)).toString(), credential: staticCredential(key) },
    sessionResponse,
  );
}

/** Moves the key's expiry. The id and the secret stay. An expired key is refused; the owner renews that one. */
export function renewAgentKey(apiUrl: string, key: string, body: RenewAgentKeyRequest): Promise<RenewAgentKeyResponse> {
  renewAgentKeyRequest.parse(body);
  return callJson(
    { method: 'POST', url: new URL('/v1/agent/renew', secureApiUrl(apiUrl)).toString(), body, credential: staticCredential(key) },
    renewAgentKeyResponse,
  );
}

/** Replaces the key. The new one lives as long as the old one did, from now; the old one keeps opening sessions for the overlap window. */
export function rotateAgentKey(apiUrl: string, key: string): Promise<RotateKeyResponse> {
  return callJson(
    { method: 'POST', url: new URL('/v1/agent/rotate', secureApiUrl(apiUrl)).toString(), credential: staticCredential(key) },
    rotateKeyResponse,
  );
}

/**
 * An agent's key, used for its file requests as session tokens. A session is taken from memory, else from the
 * cache (when one is given), else minted from the key; it is minted again shortly before it ends. A minted session is
 * saved to the cache so the next process can use it. The key itself never goes on a file route.
 */
export function agentCredential(apiUrl: string, key: string, cache?: SessionCache): Credential {
  const hash = keyHash(key);
  let session: Session | null = null;
  let minting: Promise<string> | null = null;
  const fresh = (s: Session): boolean => s.endsAt - keyPolicy.sessionRenewSeconds * 1000 > Date.now();
  /** Calls that need a session together share one minting. `replace` drops the old one first (it was refused). */
  const mint = (replace: boolean): Promise<string> => {
    minting ??= (async () => {
      if (replace) {
        session = null;
        await cache?.drop();
      }
      const s = await mintSession(apiUrl, key);
      session = { token: s.session_token, endsAt: Date.now() + s.expires_in * 1000 };
      await cache?.save(hash, session);
      return s.session_token;
    })().finally(() => {
      minting = null;
    });
    return minting;
  };
  return {
    async token() {
      if (session && fresh(session)) return session.token;
      if (minting) return minting;
      const loaded = (await cache?.load(hash)) ?? null;
      // A mint that finished while the cache was read has the session to use. Do not write the old load over it.
      if (session && fresh(session)) return session.token;
      if (minting) return minting;
      session = loaded;
      return session && fresh(session) ? session.token : mint(false);
    },
    renew: () => mint(true),
    async forget() {
      session = null;
      await cache?.drop();
    },
  };
}

export type { TreeEntry, StatResponse, WhoamiResponse, Change, CommitView };

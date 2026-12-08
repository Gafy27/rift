import { z } from 'zod';
import { editLimits } from './edit';
import {
  ACCESS_TOKEN_SECONDS,
  LOOPBACK_CALLBACK_PATH,
  agentKeyLifetimeChoices,
  isWellFormedAccessToken,
  isWellFormedKey,
  isWellFormedRefreshToken,
  isWellFormedSessionToken,
  keyPolicy,
} from './keys';
import { mountLimits } from './mount';
import { PRINCIPAL_KINDS, ROLES } from './policy';
import { transferLimits } from './transfer';

// ---------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------

/** Workspace slug. Also the lakeFS repository name, so it follows lakeFS's rules. */
export const workspaceSlug = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{2,62}$/, 'workspace must be 3-63 chars: a-z, 0-9, hyphen');

/**
 * Branch names are segments joined by "/" (e.g. agent/research-bot/notes). A segment is letters, digits,
 * underscore and single dashes. lakeFS allows no "/" in branch ids, so the lakeFS client stores "/" as "--".
 * That mapping round-trips only because a segment never contains "--" and never starts or ends with "-".
 */
const BRANCH_SEGMENT = '[A-Za-z0-9_]+(?:-[A-Za-z0-9_]+)*';
export const branchName = z
  .string()
  .min(1)
  .max(200)
  .regex(new RegExp(`^${BRANCH_SEGMENT}(?:/${BRANCH_SEGMENT})*$`), 'branch names are segments of letters, digits, _ and single - joined by /');

/** Any lakeFS ref: a branch name or a commit id. */
export const ref = z
  .string()
  .min(1)
  .max(1024)
  .regex(/^[^\s\x00-\x1f]+$/, 'ref must not contain whitespace or control characters');

/** Object path relative to the branch root. No leading slash, no empty, `.` or `..` segments. */
export const objectPath = z
  .string()
  .min(1, 'path must not be empty')
  .max(1024)
  .refine((p) => !p.startsWith('/') && !p.endsWith('/'), 'path must not start or end with /')
  .refine((p) => !/[\x00-\x1f\\]/.test(p), 'path must not contain control characters or backslashes')
  .refine(
    (p) => p.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..'),
    'path segments must be non-empty and must not be . or ..',
  );

/** Content checksum. For single-part S3 uploads this is the MD5 hex digest. */
export const checksum = z.string().min(1).max(128);

export const role = z.enum(ROLES);
export const principalKind = z.enum(PRINCIPAL_KINDS);
export const isoDateTime = z.iso.datetime();

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export const ERROR_CODES = [
  'bad_request',
  'unauthorized',
  'forbidden',
  'not_found',
  'conflict',
  'deletes_pending',
  'precondition_failed',
  /** changes-since cannot answer from the commit the client holds. The client relists with /tree. */
  'resync',
  /** A commit with `expect` found staged changes it did not expect. Nothing was committed. */
  'foreign_staged',
  /** The access token expired. The client refreshes it once and retries the request once. */
  'token_expired',
  'payload_too_large',
  'unsupported_media_type',
  'rate_limited',
  'internal',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

/**
 * Every error body is `{code, message}`. Merge conflicts carry the conflicting paths in `conflicts`;
 * a merge that would delete files carries them in `deletes`.
 */
export const errorBody = z.object({
  code: z.enum(ERROR_CODES),
  message: z.string(),
  conflicts: z.array(z.string()).optional(),
  deletes: z.array(z.string()).optional(),
  /** foreign_staged: the staged paths that differ from `expect`. */
  staged: z.array(z.string()).optional(),
});
export type ErrorBody = z.infer<typeof errorBody>;

// ---------------------------------------------------------------------------
// Browser sign-in and access. A person signs in with Google and gets an account key (rak_).
// An administrator decides who may create spaces: the grants live in the database, not in configuration.
// ---------------------------------------------------------------------------

export const emailAddress = z.email().transform((e) => e.trim().toLowerCase());

/** The CLI's listener: plain http, on this machine only, at LOOPBACK_CALLBACK_PATH. */
export function isLoopbackCallback(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === 'http:' &&
    (url.hostname === '127.0.0.1' || url.hostname === 'localhost') &&
    url.port !== '' &&
    url.pathname === LOOPBACK_CALLBACK_PATH
  );
}

const loopbackCallback = z
  .string()
  .refine(isLoopbackCallback, `callback must be http://127.0.0.1 or localhost with a port, at ${LOOPBACK_CALLBACK_PATH}`);

/** Chosen by the CLI. Only the CLI that picked it can finish the sign-in. */
const loginState = z.string().regex(/^[A-Za-z0-9_-]{22,128}$/, 'state is not well formed');

/** A token of 32 random bytes, base64url: the browser session and the handoff code. */
export const loginToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/, 'the sign-in token is not well formed');

/** Six digits, emailed to an address that has no Google account. */
export const loginCode = z.string().regex(/^\d{6}$/, 'the sign-in code is not well formed');

/** The sign-in page. The CLI names its state and its loopback callback. Email is only for the code path. */
export const browserLoginRequest = z.object({
  email: emailAddress.optional(),
  state: loginState,
  callback: loopbackCallback,
});
export type BrowserLoginRequest = z.infer<typeof browserLoginRequest>;

/** The CLI trades the one-time code from the browser for an account key. */
export const browserExchangeRequest = z.object({
  code: loginToken,
  state: loginState,
});
export type BrowserExchangeRequest = z.infer<typeof browserExchangeRequest>;

export const accessTokenString = z.string().refine(isWellFormedAccessToken, 'not an access token');
export const refreshTokenString = z.string().refine(isWellFormedRefreshToken, 'not a refresh token');

/**
 * A finished sign-in: the access token (sent on every request, valid for expires_in seconds) and the refresh token
 * (kept on the machine, used only to get a new access token). Both are shown once.
 */
export const signInResponse = z.object({
  account: z.object({ id: z.uuid(), name: z.string(), email: z.string() }),
  access_token: accessTokenString,
  expires_in: z.literal(ACCESS_TOKEN_SECONDS),
  refresh_token: refreshTokenString,
});
export type SignInResponse = z.infer<typeof signInResponse>;

export const refreshRequest = z.object({ refresh_token: refreshTokenString });
export const refreshResponse = z.object({ access_token: accessTokenString, expires_in: z.literal(ACCESS_TOKEN_SECONDS) });
export type RefreshResponse = z.infer<typeof refreshResponse>;

export const logoutResponse = z.object({ revoked: z.literal(true) });

/** `admin` may manage access. `creator` may create spaces. */
export const accessRole = z.enum(['admin', 'creator']);
export type AccessRole = z.infer<typeof accessRole>;

export const accessGrantRequest = z.object({ email: emailAddress, role: accessRole });
export type AccessGrantRequest = z.infer<typeof accessGrantRequest>;

export const accessEntry = z.object({
  email: z.string(),
  role: accessRole,
  granted_by: z.string().nullable(),
  created_at: isoDateTime,
});
export type AccessEntry = z.infer<typeof accessEntry>;
export const listAccessResponse = z.object({ results: z.array(accessEntry) });
export const revokeAccessResponse = z.object({ email: z.string(), revoked: z.literal(true) });

export const whoamiResponse = z.object({
  workspace: workspaceSlug,
  principal: z.object({
    id: z.uuid(),
    kind: principalKind,
    name: z.string(),
    owner_id: z.uuid().nullable(),
  }),
  /** The access token (rak_) or the agent key (rk_) behind a session. `expires_at` is when that key stops working. */
  key: z.object({
    id: z.uuid(),
    role,
    expires_at: isoDateTime.nullable(),
  }),
  /** Set when the caller used a session token (rst_): when it stops working. Null for an access token. */
  session: z.object({ expires_at: isoDateTime }).nullable(),
  /** An agent's branches live under this prefix. Null for a person. */
  branch_prefix: z.string().nullable(),
});
export type WhoamiResponse = z.infer<typeof whoamiResponse>;

// ---------------------------------------------------------------------------
// Accounts and spaces. An account key (rak_) creates spaces; an agent's key (rk_) is made through a space.
// ---------------------------------------------------------------------------

export const accountView = z.object({ id: z.uuid(), name: z.string(), email: z.string() });
export type AccountView = z.infer<typeof accountView>;

/** A space the signed-in person is a member of, with their role in it. */
export const spaceView = z.object({ slug: workspaceSlug, role, created_at: isoDateTime });
export type SpaceView = z.infer<typeof spaceView>;
export const listSpacesResponse = z.object({ results: z.array(spaceView) });

export const createSpaceRequest = z.object({ slug: workspaceSlug });
export type CreateSpaceRequest = z.infer<typeof createSpaceRequest>;

/** The creator becomes the space's admin. No key is returned: the person uses their access token. */
export const createSpaceResponse = z.object({ space: spaceView });
export type CreateSpaceResponse = z.infer<typeof createSpaceResponse>;

// Memberships: who may use a space, and with which role. Only humans are members in this phase.
export const memberView = z.object({ email: z.string().nullable(), role, kind: principalKind });
export type MemberView = z.infer<typeof memberView>;
export const listMembersResponse = z.object({ results: z.array(memberView) });
export const addMemberRequest = z.object({ email: emailAddress, role });
export type AddMemberRequest = z.infer<typeof addMemberRequest>;
export const setMemberRoleRequest = z.object({ role });
export type SetMemberRoleRequest = z.infer<typeof setMemberRoleRequest>;
export const removeMemberResponse = z.object({ email: z.string(), removed: z.literal(true) });

// Operator bootstrap (POST /v1/workspaces, gated by RIFT_BOOTSTRAP_SECRET). The admin is made a member; they sign in.
export const createWorkspaceRequest = z.object({
  slug: workspaceSlug,
  admin_name: z.string().trim().min(1).max(100),
  admin_email: emailAddress,
});
export const createWorkspaceResponse = z.object({
  workspace: workspaceSlug,
  default_branch: z.literal('main'),
  admin: z.object({ id: z.uuid(), name: z.string(), email: z.string(), kind: z.literal('human') }),
});
export type CreateWorkspaceResponse = z.infer<typeof createWorkspaceResponse>;

// ---------------------------------------------------------------------------
// Keys: agent keys (rk_) belong to an agent, not to a space. A write member makes them. A person gets access from a membership, not a key.
// ---------------------------------------------------------------------------

// Agent names appear in branch names (agent/<name>/<topic>), so they must fit the branch grammar.
export const agentName = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(new RegExp(`^${BRANCH_SEGMENT}$`), 'agent names use letters, digits, _ and single - (they appear in branch names)');

/** An agent is read or write. Admin is refused: an agent never manages the space. */
export const agentRole = z.enum(['read', 'write'], { error: 'an agent role is read or write; agents cannot be admins' });
export type AgentRole = z.infer<typeof agentRole>;

/** A key's lifetime in seconds: the default, or the maximum. Anything else is refused. Absent on create means the default; absent on renew means the key's current lifetime. */
const agentKeyLifetime = z
  .number()
  .int()
  .refine(
    (n) => agentKeyLifetimeChoices.includes(n),
    `an agent key is ${keyPolicy.agentKeyDefaultDays}d or ${keyPolicy.agentKeyMaxDays}d`,
  )
  .optional();

/** Puts the caller's agent of this name in a space with this role. The agent and its first key are made if it is new. */
export const createAgentRequest = z.object({
  name: agentName,
  role: agentRole,
  expires_in: agentKeyLifetime,
});
export type CreateAgentRequest = z.infer<typeof createAgentRequest>;

/** Moves one key's expiry. `expires_in` as for a new agent; absent keeps the key's current lifetime. */
export const renewAgentKeyRequest = z.object({ expires_in: agentKeyLifetime });
export type RenewAgentKeyRequest = z.infer<typeof renewAgentKeyRequest>;

/** Renewal keeps the key id and the secret, so the answer is only the new expiry. */
export const renewAgentKeyResponse = z.object({ expires_at: isoDateTime });
export type RenewAgentKeyResponse = z.infer<typeof renewAgentKeyResponse>;

export const agentKeyView = z.object({
  id: z.uuid(),
  principal_id: z.uuid(),
  name: z.string(),
  /** The agent's role in the space the listing or the call is about. */
  role: agentRole,
  /** The person who made the agent. Its access never exceeds theirs in a space. */
  owner: z.string().nullable(),
  expires_at: isoDateTime,
  revoked_at: isoDateTime.nullable(),
  created_at: isoDateTime,
});
export type AgentKeyView = z.infer<typeof agentKeyView>;

/**
 * The agent and its key. `token` is the full rk_ secret, returned exactly once, when this call made the key; the server
 * keeps only its hash. It is null when the agent already had a key and was only added to this space: the key it has works here.
 */
export const createAgentResponse = z.object({
  key: agentKeyView,
  token: z
    .string()
    .refine(isWellFormedKey, 'not an agent key')
    .nullable(),
});
export type CreateAgentResponse = z.infer<typeof createAgentResponse>;

export const listAgentsResponse = z.object({ results: z.array(agentKeyView) });

/** A session token: sent on every file request, in any space the agent is a member of, for `expires_in` seconds. */
export const sessionResponse = z.object({
  session_token: z.string().refine(isWellFormedSessionToken, 'not a session token'),
  expires_in: z.number().int().positive(),
});
export type SessionResponse = z.infer<typeof sessionResponse>;

/** The replacement key of a rotation. It lives as long as the key it replaces, counted from now. */
export const rotateKeyResponse = z.object({
  id: z.uuid(),
  token: z.string().refine(isWellFormedKey, 'not an agent key'),
  expires_at: isoDateTime,
});
export type RotateKeyResponse = z.infer<typeof rotateKeyResponse>;

export const revokeAgentKeyResponse = z.object({ id: z.uuid(), revoked_at: isoDateTime });

/** The agent whose membership in the space was removed, named by its key. Its keys are revoked only if this was its last space. */
export const removeAgentMembershipResponse = z.object({ id: z.uuid(), removed: z.literal(true) });

// ---------------------------------------------------------------------------
// Branches and reads
// ---------------------------------------------------------------------------

export const branchView = z.object({ name: z.string(), commit_id: z.string() });
export const listBranchesResponse = z.object({ results: z.array(branchView) });

export const createBranchRequest = z.object({ name: branchName, from: ref });

export const treeEntry = z.object({
  path: z.string(),
  type: z.enum(['object', 'prefix']),
  size_bytes: z.number().int().nonnegative().nullable(),
  checksum: z.string().nullable(),
  mtime: z.number().int().nullable(),
});
export type TreeEntry = z.infer<typeof treeEntry>;

export const treeResponse = z.object({
  ref: z.string(),
  prefix: z.string(),
  results: z.array(treeEntry),
  next_cursor: z.string().nullable(),
});
export type TreeResponse = z.infer<typeof treeResponse>;

export const statResponse = z.object({
  path: z.string(),
  checksum: z.string(),
  size_bytes: z.number().int().nonnegative(),
  mtime: z.number().int(),
  content_type: z.string().nullable(),
});
export type StatResponse = z.infer<typeof statResponse>;

/** `inline` asks for the bytes in the answer when the object is small (inlineLimits.catMaxBytes). */
export const downloadUrlRequest = z.object({ ref, path: objectPath, inline: z.boolean().default(false) });
/** A presigned URL, or the bytes themselves when `inline` was asked and the object is small enough. */
export const downloadUrlResponse = z.union([
  z.object({
    url: z.url(),
    /** Unix epoch seconds. */
    expires_at: z.number().int(),
  }),
  z.object({ content_base64: z.base64() }),
]);
export type DownloadUrlResponse = z.infer<typeof downloadUrlResponse>;

// ---------------------------------------------------------------------------
// Writes: upload-url -> PUT bytes -> link -> commit
// ---------------------------------------------------------------------------

/** Names one presigned upload (the pending row). /link and each link-batch put must name the upload they link. */
export const uploadId = z.uuid();

export const uploadUrlRequest = z.object({ branch: branchName, path: objectPath });
export const uploadUrlResponse = z.object({
  url: z.url(),
  method: z.literal('PUT'),
  expires_at: z.number().int(),
  upload_id: uploadId,
});
export type UploadUrlResponse = z.infer<typeof uploadUrlResponse>;

/** The checksum last seen for a path, or `absent` to create only. A mismatch returns 412. */
export const ifMatch = z.union([z.literal('absent'), checksum]);

/** One file whose bytes are already staged under `upload_id`. Used alone by /link and in a batch by /link-batch. */
export const linkPut = z.object({
  upload_id: uploadId,
  path: objectPath,
  checksum,
  size: z.number().int().nonnegative(),
  if_match: ifMatch.optional(),
});
export type LinkPut = z.infer<typeof linkPut>;
export const linkRequest = linkPut.extend({ branch: branchName });
export type LinkRequest = z.infer<typeof linkRequest>;
export const linkResponse = statResponse;

/**
 * Small-file write in one call (P2.12): the bytes travel base64 in the body, and the server stages and links them.
 * The server computes the checksum itself. Decoded size is checked against inlineLimits.putMaxBytes in the route.
 */
export const putRequest = z.object({
  branch: branchName,
  path: objectPath,
  if_match: ifMatch.optional(),
  content_base64: z.base64(),
});
export type PutRequest = z.infer<typeof putRequest>;

/**
 * Server-side copy: `src_ref:src_path` becomes `branch:path`, uncommitted. The bytes never leave storage.
 * `dst_if_match` is the checksum last seen at the destination, or `absent` to create only. A mismatch is a 412 and
 * nothing changes. Without it the copy overwrites.
 */
export const copyRequest = z.object({
  src_ref: ref,
  src_path: objectPath,
  branch: branchName,
  path: objectPath,
  dst_if_match: ifMatch.optional(),
});
export type CopyRequest = z.infer<typeof copyRequest>;

// ---------------------------------------------------------------------------
// Server-side edit (P2.8). The server reads the file, replaces each `old` once, and links the result as one
// uncommitted change. Only the changed text travels; the file itself never does.
// ---------------------------------------------------------------------------

/** Text travels as UTF-8, and a lone surrogate has no UTF-8 form, so it is refused. */
export const editPair = z.object({
  old: z
    .string()
    .min(1)
    .refine((s) => s.isWellFormed(), 'text must be valid Unicode'),
  new: z.string().refine((s) => s.isWellFormed(), 'text must be valid Unicode'),
});
export type EditPair = z.infer<typeof editPair>;

export const editRequest = z.object({
  branch: branchName,
  path: objectPath,
  edits: z.array(editPair).min(1).max(editLimits.maxEdits),
  /** The checksum the caller read. A file that has changed since is refused with 412. Never `absent`: an edit needs a file. */
  if_match: checksum.refine((v) => v !== 'absent', 'if_match is a checksum, not absent').optional(),
});
export type EditRequest = z.infer<typeof editRequest>;

export const editResponse = z.object({
  path: z.string(),
  checksum,
  size_bytes: z.number().int().nonnegative(),
});
export type EditResponse = z.infer<typeof editResponse>;

// ---------------------------------------------------------------------------
// Batches (P2.7): many paths per request. The CLI sends at most transferLimits.chunk paths at a time.
// The single-file routes above stay for cat, put and rm.
// ---------------------------------------------------------------------------

/** A batch names each path at most once: two entries for one path would race each other. */
function uniquePaths(paths: string[], ctx: z.RefinementCtx): void {
  const seen = new Set<string>();
  for (const p of paths) {
    if (seen.has(p)) {
      ctx.addIssue({ code: 'custom', message: `${p} is listed more than once` });
      return;
    }
    seen.add(p);
  }
}

const batchPaths = z.array(objectPath).min(1).max(transferLimits.maxPaths);

export const downloadUrlsRequest = z.object({ ref, paths: batchPaths }).superRefine((b, ctx) => uniquePaths(b.paths, ctx));

/** One entry per requested path, in request order. A path missing at `ref` is `not_found`; the batch still succeeds. */
export const downloadUrlsResponse = z.object({
  results: z.array(
    z.union([
      z.object({
        path: z.string(),
        url: z.url(),
        expires_at: z.number().int(),
        checksum: z.string(),
        size_bytes: z.number().int().nonnegative(),
      }),
      z.object({ path: z.string(), error: z.literal('not_found') }),
    ]),
  ),
});

export const uploadUrlsRequest = z.object({ branch: branchName, paths: batchPaths }).superRefine((b, ctx) => uniquePaths(b.paths, ctx));
export const uploadUrlsResponse = z.object({
  results: z.array(
    z.object({ path: z.string(), url: z.url(), method: z.literal('PUT'), expires_at: z.number().int(), upload_id: uploadId }),
  ),
});

/** A delete names the checksum it expects. A path already gone counts as done. */
export const linkDelete = z.object({ path: objectPath, if_match: checksum });
export type LinkDelete = z.infer<typeof linkDelete>;

export const linkBatchRequest = z
  .object({
    branch: branchName,
    puts: z.array(linkPut).default([]),
    deletes: z.array(linkDelete).default([]),
  })
  .superRefine((b, ctx) => {
    const all = [...b.puts, ...b.deletes].map((e) => e.path);
    if (all.length === 0) ctx.addIssue({ code: 'custom', message: 'name at least one put or delete' });
    if (all.length > transferLimits.maxPaths) {
      ctx.addIssue({ code: 'custom', message: `at most ${transferLimits.maxPaths} paths per request` });
    }
    uniquePaths(all, ctx);
  });

/**
 * One result per put and per delete. Not a transaction: some items can land and others not. `conflict` means the
 * precondition failed, `no_upload` means no staged bytes exist for the path, `error` is anything else.
 */
export const linkBatchResponse = z.object({
  results: z.array(
    z.object({
      path: z.string(),
      op: z.enum(['put', 'delete']),
      status: z.enum(['ok', 'conflict', 'no_upload', 'error']),
      message: z.string().optional(),
    }),
  ),
});
export type LinkResult = z.infer<typeof linkBatchResponse>['results'][number];

export const changeType = z.enum(['added', 'removed', 'changed', 'conflict', 'prefix_changed']);
export const change = z.object({
  type: changeType,
  path: z.string(),
  path_type: z.enum(['object', 'common_prefix']),
  size_bytes: z.number().int().nullable(),
});
export type Change = z.infer<typeof change>;
export const changesResponse = z.object({ results: z.array(change) });

/** One staged path a commit expects: its checksum, or null for a delete. */
export const expectedChange = z.object({ path: objectPath, checksum: checksum.nullable() });
export type ExpectedChange = z.infer<typeof expectedChange>;

export const commitRequest = z.object({
  branch: branchName,
  message: z.string().trim().min(1).max(2000),
  /**
   * Commit only if the staged set is exactly this (same paths, same checksums). Otherwise 409 foreign_staged and
   * nothing is committed. Without it, everything staged is committed.
   */
  expect: z
    .array(expectedChange)
    .max(mountLimits.maxChanges)
    .superRefine((list, ctx) => uniquePaths(list.map((e) => e.path), ctx))
    .optional(),
});
export type CommitRequest = z.infer<typeof commitRequest>;

export const commitView = z.object({
  id: z.string(),
  message: z.string(),
  author: z.string(),
  committer: z.string(),
  creation_date: z.number().int(),
  parents: z.array(z.string()),
});
export type CommitView = z.infer<typeof commitView>;
export const logResponse = z.object({ results: z.array(commitView) });

export const diffQuery = z.object({ left: ref, right: ref });

/** A lakeFS commit id: lowercase hex. */
export const commitId = z.string().regex(/^[0-9a-f]{40,64}$/, 'since must be a commit id');

/** What changed on a branch since a commit the client holds (P11.1 S1). */
export const changesSinceQuery = z.object({
  branch: branchName,
  since: commitId,
  /** Opaque: the `next_cursor` of the previous page. */
  cursor: z.string().max(4096).optional(),
  limit: z.coerce.number().int().min(1).max(mountLimits.pageSize).default(mountLimits.pageSize),
});
export const changeSinceEntry = z.object({
  path: z.string(),
  op: z.enum(['put', 'delete']),
  /** Present for a put. */
  checksum: checksum.optional(),
  size_bytes: z.number().int().nonnegative().optional(),
  mtime: z.number().optional(),
});
export type ChangeSinceEntry = z.infer<typeof changeSinceEntry>;
/** `head` is the branch's last commit. Staged entries come with every answer until they are committed. */
export const changesSinceResponse = z.object({
  head: z.string(),
  results: z.array(changeSinceEntry),
  next_cursor: z.string().nullable(),
});
export type ChangesSinceResponse = z.infer<typeof changesSinceResponse>;
export const diffResponse = z.object({ results: z.array(change) });

export const mergeRequest = z.object({
  source: branchName,
  destination: branchName,
  message: z.string().trim().max(2000).optional(),
  /** Without this, a merge that would delete files the destination still has is refused (deletes_pending). */
  allow_deletes: z.boolean().default(false),
});
export type MergeRequest = z.infer<typeof mergeRequest>;
/** `deleted` lists the files this merge deleted from the destination (empty for most merges). */
export const mergeResponse = z.object({
  reference: z.string(),
  commit_id: z.string().nullable(),
  deleted: z.array(z.string()),
});
export type MergeResponse = z.infer<typeof mergeResponse>;

export const revertRequest = z.object({ branch: branchName, commit: ref });
export type RevertRequest = z.infer<typeof revertRequest>;

// ---------------------------------------------------------------------------
// Query strings (GET and DELETE routes read parameters from the URL)
// ---------------------------------------------------------------------------

/** Branch names contain slashes, so they travel in query strings, never in path segments. */
export const branchNameQuery = z.object({ name: branchName });
// Not branchName: an unknown or malformed name must get the same empty answer as a missing branch (P2.3 D2).
export const listBranchesQuery = z.object({ name: z.string().min(1).optional() });
export const branchQuery = z.object({ branch: branchName });
/** `if_match` makes the delete conditional: it applies only while the object still has this checksum. */
export const objectQuery = z.object({ branch: branchName, path: objectPath, if_match: checksum.optional() });
export const statQuery = z.object({ ref, path: objectPath });
export const logQuery = z.object({
  ref,
  amount: z.coerce.number().int().min(1).max(500).default(50),
});
export const keyIdParam = z.uuid();

/** A directory prefix for listings. Empty means the root. */
export const treePrefix = z
  .string()
  .max(1024)
  .refine((p) => !p.startsWith('/') && !/[\x00-\x1f\\]/.test(p), 'invalid prefix')
  .refine((p) => p.split('/').every((seg) => seg !== '..' && seg !== '.'), 'invalid prefix');
/** A name glob for find and grep --glob, such as *.ts. It is matched under the listed path. */
export const globPattern = z.string().min(1).max(512);

/**
 * P2.17: `rm -r`. One call lists one page of keys under `prefix/`, deletes it, and answers with the cursor for the
 * next call. `prefix` is a folder, never the branch root, so it cannot be empty.
 */
export const deleteTreeRequest = z.object({ branch: branchName, prefix: treePrefix.min(1), after: z.string().max(4096).optional() });
export type DeleteTreeRequest = z.infer<typeof deleteTreeRequest>;

export const deleteTreeResponse = z.object({
  deleted: z.number().int().nonnegative(),
  failed: z.array(z.object({ path: z.string(), reason: z.string() })),
  /** The next call's `after`. */
  after: z.string(),
  more: z.boolean(),
});
export type DeleteTreeResponse = z.infer<typeof deleteTreeResponse>;

export const treeQuery = z.object({
  ref,
  path: treePrefix.default(''),
  recursive: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  /** find (P2.6 D1): keep only names that match. Lists recursively. See nameMatches in the API. */
  glob: globPattern.optional(),
  cursor: z.string().max(4096).optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(1000),
});

// ---------------------------------------------------------------------------
// Search (P2.6). `find` filters names in GET /tree. `grep` scans file text in POST /grep, as NDJSON.
// ---------------------------------------------------------------------------

export const grepFlags = z.object({
  ignore_case: z.boolean().default(false),
  /** Match the pattern as plain text, not as a regular expression. */
  fixed: z.boolean().default(false),
  /** Print each file once, with its path only (grep -l). */
  files_only: z.boolean().default(false),
  /** Stop after this many matches (grep -m). The budget in the API still applies. */
  max_count: z.number().int().min(1).optional(),
});

/**
 * Where a budget-stopped grep ended (P2.15 D2). `commit` is the snapshot scanned. `path` is the file to read next, and
 * `line` is how many of its lines are done (0 when none are). Send it back as `resume`, with the same pattern and flags.
 */
export const grepResume = z.object({
  commit: ref,
  path: objectPath,
  line: z.number().int().nonnegative(),
});
export type GrepResume = z.infer<typeof grepResume>;

export const grepRequest = z.object({
  ref,
  pattern: z.string().min(1).max(4096),
  path: treePrefix.default(''),
  glob: globPattern.optional(),
  flags: grepFlags.prefault({}),
  resume: grepResume.optional(),
});
export type GrepRequest = z.input<typeof grepRequest>;

/** One hit. With files_only, only path is set. */
export const grepMatch = z.object({
  type: z.literal('match'),
  path: z.string(),
  line: z.number().int().min(1).optional(),
  text: z.string().optional(),
});
export type GrepMatch = z.infer<typeof grepMatch>;

export const grepSkipReason = z.enum(['binary', 'too_large']);
export const grepTruncation = z.enum(['bytes', 'matches', 'time']);

/** The last line of every grep response. files_skipped is the count of `skipped`. */
export const grepSummary = z.object({
  type: z.literal('summary'),
  files_scanned: z.number().int().nonnegative(),
  files_skipped: z.number().int().nonnegative(),
  skipped: z.array(z.object({ path: z.string(), reason: grepSkipReason })),
  matches: z.number().int().nonnegative(),
  truncated: z.boolean(),
  truncated_reason: grepTruncation.nullable(),
  /** Set only on a budget stop. Exit code 2 goes with it. */
  resume: grepResume.optional(),
});
export type GrepSummary = z.infer<typeof grepSummary>;

export const grepEvent = z.discriminatedUnion('type', [grepMatch, grepSummary]);
export type GrepEvent = z.infer<typeof grepEvent>;

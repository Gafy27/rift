import { parseArgs, type ParseArgsConfig } from 'node:util';
import { objectPath, ref } from '@rift/shared';
import { z } from 'zod';
import { AccountClient, type Credential, RiftApiError, RiftClient, agentCredential, refreshAccessToken } from '../client';
import { ACCOUNT_SLOT, AGENT_SLOT, REFRESH_SLOT, canonicalApi, loadSecret, readConfig, storeSecret } from '../config';
import { sessionCache } from '../session-cache';
import { resolveBranch, resolveSpace } from '../resolve';
import { findRoot, readState, type State } from '../state';

/** Exit codes: 0 ok, 2 bad usage, 4 sync stopped because the branch moved, 1 any other failure. */
export const EXIT_FAILURE = 1;
export const EXIT_USAGE = 2;
export const EXIT_BRANCH_MOVED = 4;

const KIB = 1024;
const SHORT_ID = 12;

/** `if_match` value that creates a path only when it is missing. Same literal as the API schema. */
export const ABSENT = 'absent';

export const pathKind = z.enum(['file', 'dir']);

/** An error meant for the user: printed without a stack. */
export class CliError extends Error {
  constructor(
    message: string,
    readonly exitCode: number = EXIT_FAILURE,
  ) {
    super(message);
  }
}

export function fail(message: string): never {
  throw new CliError(message);
}

/** A mistake in the command line: exit 2. */
export function usage(message: string): never {
  throw new CliError(message, EXIT_USAGE);
}

/** One line for a failed zod check: `path: message`, or just the message when the issue has no path. */
export function issueLine(err: z.ZodError): string {
  const issue = err.issues[0];
  const where = issue?.path.join('.');
  return where ? `${where}: ${issue?.message}` : (issue?.message ?? 'invalid input');
}

export interface Context {
  api: string;
  workspace: string;
  client: RiftClient;
  /** The clone root when the current directory is inside a clone, else null. */
  root: string | null;
  state: State | null;
  /** The branch bare paths use: the clone's, else RIFT_BRANCH, else the one `rift use` stored. */
  branch: string | undefined;
}

export interface SpaceOptions {
  /** --space (or its hidden alias --workspace). */
  space?: string;
  /** Ignore the clone in the current directory. `rift clone` names its own space and must not inherit one. */
  ignoreClone?: boolean;
}

/** Where a command points: the API and the space name, without loading a key. */
export interface Target {
  api: string | undefined;
  space: string | undefined;
  root: string | null;
  state: State | null;
  branch: string | undefined;
}

/** The `--space` that `takeSpace` removed from the command line. */
export const selected: { space?: string } = {};

const SPACE_FLAG = '--space';
const spaceName = z.string({ error: `${SPACE_FLAG} needs a space name` }).regex(/^[^-]/, `${SPACE_FLAG} needs a space name`);

/**
 * Removes `--space NAME` and `--space=NAME` from the arguments, so every command accepts it before or after its own
 * flags, and keeps the last one in `selected`. Nothing after a bare `--` is touched. A missing value, or one that starts
 * with `-`, is a usage error (a ZodError, exit 2).
 */
export function takeSpace(args: string[]): string[] {
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') return [...rest, ...args.slice(i)];
    if (arg === SPACE_FLAG) selected.space = spaceName.parse(args[++i]);
    else if (arg.startsWith(`${SPACE_FLAG}=`)) selected.space = spaceName.parse(arg.slice(SPACE_FLAG.length + 1));
    else rest.push(arg);
  }
  return rest;
}

export async function spaceFor(opts: SpaceOptions = {}): Promise<Target> {
  const root = opts.ignoreClone ? null : findRoot();
  const state = root ? await readState(root) : null;
  const config = await readConfig();
  const picked = resolveSpace({
    flag: opts.space ?? selected.space,
    env: process.env.RIFT_SPACE,
    clone: state?.workspace,
    configured: config.current_space,
  });
  if (!picked.ok) fail(picked.message);
  const branch = resolveBranch({
    env: process.env.RIFT_BRANCH,
    clone: state?.branch,
    stored: picked.space ? config.branches?.[picked.space] : undefined,
  });
  const api = state?.api ?? process.env.RIFT_API_URL ?? config.api_url;
  return { api: api ? canonicalApi(api) : undefined, space: picked.space, root, state, branch };
}

const NOT_SIGNED_IN = 'not signed in. Run: rift login';
const SIGN_IN_ENDED = 'your sign-in has ended. Run: rift login';

/**
 * The agent key stored on this machine for a space, and the slot it is in. The machine's agent key (`rift agent login`)
 * serves every space; a key an older login stored under the space's own name is used when there is no such key.
 */
export async function storedAgentKey(api: string, space: string): Promise<{ key: string; slot: string } | null> {
  for (const slot of [AGENT_SLOT, space]) {
    const key = await loadSecret(api, slot);
    if (key) return { key, slot };
  }
  return null;
}

/**
 * The credential a space command uses: RIFT_KEY from the environment when set (an agent's key); else the signed-in
 * person's access token, when this machine has one; else the agent key stored on this machine. An agent key is turned
 * into session tokens for each request; the session is kept between commands (session-cache.ts).
 */
export async function credentialFor(api: string, space: string): Promise<Credential> {
  const source = await credentialSource(api, space);
  if (source.kind === 'env') return agentCredential(api, source.key, sessionCache(api, space));
  if (source.kind === 'account') return accountCredential(api);
  return agentCredential(api, source.key, sessionCache(api, space));
}

/** Which credential applies, in the order credentialFor uses it. `rift mount` hands the kind, not the key, to rift-fuse. */
export async function credentialSource(api: string, space: string): Promise<{ kind: 'env' | 'agent'; key: string } | { kind: 'account' }> {
  const fromEnv = process.env.RIFT_KEY;
  if (fromEnv) return { kind: 'env', key: fromEnv };
  if (await loadSecret(api, ACCOUNT_SLOT)) return { kind: 'account' };
  const stored = await storedAgentKey(api, space);
  if (stored) return { kind: 'agent', key: stored.key };
  return fail(`no access to space ${space} on this machine. Run: rift login`);
}

/**
 * The signed-in person's credential. The stored access token is used as it is. When the server says it has expired, a
 * new one is made from the stored refresh token. Calls that find it expired together share one renewal.
 */
export function accountCredential(api: string): Credential {
  let renewing: Promise<string> | null = null;
  return {
    async token() {
      const token = await loadSecret(api, ACCOUNT_SLOT);
      if (!token) fail(NOT_SIGNED_IN);
      return token;
    },
    renew() {
      renewing ??= renewAccessToken(api).finally(() => {
        renewing = null;
      });
      return renewing;
    },
  };
}

async function renewAccessToken(api: string): Promise<string> {
  const refresh = await loadSecret(api, REFRESH_SLOT);
  if (!refresh) fail(SIGN_IN_ENDED);
  try {
    const fresh = await refreshAccessToken(api, refresh);
    await storeSecret(api, ACCOUNT_SLOT, fresh.access_token);
    return fresh.access_token;
  } catch (err) {
    if (err instanceof RiftApiError && err.status === 401) fail(SIGN_IN_ENDED);
    throw err;
  }
}

/** The API, space and credential for a command. Fails with a hint when the space is unknown or not signed in. */
export async function context(opts: SpaceOptions = {}): Promise<Context> {
  const target = await spaceFor(opts);
  if (!target.api) fail('no Rift API configured. Run: rift login');
  if (!target.space) fail('no space selected. Run: rift space use <name>, or pass --space');

  return {
    api: target.api,
    workspace: target.space,
    client: new RiftClient(target.api, target.space, await credentialFor(target.api, target.space)),
    root: target.root,
    state: target.state,
    branch: target.branch,
  };
}

/** The account client, signed in as the person on this machine. */
export async function accountContext(): Promise<{ api: string; account: AccountClient }> {
  const config = await readConfig();
  const given = process.env.RIFT_API_URL ?? config.api_url;
  if (!given) fail('no Rift API configured. Run: rift login');
  const api = canonicalApi(given);
  return { api, account: new AccountClient(api, accountCredential(api)) };
}

/** Like context(), but requires being inside a clone. */
export async function cloneContext(): Promise<Context & { root: string; state: State }> {
  const ctx = await context();
  if (!ctx.root || !ctx.state) fail('not inside a rift clone. Run: rift clone <space>/<branch>');
  return { ...ctx, root: ctx.root, state: ctx.state };
}

function parse(args: string[], options: ParseArgsConfig['options']) {
  try {
    return parseArgs({ args, options, allowPositionals: true, strict: true });
  } catch (err) {
    usage((err as Error).message);
  }
}

function flagType(schema: z.ZodType): { type: 'string' | 'boolean'; multiple?: boolean } {
  let current = schema;
  for (;;) {
    const def = current.def as { type?: string; innerType?: z.ZodType; in?: z.ZodType };
    if (def.type === 'boolean') return { type: 'boolean' };
    if (def.type === 'array') return { type: 'string', multiple: true };
    if (def.innerType) {
      current = def.innerType as z.ZodType;
      continue;
    }
    if (def.type === 'pipe' && def.in) {
      current = def.in as z.ZodType;
      continue;
    }
    return { type: 'string' };
  }
}

function shortFlag(schema: z.ZodType, name: string): string | undefined {
  const meta = schema.meta();
  if (meta && typeof meta === 'object' && 'short' in meta && typeof meta.short === 'string') return meta.short;
  return name.length === 1 ? name : undefined;
}

/**
 * Flags are one zod object. A one-letter name is also the short flag; `meta({ short })` sets a different one.
 * `_` is the positionals. A failed check exits 2.
 */
export function argv<S extends z.ZodRawShape>(args: string[], shape: S): z.output<z.ZodObject<S>> {
  const options: NonNullable<ParseArgsConfig['options']> = {};
  for (const [name, schema] of Object.entries(shape)) {
    if (name === '_') continue;
    const flag = flagType(schema as z.ZodType);
    const short = shortFlag(schema as z.ZodType, name);
    options[name] = { type: flag.type, ...(short ? { short } : {}), ...(flag.multiple ? { multiple: true } : {}) };
  }
  const { values, positionals } = parse(args, options);
  const parsed = z.object(shape).safeParse({ ...values, ...('_' in shape ? { _: positionals } : {}) });
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    usage(issue?.path[0] === '_' ? issue.message : issueLine(parsed.error));
  }
  return parsed.data;
}

/** Runs `handlers[args[0]]`. The names are the zod enum, so a subcommand is written once. */
export function dispatch(
  args: string[],
  handlers: Record<string, (rest: string[]) => Promise<number>>,
  text: string,
): Promise<number> {
  const names = Object.keys(handlers);
  const picked = z.enum(names as [string, ...string[]]).safeParse(args[0]);
  if (!picked.success) usage(text);
  return handlers[picked.data]!(args.slice(1));
}

const textArg = (text: string) => z.string({ error: text });

/** At least one positional. Later ones are kept. */
export const args1 = (text: string) => z.tuple([textArg(text)]).rest(z.string());

/** At least two positionals. */
export const args2 = (text: string) => z.tuple([textArg(text), textArg(text)]).rest(z.string());

/** Exactly one positional. */
export const only1 = (text: string) => z.tuple([textArg(text)], { error: text });

/** --space, with --workspace kept as a hidden alias. */
export const spaceFlags = {
  space: z.string().optional().meta({ short: 's' }),
  workspace: z.string().optional().meta({ short: 'w' }),
};

export function spaceFlag(values: { space?: string; workspace?: string }): string | undefined {
  return values.space ?? values.workspace;
}

export function show(json: boolean, value: unknown, text: string): void {
  console.log(json ? JSON.stringify(value) : text);
}

export const NO_BRANCH = 'no branch selected. Run: rift use <branch>';

/** The branch bare paths use, or the hint to pick one. */
export function needBranch(ctx: { branch: string | undefined }): string {
  return ctx.branch ?? fail(NO_BRANCH);
}

/**
 * "[REF:]PATH" as typed. Branch names never contain ":", so the first colon ends the ref. A bare PATH is on `branch`.
 * One leading "/" is dropped and "//" collapses. A 'file' path must be a file path; a 'dir' path may be empty (the
 * branch root) and may end with "/", which is dropped. Anything else invalid fails with one `field: message` line.
 */
export function parseRefPath(
  spec: string,
  branch: string | undefined,
  kind: z.infer<typeof pathKind>,
): { ref: string; path: string } {
  const colon = spec.indexOf(':');
  const rawRef = colon === -1 ? branch : spec.slice(0, colon);
  if (rawRef === undefined) fail(NO_BRANCH);
  let path = (colon === -1 ? spec : spec.slice(colon + 1)).replace(/^\//, '').replace(/\/{2,}/g, '/');
  if (kind === pathKind.enum.dir) path = path.replace(/\/$/, '');
  const checked = z.object({ ref, path: kind === pathKind.enum.dir && path === '' ? z.literal('') : objectPath });
  return checked.parse({ ref: rawRef, path });
}

export function shortId(id: string): string {
  return id.slice(0, SHORT_ID);
}

export function bytes(n: number): string {
  if (n < KIB) return `${n} B`;
  if (n < KIB * KIB) return `${(n / KIB).toFixed(1)} KiB`;
  return `${(n / (KIB * KIB)).toFixed(1)} MiB`;
}

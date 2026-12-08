import { randomBytes } from 'node:crypto';
import { BROWSER_SESSION_DAYS, MINUTE_MS, signInResponse } from '@rift/shared';
import { z } from 'zod';
import { listenForCode, openBrowser } from '../browser';
import { AccountClient, RiftApiError, postPublic } from '../client';
import { forgetSession } from '../session-cache';
import { ACCOUNT_SLOT, REFRESH_SLOT, canonicalApi, forgetSecret, loadSecret, readConfig, storeSecret, storedWhere, updateConfig } from '../config';
import { accountCredential, argv, context, fail, spaceFlag, spaceFlags } from './context';

const emailAddress = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(z.email({ error: '--email needs an address, for example you@example.com' }));
/** How long `rift login` waits for the browser before it gives up. */
const BROWSER_LOGIN_TIMEOUT_MS = 10 * MINUTE_MS;
/** Random bytes behind the state that ties the browser back to this terminal. */
const STATE_BYTES = 24;

/**
 * `rift login` opens the sign-in page in the browser. Google is the primary path. `--email` fills the code form for
 * an address with no Google account. The browser hands back the access token and the refresh token, and both are
 * stored here. An agent does not sign in this way: see rift agent login.
 */
export async function login(args: string[]): Promise<number> {
  const flags = argv(args, { api: z.string().optional(), email: emailAddress.optional() });
  const config = await readConfig();
  const given = flags.api ?? process.env.RIFT_API_URL ?? config.api_url;
  if (!given) fail('pass --api <url> (the Rift API address, for example from the installer)');
  const api = canonicalApi(given);
  return browserLogin(api, flags.email);
}

/** Opens the sign-in page, waits for the browser to hand back a code, and trades it for the sign-in's tokens. */
async function browserLogin(api: string, email: string | undefined): Promise<number> {
  const state = randomBytes(STATE_BYTES).toString('base64url');
  const callback = await listenForCode(state);
  let code: string;
  try {
    const page = new URL('/v1/auth/browser/login', api);
    page.searchParams.set('state', state);
    page.searchParams.set('callback', callback.url);
    if (email !== undefined) page.searchParams.set('email', email);
    console.log(`Sign in to Rift in your browser. If it does not open, visit:\n  ${page}`);
    openBrowser(page.toString());
    code = await callback.wait(BROWSER_LOGIN_TIMEOUT_MS);
  } finally {
    callback.close();
  }

  const done = await postPublic(api, '/v1/auth/browser/exchange', { code, state }, signInResponse).catch(exchangeFailed);
  await storeSecret(api, ACCOUNT_SLOT, done.access_token);
  const where = await storeSecret(api, REFRESH_SLOT, done.refresh_token);
  await updateConfig({ api_url: api });
  console.log(`Signed in as ${done.account.name} (${done.account.email}).`);
  console.log(`Refresh token stored in ${storedWhere(where)}. Access renews itself; after ${BROWSER_SESSION_DAYS} days, sign in again.`);
  console.log('Next: rift space create <name>, or rift space list.');
  return 0;
}

function exchangeFailed(err: unknown): never {
  if (err instanceof RiftApiError && err.status === 401) fail(`${err.message}. Run rift login again.`);
  if (err instanceof RiftApiError && err.status === 403) fail(err.message);
  throw err;
}

/**
 * `rift logout` ends the person's sign-in: the server ends its refresh token and its access tokens, and this machine
 * forgets both. With --space, only that space's stored agent key and its cached session are forgotten.
 */
export async function logout(args: string[]): Promise<number> {
  const flags = argv(args, { ...spaceFlags });
  const config = await readConfig();
  const given = process.env.RIFT_API_URL ?? config.api_url;
  if (!given) fail('nothing to log out of');
  const api = canonicalApi(given);

  const space = spaceFlag(flags);
  if (space) {
    await forgetSecret(api, space);
    await forgetSession(api, space);
    console.log(`Removed the stored key and session for space ${space}.`);
    return 0;
  }

  if (!(await loadSecret(api, ACCOUNT_SLOT)) && !(await loadSecret(api, REFRESH_SLOT))) fail('not signed in');
  await new AccountClient(api, accountCredential(api)).logout().catch((err: unknown) => {
    const why = err instanceof Error ? err.message : 'unknown error';
    console.error(`rift: could not end the sign-in on the server (${why}); removing it from this machine anyway`);
  });
  await forgetSecret(api, ACCOUNT_SLOT);
  await forgetSecret(api, REFRESH_SLOT);
  console.log('Signed out. The sign-in no longer works, on this machine or anywhere its tokens were copied.');
  return 0;
}

export async function whoami(args: string[]): Promise<number> {
  const flags = argv(args, { ...spaceFlags });
  const ctx = await context({ space: spaceFlag(flags) });
  const who = await ctx.client.whoami();
  console.log(`space        ${who.workspace}`);
  console.log(`principal    ${who.principal.name} (${who.principal.kind})`);
  console.log(`principal id ${who.principal.id}`);
  console.log(`role         ${who.key.role}`);
  if (who.branch_prefix) console.log(`branches     ${who.branch_prefix}*`);
  console.log(`key expires  ${who.key.expires_at ?? 'never'}`);
  console.log(`session      ${who.session ? `expires ${who.session.expires_at}` : 'none; signed in as a person'}`);
  return 0;
}

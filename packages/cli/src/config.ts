import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, platform } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';

// User-level settings live outside every repository: ~/.config/rift/.
// Secrets are stored in the OS keychain when one is available, otherwise in credentials.json (mode 0600).
// A secret is never read from a file inside a clone.

const configFile = z.object({
  api_url: z.string().optional(),
  /** The space commands use when no --space, RIFT_SPACE or clone says otherwise. */
  current_space: z.string().optional(),
  /** The branch bare paths use in each space. Set by `rift use`. */
  branches: z.record(z.string(), z.string()).optional(),
  /** Cap of the whole-file cache `rift mount` keeps. Without it the mount settings' default applies. */
  mount_cache_bytes: z.number().int().positive().optional(),
});
export type Config = z.infer<typeof configFile>;

/**
 * Secret slots. A space name is a slot too: the key an older `rift agent login --space` stored for that space. The names
 * below start with "@", which no space name may, so they cannot collide with one.
 */
/** The access token (rak_) of the person who signed in. Sent on every request; renewed with the refresh token. */
export const ACCOUNT_SLOT = '@account';
/** The refresh token (rrt_) of that sign-in. Kept only here; used to get a new access token. */
export const REFRESH_SLOT = '@refresh';
/** The agent key (rk_) of this machine's agent: one per API, whatever spaces the agent works in. */
export const AGENT_SLOT = '@agent';
/** The agent session (rst_) minted from the key, kept so the next command need not mint another. One per space. */
export const sessionSlot = (space: string): string => `@session:${space}`;

/** Where a secret was stored, for the message that says so. */
export function storedWhere(where: 'keychain' | 'file'): string {
  return where === 'keychain' ? 'the OS keychain' : `${configDir()}/credentials.json (mode 600)`;
}

/** Where the installer puts rift: $RIFT_HOME, else ~/.rift. The mount keeps its cache and state under it too. */
export function riftHome(): string {
  return process.env.RIFT_HOME || join(homedir(), '.rift');
}

export function configDir(): string {
  if (process.env.RIFT_CONFIG_DIR) return process.env.RIFT_CONFIG_DIR;
  const base = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(base, 'rift');
}

export async function readConfig(): Promise<Config> {
  const file = join(configDir(), 'config.json');
  if (!existsSync(file)) return {};
  const parsed = configFile.safeParse(JSON.parse(await readFile(file, 'utf8')));
  if (!parsed.success) throw new Error(`${file} is not a valid rift config: ${parsed.error.issues[0]?.message}`);
  return parsed.data;
}

export async function writeConfig(config: Config): Promise<void> {
  await mkdir(configDir(), { recursive: true, mode: 0o700 });
  await writeFile(join(configDir(), 'config.json'), JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
}

const SERVICE = 'rift';

/**
 * One spelling of an API address. The host is lower case and there is no trailing slash, so two writings of the
 * same server share one secret and one session cache.
 */
export function canonicalApi(api: string): string {
  try {
    return new URL(api).href.replace(/\/$/, '');
  } catch {
    return api.trim().replace(/\/+$/, '');
  }
}

/** Account name for a secret: one per (API, slot). */
function account(api: string, slot: string): string {
  return `${canonicalApi(api)}|${slot}`;
}

/** Names this slot may already be stored under, canonical first. */
function accountNames(api: string, slot: string, creds: Credentials): string[] {
  const canon = canonicalApi(api);
  const suffix = `|${slot}`;
  const bare = api.trim().replace(/\/+$/, '');
  const names = new Set<string>([`${canon}${suffix}`, `${bare}${suffix}`, `${bare}/|${slot}`]);
  for (const key of Object.keys(creds)) {
    if (key.endsWith(suffix) && canonicalApi(key.slice(0, -suffix.length)) === canon) names.add(key);
  }
  return [account(api, slot), ...[...names].filter((name) => name !== account(api, slot))];
}

export async function loadSecret(api: string, slot: string): Promise<string | null> {
  const creds = await readCredentials();
  for (const name of accountNames(api, slot, creds)) {
    const hit = keychainGet(name) ?? creds[name];
    if (hit) return hit;
  }
  return null;
}

export async function storeSecret(api: string, slot: string, value: string): Promise<'keychain' | 'file'> {
  const creds = await readCredentials();
  const names = accountNames(api, slot, creds);
  const canon = names[0]!;
  if (keychainSet(canon, value)) {
    for (const name of names) {
      if (name !== canon) keychainDelete(name);
      await forgetFileSecret(name);
    }
    return 'keychain';
  }
  creds[canon] = value;
  for (const name of names) if (name !== canon) delete creds[name];
  await writeCredentials(creds);
  return 'file';
}

export async function forgetSecret(api: string, slot: string): Promise<void> {
  const creds = await readCredentials();
  for (const name of accountNames(api, slot, creds)) {
    keychainDelete(name);
    await forgetFileSecret(name);
  }
}

async function forgetFileSecret(acct: string): Promise<void> {
  const creds = await readCredentials();
  if (acct in creds) {
    delete creds[acct];
    await writeCredentials(creds);
  }
}

type Credentials = Record<string, string>;

async function readCredentials(): Promise<Credentials> {
  const file = join(configDir(), 'credentials.json');
  if (!existsSync(file)) return {};
  return JSON.parse(await readFile(file, 'utf8')) as Credentials;
}

async function writeCredentials(creds: Credentials): Promise<void> {
  await mkdir(configDir(), { recursive: true, mode: 0o700 });
  const file = join(configDir(), 'credentials.json');
  const tmp = `${file}.tmp`;
  await writeFile(tmp, JSON.stringify(creds, null, 2) + '\n', { mode: 0o600 });
  await rename(tmp, file);
  await rm(tmp, { force: true });
}

// --- OS keychain (best effort) ----------------------------------------------

function keychainGet(acct: string): string | null {
  try {
    if (platform() === 'darwin') {
      return execFileSync('security', ['find-generic-password', '-s', SERVICE, '-a', acct, '-w'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim() || null;
    }
    if (platform() === 'linux') {
      return execFileSync('secret-tool', ['lookup', 'service', SERVICE, 'account', acct], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim() || null;
    }
  } catch {
    /* no keychain tool, or no entry */
  }
  return null;
}

function keychainSet(acct: string, key: string): boolean {
  try {
    if (platform() === 'darwin') {
      execFileSync('security', ['add-generic-password', '-U', '-s', SERVICE, '-a', acct, '-w', key], {
        stdio: 'ignore',
      });
      return true;
    }
    if (platform() === 'linux') {
      execFileSync(
        'secret-tool',
        ['store', '--label', `Rift ${acct}`, 'service', SERVICE, 'account', acct],
        { input: key, stdio: ['pipe', 'ignore', 'ignore'] },
      );
      return true;
    }
  } catch {
    /* fall through to the file */
  }
  return false;
}

function keychainDelete(acct: string): void {
  try {
    if (platform() === 'darwin') {
      execFileSync('security', ['delete-generic-password', '-s', SERVICE, '-a', acct], { stdio: 'ignore' });
    } else if (platform() === 'linux') {
      execFileSync('secret-tool', ['clear', 'service', SERVICE, 'account', acct], { stdio: 'ignore' });
    }
  } catch {
    /* nothing to delete */
  }
}

/** Merges fields into the saved config, keeping the rest. */
export async function updateConfig(patch: Partial<Config>): Promise<void> {
  await writeConfig({ ...(await readConfig()), ...patch });
}

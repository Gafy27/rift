import { readFile } from 'node:fs/promises';
import {
  type CreateAgentResponse,
  DAY_MS,
  agentRole,
  createAgentRequest,
  isWellFormedKey,
  keyPolicy,
  renewAgentKeyRequest,
} from '@rift/shared';
import { z } from 'zod';
import { RiftApiError, mintSession, renewAgentKey, rotateAgentKey } from '../client';
import { AGENT_SLOT, storeSecret, storedWhere, updateConfig } from '../config';
import { forgetSession } from '../session-cache';
import { CliError, accountContext, args1, argv, dispatch, fail, spaceFlag, spaceFlags, spaceFor, storedAgentKey, usage } from './context';

// An agent has one key, for every space it is a member of. A person makes the agent and its key in one space (rift agent
// create), adds the same agent to other spaces by running it again there, and the agent's machine stores the key once
// (rift agent login). A key is never printed by login, renewal, rotation or whoami.

/** "30d" or "90d" to seconds. Anything else is refused. */
export function expiresInSeconds(spec: string): number {
  const allowed = new Map<string, number>([
    [`${keyPolicy.agentKeyDefaultDays}d`, keyPolicy.agentKeyDefaultDays],
    [`${keyPolicy.agentKeyMaxDays}d`, keyPolicy.agentKeyMaxDays],
  ]);
  const days = allowed.get(spec);
  if (days === undefined) throw new CliError(`--expires-in is ${[...allowed.keys()].join(' or ')}`);
  return days * (DAY_MS / 1000);
}

export async function agent(args: string[]): Promise<number> {
  return dispatch(
    args,
    { create: agentCreate, renew: agentRenew, login: agentLogin, list: agentList, remove: agentRemove },
    'usage: rift agent create|renew|login|list|remove ...',
  );
}

export async function key(args: string[]): Promise<number> {
  return dispatch(args, { rotate: keyRotate, renew: keyRenew, revoke: keyRevoke }, 'usage: rift key rotate|renew|revoke ...');
}

async function agentCreate(args: string[]): Promise<number> {
  const flags = argv(args, {
    name: z.string({ error: 'pass --name NAME' }),
    role: agentRole,
    'expires-in': z.string().optional(),
    ...spaceFlags,
  });
  const target = await spaceFor({ space: spaceFlag(flags) });
  if (!target.space) fail('no space selected. Pass --space <name>, or run: rift space use <name>');
  const body = createAgentRequest.parse({
    name: flags.name,
    role: flags.role,
    expires_in: flags['expires-in'] === undefined ? undefined : expiresInSeconds(flags['expires-in']),
  });

  const { account } = await accountContext();
  const made = await account.createAgent(target.space, body);
  if (made.token === null) {
    console.log(`Added agent "${made.key.name}" to ${target.space} with role ${body.role}.`);
    console.log(`It keeps its key ${made.key.id} (expires ${made.key.expires_at}); that key now works here too.`);
    return 0;
  }
  printNewKey(made, made.token, target.space, `Created agent "${body.name}" with role ${body.role} in`);
  return 0;
}

/** The owner or a space admin moves that key's expiry. The secret stays, and nothing secret is printed. */
async function agentRenew(args: string[]): Promise<number> {
  const { _: [id], ...flags } = argv(args, {
    'expires-in': z.string().optional(),
    ...spaceFlags,
    _: args1(`usage: rift agent renew <key-id> [--space <name>] [--expires-in ${keyPolicy.agentKeyMaxDays}d]`),
  });
  const target = await spaceFor({ space: spaceFlag(flags) });
  if (!target.space) fail('no space selected. Pass --space <name>, or run: rift space use <name>');
  const body = renewAgentKeyRequest.parse({
    expires_in: flags['expires-in'] === undefined ? undefined : expiresInSeconds(flags['expires-in']),
  });
  const { account } = await accountContext();
  const done = await account.renewAgent(target.space, id, body);
  console.log(`Renewed key ${id}. It expires ${done.expires_at}.`);
  return 0;
}

/** Prints a new agent key once, with the agent it belongs to. The key is never printed again. */
function printNewKey(created: CreateAgentResponse, token: string, space: string, headline: string): void {
  const k = created.key;
  console.log(`${headline} "${k.name}" in ${space}.`);
  console.log(`  key id   ${k.id}`);
  console.log(`  expires  ${k.expires_at}`);
  console.log('');
  console.log('Key (shown once; store it now):');
  console.log(token);
  console.log('');
  console.log("On the agent's machine: rift agent login --key-file PATH   (or --key-stdin)");
  console.log(`It works in every space the agent is added to; add it to another with: rift agent create --name ${k.name} --role read|write --space <name>`);
}

/**
 * Stores this machine's agent key, after checking the server accepts it. The key serves every space the agent is a
 * member of, so no space is needed. It comes from stdin or a file, never from the command line, so it stays out of argv
 * and shell history.
 */
async function agentLogin(args: string[]): Promise<number> {
  const flags = argv(args, {
    'key-stdin': z.boolean().default(false),
    'key-file': z.string().optional(),
    ...spaceFlags,
  });
  const sources = [flags['key-stdin'], flags['key-file'] !== undefined].filter(Boolean).length;
  if (sources !== 1) usage('pass exactly one of --key-stdin or --key-file PATH');

  const target = await spaceFor({ space: spaceFlag(flags) });
  if (!target.api) fail('no API selected. Pass --api, or set RIFT_API_URL');
  const key = (flags['key-stdin'] ? await readStdin() : await readFile(flags['key-file']!, 'utf8')).trim();
  if (!isWellFormedKey(key)) fail('that is not an agent key (rk_...)');

  await mintSession(target.api, key).catch((err: unknown) => {
    if (err instanceof RiftApiError && (err.status === 401 || err.status === 403)) {
      fail(`the server would not accept that key: ${err.message}`);
    }
    throw err;
  });
  const where = await storeSecret(target.api, AGENT_SLOT, key);
  if (target.space) await forgetSession(target.api, target.space);
  await updateConfig({ api_url: target.api, ...(target.space ? { current_space: target.space } : {}) });
  console.log(`Agent key stored in ${storedWhere(where)}. It works in every space the agent is a member of.`);
  return 0;
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) fail('--key-stdin needs the key on stdin, for example: rift agent login --key-stdin < key.txt');
  const chunks: string[] = [];
  for await (const chunk of process.stdin) chunks.push(String(chunk));
  return chunks.join('');
}

async function agentList(args: string[]): Promise<number> {
  const flags = argv(args, { ...spaceFlags });
  const target = await spaceFor({ space: spaceFlag(flags) });
  if (!target.space) fail('no space selected. Pass --space <name>, or run: rift space use <name>');
  const { account } = await accountContext();
  const rows = await account.listAgents(target.space);
  if (rows.length === 0) {
    console.log('No agents.');
    return 0;
  }
  console.log(['KEY ID'.padEnd(36), 'NAME'.padEnd(24), 'ROLE'.padEnd(6), 'OWNER'.padEnd(28), 'STATUS'].join('  '));
  for (const r of rows) {
    const status = r.revoked_at ? `revoked ${r.revoked_at.slice(0, 10)}` : `expires ${r.expires_at.slice(0, 10)}`;
    console.log([r.id, r.name.padEnd(24), r.role.padEnd(6), (r.owner ?? '').padEnd(28), status].join('  '));
  }
  return 0;
}

/**
 * Takes an agent out of one space: its access there ends on the next request. Its key and its other spaces stay, unless
 * this was its last space. A space admin or the agent's owner may do this.
 */
async function agentRemove(args: string[]): Promise<number> {
  const { _: [id], ...flags } = argv(args, {
    ...spaceFlags,
    _: args1('usage: rift agent remove <key-id> [--space <name>]'),
  });
  const target = await spaceFor({ space: spaceFlag(flags) });
  if (!target.space) fail('no space selected. Pass --space <name>, or run: rift space use <name>');
  const { account } = await accountContext();
  const done = await account.removeAgentMembership(target.space, id);
  console.log(`Removed the agent of key ${done.id} from ${target.space}. Its other spaces are unaffected.`);
  return 0;
}

/**
 * Moves the expiry of the agent key stored on this machine. The secret stays, so nothing is written back. An expired
 * key cannot do this; the owner runs `rift agent renew`.
 */
async function keyRenew(args: string[]): Promise<number> {
  const flags = argv(args, { 'expires-in': z.string().optional(), ...spaceFlags });
  const target = await spaceFor({ space: spaceFlag(flags) });
  if (!target.api) fail('no API selected. Pass --api, or set RIFT_API_URL');
  const current = await storedAgentKey(target.api, target.space ?? '');
  if (!current) fail('no agent key is stored on this machine. Run: rift agent login --key-file PATH');
  const body = renewAgentKeyRequest.parse({
    expires_in: flags['expires-in'] === undefined ? undefined : expiresInSeconds(flags['expires-in']),
  });
  const done = await renewAgentKey(target.api, current.key, body);
  console.log(`Renewed the agent key. It expires ${done.expires_at}.`);
  return 0;
}

/**
 * Replaces the agent key stored on this machine with a new one, which lives as long as the old one did, from now. Only
 * the stored key is rotated: a key given in RIFT_KEY lives in memory, and nothing here could store its replacement.
 */
async function keyRotate(args: string[]): Promise<number> {
  const flags = argv(args, { ...spaceFlags });
  const target = await spaceFor({ space: spaceFlag(flags) });
  if (!target.api) fail('no API selected. Pass --api, or set RIFT_API_URL');
  const current = await storedAgentKey(target.api, target.space ?? '');
  if (!current) fail('no agent key is stored on this machine. Run: rift agent login --key-file PATH');

  const next = await rotateAgentKey(target.api, current.key);
  const where = await storeSecret(target.api, current.slot, next.token);
  if (target.space) await forgetSession(target.api, target.space);
  console.log(`Rotated the agent key. The new key expires ${next.expires_at}.`);
  console.log(`Stored in ${storedWhere(where)}. The old key works for ${keyPolicy.rotationOverlapSeconds / 60} more minutes, then stops.`);
  return 0;
}

async function keyRevoke(args: string[]): Promise<number> {
  const { _: [id], ...flags } = argv(args, {
    ...spaceFlags,
    _: args1('usage: rift key revoke <key-id> [--space <name>]'),
  });
  const target = await spaceFor({ space: spaceFlag(flags) });
  if (!target.space) fail('no space selected. Pass --space <name>, or run: rift space use <name>');
  const { account } = await accountContext();
  const done = await account.revokeAgentKey(target.space, id);
  console.log(`Revoked key ${done.id} at ${done.revoked_at}, with every key rotated from it. The agent stops in every space on its next request.`);
  return 0;
}

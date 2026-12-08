import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, readdirSync } from 'node:fs';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  MOUNT_SPEC_FILE,
  MOUNT_STATUS_FILE,
  authorize,
  editLimits,
  mountLimits,
  mountSettings,
  mountSpec,
  mountStatus,
  transferLimits,
  type MountSpec,
  type MountStatus,
} from '@rift/shared';
import { z } from 'zod';
import { ACCOUNT_SLOT, AGENT_SLOT, REFRESH_SLOT, configDir, readConfig, riftHome } from '../config';
import { RULE_FILES } from '../ignore';
import { CliError, argv, context, credentialSource, fail, only1 } from './context';

// `rift mount`, `rift mount BRANCH [DIR]` and `rift umount DIR` (P11.1 C1). The CLI decides everything that needs the
// user's sign-in and policy, writes it as a spec, and starts `rift-fuse`, which reads the credential store itself.

/** Tunables of the commands, not of the mount. Each has its default here. */
const clientSettings = z
  .object({
    readyTimeoutMs: z.number().int().positive().default(30_000),
    unmountTimeoutMs: z.number().int().positive().default(60_000),
    pollMs: z.number().int().positive().default(100),
    logTailLines: z.number().int().positive().default(20),
  })
  .parse({});

/** Names of the files and tools the mount depends on. */
const names = z
  .object({
    fuseDevice: z.string().default('/dev/fuse'),
    unmountTool: z.string().default('fusermount3'),
    binary: z.string().default('rift-fuse'),
    binaryEnv: z.string().default('RIFT_FUSE_BIN'),
    keychainService: z.string().default('rift'),
    keychainTool: z.string().default('secret-tool'),
    keyEnv: z.string().default('RIFT_KEY'),
    stderrFile: z.string().default('rift-fuse.err'),
    idLength: z.number().int().positive().default(12),
  })
  .parse({});

const SLASH = /\//g;

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');

export interface MountDirs {
  cache: string;
  state: string;
  run: string;
}

/** One cache per user; unsent saves per (API, space, branch); status, log and scratch per mount point. */
export function mountDirs(home: string, input: { api: string; space: string; branch: string; mountpoint: string }): MountDirs {
  return {
    cache: join(home, 'mount-cache'),
    state: join(home, 'mounts', 'state', sha(`${input.api}|${input.space}|${input.branch}`).slice(0, names.idLength)),
    run: join(home, 'mounts', 'run', sha(input.mountpoint).slice(0, names.idLength)),
  };
}

/** `./BRANCH`, with "/" in the branch name written as "-". */
export const defaultDir = (branch: string): string => resolve(branch.replace(SLASH, '-'));

export interface SpecInput {
  api: string;
  space: string;
  branch: string;
  principal: string;
  mountpoint: string;
  writable: boolean;
  readOnlyReason: string | null;
  source: 'env' | 'account' | 'agent';
  home: string;
  cacheBytes?: number;
}

export function buildSpec(input: SpecInput): MountSpec {
  return mountSpec.parse({
    version: 1,
    api: input.api,
    insecure: process.env.RIFT_INSECURE === '1',
    space: input.space,
    branch: input.branch,
    principal: input.principal,
    mountpoint: input.mountpoint,
    writable: input.writable,
    read_only_reason: input.readOnlyReason,
    credentials: {
      source: input.source,
      env_var: names.keyEnv,
      config_dir: configDir(),
      service: names.keychainService,
      secret_tool: names.keychainTool,
      account_slot: ACCOUNT_SLOT,
      refresh_slot: REFRESH_SLOT,
      agent_slots: [AGENT_SLOT, input.space],
    },
    dirs: mountDirs(input.home, input),
    rule_files: [...RULE_FILES],
    tree_page_size: transferLimits.maxPaths,
    changes_page_size: mountLimits.pageSize,
    settings: mountSettings.parse({
      binary_probe_bytes: editLimits.binaryProbeBytes,
      ...(input.cacheBytes !== undefined ? { cache_bytes: input.cacheBytes } : {}),
    }),
  });
}

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

function readStatus(run: string): MountStatus | null {
  try {
    const parsed = mountStatus.safeParse(JSON.parse(readFileSync(join(run, MOUNT_STATUS_FILE), 'utf8')));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** One line per fact worth knowing: what the mount is, then what needs the user. */
export function describeMount(status: MountStatus, alive: boolean): string[] {
  const lines = [`${status.mountpoint}  ${status.space}/${status.branch}  ${alive ? status.state : 'dead'}`];
  if (!alive && status.state !== 'stopped') lines.push(`  the mount process is gone. Run: rift umount ${status.mountpoint}`);
  if (!status.writable) lines.push(`  read-only: ${status.read_only_reason ?? 'not allowed to write here'}`);
  if (status.staged > 0) lines.push(`  ${status.staged} change(s) staged, committed after a quiet moment`);
  if (status.autocommit_note) lines.push(`  ${status.autocommit_note.replace('BRANCH', status.branch)}`);
  if (status.foreign_staged.length > 0) {
    lines.push(`  not committing: ${status.foreign_staged.join(', ')} staged by someone else`);
  }
  for (const u of status.unsent) lines.push(`  unsent save: ${u.path}`);
  for (const c of status.conflicts) lines.push(`  conflict copy: ${c.copy} (your bytes; ${c.path} keeps the server's)`);
  for (const m of status.merges) lines.push(`  merged: ${m.path}`);
  return lines;
}

function allStatuses(home: string): Array<{ run: string; status: MountStatus }> {
  const root = join(home, 'mounts', 'run');
  if (!existsSync(root)) return [];
  return readdirSync(root).flatMap((id) => {
    const status = readStatus(join(root, id));
    return status ? [{ run: join(root, id), status }] : [];
  });
}

function listMounts(): number {
  const live = allStatuses(riftHome()).filter(({ status }) => status.state !== 'stopped' || isAlive(status.pid));
  if (live.length === 0) {
    console.log('no mounts. Run: rift mount BRANCH');
    return 0;
  }
  for (const { status } of live) for (const line of describeMount(status, isAlive(status.pid))) console.log(line);
  return 0;
}

function needFuse(): void {
  const tool = spawnSync(names.unmountTool, ['--version'], { stdio: 'ignore' });
  if (!existsSync(names.fuseDevice) || tool.status !== 0) {
    fail(`rift mount needs FUSE (${names.fuseDevice} and ${names.unmountTool}), and this machine has none. Use: rift clone SPACE/BRANCH, then rift sync`);
  }
}

function fuseBinary(): string {
  const path = process.env[names.binaryEnv] || join(riftHome(), 'bin', names.binary);
  if (!existsSync(path)) fail(`${path} is not installed. Run: rift update`);
  return path;
}

async function needEmptyDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  if ((await readdir(dir)).length > 0) fail(`${dir} is not empty. Mount into an empty folder`);
}

function tail(file: string): string {
  try {
    return readFileSync(file, 'utf8').trim().split('\n').slice(-clientSettings.logTailLines).join('\n');
  } catch {
    return '';
  }
}

export async function mount(args: string[]): Promise<number> {
  const { _: [branch, folder] } = argv(args, { _: z.tuple([]).rest(z.string()) });
  if (!branch) return listMounts();
  needFuse();
  const binary = fuseBinary();
  const ctx = await context();
  if (!(await ctx.client.getBranch(branch))) fail(`no branch ${branch} in space ${ctx.workspace}. See: rift branch list`);

  const who = await ctx.client.whoami();
  const decision = authorize({ principalId: who.principal.id, kind: who.principal.kind, name: who.principal.name, role: who.key.role }, 'link', { branch });
  const mountpoint = resolve(folder ?? defaultDir(branch));
  const home = riftHome();
  const dirs = mountDirs(home, { api: ctx.api, space: ctx.workspace, branch, mountpoint });
  const running = readStatus(dirs.run);
  if (running && isAlive(running.pid) && running.state !== 'stopped') fail(`${mountpoint} is already mounted`);
  await needEmptyDir(mountpoint);

  const source = (await credentialSource(ctx.api, ctx.workspace)).kind;
  const config = await readConfig();
  const spec = buildSpec({
    api: ctx.api,
    space: ctx.workspace,
    branch,
    principal: who.principal.name,
    mountpoint,
    writable: decision.allowed,
    readOnlyReason: decision.allowed ? null : decision.reason,
    source,
    home,
    cacheBytes: config.mount_cache_bytes,
  });
  await mkdir(dirs.run, { recursive: true, mode: 0o700 });
  const specFile = join(dirs.run, MOUNT_SPEC_FILE);
  await writeFile(specFile, `${JSON.stringify(spec, null, 2)}\n`, { mode: 0o600 });

  const stderrFile = join(dirs.run, names.stderrFile);
  const out = openSync(stderrFile, 'w');
  const child = spawn(binary, [specFile], { detached: true, stdio: ['ignore', out, out], env: process.env });
  closeSync(out);
  child.unref();
  let exited = false;
  child.on('exit', () => (exited = true));

  const deadline = Date.now() + clientSettings.readyTimeoutMs;
  while (Date.now() < deadline) {
    const status = readStatus(dirs.run);
    if (status?.state === 'ready' && status.pid === child.pid) break;
    if (exited) fail(`rift-fuse stopped before the mount was ready:\n${tail(stderrFile)}`);
    await sleep(clientSettings.pollMs);
  }
  if (readStatus(dirs.run)?.state !== 'ready') fail(`the mount was not ready after ${clientSettings.readyTimeoutMs / 1000}s:\n${tail(stderrFile)}`);

  console.log(`mounted ${ctx.workspace}/${branch} at ${mountpoint}`);
  if (!spec.writable) console.log(`read-only: ${spec.read_only_reason}`);
  return 0;
}

export async function umount(args: string[]): Promise<number> {
  const { _: [folder] } = argv(args, { _: only1('usage: rift umount DIR') });
  const mountpoint = resolve(folder);
  const home = riftHome();
  const found = allStatuses(home).find(({ status }) => status.mountpoint === mountpoint);
  const alive = found !== undefined && isAlive(found.status.pid);

  // A dead process leaves a mount that answers ENOTCONN. It is detached lazily; a live one only when nothing uses it.
  const flags = alive ? ['-u'] : ['-uz'];
  const done = spawnSync(names.unmountTool, [...flags, mountpoint], { encoding: 'utf8' });
  const alreadyGone = /not (found|mounted)/i.test(done.stderr);
  if (done.status !== 0 && !alreadyGone) {
    if (alive) fail(`${mountpoint} is in use. Close the files that are open there, then run: rift umount ${folder}`);
    if (found) fail(`${names.unmountTool} ${flags.join(' ')} ${mountpoint} failed: ${done.stderr.trim()}`);
  }
  if (!found) {
    console.log(`${mountpoint} is not a rift mount`);
    return 0;
  }

  const deadline = Date.now() + clientSettings.unmountTimeoutMs;
  while (isAlive(found.status.pid) && Date.now() < deadline) await sleep(clientSettings.pollMs);
  if (isAlive(found.status.pid)) throw new CliError(`unmounted, but rift-fuse (pid ${found.status.pid}) is still finishing its saves`);

  const last = readStatus(found.run) ?? found.status;
  console.log(`unmounted ${mountpoint}`);
  if (last.staged > 0) console.log(`${last.staged} change(s) of this mount are still staged on ${last.branch}. Run: rift commit ${last.branch} -m "message"`);
  if (last.unsent.length > 0) console.log(`${last.unsent.length} save(s) could not be sent and are kept. The next mount of ${last.branch} sends them`);
  return 0;
}

import { z } from 'zod';
import { editLimits } from './edit';
import { keyPolicy } from './keys';
import { mountLimits } from './mount';
import { transferLimits } from './transfer';

// What `rift mount` hands to `rift-fuse` (P11.1 C1), and what `rift-fuse` writes back for `rift mount` to list.
// The CLI builds the spec with these schemas and writes it as JSON. The Rust side reads it with serde, denies unknown
// fields and has no defaults of its own, so a number lives here and nowhere else. A spec the Rust types cannot read
// fails the fixture test in packages/fuse before it ships.

const SECOND_MS = 1000;
const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
const positiveInt = z.number().int().positive();

/** Editor and desktop files that stay in the mount's scratch folder (W2). Gitignore syntax, so a leading # is written \#. */
const JUNK_PATTERNS = ['*.swp', '*.swo', '*.swx', '*~', '.#*', '\\#*#', '4913', '.DS_Store', '._*', 'Thumbs.db', '.~lock.*#'];

/** Every tunable of the mount. Each has its default here; the CLI config may override a few. */
export const mountSettings = z.object({
  /** Time between /changes-since polls. */
  poll_ms: positiveInt.default(3 * SECOND_MS),
  /** The poll interval grows to this while the network is down. */
  poll_backoff_max_ms: positiveInt.default(30 * SECOND_MS),
  /** How long the kernel may keep a name or attributes before asking again. */
  kernel_ttl_ms: positiveInt.default(SECOND_MS),
  /** Whole-file cache cap. */
  cache_bytes: positiveInt.default(10 * GIB),
  /** Eviction runs down to this share of the cap. */
  cache_low_water_percent: z.number().int().min(1).max(99).default(90),
  /** Threads for operations that touch the network, so a slow download never blocks `ls`. */
  workers: positiveInt.default(4),
  /** One API call. */
  api_timeout_ms: positiveInt.default(30 * SECOND_MS),
  /** One S3 transfer, idle time between reads or writes. */
  transfer_timeout_ms: positiveInt.default(5 * 60 * SECOND_MS),
  /** An uncached read fails with EIO after this long without the network. */
  uncached_read_timeout_ms: positiveInt.default(15 * SECOND_MS),
  /** Downloads whose bytes must match the tree's md5: the first try and one retry. */
  download_attempts: positiveInt.default(2),
  /** Clean merges tried against a moving server copy before the conflict copy. */
  merge_attempts: positiveInt.default(3),
  /** Largest file the merge reads into memory. Bigger ones go to a conflict copy. */
  merge_max_bytes: positiveInt.default(32 * MIB),
  /** A file with a NUL byte in this many leading bytes is binary. The same probe as `rift edit`. */
  binary_probe_bytes: positiveInt.default(editLimits.binaryProbeBytes),
  /** A single presigned PUT takes at most this much. */
  max_file_bytes: positiveInt.default(5 * GIB),
  /** Waits before each retry of an unsent save. The last wait repeats. */
  unsent_retry_ms: z.array(positiveInt).min(1).default([SECOND_MS, 5 * SECOND_MS, 30 * SECOND_MS]),
  /** Quiet time after the last upload before the mount commits. */
  autocommit_delay_ms: positiveInt.default(10 * SECOND_MS),
  /** Wait before the next commit try after a foreign_staged refusal or a failure. */
  autocommit_retry_ms: positiveInt.default(60 * SECOND_MS),
  /** `{count}` is the number of paths the commit covers. */
  commit_message: z.string().min(1).default('rift mount: {count} change(s)'),
  /** The word inside the parentheses of a conflict copy's name. */
  conflict_label: z.string().min(1).default('conflict'),
  junk_patterns: z.array(z.string().min(1)).default(JUNK_PATTERNS),
  file_mode: z.number().int().min(0).max(0o777).default(0o644),
  dir_mode: z.number().int().min(0).max(0o777).default(0o755),
  /** Seconds before a session ends at which the mount asks for a new one. */
  session_renew_seconds: positiveInt.default(keyPolicy.sessionRenewSeconds),
  /** Longest list in the status file: unsent saves, conflict copies, merges, foreign paths. */
  status_list_max: positiveInt.default(100),
});
export type MountSettings = z.infer<typeof mountSettings>;

/** Where the mount finds the credential. The Rust side reads these names; it knows none of its own. */
export const mountCredentials = z.strictObject({
  /** Which credential applies, decided by the CLI with the same order as every other command. */
  source: z.enum(['env', 'account', 'agent']),
  /** The variable that holds an agent key when `source` is `env`. */
  env_var: z.string().min(1),
  /** Where config.json and credentials.json live. */
  config_dir: z.string().min(1),
  /** OS keychain service name and the tool that reads it. */
  service: z.string().min(1),
  secret_tool: z.string().min(1),
  account_slot: z.string().min(1),
  refresh_slot: z.string().min(1),
  /** Slots that may hold the agent key, in order. */
  agent_slots: z.array(z.string().min(1)),
});

export const mountDirs = z.strictObject({
  /** Whole-file cache, one per user. */
  cache: z.string().min(1),
  /** Per space and branch: unsent saves survive here between mounts. */
  state: z.string().min(1),
  /** Per mount: status file, log, scratch folder, work files. */
  run: z.string().min(1),
});

export const mountSpec = z.strictObject({
  version: z.literal(1),
  api: z.url(),
  /** An http:// API address is allowed (local development). */
  insecure: z.boolean(),
  space: z.string().min(1),
  branch: z.string().min(1),
  /** The principal's name, for conflict copies. */
  principal: z.string().min(1),
  mountpoint: z.string().min(1),
  /** False when policy denies this key writes on this branch. */
  writable: z.boolean(),
  read_only_reason: z.string().nullable(),
  credentials: mountCredentials,
  dirs: mountDirs,
  /** Rule file names in precedence order; the first one in a folder is used. */
  rule_files: z.array(z.string().min(1)).min(1),
  tree_page_size: positiveInt.max(transferLimits.maxPaths),
  changes_page_size: positiveInt.max(mountLimits.pageSize),
  settings: mountSettings,
});
export type MountSpec = z.infer<typeof mountSpec>;

export const MOUNT_SPEC_FILE = 'mount.json';
export const MOUNT_STATUS_FILE = 'status.json';
export const MOUNT_LOG_FILE = 'mount.log';

const unixMs = z.number().int().nonnegative();

/** What `rift-fuse` publishes for `rift mount` to list. The file is replaced whole on every change. */
export const mountStatus = z.strictObject({
  version: z.literal(1),
  pid: positiveInt,
  state: z.enum(['starting', 'ready', 'stopping', 'stopped']),
  mountpoint: z.string(),
  space: z.string(),
  branch: z.string(),
  writable: z.boolean(),
  read_only_reason: z.string().nullable(),
  head: z.string().nullable(),
  /** Paths this mount staged and has not committed. */
  staged: z.number().int().nonnegative(),
  /** Paths staged by someone else that block the autocommit. */
  foreign_staged: z.array(z.string()),
  unsent: z.array(z.strictObject({ path: z.string(), since: unixMs })),
  conflicts: z.array(z.strictObject({ path: z.string(), copy: z.string(), at: unixMs })),
  merges: z.array(z.strictObject({ path: z.string(), at: unixMs })),
  last_commit: z
    .strictObject({ at: unixMs, result: z.enum(['committed', 'foreign_staged', 'failed']), count: z.number().int().nonnegative() })
    .nullable(),
  /** Why the mount does not commit by itself, when it cannot. */
  autocommit_note: z.string().nullable(),
  updated_at: unixMs,
});
export type MountStatus = z.infer<typeof mountStatus>;

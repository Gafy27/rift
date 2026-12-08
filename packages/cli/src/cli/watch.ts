import { watch, type FSWatcher } from 'node:fs';
import { sep } from 'node:path';
import { z } from 'zod';
import { loadRules, type Rules } from '../ignore';
import { argv, bytes, CliError, cloneContext, EXIT_BRANCH_MOVED, shortId } from './context';
import { assertPushable, pullTo, pushChanges, type CloneCtx, type Pulled, type Pushed } from './sync';

// rift sync (P4.1, with pull): one foreground session that keeps the folder and the branch in step. Local edits go up
// as one commit per burst, the same push as `rift push --prune`. Commits from other clones come down by reading the
// branch head on a timer; a pull is the same 3-way merge as `rift pull`.

/** Watcher and poll tuning, parsed once. */
export const syncSettings = z
  .object({
    /** Quiet time before a batch goes. Each change restarts it, so a burst of edits becomes one batch. */
    settleMs: z.number().int().nonnegative().default(200),
    /** How often the branch head is read, to pull commits from other clones. One small request per tick. */
    pollMs: z.number().int().positive().default(5000),
  })
  .parse({});

const SYNC_MESSAGE = 'rift sync';
/** A pass pulls again when the head moves between its pull and its push. Past this many passes, the branch is too busy to sync. */
const MAX_PASSES = 3;

/** Pushing with conflict markers in the tree would publish them, so the daemon stops before any batch. */
function refuseIfConflicted({ state }: CloneCtx): void {
  if (state.conflicts.length) {
    throw new CliError(
      `conflicts in ${state.conflicts.join(', ')}. Fix the files, run rift resolve <path> on each, then rift sync again.`,
    );
  }
}

/** One batch: everything that differs, as one commit. A branch that moved stops it before any upload, for the pass to pull. */
export function pushBatch(ctx: CloneCtx): Promise<Pushed | undefined> {
  return pushChanges(ctx, {
    message: `${SYNC_MESSAGE} ${new Date().toISOString()}`,
    prune: true,
    stopIfMoved: true,
    log: () => {},
  });
}

export interface SyncHooks {
  /** Receives the per-path lines of a pull, such as conflict descriptions. */
  log: (line: string) => void;
  /** Called with each pull that moved the copy to a new head. */
  onPull: (pulled: Pulled) => void;
}

/** Brings the disk to the branch head when the head has moved. Stops the daemon if the pull leaves conflicts. */
export async function pullIfMoved(ctx: CloneCtx, hooks: SyncHooks): Promise<void> {
  refuseIfConflicted(ctx);
  const head = await ctx.client.getBranch(ctx.state.branch);
  if (!head) throw new CliError(`branch ${ctx.state.branch} no longer exists on the server`);
  if (head.commit_id === ctx.state.base_commit) return;
  const pulled = await pullTo(ctx, head.commit_id, hooks.log);
  hooks.onPull(pulled);
  refuseIfConflicted(ctx);
}

const isBranchMoved = (err: unknown): boolean => err instanceof CliError && err.exitCode === EXIT_BRANCH_MOVED;

/** One pass: pull if the head moved, then push what differs. A head that moves again before the push is pulled again. */
export async function syncPass(ctx: CloneCtx, hooks: SyncHooks): Promise<Pushed | undefined> {
  for (let pass = 1; ; pass++) {
    await pullIfMoved(ctx, hooks);
    try {
      return await pushBatch(ctx);
    } catch (err) {
      if (!isBranchMoved(err) || pass >= MAX_PASSES) throw err;
    }
  }
}

export interface WatchOptions extends SyncHooks {
  settleMs: number;
  pollMs: number;
  /** Called with each commit that lands. */
  onPush: (pushed: Pushed) => void;
  /** Ends the watch when aborted. A job in flight finishes first. */
  signal?: AbortSignal;
}

/**
 * Runs one pass at the start, then after each settled burst of local changes, and polls the head every `pollMs`.
 * Jobs never overlap. Resolves when `signal` aborts; rejects with the error that stopped a job or the watcher.
 */
export async function watchAndSync(ctx: CloneCtx, opts: WatchOptions): Promise<void> {
  // Rules decide which events count. Reloaded per batch, so a changed .riftignore takes effect with its batch.
  let rules: Rules = await loadRules(ctx.root);
  return new Promise<void>((resolve, reject) => {
    let watcher: FSWatcher;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let poller: ReturnType<typeof setInterval> | undefined;
    let queue: Promise<void> = Promise.resolve();
    let stopped = false;

    const stop = (err?: unknown): void => {
      if (stopped) return;
      stopped = true;
      clearTimeout(timer);
      clearInterval(poller);
      watcher.close();
      // Settle only after the job in flight, so no commit lands after the caller has moved on.
      void queue.then(() => (err ? reject(err) : resolve()));
    };
    // Every job goes through one queue: a batch, a poll and the start pass never run at the same time.
    const enqueue = (job: () => Promise<void>): void => {
      queue = queue.then(async () => {
        if (stopped) return;
        await job();
      }).catch(stop);
    };
    const batch = (): void =>
      enqueue(async () => {
        rules = await loadRules(ctx.root);
        const pushed = await syncPass(ctx, opts);
        if (pushed) opts.onPush(pushed);
      });
    const poll = (): void => enqueue(() => pullIfMoved(ctx, opts));
    const schedule = (): void => {
      if (stopped) return;
      clearTimeout(timer);
      timer = setTimeout(batch, opts.settleMs);
    };

    try {
      // Recursive on every platform: Node's watcher walks new directories itself, on Linux too.
      watcher = watch(ctx.root, { recursive: true }, (_event, name) => {
        if (name && rules.isIgnored(name.split(sep).join('/'))) return;
        schedule();
      });
    } catch (err) {
      reject(new CliError(`cannot watch ${ctx.root}: ${(err as Error).message}. Use rift sync --once instead.`));
      return;
    }
    watcher.on('error', (err) => stop(new CliError(`watching ${ctx.root} failed: ${err.message}. Use rift sync --once instead.`)));
    poller = setInterval(poll, opts.pollMs);
    opts.signal?.addEventListener('abort', () => stop());
    if (opts.signal?.aborted) return stop();
    // The pass at start: a head that moved while the daemon was off is pulled, and whatever differs goes out.
    batch();
  });
}

/**
 * `rift sync`: keeps the branch and this folder in step. `--once` does one pass (pull if the branch moved, then push
 * what differs) and exits: the check a short job runs before it ends.
 */
export async function sync(args: string[]): Promise<number> {
  const { once, json } = argv(args, {
    once: z.boolean().default(false),
    json: z.boolean().default(false),
  });
  const ctx = await cloneContext();
  await assertPushable(ctx);

  const hooks: SyncHooks = {
    log: (line) => {
      if (!json) console.log(line);
    },
    onPull: (pulled) => {
      if (json) {
        console.log(
          JSON.stringify({ event: 'pulled', commit: pulled.commit, downloaded: pulled.downloaded, deleted: pulled.deleted, conflicts: pulled.conflicts }),
        );
      } else {
        console.log(`pulled ${pulled.downloaded} downloaded, ${pulled.deleted} removed -> ${shortId(pulled.commit)}`);
      }
    },
  };
  const onPush = (pushed: Pushed): void => {
    if (json) console.log(JSON.stringify({ event: 'pushed', files: pushed.files, bytes: pushed.bytes, commit: pushed.commit }));
    else console.log(`pushed ${pushed.files} file(s), ${bytes(pushed.bytes)} -> ${shortId(pushed.commit)}`);
  };

  if (once) {
    const pushed = await syncPass(ctx, hooks);
    if (pushed) onPush(pushed);
    else if (!json) console.log('Nothing to push.');
    return 0;
  }
  if (!json) console.log(`Syncing ${ctx.state.branch} from ${ctx.root}. Press Ctrl-C to stop.`);
  await watchAndSync(ctx, { ...hooks, settleMs: syncSettings.settleMs, pollMs: syncSettings.pollMs, onPush });
  return 0;
}

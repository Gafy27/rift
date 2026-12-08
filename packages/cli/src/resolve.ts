// Which space a command uses. Pure, so the order is unit-tested without a filesystem or a server.
//
//   --space, then RIFT_SPACE, then the clone's own space, then current_space in the config.
//
// Inside a clone, the clone's space counts: --space or RIFT_SPACE naming a different space is an error.
//
// The branch that bare paths use: the clone's branch, then RIFT_BRANCH, then the one `rift use` stored for the space.

export type SpaceSource = 'flag' | 'env' | 'clone' | 'config';

export type Resolution =
  | { ok: true; space: string | undefined; source: SpaceSource | undefined }
  | { ok: false; message: string };

export function resolveSpace(input: { flag?: string; env?: string; clone?: string; configured?: string }): Resolution {
  const explicit = input.flag
    ? { space: input.flag, source: 'flag' as const }
    : input.env
      ? { space: input.env, source: 'env' as const }
      : undefined;

  if (explicit && input.clone !== undefined && explicit.space !== input.clone) {
    const flagName = explicit.source === 'flag' ? '--space' : 'RIFT_SPACE';
    return {
      ok: false,
      message: `this clone is for space "${input.clone}", but ${flagName} names "${explicit.space}". Run the command from another directory, or drop it.`,
    };
  }
  if (explicit) return { ok: true, space: explicit.space, source: explicit.source };
  if (input.clone !== undefined) return { ok: true, space: input.clone, source: 'clone' };
  if (input.configured) return { ok: true, space: input.configured, source: 'config' };
  return { ok: true, space: undefined, source: undefined };
}

export function resolveBranch(input: { env?: string; clone?: string; stored?: string }): string | undefined {
  return input.clone ?? (input.env || input.stored || undefined);
}

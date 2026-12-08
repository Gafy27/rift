import { z } from 'zod';

/** Set once per image build (Dockerfile ARG). The API reads it at runtime; the CLI bundle has it inlined at build. */
export const BUILD_COMMIT_ENV = 'RIFT_BUILD_COMMIT';

// Unset means a local, non-release build. An empty or blank value is a broken deploy and is rejected.
const buildCommitSchema = z.string().trim().min(1).default('dev');

/** The git commit this build came from. Pass `process.env.RIFT_BUILD_COMMIT`. */
export const buildCommit = (raw: string | undefined): string => buildCommitSchema.parse(raw);

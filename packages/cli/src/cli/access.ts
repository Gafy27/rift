import { type AccessRole, accessRole } from '@rift/shared';
import { z } from 'zod';
import { accountContext, args1, argv, dispatch, fail } from './context';

// `rift access`: who may sign in and who may create spaces. Administrators only; the account key does the checks.

const addressArg = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(z.email({ error: 'pass an email address, for example you@example.com' }));

const ROLE_MEANING: Record<AccessRole, string> = {
  admin: 'sign in, create spaces, and grant or revoke access',
  creator: 'sign in and create spaces',
};

export async function access(args: string[]): Promise<number> {
  return dispatch(
    args,
    { list: accessList, ls: accessList, grant: accessGrant, revoke: accessRevoke },
    'usage: rift access list|grant|revoke ...',
  );
}

async function accessList(args: string[]): Promise<number> {
  argv(args, {});
  const { account } = await accountContext();
  const rows = await account.listAccess();
  console.log(['EMAIL'.padEnd(36), 'ROLE'.padEnd(8), 'GRANTED BY'.padEnd(36), 'SINCE'].join('  '));
  for (const r of rows) {
    console.log([r.email.padEnd(36), r.role.padEnd(8), (r.granted_by ?? 'bootstrap').padEnd(36), r.created_at.slice(0, 10)].join('  '));
  }
  return 0;
}

async function accessGrant(args: string[]): Promise<number> {
  const { _: [address], ...flags } = argv(args, {
    role: accessRole.default('creator'),
    _: args1('usage: rift access grant <email> [--role admin|creator]'),
  });
  const email = parseAddress(address);
  const { account } = await accountContext();
  const done = await account.grantAccess(email, flags.role);
  console.log(`${done.email} may now ${ROLE_MEANING[done.role]}.`);
  console.log('They sign in with: rift login');
  return 0;
}

async function accessRevoke(args: string[]): Promise<number> {
  const { _: [address] } = argv(args, { _: args1('usage: rift access revoke <email>') });
  const email = parseAddress(address);
  const { account } = await accountContext();
  await account.revokeAccess(email);
  console.log(`Removed access for ${email}. Its sign-in ends now. Its memberships stay until removed with rift members remove.`);
  return 0;
}

function parseAddress(value: string | undefined): string {
  const parsed = addressArg.safeParse(value ?? '');
  if (!parsed.success) fail(parsed.error.issues[0]?.message ?? 'pass an email address');
  return parsed.data;
}

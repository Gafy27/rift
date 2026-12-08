import { emailAddress, role } from '@rift/shared';
import { accountContext, args1, argv, dispatch, fail, spaceFlag, spaceFlags, spaceFor } from './context';

// `rift members`: who may use a space, and with which role. Admins change it; any member may list it. The change
// takes effect on the person's next request. No token is revoked.

export async function members(args: string[]): Promise<number> {
  return dispatch(
    args,
    { list: membersList, ls: membersList, add: membersAdd, 'set-role': membersSetRole, remove: membersRemove, rm: membersRemove },
    'usage: rift members list|add|set-role|remove ...',
  );
}

/** The space this command means: --space, RIFT_SPACE, the clone, or the current space. */
async function spaceName(flags: { space?: string; workspace?: string }): Promise<string> {
  const target = await spaceFor({ space: spaceFlag(flags) });
  return target.space ?? fail('no space selected. Pass --space <name>, or run: rift space use <name>');
}

async function membersList(args: string[]): Promise<number> {
  const flags = argv(args, { ...spaceFlags });
  const space = await spaceName(flags);
  const { account } = await accountContext();
  const rows = await account.members(space);
  console.log(['EMAIL'.padEnd(36), 'ROLE'.padEnd(8), 'KIND'].join('  '));
  for (const r of rows) console.log([(r.email ?? '(no email)').padEnd(36), r.role.padEnd(8), r.kind].join('  '));
  return 0;
}

async function membersAdd(args: string[]): Promise<number> {
  const { _: [address], ...flags } = argv(args, {
    role,
    ...spaceFlags,
    _: args1('usage: rift members add EMAIL --role read|write|admin [--space S]'),
  });
  const email = parseAddress(address);
  const space = await spaceName(flags);
  const { account } = await accountContext();
  const done = await account.addMember(space, email, flags.role);
  console.log(`Added ${done.email} to ${space} as ${done.role}. They sign in with: rift login`);
  return 0;
}

async function membersSetRole(args: string[]): Promise<number> {
  const { _: [address], ...flags } = argv(args, {
    role,
    ...spaceFlags,
    _: args1('usage: rift members set-role EMAIL --role read|write|admin [--space S]'),
  });
  const email = parseAddress(address);
  const space = await spaceName(flags);
  const { account } = await accountContext();
  const done = await account.setMemberRole(space, email, flags.role);
  console.log(`${email} is now ${done.role} in ${space}.`);
  return 0;
}

async function membersRemove(args: string[]): Promise<number> {
  const { _: [address], ...flags } = argv(args, {
    ...spaceFlags,
    _: args1('usage: rift members remove EMAIL [--space S]'),
  });
  const email = parseAddress(address);
  const space = await spaceName(flags);
  const { account } = await accountContext();
  await account.removeMember(space, email);
  console.log(`Removed ${email} from ${space}. Their access to ${space} ends on their next request.`);
  return 0;
}

function parseAddress(value: string | undefined): string {
  const parsed = emailAddress.safeParse(value ?? '');
  if (!parsed.success) fail('pass an email address, for example you@example.com');
  return parsed.data;
}

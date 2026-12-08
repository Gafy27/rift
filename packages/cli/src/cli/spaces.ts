import { workspaceSlug } from '@rift/shared';
import { z } from 'zod';
import { canonicalApi, readConfig, updateConfig } from '../config';
import { accountContext, args1, argv, dispatch, fail, spaceFor } from './context';

// `rift space create|list|use`. A person's access comes from memberships, so none of these makes or stores a key.

export async function space(args: string[]): Promise<number> {
  return dispatch(args, { create, list, ls: list, use }, 'usage: rift space create|list|use ...');
}

async function create(args: string[]): Promise<number> {
  const { _: [slug] } = argv(args, { _: args1('usage: rift space create <name>') });
  workspaceSlug.parse(slug);
  const { api, account } = await accountContext();
  await account.createSpace(slug);
  await updateConfig({ api_url: api, current_space: slug });
  console.log(`Created space ${slug}. You are its admin, and it is now the current space.`);
  return 0;
}

async function list(args: string[]): Promise<number> {
  const { json } = argv(args, { json: z.boolean().default(false) });
  const { account } = await accountContext();
  const current = (await readConfig()).current_space;
  const rows = await account.spaces();
  if (json) {
    console.log(JSON.stringify(rows.map((r) => ({ ...r, current: r.slug === current }))));
    return 0;
  }
  if (rows.length === 0) {
    console.log('No spaces yet. Create one with: rift space create <name>');
    return 0;
  }
  console.log(['  ', 'SPACE'.padEnd(28), 'ROLE'.padEnd(8), 'JOINED'].join(''));
  for (const r of rows) {
    const mark = r.slug === current ? '* ' : '  ';
    console.log([mark, r.slug.padEnd(28), r.role.padEnd(8), r.created_at.slice(0, 10)].join(''));
  }
  return 0;
}

async function use(args: string[]): Promise<number> {
  const { _: [slug] } = argv(args, { _: args1('usage: rift space use <name>') });
  workspaceSlug.parse(slug);
  const config = await readConfig();
  const given = process.env.RIFT_API_URL ?? config.api_url;
  if (!given) fail('no Rift API configured. Run: rift login');
  const api = canonicalApi(given);

  await updateConfig({ api_url: api, current_space: slug });
  console.log(`Current space is now ${slug}.`);
  const here = await spaceFor({});
  if (here.root && here.state && here.state.workspace !== slug) {
    console.log(`This directory is a clone of ${here.state.workspace}, which stays on that space.`);
  }
  return 0;
}

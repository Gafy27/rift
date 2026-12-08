// P2.2 D3: gitignore patterns, nested rule files, .gitignore fallback, one matcher for every snapshot.
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { scanTree } from '../src/files';
import { loadRules, visible } from '../src/ignore';

async function tree(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'rift-ignore-'));
  for (const [p, body] of Object.entries(files)) {
    await mkdir(dirname(join(root, p)), { recursive: true });
    await writeFile(join(root, p), body);
  }
  return root;
}

const scan = async (root: string) => [...(await scanTree(root, await loadRules(root))).keys()].sort();

describe('rule files', () => {
  it('skips dir rules, exact names and globs; keeps everything else', async () => {
    const root = await tree({
      '.riftignore': '# junk\n\nnode_modules/\n.env\n*.log\n',
      'node_modules/x.js': '1',
      'pkg/node_modules/y.js': '1',
      '.env': 's',
      '.env.example': 'ok',
      'a/debug.log': 'l',
      'src/a.ts': 'a',
      '.rift/state.json': '{}',
      '.git/HEAD': 'ref',
    });
    expect(await scan(root)).toEqual(['.env.example', '.riftignore', 'src/a.ts']);
  });

  it('falls back to .gitignore, and .riftignore wins in the same directory', async () => {
    const onlyGit = await tree({ '.gitignore': 'a.txt\n', 'a.txt': '1', 'b.txt': '1' });
    expect(await scan(onlyGit)).toEqual(['.gitignore', 'b.txt']);

    const both = await tree({ '.gitignore': 'a.txt\n', '.riftignore': 'b.txt\n', 'a.txt': '1', 'b.txt': '1' });
    expect(await scan(both)).toEqual(['.gitignore', '.riftignore', 'a.txt']);
  });

  it('applies a nested file to its directory only, and a deeper file overrides (last match wins)', async () => {
    const root = await tree({
      '.gitignore': '*.log\n',
      'sub/.riftignore': '!keep.log\nlocal.txt\n',
      'a.log': '1',
      'sub/keep.log': '1',
      'sub/drop.log': '1',
      'sub/local.txt': '1',
      'other/local.txt': '1',
    });
    expect(await scan(root)).toEqual(['.gitignore', 'other/local.txt', 'sub/.riftignore', 'sub/keep.log']);
  });

  it('supports anchored patterns, **, and does not re-include below an ignored directory', async () => {
    const root = await tree({
      '.gitignore': '/build\n**/cache/\n!cache/keep.txt\n',
      'build/a.js': '1',
      'src/build/a.js': '1',
      'x/cache/k.txt': '1',
      'cache/keep.txt': '1',
    });
    expect(await scan(root)).toEqual(['.gitignore', 'src/build/a.js']);
  });

  it('never ignores a rule file by its own directory rules', async () => {
    const root = await tree({ '.gitignore': '.*\n', '.hidden': '1', 'a.txt': '1' });
    expect(await scan(root)).toEqual(['.gitignore', 'a.txt']);
  });

  it('filters base and remote snapshots with the same matcher, through parent dirs', async () => {
    const root = await tree({ '.riftignore': 'dist/\n' });
    const rules = await loadRules(root);
    expect(rules.isIgnored('dist/out.js')).toBe(true);
    expect(rules.isIgnored('dist')).toBe(false); // a file named dist is not the directory
    expect(rules.isIgnored('src/dist.ts')).toBe(false);
    expect(rules.isIgnored('.git/config')).toBe(true);

    const entry = { checksum: 'x', size: 1 };
    const snap = new Map([['dist/out.js', entry], ['src/a.ts', entry], ['.rift/state.json', entry]]);
    expect([...visible(rules, snap).keys()]).toEqual(['src/a.ts']);
  });
});

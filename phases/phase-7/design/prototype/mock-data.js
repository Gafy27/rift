/* Mock data for the Rift Desktop prototype.
 * Shapes mirror what the Phase 7 specs expect from `rift status --json`
 * and the P8.1 search route. Replace with live reads later. */

const SYNC_LABEL = {
  synced:   { cls: 'synced',   text: 'synced' },
  ahead:    { cls: 'ahead',    text: '↑ ahead' },
  behind:   { cls: 'behind',   text: '↓ behind' },
  conflict: { cls: 'conflict', text: '⚡ conflict' },
  remote:   { cls: 'remote',   text: '● remote changed' },
};

const SPACES = [
  {
    id: 'rift-code', name: 'rift-code', glyph: '🗂️', branch: 'instinct',
    branches: ['main', 'instinct'], head: 'd068584',
    tree: [
      { name: 'README.md', type: 'file', sync: 'synced', modified: 'Nov 21, 18:02', size: '4.1 KB',
        content: '# Rift\n\nGit-style versioned file store for humans and agents.\n\n## Stack\n\n- Next.js API on Vercel\n- Neon (Postgres) for metadata\n- lakeFS-style object storage on AWS us-east-2\n\n## CLI\n\n```\nrift clone rift-code\nrift sync\nrift search "renew key"\n```\n\nAgents are principals with per-space keys (`rk_…`), exchanged for short session tokens.\n' },
      { name: 'apps', type: 'dir', sync: 'synced', modified: 'Nov 20, 11:40', children: [
        { name: 'api', type: 'dir', sync: 'ahead', modified: 'Nov 22, 20:15', children: [
          { name: 'routes', type: 'dir', sync: 'ahead', modified: 'Nov 22, 20:15', children: [
            { name: 'agents.ts', type: 'file', sync: 'ahead', modified: 'Nov 22, 20:15', size: '6.3 KB' },
            { name: 'keys.ts', type: 'file', sync: 'synced', modified: 'Nov 21, 09:12', size: '3.8 KB' },
          ]},
          { name: '.rift-test-url', type: 'file', sync: 'ahead', modified: 'Nov 22, 20:41', size: '88 B' },
        ]},
        { name: 'cli', type: 'dir', sync: 'synced', modified: 'Nov 21, 16:20', children: [
          { name: 'main.rs', type: 'file', sync: 'synced', modified: 'Nov 21, 16:20', size: '21 KB' },
        ]},
      ]},
      { name: 'db', type: 'dir', sync: 'synced', modified: 'Nov 19, 14:02', children: [
        { name: 'schema.sql', type: 'file', sync: 'synced', modified: 'Nov 19, 14:02', size: '12 KB' },
      ]},
      { name: 'phases', type: 'dir', sync: 'remote', modified: 'Nov 22, 22:04', children: [
        { name: 'phase-6', type: 'dir', sync: 'synced', modified: 'Nov 22, 17:30', children: [
          { name: 'PHASE6_P6.2_KEY_RENEWAL.md', type: 'file', sync: 'synced', modified: 'Nov 22, 17:30', size: '5.6 KB' },
        ]},
        { name: 'phase-7', type: 'dir', sync: 'remote', modified: 'Nov 22, 21:32', children: [
          { name: 'README.md', type: 'file', sync: 'remote', modified: 'Nov 22, 21:32', size: '2.2 KB',
            content: '# Phase 7 — Desktop app\n\nStatus: designing (2026-11-22)\n\n## Objective\n\nA desktop app for Rift: the filesystem is the product. Local copy is the main view; sync state is per file; access panels are first-class.\n',
            remote: '# Phase 7 — Desktop app\n\nStatus: designing (2026-11-22)\n\n## Objective\n\nA desktop app for Rift: the filesystem is the product. Local copy is the main view; sync state is per file; access panels are first-class.\n\n## Remote note (agent edit)\n\nInstinct added: P7.3 access panels must show key expiry at a glance and keep the secret-once rule.\n' },
          { name: 'PHASE7_P7.1_DESKTOP_SHELL.md', type: 'file', sync: 'synced', modified: 'Nov 22, 21:32', size: '6.1 KB' },
          { name: 'PHASE7_P7.2_SYNC_STATE_AND_REMOTE_VIEW.md', type: 'file', sync: 'synced', modified: 'Nov 22, 21:32', size: '5.4 KB' },
          { name: 'PHASE7_P7.3_ACCESS_PANELS.md', type: 'file', sync: 'conflict', modified: 'Nov 22, 22:01', size: '4.9 KB',
            content: '# P7.3 Access panels\n\n## Do\n\nD1 Agents panel: list, create, renew, revoke.\nD2 Secret shown once at create.\n',
            remote: '# P7.3 Access panels\n\n## Do\n\nD1 Agents panel: list, create, renew, revoke.\nD2 Secret shown once at create.\nD3 Members panel: roles admin/write/read, invite by handle.\nD4 Grants view per branch.\n' },
        ]},
        { name: 'phase-8', type: 'dir', sync: 'ahead', modified: 'Nov 22, 22:04', children: [
          { name: 'PHASE8_P8.1_SERVER_SEARCH_INDEX.md', type: 'file', sync: 'ahead', modified: 'Nov 22, 22:04', size: '5.2 KB' },
          { name: 'PHASE8_P8.2_SEARCH_CLI_AND_APP.md', type: 'file', sync: 'ahead', modified: 'Nov 22, 22:04', size: '3.7 KB' },
        ]},
        { name: 'README.md', type: 'file', sync: 'synced', modified: 'Nov 22, 22:04', size: '1.4 KB' },
      ]},
      { name: 'specs', type: 'dir', sync: 'synced', modified: 'Nov 22, 12:10', children: [
        { name: 'problems', type: 'dir', sync: 'synced', modified: 'Nov 22, 12:10', children: [
          { name: '008-no-way-to-renew-keys.md', type: 'file', sync: 'synced', modified: 'Nov 21, 10:02', size: '2.8 KB' },
          { name: '024-grep-silent-empty.md', type: 'file', sync: 'synced', modified: 'Nov 22, 12:10', size: '1.9 KB' },
        ]},
      ]},
      { name: 'llm.md', type: 'file', sync: 'synced', modified: 'Nov 21, 08:44', size: '7.7 KB' },
    ],
  },
  {
    id: 'knowledge-base', name: 'knowledge-base', glyph: '📚', branch: 'main',
    branches: ['main'], head: '91be377',
    tree: [
      { name: 'research', type: 'dir', sync: 'synced', modified: 'Nov 22, 22:03', children: [
        { name: 'rift-full-text-search', type: 'dir', sync: 'synced', modified: 'Nov 22, 22:03', children: [
          { name: 'README.md', type: 'file', sync: 'synced', modified: 'Nov 22, 22:03', size: '8.4 KB',
            content: '# Full-text search for Rift — research\n\nVerdict: Postgres FTS v1 (tsvector + GIN, pg_trgm on path). Zoekt is the model for branch awareness; tantivy is the escape hatch. Meilisearch/Typesense/Elasticsearch: a second datastore is the usual failure.\n' },
        ]},
      ]},
      { name: 'entities', type: 'dir', sync: 'synced', modified: 'Nov 21, 09:00', children: [
        { name: 'projects', type: 'dir', sync: 'synced', modified: 'Nov 21, 09:00', children: [
          { name: 'rift.md', type: 'file', sync: 'synced', modified: 'Nov 21, 09:00', size: '3.3 KB' },
          { name: 'vortex.md', type: 'file', sync: 'behind', modified: 'Nov 18, 15:22', size: '2.6 KB' },
        ]},
      ]},
      { name: 'README.md', type: 'file', sync: 'synced', modified: 'Nov 20, 19:31', size: '1.1 KB' },
    ],
  },
  {
    id: 'dano', name: 'dano', glyph: '🏗️', branch: 'main',
    branches: ['main'], head: '4cd0a19',
    tree: [
      { name: 'tp-chapas', type: 'dir', sync: 'synced', modified: 'Nov 19, 18:09', children: [
        { name: 'chapas_explorer.py', type: 'file', sync: 'synced', modified: 'Nov 19, 18:09', size: '14 KB' },
        { name: 'datos.csv', type: 'file', sync: 'synced', modified: 'Nov 19, 17:40', size: '208 KB' },
      ]},
      { name: 'apuntes', type: 'dir', sync: 'behind', modified: 'Nov 15, 11:12', children: [
        { name: 'unidad-3.md', type: 'file', sync: 'behind', modified: 'Nov 15, 11:12', size: '9.2 KB' },
      ]},
    ],
  },
];

const AGENTS = [
  { name: 'instinct', role: 'write', space: 'rift-code', key: 'rk_7f2…9d1', created: 'Nov 22', expires: 'Dec 22 (30d)', expCls: 'exp-ok', lastUsed: '2 min ago', scopes: 'branch instinct' },
  { name: 'instinct', role: 'write', space: 'knowledge-base', key: 'rk_a41…c77', created: 'Nov 21', expires: 'Dec 21 (30d)', expCls: 'exp-ok', lastUsed: '3 h ago', scopes: 'main' },
  { name: 'cursor-ci', role: 'write', space: 'rift-code', key: 'rk_9be…102', created: 'Nov 20', expires: 'in 2 days', expCls: 'exp-soon', lastUsed: '1 day ago', scopes: 'branch cursor/*' },
  { name: 'old-laptop', role: 'read', space: 'dano', key: 'rk_55d…e8a', created: 'Oct 24', expires: 'expired', expCls: 'exp-dead', lastUsed: '12 days ago', scopes: 'main' },
];

const MEMBERS = [
  { name: 'gabriel', role: 'admin', spaces: 'all', since: 'Nov 20' },
  { name: 'instinct (agent)', role: 'write', spaces: 'rift-code, knowledge-base', since: 'Nov 21' },
  { name: 'fran.uba', role: 'read', spaces: 'dano', since: 'Nov 22' },
];

const SEARCH_INDEX = [
  { space: 'rift-code', path: 'phases/phase-8/PHASE8_P8.1_SERVER_SEARCH_INDEX.md', snippet: '…one Postgres table, one row per (space, branch, path), generated <mark>tsvector</mark> + <mark>GIN</mark>, pg_trgm on path…', rank: 0.94, stale: false },
  { space: 'knowledge-base', path: 'research/rift-full-text-search/README.md', snippet: '…<mark>Postgres FTS</mark> v1. Zoekt is the model for branch awareness; <mark>tantivy</mark> is the escape hatch…', rank: 0.88, stale: false },
  { space: 'rift-code', path: 'specs/problems/024-grep-silent-empty.md', snippet: '…single-file <mark>grep</mark> returning no match is a silent wrong answer; search must never degrade silently…', rank: 0.81, stale: true },
  { space: 'rift-code', path: 'phases/phase-7/PHASE7_P7.2_SYNC_STATE_AND_REMOTE_VIEW.md', snippet: '…per-file states synced / ahead / behind / conflict from <mark>rift status --json</mark> plus stream events, no polling…', rank: 0.72, stale: false },
  { space: 'rift-code', path: 'specs/problems/008-no-way-to-renew-keys.md', snippet: '…agents need a way to <mark>renew keys</mark> without re-creating the principal…', rank: 0.64, stale: false },
  { space: 'dano', path: 'apuntes/unidad-3.md', snippet: '…criterio de <mark>fluencia</mark> y fractura en chapas, ejemplos del TP…', rank: 0.41, stale: true },
];

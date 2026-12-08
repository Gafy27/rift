// Stands in for Tauri's global API in a plain browser. Each command answers from window.__fixtures, and every call is
// recorded in window.__calls. Loaded only by ui.test.mjs.
window.__calls = [];
window.__listeners = {};
window.__TAURI__ = {
  core: {
    invoke: async (cmd, args) => {
      window.__calls.push({ cmd, args: args ?? {} });
      const answer = window.__fixtures[cmd];
      if (!answer) throw `no fixture for ${cmd}`;
      const out = typeof answer === 'function' ? answer(args ?? {}) : answer;
      if (out && out.__error) throw out.__error;
      return out;
    },
  },
  event: {
    listen: async (name, cb) => {
      (window.__listeners[name] ||= []).push(cb);
      return () => {};
    },
  },
};

/** Becomes true when Clone runs, so rift-acc-a is listed as cloned from then on. */
window.__cloned = false;
const spacesOnline = () => ({ offline: null, spaces: [
  { slug: 'instinct', role: 'admin', dir: '/x/Rift/instinct', cloned: true, branch: 'main' },
  window.__cloned
    ? { slug: 'rift-acc-a', role: 'write', dir: '/x/Rift/rift-acc-a', cloned: true, branch: 'main' }
    : { slug: 'rift-acc-a', role: 'write', dir: '/x/Rift/rift-acc-a', cloned: false, branch: null },
] });
const offline = {
  offline: 'could not run rift (No such file). Install the rift CLI or set RIFT_BIN.',
  spaces: [{ slug: 'instinct', role: '', dir: '/x/Rift/instinct', cloned: true, branch: 'main' }],
};
const RIFT_STATUS = {
  workspace: 'instinct', branch: 'main', base_commit: 'c1', head_commit: 'c2', online: true,
  ahead: ['a.txt'], behind: ['b.txt'], conflict: [],
};
window.__status = { ...RIFT_STATUS };
window.__fixtures = {
  // `?offline` in the page URL starts with the API unreachable.
  list_spaces: () => (location.search === '?offline' ? offline : spacesOnline()),
  folder_status: () => window.__status,
  // Rust sorts folders first, then names, so the fixture is already in that order.
  list_dir: ({ path }) =>
    path === ''
      ? [
          { name: 'docs', is_dir: true, size: 0, modified: 0 },
          { name: '<img src=x onerror=1>.txt', is_dir: false, size: 1, modified: 1 },
          { name: 'a.txt', is_dir: false, size: 12, modified: 100 },
          { name: 'b.txt', is_dir: false, size: 6, modified: 2 },
          { name: 'data.bin', is_dir: false, size: 40, modified: 5 },
          { name: 'pic.png', is_dir: false, size: 8, modified: 1 },
        ]
      : [{ name: 'inner.md', is_dir: false, size: 3, modified: 3 }],
  read_file: ({ path }) =>
    ({
      'a.txt': { kind: 'text', text: 'hello\nworld\n', size: 12, modified: 100 },
      'b.txt': { kind: 'text', text: 'local\n', size: 6, modified: 2 },
      'pic.png': { kind: 'image', data_uri: 'data:image/png;base64,iVBORw0KGgo=', size: 8, modified: 1 },
      'data.bin': { kind: 'binary', size: 40, modified: 5, md5: 'abc123' },
      'docs/inner.md': { kind: 'text', text: 'x\n', size: 2, modified: 3 },
    })[path],
  write_file: () => 101,
  file_diffs: ({ path }) =>
    path === 'a.txt'
      ? [{ path, state: 'ahead', text: '--- a/a.txt\n+++ b/a.txt\n@@ -1,2 +1,2 @@\n-hello\n+HELLO\n world\n' }]
      : [{ path, state: 'behind', text: '--- a/b.txt\n+++ b/b.txt\n@@ -1 +1 @@\n-local\n+remote\n' }],
  push_changes: () => ({ status: { ...RIFT_STATUS, ahead: [], behind: ['b.txt'] }, files: 1 }),
  sync_changes: () => ({ ...RIFT_STATUS, ahead: [], behind: [] }),
  clone_space: () => {
    window.__cloned = true;
    return null;
  },
  // The folder picker answers with a clone folder, and add_folder names the space that folder is a clone of.
  'plugin:dialog|open': () => '/x/code/rift',
  add_folder: () => 'rift-acc-a',
  watch_space: () => null,
};

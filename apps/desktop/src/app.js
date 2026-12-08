// Rift desktop UI (P7.1). Plain JS, no build step. Every sync, status, diff and clone is a `rift` call that the Rust
// side makes. This file draws tabs and the top bar, and calls the app's commands. It never touches the API.

const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

/** A text file saves this long after the last keystroke. Ctrl/Cmd+S saves at once. */
const AUTOSAVE_MS = 800;
/** Folder events are batched this long before the folder is listed and status is read again. */
const REFRESH_MS = 400;
const NOTICE_MS = 4000;
const ERROR_NOTICE_MS = 12000;

const ICON_FOLDER =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4.2l2 2.2H19.5A1.5 1.5 0 0 1 21 8.7v8.8a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z"/></svg>';
const ICON_FILE =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.5 3h7.2L19 8.3V20a1 1 0 0 1-1 1H6.5a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z"/><path d="M13.5 3v5.5H19"/></svg>';

const app = {
  /** Spaces from `rift space list`, with where each clone is. */
  spaces: [],
  /** Why the spaces came from this computer alone, when the API could not list them. */
  spacesOffline: null,
  /** Last `rift status` answer per space. */
  status: new Map(),
  tabs: [{ id: 'home', kind: 'home', title: 'Home' }],
  active: 'home',
  /** The space the top bar speaks for. */
  current: null,
  busy: false,
  /** The one open text file, with its unsaved state. */
  editor: null,
};

// --- small helpers ----------------------------------------------------------------

const $ = (selector) => document.querySelector(selector);

/** Builds an element. Text is set with textContent, so file names can never become markup. */
function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  node.append(...children.flat().filter((child) => child !== null && child !== undefined && child !== false));
  return node;
}

function icon(svg, className) {
  const span = h('span', { class: className });
  span.innerHTML = svg; // constant SVG strings only
  return span;
}

const call = (command, args) => invoke(command, args);
const cardOf = (slug) => app.spaces.find((space) => space.slug === slug);
const tabFor = (id) => app.tabs.find((tab) => tab.id === id);
const joinPath = (dir, name) => (dir ? `${dir}/${name}` : name);
const baseName = (path) => path.split('/').pop();

function bytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MiB`;
}

const when = (seconds) => (seconds ? new Date(seconds * 1000).toLocaleString() : '');

// --- notices ----------------------------------------------------------------------

let noticeTimer = null;

function notice(text, isError = false) {
  const el = $('#notice');
  el.textContent = text;
  el.className = isError ? 'error' : '';
  el.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => (el.hidden = true), isError ? ERROR_NOTICE_MS : NOTICE_MS);
}

const showError = (e) => notice(String(e), true);

// --- top bar ----------------------------------------------------------------------

function chipText(st) {
  if (!st) return '…';
  if (!st.online) return 'Offline';
  const ahead = st.ahead.length;
  const behind = st.behind.length;
  const conflicts = st.conflict.length;
  if (!ahead && !behind && !conflicts) return 'Synced';
  const parts = [`↑${ahead} ↓${behind}`];
  if (conflicts) parts.push(`${conflicts} conflict${conflicts === 1 ? '' : 's'}`);
  return parts.join(' · ');
}

function renderTopbar() {
  const card = cardOf(app.current);
  const st = app.status.get(app.current);
  const cloned = !!card?.cloned;
  const ahead = st?.ahead.length ?? 0;
  const behind = st?.behind.length ?? 0;
  const conflicts = st?.conflict.length ?? 0;

  $('#space-name').textContent = card ? card.slug : 'Rift';
  $('#branch').textContent = card ? (cloned ? (st?.branch ?? card.branch ?? '') : 'not cloned') : '';

  const chip = $('#chip');
  chip.hidden = !cloned;
  chip.textContent = chipText(st);
  chip.dataset.state = !st ? '' : !st.online ? 'offline' : ahead + behind + conflicts ? 'pending' : 'synced';

  // A button that would do nothing is disabled (P7.1 D3).
  const idle = cloned && !app.busy;
  setDisabled('pull', !idle);
  setDisabled('push', !(idle && ahead > 0 && conflicts === 0));
  setDisabled('sync', !(idle && conflicts === 0 && ahead + behind > 0));
}

function setDisabled(action, disabled) {
  document.querySelector(`#actions [data-action="${action}"]`).disabled = disabled;
}

function setBusy(on) {
  app.busy = on;
  renderTopbar();
}

/** Reads the space's status again and redraws what shows it. Writes no file. */
async function refreshStatus(slug) {
  const card = cardOf(slug);
  if (!card?.cloned) return;
  try {
    app.status.set(slug, await call('folder_status', { slug }));
  } catch (e) {
    showError(e);
  }
  if (slug === app.current) renderTopbar();
  const tab = tabFor(app.active);
  if (tab && tab.space === slug && tab.kind === 'changes') renderView();
}

/** Makes `slug` the space the top bar shows, watches its folder and reads its status. */
function setCurrent(slug) {
  if (slug === app.current) return;
  app.current = slug;
  const card = cardOf(slug);
  if (card?.cloned) {
    call('watch_space', { slug }).catch(showError);
    refreshStatus(slug);
  }
  renderTopbar();
}

async function act(action) {
  const slug = app.current;
  if (!slug || app.busy) return;
  await flushSave();
  setBusy(true);
  try {
    if (action === 'pull') {
      await refreshStatus(slug);
    } else if (action === 'push') {
      const out = await call('push_changes', { slug });
      app.status.set(slug, out.status);
      notice(out.files ? `Pushed ${out.files} file(s).` : 'Nothing to push.');
    } else if (action === 'sync') {
      app.status.set(slug, await call('sync_changes', { slug }));
      notice('Synced.');
    }
  } catch (e) {
    showError(e);
  } finally {
    setBusy(false);
    // Sync and push can change the folder on screen, so draw it again.
    const tab = tabFor(app.active);
    if (tab && tab.space === slug && (tab.kind === 'folder' || tab.kind === 'changes')) renderView();
  }
}

// --- tabs -------------------------------------------------------------------------

async function activate(id) {
  await flushSave();
  app.active = id;
  const tab = tabFor(id);
  if (tab?.space) setCurrent(tab.space);
  renderView();
}

/** Opens a tab, or focuses the one that already has this id. */
function openTab(tab) {
  if (!tabFor(tab.id)) app.tabs.push(tab);
  activate(tab.id);
}

async function closeTab(id) {
  const index = app.tabs.findIndex((tab) => tab.id === id);
  if (index < 0 || id === 'home') return;
  await flushSave();
  app.tabs.splice(index, 1);
  if (app.active === id) activate(app.tabs[Math.max(0, index - 1)].id);
  else renderView();
}

function renderTabs() {
  $('#tabs').replaceChildren(
    ...app.tabs.map((tab) =>
      h(
        'div',
        {
          class: `tab${tab.id === app.active ? ' active' : ''}`,
          role: 'tab',
          title: tab.title,
          onclick: () => activate(tab.id),
        },
        h('span', { class: 'tab-title', text: tab.title }),
        tab.id === 'home'
          ? null
          : h(
              'button',
              {
                class: 'tab-close',
                type: 'button',
                'aria-label': `Close ${tab.title}`,
                onclick: (event) => {
                  event.stopPropagation();
                  closeTab(tab.id);
                },
              },
              '×',
            ),
      ),
    ),
  );
}

function openFolder(slug) {
  openTab({ id: `folder:${slug}`, kind: 'folder', space: slug, path: '', title: slug });
}

function openFile(slug, path) {
  openTab({ id: `file:${slug}:${path}`, kind: 'file', space: slug, path, title: baseName(path) });
}

function openDiff(slug, path) {
  openTab({ id: `diff:${slug}:${path}`, kind: 'diff', space: slug, path, title: `Diff · ${baseName(path)}` });
}

function openChanges(slug) {
  openTab({ id: `changes:${slug}`, kind: 'changes', space: slug, title: `Changes · ${slug}` });
}

// --- views ------------------------------------------------------------------------

const drawers = {
  home: drawHome,
  folder: drawFolder,
  file: drawFile,
  diff: drawDiff,
  changes: drawChanges,
};

function renderView() {
  renderTabs();
  const tab = tabFor(app.active) ?? tabFor('home');
  if (tab.kind !== 'file') app.editor = null;
  const view = $('#view');
  view.replaceChildren();
  drawers[tab.kind](tab, view);
  renderTopbar();
}

/** Points a space at a clone folder the user already has. The folder's own state names the space. */
async function openExistingFolder() {
  let dir;
  try {
    dir = await call('plugin:dialog|open', {
      options: { directory: true, multiple: false, title: 'Choose a Rift clone folder' },
    });
  } catch (e) {
    showError(e);
    return;
  }
  if (!dir) return;
  try {
    const slug = await call('add_folder', { dir });
    await loadSpaces();
    notice(`${slug} now uses ${dir}.`);
    renderView();
  } catch (e) {
    showError(e);
  }
}

function drawHome(tab, view) {
  view.append(h('h1', { text: 'Spaces' }));
  view.append(
    h(
      'div',
      { class: 'toolbar' },
      h('button', { type: 'button', onclick: openExistingFolder }, 'Use an existing folder…'),
    ),
  );
  if (app.spacesOffline) {
    view.append(h('p', { class: 'muted', text: `Could not list your spaces, so only the folders on this computer are shown. ${app.spacesOffline}` }));
  }
  if (app.spaces.length === 0) {
    view.append(h('p', { class: 'muted', text: 'No spaces here yet. Clone one, or create one with: rift space create NAME' }));
    return;
  }
  view.append(
    h(
      'div',
      { class: 'grid' },
      ...app.spaces.map((space) =>
        h(
          'button',
          { class: 'space-card', type: 'button', onclick: () => openFolder(space.slug) },
          icon(ICON_FOLDER, 'folder-icon'),
          h('span', { class: 'card-name', text: space.slug }),
          h('span', { class: 'card-sub', text: space.cloned ? space.branch : 'not cloned' }),
        ),
      ),
    ),
  );
}

function crumbs(tab) {
  const parts = tab.path ? tab.path.split('/') : [];
  const trail = [h('button', { type: 'button', onclick: () => navigate(tab, '') }, tab.space)];
  parts.forEach((part, i) => {
    trail.push(h('span', { class: 'sep', text: '/' }));
    trail.push(h('button', { type: 'button', onclick: () => navigate(tab, parts.slice(0, i + 1).join('/')) }, part));
  });
  return h('nav', { class: 'crumbs' }, ...trail);
}

function navigate(tab, path) {
  tab.path = path;
  renderView();
}

async function drawFolder(tab, view) {
  const card = cardOf(tab.space);
  if (!card) {
    view.append(h('p', { class: 'error', text: `Unknown space: ${tab.space}` }));
    return;
  }
  if (!card.cloned) {
    view.append(
      h(
        'div',
        { class: 'empty' },
        h('p', { text: `${card.slug} is not on this computer yet.` }),
        h('button', { type: 'button', class: 'primary', onclick: () => cloneSpace(card.slug) }, 'Clone'),
      ),
    );
    return;
  }

  view.append(crumbs(tab));
  const list = h('ul', { class: 'files' }, h('li', { class: 'muted', text: 'Loading…' }));
  view.append(list);
  try {
    const entries = await call('list_dir', { slug: tab.space, path: tab.path });
    if (entries.length === 0) {
      list.replaceChildren(h('li', { class: 'muted', text: 'Empty folder.' }));
      return;
    }
    list.replaceChildren(
      ...entries.map((entry) => {
        const path = joinPath(tab.path, entry.name);
        return h(
          'li',
          {},
          h(
            'button',
            {
              class: 'row',
              type: 'button',
              onclick: () => (entry.is_dir ? navigate(tab, path) : openFile(tab.space, path)),
            },
            icon(entry.is_dir ? ICON_FOLDER : ICON_FILE, 'row-icon'),
            h('span', { class: 'name', text: entry.name }),
            h('span', { class: 'meta', text: entry.is_dir ? '' : bytes(entry.size) }),
          ),
        );
      }),
    );
  } catch (e) {
    list.replaceChildren(h('li', { class: 'error', text: String(e) }));
  }
}

async function cloneSpace(slug) {
  setBusy(true);
  notice(`Cloning ${slug}…`);
  try {
    await call('clone_space', { slug });
    await loadSpaces();
    app.current = null;
    setCurrent(slug);
    notice(`Cloned ${slug}.`);
  } catch (e) {
    showError(e);
  } finally {
    setBusy(false);
    renderView();
  }
}

async function drawFile(tab, view) {
  const saveState = h('span', { id: 'save-state', class: 'save-state' });
  view.append(h('div', { class: 'file-head' }, h('span', { class: 'path', text: `${tab.space}/${tab.path}` }), saveState));

  let info;
  try {
    info = await call('read_file', { slug: tab.space, path: tab.path });
  } catch (e) {
    view.append(h('p', { class: 'error', text: String(e) }));
    return;
  }

  if (info.kind === 'text') {
    const area = h('textarea', { class: 'editor', spellcheck: 'false', 'aria-label': tab.path });
    area.value = info.text;
    app.editor = { tab, area, dirty: false, timer: null, modified: info.modified };
    area.addEventListener('input', markDirty);
    view.append(area);
  } else if (info.kind === 'image') {
    view.append(h('div', { class: 'image' }, h('img', { src: info.data_uri, alt: tab.path })));
    view.append(metaList(info));
  } else {
    view.append(metaList(info));
    view.append(h('p', { class: 'muted', text: 'Binary file. Read only.' }));
  }
}

function metaList(info) {
  return h(
    'dl',
    { class: 'meta-list' },
    h('dt', { text: 'Size' }),
    h('dd', { text: bytes(info.size) }),
    ...(info.md5 ? [h('dt', { text: 'Checksum (md5)' }), h('dd', { class: 'mono', text: info.md5 })] : []),
    h('dt', { text: 'Modified' }),
    h('dd', { text: when(info.modified) }),
  );
}

function setSaveState(text) {
  const el = document.querySelector('#save-state');
  if (el) el.textContent = text;
}

function markDirty() {
  const ed = app.editor;
  if (!ed) return;
  ed.dirty = true;
  setSaveState('Unsaved');
  clearTimeout(ed.timer);
  ed.timer = setTimeout(saveEditor, AUTOSAVE_MS);
}

/** Writes the open text file. The write fails, and keeps the text, if the file changed on disk since it was opened. */
async function saveEditor() {
  const ed = app.editor;
  if (!ed || !ed.dirty) return;
  clearTimeout(ed.timer);
  ed.dirty = false;
  try {
    ed.modified = await call('write_file', {
      slug: ed.tab.space,
      path: ed.tab.path,
      text: ed.area.value,
      expectedModified: ed.modified,
    });
    setSaveState('Saved');
  } catch (e) {
    ed.dirty = true;
    setSaveState('Not saved');
    showError(e);
  }
}

async function flushSave() {
  if (app.editor?.dirty) await saveEditor();
}

async function drawDiff(tab, view) {
  view.append(h('div', { class: 'file-head' }, h('span', { class: 'path', text: `${tab.space}/${tab.path}` })));
  try {
    const rows = await call('file_diffs', { slug: tab.space, path: tab.path });
    if (rows.length === 0) view.append(h('p', { class: 'muted', text: 'No differences.' }));
    for (const row of rows) view.append(diffBlock(row));
  } catch (e) {
    view.append(h('p', { class: 'error', text: String(e) }));
  }
}

const STATE_LABEL = { ahead: 'Local changes', behind: 'Remote changed', conflict: 'Conflict' };

function diffBlock(row) {
  const lineClass = (line) =>
    line.startsWith('+++') || line.startsWith('---')
      ? 'meta'
      : line.startsWith('@@')
        ? 'hunk'
        : line.startsWith('+')
          ? 'add'
          : line.startsWith('-')
            ? 'del'
            : '';
  return h(
    'section',
    { class: 'diff' },
    h('h2', { class: `state ${row.state}`, text: STATE_LABEL[row.state] ?? row.state }),
    h(
      'pre',
      { class: 'diff-body' },
      ...row.text.split('\n').map((line) => h('span', { class: lineClass(line), text: `${line}\n` })),
    ),
  );
}

function drawChanges(tab, view) {
  const st = app.status.get(tab.space);
  if (!st) {
    view.append(h('p', { class: 'muted', text: 'No status yet.' }));
    return;
  }
  view.append(h('h1', { text: `Changes in ${tab.space}` }));
  const groups = [
    ['conflict', 'Conflicts', st.conflict],
    ['ahead', 'Local changes', st.ahead],
    ['behind', 'Remote changed', st.behind],
  ];
  let any = false;
  for (const [state, label, paths] of groups) {
    if (paths.length === 0) continue;
    any = true;
    view.append(
      h('h2', { text: `${label} (${paths.length})` }),
      h(
        'ul',
        { class: 'files' },
        ...paths.map((path) =>
          h(
            'li',
            {},
            h(
              'button',
              { class: 'row', type: 'button', onclick: () => openDiff(tab.space, path) },
              h('span', { class: `badge ${state}`, text: state }),
              h('span', { class: 'name', text: path }),
            ),
          ),
        ),
      ),
    );
  }
  if (!any) {
    view.append(
      h('p', {
        class: 'muted',
        text: st.online ? 'Nothing to push or pull.' : 'Offline. Only local changes are known.',
      }),
    );
  }
}

// --- startup ----------------------------------------------------------------------

async function loadSpaces() {
  try {
    const list = await call('list_spaces');
    app.spaces = list.spaces;
    app.spacesOffline = list.offline;
  } catch (e) {
    app.spaces = [];
    app.spacesOffline = String(e);
  }
}

let fsTimer = null;

listen('fs-changed', (event) => {
  const slug = event.payload;
  clearTimeout(fsTimer);
  fsTimer = setTimeout(async () => {
    await refreshStatus(slug);
    const tab = tabFor(app.active);
    if (tab && tab.space === slug && tab.kind === 'folder') renderView();
  }, REFRESH_MS);
});

for (const button of document.querySelectorAll('#actions button')) {
  button.addEventListener('click', () => act(button.dataset.action));
}
$('#chip').addEventListener('click', () => app.current && openChanges(app.current));

document.addEventListener('keydown', (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
    event.preventDefault();
    saveEditor();
  }
});

(async () => {
  await loadSpaces();
  renderView();
})();

// UI test for the desktop frontend (P7.1). It runs ../src in headless Chrome with the Tauri bridge replaced by
// fake-tauri.js, then checks each rule the spec states for the screen. Set CHROME_BIN to a Chrome or Chromium binary.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, '..', 'src');
const CHROME = process.env.CHROME_BIN;
if (!CHROME) {
  console.error('Set CHROME_BIN to a Chrome or Chromium binary to run the desktop UI test.');
  process.exit(2);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const profile = await mkdtemp(join(tmpdir(), 'rift-desktop-ui-'));

// The page is index.html with the fake bridge in front of app.js.
const page = join(profile, 'index.html');
const html = (await readFile(join(src, 'index.html'), 'utf8'))
  .replace('href="app.css"', `href="${pathToFileURL(join(src, 'app.css'))}"`)
  .replace('<script src="app.js"></script>', `<script src="${pathToFileURL(join(here, 'fake-tauri.js'))}"></script><script src="${pathToFileURL(join(src, 'app.js'))}"></script>`);
await writeFile(page, html);
const pageUrl = pathToFileURL(page).href;

const chrome = spawn(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
let port;
for (let i = 0; i < 200 && !port; i++) {
  await sleep(50);
  const portFile = join(profile, 'DevToolsActivePort');
  if (existsSync(portFile)) port = Number((await readFile(portFile, 'utf8')).split('\n')[0]);
}
if (!port) {
  chrome.kill();
  console.error('Chrome did not open a DevTools port.');
  process.exit(2);
}

const target = await (await fetch(`http://127.0.0.1:${port}/json/new?${pageUrl}`, { method: 'PUT' })).json();
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  ws.onopen = resolve;
  ws.onerror = reject;
});

let nextId = 1;
const pending = new Map();
const exceptions = [];
ws.onmessage = (message) => {
  const data = JSON.parse(message.data);
  if (data.id && pending.has(data.id)) {
    pending.get(data.id)(data);
    pending.delete(data.id);
  }
  if (data.method === 'Runtime.exceptionThrown') {
    const details = data.params.exceptionDetails;
    exceptions.push(details.exception?.description ?? details.text);
  }
};
const send = (method, params = {}) =>
  new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
await send('Runtime.enable');

async function ev(expression) {
  const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (res.error) throw new Error(`cannot evaluate: ${expression}\n${res.error.message}`);
  if (res.result.exceptionDetails) {
    throw new Error(`eval failed: ${expression}\n${res.result.exceptionDetails.exception?.description}`);
  }
  return res.result.result.value;
}

async function waitFor(expression, label, ms = 4000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (await ev(expression)) return;
    await sleep(50);
  }
  throw new Error(`timed out waiting for: ${label}`);
}

let passed = 0;
const failures = [];
async function check(label, expression) {
  const ok = typeof expression === 'string' ? await ev(expression) : expression;
  if (ok) passed++;
  else failures.push(label);
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`);
}

// Page-side helpers, as JS expression strings.
const clickText = (sel, text) =>
  `(() => { const el = [...document.querySelectorAll(${JSON.stringify(sel)})].find(e => e.textContent.trim() === ${JSON.stringify(text)}); if (!el) throw new Error('no ${sel} ${text}'); el.click(); return true; })()`;
const clickAt = (sel, i) =>
  `(() => { const el = document.querySelectorAll(${JSON.stringify(sel)})[${i}]; if (!el) throw new Error('no ${sel} #${i}'); el.click(); return true; })()`;
const closeTab = (title) =>
  `(() => { const tab = [...document.querySelectorAll('.tab')].find(t => t.title === ${JSON.stringify(title)}); tab.querySelector('.tab-close').click(); return true; })()`;
const calls = (cmd) => `window.__calls.filter(c => c.cmd === ${JSON.stringify(cmd)}).length`;
const lastArgs = (cmd) => `window.__calls.filter(c => c.cmd === ${JSON.stringify(cmd)}).at(-1).args`;
const disabled = (action) => `document.querySelector('#actions [data-action="${action}"]').disabled`;
const TABS = `[...document.querySelectorAll('.tab .tab-title')].map(e => e.textContent)`;
const ACTIVE = `document.querySelector('.tab.active .tab-title')?.textContent`;
const ROWS = `[...document.querySelectorAll('#view .files .row .name')].map(e => e.textContent)`;
const EDIT = (text) => `(() => { const a = document.querySelector('textarea.editor'); a.value = ${JSON.stringify(text)}; a.dispatchEvent(new Event('input')); })()`;
const SET_STATUS = (patch) => `window.__status = { ...window.__status, ...${JSON.stringify(patch)} }`;
const RESET_CALLS = `window.__calls.length = 0`;

// --- Offline start: the API cannot list spaces, so Home lists what is on disk.
console.log('--- Offline start');
await send('Page.enable');
await send('Page.navigate', { url: `${pageUrl}?offline` });
await waitFor(`document.querySelectorAll('.space-card').length === 1`, 'offline cards');
await check('with the API unreachable, Home still lists the clone on disk', `document.querySelector('.space-card .card-name').textContent === 'instinct' && document.querySelector('.space-card .card-sub').textContent === 'main'`);
await check('and says it is offline', `document.body.textContent.includes('Could not list your spaces, so only the folders on this computer are shown.')`);
await ev(clickAt('.space-card', 0));
await waitFor(`${ACTIVE} === 'instinct' && document.querySelector('#chip').textContent === '↑1 ↓1'`, 'offline folder');
await check('the folder and its chip work offline', `${ACTIVE} === 'instinct'`);
await send('Page.navigate', { url: pageUrl });
await waitFor(`document.querySelectorAll('.space-card').length === 2`, 'home cards');

// --- Home and the top bar
console.log('--- Home and the top bar');
await check('Home lists both spaces', `[...document.querySelectorAll('.space-card .card-name')].map(e => e.textContent).join() === 'instinct,rift-acc-a'`);
await check('a cloned space shows its branch under the name', `document.querySelector('.space-card .card-sub').textContent === 'main'`);
await check('an uncloned space says not cloned', `document.querySelectorAll('.space-card .card-sub')[1].textContent === 'not cloned'`);
await check('the top bar is blank before a space is opened', `document.querySelector('#space-name').textContent === 'Rift'`);
await check('Pull, Push and Sync are disabled with no space open', `${disabled('pull')} && ${disabled('push')} && ${disabled('sync')}`);
await check('the status chip is hidden with no space open', `document.querySelector('#chip').hidden === true`);

// --- Folder tab
console.log('--- Folder tab');
await ev(clickAt('.space-card', 0));
await waitFor(`${ACTIVE} === 'instinct'`, 'instinct tab');
await check('the tab bar lists Home and the space', `${TABS}.join() === 'Home,instinct'`);
await check('the top bar shows the space and its branch', `document.querySelector('#space-name').textContent === 'instinct' && document.querySelector('#branch').textContent === 'main'`);
await check('the chip reads ↑1 ↓1', `document.querySelector('#chip').textContent === '↑1 ↓1'`);
await check('Pull, Push and Sync are enabled with local and remote changes', `!${disabled('pull')} && !${disabled('push')} && !${disabled('sync')}`);
await waitFor(`${ROWS}.length === 6`, 'folder rows');
await check('folders come first, then files by name', `${ROWS}.join() === 'docs,<img src=x onerror=1>.txt,a.txt,b.txt,data.bin,pic.png'`);
await check('a file name with markup is shown as text, not as an element', `document.querySelector('img[src="x"]') === null && ${ROWS}.includes('<img src=x onerror=1>.txt')`);

// --- File tab: autosave, Ctrl+S, focus
console.log('--- File tab, autosave and focus');
await ev(clickText('#view .row .name', 'a.txt'));
await waitFor(`${ACTIVE} === 'a.txt'`, 'a.txt tab');
await check('a text file opens in an editor with its text', `document.querySelector('textarea.editor').value === 'hello\\nworld\\n'`);
await ev(EDIT('changed\n'));
await check('the save state reads Unsaved right after an edit', `document.querySelector('#save-state').textContent === 'Unsaved'`);
await check('nothing is written before the autosave delay', `${calls('write_file')} === 0`);
await waitFor(`${calls('write_file')} === 1`, 'autosave write');
const saved = await ev(lastArgs('write_file'));
await check('autosave writes the edited text and the modified time it read', saved.text === 'changed\n' && saved.path === 'a.txt' && saved.expectedModified === 100);
await check('the save state reads Saved after the write', `document.querySelector('#save-state').textContent === 'Saved'`);
await ev(clickText('.tab .tab-title', 'instinct'));
await waitFor(`${ACTIVE} === 'instinct'`, 'back to folder');
await ev(clickText('#view .row .name', 'a.txt'));
await check('opening a file that has a tab focuses that tab', `${TABS}.length === 3 && ${ACTIVE} === 'a.txt'`);
await ev(EDIT('ctrl\n'));
await ev(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true }))`);
await waitFor(`${calls('write_file')} === 2`, 'ctrl+s write');
await check('Ctrl+S saves at once', `${lastArgs('write_file')}.text === 'ctrl\\n'`);

// --- Changes and Diff
console.log('--- Changes and Diff');
await ev(`document.querySelector('#chip').click()`);
await waitFor(`${ACTIVE} === 'Changes · instinct'`, 'changes tab');
await check('Changes groups local and remote changes', `[...document.querySelectorAll('#view h2')].map(e => e.textContent).join('|') === 'Local changes (1)|Remote changed (1)'`);
await ev(clickText('#view .row .name', 'a.txt'));
await waitFor(`${ACTIVE} === 'Diff · a.txt'`, 'diff tab');
await check('the Diff tab shows the added line green and the removed line red', `document.querySelector('.diff-body .add').textContent.includes('+HELLO') && document.querySelector('.diff-body .del').textContent.includes('-hello')`);
await check('the diff header says local changes', `document.querySelector('#view h2').textContent === 'Local changes'`);
await check('the Diff tab carries no action buttons', `document.querySelectorAll('#view button').length === 0`);

// --- Pull, Push, Sync
console.log('--- Pull, Push, Sync');
await ev(clickText('.tab .tab-title', 'Home'));
await ev(clickText('.space-card .card-name', 'instinct'));
await waitFor(`${ACTIVE} === 'instinct'`, 'folder again');
await ev(RESET_CALLS);
await ev(clickText('#actions button', 'Pull'));
await waitFor(`${calls('folder_status')} >= 1`, 'pull status');
await check('Pull reads status and writes no file or commit', `${calls('write_file')} === 0 && ${calls('push_changes')} === 0 && ${calls('sync_changes')} === 0`);
await ev(RESET_CALLS);
await ev(clickText('#actions button', 'Push'));
await waitFor(`document.querySelector('#notice').textContent === 'Pushed 1 file(s).'`, 'push notice');
await check('Push calls the push command, not sync', `${calls('push_changes')} === 1 && ${calls('sync_changes')} === 0`);
await check('with nothing ahead, Push is disabled and the chip reads ↑0 ↓1', `${disabled('push')} && document.querySelector('#chip').textContent === '↑0 ↓1'`);
await ev(SET_STATUS({ ahead: ['z.txt'], behind: [], conflict: [] }));
await ev(clickText('#actions button', 'Pull'));
await waitFor(`!${disabled('sync')}`, 'sync enabled');
await ev(RESET_CALLS);
await ev(clickText('#actions button', 'Sync'));
await waitFor(`${calls('sync_changes')} === 1`, 'sync call');
await check('Sync runs the sync command once', `${calls('sync_changes')} === 1`);

// --- Conflict and offline
console.log('--- Conflict and offline');
await ev(SET_STATUS({ ahead: ['a.txt'], behind: [], conflict: ['a.txt'] }));
await ev(clickText('#actions button', 'Pull'));
await waitFor(`document.querySelector('#chip').textContent.includes('conflict')`, 'conflict chip');
await check('a conflict shows in the chip and blocks Push and Sync', `document.querySelector('#chip').textContent === '↑1 ↓0 · 1 conflict' && ${disabled('push')} && ${disabled('sync')}`);
await ev(SET_STATUS({ online: false, ahead: [], behind: [], conflict: [] }));
await ev(clickText('#actions button', 'Pull'));
await waitFor(`document.querySelector('#chip').textContent === 'Offline'`, 'offline chip');
await check('offline: the chip reads Offline and Pull stays usable', `!${disabled('pull')}`);
await ev(SET_STATUS({ online: true, ahead: ['a.txt'], behind: ['b.txt'], conflict: [] }));

// --- Images, binaries, folders, tabs
console.log('--- Images, binaries, folders, tabs');
await ev(clickText('.tab .tab-title', 'Home'));
await ev(clickAt('.space-card', 0));
await waitFor(`${ACTIVE} === 'instinct'`, 'instinct again');
await ev(clickText('#view .row .name', 'pic.png'));
await waitFor(`!!document.querySelector('.image img')`, 'image');
await check('an image renders from its data', `document.querySelector('.image img').getAttribute('src').startsWith('data:image/png')`);
await ev(clickText('.tab .tab-title', 'instinct'));
await waitFor(`${ACTIVE} === 'instinct'`, 'instinct before data.bin');
await ev(clickText('#view .row .name', 'data.bin'));
await waitFor(`document.querySelector('.meta-list')?.textContent.includes('abc123')`, 'binary metadata');
await check('a binary file shows size and checksum, read only', `document.querySelector('.meta-list').textContent.includes('40 B') && document.body.textContent.includes('Binary file. Read only.') && !document.querySelector('textarea')`);
await ev(clickText('.tab .tab-title', 'instinct'));
await waitFor(`${ACTIVE} === 'instinct'`, 'instinct tab back');
await ev(clickText('#view .row .name', 'docs'));
await waitFor(`${ROWS}.join() === 'inner.md'`, 'docs folder');
await check('a folder opens with breadcrumbs', `document.querySelector('.crumbs').textContent.includes('docs')`);
await ev(clickText('.crumbs button', 'instinct'));
await waitFor(`${ROWS}.length === 6`, 'root again');
await ev(closeTab('pic.png'));
await check('closing a tab removes it and keeps the others', `!${TABS}.includes('pic.png') && ${TABS}.includes('instinct')`);

// --- Not cloned
console.log('--- Not cloned');
await ev(clickText('.tab .tab-title', 'Home'));
await ev(clickAt('.space-card', 1));
await waitFor(`${ACTIVE} === 'rift-acc-a'`, 'uncloned tab');
await check('a space with no local clone shows a Clone button and nothing else', `document.querySelector('#view .empty button').textContent === 'Clone' && !document.querySelector('#view .files') && !document.querySelector('.crumbs')`);
await check('its Pull, Push and Sync are disabled', `${disabled('pull')} && ${disabled('push')} && ${disabled('sync')}`);
await ev(RESET_CALLS);
await ev(clickText('#view .empty button', 'Clone'));
await waitFor(`document.querySelector('#notice').textContent === 'Cloned rift-acc-a.'`, 'clone done');
await check('Clone calls the clone command with the space name', `${calls('clone_space')} === 1 && ${lastArgs('clone_space')}.slug === 'rift-acc-a'`);

// --- Existing folder
console.log('--- Existing folder');
await ev(clickText('.tab .tab-title', 'Home'));
await ev(RESET_CALLS);
await ev(clickText('.toolbar button', 'Use an existing folder…'));
await waitFor(`document.querySelector('#notice').textContent.includes('now uses')`, 'folder notice');
await check('the folder picker opens and the chosen folder is registered', `${calls('plugin:dialog|open')} === 1 && ${calls('add_folder')} === 1 && ${lastArgs('add_folder')}.dir === '/x/code/rift'`);
await check('the notice names the space and the folder', `document.querySelector('#notice').textContent === 'rift-acc-a now uses /x/code/rift.'`);

// --- Errors
console.log('--- Errors');
await ev(`window.__fixtures.file_diffs = () => ({ __error: 'rift diff failed: boom' })`);
await ev(clickText('.tab .tab-title', 'Home'));
await ev(clickAt('.space-card', 0));
await waitFor(`${ACTIVE} === 'instinct'`, 'instinct for errors');
await ev(`document.querySelector('#chip').click()`);
await waitFor(`${ACTIVE} === 'Changes · instinct'`, 'changes for errors');
await ev(clickText('#view .row .name', 'b.txt'));
await waitFor(`document.querySelector('#view .error')?.textContent.includes('boom')`, 'diff error in view');
await check('a failing rift call shows its message in the view', `document.querySelector('#view .error').textContent.includes('rift diff failed: boom')`);

console.log(`\n${passed} passed, ${failures.length} failed${failures.length ? `: ${failures.join('; ')}` : ''}`);
console.log(exceptions.length ? `page exceptions: ${exceptions.join(' | ')}` : 'page exceptions: none');

ws.close();
await new Promise((resolve) => {
  chrome.once('exit', resolve);
  chrome.kill();
});
await rm(profile, { recursive: true, force: true, maxRetries: 5 });
process.exit(failures.length || exceptions.length ? 1 : 0);

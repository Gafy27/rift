/* Rift Desktop prototype — window manager + views. No build step. */

(function () {
  const $ = (sel, el) => (el || document).querySelector(sel);
  const el = (tag, cls, html) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (html != null) e.innerHTML = html;
    return e;
  };
  const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  const state = { z: 20, offset: 0, wins: {}, focused: null };

  /* Inline SVG icons (stroke = currentColor), no emoji dependence */
  const svg = (paths, vb) =>
    `<svg viewBox="${vb || '0 0 24 24'}" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
  const ICONS = {
    folder: svg('<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>'),
    file: svg('<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>'),
    md: svg('<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><path d="M8 15v-4l2 2 2-2v4"/><path d="M16 15v-4m0 4-1.5-1.5M16 15l1.5-1.5"/>'),
    code: svg('<path d="M8 6 3 12l5 6"/><path d="m16 6 5 6-5 6"/>'),
    db: svg('<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v6c0 1.7 3.6 3 8 3s8-1.3 8-3V5"/><path d="M4 11v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6"/>'),
    image: svg('<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/>'),
    search: svg('<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>'),
    bot: svg('<rect x="4" y="8" width="16" height="12" rx="3"/><path d="M12 8V4"/><circle cx="12" cy="3" r="1"/><circle cx="9" cy="14" r="1" fill="currentColor" stroke="none"/><circle cx="15" cy="14" r="1" fill="currentColor" stroke="none"/>'),
    people: svg('<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.8-3.2 3.4-5 6.5-5s5.7 1.8 6.5 5"/><circle cx="17" cy="9" r="2.5"/><path d="M15.5 15.3c2.6.3 4.6 1.9 5.2 4.7"/>'),
    user: svg('<circle cx="12" cy="8" r="3.5"/><path d="M5 20c.9-3.5 3.7-5.5 7-5.5s6.1 2 7 5.5"/>'),
    sun: svg('<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M2 12h2m16 0h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>'),
    moon: svg('<path d="M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8z"/>'),
  };

  /* ---------- theme (light default, dark optional) ---------- */
  function applyTheme(t) {
    document.body.classList.toggle('light', t === 'light');
    try { localStorage.setItem('rift-theme', t); } catch (e) {}
    const tb = $('#dock .dock-item[data-app=theme]');
    if (tb) tb.innerHTML = (t === 'light' ? ICONS.moon : ICONS.sun) +
      `<span class="tip">${t === 'light' ? 'Dark theme' : 'Light theme'}</span><span class="run-dot"></span>`;
  }
  function toggleTheme() {
    applyTheme(document.body.classList.contains('light') ? 'dark' : 'light');
  }
  let initialTheme = 'light';
  try { initialTheme = localStorage.getItem('rift-theme') || 'light'; } catch (e) {}

  /* ---------- window manager ---------- */
  function createWindow(id, title, w, h, x, y) {
    if (state.wins[id]) { focusWindow(id); return state.wins[id]; }
    const win = el('div', 'window');
    win.style.width = w + 'px'; win.style.height = h + 'px';
    win.style.left = x + 'px'; win.style.top = y + 'px';
    win.style.zIndex = ++state.z;
    win.dataset.id = id;

    const bar = el('div', 'titlebar');
    const traffic = el('div', 'traffic', '<span class="r"></span><span class="y"></span><span class="g"></span>');
    traffic.querySelector('.r').addEventListener('click', () => closeWindow(id));
    bar.appendChild(traffic);
    bar.appendChild(el('div', 'title', esc(title)));
    win.appendChild(bar);
    const body = el('div', 'win-body');
    win.appendChild(body);
    $('#windows').appendChild(win);

    // drag
    bar.addEventListener('mousedown', (ev) => {
      if (ev.target.closest('.traffic')) return;
      const sx = ev.clientX - win.offsetLeft, sy = ev.clientY - win.offsetTop;
      const move = (e2) => { win.style.left = (e2.clientX - sx) + 'px'; win.style.top = Math.max(0, e2.clientY - sy) + 'px'; };
      const up = () => { document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up); };
      document.addEventListener('mousemove', move); document.addEventListener('mouseup', up);
    });
    win.addEventListener('mousedown', () => focusWindow(id));

    state.wins[id] = { win, body };
    focusWindow(id);
    updateDockDots();
    return state.wins[id];
  }
  function focusWindow(id) {
    Object.values(state.wins).forEach(({ win }) => win.classList.remove('focused'));
    const rec = state.wins[id]; if (!rec) return;
    rec.win.classList.add('focused');
    rec.win.style.zIndex = ++state.z;
    state.focused = id;
    updateDockActive(id);
  }
  function dockAppFor(id) {
    const parts = id.split(':');
    if (parts[0] === 'browser' || parts[0] === 'file' || parts[0] === 'diff') return 'space:' + parts[1];
    return parts[0];
  }
  function updateDockActive(id) {
    const app = dockAppFor(id);
    document.querySelectorAll('.dock-item').forEach((d) => d.classList.toggle('active', d.dataset.app === app));
  }
  function closeWindow(id) {
    const rec = state.wins[id]; if (!rec) return;
    rec.win.remove(); delete state.wins[id];
    updateDockDots();
  }
  function nextPos() {
    state.offset = (state.offset + 1) % 5;
    return { x: 180 + state.offset * 36, y: 60 + state.offset * 30 };
  }

  /* ---------- helpers over the mock tree ---------- */
  function spaceById(id) { return SPACES.find((s) => s.id === id); }
  function nodeAt(space, path) {
    // path: array of names
    let nodes = space.tree, node = null;
    for (const name of path) {
      node = nodes.find((n) => n.name === name);
      if (!node || !node.children) return node;
      nodes = node.children;
    }
    return node;
  }
  function badge(sync) {
    const m = SYNC_LABEL[sync] || SYNC_LABEL.synced;
    return `<span class="badge ${m.cls}"><span class="dot"></span>${m.text}</span>`;
  }

  /* ---------- desktop icons ---------- */
  function renderDesktop() {
    const wrap = $('#desktop-icons');
    wrap.innerHTML = '';
    SPACES.forEach((s) => {
      const ic = el('div', 'desk-icon',
        `<div class="glyph">${ICONS.folder}</div><div class="label">${esc(s.name)}</div><div class="sub">⎇ ${esc(s.branch)}</div>`);
      ic.addEventListener('click', () => {
        document.querySelectorAll('.desk-icon').forEach((d) => d.classList.remove('selected'));
        ic.classList.add('selected');
      });
      ic.addEventListener('dblclick', () => openBrowser(s.id, []));
      wrap.appendChild(ic);
    });
  }

  /* ---------- dock ---------- */
  const DOCK_APPS = [
    { id: 'search', icon: ICONS.search, tip: 'Search (⌘K)' },
    { id: 'agents', icon: ICONS.bot, tip: 'Agents', badge: 1 },
    { id: 'members', icon: ICONS.people, tip: 'Members' },
  ];
  function renderDock() {
    const dock = $('#dock');
    dock.innerHTML = '';
    SPACES.forEach((s) => {
      const d = el('div', 'dock-item', `${ICONS.folder}<span class="tip">${esc(s.name)} · ⎇ ${esc(s.branch)}</span><span class="run-dot"></span>`);
      d.dataset.app = 'space:' + s.id;
      d.addEventListener('click', () => openBrowser(s.id, []));
      dock.appendChild(d);
    });
    dock.appendChild(el('div', 'dock-sep'));
    DOCK_APPS.forEach((a) => {
      const d = el('div', 'dock-item', `${a.icon}<span class="tip">${esc(a.tip)}</span><span class="run-dot"></span>` +
        (a.badge ? `<span class="dock-badge">${a.badge}</span>` : ''));
      d.dataset.app = a.id;
      d.addEventListener('click', () => {
        if (a.id === 'search') toggleSearch(true);
        if (a.id === 'agents') openAgents();
        if (a.id === 'members') openMembers();
      });
      dock.appendChild(d);
    });
    dock.appendChild(el('div', 'dock-sep'));
    const t = el('div', 'dock-item');
    t.dataset.app = 'theme';
    t.addEventListener('click', toggleTheme);
    dock.appendChild(t);
    applyTheme(initialTheme);
  }
  function updateDockDots() {
    document.querySelectorAll('.dock-item').forEach((d) => {
      const app = d.dataset.app;
      const running = Object.keys(state.wins).some((id) =>
        app.startsWith('space:') ? id === 'browser:' + app.slice(6) : id.startsWith(app));
      d.classList.toggle('running', running);
    });
  }

  /* ---------- file browser window ---------- */
  function openBrowser(spaceId, path) {
    const space = spaceById(spaceId);
    const p = nextPos();
    const rec = createWindow('browser:' + spaceId, space.name + ' — Files', 780, 500, p.x, p.y);
    renderBrowser(rec.body, space, path);
  }
  function renderBrowser(body, space, path) {
    body.innerHTML = '';
    const crumbs = el('div', 'crumbs');
    const root = el('span', 'crumb', esc(space.name));
    root.addEventListener('click', () => renderBrowser(body, space, []));
    crumbs.appendChild(root);
    path.forEach((name, i) => {
      crumbs.appendChild(el('span', 'sep', '›'));
      const c = el('span', 'crumb', esc(name));
      c.addEventListener('click', () => renderBrowser(body, space, path.slice(0, i + 1)));
      crumbs.appendChild(c);
    });
    crumbs.appendChild(el('span', 'branch-chip', '⎇ ' + esc(space.branch) + ' @ ' + space.head));
    body.appendChild(crumbs);

    const nodes = path.length ? (nodeAt(space, path) || {}).children || [] : space.tree;
    const list = el('div', 'filelist');
    list.appendChild(el('div', 'head', '<span></span><span>Name</span><span style="text-align:right">Sync</span><span style="text-align:right">Modified</span><span style="text-align:right">Size</span>'));
    nodes.slice().sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1)).forEach((n) => {
      const glyph = n.type === 'dir' ? ICONS.folder : fileGlyph(n.name);
      const row = el('div', 'frow',
        `<span class="fglyph">${glyph}</span><span class="fname">${esc(n.name)}</span>${badge(n.sync)}<span class="fmeta">${esc(n.modified || '')}</span><span class="fmeta">${esc(n.size || '—')}</span>`);
      row.addEventListener('click', () => {
        if (n.type === 'dir') renderBrowser(body, space, path.concat(n.name));
        else openFile(space.id, path.concat(n.name));
      });
      list.appendChild(row);
    });
    body.appendChild(list);
  }
  function fileGlyph(name) {
    if (/\.md$/.test(name)) return ICONS.md;
    if (/\.(ts|rs|py|js)$/.test(name)) return ICONS.code;
    if (/\.(sql)$/.test(name)) return ICONS.db;
    if (/\.(csv|png|jpg)$/.test(name)) return ICONS.image;
    return ICONS.file;
  }

  /* ---------- editor window ---------- */
  function openFile(spaceId, path) {
    const space = spaceById(spaceId);
    const node = nodeAt(space, path);
    if (!node) return;
    const p = nextPos();
    const id = 'file:' + spaceId + ':' + path.join('/');
    const rec = createWindow(id, node.name + ' — ' + space.name, 680, 520, p.x + 60, p.y + 30);
    renderEditor(rec.body, space, path, node);
  }
  function renderEditor(body, space, path, node) {
    body.innerHTML = '';
    body.style.display = 'flex'; body.style.flexDirection = 'column';

    const remoteChanged = node.sync === 'remote' || node.sync === 'conflict' || node.sync === 'behind';
    if (remoteChanged && node.remote) {
      const kind = node.sync === 'conflict' ? 'conflict' : node.sync === 'ahead' ? 'ahead' : '';
      const msg = node.sync === 'conflict'
        ? '⚡ Both sides changed this file. Resolve to continue.'
        : node.sync === 'behind'
          ? '↓ Remote is ahead. Your local copy is stale.'
          : '● Remote changed while you were away (agent edit).';
      const banner = el('div', 'editor-banner ' + kind, `<span>${msg}</span><span class="spacer"></span>`);
      const diffBtn = el('button', 'btn', 'View diff');
      diffBtn.addEventListener('click', () => openDiff(space, path, node, body));
      banner.appendChild(diffBtn);
      const accept = el('button', 'btn primary', 'Accept remote');
      accept.addEventListener('click', () => {
        node.content = node.remote; node.remote = null; node.sync = 'synced';
        renderEditor(body, space, path, node); updateDockDots();
      });
      banner.appendChild(accept);
      const keep = el('button', 'btn', 'Keep local');
      keep.addEventListener('click', () => { node.remote = null; node.sync = 'ahead'; renderEditor(body, space, path, node); });
      banner.appendChild(keep);
      body.appendChild(banner);
    }

    const bar = el('div', 'editor-toolbar');
    bar.appendChild(el('span', null, esc(space.name + ' / ' + path.join('/'))));
    bar.appendChild(el('span', 'spacer'));
    bar.insertAdjacentHTML('beforeend', badge(node.sync) + ' ');
    const toggle = el('span', 'toggle', '<button data-m="preview" class="on">Preview</button><button data-m="edit">Edit</button>');
    bar.appendChild(toggle);
    const remoteBtn = el('button', 'btn', 'View remote');
    if (!node.remote) remoteBtn.disabled = true;
    bar.appendChild(remoteBtn);
    body.appendChild(bar);

    const content = el('div', 'editor-content');
    body.appendChild(content);

    let mode = 'preview', viewingRemote = false;
    function draw() {
      const text = viewingRemote ? (node.remote || node.content || '') : (node.content || '(binary file — metadata only)');
      if (mode === 'edit' && !viewingRemote) {
        content.innerHTML = '';
        const ta = el('textarea'); ta.value = node.content || '';
        ta.addEventListener('input', () => { node.content = ta.value; if (node.sync === 'synced') node.sync = 'ahead'; });
        content.appendChild(ta);
      } else if (/\.md$/.test(node.name)) {
        content.innerHTML = '<div class="md">' + mdRender(text) + '</div>';
      } else {
        content.innerHTML = '<div class="md"><pre><code>' + esc(text) + '</code></pre></div>';
      }
      toggle.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.m === mode));
      remoteBtn.textContent = viewingRemote ? 'View local' : 'View remote';
      remoteBtn.classList.toggle('primary', viewingRemote);
    }
    toggle.addEventListener('click', (e) => {
      const b = e.target.closest('button'); if (!b) return;
      mode = b.dataset.m; draw();
    });
    remoteBtn.addEventListener('click', () => { viewingRemote = !viewingRemote; if (viewingRemote) mode = 'preview'; draw(); });
    draw();
  }

  /* minimal markdown */
  function mdRender(src) {
    const lines = src.split('\n');
    let html = '', inList = false, inPre = false;
    for (const ln of lines) {
      if (ln.startsWith('```')) {
        html += inPre ? '</code></pre>' : '<pre><code>';
        inPre = !inPre; continue;
      }
      if (inPre) { html += esc(ln) + '\n'; continue; }
      if (ln.startsWith('## ')) { if (inList) { html += '</ul>'; inList = false; } html += '<h2>' + inline(esc(ln.slice(3))) + '</h2>'; continue; }
      if (ln.startsWith('# ')) { if (inList) { html += '</ul>'; inList = false; } html += '<h1>' + inline(esc(ln.slice(2))) + '</h1>'; continue; }
      if (ln.startsWith('- ')) { if (!inList) { html += '<ul>'; inList = true; } html += '<li>' + inline(esc(ln.slice(2))) + '</li>'; continue; }
      if (inList) { html += '</ul>'; inList = false; }
      if (ln.trim()) html += '<p>' + inline(esc(ln)) + '</p>';
    }
    if (inList) html += '</ul>';
    return html;
  }
  function inline(s) { return s.replace(/`([^`]+)`/g, '<code>$1</code>'); }

  /* ---------- diff window ---------- */
  function openDiff(space, path, node, editorBody) {
    const p = nextPos();
    const rec = createWindow('diff:' + space.id + ':' + path.join('/'), 'Diff — ' + node.name, 640, 460, p.x + 90, p.y + 60);
    const body = rec.body;
    body.style.display = 'flex'; body.style.flexDirection = 'column';
    const view = el('div', 'diff-view');
    view.style.flex = '1'; view.style.overflow = 'auto';
    view.innerHTML = buildDiff(node.content || '', node.remote || '');
    body.appendChild(view);
    const actions = el('div', 'diff-actions');
    const keep = el('button', 'btn', 'Keep local');
    keep.addEventListener('click', () => {
      node.remote = null; node.sync = 'ahead';
      closeWindow(rec.win.dataset.id);
      if (editorBody) renderEditor(editorBody, space, path, node);
    });
    const accept = el('button', 'btn primary', 'Accept remote');
    accept.addEventListener('click', () => {
      node.content = node.remote; node.remote = null; node.sync = 'synced';
      closeWindow(rec.win.dataset.id);
      if (editorBody) renderEditor(editorBody, space, path, node);
    });
    actions.appendChild(keep); actions.appendChild(accept);
    body.appendChild(actions);
  }
  function buildDiff(local, remote) {
    const a = local.split('\n'), b = remote.split('\n');
    // naive line diff: lines only in a = del, only in b = add (good enough for mock)
    const setA = new Set(a), setB = new Set(b);
    let out = '<div class="hunk">@@ local → remote (agent head ' + 'a3f9c21' + ') @@</div>';
    a.forEach((ln) => { if (!setB.has(ln) && ln.trim()) out += '<div class="dline del">- ' + esc(ln) + '</div>'; });
    b.forEach((ln) => { if (!setA.has(ln) && ln.trim()) out += '<div class="dline add">+ ' + esc(ln) + '</div>'; });
    out += '<div class="hunk">unchanged context hidden</div>';
    return out;
  }

  /* ---------- agents panel ---------- */
  function openAgents() {
    const p = nextPos();
    const rec = createWindow('agents', 'Agents — access keys', 760, 420, p.x + 40, p.y + 20);
    const body = rec.body;
    const panel = el('div', 'panel');
    panel.appendChild(el('div', 'panel-head',
      '<h3>Agents</h3><span class="spacer"></span>'));
    const addBtn = el('button', 'btn primary', '+ New agent');
    addBtn.addEventListener('click', () => newAgentModal(panel));
    panel.querySelector('.panel-head').appendChild(addBtn);

    const tbl = el('table', 'ptable',
      '<tr><th>Agent</th><th>Space</th><th>Role</th><th>Key</th><th>Expires</th><th>Last used</th><th>Scopes</th><th></th></tr>');
    AGENTS.forEach((a) => {
      const tr = el('tr');
      tr.innerHTML = `<td><span class="cellicon">${ICONS.bot}</span>${esc(a.name)}</td><td>${esc(a.space)}</td><td>${esc(a.role)}</td>
        <td><span class="keychip">${esc(a.key)}</span></td>
        <td class="${a.expCls}">${esc(a.expires)}</td><td>${esc(a.lastUsed)}</td><td>${esc(a.scopes)}</td>`;
      const acts = el('td');
      const ra = el('div', 'row-actions');
      const renew = el('button', 'btn', 'Renew');
      renew.addEventListener('click', () => { a.expires = 'Dec 22 (30d)'; a.expCls = 'exp-ok'; closeWindow('agents'); openAgents(); });
      const revoke = el('button', 'btn danger', 'Revoke');
      revoke.addEventListener('click', () => { a.expires = 'revoked'; a.expCls = 'exp-dead'; closeWindow('agents'); openAgents(); });
      ra.appendChild(renew); ra.appendChild(revoke);
      acts.appendChild(ra);
      tr.appendChild(acts);
      tbl.appendChild(tr);
    });
    panel.appendChild(tbl);
    panel.appendChild(el('div', 'note',
      'Access only — no chat. Keys are per-space, shown once at creation. Expiring soon: cursor-ci (2 days). Renew keeps the same secret and moves the expiry.'));
    body.appendChild(panel);
  }
  function newAgentModal() {
    const back = el('div', 'modal-back');
    const m = el('div', 'modal');
    m.innerHTML = '<h3>New agent</h3>';
    m.appendChild(el('div', 'note', 'Creates an access principal. The key secret is shown once.'));
    const row = el('div', 'mrow');
    const input = el('input'); input.type = 'text'; input.placeholder = 'agent name (e.g. cursor-ci)';
    row.appendChild(input);
    m.appendChild(row);
    const seg = el('div', 'seg', '<button class="on" data-d="30">30 days</button><button data-d="90">90 days</button>');
    m.appendChild(seg);
    const row2 = el('div', 'mrow');
    const cancel = el('button', 'btn', 'Cancel');
    cancel.addEventListener('click', () => back.remove());
    const create = el('button', 'btn primary', 'Create key');
    create.addEventListener('click', () => {
      const name = input.value.trim() || 'new-agent';
      const secret = 'rk_' + Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 10);
      m.innerHTML = '<h3>Key created — ' + esc(name) + '</h3>' +
        '<div class="secret">' + secret + '</div>' +
        '<div class="warn">Shown once. Store it in the vault now; it cannot be recovered.</div>';
      const done = el('button', 'btn primary', 'Done');
      done.addEventListener('click', () => { back.remove(); AGENTS.push({ name, role: 'write', space: 'rift-code', key: secret.slice(0, 6) + '…' + secret.slice(-3), created: 'now', expires: 'in 30 days', expCls: 'exp-ok', lastUsed: 'never', scopes: 'branch ' + name + '/*' }); closeWindow('agents'); openAgents(); });
      const r = el('div', 'mrow'); r.appendChild(done); m.appendChild(r);
    });
    row2.appendChild(cancel); row2.appendChild(create);
    m.appendChild(row2);
    back.appendChild(m);
    document.body.appendChild(back);
  }

  /* ---------- members panel ---------- */
  function openMembers() {
    const p = nextPos();
    const rec = createWindow('members', 'Members & grants', 620, 360, p.x + 80, p.y + 40);
    const panel = el('div', 'panel');
    panel.appendChild(el('div', 'panel-head', '<h3>Members</h3><span class="spacer"></span>'));
    const invite = el('button', 'btn primary', 'Invite');
    panel.querySelector('.panel-head').appendChild(invite);
    const tbl = el('table', 'ptable',
      '<tr><th>Member</th><th>Role</th><th>Spaces</th><th>Since</th></tr>');
    MEMBERS.forEach((m2) => {
      tbl.appendChild(el('tr', null,
        `<td><span class="cellicon">${ICONS.user}</span>${esc(m2.name)}</td><td>${esc(m2.role)}</td><td>${esc(m2.spaces)}</td><td>${esc(m2.since)}</td>`));
    });
    panel.appendChild(tbl);
    panel.appendChild(el('div', 'note', 'Write members create and own agents (P1.4). Branch access follows the agent branch rule: agents default to their own branches.'));
    rec.body.appendChild(panel);
  }

  /* ---------- search ---------- */
  function toggleSearch(show) {
    const ov = $('#search-overlay');
    ov.classList.toggle('hidden', !show);
    if (show) { $('#search-input').value = ''; renderSearch(''); setTimeout(() => $('#search-input').focus(), 30); }
  }
  function renderSearch(q) {
    const box = $('#search-results');
    const ql = q.trim().toLowerCase();
    const hits = !ql ? SEARCH_INDEX : SEARCH_INDEX.filter((h) =>
      (h.path + ' ' + h.snippet).toLowerCase().includes(ql));
    box.innerHTML = '';
    if (!hits.length) {
      box.appendChild(el('div', 'search-empty', 'No results. Try <b>rift grep</b> for an exact regex scan — search never degrades silently.'));
      return;
    }
    hits.sort((a, b) => b.rank - a.rank).forEach((h) => {
      const r = el('div', 'sr',
        `<div class="sr-top"><span class="sr-space">${esc(h.space)}</span><span class="sr-path">${esc(h.path)}</span>` +
        (h.stale ? '<span class="badge behind sr-stale"><span class="dot"></span>stale copy</span>' : '') +
        `<span class="sr-rank"><i style="width:${Math.round(h.rank * 100)}%"></i></span></div>` +
        `<div class="sr-snip">${h.snippet}</div>`);
      r.addEventListener('click', () => {
        toggleSearch(false);
        const parts = h.path.split('/');
        const space = spaceById(h.space);
        if (space) openFile(space.id, parts);
      });
      box.appendChild(r);
    });
  }
  $('#search-input').addEventListener('input', (e) => renderSearch(e.target.value));
  $('#search-overlay').addEventListener('click', (e) => { if (e.target.id === 'search-overlay') toggleSearch(false); });
  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); toggleSearch($('#search-overlay').classList.contains('hidden')); }
    if (e.key === 'Escape') toggleSearch(false);
  });

  /* ---------- boot ---------- */
  renderDesktop();
  renderDock();
  updateDockActive('browser:' + SPACES[0].id);

  // hash-driven initial states (used for screenshots and deep links)
  let h = location.hash.slice(1);
  if (h.startsWith('dark-')) { applyTheme('dark'); h = h.slice(5); }
  if (h === 'browser') openBrowser('rift-code', ['phases']);
  else if (h === 'editor') { openBrowser('rift-code', ['phases', 'phase-7']); openFile('rift-code', ['phases', 'phase-7', 'README.md']); }
  else if (h === 'conflict') { openFile('rift-code', ['phases', 'phase-7', 'PHASE7_P7.3_ACCESS_PANELS.md']); }
  else if (h === 'diff') {
    const path = ['phases', 'phase-7', 'README.md'];
    const space = spaceById('rift-code');
    const node = nodeAt(space, path);
    openFile('rift-code', path);
    openDiff(space, path, node, state.wins['file:rift-code:' + path.join('/')].body);
  }
  else if (h === 'search') { toggleSearch(true); $('#search-input').value = 'tsvector'; renderSearch('tsvector'); }
  else if (h === 'agents') openAgents();
  else if (h === 'members') openMembers();
})();

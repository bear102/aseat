// File explorer in the sidebar, under the selected session: its folder as a tree.
// Drag to move things around; drop files from other apps to copy them in; drag out to copy them elsewhere.
// Uses globals from app.js: api, el, btn, sessions, settings, activeId, terms, holdList, editName, placeMenu,
// closeCtxMenu, folderName, renderList, afterRender.
const FILE_MIME = 'application/x-at-file'; // VPS items: they have no local file to drag as a real one
const fx = el('div', 'files');
const fxTree = el('div', 'fx-tree');
const fxNote = el('div', 'fx-note');
const fxState = new Map(); // session id -> { root, open: Set of dirs, sel: Set of paths, data: { dir: entries }, error }
let fxS = null;            // session shown
let fxScroll = 0;
let fxDrag = null;         // { id, rels, paths } being dragged from the tree
let fxAnchor = null;       // last row clicked, for shift-click
let fxBusy = false;
fxTree.addEventListener('scroll', () => { if (fxTree.isConnected) fxScroll = fxTree.scrollTop; });

const fxOpen = () => settings.filesOpen !== false;
const fxVps = () => fxS?.host === 'vps';
const relJoin = (dir, name) => (dir ? `${dir}/${name}` : name);
const relDir = (rel) => rel.split('/').slice(0, -1).join('/');
const relName = (rel) => rel.split('/').pop();
const fxAbs = (rel) => (fxVps() ? `${fxS.cwd.replace(/\/$/, '')}/${rel}` : `${fxS.cwd.replace(/[\\/]$/, '')}\\${rel.replace(/\//g, '\\')}`);
function fxGet(s = fxS) {
  let st = fxState.get(s.id);
  if (!st || st.root !== s.cwd) { st = { root: s.cwd, open: new Set(), sel: new Set(), data: {}, error: '' }; fxState.set(s.id, st); }
  return st;
}

// Called by the sidebar for the selected session; the same element is reused across redraws.
function filesPanel(s) {
  const changed = fxS?.id !== s.id || fxS?.cwd !== s.cwd;
  fxS = s;
  if (changed) { fxScroll = 0; fxAnchor = null; fxSay(''); fxDraw(); fxRefresh(); }
  return fx;
}
afterRender.push(() => { if (fx.isConnected) fxTree.scrollTop = fxScroll; });

function fxSay(text, action) {
  clearTimeout(fxSay.t);
  fxNote.replaceChildren();
  fxNote.className = `fx-note${action?.error ? ' error' : ''}`;
  if (!text) return;
  fxNote.append(el('span', '', text));
  if (action?.fn) fxNote.append(btn(action.label, () => { fxSay(''); action.fn(); }));
  if (!action?.keep) fxSay.t = setTimeout(() => fxSay(''), action?.fn ? 15000 : 8000);
}
const fxFail = (msg) => fxSay(msg, { error: true });

async function fxRefresh() {
  if (!fxS || !fxOpen()) return;
  const s = fxS, st = fxGet(s), seq = (st.seq = (st.seq || 0) + 1);
  const r = await api.files.list(s.id, ['', ...st.open]).catch((e) => ({ ok: false, error: e.message }));
  if (!r?.dirs && r?.ok !== false) return;
  if (seq !== st.seq) return; // a newer refresh is on its way
  const before = JSON.stringify([st.data, st.error]);
  if (r.ok) {
    st.error = r.dirs[''] ? '' : 'This folder can\'t be read.';
    st.data = r.dirs;
    for (const d of st.open) if (!r.dirs[d]) st.open.delete(d);
  } else st.error = r.error;
  if (fxS === s && before !== JSON.stringify([st.data, st.error])) fxDraw();
}

function fxDraw() {
  if (fxBusy) return; // naming something: keep its text box
  const s = fxS, st = fxGet(), open = fxOpen();
  const head = el('div', 'fx-head');
  head.append(el('span', 'caret', open ? '▾' : '▸'), el('span', 'fname', `Files · ${folderName(s.cwd)}`));
  if (open) {
    const acts = el('span', 'acts');
    acts.append(btn('+📄', () => fxCreate(fxTarget(), false), 'New file'), btn('+📁', () => fxCreate(fxTarget(), true), 'New folder'), btn('↻', fxRefresh, 'Refresh'));
    head.append(acts);
  }
  head.title = `${s.cwd}\nDrag files in from other apps, move them around, or drag them out.`;
  head.onclick = async () => { settings.filesOpen = !fxOpen(); api.settings.update({ filesOpen: settings.filesOpen }); fxDraw(); fxRefresh(); };
  fxDroppable(head, '');
  fxTree.replaceChildren();
  if (open) {
    if (st.error) fxTree.append(el('div', 'fx-msg', st.error));
    else if (!st.data['']) fxTree.append(el('div', 'fx-msg', 'Loading…'));
    else if (!st.data[''].length) fxTree.append(el('div', 'fx-msg', 'Empty: drop files here'));
    fxRows('', 0, st);
  }
  fx.replaceChildren(head, ...(open ? [fxTree, fxNote] : []));
  fxTree.scrollTop = fxScroll;
}
function fxRows(dir, depth, st) {
  for (const e of st.data[dir] || []) {
    if (e.more) { fxTree.append(el('div', 'fx-msg', `${e.more} more not shown`)); continue; }
    const rel = relJoin(dir, e.name), isOpen = e.dir && st.open.has(rel);
    const row = el('div', `fx-row${e.dir ? ' dir' : ''}${st.sel.has(rel) ? ' sel' : ''}`);
    row.dataset.rel = rel;
    row.style.paddingLeft = `${6 + depth * 12}px`;
    row.append(el('span', 'caret', e.dir ? (isOpen ? '▾' : '▸') : ''), el('span', 'fname', e.name));
    row.title = e.name;
    row.onclick = (ev) => fxClick(ev, rel, e.dir);
    row.ondblclick = () => { if (!e.dir && !fxVps()) fxOpenFile(rel); };
    row.oncontextmenu = (ev) => { ev.preventDefault(); ev.stopPropagation(); if (!st.sel.has(rel)) fxSelect([rel]); fxMenu(rel, e.dir, ev.clientX, ev.clientY); };
    fxDraggable(row, rel);
    fxDroppable(row, e.dir ? rel : dir, e.dir && !isOpen);
    fxTree.append(row);
    if (isOpen) fxRows(rel, depth + 1, st);
  }
}
function fxSelect(rels) {
  const st = fxGet();
  st.sel = new Set(rels);
  for (const r of fxTree.querySelectorAll('.fx-row')) r.classList.toggle('sel', st.sel.has(r.dataset.rel));
}
function fxClick(ev, rel, isDir) {
  const st = fxGet();
  if (ev.shiftKey && fxAnchor) {
    const all = [...fxTree.querySelectorAll('.fx-row')].map((r) => r.dataset.rel), a = all.indexOf(fxAnchor), b = all.indexOf(rel);
    if (a >= 0) return fxSelect(all.slice(Math.min(a, b), Math.max(a, b) + 1));
  }
  fxAnchor = rel;
  if (ev.ctrlKey) { const n = new Set(st.sel); if (!n.delete(rel)) n.add(rel); return fxSelect(n); }
  fxSelect([rel]);
  if (isDir && ev.detail < 2) fxToggle(rel); // the second click of a double-click doesn't undo the first
}
function fxToggle(rel, open = !fxGet().open.has(rel)) {
  const st = fxGet();
  if (open) st.open.add(rel); else for (const d of [...st.open]) if (d === rel || d.startsWith(rel + '/')) st.open.delete(d);
  fxDraw(); fxRefresh();
}
// Where "new file" goes: the selected folder, or the folder of the selected file.
function fxTarget() {
  const st = fxGet(), rel = [...st.sel].pop();
  if (!rel) return '';
  return (st.data[relDir(rel)] || []).some((e) => e.dir && e.name === relName(rel)) ? rel : relDir(rel);
}
// Dragging or deleting a folder already covers what's selected inside it.
const fxTop = (rels) => rels.filter((r) => !rels.some((o) => o !== r && r.startsWith(o + '/')));

// VS Code if it's installed, else show it in Explorer. Never runs the file, which may be a script.
async function fxOpenFile(rel) {
  const r = await api.openInCode(fxAbs(rel));
  if (!r.ok) api.files.reveal(fxS.id, rel);
}

// ---------- drag and drop ----------
function fxDraggable(row, rel) {
  row.draggable = true;
  row.addEventListener('dragstart', (e) => {
    e.stopPropagation();
    const st = fxGet();
    if (!st.sel.has(rel)) fxSelect([rel]);
    const rels = fxTop([...st.sel]);
    fxDrag = { id: fxS.id, rels, paths: rels.map(fxAbs), release: holdList() };
    if (fxVps()) {
      e.dataTransfer.setData(FILE_MIME, rel);
      e.dataTransfer.effectAllowed = 'move';
      row.addEventListener('dragend', fxDragDone, { once: true });
    } else { e.preventDefault(); api.files.drag(fxS.id, rels); } // Windows takes over with the real files
  });
}
function fxDragDone() { if (fxDrag) { fxDrag.release(); fxDrag = null; } fxUnmark(); }
// A real file drag has no dragend here. When it ends the sidebar may redraw again; what was dragged is
// kept until the mouse is back without a button down, in case the drop on this window comes in later.
api.onFilesDragEnd(() => { fxDrag?.release(); renderList(); });
window.addEventListener('mousemove', (e) => { if (fxDrag && !e.buttons) fxDragDone(); });

const fxHas = (e) => e.dataTransfer.types.includes('Files') || e.dataTransfer.types.includes(FILE_MIME);
const fxUnmark = () => fx.querySelectorAll('.fx-drop').forEach((x) => x.classList.remove('fx-drop'));
let fxHover = null; // { rel, timer }: a closed folder opens when you hold something over it
function fxDroppable(row, dir, canOpen) {
  row.addEventListener('dragover', (e) => {
    if (!fxHas(e)) return;
    e.preventDefault(); e.stopPropagation();
    e.dataTransfer.dropEffect = e.dataTransfer.types.includes(FILE_MIME) ? 'move' : 'copy';
    const mark = dir ? fxTree.querySelector(`.fx-row[data-rel="${CSS.escape(dir)}"]`) : fx.firstChild;
    if (mark && !mark.classList.contains('fx-drop')) { fxUnmark(); mark.classList.add('fx-drop'); }
    if (fxHover?.rel !== dir) {
      clearTimeout(fxHover?.timer);
      fxHover = { rel: dir, timer: canOpen ? setTimeout(() => { if (fxHover?.rel === dir && fx.querySelector('.fx-drop')) fxToggle(dir, true); }, 700) : 0 };
    }
  });
  row.addEventListener('drop', (e) => { if (fxHas(e)) { e.preventDefault(); e.stopPropagation(); fxDrop(e, dir); } });
}
fxTree.addEventListener('dragover', (e) => { if (fxHas(e)) { e.preventDefault(); e.stopPropagation(); fxUnmark(); fx.firstChild.classList.add('fx-drop'); } });
fxTree.addEventListener('drop', (e) => { if (fxHas(e)) { e.preventDefault(); e.stopPropagation(); fxDrop(e, ''); } });
fx.addEventListener('dragleave', (e) => { if (!fx.contains(e.relatedTarget)) { fxUnmark(); clearTimeout(fxHover?.timer); fxHover = null; } });

// The dropped files' paths, or the tree items if they were dragged from here.
function fxDropped(e) {
  const paths = [...e.dataTransfer.files].map((f) => api.files.pathOf(f)).filter(Boolean);
  const same = (a, b) => a.length === b.length && a.every((p) => b.some((q) => q.toLowerCase() === p.toLowerCase()));
  const own = fxDrag && (e.dataTransfer.types.includes(FILE_MIME) || same(paths, fxDrag.paths)) ? fxDrag : null;
  return { paths, own };
}
async function fxDrop(e, dir) {
  const { paths, own } = fxDropped(e); // read before anything async: the drop data is gone afterwards
  const s = fxS;
  clearTimeout(fxHover?.timer); fxHover = null;
  fxDragDone();
  if (own?.id === s.id) return fxMove(own.rels, dir);
  if (!paths.length) return fxFail('That can\'t be dropped here: only files and folders.');
  const where = dir ? relName(dir) : folderName(s.cwd);
  const what = paths.length === 1 ? folderName(paths[0]) : `${paths.length} items`;
  fxSay(`${s.host === 'vps' ? 'Uploading' : 'Copying'} ${what}…`, { keep: true });
  const r = await api.files.copyIn(s.id, paths, dir);
  if (r.ok) fxSay(`Copied ${r.names.length === 1 ? r.names[0] : what} to ${where}`); else fxFail(r.error);
  if (dir) fxGet(s).open.add(dir);
  if (fxS?.id === s.id) { if (r.ok) fxSelect(r.names.map((n) => relJoin(dir, n))); fxDraw(); fxRefresh(); }
}
async function fxMove(rels, dir) {
  const s = fxS, st = fxGet();
  const r = await api.files.move(s.id, rels, dir);
  const undo = async () => {
    for (const m of [...r.moved].reverse()) { const u = await api.files.rename(s.id, m.to, m.from); if (!u.ok) fxFail(`Couldn't undo: ${u.error}`); }
    fxRefresh();
  };
  if (r.moved?.length) {
    // Folders that were open stay open in their new place.
    for (const m of r.moved) for (const d of [...st.open]) if (d === m.from || d.startsWith(m.from + '/')) { st.open.delete(d); st.open.add(m.to + d.slice(m.from.length)); }
    if (dir) st.open.add(dir);
    fxSelect(r.moved.map((m) => m.to));
    fxSay(`${r.error ? r.error + '. ' : ''}Moved ${r.moved.length === 1 ? relName(r.moved[0].to) : `${r.moved.length} items`} to ${dir ? relName(dir) : folderName(s.cwd)}`, { label: 'Undo', fn: undo, error: !r.ok });
  } else if (!r.ok) fxFail(r.error);
  fxRefresh();
}

// Files dropped on a terminal: type their path, so you can point an agent at them. Anywhere else in the
// window a dropped file does nothing (by default the window would open it and lose the app).
window.addEventListener('dragover', (e) => {
  if (!fxHas(e)) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = !e.target.closest?.('.pane') ? 'none' : e.dataTransfer.types.includes(FILE_MIME) ? 'move' : 'copy';
});
window.addEventListener('drop', (e) => {
  if (!fxHas(e)) return;
  e.preventDefault();
  const pane = e.target.closest?.('.pane');
  const { paths, own } = fxDropped(e);
  fxDragDone();
  const hit = pane && [...terms].find(([, t]) => t.pane === pane);
  const s = hit && sessions.find((x) => x.id === hit[0]);
  if (!s) return;
  const src = own ? sessions.find((x) => x.id === own.id) : { host: 'local' };
  if (!src || placeKey(src) !== placeKey(s)) return fxFail(src?.host === 'vps' && s.host === 'vps' ? `That file is on ${vpsName(src)}, not on ${vpsName(s)}. Right-click it to download it, then upload it there.` : s.host === 'vps' ? 'That file is on this PC. Drop it into Files to upload it first.' : 'That file is on the VPS. Right-click it to download it first.');
  const list = own ? own.paths : paths;
  if (!list.length) return;
  select(s.id, false);
  hit[1].term.paste(list.map((p) => (/[^\w\\/:.~-]/.test(p) ? (s.host === 'vps' ? `'${p.replace(/'/g, `'\\''`)}'` : `"${p}"`) : p)).join(' ') + ' ');
});

// ---------- right-click menu, naming ----------
function fxMenu(rel, isDir, x, y) {
  closeCtxMenu();
  const id = fxS.id, rels = fxTop([...fxGet().sel]), many = rels.length > 1;
  const m = el('div', 'menu ctx-menu');
  m.append(el('div', 'menu-sec', many ? `${rels.length} items` : relName(rel)));
  const item = (label, fn, cls) => { const b = el('button', cls || '', label); b.onclick = (e) => { e.stopPropagation(); closeCtxMenu(); fn(); }; m.append(b); };
  if (!many && !fxVps()) {
    item('⌨ Open in VS Code', async () => { const r = await api.openInCode(fxAbs(rel)); if (!r.ok) fxFail(r.error); });
    item('📂 Show in File Explorer', () => api.files.reveal(id, rel));
  }
  if (fxVps()) item('⇣ Download…', async () => {
    fxSay('Downloading…', { keep: true });
    const r = await api.files.download(id, rels);
    if (r.canceled) fxSay(''); else if (r.ok) fxSay(`Downloaded to ${folderName(r.folder)}`, { label: 'Open', fn: () => api.open(r.folder) }); else fxFail(r.error);
  });
  item(many ? '⧉ Copy paths' : '⧉ Copy path', () => navigator.clipboard.writeText(rels.map(fxAbs).join('\n')));
  if (isDir && !many) { item('+ New file', () => fxCreate(rel, false)); item('+ New folder', () => fxCreate(rel, true)); }
  if (!many) item('✎ Rename', () => fxRename(rel));
  if (!fxVps()) item('🗑 Move to Recycle Bin', async () => {
    if (!confirm(`Move ${many ? `${rels.length} items` : `"${relName(rel)}"`} to the Recycle Bin?`)) return;
    const r = await api.files.remove(id, rels);
    if (!r.ok) fxFail(r.error);
    fxRefresh();
  }, 'danger');
  placeMenu(m, x, y);
}
// A text box in place of a row's name. save(text) runs on Enter or when you click elsewhere, not on Escape.
function fxInput(row, value, save) {
  fxBusy = true;
  const release = holdList();
  const inp = el('input'); inp.value = value;
  row.draggable = false;
  row.querySelector('.fname').replaceWith(inp);
  inp.focus(); inp.setSelectionRange(0, value.lastIndexOf('.') > 0 ? value.lastIndexOf('.') : value.length);
  inp.onclick = inp.ondblclick = (e) => e.stopPropagation();
  let over = false;
  const done = async (ok) => {
    if (over) return;
    over = true; fxBusy = false; release();
    const text = inp.value.trim();
    if (ok && text && text !== value) { const r = await save(text); if (r && !r.ok) fxFail(r.error); }
    fxDraw(); fxRefresh();
  };
  inp.onkeydown = (e) => { e.stopPropagation(); if (e.key === 'Enter') done(true); if (e.key === 'Escape') done(false); };
  inp.onblur = () => done(true);
}
function fxRename(rel) {
  const id = fxS.id, row = fxTree.querySelector(`.fx-row[data-rel="${CSS.escape(rel)}"]`);
  if (row) fxInput(row, relName(rel), (name) => (/[\\/]/.test(name) ? { ok: false, error: 'A name can\'t contain / or \\' } : api.files.rename(id, rel, relJoin(relDir(rel), name))));
}
async function fxCreate(dir, isDir) {
  const id = fxS.id;
  if (dir && !fxGet().open.has(dir)) { fxGet().open.add(dir); await fxRefresh(); fxDraw(); }
  const row = el('div', 'fx-row');
  row.style.paddingLeft = `${6 + (dir ? dir.split('/').length : 0) * 12}px`;
  row.append(el('span', 'caret', isDir ? '▸' : ''), el('span', 'fname'));
  const at = dir && fxTree.querySelector(`.fx-row[data-rel="${CSS.escape(dir)}"]`);
  if (at) at.after(row); else fxTree.prepend(row);
  fxInput(row, '', (name) => api.files.create(id, dir, name, isDir));
}

// Agents change files all the time: look again every few seconds while the window is in front.
let fxTick = 0;
setInterval(() => {
  if (!fxS || !fx.isConnected || !fxOpen() || !document.hasFocus() || fxBusy || fxDrag) return;
  if (!fxVps() || ++fxTick % 5 === 0) fxRefresh();
}, 3000);
if (activeId) renderList(); // the sidebar may have been drawn before this file loaded

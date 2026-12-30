// UI: sidebar of sessions, single or grid view of terminals, new-session dialog.
// Hidden sessions get no live data; on show we fetch what they missed from the main process.
// window.api comes from preload (contextBridge); it's already a global named 'api'.
const $ = (s) => document.querySelector(s);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

let sessions = [];
let profiles = [];
let settings = {};
let activeId = null;
let mapTerm = false; // Map layout: is the selected session's terminal open beside the map?
let init0 = {}; // app:init result (home folder etc.)
const afterRender = []; // callbacks (git panel, status bar) run after the sidebar redraws
const terms = new Map(); // id -> { term, fit, webgl, pane, offset }

const THEME = {
  background: '#0c0c0c', foreground: '#cccccc', cursor: '#ffffff', selectionBackground: '#ffffff40',
  black: '#0c0c0c', red: '#c50f1f', green: '#13a10e', yellow: '#c19c00', blue: '#0037da', magenta: '#881798', cyan: '#3a96dd', white: '#cccccc',
  brightBlack: '#767676', brightRed: '#e74856', brightGreen: '#16c60c', brightYellow: '#f9f1a5', brightBlue: '#3b78ff', brightMagenta: '#b4009e', brightCyan: '#61d6d6', brightWhite: '#f2f2f2',
};

// ---------- terminals ----------
function getTerm(s) {
  if (terms.has(s.id)) return terms.get(s.id);
  const pane = el('div', 'pane');
  const title = el('div', 'pane-title');
  const box = el('div', 'term');
  pane.append(title, box);
  const term = new Terminal({ fontFamily: 'Cascadia Mono, Consolas, monospace', fontSize: settings.fontSize || 14,
    cursorBlink: true, allowProposedApi: true, scrollback: 10000, theme: THEME });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  setupLinks(term, box, pane, s.id);
  setupRemoteCopy(term, box, s.id);
  term.attachCustomKeyEventHandler((ev) => {
    if (ev.type !== 'keydown') return true;
    if (isAppShortcut(ev)) return false;
    // Dragging just copied the text (setupRemoteCopy): a Ctrl+C out of habit must not interrupt the agent.
    if (ev.ctrlKey && !ev.shiftKey && !ev.altKey && ev.key.toLowerCase() === 'c' && Date.now() - (t.dragCopied || 0) < 3000) {
      if (!ev.repeat) t.dragCopied = 0;
      return false;
    }
    if (ev.ctrlKey && !ev.shiftKey && ev.key === 'c' && term.hasSelection()) {
      navigator.clipboard.writeText(term.getSelection()); term.clearSelection(); return false;
    }
    // Agent already exited (Start fresh / Remove showing): one more Ctrl+C removes the session.
    // Holding the keys, or one press too many while quitting, doesn't count.
    if (ev.ctrlKey && !ev.shiftKey && !ev.altKey && ev.key.toLowerCase() === 'c' && t.overlayKey) {
      const cur = sessions.find((x) => x.id === s.id);
      if (cur && !ev.repeat && !t.removing && Date.now() - t.overlayAt > 500) {
        t.removing = true;
        removeSession(cur).finally(() => { t.removing = false; });
      }
      return false;
    }
    // preventDefault: returning false only stops xterm's key handling; the browser's native paste
    // would still fire on xterm's textarea and paste the text a second time.
    if (ev.ctrlKey && !ev.shiftKey && !ev.altKey && ev.key.toLowerCase() === 'v') {
      ev.preventDefault();
      if (!ev.repeat) navigator.clipboard.readText().then((t) => term.paste(t));
      return false;
    }
    return true;
  });
  term.onData((d) => api.session.input(s.id, d));
  term.onResize(({ cols, rows }) => api.session.resize(s.id, cols, rows));
  pane.addEventListener('mousedown', () => clearFinished(s.id), true);
  pane.addEventListener('keydown', () => clearFinished(s.id), true);
  pane.addEventListener('focusin', (e) => {
    const back = e.target === focusAtBlur || keepBorder === s.id;
    focusAtBlur = keepBorder = null;
    if (!back) clearFinished(s.id);
  });
  pane.addEventListener('mousedown', () => { if (activeId !== s.id) select(s.id, false); });
  const t = { term, fit, webgl: null, pane, title, box, offset: 0, opened: false };
  terms.set(s.id, t);
  makePaneDraggable(t, s);
  return t;
}

// Links: click opens the default browser, right-click shows Open / Copy link. File and folder paths (paths.js)
// work the same way: click opens them, right-click copies.
// The press is kept from xterm, because agents with mouse support would act on it too (Claude
// pastes on right-click). If a left press turns into a drag, it's replayed so selecting still works.
function setupLinks(term, box, pane, id) {
  let link = null;  // URL or path ({ host, path, dir, line }) under the mouse
  let press = null; // { link, ev } while a button is held on a link
  let replaying = false;
  const over = (l) => { link = l; box.title = l.path || l; };
  const hover = (e, url) => {
    if (/^https?:/i.test(url)) return over(url);
    leave();
    if (/^file:/i.test(url)) { // a file link set by the program
      const mine = (wait = {});
      api.paths.check(id, [[{ text: url, plain: true }]]).then(([p]) => { if (p && wait === mine) over(p); }).catch(() => {});
    }
  };
  let wait = null;
  const leave = () => { link = wait = null; box.title = ''; };
  const activate = () => {}; // clicks are handled below, not by xterm (which reacts to any button)
  term.options.linkHandler = { activate, hover, leave, allowNonHttpProtocols: true }; // links set by the program (OSC 8)
  term.loadAddon(new WebLinksAddon.WebLinksAddon(activate, { hover, leave })); // plain URLs in the text
  term.registerLinkProvider({ provideLinks: (y, done) => {
    findPaths(term, id, y - 1).then((list) => done(list.map((p) => ({
      range: { start: { x: p.from[1], y: p.from[0] + 1 }, end: { x: p.to[1], y: p.to[0] + 1 } },
      text: p.path, activate, hover: () => over(p), leave }))), () => done());
  } });
  box.addEventListener('mousedown', (ev) => {
    if (replaying) return;
    press = null;
    if (!link || (ev.button !== 0 && ev.button !== 2)) return;
    press = { link, ev };
    ev.preventDefault(); ev.stopPropagation();
    pane.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); // still selects the pane and closes menus
    term.focus();
  }, true);
  box.addEventListener('mousemove', (ev) => {
    if (!press || press.ev.button !== 0) return;
    if (!(ev.buttons & 1)) { press = null; return; } // released outside the terminal
    const down = press.ev;
    if (Math.hypot(ev.clientX - down.clientX, ev.clientY - down.clientY) < 5) return;
    press = null;
    replaying = true;
    down.target.dispatchEvent(new MouseEvent('mousedown', down));
    replaying = false;
  }, true);
  box.addEventListener('mouseup', (ev) => {
    if (!press || ev.button !== 0 || press.ev.button !== 0) return;
    const { link: l, ev: down } = press;
    press = null;
    if (down.detail < 2) { if (l.path) openPathLink(id, l); else openLink(l); } // a double-click opens it once
  }, true);
  box.addEventListener('contextmenu', (ev) => {
    if (press?.ev.button !== 2) return;
    ev.preventDefault(); ev.stopPropagation();
    if (press.link.path) pathMenu(id, press.link, ev.clientX, ev.clientY); else linkMenu(press.link, ev.clientX, ev.clientY);
    press = null;
  }, true);
}
// Text selected in a VPS session is copied by the program there (tmux, Claude), which sends it back as an
// OSC 52 sequence; this puts it on the PC's clipboard. Only right after a click or key press in that terminal,
// so output alone can't change the clipboard, and never from old output being shown again. Programs that ask
// to read the clipboard ("?") get no answer.
function setupRemoteCopy(term, box, id) {
  let used = 0, mouseUp = 0;
  box.addEventListener('keydown', () => { used = Date.now(); }, true);
  box.addEventListener('mousedown', () => {
    used = Date.now();
    window.addEventListener('mouseup', () => { used = mouseUp = Date.now(); }, { once: true, capture: true });
  }, true);
  term.parser.registerOscHandler(52, (data) => {
    const t = terms.get(id), b64 = data.slice(data.indexOf(';') + 1);
    if (!t || t.replaying || !b64 || b64 === '?' || Date.now() - used > 10000) return true;
    let text;
    try { text = new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))); } catch { return true; }
    if (!text.trim()) return true; // a drag over nothing keeps what was on the clipboard
    const byDrag = mouseUp === used;
    navigator.clipboard.writeText(text).then(() => {
      if (byDrag) t.dragCopied = Date.now();
      copyNote(id, 'Copied');
    }, (err) => copyNote(id, `Couldn't copy: ${err.message || err}`));
    return true;
  });
}
function copyNote(id, text) {
  const t = terms.get(id);
  t?.copyNote?.remove();
  if (!t) return;
  const n = t.copyNote = paneNote(id, text);
  setTimeout(() => n.remove(), 1500);
}
async function openLink(url) {
  try { const r = await api.openExternal(url); if (!r.ok) alert(r.error); } catch (err) { alert(err.message || err); }
}

function writeData(id, data, end, replay = false) {
  const t = terms.get(id);
  if (!t) return;
  const start = end - data.length;
  if (end <= t.offset) return;                        // already have it
  const text = start < t.offset ? data.slice(t.offset - start) : data;
  if (replay) { t.replaying = (t.replaying || 0) + 1; t.term.write(text, () => { t.replaying--; }); }
  else t.term.write(text);
  t.offset = end;
}
api.onData((id, data, end) => writeData(id, data, end));

// ---------- boards ----------
// A board is a named group of sessions with its own grid arrangement; the main area shows one board at a
// time. Every session is on exactly one board. Saved as settings.boards (in sidebar order):
// [{ id, name, ids: [session ids in sidebar order], collapsed, last: selected session,
//    paneOrder, paneLayout, paneCustom, paneSizes }], plus settings.activeBoard.
// `sessions` is kept in sidebar order across all boards (Ctrl+1..9, Ctrl+Tab and Ctrl+Shift+J follow it).
let boards = [];   // source of truth here; settings.boards can briefly be older while a save is on its way
let boardId = null; // the board on screen; activeId is always one of its sessions (or null)
const newBoardId = () => `b${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const board = () => boards.find((b) => b.id === boardId) || boards[0];
const boardOf = (id) => boards.find((b) => b.ids.includes(id));
const boardSessions = (b = board()) => (b ? b.ids.map((id) => sessions.find((s) => s.id === id)).filter(Boolean) : []);
function saveBoards() { api.settings.update({ boards, activeBoard: boardId }); }
// Save arrangement fields (pane*) of the board on screen.
function saveArrangement(patch) { Object.assign(board(), patch); saveBoards(); }

// Sessions in the order of a list of ids; ones not in it (new) go to the end.
function byOrder(list, order) {
  const pos = new Map((order || []).map((id, i) => [id, i]));
  return list.map((s, i) => [s, pos.has(s.id) ? pos.get(s.id) : 1e6 + i]).sort((a, b) => a[1] - b[1]).map((x) => x[0]);
}
const inBoardOrder = (list) => byOrder(list, boards.flatMap((b) => b.ids));

function loadBoards(list) {
  const ok = Array.isArray(settings.boards) ? settings.boards.filter((b) => b && b.id && Array.isArray(b.ids)) : [];
  if (ok.length) boards = ok.map((b) => ({ ...b, name: b.name || 'Board' }));
  else {
    // Before boards there was one list and one grid for everything: that becomes the first board.
    boards = [{ id: newBoardId(), name: 'Board 1', ids: byOrder(list, settings.listOrder).map((s) => s.id) }];
    for (const k of ['paneOrder', 'paneLayout', 'paneCustom', 'paneSizes']) if (settings[k] !== undefined) boards[0][k] = settings[k];
  }
  boardId = boards.some((b) => b.id === settings.activeBoard) ? settings.activeBoard : boards[0].id;
  syncBoards(list);
  if (!ok.length) saveBoards();
}
// Match the boards to the sessions that exist: removed ones drop out, new ones join the board on screen,
// or that of the session that started them (atctl spawn).
function syncBoards(list) {
  const left = new Set(list.map((s) => s.id));
  let changed = false;
  for (const b of boards) {
    const keep = b.ids.filter((id) => left.delete(id)); // delete(): also drops an id listed twice
    if (keep.length !== b.ids.length) { b.ids = keep; changed = true; }
  }
  for (const id of left) (boardOf(list.find((s) => s.id === id)?.spawnedBy) || board()).ids.push(id);
  if (left.size) changed = true;
  if (changed) saveBoards();
}
// The session to select on a board: the one used there last, else its first.
const boardPick = (b) => (b.ids.includes(b.last) ? b.last : b.ids[0] || null);

// Put a board on screen without touching what's selected on it.
function showBoard(id) {
  if (id === boardId || !boards.some((b) => b.id === id)) return false;
  if (board()?.ids.includes(activeId)) board().last = activeId;
  boardId = id;
  shownSizes = { cols: null, rows: [] }; // don't start this board from the other one's sizes
  saveBoards();
  return true;
}
function switchBoard(id) {
  if (settings.layout === 'map') { mapTerm = false; setTimeout(() => fitMap(id, true)); } // zoom to it, also when it's the current one
  if (!showBoard(id)) { if (settings.layout === 'map') render(); return; }
  activeId = boardPick(board());
  keepBorder = activeId; // you haven't clicked into it yet: a green "finished" border stays
  renderList();
  render();
}
function stepBoard(d) {
  if (boards.length < 2) return;
  switchBoard(boards[(boards.indexOf(board()) + d + boards.length) % boards.length].id);
}
// New empty board after the others; sid: move this session there. Returns it, on screen only if show.
function addBoard({ sid = null, show = true } = {}) {
  let n = boards.length + 1;
  while (boards.some((b) => b.name === `Board ${n}`)) n++;
  const b = { id: newBoardId(), name: `Board ${n}`, ids: [] };
  boards.push(b);
  if (sid) moveToBoard(sid, b.id); else saveBoards();
  if (show) switchBoard(b.id); else renderList();
  renameBoard(b);
}
// Move a session to a board, before/after one of its sessions (default: the end). The board on screen stays.
function moveToBoard(sid, toId, targetId, after) {
  const from = boardOf(sid), to = boards.find((b) => b.id === toId);
  if (!from || !to || sid === targetId || (from === to && !targetId)) return;
  if (targetId) to.ids = moved(to.ids, sid, targetId, after); else to.ids.push(sid);
  if (from !== to) {
    from.ids = from.ids.filter((x) => x !== sid);
    if (from.last === sid) from.last = null;
    if (from.id === boardId && activeId === sid) { activeId = boardPick(from); keepBorder = activeId; }
    if (to.id === boardId && !activeId) { activeId = sid; keepBorder = sid; }
  }
  sessions = inBoardOrder(sessions);
  saveBoards();
  renderList();
  if (from !== to && [from.id, to.id].includes(boardId)) render();
}
// Deleting a board only ungroups it: its sessions move to the board next to it and keep running.
function deleteBoard(b) {
  if (boards.length < 2) return;
  const i = boards.indexOf(b), to = boards[i - 1] || boards[i + 1], n = b.ids.length;
  if (n && !confirm(`Delete board "${b.name}"? Its ${n === 1 ? 'terminal moves' : `${n} terminals move`} to "${to.name}" and ${n === 1 ? 'keeps' : 'keep'} running.`)) return;
  const wasShown = b.id === boardId;
  to.ids.push(...b.ids);
  boards.splice(i, 1);
  if (wasShown) { boardId = to.id; shownSizes = { cols: null, rows: [] }; }
  if (!to.ids.includes(activeId)) { if (wasShown || !activeId) activeId = boardPick(board()); }
  keepBorder = activeId;
  sessions = inBoardOrder(sessions);
  saveBoards();
  renderList();
  if (wasShown || to.id === boardId) render();
}
// Put id just before/after targetId in ids.
function moved(ids, id, targetId, after) {
  const out = ids.filter((x) => x !== id);
  out.splice(out.indexOf(targetId) + (after ? 1 : 0), 0, id);
  return out;
}

// ----- sidebar drag and drop -----
// A session goes above/below another one on any board, or onto a board's header (to its end); a pane
// dragged from the grid by its title bar can be dropped here too. A header drags its whole board.
const LIST_MIME = 'application/x-at-list-item';
const BOARD_MIME = 'application/x-at-board';
let listBusy = 0; // renaming or dragging in the sidebar: redraws wait, so they don't pull the row away
const dragHas = (e, ...mimes) => mimes.some((m) => e.dataTransfer.types.includes(m));
const draggedSession = (e) => e.dataTransfer.getData(LIST_MIME) || e.dataTransfer.getData(PANE_MIME);
function holdList() { listBusy++; let held = true; return () => { if (held) { held = false; listBusy--; } }; }
function startListDrag(e, row, mime, id) {
  e.stopPropagation();
  e.dataTransfer.setData(mime, id);
  e.dataTransfer.effectAllowed = 'move';
  row.classList.add('dragging');
  const release = holdList();
  e.target.addEventListener('dragend', () => { row.classList.remove('dragging'); clearDropMarks(); release(); renderList(); }, { once: true });
}
// Mark the upper or lower half of a row the mouse is over.
function markHalf(row, e) {
  const r = row.getBoundingClientRect();
  const after = e.clientY > r.top + r.height / 2;
  row.classList.toggle('drop-before', !after);
  row.classList.toggle('drop-after', after);
}
function makeListDraggable(it, s) {
  it.draggable = true;
  it.addEventListener('dragstart', (e) => startListDrag(e, it, LIST_MIME, s.id));
  it.addEventListener('dragover', (e) => {
    if (!dragHas(e, LIST_MIME, PANE_MIME)) return;
    e.preventDefault(); e.stopPropagation();
    it.parentNode.classList.remove('drop-into');
    markHalf(it, e);
  });
  it.addEventListener('dragleave', () => it.classList.remove('drop-before', 'drop-after'));
  it.addEventListener('drop', (e) => {
    const id = draggedSession(e);
    if (!id) return;
    e.preventDefault(); e.stopPropagation();
    const after = it.classList.contains('drop-after');
    clearDropMarks();
    moveToBoard(id, boardOf(s.id)?.id, s.id, after);
  });
}
function makeBoardDroppable(box, head, b) {
  head.draggable = true;
  head.addEventListener('dragstart', (e) => startListDrag(e, box, BOARD_MIME, b.id));
  box.addEventListener('dragover', (e) => {
    if (dragHas(e, BOARD_MIME)) { e.preventDefault(); markHalf(box, e); }
    else if (dragHas(e, LIST_MIME, PANE_MIME)) { e.preventDefault(); box.classList.add('drop-into'); }
  });
  box.addEventListener('dragleave', (e) => { if (!box.contains(e.relatedTarget)) box.classList.remove('drop-into', 'drop-before', 'drop-after'); });
  box.addEventListener('drop', (e) => {
    const id = e.dataTransfer.getData(BOARD_MIME), sid = draggedSession(e);
    if (!id && !sid) return;
    e.preventDefault();
    const after = box.classList.contains('drop-after');
    clearDropMarks();
    if (sid) return moveToBoard(sid, b.id);
    if (id === b.id || !boards.some((x) => x.id === id)) return;
    const order = moved(boards.map((x) => x.id), id, b.id, after);
    boards.sort((x, y) => order.indexOf(x.id) - order.indexOf(y.id));
    sessions = inBoardOrder(sessions);
    saveBoards();
    renderList();
  });
}

// Grid: drag a pane by its title bar onto another pane. Where it's dropped decides what happens:
// top / bottom third = stack above / below it, left / right edge = new column beside it, middle = swap.
const PANE_MIME = 'application/x-at-pane';
const DROP_ZONES = ['above', 'below', 'left', 'right', 'swap'];
let paneDragId = null; // the pane being dragged (dataTransfer can't be read during dragover)
function dropZone(pane, e) {
  const r = pane.getBoundingClientRect();
  const x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height;
  // Distance to the nearest edge, as a share of that edge's zone: under 1 is inside it. Corners go to the closer one.
  const dy = Math.min(y, 1 - y) / 0.33, dx = Math.min(x, 1 - x) / 0.2;
  if (dx >= 1 && dy >= 1) return 'swap';
  return dy <= dx ? (y < 0.5 ? 'above' : 'below') : (x < 0.5 ? 'left' : 'right');
}
function makePaneDraggable(t, s) {
  t.title.draggable = true;
  t.title.addEventListener('dragstart', (e) => {
    if (settings.layout !== 'grid') { e.preventDefault(); return; }
    e.dataTransfer.setData(PANE_MIME, s.id);
    e.dataTransfer.effectAllowed = 'move';
    paneDragId = s.id;
    t.pane.classList.add('dragging');
    $('#main').classList.add('pane-dragging');
  });
  t.title.addEventListener('dragend', () => { t.pane.classList.remove('dragging'); clearDropMarks(); });
  t.pane.addEventListener('dragover', (e) => {
    if (!e.dataTransfer.types.includes(PANE_MIME) || paneDragId === s.id) return;
    e.preventDefault();
    const zone = dropZone(t.pane, e);
    for (const z of DROP_ZONES) t.pane.classList.toggle(`drop-${z}`, z === zone);
  });
  t.pane.addEventListener('dragleave', (e) => { if (!t.pane.contains(e.relatedTarget)) clearZone(t.pane); });
  t.pane.addEventListener('drop', (e) => {
    const dragId = e.dataTransfer.getData(PANE_MIME);
    if (!dragId) return;
    e.preventDefault();
    const zone = dropZone(t.pane, e);
    clearDropMarks();
    if (dragId === s.id) return;
    if (zone === 'swap') swapPanes(dragId, s.id); else placePane(dragId, s.id, zone);
    render();
  });
}
const clearZone = (pane) => pane.classList.remove(...DROP_ZONES.map((z) => `drop-${z}`));
function clearDropMarks() {
  paneDragId = null;
  $('#main').classList.remove('pane-dragging');
  document.querySelectorAll('.drop-before, .drop-after, .drop-into').forEach((x) => x.classList.remove('drop-before', 'drop-after', 'drop-into'));
  document.querySelectorAll('.pane').forEach(clearZone);
}
function swapPanes(a, b) {
  const swap = (x) => (x === a ? b : x === b ? a : x);
  const patch = { paneOrder: byOrder(boardSessions(), board().paneOrder).map((x) => swap(x.id)) };
  // swap their spots in the remembered column layout too
  if (board().paneLayout) patch.paneLayout = board().paneLayout.map((col) => col.map(swap));
  saveArrangement(patch);
}
// Move a pane above / below another one (into its column) or into a new column left / right of it.
// The target gives up half its space, the column it left closes the gap, and all other sizes stay.
function placePane(dragId, targetId, zone) {
  const cols = (board().paneLayout || []).map((ids, c) => ({ size: shownSizes.cols[c], panes: ids.map((id, i) => ({ id, size: shownSizes.rows[c][i] })) }));
  const holds = (id) => (col) => col.panes.some((p) => p.id === id);
  const from = cols.find(holds(dragId)), to = cols.find(holds(targetId));
  if (!from || !to) return;
  const [pane] = from.panes.splice(from.panes.findIndex((p) => p.id === dragId), 1);
  if (!from.panes.length) cols.splice(cols.indexOf(from), 1);
  // Sizes are relative; keep them adding up to the track count (below 1fr in total leaves empty space).
  const normalize = (list) => { const sum = list.reduce((n, x) => n + x.size, 0); for (const x of list) x.size = +(x.size / sum * list.length).toFixed(4); };
  const main = $('#main');
  // Put item next to target, splitting its space; everything goes equal if the halves would be too small.
  const splitInto = (list, target, item, after, px) => {
    const half = target.size / 2;
    const tooSmall = half / list.reduce((n, x) => n + x.size, 0) * px < MIN_PANE;
    target.size = item.size = half;
    list.splice(list.indexOf(target) + (after ? 1 : 0), 0, item);
    if (tooSmall) for (const x of list) x.size = 1;
  };
  if (zone === 'left' || zone === 'right') {
    pane.size = 1;
    splitInto(cols, to, { size: 1, panes: [pane] }, zone === 'right', main.clientWidth);
  } else {
    const target = to.panes.find((p) => p.id === targetId);
    if (from === to) to.panes.splice(to.panes.indexOf(target) + (zone === 'below' ? 1 : 0), 0, pane); // same column: just reorder
    else splitInto(to.panes, target, pane, zone === 'below', main.clientHeight);
  }
  normalize(cols);
  for (const col of cols) normalize(col.panes);
  const key = cols.map((col) => col.panes.length).join('-');
  saveArrangement({
    paneLayout: cols.map((col) => col.panes.map((p) => p.id)),
    paneCustom: true, // from now on arrange() keeps the user's columns
    paneSizes: { ...(board().paneSizes || {}), [key]: { cols: cols.map((col) => col.size), rows: cols.map((col) => col.panes.map((p) => p.size)) } },
  });
}

// ---------- layout ----------
function visibleIds() {
  if (settings.layout === 'grid') return byOrder(boardSessions(), board()?.paneOrder).slice(0, 9).map((s) => s.id);
  const one = sessions.some((s) => s.id === activeId) ? [activeId] : [];
  if (settings.layout !== 'map') return one;
  return [...new Set([...(mapTerm ? one : []), ...mapLive.keys()])]; // beside the map, and on zoomed-in cards
}

// GPU drawing, only for panes on screen: the browser allows about 16 contexts and drops the oldest beyond that.
function addWebgl(t) {
  try {
    const gl = t.webgl = new WebglAddon.WebglAddon();
    gl.onContextLoss(() => { if (t.webgl === gl) dropWebgl(t); }); // carry on with xterm's plain renderer
    t.term.loadAddon(gl);
  } catch { t.webgl = null; }
}
function dropWebgl(t) {
  if (!t.webgl) return;
  const canvases = [...t.box.querySelectorAll('canvas')];
  t.webgl.dispose(); t.webgl = null;
  // Free the context now rather than at some later garbage collection: switching boards quickly would pile them up.
  for (const c of canvases) { try { c.getContext('webgl2')?.getExtension('WEBGL_lose_context')?.loseContext(); } catch {} }
}

async function render() {
  const main = $('#main');
  const all = visibleIds(), ids = all.filter((id) => !onMap(id)); // terminals on the map have their own places (map.js)
  main.classList.toggle('grid', settings.layout === 'grid');
  const empty = $('#empty');
  empty.style.display = ids.length || (settings.layout === 'map' && sessions.length) ? 'none' : '';
  layoutMap(ids.length > 0);
  empty.firstElementChild.textContent = sessions.length ? `"${board().name}" is empty.` : 'No sessions yet.';
  empty.lastElementChild.textContent = sessions.length ? ', or drag a terminal onto this board in the sidebar.' : '.';
  const n = ids.length;
  const cols = n <= 1 ? 1 : n <= 4 ? 2 : 3;

  // detach hidden panes (drop their WebGL context)
  for (const [id, t] of terms) {
    if (!all.includes(id) && t.pane.parentNode) { t.pane.remove(); dropWebgl(t); }
  }
  // One .grid-col per column, each with its own pane heights, so resizing in one column leaves the
  // others alone. Which pane sits in which column is remembered, so removing one doesn't shuffle the rest.
  // (single view shows one pane: don't let it overwrite the grid's remembered arrangement)
  const layout = settings.layout === 'grid' ? arrange(ids, cols) : ids.length ? [ids] : [];
  const boxes = [...main.querySelectorAll(':scope > .grid-col')];
  while (boxes.length < layout.length) { const c = el('div', 'grid-col'); main.appendChild(c); boxes.push(c); }
  while (boxes.length > layout.length) boxes.pop().remove();
  const show = (id, box) => {
    const s = sessions.find((x) => x.id === id);
    const t = getTerm(s);
    if (!t.pane.parentNode) t.behind = true; // it missed what was printed meanwhile
    if (box !== t.pane.parentNode || box.classList.contains('grid-col')) box.appendChild(t.pane); // appending in order also keeps each column in order
    if (!t.opened) { t.term.open(t.box); t.opened = true; }
    if (onMap(id)) dropWebgl(t); // it rounds letters to whole pixels, so they wouldn't fill the card
    else if (!t.webgl) addWebgl(t);
    updatePane(s);
  };
  layout.forEach((col, c) => col.forEach((id) => show(id, boxes[c])));
  for (const id of all) if (onMap(id)) show(id, mapLive.get(id));
  applyGridSizes(layout.map((col) => col.length));
  requestAnimationFrame(() => { for (const id of all) fitTerm(id); placeGutters(); });

  // What a terminal missed was laid out for the size it had then: draw that first, and only then fit it to its new place.
  const offsets = Object.fromEntries(all.map((id) => [id, terms.get(id).offset]));
  const catchup = await api.session.visible(all, offsets);
  for (const [id, c] of Object.entries(catchup)) {
    const t = terms.get(id);
    if (!t) continue;
    if (t.behind && c.cols && (t.term.cols !== c.cols || t.term.rows !== c.rows)) t.term.resize(c.cols, c.rows);
    if (c.cols) t.sized = true;
    if (c.reset) { t.term.reset(); t.offset = c.from; }
    writeData(id, c.data, c.from + c.data.length, true);
    if (t.behind) t.term.write('', () => { t.behind = false; fitTerm(id); });
  }
  if (!listBusy && activeId && terms.get(activeId)?.opened && (!onMap(activeId) || mapTyping === activeId)) terms.get(activeId).term.focus();
}

function fitTerm(id) {
  const t = terms.get(id);
  if (!t?.pane.parentNode || t.behind) return;
  if (onMap(id)) return fitLive(id);
  offMap(t);
  if (t.term.options.fontSize !== (settings.fontSize || 14)) t.term.options.fontSize = settings.fontSize || 14; // it was on the map
  try { t.fit.fit(); t.sized = true; api.session.resize(id, t.term.cols, t.term.rows); } catch {}
}
new ResizeObserver(() => { for (const id of visibleIds()) fitTerm(id); placeGutters(); }).observe($('#main'));

// ---------- resizable grid ----------
// #main lays out .grid-col elements (column widths); each column stacks its own panes (pane heights).
// Drag a gap to resize; double-click it to make that set equal again. A horizontal gap only resizes
// panes in its own column. Dragging past a neighbour's minimum keeps squeezing the panes beyond it.
// Saved per board and grid shape: board.paneSizes["2-2"] = { cols: [fr...], rows: [[fr...] per column] }.
const MIN_PANE = 120;
// Which pane goes in which column (board.paneLayout: [[id...] per column]). Panes that stay keep
// their column, new ones join the shortest column, and an emptied column takes a pane from the
// longest one. A different column count (1 / 2 / 3, by pane count) starts over in reading order.
// Once the user has stacked panes by hand (board.paneCustom), their columns are kept instead: emptied
// ones go away, and new panes get their own column while there are fewer than usual for the pane count.
function arrange(ids, cols) {
  if (!ids.length) return [];
  const fresh = () => Array.from({ length: Math.min(cols, ids.length) }, (_, c) => ids.filter((_, i) => i % cols === c));
  let layout = board().paneLayout;
  if (board().paneCustom && Array.isArray(layout)) {
    layout = layout.map((col) => col.filter((id) => ids.includes(id))).filter((col) => col.length);
    for (const id of ids) {
      if (layout.some((col) => col.includes(id))) continue;
      if (layout.length < cols) layout.push([id]); else layout.reduce((a, b) => (b.length < a.length ? b : a)).push(id);
    }
  } else if (!Array.isArray(layout) || layout.length !== Math.min(cols, ids.length)) layout = fresh();
  else {
    layout = layout.map((col) => col.filter((id) => ids.includes(id)));
    for (const id of ids) if (!layout.some((col) => col.includes(id))) layout.reduce((a, b) => (b.length < a.length ? b : a)).push(id);
    for (;;) {
      const empty = layout.find((col) => !col.length);
      const long = layout.reduce((a, b) => (b.length > a.length ? b : a));
      if (!empty || long.length < 2) break;
      empty.push(long.pop());
    }
  }
  if (JSON.stringify(layout) !== JSON.stringify(board().paneLayout)) saveArrangement({ paneLayout: layout });
  return layout;
}

// Sizes are saved per arrangement shape: how many panes each column holds ("2-1" = 2 left, 1 right),
// so a shape never gets sizes meant for another. A shape with nothing saved starts from the sizes on
// screen where they still fit (a column whose pane count didn't change keeps its heights).
let gridShape = { key: '', counts: [] };
let shownSizes = { cols: null, rows: [] }; // fractions currently applied
function applyGridSizes(counts) {
  gridShape = { key: counts.join('-'), counts };
  const saved = (board()?.paneSizes || {})[gridShape.key];
  const ok = (arr, n) => Array.isArray(arr) && arr.length === n && arr.every((x) => typeof x === 'number');
  const pick = (a, b, n) => (ok(a, n) ? a : ok(b, n) ? b : Array(n).fill(1));
  const cols = pick(saved?.cols, shownSizes.cols, counts.length);
  const rows = counts.map((n, i) => pick(saved?.rows?.[i], shownSizes.rows[i], n));
  shownSizes = { cols, rows };
  const fr = (arr) => arr.map((f) => `${f}fr`).join(' ');
  const main = $('#main');
  main.style.gridTemplateRows = '1fr';
  main.style.gridTemplateColumns = fr(cols);
  colEls().forEach((c, i) => { c.style.gridTemplateRows = fr(rows[i]); });
}
// Layout menu: every pane on this board back to equal sizes, for all shapes.
function resetPaneSizes() {
  saveArrangement({ paneSizes: {} });
  shownSizes = { cols: null, rows: [] };
  applyGridSizes(gridShape.counts);
  requestAnimationFrame(() => { placeGutters(); for (const id of visibleIds()) fitTerm(id); });
}
const colEls = () => [...$('#main').querySelectorAll(':scope > .grid-col')];
const panesIn = (c) => [...c.children].filter((x) => x.classList.contains('pane'));
// Current sizes in px: column widths, or the pane heights of one column.
const sizesOf = (axis, c) => (axis === 'col' ? colEls().map((e) => e.offsetWidth) : panesIn(colEls()[c]).map((e) => e.offsetHeight));
const gapOf = (e, axis) => parseFloat(getComputedStyle(e)[axis === 'row' ? 'rowGap' : 'columnGap']) || 0;
function placeGutters() {
  const main = $('#main');
  main.querySelectorAll('.gutter').forEach((g) => g.remove());
  if (settings.layout !== 'grid') return;
  const cols = colEls();
  cols.forEach((col, c) => {
    if (c < cols.length - 1) addGutter(main, 'col', c, col.offsetLeft + col.offsetWidth + gapOf(main, 'col') / 2);
    panesIn(col).slice(0, -1).forEach((p, i) => addGutter(col, 'row', i, p.offsetTop + p.offsetHeight + gapOf(col, 'row') / 2, c));
  });
}
function addGutter(parent, axis, i, pos, c) {
  const g = el('div', `gutter ${axis}`);
  g.style[axis === 'col' ? 'left' : 'top'] = `${pos}px`;
  g.title = 'Drag to resize · double-click to make equal';
  g.addEventListener('mousedown', (e) => startGutterDrag(e, axis, i, c));
  g.addEventListener('dblclick', () => saveGridSizes(axis, c, null));
  parent.appendChild(g);
}
// Move the boundary after track i by d px. The tracks on the shrinking side give up space nearest
// first, each down to MIN_PANE, so a drag can squeeze past its neighbour into panes further away.
function shifted(px, i, d) {
  const out = px.slice();
  const room = (from, to, step) => { let s = 0; for (let k = from; k !== to; k += step) s += Math.max(0, out[k] - MIN_PANE); return s; };
  if (d > 0) d = Math.min(d, room(i + 1, out.length, 1)); else d = -Math.min(-d, room(i, -1, -1));
  let left = Math.abs(d);
  if (d > 0) { out[i] += d; for (let k = i + 1; k < out.length && left > 0; k++) { const take = Math.min(left, Math.max(0, out[k] - MIN_PANE)); out[k] -= take; left -= take; } }
  else if (d < 0) { out[i + 1] -= d; for (let k = i; k >= 0 && left > 0; k--) { const take = Math.min(left, Math.max(0, out[k] - MIN_PANE)); out[k] -= take; left -= take; } }
  return out;
}
function startGutterDrag(e, axis, i, c) {
  e.preventDefault();
  const main = $('#main');
  const target = axis === 'col' ? main : colEls()[c];
  const prop = axis === 'col' ? 'gridTemplateColumns' : 'gridTemplateRows';
  const px = sizesOf(axis, c);
  const start = axis === 'col' ? e.clientX : e.clientY;
  main.classList.add('resizing', `resizing-${axis}`);
  let raf = 0;
  const move = (ev) => {
    const next = shifted(px, i, (axis === 'col' ? ev.clientX : ev.clientY) - start);
    target.style[prop] = next.map((v) => `${v}fr`).join(' ');
    if (!raf) raf = requestAnimationFrame(() => { raf = 0; placeGutters(); for (const id of visibleIds()) fitTerm(id); });
  };
  const up = () => {
    window.removeEventListener('mousemove', move);
    window.removeEventListener('mouseup', up);
    main.classList.remove('resizing', `resizing-${axis}`);
    saveGridSizes(axis, c, sizesOf(axis, c));
  };
  window.addEventListener('mousemove', move);
  window.addEventListener('mouseup', up);
}
// px: sizes to keep (stored as fractions), or null to make them equal. c: the column, for pane heights.
function saveGridSizes(axis, c, px) {
  const n = axis === 'col' ? gridShape.counts.length : gridShape.counts[c];
  const sum = px ? px.reduce((a, b) => a + b, 0) : 0;
  const fr = px && sum ? px.map((v) => +(v / sum * px.length).toFixed(4)) : Array(n).fill(1);
  // Save everything on screen for this shape (including sizes carried over from the previous shape).
  const cur = { cols: shownSizes.cols, rows: shownSizes.rows.slice() };
  if (axis === 'col') cur.cols = fr; else cur.rows[c] = fr;
  saveArrangement({ paneSizes: { ...(board().paneSizes || {}), [gridShape.key]: cur } });
  applyGridSizes(gridShape.counts);
  requestAnimationFrame(() => { placeGutters(); for (const id of visibleIds()) fitTerm(id); });
}

// Green border: the agent finished and you haven't been in its terminal since. Clicking or focusing the
// terminal, or typing in it, clears it. No border if you were already in that terminal when it finished.
const finished = new Set();
function noteFinished(before, now) {
  const was = new Map(before.map((s) => [s.id, s.status]));
  for (const s of now) {
    if (s.status !== 'done') finished.delete(s.id);
    else if (was.has(s.id) && was.get(s.id) !== 'done' && !(document.hasFocus() && terms.get(s.id)?.pane.contains(document.activeElement))) finished.add(s.id);
  }
  for (const id of finished) if (!now.some((s) => s.id === id)) finished.delete(id);
}
function clearFinished(id) {
  if (!finished.delete(id)) return;
  terms.get(id)?.pane.classList.remove('finished');
  if (boards.length > 1) renderList(); // the board's count
}
// Coming back to the window refocuses whatever had focus before; that alone shouldn't clear the border.
let focusAtBlur = null;
let keepBorder = null; // session focused by switching boards: that alone doesn't clear it either
window.addEventListener('blur', () => { focusAtBlur = document.activeElement; });

function updatePane(s) {
  const t = terms.get(s.id);
  if (!t) return;
  t.pane.className = `pane s-${s.status}${s.id === activeId ? ' focused' : ''}${s.unread ? ' unread' : ''}${finished.has(s.id) ? ' finished' : ''}`;
  const where = `${s.host === 'vps' ? `${vpsName(s)} · ` : ''}${s.repoName || folderName(s.cwd)}${s.branch ? ' ⎇ ' + s.branch : ''}`;
  t.title.textContent = `${s.name} · ${where} · ${s.status}${s.detail ? ' · ' + s.detail : ''}`;
  t.title.title = `${placeName(s)}: ${s.cwd}`;
  // Only rebuild the overlay when its content would change; rebuilding on every update
  // (e.g. on mousedown) destroyed the buttons mid-click so they never fired.
  const want = !s.running && ['stopped', 'error', 'exited'].includes(s.status) ? `${s.status}|${!!s.resumable}` : '';
  if (t.overlayKey === want) return;
  t.overlayKey = want;
  t.overlayAt = Date.now();
  t.pane.querySelector('.overlay')?.remove();
  if (want) {
    const ov = el('div', 'overlay');
    ov.addEventListener('mousedown', (e) => e.stopPropagation());
    if (s.status === 'error' && s.detail) ov.append(el('span', 'error', s.detail));
    if (s.resumable) ov.append(btn('Resume conversation', () => startSession(s.id, true)));
    ov.append(btn('Start fresh', () => startSession(s.id, false)), btn('Remove (Ctrl+C)', () => removeSession(s)));
    t.pane.appendChild(ov);
  }
}

function startSession(id, resume) {
  const t = terms.get(id);
  api.session.start(id, t?.term.cols, t?.term.rows, resume);
}

// ---------- sidebar ----------
function btn(label, fn, title) { const b = el('button', '', label); if (title) b.title = title; b.onclick = (e) => { e.stopPropagation(); fn(); }; return b; }

function folderName(p) { return String(p || '').split(/[\\/]/).filter(Boolean).pop() || p || '?'; }

// Counts on a board that's hidden or collapsed: needs you, finished; else how many are working.
function boardBadges(b) {
  const list = boardSessions(b), out = [];
  const add = (cls, n, title) => { if (n) { const e = el('span', `badge ${cls}`, String(n)); e.title = title; out.push(e); } };
  const needs = list.filter((s) => s.status === 'needs').length, done = list.filter((s) => finished.has(s.id)).length;
  add('needs', needs, `${needs} waiting for you`);
  add('finished', done, `${done} finished`);
  const busy = list.filter((s) => s.status === 'working').length;
  if (!out.length) add('working', busy, `${busy} working`);
  return out;
}
function boardHead(b) {
  const head = el('div', 'board-head');
  const caret = el('span', 'caret', b.collapsed ? '▸' : '▾');
  caret.title = b.collapsed ? 'Expand' : 'Collapse';
  caret.onclick = (e) => { e.stopPropagation(); toggleCollapsed(b); };
  head.append(caret, el('span', 'bname', b.name));
  if (b.id !== boardId || b.collapsed) head.append(...boardBadges(b));
  if (typeof todoBadge === 'function') head.append(...todoBadge(b)); // todos.js loads after this file
  const acts = el('span', 'acts');
  acts.append(btn('✎', () => renameBoard(b), 'Rename board'), btn('✕', () => deleteBoard(b), 'Delete board (its terminals move to the next board)'));
  head.append(el('span', 'count', String(b.ids.length)), acts);
  head.title = b.id === boardId ? `${b.name} (on screen)` : `Switch to ${b.name}`;
  head.onclick = () => switchBoard(b.id);
  head.oncontextmenu = (e) => { e.preventDefault(); boardMenu(b, e.clientX, e.clientY); };
  return head;
}
function toggleCollapsed(b) { b.collapsed = !b.collapsed; saveBoards(); renderList(); }

function renderList() {
  if (!listBusy) drawList();
  for (const f of afterRender) { try { f(); } catch (e) { console.error(e); } }
}
function drawList() {
  const list = $('#list');
  const scroll = list.scrollTop;
  list.textContent = '';
  const solo = boards.length < 2; // one board: just the sessions, no header
  for (const b of boards) {
    const box = el('div', `board${solo ? ' solo' : ''}${b.id === boardId ? ' active' : ''}`);
    box.dataset.board = b.id;
    if (!solo) { const head = boardHead(b); box.append(head); makeBoardDroppable(box, head, b); }
    if (solo || !b.collapsed) {
      drawItems(box, boardSessions(b));
      if (!solo && !b.ids.length) box.append(el('div', 'board-empty', 'Empty: drag a terminal here'));
    }
    list.append(box);
  }
  list.scrollTop = scroll;
}
// The profile an agent on this PC runs with. The default one is called "default" until it's given a name in Profiles.
function profileChip(s) {
  if (s.host === 'vps' || !['claude', 'codex'].includes(s.agent)) return [];
  const p = profiles.find((x) => (s.profileDir ? x.dir === s.profileDir : x.isDefault && x.agent === s.agent));
  if (!p) return [];
  const c = el('span', 'chip', p.name === `${p.agent} (default)` ? 'default' : p.name);
  c.style.background = p.color;
  c.title = `Profile: ${p.name}${p.account ? ` (${p.account})` : ''}`;
  return [c];
}
function drawItems(box, items) {
  for (const s of items) {
    const it = el('div', `item s-${s.status}${s.id === activeId ? ' active' : ''}${s.unread ? ' unread' : ''}`);
    const top = el('div', 'top');
    const name = el('span', 'name', s.name);
    it.title = `${placeName(s)}: ${s.cwd}`;
    const acts = el('span', 'acts');
    if (s.running && s.status === 'needs' && /^permission/.test(s.detail || '')) {
      // Quick answer without opening the session: Enter = highlighted option (normally "Yes"), Esc = decline.
      const quick = el('span', 'quick');
      quick.append(btn('✓', () => api.session.input(s.id, '\r'), 'Approve (sends Enter)'),
                   btn('✕', () => api.session.input(s.id, '\x1b'), 'Deny (sends Esc)'));
      top.append(el('span', 'dot'), name, quick, acts);
    }
    if (s.running) acts.append(btn('■', () => api.session.stop(s.id), 'Stop agent'));
    else acts.append(btn('▶', () => startSession(s.id, !!s.resumable), 'Resume / start'));
    acts.append(btn('✎', () => rename(s), 'Rename'), btn('✕', () => removeSession(s), 'Remove'));
    if (!top.childNodes.length) top.append(el('span', 'dot'), name, acts);
    const sub = el('div', 'sub');
    sub.append(...profileChip(s));
    if (s.host === 'vps') { const c = el('span', 'chip', vpsName(s)); c.style.background = '#c678dd'; sub.append(c); }
    if (s.agent === 'codex') { const c = el('span', 'chip', 'codex'); c.style.background = '#56b6c2'; sub.append(c); }
    if (['powershell', 'cmd', 'bash'].includes(s.agent)) { const c = el('span', 'chip', { cmd: 'cmd', powershell: 'PS', bash: 'bash' }[s.agent]); c.style.background = '#8b949e'; sub.append(c); }
    if (s.spawnedByName) { const c = el('span', 'chip', `↳ ${s.spawnedByName}`); c.style.background = '#8b949e'; c.title = `Started by "${s.spawnedByName}"`; sub.append(c); }
    if (s.conflicts?.length) {
      const c = el('span', 'chip', '⚠ shared files'); c.style.background = '#e3b341';
      c.title = `Edited the same files as: ${s.conflicts.join(', ')}`; sub.append(c);
    }
    const bits = [];
    // Which repo/folder this session works in, so sessions in different repos can't be confused.
    bits.push(`📁 ${s.repoName || folderName(s.cwd)}${s.branch ? ` ⎇ ${s.branch}${s.changes ? ` +${s.changes}` : ''}` : ''}`);
    bits.push(s.detail || s.status);
    sub.append(document.createTextNode(bits.join(' · ')));
    it.append(top, sub);
    it.onclick = () => select(s.id);
    it.oncontextmenu = (e) => { e.preventDefault(); sessionMenu(s, e.clientX, e.clientY); };
    it.dataset.id = s.id;
    makeListDraggable(it, s);
    box.appendChild(it);
    if (s.id === activeId && typeof filesPanel === 'function') box.appendChild(filesPanel(s)); // files.js loads after this file
  }
}

function select(id, rerender = true) {
  mapTerm = true;
  const b = boardOf(id);
  if (b && showBoard(b.id)) rerender = true;
  activeId = id;
  keepBorder = null;
  clearFinished(id);
  if (sessions.find((s) => s.id === id)?.host === 'vps') api.vps.poll({ id: sessions.find((s) => s.id === id).vpsId, maxAge: 15000 });
  renderList();
  if (rerender || settings.layout !== 'grid') render(); else for (const s of sessions) updatePane(s);
  terms.get(id)?.term.focus();
}

// Inline rename in the sidebar (Electron has no window.prompt). save(text) runs unless cancelled, or empty (without allowEmpty).
function editName(row, name, value, save, allowEmpty) {
  if (!row || !name) return;
  const release = holdList();
  const input = el('input');
  input.value = value;
  row.draggable = false; // let the mouse select text in the box instead of dragging the row
  name.replaceWith(input);
  input.focus(); input.select();
  input.onclick = (e) => e.stopPropagation();
  let over = false;
  const done = (ok, delay) => {
    if (over) return;
    over = true;
    const text = input.value.trim();
    if (ok && (text || allowEmpty) && text !== value) save(text);
    // After clicking elsewhere, redraw a moment later so that click still lands on its row.
    setTimeout(() => { release(); renderList(); }, delay);
  };
  input.onkeydown = (e) => { e.stopPropagation(); if (e.key === 'Enter') done(true, 0); if (e.key === 'Escape') done(false, 0); };
  input.onblur = () => done(true, 250);
}
function rename(s) {
  const b = boardOf(s.id);
  if (b?.collapsed && boards.length > 1) toggleCollapsed(b);
  const row = document.querySelector(`#list .item[data-id="${s.id}"]`);
  editName(row, row?.querySelector('.name'), s.name, (name) => { if (name) s.name = name; api.session.rename(s.id, name); }, true); // empty: named after its work again
}
function renameBoard(b) {
  const row = document.querySelector(`#list .board[data-board="${b.id}"] > .board-head`);
  editName(row, row?.querySelector('.bname'), b.name, (name) => { b.name = name; saveBoards(); });
}

// ---------- right-click menu on a board ----------
function boardMenu(b, x, y) {
  closeCtxMenu();
  const m = el('div', 'menu ctx-menu');
  const item = (label, fn, cls) => { const e = el('button', cls || '', label); e.onclick = (ev) => { ev.stopPropagation(); closeCtxMenu(); fn(); }; m.append(e); };
  m.append(el('div', 'menu-sec', b.name));
  if (b.id !== boardId) item('▦ Switch to this board', () => switchBoard(b.id));
  item('✎ Rename', () => renameBoard(b));
  item(b.collapsed ? '▾ Expand' : '▸ Collapse', () => toggleCollapsed(b));
  item('+ New board', () => addBoard());
  item('✕ Delete board', () => deleteBoard(b), 'danger');
  placeMenu(m, x, y);
}
function placeMenu(m, x, y) {
  document.body.append(m);
  // Keep it on screen.
  const r = m.getBoundingClientRect();
  m.style.left = `${Math.max(4, Math.min(x, innerWidth - r.width - 4))}px`;
  m.style.top = `${Math.max(4, Math.min(y, innerHeight - r.height - 4))}px`;
  ctxMenu = m;
}

// ---------- right-click menu on a sidebar session ----------
let ctxMenu = null;
function closeCtxMenu() { ctxMenu?.remove(); ctxMenu = null; }
function sessionMenu(s, x, y) {
  closeCtxMenu();
  const local = s.host === 'local';
  const isShell = ['powershell', 'cmd', 'bash'].includes(s.agent);
  const m = el('div', 'menu ctx-menu');
  const item = (label, fn, cls) => {
    const b = el('button', cls || '', label);
    b.onclick = async (e) => { e.stopPropagation(); closeCtxMenu(); try { await fn(); } catch (err) { alert(err.message || err); } };
    m.append(b);
  };
  const sep = () => m.append(el('hr'));
  m.append(el('div', 'menu-sec', `${placeName(s)} · ${folderName(s.cwd)}`));
  if (local) {
    item('📂 Open folder in File Explorer', async () => { const err = await api.open(s.cwd); if (err) alert(err); });
    item('⌨ Open in VS Code', async () => { const r = await api.openInCode(s.cwd); if (!r.ok) alert(r.error); });
    item('▸ New PowerShell here', () => newShell('powershell', s));
  } else {
    item('▸ New VPS shell here', () => newShell('vps', s));
  }
  item('⧉ Copy folder path', () => navigator.clipboard.writeText(s.cwd));
  if (s.branch) {
    item('⎇ Source control', () => { select(s.id); toggleGit(true); });
    item('🌐 Open repo on the web', async () => {
      const st = await api.git.status(s.id);
      const url = webUrl(st?.origin);
      if (!url) return alert(st?.origin ? `Can't make a web link from the remote:
${st.origin}` : 'This repo has no remote (origin).');
      const r = await api.openExternal(url); if (!r.ok) alert(r.error);
    });
  }
  sep();
  if (s.running) item('■ Stop', () => api.session.stop(s.id));
  else item(isShell ? '▶ Start' : s.resumable ? '▶ Resume' : '▶ Start', () => startSession(s.id, !!s.resumable));
  item('✎ Rename', () => rename(s));
  item('🗺 Manager and group', () => openPlace(s));
  if (settings.layout === 'map') item('🔍 Zoom to its terminal', () => zoomToCard(s.id));
  if (!isShell && settings.autoName !== false) { // off: it keeps this name until you change it
    item(`${s.autoNamed ? '☑' : '☐'} Name automatically`, () => api.session.autoName(s.id, !s.autoNamed));
    m.lastChild.title = s.autoNamed ? 'Its name follows what it is working on. Click to keep the name it has now.' : 'Its name stays as it is. Click to have it follow what the session is working on.';
  }
  item('✕ Remove', () => removeSession(s), 'danger');
  sep();
  m.append(el('div', 'menu-sec', 'Move to board'));
  for (const b of boards) if (!b.ids.includes(s.id)) item(`▦ ${b.name}`, () => moveToBoard(s.id, b.id));
  item('+ New board', () => addBoard({ sid: s.id, show: false }));
  placeMenu(m, x, y);
}
// ---------- right-click menu on a link in a terminal ----------
function linkMenu(url, x, y) {
  textMenu(url, [
    ['⧉ Copy link', () => navigator.clipboard.writeText(url).catch((err) => alert(err.message || err))],
    ['🌐 Open in browser', () => openLink(url)],
  ], x, y);
}
function textMenu(title, items, x, y) {
  closeCtxMenu();
  const m = el('div', 'menu ctx-menu');
  const head = el('div', 'menu-sec', title);
  head.title = title;
  head.style.textTransform = 'none';
  m.append(head);
  for (const [label, fn] of items) {
    const b = el('button', '', label);
    b.onclick = (e) => { e.stopPropagation(); closeCtxMenu(); fn(); };
    m.append(b);
  }
  document.body.append(m);
  const r = m.getBoundingClientRect();
  m.style.left = `${Math.max(4, Math.min(x, innerWidth - r.width - 4))}px`;
  m.style.top = `${Math.max(4, Math.min(y, innerHeight - r.height - 4))}px`;
  ctxMenu = m;
}
// git@github.com:user/repo.git or https://...repo.git -> https://github.com/user/repo
function webUrl(origin) {
  if (!origin || /^[a-z]:[\\/]/i.test(origin)) return null; // a local path remote has no web page
  let u = origin.trim().replace(/\.git$/, '');
  const scp = u.match(/^(?:[\w.-]+@)?([\w.-]+):(?!\/\/)(.+)$/);
  if (scp) return `https://${scp[1]}/${scp[2]}`;
  u = u.replace(/^ssh:\/\/(?:[\w.-]+@)?([\w.-]+)(?::\d+)?\//, 'https://$1/').replace(/^git:\/\//, 'https://').replace(/^(https?:\/\/)[^@/]+@/, '$1');
  return /^https?:\/\//.test(u) ? u : null;
}
document.addEventListener('mousedown', (e) => { if (ctxMenu && !ctxMenu.contains(e.target)) closeCtxMenu(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeCtxMenu(); });
window.addEventListener('blur', closeCtxMenu);
window.addEventListener('resize', closeCtxMenu);
$('#list').addEventListener('scroll', closeCtxMenu);

async function removeSession(s) {
  const wt = s.host === 'local' && /[\\/](\.claude[\\/]worktrees|\.worktrees)[\\/]/.test(s.cwd || '');
  if (settings.confirmClose && !confirm(`Remove "${s.name}"? This stops the agent.${wt ? '\nIts git worktree will be removed too (only if it has no uncommitted changes).' : ''}`)) return;
  const r = await api.session.remove(s.id, wt);
  terms.get(s.id)?.term.dispose(); terms.get(s.id)?.pane.remove(); terms.delete(s.id);
  if (activeId === s.id) activeId = board().ids.find((id) => id !== s.id) || null;
  if (r.error) alert(`"${s.name}" was removed.\n${r.error}`);
}

api.onSessions((list) => {
  if (!boards.length) return; // still starting: app:init brings the list
  noteFinished(sessions, list);
  const known = new Set(sessions.map((s) => s.id));
  syncBoards(list);
  sessions = inBoardOrder(list);
  // Nothing selected, or the selected one was removed (an unknown id is a new session about to arrive).
  if (!activeId || (known.has(activeId) && !list.some((s) => s.id === activeId))) activeId = boardPick(board());
  renderList();
  if (list.some((s) => !known.has(s.id)) || list.length !== known.size) render();
  else for (const s of list) updatePane(s);
});
api.onFocusSession((id) => select(id));
// The user's servers: [{ id, name, state, error }], the default first.
let vpsStates = [];
const VPS_STATE = { ok: 'up', unknown: 'checking…', checking: 'checking…' };
function showVps(list) {
  vpsStates = list;
  const p = $('#vps-pill'), up = list.filter((v) => v.state === 'ok').length, down = list.filter((v) => v.state === 'down');
  p.textContent = `VPS: ${!list.length ? 'off' : list.length === 1 ? VPS_STATE[list[0].state] || list[0].state : `${up}/${list.length} up`}`;
  p.className = down.length ? 'bad' : list.length && up === list.length ? 'ok' : '';
  const lines = list.length > 1 ? list.map((v) => `${v.name}: ${VPS_STATE[v.state] || v.state}${v.error ? ` (${v.error})` : ''}`)
    : down.map((v) => `Can't reach the VPS${v.error ? `: ${v.error}` : ''}`);
  p.title = [...(list.length ? lines : ['No VPS set up (Settings)']), ...(list.length && !down.length ? ['Checked every minute'] : []), 'Click for performance'].join('\n');
  document.dispatchEvent(new Event('vpsstate')); // Settings shows it too, while it's open
}
api.onVpsState(showVps);
const vpsHosts = () => [...settings.vpsList].sort((a, b) => (a.kind === 'windows') - (b.kind === 'windows')); // Linux first: the first one is the default
const linuxHosts = () => vpsHosts().filter((c) => c.kind !== 'windows');
const vpsCfg = (id) => vpsHosts().find((c) => c.id === id) || vpsHosts()[0];
// What to call a session's server: "VPS" while there's only one.
const vpsName = (s) => (settings.vpsList.length > 1 && settings.vpsList.find((c) => c.id === s.vpsId)?.name) || 'VPS';
const placeName = (s) => (s.host === 'vps' ? vpsName(s) : 'This PC');
const placeKey = (s) => (s.host === 'vps' ? s.vpsId : 'local'); // one per machine (settings.recentDirs has these keys)

// ---------- new session ----------
// host: 'local' or 'vps'. For VPS the folder defaults to <vps projects dir>/<name of the current local folder>.
async function openNew(host = 'local') {
  const f = $('#form-new');
  fillServers();
  profiles = await api.profiles.list();
  setShellMode(false);
  fillProfiles();
  $('#new-error').textContent = '';
  const localCwd = sessions.find((s) => s.id === activeId && s.host === 'local')?.cwd || '';
  f.host.value = host;
  cwdTouched = false;
  recentFilter = ''; recentIdx = -1;
  await f.host.onchange();
  if (host === 'vps') {
    // Copy source: the selected local session's repo, else the most recently active local agent's.
    f.offloadFrom.value = localCwd || defaultLocalRepo();
    f.offload.checked = !!f.offloadFrom.value;
    await inspectOffload();
  } else f.cwd.value = localCwd;
  drawRecentDirs();
  $('#dlg-new').showModal();
  if (host === 'local') pruneRecentDirs();
  f.cwd.focus(); f.cwd.select(); // typing replaces the folder and filters the list
}

// Same dialog for a plain terminal: just the kind and the folder. Enter opens it in the suggested folder.
// kind: 'powershell', 'cmd' or 'vps'.
const isShellForm = () => $('#form-new').classList.contains('shell');
function setShellMode(on) {
  const f = $('#form-new');
  f.classList.toggle('shell', on);
  $('#new-title').textContent = on ? 'New terminal' : 'New session';
  f.elements['name'].placeholder = on ? 'optional' : 'defaults to folder name';
}
function openNewShell(kind) {
  const f = $('#form-new');
  setShellMode(true);
  fillServers();
  $('#new-error').textContent = '';
  f.shell.value = kind;
  setShellHost();
  $('#dlg-new').showModal();
  if (kind !== 'vps') pruneRecentDirs();
  f.cwd.focus(); f.cwd.select();
}
function setShellHost() {
  const f = $('#form-new');
  f.host.value = f.shell.value === 'vps' ? 'vps' : 'local';
  f.cwd.value = shellDir(f.shell.value, null, f.vpsId.value);
  $('#new-error').textContent = '';
  recentFilter = ''; recentIdx = -1; cwdTouched = true;
  inspectSeq++; offloadInfo = null; // drop a repo check still running from the agent form
  f.host.onchange(); // not awaited: the VPS folder list fills in when it arrives
}
$('#form-new').shell.onchange = () => {
  const f = $('#form-new');
  if ((f.shell.value === 'vps') !== (f.host.value === 'vps')) setShellHost(); // PowerShell <-> cmd keeps the folder
};
// Which server, when there are several. Starts at the selected session's, else the default one.
function fillServers() {
  const f = $('#form-new'), cur = sessions.find((s) => s.id === activeId && s.host === 'vps')?.vpsId;
  f.vpsId.replaceChildren(...vpsHosts().map((c) => Object.assign(el('option', '', `${c.name} (${c.host})`), { value: c.id })));
  if (vpsHosts().length) f.vpsId.value = vpsCfg(cur).id;
  $('#vps-which').hidden = vpsHosts().length < 2;
}
$('#form-new').vpsId.onchange = () => {
  const f = $('#form-new');
  if (isShellForm()) return setShellHost();
  f.cwd.value = ''; cwdTouched = false; recentFilter = ''; recentIdx = -1; // a folder on the other server
  f.host.onchange();
};
$('#btn-cancel-new').onclick = () => $('#dlg-new').close();

// ----- VPS offload: which local repo gets copied, shown before anything happens -----
let cwdTouched = false;   // the user typed a VPS folder: stop deriving it from the repo name
let offloadInfo = null;   // result of api.git.inspect for the chosen local folder
const vpsBase = (id = $('#form-new').vpsId.value) => (vpsStates.find((v) => v.id === vpsCfg(id)?.id)?.base || vpsCfg(id)?.baseDir || '/root/projects').replace(/(.)\/$/, '$1');
function localAgents() {
  return sessions.filter((s) => s.host === 'local' && !['powershell', 'cmd', 'bash'].includes(s.agent))
    .sort((a, b) => (b.lastActivity || 0) - (a.lastActivity || 0));
}
function defaultLocalRepo() { return localAgents().find((s) => s.branch)?.cwd || ''; }
function fillLocalRepos() {
  const dl = $('#local-repos');
  dl.textContent = '';
  const seen = new Set();
  for (const s of localAgents()) {
    if (!s.branch || seen.has(s.cwd)) continue;
    seen.add(s.cwd);
    const o = el('option'); o.value = s.cwd; o.label = `${s.repoName || folderName(s.cwd)} (session ${s.name})`; dl.appendChild(o);
  }
}
let inspectSeq = 0;
async function inspectOffload() {
  const f = $('#form-new');
  const box = $('#offload-info');
  const on = f.host.value === 'vps' && f.offload.checked;
  f.offloadFrom.disabled = $('#btn-browse2').disabled = !on;
  if (!on) {
    offloadInfo = null;
    box.className = ''; box.textContent = 'Nothing is copied: the agent starts in the VPS folder below as it is.';
    return;
  }
  const dir = f.offloadFrom.value.trim();
  const seq = ++inspectSeq;
  box.className = ''; box.textContent = dir ? 'Checking…' : 'Pick the local repo to copy.';
  if (!dir) { offloadInfo = null; return; }
  const r = await api.git.inspect(dir).catch((e) => ({ ok: false, error: String(e) }));
  if (seq !== inspectSeq) return;
  offloadInfo = r;
  if (!r.ok) { box.className = 'error'; box.textContent = `${dir}\n${r.error}`; return; }
  if (!cwdTouched) f.cwd.value = `${vpsBase()}/${r.name}`;
  if (!r.origin) { box.className = 'error'; box.textContent = `${r.root}\nThis repo has no "origin" remote, so it can't be cloned on the VPS. Add one (e.g. a GitHub repo) first.`; return; }
  const lines = [`Copies ${r.name} (branch ${r.branch}) → VPS ${f.cwd.value.trim()}`,
    `Pushes ${r.branch} to ${r.origin.replace(/^https?:\/\/|\.git$/g, '')}, then clones it there (or pulls, if that folder already has it).`];
  if (r.dirty) lines.push(`⚠ ${r.dirty} uncommitted change(s) stay on this PC: only committed work is copied.`);
  box.className = r.dirty ? 'warn' : '';
  box.textContent = lines.join('\n');
}
{
  const f = $('#form-new');
  f.offload.onchange = inspectOffload;
  let t = null;
  f.offloadFrom.oninput = () => { clearTimeout(t); t = setTimeout(inspectOffload, 350); };
  f.cwd.oninput = () => { cwdTouched = true; if (f.host.value === 'vps' && offloadInfo?.ok) inspectOffload(); };
}
function fillProfiles() {
  const f = $('#form-new');
  f.profileDir.textContent = '';
  for (const p of profiles.filter((p) => p.agent === f.agent.value && !p.hidden)) {
    const o = el('option', '', `${p.name}${p.account ? ' — ' + p.account : ''}`);
    o.value = p.dir;
    if (settings.defaultProfile ? p.dir === settings.defaultProfile : p.isDefault) o.selected = true;
    f.profileDir.appendChild(o);
  }
}
$('#form-new').agent.onchange = fillProfiles;
$('#form-new').host.onchange = async () => {
  const f = $('#form-new');
  const vps = f.host.value === 'vps';
  document.querySelectorAll('.local-only').forEach((e) => (e.style.display = vps ? 'none' : ''));
  document.querySelectorAll('.vps-only').forEach((e) => (e.style.display = vps ? '' : 'none'));
  $('#cwd-label').textContent = vps ? 'Folder on the VPS' : 'Folder';
  $('#btn-browse').style.display = vps ? 'none' : '';
  drawRecentDirs();
  if (vps) {
    fillLocalRepos();
    if (!isShellForm() && !f.offloadFrom.value) { f.offloadFrom.value = defaultLocalRepo(); f.offload.checked = !!f.offloadFrom.value; }
    if (!f.cwd.value.startsWith('/')) { f.cwd.value = ''; cwdTouched = false; } // a PC path means nothing on the VPS
    if (!isShellForm()) inspectOffload();
    f.cwd.setAttribute('list', 'vps-dirs');
    f.cwd.placeholder = vpsBase() + '/<name>';
    const id = f.vpsId.value;
    vpsDirs = [];
    drawRecentDirs();
    const dirs = await api.vps.projects(id).catch(() => []);
    if (f.vpsId.value !== id) return; // another server was picked meanwhile
    vpsDirs = dirs;
    drawRecentDirs();
    $('#vps-dirs').textContent = '';
    for (const d of dirs) { const o = el('option'); o.value = d; $('#vps-dirs').appendChild(o); }
  } else {
    f.cwd.removeAttribute('list'); f.cwd.placeholder = '';
    if (f.cwd.value.startsWith('/')) { f.cwd.value = sessions.find((s) => s.id === activeId && s.host === 'local')?.cwd || ''; cwdTouched = false; }
  }
};
$('#btn-browse2').onclick = async () => { const d = await api.pickFolder($('#form-new').offloadFrom.value || undefined); if (d) { $('#form-new').offloadFrom.value = d; inspectOffload(); } };
// Folders to pick from (per host), under the Folder field: recent ones, then those of open sessions,
// then the VPS projects. Type to filter (Enter takes the first match), ↑/↓ to step through it, click to
// pick, right-click to remove a recent one. Recent local folders that no longer exist drop out.
const recentShown = () => (isShellForm() ? 8 : 5); // the terminal form is short, so there's room for more
let vpsDirs = [];        // project folders on the chosen VPS, once loaded
const formPlace = () => placeKey({ host: $('#form-new').host.value, vpsId: $('#form-new').vpsId.value });
const sameDir = (host, a, b) => (host === 'local' ? a.toLowerCase() === b.toLowerCase() : a === b);
let recentFilter = '';   // what the user typed in the Folder field ('' = show the newest)
let recentIdx = -1;      // row picked with the arrow keys
function recentList() {
  const host = formPlace();
  const all = [];
  for (const d of [...(settings.recentDirs?.[host] || []), ...sessions.filter((s) => placeKey(s) === host).map((s) => s.cwd), ...(host === 'local' ? [] : vpsDirs)]) {
    if (d && !all.some((x) => sameDir(host, x, d))) all.push(d);
  }
  const q = recentFilter.trim().toLowerCase();
  return q ? all.filter((d) => d.toLowerCase().includes(q)) : all;
}
function shortPath(d) {
  const home = init0.home || '';
  const parent = d.replace(/[\\/][^\\/]+[\\/]?$/, '');
  return home && parent.toLowerCase().startsWith(home.toLowerCase()) ? '~' + parent.slice(home.length) : parent;
}
function drawRecentDirs() {
  const f = $('#form-new'), box = $('#recent-dirs'), host = formPlace();
  box.replaceChildren();
  const list = recentList(), shown = list.slice(0, recentShown());
  if (!shown.length) return;
  const cur = f.cwd.value.trim().toLowerCase();
  for (const [i, d] of shown.entries()) {
    const row = el('button', 'recent-row'); row.type = 'button'; row.title = d;
    if (d.toLowerCase() === cur || i === recentIdx) row.classList.add('on');
    row.append(el('span', 'rn', folderName(d)), el('span', 'rp', shortPath(d)));
    row.onclick = () => pickRecent(d);
    row.oncontextmenu = (e) => { e.preventDefault(); recentMenu(host, d, e.clientX, e.clientY); };
    box.append(row);
  }
  const more = list.length - shown.length;
  if (more > 0) box.append(el('div', 'recent-more', `${more} more · type in the Folder box to filter`));
}
function pickRecent(d) {
  const f = $('#form-new');
  f.cwd.value = d; cwdTouched = true; recentFilter = ''; recentIdx = -1;
  if (f.host.value === 'vps' && offloadInfo?.ok) inspectOffload();
  drawRecentDirs();
}
function recentMenu(host, d, x, y) {
  closeCtxMenu();
  const m = el('div', 'menu ctx-menu');
  m.append(el('div', 'menu-sec', d));
  const item = (label, fn, cls) => { const b = el('button', cls || '', label); b.onclick = async (e) => { e.stopPropagation(); closeCtxMenu(); await fn(); }; m.append(b); };
  item('⧉ Copy path', () => navigator.clipboard.writeText(d));
  if (host === 'local') item('📂 Open in File Explorer', async () => { const err = await api.open(d); if (err) alert(err); });
  if (settings.recentDirs?.[host]?.includes(d)) item('Remove from recent', async () => { await saveRecentDirs(host, (settings.recentDirs?.[host] || []).filter((p) => p !== d)); drawRecentDirs(); }, 'danger');
  $('#dlg-new').append(m); // a modal dialog sits above the page, so the menu has to live inside it
  const r = m.getBoundingClientRect();
  m.style.left = `${Math.max(4, Math.min(x, innerWidth - r.width - 4))}px`;
  m.style.top = `${Math.max(4, Math.min(y, innerHeight - r.height - 4))}px`;
  ctxMenu = m;
}
// Forget local folders that were deleted or moved.
async function pruneRecentDirs() {
  const all = settings.recentDirs?.local || [];
  if (!all.length) return;
  const ok = await api.existingDirs(all).catch(() => all);
  if (ok.length !== all.length) { await saveRecentDirs('local', ok); drawRecentDirs(); }
}
{
  const f = $('#form-new');
  f.cwd.addEventListener('input', () => { recentFilter = f.cwd.value; recentIdx = -1; drawRecentDirs(); });
  f.cwd.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const n = Math.min(recentList().length, recentShown());
    if (!n) return;
    e.preventDefault();
    recentIdx = e.key === 'ArrowDown' ? (recentIdx + 1) % n : (recentIdx <= 0 ? n - 1 : recentIdx - 1);
    f.cwd.value = recentList()[recentIdx]; cwdTouched = true;
    if (f.host.value === 'vps' && offloadInfo?.ok) inspectOffload();
    drawRecentDirs();
  });
}
async function saveRecentDirs(host, list) {
  settings = await api.settings.update({ recentDirs: { ...(settings.recentDirs || {}), [host]: list.slice(0, 12) } });
}
function rememberDir(host, dir) {
  return saveRecentDirs(host, [dir, ...(settings.recentDirs?.[host] || []).filter((p) => !sameDir(host, p, dir))]);
}
$('#btn-browse').onclick = async () => { const d = await api.pickFolder($('#form-new').cwd.value || undefined); if (d) pickRecent(d); };
$('#form-new').addEventListener('submit', async (e) => {
  if (e.submitter?.value !== 'ok') return;
  e.preventDefault();
  const f = e.target;
  let cwd = f.cwd.value.trim();
  if (recentFilter && !/[\\/]/.test(cwd)) cwd = recentList()[0] || cwd; // typed part of a name: first match
  if (isShellForm()) {
    $('#btn-create').disabled = true;
    const r = await createShell(f.shell.value, cwd, f.elements['name'].value.trim(), f.vpsId.value).catch((err) => ({ ok: false, error: err.message || String(err) }));
    $('#btn-create').disabled = false;
    if (!r.ok) { $('#new-error').textContent = r.error; return; }
    rememberDir(formPlace(), cwd);
    $('#dlg-new').close();
    f.elements['name'].value = '';
    selectNew(r.id);
    return;
  }
  const wt = f.useWorktree.checked ? (f.worktree.value.trim() || `wt-${Date.now().toString(36)}`) : null;
  const offload = f.host.value === 'vps' && f.offload.checked;
  if (offload && !(offloadInfo?.ok && offloadInfo.origin)) {
    $('#new-error').textContent = 'The local repo to copy isn\'t usable (see above). Fix it, or untick "Copy a local repo".';
    return;
  }
  $('#btn-create').disabled = true;
  const r = await api.session.create({
    agent: f.agent.value, host: f.host.value, vpsId: f.host.value === 'vps' ? f.vpsId.value : null, cwd,
    autoName: !f.elements['name'].value.trim(),
    name: f.elements['name'].value.trim() || cwd.split(/[\\/]/).filter(Boolean).pop() || 'session',
    profileDir: f.host.value === 'local' ? f.profileDir.value || null : null,
    worktree: f.host.value === 'local' ? wt : null,
    permissionMode: f.permissionMode.value || null, extraArgs: f.extraArgs.value.trim(),
    offloadFrom: offload ? offloadInfo.root : null,
  });
  $('#btn-create').disabled = false;
  if (!r.ok) { $('#new-error').textContent = r.error; return; }
  if (cwd) rememberDir(formPlace(), cwd);
  $('#dlg-new').close();
  f.elements['name'].value = ''; f.extraArgs.value = ''; f.useWorktree.checked = false; f.worktree.value = '';
  selectNew(r.id);
});
// A session just created: usually the list with it arrives a moment later and draws it.
function selectNew(id) { if (sessions.some((s) => s.id === id)) select(id); else { activeId = id; mapTerm = true; } }

// ---------- shortcuts ----------
function isAppShortcut(e) {
  if (e.ctrlKey && e.shiftKey && ['N', 'G', 'J', 'L', 'V', 'T', 'I', 'U', 'B', 'H', 'D'].includes(e.key.toUpperCase())) return true;
  if (e.ctrlKey && !e.shiftKey && /^[1-9]$/.test(e.key)) return true;
  if (e.ctrlKey && e.key === 'Tab') return true;
  if (e.ctrlKey && e.shiftKey && !e.altKey && ['PageUp', 'PageDown'].includes(e.key)) return true;
  return false;
}
window.addEventListener('keydown', (e) => {
  if (!isAppShortcut(e)) return;
  e.preventDefault();
  const k = e.key.toUpperCase();
  if (k === 'PAGEUP' || k === 'PAGEDOWN') stepBoard(k === 'PAGEUP' ? -1 : 1);
  else if (e.ctrlKey && e.shiftKey && k === 'N') openNew('local');
  else if (e.ctrlKey && e.shiftKey && k === 'V') openNew('vps');
  else if (e.ctrlKey && e.shiftKey && k === 'T') openNewShell('powershell');
  else if (e.ctrlKey && e.shiftKey && k === 'I') openNotifPanel();
  else if (e.ctrlKey && e.shiftKey && k === 'U') jumpUnread();
  else if (e.ctrlKey && e.shiftKey && k === 'B') openBroadcast();
  else if (e.ctrlKey && e.shiftKey && k === 'H') openHistory();
  else if (e.ctrlKey && e.shiftKey && k === 'D') toggleTodos();
  else if (e.ctrlKey && e.shiftKey && k === 'L') toggleLayout();
  else if (e.ctrlKey && e.shiftKey && k === 'G') toggleGit();
  else if (e.ctrlKey && e.shiftKey && k === 'J') {           // next session that needs you
    const i = sessions.findIndex((s) => s.id === activeId);
    const order = [...sessions.slice(i + 1), ...sessions.slice(0, i + 1)];
    const next = order.find((s) => s.status === 'needs') || order.find((s) => s.unread);
    if (next) select(next.id);
  } else if (/^[1-9]$/.test(e.key) && sessions[+e.key - 1]) select(sessions[+e.key - 1].id);
  else if (e.key === 'Tab' && sessions.length) {
    const i = sessions.findIndex((s) => s.id === activeId);
    select(sessions[(i + (e.shiftKey ? -1 : 1) + sessions.length) % sessions.length].id);
  }
}, true);

const LAYOUTS = ['single', 'grid', 'map'];
const toggleLayout = () => setLayout(LAYOUTS[(LAYOUTS.indexOf(settings.layout) + 1) % LAYOUTS.length]);
async function setLayout(layout) {
  settings = await api.settings.update({ layout });
  mapTerm = false; // the map starts as an overview
  render();
}
$('#btn-new').onclick = () => openNew('local');
$('#btn-new-vps').onclick = () => openNew('vps');

// Plain terminals (no agent). Suggested folder: the given (else the selected) session's if it's on the
// same machine, else the home folder / VPS projects folder.
function shellDir(kind, from, vpsId) {
  const src = from || sessions.find((s) => s.id === activeId);
  if (kind === 'vps') return (src?.host === 'vps' && (!vpsId || src.vpsId === vpsId) && src.cwd) || vpsBase(vpsId);
  return (src?.host === 'local' && src.cwd) || init0.home;
}
function createShell(kind, cwd, name, vpsId) {
  return kind === 'vps' ? api.session.create({ agent: 'bash', host: 'vps', vpsId, cwd, name: name || `${vpsName({ vpsId })} shell` })
    : api.session.create({ agent: kind, host: 'local', cwd, name: name || (kind === 'cmd' ? 'cmd' : 'PowerShell') });
}
// Right-click menu: open one right away in that session's folder.
async function newShell(kind, from) {
  const r = await createShell(kind, shellDir(kind, from), '', from?.vpsId);
  if (r.ok) selectNew(r.id); else alert(r.error);
}
// "+ New" dropdown
const newMenu = $('#newmenu');
const closeNewMenu = () => { newMenu.hidden = true; };
$('#btn-newmenu').onclick = () => { newMenu.hidden = !newMenu.hidden; };
newMenu.addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  closeNewMenu();
  if (b.dataset.shell) openNewShell(b.dataset.shell);
});
document.addEventListener('click', (e) => { if (!e.target.closest('.new-wrap')) closeNewMenu(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeNewMenu(); });

// "Layout" dropdown: single / grid, reset pane sizes, boards
const layoutMenu = $('#layoutmenu');
const closeLayoutMenu = () => { layoutMenu.hidden = true; };
$('#btn-layout').onclick = () => {
  const cur = LAYOUTS.includes(settings.layout) ? settings.layout : 'single';
  layoutMenu.querySelectorAll('[data-layout]').forEach((b) => { b.querySelector('kbd').textContent = b.dataset.layout === cur ? '✓' : 'Ctrl+Shift+L'; });
  $('#btn-reset-sizes').style.display = cur === 'grid' ? '' : 'none'; // nothing to resize in the others
  const box = $('#boardmenu');
  box.textContent = '';
  for (const b of boards) {
    const e = el('button');
    e.dataset.board = b.id;
    e.append(el('span', 'bname', b.name), ...(b.id === boardId ? [] : boardBadges(b)), el('kbd', '', b.id === boardId ? '✓' : ''));
    box.append(e);
  }
  layoutMenu.hidden = !layoutMenu.hidden;
};
layoutMenu.addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  closeLayoutMenu();
  if (b.dataset.layout) setLayout(b.dataset.layout);
  else if (b.dataset.board) switchBoard(b.dataset.board);
  else if (b.id === 'btn-new-board') addBoard();
  else if (b.id === 'btn-reset-sizes') resetPaneSizes();
});
document.addEventListener('click', (e) => { if (!e.target.closest('.layout-wrap')) closeLayoutMenu(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeLayoutMenu(); });

// Restart every terminal. Only asks first when that would interrupt an agent mid-task.
$('#btn-restart-all').onclick = async () => {
  const busy = sessions.filter((s) => s.running && ['working', 'needs'].includes(s.status));
  if (busy.length && !confirm(`Still in the middle of something: ${busy.map((s) => s.name).join(', ')}.\n\nRestart all terminals anyway? Agents resume their conversation, but the current step is interrupted.`)) return;
  const b = $('#btn-restart-all');
  b.disabled = true; b.textContent = '↻ Restarting…';
  try {
    const failed = await api.session.restartAll();
    if (failed.length) alert(`Couldn't restart: ${failed.join(', ')}`);
  } catch (e) { alert(e.message || e); }
  b.disabled = false; b.textContent = '↻ Restart all';
};

// ---------- boot ----------
(async () => {
  const init = await api.init();
  if (document.readyState === 'loading') await new Promise((r) => document.addEventListener('DOMContentLoaded', r)); // the other scripts
  init0 = init;
  settings = init.settings; profiles = init.profiles;
  loadBoards(init.sessions);
  sessions = inBoardOrder(init.sessions);
  showVps(init.vps);
  activeId = boardPick(board());
  renderList();
  render();
  if (settings.gitPanel) toggleGit(true);
})();

// Map layout: every board on one canvas you can zoom and move around, each as a tree of who manages whom
// (worked out in maptree.js). Clicking a card opens its terminal beside the map. Dragging a card onto another
// one puts it under it; a board moves by its name. Zoomed in far enough, the cards are the live terminals. Uses globals from app.js / pages.js.
const mapEl = $('#map'), mapWorld = $('#map-world'), mapLines = $('#map-lines'), mapHot = $('#map-hot'), mapHead = $('#map-term-head');
const mapOn = () => settings.layout === 'map';
const MAP_ZOOM = [0.08, 6];
const LIVE = { zoom: 2.2, cols: 100, rows: 27, max: 8 }; // from this zoom on cards show their terminal; cols and rows are for one that has no size yet
const mapLive = new Map();           // session id -> the box over its card that holds the terminal
let mapTyping = null;                // the one of those you clicked into
const onMap = (id) => mapOn() && mapLive.has(id) && !(mapTerm && id === activeId);
let mapLinks = null;                 // { "from>to": number of messages }, loaded the first time the map shows
let mapView = null;                  // { x, y, z }: where the canvas is on screen; null: fit everything
let mapSpots = new Map();            // session id -> { x, y } on the canvas
let mapBoxes = new Map();            // board id -> { x, y, w, h, boss, group }
let mapShape = '';                   // the arrangement on screen; it's only rebuilt when this changes
let mapAuto = true;                  // show everything, until the user moves the canvas
let mapDrag = null;                  // what the mouse is dragging
const mapCards = new Map();          // session id -> its element

// ---------- drawing ----------
function drawMap() {
  mapEl.hidden = !mapOn();
  if (mapEl.hidden) { dropLive(); mapHead.hidden = $('#map-gutter').hidden = true; return; }
  if (!mapLinks) {
    mapLinks = {};
    api.flow.links().then((l) => { for (const k in l) mapLinks[k] = (mapLinks[k] || 0) + l[k]; drawMap(); }, console.error);
  }
  drawMapHead();
  if (mapDrag?.moved) return; // after the drop
  arrangeMap();
}
function arrangeMap() {
  const plans = boards.map((b) => mapBoard(boardSessions(b), mapLinks));
  const at = mapPlaces(boards.map((b, i) => ({ w: plans[i].w, h: plans[i].h, pos: b.mapPos })), mapEl.clientWidth / Math.max(1, mapEl.clientHeight));
  const shape = JSON.stringify([at, boards.map((b) => [b.id, b.name]), plans.map((p) => [p.w, p.h, [...p.cards], p.frames, p.lines])]);
  mapBoxes = new Map(boards.map((b, i) => [b.id, { ...plans[i], x: at[i][0], y: at[i][1] }]));
  const fresh = shape !== mapShape && !mapDrag;
  if (shape !== mapShape) { mapShape = shape; buildMap(); }
  for (const s of sessions) paintCard(s);
  for (const p of mapLines.children) {
    const st = p.dataset.ids.split(' ').map((id) => sessions.find((s) => s.id === id)?.status);
    p.setAttribute('class', st.includes('needs') ? 'needs' : st.includes('working') ? 'working' : '');
  }
  for (const e of mapWorld.querySelectorAll('.map-board')) {
    const b = boards.find((x) => x.id === e.dataset.board);
    e.classList.toggle('active', b.id === boardId);
    e.querySelector('.map-badges').replaceChildren(...boardBadges(b), ...todoBadge(b));
  }
  if (!mapView || (mapAuto && fresh)) fitMap(); else applyView();
}
const svgEl = (tag) => document.createElementNS('http://www.w3.org/2000/svg', tag);
function buildMap() {
  mapWorld.querySelectorAll('.map-board, .map-frame').forEach((e) => e.remove());
  mapLines.textContent = '';
  mapSpots = new Map();
  const place = (e, x, y, w, h) => { e.style.left = `${x}px`; e.style.top = `${y}px`; if (w) { e.style.width = `${w}px`; e.style.height = `${h}px`; } };
  for (const b of boards) {
    const p = mapBoxes.get(b.id), box = el('div', 'map-board'), title = el('div', 'map-title');
    box.dataset.board = b.id;
    title.append(el('span', '', b.name), el('span', 'map-badges'));
    title.title = 'Drag to move this board · double-click to zoom to it';
    box.append(title);
    if (!p.cards.size) box.append(el('div', 'map-none', 'Empty: drag a session here'));
    place(box, p.x, p.y, p.w, p.h);
    const parts = [box];
    for (const f of p.frames) { const e = el('div', 'map-frame'); e.append(el('span', '', f.label)); place(e, p.x + f.x, p.y + f.y, f.w, f.h); parts.push(e); }
    mapWorld.prepend(...parts); // under the lines and cards
    for (const l of p.lines) {
      const e = svgEl('path');
      e.setAttribute('d', l.d); e.setAttribute('transform', `translate(${p.x} ${p.y})`); e.dataset.ids = l.ids.join(' ');
      mapLines.append(e);
    }
    for (const [id, c] of p.cards) {
      if (!mapCards.has(id)) mapCards.set(id, newCard(id));
      const e = mapCards.get(id);
      e.classList.toggle('boss', c.reports > 0);
      e.dataset.reports = c.reports;
      place(e, p.x + c.x, p.y + c.y);
      if (!e.isConnected) mapWorld.append(e);
      mapSpots.set(id, { x: p.x + c.x, y: p.y + c.y });
    }
  }
  for (const [id, e] of mapCards) if (!mapSpots.has(id)) { e.remove(); mapCards.delete(id); }
}
function newCard(id) {
  const e = el('div', 'map-card');
  e.dataset.id = id; e.tabIndex = 0;
  e.append(el('div', 'mc-top'), el('div', 'mc-task'), el('div', 'mc-sub'));
  e.querySelector('.mc-top').append(el('span', 'dot'), el('span', 'mc-name'), el('span', 'mc-prof'));
  e.oncontextmenu = (ev) => { ev.preventDefault(); const s = sessions.find((x) => x.id === id); if (s) sessionMenu(s, ev.clientX, ev.clientY); };
  e.onkeydown = (ev) => { if (ev.key === 'Enter') select(id); };
  return e;
}
function paintCard(s) {
  const e = mapCards.get(s.id);
  if (!e) return;
  const cls = `map-card s-${s.status}${+e.dataset.reports ? ' boss' : ''}${s.id === activeId && mapTerm ? ' active' : ''}${finished.has(s.id) ? ' finished' : ''}${mapDrag?.id === s.id && mapDrag.moved ? ' dragging' : ''}`;
  if (e.className !== cls) e.className = cls;
  const set = (q, t) => { const x = e.querySelector(q); if (x.textContent !== t) x.textContent = t; };
  set('.mc-name', s.name);
  set('.mc-task', String(s.task || '').replace(/^\[message from session "([^"]*)"\]\s*/, '$1: '));
  const [chip] = profileChip(s), prof = e.querySelector('.mc-prof');
  if (prof.textContent !== (chip?.textContent || '')) prof.replaceChildren(...(chip ? [chip] : []));
  const kind = { codex: 'Codex', powershell: 'PowerShell', cmd: 'cmd', bash: 'bash' }[s.agent];
  set('.mc-sub', [s.detail || s.status, +e.dataset.reports ? `manages ${e.dataset.reports}` : '', kind, s.host === 'vps' ? vpsName(s) : '', folderName(s.cwd)].filter(Boolean).join(' · '));
  const tip = `${s.name}\n${placeName(s)}: ${s.cwd}${s.task ? `\n\n${s.task}` : ''}`;
  if (e.title !== tip) e.title = tip;
}

// ---------- moving around ----------
function applyView(smooth) {
  const { x, y, z } = mapView;
  mapWorld.classList.toggle('smooth', !!smooth);
  mapWorld.style.transform = `translate(${x}px, ${y}px) scale(${z})`;
  mapEl.style.setProperty('--z', z);
  // Zoomed out, small print goes and names get bigger.
  mapEl.classList.toggle('far', z < 0.6);
  mapEl.classList.toggle('tiny', z < 0.3);
  mapEl.style.backgroundPosition = `${x}px ${y}px`;
  $('#map-zoom').value = Math.log(z);
  $('#map-pct').textContent = `${Math.round(z * 100)}%`;
  placeLive();
  clearTimeout(liveTimer); liveTimer = setTimeout(updateLive, smooth ? 320 : 130);
}

// ---------- live terminals on the cards ----------
// They sit in a layer over the canvas instead of inside it: xterm can't find the mouse in something scaled.
// While you zoom they're scaled pictures; once you stop, their letters are set to the right size.
let liveTimer = null;
const liveLayer = $('#map-live');
function updateLive() {
  if (!mapOn() || !mapView || mapDrag?.moved) return;
  const { x, y, z } = mapView, W = mapEl.clientWidth, H = mapEl.clientHeight;
  let want = [];
  if (z >= LIVE.zoom) {
    for (const [id, c] of mapSpots) {
      const cx = c.x * z + x, cy = c.y * z + y, w = MAP.W * z, h = MAP.H * z;
      if (cx < W && cy < H && cx + w > 0 && cy + h > 0) want.push([Math.hypot(cx + w / 2 - W / 2, cy + h / 2 - H / 2), id]);
    }
    want = want.sort((a, b) => a[0] - b[0]).slice(0, LIVE.max).map((w) => w[1]);
  }
  if (mapTyping && !want.includes(mapTyping)) stopTyping();
  let changed = false;
  for (const [id, box] of mapLive) if (!want.includes(id)) { mapLive.delete(id); terms.get(id)?.pane.remove(); box.remove(); changed = true; }
  for (const id of want) if (!mapLive.has(id)) { const box = el('div', 'live-box'); mapLive.set(id, box); liveLayer.append(box); changed = true; }
  const resized = [...mapLive.values()].some((b) => +b.dataset.z !== z);
  for (const box of mapLive.values()) { box.dataset.z = z; box.style.width = `${MAP.W * z}px`; box.style.height = `${MAP.H * z}px`; }
  placeLive();
  if (changed) render(); else if (resized) for (const id of mapLive.keys()) fitTerm(id);
}
function placeLive() {
  for (const [id, box] of mapLive) {
    const card = mapCards.get(id);
    if (!card) continue;
    const { x, y, z } = mapView;
    box.hidden = mapTerm && id === activeId; // it's open beside the map
    box.classList.toggle('typing', id === mapTyping);
    box.style.transform = `translate(${parseFloat(card.style.left) * z + x}px, ${parseFloat(card.style.top) * z + y}px) scale(${z / (+box.dataset.z || z)})`;
  }
}
// The terminal keeps the size it has in the other layouts, and gets the largest letters with which all of it fits
// its card. Resizing it instead would make the agent draw its whole screen again, there and on the way back.
function fitLive(id) {
  const t = terms.get(id), box = mapLive.get(id);
  if (!t?.opened || !box?.isConnected || box.hidden) return;
  if (!t.sized) { t.sized = true; t.term.resize(LIVE.cols, LIVE.rows); api.session.resize(id, LIVE.cols, LIVE.rows); } // never shown anywhere yet
  // Letters as large as the card's width allows. The terminal keeps its size: resizing would make the agent redraw.
  const cell = () => t.term._core?._renderService?.dimensions?.css?.cell;
  const width = t.box.clientWidth - 16; // room for the padding and the scrollbar
  for (let i = 0; i < 3 && cell()?.width; i++) {
    const size = Math.max(2, Math.floor((t.term.options.fontSize * width / (cell().width * t.term.cols)) * 100) / 100);
    if (Math.abs(size - t.term.options.fontSize) < 0.02) break;
    t.term.options.fontSize = size;
  }
  if (!t.follows) t.follows = t.term.onRender(() => showLatest(id));
  showLatest(id);
}
// A terminal that is taller than its card shows its last lines with something on them. t.pan: how far you scrolled up from there.
function showLatest(id) {
  const t = terms.get(id), cell = t?.term._core?._renderService?.dimensions?.css?.cell;
  if (!cell?.height || !onMap(id)) return;
  const { rows, cols, element, buffer: { active: b } } = t.term;
  let last = rows - 1;
  while (last > b.cursorY && !b.getLine(b.viewportY + last)?.translateToString(true).trim()) last--;
  const room = t.box.clientHeight - 8, fits = Math.max(1, Math.floor(room / cell.height));
  t.above = Math.max(0, last + 1 - fits); // lines hidden above the card
  t.pan = Math.min(t.pan || 0, t.above);
  // Lines are never cut in half: what is left over goes above the first one, and the lines before it are hidden.
  const top = (t.above - t.pan) * cell.height, spare = t.above ? Math.max(0, room - fits * cell.height) : 0;
  const st = { width: `${Math.ceil(cell.width * cols)}px`, height: `${Math.ceil(cell.height * rows)}px`, transform: `translateY(${spare - top}px)`, clipPath: top ? `inset(${top}px 0 0 0)` : 'none' };
  for (const k in st) if (element.style[k] !== st[k]) element.style[k] = st[k];
}
// Back in the grid: undo the above.
function offMap(t) {
  if (!t.follows) return;
  t.follows.dispose(); t.follows = null; t.pan = 0;
  Object.assign(t.term.element.style, { width: '', height: '', transform: '', clipPath: '' });
}
// The wheel over the terminal you type in: first to its lines above the card, then its own scrolling. True if used here.
function panLive(e) {
  const t = terms.get(mapTyping), up = e.deltaY < 0;
  if (!t || (up ? (t.pan || 0) >= (t.above || 0) : !t.pan)) return false;
  t.pan = Math.max(0, Math.min(t.above, t.pan + (up ? 3 : -3)));
  showLatest(mapTyping);
  return true;
}
liveLayer.addEventListener('keydown', () => { const t = terms.get(mapTyping); if (t?.pan) { t.pan = 0; showLatest(mapTyping); } }, true);
function typeOnCard(id) {
  const b = boardOf(id);
  if (b) showBoard(b.id);
  const beside = mapTerm;
  activeId = mapTyping = id; mapTerm = false; keepBorder = null;
  renderList(); placeLive();
  if (beside) render();
  terms.get(id)?.term.focus();
}
function stopTyping() { if (!mapTyping) return; terms.get(mapTyping)?.term.blur(); mapTyping = null; placeLive(); }
function dropLive() {
  mapTyping = null;
  for (const [id, box] of mapLive) { if (box.contains(terms.get(id)?.pane || null)) terms.get(id).pane.remove(); box.remove(); }
  mapLive.clear();
}
// Right-click > Zoom to its terminal
function zoomToCard(id) {
  const c = mapSpots.get(id), W = mapEl.clientWidth, H = mapEl.clientHeight;
  if (!c) return;
  const z = clampZoom(Math.max(LIVE.zoom, Math.min((W - 40) / MAP.W, (H - 40) / MAP.H, 4.5)));
  mapAuto = false;
  mapView = { z, x: W / 2 - (c.x + MAP.W / 2) * z, y: H / 2 - (c.y + MAP.H / 2) * z };
  applyView(true);
}
const clampZoom = (z) => Math.min(MAP_ZOOM[1], Math.max(MAP_ZOOM[0], z));
// Zoom, keeping the point (px, py) of the map's area where it is (default: the middle).
function zoomMap(z, px = mapEl.clientWidth / 2, py = mapEl.clientHeight / 2, smooth) {
  mapAuto = false;
  z = clampZoom(z);
  const k = z / mapView.z;
  mapView = { z, x: px - (px - mapView.x) * k, y: py - (py - mapView.y) * k };
  applyView(smooth);
}
// Show one board, or everything.
function fitMap(id, smooth) {
  const list = id ? [mapBoxes.get(id)] : [...mapBoxes.values()];
  mapAuto = !id;
  const W = mapEl.clientWidth, H = mapEl.clientHeight;
  if (!list[0] || !W || !H) return;
  const x0 = Math.min(...list.map((b) => b.x)), y0 = Math.min(...list.map((b) => b.y));
  const w = Math.max(...list.map((b) => b.x + b.w)) - x0, h = Math.max(...list.map((b) => b.y + b.h)) - y0;
  const top = 50, bottom = 50; // room for the first board's name, and for the buttons
  const z = clampZoom(Math.min((W - 40) / w, (H - top - bottom) / h, 1.1));
  mapView = { z, x: (W - w * z) / 2 - x0 * z, y: top + (H - top - bottom - h * z) / 2 - y0 * z };
  applyView(smooth);
}
// Bring a session's card into view if it isn't.
function revealCard(id) {
  const c = mapSpots.get(id);
  if (!c || !mapView) return;
  const { z } = mapView, x = c.x * z + mapView.x, y = c.y * z + mapView.y, W = mapEl.clientWidth, H = mapEl.clientHeight;
  if (x >= 10 && y >= 10 && x + MAP.W * z <= W - 10 && y + MAP.H * z <= H - 50) return;
  mapAuto = false;
  mapView = { z, x: W / 2 - (c.x + MAP.W / 2) * z, y: H / 2 - (c.y + MAP.H / 2) * z };
  applyView(true);
}
mapEl.addEventListener('wheel', (e) => {
  if (!mapView || e.target.closest('#map-tools')) return;
  if (e.target.closest('.live-box.typing') && !e.ctrlKey) { if (panLive(e)) { e.preventDefault(); e.stopPropagation(); } return; } // scrolls that terminal
  e.preventDefault(); e.stopPropagation();
  const r = mapEl.getBoundingClientRect(), step = e.deltaMode ? 30 : 1;
  if (e.shiftKey) { mapAuto = false; mapView.x -= (e.deltaX || e.deltaY) * step; return applyView(); }
  zoomMap(mapView.z * Math.exp(-e.deltaY * step * (e.ctrlKey ? 0.01 : 0.0015)), e.clientX - r.left, e.clientY - r.top);
}, { passive: false, capture: true });
mapEl.addEventListener('dblclick', (e) => { const b = e.target.closest('.map-board'); if (b) fitMap(b.dataset.board, true); });

// ---------- mouse: move the canvas, a board or a card ----------
mapEl.addEventListener('pointerdown', (e) => {
  if (e.target.closest('.live-box.typing')) return;
  stopTyping();
  if (e.button > 1 || !mapView || e.target.closest('#map-tools, .badge.todo')) return;
  const card = e.button === 0 && e.target.closest('.map-card'), title = e.button === 0 && e.target.closest('.map-title');
  mapDrag = { sx: e.clientX, sy: e.clientY, view: { ...mapView }, moved: false,
    ...(card ? { id: card.dataset.id } : title ? { board: title.parentNode.dataset.board } : {}) };
  if (!card) e.preventDefault();
});
window.addEventListener('pointermove', (e) => {
  const d = mapDrag;
  if (!d) return;
  if (!e.buttons) return dropMap(null); // released outside the window
  const dx = e.clientX - d.sx, dy = e.clientY - d.sy, z = mapView.z;
  if (!d.moved) {
    if (Math.hypot(dx, dy) < 5) return;
    d.moved = true;
    mapEl.classList.add('moving');
    if (d.board) { // from now on every board stays where it is
      for (const b of boards) { const p = mapBoxes.get(b.id); if (p) b.mapPos = [p.x, p.y]; }
      d.pos = boards.find((b) => b.id === d.board)?.mapPos.slice();
    }
    if (d.id) mapCards.get(d.id)?.classList.add('dragging');
  }
  if (d.id) {
    const c = mapSpots.get(d.id), card = mapCards.get(d.id);
    if (!c || !card) return;
    card.style.left = `${c.x + dx / z}px`; card.style.top = `${c.y + dy / z}px`;
    placeLive();
    const over = dropSpot(e);
    mapWorld.querySelectorAll('.drop').forEach((x) => x !== over && x.classList.remove('drop'));
    over?.classList.add('drop');
  } else if (d.board) {
    const b = boards.find((x) => x.id === d.board), box = mapWorld.querySelector(`.map-board[data-board="${d.board}"]`);
    if (!b || !box) return;
    b.mapPos = [Math.round(d.pos[0] + dx / z), Math.round(d.pos[1] + dy / z)];
    arrangeMap();
  } else { mapAuto = false; mapView = { z, x: d.view.x + dx, y: d.view.y + dy }; applyView(); }
});
const dropSpot = (e) => { const x = document.elementFromPoint(e.clientX, e.clientY); return x?.closest('#map') ? x.closest('.map-card') || x.closest('.map-board') : null; };
window.addEventListener('pointerup', (e) => { if (mapDrag) dropMap(e); });
window.addEventListener('pointercancel', () => { if (mapDrag) dropMap(null); });
function dropMap(e) {
  const d = mapDrag;
  const over = e && d.id && d.moved ? dropSpot(e) : null; // while the dragged card still lets the mouse through
  mapDrag = null;
  mapEl.classList.remove('moving');
  mapWorld.querySelectorAll('.drop').forEach((x) => x.classList.remove('drop'));
  if (d.board && d.moved) saveBoards();
  if (d.id && !d.moved && e) return onMap(d.id) ? typeOnCard(d.id) : select(d.id);
  if (d.id && d.moved) {
    const s = sessions.find((x) => x.id === d.id);
    if (s && over?.dataset.id) setManager(s, over.dataset.id);
    else if (s && over?.dataset.board) setManager(s, '', over.dataset.board);
    clearTimeout(liveTimer); liveTimer = setTimeout(updateLive, 130);
    mapShape = ''; // back to its place, whatever that is now
  }
  drawMap();
}
// boss: a session's id, '' (nobody) or null (work it out). A session given to someone on another board moves there.
function setManager(s, boss, toBoard) {
  if (boss === s.id) return;
  const from = boardOf(s.id), to = boss ? boardOf(boss) : boards.find((b) => b.id === toBoard) || from;
  if (boss && from === to) {
    // Under someone who is below it now: that one takes its place first.
    const up = mapBoxes.get(from.id)?.boss || new Map();
    let x = boss; while (x && up.get(x) !== s.id) x = up.get(x);
    if (x) { const e = sessions.find((y) => y.id === x), managedBy = up.get(s.id) || ''; e.managedBy = managedBy; api.session.update(x, { managedBy }); }
  }
  s.managedBy = boss;
  api.session.update(s.id, { managedBy: boss });
  if (from !== to) moveToBoard(s.id, to.id);
}
// Right-click > Manager and group
function openPlace(s) {
  const b = modal('Manager and group', false), boss = el('select');
  const add = (v, t) => { const o = el('option', '', t); o.value = v; boss.append(o); };
  add('auto', 'Automatic (who started it, or who it talks with)'); add('', 'Nobody');
  for (const x of boardSessions(boardOf(s.id))) if (x.id !== s.id) add(x.id, x.name);
  boss.value = s.managedBy ?? 'auto';
  if (boss.selectedIndex < 0) boss.value = 'auto';
  const group = input(s.mapGroup || '', { type: 'text', placeholder: `automatic: ${mapGroup({ ...s, mapGroup: '' }, sessions.find((x) => x.id === s.managedBy))}` });
  boss.onchange = () => { setManager(s, boss.value === 'auto' ? null : boss.value); drawMap(); };
  group.onchange = () => { s.mapGroup = group.value.trim(); api.session.update(s.id, { mapGroup: s.mapGroup }); };
  b.append(field('Managed by', boss), field('Group', group), note('For the Map layout. Sessions in the same group under one manager are framed together.'));
}

// ---------- messages ----------
// A message lights up the way from one card to the other.
api.onFlow((ev) => {
  if (['status', 'name', 'close'].includes(ev.k) || !ev.from || !ev.to) return;
  if (mapLinks) { const k = `${ev.from.id}>${ev.to.id}`; mapLinks[k] = (mapLinks[k] || 0) + 1; }
  const a = mapSpots.get(ev.from.id), b = mapSpots.get(ev.to.id);
  if (!mapOn() || !a || !b) return;
  const mid = (c) => [c.x + MAP.W / 2, c.y + MAP.H / 2], [ax, ay] = mid(a), [bx, by] = mid(b), p = svgEl('path');
  p.setAttribute('d', `M ${ax} ${ay} Q ${(ax + bx) / 2 - (by - ay) * 0.12} ${(ay + by) / 2 + (bx - ax) * 0.12} ${bx} ${by}`);
  p.setAttribute('pathLength', 100);
  p.style.stroke = FL_KIND[ev.k]?.color || '#888';
  mapHot.append(p);
  const card = mapCards.get(ev.to.id);
  card?.animate([{ boxShadow: '0 0 0 0 #d97757' }, { boxShadow: '0 0 26px 6px #d97757', offset: 0.3 }, { boxShadow: '0 0 0 0 #d9775700' }], { duration: 1800, delay: 700 });
  setTimeout(() => p.remove(), 2600);
});

// ---------- the terminal beside the map ----------
function drawMapHead() {
  const s = mapTerm && sessions.find((x) => x.id === activeId);
  mapHead.hidden = $('#map-gutter').hidden = !s;
  if (s) { const t = mapHead.querySelector('b'); if (t.textContent !== s.name) t.textContent = s.name; mapHead.className = `s-${s.status}`; mapHead.querySelector('.sub').textContent = s.detail || s.status; }
}
const setTermWidth = (f) => $('#main').style.setProperty('--map-term', `${Math.min(80, Math.max(20, f * 100)).toFixed(2)}%`);
// Called by render(): the map gives up part of its width while a terminal is open.
let mapHadTerm = false;
function layoutMap(open) {
  const main = $('#main');
  main.classList.toggle('map', mapOn());
  main.classList.toggle('map-term', mapOn() && open);
  if (open) mapTyping = null;
  setTermWidth(settings.mapTermWidth || 0.5);
  drawMap();
  if (mapOn() && open && mapHadTerm !== activeId) revealCard(activeId); // only when it opens: after that the view is yours
  mapHadTerm = open && activeId;
}
function closeMapTerm() { mapTerm = false; render(); mapEl.focus(); }
$('#map-gutter').addEventListener('mousedown', (e) => {
  e.preventDefault();
  const r = $('#main').getBoundingClientRect();
  let f = settings.mapTermWidth || 0.5;
  const move = (ev) => { f = Math.min(0.8, Math.max(0.2, (r.right - ev.clientX) / r.width)); setTermWidth(f); };
  const up = async () => {
    window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up);
    settings = await api.settings.update({ mapTermWidth: f });
  };
  window.addEventListener('mousemove', move); window.addEventListener('mouseup', up);
});
mapHead.append(el('span', 'dot'), el('b'), el('span', 'sub grow'), btn('⤢', () => setLayout('single'), 'Open in single view'), btn('✕', closeMapTerm, 'Close (the session keeps running)'));

// ---------- buttons ----------
{
  const zoom = input(0, { type: 'range', step: 0.01 });
  zoom.id = 'map-zoom'; zoom.min = Math.log(MAP_ZOOM[0]); zoom.max = Math.log(MAP_ZOOM[1]);
  zoom.setAttribute('aria-label', 'Zoom');
  zoom.oninput = () => zoomMap(Math.exp(+zoom.value));
  const pct = el('span', 'sub'); pct.id = 'map-pct';
  $('#map-tools').append(btn('−', () => zoomMap(mapView.z / 1.25, undefined, undefined, true), 'Zoom out'), zoom, btn('+', () => zoomMap(mapView.z * 1.25, undefined, undefined, true), 'Zoom in'), pct,
    btn('Show all', () => fitMap(null, true), 'Fit every board on the screen'),
    btn('Reset boards', () => { for (const b of boards) delete b.mapPos; saveBoards(); mapView = null; drawMap(); }, 'Put the boards back in their automatic places'));
}
afterRender.push(drawMap);
new ResizeObserver(() => { if (mapOn() && mapAuto && mapView && !mapTerm) fitMap(); }).observe(mapEl);

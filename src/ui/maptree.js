// The Map layout's thinking, without any drawing (map.js does that): who manages whom on a board, which
// sessions work on the same thing, and where every card goes. Also loaded by test/map.test.js.
const MAP = { W: 220, H: 132, GAP: 18, DROP: 56, PAD: 24, FRAME: 12, LABEL: 24, TRUNK: 14 };

// Who manages whom among a board's sessions: Map id -> manager's id, or null.
// 1. What the user set (managedBy: an id, or '' for nobody). 2. The session that started it (spawnedBy).
// 3. Otherwise from the messages between them: a session that's part of at least half of them, with two or
// more others, is the coordinator. The rest go under whoever they talk with most, which favours the coordinator.
// links: { "from>to": number of messages }.
function mapManagers(list, links) {
  const ids = list.map((s) => s.id), on = new Set(ids), out = new Map(ids.map((id) => [id, null])), fixed = new Set();
  const under = (id, top) => { for (let x = id; x; x = out.get(x)) if (x === top) return true; return false; }; // is id top itself, or below it?
  const put = (id, boss) => { if (boss && !under(boss, id)) out.set(id, boss); };
  for (const s of list) if (s.managedBy === '' || on.has(s.managedBy)) { fixed.add(s.id); put(s.id, s.managedBy); }
  for (const s of list) if (!fixed.has(s.id) && on.has(s.spawnedBy)) { fixed.add(s.id); put(s.id, s.spawnedBy); }

  const talk = (a, b) => (links[`${a}>${b}`] || 0) + (links[`${b}>${a}`] || 0);
  let hub = null, best = 0, total = 0;
  for (const a of ids) {
    const n = ids.map((b) => (a === b ? 0 : talk(a, b))), sum = n.reduce((x, y) => x + y, 0);
    total += sum / 2;
    if (sum > best && n.filter(Boolean).length > 1) { hub = a; best = sum; }
  }
  if (!hub || best < total / 2) return out;
  const placed = new Set([hub]);
  for (;;) { // the strongest tie to someone already placed goes next
    let top = null;
    for (const a of ids) {
      if (placed.has(a)) continue;
      for (const b of placed) { const n = talk(a, b) * (b === hub ? 2 : 1); if (n > (top?.n || 0)) top = { a, b, n }; }
    }
    if (!top) return out;
    placed.add(top.a);
    if (!fixed.has(top.a)) put(top.a, top.b);
  }
}

// What a session works on, as a short label: the user's own (mapGroup), else its project. Worktrees count as
// their project; folders inside the manager's folder go by the first folder below it.
const mapRoot = (cwd) => String(cwd || '').replace(/[\\/]\.(claude|worktrees)([\\/].*)?$/, '').replace(/[\\/]+$/, '');
const mapLast = (p) => p.split(/[\\/]/).filter(Boolean).pop() || '?';
function mapGroup(s, boss) {
  if (s.mapGroup) return s.mapGroup;
  const root = mapRoot(s.cwd), top = boss ? mapRoot(boss.cwd) : '';
  if (root !== String(s.cwd || '').replace(/[\\/]+$/, '')) return mapLast(root); // a worktree
  if (s.repoTop) return mapLast(s.repoTop);
  if (top && root.toLowerCase().startsWith(top.toLowerCase()) && /[\\/]/.test(root[top.length] || '')) return root.slice(top.length + 1).split(/[\\/]/)[0];
  return mapLast(root);
}

// Places for one board. Everything is relative to its top left corner:
// { w, h, cards: Map id -> { x, y, reports }, frames: [{ x, y, w, h, label }], lines: [{ d, ids }] }.
function mapBoard(list, links) {
  const { W, H, GAP, DROP, PAD, FRAME, LABEL, TRUNK } = MAP;
  const boss = mapManagers(list, links), byId = new Map(list.map((s) => [s.id, s]));
  const kids = (id) => list.filter((s) => boss.get(s.id) === id);
  const cards = new Map(), frames = [], lines = [];

  // A unit is { w, h, ax, draw(x, y), hook(from, x, y) }: ax = where a line from above meets it.
  const grid = (items, cols, top = 0, pad = 0, label) => {
    const rows = Math.ceil(items.length / cols), w = cols * (W + GAP) - GAP + pad * 2, h = rows * (H + GAP) - GAP + pad * 2 + top;
    return { w, h, ax: w / 2, ids: items.map((s) => s.id), draw: (x, y) => {
      if (label) frames.push({ x, y, w, h, label });
      items.forEach((s, i) => cards.set(s.id, { x: x + pad + (i % cols) * (W + GAP), y: y + top + pad + Math.floor(i / cols) * (H + GAP), reports: 0 }));
    } };
  };
  // Sessions without anyone under them: those on the same thing in a frame, when there's more than one thing.
  const leaves = (items, manager) => {
    const groups = new Map();
    for (const s of items) { const k = mapGroup(s, manager); groups.set(k, [...(groups.get(k) || []), s]); }
    const units = [], loose = [];
    for (const [label, g] of groups) {
      if (g.length > 1 && (groups.size > 1 || g.every((s) => s.mapGroup))) units.push(grid(g, Math.min(4, Math.ceil(Math.sqrt(g.length))), LABEL - FRAME / 2, FRAME, label));
      else loose.push(...g);
    }
    return { units, loose };
  };
  // Columns of cards on a line that runs down their left side.
  const columns = (items) => {
    const n = items.length <= 4 ? items.length : Math.min(8, Math.ceil(Math.sqrt(items.length * 1.6)));
    return Array.from({ length: n }, (_, c) => items.filter((_, i) => i % n === c)).filter((col) => col.length).map((col) => {
      if (col.length === 1) return grid(col, 1);
      const u = grid(col, 1);
      return { w: W + TRUNK, h: u.h, ax: 0, draw: (x, y) => u.draw(x + TRUNK, y),
        hook: (from, x, y) => col.forEach((s, i) => lines.push({ d: `${from} H ${x} V ${y + i * (H + GAP) + H / 2} h ${TRUNK}`, ids: [s.id] })) };
    });
  };
  const row = (units) => ({ w: units.reduce((n, u) => n + u.w + GAP, -GAP), h: Math.max(...units.map((u) => u.h)) });
  const tree = (s) => {
    const under = kids(s.id);
    if (!under.length) return grid([s], 1);
    const { units, loose } = leaves(under.filter((k) => !kids(k.id).length), s);
    const all = [...under.filter((k) => kids(k.id).length).map(tree), ...units, ...columns(loose)];
    const r = row(all), first = all[0].ax, last = r.w - all[all.length - 1].w + all[all.length - 1].ax;
    const mid = Math.max(W / 2, Math.min((first + last) / 2, r.w - W / 2)), w = Math.max(W, r.w);
    return { w, h: H + DROP + r.h, ax: mid, ids: [s.id], draw: (x, y) => {
      cards.set(s.id, { x: x + mid - W / 2, y, reports: under.length });
      let ux = x;
      for (const u of all) {
        const from = `M ${x + mid} ${y + H} V ${y + H + DROP / 2}`, uy = y + H + DROP;
        u.draw(ux, uy);
        if (u.hook) u.hook(from, ux, uy); else lines.push({ d: `${from} H ${ux + u.ax} V ${uy}`, ids: u.ids });
        ux += u.w + GAP;
      }
    } };
  };

  const roots = kids(null), alone = roots.filter((s) => !kids(s.id).length);
  const { units, loose } = leaves(alone, null);
  const all = [...roots.filter((s) => kids(s.id).length).map(tree), ...units];
  if (loose.length) all.push(grid(loose, loose.length <= 3 ? loose.length : Math.ceil(Math.sqrt(loose.length * 1.6))));
  if (!all.length) return { w: W + PAD * 2, h: H + PAD * 2, cards, frames, lines, boss };
  const r = row(all);
  let x = PAD;
  for (const u of all) { u.draw(x, PAD); x += u.w + GAP; }
  return { w: r.w + PAD * 2, h: r.h + PAD * 2, cards, frames, lines, boss, group: (id) => mapGroup(byId.get(id), byId.get(boss.get(id))) };
}

// Where the boards go: [{ w, h, pos }] -> [[x, y]]. pos = where the user put it; the others fill rows about
// as wide as `aspect` times their height. A board that grew into another one pushes it down.
function mapPlaces(boxes, aspect = 1.8, gap = 90) {
  const out = boxes.map((b) => (b.pos ? [...b.pos] : null)), free = boxes.filter((b) => !b.pos);
  const area = free.reduce((n, b) => n + (b.w + gap) * (b.h + gap), 0);
  const wide = Math.max(Math.sqrt(area * aspect), ...free.map((b) => b.w));
  let x = 0, y = Math.max(0, ...boxes.map((b) => (b.pos ? b.pos[1] + b.h + gap : 0))), tall = 0;
  boxes.forEach((b, i) => {
    if (b.pos) return;
    if (x && x + b.w > wide) { x = 0; y += tall + gap; tall = 0; }
    out[i] = [x, y]; x += b.w + gap; tall = Math.max(tall, b.h);
  });
  const order = boxes.map((_, i) => i).sort((a, b) => out[a][1] - out[b][1]), done = [];
  for (const i of order) {
    for (let hit = true; hit;) {
      hit = false;
      for (const j of done) {
        const [ax, ay] = out[i], [bx, by] = out[j];
        if (ax < bx + boxes[j].w && bx < ax + boxes[i].w && ay < by + boxes[j].h && by < ay + boxes[i].h) { out[i][1] = by + boxes[j].h + gap; hit = true; }
      }
    }
    done.push(i);
  }
  return out;
}

if (typeof module !== 'undefined') module.exports = { MAP, mapManagers, mapGroup, mapBoard, mapPlaces };

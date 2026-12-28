// Finds file and folder paths in a terminal's text, for the links in app.js (setupLinks). Main says which
// of them exist (src/main/paths.js), so ordinary words with a slash or a dot don't turn into links.
const PATH_STOP = /[<>"|?*\u2500-\u257f\0-\x1f]/;       // never in a path
const PATH_END = /[\s)\]}'`,;=#]/;                      // may end a path, or be part of it ("My notes (2).txt")
const PATH_OPEN = /[\s"'`(\[{<>=,:@|\u2500-\u257f\u2192]/; // what a path can come after
const PATH_LIKE = /^([a-z]:[\\/]|~[\\/]|%\w+%[\\/]|file:\/\/)|[^\\/]*[\\/]|^[^\s\\/]+\.\w{1,10}$/i;
const PATH_ROWS = 12; // how many more rows a path may run on
const PATH_MAX = 400; // characters

// One row as text, with the place of every character: [row, first column, last column].
function pathRow(buf, y) {
  const line = buf.getLine(y);
  if (!line) return null;
  let text = '';
  const cols = [];
  for (let x = 0; x < line.length; x++) {
    const c = line.getCell(x);
    if (!c.getWidth()) continue; // second half of a wide character
    const ch = c.getChars() || ' ';
    for (let i = 0; i < ch.length; i++) cols.push([y, x + 1, x + c.getWidth()]);
    text += ch;
  }
  return { text: text.trimEnd(), cols, wrapped: line.isWrapped };
}

// Text from one spot on, running on into the next rows. Agents break long lines themselves, so the
// terminal doesn't know they belong together. A break is either inside a long word (the row is full) or at
// a space, which is gone from the screen: spaces[n] says to put one back at the n-th break.
function pathRun(row, y, x, width, spaces = []) {
  let s = '';
  const at = [], breaks = [], full = [];
  let sure = Infinity; // up to here it's certainly one text
  for (let r = y; ; r++) {
    const cur = row(r), next = r < y + PATH_ROWS && s.length < PATH_MAX ? row(r + 1) : null;
    for (let i = x; i < cur.text.length; i++) at.push(cur.cols[i]);
    s += cur.text.slice(x);
    if (!next?.text) break;
    const end = cur.text.length ? cur.cols[cur.text.length - 1][2] : 0;
    // (A row with blanks at the edge may have been padded by an agent, or wrapped right after a space.)
    if (next.wrapped && end >= width) { x = 0; continue; }
    const word = /\S+/.exec(next.text)[0].length;
    if (end < width * 0.6 && end + 1 + word < width - 6) break; // the next word would have fit: a new line
    breaks.push(s.length);
    full.push(end >= width - 6);
    if (end < width - 4 || /\.\w{1,5}$/.test(s)) sure = Math.min(sure, s.length);
    if (spaces[breaks.length - 1]) { s += ' '; at.push(at[at.length - 1]); }
    x = next.text.search(/\S/);
  }
  return { s, at, breaks, full, sure };
}
// The likely ways to put a text back together: by how full each row is, a space at every break, and the
// first guess with some breaks the other way: any of them if there are few, else up to two.
// (No spaces at all is what pathRun gives by default.)
function pathGlues(full) {
  const guess = full.map((f) => !f);
  const n = full.length, out = [guess, full.map(() => true)];
  const flip = (...at) => out.push(guess.map((g, k) => (at.includes(k) ? !g : g)));
  if (n <= 5) for (let m = 1; m < 1 << n; m++) out.push(guess.map((g, k) => (m >> k & 1 ? !g : g)));
  else for (let i = 0; i < n; i++) { flip(i); for (let j = i + 1; j < n; j++) flip(i, j); }
  return out;
}

// Everything the text at one spot could be, longest first: [{ text, plain, to, line }].
function pathEnds({ s, at, breaks, sure }) {
  const head = /^file:\/\/\/?([a-z]:)?|^[a-z]:(?=[\\/])/i.exec(s)?.[0].length || 0;
  let stop = head;
  while (stop < s.length && stop < PATH_MAX && s[stop] !== ':' && !PATH_STOP.test(s[stop])) stop++;
  const ends = [];
  let first = true;
  for (let i = Math.max(head, 1); i <= stop && ends.length < 24; i++) {
    if (i < stop && !PATH_END.test(s[i]) && !breaks.includes(i)) continue;
    const text = s.slice(0, i).replace(/[\s.,;:!?\u2026]+$/, '');
    const plain = first && (i === stop || PATH_END.test(s[i]) || i === sure);
    if (plain) { first = false; if (!PATH_LIKE.test(text)) return []; }
    if (!text || (ends.length && ends[ends.length - 1].text === text)) continue;
    const line = /^(?::|#L)(\d+)(:\d+)?/.exec(s.slice(text.length));
    ends.push({ text, plain, to: at[text.length + (line?.[0].length || 0) - 1], line: line ? +line[1] : 0 });
  }
  return ends.reverse();
}

// The paths on one row of a terminal: [{ from: [row, col], to: [row, col], host, path, dir, line }].
async function findPaths(term, id, y) {
  const buf = term.buffer.active, rows = new Map();
  const row = (r) => { if (!rows.has(r)) rows.set(r, r < 0 ? null : pathRow(buf, r)); return rows.get(r); };
  const spots = [];
  for (let r = Math.max(0, y - PATH_ROWS); r <= y; r++) {
    const text = row(r)?.text;
    if (!text) continue;
    for (let x = 0; x < text.length; x++) {
      if (!/[^\s"'`()\[\]{}<>=,:;|\\\u2500-\u257f]/.test(text[x]) || (x && !PATH_OPEN.test(text[x - 1]))) continue;
      if (/^[a-z][\w+.-]*:\/\//i.test(text.slice(x)) && !/^file:/i.test(text.slice(x))) { while (x < text.length && text[x] !== ' ') x++; continue; } // a web link
      const word = /^\S+/.exec(text.slice(x))[0];
      if (x + word.length < text.length && !/[\\/.]/.test(word)) continue; // an ordinary word
      const tight = pathRun(row, r, x, term.cols);
      if (tight.at[tight.at.length - 1][0] < y) continue; // doesn't reach this row
      const ends = pathEnds(tight);
      if (ends.length) for (const g of pathGlues(tight.full)) ends.push(...pathEnds(pathRun(row, r, x, term.cols, g)).map((e) => ({ ...e, plain: false })));
      const seen = new Set();
      const here = ends.filter((e) => e.to[0] >= y && !seen.has(e.text) && seen.add(e.text)).sort((a, b) => b.text.length - a.text.length);
      if (here.length) spots.push({ from: [r, row(r).cols[x][1]], ends: here });
    }
  }
  if (!spots.length) return [];
  const found = await api.paths.check(id, spots.map((s) => s.ends.map(({ text, plain }) => ({ text, plain }))));
  const out = [];
  let last = -1; // a path inside one already found isn't a link of its own
  found.forEach((f, i) => {
    const { from, ends } = spots[i], pos = from[0] * 1e4 + from[1];
    if (!f || pos <= last) return;
    const e = ends[f.i];
    last = e.to[0] * 1e4 + e.to[2];
    out.push({ from, to: [e.to[0], e.to[2]], host: f.host, vpsId: f.vpsId, path: f.path, dir: f.dir, line: e.line });
  });
  return out;
}

// ---------- opening ----------
async function openPathLink(id, p) {
  const say = p.host === 'vps' ? paneNote(id, `Getting ${p.path.split('/').pop()} from the VPS…`) : null;
  const r = await api.paths.open(id, { host: p.host, vpsId: p.vpsId, path: p.path }, p.line).catch((e) => ({ ok: false, error: e.message }));
  say?.remove();
  if (!r.ok) return alert(r.error);
  if (r.vpsDir) showVpsDir(id, r.vpsDir);
}
// A small line at the bottom of a session's terminal while something takes a moment.
function paneNote(id, text) { const n = el('div', 'pane-note', text); terms.get(id)?.pane.append(n); return n; }

// File Explorer can't show a VPS folder: open it in the Files panel if it's in there, else say so.
function showVpsDir(id, dir) {
  const s = sessions.find((x) => x.id === id), root = s?.cwd.replace(/\/$/, '');
  if (s?.host !== 'vps' || (dir !== root && !dir.startsWith(root + '/'))) return alert(`This folder is on the VPS, so File Explorer can't open it:\n${dir}\n\nRight-click it to copy the path.`);
  if (!fxOpen()) { settings.filesOpen = true; api.settings.update({ filesOpen: true }); }
  select(id);
  const st = fxGet(s), rel = dir.slice(root.length + 1);
  rel.split('/').forEach((_, i, a) => { if (rel) st.open.add(a.slice(0, i + 1).join('/')); });
  st.sel = new Set(rel ? [rel] : []);
  fxRefresh().then(() => { fxDraw(); fxTree.querySelector('.fx-row.sel')?.scrollIntoView({ block: 'nearest' }); });
}

function pathMenu(id, p, x, y) {
  const run = (fn) => async () => { const r = await fn().catch((e) => ({ ok: false, error: e.message })); if (!r.ok) alert(r.error); };
  const name = p.path.split(/[\\/]/).filter(Boolean).pop() || p.path;
  const copy = (text) => () => navigator.clipboard.writeText(text).catch((err) => alert(err.message || err));
  textMenu(p.path, [
    ['⧉ Copy path', copy(p.path)],
    [p.dir ? '⧉ Copy folder name' : '⧉ Copy file name', copy(name)],
    [p.dir ? '📂 Open in File Explorer' : '↗ Open', () => openPathLink(id, p)],
    ...(p.host === 'vps' ? [] : [
      ...(p.dir ? [] : [['📂 Show in File Explorer', run(() => api.paths.show(id, p.path))]]),
      ['⌨ Open in VS Code', run(() => api.paths.code(id, p.path, p.line))],
    ]),
  ], x, y);
}

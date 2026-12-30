// To-do panel: what agents need from you (atctl todo) and your own to-dos, one list per board. Instructions
// are Markdown; answers go back to the agent. Data: src/main/todos.js. Uses globals from app.js / pages.js / notifs.js.
const tdPanel = $('#todopanel'), tdBody = el('div', 'td-body');
let todos = [];
let tdBoard = null;            // show only this board (id), or null: all
const tdOpen = new Set();      // to-dos whose instructions are unfolded
const tdDraft = new Map();     // to-do or board id -> text being typed
const tdShowDone = new Set();  // boards whose finished ones are shown

const openTodos = (id) => todos.filter((t) => !t.done && (id === undefined || tdBoardId(t) === id));
// A to-do whose board was deleted goes to the first one.
const tdBoardId = (t) => (boards.some((b) => b.id === t.boardId) ? t.boardId : boards[0]?.id);

function toggleTodos(force, boardId) {
  tdPanel.hidden = force === undefined ? !tdPanel.hidden : !force;
  if (boardId !== undefined) tdBoard = boardId;
  api.settings.update({ todoPanel: !tdPanel.hidden });
  drawTodos();
}
// Small count next to a board's name (sidebar, map).
function todoBadge(b) {
  const list = openTodos(b.id);
  if (!list.length) return [];
  const e = el('span', `badge todo${list.some((t) => t.urgent) ? ' urgent' : ''}`, `☑ ${list.length}`);
  e.title = `${list.length} to-do${list.length > 1 ? 's' : ''} for you on ${b.name}`;
  e.onclick = (ev) => { ev.stopPropagation(); toggleTodos(true, b.id); };
  return [e];
}

// ---------- Markdown, for instructions ----------
// Headings, lists, "- [ ]" steps you can tick, code with a Copy button, links, bold, and attached pictures
// as ![caption](att:N) (atctl fills in the N). Only builds elements: nothing in the text can become HTML.
function tdInline(parent, text) {
  const re = /`([^`]+)`|\*\*(.+?)\*\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>"]*[^\s<>".,;:!?)'\]])/g;
  let at = 0, m;
  while ((m = re.exec(text))) {
    if (m.index > at) parent.append(text.slice(at, m.index));
    if (m[1]) parent.append(el('code', '', m[1]));
    else if (m[2]) tdInline(parent.appendChild(el('b')), m[2]);
    else {
      const url = m[4] || m[5], a = el('a', '', m[3] || url);
      a.href = '#'; a.title = url; a.onclick = (e) => { e.preventDefault(); openLink(url); };
      parent.append(a);
    }
    at = re.lastIndex;
  }
  parent.append(text.slice(at));
  return parent;
}
function tdMarkdown(t, used) {
  const box = el('div', 'td-md'), lines = t.text.split('\n');
  let list = null, para = null, step = 0;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]; let m;
    if ((m = /^\s*(```+|~~~+)/.exec(l))) {
      const code = [], end = m[1];
      while (++i < lines.length && !lines[i].trim().startsWith(end)) code.push(lines[i]);
      const text = code.join('\n'), wrap = el('div', 'td-code'), copy = btn('⧉ Copy', () => navigator.clipboard.writeText(text).then(() => { copy.textContent = 'Copied'; setTimeout(() => { copy.textContent = '⧉ Copy'; }, 1500); }));
      wrap.append(el('pre', '', text), copy);
      box.append(wrap); list = para = null;
    } else if ((m = /^\s*!\[([^\]]*)\]\(att:(\d+)\)\s*$/.exec(l)) && t.files[+m[2]]) {
      used.add(+m[2]); box.append(tdFile(t, +m[2], m[1])); para = null; // a list goes on after it
    } else if ((m = /^(#{1,4})\s+(.*)/.exec(l))) { box.append(tdInline(el('div', 'td-h'), m[2])); list = para = null; }
    else if ((m = /^\s*(?:([-*])|(\d+)[.)])\s+(.*)/.exec(l))) {
      const tag = m[2] ? 'ol' : 'ul';
      if (list?.tagName.toLowerCase() !== tag || list !== box.lastChild) { list = el(tag); if (m[2]) list.start = +m[2]; box.append(list); }
      const li = el('li'), tick = /^\[([ xX])\]\s+(.*)/.exec(m[3]);
      if (tick) {
        const n = step++, c = input('', { type: 'checkbox', checked: t.checks.includes(n) }), lab = el('label');
        c.onchange = () => api.todos.check(t.id, n, c.checked);
        lab.append(c, tdInline(el('span'), tick[2])); li.className = 'td-step'; li.append(lab);
      } else tdInline(li, m[3]);
      list.append(li); para = null;
    } else if (!l.trim()) para = null;
    else {
      const text = l.replace(/!\[([^\]]*)\]\(att:(\d+)\)/g, (_, c) => (c ? `(${c}, below)` : '(picture below)')); // in the middle of a sentence
      if (para) { para.append('\n'); tdInline(para, text); }
      else if (list && /^\s+/.test(l) && list.lastChild) tdInline(list.lastChild.appendChild(el('div')), text.trim());
      else { para = tdInline(el('p'), text); box.append(para); list = null; }
    }
  }
  return box;
}
function tdFile(t, i, caption) {
  const f = t.files[i], fig = el('figure', 'td-file');
  if (f.kind === 'image') {
    const img = el('img'); img.src = f.url; img.alt = caption || f.name; img.title = 'Click to enlarge';
    img.onclick = () => { const d = modal(caption || f.name).closest('dialog'), big = el('img'); d.classList.add('td-big'); big.src = f.url; big.alt = img.alt; big.onclick = () => d.close(); d.querySelector('.modal-body').append(big); };
    fig.append(img);
  } else if (f.kind === 'video') { const v = el('video'); v.src = f.url; v.controls = true; v.preload = 'metadata'; fig.append(v); }
  else fig.append(btn(`📄 ${f.name}`, async () => { const r = await api.todos.file(t.id, i); if (!r.ok) alert(r.error); }, 'Open'));
  if (caption) fig.append(el('figcaption', '', caption));
  return fig;
}

// ---------- the panel ----------
async function tdAct(p, t) {
  try {
    const r = await p;
    if (!r.ok) return alert(r.error);
    if (r.told === false) alert(`"${t.from}" isn't running, so it wasn't told. Your answer is saved: once it runs again it can read it with "atctl todo list".`);
    return r;
  } catch (e) { alert(e.message || e); }
}
function tdCard(t) {
  const c = el('div', `td-card${t.urgent && !t.done ? ' urgent' : ''}${t.done ? ' done' : ''}`), head = el('div', 'td-head'), more = !!(t.text || t.files.length);
  const open = tdOpen.has(t.id);
  const title = el('button', 'td-title', `${more ? (open ? '▾ ' : '▸ ') : ''}${t.title}`);
  title.dataset.key = `t${t.id}`;
  title.setAttribute('aria-expanded', open);
  title.onclick = () => { if (!more) return; if (open) tdOpen.delete(t.id); else tdOpen.add(t.id); drawTodos(); };
  head.append(title, btn('✕', () => tdAct(api.todos.remove(t.id), t), t.done || !t.sid ? 'Delete' : 'Delete without telling the agent'));
  const meta = el('div', 'sub td-meta');
  if (t.urgent && !t.done) meta.append(el('span', 'td-urgent', 'Urgent'), ' ');
  if (t.notice) meta.append('Notice · ');
  if (t.sid) {
    const who = el(t.open ? 'a' : 'span', '', t.from);
    if (t.open) { who.href = '#'; who.title = 'Go to this session'; who.onclick = (e) => { e.preventDefault(); select(t.sid); }; }
    meta.append(who, ' · ');
  }
  meta.append(timeAgo(t.at));
  if (more && !open) { const n = t.files.length; meta.append(` · ${[t.text ? 'instructions' : '', n ? `${n} file${n > 1 ? 's' : ''}` : ''].filter(Boolean).join(', ')}`); }
  c.append(head, meta);
  if (open) {
    const used = new Set();
    c.append(tdMarkdown(t, used));
    t.files.forEach((f, i) => { if (!used.has(i)) c.append(tdFile(t, i, f.kind === 'file' ? '' : f.name)); });
  }
  for (const a of t.answers || []) c.append(el('div', 'td-answer', `You: ${[a.option, a.note].filter(Boolean).join(' · ')}`));
  if (t.done) {
    const row = el('div', 'td-row'); row.append(el('span', 'sub grow', `${t.done.by === 'agent' ? 'Taken back by the agent' : 'Done'} ${timeAgo(t.done.at)}`), btn('Reopen', () => tdAct(api.todos.reopen(t.id), t)));
    c.append(row);
    return c;
  }
  const answer = (o) => tdAct(api.todos.answer(t.id, { note: tdDraft.get(t.id), ...o }), t).then((r) => { if (r) { tdDraft.delete(t.id); drawTodos(); } });
  if (t.options.length) { const row = el('div', 'td-row td-options'); for (const o of t.options) row.append(btn(o, () => answer({ option: o, done: true }), 'Answer with this')); c.append(row); }
  const row = el('div', 'td-row');
  if (t.sid) {
    const reply = el('textarea'); reply.rows = 1; reply.value = tdDraft.get(t.id) || ''; reply.placeholder = 'Reply (optional)'; reply.dataset.key = `r${t.id}`; reply.setAttribute('aria-label', `Reply to ${t.title}`);
    const send = btn('Reply', () => answer({}), 'Send this to the agent and keep the to-do open (Enter)');
    send.disabled = !reply.value.trim();
    reply.oninput = () => { tdDraft.set(t.id, reply.value); send.disabled = !reply.value.trim(); };
    reply.onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); if (reply.value.trim()) answer({}); } };
    row.append(reply, send);
  } else row.append(el('span', 'grow'));
  const ok = btn(t.notice ? 'Dismiss' : '✓ Done', () => answer({ done: true }), t.sid && !t.notice ? 'Tick it off and tell the agent' : 'Tick it off');
  ok.classList.add('td-done');
  row.append(ok);
  c.append(row);
  return c;
}
function tdSection(b) {
  const box = el('section', 'td-board'), list = todos.filter((t) => tdBoardId(t) === b.id);
  const now = list.filter((t) => !t.done).sort((x, y) => (y.urgent - x.urgent) || (x.notice - y.notice) || (y.at - x.at)), past = list.filter((t) => t.done).sort((x, y) => y.done.at - x.done.at);
  const head = el('div', 'td-bhead'); head.append(el('b', '', b.name), el('span', 'sub', now.length ? `${now.length} open` : 'nothing open'));
  box.append(head, ...now.map(tdCard));
  const add = input(tdDraft.get(b.id) || '', { type: 'text', placeholder: '+ Add your own' });
  add.className = 'td-add'; add.dataset.key = `a${b.id}`; add.setAttribute('aria-label', `Add a to-do to ${b.name}`);
  add.oninput = () => tdDraft.set(b.id, add.value);
  add.onkeydown = async (e) => { if (e.key !== 'Enter' || !add.value.trim()) return; const title = add.value; tdDraft.delete(b.id); add.value = ''; await tdAct(api.todos.add({ title, boardId: b.id }), {}); };
  box.append(add);
  if (past.length) {
    const shown = tdShowDone.has(b.id), row = el('div', 'td-row');
    row.append(btn(`${shown ? '▾' : '▸'} Done (${past.length})`, () => { if (shown) tdShowDone.delete(b.id); else tdShowDone.add(b.id); drawTodos(); }), el('span', 'grow'));
    if (shown) row.append(btn('Clear', () => tdAct(api.todos.clearDone(past.map((t) => t.id)), {}), 'Delete the finished ones'));
    row.classList.add('td-past');
    box.append(row, ...(shown ? past.map(tdCard) : []));
  }
  return box;
}
function drawTodos() {
  const n = openTodos().length, b = $('#btn-todos');
  b.textContent = `☑ To-do${n ? ` (${n})` : ''}`;
  b.classList.toggle('has', n > 0);
  if (tdPanel.hidden) return;
  if (tdBoard && !boards.some((x) => x.id === tdBoard)) tdBoard = null;
  // Redrawing keeps the place, and what you're typing in.
  const f = tdPanel.contains(document.activeElement) ? document.activeElement : null, key = f?.dataset.key, sel = f && 'selectionStart' in f ? [f.selectionStart, f.selectionEnd] : null, top = tdBody.scrollTop;
  const pick = el('select');
  for (const [v, t] of [['', 'All boards'], ...boards.map((x) => [x.id, x.name])]) { const o = el('option', '', t); o.value = v; pick.append(o); }
  pick.value = tdBoard || ''; pick.dataset.key = 'pick'; pick.setAttribute('aria-label', 'Board');
  pick.onchange = () => { tdBoard = pick.value || null; drawTodos(); };
  const head = el('div', 'gp-head'); head.append(el('b', 'grow', 'To-do'), pick, btn('✕', () => toggleTodos(false), 'Close (Ctrl+Shift+D)'));
  tdBody.replaceChildren(...boards.filter((x) => !tdBoard || x.id === tdBoard).map(tdSection));
  if (!todos.length) tdBody.append(note('Agents post here when they need something from you: a decision, a login, a check. Sessions started before this feature don\'t know about it yet: restart them, or tell them to run "atctl todo".'));
  tdPanel.replaceChildren(head, tdBody);
  tdBody.scrollTop = top;
  const again = key && [...tdPanel.querySelectorAll('[data-key]')].find((x) => x.dataset.key === key);
  if (again) { again.focus({ preventScroll: true }); if (sel?.[0] != null) again.setSelectionRange(...sel); }
}

let tdShape = ''; // names and boards on screen, so the many status updates don't redraw the panel
afterRender.push(() => {
  if (!boards.length) return; // still starting
  const now = JSON.stringify([boards.map((b) => [b.id, b.name, b.ids]), sessions.map((s) => [s.id, s.name])]);
  if (now === tdShape) return;
  const first = !tdShape; tdShape = now;
  if (first) { if (settings.todoPanel) toggleTodos(true); return drawTodos(); }
  api.todos.list().then((l) => { todos = l; drawTodos(); }); // where a session is decides which board its to-dos are on
});
api.onTodos((l) => { todos = l; drawTodos(); renderList(); });
api.todos.list().then((l) => { todos = l; drawTodos(); renderList(); });
api.onOpenTodo((id) => { const t = todos.find((x) => x.id === id); if (!t) return; tdOpen.add(id); toggleTodos(true, null); [...tdPanel.querySelectorAll('.td-title')].find((x) => x.dataset.key === `t${id}`)?.scrollIntoView({ block: 'center' }); });
$('#btn-todos').onclick = () => toggleTodos();

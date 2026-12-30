// Agent flow: a board that shows which session messaged which, live and as a replay. The record comes
// from src/main/flow.js. Uses globals from app.js / pages.js.
//
// Messages are grouped into runs (30 minutes of silence ends one). A replay isn't in real time: the wait
// between two messages is squeezed to about 1-2.5 s, so an hour of work plays in a minute or two.
// "pos" is the place in the replay, in seconds; realAt() turns it back into the clock time.
const FL_GAP = 30 * 60000, FL_FLY = 1.1, FL_HOLD = 2.6, FL_TAIL = 3.2;
const FL_KIND = {
  user: { color: '#eeeeee', label: 'you' },
  send: { color: '#d97757', label: 'message' },
  reply: { color: '#3fb950', label: 'answer read' },
  spawn: { color: '#c678dd', label: 'started' },
  run: { color: '#e3b341', label: 'command' },
  team: { color: '#56b6c2', label: 'team' },
  close: { color: '#888888', label: 'closed' },
};
const FL_STATUS = { working: '#4ea1ff', starting: '#4ea1ff', reconnecting: '#4ea1ff', needs: '#f0883e', done: '#3fb950', idle: '#3fb950', error: '#f85149' };
const FL_AGENT = { claude: 'Claude', codex: 'Codex', powershell: 'PowerShell', cmd: 'cmd', bash: 'bash', team: 'teammate', user: '' };

function flRuns(events) {
  const runs = [];
  for (const m of events) {
    if (m.k === 'status' || m.k === 'name') continue;
    const last = runs[runs.length - 1];
    if (last && m.t - last.msgs[last.msgs.length - 1].t < FL_GAP) last.msgs.push(m); else runs.push({ msgs: [m] });
  }
  runs.forEach((r, i) => {
    r.start = r.msgs[0].t; r.end = r.msgs[r.msgs.length - 1].t;
    r.until = runs[i + 1] ? r.end + FL_GAP : Infinity; // statuses up to here belong to it
    r.nodes = new Map(); // id -> { ...node, first (message index), count }
    r.at = [];           // when each message leaves, in replay seconds
    let pos = 0.6, burst = new Set();
    r.msgs.forEach((m, j) => {
      const prev = r.msgs[j - 1];
      if (prev) {
        // The same sender writing to several sessions at once: they fly together.
        const together = m.from.id === prev.from.id && m.t - prev.t < 2000 && !burst.has(m.to.id);
        if (!together) burst = new Set();
        pos += together ? 0.15 : Math.min(2.5, Math.max(0.9, (m.t - prev.t) / 30000));
      }
      burst.add(m.to.id);
      r.at.push(pos);
      for (const n of [m.from, m.to]) {
        const had = r.nodes.get(n.id);
        r.nodes.set(n.id, { ...n, first: had ? had.first : j, count: (had?.count || 0) + 1 });
      }
    });
    r.length = pos + FL_TAIL;
  });
  return runs;
}

// Index of the last item with key(item) <= x, or -1.
function flLast(list, x, key = (v) => v) {
  let lo = 0, hi = list.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (key(list[mid]) <= x) lo = mid + 1; else hi = mid; }
  return lo - 1;
}
function flRealAt(run, pos) {
  if (pos >= run.length) return run.until;
  const i = flLast(run.at, pos);
  if (i < 0) return run.start - 1;
  const next = run.at[i + 1] ?? run.length, tn = run.msgs[i + 1]?.t ?? Math.min(run.until, run.end + 60000);
  return run.msgs[i].t + (tn - run.msgs[i].t) * ((pos - run.at[i]) / (next - run.at[i]));
}

// Places for the cards, 0..1 in both directions: in a ring, with a coordinator (someone who is part of
// most messages) in the middle.
function flLayout(run) {
  const ids = [...run.nodes.keys()], out = new Map();
  if (ids.length === 1) return out.set(ids[0], [0.5, 0.5]);
  const top = [...run.nodes.values()].sort((a, b) => b.count - a.count)[0];
  const ring = ids.length >= 4 && top.count >= run.msgs.length * 0.6 ? ids.filter((id) => id !== top.id) : ids;
  if (ring !== ids) out.set(top.id, [0.5, 0.5]);
  const from = ring.length === 2 ? Math.PI : -Math.PI / 2;
  ring.forEach((id, i) => { const a = from + (i / ring.length) * Math.PI * 2; out.set(id, [0.5 + Math.cos(a) / 2, 0.5 + Math.sin(a) / 2]); });
  return out;
}

let flowView = null; // the open board
api.onFlow((ev) => flowView?.add(ev));
let flowNames = ''; // open sessions show their current name: redraw when one changes
afterRender.push(() => {
  const now = sessions.map((s) => `${s.id} ${s.name}`).join('\n');
  if (now !== flowNames) { flowNames = now; flowView?.renamed?.(); }
});

async function openFlow() {
  const body = modal('Agent flow'), dlg = body.closest('dialog');
  dlg.classList.add('flow-dlg');
  let events = [], runs = [], run = null, statuses = new Map(), names = new Map(), layout = new Map();
  let pos = 0, playing = false, live = true, dirty = true, curRow = -2;
  const place = new Map(); // id -> [x, y] on screen, eased towards its place in the layout

  // ----- controls -----
  const pick = el('select'); pick.title = 'Which stretch of activity to show';
  const liveBtn = btn('● Live', () => goLive(), 'Show messages as they happen');
  const text = input('', { type: 'checkbox', checked: settings.flowText !== false });
  const textLabel = el('label', 'inline'); textLabel.append(text, ' Show message text');
  textLabel.title = 'Turn off to show or record the board without what the messages say';
  const clear = btn('Clear history', async () => {
    if (!confirm('Delete the whole record of messages between sessions? The sessions themselves are not affected, but the Map layout works out who manages whom from this record.')) return;
    await api.flow.clear();
    mapLinks = null; drawMap();
    events = []; statuses = new Map(); names = new Map(); rebuild(); goLive();
  });
  const top = el('div', 'flow-bar'); top.append(pick, liveBtn, textLabel, el('span', 'grow'), clear);
  const canvas = el('canvas'), stage = el('div', 'flow-stage'), empty = el('div', 'flow-empty');
  empty.append(el('div', '', 'No messages between sessions yet.'), el('div', 'sub', 'They show up here when an agent uses atctl (send, reply, spawn, run) or you use Broadcast.'));
  stage.append(canvas, empty);
  const log = el('div', 'flow-log'), mid = el('div', 'flow-mid'); mid.append(stage, log);
  const play = btn('▶', () => toggle(), 'Play / pause (Space)'); play.classList.add('flow-play');
  const seek = input(0, { type: 'range', min: 0, max: 1, step: 0.01 }); seek.className = 'grow';
  seek.setAttribute('aria-label', 'Position in the replay');
  const clock = el('span', 'flow-clock');
  const speed = el('select'); speed.title = 'Replay speed';
  for (const v of [0.5, 1, 2, 4]) { const o = el('option', '', `${v}×`); o.value = v; o.selected = v === 1; speed.append(o); }
  const bottom = el('div', 'flow-bar'); bottom.append(play, seek, clock, speed);
  const legend = el('div', 'flow-legend sub');
  body.append(top, mid, bottom, legend);

  // ----- data -----
  function addStatus(ev) { if (!statuses.has(ev.id)) statuses.set(ev.id, []); statuses.get(ev.id).push(ev); }
  function rebuild() {
    runs = flRuns(events);
    pick.textContent = '';
    [...runs].reverse().forEach((r) => {
      const d = new Date(r.start), hm = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      const o = el('option', '', `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${hm(r.start)} – ${hm(r.end)} · ${r.nodes.size - r.nodes.has('user')} sessions · ${r.msgs.length} message${r.msgs.length === 1 ? '' : 's'}`);
      o.value = r.start; pick.append(o);
    });
    pick.disabled = !runs.length;
  }
  function show(r) {
    if (r?.start !== run?.start) place.clear();
    run = r; layout = r ? flLayout(r) : new Map();
    empty.hidden = !!r; mid.classList.toggle('none', !r);
    if (r) pick.value = r.start;
    seek.max = r ? r.length : 1; seek.disabled = play.disabled = !r;
    legend.textContent = '';
    for (const [k, v] of Object.entries(FL_KIND)) {
      if (!r?.msgs.some((m) => m.k === k)) continue;
      const i = el('i'); i.style.background = v.color; legend.append(i, v.label);
    }
    drawLog(); dirty = true;
  }
  function add(ev) {
    events.push(ev);
    if (ev.k === 'status') { addStatus(ev); dirty = true; return; }
    if (ev.k === 'name') { names.set(ev.id, ev.name); return; } // the session list brings it right after (renamed)
    const start = run?.start, wasLive = live;
    rebuild();
    // Live: carry on from the message that just came in. Otherwise stay where the user is.
    show(wasLive ? runs[runs.length - 1] : runs.find((r) => r.start === start) || null);
    if (!wasLive || !run) return;
    pos = start === run.start ? Math.min(pos, run.at[run.at.length - 1]) : 0;
    playing = true;
  }
  function goLive() { live = true; playing = false; show(runs[runs.length - 1] || null); pos = run ? run.length : 0; dirty = true; }
  function toggle() {
    if (!run) return;
    if (pos >= run.length) { pos = 0; playing = true; live = false; }
    else { playing = !playing; if (!playing) live = false; }
    dirty = true;
  }
  function jump(p) { pos = p; live = false; dirty = true; }

  // ----- list of messages -----
  const nameOf = (n) => sessions.find((s) => s.id === n.id)?.name || names.get(n.id) || run.nodes.get(n.id)?.name || n.name; // a renamed session shows its new name
  function drawLog() {
    log.textContent = ''; curRow = -2;
    run?.msgs.forEach((m, i) => {
      const row = el('div', 'flow-row'), head = el('div', 'flow-who'), dot = el('i');
      dot.style.background = FL_KIND[m.k]?.color; dot.title = FL_KIND[m.k]?.label || m.k;
      head.append(dot, el('b', '', nameOf(m.from)), ' → ', el('b', '', nameOf(m.to)), el('span', 'sub', new Date(m.t).toLocaleTimeString()));
      row.append(head);
      if (m.text && text.checked) { row.append(el('div', 'flow-text', m.text)); row.title = m.text.slice(0, 1500); }
      row.onclick = () => { jump(run.at[i]); playing = true; };
      log.append(row);
    });
  }
  function markRow(i) {
    if (i === curRow) return;
    log.children[curRow]?.classList.remove('on');
    curRow = i;
    const row = log.children[i];
    if (!row) { log.scrollTop = 0; return; }
    row.classList.add('on');
    if (row.offsetTop < log.scrollTop || row.offsetTop + row.offsetHeight > log.scrollTop + log.clientHeight) log.scrollTop = row.offsetTop - log.clientHeight / 2;
  }

  // ----- drawing -----
  const c = canvas.getContext('2d');
  const FONT = '"Segoe UI", sans-serif';
  let W = 0, H = 0;
  const size = new ResizeObserver(() => {
    W = stage.clientWidth; H = stage.clientHeight;
    canvas.width = W * devicePixelRatio; canvas.height = H * devicePixelRatio;
    place.clear(); dirty = true;
  });
  size.observe(stage);
  const fit = (s, w) => { // cut to a width with "…"
    if (c.measureText(s).width <= w) return s;
    let lo = 0, hi = s.length;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (c.measureText(s.slice(0, m) + '…').width <= w) lo = m; else hi = m - 1; }
    return s.slice(0, lo) + '…';
  };
  function wrap(s, w, max) {
    const lines = [], words = s.replace(/\s+/g, ' ').trim().slice(0, 400).split(' ');
    let line = '';
    for (let i = 0; i < words.length; i++) {
      const next = line ? `${line} ${words[i]}` : words[i];
      if (!line || c.measureText(next).width <= w) { line = next; continue; }
      if (lines.length === max - 1) { line = fit(words.slice(i - line.split(' ').length).join(' '), w); break; }
      lines.push(fit(line, w)); line = words[i];
    }
    if (line) lines.push(fit(line, w));
    return lines;
  }
  const box = (x, y, w, h, r) => { c.beginPath(); c.roundRect(x, y, w, h, r); };
  // Both directions between two cards bend to their own side, so they don't cover each other.
  const bend = (a, b) => { const dx = b[0] - a[0], dy = b[1] - a[1]; return [(a[0] + b[0]) / 2 - dy * 0.12, (a[1] + b[1]) / 2 + dx * 0.12]; };
  const along = (a, k, b, t) => [0, 1].map((i) => (1 - t) ** 2 * a[i] + 2 * (1 - t) * t * k[i] + t * t * b[i]);
  const ease = (t) => (t < 0.5 ? 2 * t * t : 1 - (2 - 2 * t) ** 2 / 2);

  function draw() {
    c.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
    c.clearRect(0, 0, W, H);
    if (!run) return false;
    let moving = false;
    const cw = Math.min(run.nodes.size > 14 ? 150 : 204, W / 3.4), ch = 48;
    const real = flRealAt(run, pos), cur = flLast(run.at, pos);
    for (const [id, [fx, fy]] of layout) {
      const to = [cw / 2 + 16 + fx * (W - cw - 32), ch / 2 + 40 + fy * (H - ch - 60)], at = place.get(id);
      if (!at) { place.set(id, to); continue; }
      for (const i of [0, 1]) { at[i] += (to[i] - at[i]) * 0.15; if (Math.abs(to[i] - at[i]) > 0.5) moving = true; else at[i] = to[i]; }
    }

    // Lines between sessions that have talked so far: thicker with more messages, bright right after one.
    const pairs = new Map();
    for (let i = 0; i <= cur; i++) {
      const m = run.msgs[i], key = `${m.from.id}>${m.to.id}`, p = pairs.get(key) || { m, n: 0 };
      p.n++; p.at = run.at[i]; p.k = m.k; pairs.set(key, p);
    }
    for (const p of pairs.values()) {
      const a = place.get(p.m.from.id), b = place.get(p.m.to.id), k = bend(a, b);
      const hot = Math.max(0, 1 - (pos - p.at) / FL_HOLD);
      c.beginPath(); c.moveTo(...a); c.quadraticCurveTo(...k, ...b);
      c.lineWidth = Math.min(5, 1 + Math.log2(p.n) * 0.8) + hot;
      c.strokeStyle = hot ? FL_KIND[p.k]?.color || '#888' : '#5a5a5a'; c.globalAlpha = 0.45 + hot * 0.35;
      c.stroke();
    }
    c.globalAlpha = 1;

    // Messages on their way.
    const landed = new Map(), bubbles = new Map(), sent = new Map(); // sent: when each session last sent something
    for (let i = cur; i >= 0 && pos - run.at[i] < FL_FLY + FL_HOLD; i--) {
      const m = run.msgs[i], age = pos - run.at[i], color = FL_KIND[m.k]?.color || '#888';
      const a = place.get(m.from.id), b = place.get(m.to.id), k = bend(a, b), t = Math.min(1, age / FL_FLY);
      if (t < 1) {
        for (let j = 10; j >= 0; j--) { // the dot and its tail
          const [x, y] = along(a, k, b, ease(Math.max(0, t - j * 0.018)));
          c.beginPath(); c.arc(x, y, 6 - j * 0.45, 0, 7); c.fillStyle = color; c.globalAlpha = j ? 0.35 * (1 - j / 11) : 1; c.fill();
        }
        c.globalAlpha = 1;
      } else landed.set(m.to.id, Math.max(landed.get(m.to.id) || 0, 1 - (age - FL_FLY) / 0.9));
      if (text.checked && m.text && !bubbles.has(m.to.id)) bubbles.set(m.to.id, { m, age, color, at: along(a, k, b, ease(t)), b, moved: sent.get(m.to.id) });
      if (!sent.has(m.from.id)) sent.set(m.from.id, run.at[i]);
    }

    // Sessions.
    const closed = new Set();
    for (let i = 0; i <= cur; i++) { const m = run.msgs[i]; if (m.k === 'close') closed.add(m.to.id); else closed.delete(m.to.id); }
    for (const [id, n] of run.nodes) {
      const seen = pos - run.at[n.first];
      if (seen < 0) continue;
      const [x, y] = place.get(id), list = statuses.get(id) || [], st = closed.has(id) ? 'closed' : list[flLast(list, real, (e) => e.t)]?.s;
      const sc = Math.min(1, 0.85 + seen * 0.5), glow = landed.get(id) || 0;
      c.save(); c.translate(x, y); c.scale(sc, sc);
      c.globalAlpha = Math.min(1, 0.2 + seen * 3);
      box(-cw / 2, -ch / 2, cw, ch, 9);
      c.fillStyle = '#1d1d1d'; c.fill();
      if (st === 'closed') c.globalAlpha *= 0.45;
      if (glow > 0) { c.shadowColor = '#d97757'; c.shadowBlur = 26 * glow; }
      c.lineWidth = glow > 0 ? 2 : 1.2; c.strokeStyle = glow > 0 ? '#d97757' : st === 'needs' ? '#f0883e' : '#444'; c.stroke();
      c.shadowBlur = 0;
      const dot = id !== 'user' && n.agent !== 'team';
      if (dot) {
        const busy = st === 'working' && playing;
        c.beginPath(); c.arc(-cw / 2 + 15, -7, 4.5, 0, 7); c.fillStyle = FL_STATUS[st] || '#666';
        const al = c.globalAlpha; if (busy) c.globalAlpha = al * (0.65 + 0.35 * Math.cos(pos * 5));
        c.fill(); c.globalAlpha = al;
      }
      const left = -cw / 2 + (dot ? 26 : 13), w = cw / 2 - 10 - left;
      const sub = [FL_AGENT[n.agent] ?? n.agent, n.host === 'vps' ? n.vps || 'VPS' : '', n.dir].filter(Boolean).join(' · ');
      c.textBaseline = 'middle';
      c.font = `600 13px ${FONT}`; c.fillStyle = '#eee'; c.fillText(fit(nameOf(n), w), left, sub ? -7 : 0);
      c.font = `11px ${FONT}`; c.fillStyle = '#8b8b8b'; if (sub) c.fillText(fit(sub, w), left, 11);
      c.restore();
    }

    // What the messages say: the newest one per receiver, next to the dot and then above the card.
    c.font = `12px ${FONT}`; c.textBaseline = 'middle';
    for (const { m, age, color, at, b, moved } of [...bubbles.values()].reverse()) {
      const lines = wrap(m.text, 220, 3), bw = Math.max(...lines.map((l) => c.measureText(l).width)) + 20, bh = lines.length * 16 + 12;
      const near = Math.min(1, age / FL_FLY) ** 3; // glides from beside the dot to above (or below) the card
      const over = b[1] - ch / 2 - bh - 8 >= 4 ? b[1] - ch / 2 - bh - 8 : b[1] + ch / 2 + 8;
      const x = Math.min(W - bw - 6, Math.max(6, (at[0] + 14) * (1 - near) + (b[0] - bw / 2) * near));
      const y = Math.min(H - bh - 6, Math.max(6, (at[1] - bh - 10) * (1 - near) + over * near));
      // Appears once the dot has left the sender's card; goes when the receiver sends something itself.
      c.globalAlpha = Math.max(0, Math.min(1, (age - 0.3) * 5, (FL_FLY + FL_HOLD - age) * 2, moved == null ? 1 : 1 - (pos - moved) * 3));
      box(x, y, bw, bh, 7); c.fillStyle = '#262626f2'; c.fill(); c.lineWidth = 1; c.strokeStyle = color; c.stroke();
      c.fillStyle = '#ddd'; lines.forEach((l, i) => c.fillText(l, x + 10, y + 14 + i * 16));
    }
    c.globalAlpha = 1;
    return moving;
  }

  let before = performance.now();
  function frame(now) {
    if (!dlg.isConnected) return;
    const dt = Math.min(0.1, (now - before) / 1000); before = now;
    if (run && playing) {
      // Live, several messages can come in faster than they play: hurry then.
      pos += dt * (live ? Math.max(1, (run.length - pos) / 4) : +speed.value);
      if (pos >= run.length) { pos = run.length; playing = false; }
      dirty = true;
    }
    if (dirty) {
      dirty = draw();
      const end = run && pos >= run.length, cur = run ? flLast(run.at, pos) : -1;
      seek.value = pos;
      play.textContent = playing ? '⏸' : end ? '↻' : '▶'; play.title = `${playing ? 'Pause' : end ? 'Replay from the start' : 'Play'} (Space)`;
      clock.textContent = run ? new Date(Math.min(run.end, Math.max(run.start, flRealAt(run, pos)))).toLocaleTimeString() : '';
      liveBtn.classList.toggle('on', live);
      markRow(cur);
    }
    requestAnimationFrame(frame);
  }

  // ----- wiring -----
  pick.onchange = () => { live = false; show(runs.find((r) => r.start === +pick.value) || null); pos = 0; playing = true; };
  seek.oninput = () => { jump(+seek.value); playing = false; };
  text.onchange = async () => { drawLog(); dirty = true; settings = await api.settings.update({ flowText: text.checked }); };
  dlg.addEventListener('keydown', (e) => {
    if (e.key !== ' ' || /^(BUTTON|SELECT)$/.test(e.target.tagName) || e.target.type === 'checkbox') return;
    e.preventDefault(); toggle();
  });
  dlg.addEventListener('close', () => { size.disconnect(); if (flowView === view) flowView = null; });

  // Events that come in while the record loads are in the file too, or arrive here: keep each once.
  const early = [], view = flowView = { add: (ev) => early.push(ev) };
  events = await api.flow.load();
  const have = new Set(events.slice(-200).map((e) => JSON.stringify(e)));
  events.push(...early.filter((e) => !have.has(JSON.stringify(e))));
  for (const e of events) if (e.k === 'status') addStatus(e); else if (e.k === 'name') names.set(e.id, e.name);
  view.add = add;
  view.renamed = () => { if (run) drawLog(); dirty = true; };
  rebuild(); goLive();
  requestAnimationFrame(frame);
}
document.getElementById('btn-flow').onclick = openFlow;

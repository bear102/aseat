// Notification panel (like cmux): every "needs you" / "done" / "error" with time, newest first.
// Ctrl+Shift+I opens it, Ctrl+Shift+U jumps to the newest unread. Uses globals from app.js / pages.js.
let notifList = [];
api.notifs.list().then((l) => { notifList = l; if (typeof drawStatusBar === 'function') drawStatusBar(); }); // usage.js loads later and draws it then
api.onNotifs((l) => { notifList = l; drawStatusBar(); if (notifPanel?.isConnected) drawNotifPanel(); });

const unreadNotifs = () => notifList.filter((n) => !n.read);
let notifPanel = null;

function timeAgo(t) {
  const m = Math.round((Date.now() - t) / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  if (m < 1440) return `${Math.floor(m / 60)}h ${m % 60}m ago`;
  return new Date(t).toLocaleString();
}

function openNotif(n) {
  api.notifs.read(n.n);
  if (n.todo && todos.some((t) => t.id === n.todo)) { tdOpen.add(n.todo); toggleTodos(true, null); }
  else if (sessions.some((s) => s.id === n.sid)) select(n.sid);
  notifPanel?.closest('dialog')?.close();
}

function jumpUnread() {
  const n = unreadNotifs()[0];
  if (n) openNotif(n);
}

function drawNotifPanel() {
  const b = notifPanel;
  b.textContent = '';
  const bar = el('div', 'row-item');
  bar.append(el('span', 'grow sub', `${unreadNotifs().length} unread · Ctrl+Shift+U jumps to the newest`),
    btn('Mark all read', () => api.notifs.read(null)), btn('Clear', () => api.notifs.clear()));
  b.append(bar);
  if (!notifList.length) { b.append(note('Nothing yet. Sessions show up here when they need you or finish.')); return; }
  for (const n of notifList.slice(0, 100)) {
    const row = el('div', `row-item notif s-${n.status}${n.read ? '' : ' unread'}`);
    const info = el('div', 'grow');
    const label = { needs: 'needs you', done: 'done', error: 'error', todo: 'to-do for you', notice: 'notice' }[n.status] || n.status;
    info.append(el('div', '', `${sessions.find((s) => s.id === n.sid)?.name || n.name} · ${label}`), el('div', 'sub', `${timeAgo(n.at)}${n.detail ? ' · ' + n.detail : ''}`));
    row.append(el('span', 'dot'), info);
    if (!sessions.some((s) => s.id === n.sid)) row.append(el('span', 'sub', '(removed)'));
    row.onclick = () => openNotif(n);
    b.append(row);
  }
}

function openNotifPanel() {
  notifPanel = modal('Notifications');
  drawNotifPanel();
}

// Sound chime for alerts (main decides when; settings.chime turns it off). Synthesized, no audio file:
// "needs you" rises (two notes), "done" is one soft note.
let chimeCtx = null;
function playChime(status = 'done') {
  try {
    chimeCtx ||= new AudioContext();
    if (chimeCtx.state === 'suspended') chimeCtx.resume();
    const t0 = chimeCtx.currentTime + 0.02;
    const notes = status === 'needs' ? [[659.25, 0], [987.77, 0.14]] : [[783.99, 0]];
    for (const [freq, at] of notes) {
      const o = chimeCtx.createOscillator(), g = chimeCtx.createGain();
      o.type = 'sine'; o.frequency.value = freq;
      g.gain.setValueAtTime(0, t0 + at);
      g.gain.linearRampToValueAtTime(0.25, t0 + at + 0.01);
      g.gain.exponentialRampToValueAtTime(0.001, t0 + at + 0.9);
      o.connect(g).connect(chimeCtx.destination);
      o.start(t0 + at); o.stop(t0 + at + 0.95);
    }
  } catch (e) { console.warn('chime failed', e); }
}
api.onChime((status) => playChime(status));

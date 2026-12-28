// Broadcast (Ctrl+Shift+B): type a message once and send it to several sessions.
// Uses globals from app.js / pages.js.
function openBroadcast() {
  const b = modal('Broadcast to sessions', false);
  const running = sessions.filter((s) => s.running);
  if (!running.length) { b.append(note('No running sessions.')); return; }
  const boxes = [];
  const list = el('div', 'rows');
  for (const s of running) {
    const cb = input('', { type: 'checkbox', checked: !['powershell', 'cmd', 'bash'].includes(s.agent) });
    const l = el('label', 'inline');
    l.append(cb, ` ${s.name}`, el('span', 'sub', ` · ${s.status}${s.host === 'vps' ? ` · ${vpsName(s)}` : ''}`));
    boxes.push([cb, s]);
    list.append(l);
  }
  const all = btn('All', () => boxes.forEach(([c]) => (c.checked = true)));
  const agents = btn('Agents only', () => boxes.forEach(([c, s]) => (c.checked = !['powershell', 'cmd', 'bash'].includes(s.agent))));
  const none = btn('None', () => boxes.forEach(([c]) => (c.checked = false)));
  const pick = el('div', 'row-item'); pick.append(all, agents, none);
  const text = el('textarea');
  Object.assign(text, { rows: 4, placeholder: 'e.g. commit your work', style: 'width:100%;background:#111;color:#ddd;border:1px solid #3a3a3a;border-radius:4px;padding:6px;font:13px Segoe UI' });
  const enter = input('', { type: 'checkbox', checked: true });
  const el2 = el('label', 'inline'); el2.append(enter, ' Press Enter after sending');
  const out = note('');
  const send = btn('Send', () => {
    const msg = text.value.trim();
    const targets = boxes.filter(([c]) => c.checked).map(([, s]) => s);
    if (!msg || !targets.length) { out.textContent = 'Write a message and pick at least one session.'; return; }
    for (const s of targets) {
      api.session.submit(s.id, msg, enter.checked); // main holds it while the session is asking something
    }
    b.closest('dialog').close();
  });
  text.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.ctrlKey) send.click(); });
  const m = el('menu'); m.append(el('span', 'sub grow', 'Ctrl+Enter sends'), send);
  b.append(pick, list, el('h4', '', 'Message'), text, el2, out, m);
  setTimeout(() => text.focus(), 0);
}
document.getElementById('btn-broadcast').onclick = openBroadcast;

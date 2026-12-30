// History of closed sessions (src/main/history.js): resume one, or copy the command that does.
// Uses globals from app.js / pages.js / notifs.js.
const HISTORY_SHOWN = 100;
let historyPanel = null; // { list, filter } while it's open
let historySeq = 0;

function openHistory() {
  if (historyPanel?.list.isConnected) return;
  const b = modal('Closed sessions');
  const filter = input('', { type: 'text', placeholder: 'Filter by name, folder or task' });
  const bar = el('div', 'row-item'), list = el('div');
  bar.append(filter, btn('Clear all', async () => {
    if (confirm('Clear the list of closed sessions? The conversations themselves are not deleted.')) await api.history.clear();
  }));
  b.append(bar, list);
  filter.oninput = () => drawHistory();
  historyPanel = { list, filter };
  drawHistory();
  filter.focus();
}

async function drawHistory() {
  const { list, filter } = historyPanel, seq = ++historySeq;
  const all = await api.history.list();
  if (seq !== historySeq) return; // a newer redraw is on its way
  const q = filter.value.trim().toLowerCase();
  const hits = all.filter((e) => !q || [e.name, e.cwd, e.task, e.branch, e.command?.short].some((t) => t?.toLowerCase().includes(q)));
  list.replaceChildren(...hits.slice(0, HISTORY_SHOWN).map(historyRow));
  if (!all.length) list.append(note('Nothing yet. Sessions show up here when you close them.'));
  else if (!hits.length) list.append(note('No match.'));
  else if (hits.length > HISTORY_SHOWN) list.append(note(`${hits.length - HISTORY_SHOWN} more: type to filter.`));
}

function historyRow(e) {
  const row = el('div', 'row-item history'), info = el('div', 'grow'), top = el('div', 'h-name', e.name);
  const chip = (text, color) => { const c = el('span', 'chip', text); c.style.background = color; top.append(' ', c); };
  const prof = profiles.find((p) => p.dir === e.profileDir);
  if (prof && !prof.isDefault) chip(prof.name, prof.color);
  if (e.host === 'vps') chip(vpsName(e), '#c678dd');
  if (e.agent !== 'claude') chip({ powershell: 'PS' }[e.agent] || e.agent, e.agent === 'codex' ? '#56b6c2' : '#8b949e');
  const where = el('div', 'sub', `${timeAgo(e.closedAt)} · 📁 ${e.cwd}${e.branch ? ` ⎇ ${e.branch}` : ''}${e.gone ? ' (folder is gone)' : ''}`);
  info.append(top, where);
  if (e.task) info.append(el('div', 'sub h-task', e.task));
  if (e.command) { const c = el('code', 'h-cmd', e.command.short); c.title = e.command.full; info.append(c); }
  else if (['claude', 'codex'].includes(e.agent)) info.append(el('div', 'sub', 'No saved conversation to resume'));
  const open = btn(e.command ? 'Resume' : 'Open again', async () => {
    open.disabled = true;
    const r = await api.history.open(e.id).catch((err) => ({ ok: false, error: err.message || String(err) }));
    open.disabled = false;
    if (!r.ok) return alert(r.error);
    row.closest('dialog')?.close();
    selectNew(r.id);
  }, e.command ? 'Open it again and carry on with the conversation' : 'Open a new one in the same folder');
  open.disabled = e.gone;
  row.append(info, open);
  if (e.command) {
    const copy = btn('⧉ Copy', () => navigator.clipboard.writeText(e.command.full).then(() => {
      copy.textContent = 'Copied'; setTimeout(() => { copy.textContent = '⧉ Copy'; }, 1500);
    }, (err) => alert(err.message || err)), `Copy the command to resume it in ${e.host === 'vps' ? 'a shell on the VPS' : 'PowerShell'}:\n${e.command.full}`);
    row.append(copy);
  }
  row.append(btn('✕', () => api.history.remove(e.id), 'Remove from this list'));
  return row;
}

api.onHistory(() => { if (historyPanel?.list.isConnected) drawHistory(); });
document.getElementById('btn-history').onclick = openHistory;

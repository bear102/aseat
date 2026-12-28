// Status bar (like VS Code's): branch and changes, session state, model, context %, cost,
// and the account's 5-hour / weekly limits (Claude: its status line feed; Codex: its conversation log).
// Left of those: this PC's CPU, memory, GPU and disk (src/main/perf.js).
const usage = {};    // session id -> latest usage
let limits = {};     // profile key -> { fiveHour, sevenDay, at }

api.onUsage((u, l) => { Object.assign(usage, u); limits = l; drawStatusBar(); });
afterRender.push(drawStatusBar);
setInterval(drawStatusBar, 30000); // keep "resets in" times fresh

const perfBox = el('span', 'sb-perf'); // kept across redraws, so its tooltip survives
const gb = (n, d = 1) => (n / 1073741824).toFixed(d);
api.onPerf((p) => {
  perfBox.textContent = '';
  const mem = p.mem.used / p.mem.total * 100;
  sbItem(perfBox, ['CPU', meter(p.cpu), el('span', 'num', `${p.cpu}%`)], `This PC's processor: ${p.cpu}% busy (${p.cores} threads)`);
  sbItem(perfBox, ['RAM', meter(mem), el('span', '', `${gb(p.mem.used)}/${gb(p.mem.total, 0)} GB`)], `This PC's memory: ${Math.round(mem)}% used, ${gb(p.mem.total - p.mem.used)} GB free`);
  if (p.gpu) sbItem(perfBox, ['GPU', meter(p.gpu.pct), el('span', 'num', `${Math.round(p.gpu.pct)}%`)],
    `Graphics card: ${Math.round(p.gpu.pct)}% busy\nIts memory: ${gb(p.gpu.used)} of ${gb(p.gpu.total)} GB${p.gpu.temp != null ? `\nTemperature: ${p.gpu.temp} °C` : ''}\nOnly checked while ASEAT is in front and the PC is plugged in.`).classList.add('gpu');
  if (p.disk) {
    const low = p.disk.free < 10 * 1073741824;
    sbItem(perfBox, [`Disk ${gb(p.disk.free, 0)} GB free`], `${gb(p.disk.free)} of ${gb(p.disk.total, 0)} GB free on the drive with your user folder`).classList.add('disk', ...(low ? ['low'] : []));
  }
});

function meter(pct) {
  const m = el('span', `meter${pct >= 90 ? ' hot' : pct >= 70 ? ' warn' : ''}`);
  const i = el('i'); i.style.width = `${Math.min(100, Math.max(0, pct))}%`;
  m.append(i);
  return m;
}
function sbItem(parent, children, title, onclick) {
  const it = el('span', `sb-item${onclick ? ' click' : ''}`);
  it.append(...children);
  if (title) it.title = title;
  if (onclick) it.onclick = onclick;
  parent.append(it);
  return it;
}
function until(ms) {
  if (!ms) return '';
  let m = Math.max(0, Math.round((ms - Date.now()) / 60000));
  if (m >= 1440) return `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h`;
  if (m >= 60) return `${Math.floor(m / 60)}h ${m % 60}m`;
  return `${m}m`;
}

function drawStatusBar() {
  const L = document.getElementById('sb-left'), R = document.getElementById('sb-right');
  L.textContent = ''; R.textContent = '';
  const s = sessions.find((x) => x.id === activeId);
  const unread = typeof unreadNotifs === 'function' ? unreadNotifs().length : 0;
  const bell = sbItem(L, [`🔔${unread ? ' ' + unread : ''}`], 'Notifications (Ctrl+Shift+I) · newest unread: Ctrl+Shift+U', () => openNotifPanel());
  if (unread) bell.classList.add('bell-on');
  const needs = sessions.filter((x) => x.status === 'needs').length;
  if (needs) sbItem(L, [`🟠 ${needs} need${needs > 1 ? '' : 's'} you`], 'Jump to next (Ctrl+Shift+J)', () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'J', ctrlKey: true, shiftKey: true })));
  R.append(perfBox);
  if (!s) return;
  if (s.branch) sbItem(L, [`⎇ ${s.branch}${s.changes ? ` • ${s.changes}` : ''}`], 'Source control (Ctrl+Shift+G)', () => toggleGit());
  sbItem(L, [`${s.host === 'vps' ? `${vpsName(s)} · ` : ''}${s.status}${s.detail ? ': ' + s.detail : ''}`]);

  const u = usage[s.id] || s.usage;
  if (u) {
    if (u.model) sbItem(R, [u.model], 'Model');
    if (u.contextPct != null) sbItem(R, ['ctx', meter(u.contextPct), `${Math.round(u.contextPct)}%`],
      `Context window ${Math.round(u.contextPct)}% used${u.contextSize ? ` of ${Math.round(u.contextSize / 1000)}k tokens` : ''}`);
    if (u.linesAdded != null && (u.linesAdded || u.linesRemoved)) sbItem(R, [`+${u.linesAdded} −${u.linesRemoved || 0}`], 'Lines changed this session');
    if (u.cost != null) sbItem(R, [`$${u.cost.toFixed(2)}`], 'Session cost (API-equivalent)');
    if (u.tokens != null) sbItem(R, [`${fmtTokens(u.tokens)} tok`], `${u.tokens.toLocaleString()} tokens used this session`);
  }
  // Same key as limitsKey in sessions.js: Claude and Codex limits are separate accounts.
  const key = `${s.agent === 'codex' ? 'codex:' : ''}${s.profileDir || (s.host === 'vps' ? s.vpsId || 'vps' : 'default')}`;
  const lim = limits[key] || (u && { fiveHour: u.fiveHour, sevenDay: u.sevenDay });
  // Limits can be from before a restart: hide a window whose reset time has passed (its % is wrong now),
  // and say how old the numbers are when they aren't fresh.
  const age = lim?.at && Date.now() - lim.at > 120000 ? ` (as of ${ago(lim.at)} ago)` : '';
  const live = (w) => w && !(w.resetsAt && w.resetsAt < Date.now());
  if (live(lim?.fiveHour)) sbItem(R, ['5h', meter(lim.fiveHour.pct), `${Math.round(lim.fiveHour.pct)}%`],
    `5-hour limit: ${Math.round(lim.fiveHour.pct)}% used${lim.fiveHour.resetsAt ? `, resets in ${until(lim.fiveHour.resetsAt)}` : ''}${age}`);
  if (live(lim?.sevenDay)) sbItem(R, ['wk', meter(lim.sevenDay.pct), `${Math.round(lim.sevenDay.pct)}%`],
    `Weekly limit: ${Math.round(lim.sevenDay.pct)}% used${lim.sevenDay.resetsAt ? `, resets in ${until(lim.sevenDay.resetsAt)}` : ''}${age}`);
  if (!u && s.agent === 'claude') sbItem(R, ['usage appears after the first reply'], 'Claude sends usage with its status line');
  if (!u && s.agent === 'codex') sbItem(R, [s.host === 'vps' ? 'usage: local Codex only' : 'usage appears after the first reply'],
    s.host === 'vps' ? 'Codex usage is read from its conversation log on this PC' : 'Read from Codex\'s conversation log (~/.codex/sessions)');
}
function ago(t) { return until(Date.now() + (Date.now() - t)); } // until() measures from now; mirror the time into the future
function fmtTokens(n) { return n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n); }
api.limits().then((l) => { limits = l; drawStatusBar(); });

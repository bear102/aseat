// Team: share what everyone's agents are working on through a hub on one person's VPS.
// Uses globals from app.js/pages.js: api, el, btn, modal, field, input, note, busy, settings.
let teamState = { state: 'off' }, teamBoard = null;
const tAgo = (t) => { const m = Math.round((Date.now() - t) / 60000); return m < 1 ? 'now' : m < 60 ? `${m}m` : `${Math.round(m / 60)}h`; };

function drawTeamPill() {
  const p = document.getElementById('team-pill');
  if (teamState.state === 'off') { p.textContent = 'Team: –'; p.className = ''; return; }
  const online = teamBoard ? Object.keys(teamBoard.presence || {}).filter((u) => u !== teamState.user).length : 0;
  p.textContent = teamState.state === 'ok' ? `Team: ${online} online` : `Team: ${teamState.state}`;
  p.className = teamState.state === 'ok' ? 'ok' : 'bad';
  p.title = teamState.error || `Signed in as ${teamState.user}`;
}

async function openTeam() {
  const b = modal('Team', false);
  const s = await api.team.state();
  teamState = s; teamBoard = s.board;
  const out = note('');
  const show = (r, okText) => { out.textContent = r.ok ? okText : r.error; out.className = r.ok ? 'note ok' : 'note error'; };
  const reopen = () => { b.closest('dialog').close(); openTeam(); };

  if (!s.user) {
    b.append(note('Everyone in a team sees what the others\' agents are doing (task, branch, files edited), and agents get a short heads-up when a teammate works in the same repo. Code, prompts and terminal output are never shared.'));
    const code = el('textarea'); code.rows = 3; code.placeholder = 'at-team:…';
    const join = btn('Join', async () => { const r = await api.team.join(code.value); show(r, 'Joined'); if (r.ok) reopen(); });
    b.append(el('h4', '', 'Join a team'), field('Invite code (from the host)', code), join);
    const name = input('', { placeholder: 'your name, e.g. alice' });
    const port = input(7433, { type: 'number' });
    const servers = settings.vpsList, which = el('select');
    for (const c of servers) which.append(Object.assign(el('option', '', `${c.name} (${c.host})`), { value: c.id }));
    const host = el('button', '', 'Host on my VPS');
    host.onclick = busy(host, async () => { const r = await api.team.host(name.value.trim(), +port.value || 7433, which.value); show(r, r.info || 'Hub running'); if (r.ok) reopen(); });
    b.append(el('h4', '', 'Host a team'), note(`Installs a small hub (one Node file, no dependencies) on your VPS (${servers.length > 1 ? 'pick which one below' : servers[0]?.host || 'set one in Settings'}) as a systemd service, and opens the port in ufw if it is on. Same as: atvps hub install`),
      field('Your name', name), field('Port', port), ...(servers.length > 1 ? [field('Which VPS', which)] : []), host, out);
    return;
  }

  b.append(note(`Signed in as ${s.user} at ${s.url}: ${s.state}${s.error ? ' (' + s.error + ')' : ''}`, s.state === 'ok' ? 'note ok' : 'note error'));
  const list = el('div', 'team-board');
  const users = Object.entries(teamBoard?.presence || {});
  if (!users.length) list.append(note('Nobody else is online.'));
  for (const [u, p] of users) {
    list.append(el('div', 'team-user', u === s.user ? `${u} (you)` : u));
    if (!p.sessions?.length) list.append(note('  no active agents'));
    for (const x of p.sessions || []) {
      const line = `${x.name} [${x.status}, ${tAgo(x.at)}] ${x.repo || ''}${x.branch ? '@' + x.branch : ''}` + (x.task ? `\n   ${x.task}` : '') +
        (x.files?.length ? `\n   files: ${x.files.slice(0, 6).join(', ')}${x.files.length > 6 ? ' …' : ''}` : '');
      list.append(el('pre', 'team-sess', line));
    }
  }
  const notes = (teamBoard?.notes || []).slice(-10).reverse();
  if (notes.length) {
    list.append(el('div', 'team-user', 'Notes'));
    for (const n of notes) list.append(el('pre', 'team-sess', `${n.user} (${tAgo(n.at)}) ${n.repo ? '[' + n.repo + '] ' : ''}${n.text}`));
  }
  const members = teamBoard?.members?.length ? note(`Members: ${teamBoard.members.join(', ')}`) : '';
  b.append(el('h4', '', 'Activity'), list, members);

  const inbound = input('', { type: 'checkbox', checked: !!settings.teamInbound });
  inbound.onchange = async () => { settings = await api.settings.update({ teamInbound: inbound.checked }); };
  const il = el('label', 'inline'); il.append(inbound, ' Let teammates\' agents type messages into my sessions (atctl send user/session)');
  b.append(el('h4', '', 'Settings'), il);

  if (settings.teamHost) {
    const who = input('', { placeholder: 'teammate name' });
    const codeOut = el('textarea'); codeOut.rows = 3; codeOut.readOnly = true; codeOut.hidden = true;
    const inv = el('button', '', 'Create invite');
    inv.onclick = busy(inv, async () => {
      const r = await api.team.invite(who.value.trim());
      if (r.ok) { codeOut.value = r.code; codeOut.hidden = false; navigator.clipboard?.writeText(r.code); }
      show(r, 'Invite copied to clipboard. Send it privately; it works once per name (inviting the same name again replaces it).');
    });
    b.append(el('h4', '', 'Invite (you host this team)'), field('Name', who), inv, codeOut,
      note('Remove someone: atvps hub revoke NAME'));
  }
  const leave = btn('Leave team', async () => { if (!confirm('Leave this team? You need a new invite to rejoin.')) return; await api.team.leave(); reopen(); });
  b.append(out, el('menu', '', null)); b.lastChild.append(leave);
}

api.onTeamState((s) => { teamState = s; drawTeamPill(); });
api.onTeamBoard((bd) => { teamBoard = bd; drawTeamPill(); });
document.getElementById('team-pill').onclick = openTeam;
document.getElementById('btn-team').onclick = openTeam;
api.team.state().then((s) => { teamState = s; teamBoard = s.board; drawTeamPill(); });

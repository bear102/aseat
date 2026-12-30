// GitHub: connect an account, choose what agents may do with it, and create a repo for a folder.
// Uses globals from app.js/pages.js/git.js: api, el, btn, modal, field, input, note, busy, settings, gitRefresh, folderName.
let ghState = { connected: false };
const ghListeners = new Set(); // open views that redraw when the state changes
api.onGithub((s) => { ghState = s; drawGitPill(); for (const f of ghListeners) f(); });
api.github.state().then((s) => { ghState = s; drawGitPill(); });
// Next to the VPS and Team status: which GitHub account is connected.
function drawGitPill() {
  const p = document.getElementById('git-pill'), s = ghState;
  const noRepos = s.connected && s.repos && !s.installs;
  p.textContent = `Git: ${s.pending ? 'signing in…' : !s.connected ? (s.error ? 'sign in again' : '–') : noRepos ? 'choose repos' : s.login}`;
  p.className = s.connected && !noRepos ? 'ok' : noRepos || s.error ? 'bad' : '';
  p.title = s.error || (!s.connected ? 'GitHub isn\'t connected. Click to sign in.' : noRepos ? 'Signed in, but no repos are shared with ASEAT yet. Click to choose.'
    : `GitHub: signed in as ${s.login}${s.repos ? `, ${s.repos.length} repo${s.repos.length === 1 ? '' : 's'} shared with ASEAT` : ''}`);
}
document.getElementById('git-pill').onclick = () => openGithub();
function whileOpen(body, fn) {
  ghListeners.add(fn);
  body.closest('dialog').addEventListener('close', () => ghListeners.delete(fn));
}

// Section shown in Settings.
function githubSettings() {
  const b = btn(ghState.connected ? `Connected as ${ghState.login} · Manage` : 'Sign in with GitHub', () => { b.closest('dialog').close(); openGithub(); });
  b.type = 'button';
  return [el('h4', '', 'GitHub'), b];
}

async function openGithub() {
  const b = modal('GitHub', false);
  ghState = await api.github.state();
  const box = el('div'), out = note('');
  b.append(box, out);
  const show = (text, cls = 'note') => { out.textContent = text; out.className = cls; };
  const draw = () => {
    const s = ghState;
    box.replaceChildren();
    if (s.pending) return drawCode(s);
    if (!s.connected) {
      box.append(note('Connect your GitHub account so agents can push to it and you can create repos from here. You choose which repos ASEAT can access. The login is stored encrypted on this PC.'));
      if (s.error) box.append(note(s.error, 'note error'));
      const go = el('button', 'primary', s.login ? 'Sign in again' : 'Sign in with GitHub');
      go.onclick = busy(go, async () => { show(''); const r = await api.github.connect(); if (!r.ok) show(r.error, 'note error'); });
      box.append(go);
      if (!s.configured) { go.disabled = true; box.append(note('This copy of ASEAT has no GitHub app set up yet (src/main/github-app.json).', 'note error')); }
      return;
    }
    box.append(note(`Connected as ${s.login}`, 'note ok'));
    if (s.error) box.append(note(s.error, 'note error'));
    // Which repos
    box.append(el('h4', '', 'Repos ASEAT can use'));
    if (!s.repos) box.append(note('Checking…'));
    else if (!s.installs) box.append(note('None yet. Choose repos on GitHub to finish connecting.', 'note error'));
    else {
      const n = note(s.repos.length ? `${s.repos.length}: ${s.repos.slice(0, 6).join(', ')}${s.repos.length > 6 ? ' …' : ''}` : 'None selected.');
      n.title = s.repos.slice(0, 200).join('\n');
      box.append(n);
    }
    const re = el('button', '', '↻ Check again');
    re.onclick = busy(re, async () => { const r = await api.github.repos(); show(r.ok ? '' : r.error, r.ok ? 'note' : 'note error'); });
    const row = el('div', 'row');
    if (s.installUrl) row.append(btn('Choose repos on GitHub', () => api.openExternal(s.installUrl)));
    row.append(re);
    box.append(row, note('For any other repo, git uses the login your PC already has, if there is one.'));
    // What agents may do
    box.append(el('h4', '', 'Agents'));
    const push = el('select');
    for (const [v, t] of [['ask', 'Ask me before pushing'], ['allow', 'May push branches and open pull requests']]) { const o = el('option', '', t); o.value = v; o.selected = s.push === v; push.append(o); }
    push.onchange = async () => { settings = await api.settings.update({ githubPush: push.value }); ghState = await api.github.state(); };
    box.append(field('Pushing', push), note('This is an instruction to agents started from now on, not a lock. The real limit is which repos you choose above.'));
    const vps = input('', { type: 'checkbox', checked: s.vps });
    vps.onchange = async () => { settings = await api.settings.update({ githubVps: vps.checked }); ghState = await api.github.state(); };
    const vl = el('label', 'inline'); vl.append(vps, linuxHosts().length > 1 ? ` Use on my Linux VPSes (all ${linuxHosts().length})` : ' Use on my VPS');
    box.append(vl, note('Puts a login on each Linux VPS in Settings that lasts at most 8 hours; ASEAT renews it while it is open. Anyone with access to your account there could use it.'));
    if (s.vps && s.vpsState && s.vpsState !== 'ok') box.append(note(`Couldn't update the VPS: ${s.vpsState}`, 'note error'));
    const off = el('button', '', 'Disconnect');
    off.onclick = async () => {
      if (!confirm('Disconnect GitHub? Agents can no longer push with this login.')) return;
      off.disabled = true;
      const r = await api.github.disconnect();
      show([r.revoked ? 'Disconnected and the login was cancelled on GitHub.' : 'Disconnected here, but GitHub couldn\'t be reached to cancel the login. You can remove ASEAT at github.com/settings/apps/authorizations.',
        r.vpsPending ? 'The VPS copy is removed the next time the VPS answers.' : ''].filter(Boolean).join('\n'));
    };
    const m = el('menu'); m.append(off); box.append(m);
  };
  const drawCode = (s) => {
    box.append(note('1. Copy this code and open GitHub.\n2. Paste it there and approve ASEAT.'));
    box.append(el('div', 'gh-code', s.pending.userCode));
    const go = el('button', 'primary', 'Copy code and open GitHub');
    go.onclick = async () => { await navigator.clipboard.writeText(s.pending.userCode).catch(() => {}); api.openExternal(s.pending.uri); };
    const row = el('div', 'row'); row.append(go, btn('Cancel', () => api.github.cancel()));
    box.append(row, note('Only enter this code if you started this sign-in yourself. Waiting for GitHub…'));
  };
  draw();
  whileOpen(b, draw);
  if (ghState.connected) api.github.repos(); // pick up changes made on github.com
}

// Git panel: shown for a repo that has no origin.
function publishBox(s, st) {
  const box = el('div', 'gp-commit');
  const b = el('button', '', 'Create GitHub repo…');
  b.title = 'Create a repo on your GitHub account and push this folder to it';
  b.onclick = () => (ghState.connected ? openPublish(s, st) : openGithub());
  box.append(b);
  return box;
}

function openPublish(s, st) {
  const b = modal('Create GitHub repo', false);
  const name = input((st.repoName || folderName(s.cwd)).replace(/[^\w.-]+/g, '-'));
  const desc = input('', { placeholder: 'optional' });
  const vis = el('select');
  for (const [v, t] of [['private', 'Private: only you and people you invite'], ['public', 'Public: anyone can see it']]) { const o = el('option', '', t); o.value = v; vis.append(o); }
  const push = input('', { type: 'checkbox', checked: true });
  const pl = el('label', 'inline'); pl.append(push, ` Push "${st.branch}" to it now`);
  const warn = note(''), out = note('');
  const pending = st.staged.length + st.changes.length + st.untracked.length;
  const sync = () => {
    warn.textContent = [vis.value === 'public' && push.checked ? '⚠ Everyone will see all committed files and the full commit history, including anything you committed and later deleted.' : '',
      pending ? `${pending} uncommitted change(s) stay on your computer: only commits are pushed.` : ''].filter(Boolean).join('\n');
  };
  vis.onchange = push.onchange = sync; sync();
  const go = el('button', 'primary', 'Create');
  go.onclick = busy(go, async () => {
    out.textContent = '';
    const r = await api.github.publish(s.id, { name: name.value.trim(), description: desc.value.trim(), isPrivate: vis.value !== 'public', push: push.checked })
      .catch((e) => ({ ok: false, error: e.message || String(e) }));
    if (!r.ok) {
      out.textContent = r.error; out.className = 'note error';
      if (r.needsInstall) out.append(' ', btn('Open GitHub settings', () => { b.closest('dialog').close(); openGithub(); }));
      return;
    }
    gitRefresh(true);
    b.replaceChildren(note(`Created ${r.fullName}${r.pushed ? ` and pushed ${st.branch}` : r.noCommits ? '. There are no commits yet: commit, then push' : ''}.`, 'note ok'));
    if (r.warning) b.append(note(r.warning, 'note error'));
    b.append(btn('Open on GitHub', () => api.openExternal(r.url)));
  });
  b.append(note(`${placeName(s)}: ${st.root || s.cwd}\nAccount: ${ghState.login}`), field('Name', name), field('Description', desc), field('Who can see it', vis), pl, warn, go, out);
  name.focus(); name.select();
}

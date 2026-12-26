// Source control panel (like VS Code's): branch, sync, staged/changes/untracked, diff, commit, recent commits.
// Works for the active session's folder, local or VPS. Uses globals from app.js / pages.js.
const gp = document.getElementById('gitpanel');
let gpFor = null;       // session id the panel shows
let gpBusy = false;
let gpTimer = null;

function gitOpen() { return !gp.hidden; }
function toggleGit(force) {
  gp.hidden = force === undefined ? !gp.hidden : !force;
  settings.gitPanel = !gp.hidden;
  api.settings.update({ gitPanel: !gp.hidden });
  if (!gp.hidden) gitRefresh(true);
  for (const id of visibleIds()) requestAnimationFrame(() => fitTerm(id));
}
document.getElementById('btn-git').onclick = () => toggleGit();

async function gitAct(action, arg, confirmText) {
  if (confirmText && !confirm(confirmText)) return;
  gpBusy = true; drawBusy();
  const r = await api.git.action(gpFor, action, arg);
  gpBusy = false;
  if (!r.ok || ['push', 'pull', 'fetch'].includes(action)) {
    if (!r.ok || r.output) alertBox(`${r.ok ? '' : 'Failed: '}git ${action}\n\n${r.output || 'done'}`);
  }
  await gitRefresh(true);
  return r;
}
function drawBusy() { gp.style.opacity = gpBusy ? 0.6 : 1; }

// Refresh when the active session changes, and every 4 s while open.
afterRender.push(() => { if (gitOpen() && activeId !== gpFor) gitRefresh(true); });
setInterval(() => { if (gitOpen() && !gpBusy && document.hasFocus()) gitRefresh(false); }, 4000);

let lastSig = '';
async function gitRefresh(force) {
  const s = sessions.find((x) => x.id === activeId);
  if (!s) { gp.textContent = ''; gp.append(el('div', 'gp-msg', 'No session selected.')); gpFor = null; return; }
  const switched = gpFor !== s.id;
  gpFor = s.id;
  const st = await api.git.status(s.id).catch((e) => ({ ok: false, error: String(e) }));
  if (gpFor !== s.id) return;
  const sig = JSON.stringify(st);
  if (!force && !switched && sig === lastSig) return; // nothing changed: keep the DOM (and the commit message)
  lastSig = sig;
  const log = st.ok ? await api.git.log(s.id).catch(() => []) : [];
  drawGit(s, st, log);
}

// Which repository the panel is showing: name, where (PC/VPS), full path, origin, and the session it follows.
function repoBar(s, st) {
  const bar = el('div', 'gp-repo');
  const where = s.host === 'vps' ? 'VPS' : 'This PC';
  const top = el('div', 'gp-repo-name');
  top.append(el('b', '', `📁 ${st.repoName || folderName(s.cwd)}`), el('span', 'chip ' + (s.host === 'vps' ? 'vps' : 'pc'), where));
  const path = el('div', 'gp-repo-path', st.root || s.cwd);
  const origin = st.origin ? el('div', 'gp-repo-path', `origin: ${st.origin.replace(/^https?:\/\/|\.git$/g, '')}`) : null;
  bar.append(top, path);
  if (origin) bar.append(origin);
  bar.title = `Showing the repository of session "${s.name}" (the selected session).\n${where}: ${st.root || s.cwd}${st.origin ? '\norigin: ' + st.origin : ''}`;
  return bar;
}

function drawGit(s, st, log) {
  const oldMsg = gp.querySelector('textarea')?.value || '';
  gp.textContent = '';
  gp.append(repoBar(s, st));
  const head = el('div', 'gp-head');
  if (!st.ok) {
    head.append(el('span', 'branch', s.name));
    if (st.notRepo) {
      const box = el('div', 'gp-commit');
      const init = el('button', 'primary', 'Initialize repository');
      init.title = `git init -b main in ${s.cwd}`;
      init.onclick = () => gitAct('init');
      box.append(el('div', 'gp-msg', `This folder isn't a git repository yet.\n${s.cwd}`), init);
      gp.append(head, box);
    } else {
      gp.append(head, el('div', 'gp-msg', `${st.error}\n\nFolder: ${s.cwd}`));
    }
    return;
  }
  const br = el('span', 'branch click', `⎇ ${st.branch}`);
  br.title = 'Switch or create branch';
  br.style.cursor = 'pointer';
  br.onclick = () => branchPicker(s);
  const sync = btn(`${st.behind ? '⇣' + st.behind + ' ' : ''}${st.ahead ? '⇡' + st.ahead : ''}`.trim() || '⇅',
    async () => { if (st.behind) await gitAct('pull'); if (st.ahead || !st.upstream) await gitAct('push'); if (!st.behind && !st.ahead && st.upstream) await gitAct('fetch'); },
    st.upstream ? `Sync with ${st.upstream}` : 'Publish branch (push -u origin)');
  head.append(br, sync, btn('⇣', () => gitAct('pull'), 'Pull (fast-forward only)'), btn('⇡', () => gitAct('push'), 'Push'),
    btn('↻', () => gitRefresh(true), 'Refresh'));

  // commit box
  const box = el('div', 'gp-commit');
  const msg = el('textarea');
  msg.placeholder = `Message (Ctrl+Enter to commit on "${st.branch}")`;
  msg.value = oldMsg;
  const nStaged = st.staged.length;
  const nAll = st.changes.length + st.untracked.length;
  const commitBtn = el('button', 'primary', nStaged ? `✓ Commit ${nStaged} staged` : nAll ? `✓ Commit all (${nAll})` : '✓ Commit');
  commitBtn.disabled = !nStaged && !nAll;
  const doCommit = async () => {
    const m = msg.value.trim();
    if (!m) { msg.focus(); msg.placeholder = 'Type a commit message first'; return; }
    if (!nStaged) { const r = await gitAct('stageAll'); if (!r?.ok) return; }
    const r = await gitAct('commit', m);
    if (r?.ok) { msg.value = ''; gitRefresh(true); }
  };
  commitBtn.onclick = doCommit;
  msg.onkeydown = (e) => { if (e.ctrlKey && e.key === 'Enter') { e.preventDefault(); doCommit(); } };
  box.append(msg, commitBtn);

  const body = el('div', 'gp-body');
  const section = (title, items, kind, actions) => {
    if (!items.length) return;
    const h = el('div', 'gp-sec');
    h.append(el('span', 'grow', `${title} (${items.length})`), ...actions);
    body.append(h);
    for (const f of items) body.append(fileRow(s, f, kind));
  };
  section('Merge conflicts', st.conflicts, 'conflict', []);
  section('Staged changes', st.staged, 'staged', [btn('−', () => gitAct('unstageAll'), 'Unstage all')]);
  section('Changes', st.changes, 'changes', [
    btn('↶', () => gitAct('discard', st.changes.map((f) => f.file), `Discard ALL changes in ${st.changes.length} file(s)? This can't be undone.`), 'Discard all'),
    btn('+', () => gitAct('stage', st.changes.map((f) => f.file)), 'Stage all changes')]);
  section('Untracked', st.untracked, 'untracked', [btn('+', () => gitAct('stage', st.untracked.map((f) => f.file)), 'Stage all untracked')]);
  if (!st.staged.length && !nAll && !st.conflicts.length) body.append(el('div', 'gp-msg', 'No changes.'));

  if (log.length) {
    body.append(el('div', 'gp-sec', 'Recent commits'));
    const l = el('div', 'gp-log');
    for (const c of log) { const d = el('div'); d.title = `${c.hash} · ${c.author} · ${c.when}\n${c.subject}`; d.append(el('b', '', c.hash), c.subject); l.append(d); }
    body.append(l);
  }
  gp.append(head);
  if (!st.origin) gp.append(publishBox(s, st));
  gp.append(box, body);
  drawBusy();
}

function fileRow(s, f, kind) {
  const row = el('div', 'gp-file');
  const parts = f.file.split('/');
  const name = el('span', 'fname', parts.pop());
  if (parts.length) name.append(el('span', 'dir', parts.join('/')));
  name.title = f.file;
  const code = el('span', `code c-${f.code === '!' ? 'x' : f.code}`, f.code);
  const acts = el('span', 'acts');
  if (kind === 'staged') acts.append(btn('−', () => gitAct('unstage', f.file), 'Unstage'));
  if (kind === 'changes') acts.append(btn('↶', () => gitAct('discard', f.file, `Discard changes in ${f.file}?`), 'Discard changes'), btn('+', () => gitAct('stage', f.file), 'Stage'));
  if (kind === 'untracked') acts.append(btn('🗑', () => gitAct('discardUntracked', f.file, `Delete untracked file ${f.file}?`), 'Delete file'), btn('+', () => gitAct('stage', f.file), 'Stage'));
  if (kind === 'conflict') acts.append(btn('+', () => gitAct('stage', f.file), 'Mark resolved (stage)'));
  row.append(name, acts, code);
  row.onclick = () => showDiff(s, f, kind);
  return row;
}

async function showDiff(s, f, kind) {
  const text = await api.git.diff(s.id, f.file, { staged: kind === 'staged', untracked: kind === 'untracked' });
  const b = modal(`${f.file}${kind === 'staged' ? ' (staged)' : ''}`);
  const pre = el('div', 'diff');
  for (const line of (text || '(no diff)').split('\n')) {
    const cls = line.startsWith('@@') ? 'hunk' : /^(diff|index|---|\+\+\+|new file|deleted file)/.test(line) ? 'meta'
      : line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : '';
    pre.append(el('div', cls, line || ' '));
  }
  const acts = el('menu');
  if (kind === 'changes' || kind === 'untracked') acts.append(btn('Stage', async () => { await gitAct('stage', f.file); b.closest('dialog').close(); }));
  if (kind === 'staged') acts.append(btn('Unstage', async () => { await gitAct('unstage', f.file); b.closest('dialog').close(); }));
  b.append(pre, acts);
}

async function branchPicker(s) {
  const b = modal('Branches', false);
  const list = await api.git.branches(s.id);
  for (const name of list) {
    const r = el('div', 'row-item');
    r.append(el('span', 'grow', name), btn('checkout', async () => { b.closest('dialog').close(); await gitAct('checkout', name); }));
    b.append(r);
  }
  const inp = input('', { placeholder: 'new-branch-name' });
  const r = el('div', 'row-item');
  r.append(inp, btn('Create & checkout', async () => { if (!inp.value.trim()) return; b.closest('dialog').close(); await gitAct('newBranch', inp.value.trim()); }));
  b.append(el('h4', '', 'New branch'), r);
}


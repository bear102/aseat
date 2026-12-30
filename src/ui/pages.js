// Secondary pages shown in a modal: Settings, Profiles, Plugins & Skills, Health.
// Uses globals from app.js: api, el, btn, settings, profiles, sessions.

function modal(title, wide = true) {
  const d = el('dialog', wide ? 'wide' : '');
  const head = el('div', 'modal-head');
  head.append(el('h3', '', title), btn('✕', () => d.close()));
  const body = el('div', 'modal-body');
  d.append(head, body);
  d.addEventListener('close', () => d.remove());
  document.body.appendChild(d);
  d.showModal();
  return body;
}
function field(label, input) { const l = el('label'); l.append(label, input); return l; }
function input(value, attrs = {}) { const i = el('input'); i.value = value ?? ''; Object.assign(i, attrs); return i; }
function note(text, cls = 'note') { return el('div', cls, text); }
function busy(button, fn) {
  return async () => { const t = button.textContent; button.disabled = true; button.textContent = '…'; try { await fn(); } finally { button.disabled = false; button.textContent = t; } };
}

// ---------- Settings ----------
function openSettings() {
  const b = modal('Settings', false);
  const font = input(settings.fontSize, { type: 'number', min: 9, max: 28 });
  const alerts = el('select');
  for (const [v, t] of [['all', 'When a session needs you or finishes'], ['needs', 'Only when a session needs you'], ['off', 'Never (no notifications or sounds)']]) {
    const o = el('option', '', t); o.value = v; o.selected = (settings.alerts || 'all') === v; alerts.append(o);
  }
  const notify = input('', { type: 'checkbox', checked: settings.notify !== false });
  const chime = input('', { type: 'checkbox', checked: settings.chime !== false });
  const flash = input('', { type: 'checkbox', checked: settings.flash !== false });
  const fl = el('label', 'inline'); fl.append(flash, ' Flash the taskbar icon (orange)');
  const nl = el('label', 'inline'); nl.append(notify, ' Windows notification popup');
  const chl = el('label', 'inline'); chl.append(chime, ' Sound chime');
  const testChime = btn('▶ Test', () => { playChime('needs'); setTimeout(() => playChime('done'), 1100); }, 'Play the "needs you" chime, then the "done" chime');
  const chRow = el('div', 'row'); chRow.style.alignItems = 'center'; chRow.append(chl, testChime);
  const syncAlerts = () => { for (const x of [notify, flash, chime, testChime]) x.disabled = alerts.value === 'off'; };
  alerts.onchange = syncAlerts; syncAlerts();
  const keep = input('', { type: 'checkbox', checked: settings.keepRunning !== false });
  const kl = el('label', 'inline'); kl.append(keep, ' Keep local sessions running when the app is closed (reopening reattaches)');
  const awake = input('', { type: 'checkbox', checked: !!settings.keepAwake });
  const awl = el('label', 'inline'); awl.append(awake, ' Keep this PC awake while a local agent is working (the screen can still turn off)');
  const confirmClose = input('', { type: 'checkbox', checked: !!settings.confirmClose });
  const cl = el('label', 'inline'); cl.append(confirmClose, ' Ask before removing a session (git discard/delete always asks)');
  const autoName = input('', { type: 'checkbox', checked: settings.autoName !== false });
  const anl = el('label', 'inline'); anl.append(autoName, ' Name agent sessions after what they\'re working on (kept current with tiny Haiku calls)');
  const share = input('', { type: 'checkbox', checked: settings.shareClaudeMd !== false });
  const shl = el('label', 'inline'); shl.append(share, ' Extra Claude profiles also load ~/.claude/CLAUDE.md (adds an import line to the profile\'s CLAUDE.md)');
  const access = input('', { type: 'checkbox', checked: settings.vpsAccess !== false });
  const al = el('label', 'inline'); al.append(access, ' Let local Claude sessions use the VPS directly (atvps)');
  async function save() {
    settings = await api.settings.update({ fontSize: Math.min(28, Math.max(9, +font.value || 14)), alerts: alerts.value, notify: notify.checked, chime: chime.checked, flash: flash.checked, vpsAccess: access.checked, confirmClose: confirmClose.checked, autoName: autoName.checked, shareClaudeMd: share.checked, keepRunning: keep.checked, keepAwake: awake.checked });
    for (const t of terms.values()) t.term.options.fontSize = settings.fontSize;
    for (const id of visibleIds()) fitTerm(id);
  }
  // Auto-save: toggles/selects on change, text fields shortly after typing stops. (The VPS list saves itself.)
  let tSave;
  const saved = note(''); saved.style.marginTop = '10px';
  const autoSave = async () => {
    clearTimeout(tSave); tSave = null; await save();
    saved.textContent = 'Saved'; saved.className = 'note ok'; setTimeout(() => (saved.textContent = ''), 1500);
  };
  b.addEventListener('change', autoSave);
  b.closest('dialog').addEventListener('close', () => { if (tSave) { clearTimeout(tSave); save(); } });
  b.addEventListener('input', (e) => { if (e.target.type !== 'checkbox') { clearTimeout(tSave); tSave = setTimeout(autoSave, 600); } });
  b.append(...githubSettings());
  b.append(el('h4', '', 'VPS'), vpsSettings(b.closest('dialog')), al,
    el('h4', '', 'Notifications'), field('Alert me', alerts), nl, fl, chRow,
    el('h4', '', 'Terminal'), field('Font size', font), kl, awl, cl, anl, shl, saved);
}

// The VPS part of Settings: a row per server that opens into its fields. A field is saved when you leave it.
function vpsSettings(dialog) {
  const box = el('div'), rows = el('div'), msg = note('', 'note error');
  // The dialog's own auto-save is for the other settings.
  for (const ev of ['change', 'input']) box.addEventListener(ev, (e) => e.stopPropagation());
  const act = async (p) => { const r = await p; settings = r.settings; msg.textContent = r.ok ? '' : r.error; renderList(); return r; };
  const cards = new Map(); // server id -> what draws its row

  function card(id) {
    const c = el('div', 'vps-card'), head = el('div', 'row-item'), form = el('div', 'vps-form');
    let dirty = false, queue = Promise.resolve();
    const cfg = () => settings.vpsList.find((x) => x.id === id);
    const v = cfg() || { name: '', host: '', key: '', auth: 'key', baseDir: '/root/projects' };
    const name = input(v.name, { placeholder: 'e.g. build server (empty: its address)' });
    const host = input(v.host, { placeholder: 'root@1.2.3.4, or a name from your ssh config' });
    const key = input(v.key, { placeholder: 'C:\\Users\\you\\.ssh\\vps_ed25519 (optional)' });
    const base = input(v.baseDir, { placeholder: '/root/projects' });
    const kind = el('select');
    for (const [k, t] of [['linux', 'Linux: sessions can run on it'], ['windows', 'Windows: Claude sessions and PowerShell can run on it']]) kind.append(Object.assign(el('option', '', t), { value: k }));
    kind.value = v.kind || 'linux';
    // Sign-in: key file, or a password (saved encrypted; never shown again, only replaced).
    const auth = el('select');
    for (const [k, t] of [['key', 'SSH key'], ['password', 'Password']]) auth.append(Object.assign(el('option', '', t), { value: k }));
    auth.value = v.auth;
    const saved = '•••••• saved (type to change)';
    const pw = input('', { type: 'password', placeholder: v.passwordEnc ? saved : 'VPS password' });
    const keyField = field('SSH key file', key), pwField = field('Password', pw), out = note('');
    const authField = field('Sign in with', auth), baseField = field('Projects folder on it', base);
    const winNote = note('Agents on this PC are told about it and can run commands and copy files there (atvps). It needs its SSH server on, and a key: agents can\'t type a password. Sessions on it also need Git, PowerShell 7, psmux and Claude Code there. Agents there have all the rights of the account it signs in with. Sessions started from now on know about it.');
    const syncAuth = () => {
      const win = kind.value === 'windows', pass = !win && auth.value === 'password';
      keyField.hidden = pass; pwField.hidden = !pass; authField.hidden = win; winNote.hidden = !win;
    };
    syncAuth();

    // One save at a time, so a new server isn't added twice.
    const save = () => (queue = queue.catch(() => {}).then(async () => {
      if (!dirty) return true;
      dirty = false;
      const password = pw.value;
      const r = await act(api.vps.save({ id, name: name.value, host: host.value, key: key.value, auth: auth.value, password, baseDir: base.value, kind: kind.value }));
      if (!r.ok) { dirty = true; return false; }
      if (!id) { id = r.id; cards.set(id, drawHead); add.disabled = false; }
      if (password && pw.value === password) { pw.value = ''; pw.placeholder = saved; }
      if (document.activeElement !== name) name.value = cfg().name;
      for (const d of cards.values()) d();
      return true;
    }));
    form.addEventListener('input', () => { dirty = true; });
    form.addEventListener('change', () => { dirty = true; syncAuth(); if (host.value.trim()) save(); });
    dialog.addEventListener('close', () => { if (dirty && host.value.trim()) save(); });

    const test = el('button', '', 'Test connection');
    test.onclick = busy(test, async () => {
      if (!id) dirty = true;
      if (!await save()) return;
      out.textContent = 'Connecting…'; out.className = 'note';
      const r = await api.vps.check(id);
      out.textContent = r.ok ? `OK: ${Object.entries(r.info).map(([k, x]) => `${k}=${x}`).join('  ')}` : `Failed: ${r.error || r.state}`;
      out.className = r.ok ? 'note ok' : 'note error';
    });
    const remove = el('button', '', 'Remove');
    remove.onclick = busy(remove, async () => {
      await queue.catch(() => {});
      dirty = false; // nothing left to save
      if (!id) { c.remove(); add.disabled = false; msg.textContent = ''; return; }
      if (!confirm(`Remove "${cfg().name}" from ASEAT? Nothing on the server is deleted.`)) return;
      if ((await act(api.vps.remove(id))).ok) { cards.delete(id); c.remove(); for (const d of cards.values()) d(); }
    });
    const btns = el('div', 'row'); btns.append(test, remove);
    form.append(field('Name', name), field('Type', kind), winNote, field('SSH host', host), authField, keyField, pwField, baseField, btns, out);

    function drawHead() {
      const x = cfg(), st = vpsStates.find((y) => y.id === id), info = el('div', 'grow');
      const dot = el('span', `dot ${st?.state || ''}`); dot.title = st ? `${VPS_STATE[st.state] || st.state}${st.error ? `: ${st.error}` : ''}` : '';
      info.append(el('b', '', x?.name || 'New VPS'), el('div', 'sub', x ? `${x.host}${x.kind === 'windows' ? ' · Windows' : ''}` : ''));
      const first = vpsHosts()[0]?.id === id, many = linuxHosts().length > 1 && x?.kind !== 'windows';
      const def = many && x ? btn(first ? '★ default' : 'make default', async () => { await act(api.vps.makeDefault(id)); for (const d of cards.values()) d(); }, 'Used when nobody says which VPS') : '';
      head.replaceChildren(dot, info, def, btn(form.hidden ? 'Edit' : 'Close', () => { form.hidden = !form.hidden; drawHead(); }));
    }
    form.hidden = !!id;
    if (id) cards.set(id, drawHead);
    drawHead();
    c.append(head, form);
    rows.append(c);
    if (!id) host.focus();
  }

  const add = btn('+ Add a VPS', () => { add.disabled = true; card(null); }); // one new one at a time
  for (const c of settings.vpsList) card(c.id);
  const redraw = () => { for (const d of cards.values()) d(); };
  document.addEventListener('vpsstate', redraw);
  dialog.addEventListener('close', () => document.removeEventListener('vpsstate', redraw));
  box.append(rows, msg, add);
  return box;
}

// ---------- Profiles ----------
async function openProfiles() {
  const b = modal('Profiles');
  b.append(note('A profile is a config folder with its own login, settings, plugins, skills and history. New sessions pick one.'));
  const list = el('div', 'rows');
  b.append(list);
  async function draw() {
    profiles = await api.profiles.list();
    list.textContent = '';
    for (const p of profiles) {
      const row = el('div', 'row-item');
      const color = input(p.color, { type: 'color' });
      color.onchange = async () => { await api.profiles.update(p.dir, { color: color.value }); renderList(); };
      const name = input(p.name);
      name.onchange = async () => { await api.profiles.update(p.dir, { name: name.value.trim() }); renderList(); };
      const def = btn(settings.defaultProfile === p.dir ? '★ default' : 'make default', async () => {
        settings = await api.settings.update({ defaultProfile: p.dir }); draw();
      });
      const hide = btn(p.hidden ? 'show' : 'hide', async () => { await api.profiles.update(p.dir, { hidden: !p.hidden }); draw(); });
      const info = el('div', 'grow');
      info.append(name, el('div', 'sub', `${p.agent} · ${p.dir}${p.account ? ' · ' + p.account : p.agent === 'claude' ? ' · not logged in' : ''}`));
      row.append(color, info, def, hide, btn('open folder', () => api.open(p.dir)));
      list.append(row);
    }
  }
  await draw();
  const agent = el('select'); for (const a of ['claude', 'codex']) { const o = el('option', '', a); agent.append(o); }
  const name = input('', { placeholder: 'name, e.g. work' });
  const out = note('');
  const add = btn('Create profile', async () => {
    const r = await api.profiles.create(agent.value, name.value);
    out.textContent = r.ok ? `Created ${r.dir}. Start a session with it to log in (/login).` : r.error;
    out.className = r.ok ? 'note ok' : 'note error';
    if (r.ok) { name.value = ''; draw(); }
  });
  const nr = el('div', 'row-item'); nr.append(agent, name, add);
  b.append(el('h4', '', 'New profile'), nr, out);
}

// ---------- Plugins & Skills ----------
async function openExtensions() {
  const b = modal('Plugins & Skills');
  profiles = await api.profiles.list();
  const claudeProfiles = profiles.filter((p) => p.agent === 'claude');
  const prof = el('select');
  for (const p of claudeProfiles) { const o = el('option', '', p.name); o.value = p.dir; prof.append(o); }
  prof.value = settings.defaultProfile && claudeProfiles.some((p) => p.dir === settings.defaultProfile) ? settings.defaultProfile : claudeProfiles.find((p) => p.isDefault)?.dir || '';
  const proj = el('select');
  proj.append(Object.assign(el('option', '', '(no project)'), { value: '' }));
  for (const d of [...new Set(sessions.filter((s) => s.host === 'local').map((s) => s.cwd))]) proj.append(Object.assign(el('option', '', d), { value: d }));
  const tabs = el('div', 'tabs');
  const tP = btn('Plugins', () => show('plugins')), tS = btn('Skills', () => show('skills'));
  tabs.append(tP, tS);
  const head = el('div', 'row-item'); head.append('Profile', prof, 'Project', proj);
  const content = el('div', 'rows');
  b.append(head, tabs, content, note('Changes apply to new sessions. Restart running sessions to pick them up.'));
  let tab = 'plugins';
  prof.onchange = () => show(tab); proj.onchange = () => show(tab);

  async function show(which) {
    tab = which;
    tP.classList.toggle('on', which === 'plugins'); tS.classList.toggle('on', which === 'skills');
    content.textContent = ''; content.append(note('Loading…'));
    if (which === 'plugins') await drawPlugins(); else await drawSkills();
  }

  async function act(action, target, opts) {
    const r = await api.ext.pluginAction(prof.value, action, target, { cwd: proj.value || undefined, ...opts });
    if (!r.ok) alertBox(r.output || 'failed');
    await show('plugins');
  }

  async function drawPlugins() {
    const r = await api.ext.plugins(prof.value);
    content.textContent = '';
    if (!r.ok) { content.append(note(r.error, 'note error')); return; }
    for (const p of r.plugins) {
      const row = el('div', 'row-item');
      const tog = input('', { type: 'checkbox', checked: !!p.enabled, title: p.enabled ? 'enabled' : 'disabled' });
      const pcwd = p.projectPath ? { cwd: p.projectPath } : {}; // project/local-scoped plugins act from their project
      tog.onchange = () => act(tog.checked ? 'enable' : 'disable', p.id, { scope: p.scope, ...pcwd });
      const info = el('div', 'grow');
      info.append(el('div', '', p.id), el('div', 'sub', `v${p.version || '?'} · ${p.scope}${p.projectPath ? ' · ' + p.projectPath : ''}${p.mcpServers ? ' · MCP: ' + Object.keys(p.mcpServers).join(', ') : ''}`));
      row.append(tog, info, btn('update', () => act('update', p.id)), btn('uninstall', () => { if (confirm(`Uninstall ${p.id}?`)) act('uninstall', p.id, { scope: p.scope, ...pcwd }); }));
      content.append(row);
    }
    if (!r.plugins.length) content.append(note('No plugins installed in this profile.'));
    const inst = input('', { placeholder: 'plugin@marketplace' });
    const mk = input('', { placeholder: 'owner/repo, URL or path' });
    const r1 = el('div', 'row-item'); r1.append(inst, btn('Install', () => inst.value.trim() && act('install', inst.value.trim())));
    const r2 = el('div', 'row-item'); r2.append(mk, btn('Add marketplace', () => mk.value.trim() && act('marketplace-add', mk.value.trim())));
    content.append(el('h4', '', 'Add'), r1, r2);
  }

  async function drawSkills() {
    const list = await api.ext.skills(prof.value, proj.value || null);
    content.textContent = '';
    const groups = {};
    for (const s of list) (groups[s.source] ||= []).push(s);
    for (const [src, items] of Object.entries(groups)) {
      content.append(el('h4', '', src));
      for (const s of items) {
        const row = el('div', 'row-item');
        const tog = input('', { type: 'checkbox', checked: s.enabled, disabled: !s.editable,
          title: s.editable ? 'enable/disable' : 'part of a plugin: enable/disable the plugin instead' });
        tog.onchange = async () => { const r = await api.ext.toggleSkill(s.dir, tog.checked); if (!r.ok) alertBox(r.error); show('skills'); };
        const info = el('div', 'grow');
        info.append(el('div', '', s.name), el('div', 'sub', s.description));
        const copyTo = el('select');
        copyTo.append(Object.assign(el('option', '', 'copy to…'), { value: '' }));
        for (const p of claudeProfiles) if (!s.dir.startsWith(p.dir)) copyTo.append(Object.assign(el('option', '', `profile: ${p.name}`), { value: p.dir }));
        for (const d of [...new Set(sessions.filter((x) => x.host === 'local').map((x) => x.cwd))]) copyTo.append(Object.assign(el('option', '', `project: ${d}`), { value: d + '\\.claude' }));
        copyTo.onchange = async () => { if (!copyTo.value) return; const r = await api.ext.copySkill(s.dir, copyTo.value); alertBox(r.ok ? `Copied to ${r.dir}` : r.error); show('skills'); };
        row.append(tog, info, btn('open', () => api.open(s.file)), copyTo);
        content.append(row);
      }
    }
    if (!list.length) content.append(note('No skills found.'));
  }
  show('plugins');
}

function alertBox(text) { const b = modal('Result', false); b.append(el('pre', 'pre', text)); }

// ---------- Health ----------
async function openHealth() {
  const b = modal('Health check', false);
  b.append(note('Checking…'));
  const items = await api.health();
  b.textContent = '';
  for (const i of items) {
    const row = el('div', 'row-item');
    row.append(el('span', i.ok ? 'ok' : 'error', i.ok ? '✔' : '✘'), el('b', '', i.name), el('span', 'sub grow', i.detail));
    b.append(row);
  }
  await Promise.all(settings.vpsList.map(async (c) => {
    const vr = el('div', 'row-item'); vr.append(el('span', '', '…'), el('b', '', vpsName({ vpsId: c.id })), el('span', 'sub grow', 'checking'));
    b.append(vr);
    const r = await api.vps.check(c.id);
    vr.children[0].textContent = r.ok ? '✔' : '✘'; vr.children[0].className = r.ok ? 'ok' : 'error';
    vr.children[2].textContent = r.ok ? Object.entries(r.info).map(([k, v]) => `${k}=${v}`).join('  ') : (r.error || r.state);
  }));
}

document.getElementById('btn-settings').onclick = openSettings;
document.getElementById('btn-profiles').onclick = openProfiles;
document.getElementById('btn-ext').onclick = openExtensions;
document.getElementById('btn-health').onclick = openHealth;

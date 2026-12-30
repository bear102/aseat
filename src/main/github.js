// GitHub sign-in for everyone who uses the app: each user connects their own account through one
// registered GitHub App (github-app.json: its public client ID and URL name; there is no secret).
// Sign-in is GitHub's device flow. The login (8 h access token + single-use refresh token) is kept
// encrypted in state.json, never in settings (those go to the UI) and never in an agent's environment.
//
// How git gets it: sessions include <data>/github/gitconfig (GIT_CONFIG_PARAMETERS, see sessionEnv). That
// file exists only while connected and points github.com at bin/git-credential-aseat.js, which asks the
// app over the hooks pipe. For repos the user didn't share with ASEAT, or when the app is closed, that
// helper falls back to the user's own git login, and our token is never saved in another credential store.
// VPS (opt-in): only the access token goes there (~/.aseat/github, owner-only), so it lapses by itself.
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const { shq } = require('./util');

const BIN_DIR = path.join(__dirname, '..', '..', 'bin');
const slash = (p) => p.replace(/\\/g, '/');
const MIN = 60000;
const REFRESH_LEFT = 60 * MIN; // renew in the background once less than this is left
const REPOS_FRESH = 30000;     // an unknown repo re-checks the list at most this often
const VPS_DIR = '$HOME/.aseat/github';

class Github extends EventEmitter {
  // crypt: Electron's safeStorage. The rest is overridable for tests.
  constructor({ store, vps, crypt, dir, appConfig, fetch: f, web = 'https://github.com', api = 'https://api.github.com' }) {
    super();
    this.store = store; this.vps = vps; this.crypt = crypt;
    this.dir = path.join(dir, 'github');
    this.cfg = appConfig || require('./github-app.json');
    this.fetch = f || ((...a) => fetch(...a));
    this.web = web; this.api = api;
    this.pending = null;   // sign-in waiting for the user: { userCode, uri, expiresAt }
    this.error = '';
    this.repos = null;     // Set of "owner/repo" (lower case) the user shared with the app
    this.reposAt = 0;
    this.installs = 0;
    this.vpsState = '';    // '' | 'ok' | error text (of any server)
    this._vpsHas = new Map(); // server id -> what we last put there
    vps?.on('state', (v) => { if (v.state === 'ok') this.syncVps(); });
  }

  get saved() { return this.store.data.github || null; }
  connected() { return !!this.saved?.enc; }

  state() {
    const st = this.store.data.settings;
    return { configured: !!this.cfg.clientId, connected: this.connected(), login: this.saved?.login || null,
      pending: this.pending && { userCode: this.pending.userCode, uri: this.pending.uri, expiresAt: this.pending.expiresAt },
      error: this.error, repos: this.repos ? [...this.repos].sort() : null, installs: this.installs,
      installUrl: this.cfg.slug ? `${this.web}/apps/${this.cfg.slug}/installations/new` : null,
      vps: !!st.githubVps, vpsState: this.vpsState, push: st.githubPush || 'ask' };
  }
  _changed() { this.emit('state', this.state()); }

  start() {
    this._writeLocal();
    if (this.connected()) this.loadRepos().catch(() => {});
    this.timer = setInterval(() => this._tick(), 5 * MIN);
    this.timer.unref?.();
    this._tick();
  }
  _tick() {
    const t = this._read();
    if (t?.refresh && t.expiresAt - Date.now() < REFRESH_LEFT) this.token().catch(() => {});
  }

  // ----- sign-in -----
  async _post(url, params) {
    const r = await this.fetch(url, { method: 'POST', headers: { Accept: 'application/json', 'User-Agent': 'aseat' },
      body: new URLSearchParams(params), signal: AbortSignal.timeout(20000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok && !j.error) throw new Error(`GitHub answered ${r.status}`);
    return j;
  }

  async connect() {
    if (!this.cfg.clientId) return { ok: false, error: 'This copy of ASEAT has no GitHub app set up yet (src/main/github-app.json).' };
    if (!this.crypt.isEncryptionAvailable()) return { ok: false, error: 'This PC can\'t store the login encrypted, so signing in is turned off.' };
    this.cancel();
    let d;
    try { d = await this._post(`${this.web}/login/device/code`, { client_id: this.cfg.clientId }); }
    catch (e) { return { ok: false, error: `Can't reach GitHub: ${e.message}` }; }
    if (!d.device_code) return { ok: false, error: d.error_description || d.error || 'GitHub refused to start the sign-in' };
    const p = this.pending = { userCode: d.user_code, uri: d.verification_uri, expiresAt: Date.now() + (d.expires_in || 900) * 1000 };
    this.error = '';
    this._changed();
    this._poll(p, d.device_code, d.interval ?? 5);
    return { ok: true, userCode: p.userCode, uri: p.uri };
  }
  cancel() { if (this.pending) { this.pending = null; this._changed(); } }

  async _poll(p, code, interval) {
    const fail = (msg) => { if (this.pending === p) { this.pending = null; this.error = msg; this._changed(); } };
    while (this.pending === p) {
      await new Promise((r) => setTimeout(r, interval * 1000));
      if (this.pending !== p) return;
      if (Date.now() > p.expiresAt) return fail('The code expired. Try again.');
      let r;
      try {
        r = await this._post(`${this.web}/login/oauth/access_token`, { client_id: this.cfg.clientId, device_code: code,
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code' });
      } catch { continue; } // offline for a moment: keep waiting until the code expires
      if (this.pending !== p) { if (r.access_token) this._revoke([r.access_token, r.refresh_token]); return; } // cancelled meanwhile
      if (r.access_token) {
        try {
          const t = tokensFrom(r);
          const me = await this._api('GET', '/user', null, t.access);
          if (this.pending !== p) return void this._revoke([t.access, t.refresh]);
          const old = this._read();
          this.pending = null;
          this._write(t, me.login);
          if (old) this._revoke([old.access, old.refresh]);
        } catch (e) { return fail(`Signed in, but couldn't read the account: ${e.message}`); }
        this._writeLocal();
        await this.loadRepos().catch(() => {});
        this._changed();
        return;
      }
      if (r.error === 'slow_down') interval = r.interval || interval + 5;
      else if (r.error !== 'authorization_pending') {
        return fail({ access_denied: 'Sign-in was cancelled on GitHub.', expired_token: 'The code expired. Try again.' }[r.error] || r.error_description || r.error || 'Sign-in failed');
      }
    }
  }

  async disconnect() {
    this.cancel();
    const t = this._read();
    if (this.store.data.settings.githubVps) this._toClean(...this.vps.linux().map((v) => v.id));
    delete this.store.data.github;
    this.store.flush();
    this.repos = null; this.installs = 0; this.error = '';
    this._writeLocal();
    this._changed();
    const revoked = t ? await this._revoke([t.access, t.refresh]) : true;
    await this.syncVps();
    return { ok: true, revoked, vpsPending: Object.keys(this.store.data.githubVpsClean || {}).length > 0 };
  }
  // GitHub's public "revoke these credentials" endpoint: the app has no secret to use the owner-only one.
  async _revoke(list) {
    try {
      const r = await this.fetch(`${this.api}/credentials/revoke`, { method: 'POST', signal: AbortSignal.timeout(15000),
        headers: { Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'aseat' },
        body: JSON.stringify({ credentials: list.filter(Boolean) }) });
      return r.status === 202;
    } catch { return false; }
  }

  // ----- tokens -----
  _read() {
    if (!this.saved?.enc) return null;
    try { return JSON.parse(this.crypt.decryptString(Buffer.from(this.saved.enc, 'base64'))); } catch { return null; }
  }
  _write(t, login = this.saved?.login) {
    this.store.data.github = { login, enc: this.crypt.encryptString(JSON.stringify(t)).toString('base64') };
    this.store.flush(); // at once: refresh tokens work only once, so losing the new one would sign the user out
  }

  // A token that is valid for at least a few minutes. Renewals are shared: a second one at the same
  // time would reuse a spent refresh token.
  async token() {
    const t = this._read();
    if (!t) return null;
    if (!t.expiresAt || t.expiresAt - Date.now() > REFRESH_LEFT) return t;
    this._renewing ||= this._renew(t).finally(() => { this._renewing = null; });
    const n = await this._renewing;
    return n && (!n.expiresAt || n.expiresAt > Date.now() + 10000) ? n : null;
  }
  async _renew(t) {
    if (!t.refresh) return t;
    let r;
    try {
      r = await this._post(`${this.web}/login/oauth/access_token`, { client_id: this.cfg.clientId, grant_type: 'refresh_token', refresh_token: t.refresh });
    } catch { return t; } // offline: the current token may still have time left
    if (this._read()?.refresh !== t.refresh) { if (r.access_token) this._revoke([r.access_token, r.refresh_token]); return this._read(); } // disconnected or signed in again meanwhile
    if (!r.access_token) {
      if (r.error !== 'bad_refresh_token') return t;
      this.store.data.github = { login: this.saved.login };
      this.store.flush();
      this.error = 'GitHub signed you out (this happens after 6 months unused, or if you removed access). Sign in again.';
      this._writeLocal(); this.syncVps(); this._changed();
      return null;
    }
    const n = tokensFrom(r);
    this._write(n);
    this.syncVps();
    return n;
  }

  // ----- GitHub API -----
  async _api(method, p, body, access) {
    access ||= (await this.token())?.access;
    if (!access) throw new Error('Not connected to GitHub');
    const r = await this.fetch(this.api + p, { method, signal: AbortSignal.timeout(20000),
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${access}`, 'X-GitHub-Api-Version': '2026-03-10', 'User-Agent': 'aseat',
        ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error([j.message, ...(j.errors || []).map((e) => e.message)].filter(Boolean).join(' ') || `GitHub answered ${r.status}`), { status: r.status });
    return j;
  }
  async _all(p, key) {
    const out = [];
    for (let page = 1; page <= 50; page++) {
      const items = (await this._api('GET', `${p}?per_page=100&page=${page}`))[key] || [];
      out.push(...items);
      if (items.length < 100) break;
    }
    return out;
  }
  loadRepos() {
    this._loading ||= (async () => {
      const who = this.saved?.enc && this.saved.login;
      const installs = await this._all('/user/installations', 'installations');
      const lists = await Promise.all(installs.map((i) => this._all(`/user/installations/${i.id}/repositories`, 'repositories')));
      if (!this.connected() || this.saved.login !== who) return;
      this.installs = installs.length;
      this.repos = new Set(lists.flat().map((r) => r.full_name.toLowerCase()));
      this.reposAt = Date.now();
      this._changed();
      this.syncVps();
    })().finally(() => { this._loading = null; });
    return this._loading;
  }

  // The credential helper asks: which login for this repo? null = use the user's own git login.
  async credentialFor(p) {
    if (!this.connected()) return null;
    const repo = repoPath(p);
    if (!repo) return null;
    if (!this.repos?.has(repo) && Date.now() - this.reposAt > REPOS_FRESH) await this.loadRepos().catch(() => {});
    if (!this.repos?.has(repo)) return null;
    const t = await this.token();
    return t && { username: 'x-access-token', password: t.access };
  }

  async createRepo({ name, description, isPrivate = true }) {
    if (!/^[\w.-]{1,100}$/.test(name || '')) return { ok: false, error: 'Name: letters, digits, - _ and . only (max 100).' };
    try {
      const r = await this._api('POST', '/user/repos', { name, description: description || undefined, private: isPrivate !== false });
      this.repos ||= new Set();
      this.repos.add(r.full_name.toLowerCase()); // GitHub gives the app access to repos it creates
      this.syncVps(); this._changed();
      return { ok: true, fullName: r.full_name, url: r.html_url, cloneUrl: r.clone_url };
    } catch (e) {
      if (e.status === 403 || e.status === 404) return { ok: false, needsInstall: true, error: `GitHub refused: ${e.message}. ASEAT has to be installed on your GitHub account first (Choose repos).` };
      return { ok: false, error: e.message };
    }
  }

  // ----- what sessions see -----
  // Always added to sessions: a missing include file is ignored by git, so connecting and disconnecting
  // also take effect in sessions that are already running.
  // One variable (what `git -c` uses) rather than GIT_CONFIG_COUNT/KEY/VALUE: Codex can drop variables
  // with KEY in the name, and git refuses to run at all with only some of those set.
  sessionEnv(env = {}) {
    const inc = shq(`include.path=${slash(path.join(this.dir, 'gitconfig'))}`);
    const had = (env.GIT_CONFIG_PARAMETERS || '').split(inc).join('').trim();
    return { GIT_CONFIG_PARAMETERS: had ? `${had} ${inc}` : inc, AT_GIT_INCLUDE: inc };
  }
  binDir() { return path.join(this.dir, 'bin'); } // gh wrapper; exists only while connected

  _writeLocal() {
    try {
      if (!this.connected()) { fs.rmSync(this.dir, { recursive: true, force: true }); return; }
      fs.mkdirSync(this.binDir(), { recursive: true });
      const gh = slash(path.join(BIN_DIR, 'gh-aseat.js'));
      fs.writeFileSync(path.join(this.binDir(), 'gh'), `#!/bin/sh\nexec node "${gh}" "$@"\n`);
      fs.writeFileSync(path.join(this.binDir(), 'gh.cmd'), `@echo off\r\nnode "${gh}" %*\r\n`);
      fs.writeFileSync(path.join(this.dir, 'gitconfig'), gitconfig(this.web, `!node ${shq(slash(path.join(BIN_DIR, 'git-credential-aseat.js')))}`));
    } catch (e) { this.error = `Couldn't set up git: ${e.message}`; }
  }

  // Servers that may hold a login we have to remove one day: { id: true }.
  _toClean(...ids) { const c = (this.store.data.githubVpsClean ||= {}); for (const id of ids) c[id] = true; }
  // A server is about to be removed from Settings: take the login off it. If it can't be reached, that
  // login lapses by itself within 8 hours.
  async leaveVps(v) {
    if (this.store.data.githubVpsClean?.[v.id] && v.state === 'ok') await v.run('rm -rf "$HOME/.aseat/github"');
    delete this.store.data.githubVpsClean?.[v.id];
    this._vpsHas.delete(v.id);
  }

  // Bring ~/.aseat/github on every VPS in line with the settings. One sync at a time, the latest wins.
  syncVps() {
    this._syncAgain = true;
    this._syncing ||= (async () => {
      while (this._syncAgain) { this._syncAgain = false; await this._syncVps().catch((e) => { this.vpsState = e.message; }); }
    })().finally(() => { this._syncing = null; });
    return this._syncing;
  }
  async _syncVps() {
    if (!this.vps) return;
    const on = this.connected() && this.store.data.settings.githubVps;
    const up = this.vps.linux().filter((v) => v.state === 'ok'); // runs again when another one answers
    if (!on) {
      this.vpsState = '';
      await Promise.all(up.filter((v) => this.store.data.githubVpsClean?.[v.id]).map(async (v) => {
        const r = await v.run('rm -rf "$HOME/.aseat/github"');
        if (r.code === 0) { delete this.store.data.githubVpsClean[v.id]; this.store.save(); this._vpsHas.delete(v.id); }
      }));
      return;
    }
    if (!up.length) return;
    const t = await this.token();
    if (!t) return;
    const errors = await Promise.all(up.map(async (v) => {
      const err = await this._putLogin(v, t);
      return err && (this.vps.many() ? `${v.name}: ${err}` : err);
    }));
    const was = this.vpsState;
    this.vpsState = errors.filter(Boolean).join('; ') || 'ok';
    if (this.vpsState !== was) this._changed();
  }
  // Returns an error text, or '' when the server has the current login.
  async _putLogin(vps, t) {
    const repos = [...(this.repos || [])].sort().join('\n');
    const has = `${vps.host()}|${t.access}|${repos}`;
    if (this._vpsHas.get(vps.id) === has) return '';
    this._toClean(vps.id); // from here on there may be something to remove
    this.store.save();
    // Everything goes over stdin, so the token never shows up in a process list.
    const file = (name, text, mode = 600) => `cat > "$d/${name}.tmp" <<'ASEAT_EOF'\n${text.replace(/\r\n/g, '\n').replace(/\n$/, '')}\nASEAT_EOF\nchmod ${mode} "$d/${name}.tmp" && mv "$d/${name}.tmp" "$d/${name}"\n`;
    const bin = (f) => fs.readFileSync(path.join(BIN_DIR, 'vps', f), 'utf8');
    const script = `set -e\numask 077\nd="${VPS_DIR}"\nmkdir -p "$d/bin"\n` +
      file('git-credential', bin('git-credential'), 700) + file('bin/gh', bin('gh'), 700) + file('repos', repos) +
      file('token', `${Math.floor((t.expiresAt || Date.now() + 365 * 864e5) / 1000)}\n${t.access}`) +
      file('gitconfig', gitconfig(this.web, '!"$HOME/.aseat/github/git-credential"'));
    const r = await vps.run('sh -s', { input: script });
    if (r.code === 0) { this._vpsHas.set(vps.id, has); return ''; }
    this._vpsHas.delete(vps.id);
    return r.stderr.trim() || 'ssh failed';
  }
}

function tokensFrom(r) {
  return { access: r.access_token, refresh: r.refresh_token || null, expiresAt: r.expires_in ? Date.now() + r.expires_in * 1000 : null };
}
// "Owner/Repo.git/info/lfs" -> "owner/repo"
function repoPath(p) {
  const [owner, repo] = String(p || '').toLowerCase().replace(/^\/+/, '').split('/');
  return owner && repo ? `${owner}/${repo.replace(/\.git$/, '')}` : null;
}
// The empty helper clears the inherited ones, so git never offers our token to them for saving.
function gitconfig(web, helper) {
  return `# Written by ASEAT while GitHub is connected; removed on disconnect.\n[credential "${web}"]\n\thelper =\n\thelper = "${helper.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"\n\tuseHttpPath = true\n`;
}
// Shell prefix for git commands the app runs on the VPS (same include as VPS sessions).
const VPS_GIT_ENV = `export GIT_CONFIG_PARAMETERS="'include.path=${VPS_DIR}/gitconfig'"; `;

module.exports = { Github, repoPath, VPS_GIT_ENV };

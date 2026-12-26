// VPS access over plain ssh (uses your ssh config).
// Nothing to install on the server except tmux (and claude/codex).
const { EventEmitter } = require('events');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream/promises');
const { safeStorage } = require('electron');
const { resolveExe, run } = require('./util');
const BIN_DIR = path.join(__dirname, '..', '..', 'bin').replace('app.asar', 'app.asar.unpacked');

class Vps extends EventEmitter {
  constructor(store, hooks) {
    super();
    this.store = store;
    this.hooks = hooks;
    this.tailProc = null;
    this.tailRetries = 0;
    this.state = 'unknown'; // unknown | checking | ok | down | off
    this.error = '';        // why it is down
    this.checkedAt = 0;
  }

  host() { return this.store.data.settings.vpsHost || 'vps'; }
  enabled() { return !!this.store.data.settings.vpsHost; }
  _ssh() { return resolveExe('ssh') || 'ssh'; }

  // ssh options + host. Optional key file (settings.vpsKey) so no ~/.ssh/config entry is needed.
  // keepalive: probe a dead connection in about 45 s instead of hanging.
  sshArgs() {
    const st = this.store.data.settings;
    const auth = st.vpsAuth === 'password' ? ['-o', 'PreferredAuthentications=password,keyboard-interactive', '-o', 'PubkeyAuthentication=no', '-o', 'NumberOfPasswordPrompts=1']
      : st.vpsKey ? ['-i', st.vpsKey, '-o', 'IdentitiesOnly=yes'] : [];
    return ['-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', ...auth, this.host()];
  }

  // Non-interactive ssh: BatchMode for keys; for a password, ssh asks bin/askpass instead of a prompt.
  batchArgs() { return this.store.data.settings.vpsAuth === 'password' ? [] : ['-o', 'BatchMode=yes']; }

  // Env for any ssh we spawn. Password mode: SSH_ASKPASS feeds the decrypted password.
  sshEnv(base = process.env) {
    const st = this.store.data.settings;
    if (st.vpsAuth !== 'password' || !st.vpsPasswordEnc) return base;
    let pw = '';
    try { pw = safeStorage.decryptString(Buffer.from(st.vpsPasswordEnc, 'base64')); } catch {}
    return { ...base, SSH_ASKPASS: path.join(BIN_DIR, 'askpass.cmd'), SSH_ASKPASS_REQUIRE: 'force', DISPLAY: base.DISPLAY || ':0',
      AT_VPS_PW: pw, AT_NODE: process.execPath, ELECTRON_RUN_AS_NODE: '1' };
  }

  // Run a command on the VPS. Resolves { code, stdout, stderr }.
  run(cmd, { input, timeout = 20000 } = {}) {
    return new Promise((resolve) => {
      const p = spawn(this._ssh(), [...this.batchArgs(), ...this.sshArgs(), cmd], { windowsHide: true, env: this.sshEnv() });
      let out = '', err = '';
      const t = setTimeout(() => { p.kill(); resolve({ code: 124, stdout: out, stderr: 'timeout' }); }, timeout);
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (err += d));
      p.on('error', (e) => { clearTimeout(t); resolve({ code: 127, stdout: '', stderr: String(e) }); });
      p.on('close', (code) => { clearTimeout(t); resolve({ code, stdout: out, stderr: err }); });
      if (input != null) p.stdin.end(input); else p.stdin.end();
    });
  }

  // Run a command on the VPS and save what it prints, byte for byte, in a new file.
  async fetch(cmd, file) {
    const p = spawn(this._ssh(), [...this.batchArgs(), ...this.sshArgs(), cmd], { windowsHide: true, env: this.sshEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => (err += d));
    const done = new Promise((resolve, reject) => { p.on('error', reject); p.on('close', resolve); });
    const [code] = await Promise.all([done, pipeline(p.stdout, fs.createWriteStream(file, { flags: 'wx' }))]);
    if (code) throw new Error(err.trim() || 'Couldn\'t get the file from the VPS');
  }

  // true = alive, false = no such session, null = could not reach VPS
  async tmuxAlive(name) {
    const r = await this.run(`tmux has-session -t ${name} 2>/dev/null && echo yes || echo no`);
    if (r.code !== 0) return null;
    return r.stdout.trim() === 'yes';
  }

  _set(state, error = '') {
    this.state = state; this.error = error;
    if (state !== 'checking') this.checkedAt = Date.now();
    this.emit('state', state, error);
  }

  // Keep the state current: cheap to call often (timer, window focus, selecting a VPS session).
  // maxAge: skip if checked more recently than this. force: check now, and show "checking".
  async poll({ maxAge = 0, force = false } = {}) {
    if (this._polling) { await this._polling; if (!force) return; }
    if (!force && Date.now() - this.checkedAt < maxAge) return;
    // Login refused: retrying on a timer won't help and could get this PC banned (fail2ban).
    if (!force && this.state === 'down' && /permission denied|host key verification/i.test(this.error)) return;
    const p = this._poll(force).finally(() => { if (this._polling === p) this._polling = null; });
    this._polling = p;
    return p;
  }
  async _poll(force) {
    if (this.enabled() && this.state === 'ok' && !force) {
      // One dropped packet isn't an outage: try twice before a full check reports it down.
      for (let i = 0; i < 2; i++) {
        if ((await this.run('true', { timeout: 12000 })).code === 0) { this._set('ok'); return; }
      }
    }
    if (this.enabled() && (force || this.state === 'unknown')) this._set('checking');
    await this.check();
  }

  async check() {
    if (!this.enabled()) { this._set('off'); return { ok: false, state: 'off' }; }
    const r = await this.run('echo "home=$HOME"; echo "cpus=$(nproc)"; free -g | awk \'/Mem/{print "ram_gb="$2}\'; ' +
      'for c in tmux claude codex git node; do printf "%s=" $c; command -v $c >/dev/null && echo ok || echo missing; done; ' +
      'uptime | sed "s/.*load average: /load=/"');
    if (r.code !== 0) { this._set('down', r.stderr.trim()); return { ok: false, state: 'down', error: r.stderr.trim() }; }
    const info = {};
    for (const line of r.stdout.split('\n')) { const i = line.indexOf('='); if (i > 0) info[line.slice(0, i)] = line.slice(i + 1).trim(); }
    this.home = info.home || '/root';
    this.hooks.vpsHome = this.home;
    this._set('ok');
    return { ok: true, state: 'ok', info };
  }

  // Before starting a VPS claude session: write its hook settings file.
  async prepareSession(rec) {
    const dir = `${this.home || '/root'}/.aseat`;
    const r = await this.run(`mkdir -p ${dir} && touch ${dir}/events.log && cat > ${dir}/${rec.id}.json`, { input: this.hooks.vpsSettingsJson() });
    if (r.code === 0) await this.installAtctl();
    return r.code === 0;
  }

  // atctl on the VPS so VPS agents can see and message other sessions, and codex-hook for Codex's
  // status signals (once per app run).
  async installAtctl() {
    if (this.atctlInstalled) return;
    let ok = true;
    for (const name of ['atctl', 'codex-hook']) {
      const src = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'bin', name), 'utf8').replace(/\r\n/g, '\n');
      const f = `~/.aseat/bin/${name}`; // write + rename: a running session may be using the old copy
      const r = await this.run(`mkdir -p ~/.aseat/bin ~/.aseat/replies && cat > ${f}.tmp && chmod +x ${f}.tmp && mv ${f}.tmp ${f}`, { input: src });
      ok = ok && r.code === 0;
    }
    this.atctlInstalled = ok;
  }

  // Copy the sessions snapshot to the VPS for atctl there.
  async pushPeers(json) {
    if (this.state !== 'ok') return;
    await this.run('mkdir -p ~/.aseat && cat > ~/.aseat/peers.json.tmp && mv ~/.aseat/peers.json.tmp ~/.aseat/peers.json', { input: json });
  }

  // Answer a VPS atctl send.
  async reply(nonce, r) {
    if (!/^[a-z0-9]+$/.test(nonce || '')) return;
    await this.run(`mkdir -p ~/.aseat/replies && cat > ~/.aseat/replies/${nonce}`, { input: JSON.stringify(r) });
  }

  // One long-lived ssh connection that streams hook events from all VPS sessions.
  startTail() {
    if (!this.enabled() || this.tailProc) return;
    const p = spawn(this._ssh(), [...this.batchArgs(), ...this.sshArgs(),
      'mkdir -p ~/.aseat && touch ~/.aseat/events.log && tail -n0 -F ~/.aseat/events.log'], { windowsHide: true, env: this.sshEnv() });
    this.tailProc = p;
    let buf = '';
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', (d) => {
      this.tailRetries = 0;
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { this.hooks.vpsLine(buf.slice(0, i)); buf = buf.slice(i + 1); }
    });
    p.on('error', () => {});
    p.on('close', () => {
      this.tailProc = null;
      if (this._stopped) return;
      const delay = Math.min(60000, 2000 * 2 ** this.tailRetries++);
      setTimeout(() => this.startTail(), delay);
    });
  }

  stopTail() { this._stopped = true; try { this.tailProc?.kill(); } catch {} }

  // List folders under the VPS projects dir (for the new-session dialog).
  async listProjects() {
    const base = this.store.data.settings.vpsBaseDir || '/root/projects';
    const r = await this.run(`ls -1d ${base}/*/ 2>/dev/null`);
    return r.stdout.split('\n').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean);
  }

  // Offload: push the local branch to origin, then clone/fetch it on the VPS.
  async syncRepo(localDir, remoteDir) {
    const branch = (await run('git', ['-C', localDir, 'rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim();
    const url = (await run('git', ['-C', localDir, 'remote', 'get-url', 'origin'])).stdout.trim();
    if (!branch || !url) return { ok: false, error: 'local folder needs a git remote "origin"' };
    const push = await run('git', ['-C', localDir, 'push', '-u', 'origin', branch], { env: { ...process.env, ...this.github?.sessionEnv(process.env) } });
    if (push.code !== 0) return { ok: false, error: push.stderr };
    const q = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
    // Never pull one repo into a folder that already holds a different one.
    const there = await this.run(`git -C ${q(remoteDir)} config --get remote.origin.url 2>/dev/null`);
    const same = (a, b) => a.replace(/\.git$/, '').replace(/^git@([^:]+):/, 'https://$1/').toLowerCase() ===
      b.replace(/\.git$/, '').replace(/^git@([^:]+):/, 'https://$1/').toLowerCase();
    if (there.stdout.trim() && !same(there.stdout.trim(), url)) {
      return { ok: false, error: `${remoteDir} on the VPS already holds a different repo (${there.stdout.trim()}). Pick another folder.` };
    }
    const r = await this.run(`${require('./github').VPS_GIT_ENV}if [ -d ${q(remoteDir)}/.git ]; then cd ${q(remoteDir)} && git fetch -q origin && git checkout -q ${q(branch)} && git pull -q --ff-only; ` +
      `else git clone -q -b ${q(branch)} ${q(url)} ${q(remoteDir)}; fi`, { timeout: 300000 });
    return r.code === 0 ? { ok: true, branch } : { ok: false, error: r.stderr };
  }
}

module.exports = { Vps };

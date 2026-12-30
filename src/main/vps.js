// VPS access over plain ssh (uses your ssh config).
// Nothing to install on the server except tmux (and claude/codex).
// A server with kind 'windows' runs the same commands through Git for Windows' bash (shell() below), with psmux as
// its tmux. Paths there are written the bash way, /c/Users/me; winPath() turns them into C:/Users/me for programs.
const { EventEmitter } = require('events');
const crypto = require('crypto');
const zlib = require('zlib');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream/promises');
const { safeStorage } = require('electron');
const { resolveExe, run } = require('./util');
const BIN_DIR = path.join(__dirname, '..', '..', 'bin').replace('app.asar', 'app.asar.unpacked');

const BASE = '/root/projects';
// Asked of a Windows server. As base64, so neither cmd nor PowerShell (whichever is its login shell) touches the quotes.
const winCommand = (script) => `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "& ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(script).toString('base64')}'))))"`;
const GIT_BASH = 'C:\\Program Files\\Git\\bin\\bash.exe';
const winPath = (p) => String(p).replace(/^\/([a-z])(?=\/|$)/i, (m, d) => `${d.toUpperCase()}:`).replace(/^([A-Z]:)$/, '$1/');
const bashPath = (p) => String(p).replace(/\\/g, '/').replace(/^([a-z]):(?=\/|$)/i, (m, d) => `/${d.toLowerCase()}`);
// What sessions on a Windows server need: name -> what to install.
const WIN_NEEDS = { bash: 'Git for Windows', psmux: 'psmux (in %LOCALAPPDATA%\\Programs\\psmux)', pwsh: 'PowerShell 7', claude: 'Claude Code' };
const WIN_CHECK = winCommand(`
$env:Path = "$env:USERPROFILE\\.local\\bin;$env:LOCALAPPDATA\\Programs\\psmux;$env:Path"
"home=$env:USERPROFILE"; "system=$([Environment]::OSVersion.VersionString)"; "cpus=$env:NUMBER_OF_PROCESSORS"
"bash=" + $(if (Test-Path "${GIT_BASH}") { "ok" } else { "missing" })
foreach ($c in "git", "node", "python", "claude", "codex", "psmux", "pwsh") { "$c=" + $(if (Get-Command $c -ErrorAction SilentlyContinue) { "ok" } else { "missing" }) }
exit 0`);

// One server. Its settings are an entry in settings.vpsList, looked up by id each time.
class Vps {
  constructor(pool, id) {
    this.pool = pool;
    this.id = id;
    this.hooks = pool.hooks;
    this.tailProc = null;
    this.tailRetries = 0;
    this.state = 'unknown'; // unknown | checking | ok | down | off
    this.error = '';        // why it is down
    this.checkedAt = 0;
  }

  cfg() { return this.pool.configs().find((c) => c.id === this.id) || {}; } // {}: removed in Settings
  get name() { return this.cfg().name || 'VPS'; }
  host() { return this.cfg().host || ''; }
  enabled() { return !!this.cfg().host; }
  windows() { return this.cfg().kind === 'windows'; }
  base() { const b = this.cfg().baseDir; return this.windows() ? (/^\/[a-z]\//.test(b || '') ? b : `${bashPath(this.home || 'C:/Users/Public')}/projects`) : b || BASE; }
  // A bash command as this server's login shell takes it. Windows: as base64, since cmd would mangle the quotes.
  shell(cmd) {
    if (!this.windows()) return cmd;
    const script = `PATH="$HOME/.local/bin:$HOME/AppData/Local/Programs/psmux:$PATH"\n${cmd}\n`;
    const line = (b64, how) => `"${GIT_BASH}" -c "source <(echo ${b64} | ${how})"`;
    const plain = line(Buffer.from(script).toString('base64'), 'base64 -d');
    return plain.length < 8000 ? plain : line(zlib.gzipSync(script).toString('base64'), 'base64 -d | gzip -d'); // cmd takes 8191 characters
  }
  _ssh() { return resolveExe('ssh') || 'ssh'; }

  // ssh options + host. Optional key file (cfg.key) so no ~/.ssh/config entry is needed.
  // keepalive: probe a dead connection in about 45 s instead of hanging.
  sshArgs() {
    const c = this.cfg();
    const auth = c.auth === 'password' ? ['-o', 'PreferredAuthentications=password,keyboard-interactive', '-o', 'PubkeyAuthentication=no', '-o', 'NumberOfPasswordPrompts=1']
      : c.key ? ['-i', c.key, '-o', 'IdentitiesOnly=yes'] : [];
    return ['-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', ...auth, this.host()];
  }

  // Non-interactive ssh: BatchMode for keys; for a password, ssh asks bin/askpass instead of a prompt.
  batchArgs() { return this.cfg().auth === 'password' ? [] : ['-o', 'BatchMode=yes']; }

  // Env for any ssh we spawn. Password mode: SSH_ASKPASS feeds the decrypted password.
  sshEnv(base = process.env) {
    const c = this.cfg();
    if (c.auth !== 'password' || !c.passwordEnc) return base;
    let pw = '';
    try { pw = safeStorage.decryptString(Buffer.from(c.passwordEnc, 'base64')); } catch {}
    return { ...base, SSH_ASKPASS: path.join(BIN_DIR, 'askpass.cmd'), SSH_ASKPASS_REQUIRE: 'force', DISPLAY: base.DISPLAY || ':0',
      AT_VPS_PW: pw, AT_NODE: process.execPath, ELECTRON_RUN_AS_NODE: '1' };
  }

  // Run a bash command on the VPS. Resolves { code, stdout, stderr }. raw: for the login shell as it is.
  run(cmd, { input, timeout = 20000, raw = false } = {}) {
    if (!this.enabled()) return Promise.resolve({ code: 255, stdout: '', stderr: 'this VPS is not in Settings any more' });
    return new Promise((resolve) => {
      const p = spawn(this._ssh(), [...this.batchArgs(), ...this.sshArgs(), raw ? cmd : this.shell(cmd)], { windowsHide: true, env: this.sshEnv() });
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
    if (!this.enabled()) throw new Error('This VPS is not in Settings any more');
    const p = spawn(this._ssh(), [...this.batchArgs(), ...this.sshArgs(), this.shell(cmd)], { windowsHide: true, env: this.sshEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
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
    this.pool.emit('state', this);
  }

  // Its address or login changed: forget what we knew about the old one.
  reset() {
    this.state = 'unknown'; this.error = ''; this.checkedAt = 0; this.home = null;
    this.atctlInstalled = false; this.restored = false; this.tailRetries = 0;
    try { this.tailProc?.kill(); } catch {} // starts again by itself, at the new address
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
        if ((await this.run('exit 0', { timeout: 12000, raw: true })).code === 0) { this._set('ok'); return; }
      }
    }
    if (this.enabled() && (force || this.state === 'unknown')) this._set('checking');
    await this.check();
  }

  async check() {
    if (!this.enabled()) { this._set('off'); return { ok: false, state: 'off' }; }
    if (this.windows()) return this._checkWindows();
    const r = await this.run('echo "home=$HOME"; echo "cpus=$(nproc)"; free -g | awk \'/Mem/{print "ram_gb="$2}\'; ' +
      'for c in tmux claude codex git node; do printf "%s=" $c; command -v $c >/dev/null && echo ok || echo missing; done; ' +
      'uptime | sed "s/.*load average: /load=/"');
    if (r.code !== 0) {
      const win = /is not recognized as|The system cannot find the path|ParserError|CommandNotFoundException/.test(r.stderr + r.stdout);
      return this._down(win ? 'This looks like a Windows server. In Settings, set its type to Windows.' : r.stderr.trim());
    }
    const info = facts(r.stdout);
    this.home = info.home || '/root';
    this._set('ok');
    return { ok: true, state: 'ok', info };
  }

  _down(error) { this._set('down', error); return { ok: false, state: 'down', error }; }
  async _checkWindows() {
    const r = await this.run(WIN_CHECK, { raw: true });
    const info = facts(r.stdout);
    if (r.code !== 0 || !info.home) {
      return this._down(/not found/.test(r.stderr) && r.code === 127 ? 'This looks like a Linux server. In Settings, set its type to Linux.' : r.stderr.trim() || 'no answer from PowerShell');
    }
    this.home = info.home.replace(/\\/g, '/');
    this.missing = Object.keys(WIN_NEEDS).filter((k) => info[k] !== 'ok').map((k) => WIN_NEEDS[k]);
    const c = this.cfg();
    if (c.id && c.baseDir !== this.base()) { c.baseDir = this.base(); this.pool.store.save(); }
    this._set('ok');
    return { ok: true, state: 'ok', info };
  }

  // Why this agent can't run here, or null.
  cant(agent) {
    if (!this.windows()) return null;
    if (agent === 'codex') return `Codex doesn't run on Windows servers yet: use Claude on "${this.name}"`;
    const missing = (this.missing || []).filter((m) => agent === 'claude' || m !== WIN_NEEDS.claude);
    return missing.length ? `"${this.name}" still needs: ${missing.join(', ')}` : null;
  }

  // Windows: the script that starts a session (tmux and ssh limit how long a command can be), and the command
  // for `ssh -t` that opens it in psmux, or attaches if it already exists.
  async winLaunch(rec, { exe, args, env, task }) {
    const q = (s) => `'${String(s).replace(/['\u2018-\u201b]/g, '$&$&')}'`; // PowerShell takes curly quotes as quotes too
    const shell = exe === 'bash';
    const script = ['$env:PATH = "$HOME\\.aseat\\bin;$HOME\\.local\\bin;$env:PATH"', '$env:COLORTERM = "truecolor"',
      ...Object.entries(env).map(([k, v]) => `$env:${k} = ${q(v)}`),
      ...(shell ? [] : [`$a = @(${args.map(q).join(', ')})`,
        ...(task ? [`$f = "$HOME\\.aseat\\${rec.id}.task"`, 'if (Test-Path $f) { $a += (Get-Content -Raw -Encoding utf8 $f); Remove-Item $f }'] : []),
        `& ${q(exe)} @a`, 'exit $LASTEXITCODE'])].join('\r\n');
    const r = await this.run(`umask 077; mkdir -p ~/.aseat && cat > ~/.aseat/${rec.id}.ps1`, { input: script });
    if (r.code !== 0) return null;
    const id = `at-${rec.id}`;
    return `%LOCALAPPDATA%\\Programs\\psmux\\tmux.exe new-session -A -s ${id} -c "${winPath(rec.cwd).replace(/"/g, '')}" ` +
      `"pwsh -NoLogo ${shell ? '-NoExit' : '-NoProfile'} -Command . $HOME/.aseat/${rec.id}.ps1" ` + // no quotes: psmux would pass them on
      `; set-option -t ${id} mouse on ; set-option -t ${id} status off ; set-option -s focus-events on ; set-option -s set-clipboard on`;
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
    if (this.windows()) ok = (await this.run('mkdir -p ~/.aseat/bin && cat > ~/.aseat/bin/atctl.cmd', { input: '@node "%~dp0atctl" %*\r\n' })).code === 0; // for PowerShell and cmd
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
    if (!this.enabled() || this.tailProc || this._stopped) return;
    const p = spawn(this._ssh(), [...this.batchArgs(), ...this.sshArgs(),
      this.shell('mkdir -p ~/.aseat && touch ~/.aseat/events.log && ' + (this.windows()
        ? '{ tail -n0 -F ~/.aseat/events.log & p=$!; cat > /dev/null; kill $p; }' // Windows doesn't end it with the connection: stop when stdin closes
        : 'tail -n0 -F ~/.aseat/events.log'))], { windowsHide: true, env: this.sshEnv() });
    this.tailProc = p;
    let buf = '';
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', (d) => {
      this.tailRetries = 0;
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { this.hooks.vpsLine(buf.slice(0, i), this.id); buf = buf.slice(i + 1); }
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
    const r = await this.run(`ls -1d ${this.base()}/*/ 2>/dev/null`);
    return r.stdout.split('\n').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean);
  }

  // Offload: push the local branch to origin, then clone/fetch it on the VPS.
  async syncRepo(localDir, remoteDir) {
    const branch = (await run('git', ['-C', localDir, 'rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim();
    const url = (await run('git', ['-C', localDir, 'remote', 'get-url', 'origin'])).stdout.trim();
    if (!branch || !url) return { ok: false, error: 'local folder needs a git remote "origin"' };
    const push = await run('git', ['-C', localDir, 'push', '-u', 'origin', branch], { env: { ...process.env, ...this.pool.github?.sessionEnv(process.env) } });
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

// "name=value" lines -> object
function facts(text) {
  const info = {};
  for (const line of text.split('\n')) { const i = line.indexOf('='); if (i > 0) info[line.slice(0, i)] = line.slice(i + 1).trim(); }
  return info;
}

// All servers in settings.vpsList. The first one that can hold sessions is the default. Emits 'state' (server) when one changes.
class VpsPool extends EventEmitter {
  constructor(store, hooks) {
    super();
    this.store = store;
    this.hooks = hooks;
    this.map = new Map(); // id -> Vps
    hooks.homeOf = (rec) => this.of(rec).home || '/root';
  }

  configs() { return this.store.data.settings.vpsList; }
  get(id) { if (!this.map.has(id)) this.map.set(id, new Vps(this, id)); return this.map.get(id); }
  of(rec) { return this.get(rec.vpsId || 'vps'); } // the server a session is on
  all() { return this.configs().map((c) => this.get(c.id)); }
  hosts() { return this.all().sort((a, b) => a.windows() - b.windows()); } // Linux first: the first one is the default
  linux() { return this.all().filter((v) => !v.windows()); } // for the GitHub login and team hubs
  main() { return this.hosts()[0] || null; }
  many() { return this.configs().length > 1; }
  // By id, name or address, as a person or agent would type it.
  find(q) {
    const want = String(q ?? '').trim().toLowerCase();
    for (const k of ['id', 'name', 'host']) { const c = this.configs().find((x) => x[k].toLowerCase() === want); if (c) return this.get(c.id); }
    return null;
  }
  // What to call a session's server: only worth a name when there are several.
  label(rec) { return rec.host === 'vps' && this.many() ? this.of(rec).name : null; }
  states() { return this.all().map((v) => ({ id: v.id, name: v.name, state: v.state, error: v.error, base: v.base() })); }

  // Add a server (no id) or change one. passwordEnc: already encrypted, left out to keep the saved one.
  // Returns { ok, id, changed } (changed: it connects differently now) or { ok: false, error }.
  save({ id, name, host, key, auth, passwordEnc, baseDir, kind }) {
    const list = this.configs(), old = id ? list.find((c) => c.id === id) : null;
    if (id && !old) return { ok: false, error: 'That VPS was removed' };
    const text = (v) => String(v ?? '').replace(/[\x00-\x1f\x7f|]+/g, ' ').trim(); // | separates fields in AT_VPS_n
    host = text(host); name = text(name).slice(0, 40); key = text(key);
    if (kind === 'windows') baseDir = bashPath(text(baseDir));
    baseDir = text(baseDir).replace(/(.)\/+$/, '$1') || BASE;
    if (!host) return { ok: false, error: 'Enter the SSH host, e.g. root@1.2.3.4' };
    if (host.startsWith('-') || /\s/.test(host)) return { ok: false, error: `"${host}" isn't an SSH host` };
    kind = kind === 'windows' ? 'windows' : 'linux';
    if (old && kind !== (old.kind || 'linux') && this.store.data.sessions.some((s) => s.host === 'vps' && s.vpsId === id)) return { ok: false, error: 'It has sessions, so its type can\'t change' };
    if (kind === 'windows') auth = 'key'; // only used through atvps, which can't type passwords
    const taken = (n) => list.some((c) => c !== old && c.name.toLowerCase() === n.toLowerCase());
    if (name && taken(name)) return { ok: false, error: `Another VPS is already called "${name}"` };
    if (!name) { const base = old?.name || host.replace(/^.*@/, ''); name = base; for (let i = 2; taken(name); i++) name = `${base}-${i}`; }
    const next = { id: old?.id || (list.length || kind === 'windows' ? 'v' + crypto.randomBytes(4).toString('hex') : 'vps'), name, host, key,
      auth: auth === 'password' ? 'password' : 'key', passwordEnc: passwordEnc || old?.passwordEnc || '', baseDir, kind };
    const changed = !old || ['host', 'key', 'auth', 'passwordEnc'].some((k) => (old[k] || '') !== next[k]) || (old.kind || 'linux') !== kind;
    if (old) Object.assign(old, next); else list.push(next);
    this.store.save();
    if (changed) this.get(next.id).reset();
    return { ok: true, id: next.id, changed };
  }
  makeDefault(id) {
    const list = this.configs(), i = list.findIndex((c) => c.id === id);
    if (i > 0) { list.unshift(...list.splice(i, 1)); this.store.save(); }
  }
  remove(id) {
    const list = this.configs(), i = list.findIndex((c) => c.id === id);
    if (i < 0) return;
    this.get(id).stopTail();
    this.map.delete(id);
    list.splice(i, 1);
    delete this.store.data.settings.recentDirs?.[id];
    for (const k of [id, `codex:${id}`]) delete this.store.data.limits?.[k];
    this.store.save();
  }
  stopTails() { for (const v of this.map.values()) v.stopTail(); }
}

module.exports = { Vps, VpsPool, winCommand, winPath, bashPath };

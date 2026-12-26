// Client for the pty host (src/ptyhost.js). Starts the host if it isn't running and hands out
// pty-like objects ({ pid, onData, onExit, write, resize, kill }) so SessionManager doesn't care
// whether a terminal lives in this process or in the host.
const { EventEmitter } = require('events');
const { spawn } = require('child_process');
const net = require('net');
const os = require('os');
const path = require('path');
const VERSION = require('../ptyhost-version');

const PIPE = process.env.AT_PTY_PIPE || `\\\\.\\pipe\\aseat-pty-${os.userInfo().username}`;
const HOST_JS = path.join(__dirname, '..', 'ptyhost.js');

class PtyClient extends EventEmitter {
  constructor() {
    super();
    this.sock = null;
    this.waiters = new Map(); // id -> { resolve, reject } for spawn / replay
    this.procs = new Map();   // id -> proxy
    this.helloWait = null;
    this.hostVersion = null;
  }

  _startHost() {
    const child = spawn(process.execPath, [HOST_JS], {
      detached: true, stdio: 'ignore', windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
    child.unref();
  }

  _connectOnce() {
    return new Promise((resolve, reject) => {
      const s = net.connect(PIPE);
      s.once('connect', () => resolve(s));
      s.once('error', reject);
    });
  }

  // Connect (starting the host if needed). Returns the host's hello { version, ptys }.
  async connect() {
    let sock;
    try { sock = await this._connectOnce(); }
    catch {
      this._startHost();
      for (let i = 0; i < 40 && !sock; i++) {
        await new Promise((r) => setTimeout(r, 150));
        try { sock = await this._connectOnce(); } catch {}
      }
      if (!sock) throw new Error('could not start the pty host');
    }
    this._attach(sock);
    let hello = await this._hello();
    // Outdated host with nothing running: replace it.
    if (hello.version !== VERSION && !hello.ptys.some((p) => p.alive)) {
      this._send({ t: 'quit' });
      sock.destroy();
      await new Promise((r) => setTimeout(r, 300));
      this._startHost();
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 150));
        try { sock = await this._connectOnce(); break; } catch {}
      }
      this._attach(sock);
      hello = await this._hello();
    }
    this.hostVersion = hello.version;
    return hello;
  }

  _attach(sock) {
    this.sock = sock;
    sock.setEncoding('utf8');
    let buf = '';
    sock.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let m; try { m = JSON.parse(line); } catch { continue; }
        this._onMessage(m);
      }
    });
    sock.on('close', () => {
      if (this.sock !== sock) return;
      this.sock = null;
      // Host gone (crashed or killed): its terminals are gone too.
      for (const [id, p] of this.procs) p._exit(-1);
      this.procs.clear();
      this.emit('disconnected');
    });
    sock.on('error', () => {});
  }

  _hello() {
    return new Promise((resolve) => { this.helloWait = resolve; this._send({ t: 'hello' }); });
  }

  _send(m) { if (this.sock) this.sock.write(JSON.stringify(m) + '\n'); }

  _onMessage(m) {
    if (m.t === 'hello') { this.helloWait?.(m); this.helloWait = null; return; }
    const w = this.waiters.get(m.id);
    if (m.t === 'spawned' && w) { this.waiters.delete(m.id); w.resolve(m.pid); return; }
    if (m.t === 'error' && w) { this.waiters.delete(m.id); w.reject(new Error(m.error)); return; }
    if (m.t === 'replay' && w) { this.waiters.delete(m.id); w.resolve(m); return; }
    const p = this.procs.get(m.id);
    if (!p) return;
    if (m.t === 'data') p._data(m.data);
    else if (m.t === 'exit') { this.procs.delete(m.id); p._exit(m.code); }
  }

  _proxy(id, pid) {
    const dataCbs = [], exitCbs = [];
    const proxy = {
      pid,
      onData: (cb) => dataCbs.push(cb),
      onExit: (cb) => exitCbs.push(cb),
      write: (data) => this._send({ t: 'input', id, data }),
      resize: (cols, rows) => this._send({ t: 'resize', id, cols, rows }),
      kill: () => this._send({ t: 'kill', id }),
      _data: (d) => dataCbs.forEach((cb) => cb(d)),
      _exit: (code) => { exitCbs.forEach((cb) => cb({ exitCode: code })); this._send({ t: 'forget', id }); },
    };
    this.procs.set(id, proxy);
    return proxy;
  }

  // Start a terminal in the host. Resolves to a pty-like proxy.
  async spawn(id, file, args, opts) {
    if (!this.sock) await this.connect();
    const pid = await new Promise((resolve, reject) => {
      this.waiters.set(id, { resolve, reject });
      this._send({ t: 'spawn', id, file, args, cwd: opts.cwd, env: opts.env, cols: opts.cols, rows: opts.rows });
    });
    return this._proxy(id, pid);
  }

  // Re-attach to a terminal that kept running while the app was closed. Returns { proxy, data }.
  async reattach(id, pid) {
    const proxy = this._proxy(id, pid);
    const r = await new Promise((resolve) => { this.waiters.set(id, { resolve, reject: resolve }); this._send({ t: 'replay', id }); });
    return { proxy, data: r.data || '' };
  }

  forget(id) { this._send({ t: 'forget', id }); }
  disconnect() { try { this.sock?.end(); } catch {} this.sock = null; }
}

module.exports = { PtyClient };

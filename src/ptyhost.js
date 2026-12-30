// pty host: a small background process that owns local terminal sessions, so agents keep
// running when the ASEAT window is closed or restarted. The app talks to it over a
// named pipe with JSON lines. Runs under Electron's Node (ELECTRON_RUN_AS_NODE=1).
//
// client -> host: hello | spawn {id,file,args,cwd,env,cols,rows} | replay {id} | input {id,data}
//                 resize {id,cols,rows} | kill {id} | forget {id} | quit
// host -> client: hello {version,ptys} | spawned {id,pid} | error {id,error} | data {id,data,end}
//                 replay {id,data,end} | exit {id,code}
const net = require('net');
const os = require('os');
const fs = require('fs');
const path = require('path');
const pty = require('node-pty');
const { RingBuffer } = require('./main/ringbuffer');

const VERSION = require('./ptyhost-version');
const PIPE = process.env.AT_PTY_PIPE || `\\\\.\\pipe\\aseat-pty-${os.userInfo().username}`;
const LOG = path.join(process.env.APPDATA || os.homedir(), 'aseat', 'ptyhost.log');
const IDLE_EXIT_MS = 5 * 60 * 1000; // quit after 5 min with no live sessions and no app connected

const ptys = new Map();   // id -> { proc, buf, alive, code, pid, pending, timer }
const clients = new Set();
let idleTimer = null;

function log(s) { try { fs.appendFileSync(LOG, `${new Date().toISOString()} ${s}\n`); } catch {} }
function broadcast(msg) { const line = JSON.stringify(msg) + '\n'; for (const c of clients) { try { c.write(line); } catch {} } }

function checkIdle() {
  clearTimeout(idleTimer);
  const live = [...ptys.values()].some((p) => p.alive);
  if (!live && clients.size === 0) idleTimer = setTimeout(() => { log('idle, exiting'); process.exit(0); }, IDLE_EXIT_MS);
}

function spawn(m, sock) {
  if (ptys.get(m.id)?.alive) return sock.write(JSON.stringify({ t: 'spawned', id: m.id, pid: ptys.get(m.id).pid }) + '\n');
  let proc;
  try {
    proc = pty.spawn(m.file, m.args || [], { name: 'xterm-256color', cols: m.cols || 120, rows: m.rows || 30, cwd: m.cwd, env: m.env, useConpty: true });
  } catch (e) {
    return sock.write(JSON.stringify({ t: 'error', id: m.id, error: String(e.message || e) }) + '\n');
  }
  const p = { proc, buf: new RingBuffer(), alive: true, code: null, pid: proc.pid, pending: '', timer: null };
  ptys.set(m.id, p);
  log(`spawn ${m.id} pid=${proc.pid} ${m.file}`);
  proc.onData((d) => {
    p.buf.push(d);
    p.pending += d;
    if (!p.timer) p.timer = setTimeout(() => { p.timer = null; const data = p.pending; p.pending = ''; broadcast({ t: 'data', id: m.id, data, end: p.buf.end }); }, 8);
  });
  proc.onExit(({ exitCode }) => {
    if (p.timer) { clearTimeout(p.timer); p.timer = null; broadcast({ t: 'data', id: m.id, data: p.pending, end: p.buf.end }); p.pending = ''; }
    p.alive = false; p.code = exitCode;
    log(`exit ${m.id} code=${exitCode}`);
    broadcast({ t: 'exit', id: m.id, code: exitCode });
    checkIdle();
  });
  sock.write(JSON.stringify({ t: 'spawned', id: m.id, pid: proc.pid }) + '\n');
  checkIdle();
}

function handle(m, sock) {
  const p = ptys.get(m.id);
  switch (m.t) {
    case 'hello':
      sock.write(JSON.stringify({ t: 'hello', version: VERSION, pid: process.pid,
        ptys: [...ptys].map(([id, x]) => ({ id, pid: x.pid, alive: x.alive, code: x.code, end: x.buf.end, cols: x.proc?.cols, rows: x.proc?.rows })) }) + '\n');
      break;
    case 'spawn': spawn(m, sock); break;
    case 'replay': if (p) sock.write(JSON.stringify({ t: 'replay', id: m.id, data: p.buf.since(0).data, end: p.buf.end }) + '\n'); break;
    case 'input': if (p?.alive) p.proc.write(m.data); break;
    case 'resize': if (p?.alive) try { p.proc.resize(Math.max(m.cols, 10), Math.max(m.rows, 4)); } catch {} break;
    case 'kill': if (p?.alive) try { p.proc.kill(); } catch {} break;
    case 'forget': if (p && !p.alive) ptys.delete(m.id); checkIdle(); break;
    case 'quit': // only honoured when nothing is running (used to replace an outdated host)
      if (![...ptys.values()].some((x) => x.alive)) { log('quit requested'); process.exit(0); }
      break;
  }
}

const server = net.createServer((sock) => {
  clients.add(sock);
  clearTimeout(idleTimer);
  sock.setEncoding('utf8');
  let buf = '';
  sock.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      try { handle(JSON.parse(line), sock); } catch (e) { log(`bad message: ${e.message}`); }
    }
  });
  const gone = () => { clients.delete(sock); checkIdle(); };
  sock.on('close', gone);
  sock.on('error', gone);
});
server.on('error', (e) => { log(`listen error: ${e.message}`); process.exit(1); }); // another host already running
server.listen(PIPE, () => { log(`pty host ${VERSION} listening (pid ${process.pid})`); checkIdle(); });
process.on('uncaughtException', (e) => log(`uncaught: ${e.stack || e}`));

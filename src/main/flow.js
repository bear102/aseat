// Agent flow: a record of who messages whom, for the Flow board and its replay (src/ui/flow.js).
// One JSON line per event in %APPDATA%\aseat\flow\YYYY-MM.jsonl:
//   { t, k: 'send' | 'reply' | 'spawn' | 'close' | 'run' | 'user' | 'team', from: node, to: node, text }
//   { t, k: 'status', id, s }          an agent's status changed (working, needs, done, ...)
//   { t, k: 'name', id, name }         a session was renamed; the board shows its latest name throughout
// node = { id, name, agent, host, dir }, as it was at that moment, so a replay still works after the
// session is gone. The user (Broadcast) is node "user"; a teammate's session is "team:<user>/<session>".
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');

const MAX_TEXT = 4000;
const USER = { id: 'user', name: 'You', agent: 'user' };
const teamNode = (name) => ({ id: `team:${name}`, name, agent: 'team' });

class Flow extends EventEmitter {
  constructor(dataDir, sessions) {
    super();
    this.dir = path.join(dataDir, 'flow');
    this.sessions = sessions;
    this.seen = new Map();      // id -> node, for sessions that were just removed
    this.lastStatus = new Map();
    this.lastReply = new Map(); // "from>to" -> text: agents poll `atctl reply`, only a new answer counts
    sessions.on('status', (id, s) => this._status(id, s));
    sessions.on('renamed', (id, name) => this._add({ t: Date.now(), k: 'name', id, name }));
  }

  _node(x) {
    if (x && typeof x === 'object') return x;
    const r = this.sessions.get(x);
    if (!r) return this.seen.get(x) || null;
    const n = { id: r.id, name: r.name, agent: r.agent, host: r.host, vps: this.vpsLabel?.(r) || undefined, dir: String(r.cwd || '').split(/[\\/]/).filter(Boolean).pop() || '' };
    this.seen.set(x, n);
    return n;
  }

  _status(id, s) {
    const n = this._node(id);
    if (!n || !['claude', 'codex'].includes(n.agent) || this.lastStatus.get(id) === s) return;
    this.lastStatus.set(id, s);
    this._add({ t: Date.now(), k: 'status', id, s });
  }

  // from / to: a session id, or a node (USER, teamNode).
  message(k, from, to, text = '') {
    const a = this._node(from), b = this._node(to);
    if (!a || !b || a.id === b.id) return;
    const s = String(text || '');
    if (k === 'reply') {
      const key = `${a.id}>${b.id}`;
      if (!s || this.lastReply.get(key) === s) return;
      this.lastReply.set(key, s);
    }
    if (this._links && k !== 'close') { const key = `${a.id}>${b.id}`; this._links[key] = (this._links[key] || 0) + 1; }
    this._add({ t: Date.now(), k, from: a, to: b, text: s.length > MAX_TEXT ? s.slice(0, MAX_TEXT) + '…' : s });
  }

  // Recording must never get in the way of the message itself, so errors only go to the console.
  _add(ev) {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const d = new Date(ev.t);
      fs.appendFileSync(path.join(this.dir, `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}.jsonl`), JSON.stringify(ev) + '\n');
    } catch (e) { console.error('flow:', e.message); }
    this.emit('event', ev);
  }

  _files() {
    try { return fs.readdirSync(this.dir).filter((f) => /^\d{4}-\d\d\.jsonl$/.test(f)).sort().map((f) => path.join(this.dir, f)); } catch { return []; }
  }

  // Every recorded event, oldest first. A line cut short by a crash is skipped.
  load() {
    const out = [];
    for (const f of this._files()) {
      for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
        if (line) try { out.push(JSON.parse(line)); } catch {}
      }
    }
    return out;
  }

  // How many messages went each way between sessions: { "from>to": n }, for the Map layout.
  links() {
    if (!this._links) {
      this._links = {};
      for (const e of this.load()) if (e.from && e.to && e.k !== 'close') { const key = `${e.from.id}>${e.to.id}`; this._links[key] = (this._links[key] || 0) + 1; }
    }
    return this._links;
  }

  clear() { this._links = null; for (const f of this._files()) fs.unlinkSync(f); this.lastReply.clear(); this.lastStatus.clear(); }
}

module.exports = { Flow, USER, teamNode };

// Team sync: connects to a team hub (hub/hub.js, hosted on someone's VPS) so everyone's
// ASEAT knows what the others' agents are working on.
// Joining = pasting an invite code (settings.teamCode). The hub's own cert is in the code and is
// the only cert trusted. Sends summaries only: task line, branch, repo, recently edited file paths.
const { EventEmitter } = require('events');
const https = require('https');

// git remote URL -> "github.com/owner/repo" so the same repo matches across machines.
function normRepo(url) {
  if (!url) return null;
  return url.trim().replace(/^git@([^:]+):/, '$1/').replace(/^[a-z+]+:\/\/(?:[^@/]+@)?/i, '')
    .replace(/\.git$/, '').replace(/\/+$/, '').toLowerCase() || null;
}

function decode(code) {
  try {
    const c = JSON.parse(Buffer.from(String(code).trim().replace(/^at-team:/, ''), 'base64url').toString('utf8'));
    return c.url && c.ca && c.user && c.token ? c : null;
  } catch { return null; }
}

class Team extends EventEmitter {
  constructor(store) {
    super();
    this.store = store;
    this.board = null;     // latest board from the hub
    this.state = 'off';    // off | connecting | ok | down | error
    this.error = '';
    this.retries = 0;
  }

  cfg() { return decode(this.store.data.settings.teamCode); }
  me() { return this.cfg()?.user || null; }

  _req(method, p, body, stream) {
    const c = this.cfg();
    if (!c) return Promise.reject(new Error('not in a team'));
    const u = new URL(p, c.url);
    return new Promise((resolve, reject) => {
      const req = https.request({ method, hostname: u.hostname, port: u.port || 443, path: u.pathname,
        ca: c.ca, checkServerIdentity: () => undefined, // pinned cert: hostname doesn't matter
        headers: { authorization: `Bearer ${c.token}`, 'content-type': 'application/json' }, timeout: stream ? 0 : 8000 },
      (res) => {
        if (stream) return resolve(res);
        let b = ''; res.setEncoding('utf8');
        res.on('data', (d) => (b += d));
        res.on('end', () => { let j = {}; try { j = JSON.parse(b); } catch {} res.statusCode < 300 ? resolve(j) : reject(new Error(j.error || `HTTP ${res.statusCode}`)); });
      });
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', reject);
      req.end(body ? JSON.stringify(body) : undefined);
      if (stream) this._streamReq = req;
    });
  }

  _set(state, error = '') { this.state = state; this.error = error; this.emit('state', { state, error, user: this.me() }); }

  // (Re)connect after joining/leaving. Safe to call any time.
  restart() {
    this.stop();
    this._stopped = false;
    if (!this.cfg()) { this.board = null; this._set('off'); this.emit('board', null); return; }
    this._lastPresence = null;
    this._connect();
  }

  stop() { this._stopped = true; clearTimeout(this._retryTimer); try { this._streamReq?.destroy(); } catch {} this._streamReq = null; }

  async _connect() {
    this._set('connecting');
    let res;
    try { res = await this._req('GET', '/events', null, true); } catch (e) { return this._retry(e.message); }
    if (res.statusCode !== 200) { res.resume(); return this._retry(res.statusCode === 401 ? 'invite revoked or invalid' : `HTTP ${res.statusCode}`, res.statusCode === 401); }
    this.retries = 0;
    this._set('ok');
    if (this._presence) this._flush(true); // say hello with the current sessions
    let buf = '';
    res.setEncoding('utf8');
    res.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
        const ev = /^event: (.+)$/m.exec(chunk)?.[1]; const data = /^data: (.+)$/m.exec(chunk)?.[1];
        if (!ev || !data) continue;
        try {
          if (ev === 'board') { this.board = JSON.parse(data); this.emit('board', this.board); }
          else if (ev === 'message') this.emit('message', JSON.parse(data));
        } catch {}
      }
    });
    res.on('close', () => this._retry('disconnected'));
    res.on('error', () => {});
  }

  _retry(msg, fatal) {
    if (this._stopped) return;
    this._streamReq = null;
    this._set(fatal ? 'error' : 'down', msg);
    if (fatal) return;
    clearTimeout(this._retryTimer);
    this._retryTimer = setTimeout(() => this._connect(), Math.min(60000, 2000 * 2 ** this.retries++));
  }

  // Publish this user's sessions. Sent only when something changed (at most every 3 s),
  // plus a heartbeat every 4 min so the hub doesn't expire us.
  publish(sessions) {
    this._presence = sessions;
    if (this.state !== 'ok' || this._pubTimer) return;
    this._pubTimer = setTimeout(() => { this._pubTimer = null; this._flush(); }, 3000);
  }
  _flush(force) {
    if (this.state !== 'ok' || !this._presence) return;
    const json = JSON.stringify(this._presence.map(({ at, ...s }) => s)); // ignore timestamps when comparing
    if (!force && json === this._lastPresence && Date.now() - this._lastPub < 240000) return;
    this._lastPresence = json; this._lastPub = Date.now();
    this._req('POST', '/presence', { sessions: this._presence }).catch(() => {});
  }
  heartbeat() { this._flush(); }

  note(text, repo) { return this._req('POST', '/note', { text, repo }); }
  send(toUser, session, text, fromSession) { return this._req('POST', '/send', { toUser, session, text, fromSession }); }

  // Everyone else's sessions, flat: [{ user, name, status, task, repo, branch, files, at }].
  others() {
    const me = this.me(); const out = [];
    for (const [user, p] of Object.entries(this.board?.presence || {})) {
      if (user === me) continue;
      for (const s of p.sessions || []) out.push({ user, ...s });
    }
    return out;
  }
}

module.exports = { Team, normRepo, decode };

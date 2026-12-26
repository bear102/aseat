#!/usr/bin/env node
// ASEAT team hub: shares what everyone's agents are working on.
// One file, no dependencies (Node 18+). Runs on the host's VPS; installed by `atvps hub install`.
//   node hub.js serve                 run the server (systemd does this)
//   node hub.js invite NAME           add a member, print their invite code
//   node hub.js revoke NAME           remove a member
//   node hub.js members               list members
// Data in ~/.aseat-hub (users.json, notes.json, cert). Presence is kept in memory only.
// Stores summaries only (task line, branch, file paths): never code, prompts or terminal output.
const fs = require('fs');
const https = require('https');
const crypto = require('crypto');
const os = require('os');
const path = require('path');

const DIR = process.env.HUB_DIR || path.join(os.homedir(), '.aseat-hub');
const PORT = +process.env.HUB_PORT || 7433;
const USERS = path.join(DIR, 'users.json');
const NOTES = path.join(DIR, 'notes.json');
const NOTE_TTL = 7 * 864e5, PRESENCE_TTL = 10 * 60e3, MAX_NOTES = 200;

const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const writeJson = (f, v) => { fs.writeFileSync(f + '.tmp', JSON.stringify(v)); fs.renameSync(f + '.tmp', f); };
const hash = (t) => crypto.createHash('sha256').update(t).digest('hex');

function users() { // { name: tokenHash }, re-read when the file changes (invite/revoke from the CLI)
  const m = fs.statSync(USERS, { throwIfNoEntry: false })?.mtimeMs || 0;
  if (m !== users.m) { users.m = m; users.v = readJson(USERS, {}); }
  return users.v;
}

const [cmd = 'serve', arg] = process.argv.slice(2);
fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });

if (cmd === 'invite') {
  if (!/^[a-z0-9_-]{1,24}$/i.test(arg || '')) { console.error('usage: hub.js invite NAME (letters, digits, - _)'); process.exit(1); }
  const cfg = readJson(path.join(DIR, 'config.json'), {});
  const pem = fs.readFileSync(path.join(DIR, 'cert.pem'), 'utf8'); // throws before adding anyone if not installed
  const u = readJson(USERS, {}); const token = crypto.randomBytes(24).toString('base64url');
  u[arg] = hash(token); writeJson(USERS, u);
  // The hub's self-signed cert travels in the invite: clients trust exactly this cert, nothing else.
  const code = Buffer.from(JSON.stringify({ url: cfg.url || `https://HOST:${PORT}`, ca: pem, user: arg, token })).toString('base64url');
  console.log(`at-team:${code}`);
} else if (cmd === 'revoke') {
  const u = readJson(USERS, {}); delete u[arg]; writeJson(USERS, u); console.log(`revoked ${arg}`);
} else if (cmd === 'members') {
  console.log(Object.keys(readJson(USERS, {})).join('\n') || '(none)');
} else if (cmd === 'serve') {
  serve();
} else { console.error('usage: hub.js serve | invite NAME | revoke NAME | members'); process.exit(1); }

function serve() {
  const presence = new Map(); // user -> { at, sessions: [...] }
  let notes = readJson(NOTES, []);
  const streams = new Map(); // res -> user
  let pushTimer = null;

  const board = () => {
    const now = Date.now();
    for (const [u, p] of presence) if (now - p.at > PRESENCE_TTL) presence.delete(u);
    notes = notes.filter((n) => now - n.at < NOTE_TTL);
    return { at: now, members: Object.keys(users()), presence: Object.fromEntries(presence), notes };
  };
  // Coalesce bursts: at most one board broadcast per second.
  const push = () => { if (!pushTimer) pushTimer = setTimeout(() => {
    pushTimer = null; const s = `event: board\ndata: ${JSON.stringify(board())}\n\n`;
    for (const res of streams.keys()) res.write(s);
  }, 1000); };
  const sendTo = (user, ev, data) => { let n = 0; for (const [res, u] of streams) if (u === user) { res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`); n++; } return n; };

  const auth = (req) => {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization || ''); if (!m) return null;
    const h = hash(m[1]); for (const [u, t] of Object.entries(users())) if (t.length === h.length && crypto.timingSafeEqual(Buffer.from(t), Buffer.from(h))) return u;
    return null;
  };
  const body = (req) => new Promise((ok, no) => {
    let b = ''; req.on('data', (d) => { b += d; if (b.length > 256e3) { no(new Error('too big')); req.destroy(); } });
    req.on('end', () => { try { ok(JSON.parse(b || '{}')); } catch (e) { no(e); } });
  });
  const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : null);

  const server = https.createServer({ key: fs.readFileSync(path.join(DIR, 'key.pem')), cert: fs.readFileSync(path.join(DIR, 'cert.pem')) }, async (req, res) => {
    const json = (code, v) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
    const user = auth(req);
    if (!user) return json(401, { error: 'bad token' });
    try {
      if (req.method === 'GET' && req.url === '/events') { // server-sent events: board + messages
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.write(`event: board\ndata: ${JSON.stringify(board())}\n\n`);
        streams.set(res, user);
        const ka = setInterval(() => res.write(':\n\n'), 25000);
        req.on('close', () => { clearInterval(ka); streams.delete(res); });
        return;
      }
      if (req.method === 'POST' && req.url === '/presence') { // replaces all of this user's sessions
        const b = await body(req);
        const sessions = (Array.isArray(b.sessions) ? b.sessions : []).slice(0, 30).map((s) => ({
          name: str(s.name, 40), agent: str(s.agent, 10), host: str(s.host, 10), status: str(s.status, 15),
          task: str(s.task, 160), repo: str(s.repo, 200), branch: str(s.branch, 100),
          files: (Array.isArray(s.files) ? s.files : []).slice(0, 30).map((f) => str(f, 200)).filter(Boolean), at: +s.at || Date.now() }));
        presence.set(user, { at: Date.now(), sessions }); push();
        return json(200, { ok: true });
      }
      if (req.method === 'POST' && req.url === '/note') {
        const b = await body(req); const text = str(b.text, 500);
        if (!text) return json(400, { error: 'empty note' });
        notes.push({ user, repo: str(b.repo, 200), text, at: Date.now() });
        if (notes.length > MAX_NOTES) notes = notes.slice(-MAX_NOTES);
        writeJson(NOTES, notes); push();
        return json(200, { ok: true });
      }
      if (req.method === 'POST' && req.url === '/send') { // relay a prompt to one of another member's sessions
        const b = await body(req); const to = str(b.toUser, 24);
        if (!to || !users()[to]) return json(404, { error: `no member "${to}"` });
        const n = sendTo(to, 'message', { from: `${user}/${str(b.fromSession, 40) || '?'}`, session: str(b.session, 40), text: str(b.text, 4000) });
        return json(n ? 200 : 409, n ? { ok: true } : { error: `${to} is not online` });
      }
      json(404, { error: 'not found' });
    } catch (e) { json(400, { error: String(e.message || e) }); }
  });
  server.listen(PORT, () => console.log(`team hub on :${PORT}, ${Object.keys(users()).length} members`));
  setInterval(() => { if (streams.size) push(); }, 60e3).unref(); // expire stale presence
}

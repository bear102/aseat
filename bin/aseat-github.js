// Asks the running app for the connected GitHub login. Resolves null if the app is closed, GitHub isn't
// connected, or the repo isn't one the user shared with ASEAT.
const net = require('net');
const os = require('os');

module.exports = (payload) => new Promise((resolve) => {
  const PIPE = process.env.AT_PIPE || `\\\\.\\pipe\\aseat-hooks-${os.userInfo().username}`;
  const sock = net.connect(PIPE);
  const done = (r) => { sock.destroy(); resolve(r); };
  let buf = '';
  sock.setEncoding('utf8');
  sock.setTimeout(30000, () => done(null)); // it may have to renew the login first
  sock.on('error', () => done(null));
  sock.on('close', () => done(null));
  sock.on('connect', () => sock.write(JSON.stringify({ sid: process.env.AT_SESSION_ID || 'app', event: 'ctl-github', payload }) + '\n'));
  sock.on('data', (d) => {
    buf += d;
    if (!buf.includes('\n')) return;
    try { const r = JSON.parse(buf.split('\n')[0]); done(r.ok ? r : null); } catch { done(null); }
  });
});

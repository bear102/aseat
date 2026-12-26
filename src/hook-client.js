// Tiny hook helper. Claude Code runs:  node hook-client.js <EventName>   (payload JSON on stdin)
// Codex hooks run it the same way; Codex notify runs: node hook-client.js codex '<json>'
// It forwards a small summary to the app over a named pipe. It never blocks the agent:
// if the app isn't running it exits 0 at once. For file edits (PostToolUse) it waits
// briefly for a reply, so the app can add a one-line note (e.g. "another session edited this file").
const T0 = Date.now(); // when Claude fired this hook: used to order events that arrive out of order
const net = require('net');
const os = require('os');

const PIPE = process.env.AT_PIPE || `\\\\.\\pipe\\aseat-hooks-${os.userInfo().username}`;
const sid = process.env.AT_SESSION_ID;
const event = process.argv[2] || 'unknown';
if (!sid) process.exit(0);

const EDIT_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];

function send(msg, wantReply) {
  const sock = net.connect(PIPE);
  const done = () => process.exit(0);
  sock.on('error', done);
  sock.setTimeout(wantReply ? 400 : 500, done);
  sock.on('connect', () => {
    sock.write(JSON.stringify({ ...msg, ts: T0, wantReply: !!wantReply }) + '\n', () => { if (!wantReply) done(); });
  });
  if (wantReply) {
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', (d) => {
      buf += d;
      if (!buf.includes('\n')) return;
      try {
        const r = JSON.parse(buf.split('\n')[0]);
        if (r.context) {
          process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: r.context } }));
        }
      } catch {}
      done();
    });
  }
}

function pick(p) {
  const out = {};
  for (const k of ['session_id', 'transcript_path', 'cwd', 'tool_name', 'message', 'notification_type', 'source']) {
    if (p && p[k] !== undefined) out[k] = typeof p[k] === 'string' ? p[k].slice(0, 300) : p[k];
  }
  if (typeof p?.prompt === 'string') out.prompt = p.prompt.slice(0, 200);
  const fp = p?.tool_input?.file_path || p?.tool_input?.notebook_path;
  if (fp && EDIT_TOOLS.includes(p.tool_name)) out.file_path = fp;
  return out;
}

if (event === 'codex') {
  let p = {};
  try { p = JSON.parse(process.argv[3] || '{}'); } catch {}
  const ev = p.type === 'agent-turn-complete' ? 'codex-turn-complete' : `codex-${p.type || 'event'}`;
  send({ sid, event: ev, payload: { message: (p['last-assistant-message'] || '').slice(0, 300),
    session_id: p['thread-id'] || undefined } }); // conversation id: lets the app resume it and find its usage
} else {
  let raw = '';
  let sent = false;
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => { if (raw.length < 1_000_000) raw += d; });
  process.stdin.on('end', () => {
    if (sent) return; sent = true;
    let p = {};
    try { p = JSON.parse(raw); } catch {}
    const payload = pick(p);
    // Wait for a reply only where the app may add context: file edits, and session start (team board).
    send({ sid, event, payload }, (event === 'PostToolUse' && !!payload.file_path) || event === 'SessionStart');
  });
  setTimeout(() => { if (!sent) { sent = true; send({ sid, event, payload: {} }); } }, 2000); // stdin never closed
}

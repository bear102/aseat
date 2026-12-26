// A session's latest answer (for `atctl reply`), read from the tail of its conversation log.
// Claude: ~/.claude/projects/.../<id>.jsonl, the last main-thread assistant message with text.
// Codex: the rollout file, the last finished turn's final message (or its latest message so far).
const fs = require('fs');

const TAIL = 1_500_000; // bytes from the end of the log: plenty for the last turn
const MAX = 12000;      // characters returned

function readTail(file, bytes = TAIL) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size, start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const s = buf.toString('utf8');
    return start ? s.slice(s.indexOf('\n') + 1) : s; // drop the cut-off first line
  } finally { fs.closeSync(fd); }
}

function lastReply(text, agent) {
  let out = null, msgId = null;
  for (const line of String(text).split('\n')) {
    if (!line) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    if (agent === 'codex') {
      const p = o.payload || {};
      if (o.type !== 'event_msg') continue;
      if (p.type === 'agent_message' && p.message) out = p.message;
      else if (p.type === 'task_complete' && p.last_agent_message) out = p.last_agent_message;
    } else {
      if (o.type !== 'assistant' || o.isSidechain) continue; // skip subagents' messages
      const texts = (o.message?.content || []).filter((c) => c.type === 'text' && c.text.trim()).map((c) => c.text);
      if (!texts.length) continue;
      // One reply can be logged as several entries with the same message id.
      out = o.message.id && o.message.id === msgId ? `${out}\n\n${texts.join('\n\n')}` : texts.join('\n\n');
      msgId = o.message.id;
    }
  }
  if (out && out.length > MAX) out = out.slice(0, MAX) + `\n[... ${out.length - MAX} more characters]`;
  return out;
}

module.exports = { readTail, lastReply, TAIL };

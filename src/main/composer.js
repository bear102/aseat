// What is in Codex's prompt box right now, read from the terminal's screen.
// Codex on Windows takes fast typing as a paste, and an Enter that arrives before it has read all of it
// becomes part of that paste. How long reading takes depends on how busy the PC is, so sessions.js looks
// at the prompt box instead of guessing from the time.
const TAIL = 200000; // how much of the terminal's output is drawn to get its screen

// Follows a session's screen: the first read draws the recent output, later ones only what is new.
class CodexBox {
  constructor(rt) { this.rt = rt; }

  // The prompt box's text (see promptBox).
  async read() {
    const { rt } = this;
    if (!rt.buf) return undefined;
    try {
      const cols = Math.max(rt.cols || 120, 10), rows = Math.max(rt.rows || 30, 4);
      if (!this.t || this.t.cols !== cols || this.t.rows !== rows || this.at < rt.buf.start) {
        this.close();
        const { Terminal } = require('@xterm/xterm'); // only its parser and buffer: nothing is drawn
        this.t = new Terminal({ cols, rows, scrollback: 0, allowProposedApi: true });
        this.at = Math.max(rt.buf.start, rt.buf.end - TAIL);
      }
      const { t } = this, data = rt.buf.since(this.at).data;
      this.at = rt.buf.end;
      if (data) await new Promise((r) => t.write(data, r));
      const b = t.buffer.active, lines = [];
      for (let i = 0; i < b.length; i++) lines.push(b.getLine(i).translateToString(true));
      return promptBox(lines);
    } catch { return undefined; }
  }

  close() { this.t?.dispose(); this.t = null; }
}

const squash = (s) => s.replace(/\s+/g, '');

// The prompt box's text without spaces (lines wrap anywhere). null: a question or approval is open
// instead ("› 1. Yes"). undefined: there is no prompt box on the screen.
function promptBox(rows) {
  let i = rows.length - 1;
  while (i >= 0 && !/^\s?›/.test(rows[i])) i--;
  if (i < 0) return undefined;
  if (/^\s?›\s*\d+\.\s/.test(rows[i])) return null;
  const end = rows.findIndex((r, j) => j > i && /^\s*─{8,}/.test(r));
  return squash(rows.slice(i, end < 0 ? undefined : end).join('')).slice(1);
}

// Is this message in the prompt box, to its last character? Long ones show as "[Pasted Content 1572 chars]".
function holds(box, text) {
  return /\[PastedContent\d+chars\](#\d+)?$/.test(box) || box.includes(squash(text).slice(-40));
}

module.exports = { CodexBox, holds };

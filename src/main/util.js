const { execFileSync, execFile } = require('child_process');

const exeCache = new Map();
// Find an executable on PATH (Windows `where`), cached. Prefers .exe over .cmd shims.
function resolveExe(name) {
  if (exeCache.has(name)) return exeCache.get(name);
  let found = null;
  try {
    const out = execFileSync('where.exe', [name], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).split(/\r?\n/).filter(Boolean);
    found = out.find((p) => /\.exe$/i.test(p)) || out.find((p) => /\.(cmd|bat)$/i.test(p)) || out[0] || null;
  } catch {}
  exeCache.set(name, found);
  return found;
}
function clearExeCache() { exeCache.clear(); }

// Env for agent processes: drop vars that leak in when the app is launched from
// another tool (e.g. a Claude Code session) and change CLI behavior. Profile vars
// (CLAUDE_CONFIG_DIR, CODEX_HOME) are removed too; each session sets its own.
function cleanEnv() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (['NO_COLOR', 'FORCE_COLOR', 'CLAUDECODE', 'CLAUDE_PID', 'GIT_TERMINAL_PROMPT', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME'].includes(k) ||
        k.startsWith('CLAUDE_CODE_') || k.startsWith('AT_VPS_') || k.startsWith('ELECTRON_')) delete env[k];
  }
  return env;
}

// POSIX shell single-quote.
function shq(s) { return `'${String(s).replace(/'/g, `'\\''`)}'`; }

function run(file, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(file, args, { encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024, timeout: 120000, ...opts },
      (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr: stderr || (err && !stdout ? String(err.message) : '') }));
  });
}

module.exports = { resolveExe, clearExeCache, cleanEnv, shq, run };

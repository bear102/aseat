// Startup health check: tools on PATH and the Git Bash trap on Windows
// (System32\bash.exe is a WSL stub that breaks Claude Code hooks).
const fs = require('fs');
const { resolveExe, run } = require('./util');

async function healthCheck() {
  const items = [];
  const add = (name, ok, detail) => items.push({ name, ok, detail });

  for (const tool of ['claude', 'node', 'git', 'ssh']) {
    const p = resolveExe(tool);
    add(tool, !!p, p || 'not found on PATH');
  }
  const codex = resolveExe('codex');
  add('codex (optional)', true, codex || 'not installed');

  const claude = resolveExe('claude');
  if (claude) {
    const v = await run(claude, ['--version'], { timeout: 20000 });
    add('claude version', v.code === 0, v.stdout.trim() || v.stderr.trim());
  }

  const gitBash = process.env.CLAUDE_CODE_GIT_BASH_PATH ||
    ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files (x86)\\Git\\bin\\bash.exe'].find((p) => fs.existsSync(p));
  add('Git Bash', !!gitBash, gitBash || 'not found: install Git for Windows (Claude Code needs it)');
  const firstBash = resolveExe('bash');
  if (firstBash && /system32/i.test(firstBash)) {
    add('bash on PATH', false, `${firstBash} (WSL stub) comes first; set CLAUDE_CODE_GIT_BASH_PATH if hooks fail`);
  }
  return items;
}

module.exports = { healthCheck };

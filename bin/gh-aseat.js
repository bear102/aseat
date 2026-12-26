// `gh` inside ASEAT sessions while GitHub is connected: runs the real GitHub CLI with the app's login.
// A login gh already has (its own, or GH_TOKEN) is left alone.
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const ask = require('./aseat-github');

const mine = /[\\/]github[\\/]bin[\\/]?$/i;
const dirs = (process.env.PATH || '').split(path.delimiter).filter((d) => d && !mine.test(d));
const names = process.platform === 'win32' ? ['gh.exe'] : ['gh'];
const real = dirs.flatMap((d) => names.map((n) => path.join(d, n))).find((f) => fs.existsSync(f));

(async () => {
  if (!real) {
    console.error('gh (GitHub CLI) is not installed. git push/pull/clone still work. To install it: winget install --id GitHub.cli');
    process.exit(127);
  }
  const env = { ...process.env };
  if (!env.GH_TOKEN && !env.GITHUB_TOKEN && spawnSync(real, ['auth', 'token'], { stdio: 'ignore', windowsHide: true }).status !== 0) {
    const r = await ask({ gh: true });
    if (r) env.GH_TOKEN = r.password;
  }
  const r = spawnSync(real, process.argv.slice(2), { stdio: 'inherit', env, windowsHide: true });
  process.exit(r.status ?? 1);
})();

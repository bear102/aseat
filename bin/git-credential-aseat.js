// git credential helper used inside ASEAT sessions while GitHub is connected (see src/main/github.js).
// get: the app's login for repos shared with ASEAT, otherwise whatever the user's own git setup has.
// store/erase: passed on to the user's own helpers, except for our short-lived tokens.
const { spawnSync } = require('child_process');
const ask = require('./aseat-github');

const action = process.argv[2];
const input = require('fs').readFileSync(0, 'utf8');
const field = (k) => input.match(new RegExp(`^${k}=(.*)$`, 'm'))?.[1]?.trim();

// Run git without our include, so it uses the user's normal helpers. It must not prompt: if it finds
// nothing, the git command that called us asks the user itself.
function own(verb) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '' };
  const rest = (env.GIT_CONFIG_PARAMETERS || '').split(env.AT_GIT_INCLUDE || '\n').join('').trim();
  if (rest && env.AT_GIT_INCLUDE) env.GIT_CONFIG_PARAMETERS = rest; else delete env.GIT_CONFIG_PARAMETERS;
  return spawnSync('git', ['credential', verb], { input: input.trimEnd() + '\n\n', env, encoding: 'utf8', windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
}

(async () => {
  if (action === 'get') {
    const r = await ask({ path: field('path') }); // the gitconfig only sends us https://github.com
    if (r) process.stdout.write(`username=${r.username}\npassword=${r.password}\n`);
    else { const o = own('fill'); if (o.status === 0) process.stdout.write(o.stdout); }
  } else if ((action === 'store' || action === 'erase') && field('password') && !field('password').startsWith('ghu_')) {
    own(action === 'store' ? 'approve' : 'reject');
  }
})();

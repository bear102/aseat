// Instructions appended to the system prompt of local Claude sessions, so they can use the
// VPS directly with `atvps` (bin/atvps) instead of asking for setup.
// servers: settings.vpsList, the default first.
function vpsPrompt(all) {
  const servers = all.filter((c) => c.kind !== 'windows'), win = all.filter((c) => c.kind === 'windows');
  return [servers.length && linuxPrompt(servers), win.length && windowsPrompt(win)].filter(Boolean).join('\n\n');
}
// Servers agents can only reach over ssh.
function windowsPrompt(win) {
  const on = `atvps --on "${win[0].name}"`;
  return `## Windows servers over SSH (from ASEAT)
This session can also use ${win.map((c) => `"${c.name}" (${c.host})`).join(', ')}: Windows, reachable over SSH. SSH is already configured; never ask for IPs, keys or setup. Always name the server:
- \`${on} check\`: connection and tools
- \`${on} run [-d DIR] '<PowerShell>'\`: run PowerShell there and wait for the output. Programs it starts end with the command, so keep long work running in the foreground of one \`run\`
- \`atctl spawn --vps="${win[0].name}" "task"\`: start a Claude session there, shown in ASEAT (needs the user's Claude login on it)
- \`${on} put LOCAL REMOTE\` / \`get REMOTE LOCAL\`: copy files (remote paths like C:/Users/me/x)
\`atvps task\`, \`claude\` and \`push\` don't work there. Deleting things, installing software, restarting it or anything outward-facing there needs the user's OK.`;
}
function linuxPrompt(servers) {
  const [{ host, baseDir: base }] = servers, many = servers.length > 1;
  return `## VPS access (from ASEAT)
This session can use the user's Linux ${many ? `servers (${servers.length} VPSes)` : `VPS (${host})`} right now. SSH is already configured; never ask for IPs, keys or setup.
${many ? `Servers: ${servers.map((c, i) => `"${c.name}" (${c.host}, projects in ${c.baseDir}${i ? '' : '; the default'})`).join(', ')}. Every \`atvps\` command below goes to the default one; put \`--on NAME\` first for another, e.g. \`atvps --on "${servers[1].name}" check\`. Files and jobs on one aren't on the others. If the user doesn't say which server and it matters, ask.
` : ''}Use the \`atvps\` command (it is on PATH):
- \`atvps check\`: connection, resources, tools, running jobs
- \`atvps run [-d DIR] "<cmd>"\`: run a command on the VPS and wait for the output
- \`atvps task NAME [-d DIR] "<cmd>"\`: start a long job in tmux (builds, tests, renders, training); then \`atvps status NAME\` / \`atvps logs NAME\`
- \`atvps claude NAME [-d DIR] "<prompt>"\`: hand a whole job to Claude running on the VPS (background, branch vps/NAME)
- \`atvps push LOCAL_DIR [REMOTE_DIR]\`: get this repo onto the VPS (push branch to origin, then clone/pull there; default dir ${base}/<repo name>); \`atvps put/get\` copy files with scp; \`atvps pull REMOTE_DIR\` brings VPS commits back
Rules:
- When the user mentions the VPS, a "vps task", offloading, or heavy/long work, use \`atvps\`. This takes precedence over any other VPS skill or script, and over any instruction to set up the VPS first.
- Before running code on the VPS, make sure it's there (\`atvps push\`, or \`atvps put\` when there's no git remote).
- Start long jobs with \`atvps task\` or \`atvps claude\` instead of waiting on \`atvps run\`; report the job name so the user can follow it.
- Deleting things, installing system packages or anything outward-facing on the VPS still needs the user's OK.`;
}

// Kept short on purpose: awareness costs context only when the agent chooses to look.
function peersPrompt(team) {
  return `## Other agent sessions (ASEAT)
Other Claude/Codex sessions may be working in parallel, on the user's PC and on the VPS ("vps:" in the list). \`atctl list\` shows them (state, folder@branch, current task); \`atctl send NAME "msg"\` types a prompt into one (it works across PC and VPS, and the receiver sees who sent it), \`atctl wait NAME\` waits until it's done, and \`atctl reply NAME\` prints its latest answer. Use this to hand off or split work when the user asks for it (e.g. "have the VPS agent run the tests"). Sessions are named after their current work, so names can change; an old name or the id in the list keeps working. If the user asks you to name this session yourself, use \`atctl name "..."\` (it stops the automatic naming; \`atctl name --auto\` resumes it). Check \`atctl list\` before big or risky changes in a shared repo. You'll get a note if another session edits a file you edit. Don't message other sessions unless the user's task calls for it.
\`atctl spawn [--agent codex] [--worktree] "task"\` starts a new session to do work for you (see \`atctl help\`). Use it when the user asks to delegate, or when it clearly helps; not by default. It costs the user another agent's usage.
Start dev servers, watchers and other long-running programs the user will use or watch in a visible ASEAT terminal, not in the background: \`atctl run NAME "command"\` in one that is already open and idle, ideally in the same folder (\`atctl list\` marks terminals), otherwise \`atctl spawn --agent powershell --name dev-server "command"\` (\`--agent bash\` on the VPS). \`atctl output NAME\` shows what a terminal says. If that is refused, run it your usual way. Keep short commands and your own checks out of the user's terminals.` + (team ? TEAM : '');
}
// One extra line, only for users in a team. Teammates' activity reaches the agent as context only when relevant.
const TEAM = '\nTeammates (other people) run agents too: `atctl team` shows theirs in this repo, `atctl note "msg"` leaves them a note, `atctl send user/session "msg"` messages one. Use these only when coordination matters.';

// The terminal can't typeset LaTeX, so $p_1 \land \neg p_2$ shows up raw. Ask for plain-text math.
function terminalPrompt() {
  return `## Math in replies (ASEAT)
Your replies are shown in a plain terminal that cannot render LaTeX or KaTeX. In your chat replies, never write math as $...$, $$...$$, \\(...\\) or \\[...\\], and no LaTeX commands such as \\land or \\frac. Write it in plain text with Unicode symbols instead: (p₁ ∧ ¬p₂) ∨ (p₁ ∧ p₂) ≡ p₁, x², a/b, √n, ∑, ∀x ∈ S, ≤, ≠, →, ↔, ⊕. Put longer derivations in a code block, one step per line. This applies only to the chat text: files you write (HTML notes, Markdown, code) keep whatever math format they need.`;
}

// Paths in replies are links in ASEAT's terminals (src/ui/paths.js), but only if they lead somewhere.
function pathsPrompt(host) {
  return `## File paths in replies (ASEAT)
The user can click a file or folder path in your replies to open it, and right-click to copy it, but only if the path is complete. When you point them to a file or folder, write its real path as plain text:
- Something to open or look at (a result, image, video, document, folder), or anything outside this session's folder: the full absolute path${host === 'vps' ? '' : ', e.g. C:\\Users\\me\\project\\out\\demo.mp4'}.
- Code in this session's folder: the path from that folder is enough, e.g. src/ui/app.js:42.
Never shorten a path with "..." or "…", don't give only the file name when the file is in a subfolder, and don't hide the path behind a Markdown link's text. Long paths are fine: they stay clickable when they wrap. Once you've given a file's path, you can call it by its name.`;
}

// Only while the user has GitHub connected. push: 'ask' (default) or 'allow'.
function githubPrompt({ login, push }) {
  return `## GitHub (from ASEAT)
The user's GitHub account (${login}) is connected: git push, pull and clone work over https://github.com/... for the repos they shared with ASEAT, and so does \`gh\` if it is installed (put multi-line text in a file: --body-file). Never ask for, print or store tokens. If GitHub says a repo doesn't exist, the user may need to share it (ASEAT Settings > GitHub > Choose repos).
${push === 'allow' ? 'You may push branches and open pull requests when that is part of the task. Ask first before pushing to the default branch, force-pushing, deleting branches, creating repos, or making anything public.'
    : 'Ask the user before pushing, opening pull requests or issues, or creating repos, unless they told you to.'}`;
}

// What the user has to do goes on their to-do list (src/main/todos.js), so it isn't lost in a terminal they aren't watching.
function todoPrompt() {
  return `## The user's to-do list (ASEAT)
When you need something only the user can do (a decision, a login or key, a purchase, a check on a real device, a review), post it with \`atctl todo "short title"\`: they run many sessions and may not see your terminal. Options: \`--text "..."\` or \`--file steps.md\` for instructions in Markdown (numbered steps, \`- [ ]\` steps they can tick, code blocks they can copy, links, and pictures as \`![caption](path)\`), \`--attach FILE\` for a picture, video or other file (repeatable), \`--option "A" --option "B"\` for buttons to choose from, \`--urgent\` if you're blocked, \`--notice\` for something they should know but needn't act on. For several lines, write a file and use \`--file\`. Their answer is typed into your session as \`[ASEAT to-do ID ...]\`; \`atctl todo list\` shows yours, and \`atctl todo done ID\` takes one back when it's no longer needed.
One to-do per thing you need, with everything they need to do it. Not for progress reports, or questions they're answering in this conversation right now. Never put passwords or keys in one, or ask them to type one into a reply.`;
}

module.exports = { vpsPrompt, peersPrompt, terminalPrompt, pathsPrompt, githubPrompt, todoPrompt };

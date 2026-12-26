# ASEAT

**Another Shitty Electron Agent Terminal.** A Windows app that runs many [Claude Code](https://claude.com/claude-code) and [Codex](https://github.com/openai/codex) sessions side by side, on your PC and on a Linux VPS, and shows which ones need you.

Each session is the real CLI in a real terminal, so everything it can do still works.

> **Status:** a personal project, shared as it is. There is no installer, and only Windows is supported.

## What it does

- **Many sessions in one window:** single or grid view, and boards that group sessions.
- **Status at a glance:** working, needs you, done or error, with notifications and a shortcut to the next session that needs you.
- **Sessions keep running** when you close the window. VPS sessions run in tmux, so they also survive your PC sleeping.
- **VPS sessions** over plain ssh. Drag over text in one to copy it to your PC's clipboard.
- **Agents can work together:** they can see, message and start each other with `atctl`, and get a note when two of them edit the same file.
- **Files, Git and usage** panels, clickable paths and links, and git worktrees per session.
- **Profiles:** several Claude or Codex logins, each with its own settings, plugins and skills.
- **Teams (optional):** see what teammates' agents are working on, through a small hub you host yourself.

## Install

You need:

- Windows 10 or 11
- [Node.js](https://nodejs.org) 22.12 or newer
- [Git for Windows](https://git-scm.com/download/win), including Git Bash
- Claude Code or Codex, installed and logged in

```sh
git clone https://github.com/bear102/aseat.git
cd aseat
npm install
npm start
```

`npm run shortcuts` adds ASEAT to the Start menu and the desktop.

If something doesn't work, click **✚** at the bottom of the sidebar. It checks that the tools ASEAT needs are found.

## Using a VPS

The VPS needs `tmux`, `git`, `node`, and Claude Code or Codex. In **Settings > VPS**, enter the ssh host (`user@ip`, or a name from your ssh config) and choose a key or password, then click **Test VPS connection**.

Local Claude sessions can then use the VPS through the `atvps` command. You can turn that off in Settings.

## Shortcuts

| Keys | Action |
|---|---|
| Ctrl+Shift+N / V | New agent on this PC / on the VPS |
| Ctrl+Shift+T | New PowerShell terminal |
| Ctrl+Shift+J | Next session that needs you |
| Ctrl+Shift+U | Next unread session |
| Ctrl+Shift+L | Single / grid view |
| Ctrl+Shift+B | Broadcast a message to several sessions |
| Ctrl+Shift+G | Git panel |
| Ctrl+Shift+I | Notifications |
| Ctrl+1 to 9, Ctrl+Tab | Switch session |
| Ctrl+Shift+PageUp / PageDown | Switch board |

## Good to know before you use it

- **Agents can message and start other agents**, which uses your Claude or Codex plan. A message waits while the receiving session is asking you something, so it can't answer a permission prompt for you.
- **Automatic session names** use small Claude Haiku calls. You can turn this off in Settings.
- **Your data stays in `%APPDATA%\aseat`:** settings, session list, logs, and a history of messages between agents. Saved GitHub and VPS logins are encrypted with Windows.
- **Teams share summaries only:** session name, task line, repo, branch and the paths of edited files. The task line is the start of your latest prompt. Teammates' agents can't type into your sessions unless you allow it.
- **GitHub sign-in** goes through the `aseat-terminal` GitHub App, and you choose which repos it can use. To use your own app, change `src/main/github-app.json`.

## Development

Plain JavaScript with no build step. `npm test` checks how messages are typed into sessions.

| Path | What's there |
|---|---|
| `src/main.js`, `src/main/` | Main process: sessions, status, VPS, Git, GitHub |
| `src/ptyhost.js` | Background process that keeps local terminals running |
| `src/ui/` | The window |
| `bin/` | `atctl` and `atvps`, the commands agents use |
| `hub/` | The team hub |

## License

[MIT](LICENSE)

ASEAT is not affiliated with Anthropic or OpenAI.

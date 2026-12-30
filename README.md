<div align="center">

<img src="assets/icon.png" width="96" alt="ASEAT icon">

# ASEAT

**Another Shitty Electron Agent Terminal**

Run many Claude Code and Codex sessions side by side, on your PC and on a Linux VPS,<br>and see at a glance which ones need you.

![Windows 10 and 11](https://img.shields.io/badge/Windows-10%20%7C%2011-0078D4) ![Node.js 22.12 or newer](https://img.shields.io/badge/Node.js-22.12%2B-5FA04E?logo=nodedotjs&logoColor=white) [![MIT license](https://img.shields.io/badge/license-MIT-d97757)](LICENSE)

[Features](#features) · [Install](#install) · [VPS](#using-a-vps) · [Shortcuts](#shortcuts) · [Good to know](#good-to-know-before-you-use-it)

<img src="assets/screenshot-grid.png" width="900" alt="ASEAT in grid view with four sessions: two working, one done, and one asking for permission">

<sub>Four sessions in grid view. Orange means it needs you, green means it's done. (Sample sessions)</sub>

</div>

## Features

| Feature | What you get |
|---|---|
| 🖥️ **Many sessions, one window** | Single, grid or map view, plus boards to group sessions. Each one is the real CLI in a real terminal. |
| 🗺️ **Map** | All boards on one canvas you can zoom and move around, as trees of who manages whom. It works that out from the messages between agents; drag a card onto another to change it. Click one to type in its terminal, or zoom in until the cards are the terminals. |
| 🔔 **See who needs you** | Every session shows if it's working, done, stuck on an error or waiting for you. Get notified, or jump to it with a shortcut. |
| ☑️ **To-do list** | Agents post what they need from you, with steps, pictures, files and buttons to choose from. Each board has its own list, and your answer goes back to the agent. |
| 🔄 **Sessions keep running** | Close the window and your agents carry on. Open it again and they're still there. |
| 🕘 **History** | Every session you close is listed with its name and resume command. Reopen it with one click. |
| ☁️ **VPS sessions** | Run agents on one or more servers over plain ssh. They keep going while your PC sleeps. |
| 🤝 **Agents that work together** | They can message and start each other, and get a note when two of them edit the same file. |
| 🌿 **Git built in** | Changes, commits and GitHub in a side panel, and an optional worktree for each session. |
| 📁 **Files and links** | Browse, drag and drop files, and click any path or link an agent prints. |
| 👤 **Profiles** | Several Claude or Codex logins, each with its own settings, plugins and skills. |
| 📊 **Usage** | See your plan limits and each session's usage while you work. |
| 👥 **Teams** (optional) | See what teammates' agents are working on, through a small hub you host yourself. |

<div align="center">

<img src="assets/screenshot-flow.png" width="900" alt="The Flow board: cards for six sessions, connected by the messages they sent each other">

<sub>The Flow board shows which agent messaged which, live or as a replay. (Sample sessions)</sub>

</div>

## Install

> [!NOTE]
> This is a personal project, shared as it is. There is no installer, and it only runs on Windows.

You need:

- Windows 10 or 11
- [Node.js](https://nodejs.org) 22.12 or newer
- [Git for Windows](https://git-scm.com/download/win), including Git Bash
- [Claude Code](https://claude.com/claude-code) or [Codex](https://github.com/openai/codex), installed and logged in

```sh
git clone https://github.com/bear102/aseat.git
cd aseat
npm install
npm start
```

`npm run shortcuts` adds ASEAT to the Start menu and the desktop.

If something doesn't work, click **✚** at the bottom of the sidebar. It checks that the tools ASEAT needs are found.

## Using a VPS

The VPS needs `tmux`, `git`, `node`, and Claude Code or Codex. In **Settings > VPS**, open the VPS in the list (or click **+ Add a VPS**), enter the ssh host (`user@ip`, or a name from your ssh config), choose a key or password, then click **Test connection**.

You can add several. Each gets a name, and you pick one when you start a session. The first in the list is the default.

A **Windows** server can be added too (set its type to Windows). Claude sessions and PowerShell terminals run on it and survive disconnects, and agents on your PC can run commands and copy files there over SSH. It needs Git for Windows, PowerShell 7, Claude Code and [psmux](https://github.com/psmux/psmux) (in `%LOCALAPPDATA%\Programs\psmux`), and an SSH key. Agents there have all the rights of the account you sign in with. Codex, the GitHub login and team hubs are Linux only.

Local agent sessions can then use your servers through the `atvps` command (`atvps --on NAME ...` for one that isn't the default). You can turn that off in Settings.

To copy text from a VPS session, drag over it: it goes to your PC's clipboard.

## Shortcuts

| Keys | Action |
|---|---|
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>N</kbd> / <kbd>V</kbd> | New agent on this PC / on the VPS |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>T</kbd> | New PowerShell terminal |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>J</kbd> | Next session that needs you |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>U</kbd> | Next unread session |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>L</kbd> | Single / grid / map view |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>B</kbd> | Broadcast a message to several sessions |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>G</kbd> | Git panel |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>I</kbd> | Notifications |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>H</kbd> | History of closed sessions |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>D</kbd> | To-do list |
| <kbd>Ctrl</kbd>+<kbd>1</kbd> to <kbd>9</kbd>, <kbd>Ctrl</kbd>+<kbd>Tab</kbd> | Switch session |
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>PageUp</kbd> / <kbd>PageDown</kbd> | Switch board |

## Good to know before you use it

- **Agents can message and start other agents**, which uses your Claude or Codex plan. A message waits while the receiving session is asking you something, so it can't answer a permission prompt for you.
- **Automatic session names** use small Claude Haiku calls. You can turn this off in Settings.
- **Your data stays in `%APPDATA%\aseat`:** settings, open and closed sessions, to-dos with copies of their files, logs, and a history of messages between agents. Saved GitHub and VPS logins are encrypted with Windows.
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

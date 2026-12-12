# Crossreview

A local workspace for running **Claude Code**, **Codex** and **Antigravity** side by side and moving work through an
**implement → review → fix → (repeat) → push → deploy** loop without copy-pasting between chat windows.

![layout](docs/screenshot.png)

- **Repos and threads.** Switch repos from the top left. Each repo gets its own color and logo (emoji, an uploaded
  image, or the logo/favicon found in the repo), and the header bar takes on the repo's color so you always know where
  you are. Inside a repo you can run several **threads** side by side as tabs. Each thread has its own three agent
  terminals, its own dev and reviewers, and its own round counter.
- **Pictures and files.** Paste a screenshot (`⌘V` / `Ctrl+V`) or drop pictures and files onto an agent pane. They are
  saved under `~/.crossreview/attachments/` and their path goes to the agent, as a terminal does when you drop a file,
  so Claude Code and Codex attach them as images.
- **Threads name themselves.** After the third message in a thread, its dev agent is asked once, in a separate one-shot
  run, for a short title. A name you typed yourself is never replaced. Right-click a thread tab, or use 🗑 in the
  history, to delete a thread with its saved output and review files.
- **Searchable thread history.** The Threads tab searches thread names, your custom prompt lines, review files and
  everything the agents printed. Closed threads stay there and reopen with their old output.
- **Any agent CLI.** Claude Code, Codex and Antigravity are on by default. GitHub Copilot, Gemini CLI, Cursor Agent,
  OpenCode and Aider are one click away in Settings, and any other command works too. Switch agents on and off,
  reorder them, give each a color. There is one pane per enabled agent.
- **Real terminals.** Each agent runs its actual CLI (`claude`, `codex`, `agy`, `copilot`, …) in a PTY inside your login shell, so
  auth, slash commands, permissions and keybindings behave exactly as in your normal terminal. Terminals keep running
  when you reload the tab or switch threads.
- **Agents remember their conversation.** Reopening a closed thread, or restarting the workbench, resumes each pane's
  conversation: Claude Code with `--resume <session id>` (the id is fixed when the pane starts and follows `/clear` or
  `/resume`), Codex with `codex resume <session id>` (read from the session file the codex process has open).
  Antigravity has no readable conversation id, so `agy --continue` is used only for the thread that used it last.
- **Plan limits left.** Pane headers show how much of the 5-hour and weekly limit is left for Claude Code (from its
  status line data, Pro/Max/Ultra plans, after its first reply) and Codex (from its session files). Antigravity does
  not expose its limits, so it shows "limits —".
- **Multi-repo file tree.** Click a file or folder to insert its path into the active agent (`@path` for Claude and
  Antigravity, a plain path for Codex), or drag it onto any agent. ⌥-click or 👁 opens the file read-only.
- **Changes per repo.** Lists every file that differs from what you last pushed (uncommitted edits *and* local commits),
  with +/- counts. Click a file to open its diff only when you want it.
- **Review loop.**
  - Pick the **Dev** and one or two **Reviewers**.
  - **Request review** pastes your saved review prompt into each reviewer, with the changed-file list and the diff
    (inline if small, otherwise as a file path), plus an optional custom line. Reviewers are asked to write their
    review to a file under `.workbench/`.
  - **Send reviews to dev** collects those review files and pastes them into the dev's terminal with your saved
    "address the review" prompt and optional custom line. If a reviewer didn't write its file, its terminal output
    since the request is grabbed instead and shown so you can trim it before sending.
  - A round counter in the top bar tracks round 1, 2, 3… Click it to adjust or see the history. **New task** resets it.
- **Commit / Push / Deploy** buttons per repo, with configurable commands. Output streams into the Jobs drawer.
  Deploy always asks for confirmation.

## Requirements

- macOS, Windows 10/11 or Linux, with Node.js 20 or newer and git
- The agent CLIs you want, installed and logged in: `claude` (Claude Code), `codex` (Codex CLI) and `agy`
  (Antigravity CLI). Any command works, so you can swap one for `gemini` or anything else in Settings.

## Install and run

```bash
git clone https://github.com/SaschaKa-300/crossreview.git
cd crossreview
npm install
npm start -- --open
```

It opens <http://localhost:4777>. In Chrome or Edge, **Install app** in the address bar gives you its own window in the
Dock or taskbar.

On first start it creates `~/.crossreview/config.json`. Set **Workspace root** in ⚙ Settings to the folder that
holds your repos (default `~/Projects`). Git repos directly inside it show up on their own. Add others with **+ repo**,
which opens the Finder / Explorer folder picker.

### macOS

Start it from Terminal.app (or iTerm) rather than from inside another agent, so the agent panes can reach your login
keychain. Panes run your login shell (`zsh -l -i`), so everything in `.zprofile` and `.zshrc` applies.

### Windows

**Quickest:** download the portable zip, unzip it, double-click `Start Crossreview.cmd`. It brings its own Node.js and
needs no admin rights and no build tools. See [WINDOWS.md](WINDOWS.md) for the details, work-computer notes and keys.

From source, panes run PowerShell 7 (`pwsh`) when it is installed, otherwise Windows PowerShell, with your normal profile. Install the
CLIs the usual way (for example `npm i -g @anthropic-ai/claude-code @openai/codex`). If a CLI is not on PATH, the
workbench also looks in `%APPDATA%\npm`, `%USERPROFILE%\.local\bin`, Scoop and WinGet folders. Push and deploy
commands run in PowerShell.

## Everyday flow

1. Type a task name in the top bar (optional) and tell the dev agent what to build. Click files in the tree to point it
   at the right places.
2. Watch the **Changes** tab fill up. Click a file if you want to see its diff.
3. Choose reviewers and press **Request review** (`⌃⇧R`). Add a custom line first if you want one.
4. When the reviewer chips turn green (✓), press **Send reviews to dev** (`⌃⇧F`). Click a green chip to read a review.
5. Repeat 3–4 as needed. The badge shows the round.
6. **Commit…**, **Push**, **Deploy** on the repo card.

Pressing **Enter** in the custom-line box sends whichever step comes next. Tick **preview** to see and edit every prompt
before it goes out.

### Shortcuts

| Keys | Action |
| --- | --- |
| `⌃⇧R` | Request review |
| `⌃⇧F` | Send reviews to dev |
| `⌃⇧O` | Switch repo |
| `⌃⇧T` | New thread |
| `⌃⇧H` | Search thread history |
| `⌥1` `⌥2` `⌥3` | Focus agent 1/2/3 |
| `⌥0` | Toggle focus layout (active pane large, others narrow) |
| `Esc` | Close viewer / dialog |
| `⌘↵` | Confirm a dialog |

## Configuration

Everything is editable in ⚙ Settings (or `~/.crossreview/config.json`):

```jsonc
{
  "workspaceRoot": "~/Projects",
  "repos": [
    // leave empty to auto-detect repos in workspaceRoot
    { "name": "api", "path": "~/Projects/api", "push": "git push", "deploy": "fly deploy" },
    { "name": "web", "path": "~/Projects/web", "push": "git push", "deploy": "vercel --prod" }
  ],
  "agents": [
    { "id": "claude",  "name": "Claude Code",    "command": "claude",  "pathPrefix": "@" },
    { "id": "codex",   "name": "Codex",          "command": "codex",   "pathPrefix": "" },
    { "id": "agy",     "name": "Antigravity",    "command": "agy",     "pathPrefix": "@", "continueArgs": "--continue" },
    { "id": "copilot", "name": "GitHub Copilot", "command": "copilot", "pathPrefix": "@", "continueArgs": "--continue", "enabled": false }
  ],
  "prompts": { "review": "…", "feedback": "…" },
  "inlineDiffMaxLines": 300,
  "autoSubmit": true
}
```

- `command` can carry flags, e.g. `claude --model opus` or `codex --full-auto`. An agent can have its own `cwd`.
- `continueArgs` are the flags that reopen the CLI's latest conversation. They are used when you reopen the thread that
  last talked to that agent. Claude Code and Codex don't need them, because they resume by exact session id.
- `enabled: false` hides an agent and stops its terminals without losing its settings.
- `nameCommand` is the one-shot command used to name threads, with `{prompt}` where the prompt goes (e.g.
  `mycli --print {prompt}`). Built-in CLIs don't need it. Set `"autoNameThreads": false` to turn naming off.
- Prompt variables. Review: `{{dev}} {{round}} {{changed_files}} {{diff}} {{diff_file}} {{review_file}} {{custom}}`.
  Feedback: `{{round}} {{reviewers}} {{reviews}} {{custom}}`.
- Push/deploy commands run in the repo folder through your login shell, so anything that works in your terminal works
  here.

## Where things are stored

- Review files: `<repo>/.workbench/<thread-id>/round-N-review-<agent>.md`, plus a `round-N.diff` snapshot.
  `.workbench/` is added to the repo's `.git/info/exclude`, so it never shows up in your diffs.
- Threads: `~/.crossreview/threads.json`. Terminal transcripts: `~/.crossreview/transcripts/`.
- Claude Code panes are started with `--settings` pointing to a small status line script that records the plan-limit
  numbers and then runs your own status line, so your Claude footer looks the same. Turn it off with
  `"trackUsage": false` in the config. If an agent's
sandbox won't let it write there, the grab-from-terminal fallback still works.

## Security

The server only listens on `127.0.0.1` and rejects requests whose `Host`/`Origin` isn't its own page, so other websites
can't drive your terminals. Don't expose the port to a network.

## Troubleshooting

Open ⚙ Settings: the **Agent CLIs** section shows where each CLI was found, as your login shell sees it.

- **"codex was not found"**: the workbench first asks your login shell (`zsh -l -i`, so `.zprofile`, `.zshrc`, conda,
  nvm all apply), then looks in the usual install folders, including the Codex CLI bundled inside
  `/Applications/ChatGPT.app`, `~/.local/bin`, Homebrew and nvm. If it is somewhere else, put the full path in
  the agent's **Command** field and press ↻ on its pane.
- **Claude Code says "Not logged in" but works in your Terminal**: this happens when the workbench was started from
  inside another agent session (for example by asking Claude Code to run `npm start`). That session's `CLAUDE_CODE_*`
  variables used to leak into the panes. Panes now get a clean login environment like a new Terminal window. If it
  still happens, start the workbench from Terminal.app so the panes can reach your login keychain.
- **`posix_spawnp failed`**: run `npm rebuild node-pty` (the install script also fixes the helper's permissions).
- **The prompt pasted but didn't send**: some CLIs need a moment after a long paste. Press Enter in the pane, or untick
  *Press Enter after pasting* in Settings and always send yourself.

## Development

```bash
npm test     # unit tests plus a terminal and server smoke test
```

CI runs the tests on macOS, Windows and Linux.

## License

MIT

Plain Node + Express + `ws` + `node-pty` on the server and vanilla JS + xterm.js in the browser. No build step.

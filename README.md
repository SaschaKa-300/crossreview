# Crossreview

A local workspace for running **Claude Code**, **Codex** and **Antigravity** side by side and moving work through an
**implement → review → fix → (repeat) → push → deploy** loop without copy-pasting between chat windows.

![Crossreview showing a developer and two reviewers working on search filters](docs/screenshot.png)

*Example workspace with simulated agent output and Windows controls.*

- **Repos and threads.** Switch repos from the top left. Each repo gets its own color and logo (emoji, an uploaded
  image, or the logo/favicon found in the repo), and the header bar takes on a tint of the repo's color so you always know where
  you are. Inside a repo you can run several **threads** side by side as tabs. Each thread has its own three agent
  terminals, its own dev and reviewers, and its own round counter.
  Pin up to four repos in the switcher. Click their logos in the top bar to switch, drag to reorder,
  or focus a logo and press Shift + Left or Right. Pins are saved in this browser.
- **Commands.** Press `Ctrl+K` (`⌘K` on Mac) to switch repos, search files or threads, focus an agent or run a command.
- **Draft messages.** Type or paste into the box below a terminal. Press **Enter** to send, **Shift+Enter**
  for a new line, or click the send arrow. Drop an image into the box or paste a screenshot with **Ctrl+V**
  (**⌘V** on Mac). Its local path appears in the draft and stays editable until you send.
  Drafts stay separate for each thread and pane until you send them or reload the page. You can still type directly
  into the terminal for shortcuts, permissions and interactive prompts.
- **Layout.** Drag headers to reorder panes and dividers to resize them. Double-click a header to focus or restore.
  The layout menu offers columns, stacked panes and full screen. The pane menu controls zoom and collapse.
  Layouts are saved per repo in this browser. Choose System, Light or Dark in Settings.
- **Inbox.** The footer only shows pending permission prompts, errors, ready reviews and failed schedules.
  Open or dismiss an item to clear it. Answering a prompt, sending a review or retrying a schedule clears it too.
  Find **Agent activity** with `Ctrl+K` (`⌘K` on Mac). Activity labels are estimates from terminal output.
  Desktop notifications are optional in Settings and require an open browser window.
- **Pictures and files.** Use the paperclip, paste a screenshot or drop files anywhere on a pane.
  Crossreview saves them under `~/.crossreview/attachments/` and inserts their paths into that pane’s draft.
- **Thread activity.** A ring spins around the developer's dot while any agent is working or reviewing.
  Hover over a tab to see which agents are active.
- **Threads name themselves.** The first agent you message becomes the developer. For Antigravity, Crossreview makes
  a short title locally from the first line so naming never starts a second conversation. Other supported agents
  generate a title in a separate run. A name you typed yourself is never replaced. Right-click a thread tab, or use the trash icon in the
  history, to delete a thread with its saved output and review files.
- **Searchable thread history.** The Threads tab searches thread names, your custom prompt lines, review files and
  everything the agents printed. Closed threads stay there and reopen with their old output.
- **Any agent CLI.** Claude Code, Codex and Antigravity are on by default. GitHub Copilot, Gemini CLI, Cursor Agent,
  OpenCode and Aider are one click away in Settings, and any other command works too. Switch agents on and off,
  reorder them, give each a color. There is one pane per enabled agent.
- **Real terminals.** Each agent runs its actual CLI (`claude`, `codex`, `agy`, `copilot`, …) in a PTY inside your login shell, so
  auth, slash commands, permissions and keybindings work as in your normal terminal. Use **Start reviewers** when needed.
  **Stop agent…** ends a process and keeps its transcript. **Replace with shell** opens a plain shell.
- **Background agents.** Switching threads keeps work in progress running. Crossreview can put idle agents
  to sleep and show saved output while the original conversation resumes. See [Memory and history](#memory-and-history).
- **Agents remember their conversation.** Reopening a closed thread, or restarting the workbench, resumes each pane's
  conversation: Claude Code with `--resume <session id>` (the id is fixed when the pane starts and follows `/clear` or
  `/resume`), Codex with `codex resume <session id>` (from the open session file when available). On
  Windows, Crossreview looks for a unique new session in the pane's working directory. Ambiguous matches are skipped.
  Switching threads keeps a live Antigravity conversation in its original process. If it ended, the saved output
  stays visible until you choose **Start** or **Restart**. Only the last thread that used Antigravity is eligible
  for `agy --continue`, which opens the workspace's most recent conversation. Use
  [`/resume`](https://antigravity.google/docs/cli/commands/resume/) to find the original task if needed.
- **Plan limits left.** Pane footers show 5-hour and weekly percentages for Claude Code (Pro/Max/Ultra after the
  first reply), Codex (from session files) and Antigravity (Gemini only). Hover for reset times. Antigravity needs
  [CLI 1.5.22 or later](https://antigravity.google/docs/cli/commands/usage/) and Google sign-in. Crossreview runs
  `agy usage --json` at most once a minute while visible and shares the result across threads.
- **Multi-repo file tree.** Click a file or Alt-click a folder to insert its path into the active draft
  (`@path` for Claude and Antigravity, a plain path for Codex). Drag onto another pane to add it to that draft.
  Alt-click a file or use the eye button to preview it.
  Right-click a file in **Files** or **Changes** to edit it or reveal it in Explorer, Finder or your Linux file manager.
  Choose **Edit** in the preview for a quick change. Hover over a repo or folder for the **New file** and **New folder**
  buttons, or right-click it to find both actions.
  In source view, Ctrl+A selects just the file. Save with Ctrl+S (⌘A and ⌘S on Mac).
  Editing supports regular UTF-8 text files up to 2 MB. If another editor or agent changes the file, the save stops and your draft stays open.
  Markdown and HTML open in a static preview. **Source** shows the original file.
- **Interactive HTML.** For a trusted page, choose **Run HTML** to use forms, filters, charts and pagination.
  The page can load scripts, styles, images and data such as JSON and CSV from its folder and subfolders.
  **Expand** preserves your place. **Reload HTML** reopens the original page from disk, including reports over 2 MB.
  Check **Online** before running only if you trust the page and its external libraries to make HTTPS requests.
  This setting resets after each run. **Stop** returns to the file. Pages that require a backend still need their own server.
- **PDFs and images.** PDFs use the browser’s built-in PDF viewer. Click an image to zoom, use **Fit** to
  restore the view or click the percentage for actual size. SVG retains **Source** and **Edit**.
  Common images such as PNG, JPEG, GIF, WebP, AVIF, BMP and ICO display directly. A local decoder loads
  on demand for HEIC, TIFF, PSD, JPEG XL, JPEG 2000, TGA, many camera RAW formats and more. It previews
  one frame, accepts files up to 96 MB and releases its working memory after conversion.
- **Changes per repo.** Lists every file that differs from what you last pushed (uncommitted edits *and* local commits),
  with +/- counts. Crossreview watches the current repo while the window is visible. Choose **Show other repositories**
  in Changes to include the rest. Click a file to open its diff.
- **Review loop.**
  - Send your first task in any agent pane. Open **Roles** to change the developer or reviewers.
  - Under **Settings → Models, thinking & permissions**, choose a model and thinking level for each role.
    Standard Claude Code, Codex and Antigravity panes start at **medium**. Choose **CLI default** to let the agent decide.
    Custom commands with arguments keep their own defaults. Restart existing panes to apply model or thinking changes.
  - For new Codex chats, choose **Approve for me** to use Codex's automatic approval reviewer on this machine.
    This requires a Codex CLI with `--approve-for-me`. Resumed chats keep their saved permissions.
  - **Request review** pastes your saved review prompt into each reviewer, with the changed-file list and the diff
    (inline if small, otherwise as a file path), plus an optional custom line. Each reviewer replies in the terminal.
  - **Send reviews** prefers the matching final answer from the local Codex, Claude or Antigravity transcript.
    For custom terminal prompts without `{{review_id}}`, Crossreview adds a one-line request for unique start and
    end markers. You can edit it in the prompt preview. File-based prompts stay unchanged.
    **Full terminal output** replays the saved terminal at its recorded sizes so you can include tool output
    without every intermediate redraw. You can also select text in a pane or use **Send reply to dev…** outside a round.
  - **Auto-send to dev** is off by default. Check it in **Roles** before requesting a review to send one combined
    reply per round in this thread. It waits for all reviewers and an idle developer. Uncheck it to cancel.
    A draft, a changed developer session, incomplete replies or opening the feedback preview leaves handoff manual.
    Auto-send requires automatic Enter and the terminal review workflow. It never requests another review on its own.
  - A round counter in the top bar tracks round 1, 2, 3… Click it to adjust or see the history. **New thread** starts at round 1.
- **Commit / Push / Deploy** buttons per repo, with configurable commands. Output streams into the Jobs drawer.
  Deploy always asks for confirmation.

## Requirements

- macOS, Windows 10/11 or Linux, with Git and Node.js 22.13+ for SQLite history. The portable Windows app includes Node.
  Older Node 20 installations keep using JSON until upgraded. Once migrated, use a build with SQLite support.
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
holds your repos (default `~/Projects`). Git repos directly inside it show up on their own. Use **Add a repo folder** in the repository menu to browse for other folders or paste a path.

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
4. When the reviewer chips turn green (✓), press **Send reviews** (`⌃⇧F`). Click a green chip to read a review.
5. Repeat 3–4 as needed, or choose **Mark complete** in the roles dropdown.
6. **Commit…**, **Push**, **Deploy** on the repo card.

Pressing **Enter** in the custom-line box sends whichever step comes next. Open the roles dropdown and tick **Preview prompts** to see and edit every prompt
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
| `⌥0` | Toggle between columns and a full-width agent |
| `⌥B` | Toggle the sidebar |
| `Esc` | Close viewer / dialog |
| `⌘↵` | Confirm a dialog |

Search for **Keyboard shortcuts** in the command palette. On Windows and Linux, use `Ctrl+Shift` for `⌃⇧`,
`Alt` for `⌥` and `Ctrl+Enter` to confirm a dialog.

## Reading terminal output

Scroll up in a pane to read earlier output. Use `Shift+Page Up` and `Shift+Page Down` to move by a screen.
Click the down arrow or press `Shift+End` to return to the latest output. The pane menu’s **Read output**
opens a wider, selectable copy. Full-screen applications can replace earlier text, so recovery is limited
to what remains in the terminal and its saved output.
If a pane shows overlapping text, choose **⋯ → Redraw terminal** to ask the running agent for a fresh
screen without restarting it. You can also find this action with `Ctrl+K` (`⌘K` on Mac).

Crossreview launches the plain `codex` command with `--no-alt-screen` for native scrollback. Custom command
arguments are left alone. Set `"codexInline": false` in the raw configuration to opt out.
On Windows, the plain `claude` command uses Claude Code’s [fullscreen renderer](https://code.claude.com/docs/en/fullscreen)
inside its pane with full repaints. Set `"claudeFullscreen": false` to let Claude choose its renderer.

## Memory and history

New threads start one agent by default. You can start any other agent and send it the first task. Change this in **Settings**. Crossreview keeps up to two eligible
idle background agents ready for quick switching, for up to five minutes. Adjust **Idle background agents**
and **Sleep after** in Settings. Set the limit to zero for the lowest idle memory use. **Mark complete**
releases eligible processes sooner. On Windows and Linux, low free memory can also trigger early sleep.

Crossreview can release untouched interactive Claude Code, Codex and Antigravity panes after a short grace period.
For conversations in use, it checks the saved Claude Code or Codex session for a completed turn after the last input.
Working agents, detected approval prompts, drafts, plain shells and uncertain sessions stay running. The idle
limit is therefore a target. Use **Stop agent…** to end a process yourself, or close the thread to stop all its agents.

For quick switches, the browser keeps up to six recently viewed live terminal screens for three minutes,
with a combined limit of 2.5 million terminal cells. They receive no background output. On return, Crossreview
fills in missed output if the same process is running and the gap fits in the recent output.
For longer gaps it restores a saved screen, terminal modes and recent scrollback, then replays newer
output at the original pane sizes.

Return to a sleeping thread to resume it. A completed thread opens read-only until you choose **Reopen** or start
a pane. The **Threads** tab loads history in pages of 40. The first search after upgrading may take longer
while Crossreview indexes old transcripts in the background.

## Schedules and execution history

Click the clock in the bottom bar and choose **New schedule**. Choose a repository and supply a shell command
or a prompt for an enabled Claude Code or Codex CLI. Each prompt starts a separate non-interactive session using
the configured command. Keep commands suitable for unattended execution. Use **Run now** to test a schedule
without changing the next automatic run.

Enter five-field cron or a phrase like `Every weekday at 7 AM`, `Every Friday at 16:30` or `Every 15 minutes`.
Check the generated expression and next three runs in the server’s local time zone. The dashboard shows recent
success rates and durations. **Duplicate** opens an editable copy. Expand a failed run to retry it if the
command, repo and agent still match.

| Expression | Runs |
| --- | --- |
| `0 7 * * *` | Daily at 07:00 |
| `*/15 8-17 * * MON-FRI` | Every 15 minutes on weekdays from 08:00 through 17:45 |
| `30 10 1 * *` | At 10:30 on the first day of each month |

If a trigger is missed, Crossreview runs the task once at the first opportunity after wake or server startup,
then returns to its cron schedule. Several missed triggers combine into one run. If that task is still running,
the next run waits. **Pause** suspends scheduling, and **Resume** starts from the next future occurrence.
Failed or interrupted runs stay in history. They are not retried automatically.

The server checks for due work every two seconds, even with the browser closed. It does not wake the machine
or start itself after a reboot. The terminal icon in the status bar opens live job output. **Schedules → Execution history** keeps the last
100 runs with scheduled and actual times, status, exit code and the last 32,768 characters of output.
Schedules, prompts, commands and run history live in `~/.crossreview/schedules.json` outside your repos.
Deleting a schedule leaves prior history and any running job intact.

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
- Prompt variables. Review: `{{dev}} {{round}} {{changed_files}} {{diff}} {{diff_file}} {{review_id}} {{review_file}} {{custom}}`.
  Feedback: `{{round}} {{reviewers}} {{reviews}} {{custom}}`.
- Push/deploy commands run in the repo folder through your login shell, so anything that works in your terminal works
  here.

## Where things are stored

- Diff snapshots live in `<repo>/.workbench/<thread-id>/round-N.diff`. Custom prompts using `{{review_file}}`
  can still collect `round-N-review-<agent>.md` in that folder.
  `.workbench/` is added to the repo's `.git/info/exclude`, so it never shows up in your diffs.
- Thread history and the search index live in `~/.crossreview/threads.sqlite`. The first SQLite launch imports
  `threads.json` once and leaves it as a backup. That backup can contain threads deleted after migration.
  Saved terminal output lives in `~/.crossreview/transcripts/`. Quit Crossreview before copying the data folder.
- Claude Code panes are started with `--settings` pointing to a small status line script that records the plan-limit
  numbers and then runs your own status line, so your Claude footer looks the same. Set
  `"trackUsage": false` in the config to disable this script and Antigravity quota checks. If an agent's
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
- **A pane says “unavailable”**. Check **Settings → Agent CLIs**. Quote executable paths with spaces, for
  example `"C:\Program Files\My CLI\agent.exe" --model fast`. Save and restart the pane.
- **`posix_spawnp failed`**: run `npm rebuild node-pty` (the install script also fixes the helper's permissions).
- **The prompt pasted but didn't send**: some CLIs need a moment after a long paste. Press Enter in the pane, or untick
  *Press Enter after pasting* in Settings and always send yourself.

## Development

```bash
npm test     # unit tests plus a terminal and server smoke test
npm run test:terminal       # live terminal and thread switching in installed Chrome
node test/performance.mjs   # median timings for review tracking, session matching, Git diffs and SQLite search
```

CI runs the tests on macOS, Windows and Linux and records benchmark timings on Windows with Node 24.
The benchmark uses temporary files and synthetic sessions. Use the same machine and Node version to
compare revisions. Search timings require SQLite.

## License

MIT

Plain Node + Express + `ws` + `node-pty` on the server and vanilla JS + xterm.js in the browser. No build step.

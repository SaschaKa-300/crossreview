# Crossreview on Windows

## Quick start (portable, no admin rights)

1. Download `Crossreview-windows-x64.zip` (or `-arm64` for ARM laptops) from the
   [Releases page](https://github.com/SaschaKa-300/crossreview/releases) or from the latest
   [Windows portable run](https://github.com/SaschaKa-300/crossreview/actions/workflows/windows-portable.yml).
2. Choose **Extract All…** and extract the ZIP to a folder you can write to, such as `Documents`.
   Keep the launcher, `app` and `node` folders together.
3. Double-click **Start Crossreview.cmd**.
4. Open **Settings**. Choose the folder that holds your repos, check the installed agent commands and disable
   any agents you don’t use. Click **Save**, then restart any panes whose command or folder changed.

Crossreview opens in its own Edge or Chrome window. Keep the console window open while you work. Closing it stops
Crossreview and its agents. Double-clicking the start file again while it's running just opens the window again.

The zip has its own Node.js, so you don't need to install Node, npm or any build tools. Nothing is installed in
Windows. Your settings live in `%USERPROFILE%\.crossreview`, so a newer zip keeps them.

## Quick edits

Alt-click a file or use its eye button, then choose **Edit**. You can also right-click a file and choose **Edit file**.
Use **+** on a folder to create a file and start typing. **Ctrl+A** selects the file text without line numbers.
Press **Ctrl+S** to save. Windows line endings are preserved.

## Reading long replies

Use the wheel over the terminal or `Shift+Page Up` and `Shift+Page Down`. Click the down arrow or press
`Shift+End` to jump back. Choose **Read output** in the pane menu for a wider view. Crossreview records
terminal sizes with new output so it can replay wrapped lines after switching threads.
If text overlaps, choose **⋯ → Redraw terminal** in the affected pane or search for it with `Ctrl+K`.
This requests a fresh screen from the running agent without restarting it.

For the plain `claude` command, Crossreview enables Claude Code’s [fullscreen renderer](https://code.claude.com/docs/en/fullscreen)
inside the pane and requests full repaints to prevent stale text. Scroll with the wheel and hold `Shift`
while dragging for terminal selection. Set `"claudeFullscreen": false` in the raw configuration to let
Claude choose its own renderer the next time it starts.

## Keeping memory use down

New threads start one agent by default. Start any other pane if you prefer. The first agent you message becomes the developer.
Crossreview names Antigravity threads locally from the first message. To return to an earlier Antigravity conversation, type [`/resume`](https://antigravity.google/docs/cli/commands/resume/) in that pane and search for the original prompt.
Under **Settings → Models, thinking & permissions**, Claude Code, Codex and Antigravity default to **medium** for development and review.
To use automatic approval review for new Codex chats on this PC, set **New chat permissions** to **Approve for me** and save.
Resumed chats keep their saved permissions.
Click **Start reviewers** when you need them. To return completed reviews automatically, enable **Roles → Auto-send to dev** before requesting a review.
For a manual handoff you can choose **Final reply** or **Full terminal output** in the feedback preview.
In **Settings**, **Idle background agents** defaults to two and **Sleep after** to five minutes. Set the limit to
zero for the lowest idle memory use. Low memory or **Mark complete** releases eligible agents sooner.
Open a sleeping thread to resume it. Active work, permissions and conversations without reliable resume information
can keep processes running. **Stop agent…** in a pane menu ends a process and keeps the transcript.

The portable build imports `threads.json` into `threads.sqlite` once and retains the original JSON as a backup.
Use **Show more threads** in the Threads tab to browse older history.

Crossreview watches the current repo for changes. Choose **Show other repositories** in Changes to watch more.

## What the agents need

Crossreview runs the agent CLIs you already use, in PowerShell (PowerShell 7 if you have it, else Windows PowerShell).
Each one must be installed and signed in once in a normal terminal:

| Agent | Install (no admin needed) |
| --- | --- |
| Claude Code | `irm https://claude.ai/install.ps1 \| iex`. Needs [Git for Windows](https://git-scm.com/download/win). |
| Codex | `npm i -g @openai/codex` (needs Node.js) |
| Antigravity | `irm https://antigravity.google/cli/install.ps1 \| iex` |
| GitHub Copilot | `winget install GitHub.Copilot`, or `npm i -g @github/copilot` |

Crossreview finds them on your PATH and in the usual install folders (`%USERPROFILE%\.local\bin`,
`%APPDATA%\npm`, `%LOCALAPPDATA%\agy\bin`, WinGet links, Scoop, Volta, Chocolatey). **Settings → Agent CLIs** shows
the saved commands, Git and the PowerShell executable it found. If a CLI is somewhere else, enter its path
in the agent’s command field. Put quotes around paths with spaces and keep flags outside the quotes,
for example `"C:\Program Files\My CLI\agent.exe" --model fast`.

Crossreview starts `.exe` and `.cmd` programs directly, so npm's `.ps1` shims don't matter. That means it works
even when the execution policy blocks scripts, as it does by default on many work computers.

Git must be on your PATH for the Changes list, diffs and commits.

To prevent brief console popups, Crossreview disables [Antigravity's background updater](https://antigravity.google/docs/cli/troubleshooting/#resolve-self-updater-locks-and-failures)
in Windows agent panes and Gemini quota checks. Run `agy update` in a separate PowerShell window to update the CLI.

## Work computer notes

- **Proxy.** The agents get your normal environment, including `HTTPS_PROXY` and `NO_PROXY` if your company sets
  them. Crossreview itself only talks to your own computer.
- **Firewall.** Crossreview listens on `127.0.0.1:4777` only, so Windows doesn't ask to open the firewall, and other
  computers can't reach it. Pages from other sites can't use it either.
- **Windows warnings.** Use a trusted build and follow your organization’s software policy. If Windows blocks
  the launcher, ask your IT team to review the package.
- **Port in use.** Set `"port": 4778` in `%USERPROFILE%\.crossreview\config.json`.
- **Browser window.** Turn on **Open in a browser tab on next launch** in Settings if you prefer a tab.
  Browsers can reserve some shortcuts in tab mode. The same actions are available from the workbench controls.

## Working on a laptop

Double-click a pane header or choose **Focus** in the layout menu to give one terminal the full workspace. When one pane is visible, use the arrow next to its name or
`Alt+1` through `Alt+9` to switch agents. Hide the sidebar or widen
the window to see more columns. The Windows terminal font defaults to 14 px and changes immediately after saving.

Click a file, drop it onto a pane, use the paperclip or paste a screenshot with `Ctrl+V`.
The path goes into the message box. Press **Enter** to send. Open the pane menu and choose
**Replace with shell** for PowerShell. Use **Restart agent** to return to the agent. If the CLI is missing or exits, the pane
shows recovery actions and Crossreview won’t send review prompts to that shell.

## Scheduled jobs

Click the clock in the bottom bar. Use any [five-field cron expression](README.md#schedules-and-execution-history)
with a PowerShell command or a supported agent prompt. Check the preview and use **Run now** to test it.
For npm commands you can use `npm.cmd test`. The terminal icon shows live output and **Execution history** keeps results.

Leave the Crossreview console running. After sleep it picks up missed work on wake. If the console was closed,
it catches up the next time you start Crossreview. The browser can stay closed. To start the portable app
automatically after signing in, you can put a shortcut to **Start Crossreview.cmd** in your Windows Startup
folder (`Win+R`, then `shell:startup`). Update the shortcut if you move the portable folder.

## Keys on Windows

| Keys | Action |
| --- | --- |
| `Ctrl+K` | Search commands, files and threads |
| `Ctrl++`, `Ctrl+-`, `Ctrl+0` | Zoom or reset the active terminal |
| `Ctrl+Shift+R` | Request review |
| `Ctrl+Shift+F` | Send reviews to the dev |
| `Ctrl+Shift+O` | Switch repo |
| `Ctrl+Shift+T` | New thread |
| `Ctrl+Shift+H` | Search thread history |
| `Alt+1`…`Alt+9` | Focus an agent pane |
| `Alt+0` | Toggle focus layout |
| `Alt+B` | Show or hide the sidebar |
| `Alt+click` | Preview a file |
| `Ctrl+Enter` | Confirm a dialog |
| `Esc` | Dismiss a dialog or viewer |
| `Ctrl+C` | Copy when text is selected, otherwise interrupt the agent |
| `Ctrl+V` | Paste |

## Running from source instead

If you have Node.js 20 or newer and Git:

```powershell
git clone https://github.com/SaschaKa-300/crossreview
cd crossreview
npm install
npm start -- --open
```

`npm install` downloads prebuilt binaries for the terminal component, so no Visual Studio or Python is needed.

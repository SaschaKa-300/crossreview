# Crossreview on Windows

## Quick start (portable, no admin rights)

1. Download `Crossreview-windows-x64.zip` (or `-arm64` for ARM laptops) from the
   [Releases page](https://github.com/SaschaKa-300/crossreview/releases) or from the latest
   [Windows portable run](https://github.com/SaschaKa-300/crossreview/actions/workflows/windows-portable.yml).
2. Right-click the zip, choose **Properties**, tick **Unblock** if it's there, then click **OK**. Then choose
   **Extract All…** and extract it anywhere you can write to, for example `Documents`.
3. Double-click **Start Crossreview.cmd**.

Crossreview opens in its own Edge or Chrome window. Keep the console window open while you work. Closing it stops
Crossreview and its agents. Double-clicking the start file again while it's running just opens the window again.

The zip has its own Node.js, so you don't need to install Node, npm or any build tools. Nothing is installed in
Windows. Your settings live in `%USERPROFILE%\.crossreview`, so a newer zip keeps them.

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
what it found. If one is somewhere else, put its full path in the agent's command.

Crossreview starts `.exe` and `.cmd` programs directly, so npm's `.ps1` shims don't matter. That means it works
even when the execution policy blocks scripts, as it does by default on many work computers.

Git must be on your PATH for the Changes list, diffs and commits.

## Work computer notes

- **Proxy.** The agents get your normal environment, including `HTTPS_PROXY` and `NO_PROXY` if your company sets
  them. Crossreview itself only talks to your own computer.
- **Firewall.** Crossreview listens on `127.0.0.1:4777` only, so Windows doesn't ask to open the firewall, and other
  computers can't reach it. Pages from other sites can't use it either.
- **"Windows protected your PC".** This happens if the zip wasn't unblocked. Click **More info**, then **Run anyway**.
  If your company has turned that off, unblock the zip as in step 2 and extract it again.
- **Port in use.** Set `"port": 4778` in `%USERPROFILE%\.crossreview\config.json`.
- **Plain browser tab instead of an app window.** Set `"openAs": "tab"` in the config.

## Keys on Windows

| Keys | Action |
| --- | --- |
| `Ctrl+Shift+R` | Request review |
| `Ctrl+Shift+F` | Send reviews to the dev |
| `Ctrl+Shift+O` | Switch repo |
| `Ctrl+Shift+T` | New thread |
| `Ctrl+Shift+H` | Search thread history |
| `Alt+1`…`Alt+9` | Focus an agent pane |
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

# CodeSec

CodeSec finds vulnerable code in a project, explains the risk and offers fixes. It is a desktop app for Windows and Linux with a full code editor around the scanner, and scanning runs entirely on your computer.

## Features

- **Security scanner**: 108 rules for PHP, JavaScript and TypeScript, Python, C and C++, and config files. Each finding says what is wrong, how it is exploited and what to write instead.
- **More checks**: known vulnerabilities in dependencies, a project map of routes and inputs, fuzzing, and reports in Markdown or SARIF.
- **VS Code's editor**: extensions from Open VSX, code completion, debugging, terminals and Git.
- **Remote projects**: folders over SSH, in containers and in WSL.
- **Working together**: share a project by link, edit it together in a browser, and approve each person who joins. Friends can also join from Discord. Those who have CodeSec can click "Open in CodeSec" to open the shared project in their own full editor.
- **On-device AI**: chat, code generation, suggestions while typing, coding tasks, and Vix, an assistant who asks before she changes or runs anything. All of it runs in [Ollama](https://ollama.com).
- **Claude (optional)**: Claude Code in a terminal, or a panel that uses your own API key.
- **Usage meters** (C# version): the Claude Code and Codex chats show how much of your plan's limits is used and when they reset, and the Claude chat what your API key costs, estimated. The numbers come from the programs themselves.
- **Slash commands** (C# version): a / lists what each chat can do. For Claude Code these are its own commands, with yours and your skills; for Codex also its skills.
- **opencode and GitHub Copilot** (C# version): each has its own tab in the chat, with your own sign-in there. opencode also works with free models and with models on your computer. A project's own settings, plugins and hooks for them are not used.
- **Auto mode** (C# version): below the message, choose how much an assistant does by itself: "ask first", "auto" or "read only". CodeSec asks you once before the first time. In Settings, "Working without asking" turns it off again.
- **Only the chats you want** (C# version): Settings, "Chats" turns off single ones: Claude, Claude Code, Codex, opencode, Copilot, the local model, or Generate.
- **Assistants on a server** (C# version): for a project opened over SSH, Claude Code, Codex, opencode and Copilot run there, with the sign-in they have there.
- **Ports of a server** (C# version): when you start a web server in a project opened over SSH or in a container, it can be opened at `localhost` here. The Cloud tab lists the ports, and has the switch to turn this off.
- **Your own domain** (C# version): the Cloudflare tunnel can lead more addresses to other things that run here. When sharing stops, the tunnel and its DNS records are deleted from your account.
- **Codex for guests** (C# version): off until you turn it on in the Cloud tab. Guests chat with it in their browser, on your ChatGPT plan. It has its own sign-in and no access to your files. If you also turn on commands, it can ask to run one in the project; you see each command first, and it only runs if you click "run it".
- **Claude Code for guests** (C# version): the same with Claude Code, in the Cloud tab, also off at first. It needs a Claude Console account, which is billed by use: your Claude plan is not used, as Anthropic does not allow that for other people. CodeSec stops at a monthly limit that you set ($5 at first), by Claude Code's own estimate, so set a limit in the Console too.
- **opencode and Copilot for guests** (C# version): off until you turn them on in the Cloud tab, where you name the model that answers: an address such as that of Ollama on your computer, or for opencode a free model of its list. Your own sign-ins are not used, as GitHub allows only one person to use a login. Commands work as with Codex.
- **Guests' assistants on a server** (C# version): they also work for a project that you share from a server. They run on your computer, so no sign-in goes to the server; commands that you allow run there.
- **VixCode account (optional)**: upload a project, without the files you exclude, and download it on another computer.

All AI is off until you turn it on in the settings.

## Install

**Windows:** run `CodeSec-Setup-<version>.exe`. The installer is not code-signed, so Windows may show a warning.

**Linux (64-bit Intel/AMD):**

```sh
chmod +x CodeSec-<version>-x86_64.AppImage
./CodeSec-<version>-x86_64.AppImage
```

[install.txt](install.txt) has the full guide: optional programs, AI models, sharing and solutions to common problems.

## Getting started

1. Open a folder. CodeSec scans it and lists what it finds.
2. Choose a finding to see the code, the reason and the fix.
3. Press `F5` to scan again, or `Ctrl+E` to export a report.

To use AI, install and start Ollama, then uncheck **turn off all AI** in the settings. Vix needs a 4.7 GB download and about 6 GB of free memory; computers with less than 12 GB of memory get a lighter version.

## Command line

The scanner also works without the app, for example on a server or in CI:

```sh
node server/codesec.js scan path/to/project --fail
```

| Command | What it does |
| --- | --- |
| `scan` | Finds vulnerable code. `--json` for JSON, `--fail` to exit with 1 on findings |
| `lint` | Finds code that cannot compile |
| `report` | Writes `codesec-report.md`, or `codesec-report.sarif` with `--sarif` |
| `map` | Describes routes, inputs and dependencies |
| `deps` | Checks dependencies for known vulnerabilities |
| `build`, `test` | Runs the project's build or tests |
| `share` | Opens the project for editing in a browser. `--write` allows changes |

## What leaves your computer

| When you use | What is sent |
| --- | --- |
| Scanning, on-device AI, tasks | Nothing. If you turn on web access for chat or Vix, search queries and page addresses go to Exa |
| Dependency check | Package names and versions, to osv.dev |
| Claude | Your messages and the files Claude reads, to Anthropic |
| Sharing | The open project, to the people you let in |
| VixCode uploads and checks | The files you choose, to vixcode.demoness.site |

VixCode uploads are not private storage: anyone with the link can read them, and links last 7 days. Files that look like secrets, such as `.env`, are left out of project uploads and are not shown to guests.

## Development

You need Node.js 22 or newer and an internet connection for the first start. The `engine/` folder has to be there; `npm start` stops with a message if a file in it is missing.

```sh
npm install
npm start
```

The first start downloads the editor's extension server and builds the editor page.

| Command | What it does |
| --- | --- |
| `npm start` | Runs the app from the source |
| `npm test` | Runs all tests |
| `npm run dist` | Builds the Windows installer into `dist/`. Run it on Windows |
| `npm run dist:linux` | Builds the Linux AppImage into `dist/`. Needs Docker, except on Linux |

The entry in Windows 11's first right-click menu is only built if Visual Studio's C++ tools and a Windows SDK are installed.

### Project layout

| Path | What is in it |
| --- | --- |
| `main.js`, `preload.js` | The app's main process and its bridge to the window |
| `ui/` | CodeSec's own screens, and the page guests see |
| `vscode-ui/` | The editor page, built on VS Code's workbench |
| `engine/` | The scanner: rules, reports, fuzzing and AI prompts |
| `server/` | The command-line tool and what runs on servers |
| `vix.js`, `vix-tools.js` | Vix and what she can do |
| `tasks.js` | Coding tasks by an on-device model |
| `vixcode.js`, `upload-rules.js` | The VixCode account and which files are uploaded |
| `scripts/`, `build/` | Build scripts and installer files |
| `test/` | Tests, run with Node's own test runner |

## Responsible use

Only scan, fuzz or test software that you own or are authorized to test. The scanner can miss problems and report false ones, and AI-written code can be wrong, so review the results yourself.

## License

No open-source license has been granted; the package is marked `UNLICENSED`. The components it uses keep their own licenses.

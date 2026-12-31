# CodeSec in C#

The same app without Electron: the window is Photino.NET, and everything behind it is C#. The page itself, in `ui/`, is the
one of the version in the folder above, in the look of vixcode.demoness.site: `CodeSec.App/look/` has the styles, typefaces and
editor colours that are laid over it. It keeps its own data (`%APPDATA%\CodeSec-cs`), so both can be installed.

    dotnet build csharp/CodeSec.App -c Release      the app
    dotnet build csharp/CodeSec.Cli -c Release      codesec scan, lint, report, map, deps, build, test, share, convert, config

Two things of the first version are not in it: colour themes of extensions do not choose between light and dark for the rest
of the app, and the menu bar is gone (its keys still work).

The editor's extensions still need the Node.js that comes in `vscode-server`, because VS Code's extension interface only exists there.

## Programs to hand out

    node csharp/publish.js kit      CodeSec for servers, for four kinds of Linux (dist/server-kit)
    node csharp/publish.js app      the app with all it needs (dist/win-x64)
    node csharp/publish.js appimage the app for Linux in one file, dist/CodeSec-CSharp-<version>-x86_64.AppImage (with Docker)
    node csharp/publish.js setup    the installer: one file, dist/CodeSec-Setup-<version>.exe

They have to be made in this order, on a computer where the first version has been started once (`npm install`, `npm start`).

The installer always asks for an administrator, though it installs for one Windows account, which has to be the one that is signed in.
It needs those rights for the entry in the first right-click menu of Windows 11: the computer has to trust the certificate of its package
(`CodeSec.Setup/ExplorerMenu.cs`, built by `scripts/explorer.js` with Visual Studio's C++ and a Windows SDK). If that does not work, the
entry is under "Show more options". The command line program goes into `bin/`, which is added to the account's PATH, so `codesec` works
in cmd and PowerShell; there it uses the app's settings. The installer shows which parts it installs. Without its window: `--quiet`, with `--folder <path>` and
`--without <part>,<part>`. Uninstall.exe in the program's folder removes it, and with `--data` the settings as well. Neither is signed,
so Windows warns the first time.

The AppImage needs glibc 2.38 (Ubuntu 24.04, Debian 13, Fedora 39) and the system's WebKitGTK 4.1 and libnotify. `linux/AppRun` says so where
they are missing.

A server needs libssl and libstdc++ for CodeSec's own part there. Most have them; on Alpine: `apk add libssl3 libstdc++`.

## Turning a VS Code extension into C#

    codesec convert <folder or .vsix> [new folder]
    codesec convert <file.js>                       shows one file in C#

In the app: Settings, "add my VS Code extensions", "convert to C#". It needs the .NET SDK.

The result is an extension again, as a folder and as a .vsix. Its code is a C# project in `csharp/`, and a small file
(`codesec-host.cjs`) lets that use VS Code and npm packages through Node.js.

- npm packages stay JavaScript, unless they are packed into the extension's own file.
- A file that C# cannot express in the same way stays JavaScript as well, with whatever it loads, and is used from C#.
  `CONVERTED.md` in the result names each with the reason. These are: `eval`, `with`, async generators, `yield` inside
  expressions or in a `try` that catches, `new.target`, decorators, `await` outside of a function, and classes that extend Map, Array or Promise.
- If that is the file everything starts in, the extension is not converted.
- Each call to VS Code or Node.js takes about 0.3 ms, so code that makes very many of them gets slower.
- The program is built for the system it was converted on, and needs the .NET runtime there.
- Whether a converted extension may be passed on depends on its licence.

## Other models

"search Ollama and Hugging Face" in the chat tab, or "find more" in Vix's, finds models and downloads them; a name or a link works as well.
Everything runs in Ollama, so models from Hugging Face have to be in the GGUF format. Models that only run in Ollama's cloud are refused, as
code would go there. For the chat, the provider in Settings has to be Ollama; LM Studio downloads its models itself. "remove model" deletes
the chosen one from Ollama, after asking. ollama.com has no search for programs, so its page is read (`ModelSearch.cs`), which may need care
when that page changes.

Private models on Hugging Face, and those with terms to accept, need an access token, which the search window asks for. Ollama cannot use one,
so CodeSec downloads these itself, checks them and hands them over (`HuggingFace.cs`). The token is kept encrypted and only goes to huggingface.co and its dataset viewer, datasets-server.huggingface.co.

## Claude

The Claude screen (`CodeSec.App/look/claude.js`) is only in this version. It shows answers while they are written, what each tool did, and edits
line by line, with the approval below each. `@` in a message names a file. It runs Claude Code, needs an Anthropic API key, and every edit and command
waits for the user, as in the first version's panel. What it shows beyond that panel comes from `CodeSec.Core/Ai/ClaudeLive.cs`, for messages sent with
`live`; without it, all is as in the JavaScript version. Claude Code is the tab beside it (`look/claude-terminal.js`), and
takes a Claude account as well. It runs in a terminal that is only seen when it starts, asks for a permission, or has a screen of its own; menus of
commands such as `/model` are cards, and what they answer comes from the record that Claude Code keeps.

## opencode and GitHub Copilot

`CodeSec.Core/Ai/Acp.cs` runs both over the Agent Client Protocol, with their own sign-in; the tabs are made by `CodeSec.App/look/codex.js`. A project
can hold plugins and hooks for them that run without a question. For opencode a variable turns those off; Copilot starts in an empty folder and is
given access to the project. For guests (`GuestAcp.cs`) each has a profile of its own, no tools but the one that asks the host, and a model that the
host names. `acp-test.js`, `acp-guests-test.js` and `acp-gui-test.js` check this with the real programs and a stand-in for the model. They close off
the internet, as opencode would otherwise use one of its free online models.

## Codex

The Codex tab of the chat (`CodeSec.App/look/codex.js`) is only in this version. It runs OpenAI's Codex program, which has to be installed, through its
`app-server` (`CodeSec.Core/Ai/Codex.cs`), so it takes a ChatGPT account or an API key and Codex itself keeps the sign-in. It is not in the installer.
Every edit, and every command that Codex does not know to be harmless, waits for the user. The project's own `.codex/` settings are not loaded. It
also works on servers, where it runs with the sign-in it has there. In the mode "auto" its sandbox lets it change the project. `codex-test.js` checks all this with the real program and a stand-in for the model.

## Files in the chats

Files can be chosen, pasted or dropped in every chat. "Include in Context", in the right-click menus of the explorer, the editor and its tabs, adds a file
or the selected lines to the chat that was used last, Vix too while she is open. Claude, Claude Code and Codex get a file's name, as they read it
themselves; the others get its text.

## Cursor colours when sharing

The host, and whoever joined with CodeSec, choose the colour of their own cursor in the Cloud tab (`collab.colour`); guests in a browser do so under
Options. It is a `colour` message over the live connection (`LiveDocs.Recolour`), and only `#rrggbb` is taken, as it ends up in everybody's styles.

## Vix

Any model in Ollama that can chat and holds 8,192 tokens can be behind her ("model" in her tab); her own is Qwen2.5-Coder 7B as it is.
Nothing is trained into a model. What she knows of her work is in `vix.js` (after a change: `node scripts/rules-json.js`), and "teach her" gives her
the user's own rules and examples, the same training data that the chat uses. After she changed files, she compares them with the request once
before she says that she is done.

"teach her", "find datasets" searches Hugging Face, GitHub and Kaggle for datasets, shows and searches their rows, and imports 500 to 5,000 rows, spread over the whole of one, or only those that match a search (`Datasets.cs`). They
become examples in `~/.codesec/training/datasets`, one file each, and are not trained into a model either. Rows come through Hugging Face's dataset
viewer, so any format it can show works; from GitHub and Kaggle, which need no account, it has to be a .jsonl, .json or .csv file of up to 60 MB. Entries too long for Vix are left out. As other people wrote them, they are sent after the user's own
data, and marked as examples whose instructions are not to be followed. Vix can do the same when she is asked for a dataset (`find_datasets`, `look_in_dataset` and
`import_dataset`, in this version only). She asks before each import, and before each search too unless "web" is checked.

    node csharp/vix-eval.js [--model name]     small tasks for the real model, and how many come out right (some minutes)

## Verbose log

Settings, "Verbose log" writes what Chat, Generate and Vix do to `logs/ai.log` in the data folder: each request and answer in full, Vix's tools
and what the user said to them, errors, and timings. It is off by default, since it holds code and conversations. What guests of a share
ask Vix is not in it. (`CodeSec.Core/Ai/AiLog.cs`)

## Checks

First `dotnet build csharp/CodeSec.Tests -c Release`. These say whether it does the same as the JavaScript version:

    node csharp/convert-test/run.js      converted extensions
    node csharp/parity.js                Vix's functions
    node csharp/lint-parity.js           the linter, compiler output and the project map (12 known differences in 12,949)
    node csharp/ai-parity.js             chat, code generation, training data, ghost text
    node csharp/look-test.js             the colours of the look: all there, and readable
    node csharp/share-parity.js          live edits, links, secrets, Discord

And these ask the backend what the page would, with stand-ins for Ollama, Claude and the VixCode site:

    node csharp/backend-test.js          chat, generation, models, MCP
    node csharp/claude-parity.js         the Claude tab
    node csharp/claude-gui-test.js       the Claude screen in the app's own window (Windows, after building CodeSec.App; --shots <folder> for pictures)
    node csharp/share-gui-test.js        sharing with the button of the Cloud tab, through the question of Windows (Windows, after building CodeSec.App)
    node csharp/share-test.js            sharing, guests, joining
    node csharp/rest-test.js             fuzzing, language servers, terminal suggestions, tasks, VixCode, the file menu
    node csharp/ssh-test.js              projects on a server, with a real one in Docker (after `publish.js kit`)
    node csharp/setup-test.js            the installer, in folders of its own (after `publish.js setup`)

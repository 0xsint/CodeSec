# The editor: VS Code's workbench in CodeSec

Run it with `npm start` and open a folder. The window is VS Code's workbench; CodeSec's own screens (security, map, dependencies, git, cloud, chat, Claude, generate, settings) are icons in its left bar.

- `vscode-host.js` starts the extension server and serves the page.
- `vscode-ui/` is the page (monaco-vscode-api 33.0.9, VS Code 1.121). `npm run vscode -- --build` builds it into `vscode-ui-dist/`; `npm run dist` does that too.
- `vscode-server/` is VSCodium's server 1.121.03429. `npm run vscode` downloads the one for this system, checks its SHA-256 and unpacks it. The page and the server have to be from the same VS Code version, so update them together. In the installed app it is in `resources/`, beside the archive.
- `ui/workbench.js` puts the page in the window. CodeSec's screens are drawn over their views from outside it, because extensions run in that page and must not reach what CodeSec can do.
- `ui/guest.html` is the web page guests get when a project is shared. It has the same look, but is a separate page: the workbench would give guests this whole computer.

Added by CodeSec to the workbench:

- `vscode-ui/src/help.js`: its fixes in the light bulb menu, and the on-device model's grey suggestions while typing (Tab accepts; off when AI is off). `ghost.js` asks the model, `ghost-context.js` finds what it should know of the rest of the project. It uses Vix or another installed model made to fill in code, unless one is set in the settings; around a chat it stays with chat's model, as most graphics cards cannot hold both.
- `vscode-ui/src/live.js`: typing together with guests, in files that are open.
- `vscode-ui/src/shared.js` and `editor-settings.js`: settings and keyboard shortcuts are the same in every CodeSec window. They are in the `editor` folder of CodeSec's data.
- `vscode-remote.js`: folders on a server or in a container. After asking, it copies the matching VSCodium server (checked against its published SHA-256) to `~/.codesec/vscode-<version>` over there, once. Extensions, terminal and Git then run there. It is reached only through the SSH connection and stops with it.

Changed by CodeSec in the workbench, in `vscode-ui/src/main.js` (check these after an update):

- `workbench.editor.useModal` is off. These packages cannot show editors in a window on top (`createModalEditorPart` is unsupported), and with it on, no settings page opens at all.
- For folders on this computer, settings that VS Code would put under "Remote" are the user's own: `LOCAL_MACHINE_SCOPES` gets the machine scopes, `toEditableConfigurationTarget` saves them there, and the "Remote" tab is hidden. For folders on a server it is as in VS Code.

The page may only ask CodeSec for what `vsAsks` in `ui/workbench.js` lists.

The new editor saves about a second after typing, so what a guest types in a file that is open here is saved too.

The earlier editor is still there ("View: Classic Editor"). It opens by itself for a single file on a server, when the user does not want the editor set up on a server, and when the extension server cannot run.

`scripts/vscode.js` makes one change to the server: in `node_modules/@parcel/watcher/wrapper.js`, `picomatch.makeRe(value, …)` gets `value.replace(/\\/g, '/')` on Windows. Without it, file watching fails in any project with a folder name that starts with a digit in its path, and ESLint reports nothing there.

Microsoft's own server is not used: its licence only allows Microsoft's products. Extensions come from Open VSX for the same reason.

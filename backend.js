'use strict';
// Everything CodeSec does with an open project: files, scans, run, debug, build, terminal,
// git and sharing. The app runs one of these itself for folders on this computer. For a
// folder on an SSH server, server/agent.js runs the same code there and remote.js passes
// the calls on, so every feature works the same in both places. Kept free of Electron.
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const { Worker } = require('worker_threads');
const {
  resolveInside, resolveNewInside, applyFix, suppressFinding, excluder, buildTree, writeFile, createFile, createFolder,
  movePath, copyPath, deletePath, uniqueDestination, MAX_BYTES,
} = require('./files');
const runtime = require('./runtime');
const git = require('./git'); // WHEN THE FUCK WILL IT IMPORT?
const collab = require('./collab');
const shellrun = require('./shellrun');
const mcpModule = require('./mcp');
const lintTools = require('./lint-tools');
const { createTerminals } = require('./terminals');
const { readText } = require('./outside');
const { languageFor } = require('./engine/scanner');
const ai = require('./engine/ai');
const fuzz = require('./engine/fuzz');
const agentModule = require('./engine/agent');

const plainName = /^(?!\.{1,2}$)[\w.-]+$/;

function isPortOpen(port, host = '127.0.0.1', timeout = 600) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    let done = false;
    const finish = (v) => { if (done) return; done = true; try { socket.destroy(); } catch { /* ignore */ } resolve(v); };
    socket.setTimeout(timeout);
    socket.on('connect', () => finish(true));
    socket.on('timeout', () => finish(false));
    socket.on('error', () => finish(false));
  });
}

/** Runs one subprocess fuzz case, capturing output and enforcing a timeout. */
function runProc(argv, stdinData, timeoutMs) {
  return new Promise((resolve) => {
    let child;
    try { child = cp.spawn(argv[0], argv.slice(1), { windowsHide: true }); } catch (e) {
      resolve({ code: null, stderr: String((e && e.message) || e), stdout: '', timedOut: false });
      return;
    }
    let out = ''; let err = ''; let done = false;
    const finish = (extra) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { child.kill(); } catch { /* already gone */ }
      resolve({ code: extra.code, signal: extra.signal, stdout: out, stderr: err, timedOut: !!extra.timedOut });
    };
    const timer = setTimeout(() => finish({ timedOut: true, code: null }), timeoutMs);
    child.stdout.on('data', (d) => { if (out.length < 65536) out += d.toString('latin1'); });
    child.stderr.on('data', (d) => { if (err.length < 65536) err += d.toString('latin1'); });
    child.on('error', (e) => { err += String(e.message); finish({ code: null }); });
    child.on('close', (code, signal) => finish({ code, signal }));
    if (stdinData != null) { try { child.stdin.write(Buffer.from(stdinData, 'latin1')); } catch { /* ignore */ } }
    try { child.stdin.end(); } catch { /* ignore */ }
  });
}

async function runHttp(template, data, timeoutMs, signal) {
  const url = template.includes('{}') ? template.split('{}').join(encodeURIComponent(data)) : template;
  const controller = new AbortController();
  const relay = () => controller.abort();
  signal.addEventListener('abort', relay);
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const r = await fetch(url, { signal: controller.signal, redirect: 'manual' });
    return { code: r.status < 500 ? 0 : r.status, stdout: (await r.text()).slice(0, 65536), stderr: '', timedOut: false };
  } catch (e) {
    return { code: null, stdout: '', stderr: String((e && e.message) || e), timedOut: controller.signal.aborted };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', relay);
  }
}
function argvFor(cmdList, data, delivery) {
  if (delivery !== 'arg') return cmdList;
  const used = cmdList.some((t) => t.includes('{}'));
  const argv = cmdList.map((t) => t.split('{}').join(data));
  if (!used) argv.push(data);
  return argv;
}

/**
 * send(channel, data): an event for the window.
 * ui: what only the app can do. ask({ type, message, detail, buttons }) resolves whether the
 *   first button was chosen; saveShared(files) whether to save them (it may answer at once,
 *   without a promise); pickFolder(title); githubCode(code).
 * server: whether this runs on an SSH server rather than in the app.
 * vix: lets guests of a share talk to Vix, see collab.js; only the app has her.
 * onOpen(root, changed) runs when a project is opened or scanned again.
 */
function createBackend({ send, ui, getSettings, features, outside, vix = null, server = false, onOpen = () => {} }) {
  let open = null; // { root, only, results, info, godot, summary, portLive }
  let worker = null;
  let fuzzRunAbort = null;
  let compileProc = null; // the build started by "compile", if any
  let checkAbort = null; // the syntax checks of the last scan
  let runningProc = null; // the process started by "Run"
  let gitProc = null; // the currently running git subprocess (pull/push/fetch/clone), if any
  let loginProc = null; // gh's sign-in on a server
  let debugSession = null; // the active debug() session, if any
  let collabSession = null; // { handle, hostPeer, root, port } while "Cloud" sharing is on
  const checkSyntax = lintTools.createChecker();
  const terminals = createTerminals({ send, getRoot: () => (open ? open.root : null), shells: shellrun });
  const allowedBuilds = new Set(); // detected build commands the user agreed to run, per project
  const place = server ? 'the server' : 'your machine';
  const handlers = new Map();
  const on = (name, fn) => handlers.set(name, fn);
  const tools = mcpModule.makeTools({
    getRoot: () => open && open.root, getExcluded: () => excluder(getSettings().exclude), getDefaultShell: () => getSettings().agent.shell,
    getBuildCommand: () => getSettings().build.command, getTestCommand: () => getSettings().test.command,
  });

  const confirmTool = (message, detail, label = 'Start') => ui.ask({ type: 'warning', message, detail, buttons: [label, 'Cancel'] });

  /** The file a tab stands for: one of the project, or one opened from elsewhere. */
  function fileOf(rel) {
    if (outside && outside.has(rel)) return outside.file(rel);
    if (!open) throw new Error('Open a project first.');
    return resolveInside(open.root, rel);
  }

  /**
   * Ends sharing. Unsaved shared edits live only in memory, so offer to save them
   * first; when the host's own tabs stay open they already hold their files' text.
   */
  function stopCollab({ tabsStay = false } = {}) {
    const session = collabSession;
    if (!session) return undefined;
    const { live } = session.handle;
    const unsaved = live.unsaved({ notOpenOnHost: tabsStay });
    const end = (save) => {
      if (save) for (const rel of unsaved) { try { live.save(rel); } catch (err) { send('problem', `Could not save ${rel}: ${err.message}`); } }
      try { session.handle.close(); } catch { /* ignore */ }
      if (collabSession === session) collabSession = null;
      send('collab-live', { type: 'stopped' });
      send('collab-guests', { readOnly: true, list: [] });
    };
    const answer = unsaved.length ? ui.saveShared(unsaved) : false;
    return answer && answer.then ? answer.then(end) : end(answer);
  }

  /** Ends the running build with everything it started. */
  function stopCompile() {
    if (!compileProc) return;
    if (process.platform === 'win32') cp.spawn('taskkill', ['/pid', String(compileProc.pid), '/T', '/F'], { windowsHide: true }).on('error', () => { /* it had ended */ });
    else compileProc.kill();
    compileProc = null;
  }

  function stopPrograms() {
    if (debugSession) { try { debugSession.stop(); } catch { /* ignore */ } debugSession = null; }
    if (runningProc) { try { runningProc.kill(); } catch { /* ignore */ } runningProc = null; }
  }

  function openTarget(target, opts = {}) {
    let stat;
    try { stat = fs.statSync(target); } catch { return send('problem', `Cannot open ${target}`); }
    // A single file is scanned alone, not along with everything beside it.
    const root = stat.isDirectory() ? target : path.dirname(target);
    const only = stat.isDirectory() ? null : target;
    const changed = !open || open.root !== root;
    if (collabSession && collabSession.root !== root) stopCollab();
    // Skip when this rescan was itself triggered by a guest's own change (see
    // collab-start's onChange below) — that guest already recorded its own
    // precise bump(), and bumping '*' again here would call onChange() again,
    // which calls openTarget() again, forever.
    else if (collabSession && !opts.fromCollab) collabSession.handle.bump('*'); // let connected guests know the files on disk moved
    if (worker) worker.terminate();
    if (checkAbort) checkAbort.abort();
    if (changed) stopCompile();
    stopPrograms();
    open = { root, only, results: [], summary: '', info: null, godot: null, portLive: null };
    onOpen(root, changed);
    send('scanning', { root, only, count: 0 });
    const current = new Worker(path.join(__dirname, 'scan-worker.js'), { workerData: { root, only, settings: getSettings() } });
    worker = current;
    current.on('message', async (m) => {
      if (current !== worker) return;
      if (m.progress) return send('scanning', { root, only, count: m.progress });
      const mine = open;
      Object.assign(mine, { results: m.done.results, summary: m.done.summary, info: m.done.info, godot: m.done.godot });
      if (mine.info && mine.info.server.isServer && mine.info.server.port) {
        mine.portLive = await isPortOpen(mine.info.server.port);
        if (current !== worker) return; // scanned again, or closed, meanwhile
      }
      const { summary, info, godot, portLive } = mine;
      if (server) send('project-state', { summary, info, godot, portLive }); // the app has its own copy to work with
      send('scanned', {
        root, only: only && path.basename(only), count: m.done.count, results: m.done.results,
        hasInfo: !!info, portLive, fromCollab: !!opts.fromCollab, problems: m.done.problems,
      });
      const { lint } = getSettings();
      if (!lint.enable || !lint.compilers) return send('checked', { root, results: [] });
      checkAbort = new AbortController();
      const { signal } = checkAbort;
      const checked = await checkSyntax(root, m.done.toCheck, { signal });
      if (!signal.aborted) send('checked', { root, results: checked });
    });
    current.on('error', (err) => { if (current === worker) send('problem', `Scan failed: ${err.message}`); });
  }
  const rescan = () => openTarget(open.only || open.root);

  /** Ends everything that belongs to the open project. Returns a promise only if the user has to be asked. */
  function close() {
    if (worker) { worker.terminate(); worker = null; }
    if (checkAbort) checkAbort.abort();
    if (fuzzRunAbort) fuzzRunAbort.abort();
    stopCompile();
    stopPrograms();
    terminals.closeAll();
    for (const p of [gitProc, loginProc]) if (p && p.kill) { try { p.kill(); } catch { /* ignore */ } }
    gitProc = loginProc = null;
    shellrun.stopAll();
    const asked = stopCollab();
    if (asked) return asked.then(() => { open = null; });
    open = null;
    return undefined;
  }

  /** Keeps a file out of commits, or lets it back in, and says what that did. */
  async function gitIgnore(what, root, rel) {
    try {
      const r = await git[what](root, rel);
      if (what === 'exclude' && r.wasTracked) {
        ui.ask({ type: 'info', buttons: ['OK'], message: `${rel} is left out of commits from now on`, detail: 'It was in the repository before. Your next commit and push removes it from the current files on GitHub, but it stays in the history. If it held a password or key, change that password or key.' });
      }
      send('problem', what === 'exclude' ? `${rel} is excluded from GitHub` : `${rel} is included in GitHub`);
    } catch (err) { send('problem', err.message); }
    send('git-ignore-changed', {});
  }

  on('rescan', () => { if (open) rescan(); });
  on('close', () => close());
  on('read', (rel) => {
    return readText(fileOf(rel), MAX_BYTES);
  });
  on('fix', async (rel, finding, title) => {
    if (!await ui.ask({ type: 'question', buttons: ['Apply fix', 'Cancel'], message: `${title}?`, detail: `This changes ${rel} (line ${finding.line + 1}) on disk.` })) return false;
    applyFix(open.root, rel, finding, { disabledRules: getSettings().disabledRules, minSeverity: getSettings().minimumSeverity });
    rescan();
    return true;
  });
  on('suppress', async (rel, finding) => {
    const lang = languageFor(path.join(open.root, rel));
    suppressFinding(open.root, rel, finding, lang);
    rescan();
  });
  on('fuzz-run', async ({ cases }) => {
    const { delivery, command, url, timeoutMs, okExitCodes } = getSettings().fuzz;
    if (delivery === 'http') {
      if (!ai.isLoopback(url.replace('{}', ''))) throw new Error('On-device fuzzing only targets a loopback URL. Set Fuzzing → URL to a localhost address.');
    } else if (!command.trim()) throw new Error('Set Fuzzing → command to the program to fuzz.');
    const target = delivery === 'http' ? url : command;
    const ok = await confirmTool(`Run ${cases.length} fuzz case(s) on ${place} against this target?`,
      `${target}\n\nDelivery: ${delivery}. This executes commands or requests on ${place}, using your configured target.${server ? '' : ' Nothing is sent off-device.'}`);
    if (!ok) return { cancelled: true };
    fuzzRunAbort = new AbortController();
    const cmdList = command.trim().split(/\s+/);
    let interesting = 0;
    for (let i = 0; i < cases.length; i++) {
      if (fuzzRunAbort.signal.aborted) { send('fuzz-line', '(stopped)'); break; }
      const cs = cases[i];
      const result = delivery === 'http'
        ? await runHttp(url, cs.data, timeoutMs, fuzzRunAbort.signal)
        : await runProc(argvFor(cmdList, cs.data, delivery), delivery === 'stdin' ? cs.data : null, timeoutMs);
      const v = fuzz.classify(result, okExitCodes);
      if (v.verdict === 'ok') send('fuzz-line', `[ ok ] ${cs.name}`);
      else { interesting++; send('fuzz-line', `[ !! ] ${cs.name}: ${v.verdict} — ${v.reason}  input=${JSON.stringify(cs.data.slice(0, 80))}`); }
    }
    return { interesting, total: cases.length };
  });
  on('fuzz-stop', () => { if (fuzzRunAbort) fuzzRunAbort.abort(); });
  // Chat's agentic actions: executes ONE model-proposed action (run a command,
  // move/copy/delete a path, create/write a file), only after this confirm
  // dialog - the real gate, same bar as Fuzzing/Discard/Publish elsewhere here.
  // Delegates to mcp.js's tool functions so this and the MCP server can never
  // drift apart on what "move_path" etc. actually do.
  on('agent-run-action', async (action) => {
    if (getSettings().noAi) throw new Error('AI is turned off in Settings.');
    if (!getSettings().agent.enableActions) throw new Error('Allow AI actions in Settings first.');
    if (!open) throw new Error('Open a project first.');
    if (!action || !agentModule.ACTION_TYPES.includes(action.type)) throw new Error(`Unknown action type: ${action && action.type}`);
    const ok = await confirmTool('Let the AI do this?', agentModule.describeAction(action, open.root), action.type === 'delete_path' ? 'Delete' : 'Approve');
    if (!ok) return { cancelled: true };
    try {
      const result = await tools[action.type](action);
      if (action.type === 'move_path') send('path-renamed', { from: action.from, to: action.to });
      if (action.type === 'delete_path') send('path-deleted', { rel: action.path });
      rescan(); // keep findings/tree in step with whatever just changed
      return { ok: true, result: typeof result === 'string' ? result : JSON.stringify(result) };
    } catch (err) {
      return { ok: false, result: err.message };
    }
  });
  // One of mcp.js's tools, for the MCP server and Claude, which run in the app.
  on('tool', (name, args) => {
    if (!Object.prototype.hasOwnProperty.call(tools, name)) throw new Error(`Unknown tool: ${name}`);
    return tools[name](args || {});
  });
  on('generate-insert', ({ rel, code, create }) => {
    if (create) createFile(open.root, rel);
    writeFile(open.root, rel, code);
    rescan();
  });
  // Explorer / editor
  on('file-tree', () => {
    if (!open) return null;
    const excluded = excluder(getSettings().exclude);
    return buildTree(open.root, excluded);
  });
  on('write-file', (rel, content) => {
    if (outside && outside.has(rel)) return outside.write(rel, content);
    writeFile(open.root, rel, content);
    rescan(); // keep findings/diagnostics in step with what's on disk
  });
  on('create-file', (rel) => {
    createFile(open.root, rel);
    rescan();
  });
  on('create-folder', (rel) => {
    createFolder(open.root, rel);
    rescan();
  });
  on('fs-rename', ({ from, to }) => {
    movePath(open.root, from, to);
    send('path-renamed', { from, to });
    rescan();
  });
  on('paste', ({ rel, mode }, dir) => {
    const name = path.basename(rel);
    const dest = uniqueDestination(open.root, dir ? `${dir}/${name}` : name);
    if (mode === 'move') {
      movePath(open.root, rel, dest);
      send('path-renamed', { from: rel, to: dest });
    } else copyPath(open.root, rel, dest);
    rescan();
  });
  on('delete', (rel) => {
    deletePath(open.root, rel);
    send('path-deleted', { rel });
    rescan();
  });
  /** Writes files CodeSec made itself (exports) into the project's folder. `fresh` picks a free name instead of replacing. Returns their full paths. */
  on('write-files', (contents, fresh = false) => Object.entries(contents).map(([name, text]) => {
    const full = resolveNewInside(open.root, fresh ? uniqueDestination(open.root, name) : name);
    fs.writeFileSync(full, text);
    return full;
  }));

  // Run (any detected language) / Debug (Node/JavaScript only, via the real Inspector protocol)
  on('run-start', (rel) => {
    if (runningProc) { try { runningProc.kill(); } catch { /* ignore */ } }
    const full = fileOf(rel);
    const root = open ? open.root : path.dirname(full); // a file from elsewhere needs no project
    const lines = [];
    runningProc = runtime.run(full, {
      onLine: (line, stream) => { send('run-line', { line, stream }); lines.push(line); if (lines.length > 4000) lines.shift(); },
      // A clean exit means that whatever looks like an error was just output.
      onExit: (code, error) => {
        const problems = code ? lintTools.parseOutput(lines.join('\n'), { root: fs.realpathSync(root), cwd: path.dirname(full), source: 'run' }) : [];
        send('run-exit', { code, error, problems: lintTools.groupByFile(problems) });
        runningProc = null;
      },
    });
  });
  // Compiles the project with its own build command, for the Problems tab.
  on('compile-start', async () => {
    if (!open) throw new Error('Open a project first.');
    if (compileProc) throw new Error('A build is already running.');
    const { root } = open;
    const command = getSettings().build.command.trim() || mcpModule.detectCommand(root, 'build');
    if (!command) throw new Error('No way to build this project was found. Set Settings > Build & test > build command.');
    const key = `${root}\0${command}`;
    if (!getSettings().build.command.trim() && !allowedBuilds.has(key)) {
      const ok = await confirmTool('Compile this project?', `Runs: ${command}\nIn: ${root}\n\nA build can run any code the project contains, so only do this for projects you trust.`, 'Compile');
      if (!ok) return { cancelled: true };
      allowedBuilds.add(key);
    }
    if (compileProc || !open || open.root !== root) return { cancelled: true };
    const child = shellrun.run(getSettings().agent.shell, command, root, (line, stream) => send('run-line', { line, stream }));
    compileProc = child;
    send('run-line', { line: `$ ${command}`, stream: 'stdout' });
    const { code, stdout, stderr } = await child.done;
    if (compileProc !== child) return { cancelled: true }; // stopped
    compileProc = null;
    const problems = lintTools.parseOutput(`${stdout}\n${stderr}`, { root });
    return { command, code, error: code === null ? stderr.trim() : '', results: lintTools.groupByFile(problems) };
  });
  on('compile-stop', () => stopCompile());
  on('run-stop', () => { if (runningProc) { try { runningProc.kill(); } catch { /* ignore */ } } runningProc = null; });
  on('debuggable', (rel) => runtime.debuggable(fileOf(rel)));
  on('debug-start', async (rel, breakpoints) => {
    if (debugSession) { try { debugSession.stop(); } catch { /* ignore */ } debugSession = null; }
    const full = fileOf(rel);
    try {
      debugSession = await runtime.debug(full, breakpoints, {
        onPaused: (p) => send('debug-paused', p),
        onConsole: (line) => send('debug-console', line),
        onExited: (code) => { send('debug-exited', code); debugSession = null; },
      });
    } catch (e) { send('debug-console', `Could not start the debugger: ${e.message}`); debugSession = null; }
  });
  on('debug-set-breakpoints', (lines) => debugSession && debugSession.setBreakpoints(lines));
  on('debug-resume', () => debugSession && debugSession.resume());
  on('debug-step-over', () => debugSession && debugSession.stepOver());
  on('debug-step-into', () => debugSession && debugSession.stepInto());
  on('debug-step-out', () => debugSession && debugSession.stepOut());
  on('debug-evaluate', (expr, callFrameId) => debugSession ? debugSession.evaluate(expr, callFrameId) : 'Not debugging.');
  on('debug-stop', () => { if (debugSession) { debugSession.stop(); debugSession = null; } });
  // Terminals: several shells for the open project (terminals.js).
  on('terminal-start', () => terminals.start());
  on('terminal-open', (options) => { terminals.start(false); return terminals.open(options); });
  on('terminal-input', (what) => terminals.input(what));
  on('terminal-interrupt', (id) => terminals.interrupt(id));
  on('terminal-complete', (what) => terminals.complete(what));
  on('terminal-close', (id) => terminals.close(id));
  on('terminal-tasks', () => terminals.tasks());
  // Git / GitHub. Everything shells out to the user's own `git`, the same way a
  // terminal would, so HTTPS auth goes through whatever credential helper (e.g.
  // Git Credential Manager's browser prompt on Windows) is already configured.
  const gitLine = (line, stream) => send('git-line', { line, stream });
  on('git-available', () => git.isGitAvailable());
  on('git-init', async () => { const r = await git.init(open.root, gitLine); rescan(); return r; });
  on('git-status', async () => {
    if (!open) return { noProject: true };
    if (!git.isRepo(open.root)) return { noRepo: true };
    const [status, branches] = await Promise.all([git.status(open.root), git.branches(open.root)]);
    return { ...status, branches, mergeInProgress: git.mergeInProgress(open.root) };
  });
  on('git-excluded', () => (features.gitExclude ? git.excluded(open.root) : []));
  on('git-exclude', (rel) => gitIgnore('exclude', open.root, rel));
  on('git-include', (rel) => gitIgnore('include', open.root, rel));
  on('git-stage', (paths) => git.stage(open.root, paths, gitLine));
  on('git-unstage', (paths) => git.unstage(open.root, paths, gitLine));
  on('git-discard', async (paths) => {
    const ok = await confirmTool('Discard changes?', `This permanently reverts ${paths.length === 1 ? paths[0] : `${paths.length} files`} to the last commit. This cannot be undone.`);
    if (!ok) return;
    await git.discard(open.root, paths, gitLine);
    rescan();
  });
  // git.js's run() always resolves {code, stdout, stderr} - it never rejects
  // on a non-zero exit, so a failed commit/push/pull/fetch had nothing to
  // show the user beyond a silent no-op. Merge is the one exception: a real
  // conflict is an expected, already-handled outcome (git-status reports it
  // as `conflicted`), not a failure to surface here.
  function requireOk(r, label) {
    if (r.code !== 0) throw new Error((r.stderr || r.stdout || '').trim() || `${label} failed.`);
    return r;
  }
  on('git-commit', async (message) => { const r = requireOk(await git.commit(open.root, message, gitLine), 'Commit'); rescan(); return r; });
  on('git-conclude-merge', async () => { const r = await git.concludeMerge(open.root, gitLine); rescan(); return r; });
  on('git-checkout', async (branch) => { const r = await git.checkout(open.root, branch, gitLine); rescan(); return r; });
  on('git-new-branch', async (name) => { const r = await git.newBranch(open.root, name, gitLine); rescan(); return r; });
  on('git-merge', async (branch) => { const r = await git.merge(open.root, branch, gitLine); rescan(); return r; });
  function trackGit(child) {
    gitProc = child;
    child.done.finally(() => { if (gitProc === child) gitProc = null; });
    return child.done;
  }
  on('git-pull', async () => { const r = requireOk(await trackGit(git.pull(open.root, gitLine)), 'Pull'); rescan(); return r; });
  on('git-push', async () => requireOk(await trackGit(git.push(open.root, gitLine, (child) => { gitProc = child; })), 'Push'));
  on('git-fetch', async () => requireOk(await trackGit(git.fetch(open.root, gitLine)), 'Fetch'));
  on('git-sync', async () => {
    const r = requireOk(await git.sync(open.root, gitLine, (child) => { gitProc = child; }), 'Sync');
    rescan();
    return r;
  });
  on('git-cancel', () => { if (gitProc && gitProc.kill) { try { gitProc.kill(); } catch { /* ignore */ } } });
  on('git-clone', async (input) => {
    const { url, branch } = git.normalizeGithubUrl(input);
    const name = (url.split('/').pop() || 'repo').replace(/\.git$/, '');
    if (!plainName.test(name)) throw new Error('That URL does not name a repository.');
    // On a server there is no folder dialog; it goes next to the open project.
    const parent = server ? path.dirname(open.root) : await ui.pickFolder('Choose where to clone it (a new folder is created inside)');
    if (!parent) return { cancelled: true };
    const dest = path.join(parent, name);
    if (server && !await confirmTool('Clone this repository on the server?', `${url}\ninto ${dest}`, 'Clone')) return { cancelled: true };
    if (fs.existsSync(dest)) throw new Error(`${dest} already exists.`);
    const child = git.clone(url, dest, gitLine);
    const r = await trackGit(child);
    if (r.code === 0) {
      if (branch) await git.checkout(dest, branch, gitLine).catch(() => {});
      openTarget(dest);
    }
    return r;
  });
  // GitHub account linking + publish. "Linking" is just `gh auth login`, the
  // GitHub CLI's own browser sign-in — same reasoning as git itself: no
  // separate OAuth flow of our own, just drive the tool the user already
  // trusts with their GitHub credentials.
  on('gh-status', async () => {
    const cmd = getSettings().collab && getSettings().collab.ghCommand;
    const available = await git.ghAvailable(cmd);
    if (!available) return { available: false };
    const status = await git.ghAuthStatus(cmd);
    return { available: true, ...status };
  });
  on('ghost-context', (rel, place) => (open ? require('./ghost-context').related(open.root, String(rel), place, excluder(getSettings().exclude)) : []));
  on('is-repo', () => !!open && git.isRepo(open.root));
  on('gh-login', () => {
    const cmd = getSettings().collab && getSettings().collab.ghCommand;
    if (!server) { git.ghLoginLaunch(cmd); return { terminal: true }; }
    // A server has no window to sign in with, so gh prints a code to enter in the browser here.
    if (loginProc) loginProc.kill();
    const child = git.run(['auth', 'login', '--web', '-h', 'github.com', '-p', 'https'], os.homedir(), (line, stream) => {
      gitLine(line, stream);
      const m = /\b[0-9A-Z]{4}-[0-9A-Z]{4}\b/.exec(line);
      if (m) ui.githubCode(m[0]);
    }, cmd || 'gh');
    loginProc = child;
    child.stdin.end();
    child.done.then((r) => {
      if (loginProc === child) loginProc = null;
      if (r.code === 0) return git.run(['auth', 'setup-git'], os.homedir(), gitLine, cmd || 'gh').done; // so that git push can sign in too
      return null;
    });
    return { terminal: false };
  });
  on('gh-publish', async ({ name, visibility, description }) => {
    if (!open) throw new Error('Open a project first.');
    if (!git.isRepo(open.root)) throw new Error('This folder is not a Git repository yet. Initialize it first (Git tab).');
    const ok = await confirmTool(`Publish to a new ${visibility} GitHub repository?`,
      `Creates "${name}" under your signed-in GitHub account and adds it as this project's "origin" remote.\n\n` +
      `${visibility === 'public' ? 'Public means anyone can see this code.' : 'Private means only you (and anyone you invite) can see it.'}`);
    if (!ok) return null;
    const r = await git.ghPublish(open.root, { name, visibility, description }, gitLine, getSettings().collab && getSettings().collab.ghCommand);
    if (r.code === 0) {
      const pushed = await git.push(open.root, gitLine).done;
      return { ...r, pushed };
    }
    return r;
  });
  // Cloud / collaborate: a local HTTP share of the open project, optionally
  // tunneled to a public URL with ngrok or cloudflared. Off by default; starting it always
  // goes through confirmTool() since, unlike everything else here, it lets
  // someone else reach into this machine over the network.
  on('collab-status', () => collabSession ? {
    guests: collabSession.handle.socketCount, guestList: collabSession.handle.guests,
    port: collabSession.port, token: collabSession.handle.token, askToken: collabSession.handle.askToken, readOnly: collabSession.handle.readOnly, secrets: collabSession.handle.secrets,
  } : null);
  on('collab-start', async ({ readOnly, approve = true, port: wanted = 0 }) => {
    if (!open) throw new Error('Open a project first.');
    if (collabSession) return { port: collabSession.port, token: collabSession.handle.token, askToken: collabSession.handle.askToken, readOnly: collabSession.handle.readOnly };
    const ok = await confirmTool('Start sharing this project?',
      `${approve ? 'Whoever you let in' : 'Anyone with the link and the access code'} will be able to ${readOnly ? 'view' : 'view and edit'} files under:\n${open.root}\n\nWhat is in secret files such as .env and private keys is not shared.\n\n` +
      `${server ? 'The files are shared from the server, through this computer.' : 'This starts a small web server on your machine for them to connect to.'} It is reachable from this network immediately, and from the internet too if you add a public link (ngrok, or your own domain) next.`);
    if (!ok) return null;
    const handle = collab.createServer(open.root, {
      readOnly, vix, approve, secrets: () => getSettings().collab.secrets,
      onGuests: (guests) => send('collab-guests', guests),
      // A guest's save/create reaches disk directly; refresh this app's own
      // explorer/findings live, the same way any other on-disk change would.
      onChange: () => { if (collabSession) openTarget(open.only || open.root, { fromCollab: true }); },
    });
    await new Promise((resolve, reject) => {
      handle.server.once('error', (err) => reject(collab.portError(err, wanted)));
      handle.server.listen(server ? 0 : wanted, server ? '127.0.0.1' : undefined, () => resolve()); // a server may face the internet; the app tunnels to it
    });
    const port = handle.server.address().port;
    // The host's own editor joins the live session like any guest, over IPC.
    const hostPeer = handle.live.connect((msg) => send('collab-live', msg), { host: true });
    collabSession = { handle, hostPeer, root: open.root, port };
    send('collab-live', { type: 'started' });
    return { port, token: handle.token, askToken: handle.askToken, readOnly: handle.readOnly, secrets: handle.secrets };
  });
  on('collab-set-readonly', (readOnly) => { if (collabSession) collabSession.handle.setReadOnly(readOnly); });
  on('collab-guest', (id, allow) => { if (collabSession) collabSession.handle.decide(String(id), allow === true); });
  on('collab-guest-readonly', (id, only) => { if (collabSession) collabSession.handle.setGuestReadOnly(String(id), only !== false); });
  on('collab-set-approve', (approve) => { if (collabSession) collabSession.handle.setApprove(approve); });
  on('collab-secrets-changed', () => { if (collabSession) collabSession.handle.secretsChanged(); });
  on('collab-vix', () => { if (collabSession) collabSession.handle.vixChanged(); });
  on('collab-stop', () => stopCollab({ tabsStay: true }));
  on('collab-live-send', (msg) => { if (collabSession) collabSession.hostPeer.receive(msg); });
  on('collab-live-sync', () => { if (collabSession) collabSession.handle.live.syncDisk(); });

  return {
    openTarget, close,
    get open() { return open; },
    async invoke(name, ...args) {
      const fn = handlers.get(name);
      if (!fn) throw new Error(`Unknown request: ${name}`);
      return fn(...args);
    },
    channels: () => [...handlers.keys()],
  };
}

module.exports = { createBackend };

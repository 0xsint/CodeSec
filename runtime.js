'use strict';
// Running and debugging a project file. Kept free of Electron (just child_process,
// fs, path and the global fetch/WebSocket Node provides) so it is plain and testable.
// Debugging is real: it drives Node's own Inspector protocol (the same one Chrome
// DevTools and VS Code use), so breakpoints are genuine, not a simulation. It only
// works for JavaScript run under Node, since that is the one debugger built into the
// runtime already on this machine - PHP/Python/C need Xdebug/debugpy/gdb installed
// separately, which this does not assume. Those languages still get "Run" (output,
// no breakpoints).

const path = require('path');
const cp = require('child_process');
const WebSocketClient = globalThis.WebSocket || require('./ws-client'); // Node.js has its own since version 22

const RUNNERS = {
  javascript: (file) => ['node', [file]],
  python: (file) => [process.platform === 'win32' ? 'python' : 'python3', [file]],
  php: (file) => ['php', [file]],
  c: null, // compiled specially, see runnerFor()
};

/** The language this file would run as, from its extension (not the full scanner lexer - just enough to pick a runner). */
function languageOf(file) {
  const ext = path.extname(file).toLowerCase();
  if (['.js', '.mjs', '.cjs'].includes(ext)) return 'javascript';
  if (ext === '.py') return 'python';
  if (ext === '.php' || ext === '.phtml' || ext === '.inc') return 'php';
  if (['.c', '.h'].includes(ext)) return 'c';
  return null;
}

/** True only for the one language with a real, built-in step debugger here: Node/JavaScript. */
function debuggable(file) {
  return languageOf(file) === 'javascript';
}

/** Spawns `file`, streaming stdout/stderr lines to `onLine` and resolving with the exit code. No debugging. */
function run(file, { onLine, onExit } = {}) {
  const lang = languageOf(file);
  const dir = path.dirname(file);
  const base = path.basename(file);
  let child;
  if (lang === 'c') {
    child = process.platform === 'win32'
      ? cp.spawn('cmd.exe', ['/c', `gcc "${base}" -o a.exe && a.exe`], { cwd: dir, windowsHide: true })
      : cp.spawn('/bin/sh', ['-c', 'gcc "./$1" -o ./a.out && exec ./a.out', 'sh', base], { cwd: dir });
  } else if (lang && RUNNERS[lang]) {
    const [cmd, args] = RUNNERS[lang](base);
    child = cp.spawn(cmd, args, { cwd: dir, windowsHide: true });
  } else {
    onExit && onExit(null, `No runner for ${path.extname(file) || 'this file'}.`);
    return { kill() {} };
  }
  const pipe = (stream) => (d) => String(d).split(/\r?\n/).forEach((l, i, arr) => { if (l || i < arr.length - 1) onLine && onLine(l, stream); });
  child.stdout.on('data', pipe('stdout'));
  child.stderr.on('data', pipe('stderr'));
  child.on('error', (e) => onExit && onExit(null, String(e.message || e)));
  child.on('close', (code) => onExit && onExit(code, null));
  return child;
}

/**
 * Runs `file` under `node --inspect-brk`, connects to its Inspector WebSocket,
 * sets the given breakpoints before the first resume, then lets the caller step
 * it. `breakpoints` is a Set/array of 0-based line numbers in `file`.
 * Returns a session: { setBreakpoints, resume, stepOver, stepInto, stepOut, evaluate, stop }
 * `events`: { onPaused({line}), onConsole(text), onExited(code), onError(message) }
 */
async function debug(file, breakpoints, events = {}) {
  const child = cp.spawn('node', ['--inspect-brk=0', file], { cwd: path.dirname(file), windowsHide: true });
  let ws = null;
  let nextId = 1;
  const pending = new Map();
  let bpIds = [];
  let stopped = false;
  let passedEntry = false;
  let idleTimer = null;

  /**
   * Node keeps a debuggee alive for as long as an Inspector client stays
   * connected - even after the script's own work is done - so there is no
   * "the program finished" event to wait for while debugging. Instead, once
   * nothing happens for a bit after a resume/step (no new pause, no output),
   * the session detaches (closing the WebSocket, which Node treats the same
   * as a debugger disconnecting) so the process is free to exit normally and
   * its real exit code is reported. Any new activity cancels this.
   */
  function resetIdleTimer() {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
  }
  function armIdleTimer() {
    resetIdleTimer();
    idleTimer = setTimeout(() => { try { ws.close(); } catch { /* ignore */ } }, 2500);
  }

  const send = (method, params = {}) => new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== 1) return reject(new Error('debugger is not connected'));
    const id = nextId++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });

  /** file:// URL Node's inspector reports for a local path, e.g. file:///C:/a/b.js. */
  function fileUrl() {
    const p = file.replace(/\\/g, '/');
    return `file://${p.startsWith('/') ? '' : '/'}${p}`;
  }

  /**
   * Breakpoints are set *by URL*, before the target script has even been parsed:
   * the Inspector attaches them itself the moment a script matching that exact
   * URL is parsed (a "pending" breakpoint). That sidesteps any race against the
   * scriptId only existing once the process actually starts running.
   */
  async function setBreakpoints(lines) {
    for (const id of bpIds) { try { await send('Debugger.removeBreakpoint', { breakpointId: id }); } catch { /* ignore */ } }
    bpIds = [];
    const url = fileUrl();
    for (const line of lines) {
      try {
        const r = await send('Debugger.setBreakpointByUrl', { lineNumber: line, url });
        bpIds.push(r.breakpointId);
      } catch { /* line may be blank/unreachable - Node rejects those, which is fine */ }
    }
  }

  const ready = new Promise((resolve, reject) => {
    let buf = '';
    const onData = (d) => {
      buf += d.toString();
      const m = /ws:\/\/[^\s]+/.exec(buf);
      if (m) { child.stderr.off('data', onData); resolve(m[0]); }
    };
    child.stderr.on('data', onData);
    child.on('error', (e) => reject(e));
    child.on('exit', (code) => { if (!ws) reject(new Error(`Node exited (code ${code}) before the debugger attached.`)); });
    setTimeout(() => reject(new Error('Timed out waiting for the Node inspector to start.')), 8000);
  });

  let wsUrl;
  try { wsUrl = await ready; } catch (e) { try { child.kill(); } catch { /* already gone */ } throw e; }

  ws = new WebSocketClient(wsUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('Could not connect to the Node inspector.')); });
  ws.onclose = () => { for (const { reject } of pending.values()) reject(new Error('debugger detached')); pending.clear(); };

  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message)); else resolve(msg.result);
      return;
    }
    if (msg.method === 'Debugger.paused') {
      // --inspect-brk auto-pauses once at the very first line before any
      // breakpoint is reachable, purely so a debugger has a chance to attach.
      // That pause is not one of the user's breakpoints, so it is swallowed
      // (resumed) here rather than surfaced as a real pause.
      if (!passedEntry) { passedEntry = true; send('Debugger.resume').catch(() => {}); return; }
      const top = msg.params.callFrames[0];
      resetIdleTimer();
      events.onPaused && events.onPaused({
        line: top.location.lineNumber, callFrameId: top.callFrameId,
        frames: msg.params.callFrames.slice(0, 20).map((f) => ({ name: f.functionName || '(anonymous)', line: f.location.lineNumber })),
      });
    } else if (msg.method === 'Runtime.exceptionThrown') {
      events.onConsole && events.onConsole(`[uncaught] ${msg.params.exceptionDetails.text}: ${(msg.params.exceptionDetails.exception || {}).description || ''}`);
    }
  };

  await send('Runtime.enable');
  await send('Debugger.enable');
  // Breakpoints must exist before the process is let go, or a fast script could
  // run straight past them.
  await setBreakpoints([...breakpoints]);

  child.stdout.on('data', (d) => {
    armIdleTimer(); // still producing output: give it more time before detaching
    String(d).split(/\r?\n/).forEach((l) => l && events.onConsole && events.onConsole(l));
  });
  child.on('exit', (code) => { resetIdleTimer(); if (!stopped) events.onExited && events.onExited(code); });

  // The one call that actually starts a process launched with --inspect-brk.
  await send('Runtime.runIfWaitingForDebugger').catch(() => {});

  const resumeLike = (method) => () => { const p = send(method); armIdleTimer(); return p; };
  return {
    setBreakpoints,
    resume: resumeLike('Debugger.resume'),
    stepOver: resumeLike('Debugger.stepOver'),
    stepInto: resumeLike('Debugger.stepInto'),
    stepOut: resumeLike('Debugger.stepOut'),
    evaluate: async (expression, callFrameId) => {
      resetIdleTimer(); // mid-evaluation is not idle, even while paused
      try {
        const r = callFrameId
          ? await send('Debugger.evaluateOnCallFrame', { callFrameId, expression, generatePreview: true })
          : await send('Runtime.evaluate', { expression, generatePreview: true });
        if (r.exceptionDetails) return `Uncaught: ${r.exceptionDetails.text}`;
        const v = r.result;
        return v.value !== undefined ? JSON.stringify(v.value) : v.description || v.type;
      } catch (e) { return `Error: ${e.message}`; }
    },
    stop: () => { stopped = true; resetIdleTimer(); try { ws.close(); } catch { /* ignore */ } try { child.kill(); } catch { /* ignore */ } },
  };
}

module.exports = { languageOf, debuggable, run, debug };

'use strict';
// For claude-gui-test.js and chats-gui-test.js: the app in its real window, used through the debugging port of WebView2, so only
// on Windows. fake-claude.js stands in for Claude Code. Its windows can be seen: do not click in them.
const assert = require('node:assert');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const exe = process.env.CODESEC_EXE || path.join(__dirname, 'CodeSec.App/bin/Release/net11.0/CodeSec.exe');
const shots = process.argv.includes('--shots') ? path.resolve(process.argv[process.argv.indexOf('--shots') + 1]) : null;
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, name, ms = 8000) { for (const end = Date.now() + ms; Date.now() < end; await pause(50)) { const v = await what(); if (v) return v; } throw new Error(`waited in vain for: ${name}`); }

/** @param {(tools: object) => Promise<void>} use What to do in the window. @param {object} more Settings, variables for its environment, and `late`: files of the page that come two seconds late, when it is loaded once more. */
async function inWindow(use, { settings = {}, env: extra = {}, late = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-gui-'));
  const [project, data] = ['project', 'data'].map((n) => path.join(dir, n));
  fs.mkdirSync(path.join(project, 'src'), { recursive: true }); fs.mkdirSync(data);
  fs.writeFileSync(path.join(project, 'app.js'), 'start\neval(location.hash);\nend\n');
  fs.writeFileSync(path.join(project, 'src', 'a page.js'), '1;\n');
  fs.writeFileSync(path.join(data, 'codesec-settings.json'), JSON.stringify({ noAi: false, claude: { enable: true, model: '' }, ...settings }));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const env = { ...process.env, CODESEC_DATA: data, CODESEC_CLAUDE: path.join(__dirname, 'fake-claude.js'), FAKE_CLAUDE_LOG: path.join(dir, 'log'), CLAUDE_CONFIG_DIR: path.join(dir, 'claude'), WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`, ...extra };
  delete env.ANTHROPIC_API_KEY;
  const app = cp.spawn(exe, [project], { env, stdio: 'ignore' });
  let ws;
  let dump = async () => {};
  try {
    const target = await until(async () => { try { return (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === 'page' && t.url.endsWith('/ui/index.html')); } catch { return null; } }, 'the window', 40000);
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((r, no) => { ws.onopen = r; ws.onerror = no; });
    const waiting = new Map();
    const errors = [];
    const places = []; // the page, and the editor's frame
    let id = 0;
    ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id) { waiting.get(d.id)(d); waiting.delete(d.id); } else if (d.method === 'Fetch.requestPaused') setTimeout(() => cdp('Fetch.continueRequest', { requestId: d.params.requestId }), 2000); else if (d.method === 'Runtime.executionContextCreated') places.push(d.params.context); else if (d.method === 'Runtime.exceptionThrown') errors.push(d.params.exceptionDetails.exception?.description || d.params.exceptionDetails.text); };
    const cdp = (method, params = {}) => new Promise((r) => { waiting.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });
    const js = async (expression, contextId) => { const r = (await cdp('Runtime.evaluate', { expression, contextId, awaitPromise: true, returnByValue: true, userGesture: true })).result; if (r.exceptionDetails) throw new Error(`${expression}: ${r.exceptionDetails.exception?.description}`); return r.result.value; };
    const shot = async (name) => { if (!shots) return; fs.mkdirSync(shots, { recursive: true }); fs.writeFileSync(path.join(shots, `${name}.png`), Buffer.from((await cdp('Page.captureScreenshot')).result.data, 'base64')); };
    /** Runs in the frame of the editor. */
    const inEditor = async (expression) => { const origin = await js('vsFrame.origin'); return js(expression, places.filter((p) => p.origin === origin && p.auxData?.isDefault).at(-1).id); };
    /** Clicks with the mouse on what `find` gives in the editor's frame. */
    const mouse = async (find, button = 'left') => {
      const [x, y] = await inEditor(`(() => { const r = (${find}).getBoundingClientRect(); return [r.left + Math.min(r.width / 2, 40), r.top + r.height / 2]; })()`);
      const [dx, dy] = await js('(() => { const r = vsFrame.frame.getBoundingClientRect(); return [r.left, r.top]; })()');
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await cdp('Input.dispatchMouseEvent', { type, x: x + dx, y: y + dy, button: type === 'mouseMoved' ? 'none' : button, clickCount: 1 });
    };
    const press = async (key, code) => { for (const type of ['keyDown', 'keyUp']) await cdp('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode: code, ...(type === 'keyDown' && key === 'Enter' ? { text: '\r' } : {}) }); };
    const write = (text) => cdp('Input.insertText', { text });
    const click = (words) => js(`(() => { const b = [...document.querySelectorAll('#win-chat button')].find((x) => x.checkVisibility() && x.textContent === ${JSON.stringify(words)}); if (!b) throw new Error('no button'); b.click(); })()`);
    const shown = (words) => js(`[...document.querySelectorAll('#win-chat button')].some((x) => x.checkVisibility() && x.textContent === ${JSON.stringify(words)})`);
    const status = () => js("document.getElementById('claude-status').textContent");
    await cdp('Runtime.enable');
    dump = async () => { await shot(`failed-${path.basename(process.argv[1], '.js')}`); console.error(errors); console.error((await js("[...document.querySelectorAll('#win-chat [role=status], #win-chat .cg-choices, #win-chat .cg-log, #claude-log')].map((n) => n.outerHTML).join('\\n') + '\\n' + (claudeXterm ? Array.from({ length: claudeXterm.buffer.active.length }, (_, i) => claudeXterm.buffer.active.getLine(i).translateToString(true)).join('\\n') + claudeXterm.rows + 'x' + claudeXterm.cols + ' base ' + claudeXterm.buffer.active.baseY : '')")).replace(/base64,[^"]*/g, '').slice(-4000)); };

    if (late) {
      const read = "location.pathname === '/ui/index.html' && document.readyState === 'complete'";
      await until(() => js(read), 'the page', 30000);
      await js('window.before = true');
      await cdp('Fetch.enable', { patterns: late.map((f) => ({ urlPattern: `*/${f}` })) });
      await cdp('Page.reload');
      await until(() => js(`!window.before && ${read}`).catch(() => false), 'the page again', 30000);
    }
    await until(() => js("typeof wb === 'function' && wb()"), 'the editor', 60000);
    { // the question whether to trust the folder is in front
      await pause(700);
      const [x, y] = await js('[innerWidth * .62, innerHeight * .674]');
      for (const type of ['mousePressed', 'mouseReleased']) await cdp('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
      await pause(700);
    }
    await use({ app, dir, data, project, errors, js, cdp, shot, press, write, click, shown, status, shots, inEditor, mouse });
    // VS Code, in its frame (/assets/), says "Canceled" when the page is loaded again in the middle of something.
    assert.deepEqual(errors.filter((e) => !/^Canceled[^]*\/assets\//.test(e)), []);
  } catch (e) { await dump().catch(console.error); throw e; } finally {
    if (ws) ws.close();
    app.kill();
    await pause(1500);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
}

module.exports = { inWindow, pause, until };

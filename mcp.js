'use strict';
// Exposes the currently open CodeSec project to external MCP clients (Claude
// Desktop, Claude Code, etc.) over the Streamable HTTP transport, so an AI
// agent running outside CodeSec can list/read/write/move/copy/delete files,
// run shell commands in the project, and trigger CodeSec's own scanner.
//
// This is real, un-sandboxed access to the user's machine (run_command in
// particular), gated only by: settings.mcp.enable being turned on by hand,
// a bearer token, and binding to 127.0.0.1 only - there is no per-call
// confirmation dialog, because an external MCP client cannot see one. That
// bar matches the project's own on-device tools (Bash et al.): the operator
// grants the capability once, deliberately, for their own machine.
//
// Kept free of Electron so the tool implementations are plain and testable;
// only createServer() touches node:http.
const http = require('http');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const files = require('./files');
const shellrun = require('./shellrun');
const { detectCommand } = require('./detect');
const { scan } = require('./engine/scanner');

function randomToken() {
  return crypto.randomBytes(18).toString('base64url');
}

/**
 * Pure tool implementations against the live project. `opts`:
 *   getRoot() - the open project's root folder, or null/undefined if none is open.
 *   getExcluded() - a (rel) => boolean matcher for codeprotection.exclude, re-read live.
 *   getBuildCommand(), getTestCommand() - optional user-configured overrides for build_project/test_project; falls back to detectCommand() above when empty.
 *   defaultShell or getDefaultShell(), commandTimeoutMs - for run_command, build_project, test_project.
 * Separable from the MCP/HTTP plumbing so they can be unit-tested directly.
 */
function makeTools(opts = {}) {
  const requireRoot = () => {
    const root = opts.getRoot && opts.getRoot();
    if (!root) throw new Error('No project is open in CodeSec.');
    return root;
  };
  const shellOf = () => (opts.getDefaultShell && opts.getDefaultShell()) || opts.defaultShell || 'powershell';
  const excludedOf = () => (opts.getExcluded ? opts.getExcluded() : () => false);
  const runProjectScript = async (kind) => {
    const root = requireRoot();
    const configured = (kind === 'build' ? opts.getBuildCommand : opts.getTestCommand);
    const command = (configured && configured()) || detectCommand(root, kind);
    if (!command) throw new Error(`No ${kind} command configured, and none could be detected automatically. Set Settings > ${kind === 'build' ? 'Build' : 'Test'} > command.`);
    const { code, stdout, stderr } = await shellrun.runCaptured(shellOf(), command, root, opts.commandTimeoutMs);
    return `command: ${command}\nexit code: ${code}\n--- stdout ---\n${stdout || '(empty)'}\n--- stderr ---\n${stderr || '(empty)'}`;
  };

  return {
    list_files: ({ path: rel }) => {
      const root = requireRoot();
      const target = rel ? files.resolveInside(root, rel) : root;
      return files.buildTree(target, excludedOf());
    },
    read_file: ({ path: rel }) => {
      const root = requireRoot();
      const full = files.resolveInside(root, rel);
      if (fs.statSync(full).size > files.MAX_BYTES) throw new Error('File is too large to read.');
      return fs.readFileSync(full, 'utf8');
    },
    write_file: ({ path: rel, content }) => { files.writeFile(requireRoot(), rel, content); return 'ok'; },
    create_file: ({ path: rel, content }) => {
      const root = requireRoot();
      files.createFile(root, rel);
      if (content) files.writeFile(root, rel, content);
      return 'ok';
    },
    create_folder: ({ path: rel }) => { files.createFolder(requireRoot(), rel); return 'ok'; },
    move_path: ({ from, to }) => { files.movePath(requireRoot(), from, to); return 'ok'; },
    copy_path: ({ from, to }) => { files.copyPath(requireRoot(), from, to); return 'ok'; },
    delete_path: ({ path: rel }) => { files.deletePath(requireRoot(), rel); return 'ok'; },
    run_command: async ({ command, shell }) => {
      const root = requireRoot();
      const { code, stdout, stderr } = await shellrun.runCaptured(shell || shellOf(), command, root, opts.commandTimeoutMs);
      return `exit code: ${code}\n--- stdout ---\n${stdout || '(empty)'}\n--- stderr ---\n${stderr || '(empty)'}`;
    },
    build_project: () => runProjectScript('build'),
    test_project: () => runProjectScript('test'),
    scan_project: () => {
      const root = requireRoot();
      const excluded = excludedOf();
      const byFile = [];
      for (const full of files.walk(root, { excluded, root })) {
        const rel = path.relative(root, full).split(path.sep).join('/');
        const src = fs.readFileSync(full, 'utf8');
        const found = scan(src, { fileName: full });
        if (found.length) {
          byFile.push({ file: rel, findings: found.map((f) => ({ ruleId: f.ruleId, title: f.title, severity: f.severity, line: f.line + 1, cwe: f.cwe })) });
        }
      }
      return byFile;
    },
  };
}

/** Wraps a pure tool fn into the { content: [...] } shape MCP tool handlers return, catching errors as isError results rather than throwing. */
function wrapTool(fn) {
  return async (args) => {
    try {
      const result = await fn(args);
      const text = typeof result === 'string' ? result : JSON.stringify(result, null, 1);
      return { content: [{ type: 'text', text }] };
    } catch (err) {
      return { content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true };
    }
  };
}

function registerTools(server, tools) {
  const z = require('zod'); // loaded here, like the MCP library below: an SSH server uses makeTools() without them
  server.registerTool('list_files', {
    title: 'List files',
    description: "Lists the file/folder tree of the open CodeSec project (or a subfolder of it).",
    inputSchema: { path: z.string().optional().describe('Subfolder to list, relative to the project root. Omit for the whole project.') },
  }, wrapTool(tools.list_files));

  server.registerTool('read_file', {
    title: 'Read file',
    description: 'Reads a text file from the open project.',
    inputSchema: { path: z.string().describe('Path relative to the project root.') },
  }, wrapTool(tools.read_file));

  server.registerTool('write_file', {
    title: 'Write file',
    description: 'Overwrites an existing file in the open project with new content.',
    inputSchema: { path: z.string(), content: z.string() },
  }, wrapTool(tools.write_file));

  server.registerTool('create_file', {
    title: 'Create file',
    description: 'Creates a new file (and any missing parent folders) in the open project. Fails if it already exists.',
    inputSchema: { path: z.string(), content: z.string().optional() },
  }, wrapTool(tools.create_file));

  server.registerTool('create_folder', {
    title: 'Create folder',
    description: 'Creates a new folder (and any missing parent folders) in the open project.',
    inputSchema: { path: z.string() },
  }, wrapTool(tools.create_folder));

  server.registerTool('move_path', {
    title: 'Move or rename',
    description: 'Moves or renames a file or folder within the open project. Fails if the destination already exists.',
    inputSchema: { from: z.string(), to: z.string() },
  }, wrapTool(tools.move_path));

  server.registerTool('copy_path', {
    title: 'Copy',
    description: 'Copies a file or folder within the open project. Fails if the destination already exists.',
    inputSchema: { from: z.string(), to: z.string() },
  }, wrapTool(tools.copy_path));

  server.registerTool('delete_path', {
    title: 'Delete',
    description: 'Permanently deletes a file or folder in the open project. There is no undo.',
    inputSchema: { path: z.string() },
  }, wrapTool(tools.delete_path));

  server.registerTool('run_command', {
    title: 'Run command',
    description: "Runs a shell command in the open project's root folder and returns its output. This executes for real, on the user's own machine.",
    inputSchema: { command: z.string(), shell: z.enum(shellrun.SHELL_NAMES).optional() },
  }, wrapTool(tools.run_command));

  server.registerTool('build_project', {
    title: 'Build project',
    description: "Runs the project's configured (or auto-detected) build command and returns its output. Executes for real, on the user's own machine.",
    inputSchema: {},
  }, wrapTool(tools.build_project));

  server.registerTool('test_project', {
    title: 'Test project',
    description: "Runs the project's configured (or auto-detected) test command and returns its output. Executes for real, on the user's own machine.",
    inputSchema: {},
  }, wrapTool(tools.test_project));

  server.registerTool('scan_project', {
    title: 'Scan for vulnerabilities',
    description: "Runs CodeSec's own static-analysis scanner over the open project and returns findings per file.",
    inputSchema: {},
  }, wrapTool(tools.scan_project));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 10 * 1024 * 1024) { reject(new Error('Request body too large.')); req.destroy(); }
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function hasValidToken(req, token) {
  const auth = req.headers.authorization || '';
  const m = /^Bearer\s+(.+)$/i.exec(auth);
  let fromQuery = null;
  try { fromQuery = new URL(req.url, 'http://localhost').searchParams.get('token'); } catch { /* ignore */ }
  return (m && m[1]) === token || fromQuery === token;
}

const RPC_ERROR = (code, message) => JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null });

/**
 * Starts the MCP HTTP server, bound to 127.0.0.1 only. opts, beyond makeTools'
 * own: { token, port, tools - used instead of makeTools(opts) }. Resolves { close(), token, port }.
 */
function createServer(opts = {}) {
  const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
  const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
  const token = opts.token || randomToken();
  const tools = opts.tools || makeTools(opts);

  const server = http.createServer(async (req, res) => {
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { res.writeHead(400).end('bad request'); return; }
    if (url.pathname !== '/mcp') { res.writeHead(404).end('not found'); return; }
    if (!hasValidToken(req, token)) { res.writeHead(401, { 'content-type': 'application/json' }).end(RPC_ERROR(-32001, 'Unauthorized')); return; }
    if (req.method !== 'POST') { res.writeHead(405, { 'content-type': 'application/json' }).end(RPC_ERROR(-32000, 'Method not allowed. Use POST.')); return; }

    let body;
    try { body = JSON.parse(await readBody(req)); } catch (err) { res.writeHead(400, { 'content-type': 'application/json' }).end(RPC_ERROR(-32700, `Invalid JSON: ${err.message}`)); return; }

    const mcp = new McpServer({ name: 'codesec', version: '0.1.0' });
    registerTools(mcp, tools);
    try {
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      await mcp.connect(transport);
      await transport.handleRequest(req, res, body);
      res.on('close', () => { transport.close(); mcp.close(); });
    } catch (err) {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' }).end(RPC_ERROR(-32603, err.message));
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port || 0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        token, port,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

module.exports = { createServer, makeTools, detectCommand, randomToken, SHELL_NAMES: shellrun.SHELL_NAMES };

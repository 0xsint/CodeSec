'use strict';
const path = require('path');

/**
 * Lets the Chat assistant propose, and - only once the user approves it in
 * the UI - have CodeSec actually perform, one filesystem/shell/build/test
 * action per reply: run a command, build or test the project, move/copy/
 * delete a path, or create/write a file.
 *
 * Pure and dependency-free (beyond node:path, used only to render an
 * absolute path for display): this only describes the convention to the
 * model and parses its reply. The action vocabulary matches mcp.js's tool
 * names one-for-one, so the host app can execute an approved action by
 * calling the identically-named MCP tool function directly, rather than
 * duplicating the move/copy/delete/write/build/test logic for two different
 * callers.
 */

const ACTION_TYPES = ['run_command', 'move_path', 'copy_path', 'delete_path', 'create_file', 'write_file', 'build_project', 'test_project'];

/** Appended to the Chat system prompt, only when the host has turned agentic actions on. */
function actionInstructions() {
  return [
    'You may also propose ONE action for the user to approve, instead of or in addition to your answer.',
    'To do so, end your reply with exactly one fenced block tagged `action` containing a single JSON object, one of:',
    '```action',
    '{"type": "run_command", "command": "...", "shell": "powershell|cmd|bash"}',
    '```',
    'or {"type": "move_path", "from": "...", "to": "..."}, {"type": "copy_path", "from": "...", "to": "..."}, ' +
      '{"type": "delete_path", "path": "..."}, {"type": "create_file", "path": "...", "content": "..."}, {"type": "write_file", "path": "...", "content": "..."}, ' +
      '{"type": "build_project"}, {"type": "test_project"}.',
    "build_project and test_project run the project's own configured (or auto-detected) build/test command and need no other fields - use them instead of guessing a build/test command yourself with run_command.",
    'Paths are relative to the project root. Propose at most one action per reply, explain what it does and why in your normal text first, and wait for its result (given back to you as the next message) before proposing another. Never fabricate a result yourself.',
  ].join('\n');
}

/** Pulls a proposed action out of a reply's trailing ```action block, if present and well-formed. Returns null otherwise - never throws. */
function extractAction(markdown) {
  const m = /```action\s*\n([\s\S]*?)```/.exec(markdown || '');
  if (!m) return null;
  let action;
  try { action = JSON.parse(m[1]); } catch { return null; }
  if (!action || typeof action !== 'object' || !ACTION_TYPES.includes(action.type)) return null;
  return action;
}

/** `rel`, resolved against `root` into an absolute path for display, if `root` is given; otherwise `rel` unchanged. */
function displayPath(root, rel) {
  return root ? path.join(root, String(rel).replace(/\//g, path.sep)) : rel;
}

/** A short, human-readable one-liner for the approval dialog. Pass `root` (the open project's folder) to show real absolute paths instead of project-relative ones. */
function describeAction(action, root) {
  switch (action.type) {
    case 'run_command': return `Run (${action.shell || 'the default shell'}): ${action.command}`;
    case 'move_path': return `Move ${displayPath(root, action.from)} \u2192 ${displayPath(root, action.to)}`;
    case 'copy_path': return `Copy ${displayPath(root, action.from)} \u2192 ${displayPath(root, action.to)}`;
    case 'delete_path': return `Delete ${displayPath(root, action.path)}`;
    case 'create_file': return `Create ${displayPath(root, action.path)}`;
    case 'write_file': return `Overwrite ${displayPath(root, action.path)}`;
    case 'build_project': return 'Build the project';
    case 'test_project': return "Run the project's tests";
    default: return JSON.stringify(action);
  }
}

module.exports = { ACTION_TYPES, actionInstructions, extractAction, describeAction };

'use strict';
// Scans in a worker thread so the window stays responsive on large projects.
const fs = require('fs');
const path = require('path');
const { parentPort, workerData } = require('worker_threads');
const { walk, wanted, excluder } = require('./files');
const { lint, lintable, godotVersion } = require('./lint');
const { checkable } = require('./lint-tools');
const { scan } = require('./engine/scanner');
const project = require('./engine/project');

const { root, only, settings } = workerData;
const excluded = excluder(settings.exclude);
const scanOpts = { disabledRules: settings.disabledRules, minSeverity: settings.minimumSeverity };

const results = [];
const problems = []; // [{ file, problems }] from the built-in lint
const toCheck = []; // files a compiler on this machine might check
const also = settings.lint.enable ? lintable : null;
let godot = null;
try { godot = godotVersion(fs.readFileSync(path.join(root, 'project.godot'), 'utf8')); } catch { /* not a Godot project */ }
const context = [];
let count = 0;
let contextBytes = 0;
const extraPaths = [];
for (const full of walk(only || root, { excluded, root, also })) {
  let content;
  try { content = fs.readFileSync(full, 'utf8'); } catch { continue; }
  const file = path.relative(root, full).split(path.sep).join('/');
  if (also && also(full)) {
    const list = lint(content, file, { godot });
    if (list.length) problems.push({ file, problems: list });
    if (checkable(file)) toCheck.push(file);
  }
  if (!wanted(full)) continue; // only linted
  const findings = scan(content, { fileName: full, ...scanOpts });
  if (findings.length) results.push({ file, findings });
  if (contextBytes < 20e6) { context.push({ path: file, content }); contextBytes += content.length; }
  extraPaths.push(file);
  if (++count % 50 === 0) parentPort.postMessage({ progress: count });
}

let summary = '';
let info = null;
try {
  const { deps, manifests } = project.parseManifests(context);
  const server = project.detectServer(context);
  const routes = project.extractRoutes(context);
  const params = project.extractParams(context);
  const wordpress = project.isWordpress(context);
  const { plugins, themes } = wordpress ? project.wordpressComponents(context, extraPaths) : { plugins: [], themes: [] };
  info = { root, deps, manifests, server, routes, params, wordpress, plugins, themes };
  summary = project.projectSummary(info);
} catch { /* the summary/map only help the chat and extra tabs; a scan is still useful without it */ }

parentPort.postMessage({ done: { results, count, summary, info, problems, toCheck, godot } });

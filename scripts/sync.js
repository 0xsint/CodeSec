'use strict';
// Copies the scanner engine from ../src, where there is one, so CodeSec and the VS Code extension share one source of truth.
const fs = require('fs');
const path = require('path');

const from = path.join(__dirname, '..', '..', 'src');
const to = path.join(__dirname, '..', 'engine');
const FILES = [
  'scanner.js', 'lexer.js', 'rules.js', 'report.js', 'project.js', 'ai.js', 'chat-view.js',
  'knowledge.js', 'dataset-lessons.json', 'exploits.json', 'pocs.json', 'fuzz.js', 'osv.js', 'bridge.js',
  'codegen.js', 'training.js', 'codegen-examples.json', 'agent.js', 'mythos.js',
];

// Without ../src (a copy of just this folder) the engine that is here is the only one, so nothing is
// ever deleted: files are only replaced by the ones that are found.
fs.mkdirSync(to, { recursive: true });
if (fs.existsSync(path.join(from, 'scanner.js'))) {
  for (const name of FILES) {
    const src = path.join(from, name);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(to, name));
  }
  // What model.js makes the on-device model from.
  const recipe = path.join(__dirname, '..', '..', 'training', 'Modelfile');
  if (fs.existsSync(recipe)) fs.copyFileSync(recipe, path.join(to, 'Modelfile'));
}

const missing = [...FILES, 'Modelfile'].filter((name) => !fs.existsSync(path.join(to, name)));
if (missing.length) {
  console.error(`The engine folder is incomplete. Missing: ${missing.join(', ')}. Get them from the source, or from an earlier copy of CodeSec.`);
  process.exit(1);
}
console.log('Engine: OK, all files are there.');

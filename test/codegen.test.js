'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const DATA_PATH = path.join(__dirname, '..', 'engine', 'codegen-examples.json');
const MODULE_PATH = require.resolve('../engine/codegen');

const FIXTURE = {
  source: 'test-fixture',
  count: 3,
  byLang: {
    python: [
      { prompt: 'Validate and parse a JWT token, rejecting expired or unsigned tokens.', code: "import jwt\ndef verify(token, key):\n    return jwt.decode(token, key, algorithms=['HS256'])\n" },
      { prompt: 'Read a CSV file and sum a numeric column.', code: 'import csv\n\ndef total(path, col):\n    with open(path) as f:\n        return sum(float(r[col]) for r in csv.DictReader(f))\n' },
    ],
    javascript: [
      { prompt: 'Debounce a function so it only runs after calls stop for a delay.', code: 'function debounce(fn, ms) {\n  let t;\n  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };\n}\n' },
    ],
  },
};

function backupDataFile() {
  const hadFile = fs.existsSync(DATA_PATH);
  return { hadFile, original: hadFile ? fs.readFileSync(DATA_PATH, 'utf8') : null };
}
function restoreDataFile(backup) {
  delete require.cache[DATA_PATH];
  delete require.cache[MODULE_PATH];
  if (backup.hadFile) fs.writeFileSync(DATA_PATH, backup.original);
  else fs.rmSync(DATA_PATH, { force: true });
}

/** Swaps in a known fixture dataset (independent of whatever the real one holds), requires codegen.js fresh, runs fn, then restores everything. */
function withFixtureDataset(fn) {
  const backup = backupDataFile();
  fs.mkdirSync(path.dirname(DATA_PATH), { recursive: true });
  fs.writeFileSync(DATA_PATH, JSON.stringify(FIXTURE));
  delete require.cache[DATA_PATH];
  delete require.cache[MODULE_PATH];
  try {
    fn(require('../engine/codegen'));
  } finally {
    restoreDataFile(backup);
  }
}

/** Forces the "no dataset present" path, regardless of whether the real one exists right now. */
function withNoDataset(fn) {
  const backup = backupDataFile();
  fs.rmSync(DATA_PATH, { force: true });
  delete require.cache[DATA_PATH];
  delete require.cache[MODULE_PATH];
  try {
    fn(require('../engine/codegen'));
  } finally {
    restoreDataFile(backup);
  }
}

test('retrieve() finds the example whose prompt actually overlaps the request, preferring the requested language', () => {
  withFixtureDataset((codegen) => {
    const hits = codegen.retrieve('I need to parse and validate a JWT and reject it if expired', 'python', 2);
    assert.ok(hits.length >= 1);
    assert.match(hits[0].code, /jwt/);
  });
});

test('retrieve() falls back across all languages when the requested language has no hits', () => {
  withFixtureDataset((codegen) => {
    const hits = codegen.retrieve('write something that waits for calls to stop before running, a debounce', 'rust', 3);
    assert.ok(hits.some((h) => /debounce/.test(h.code)));
  });
});

test('retrieve() returns nothing for a request with no real keyword overlap', () => {
  withFixtureDataset((codegen) => {
    assert.deepStrictEqual(codegen.retrieve('zzz qqq xyzzy plugh', 'python', 3), []);
  });
});

test('retrieve() returns nothing, gracefully, when the dataset file is absent entirely', () => {
  withNoDataset((codegen) => {
    assert.strictEqual(codegen.DATASET_LOADED, false);
    assert.deepStrictEqual(codegen.retrieve('a jwt parser', 'python', 3), []);
  });
});

test('buildGenerateMessages() grounds the prompt with a relevant example and states the target language', () => {
  withFixtureDataset((codegen) => {
    const messages = codegen.buildGenerateMessages({ prompt: 'parse and validate a JWT, reject if expired', lang: 'python' });
    assert.strictEqual(messages[0].role, 'system');
    assert.match(messages[0].content, /secur/i);
    assert.strictEqual(messages[1].role, 'user');
    assert.match(messages[1].content, /python/);
    assert.match(messages[1].content, /jwt\.decode/);
  });
});

test('buildGenerateMessages() includes the current file contents when extending an open file', () => {
  withFixtureDataset((codegen) => {
    const messages = codegen.buildGenerateMessages({
      prompt: 'add a function that sums an array', lang: 'javascript', fileName: 'src/util.js', currentCode: 'export const id = (x) => x;\n',
    });
    assert.match(messages[1].content, /src\/util\.js/);
    assert.match(messages[1].content, /export const id/);
  });
});

test('extractCode() pulls the fenced code block and language tag out of a Markdown reply', () => {
  const codegen = require('../engine/codegen');
  const reply = 'Here you go:\n\n```python\ndef f():\n    return 1\n```\n\n## Notes\n- simple\n';
  const { code, lang } = codegen.extractCode(reply);
  assert.strictEqual(lang, 'python');
  assert.strictEqual(code, 'def f():\n    return 1');
});

test('extractCode() falls back to the raw text when the reply has no fenced block', () => {
  const codegen = require('../engine/codegen');
  const { code, lang } = codegen.extractCode('just plain text, no fences');
  assert.strictEqual(lang, '');
  assert.strictEqual(code, 'just plain text, no fences');
});

test('buildScaffoldMessages() asks for the FILE-marker format and caps the file count', () => {
  const codegen = require('../engine/codegen');
  const messages = codegen.buildScaffoldMessages({ prompt: 'a small Express API with a /health route', lang: 'javascript', maxFiles: 5 });
  assert.strictEqual(messages[0].role, 'system');
  assert.match(messages[0].content, /### FILE:/);
  assert.match(messages[0].content, /at most 5 files/);
  assert.strictEqual(messages[1].role, 'user');
  assert.match(messages[1].content, /Express API/);
});

test('extractFiles() splits repeated FILE markers into separate files, and captures the trailing notes', () => {
  const codegen = require('../engine/codegen');
  const reply = [
    '### FILE: server.js',
    '```javascript',
    "const app = require('express')();",
    'app.get("/health", (req, res) => res.send("ok"));',
    '```',
    '### FILE: package.json',
    '```json',
    '{"name": "demo"}',
    '```',
    '## Notes',
    '- run npm install express',
  ].join('\n');
  const { files, notes } = codegen.extractFiles(reply);
  assert.strictEqual(files.length, 2);
  assert.strictEqual(files[0].path, 'server.js');
  assert.match(files[0].code, /app\.get/);
  assert.strictEqual(files[1].path, 'package.json');
  assert.match(notes, /npm install express/);
});

test('extractFiles() falls back to a single untitled file when there are no FILE markers at all', () => {
  const codegen = require('../engine/codegen');
  const { files } = codegen.extractFiles('```python\nprint("hi")\n```');
  assert.strictEqual(files.length, 1);
  assert.strictEqual(files[0].path, '');
  assert.match(files[0].code, /print/);
});

test('extractFiles() returns no files for a reply with neither markers nor a fenced block', () => {
  const codegen = require('../engine/codegen');
  assert.deepStrictEqual(codegen.extractFiles('just plain text').files, []);
});

test('capabilityBrief() always carries the secure-by-default instructions, and samples the dataset when present', () => {
  withNoDataset((codegen) => {
    const brief = codegen.capabilityBrief();
    assert.match(brief, /secur/i);
    assert.ok(!brief.includes('```'), 'no example section without a dataset');
  });
  withFixtureDataset((codegen) => {
    const brief = codegen.capabilityBrief();
    assert.match(brief, /```python/);
    assert.match(brief, /```javascript/);
  });
});

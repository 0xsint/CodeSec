'use strict';
// Downloads CodeSec's on-device model through Ollama. The model is not published anywhere:
// it is a public base model plus our own recipe (engine/Modelfile), so this pulls the base
// and then has Ollama put the two together.
const { client } = require('./ollama-client');

const NAME = 'codeprotection';
/** Made by others and used as they are. num_ctx: tokens they are given in the chat, as Ollama's own number is too small for a file. */
const OTHERS = {
  'pdurlej/qwythos-9b-claude-mythos-5-1m:latest': { gb: 6.8, about: 'Qwythos 9B, reasoning; best with 16 GB of memory', num_ctx: 16384 },
};
/** A fetch for the chat that gives `model` enough room for a file and the instructions; undefined where it has that already. */
function roomFor(model) {
  const num_ctx = Object.hasOwn(OTHERS, model) ? OTHERS[model].num_ctx : /^vix(?::latest)?$/.test(model) ? 16384 : 0;
  if (!num_ctx) return undefined;
  return (url, options) => {
    const body = JSON.parse(options.body);
    return fetch(url, /\/api\/chat$/.test(url) ? { ...options, body: JSON.stringify({ ...body, options: { ...body.options, num_ctx } }) } : options);
  };
}

/** The parts of our Modelfile that Ollama's API takes one by one. */
function parseModelfile(text) {
  const system = text.indexOf('SYSTEM """');
  const end = text.lastIndexOf('"""');
  const head = system < 0 ? text : text.slice(0, system);
  const from = /^FROM\s+(\S+)/m.exec(head);
  if (!from) throw new Error('The model recipe has no base model.');
  const parameters = {};
  for (const [, key, value] of head.matchAll(/^PARAMETER\s+(\S+)\s+(.+?)\s*$/gm)) parameters[key] = Number.isNaN(Number(value)) ? value : Number(value);
  return { from: from[1], parameters, system: system < 0 ? '' : text.slice(system + 10, end) };
}

const isOurs = (name) => name === NAME || name === `${NAME}:latest`;

/** The models Ollama has, as it describes them ({ name, size, details }), or null when it is not running. */
async function list(endpoint, fetchImpl) {
  try { return (await client(endpoint, { timeout: 3000, fetchImpl }).list()).models || []; } catch { return null; }
}
/** Only their names. */
async function installed(endpoint, fetchImpl) {
  const all = await list(endpoint, fetchImpl);
  return all && all.map((m) => m.name);
}

/** Passes each message of a running job to onMessage. Throws unless it ends in success. */
async function follow(job, onMessage = () => {}) {
  try { for await (const message of await job) onMessage(message); } catch (err) {
    if (err.name === 'AbortError') throw err;
    throw new Error(/^Did not receive/.test(err.message) ? 'Ollama stopped before the model was ready. Try again; what was downloaded is kept.' : `Ollama: ${err.message}`);
  }
}

/** Downloads a model as it is, or with `recipe` makes `name` from it.
 * `recipe` is the text of the Modelfile; `base` replaces the base model in it. onProgress gets { text, percent } (percent may be null). */
async function download({ endpoint, recipe, base, onProgress = () => {}, signal, fetchImpl, name = NAME }) {
  const { from: usual, parameters, system } = recipe ? parseModelfile(recipe) : { from: name };
  const from = base || usual;
  const ollama = client(endpoint, { signal, fetchImpl });
  const layers = new Map(); // a model comes in several files, each with its own progress
  const gb = (n) => (n / 1e9).toFixed(1);
  let last = '';
  const report = (text, percent = null) => { if (text !== last) { last = text; onProgress({ text, percent }); } };
  report('starting the download…');
  await follow(ollama.pull({ model: from, stream: true }), (m) => {
    if (m.digest && m.total) {
      layers.set(m.digest, [m.completed || 0, m.total]);
      const [have, total] = [...layers.values()].reduce((a, b) => [a[0] + b[0], a[1] + b[1]]);
      const percent = Math.floor((have / total) * 100);
      report(`downloading: ${gb(have)} of ${gb(total)} GB (${percent}%)`, percent);
    } else if (m.status && m.status !== 'success') report(`${m.status}…`);
  });
  if (!recipe) return;
  report('setting up the model…');
  await follow(ollama.create({ model: name, from, system, parameters, stream: true }));
}

/** Has Ollama drop CodeSec's model from memory; it loads it again when asked something. */
async function unload(endpoint) {
  const ollama = client(endpoint, { timeout: 5000 });
  const loaded = async () => (await ollama.ps()).models.map((m) => m.name).filter(isOurs);
  try {
    for (const model of await loaded()) await ollama.generate({ model, prompt: '', keep_alive: 0 });
    for (let i = 0; i < 20 && (await loaded()).length; i++) await new Promise((r) => setTimeout(r, 250));
  } catch { /* Ollama is not running */ }
}

module.exports = { unload, NAME, OTHERS, roomFor, parseModelfile, isOurs, list, installed, download };

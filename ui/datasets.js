'use strict';
// The window that finds datasets on Hugging Face, GitHub and Kaggle, looks inside them, and imports them as examples for Vix.
// Only the C# version has it. Uses names from app.js and models.js.
let datasetAsked = 0; // counts searches and looks: an answer to an older one is not shown
let datasetBusy = false; // while one is imported
let datasetFound = []; // the rows of the last search, for "back"
let datasetInside = null; // what is looked into: { name, part, parts } or { mine: file }

const DATASET_HINT = 'Search by topic, or leave it empty for the popular ones. The search goes to the site you choose.';
const sayDatasets = (text) => { $('datasets-state').textContent = text; };
const datasetButton = (text, title, onclick) => { const b = el('button', '', text); b.type = 'button'; if (title) b.title = title; b.onclick = onclick; return b; };
const datasetTitle = (file) => file.replace(/\.jsonl$/, '').split('--').join(' / ');

function datasetRow(d) {
  const row = el('div', 'model-row');
  const info = el('div');
  info.append(el('strong', '', d.name), el('small', '', d.about),
    el('small', '', [d.popular, d.size, `licence: ${d.license || 'not given'}`, d.gated && 'needs your Hugging Face token, and its terms accepted on its page'].filter(Boolean).join(' · ')));
  row.append(info, datasetButton('page', 'Opens its page in your browser', () => api.datasetPage(d.name)), datasetButton('look inside', 'Shows its rows, and searches them', () => lookInside(d.name)), datasetButton('import', '', () => importDataset(d.name)));
  return row;
}

/* ---- looking inside ---- */
function showInside(on) {
  $('datasets-inside').hidden = !on;
  if (!on) datasetInside = null;
}
function backToFound() {
  datasetAsked++;
  showInside(false);
  $('datasets-list').replaceChildren(...datasetFound.map(datasetRow));
  sayDatasets(datasetFound.length ? '' : DATASET_HINT);
}
function insideRow(r) {
  const row = el('div', 'dataset-example');
  if (r.ask) row.append(el('strong', '', r.ask));
  row.append(el('pre', '', r.answer));
  if (r.note) row.append(el('small', 'model-big', r.note));
  return row;
}
/** Shows rows of a dataset, or those that match what is typed. */
async function lookInside(name, part = '', query = '') {
  const mine = ++datasetAsked;
  if (!datasetInside || datasetInside.name !== name) $('datasets-inside-text').value = query;
  datasetInside = { name, part, parts: [] };
  $('datasets-inside-name').textContent = name;
  $('datasets-part').hidden = true;
  $('datasets-inside-import').hidden = false;
  showInside(true);
  $('datasets-list').replaceChildren();
  sayDatasets(query ? 'searching its rows… The first search inside a dataset can take a minute.' : 'reading its rows…');
  try {
    const r = await api.datasetLook(name, part, query);
    if (mine !== datasetAsked || r.cancelled) return;
    datasetInside = { name: r.name, part: r.part, parts: r.parts };
    $('datasets-part').replaceChildren(...r.parts.map((p) => new Option(p.size ? `${p.name} (${p.size})` : p.name, p.name)));
    $('datasets-part').value = r.part;
    $('datasets-part').hidden = r.parts.length < 2;
    showInsideRows(r, query);
  } catch (err) { if (mine === datasetAsked) sayDatasets(message(err)); }
}
async function lookInsideMine(file, query = '') {
  const mine = ++datasetAsked;
  if (!datasetInside || datasetInside.mine !== file) $('datasets-inside-text').value = query;
  datasetInside = { mine: file };
  $('datasets-inside-name').textContent = datasetTitle(file);
  $('datasets-part').hidden = $('datasets-inside-import').hidden = true;
  showInside(true);
  try { const r = await api.datasetLookMine(file, query); if (mine === datasetAsked) showInsideRows(r, query); } catch (err) { if (mine === datasetAsked) sayDatasets(message(err)); }
}
function showInsideRows({ total, rows }, query) {
  $('datasets-list').replaceChildren(...rows.map(insideRow));
  $('datasets-list').scrollTop = 0;
  $('datasets-inside-import').textContent = query ? 'import matching rows' : 'import';
  const all = total < 0 ? '' : `${total.toLocaleString('en')} ${total === 1 ? 'row' : 'rows'}${query ? ' match' : ''}`;
  sayDatasets(rows.length ? [all, total > rows.length && `the first ${rows.length} are shown`].filter(Boolean).join(', ') : query ? 'No row matches.' : 'It has no rows.');
}
$('datasets-inside').onsubmit = (e) => {
  e.preventDefault();
  const query = $('datasets-inside-text').value.trim();
  if (datasetInside.mine) lookInsideMine(datasetInside.mine, query); else lookInside(datasetInside.name, datasetInside.part, query);
};
$('datasets-part').onchange = () => lookInside(datasetInside.name, $('datasets-part').value, $('datasets-inside-text').value.trim());
$('datasets-inside-import').onclick = () => importDataset(datasetInside.name, datasetInside.part, $('datasets-inside-text').value.trim());
$('datasets-back').onclick = backToFound;

/* ---- importing ---- */
async function importDataset(name, part = '', query = '') {
  if (datasetBusy) { sayDatasets('Another dataset is still being downloaded.'); return; }
  datasetBusy = true;
  const mine = ++datasetAsked;
  $('datasets-cancel').hidden = false;
  sayDatasets(`downloading ${name}…`);
  let end = '';
  let choose = null;
  try {
    const r = await api.datasetImport(name, part, Number($('datasets-rows').value), query);
    if (r.parts) choose = r.name;
    else if (r.cancelled) end = 'Cancelled. Nothing was imported.';
    else end = [`Imported ${r.added.toLocaleString('en')} examples from ${r.name}. Vix has them from your next question on.`, r.tooLong && `${r.tooLong} were too long for her.`, r.unusable && `${r.unusable} had no question or answer.`].filter(Boolean).join(' ');
  } catch (err) { end = message(err); }
  datasetBusy = false;
  $('datasets-cancel').hidden = true;
  await showMyDatasets();
  if (choose && mine === datasetAsked) {
    await lookInside(choose);
    if (datasetInside && datasetInside.name === choose && datasetInside.parts.length) sayDatasets(`This dataset has ${datasetInside.parts.length} parts. Choose one above, then import it.`);
  } else if (end) sayDatasets(end);
}
api.onDatasetProgress(({ name, percent }) => { if (datasetBusy || (datasetInside && datasetInside.name === name)) sayDatasets(`downloading ${name}… ${percent}%`); });
api.onDatasetImported(() => { if ($('datasets').open) showMyDatasets(); }); // by Vix

async function showMyDatasets(status = api.trainingStatus()) {
  try {
    const { datasets = [] } = await status;
    $('datasets-mine').replaceChildren(...(datasets.length ? [el('h3', '', 'Imported')] : []), ...datasets.map((d) => {
      const row = el('div', 'model-row');
      const info = el('div');
      info.append(el('strong', '', datasetTitle(d.name)), el('small', '', d.problem ? `not used: ${d.problem}` : `${d.entries.toLocaleString('en')} examples`));
      row.append(info, datasetButton('look inside', 'Shows its examples, and searches them', () => lookInsideMine(d.name)), datasetButton('remove', '', () => {
        if (datasetInside && datasetInside.mine === d.name) backToFound();
        showMyDatasets(api.datasetRemove(d.name));
      }));
      return row;
    }));
    showTaught();
    if (!$('win-chat').hidden) showTraining();
  } catch (err) { sayDatasets(message(err)); }
}

async function searchDatasets() {
  const mine = ++datasetAsked;
  showInside(false);
  datasetFound = [];
  sayDatasets('searching…');
  $('datasets-list').replaceChildren();
  try {
    const found = await api.datasetSearch($('datasets-from').value, $('datasets-text').value.trim());
    if (mine !== datasetAsked) return;
    datasetFound = found;
    $('datasets-list').replaceChildren(...found.map(datasetRow));
    $('datasets-list').scrollTop = 0;
    sayDatasets(found.length ? '' : 'Nothing found.');
  } catch (err) { if (mine === datasetAsked) sayDatasets(message(err)); }
}

$('datasets-form').onsubmit = (e) => {
  e.preventDefault();
  if (datasetBusy) return;
  const text = $('datasets-text').value.trim();
  const site = $('datasets-from').value;
  // A link, or a name with its owner, is the dataset itself.
  if (/^https?:\/\/|^(?:www\.)?(?:hf|huggingface|github|kaggle)\.com?\/|^(?:github|kaggle):/i.test(text)) lookInside(text);
  else if (/^[\w.-]+\/[\w.-]+$/.test(text)) lookInside(site === 'hf' ? text : `${site}:${text}`);
  else searchDatasets();
};
$('datasets-from').onchange = searchDatasets;
$('teach-datasets').onclick = () => {
  if (!datasetBusy && !datasetInside && !datasetFound.length) sayDatasets(DATASET_HINT);
  $('datasets').showModal();
  $('datasets-text').focus();
  showMyDatasets();
};
$('datasets-page').onclick = () => api.datasetPage($('datasets-from').value);
$('datasets-cancel').onclick = () => api.datasetCancel();
$('datasets-close').onclick = () => $('datasets').close();

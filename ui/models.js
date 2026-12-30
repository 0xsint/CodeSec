'use strict';
// The window that searches Ollama and Hugging Face for a model, for the chat and for Vix. Only the C# version has it.
// Uses names from app.js.
let modelFor = 'chat'; // who gets the one that is chosen: 'chat' or 'vix'
let modelSearching = 0;

const sayModels = (text) => { $('models-state').textContent = text; };
/** Roughly how much memory a model takes in the usual size (Q4), in GB. */
const modelGb = (billions) => billions * 0.65 + 0.7;
/** The billions of parameters in a size such as "7b", "270m", "e4b" or "8x7b"; 0 if it does not say. */
function billionsOf(tag) {
  const m = /^(?:(\d+)x)?e?(\d+(?:\.\d+)?)([bm])$/.exec(tag);
  return m ? (Number(m[1]) || 1) * Number(m[2]) / (m[3] === 'm' ? 1000 : 1) : 0;
}

function modelRow(m, memory) {
  const row = el('div', 'model-row');
  const info = el('div');
  info.append(el('strong', '', m.name));
  const about = el('small', '', m.about);
  const fits = el('small');
  info.append(about, fits);
  let size = null;
  if (m.tags.length) {
    size = el('select'); size.setAttribute('aria-label', `Size of ${m.name}`);
    size.append(...m.tags.map((t) => new Option(t, t)));
    // The biggest that is comfortable here, rather than the first. Beyond some 7 GB, few graphics cards hold all of it.
    const good = m.tags.filter((t) => billionsOf(t) && modelGb(billionsOf(t)) < Math.min(memory / 2, 7));
    if (good.length) size.value = good.reduce((a, b) => (billionsOf(b) > billionsOf(a) ? b : a));
  }
  const showFit = () => {
    const n = size ? billionsOf(size.value) : m.billions;
    const big = n && modelGb(n) > memory;
    fits.className = big ? 'model-big' : '';
    fits.textContent = [n && `about ${modelGb(n).toFixed(1)} GB${big ? `, too big for this computer's ${memory} GB of memory` : ''}`, m.gated && 'needs your Hugging Face token, and its terms accepted on its page'].filter(Boolean).join(' · ');
  };
  showFit();
  if (size) size.onchange = showFit;
  const get = el('button', '', 'download and use');
  get.type = 'button';
  get.onclick = () => takeModel(size ? `${m.name}:${size.value}` : m.name);
  row.append(info, ...(size ? [size] : []), get);
  return row;
}

/** Closes the window and downloads the model where it was asked for: the progress is shown there. */
function takeModel(name) {
  if ($('model-get').disabled || !$('vix-get-stop').hidden) { sayModels('Another model is still being downloaded.'); return; }
  $('models').close();
  if (modelFor === 'vix') getForVix(name); else getModel(name);
}

async function searchModels() {
  const mine = ++modelSearching;
  sayModels('searching…');
  $('models-list').replaceChildren();
  try {
    const { memory, models } = await api.modelSearch($('models-from').value, $('models-text').value.trim());
    if (mine !== modelSearching) return; // another search was started since
    $('models-list').replaceChildren(...models.map((m) => modelRow(m, memory)));
    sayModels(models.length ? '' : 'Nothing found.');
  } catch (err) { if (mine === modelSearching) sayModels(message(err)); }
}

async function showHfToken() {
  const { there } = await api.hfToken();
  $('hf-token-info').textContent = there ? 'A token is saved, encrypted, on this computer.' : 'Only needed for private models, and those that ask you to accept terms.';
  $('hf-token-remove').hidden = !there;
}
$('hf-token-form').onsubmit = async (e) => {
  e.preventDefault();
  const token = $('hf-token').value.trim();
  if (!token) return;
  $('hf-token-info').textContent = 'checking it…';
  try {
    const { name } = await api.hfToken(token);
    $('hf-token').value = '';
    await showHfToken();
    $('hf-token-info').textContent = `Saved, for ${name}.`;
  } catch (err) { $('hf-token-info').textContent = message(err); }
};
$('hf-token-remove').onclick = async () => {
  try { await api.hfToken(''); await showHfToken(); } catch (err) { $('hf-token-info').textContent = message(err); }
};

function openModels(who) {
  modelFor = who;
  $('models-title').textContent = who === 'vix' ? 'Choose a model for Vix' : 'Get a model';
  $('models-hint').hidden = who !== 'vix';
  sayModels('Search by name, or leave it empty for the popular ones. The search goes to the site you choose; the model runs on this computer.');
  $('models-list').replaceChildren();
  showHfToken().catch(() => { /* saving one says what is wrong */ });
  $('models').showModal();
  $('models-text').focus();
}
$('models-form').onsubmit = (e) => {
  e.preventDefault();
  const text = $('models-text').value.trim();
  // A link, or a name with its size, is the model itself.
  if (/^https?:\/\/|^(?:hf|huggingface)\.co\/|^ollama\s|^[\w.-]+(?:\/[\w.-]+)?:[\w.-]+$/i.test(text)) takeModel(text); else searchModels();
};
$('models-from').onchange = searchModels;
$('models-page').onclick = () => api.modelBrowse($('models-from').value);
$('models-close').onclick = () => $('models').close();
$('own-model-search').onclick = () => openModels('chat');

/* ---- teaching Vix: the same training data as in the chat tab ---- */
async function showTaught(status = api.trainingStatus()) {
  try {
    const { files, datasets = [], count } = await status;
    const bad = files.filter((f) => f.problem);
    $('teach-info').textContent = [`${count} ${count === 1 ? 'entry' : 'entries'}${files.length ? `, also from ${files.length - bad.length} file(s)` : ''}${datasets.length ? `, ${datasets.reduce((n, d) => n + d.entries, 0)} of them from ${datasets.length} dataset(s)` : ''}`, ...bad.map((f) => `${f.name} not used: ${f.problem}`)].join(' · ');
  } catch (err) { $('teach-info').textContent = message(err); }
}
$('vix-teach').onclick = async () => {
  $('teach-info').textContent = '';
  try { $('teach-text').value = await api.trainingTextGet(); } catch (err) { $('vix-status').textContent = message(err); return; }
  $('teach').showModal();
  showTaught();
};
$('teach-save').onclick = async () => {
  try {
    await api.trainingTextSet($('teach-text').value);
    if (!$('win-chat').hidden) loadTrainingText();
    await showTaught();
    $('teach-info').textContent = `Saved. ${$('teach-info').textContent}`;
  } catch (err) { $('teach-info').textContent = message(err); }
};
$('teach-folder').onclick = () => showTaught(api.trainingOpen());
$('teach-close').onclick = () => $('teach').close();

'use strict';
// Opening somebody else's shared project in this CodeSec (joined.js). A codesec:// link only gets
// as far as the question here. Uses names from app.js.
let joinBusy = false;

/** Whose computer it leads to, as a link hides that well. */
function showJoinFrom() {
  let text = $('join-link').value.trim();
  let host = '';
  try {
    if (/^codesec:/i.test(text)) text = new URL(text).searchParams.get('link');
    host = new URL(text).host;
  } catch { /* still typing */ }
  $('join-from').textContent = host ? `From ${host}` : 'Paste the link you were given.';
}
function askToJoin({ link = '' } = {}) {
  if (joinBusy) return;
  $('join-link').value = link;
  $('join-name').value = settings.collab.name;
  showJoinFrom();
  $('join-state').textContent = '';
  if (!$('join').open) $('join').showModal();
  (!link ? $('join-link') : !$('join-name').value ? $('join-name') : $('join-go')).focus();
}
$('join-link').oninput = showJoinFrom;
$('join-open').onclick = () => askToJoin();

$('join-form').onsubmit = async (e) => {
  e.preventDefault();
  if (joinBusy) return;
  const fields = ['join-go', 'join-link', 'join-name'];
  joinBusy = true;
  for (const id of fields) $(id).disabled = true;
  try {
    await api.joinStart($('join-link').value, $('join-name').value);
    settings.collab.name = $('join-name').value.trim();
    $('join').close();
    if (!$('win-cloud').hidden) loadCloud();
  } catch (err) { $('join-state').textContent = message(err); } finally {
    joinBusy = false;
    for (const id of fields) $(id).disabled = false;
  }
};
$('join-no').onclick = () => { if (joinBusy) api.joinCancel(); else $('join').close(); };
$('join').oncancel = (e) => { if (joinBusy) { e.preventDefault(); api.joinCancel(); } };
api.onJoinState(({ text }) => { $('join-state').textContent = text; });
api.onJoinEnded(() => { if (!$('win-cloud').hidden) loadCloud(); });

/** The Cloud tab while in somebody else's project. */
function renderJoined(body, { host, readOnly, ended, folder }) {
  const leave = el('button', '', 'leave');
  leave.onclick = async () => { await api.joinLeave(); loadCloud(); };
  body.append(el('p', '', ended ? 'The share has ended.' : `You are in a project shared from ${host}. ${readOnly ? 'It is read-only for you.' : 'You can edit it, and what you save is saved there too.'}`),
    el('p', 'tokens', `Your copy is in ${folder}. It is deleted when you leave or open something else, unless it has files that are not at the host.`), leave);
}

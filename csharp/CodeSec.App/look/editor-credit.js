'use strict';
// Who made CodeSec, in the empty middle of VS Code's status bar. The bar is there only once the workbench is.
(() => {
  const add = () => {
    const left = document.querySelector('.part.statusbar > .left-items');
    if (!left) return false;
    const credit = document.createElement('div');
    credit.id = 'credit';
    credit.title = 'CodeSec \u2661 made by Demoness Vixen';
    const avatar = document.createElement('img');
    avatar.src = 'look/creator.png';
    avatar.alt = '';
    const text = document.createElement('span');
    text.textContent = 'Created By Demoness Vixen';
    const outlined = document.createElement('b'); // see editor.css
    outlined.dataset.text = text.textContent;
    outlined.append(text);
    const line = document.createElement('div');
    line.append(avatar, outlined);
    credit.append(line);
    left.after(credit);
    return true;
  };
  const watch = new MutationObserver(() => { if (add()) watch.disconnect(); });
  watch.observe(document.documentElement, { childList: true, subtree: true });
})();

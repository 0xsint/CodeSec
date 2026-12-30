'use strict';
// Light, dark, or a colour theme from VS Code. The main process tells Chromium whether the
// app is light or dark, so style.css switches by itself (prefers-color-scheme); a VS Code
// theme then replaces its colours. The editor and the terminals draw their own; this is
// where they learn which to use, also when it changes while they are open.
const lightQuery = matchMedia('(prefers-color-scheme: light)');
const themeListeners = [];
let uiTheme = null; // what themeColors.uiColors() made of the VS Code theme in use
const isLight = () => (uiTheme ? uiTheme.light : lightQuery.matches);
lightQuery.addEventListener('change', () => themeListeners.forEach((fn) => fn()));

/** Colours the whole window after a VS Code theme, { uiTheme, colors }, or with null as CodeSec's own. */
function setUiTheme(theme) {
  const { style } = document.documentElement;
  if (uiTheme) for (const name of Object.keys(uiTheme.vars)) style.removeProperty(`--${name}`);
  uiTheme = theme ? themeColors.uiColors(theme) : null;
  if (uiTheme) for (const [name, value] of Object.entries(uiTheme.vars)) style.setProperty(`--${name}`, value);
  themeListeners.forEach((fn) => fn());
}

const cssColour = (name) => getComputedStyle(document.documentElement).getPropertyValue(`--${name}`).trim();
const termDark = () => ({ background: cssColour('bg'), foreground: cssColour('text') });
const TERM_LIGHT = {
  background: '#ffffff', foreground: '#1f2737', cursor: '#1f2737', cursorAccent: '#ffffff', selectionBackground: '#b9d2f7',
  black: '#1f2737', red: '#c3203f', green: '#1a7431', yellow: '#7d5c00', blue: '#1560b8', magenta: '#8a3ab9', cyan: '#0b7a72', white: '#56617a',
  brightBlack: '#626d85', brightRed: '#d3304f', brightGreen: '#1f8339', brightYellow: '#8a6600', brightBlue: '#1d6fd0', brightMagenta: '#9a47cb', brightCyan: '#0d837b', brightWhite: '#333d52',
};
/** Gives an xterm.js terminal the right colours, now and when they change. */
function themeTerminal(term) {
  const apply = () => {
    term.options.theme = { ...(isLight() ? TERM_LIGHT : termDark()), ...(uiTheme && uiTheme.terminal) };
    term.options.minimumContrastRatio = isLight() || uiTheme ? 4.5 : 1; // programs often pick colours meant for a dark screen
  };
  apply();
  themeListeners.push(apply);
}

/** Copies what gets selected in an xterm.js terminal, so that Ctrl+C is free to stop what runs in it. */
function copySelection(term) {
  term.onSelectionChange(() => { if (term.hasSelection()) navigator.clipboard.writeText(term.getSelection()).catch(() => { /* the window is not in front */ }); });
}

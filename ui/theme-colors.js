'use strict';
// Turns a VS Code colour theme into the colours of CodeSec's whole interface (the variables
// at the top of style.css). A theme rarely names them all, and some name colours that do not
// go together here, so what is missing is mixed from the theme's own background and text,
// and text that would be hard to read is moved towards white or black until it is not.
(function (root) {
  const parse = (v) => { // [r, g, b, alpha]
    const m = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(typeof v === 'string' ? v.trim() : '');
    if (!m) return null;
    const h = m[1].length < 6 ? [...m[1]].map((c) => c + c).join('') : m[1];
    return [0, 2, 4, 6].map((i) => (i < h.length ? parseInt(h.slice(i, i + 2), 16) : 255)).map((n, i) => (i === 3 ? n / 255 : n));
  };
  const hex = (c) => `#${c.slice(0, 3).map((n) => Math.round(n).toString(16).padStart(2, '0')).join('')}`;
  /** `part` of b in a. */
  const mix = (a, b, part) => { const [x, y] = [parse(a), parse(b)]; return hex(x.map((n, i) => n + (y[i] - n) * part)); };
  const luminance = (c) => parse(c).slice(0, 3).map((n) => n / 255).map((n) => (n <= 0.03928 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4)).reduce((sum, n, i) => sum + n * [0.2126, 0.7152, 0.0722][i], 0);
  const contrast = (a, b) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

  const ANSI = ['Black', 'Red', 'Green', 'Yellow', 'Blue', 'Magenta', 'Cyan', 'White'];
  const USUAL = { // for what a theme does not say
    dark: { accent: '#39d6c9', blue: '#4fa8ff', yellow: '#f0cf4c', red: '#ff5d7e', green: '#74e08a' },
    light: { accent: '#0b7a72', blue: '#1560b8', yellow: '#7d5c00', red: '#c3203f', green: '#1a7431' },
  };

  /** Whether a theme is a light one: by its background if it has one, else by what it says it is. */
  function isLightTheme(theme) {
    const bg = parse((theme.colors || {})['editor.background']);
    return bg ? luminance(hex(bg)) > 0.3 : /^(vs|hc-light)$/.test(theme.uiTheme || '');
  }

  /** `theme` is { uiTheme, colors }. Returns { light, vars, terminal }. */
  function uiColors(theme) {
    const colors = theme.colors || {};
    const light = isLightTheme(theme);
    const usual = USUAL[light ? 'light' : 'dark'];
    const end = light ? '#000000' : '#ffffff';
    const solid = parse(colors['editor.background']);
    const bg = solid ? hex(solid) : light ? '#ffffff' : '#1e1e1e'; // Monaco's own
    /** The first of these the theme has; a see-through colour as it looks on the background. */
    const pick = (...names) => {
      for (const name of names) { const c = parse(colors[name]); if (c && c[3] > 0) return mix(bg, hex(c), c[3]); }
      return null;
    };
    const readable = (color, on, least = 4.5) => {
      let c = color;
      for (let i = 0; i < 20 && on.some((b) => contrast(c, b) < least); i++) c = mix(c, end, 0.12);
      return c;
    };

    const text = readable(pick('editor.foreground', 'foreground') || (light ? '#1f2737' : '#d4d4d4'), [bg], 7);
    /** A background other than the main one: it has to be told apart from it, yet carry the same text. */
    const surface = (color, part, apart = 1.05) => (color && contrast(color, bg) >= apart && contrast(color, text) >= 5.5 ? color : mix(bg, text, part));
    const v = { bg };
    v.deep = surface(pick('textCodeBlock.background', 'terminal.background', 'panel.background', 'sideBar.background'), 0.03, 1);
    v.raised = surface(pick('input.background', 'editorWidget.background', 'sideBar.background', 'tab.inactiveBackground'), 0.07);
    v['raised-hover'] = surface(pick('list.hoverBackground', 'toolbar.hoverBackground'), 0.12, 1.1);
    v.float = surface(pick('quickInput.background', 'editorWidget.background', 'menu.background'), 0.04, 1);

    const on = [v.bg, v.deep, v.raised, v['raised-hover'], v.float];
    const tint = (color) => readable(color, on);
    const accent = pick('textLink.foreground', 'activityBarBadge.background', 'progressBar.background', 'focusBorder', 'terminal.ansiCyan') || usual.accent;
    const yellow = pick('editorWarning.foreground', 'terminal.ansiYellow', 'list.warningForeground') || usual.yellow;
    const red = pick('editorError.foreground', 'errorForeground', 'terminal.ansiRed') || usual.red;
    const green = pick('terminal.ansiGreen', 'testing.iconPassed', 'gitDecoration.addedResourceForeground', 'gitDecoration.untrackedResourceForeground') || usual.green;
    const orange = mix(red, yellow, 0.5);

    v.text = tint(text);
    v.strong = tint(mix(text, end, 0.35));
    const apart = (color, part) => (color && contrast(color, bg) >= 1.15 ? color : mix(bg, text, part));
    v.line = apart(pick('contrastBorder', 'panel.border', 'sideBar.border', 'editorGroup.border', 'tab.border'), 0.16);
    v.edge = apart(pick('contrastBorder', 'input.border', 'dropdown.border', 'widget.border'), 0.26);
    // These two are also behind text.
    v.selected = pick('list.activeSelectionBackground', 'quickInputList.focusBackground', 'editor.selectionBackground') || mix(bg, accent, 0.25);
    for (const name of ['selected', 'edge']) for (let i = 0; i < 20 && contrast(v.strong, v[name]) < 4.5; i++) v[name] = mix(v[name], bg, 0.15);

    v.soft = tint(mix(text, bg, 0.08));
    v.log = tint(mix(text, bg, 0.2));
    v.tab = tint(pick('tab.inactiveForeground') || mix(text, bg, 0.3));
    v.muted = tint(pick('descriptionForeground') || mix(text, bg, 0.35));
    v.faint = readable(mix(text, bg, 0.5), on, 3.5);
    v.accent = tint(accent);
    v['accent-soft'] = tint(mix(accent, text, 0.4));
    v.blue = tint(pick('editorInfo.foreground', 'terminal.ansiBlue') || usual.blue);
    v.yellow = tint(yellow);
    v.red = tint(red);
    v.orange = tint(orange);
    v.green = tint(green);
    v.danger = tint(mix(red, text, 0.2));
    v['ask-bg'] = mix(bg, yellow, 0.08);
    v['card-bg'] = mix(bg, orange, 0.08);
    v['card-line'] = mix(bg, orange, 0.35);
    v['card-text'] = readable(orange, [v['card-bg']]);
    v['alert-bg'] = mix(bg, red, 0.12);
    v['alert-line'] = mix(bg, red, 0.4);
    v['alert-text'] = readable(mix(red, text, 0.4), [v['alert-bg']]);
    v['fix-line'] = mix(bg, green, 0.4);
    v['fuzz-line'] = mix(bg, yellow, 0.4);
    v['cur-line'] = `${hex(parse(yellow))}33`;

    // The status bar has the theme's own; its text may have to go either way.
    const barText = pick('statusBar.foreground') || text;
    v.bar = pick('statusBar.background') || mix(bg, accent, 0.3);
    v['bar-text'] = contrast(barText, v.bar) >= 4.5 ? barText : contrast('#ffffff', v.bar) > contrast('#000000', v.bar) ? '#ffffff' : '#000000';
    v['bar-on'] = v.bar;
    v['bar-badge'] = v.bar;

    const terminalBg = v.bg;
    const terminal = { background: terminalBg, foreground: v.text, cursor: v.text, cursorAccent: terminalBg, selectionBackground: v.selected };
    for (const name of ANSI) {
      for (const [key, from] of [[name.toLowerCase(), `terminal.ansi${name}`], [`bright${name}`, `terminal.ansiBright${name}`]]) { const c = pick(from); if (c) terminal[key] = c; }
    }
    return { light, vars: v, terminal };
  }

  const api = { uiColors, isLightTheme, contrast };
  if (typeof module !== 'undefined') module.exports = api; else root.themeColors = api;
}(typeof window === 'undefined' ? null : window));

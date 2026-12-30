// CodeSec's own screens in VS Code's activity bar. Their contents stay in the app's page, which
// may read and write files and talk to the AI: extensions draw in this frame and must not get
// at that. A view here is an empty box; the app is told where the box is and lays its screen
// over it, leaving out the places where one of VS Code's menus or dialogs is on top.
// Vix is on the right side, all others are on the left.
import { registerCustomView, ViewContainerLocation } from '@codingame/monaco-vscode-views-service-override'

const icon = (body) => `data:image/svg+xml;base64,${btoa(`<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#000" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`)}`
export const SCREENS = [
  { id: 'findings', name: 'Security', icon: icon('<path d="M12 3 5 5.6v5.6c0 4.4 2.9 7.8 7 9.8 4.1-2 7-5.4 7-9.8V5.6z"/><path d="m9 11.8 2.2 2.2L15.2 10"/>') },
  { id: 'map', name: 'Project map', icon: icon('<rect x="9" y="3.5" width="6" height="5" rx="1"/><rect x="3" y="15.5" width="6" height="5" rx="1"/><rect x="15" y="15.5" width="6" height="5" rx="1"/><path d="M12 8.5V12M6 15.5V12h12v3.5"/>') },
  { id: 'deps', name: 'Dependencies', icon: icon('<path d="m12 3 8 4.3v9.4L12 21l-8-4.3V7.3z"/><path d="m4 7.3 8 4.4 8-4.4M12 11.7V21"/>') },
  { id: 'git', name: 'Git and GitHub', icon: icon('<circle cx="6" cy="5.5" r="2"/><circle cx="6" cy="18.5" r="2"/><circle cx="18" cy="7.5" r="2"/><path d="M6 7.5v9M18 9.5c0 4-12 2-12 7"/>') },
  { id: 'cloud', name: 'Cloud', icon: icon('<circle cx="9" cy="8.5" r="3.2"/><path d="M3 19.5c0-3.3 2.7-5.5 6-5.5s6 2.2 6 5.5"/><path d="M18 8v6M15 11h6"/>') },
  { id: 'chat', name: 'Chat', ai: true, icon: icon('<path d="M4 5h16v11H11l-4.5 4v-4H4z"/><path d="M8 9h8M8 12h5"/>') },
  { id: 'claude', name: 'Claude', ai: true, icon: icon('<path d="M12 3.5v17M3.5 12h17M6 6l12 12M18 6 6 18"/>') },
  { id: 'generate', name: 'Generate', ai: true, icon: icon('<path d="m8 8-4 4 4 4M16 8l4 4-4 4M13.5 5.5l-3 13"/>') },
  { id: 'vixcode', name: 'VixCode', icon: icon('<path d="M7 18.5a4.5 4.5 0 0 1-.4-9A6 6 0 0 1 18 10.6a4 4 0 0 1-.6 7.9z"/><path d="m9.5 11.5 2.5 4 2.5-4"/>') },
  { id: 'integrations', name: 'Integrations', ai: true, icon: icon('<path d="M9 3.5V8M15 3.5V8M6.5 8h11v3.5a5.5 5.5 0 0 1-11 0zM12 17v3.5"/>') },
  { id: 'vix', name: 'Vix', ai: true, right: true, icon: icon('<path d="M5 5l7 14 7-14"/><circle cx="12" cy="7" r="1.6"/>') },
  { id: 'settings', name: 'CodeSec settings', icon: icon('<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>') },
]

const boxes = new Map() // id -> the empty box of that view
const shown = new Map() // id -> what takes the view away again

/** Puts the screens in the bars; those that use AI only if it is on, and Vix only if she is not hidden. hide: those the app has elsewhere. */
export function setScreens({ ai, vix, hide = [] }) {
  SCREENS.forEach((s, i) => {
    const want = (ai || !s.ai) && (vix || s.id !== 'vix') && !hide.includes(s.id)
    if (want && !shown.has(s.id)) {
      shown.set(s.id, registerCustomView({
        id: `codesec.${s.id}`, name: s.name, icon: s.icon, order: 20 + i, location: s.right ? ViewContainerLocation.AuxiliaryBar : ViewContainerLocation.Sidebar,
        renderBody(container) {
          const box = document.createElement('div')
          box.className = 'codesec-box'
          container.append(box)
          boxes.set(s.id, box)
          return { dispose() { if (boxes.get(s.id) === box) boxes.delete(s.id) } }
        },
      }))
    } else if (!want && shown.has(s.id)) { shown.get(s.id).dispose(); shown.delete(s.id) }
  })
}

const ON_TOP = '.monaco-dialog-box, .quick-input-widget, .context-view, .monaco-menu-container, .menubar-menu-items-holder, .notification-toast-container, .notifications-center, .workbench-hover-container'
const rect = (node) => { const r = node.getBoundingClientRect(); return [r.left, r.top, r.width, r.height].map(Math.round) }
const visible = ([x, y, w, h]) => w > 4 && h > 4 && x < innerWidth && y < innerHeight && x + w > 0 && y + h > 0

/** Tells the app whenever a view opens, closes, moves, or gets something in front of it. */
export function watchScreens(tell, onKind) {
  let last = ''
  let wide = null
  const look = () => {
    const views = [...boxes].filter(([, b]) => b.isConnected && b.checkVisibility()).map(([id, b]) => ({ id, at: rect(b) })).filter((v) => visible(v.at))
    const isWide = views.some((v) => v.id !== 'vix')
    if (isWide !== wide) { wide = isWide; onKind(wide) }
    const holes = views.length ? [...document.querySelectorAll(ON_TOP)].filter((n) => n.checkVisibility({ visibilityProperty: true, opacityProperty: true })).map(rect).filter(visible) : []
    const now = { views, holes, modal: !!document.querySelector('.monaco-dialog-modal-block') }
    const text = JSON.stringify(now)
    if (text !== last) { last = text; tell(now) }
    requestAnimationFrame(look)
  }
  look()
}

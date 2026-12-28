// The sizes of the side bar, the panel and the right-hand bar, which can be dragged.
const store = (key, value) => { try { if (value === undefined) return Number(localStorage.getItem(key)) || null; localStorage.setItem(key, value) } catch { /* not remembered */ } return null }
const $ = (id) => document.getElementById(id)

const areas = {
  sidebar: { usual: 300, least: 170, axis: 'x', sign: 1 },
  auxiliary: { usual: 360, least: 170, axis: 'x', sign: -1 },
  panel: { usual: 230, least: 90, axis: 'y', sign: -1 },
}
let sidebarKey = 'sidebar' // CodeSec's screens hold more than a list of files, so they have a width of their own
const usual = (id) => (id === 'sidebar' && sidebarKey === 'screens' ? 470 : areas[id].usual)
const keyOf = (id) => `size-${id === 'sidebar' ? sidebarKey : id}`

function apply(id, size) {
  const { axis, least } = areas[id]
  const other = axis === 'x' ? $(id === 'sidebar' ? 'auxiliary' : 'sidebar').offsetWidth : 0 // the code keeps some room between both
  const most = Math.max(least, axis === 'x' ? innerWidth - other - 360 : innerHeight - 160)
  $(id).style[axis === 'x' ? 'width' : 'height'] = `${Math.min(most, Math.max(least, size))}px`
}
const restore = (id) => apply(id, store(keyOf(id)) || usual(id))

export function useScreenWidth(on) { sidebarKey = on ? 'screens' : 'sidebar'; restore('sidebar') }

/** A bar was shown or hidden, so the others may have more or less room. */
export const fitLayout = () => Object.keys(areas).forEach(restore)

export function startLayout() {
  for (const [id, { axis, sign }] of Object.entries(areas)) {
    restore(id)
    const sash = $(`${id}-sash`)
    sash.onpointerdown = (e) => {
      sash.setPointerCapture(e.pointerId)
      const from = axis === 'x' ? e.clientX : e.clientY
      const size = axis === 'x' ? $(id).offsetWidth : $(id).offsetHeight
      sash.onpointermove = (m) => apply(id, size + sign * ((axis === 'x' ? m.clientX : m.clientY) - from))
      sash.onpointerup = sash.onpointercancel = () => { sash.onpointermove = sash.onpointerup = sash.onpointercancel = null; store(keyOf(id), axis === 'x' ? $(id).offsetWidth : $(id).offsetHeight) }
    }
    sash.ondblclick = () => { apply(id, usual(id)); store(keyOf(id), usual(id)) }
  }
  addEventListener('resize', fitLayout)
}

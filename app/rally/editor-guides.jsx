import { useLayoutEffect, useRef } from 'react'

// Shift only the lane labels in CSS pixels so model coordinates, shot tracks,
// and the aiming hit surface remain invariant.
function collectObstacles(plane) {
  const pins = Array.from(plane.querySelectorAll('.tt-pin > span, .tt-pin i, .tt-arrow, .tt-map circle'), node => {
    const r = node.getBoundingClientRect()
    if (node.tagName !== 'SPAN') return r
    // Reserve the final focused diameter during entry scale animation.
    const x = r.left + r.width / 2
    const y = r.top + r.height / 2
    return { left: x - 14, top: y - 14, right: x + 14, bottom: y + 14 }
  })
  const segments = []
  for (const path of plane.querySelectorAll('.tt-path, .tt-extension')) {
    const m = path.getScreenCTM()
    if (!m) continue
    let prev = null
    for (const { x, y } of path.points) {
      const point = { x: x * m.a + y * m.c + m.e, y: x * m.b + y * m.d + m.f }
      if (prev) segments.push([prev, point])
      prev = point
    }
  }
  return { pins, segments, field: plane.closest('.rally-court-stage')?.getBoundingClientRect() }
}

function intersects(a, b, left, right, top, bottom) {
  if (Math.max(a.x, b.x) < left || Math.min(a.x, b.x) > right || Math.max(a.y, b.y) < top || Math.min(a.y, b.y) > bottom) {
    return false
  }
  if (a.x === b.x || a.y === b.y) return true
  const t0 = (left - a.x) / (b.x - a.x)
  const t1 = (right - a.x) / (b.x - a.x)
  const u0 = (top - a.y) / (b.y - a.y)
  const u1 = (bottom - a.y) / (b.y - a.y)
  return Math.max(0, Math.min(t0, t1), Math.min(u0, u1)) <= Math.min(1, Math.max(t0, t1), Math.max(u0, u1))
}

function placeLabel(label, row, bounds, rightSide, { pins, segments, field }) {
  const { width, height } = label.getBoundingClientRect()
  const rowHeight = bounds.height / 3
  const center = bounds.top + (row + 0.5) * rowHeight
  const extent = Math.max(0, (rowHeight - height) / 2 - 5)
  const base = rightSide ? bounds.right - width - 9 : bounds.left + 9
  const step = Math.min(16, extent)
  const maxInset = Math.max(0, Math.min(bounds.width * 0.4 - width - 9, 84))
  const offsets = [0, 6, 12, 20, 28, 38, 48, 60, 72, 84].filter(x => x <= maxInset)
  const gutter = field && (rightSide ? field.right - bounds.right : bounds.left - field.left)
  if (gutter >= width + 12) offsets.push(-width - 14)
  let best
  for (const x of offsets) {
    const choices = [0, -step, step, -extent, extent, -extent * 0.7, extent * 0.7, -extent * 0.38, extent * 0.38]
    if (x < 0) choices.push(-rowHeight * 0.45, rowHeight * 0.45)
    for (const y of choices) {
      const left = base + (rightSide ? -x : x) - 3
      const top = center + y - height / 2 - 3
      const right = left + width + 6
      const bottom = top + height + 6
      let cost = (x < 0 ? 175 : x * 1.45) + Math.abs(y)
      if (best && cost >= best.cost) continue
      if (pins.some(r => r.left < right && r.right > left && r.top < bottom && r.bottom > top)) cost += 10000
      if (segments.some(([a, b]) => intersects(a, b, left - 1, right + 1, top - 1, bottom + 1))) cost += 1000
      if (!cost) return [0, 0, false]
      if (!best || cost < best.cost) best = { cost, offset: [rightSide ? -x : x, y, x < 0] }
    }
  }
  return best.offset
}

function alignLabels(plane) {
  const labels = Array.from(plane.querySelectorAll('.tt-lanes span'))
  if (!labels.length) return
  const bounds = plane.getBoundingClientRect()
  if (!bounds.width || !bounds.height) return
  const obstacles = collectObstacles(plane)
  const adjustments = labels.map((label, i) =>
    placeLabel(label, i % 3, bounds, label.parentNode.classList.contains('opponent'), obstacles),
  )
  labels.forEach((label, i) => {
    const [x, y, outside] = adjustments[i]
    label.toggleAttribute('data-gutter', Boolean(outside))
    label.style.setProperty('--lane-x', `${x}px`)
    label.style.setProperty('--lane-y', `${y}px`)
  })
}

export function useEditorGuides(enabled, draft, index, results, preview, stance) {
  const container = useRef(null)
  useLayoutEffect(() => {
    if (!enabled) return
    const plane = container.current?.querySelector('.tt-plane')
    if (!plane) return
    alignLabels(plane)
    let w = plane.clientWidth
    let h = plane.clientHeight
    const observer = new ResizeObserver(() => {
      if (plane.clientWidth === w && plane.clientHeight === h) return
      w = plane.clientWidth
      h = plane.clientHeight
      alignLabels(plane)
    })
    observer.observe(plane)
    const shifted = new MutationObserver(() => alignLabels(plane))
    const pins = plane.querySelector('.tt-flight-pins')
    if (pins) shifted.observe(pins, { subtree: true, attributes: true, attributeFilter: ['style'] })
    return () => {
      observer.disconnect()
      shifted.disconnect()
    }
  }, [enabled, draft, index, results, preview, stance])
  return container
}

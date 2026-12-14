import { COURT } from '../../lib/table-tennis/physics.mjs'

const width = COURT.halfLength * 200
const height = COURT.halfWidth * 200

// Keep a single centimetre scale across the end and side lines.
export function projectWorld(p) {
  return [width / 2 + p[1] * 100, height / 2 + p[0] * 100]
}

// Fixed editing viewport includes the 25 cm serve plus its marker.
// Details expand only the edges that need room, before rotating for portrait.
export function flightInsets(paths, portrait) {
  let left = 29, right = 29, top = 24, bottom = 24
  for (const path of paths) {
    for (const [x, y] of path || []) {
      left = Math.max(left, 5 - x)
      right = Math.max(right, x - width + 5)
      top = Math.max(top, 5 - y)
      bottom = Math.max(bottom, y - height + 5)
    }
  }
  const total = portrait ? height + top + bottom : width + left + right
  const edges = portrait ? [right, bottom, left, top] : [top, right, bottom, left]
  return { left, top, right, bottom, padding: edges.map(n => n / total * 100 + '%').join(' ') }
}

// Intersect the actual segment with the viewport, leaving room for the arrowhead.
export function clipRebound(points, box) {
  if (!points?.length) return { points }
  for (let i = 1; i < points.length; i++) {
    const [x, y] = points[i - 1]
    const dx = points[i][0] - x, dy = points[i][1] - y
    const tx = dx ? ((dx > 0 ? width + box.right - 4 : 4 - box.left) - x) / dx : Infinity
    const ty = dy ? ((dy > 0 ? height + box.bottom - 4 : 4 - box.top) - y) / dy : Infinity
    const t = Math.min(tx, ty)
    if (t < 1) return { points: [...points.slice(0, i), [x + t * dx, y + t * dy]], clipped: true }
  }
  return { points, clipped: false }
}

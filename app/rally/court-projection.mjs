import { COURT } from '../../lib/table-tennis/physics.mjs'

const width = COURT.halfLength * 200
const height = COURT.halfWidth * 200

// Keep a single centimetre scale across the end and side lines.
export function projectWorld(p) {
  return [width / 2 + p[1] * 100, height / 2 + p[0] * 100]
}

// Fixed editing viewport includes the 25 cm serve plus its marker.
// Details expand only the edges that need room, before rotating for portrait.
export function flightInsets(paths, portrait, side = 'full') {
  // The close-up ends at the net. Leave 9 cm around the three outer edges for exit arrows.
  if (side !== 'full') {
    return { left: side === 'me' ? 9 : 0, right: side === 'opponent' ? 9 : 0, top: 9, bottom: 9 }
  }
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

// Keep original indices for the shot numbers, tracks and landing pins.
export function courtLayers({ editing, active, aiming, placed, stance, overview }) {
  return {
    first: editing && !overview ? Math.max(0, active - 2) : 0,
    guides: stance || overview || (!editing && !aiming) ? 'off' : placed ? 'quiet' : 'ready',
  }
}

// Use the crossing segment's tangent. A fixed sample index can put the arrow
// underneath the net, especially when contact is far behind the end line.
export function directionArrow(path) {
  const start = path[0][0], end = path.at(-1)[0]
  const net = width / 2
  const preferred = start + .62 * (end - start)
  const beforeNet = net - Math.sign(end - start) * 22
  const room = x => Math.abs(x - net) > 12 && x > 10 && x < width - 10 &&
    Math.min(start, end) < x && x < Math.max(start, end)
  const x = room(preferred) ? preferred : room(beforeNet) ? beforeNet : preferred
  for (let i = 1; i < path.length; i++) {
    const [ax, ay] = path[i - 1], [bx, by] = path[i]
    const dx = bx - ax, dy = by - ay
    if (dx === 0 && dy === 0) continue
    const t = dx ? (x - ax) / dx : .62
    if (t >= 0 && t <= 1) return { x: ax + t * dx, y: ay + t * dy, angle: Math.atan2(dy, dx) * 180 / Math.PI }
  }
  return null
}

// Only displace labels, never the world coordinates or the hit targets.
export function pinOffsets(points, width, height) {
  const occupied = []
  const offsets = new Map()
  for (const { index, x, y } of points.slice().reverse()) {
    const dx = x < width / 2 ? 1 : -1
    const dy = y < height / 2 ? 1 : -1
    const choices = [[0, 0], [24 * dx, 0], [0, 24 * dy], [-24 * dx, 0], [0, -24 * dy],
      [20 * dx, 20 * dy], [20 * dx, -20 * dy], [-20 * dx, 20 * dy], [-20 * dx, -20 * dy]]
    const offset = choices.find(([u, v]) =>
      (!u || (x + u >= 10 && x + u <= width - 10)) &&
      (!v || (y + v >= 10 && y + v <= height - 10)) &&
      occupied.every(([a, b]) => Math.hypot(x + u - a, y + v - b) >= 22))
    if (!offset) continue
    occupied.push([x + offset[0], y + offset[1]])
    if (offset[0] || offset[1]) offsets.set(index, offset)
  }
  return offsets
}

// Each flight ends at the receiving bounce. Connect it to the NEXT actual
// contact (including an explicit time) before starting the new flight.
// The rebound clock starts at zero, even for a two-bounce serve.
function flightLeg(ball, next) {
  const samples = (ball?.points ?? []).map(state => ({ t: state.t, point: projectWorld(state.p) }))
  if (!ball?.valid || !next?.points?.length || next.contactTime == null) return samples
  for (const state of ball.reboundStates) {
    if (state.t >= next.contactTime - 1e-9) break
    if (state.t > 0) samples.push({ t: ball.flightTime + state.t, point: projectWorld(state.p) })
  }
  samples.push({ t: ball.flightTime + next.contactTime, point: projectWorld(next.points[0].p) })
  return samples
}

export function projectedTracks(results) {
  return results.map((ball, i) => flightLeg(ball, results[i + 1]).map(s => s.point))
}

// The last rebound may be clipped at the edge of a small card. Interpolate
// the time in that last segment, never rescale the earlier flight times.
export function rallyTimeline(results, tail = [], projectedTail = tail.map(s => projectWorld(s.p))) {
  const frames = []
  const push = (t, point) => {
    if (!frames.length || t > frames.at(-1).t + 1e-9) frames.push({ t, point })
  }
  for (const [i, ball] of results.entries()) {
    const start = frames.at(-1)?.t ?? 0
    for (const sample of flightLeg(ball, results[i + 1])) push(start + sample.t, sample.point)
    if (!ball?.valid) return frames
  }
  const bounce = frames.at(-1)?.t ?? 0
  for (let i = 1; i < projectedTail.length; i++) {
    const point = projectedTail[i]
    let t = tail[i].t
    if (i === projectedTail.length - 1) {
      const [x, y] = projectedTail[i - 1]
      const [endX, endY] = projectWorld(tail[i].p)
      const full = Math.hypot(endX - x, endY - y)
      const fraction = full ? Math.min(1, Math.hypot(point[0] - x, point[1] - y) / full) : 1
      t = tail[i - 1].t + (t - tail[i - 1].t) * fraction
    }
    push(bounce + t, point)
  }
  return frames
}

export function replayPosition(frames, t) {
  if (!frames.length) return null
  if (t <= frames[0].t) return frames[0].point
  if (t >= frames.at(-1).t) return frames.at(-1).point
  let lo = 0, hi = frames.length - 1
  while (hi - lo > 1) {
    const m = Math.floor((lo + hi) / 2)
    if (frames[m].t <= t) lo = m
    else hi = m
  }
  const a = frames[lo], b = frames[hi]
  if (Math.abs(t - a.t) < 1e-9) return a.point
  if (Math.abs(t - b.t) < 1e-9) return b.point
  const f = (t - a.t) / (b.t - a.t)
  return a.point.map((x, i) => x + (b.point[i] - x) * f)
}

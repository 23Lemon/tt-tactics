const clampUnit = n => Math.max(0, Math.min(1, n))

export const NUDGE_STEP = 0.01

// Screen-direction nudge controls stay aligned with what the player sees on screen.
export const NUDGE_DIRECTIONS = Object.freeze([
  { key: 'left', dx: -1, dy: 0, label: '左' },
  { key: 'right', dx: 1, dy: 0, label: '右' },
  { key: 'up', dx: 0, dy: -1, label: '上' },
  { key: 'down', dx: 0, dy: 1, label: '下' },
])

/**
 * Convert half-table screen coordinates (u left->right, v top->bottom) into
 * display percentages relative to the net (0% -> endline 100%) and screen
 * bottom sideline (0% -> top sideline 100%). Handedness does not alter this
 * display conversion because u/v are already in screen space.
 */
export function formatNudgeCoordinates(view) {
  if (!view || !Number.isFinite(view.u) || !Number.isFinite(view.v)) return null
  const u = clampUnit(view.u)
  const v = clampUnit(view.v)
  const fromNet = Math.round(100 * (view.receiver === 'me' ? 1 - u : u))
  const fromBottom = Math.round(100 * (1 - v))
  return {
    fromNet,
    fromBottom,
    netLabel: `距球网 ${fromNet}%`,
    bottomLabel: `距下边线 ${fromBottom}%`,
  }
}

export function stepNudgeTarget(view, dx, dy, step = NUDGE_STEP) {
  return {
    u: clampUnit(view.u + dx * step),
    v: clampUnit(view.v + dy * step),
  }
}

/**
 * Compare two route tails (steps after the shared serve) to locate the first
 * display-level difference. Ranking and grouping continue to come from the model.
 */
export function routeDifference(a, b) {
  const size = Math.max(a.length, b.length)
  for (let i = 0; i < size; i++) {
    const x = a[i]
    const y = b[i]
    if (!x || !y) return { index: i + 1, what: '板数' }
    if (x.tech !== y.tech) return { index: i + 1, what: '技术' }
    if (x.face !== y.face) return { index: i + 1, what: '拍面' }
    if (x.zone !== y.zone || x.point?.depth !== y.point?.depth || x.point?.lateral !== y.point?.lateral) {
      return { index: i + 1, what: '落点设置' }
    }
    if (x.contactTime !== y.contactTime) return { index: i + 1, what: '触球时刻' }
  }
  return null
}

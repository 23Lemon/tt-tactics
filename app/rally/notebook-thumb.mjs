import { other, routineRoutes, shotActor, zoneInfo } from '../../lib/table-tennis/catalog.mjs'
import { COURT, serveOrigin, targetPoint } from '../../lib/table-tennis/physics.mjs'
import { projectWorld } from './court-projection.mjs'

export const THUMB_TABLE_WIDTH = COURT.halfLength * 200
export const THUMB_TABLE_HEIGHT = COURT.halfWidth * 200

const cache = new WeakMap()

function clamp(n, min, max) {
  return Math.max(min, Math.min(max, n))
}

function segmentArrow(from, to) {
  const dx = to[0] - from[0]
  const dy = to[1] - from[1]
  const len = Math.hypot(dx, dy)
  if (len < 12) return null
  const t = 0.62
  return {
    x: from[0] + dx * t,
    y: from[1] + dy * t,
    angle: (Math.atan2(dy, dx) * 180) / Math.PI,
  }
}

function projectLanding(step, receiver, hands) {
  if (!step) return null
  const hasPoint = step.point && Number.isFinite(step.point.lateral) && Number.isFinite(step.point.depth)
  const zone = step.zone && zoneInfo(step.zone) ? step.zone : null
  if (!hasPoint && !zone) return null
  try {
    const world = targetPoint(zone || 'mid-long', receiver, hands, hasPoint ? step.point : undefined)
    const [x, y] = projectWorld(world)
    return [
      clamp(x, 6, THUMB_TABLE_WIDTH - 6),
      clamp(y, 6, THUMB_TABLE_HEIGHT - 6),
    ]
  } catch {
    return null
  }
}

function projectOrigin(serve, mode, hands) {
  if (!serve?.family) return null
  try {
    const server = shotActor(mode, 0)
    const world = serveOrigin(serve, server, hands)
    const [x, y] = projectWorld(world)
    // Clamp slightly inside edge so the serve origin dot stays visible inside the crisp thumbnail frame.
    return [
      clamp(x, 4, THUMB_TABLE_WIDTH - 4),
      clamp(y, 6, THUMB_TABLE_HEIGHT - 6),
    ]
  } catch {
    return null
  }
}

function buildRouteSegments(route, mode, hands, origin) {
  const segments = []
  const landings = []
  let previous = origin
  for (let i = 0; i < route.length; i++) {
    const actor = shotActor(mode, i)
    const receiver = other(actor)
    const to = projectLanding(route[i], receiver, hands)
    if (!to) break
    const from = previous ?? (actor === 'me' ? [8, THUMB_TABLE_HEIGHT / 2] : [THUMB_TABLE_WIDTH - 8, THUMB_TABLE_HEIGHT / 2])
    segments.push({
      boardIndex: i,
      actor,
      from,
      to,
      arrow: segmentArrow(from, to),
    })
    landings.push({
      boardIndex: i,
      actor,
      x: to[0],
      y: to[1],
    })
    previous = to
  }
  return { segments, landings }
}

function segFingerprint(seg) {
  return `${seg.boardIndex}:${seg.actor}:${Math.round(seg.from[0])},${Math.round(seg.from[1])}>${Math.round(seg.to[0])},${Math.round(seg.to[1])}`
}

/**
 * Pure, WeakMap-cached geometric route projection for routine list thumbnails.
 * Runs in O(steps) pure arithmetic with zero RK2 flight integration so 100+ items render smoothly.
 */
export function buildRoutineThumbGeometry(item) {
  if (!item || !Array.isArray(item.steps) || !item.steps.length) {
    return {
      mode: item?.mode ?? 'serve',
      routeCount: 0,
      origin: null,
      primarySegments: [],
      secondarySegments: [],
      landings: [],
    }
  }
  const cached = cache.get(item)
  if (cached) return cached

  const mode = item.mode === 'receive' ? 'receive' : 'serve'
  const hands = {
    mode,
    myHand: item.myHand === 'left' ? 'left' : 'right',
    hand: item.hand === 'left' ? 'left' : 'right',
  }
  const routes = routineRoutes(item.steps)
  const primary = routes[0] ?? []
  const origin = projectOrigin(primary[0], mode, hands)
  const { segments: primarySegments, landings } = buildRouteSegments(primary, mode, hands, origin)

  const seen = new Set(primarySegments.map(segFingerprint))
  const secondarySegments = []
  // Cap secondary ghost lines to keep thumbnails crisp and fast even for 24-route routines.
  const maxAltRoutes = Math.min(routes.length, 6)
  for (let r = 1; r < maxAltRoutes && secondarySegments.length < 4; r++) {
    const alt = buildRouteSegments(routes[r], mode, hands, origin)
    for (const seg of alt.segments) {
      const fp = segFingerprint(seg)
      if (seen.has(fp)) continue
      seen.add(fp)
      secondarySegments.push(seg)
      if (secondarySegments.length >= 4) break
    }
  }

  const geometry = {
    mode,
    routeCount: routes.length,
    origin,
    primarySegments,
    secondarySegments,
    landings,
  }
  cache.set(item, geometry)
  return geometry
}

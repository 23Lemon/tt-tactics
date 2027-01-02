import { DEFAULT_POSITION, SERVE_POSITION_LIMITS, contactSetbackCm, SPINS, STROKES, direction, effectiveStrokeFace, forehand, handSign, other, pointZone, shotActor, spinSide, zoneInfo, zoneName } from "./catalog.mjs"
import { ANTI_RUBBERS, LONG_RUBBERS, RUBBER_CONTACT, rubberFor, serveFace } from "./rubbers.mjs"
import { FLIGHT_COEFFS, buildTrajectory, formatEventTimeline, pointInsideTableBox, sampleTrajectoryAt, tableImpact } from "./trajectory.mjs"
import { evaluateContactWindowAt, evaluateContactWindows, hasEarlyInTableWindow } from "./contact-windows.mjs"

export { FLIGHT_COEFFS, evaluateContactWindowAt, evaluateContactWindows, formatEventTimeline, hasEarlyInTableWindow, pointInsideTableBox, tableImpact }

// Coordinates in metres: x across table, y toward far baseline (+y toward opponent), z above tabletop (z = 0).
export const COURT = { halfWidth: .7625, halfLength: 1.37, net: .1525, radius: .02, tableHeight: .76, tableThickness: .025 }
export const targetTolerance = .14
const radius = COURT.radius
const inertia = 2 / 3
const dt = .005
const tableNormal = [0, 0, 1]
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const mul = (v, n) => [v[0] * n, v[1] * n, v[2] * n]
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
const norm = v => Math.hypot(...v)
const clamp = (n, low, high) => Math.max(low, Math.min(n, high))
const unit = v => mul(v, 1 / (norm(v) || 1))
const mix = (a, b, t) => add(a, mul(sub(b, a), t))
const tangent = (v, n) => sub(v, mul(n, dot(v, n)))

const presetDepth = { short: .345, long: 1.13 }

export function targetPoint(zone, receiver, hands, point, stroke) {
  if (point) return [point.lateral * forehand(receiver, hands) * COURT.halfWidth,
    -direction(receiver) * point.depth * COURT.halfLength, radius]
  const { lane, length } = zoneInfo(zone)
  const width = length === "short" ? .36 : .48
  const x = (lane === "mid" ? 0 : lane === "fh" ? width : -width) * forehand(receiver, hands)
  const depth = length === "long" && stroke?.depth ? stroke.depth : presetDepth[length]
  return [x, -direction(receiver) * depth, radius]
}

function onTable(p) {
  return Math.abs(p[0]) <= COURT.halfWidth && Math.abs(p[1]) <= COURT.halfLength
}

function insideHalf(p, shotDirection) {
  return onTable(p) && p[1] * shotDirection > 0
}

// Find the first contact of the moving sphere with the net rectangle, including
// the top cord. A steeply descending ball can clip it after its center crosses.
function netImpact(from, to, end) {
  if (Math.min(from[1], to[1]) > radius || Math.max(from[1], to[1]) < -radius ||
      Math.min(from[2], to[2]) > COURT.net + radius) return null
  const halfNet = COURT.halfWidth + COURT.net
  const velocity = sub(to, from)
  const cuts = [0, end]
  for (const [axis, edge] of [[0, -halfNet], [0, halfNet], [2, COURT.net]]) {
    const fraction = (edge - from[axis]) / velocity[axis]
    if (fraction > 0 && fraction < end) cuts.push(fraction)
  }
  cuts.sort((a, b) => a - b)
  for (let i = 1; i < cuts.length; i++) {
    const lo = cuts[i - 1], hi = cuts[i]
    const [x, y, z] = mix(from, to, lo)
    const [middleX, , middleZ] = mix(from, to, (lo + hi) / 2)
    const offset = [x - clamp(x, -halfNet, halfNet), y, Math.max(0, z - COURT.net)]
    const delta = [Math.abs(middleX) > halfNet ? velocity[0] : 0, velocity[1], middleZ > COURT.net ? velocity[2] : 0]
    const speedSquared = dot(delta, delta)
    const residual = dot(offset, offset) - radius ** 2
    if (residual <= 0) return lo
    if (!speedSquared) continue
    const approach = dot(offset, delta)
    const discriminant = approach ** 2 - speedSquared * residual
    if (approach >= 0 || discriminant < 0) continue
    const first = (-approach - Math.sqrt(discriminant)) / speedSquared
    if (first <= hi - lo) return lo + first
  }
  return null
}

export function freeFlight(from, {
  track = false,
  stopAtNet = false,
  stopAtTable = false,
  checkNet = true,
  travel = null,
  allowOwnHalf = false,
  surfaceHeight = 0,
  startTime = 0,
  stepSize = dt,
} = {}) {
  let px = from.p[0], py = from.p[1], pz = from.p[2]
  let vx = from.v[0], vy = from.v[1], vz = from.v[2]
  let wx = from.w[0], wy = from.w[1], wz = from.w[2]
  const states = track ? [{ ...from, t: startTime }] : []
  let net = null
  let impact = null
  let table = null
  const floorZ = -COURT.tableHeight + radius
  const targetZ = surfaceHeight + radius
  const isTablePlane = surfaceHeight === 0

  if (isTablePlane && pz <= floorZ + 1e-9 && vz <= 0) {
    const floorHit = { p: [px, py, pz], v: [vx, vy, vz], w: [wx, wy, wz], t: startTime }
    return { hit: null, floor: floorHit, net: null, table: null, states }
  }
  if (stopAtTable && isTablePlane && pointInsideTableBox(from.p, COURT)) {
    table = { p: [px, py, pz], v: [vx, vy, vz], w: [wx, wy, wz], t: startTime, kind: "insideTable", blocked: true }
    return { hit: null, floor: null, net: null, table, states }
  }

  const maxSteps = Math.ceil(1.8 / stepSize)
  const halfDt = .5 * stepSize
  const dragC = -FLIGHT_COEFFS.drag
  const magnusC = FLIGHT_COEFFS.magnus
  const grav = FLIGHT_COEFFS.gravity
  const midDecay = 1 - FLIGHT_COEFFS.spinDecay * halfDt
  const fullDecay = Math.exp(-FLIGHT_COEFFS.spinDecay * stepSize)
  const netGuard = radius + 1e-6
  const mix3 = (ax, ay, az, bx, by, bz, t) => [ax + (bx - ax) * t, ay + (by - ay) * t, az + (bz - az) * t]

  for (let step = 0; step < maxSteps; step++) {
    // Scalar in-place RK2 midpoint integration (exact mathematical equivalent of stepBallState, zero per-step allocations)
    const d1 = dragC * Math.hypot(vx, vy, vz)
    const a1x = vx * d1 + (wy * vz - wz * vy) * magnusC
    const a1y = vy * d1 + (wz * vx - wx * vz) * magnusC
    const a1z = vz * d1 + (wx * vy - wy * vx) * magnusC - grav
    const vmx = vx + a1x * halfDt
    const vmy = vy + a1y * halfDt
    const vmz = vz + a1z * halfDt
    const wmx = wx * midDecay
    const wmy = wy * midDecay
    const wmz = wz * midDecay
    const d2 = dragC * Math.hypot(vmx, vmy, vmz)
    const a2x = vmx * d2 + (wmy * vmz - wmz * vmy) * magnusC
    const a2y = vmy * d2 + (wmz * vmx - wmx * vmz) * magnusC
    const a2z = vmz * d2 + (wmx * vmy - wmy * vmx) * magnusC - grav
    const nvx = vx + a2x * stepSize
    const nvy = vy + a2y * stepSize
    const nvz = vz + a2z * stepSize
    const npx = px + (vx + nvx) * halfDt
    const npy = py + (vy + nvy) * halfDt
    const npz = pz + (vz + nvz) * halfDt
    const nwx = wx * fullDecay
    const nwy = wy * fullDecay
    const nwz = wz * fullDecay

    const crossesSurface = isTablePlane
      ? pz >= targetZ - 1e-9 && npz <= targetZ && nvz < 0
      : npz <= targetZ && nvz < 0
    const hitsFloor = isTablePlane && !crossesSurface && npz <= floorZ && nvz < 0
    const end = crossesSurface
      ? clamp((pz - targetZ) / (pz - npz || 1), 0, 1)
      : hitsFloor
        ? clamp((pz - floorZ) / (pz - npz || 1), 0, 1)
        : 1

    let pArr = null
    let npArr = null
    const needTable = stopAtTable && isTablePlane && (pz <= netGuard || npz <= netGuard)
    const needNet = checkNet && !impact && isTablePlane && ((py <= netGuard && npy >= -netGuard) || (npy <= netGuard && py >= -netGuard))
    if (needTable || needNet) {
      pArr = [px, py, pz]
      npArr = [npx, npy, npz]
    }
    const tableHit = needTable
      ? tableImpact(pArr, npArr, end, COURT, { travel, allowOwnHalf })
      : null
    const netEnd = tableHit ? Math.min(end, tableHit.fraction) : end
    // An unreturned ball's floor projection starts after its last table contact.
    const collision = needNet ? netImpact(pArr, npArr, netEnd) : null

    if (checkNet && !net && py * npy <= 0 && Math.abs(npy - py) > 1e-8) {
      const k = -py / (npy - py)
      if (k <= netEnd && (!stopAtNet || collision == null || k <= collision)) {
        const position = mix3(px, py, pz, npx, npy, npz, k)
        net = {
          p: position,
          v: mix3(vx, vy, vz, nvx, nvy, nvz, k),
          w: mix3(wx, wy, wz, nwx, nwy, nwz, k),
          t: startTime + (step + k) * stepSize,
          clearance: position[2] - COURT.net - radius,
          blocked: !!impact,
        }
      }
    }

    if (collision != null) {
      const position = mix3(px, py, pz, npx, npy, npz, collision)
      impact = {
        p: position,
        v: mix3(vx, vy, vz, nvx, nvy, nvz, collision),
        w: mix3(wx, wy, wz, nwx, nwy, nwz, collision),
        t: startTime + (step + collision) * stepSize,
        clearance: position[2] - COURT.net - radius,
        blocked: true,
      }
      if (stopAtNet) {
        if (track) states.push({ p: position, v: impact.v, w: impact.w, t: impact.t })
        return { hit: null, floor: null, net: net ? { ...net, blocked: true } : impact, table: null, states }
      }
      if (net) net.blocked = true
    }

    if (tableHit) {
      const tHit = startTime + (step + tableHit.fraction) * stepSize
      table = {
        p: tableHit.p,
        v: mix3(vx, vy, vz, nvx, nvy, nvz, tableHit.fraction),
        w: mix3(wx, wy, wz, nwx, nwy, nwz, tableHit.fraction),
        t: tHit,
        kind: tableHit.kind,
        blocked: true,
      }
      if (track) states.push({ p: table.p, v: table.v, w: table.w, t: tHit })
      return { hit: null, floor: null, net: net ?? impact, table, states }
    }

    if (crossesSurface) {
      const hit = {
        p: mix3(px, py, pz, npx, npy, npz, end),
        v: mix3(vx, vy, vz, nvx, nvy, nvz, end),
        w: mix3(wx, wy, wz, nwx, nwy, nwz, end),
        t: startTime + (step + end) * stepSize,
      }
      if (track) states.push(hit)
      return { hit, floor: null, net: net ?? impact, table: null, states }
    }

    if (hitsFloor) {
      const floorHit = {
        p: mix3(px, py, pz, npx, npy, npz, end),
        v: mix3(vx, vy, vz, nvx, nvy, nvz, end),
        w: mix3(wx, wy, wz, nwx, nwy, nwz, end),
        t: startTime + (step + end) * stepSize,
      }
      if (track) states.push(floorHit)
      return { hit: null, floor: floorHit, net: net ?? impact, table: null, states }
    }

    px = npx; py = npy; pz = npz
    vx = nvx; vy = nvy; vz = nvz
    wx = nwx; wy = nwy; wz = nwz
    if (track) states.push({ p: [px, py, pz], v: [vx, vy, vz], w: [wx, wy, wz], t: startTime + (step + 1) * stepSize })
  }
  return { hit: null, floor: null, net: net ?? impact, table, states }
}

function rebound(ball, normal, surfaceVelocity, elasticity, friction, tangentFactor = 1) {
  const arm = mul(normal, -radius)
  const relative = sub(add(ball.v, cross(ball.w, arm)), surfaceVelocity)
  const normalImpulse = Math.max(0, -(1 + elasticity) * dot(relative, normal))
  const slip = tangent(relative, normal)
  const tangentImpulse = mul(unit(slip), -Math.min(norm(slip) * tangentFactor / (1 + 1 / inertia), friction * normalImpulse))
  return {
    p: ball.p,
    v: add(ball.v, add(mul(normal, normalImpulse), tangentImpulse)),
    w: add(ball.w, mul(cross(arm, tangentImpulse), 1 / (inertia * radius ** 2))),
  }
}

export function bounce(hit) {
  return rebound(hit, tableNormal, [0, 0, 0], .895, .24)
}

function solveLinear(matrix, target) {
  const rows = matrix.map((row, i) => [...row, target[i]])
  for (let i = 0; i < rows.length; i++) {
    let pivot = i
    for (let k = i + 1; k < rows.length; k++) {
      if (Math.abs(rows[k][i]) > Math.abs(rows[pivot][i])) pivot = k
    }
    if (Math.abs(rows[pivot][i]) < 1e-9) return null
    ;[rows[i], rows[pivot]] = [rows[pivot], rows[i]]
    const factor = rows[i][i]
    rows[i] = rows[i].map(value => value / factor)
    for (let k = 0; k < rows.length; k++) {
      if (k !== i) {
        const weight = rows[k][i]
        rows[k] = rows[k].map((value, j) => value - weight * rows[i][j])
      }
    }
  }
  return rows.map(row => row.at(-1))
}

function aim(initial, error, limits, iterations = 8, tolerance = .003, damping = 1, xStepSign = 1) {
  let params = initial
  let best = params
  let smallest = Infinity
  const stepAt = j => (j === 0 ? .012 * xStepSign : .012)
  for (let i = 0; i < iterations; i++) {
    const residual = error(params)
    const size = norm(residual)
    if (size < smallest) {
      smallest = size
      best = params
    }
    // Only evaluated parameters can become the returned best candidate.
    if (size < tolerance || i + 1 === iterations) break
    const columns = params.map((_, j) => error(params.map((value, k) => value + (k === j ? stepAt(j) : 0))))
    const jacobian = residual.map((value, i) => columns.map((column, j) => (column[i] - value) / stepAt(j)))
    const adjustment = solveLinear(jacobian, residual)
    if (!adjustment) break
    params = params.map((value, j) => clamp(value - damping * clamp(adjustment[j], -4, 4), ...limits[j]))
  }
  return best
}

function landingsForServe(ball, track = false, stopAtNet = false) {
  const first = freeFlight(ball, { track, stopAtNet })
  const second = first.hit ? freeFlight(bounce(first.hit), { track, stopAtNet, startTime: first.hit.t }) : { hit: null, states: [], net: null }
  return { first, second }
}

function firstTableExit(states) {
  const index = states.findIndex(({ p }) => !onTable(p))
  if (index < 1) return null
  const from = states[index - 1].p
  const to = states[index].p
  const crossAt = (axis, limit) => Math.abs(to[axis]) > limit
    ? (Math.sign(to[axis]) * limit - from[axis]) / (to[axis] - from[axis])
    : Infinity
  const side = crossAt(0, COURT.halfWidth)
  const end = crossAt(1, COURT.halfLength)
  return { edge: side <= end ? "side" : "end", p: mix(from, to, Math.min(side, end)), index }
}

function resultFor(flight, actor, hands, points = flight.states, serviceBounce = null, { flightSegments = null, serviceBounceState = null } = {}) {
  const travel = direction(actor)
  const hit = flight.hit
  const targetSide = other(actor)
  const receiverForehandSign = forehand(targetSide, hands)
  const good = !!(hit && !flight.net?.blocked && !flight.table?.blocked && insideHalf(hit.p, travel))
  const follow = good ? freeFlight(bounce(hit), { track: true }) : null
  const short = !!(follow?.hit && insideHalf(follow.hit.p, travel))
  const floorLeg = good && follow?.hit && !short
    ? freeFlight(follow.hit, { track: true, surfaceHeight: -COURT.tableHeight, startTime: follow.hit.t })
    : null
  const trajectory = buildTrajectory({
    points,
    serviceBounceState,
    net: flight.net,
    table: flight.table,
    hit,
    good,
    short,
    follow,
    floorLeg,
    travel,
    receiverForehandSign,
    court: COURT,
  })
  const rawExit = follow && !short ? firstTableExit(follow.states) : null
  const exit = rawExit ? {
    ...rawExit,
    t: trajectory.exits[rawExit.edge]?.centerCross?.tFromBounce ?? follow.states[rawExit.index]?.t ?? 0,
    tFromShot: trajectory.exits[rawExit.edge]?.centerCross?.tFromShot ?? null,
    ...(rawExit.edge === "side" ? { sideDirection: rawExit.p[0] * receiverForehandSign >= 0 ? "fh" : "bh" } : {}),
  } : null
  const lateral = p => p[0] * receiverForehandSign / COURT.halfWidth
  // A numerical tie within the placement solver's 20 µm tolerance uses the
  // same convention as pointZone. Do not move the hit or change the trajectory.
  const depth = good ? Math.abs(hit.p[1]) / COURT.halfLength : null
  const zone = good ? pointZone({
    lateral: lateral(hit.p),
    depth: Math.abs(depth - .5) * COURT.halfLength < .00002 ? .5 : depth,
  }) : null
  const lane = zone ? zoneInfo(zone).lane : null
  // Racket decisions use the post-bounce contact window, not the pre-bounce state.
  const sampleIndex = Math.max(Math.round((short ? .085 : .18) / dt), exit?.index ?? 0)
  const sample = follow?.states[Math.min(sampleIndex, follow.states.length - 2)] ?? hit
  const arrival = spinAt(sample)
  const apex = trajectory.apex
  const beforeBounce = spinAt(hit)
  return {
    points,
    flightSegments: flightSegments ?? (points.length ? [points] : []),
    reboundStates: trajectory.reboundStates,
    net: flight.net,
    table: flight.table ?? null,
    landing: hit?.p,
    serviceBounce,
    isServe: !!serviceBounce,
    follow,
    exit,
    exits: trajectory.exits,
    secondBounce: trajectory.secondBounce,
    tablePlaneCrossing: trajectory.tablePlaneCrossing,
    floorImpact: trajectory.floorImpact,
    playableWindow: trajectory.playableWindow,
    events: trajectory.events,
    timeline: trajectory.events,
    valid: good,
    short,
    lane,
    contactLane: exit?.edge === "side" ? (lateral(exit.p) > 0 ? "fh" : "bh") : lane,
    zone,
    status: good ? "in" : flight.table?.blocked ? "table" : flight.net?.blocked ? "net" : flight.floor ? "floor" : "out",
    actor, receiver: targetSide,
    travel,
    receiverForehandSign,
    top: arrival.top, side: arrival.side,
    pace: sample ? Math.hypot(sample.v[0], sample.v[1]) : 0,
    beforeBounce, contact: sample,
    apex: apex ? { height: apex.height, time: apex.t, p: apex.p, v: apex.v } : null,
    flightTime: flight.hit?.t ?? 0, bounceTime: follow?.hit?.t ?? 0,
    targetError: 0,
  }
}

export function serveOrigin(shot, actor, hands) {
  return [forehand(actor, hands) * (shot.position ?? DEFAULT_POSITION) * COURT.halfWidth,
    -direction(actor) * (COURT.halfLength + contactSetbackCm(shot.distance) / 100), .25]
}

function shortServePace(shot) {
  const levels = SPINS[shot.spin].top > 0 ? { light: 3.38, medium: 3.23, heavy: 3.10 } :
    { light: 3.20, medium: 2.82, heavy: 2.44, float: 3.55 }
  return levels[shot.spin === "dead" ? "float" : shot.strength] *
    ({ slow: .83, normal: 1, fast: 1.18 }[shot.pace ?? "normal"] ?? 1)
}

const serveCache = new Map()
const serveShapeCache = new Map()
const serveLimits = [[-9, 9], [1.40, 15], [-9, 3.5]]
const shallowLimit = .20
const placementTolerance = .004
const shortPresetRadius = .08

function blockedNetPlacement(target, actor) {
  // At table contact the ball's center must be at least one radius from the net.
  if (Math.abs(target[1]) > radius) return null
  return { valid: false, status: "unresolved", actor, receiver: other(actor), target, points: [],
    targetError: Infinity, issue: "落点太靠近球网，球落台前会碰网。请把落点往端线方向移一点。" }
}

function checkShallowPlacement(result, point) {
  if (!point || point.depth >= shallowLimit || result.issue) return result
  const issue = "当前设置下暂未算出能落在这里的球路。请把落点往端线方向移一点。"
  if (!result.valid) return { ...result, issue }
  if (result.targetError <= placementTolerance) return result
  return { ...result, valid: false, status: "unresolved", points: [], issue }
}

function checkSelectedPlacement(result, shot) {
  const checked = checkShallowPlacement(result, shot.point)
  if (!shot.point || !checked.valid) return checked
  // The inverse solver can place a point on a zone boundary a few millimetres to either side.
  if (checked.targetError <= placementTolerance ||
      (checked.zone === shot.zone && checked.targetError < targetTolerance)) return checked
  const distance = Math.round(checked.targetError * 100)
  return {
    ...checked, valid: false, status: "unresolved",
    issue: `目标${zoneName(shot.zone)}，预计落在${zoneName(checked.zone)}（偏差 ${distance || '<1'} cm）。请调整落点或换一种打法。`,
  }
}

export function simulateServe(shot, actor, hands) {
  const rubber = rubberFor(hands.rubbers ? hands : { rubbers: shot.rubbers }, actor, serveFace(shot))
  const key = JSON.stringify([shot, actor, hands.myHand ?? "right", hands.hand, rubber])
  if (serveCache.has(key)) return serveCache.get(key)
  const origin = serveOrigin(shot, actor, hands)
  const target = targetPoint(shot.zone, other(actor), hands, shot.point)
  const blocked = blockedNetPlacement(target, actor)
  if (blocked) return blocked
  // Short presets and penetrating deep placements anchor one continuous transition.
  const t = clamp((Math.abs(target[1]) - presetDepth.short) / (presetDepth.long - presetDepth.short), 0, 1)
  const blend = t * t * (3 - 2 * t)
  const flightAt = serveFlight(shot, actor, hands, rubber, blend)
  const travel = direction(actor)
  const xSign = forehand(actor, hands)
  const shortParams = destination => {
    // Choose the arc at a fixed reference stance, including the default
    // setback. Re-aim from the actual origin along BOTH axes. Re-running
    // the discrete height search per centimetre can switch arcs entirely.
    const { family, spin, strength, zone, pace } = shot
    const referenceSetup = { family, spin, strength, zone, pace }
    const key = JSON.stringify([referenceSetup, actor, hands.myHand ?? "right", hands.hand, rubber])
    if (!serveShapeCache.has(key)) {
      if (serveShapeCache.size >= 96) serveShapeCache.delete(serveShapeCache.keys().next().value)
      const presetFlight = serveFlight(referenceSetup, actor, hands, rubber, 0)
      serveShapeCache.set(key, fitShortServe(referenceSetup, actor, hands, destination, presetFlight))
    }
    const shape = serveShapeCache.get(key)
    return shape && [...aimServeFrom(shape, origin), shape.height * 10]
  }
  const shortZone = zoneInfo(shot.zone).length === "short"
  let params
  if (!shot.point && shortZone) {
    params = shortParams(target)
  } else {
    const presetTarget = shortZone ? targetPoint(shot.zone, other(actor), hands) : null
    const presetParams = presetTarget && norm(sub(target, presetTarget)) < shortPresetRadius + targetTolerance
      ? shortParams(presetTarget) : null
    const preset = presetParams && shortPresetConstraints(origin, presetParams, serveFlight(shot, actor, hands, rubber, 0), travel, target)
    params = fitPlacedServe(shot, origin, target, travel, flightAt, blend, preset, xSign)
  }
  if (!params) return null
  const flight = flightAt(origin, params[3] / 10, params, true, true)
  const { first, second } = flight
  const ownBounceIn = first.hit && insideHalf(first.hit.p, -direction(actor))
  const result = ownBounceIn
    ? resultFor(second, actor, hands, [...first.states, ...second.states.slice(1)], first.hit.p, {
      flightSegments: [first.states, second.states],
      serviceBounceState: second.states[0] ?? first.hit,
    })
    : resultFor({ ...first, hit: null }, actor, hands, first.states, null, {
      flightSegments: [first.states],
    })
  if (!ownBounceIn && first.hit && Math.abs(first.hit.p[0]) > COURT.halfWidth && (!shot.point || shot.point.depth >= shallowLimit)) {
    result.issue = "按当前站位和落点，球会先从本方边线外落下。请将站位稍向台内移动，或把落点向中路调整。"
  }
  const targetError = result.landing ? norm(sub(result.landing, target)) : Infinity
  const fitMode = !shot.point && shortZone ? "shortPreset" : "placedContinuous"
  const postServiceTarget = serveSpinTarget(shot, actor, hands, rubber, blend)
  const provenance = {
    specified: {
      family: shot.family, spin: shot.spin, strength: shot.strength, pace: shot.pace ?? "normal",
      position: shot.position ?? DEFAULT_POSITION, distance: shot.distance,
      contactSetbackCm: contactSetbackCm(shot.distance), zone: shot.zone, point: shot.point ?? null,
      face: serveFace(shot), rubber,
    },
    solved: {
      fitMode, origin, contactHeight: params[3] / 10,
      // This is a trajectory boundary condition, not an inverse solve of a
      // spinning racket hitting a known toss. Keep the two claims distinct.
      postServiceTarget,
      firstBounceCompensation: postServiceTarget.top - spinAt(first.states[0]).top,
      launchVelocity: first.states[0]?.v ?? null, launchSpin: first.states[0]?.w ?? null,
      targetPoint: target,
    },
    actual: {
      serviceBounce: result.serviceBounce, netClearance: result.net?.clearance ?? null,
      landing: result.landing ?? null, zone: result.zone, targetError,
      serviceBounceSpin: ownBounceIn ? spinAt(second.states[0]) : null,
      preBounceSpin: result.beforeBounce, postBounceSpin: result.valid ? spinAt(result.reboundStates[0]) : null,
      arrivalSpin: result.valid ? spinAt(result.contact) : null,
      secondBounce: result.secondBounce, tablePlaneCrossing: result.tablePlaneCrossing,
      floorImpact: result.floorImpact, exits: result.exits,
    },
  }
  const ball = checkSelectedPlacement({ ...result, rubber, target, targetError, origin, provenance }, shot)
  if (serveCache.size >= 96) serveCache.delete(serveCache.keys().next().value)
  serveCache.set(key, ball)
  return ball
}

function shortPresetConstraints(origin, params, flightAt, travel, target) {
  const { first, second } = flightAt(origin, params[3] / 10, params)
  if (!first.hit || !second.hit || second.net?.blocked || !(second.net?.clearance > 0)) return null
  const proximity = 1 - norm(sub(target, second.hit.p)) / shortPresetRadius
  if (proximity <= 0) return null
  // A zone preset can land away from its nominal marker. Only blend near
  // the actual bounce of this arc, to avoid fitting incompatible conditions.
  return {
    seed: params,
    ownDepth: -first.hit.p[1] * travel,
    clearance: second.net.clearance,
    weight: proximity ** 2 * (3 - 2 * proximity),
  }
}

function aimServeFrom(shape, origin) {
  const { flightAt, reference, height, params, landing, airtime, xSign = 1 } = shape
  if (origin[0] === reference[0] && origin[1] === reference[1]) return params
  // The same contact height and vertical launch speed preserve the serve's arc.
  // Re-aim the two horizontal components at its receiving-side bounce.
  const [vx, vy, vz] = params
  const initial = [vx + (reference[0] - origin[0]) / airtime,
    vy * (landing[1] - origin[1]) / (landing[1] - reference[1])]
  const aimed = aim(initial, horizontal => {
    const { second } = flightAt(origin, height, [...horizontal, vz])
    return [(second.hit?.p[0] ?? 10 * xSign) - landing[0], (second.hit?.p[1] ?? 10) - landing[1]]
  }, serveLimits.slice(0, 2), 7, .00015, 1, xSign)
  return [...aimed, vz]
}

// An intended vertical component *after* the first bounce, not launch spin.
// serveSpin describes the target variation relative to the float reference.
function serveSpinTarget(shot, actor, hands, rubber, blend) {
  const strength = { light: .58, medium: 1, heavy: 1.42 }[shot.strength] * RUBBER_CONTACT[rubber].serveSpin
  const isSide = SPINS[shot.spin].side
  const isTop = SPINS[shot.spin].top > 0
  const deepSpin = isSide ? 190 : 250
  const spin = SPINS[shot.spin].top * strength * (isTop ? 107 + (deepSpin - 107) * blend : deepSpin)
  return { top: spin, side: 245 * strength * spinSide(shot, actor, hands) }
}

function serveFlight(shot, actor, hands, rubber, blend) {
  const travel = direction(actor)
  const { top: spin, side } = serveSpinTarget(shot, actor, hands, rubber, blend)
  return (origin, height, params, track = false, stopAtNet = false) => {
    const velocity = [params[0], travel * params[1], params[2]]
    const heading = unit([velocity[0], velocity[1], 0])
    // Heuristic feed-forward estimate only. Both bounces are then integrated
    // with actual slip. Even a float target may require backspin at release.
    // 22 and 31 have units rad/m; they are not measured rubber coefficients.
    const verticalSpeed = Math.sqrt(params[2] ** 2 + 2 * 9.81 * (height - radius))
    const forwardGrip = clamp((Math.hypot(velocity[0], velocity[1]) - radius * spin) * 22,
      -31 * verticalSpeed, 31 * verticalSpeed)
    const launchSpin = spin - forwardGrip
    return landingsForServe({
      p: [origin[0], origin[1], height], v: velocity,
      w: [-heading[1] * launchSpin, heading[0] * launchSpin, side],
    }, track, stopAtNet)
  }
}

// A selected placement is fitted at the actual contact point. Both landing depths and
// net clearance determine the arc and pace together with drag, spin and both bounces.
function fitPlacedServe(shot, origin, target, travel, flightAt, blend, preset, xSign = 1) {
  const [endMargin, deepClearance, paceShift] = {
    slow: [.16, .068, -.055], normal: [.085, .030, 0], fast: [.045, .012, .055],
  }[shot.pace ?? "normal"]
  // A target closer to the net gives the first bounce slightly more room too.
  const depth = Math.abs(target[1]) / COURT.halfLength
  const deepInset = endMargin + .12 * (1 - depth)
  const spinType = SPINS[shot.spin]
  const nearNet = depth < shallowLimit
  const nearDepth = .30 + .55 * Math.abs(target[1]) + paceShift +
    (spinType.top > 0 ? .18 : spinType.top < 0 ? .10 : 0)
  const nearClearance = shot.spin === "under" && shot.strength === "light" ? .075 : spinType.top > 0 ? .045 : .012
  const defaultClearance = Math.hypot(nearClearance, extraCordClearance(Math.abs(target[1]))) + blend * (deepClearance - nearClearance)
  const defaultOwnDepth = nearDepth + blend * (COURT.halfLength - deepInset - nearDepth)
  const clearance = preset ? defaultClearance + preset.weight * (preset.clearance - defaultClearance) : defaultClearance
  const ownDepth = preset ? defaultOwnDepth + preset.weight * (preset.ownDepth - defaultOwnDepth) : defaultOwnDepth
  const bounceY = -travel * ownDepth
  const forward = Math.abs(target[1] - origin[1])
  // Approximate the post-bounce parabola through both landing points and the net.
  const speed = Math.sqrt(9.81 * ownDepth * Math.abs(target[1]) / (2 * (COURT.net + clearance))) * 1.32 + .45
  const seedAt = (firstY, speed, reboundTimeScale = 1) => {
    const rise = 9.81 * Math.abs(target[1] - firstY) / (2 * speed * .895) * reboundTimeScale
    const time = Math.abs(firstY - origin[1]) / speed
    const vz = 9.81 * time - rise
    return [(target[0] - origin[0]) * speed / forward, speed, vz,
      10 * clamp(radius - vz * time + .5 * 9.81 * time * time, .03, .48)]
  }
  // Height is in decimetres here so numerical steps resolve a low service contact.
  const solve = (firstY, initial) => {
    const error = values => {
      const { first, second } = flightAt(origin, values[3] / 10, values)
      let gap = second.net?.clearance
      if (gap == null && first.hit && second.hit) {
        // Continue a trial arc to net height even if it hit the table too soon.
        // A constant "no crossing" residual gives Newton no direction to improve.
        const state = first.hit.p[1] * travel < 0 ? second.hit : bounce(first.hit)
        const dtNet = -state.p[1] / state.v[1]
        gap = state.p[2] + state.v[2] * dtNet - 4.905 * dtNet ** 2 - COURT.net - radius
      }
      return [(first.hit?.p[1] ?? 10) - firstY, (second.hit?.p[1] ?? 10) - target[1],
        (second.hit?.p[0] ?? 10 * xSign) - target[0], (gap ?? -.5) - clearance]
    }
    const limits = [...serveLimits, [.205, 5]]
    let best = aim(initial, error, limits, 18, .00002, 1, xSign)
    let miss = norm(error(best))
    const starts = [[4, -.5, 3], [3, .5, 3.5], [3, 1.6, 4.5], [2, 2.5, 3]]
    if (nearNet) starts.unshift([2.65, 1.75, 3.2], [2.75, 1.85, 2], [2.45, 1.45, 4.7])
    for (const [vy, vz, height] of starts) {
      if (miss < .0001) break
      const trial = [(target[0] - origin[0]) * vy / forward, vy, vz, height]
      const params = aim(trial, error, limits, 18, .00002, 1, xSign)
      const residual = norm(error(params))
      if (residual < miss) {
        best = params
        miss = residual
      }
    }
    if (miss >= .0001) {
      // Near a short zone the selected arc gives a useful seed. Damping
      // can also recover a missed solution away from the net. Keep the
      // same constraints and residual for every trial.
      const retry = [initial, seedAt(firstY, Math.max(1.40, speed * .86), 1.15),
        seedAt(firstY, speed * 1.15, 1.30)]
      if (preset) retry.unshift(preset.seed)
      for (const start of retry) {
        const trial = aim(start, error, limits, 36, .00002, .42, xSign)
        const residual = norm(error(trial))
        if (residual < miss) {
          best = trial
          miss = residual
        }
        if (miss < .0001) break
      }
    }
    return best
  }
  let params = solve(bounceY, seedAt(bounceY, speed))
  const { first } = flightAt(origin, params[3] / 10, params)
  // When reaching in from outside the sideline, allow a little more forward
  // travel before the first bounce without moving the receiver's selected point.
  if (first.hit) {
    const outside = Math.abs(first.hit.p[0]) - (COURT.halfWidth - .002)
    const inwardSlope = -Math.sign(first.hit.p[0]) * first.hit.v[0] / Math.abs(first.hit.v[1])
    if (outside > 0 && inwardSlope > 0) {
      const extra = Math.min(.22, outside / Math.max(.20, inwardSlope))
      params = solve(bounceY + travel * extra, params)
    }
  }
  return params
}

function extraCordClearance(depth) {
  if (depth >= shallowLimit * COURT.halfLength) return 0
  const heightToCord = COURT.net - radius
  // Approach the landing below a tangent drawn from it to the ball-radius
  // circle around the top cord. Blend out the small correction farther back.
  const slope = (depth * heightToCord + radius *
    Math.sqrt(depth ** 2 + heightToCord ** 2 - radius ** 2)) / (depth ** 2 - radius ** 2)
  const fadeEnd = shallowLimit * COURT.halfLength
  const taper = clamp((fadeEnd - depth) / (fadeEnd - .14), 0, 1)
  return Math.max(0, slope * depth - COURT.net) * taper ** 2 * (3 - 2 * taper)
}

function fitShortServe(shot, actor, hands, target, flightAt) {
  const travel = direction(actor)
  const xSign = forehand(actor, hands)
  const receiver = other(actor)
  const { lane } = zoneInfo(shot.zone)
  const reference = serveOrigin(shot, actor, hands)
  const desiredPace = shortServePace(shot)
  const candidates = []
  const heights = [.25, .18, .33, .13, .40, .46]
  const depths = [.57, .45, .68, .33, .78, .22]
  if (shot.point) depths.push(.94, 1.12)
  const destinations = !shot.point ?
    [target, [target[0] * .92, target[1] * .85, radius], [target[0] * .83, target[1] * .76, radius]] : [target]

  const search = (height, destination, initial, constraint) => {
    const params = aim(initial, values => {
      const { first, second } = flightAt(reference, height, values)
      return [constraint(first, second), (second.hit?.p[1] ?? 10) * travel - Math.abs(destination[1]),
        (second.hit?.p[0] ?? 10 * xSign) - destination[0]]
    }, serveLimits, 9, shot.point ? .0003 : .003, 1, xSign)
    const { first, second } = flightAt(reference, height, params)
    if (!first.hit || !second.hit) return
    const gap = second.net?.clearance ?? -.5
    const onBothHalves = insideHalf(first.hit.p, -travel) && insideHalf(second.hit.p, travel)
    const legal = onBothHalves && !first.net?.blocked && !second.net?.blocked && gap >= .003
    const followingBounce = insideHalf(second.hit.p, travel) ? freeFlight(bounce(second.hit)).hit : null
    const staysShort = !!(followingBounce && insideHalf(followingBounce.p, travel))
    const miss = norm(sub(second.hit.p, target))
    const lateral = second.hit.p[0] * forehand(receiver, hands) / COURT.halfWidth
    const reachedLane = lateral > 1 / 3 ? "fh" : lateral < -1 / 3 ? "bh" : "mid"
    const missedLane = !shot.point && reachedLane !== lane
    const firstDepth = -first.hit.p[1] * travel
    const firstBounceCost = 1.5 * Math.max(0, firstDepth - .60)
    // Total impact speed can be mostly downward. Do not reward a very
    // high lob for meeting a quick short-serve request. This is a quality
    // preference beyond one net of *extra* clearance, not a legality rule.
    const excessArc = Math.max(0, gap - COURT.net) / COURT.net
    const score = excessArc + miss * (shot.point ? 16 : 9) + Math.abs(gap - .042) * .70 +
      Math.abs(norm(second.hit.v) - desiredPace) * .82 + firstBounceCost +
      (gap < .007 ? 8 : 0) + (staysShort ? 0 : 3.5) + (missedLane ? 2.5 : 0) + (onBothHalves ? 0 : 14)
    candidates.push({ flightAt, reference, height, params, landing: second.hit.p,
      airtime: second.hit.t, miss, score, legal, xSign })
  }

  const searchDestination = destination => {
    const initial = [(destination[0] - reference[0]) * 1.5, 4.3, 0]
    for (const height of heights) {
      search(height, destination, initial, (_, second) => second.hit ? (norm(second.hit.v) - desiredPace) * .36 : 2)
      for (const depth of depths) {
        search(height, destination, initial, first => (first.hit?.p[1] ?? 10) * travel + depth)
      }
    }
  }

  for (const destination of destinations) {
    if (destination !== target && candidates.some(({ legal, score }) => legal && score < 2.5)) break
    searchDestination(destination)
  }

  // Select an arc that stays playable as the horizontal contact point moves.
  // Check the reference and both ends of the slider before reusing the arc.
  const extremes = [SERVE_POSITION_LIMITS.min, SERVE_POSITION_LIMITS.max].map(position =>
    serveOrigin({ position, distance: shot.distance }, actor, hands))
  const compareScore = (a, b) => a.score - b.score
  const stable = candidate => candidate.legal && extremes.every(origin => {
    const { first, second } = flightAt(origin, candidate.height, aimServeFrom(candidate, origin))
    return first.hit && second.hit && !first.net?.blocked && !second.net?.blocked &&
      insideHalf(first.hit.p, -travel) && insideHalf(second.hit.p, travel) &&
      (second.net?.clearance ?? -.5) >= .003 && norm(sub(second.hit.p, candidate.landing)) < .002
  })
  candidates.sort(compareScore)
  const preferred = candidates.find(candidate => (!shot.point || candidate.miss < placementTolerance) && stable(candidate))
  if (preferred) return preferred

  // A requested pace or first-bounce depth can leave too little room above the net.
  // If needed, use the available net clearance as a constraint and search the same target again.
  const seeds = candidates.filter(candidate => candidate.miss < .025).slice(0, 12)
  for (const { height, params } of seeds) {
    search(height, target, params, (_, second) => (second.net?.clearance ?? -.5) - .032)
  }
  const comparePlacement = shot.point ? (a, b) =>
    (a.miss < placementTolerance && b.miss < placementTolerance ? 0 : a.miss - b.miss) || compareScore(a, b) : compareScore
  candidates.sort(comparePlacement)
  const closest = candidates.find(stable)
  if (closest && (!shot.point || closest.miss < placementTolerance)) return closest

  if (shot.point) {
    // Points very near the net or sideline may need a small adjustment into the selected zone.
    const zoneCenter = targetPoint(shot.zone, receiver, hands)
    let best = closest
    for (const fraction of [.06, .15, .30]) {
      const destination = mix(target, zoneCenter, fraction)
      if (best && norm(sub(destination, target)) > best.miss) break
      const start = candidates.length
      searchDestination(destination)
      best = [...candidates.slice(start), ...(best ? [best] : [])].sort(comparePlacement).find(stable)
    }
    if (best) return best
  }
  return closest ?? candidates.sort((a, b) => Number(b.legal) - Number(a.legal) || compareScore(a, b))[0]
}

// Only the display uses the unreturned ball's extra flight down to the floor.
export function secondLanding(result) {
  if (!result?.valid || !result.follow?.hit) return null
  if (!result.exit) return { point: result.follow.hit.p, states: result.follow.states, floor: false }
  if (result.floorImpact && result.reboundStates?.length) {
    return { point: result.floorImpact.p, states: result.reboundStates, floor: true }
  }
  const extension = freeFlight(result.follow.hit, { track: true, surfaceHeight: -COURT.tableHeight, startTime: result.follow.hit.t })
  return extension.hit && { point: extension.hit.p, states: [...result.follow.states, ...extension.states.slice(1)], floor: true }
}

// Query full kinematics, spin, heights and table/corner clearances at any continuous time.
export function sampleBallAt(result, time, { clock = "bounce", hands } = {}) {
  if (!result) return null
  const travel = result.travel ?? (result.actor ? direction(result.actor) : 1)
  const receiverForehandSign = hands && result.receiver
    ? forehand(result.receiver, hands)
    : (result.receiverForehandSign ?? 1)
  return sampleTrajectoryAt(result, time, { clock, travel, receiverForehandSign, court: COURT })
}

export function sampleBallTimes(result, times, options = {}) {
  return times.map(time => sampleBallAt(result, time, options))
}

// Evaluate physical contact legality at an explicit bounce-relative (or shot-relative) time.
export function contactAt(previous, time, { clock = "bounce", hands } = {}) {
  if (!previous?.valid || !previous.reboundStates?.length) return null
  const bounceT = clock === "shot" ? time - (previous.flightTime ?? 0) : time
  if (!Number.isFinite(bounceT)) return null
  if (bounceT < 0) {
    return { available: false, status: "unavailable", issue: "来球尚未在本方台面落台", t: bounceT }
  }
  if (previous.secondBounce && bounceT >= previous.secondBounce.tFromBounce - 1e-6) {
    return { available: false, status: "unavailable", issue: "来球已在本方台面二次弹跳，无法合法回击", t: bounceT }
  }
  if (previous.floorImpact && bounceT >= previous.floorImpact.tFromBounce - 1e-6) {
    return { available: false, status: "floor", issue: "来球已经落地，无法继续回击", t: bounceT }
  }
  const sample = sampleBallAt(previous, bounceT, { clock: "bounce", hands })
  if (!sample) {
    return { available: false, status: "unavailable", issue: "指定触球时刻超出可回击范围", t: bounceT }
  }
  if (pointInsideTableBox(sample.p, COURT)) {
    return { ...sample, available: false, status: "table", issue: "触球位置与球台干涉" }
  }
  return { ...sample, available: true, height: sample.bottomHeight, issue: "" }
}

export function spinAt(ball) {
  if (!ball) return { top: 0, side: 0 }
  const heading = unit([ball.v[0], ball.v[1], 0])
  return { top: dot(ball.w, [-heading[1], heading[0], 0]), side: ball.w[2] }
}

// Read only from the integrated states. An unplayed reply has a reference
// instant, never a known player contact. A bad explicit time has no substitute.
export function spinStages(result, nextContactTime) {
  if (!result?.valid || !result.reboundStates?.length) return null
  const state = nextContactTime == null ? result.contact : contactAt(result, nextContactTime)
  const describe = ball => ball ? {
    ...spinAt(ball), horizontalSpeed: Math.hypot(ball.v[0], ball.v[1]), t: ball.t,
  } : null
  return {
    launch: describe(result.points[0]),
    serviceBounce: result.isServe ? describe(result.flightSegments[1]?.[0]) : null,
    receivingBounce: describe(result.reboundStates[0]),
    reception: describe(nextContactTime == null || state?.available ? state : null),
    referenceOnly: nextContactTime == null,
  }
}

export function contactFor(previous, tech, hands) {
  if (!previous?.follow?.states?.length && !previous?.reboundStates?.length) return null
  const techId = typeof tech === "string" ? tech : Object.entries(STROKES).find(([, s]) => s === tech)?.[0]
  const stroke = typeof tech === "string" ? STROKES[tech] : tech
  if (!stroke) return null
  if (techId && previous.reboundStates?.length) {
    const evaluated = evaluateContactWindows(previous, techId, hands)
    if (evaluated.allowed && evaluated.best?.state) {
      const s = evaluated.best.state
      return {
        ...s,
        available: true,
        height: s.bottomHeight,
        regime: evaluated.best.regime,
        clearanceStatus: evaluated.best.clearanceStatus,
        clearanceNote: evaluated.best.clearanceNote,
        windowRange: evaluated.windowRange,
      }
    }
    const fallback = strikeTime(previous, stroke)
    return fallback ? {
      ...fallback, ...spinAt(fallback), available: false, height: fallback.p[2] - radius,
      rejectionKind: evaluated.rejectionKind, issue: evaluated.rejectionReason,
    } : null
  }
  const ball = strikeTime(previous, stroke)
  if (!ball) return null
  const fullSwing = stroke.kind === "loop" || stroke.kind === "counter" || stroke.kind === "chop"
  const available = (!fullSwing || (!previous.short && !onTable(ball.p))) &&
    ball.p[2] >= radius + .015 && ball.t < previous.follow.hit.t - .012
  return { ...ball, ...spinAt(ball), available, height: ball.p[2] - radius }
}
function strikeTime(previous, stroke) {
  const states = previous.follow.states
  let index = Math.round(stroke.delay / dt)
  if (previous.exit && (stroke.kind === "loop" || stroke.kind === "counter" || stroke.kind === "chop")) {
    const side = previous.exit.edge === "side"
    const axis = side ? 0 : 1
    const limit = side ? COURT.halfWidth : COURT.halfLength
    const clear = states.findIndex(({ p }) => Math.abs(p[axis]) >= limit + .06)
    if (side) {
      const apex = states.findIndex(({ v }) => v[2] <= 0)
      if (apex >= 0) index = Math.min(apex, index)
    }
    index = Math.max(index, clear < 0 ? previous.exit.index : clear)
  }
  return states[Math.min(index, states.length - 2)]
}

const maxRacketSpeed = 18

// Specify a compact motion, not an outgoing spin, in the blade plane.
// Rω is a provisional sweep scale in m/s. The actual grip, slide and
// spin change come from strike(), including on a different rubber.
const directionalPips = new Set(["knock", "pipPush", "scrape", "squeeze", "swipe", "pipHit", "chop"])

function controlSweep(stroke, hand, rubberId, incomingTop) {
  const long = LONG_RUBBERS.includes(rubberId)
  if (stroke.kind === "softBlock") return { up: 0, across: 0 }
  if (stroke.kind === "block") {
    // Hold against a float. With a grippy face allow a short steadying
    // stroke against topspin, bounded by the block's nominal rim speed.
    // This continuous ramp is a coaching preset, not a measured response.
    // Long pips and anti have no added tangential sweep. A drive or a punch
    // is a separate stroke and should not be silently solved as a block.
    const support = long || ANTI_RUBBERS.includes(rubberId) ? 0 :
      RUBBER_CONTACT[rubberId].brush * clamp(incomingTop - stroke.spin, 0, stroke.spin)
    return { up: radius * support, across: 0 }
  }
  if (!long || !directionalPips.has(stroke.kind)) return null
  return { up: radius * stroke.spin, across: radius * (stroke.side ?? 0) * hand }
}

// Given the desired velocity change D, find a plane normal n and forward
// speed u. The normal restitution equation fixes n·u. Subtract the predicted
// tangential impulse per mass from D to update n. Within the friction cone
// |Jt|/m <= |D| μ / sqrt(1+μ²). Never set the ball's ω or v to the target.
function sweptMotion(ball, launch, sweep, expectedSpin, rubber) {
  const kick = sub(launch, ball.v)
  const heading = unit([launch[0], launch[1], 0])
  const brushAxis = [-heading[1] * sweep.up, heading[0] * sweep.up, sweep.across]
  const limit = norm(kick) * rubber.friction / Math.hypot(1, rubber.friction)
  const gain = rubber.tangentFactor / (1 + 1 / inertia)
  const base = add(ball.v, mul(kick, 1 / (1 + rubber.elasticity)))
  const velocityFor = n => add(mul(n, dot(n, base)), cross(n, brushAxis))
  let normal = unit(kick)
  for (let i = 0; i < 10; i++) {
    const relative = sub(cross(normal, sub(brushAxis, mul(expectedSpin, radius))), ball.v)
    const slip = tangent(relative, normal)
    const impulse = mul(slip, Math.min(gain, limit / (norm(slip) || 1)))
    const next = unit(sub(kick, impulse))
    const converged = dot(next, normal) > 1 - 1e-12
    normal = next
    if (converged) break
  }
  return { normal, velocity: velocityFor(normal) }
}

// A block and a downward cut should not inherit the search ceiling of a
// pips attack. Seed the longitudinal component from flight distance, not
// total speed (diagonal shots also need sideways velocity). These are
// provisional search/effort preferences, not human or material limits.
function defensiveSpeeds(ball, target, pace, clearance) {
  const a = Math.abs(ball.p[1]), b = Math.abs(target[1])
  const rise = COURT.net + clearance - (ball.p[2] - radius) * b / (a + b)
  // Avoid a singular seed on a high contact. Near the table search
  // below the attack range; leave room for the longer carry in defense.
  const along = (a + b) / Math.hypot(a + b, target[0] - ball.p[0])
  const ceiling = Math.max(pace * along, STROKES.bhBlock.pace)
  const estimate = rise > 0 ? Math.sqrt(FLIGHT_COEFFS.gravity * a * b / (2 * rise)) * (1 + .08 * (a + b)) : ceiling
  const seed = Math.min(estimate, ceiling)
  return [...new Set([seed, seed * .95, Math.min(ceiling, seed * 1.05), pace * along, pace * .8, pace * .7, pace * .6, seed * .85])]
}

function aimReturn(ball, spin, target, shotDirection, stroke, short, exact, rubber, xSign, sweep) {
  let best = null
  const needsBackspin = needsUnderReturn(ball, stroke)
  const pace = stroke.pace * rubber.pace
  const prepare = sweep
    ? v => sweptMotion(ball, v, sweep, ball.w, rubber)
    : v => racketMotion(ball, v, spin, ball.w, rubber)
  // A shallow first landing and a double bounce are separate goals. Compact
  // pips control and a soft block may slow the ball without a second bounce.
  const shallowAttack = short && ["loop", "counter", "drive", "rip", "hit", "pipHit", "antiHit"].includes(stroke.kind)
  const shallowControl = short && !shallowAttack
  const stayShortGoal = shallowControl && !sweep
  const defense = sweep && !short && ["block", "knock", "chop"].includes(stroke.kind)
  // A short carry over the table still needs a low touch. Allow a wider
  // band for a long carry from behind the end line. The nominal pace
  // affects the search, never the collision or the measured spin.
  const carry = clamp((Math.abs(ball.p[1]) - COURT.halfLength / 2) / (COURT.halfLength / 2), 0, 1)
  const arc = stroke.kind === "chop" ? .28 : .047 + carry * .103
  const speeds = defense ? defensiveSpeeds(ball, target, pace, arc) : shallowControl
    ? [3.05, 2.7, 3.45, 2.4, 3.8, 2.15, 4.25, 4.8, 5.4, 6.1]
    : shallowAttack
      ? [pace * .78, pace * .68, pace * .88, pace * .58, pace, 3.8, 3.2, 2.7, 2.3]
      : [pace, pace * 1.15, pace * 1.30, pace * .9, pace * .80, pace * .70, pace * .6]
  if (sweep && !short && !defense) {
    // Long carries can force a lob on the original pace grid. Estimate one
    // more candidate from a parabola through contact, net and bounce, with
    // the same approximate drag correction as the time seed below. It must
    // still pass normal/tangential impact, flight, speed and target checks.
    const a = Math.abs(ball.p[1]), b = Math.abs(target[1])
    const rise = COURT.net + (stroke.clearance ?? .069) - (ball.p[2] - radius) * b / (a + b)
    // Keep a soft block below the nominal block pace. The wider envelope
    // for active pips uses the existing upper probe for a compact hit.
    const limit = rubber.pace * (stroke.kind === "softBlock" ? STROKES.bhBlock.pace : STROKES.bhPipHit.pace * 1.30)
    const estimate = rise > 0 ? Math.sqrt(FLIGHT_COEFFS.gravity * a * b / (2 * rise)) * (1 + .08 * (a + b)) : limit
    const probe = Math.min(limit, estimate)
    if (probe > speeds[2]) speeds.splice(3, 0, probe)
  }
  const targets = shallowControl && !exact ? [target, [target[0] * .80, target[1] * .89, radius],
    [target[0] * .80, target[1] * 1.26, radius]] : [target]
  // A wide touch may need a little more cross-table travel to shed
  // incoming spin while staying short. Probe the outward counterpart to
  // the inward offset above, inside the same zone and target tolerance.
  // Do not move an exact point or replace an already playable short ball.
  const outer = !exact && needsBackspin && stroke.kind === "short" && target[0] !== 0
    ? [target[0] * 1.20, target[1] * 1.26, radius] : null
  if (outer && norm(sub(outer, target)) < targetTolerance) targets.push(outer)
  for (const destination of targets) {
    if (destination === outer && best?.meetsGoal) break
    if (destination !== target && best?.playable && best.score < (stroke.kind === "flatPush" ? .075 : .22)) break
    const delta = sub(destination, ball.p)
    const distance = Math.abs(delta[1])
    for (const speed of speeds) {
      const time = Math.max(.125, distance / speed * (1 + .08 * distance))
      const launch = params => {
        const v = [params[0], shotDirection * speed, params[1]]
        return strike(ball, prepare(v), rubber)
      }
      const landingError = flight => {
        const hit = flight.hit?.p ?? [10 * xSign, 10 * shotDirection]
        return [hit[0] - destination[0], hit[1] - destination[1]]
      }
      // RK2 at dt=0.010s has <0.4mm error for fast inner Newton aiming on non-exact zone probes;
      // user-selected exact points, final outcome, and returned trajectory always integrate at exact dt=0.005s.
      const aimStep = exact || stroke.kind === "flatPush" ? dt : .010
      const [vx, vz] = aim([delta[0] / time, delta[2] / time + 4.9 * time],
        params => landingError(freeFlight(launch(params), { checkNet: false, stepSize: aimStep })),
        [[-8, 8], [-5, ball.p[2] < radius ? 9 : 7]], exact || stroke.kind === "flatPush" ? 7 : 6, exact || stroke.kind === "flatPush" ? .003 : .0035, 1, xSign)
      const velocity = [vx, shotDirection * speed, vz]
      const motion = prepare(velocity)
      const launchState = strike(ball, motion, rubber)
      const outcome = freeFlight(launchState, { stopAtNet: true, stopAtTable: true, travel: shotDirection })
      const producedSpin = spinAt(launchState).top
      const heading = unit([vx, shotDirection * speed, 0])
      const intendedTop = sweep ? null : dot(spin, [-heading[1], heading[0], 0])
      const gap = outcome.net?.clearance ?? -.5
      const onTargetHalf = !!(outcome.hit && insideHalf(outcome.hit.p, shotDirection))
      const bounced = onTargetHalf && !outcome.net?.blocked && !outcome.table?.blocked ? bounce(outcome.hit) : null
      const nextBounce = bounced ? freeFlight(bounced, { checkNet: false, stepSize: aimStep }).hit : null
      const staysShort = !!(nextBounce && insideHalf(nextBounce.p, shotDirection))
      const error = norm(landingError(outcome))
      const margin = stayShortGoal && staysShort ?
        Math.min(COURT.halfLength - Math.abs(nextBounce.p[1]), COURT.halfWidth - Math.abs(nextBounce.p[0])) : 1
      const preferredClearance = shallowControl ? .047 : stroke.clearance ?? .069
      // A legal landing alone does not make this a successful push/touch. Check
      // its post-bounce spin as well, leaving a small margin above air decay.
      const losesBackspin = needsBackspin && (!bounced || spinAt(bounced).top >= -12)
      // A flat push mainly sends the ball forward. Among playable solutions,
      // prefer ones that introduce less sideways deflection at the bounce.
      const bounceTurn = stroke.kind === "flatPush" && bounced
        ? Math.abs(cross(unit([...outcome.hit.v.slice(0, 2), 0]), unit([...bounced.v.slice(0, 2), 0]))[2])
        : 0
      const lengthPenalty = (stayShortGoal && !staysShort || !short && staysShort) ? 3 : 0
      // A lower arc inside the safety band is not worth turning a block
      // into a drive. Compare the actual moving-blade and rebound terms.
      let cost = Math.abs(gap - preferredClearance) + Math.abs(speed - speeds[0]) * .025
      if (defense) {
        const u = dot(motion.velocity, motion.normal)
        const passive = -rubber.elasticity * dot(ball.v, motion.normal)
        const excess = Math.max(0, (1 + rubber.elasticity) * u - passive)
        cost = Math.max(0, Math.min(preferredClearance, arc) - gap, gap - arc) +
          carry * (.03 * Math.abs(u) + .04 * excess) + .02 * Math.abs(norm(launchState.v) - pace)
      }
      const score = error * 3 + cost +
        (gap < .020 ? 4 : 0) + lengthPenalty +
        Math.max(0, .10 - margin) +
        (sweep ? 0 : Math.abs(producedSpin - intendedTop) / Math.max(100, Math.abs(intendedTop)) * .6) +
        (losesBackspin ? 6 : 0) + bounceTurn * .7
      // Rank playable trajectories first. Keep the best miss for the failure display.
      const playable = !!(outcome.hit && insideHalf(outcome.hit.p, shotDirection) &&
        !outcome.net?.blocked && !outcome.table?.blocked && norm(motion.velocity) <= maxRacketSpeed)
      if (!best || (playable === best.playable ? score < best.score : playable)) {
        best = { velocity, motion, playable, score, meetsGoal: playable && !losesBackspin && !lengthPenalty }
      }
      if (!defense && playable && !losesBackspin && lengthPenalty === 0 && gap >= .020 && (
        (stroke.kind === "flatPush" ? score < .014 : !shallowControl && stroke.kind !== "flick" && score < .042) ||
        (shallowControl && stroke.kind !== "flatPush" && gap <= (stayShortGoal ? .14 : .085) && error < .045 && score < .16)
      )) break
    }
  }
  return best
}

function racketMotion(ball, launch, intendedSpin, expectedSpin, rubber) {
  const kick = sub(launch, ball.v)
  const along = unit(kick)
  // One contact impulse cannot independently prescribe all three spin components.
  // Preserve the stroke's topspin/backspin first; use the remaining grip to adjust
  // sidespin. Scaling the whole desired spin change erases backspin on side-under
  // serves when cancellation of their large sidespin consumes the available grip.
  const heading = unit([launch[0], launch[1], 0])
  const topAxis = [-heading[1], heading[0], 0]
  const topResponse = mul(cross(kick, topAxis), -1 / (inertia * radius))
  const topDirection = unit(topResponse)
  const sideDirection = unit(cross(along, topDirection))
  const maxOffset = rubber.friction / Math.hypot(1, rubber.friction) - 1e-6
  const topOffset = clamp(dot(sub(intendedSpin, expectedSpin), topAxis) / (norm(topResponse) || 1), -maxOffset, maxOffset)
  const sideResponse = mul(cross(kick, [0, 0, 1]), -1 / (inertia * radius))
  const remaining = Math.sqrt(Math.max(0, maxOffset ** 2 - topOffset ** 2))
  const sideGain = dot(sideDirection, sideResponse)
  const sideOffset = Math.abs(sideGain) < 1e-8 ? 0 : clamp(
    (intendedSpin[2] - expectedSpin[2] - topOffset * dot(topDirection, sideResponse)) / sideGain,
    -remaining, remaining,
  )
  const offset = add(mul(topDirection, topOffset), mul(sideDirection, sideOffset))
  const normal = add(mul(along, Math.sqrt(1 - dot(offset, offset))), offset)
  const normalKick = dot(kick, normal)
  const contactVelocity = add(ball.v, cross(expectedSpin, mul(normal, -radius)))
  const velocity = add(
    add(tangent(contactVelocity, normal), mul(tangent(kick, normal), (1 + 1 / inertia) / rubber.tangentFactor)),
    mul(normal, dot(ball.v, normal) + normalKick / (1 + rubber.elasticity)),
  )
  return { normal, velocity }
}

function strike(ball, motion, rubber) {
  return rebound(ball, motion.normal, motion.velocity, rubber.elasticity, rubber.friction, rubber.tangentFactor)
}

function needsUnderReturn(ball, stroke) {
  return ["short", "push"].includes(stroke.kind) && verticalSpin(spinAt(ball)) === "under"
}

function strokeContact(previous, shot, hands) {
  if (shot.contactTime == null) return contactFor(previous, shot.tech, hands)
  const ball = contactAt(previous, shot.contactTime, { hands })
  if (!ball?.available || !previous.reboundStates?.length) return ball
  const check = evaluateContactWindowAt(previous, shot.tech, ball.t, hands)
  if (!check.allowed) {
    return { ...ball, available: false, status: "unavailable", rejectionKind: check.rejectionKind, issue: check.rejectionReason }
  }
  const { regime, clearanceStatus, clearanceNote } = check.window
  return { ...ball, regime, clearanceStatus, clearanceNote }
}

// Read the spin at impact for both the solver and a fixed-motion replay.
function profileAtContact(profile, ball) {
  return profile.neutralProfile && verticalSpin(ball) === "neutral" ? STROKES[profile.neutralProfile] : profile
}

function returnTarget(shot, stroke, actor, hands) {
  return targetPoint(shot.zone, other(actor), hands, shot.point, stroke)
}

const returnCache = new WeakMap()

export function simulateReturn(previous, shot, actor, hands, adjustment = "read", spread = false) {
  if (!previous?.valid || !previous.follow) return null
  const hittingFace = effectiveStrokeFace(shot.tech, shot.face)
  const rubberId = rubberFor(hands, actor, hittingFace)
  const cacheKey = `${shot.tech}|${shot.zone}|${shot.point ? `${shot.point.lateral},${shot.point.depth}` : ""}|${shot.contactTime ?? ""}|${hittingFace}|${rubberId}|${actor}|${hands.myHand ?? "right"}|${hands.hand}|${adjustment}|${spread ? 1 : 0}`
  const prevCache = returnCache.get(previous)
  if (prevCache?.has(cacheKey)) return prevCache.get(cacheKey)
  const storeReturn = value => {
    let map = returnCache.get(previous)
    if (!map) { map = new Map(); returnCache.set(previous, map) }
    if (map.size >= 96) map.delete(map.keys().next().value)
    map.set(cacheKey, value)
    return value
  }
  const profile = STROKES[shot.tech]
  const ball = strokeContact(previous, shot, hands)
  const stroke = profileAtContact(profile, ball?.available ? ball : previous)
  const target = returnTarget(shot, stroke, actor, hands)
  const blocked = blockedNetPlacement(target, actor)
  if (blocked) return storeReturn({ ...blocked, tech: shot.tech })
  const rubber = RUBBER_CONTACT[rubberId]
  const travel = direction(actor)
  if (!ball?.available) return { valid: false, status: ball?.status ?? "unavailable", points: [], tech: shot.tech,
    rejectionKind: ball?.rejectionKind ?? "unavailable",
    issue: ball?.issue || (previous.short && (stroke.kind === "loop" || stroke.kind === "counter") ? "球未出台，没有完整引拍空间" : "击球窗口过低或过晚，试试更早触球的技术") }
  const short = zoneInfo(shot.zone).length === "short"
  const heading = unit([target[0] - ball.p[0], target[1] - ball.p[1], 0])
  // In court coordinates retained spin keeps its axis. Reversing the flight
  // direction then makes incoming topspin read as outgoing backspin.
  let sweep = controlSweep(stroke, handSign(actor, hands), rubberId, ball.top)
  const dampingBlock = stroke.kind === "punchBlock"
  const pushesBackspin = needsUnderReturn(ball, stroke)
  const retention = rubber.carry * (dampingBlock ? 1 : pushesBackspin ? .25 : .78)
  // Touch and fast deep push still call for deliberate friction on
  // underspin. An ordinary control push uses its own gear's brush target.
  // These weights never change the friction limit or guarantee backspin.
  const deepPush = pushesBackspin && stroke.depth > 1.2
  const brushWeight = pushesBackspin && stroke.kind === "short" ? 1 :
    deepPush ? Math.max(.78, rubber.brush) : rubber.brush
  const spinTarget = deepPush ? Math.min(stroke.spin, Math.max(-315, ball.top - 16)) : stroke.spin
  const topspin = spinTarget * brushWeight
  const brush = sweep ? null : add([-heading[1] * topspin, heading[0] * topspin, (stroke.side ?? 0) * rubber.brush * handSign(actor, hands)],
    mul(ball.w, retention))
  const launch = aimReturn(ball, brush, target, travel, stroke, short, !!shot.point, rubber, forehand(actor, hands), sweep)
  if (!launch) return null
  let motion = launch.motion
  if (adjustment === "fixed") {
    const ignoreSide = spinProfile(ball).hasSide
    const expectedSpin = ignoreSide ? [ball.w[0], ball.w[1], 0] : [0, 0, 0]
    sweep = controlSweep(stroke, handSign(actor, hands), rubberId, ignoreSide ? ball.top : 0)
    motion = sweep
      ? sweptMotion(ball, launch.velocity, sweep, expectedSpin, rubber)
      : racketMotion(ball, launch.velocity, brush, expectedSpin, rubber)
  }
  const struck = strike(ball, motion, rubber)
  const flight = freeFlight(struck, { track: true, stopAtNet: true, stopAtTable: true, travel })
  const result = resultFor(flight, actor, hands)
  result.target = target
  result.tech = shot.tech
  result.face = hittingFace
  result.rubber = rubberId
  result.targetError = result.landing ? norm(sub(result.landing, target)) : Infinity
  result.racketSpeed = norm(motion.velocity)
  result.contactTime = ball.t
  // Signed velocity components along the blade normal, in m/s. These
  // contributions add up to the launched normal velocity, not human power.
  const passiveNormal = -rubber.elasticity * dot(ball.v, motion.normal)
  const addedNormal = (1 + rubber.elasticity) * dot(motion.velocity, motion.normal)
  result.provenance = {
    specified: {
      tech: shot.tech, zone: shot.zone, point: shot.point ?? null,
      face: shot.face ?? null, contactTime: shot.contactTime ?? null, adjustment, rubber: rubberId,
    },
    solved: {
      contactTime: ball.t, contactPoint: ball.p, targetPoint: target,
      aimedVelocity: launch.velocity, intendedSpin: brush, sweep, passiveNormal, addedNormal,
      racketNormal: motion.normal, racketVelocity: motion.velocity, racketSpeed: result.racketSpeed,
    },
    actual: {
      netClearance: result.net?.clearance ?? null, tableCollision: result.table,
      landing: result.landing ?? null, zone: result.zone, targetError: result.targetError,
      launchVelocity: struck.v, launchSpin: struck.w,
      incomingSpin: spinAt(ball), preBounceSpin: result.beforeBounce,
      postBounceSpin: result.valid ? spinAt(result.reboundStates[0]) : null,
      arrivalSpin: result.valid ? spinAt(result.contact) : null,
      secondBounce: result.secondBounce, tablePlaneCrossing: result.tablePlaneCrossing,
      floorImpact: result.floorImpact, exits: result.exits,
    },
  }
  if (result.table?.blocked) {
    result.valid = false
    result.status = "table"
    result.issue = result.table.kind === "ownHalf" ? "回球先碰本方台面，无法直接过网" : "低位回球撞到台边或穿台，请抬高弧线或调整触球位置"
  }
  if (result.racketSpeed > maxRacketSpeed) { result.valid = false; result.status = "unavailable"; result.issue = "这条线路需要过大的拍速，换一个落点" }
  if (result.valid && adjustment === "read" && needsUnderReturn(ball, stroke) && verticalSpin(result) !== "under") {
    // This is a solver limitation, not proof that a human cannot play the shot.
    // Never relabel a wrong-spin trajectory or use it for the next-board advice.
    result.valid = false
    result.status = "unresolved"
    result.issue = "暂未算出保留下旋的这条线路，请微调落点或换一种接法。"
  }
  if (spread) {
    result.spread = [[-.030, 0], [.030, 0], [0, -.018], [0, .018], [-.020, .012], [.020, -.012]].flatMap(([side, rise]) => {
      const normal = unit(add(motion.normal, [side, 0, rise]))
      const sample = freeFlight(strike(ball, { normal, velocity: motion.velocity }, rubber), { stopAtNet: true })
      return sample.hit && insideHalf(sample.hit.p, travel) ? [sample.hit.p] : []
    })
  }
  result.origin = ball.p
  return storeReturn(adjustment === "read" ? checkSelectedPlacement(result, shot) : result)
}

// Simulate a return using a PRE-COMMITTED paddle normal and velocity (no inverse re-solving!).
// Used by R07 committed-preparation robustness tests to evaluate real rigid-body impact & flight
// when the actual ball differs from the player's early expectation.
export function simulateWithPaddleMotion(previous, shot, motion, actor, hands) {
  if (!previous?.valid || !previous.follow || !motion?.normal || !motion?.velocity) return null
  const profile = STROKES[shot.tech]
  if (!profile) return null
  const hittingFace = effectiveStrokeFace(shot.tech, shot.face)
  const rubberId = rubberFor(hands, actor, hittingFace)
  const rubber = RUBBER_CONTACT[rubberId]
  const travel = direction(actor)
  const ball = strokeContact(previous, shot, hands)
  if (!ball?.available) {
    return {
      valid: false,
      contacted: false,
      status: ball?.status ?? "unavailable",
      points: [],
      tech: shot.tech,
      issue: ball?.issue || "指定触球时刻无法触球",
    }
  }
  const validVector = v => v?.length === 3 && v.every(Number.isFinite)
  if (!validVector(motion.normal) || !validVector(motion.velocity) || norm(motion.normal) < 1e-9) {
    return { valid: false, contacted: false, status: "unavailable", points: [], tech: shot.tech, issue: "拍面法线或拍速无效" }
  }
  const nUnit = unit(motion.normal)
  if (dot(sub(ball.v, motion.velocity), nUnit) >= 0) {
    return { valid: false, contacted: false, status: "unavailable", points: [], tech: shot.tech, issue: "球与拍面没有相向接触" }
  }
  const applied = { normal: nUnit, velocity: [...motion.velocity] }
  const struck = strike(ball, applied, rubber)
  const flight = freeFlight(struck, { track: true, stopAtNet: true, stopAtTable: true, travel })
  const result = resultFor(flight, actor, hands)
  const stroke = profileAtContact(profile, ball)
  const target = shot.zone ? returnTarget(shot, stroke, actor, hands) : null
  result.contacted = true
  result.target = target
  result.tech = shot.tech
  result.face = hittingFace
  result.rubber = rubberId
  result.targetError = result.landing && target ? norm(sub(result.landing, target)) : Infinity
  result.racketSpeed = norm(applied.velocity)
  result.contactTime = ball.t
  result.origin = ball.p
  if (result.table?.blocked) {
    result.valid = false
    result.status = "table"
    result.issue = result.table.kind === "ownHalf" ? "回球先碰本方台面" : "低位回球撞到台边或穿台"
  }
  // Classify out-of-bounds direction (outLong vs outSide) when the ball misses the opponent's half.
  let flightOutcome = result.valid ? "in" : result.status
  if (!result.valid && result.status === "out") {
    const endP = flight.hit?.p ?? flight.floor?.p ?? flight.states.at(-1)?.p
    if (endP) {
      if (Math.abs(endP[0]) > COURT.halfWidth && Math.abs(endP[1]) <= COURT.halfLength + 0.15) {
        flightOutcome = "outSide"
      } else if (endP[1] * travel > COURT.halfLength) {
        flightOutcome = "outLong"
      } else if (endP[1] * travel <= 0) {
        flightOutcome = "shortOfNet"
      } else {
        flightOutcome = "outSide"
      }
    }
  }
  result.flightOutcome = flightOutcome
  return result
}

export function analyze(mode, hands, shots, adjustment = "read", focus = -1) {
  const results = []
  const players = hands.rubbers || !shots[0]?.rubbers ? hands : { ...hands, rubbers: shots[0].rubbers }
  for (let i = 0; i < shots.length; i++) {
    const actor = shotActor(mode, i)
    const result = i === 0 ? simulateServe(shots[i], actor, players) :
      simulateReturn(results[i - 1], shots[i], actor, players, i === focus ? adjustment : "read", i === focus)
    results.push(result)
  }
  return results
}

export function verticalSpin(result) {
  // Do not hide weak backspin in the neutral band: it still needs lift. The
  // small noise floor and wider topspin band are tactical, uncalibrated cutoffs.
  return result.top > 80 ? "top" : result.top < -10 ? "under" : "neutral"
}

// Teaching bands (rad/s at the sampled instant), not material constants.
// Keep sidespin independent: small vertical spin does not mean a dead ball.
export const WEAK_UNDERSPIN_MAX_ABS = 80

export function spinProfile(result) {
  const spin = verticalSpin(result)
  return {
    spin,
    weakUnder: spin === "under" && -result.top < WEAK_UNDERSPIN_MAX_ABS,
    weakTop: spin === "neutral" && result.top >= 30,
    hasSide: Math.abs(result.side ?? 0) >= 50,
  }
}

export function spinDescription(result) {
  const { spin, weakTop, weakUnder, hasSide } = spinProfile(result)
  const vertical = { top: "上旋", under: weakUnder ? "弱下旋" : "下旋", neutral: weakTop ? "弱上旋" : "" }[spin]
  if (!hasSide) return vertical || "近似不转"
  const side = result.side < 0 ? "左侧" : "右侧"
  return weakTop || weakUnder ? side + "旋（带" + vertical + "）" : side + (vertical || "旋")
}

export function isHalfLong(result) {
  if (result.exit?.edge !== "end" || !result.follow?.hit?.p) return false
  const excess = Math.abs(result.follow.hit.p[1]) - COURT.halfLength
  return excess >= 0 && excess <= .18 && result.exit.p[2] < COURT.net + radius
}

export function secondBounceDescription(result) {
  if (isHalfLong(result)) return "二跳出台 · 底线临界"
  if (result.exit) return "二跳出台 · " + (result.exit.edge === "side" ? "侧边" : "底线")
  return result.short ? "二跳台内" : ""
}

export function clearanceDescription(result) {
  const clearance = result.net?.clearance
  return clearance == null ? "—" : clearance < .025 ? "贴网" : clearance < .085 ? "低" : clearance < .165 ? "中等" : "偏高"
}

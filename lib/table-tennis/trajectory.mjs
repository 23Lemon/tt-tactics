// Continuous space-time trajectory sampling, collision geometry, and event timelines.
// Units: metres (m), seconds (s), radians/second (rad/s).
// World frame: x across table, y along table (+y toward opponent half), z upward from tabletop (z = 0).

const clamp = (n, low, high) => Math.max(low, Math.min(n, high))
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const mul = (v, n) => [v[0] * n, v[1] * n, v[2] * n]
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]

// Air-flight parameters (40+ plastic ball, m = 2.7 g, r = 0.02 m):
// dragCoeff = 0.145 m^-1 (C_d ≈ 0.51), magnusCoeff = 0.00065 s, spinDecay = 0.08 s^-1, g = 9.81 m/s^2.
export const FLIGHT_COEFFS = Object.freeze({
  drag: .145,
  magnus: .00065,
  spinDecay: .08,
  gravity: 9.81,
})

function acceleration(v, w) {
  const drag = -FLIGHT_COEFFS.drag * Math.hypot(v[0], v[1], v[2])
  const m = FLIGHT_COEFFS.magnus
  return [
    v[0] * drag + (w[1] * v[2] - w[2] * v[1]) * m,
    v[1] * drag + (w[2] * v[0] - w[0] * v[2]) * m,
    v[2] * drag + (w[0] * v[1] - w[1] * v[0]) * m - FLIGHT_COEFFS.gravity,
  ]
}

// 2nd-order midpoint (RK2) integration step for smooth time-step convergence.
export function stepBallState(p, v, w, stepDt) {
  if (stepDt <= 0) return { p: [...p], v: [...v], w: [...w] }
  const halfDt = .5 * stepDt
  const a1 = acceleration(v, w)
  const vm = [v[0] + a1[0] * halfDt, v[1] + a1[1] * halfDt, v[2] + a1[2] * halfDt]
  const midDecay = 1 - FLIGHT_COEFFS.spinDecay * halfDt
  const wm = [w[0] * midDecay, w[1] * midDecay, w[2] * midDecay]
  const a2 = acceleration(vm, wm)
  const newV = [v[0] + a2[0] * stepDt, v[1] + a2[1] * stepDt, v[2] + a2[2] * stepDt]
  const newP = [
    p[0] + (v[0] + newV[0]) * halfDt,
    p[1] + (v[1] + newV[1]) * halfDt,
    p[2] + (v[2] + newV[2]) * halfDt,
  ]
  const decay = Math.exp(-FLIGHT_COEFFS.spinDecay * stepDt)
  const newW = [w[0] * decay, w[1] * decay, w[2] * decay]
  return { p: newP, v: newV, w: newW }
}

export function pointInsideTableBox(p, court) {
  const { halfWidth, halfLength, tableThickness, radius } = court
  const dx = p[0] - clamp(p[0], -halfWidth, halfWidth)
  const dy = p[1] - clamp(p[1], -halfLength, halfLength)
  const dz = p[2] - clamp(p[2], -tableThickness, 0)
  return dx * dx + dy * dy + dz * dz < (radius - 1e-5) ** 2
}

// Analytic swept-sphere vs tabletop AABB [-W, W] x [-L, L] x [-T, 0] collision check.
// Detects table-edge hits, underside hits, pass-throughs, and illegal own-half bounces.
// Returns null if clear or if the contact is an allowed top-surface landing.
export function tableImpact(from, to, end, court, { travel = null, allowOwnHalf = false, allowTargetTop = true } = {}) {
  const { halfWidth: W, halfLength: L, tableThickness: T, radius: R } = court
  // Fast AABB rejection for normal high-flying segments.
  if (Math.min(from[2], to[2]) > R + 1e-6 || Math.max(from[2], to[2]) < -T - R - 1e-6) return null
  if (Math.min(from[0], to[0]) > W + R + 1e-6 || Math.max(from[0], to[0]) < -W - R - 1e-6) return null
  if (Math.min(from[1], to[1]) > L + R + 1e-6 || Math.max(from[1], to[1]) < -L - R - 1e-6) return null

  const velocity = sub(to, from)
  const cuts = [0, end]
  for (const [axis, plane] of [[0, -W], [0, W], [1, -L], [1, L], [2, -T], [2, 0]]) {
    if (Math.abs(velocity[axis]) < 1e-12) continue
    const frac = (plane - from[axis]) / velocity[axis]
    if (frac > 0 && frac < end) cuts.push(frac)
  }
  cuts.sort((a, b) => a - b)

  for (let i = 1; i < cuts.length; i++) {
    const lo = cuts[i - 1], hi = cuts[i]
    if (hi - lo < 1e-12) continue
    const [x, y, z] = mix(from, to, lo)
    const [mx, my, mz] = mix(from, to, (lo + hi) * .5)
    const offset = [
      x - clamp(x, -W, W),
      y - clamp(y, -L, L),
      z - clamp(z, -T, 0),
    ]
    const delta = [
      Math.abs(mx) > W ? velocity[0] : 0,
      Math.abs(my) > L ? velocity[1] : 0,
      mz > 0 || mz < -T ? velocity[2] : 0,
    ]
    const speedSq = dot(delta, delta)
    const residual = dot(offset, offset) - R * R
    const approach = dot(offset, delta)

    let hitFrac = null
    if (residual < -1e-7) {
      hitFrac = lo
    } else if (residual <= 1e-7) {
      // Touching boundary at lo: only counts as impact if moving inward (not lifting off after bounce).
      if (approach < -1e-9) hitFrac = lo
    } else if (speedSq > 1e-15 && approach < 0) {
      const disc = approach * approach - speedSq * residual
      if (disc >= 0) {
        const first = (-approach - Math.sqrt(disc)) / speedSq
        if (first >= 0 && first <= hi - lo) hitFrac = lo + first
      }
    }

    if (hitFrac == null) continue
    const p = mix(from, to, hitFrac)
    const onTopFace = Math.abs(p[0]) <= W + 1e-5 && Math.abs(p[1]) <= L + 1e-5 &&
      p[2] >= R - 5e-4 && velocity[2] < 0

    if (onTopFace) {
      const onOpponentHalf = travel == null ? true : p[1] * travel > 0
      const onOwnHalf = travel != null && p[1] * travel <= 0
      if (onOpponentHalf && allowTargetTop) return null
      if (onOwnHalf && allowOwnHalf) return null
      return { fraction: hitFrac, p, kind: onOwnHalf ? "ownHalf" : "top", blocked: true }
    }

    let kind = "tableThrough"
    const outsideX = Math.abs(p[0]) > W + 1e-4
    const outsideY = Math.abs(p[1]) > L + 1e-4
    if (outsideX && outsideY) kind = "corner"
    else if (outsideY) kind = "endEdge"
    else if (outsideX) kind = "sideEdge"
    else if (p[2] < -T - 1e-4) kind = "underside"
    return { fraction: hitFrac, p, kind, blocked: true }
  }
  return null
}

function spinComponents(ball) {
  if (!ball) return { top: 0, side: 0 }
  const speed = Math.hypot(ball.v[0], ball.v[1]) || 1
  const hx = ball.v[0] / speed, hy = ball.v[1] / speed
  return { top: -hy * ball.w[0] + hx * ball.w[1], side: ball.w[2] }
}

function interpolateCrossing(states, valueOf, threshold, startIdx = 1) {
  for (let i = startIdx; i < states.length; i++) {
    const a = states[i - 1], b = states[i]
    const va = valueOf(a), vb = valueOf(b)
    if (va <= threshold && vb > threshold) {
      const frac = clamp((threshold - va) / (vb - va || 1), 0, 1)
      const stepDt = (b.t - a.t) * frac
      const exact = stepBallState(a.p, a.v, a.w, stepDt)
      return { ...exact, t: a.t + stepDt, index: i }
    }
  }
  return null
}

function interpolateApex(states) {
  if (!states?.length) return null
  for (let i = 1; i < states.length; i++) {
    const a = states[i - 1], b = states[i]
    if (a.v[2] >= 0 && b.v[2] <= 0) {
      const frac = a.v[2] === b.v[2] ? 0 : clamp(a.v[2] / (a.v[2] - b.v[2]), 0, 1)
      const stepDt = (b.t - a.t) * frac
      const exact = stepBallState(a.p, a.v, a.w, stepDt)
      return { ...exact, t: a.t + stepDt, height: exact.p[2] }
    }
  }
  const best = states.reduce((acc, s) => s.p[2] > acc.p[2] ? s : acc, states[0])
  return { ...best, height: best.p[2] }
}

function makeEvent({ type, kind, isRealCollision, isProjection, tFromShot, tFromBounce, state, meta = {} }, court) {
  const spin = spinComponents(state)
  return {
    type,
    kind,
    isRealCollision,
    isProjection,
    tFromShot,
    tFromBounce,
    p: state.p,
    v: state.v,
    w: state.w,
    centerHeight: state.p[2],
    bottomHeight: state.p[2] - court.radius,
    top: spin.top,
    side: spin.side,
    ...meta,
  }
}

export function buildTrajectory({
  points,
  serviceBounceState = null,
  net = null,
  table = null,
  hit = null,
  good = false,
  short = false,
  follow = null,
  floorLeg = null,
  travel,
  receiverForehandSign,
  court,
}) {
  const flightTime = hit?.t ?? points.at(-1)?.t ?? 0
  const events = []

  if (points.length) {
    events.push(makeEvent({
      type: "racketContact",
      kind: "collision",
      isRealCollision: true,
      isProjection: false,
      tFromShot: points[0].t ?? 0,
      tFromBounce: good ? -(flightTime - (points[0].t ?? 0)) : null,
      state: points[0],
    }, court))
  }

  if (serviceBounceState) {
    events.push(makeEvent({
      type: "serverBounce",
      kind: "collision",
      isRealCollision: true,
      isProjection: false,
      tFromShot: serviceBounceState.t,
      tFromBounce: good ? serviceBounceState.t - flightTime : null,
      state: serviceBounceState,
    }, court))
  }

  if (table?.blocked) {
    events.push(makeEvent({
      type: "tableImpact",
      kind: "collision",
      isRealCollision: true,
      isProjection: false,
      tFromShot: table.t ?? points.at(-1)?.t ?? 0,
      tFromBounce: null,
      state: { p: table.p, v: table.v ?? [0, 0, 0], w: table.w ?? [0, 0, 0] },
      meta: { impactKind: table.kind, blocked: true },
    }, court))
  }

  if (net) {
    events.push(makeEvent({
      type: net.blocked ? "netImpact" : "netCrossing",
      kind: net.blocked ? "collision" : "crossing",
      isRealCollision: !!net.blocked,
      isProjection: false,
      tFromShot: net.t ?? null,
      tFromBounce: good && net.t != null ? net.t - flightTime : null,
      state: { p: net.p, v: net.v ?? [0, 0, 0], w: net.w ?? [0, 0, 0] },
      meta: { clearance: net.clearance, blocked: !!net.blocked },
    }, court))
  }

  let reboundStates = []
  let apex = null
  let secondBounce = null
  let tablePlaneCrossing = null
  let floorImpact = null
  let playableWindow = null
  const exits = {
    side: null,
    end: null,
    firstEdge: null,
    secondEdge: null,
    firstBodyClearEdge: null,
    tableBodyClear: null,
  }

  if (good && hit && follow?.states?.length) {
    events.push(makeEvent({
      type: "receiverBounce",
      kind: "collision",
      isRealCollision: true,
      isProjection: false,
      tFromShot: flightTime,
      tFromBounce: 0,
      state: { p: hit.p, v: follow.states[0].v, w: follow.states[0].w },
      meta: { preBounceV: hit.v, preBounceW: hit.w },
    }, court))

    reboundStates = short || !floorLeg?.states?.length
      ? follow.states
      : [...follow.states, ...floorLeg.states.slice(1)]

    apex = interpolateApex(reboundStates)
    if (apex) {
      events.push(makeEvent({
        type: "apex",
        kind: "extremum",
        isRealCollision: false,
        isProjection: false,
        tFromShot: flightTime + apex.t,
        tFromBounce: apex.t,
        state: apex,
      }, court))
    }

    const sideCenter = interpolateCrossing(reboundStates, s => Math.abs(s.p[0]), court.halfWidth)
    const sideBody = interpolateCrossing(reboundStates, s => Math.abs(s.p[0]), court.halfWidth + court.radius)
    const endCenter = interpolateCrossing(reboundStates, s => s.p[1] * travel, court.halfLength)
    const endBody = interpolateCrossing(reboundStates, s => s.p[1] * travel, court.halfLength + court.radius)

    if (sideCenter) {
      const sideDirection = sideCenter.p[0] * receiverForehandSign >= 0 ? "fh" : "bh"
      exits.side = {
        direction: sideDirection,
        centerCross: { ...sideCenter, tFromShot: flightTime + sideCenter.t, tFromBounce: sideCenter.t, direction: sideDirection },
        bodyClear: sideBody ? { ...sideBody, tFromShot: flightTime + sideBody.t, tFromBounce: sideBody.t, direction: sideDirection } : null,
      }
      events.push(makeEvent({
        type: "sideCenterCross",
        kind: "crossing",
        isRealCollision: false,
        isProjection: false,
        tFromShot: flightTime + sideCenter.t,
        tFromBounce: sideCenter.t,
        state: sideCenter,
        meta: { edge: "side", sideDirection, clearanceType: "center" },
      }, court))
      if (sideBody) {
        events.push(makeEvent({
          type: "sideBodyClear",
          kind: "crossing",
          isRealCollision: false,
          isProjection: false,
          tFromShot: flightTime + sideBody.t,
          tFromBounce: sideBody.t,
          state: sideBody,
          meta: { edge: "side", sideDirection, clearanceType: "body" },
        }, court))
      }
    }

    if (endCenter) {
      exits.end = {
        centerCross: { ...endCenter, tFromShot: flightTime + endCenter.t, tFromBounce: endCenter.t },
        bodyClear: endBody ? { ...endBody, tFromShot: flightTime + endBody.t, tFromBounce: endBody.t } : null,
      }
      events.push(makeEvent({
        type: "endCenterCross",
        kind: "crossing",
        isRealCollision: false,
        isProjection: false,
        tFromShot: flightTime + endCenter.t,
        tFromBounce: endCenter.t,
        state: endCenter,
        meta: { edge: "end", clearanceType: "center" },
      }, court))
      if (endBody) {
        events.push(makeEvent({
          type: "endBodyClear",
          kind: "crossing",
          isRealCollision: false,
          isProjection: false,
          tFromShot: flightTime + endBody.t,
          tFromBounce: endBody.t,
          state: endBody,
          meta: { edge: "end", clearanceType: "body" },
        }, court))
      }
    }

    const centerOrder = [
      sideCenter ? ["side", sideCenter.t] : null,
      endCenter ? ["end", endCenter.t] : null,
    ].filter(Boolean).sort((a, b) => a[1] - b[1])
    if (centerOrder[0]) exits.firstEdge = centerOrder[0][0]
    if (centerOrder[1]) exits.secondEdge = centerOrder[1][0]

    const bodyOrder = [
      sideBody ? ["side", sideBody] : null,
      endBody ? ["end", endBody] : null,
    ].filter(Boolean).sort((a, b) => a[1].t - b[1].t)
    if (bodyOrder[0]) {
      exits.firstBodyClearEdge = bodyOrder[0][0]
      exits.tableBodyClear = {
        ...bodyOrder[0][1],
        edge: bodyOrder[0][0],
        tFromShot: flightTime + bodyOrder[0][1].t,
        tFromBounce: bodyOrder[0][1].t,
      }
    }

    if (short && follow.hit) {
      secondBounce = {
        ...follow.hit,
        tFromShot: flightTime + follow.hit.t,
        tFromBounce: follow.hit.t,
        isRealCollision: true,
        isProjection: false,
      }
      events.push(makeEvent({
        type: "secondBounce",
        kind: "collision",
        isRealCollision: true,
        isProjection: false,
        tFromShot: secondBounce.tFromShot,
        tFromBounce: secondBounce.tFromBounce,
        state: follow.hit,
      }, court))
      playableWindow = {
        start: 0,
        end: follow.hit.t,
        endEvent: "secondBounce",
        startFromShot: flightTime,
        endFromShot: secondBounce.tFromShot,
      }
    } else {
      if (follow.hit) {
        tablePlaneCrossing = {
          ...follow.hit,
          tFromShot: flightTime + follow.hit.t,
          tFromBounce: follow.hit.t,
          isRealCollision: false,
          isProjection: true,
        }
        events.push(makeEvent({
          type: "tablePlaneCrossing",
          kind: "projection",
          isRealCollision: false,
          isProjection: true,
          tFromShot: tablePlaneCrossing.tFromShot,
          tFromBounce: tablePlaneCrossing.tFromBounce,
          state: follow.hit,
          meta: { note: "off-table z=radius virtual projection, not a table bounce" },
        }, court))
      }
      if (floorLeg?.hit) {
        floorImpact = {
          ...floorLeg.hit,
          tFromShot: flightTime + floorLeg.hit.t,
          tFromBounce: floorLeg.hit.t,
          isRealCollision: true,
          isProjection: false,
        }
        events.push(makeEvent({
          type: "floorImpact",
          kind: "collision",
          isRealCollision: true,
          isProjection: false,
          tFromShot: floorImpact.tFromShot,
          tFromBounce: floorImpact.tFromBounce,
          state: floorLeg.hit,
        }, court))
      }
      const endTime = floorImpact?.tFromBounce ?? tablePlaneCrossing?.tFromBounce ?? reboundStates.at(-1)?.t ?? 0
      playableWindow = {
        start: 0,
        end: endTime,
        endEvent: floorImpact ? "floorImpact" : "horizon",
        startFromShot: flightTime,
        endFromShot: flightTime + endTime,
      }
    }
  }

  events.sort((a, b) => (a.tFromShot ?? Infinity) - (b.tFromShot ?? Infinity))

  return {
    reboundStates,
    apex,
    exits,
    secondBounce,
    tablePlaneCrossing,
    floorImpact,
    playableWindow,
    events,
  }
}

function sampleStates(states, targetTime) {
  if (!states?.length) return null
  if (targetTime < states[0].t - 1e-9) return null
  const last = states.at(-1)
  if (targetTime > last.t + 1e-9) return null
  if (targetTime <= states[0].t) return { ...states[0], t: states[0].t }
  if (targetTime >= last.t) return { ...last, t: last.t }
  // Binary search for the bracketing step [lo, hi].
  let lo = 0, hi = states.length - 1
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1
    if (states[mid].t <= targetTime) lo = mid
    else hi = mid
  }
  const base = states[lo]
  const next = states[hi]
  const dt = targetTime - base.t
  if (dt <= 1e-12) return { ...base, t: targetTime }
  // Across a discontinuity (e.g. serverBounce inside points), linearly check if velocity jumped.
  if (next.t - base.t < 1e-9) return { ...next, t: targetTime }
  const stepped = stepBallState(base.p, base.v, base.w, dt)
  return { ...stepped, t: targetTime }
}

export function describeBallState(state, { tFromBounce, tFromShot, segment, playable, travel, receiverForehandSign, court, serverBounceTime = null }) {
  const [x, y, z] = state.p
  const spin = spinComponents(state)
  const speed = Math.hypot(state.v[0], state.v[1], state.v[2])
  const horizontalSpeed = Math.hypot(state.v[0], state.v[1])
  const along = y * travel
  const endCenter = along - court.halfLength
  const endBody = endCenter - court.radius
  const sideCenter = Math.abs(x) - court.halfWidth
  const sideBody = sideCenter - court.radius
  const sideDirection = x * receiverForehandSign >= 0 ? "fh" : "bh"
  const radialOutside = Math.hypot(Math.max(0, sideCenter), Math.max(0, Math.abs(y) - court.halfLength))
  const bodyOutside = radialOutside - court.radius
  const overTableCenter = Math.abs(x) <= court.halfWidth && Math.abs(y) <= court.halfLength
  const overTableBody = Math.abs(x) < court.halfWidth + court.radius && Math.abs(y) < court.halfLength + court.radius
  const verticalPhase = state.v[2] > .05 ? "rising" : state.v[2] < -.05 ? "falling" : "apex"
  let phase = verticalPhase
  if (segment === "flight") {
    phase = serverBounceTime != null && tFromShot < serverBounceTime ? "preServerBounce" : "toReceiver"
  }
  return {
    t: tFromBounce,
    tFromBounce,
    tFromShot,
    segment,
    phase,
    verticalPhase,
    playable,
    p: state.p,
    v: state.v,
    w: state.w,
    speed,
    horizontalSpeed,
    centerHeight: z,
    bottomHeight: z - court.radius,
    heightAboveFloor: z - court.radius + court.tableHeight,
    top: spin.top,
    side: spin.side,
    receiverSideSpin: spin.side * receiverForehandSign,
    lateral: x * receiverForehandSign / court.halfWidth,
    depth: along / court.halfLength,
    distFromNet: along,
    distToEndline: court.halfLength - along,
    distToSideline: court.halfWidth - Math.abs(x),
    clearance: {
      endCenter,
      endBody,
      sideCenter,
      sideBody,
      sideDirection,
      netBody: Math.abs(y) - court.radius,
      radialOutside,
      bodyOutside,
    },
    overTableCenter,
    overTableBody,
  }
}

export function sampleTrajectoryAt(result, time, { clock = "bounce", receiverForehandSign, travel, court } = {}) {
  if (!result || !Number.isFinite(time)) return null
  const flightTime = result.flightTime ?? 0
  const tFromShot = clock === "shot" ? time : flightTime + time
  const tFromBounce = clock === "shot" ? time - flightTime : time
  const serverBounceEvent = result.events?.find(e => e.type === "serverBounce")
  const serverBounceTime = serverBounceEvent?.tFromShot ?? null

  if (result.valid && result.reboundStates?.length && tFromBounce >= -1e-9) {
    const win = result.playableWindow
    const clampedBounceT = Math.max(0, tFromBounce)
    const state = sampleStates(result.reboundStates, clampedBounceT)
    if (!state) return null
    const playable = win ? clampedBounceT >= win.start && clampedBounceT < win.end - 1e-6 : false
    return describeBallState(state, {
      tFromBounce: clampedBounceT,
      tFromShot: flightTime + clampedBounceT,
      segment: "rebound",
      playable,
      travel,
      receiverForehandSign,
      court,
      serverBounceTime,
    })
  }

  if (result.flightSegments?.length) {
    for (let i = 0; i < result.flightSegments.length; i++) {
      const seg = result.flightSegments[i]
      if (!seg?.length) continue
      const t0 = seg[0].t, t1 = seg.at(-1).t
      const isLast = i === result.flightSegments.length - 1
      if (tFromShot >= t0 - 1e-9 && (isLast ? tFromShot <= t1 + 1e-9 : tFromShot < t1)) {
        const state = sampleStates(seg, clamp(tFromShot, t0, t1))
        if (!state) return null
        return describeBallState(state, {
          tFromBounce: result.valid ? tFromShot - flightTime : null,
          tFromShot,
          segment: "flight",
          playable: false,
          travel,
          receiverForehandSign,
          court,
          serverBounceTime,
        })
      }
    }
  }

  if (result.points?.length && tFromShot >= -1e-9 && tFromShot <= (result.points.at(-1)?.t ?? 0) + 1e-9) {
    const state = sampleStates(result.points, tFromShot)
    if (!state) return null
    return describeBallState(state, {
      tFromBounce: result.valid ? tFromShot - flightTime : null,
      tFromShot,
      segment: "flight",
      playable: false,
      travel,
      receiverForehandSign,
      court,
      serverBounceTime,
    })
  }

  return null
}

export function formatEventTimeline(result) {
  if (!result?.events?.length) return []
  const tag = e => e.isRealCollision ? "实际碰撞" : e.isProjection ? "假想投影" : e.kind === "extremum" ? "轨迹极值" : "几何越线"
  return result.events.map(e => ({
    event: e.type,
    tag: tag(e),
    tFromShotMs: e.tFromShot != null ? Number((e.tFromShot * 1000).toFixed(1)) : null,
    tFromBounceMs: e.tFromBounce != null ? Number((e.tFromBounce * 1000).toFixed(1)) : null,
    pCm: e.p.map(v => Number((v * 100).toFixed(1))),
    centerZCm: Number((e.centerHeight * 100).toFixed(2)),
    bottomZCm: Number((e.bottomHeight * 100).toFixed(2)),
    topRadS: Number(e.top.toFixed(1)),
    sideRadS: Number(e.side.toFixed(1)),
    ...(e.edge ? { edge: e.edge } : {}),
    ...(e.sideDirection ? { sideDirection: e.sideDirection } : {}),
    ...(e.clearance != null ? { netClearanceCm: Number((e.clearance * 100).toFixed(2)) } : {}),
    ...(e.impactKind ? { impactKind: e.impactKind } : {}),
  }))
}

// Multi-window contact timing and provisional 3D swing-path clearance model.
// Distinguishes: ball-center crossing vs 40mm body clearance vs blade/wrist swing path,
// compact vs full-swing backswing directions near table corners, and "净空待确认" where
// human biomechanical data is not yet calibrated.

import { STROKES, direction, forehand, strokeLane, strokeMeta } from "./catalog.mjs"
import { sampleTrajectoryAt } from "./trajectory.mjs"

const DEFAULT_COURT = { halfWidth: .7625, halfLength: 1.37, net: .1525, radius: .02, tableHeight: .76, tableThickness: .025 }
const sampleAt = (ball, time, hands, court = DEFAULT_COURT) => sampleTrajectoryAt(ball, time, {
  clock: "bounce",
  travel: ball.travel ?? (ball.actor ? direction(ball.actor) : 1),
  receiverForehandSign: hands && ball.receiver ? forehand(ball.receiver, hands) : (ball.receiverForehandSign ?? 1),
  court,
})

// Provisional geometric swing-path approximations (metres, seconds) — NOT full human joint simulation.
export const SWING_CLEARANCE_NOTE_PROVISIONAL = "净空待确认"

function swingProfileFor(tech) {
  const stroke = STROKES[tech]
  if (!stroke) return null
  const meta = strokeMeta(tech)
  const kind = stroke.kind
  const side = strokeLane(tech)
  const isFh = side === "fh"

  if (kind === "short") {
    return {
      group: "touch",
      tMin: .062, tMax: .145, preferredT: stroke.delay,
      maxAfterApex: .020,
      allowedRegimes: new Set(["inTable", "edge"]),
      maxEdgeOutside: .012,
      minBottomZInTable: .022, minBottomZOffTable: .025,
      backDepth: .035, latOffset: .02, dropZ: .015, bladeHalf: .075,
      needsFullClearance: false,
      allowBelowTable: false,
      provisionalApprox: true,
    }
  }
  if (kind === "push") {
    const isDeep = tech === "fhPush" || tech === "bhPush"
    return {
      group: isDeep ? "deepPush" : "pushControl",
      tMin: isDeep ? .055 : .070,
      tMax: isDeep ? .200 : .320,
      preferredT: stroke.delay,
      maxAfterApex: isDeep ? .055 : .150,
      allowedRegimes: new Set(["inTable", "edge", "offTable"]),
      maxEdgeOutside: Infinity,
      minBottomZInTable: .025, minBottomZOffTable: -.06,
      backDepth: isDeep ? .055 : .060, latOffset: .03, dropZ: .022, bladeHalf: .078,
      needsFullClearance: false,
      allowBelowTable: true,
      provisionalApprox: true,
    }
  }
  if (kind === "flatPush") {
    return {
      group: "flatPush",
      tMin: isFh ? .065 : .055, tMax: .210, preferredT: stroke.delay,
      maxAfterApex: .065,
      // Forehand flat push stays in-table or edge; backhand/penhold push also reaches near-table offTable.
      allowedRegimes: isFh ? new Set(["inTable", "edge"]) : new Set(["inTable", "edge", "offTable"]),
      maxEdgeOutside: isFh ? .025 : .48,
      minBottomZInTable: .028, minBottomZOffTable: .015,
      backDepth: .045, latOffset: .03, dropZ: .018, bladeHalf: .078,
      needsFullClearance: false,
      allowBelowTable: false,
      provisionalApprox: true,
    }
  }
  if (kind === "flick" || kind === "sideBrush" || kind === "wipe") {
    const isBanana = tech === "banana"
    return {
      group: isBanana ? "banana" : kind,
      tMin: .075, tMax: .220, preferredT: stroke.delay,
      maxAfterApex: .055,
      allowedRegimes: new Set(["inTable", "edge"]),
      maxEdgeOutside: .025,
      minBottomZInTable: isBanana ? .042 : .032,
      minBottomZOffTable: .030,
      backDepth: isBanana ? .085 : .065, latOffset: isBanana ? .055 : .04,
      dropZ: isBanana ? .045 : .030, bladeHalf: .080,
      needsFullClearance: false,
      allowBelowTable: false,
      provisionalApprox: true,
    }
  }
  if (kind === "chop") {
    return {
      group: "chop",
      tMin: .160, tMax: .480, preferredT: stroke.delay,
      maxAfterApex: .320,
      allowedRegimes: new Set(["offTable"]),
      maxEdgeOutside: Infinity,
      minBottomZInTable: Infinity, minBottomZOffTable: -.35,
      backDepth: .18, latOffset: isFh ? .12 : .08, dropZ: -.08, bladeHalf: .085,
      needsFullClearance: true,
      allowBelowTable: true,
      provisionalApprox: true,
    }
  }
  if (kind === "loop" || kind === "counter") {
    const isHigh = stroke.arc === "high"
    const isCompactCounter = tech === "bhCounter"
    const isPipLift = ["fhLiftUnder", "bhShortLiftUnder", "fhRawLiftUnder", "bhLiftUnder"].includes(tech)
    const compact = isCompactCounter || isPipLift
    return {
      group: compact ? "compactLoop" : isHigh ? "highLoop" : "fullLoop",
      tMin: compact ? .100 : .125,
      tMax: isHigh ? .420 : .380,
      preferredT: stroke.delay,
      maxAfterApex: isHigh ? .260 : .220,
      allowedRegimes: new Set(["edge", "offTable"]),
      maxEdgeOutside: Infinity,
      minBottomZInTable: Infinity,
      minBottomZOffTable: isHigh ? -.16 : -.12,
      backDepth: compact ? .10 : isHigh ? .18 : .15,
      latOffset: isFh ? (compact ? .07 : .12) : (compact ? .05 : .085),
      dropZ: compact ? .065 : isHigh ? .145 : .105,
      bladeHalf: .082,
      needsFullClearance: !compact,
      compactEdgeSwing: compact,
      allowBelowTable: true,
      provisionalApprox: true,
    }
  }
  // Compact near-table strokes: drive, rip, block, softBlock, hit, cut, knock, scrape, pip*, anti*
  const nearTableOnly = ["rip", "cut"].includes(kind)
  const needsInTableAllowed = ["block", "softBlock", "drive", "hit", "pipHit", "antiHit", "antiBump", "antiLift", "antiTap", "antiBrush", "punchBlock", "knock", "scrape", "pipPush", "squeeze", "swipe"].includes(kind)
  return {
    group: kind,
    tMin: .060,
    tMax: .290,
    preferredT: stroke.delay,
    maxAfterApex: .130,
    allowedRegimes: needsInTableAllowed ? new Set(["inTable", "edge", "offTable"]) : new Set(["edge", "offTable"]),
    maxEdgeOutside: nearTableOnly ? .48 : Infinity,
    minBottomZInTable: .030,
    minBottomZOffTable: -.05,
    backDepth: kind === "rip" ? .085 : .060,
    latOffset: .04,
    dropZ: kind === "rip" ? .040 : kind === "knock" ? -.025 : .025,
    bladeHalf: .080,
    needsFullClearance: false,
    allowBelowTable: false,
    provisionalApprox: true,
    meta,
  }
}

export function classifyRegime(state) {
  if (state.overTableCenter) return "inTable"
  if (state.overTableBody || state.clearance.radialOutside <= .14) return "edge"
  return "offTable"
}

// Signed distance from a 3D point to the tabletop box [-W, W] x [-L, L] x [-T, 0].
function distanceToTableBox(p, court) {
  const dx = Math.max(0, Math.abs(p[0]) - court.halfWidth)
  const dy = Math.max(0, Math.abs(p[1]) - court.halfLength)
  const dz = p[2] > 0 ? p[2] : p[2] < -court.tableThickness ? -court.tableThickness - p[2] : 0
  return Math.hypot(dx, dy, dz)
}

// Check preparation-to-contact 3D swing path against the tabletop.
// Differentiates forehand outward opening vs backhand inward opening near table corners!
function checkSwingClearance(state, profile, tech, travel, receiverForehandSign) {
  const [x, y, z] = state.p
  const regime = classifyRegime(state)
  const isFh = strokeLane(tech) === "fh"

  // 1. Height checks
  if (state.heightAboveFloor < .14) {
    return { status: "blocked", reasonKind: "tooLate", minClearance: 0, note: "球已接近地面，无合理挥拍高度" }
  }
  if (regime === "inTable" && state.bottomHeight < profile.minBottomZInTable) {
    return { status: "blocked", reasonKind: "tooLow", minClearance: state.bottomHeight, note: "台上触球高度偏低，球拍与手腕空间不足" }
  }
  if (regime !== "inTable" && state.bottomHeight < profile.minBottomZOffTable) {
    return { status: "blocked", reasonKind: "tooLow", minClearance: 0, note: "来球下落过低，超出该动作有效触球高度" }
  }

  // 2. Regime checks
  if (!profile.allowedRegimes.has(regime)) {
    if (regime === "inTable") {
      return { status: "blocked", reasonKind: "tableObstruction", minClearance: 0, note: "球仍在台面上方，桌面阻挡完整引拍" }
    }
    if (regime === "offTable") {
      return { status: "blocked", reasonKind: "noInTableWindow", minClearance: 0, note: "来球已离台较远，不再属于台内上手/控短时段" }
    }
    return { status: "blocked", reasonKind: "tableObstruction", minClearance: 0, note: "当前台边位置不满足该动作空间要求" }
  }
  if (regime !== "inTable" && state.clearance.radialOutside > profile.maxEdgeOutside) {
    return { status: "blocked", reasonKind: "noInTableWindow", minClearance: 0, note: "来球已超出该动作的近台/台边触球范围" }
  }

  // 3. Preparation-to-contact swept path check against tabletop box
  // Both FH outward backswing (from FH side) and BH inward backswing (from BH side) move along +receiverForehandSign in x!
  const prepP = [
    x + receiverForehandSign * profile.latOffset,
    y + travel * profile.backDepth,
    z - profile.dropZ,
  ]

  let minClear = Infinity
  let prepHitsTableTop = false
  for (let i = 0; i <= 4; i++) {
    const u = i / 4
    const pt = [
      prepP[0] + (x - prepP[0]) * u,
      prepP[1] + (y - prepP[1]) * u,
      prepP[2] + (z - prepP[2]) * u,
    ]
    const dist = distanceToTableBox(pt, DEFAULT_COURT)
    if (dist < minClear) minClear = dist
    const overPt = Math.abs(pt[0]) <= DEFAULT_COURT.halfWidth && Math.abs(pt[1]) <= DEFAULT_COURT.halfLength
    if (overPt && pt[2] < .012) prepHitsTableTop = true
  }

  if (profile.needsFullClearance) {
    // Full-swing loops/counters/chops cannot pull back through the solid tabletop.
    if (state.overTableCenter || (state.overTableBody && z < .08)) {
      return { status: "blocked", reasonKind: "tableObstruction", minClearance: minClear, note: "球体尚未离开台面上方，无法完整引拍" }
    }
    if (prepHitsTableTop && state.clearance.radialOutside < .035) {
      return { status: "blocked", reasonKind: "tableObstruction", minClearance: minClear, note: "引拍路径与球台干涉，需等球进一步离台或改紧凑动作" }
    }
    // Below-table contact on a loop/counter (e.g. half-long ball dropping below tabletop) is never an unconditional routine swing.
    if (profile.group !== "chop" && state.bottomHeight < .005) {
      return {
        status: "unconfirmed",
        reasonKind: "none",
        minClearance: minClear,
        note: `触球点接近或低于台面（${SWING_CLEARANCE_NOTE_PROVISIONAL}），属低位拉球／救球条件，需缩短引拍`,
      }
    }
    // Near edge / corner / inward BH backswing close to sideline while still inside endline -> unconfirmed clearance!
    const inwardBhCornerTight = !isFh && state.clearance.sideCenter > 0 && state.distToEndline > .12 && state.clearance.sideBody < .14
    // Any full-swing loop whose ball body is razor-close (<2.5cm) to the sideline while still inside endline (e.g. Case B d=0.42: 0.55cm gap).
    const nearSideRazorTight = profile.group !== "chop" && state.clearance.sideCenter > 0 && state.distToEndline > .05 && state.clearance.sideBody < .025
    const tightEdge = state.overTableBody || minClear < .055 || (regime === "edge" && state.bottomHeight < .04)
    if (inwardBhCornerTight) {
      return {
        status: "unconfirmed",
        reasonKind: "none",
        minClearance: minClear,
        note: `反手侧出靠内引拍临近台面（${SWING_CLEARANCE_NOTE_PROVISIONAL}），宜紧凑发力或等球更离台`,
      }
    }
    if (nearSideRazorTight || tightEdge) {
      return {
        status: "unconfirmed",
        reasonKind: "none",
        minClearance: minClear,
        note: `临近台边，拍头与手腕空间偏紧（${SWING_CLEARANCE_NOTE_PROVISIONAL}），需缩短引拍`,
      }
    }
    return { status: "clear", reasonKind: "none", minClearance: minClear, note: "" }
  }

  // Compact edge/off-table or in-table strokes
  if (regime === "edge") {
    const note = state.overTableBody || state.bottomHeight < .045
      ? `台边临界触球（${SWING_CLEARANCE_NOTE_PROVISIONAL}），需紧凑控制拍路`
      : ""
    return { status: note ? "unconfirmed" : "clear", reasonKind: "none", minClearance: minClear, note }
  }
  if (regime === "inTable" && state.bottomHeight < profile.minBottomZInTable + .018) {
    return {
      status: "unconfirmed",
      reasonKind: "none",
      minClearance: minClear,
      note: `台上低点触球，拍面与台面净空偏紧（${SWING_CLEARANCE_NOTE_PROVISIONAL}）`,
    }
  }
  return { status: "clear", reasonKind: "none", minClearance: minClear, note: "" }
}

function candidateTimestamps(incoming, profile) {
  const win = incoming.playableWindow
  const end = Math.min(win ? win.end - .015 : (incoming.bounceTime || .30) - .012, profile.tMax)
  if (end < profile.tMin) return []
  const set = new Set()
  const add = t => {
    if (Number.isFinite(t) && t >= profile.tMin && t <= end) set.add(Math.round(t * 2000) / 2000)
  }
  for (let t = profile.tMin; t <= end + 1e-9; t += .015) add(t)
  add(profile.preferredT)
  if (incoming.apex?.time != null) {
    add(incoming.apex.time)
    add(incoming.apex.time - .02)
    add(incoming.apex.time + .02)
  }
  for (const edge of ["side", "end"]) {
    const ex = incoming.exits?.[edge]
    if (!ex) continue
    if (ex.centerCross) {
      add(ex.centerCross.tFromBounce - .015)
      add(ex.centerCross.tFromBounce)
    }
    if (ex.bodyClear) {
      add(ex.bodyClear.tFromBounce + .005)
      add(ex.bodyClear.tFromBounce + .030)
      add(ex.bodyClear.tFromBounce + .060)
    }
  }
  if (incoming.tablePlaneCrossing) {
    add(incoming.tablePlaneCrossing.tFromBounce - .020)
    add(incoming.tablePlaneCrossing.tFromBounce + .035)
    add(incoming.tablePlaneCrossing.tFromBounce + .075)
  }
  return [...set].sort((a, b) => a - b)
}

// Cache only the geometry of immutable simulated trajectories. Readiness,
// face and previous shot are checked separately for each context.
const geometryCache = new WeakMap()

export function evaluateContactWindows(incoming, tech, hands) {
  if (!incoming?.reboundStates?.length || !STROKES[tech]) return findWindows(incoming, tech, hands)
  const sign = hands && incoming.receiver ? forehand(incoming.receiver, hands) : incoming.receiverForehandSign ?? 1
  const key = tech + ":" + sign
  let cache = geometryCache.get(incoming)
  if (!cache) {
    cache = new Map()
    geometryCache.set(incoming, cache)
  }
  if (!cache.has(key)) cache.set(key, findWindows(incoming, tech, hands))
  return cache.get(key)
}

function findWindows(incoming, tech, hands) {
  const stroke = STROKES[tech]
  const profile = swingProfileFor(tech)
  if (!stroke || !profile || !incoming?.valid) {
    return { allowed: false, best: null, windows: [], windowRange: null, regime: null, clearanceStatus: "blocked", clearanceNote: "", rejectionKind: "preBounce", rejectionReason: "先选好有效的上一板" }
  }

  // Fallback for synthetic test balls that omit reboundStates/follow trajectory arrays.
  if (!incoming.reboundStates?.length && !incoming.follow?.states?.length) {
    const regime = incoming.short ? "inTable" : "offTable"
    if (!profile.allowedRegimes.has(regime)) {
      const isShortBlocked = incoming.short && (profile.needsFullClearance || stroke.kind === "loop" || stroke.kind === "counter" || stroke.kind === "chop")
      return {
        allowed: false, best: null, windows: [], windowRange: null, regime: null,
        clearanceStatus: "blocked", clearanceNote: "",
        rejectionKind: isShortBlocked ? "realSecondBounce" : "noInTableWindow",
        rejectionReason: isShortBlocked ? "二跳仍在台内，没有完整引拍空间" : "来球已出台，不再属于台内上手/摆短时段",
      }
    }
    return {
      allowed: true,
      best: { t: profile.preferredT, tFromShot: profile.preferredT, regime, state: null, clearanceStatus: "clear", clearanceNote: "", minClearance: .10 },
      windows: [],
      windowRange: { start: profile.tMin, end: profile.tMax },
      regime,
      clearanceStatus: "clear",
      clearanceNote: "",
      rejectionKind: "none",
      rejectionReason: "",
    }
  }

  const apexT = incoming.apex?.time ?? .16
  if (stroke.kind === "knock") {
    // A compact chop-block starts high and intercepts the rising ball. Aim
    // halfway to the predicted apex, inside the existing feasible interval.
    // This teaching preference is not a universal timing limit.
    profile.preferredT = Math.max(profile.tMin, Math.min(profile.preferredT, apexT / 2))
  }
  // Near-table blocks intercept on the rise. A defensive chop still
  // needs room beyond the table but need not wait for the ball to drop
  // below it. These are preferences only, never time cutoffs.
  if (stroke.kind === "block") {
    const early = Math.min(profile.preferredT, Math.max(profile.tMin, apexT * .65))
    const support = Math.min(1, Math.max(0, ((incoming.top ?? 0) - stroke.spin) / stroke.spin))
    profile.preferredT += support * (early - profile.preferredT)
  }
  if (stroke.kind === "chop" && profile.preferredT > apexT) profile.preferredT = Math.min(profile.preferredT, apexT + .085)
  const times = candidateTimestamps(incoming, profile)
  const travel = incoming.travel ?? 1
  const fhSign = hands && incoming.receiver ? forehand(incoming.receiver, hands) : incoming.receiverForehandSign ?? 1
  const feasible = []
  const rejections = []

  for (const t of times) {
    if (profile.maxAfterApex != null && t > apexT + profile.maxAfterApex) continue
    const state = sampleAt(incoming, t, hands)
    if (!state || !state.playable) {
      rejections.push({ kind: incoming.secondBounce ? "realSecondBounce" : "tooLate", reason: incoming.secondBounce ? "来球已在本方台面二次弹跳" : "来球已落地或超出可击时段" })
      continue
    }
    const check = checkSwingClearance(state, profile, tech, travel, fhSign)
    if (check.status === "blocked") {
      rejections.push({ kind: check.reasonKind, reason: check.note })
      continue
    }
    const regime = classifyRegime(state)
    // Score window preference: prefer clear over unconfirmed, closer to stroke's natural timing & comfortable height.
    const timePenalty = Math.abs(t - profile.preferredT) * 2.2
    const clearancePenalty = check.status === "unconfirmed" ? .45 : 0
    const heightPenalty = state.bottomHeight < .04 ? (.04 - state.bottomHeight) * 6 : 0
    const lowPenalty = state.bottomHeight < 0 ? Math.abs(state.bottomHeight) * 3.5 : 0
    const score = timePenalty + clearancePenalty + heightPenalty + lowPenalty
    feasible.push({
      t,
      tFromShot: state.tFromShot,
      regime,
      state,
      clearanceStatus: check.status,
      clearanceNote: check.note,
      minClearance: check.minClearance,
      score,
    })
  }

  if (!feasible.length) {
    // Choose the most informative physical explanation.
    const hasSecondBounce = Boolean(incoming.secondBounce)
    const kinds = new Set(rejections.map(r => r.kind))
    let rejectionKind = "tooLate"
    let rejectionReason = "当前击球窗口过低或过晚，请换更早或更适配的触球技术"
    if (hasSecondBounce && (profile.needsFullClearance || stroke.kind === "loop" || stroke.kind === "counter" || stroke.kind === "chop")) {
      rejectionKind = "realSecondBounce"
      rejectionReason = "二跳仍在台内，桌面阻挡完整引拍空间"
    } else if (kinds.has("tableObstruction") && !kinds.has("noInTableWindow")) {
      rejectionKind = "tableObstruction"
      rejectionReason = rejections.find(r => r.kind === "tableObstruction").reason
    } else if (kinds.has("noInTableWindow")) {
      rejectionKind = "noInTableWindow"
      rejectionReason = rejections.find(r => r.kind === "noInTableWindow").reason
    } else if (kinds.has("tooLow")) {
      rejectionKind = "tooLow"
      rejectionReason = rejections.find(r => r.kind === "tooLow").reason
    }
    return {
      allowed: false, best: null, windows: [], windowRange: null, regime: null,
      clearanceStatus: "blocked", clearanceNote: "", rejectionKind, rejectionReason,
    }
  }

  // Keep best candidate per distinct spatial regime (so callers can inspect inTable vs edge vs offTable!).
  const byRegime = new Map()
  for (const cand of feasible) {
    const prev = byRegime.get(cand.regime)
    if (!prev || cand.score < prev.score) byRegime.set(cand.regime, cand)
  }
  const windows = [...byRegime.values()].sort((a, b) => a.score - b.score)
  const best = windows[0]
  return {
    allowed: true,
    best,
    windows,
    // Reuse already screened times if all representative routes are poor.
    // Reassess eligibility, clearance and positioning at any selected time.
    feasibleTimes: feasible.map(w => w.t),
    windowRange: { start: feasible[0].t, end: feasible.at(-1).t },
    regime: best.regime,
    clearanceStatus: best.clearanceStatus,
    clearanceNote: best.clearanceNote,
    rejectionKind: "none",
    rejectionReason: "",
  }
}

// Validate one explicit bounce-relative contactTime against all stroke timing, regime, height, and 3D swing-clearance constraints.
export function evaluateContactWindowAt(incoming, tech, time, hands) {
  const stroke = STROKES[tech]
  const profile = swingProfileFor(tech)
  if (!stroke || !profile || !incoming?.valid) {
    return { allowed: false, window: null, rejectionKind: "preBounce", rejectionReason: "先选好有效的上一板" }
  }
  if (typeof time !== "number" || !Number.isFinite(time)) {
    return { allowed: false, window: null, rejectionKind: "invalidTime", rejectionReason: "指定的触球时刻无效" }
  }
  if (time < profile.tMin - 1e-6) {
    return { allowed: false, window: null, rejectionKind: "tooEarly", rejectionReason: "指定触球时刻过早，来球刚弹起尚无该动作合理挥拍空间" }
  }
  if (time > profile.tMax + 1e-6) {
    return { allowed: false, window: null, rejectionKind: "tooLate", rejectionReason: "指定触球时刻超出该动作的有效触球时段" }
  }

  if (!incoming.reboundStates?.length && !incoming.follow?.states?.length) {
    const regime = incoming.short ? "inTable" : "offTable"
    if (!profile.allowedRegimes.has(regime)) {
      const isShortBlocked = incoming.short && (profile.needsFullClearance || stroke.kind === "loop" || stroke.kind === "counter" || stroke.kind === "chop")
      return {
        allowed: false,
        window: null,
        rejectionKind: isShortBlocked ? "realSecondBounce" : "noInTableWindow",
        rejectionReason: isShortBlocked ? "二跳仍在台内，没有完整引拍空间" : "来球已出台，不再属于台内上手/摆短时段",
      }
    }
    return {
      allowed: true,
      window: { t: time, tFromShot: time, regime, state: null, clearanceStatus: "clear", clearanceNote: "", minClearance: .10 },
      rejectionKind: "none",
      rejectionReason: "",
    }
  }

  const win = incoming.playableWindow
  const maxEnd = Math.min(win ? win.end - .015 : (incoming.bounceTime || .30) - .012, profile.tMax)
  if (time > maxEnd + 1e-6) {
    const hasSecond = Boolean(incoming.secondBounce)
    return {
      allowed: false,
      window: null,
      rejectionKind: hasSecond ? "realSecondBounce" : "tooLate",
      rejectionReason: hasSecond ? "来球已在本方台面二次弹跳" : "来球已落地或超出可击时段",
    }
  }
  const apexT = incoming.apex?.time ?? .16
  if (profile.maxAfterApex != null && time > apexT + profile.maxAfterApex + 1e-6) {
    return { allowed: false, window: null, rejectionKind: "tooLate", rejectionReason: "来球下落过晚，超出该动作有效击球期" }
  }

  const state = sampleAt(incoming, time, hands)
  if (!state || !state.playable) {
    const hasSecond = Boolean(incoming.secondBounce)
    return {
      allowed: false,
      window: null,
      rejectionKind: hasSecond ? "realSecondBounce" : "tooLate",
      rejectionReason: hasSecond ? "来球已在本方台面二次弹跳" : "来球已落地或超出可击时段",
    }
  }
  const travel = incoming.travel ?? (incoming.actor ? direction(incoming.actor) : 1)
  const fhSign = hands && incoming.receiver ? forehand(incoming.receiver, hands) : (incoming.receiverForehandSign ?? 1)
  const check = checkSwingClearance(state, profile, tech, travel, fhSign)
  if (check.status === "blocked") {
    return { allowed: false, window: null, rejectionKind: check.reasonKind, rejectionReason: check.note }
  }
  return {
    allowed: true,
    window: {
      t: time,
      tFromShot: state.tFromShot,
      regime: classifyRegime(state),
      state,
      clearanceStatus: check.status,
      clearanceNote: check.note,
      minClearance: check.minClearance,
    },
    rejectionKind: "none",
    rejectionReason: "",
  }
}

// Sample within a legal interval when none of its representative times
// yielded a usable line. These are candidate times, not approved strokes.
export function reserveContactTimes(contactEval, tried = []) {
  const times = contactEval?.feasibleTimes
  if (!times?.length) return []
  const representatives = contactEval.windows.map(w => w.t)
  const probes = [.5, .25, .75, 0, 1].map(p => times[Math.round((times.length - 1) * p)])
  return [...new Set([...representatives, ...probes])].filter(t => !tried.includes(t))
}

// Coarse enumeration only. Use the start of the requested technique's
// own window. One 70 ms probe used to hide early touches, while using
// the earliest of all strokes would incorrectly promote unrelated actions.
export function hasEarlyInTableWindow(incoming, hands, tech = "bhPushControl") {
  if (!incoming?.valid || incoming.short || !incoming.reboundStates?.length) return false
  const profile = swingProfileFor(tech)
  if (!profile) return false
  const s = sampleAt(incoming, profile.tMin, hands)
  return Boolean(s?.playable && s.overTableCenter && s.bottomHeight >= profile.minBottomZInTable)
}

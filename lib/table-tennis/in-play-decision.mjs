// In-play observability, decision timeline, shared preparation, and committed-preparation
// robustness model (R07).
// Strictly separates full-trajectory replay from in-play decision cues available at time tDecision,
// marks missed initiation windows as replay-only reminders, and runs two-class perturbation comparisons
// (Class 1: per-ball ideal re-solve ceiling vs Class 2: committed preparation with strictly bounded
// micro-adjustments — never re-solving full paddle orientation or teleporting body position, and
// never assigning fake human occurrence probabilities to uncalibrated perturbations).

import { STROKES, forehand, pointZone, strokeLane } from "./catalog.mjs"
import {
  COURT,
  contactAt,
  evaluateContactWindowAt,
  evaluateContactWindows,
  simulateReturn,
  simulateServe,
  simulateWithPaddleMotion,
} from "./physics.mjs"
import { evaluateLineQuality, routeMeetsBounceGoal } from "./line-quality.mjs"
import { evaluateStrokePositioning, worldToReceiverFrame } from "./positioning.mjs"
import { sampleTrajectoryAt } from "./trajectory.mjs"

export const IN_PLAY_PROVENANCE = {
  calibrationStatus: "deterministicStressTestNoHumanPrior",
  humanProbabilityAssigned: false,
  note: "决策启动时点、共用准备切换窗、微调拍面角度上限（3.5°）与末段微移上限（0.22–0.26 m）均为未标定教学近似；邻域扰动用于确定性压力对照，不代表真人失误概率。",
  bounds: {
    maxAngleTrimDeg: 3.5,         // Max late-recognition wrist/angle micro-trim when remainingTime >= 60 ms
    maxSpeedTrimFrac: 0.08,       // Max late-recognition swing speed micro-trim (±8%)
    maxTimingAdaptSec: 0.025,     // Max contact-timing adaptation for length/lateral shift (±25 ms)
    maxMicroReachM: 0.24,         // Max bounded body/arm reach adaptation from committed body position
    minTrimTimeSec: 0.06,         // Minimum time before contact needed to apply even a micro-trim
  },
}

const PREPARATION_GROUP_LABELS = {
  fhInTableStepIn: "正手上步迎前（台内共用准备）",
  fhOffTableClear: "正手让位引拍（台外正手准备）",
  crossTableBanana: "跨步正手位反手拧拉准备",
  bhInTableStepIn: "反手上步迎前（台内共用准备）",
  bhOffTableClear: "反手身前／让位起板准备",
  pivotStepAround: "反手位提前侧身正手准备",
  retreatChop: "退台让位削防准备",
}

const isPivot = tech => tech?.startsWith("pivot")

export function preparationGroupFor(tech, contactRegime = "offTable", incomingLane = "mid") {
  const stroke = STROKES[tech]
  if (!stroke) return { id: "bhOffTableClear", label: PREPARATION_GROUP_LABELS.bhOffTableClear }
  if (isPivot(tech)) return { id: "pivotStepAround", label: PREPARATION_GROUP_LABELS.pivotStepAround }
  if (stroke.kind === "chop") return { id: "retreatChop", label: PREPARATION_GROUP_LABELS.retreatChop }
  if (tech === "banana" && incomingLane === "fh") {
    return { id: "crossTableBanana", label: PREPARATION_GROUP_LABELS.crossTableBanana }
  }
  const fh = strokeLane(tech) === "fh"
  const inTableLike = contactRegime === "inTable" || ["short", "flick", "sideBrush", "wipe", "flatPush"].includes(stroke.kind)
  const id = fh
    ? (inTableLike ? "fhInTableStepIn" : "fhOffTableClear")
    : (inTableLike ? "bhInTableStepIn" : "bhOffTableClear")
  return { id, label: PREPARATION_GROUP_LABELS[id] }
}

// Describe what visual/physical cues are observable at tDecisionFromShot (seconds from opponent's contact)
// vs what remains hidden at that moment (in-play vs full-replay separation).
export function assessObservableCues(incoming, tDecisionFromShot = null) {
  if (!incoming?.valid) return null
  const flightT = incoming.flightTime ?? 0.38
  if (tDecisionFromShot == null) {
    return {
      perspective: "replay",
      tDecisionFromShot: null,
      flightTimeSec: Number(flightT.toFixed(4)),
      stage: "fullReplay",
      stageLabel: "完整回放视角（上帝视角）",
      observableCues: ["完整来球轨迹", "真实上下旋与侧旋分量", "精确二跳台内／出台位置", "所有候选触球窗口"],
      hiddenAtThisMoment: [],
    }
  }

  const t = Math.max(0, tDecisionFromShot)
  let stage = "postBounce"
  let stageLabel = "落台后起跳阶段"
  let observableCues = []
  let hiddenAtThisMoment = []

  if (t < flightT - 0.015) {
    stage = "preBounce"
    stageLabel = "过网至落台前（早期飞行）"
    observableCues = ["对手挥拍方向与动作大类", "初段过网弧线与大致来速", "来球大致落区方向（正手／中路／反手）"]
    hiddenAtThisMoment = ["精确旋转强弱与转不转细微差异", "落台后的精确弹跳与侧拐幅度", "底线临界球是否真正出台"]
  } else if (t < flightT + 0.055) {
    stage = "atBounce"
    stageLabel = "刚落台瞬间"
    observableCues = ["第一落点位置", "初步弹跳折角与节奏快慢", "来球方向与大致长短"]
    hiddenAtThisMoment = ["临界半出台球的最终出线余量（±4 cm 内难确认）", "轻重旋转的精确角速度", "弱侧旋与强侧旋的精确偏转量"]
  } else {
    stage = "postBounce"
    stageLabel = "落台后上升／高点阶段"
    observableCues = ["第一落点与起跳高度", "清晰的侧向漂移与前后余长", "较明确的旋转强弱信号"]
    hiddenAtThisMoment = ["部分台内抢早触球（摆短／早推）的启动窗口可能已错过"]
  }

  return {
    perspective: "inPlay",
    tDecisionFromShot: Number(t.toFixed(4)),
    flightTimeSec: Number(flightT.toFixed(4)),
    stage,
    stageLabel,
    observableCues,
    hiddenAtThisMoment,
  }
}

// Compute per-option initiation deadline, shared preparation group, switch deadlines, and live vs replay-only status.
export function evaluateDecisionTimeline(option, incoming, siblingOptions = [], { tDecisionFromShot = null } = {}) {
  if (!option || !incoming?.valid) return null
  const stroke = STROKES[option.tech]
  const kind = stroke?.kind ?? "drive"
  const flightT = incoming.flightTime ?? 0.38
  const contactFromBounce = option.contactTime ?? stroke?.delay ?? 0.15
  const tFromShot = option.contactState?.tFromShot ?? option.positioning?.tFromShot ?? (flightT + contactFromBounce)
  const regime = option.contactRegime ?? (incoming.short ? "inTable" : "offTable")
  const incomingLane = incoming.contactLane ?? incoming.lane ?? "mid"
  const prepGroup = preparationGroupFor(option.tech, regime, incomingLane)

  // Time needed before contact to initiate movement + preparation (uncalibrated provisional approximations).
  const moveTimeNeed = Math.min(0.18, (option.positioning?.moveDist ?? 0.25) / 2.2)
  const isFullSwing = ["loop", "counter", "chop"].includes(kind)
  const isCrossStep = prepGroup.id === "crossTableBanana" || prepGroup.id === "pivotStepAround"
  const swingLead = isCrossStep ? 0.14 : isFullSwing ? 0.11 : 0.065
  const initLead = Math.max(0.11, moveTimeNeed + swingLead)

  const initiateBySec = Math.max(0.04, tFromShot - initLead)
  const latestSwitchWithinGroupSec = Math.max(initiateBySec, tFromShot - (isFullSwing ? 0.095 : 0.065))
  const latestSwitchCrossGroupSec = Math.max(0.04, tFromShot - initLead - (isCrossStep ? 0.06 : 0.035))

  const cueAtInit = assessObservableCues(incoming, initiateBySec)
  const sharedPreparationWith = siblingOptions
    .filter(s => s.tech !== option.tech && preparationGroupFor(s.tech, s.contactRegime, incomingLane).id === prepGroup.id)
    .map(s => s.tech)

  let liveStatus = "replayEvaluated"
  let missedByMs = 0
  let liveNote = ""
  if (tDecisionFromShot != null) {
    if (tDecisionFromShot > initiateBySec + 0.03 || tDecisionFromShot >= tFromShot - 0.06) {
      liveStatus = "replayOnlyMissed"
      missedByMs = Math.max(1, Math.round((tDecisionFromShot - initiateBySec) * 1000))
      liveNote = `复盘提醒：此时（${Math.round(tDecisionFromShot * 1000)} ms）已错过启动点约 ${missedByMs} ms，临场不可再选`
    } else if (tDecisionFromShot > initiateBySec - 0.03) {
      liveStatus = "tightCommit"
      liveNote = `临近最晚启动点（需在 ${Math.round(initiateBySec * 1000)} ms 前启动），需立即决断`
    } else {
      liveStatus = "available"
      liveNote = `仍可临场启动（距最晚启动尚余约 ${Math.round((initiateBySec - tDecisionFromShot) * 1000)} ms）`
    }
  }

  return {
    preparationGroup: prepGroup.id,
    preparationLabel: prepGroup.label,
    sharedPreparationWith,
    contactTimeFromShotMs: Math.round(tFromShot * 1000),
    initiateByMs: Math.round(initiateBySec * 1000),
    latestSwitchWithinGroupMs: Math.round(latestSwitchWithinGroupSec * 1000),
    latestSwitchCrossGroupMs: Math.round(latestSwitchCrossGroupSec * 1000),
    observableCueStageAtInit: cueAtInit.stage,
    observableCueStageLabel: cueAtInit.stageLabel,
    liveStatus,
    missedByMs,
    liveNote,
    provisional: true,
  }
}

// Filter a full replay option set down to what is still actionable at tDecisionFromShot,
// separating liveOptions from replayReminders (already-missed options).
export function filterInPlayOptions(options, incoming, tDecisionFromShot) {
  const cues = assessObservableCues(incoming, tDecisionFromShot)
  if (!options?.length) return { cues, liveOptions: [], replayReminders: [] }
  const evaluated = options.map(opt => ({
    ...opt,
    decisionTimeline: evaluateDecisionTimeline(opt, incoming, options, { tDecisionFromShot }),
  }))
  const liveOptions = evaluated.filter(o => o.decisionTimeline.liveStatus !== "replayOnlyMissed")
  const replayReminders = evaluated.filter(o => o.decisionTimeline.liveStatus === "replayOnlyMissed")
  return { cues, liveOptions, replayReminders }
}

// --- Vector helpers for bounded paddle-normal micro-trim and explicit blade-angle error ---
const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const norm3 = v => Math.hypot(v[0], v[1], v[2])
const unit3 = v => {
  const n = norm3(v) || 1
  return [v[0] / n, v[1] / n, v[2] / n]
}
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x))

// Rotate a unit normal vector toward a target unit normal by AT MOST maxDeg degrees (spherical linear step).
function rotateNormalBounded(fromN, toN, maxDeg) {
  const a = unit3(fromN)
  const b = unit3(toN)
  const cos = clamp(dot3(a, b), -1, 1)
  const angle = Math.acos(cos)
  const maxRad = (maxDeg * Math.PI) / 180
  if (angle < 1e-6 || maxRad <= 0) return a
  if (angle <= maxRad) return b
  const t = maxRad / angle
  const sin = Math.sin(angle)
  const wa = Math.sin((1 - t) * angle) / sin
  const wb = Math.sin(t * angle) / sin
  return unit3([wa * a[0] + wb * b[0], wa * a[1] + wb * b[1], wa * a[2] + wb * b[2]])
}

// Apply explicit pitch (vertical tilt, degrees) and yaw (horizontal angle, degrees) blade error.
function perturbNormalByDegrees(normal, pitchDeg = 0, yawDeg = 0) {
  const n = unit3(normal)
  const pitch = (pitchDeg * Math.PI) / 180
  const yaw = (yawDeg * Math.PI) / 180
  // Yaw rotates around world +z
  const cy = Math.cos(yaw), sy = Math.sin(yaw)
  const x1 = n[0] * cy - n[1] * sy
  const y1 = n[0] * sy + n[1] * cy
  const z1 = n[2]
  // Pitch tilts vertical component along horizontal heading
  const horiz = Math.hypot(x1, y1) || 1e-6
  const cp = Math.cos(pitch), sp = Math.sin(pitch)
  const newHoriz = horiz * cp - z1 * sp
  const newZ = horiz * sp + z1 * cp
  return unit3([(x1 / horiz) * newHoriz, (y1 / horiz) * newHoriz, newZ])
}

// Adjust planned velocity vector toward ideal velocity by AT MOST maxFrac of its norm.
function trimVelocityBounded(fromV, toV, maxFrac) {
  if (!toV || maxFrac <= 0) return [...fromV]
  const diff = [toV[0] - fromV[0], toV[1] - fromV[1], toV[2] - fromV[2]]
  const dNorm = norm3(diff)
  const maxStep = norm3(fromV) * maxFrac
  if (dNorm <= maxStep || dNorm < 1e-6) return [...toV]
  const scale = maxStep / dNorm
  return [fromV[0] + diff[0] * scale, fromV[1] + diff[1] * scale, fromV[2] + diff[2] * scale]
}

function actualPoint(ball, hands) {
  return {
    lateral: ball.landing[0] * forehand(ball.receiver, hands) / COURT.halfWidth,
    depth: Math.abs(ball.landing[1]) / COURT.halfLength,
  }
}

// Build realistic correlated neighbor trajectories around a base serve (Cases E, F, etc.) or rally ball (Case I).
// All trajectories are genuinely re-simulated (never inventing impossible single-variable balls).
export function buildNeighborScenarios(baseSpec, actor, hands) {
  const scenarios = []
  if (baseSpec.kind === "serve") {
    const baseServe = baseSpec.serve
    const baseBall = simulateServe(baseServe, actor, hands)
    if (!baseBall?.valid) return { baseBall, scenarios }
    const basePoint = baseServe.point ?? actualPoint(baseBall, hands)
    const addServe = (id, category, label, patch, extra = {}) => {
      const s = {
        ...baseServe,
        ...patch,
        point: patch.point ? { ...basePoint, ...patch.point } : baseServe.point,
      }
      if (s.point) s.zone = pointZone(s.point)
      const ball = simulateServe(s, actor, hands)
      if (ball?.valid) {
        scenarios.push({ id, category, label, serve: s, ball, ...extra })
      }
    }

    // 1. Length perturbations (correlated real trajectories across short <-> half-long <-> long)
    for (const dDelta of [-0.06, -0.03, 0.03, 0.06]) {
      const nextDepth = clamp(Number((basePoint.depth + dDelta).toFixed(3)), .008, .995)
      addServe(`len_${dDelta > 0 ? "plus" : "minus"}${Math.round(Math.abs(dDelta) * 100)}`, "length",
        `落点${dDelta < 0 ? "偏短" : "偏长"}（深度 ${nextDepth.toFixed(3)}）`,
        { point: { depth: nextDepth } })
    }

    // 2. Vertical spin disguise perturbations (real same-motion spin misreads!)
    if (baseServe.family === "plain") {
      // 转不转 disguise: dead <-> under (light / medium / heavy)
      const altSpin = baseServe.spin === "dead" ? "under" : "dead"
      if (altSpin === "under") {
        addServe("spin_under_light", "verticalSpin", "误判旋转：实际为转不转轻下旋", { spin: "under", strength: "light" })
        addServe("spin_under_med", "verticalSpin", "误判旋转：实际为转不转中下旋", { spin: "under", strength: "medium" })
        addServe("spin_under_heavy", "verticalSpin", "误判旋转：实际为转不转重下旋", { spin: "under", strength: "heavy" })
      } else {
        addServe("spin_dead", "verticalSpin", "误判旋转：实际为转不转不转球", { spin: "dead", strength: "medium" })
      }
    } else if (baseServe.family === "topspin") {
      const spin = baseServe.spin === "top" ? "dead" : "top"
      addServe("spin_fast", "verticalSpin", spin === "top" ? "奔球改为上旋动作" : "奔球改为不转动作", { spin })
    } else if (baseServe.spin === "sideTop") {
      addServe("spin_side_only", "verticalSpin", "误判旋转：实际偏纯侧旋（上旋弱）", { spin: "side", strength: baseServe.strength })
      addServe("spin_sideUnder", "verticalSpin", "误判旋转：实际为同动作侧下旋", { spin: "sideUnder", strength: baseServe.strength })
      addServe("spin_heavy_top", "verticalSpin", "误判旋转：实际侧上旋更强", { spin: "sideTop", strength: "heavy" })
    } else if (baseServe.spin === "sideUnder") {
      addServe("spin_side_only", "verticalSpin", "误判旋转：实际偏纯侧旋（下旋弱）", { spin: "side", strength: baseServe.strength })
      addServe("spin_sideTop", "verticalSpin", "误判旋转：实际为同动作侧上旋", { spin: "sideTop", strength: baseServe.strength })
      addServe("spin_heavy_under", "verticalSpin", "误判旋转：实际侧下旋更重", { spin: "sideUnder", strength: "heavy" })
    }

    // 3. Opposite sidespin direction (e.g. reverse <-> pendulum at same landing)
    if (!baseServe.spin.startsWith("side")) {
      addServe("side_unexpected", "sideSpin", "改用逆旋发侧旋", { family: "reverse", spin: "side" })
    } else if (baseServe.family === "reverse" || baseServe.family === "hook" || baseServe.family === "backhand") {
      addServe("side_flip", "sideSpin", "侧旋方向判反（实际为顺旋同落点）", { family: "pendulum" })
    } else if (baseServe.family === "pendulum") {
      addServe("side_flip", "sideSpin", "侧旋方向判反（实际为逆旋同落点）", { family: "reverse" })
    }

    // 4. Lateral shift perturbations
    for (const lDelta of [-0.08, 0.08]) {
      const nextLat = clamp(Number((basePoint.lateral + lDelta).toFixed(3)), -.995, .995)
      addServe(`lat_${lDelta > 0 ? "fh" : "bh"}`, "lateral",
        `横向偏移${lDelta > 0 ? "偏正手" : "偏反手"}（${nextLat.toFixed(2)}）`,
        { point: { lateral: nextLat } })
    }

    // 5. Timing error (player starts slightly early or late on the exact same ball)
    scenarios.push({ id: "time_early", category: "timing", label: "启动偏早 25 ms", ball: baseBall, timingErrorSec: -0.025 })
    scenarios.push({ id: "time_late", category: "timing", label: "启动偏晚 25 ms", ball: baseBall, timingErrorSec: 0.025 })

    // 6. Blade angle execution error (fixed pitch/yaw error on the exact same ball — zero trim!)
    scenarios.push({ id: "blade_closed", category: "bladeAngle", label: "拍面压得过死（俯角 -3.5°）", ball: baseBall, bladeError: { pitchDeg: -3.5, yawDeg: 0 } })
    scenarios.push({ id: "blade_open", category: "bladeAngle", label: "拍面偏亮（仰角 +3.5°）", ball: baseBall, bladeError: { pitchDeg: 3.5, yawDeg: 0 } })
    scenarios.push({ id: "blade_yaw", category: "bladeAngle", label: "拍面偏角（侧偏 +3.5°）", ball: baseBall, bladeError: { pitchDeg: 0, yawDeg: 3.5 } })

    return { baseBall, scenarios }
  }

  // Rally-ball scenario (e.g. Case I: 2nd-board push into 3rd board around depth 0.758 / 0.759)
  const { prevBall, secondShot, secondActor } = baseSpec
  const baseBall = simulateReturn(prevBall, secondShot, secondActor, hands)
  if (!baseBall?.valid) return { baseBall, scenarios }
  const basePt = secondShot.point ?? actualPoint(baseBall, hands)
  const addPush = (id, category, label, patchShot, extra = {}) => {
    const sh = {
      ...secondShot,
      ...patchShot,
      point: patchShot.point ? { ...basePt, ...patchShot.point } : secondShot.point,
    }
    if (sh.point) sh.zone = pointZone(sh.point)
    const b = simulateReturn(prevBall, sh, secondActor, hands)
    if (b?.valid) scenarios.push({ id, category, label, ball: b, ...extra })
  }

  for (const delta of [-.008, 0, .001, .012, .052, -.068]) {
    const d = Math.round((basePt.depth + delta) * 1000) / 1000
    if (d < .008 || d > .995) continue
    addPush(`depth_${Math.round(d * 1000)}`, "length", `上一板落点深度 ${d.toFixed(3)}`, { point: { depth: d } })
  }
  if (["fhPushControl", "bhPushControl"].includes(secondShot.tech)) {
    addPush("push_fast", "verticalSpin", "对手改为劈长，准备接深球", { tech: secondShot.tech.replace("PushControl", "Push"), point: { depth: 0.84 } })
  }
  for (const l of [-0.12, 0.12]) {
    const lateral = basePt.lateral + l
    if (Math.abs(lateral) > .995) continue
    addPush(`lat_${l > 0 ? "fh" : "bh"}`, "lateral", `上一板横向偏移 ${l > 0 ? "+0.12" : "-0.12"}`, { point: { lateral } })
  }
  scenarios.push({ id: "time_early", category: "timing", label: "启动偏早 25 ms", ball: baseBall, timingErrorSec: -0.025 })
  scenarios.push({ id: "time_late", category: "timing", label: "启动偏晚 25 ms", ball: baseBall, timingErrorSec: 0.025 })
  scenarios.push({ id: "blade_closed", category: "bladeAngle", label: "拍面压得过死（-3.5°）", ball: baseBall, bladeError: { pitchDeg: -3.5, yawDeg: 0 } })
  scenarios.push({ id: "blade_open", category: "bladeAngle", label: "拍面偏亮（+3.5°）", ball: baseBall, bladeError: { pitchDeg: 3.5, yawDeg: 0 } })

  return { baseBall, scenarios }
}

// Run two-class robustness comparison for a planned shot (tech + zone + contactTime) on baseBall
// against a list of correlated neighbor scenarios:
//   Class 1 (idealReSolved): re-solve each ball from scratch (theoretical ceiling)
//   Class 2 (committedPrep): keep committed preparation, body position, and paddle motion with ONLY
//                            time-justified bounded micro-adjustments (no full re-solve, no teleporting).
export function evaluatePerturbationRobustness(baseBall, plannedShot, scenarios, actor, hands, { optionsForFn, playerContext, previousShotOrOrigin } = {}) {
  const planned = simulateReturn(baseBall, plannedShot, actor, hands)
  if (!planned?.valid || !planned.provenance?.solved) {
    return { valid: false, issue: planned?.issue ?? "基准方案本身未解出有效轨迹", cases: [] }
  }

  const plannedMotion = {
    normal: planned.provenance.solved.racketNormal,
    velocity: planned.provenance.solved.racketVelocity,
  }
  const plannedContactT = planned.contactTime
  const fhSign = forehand(actor, hands)
  const plannedState = sampleTrajectoryAt(baseBall, plannedContactT, {
    clock: "bounce", travel: baseBall.travel, receiverForehandSign: fhSign, court: COURT,
  })
  const plannedFrame = plannedState?.p ? worldToReceiverFrame(plannedState.p, baseBall, hands) : null
  const plannedPos = evaluateStrokePositioning(
    baseBall, plannedShot.tech,
    { t: plannedContactT, tFromShot: plannedState?.tFromShot, state: plannedState },
    hands, previousShotOrOrigin, playerContext,
  )
  const plannedQuality = evaluateLineQuality(baseBall, plannedShot, planned, hands, { positioning: plannedPos })
  const plannedStroke = STROKES[plannedShot.tech]
  const isFullOffTable = ["loop", "counter", "chop"].includes(plannedStroke?.kind)

  const cases = []
  for (const sc of scenarios) {
    const actualBall = sc.ball
    // ---- Class 1: Ideal re-solved ceiling ----
    const cwIdeal = evaluateContactWindows(actualBall, plannedShot.tech, hands)
    const idealSim = cwIdeal.allowed
      ? simulateReturn(actualBall, { ...plannedShot, contactTime: cwIdeal.best?.t }, actor, hands)
      : null
    const idealQuality = idealSim?.valid ? evaluateLineQuality(actualBall, plannedShot, idealSim, hands) : null
    const idealGoalOk = idealSim?.valid ? routeMeetsBounceGoal(plannedShot, idealSim).ok : false
    const idealNextOk = idealSim?.valid && optionsForFn ? optionsForFn(idealSim, hands).length > 0 : false

    // ---- Class 2: Committed preparation with bounded micro-adjustment (NO full re-solve, NO teleport!) ----
    let committed = null
    const timingErr = sc.timingErrorSec ?? 0
    // Determine candidate contact time: base plannedContactT + explicit timing error, with bounded ±25ms timing
    // adaptation ONLY for length/lateral shifts (cannot adapt timing on pure timing-error or blade-error trials).
    let actualContactT = plannedContactT + timingErr
    const canMicroAdaptTiming = sc.category === "length" || sc.category === "lateral"
    if (canMicroAdaptTiming && actualBall.reboundStates?.length) {
      // Pick the closest valid timestamp within ±maxTimingAdaptSec of plannedContactT
      let bestT = actualContactT
      let bestZErr = Infinity
      let hasPlayableWindow = false
      const maxShift = IN_PLAY_PROVENANCE.bounds.maxTimingAdaptSec
      for (const dt of [0, -.015, .015, -maxShift, maxShift]) {
        const candT = plannedContactT + dt
        const chk = contactAt(actualBall, candT, { hands })
        if (!chk?.available) continue
        const allowed = evaluateContactWindowAt(actualBall, plannedShot.tech, candT, hands).allowed
        // If none is playable, retain the nearest ball for the miss diagnosis.
        // The forward path still enforces the complete swing window.
        const zErr = plannedState ? Math.abs(chk.p[2] - plannedState.p[2]) : 0
        if (allowed && !hasPlayableWindow || allowed === hasPlayableWindow && zErr < bestZErr) {
          hasPlayableWindow = allowed
          bestZErr = zErr
          bestT = candT
        }
      }
      actualContactT = bestT
    }

    const actualContact = contactAt(actualBall, actualContactT, { hands })
    if (!actualContact?.available) {
      const missReason = actualBall.secondBounce && actualContactT >= actualBall.secondBounce.tFromBounce - 1e-6
        ? "realSecondBounce"
        : actualBall.floorImpact && actualContactT >= actualBall.floorImpact.tFromBounce - 1e-6
          ? "floorImpact"
          : "timingMissed"
      committed = {
        contacted: false,
        missReason,
        landedIn: false,
        flightOutcome: missReason,
        keptLow: false,
        keptGoalLength: false,
        gaveOpponentOpportunity: false,
        nextBoardRecoverable: false,
        note: actualContact?.issue || "来球变化导致原准备触球点落空",
      }
    } else if (isFullOffTable && actualContact.overTableCenter && !evaluateContactWindowAt(actualBall, plannedShot.tech, actualContactT, hands).allowed) {
      // Committed to an off-table full swing, but ball stayed over table -> table obstructs dropped backswing!
      committed = {
        contacted: false,
        missReason: "tableObstruction",
        landedIn: false,
        flightOutcome: "tableObstruction",
        keptLow: false,
        keptGoalLength: false,
        gaveOpponentOpportunity: false,
        nextBoardRecoverable: false,
        note: "原准备为台外完整引拍，来球偏短留在台内，桌面阻挡引拍",
      }
    } else {
      const actualFrame = worldToReceiverFrame(actualContact.p, actualBall, hands)
      const shiftDist = plannedFrame && actualFrame
        ? Math.hypot(actualFrame.fhX - plannedFrame.fhX, actualFrame.depth - plannedFrame.depth)
        : 0

      if (shiftDist > IN_PLAY_PROVENANCE.bounds.maxMicroReachM) {
        committed = {
          contacted: false,
          missReason: "outOfReach",
          landedIn: false,
          flightOutcome: "outOfReach",
          keptLow: false,
          keptGoalLength: false,
          gaveOpponentOpportunity: false,
          nextBoardRecoverable: false,
          shiftDistM: Number(shiftDist.toFixed(3)),
          note: `触球点相对原准备偏移 ${(shiftDist * 100).toFixed(1)} cm，超出末段微调够球范围`,
        }
      } else {
        // Compute bounded paddle motion (never re-solving full paddle angle!)
        let appliedNormal = [...plannedMotion.normal]
        let appliedVelocity = [...plannedMotion.velocity]
        if (sc.bladeError) {
          // Pure execution error: exact angular perturbation, zero corrective trim
          appliedNormal = perturbNormalByDegrees(plannedMotion.normal, sc.bladeError.pitchDeg, sc.bladeError.yawDeg)
        } else if (sc.category !== "timing") {
          // Late-recognition bounded micro-trim (<= 3.5 deg angle, <= 8% speed) ONLY if ideal solution exists
          // and enough post-bounce time remains (>= 60 ms).
          const remainingAfterRead = actualContactT - 0.04
          if (remainingAfterRead >= IN_PLAY_PROVENANCE.bounds.minTrimTimeSec && idealSim?.provenance?.solved) {
            // Smaller trim on spin misreads (harder to detect late than length/lateral path)
            const maxDeg = sc.category === "verticalSpin" || sc.category === "sideSpin"
              ? 2.2
              : IN_PLAY_PROVENANCE.bounds.maxAngleTrimDeg
            const maxSpd = sc.category === "verticalSpin" || sc.category === "sideSpin"
              ? 0.05
              : IN_PLAY_PROVENANCE.bounds.maxSpeedTrimFrac
            appliedNormal = rotateNormalBounded(plannedMotion.normal, idealSim.provenance.solved.racketNormal, maxDeg)
            appliedVelocity = trimVelocityBounded(plannedMotion.velocity, idealSim.provenance.solved.racketVelocity, maxSpd)
          }
        }

        const sim = simulateWithPaddleMotion(
          actualBall,
          { ...plannedShot, contactTime: actualContactT },
          { normal: appliedNormal, velocity: appliedVelocity },
          actor,
          hands,
        )
        const landedIn = Boolean(sim?.valid)
        const q = landedIn ? evaluateLineQuality(actualBall, plannedShot, sim, hands) : null
        const keptLow = Boolean(landedIn && (sim.net?.clearance ?? 1) < 0.16 && (sim.apex?.height ?? 1) < 0.28)
        const keptGoalLength = landedIn && routeMeetsBounceGoal(plannedShot, sim).ok
        const gaveOpponentOpportunity = Boolean(landedIn && q && (
          q.opponentContact.popUpSeverity !== "none" ||
          q.opponentContact.opponentAttackComfort === "easyPunish" ||
          q.opponentContact.opponentAttackComfort === "comfortableAttack"
        ))
        // Check if next board is recoverable when opponent responds to our perturbed ball
        let nextBoardRecoverable = false
        if (landedIn && optionsForFn) {
          const oppOpts = optionsForFn(sim, hands)
          if (oppOpts.length) {
            const oppReply = simulateReturn(sim, oppOpts[0], sim.receiver, hands)
            if (oppReply?.valid) {
              const ourNext = optionsForFn(oppReply, hands, [], { previousOrigin: sim.origin, previousShot: sim })
              nextBoardRecoverable = ourNext.some(o => o.positioning?.reachStatus !== "missed")
            }
          }
        }

        committed = {
          contacted: Boolean(sim?.contacted),
          missReason: sim?.contacted ? "none" : "contactFailed",
          landedIn,
          flightOutcome: sim?.flightOutcome ?? sim?.status ?? "out",
          actualZone: sim?.zone ?? null,
          rubber: sim?.rubber ?? null,
          targetErrorM: sim?.targetError ?? null,
          netClearanceCm: sim?.net?.clearance != null ? Number((sim.net.clearance * 100).toFixed(1)) : null,
          apexHeightCm: sim?.apex?.height != null ? Number((sim.apex.height * 100).toFixed(1)) : null,
          shiftDistM: Number(shiftDist.toFixed(3)),
          keptLow,
          keptGoalLength,
          gaveOpponentOpportunity,
          nextBoardRecoverable,
          note: landedIn
            ? (gaveOpponentOpportunity ? "虽上台但偏高／给对手舒适上手或抢攻机会" : keptLow ? "受控上台且压低" : "安全上台")
            : (sim?.flightOutcome === "net" ? "下网" : sim?.flightOutcome === "outLong" ? "出底线" : sim?.flightOutcome === "outSide" ? "出侧边" : sim?.issue || "失误未上台"),
        }
      }
    }

    cases.push({
      id: sc.id,
      category: sc.category,
      label: sc.label,
      probability: null, // Explicitly NO invented human occurrence probability!
      idealReSolved: {
        feasible: Boolean(idealSim?.valid && idealGoalOk),
        actualZone: idealSim?.zone ?? null,
        rubber: idealSim?.rubber ?? null,
        targetErrorM: idealSim?.targetError ?? null,
        landedIn: Boolean(idealSim?.valid),
        netClearanceCm: idealSim?.net?.clearance != null ? Number((idealSim.net.clearance * 100).toFixed(1)) : null,
        apexHeightCm: idealSim?.apex?.height != null ? Number((idealSim.apex.height * 100).toFixed(1)) : null,
        gaveOpponentOpportunity: Boolean(idealQuality && (idealQuality.opponentContact.popUpSeverity !== "none" || ["easyPunish", "comfortableAttack"].includes(idealQuality.opponentContact.opponentAttackComfort))),
        nextBoardContinuable: idealNextOk,
      },
      committedPrep: committed,
    })
  }

  const riskProfile = summarizeRiskProfile(plannedShot, cases)
  return {
    valid: true,
    plannedShot,
    plannedContactTime: plannedContactT,
    plannedQuality,
    cases,
    riskProfile,
    calibrationStatus: IN_PLAY_PROVENANCE.calibrationStatus,
  }
}

// Summarize deterministic committed-prep sensitivity by error family for R08 consumption (no fake probabilities).
export function summarizeRiskProfile(plannedShot, cases) {
  const byCategory = {}
  for (const c of cases) {
    if (!byCategory[c.category]) {
      byCategory[c.category] = {
        total: 0,
        idealLanded: 0,
        committedContacted: 0,
        committedLanded: 0,
        committedClean: 0,
        gaveOpportunity: 0,
        outcomes: [],
      }
    }
    const g = byCategory[c.category]
    g.total++
    if (c.idealReSolved.landedIn) g.idealLanded++
    if (c.committedPrep.contacted) g.committedContacted++
    if (c.committedPrep.landedIn) g.committedLanded++
    if (c.committedPrep.landedIn && !c.committedPrep.gaveOpponentOpportunity) g.committedClean++
    if (c.committedPrep.gaveOpponentOpportunity) g.gaveOpportunity++
    g.outcomes.push({ id: c.id, label: c.label, outcome: c.committedPrep.flightOutcome, gaveOpp: c.committedPrep.gaveOpponentOpportunity })
  }

  const catLabels = {
    length: "长短误差",
    verticalSpin: "上下旋误判",
    sideSpin: "侧旋方向误判",
    lateral: "横向落点偏移",
    timing: "启动早晚偏差",
    bladeAngle: "拍面角度误差",
  }

  const tolerantTo = []
  const vulnerableTo = []
  for (const [cat, g] of Object.entries(byCategory)) {
    const landRate = g.committedLanded / g.total
    const cleanRate = g.committedClean / g.total
    if (landRate >= 0.75 && cleanRate >= 0.5) tolerantTo.push(cat)
    if (landRate <= 0.5 || cleanRate < 0.5) vulnerableTo.push(cat)
  }

  const len = byCategory.length
  const vSpin = byCategory.verticalSpin
  const sSpin = byCategory.sideSpin
  const spinTotal = (vSpin?.total ?? 0) + (sSpin?.total ?? 0)
  const spinLanded = (vSpin?.committedLanded ?? 0) + (sSpin?.committedLanded ?? 0)
  const spinClean = (vSpin?.committedClean ?? 0) + (sSpin?.committedClean ?? 0)
  const lengthTolerantSpinSensitive = Boolean(
    len && len.total > 0 && (len.committedLanded / len.total) >= 0.75 &&
    spinTotal > 0 && (spinLanded / spinTotal <= 0.5 || spinClean / spinTotal <= 0.5)
  )

  const parts = []
  if (tolerantTo.length) parts.push(`对${tolerantTo.map(k => catLabels[k]).join("、")}较宽容`)
  if (vulnerableTo.length) parts.push(`最怕${vulnerableTo.map(k => catLabels[k]).join("、")}`)
  if (lengthTolerantSpinSensitive) parts.push("（典型：对长短误差宽容，但怕旋转误判）")

  return {
    tech: plannedShot.tech,
    zone: plannedShot.zone,
    byCategory,
    tolerantTo,
    vulnerableTo,
    lengthTolerantSpinSensitive,
    riskExplanation: parts.join("；") || "各扰动维度表现接近，临场难以单凭容错分出绝对优劣（宜并列或注明条件）",
    humanProbabilityAssigned: false,
  }
}

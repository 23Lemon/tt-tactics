// Player body positioning, hitting-side geometry, reachability, and recovery model (R05).
// Separates previous contact point (ball center), torso/body center, playing elbow, foot position,
// movement momentum, and swing path. All kinematic/anthropometric constants are explicitly marked
// as uncalibrated provisional approximations — never hard-banning physically legal trajectories
// without real player measurements.

import { STROKES, direction, forehand, strokeLane } from "./catalog.mjs"
import { COURT, simulateReturn } from "./physics.mjs"
import { sampleTrajectoryAt } from "./trajectory.mjs"

export const POSITIONING_PROVENANCE = {
  calibrationStatus: "uncalibratedProvisional",
  note: "站位偏置、肘部距身体中线、重叠启动时间与移动速率包络均为教学与运动学近似，尚未经真人动作捕捉标定，不得作为人体极限硬禁依据。",
  constants: {
    elbowOffsetFhM: 0.18,         // Playing shoulder/elbow offset from torso midline toward FH side (m)
    fhPocketMinRelBodyM: 0.26,    // Ball > +26cm FH of torso midline -> clear FH pocket
    bhPocketMaxRelBodyM: 0.04,    // Ball < +4cm FH of torso midline -> clear BH pocket (between 4..26cm = playing-elbow jam zone)
    comfortableSpeedMps: 2.05,    // Comfortable average torso repositioning speed (m/s)
    upperEnvelopeSpeedMps: 3.85,  // Generous upper-bound repositioning speed before flagging a window as missed (m/s)
    minFootBehindEndlineM: 0.16,  // Feet remain behind endline even when torso leans into table
  },
}

// Plain-language optional presets (user-answerable; never requires reaction time, run speed, or body dimensions).
export const PLAYER_STANCE_PRESETS = {
  bhCorner: { label: "反手大角／侧身位", fhX: -0.52 },
  bhBias: { label: "常规偏反手站位", fhX: -0.16 },
  center: { label: "居中站位", fhX: 0.00 },
  fhBias: { label: "偏正手站位", fhX: 0.26 },
  fhCorner: { label: "正手大角站位", fhX: 0.50 },
  inTableFh: { label: "已上步正手台内", fhX: 0.32, defaultDepth: 0.20 },
  inTableBh: { label: "已上步反手台内", fhX: -0.24, defaultDepth: 0.20 },
}

export const PLAYER_DEPTH_PRESETS = {
  close: { label: "近台", depth: 0.58 },
  mid: { label: "中台／已退半步至一步", depth: 1.08 },
  far: { label: "中远台／已退台", depth: 1.48 },
}

export const PLAYER_MOVEMENT_PRESETS = {
  settled: { label: "已站稳准备", vFhX: 0, vDepth: 0 },
  toFh: { label: "正在向正手移动", vFhX: 1.15, vDepth: 0 },
  toBh: { label: "正在向反手移动", vFhX: -1.15, vDepth: 0 },
  steppingIn: { label: "正在上步迎前", vFhX: 0, vDepth: -1.05 },
  retreating: { label: "正在退台让位", vFhX: 0, vDepth: 1.05 },
}

export const PLAYER_STYLE_PRESETS = {
  attacker: { label: "常规近中台进攻（双反默认）", defaultDepth: "close", chopTrained: false },
  allround: { label: "全面控制／攻守兼备", defaultDepth: "close", chopTrained: false },
  chopper: { label: "削攻型选手", defaultDepth: "mid", chopTrained: true },
}

export const READINESS_HYPOTHESES = {
  prePositioned: {
    id: "prePositioned",
    label: "已提前到位",
    initiationLead: 0.06,
    postShotRecoveryFraction: 0.78,
    stanceShiftTowardBall: 0.42,
  },
  normalReady: {
    id: "normalReady",
    label: "正常准备",
    initiationLead: 0.15,
    postShotRecoveryFraction: 0.48,
    stanceShiftTowardBall: 0.0,
  },
  rushing: {
    id: "rushing",
    label: "正在赶球",
    initiationLead: 0.24,
    postShotRecoveryFraction: 0.12,
    stanceShiftTowardBall: -0.22,
  },
}

const REACH_LABELS = {
  reachable: "可达",
  conditional: "有条件",
  missed: "已错过",
  insufficientInfo: "信息不足",
}

const SIDE_LABELS = {
  fhPocket: "球在正手身前舒适区",
  bhPocket: "球在反手身前区",
  jammedElbow: "来球接近持拍肘（追身位）",
  unknown: "站位未定",
}

const isPivot = tech => tech?.startsWith("pivot")

// Convert a 3D world point on the receiver's half into receiver-handed horizontal coordinates:
// fhX > 0 toward receiver's FH sideline; depth > 0 behind receiver's endline, < 0 inside table.
export function worldToReceiverFrame(p, incoming, hands) {
  if (!p) return null
  const fhSign = hands && incoming?.receiver
    ? forehand(incoming.receiver, hands)
    : (incoming?.receiverForehandSign ?? 1)
  const travel = incoming?.travel ?? (incoming?.actor ? direction(incoming.actor) : 1)
  return {
    fhX: p[0] * fhSign,
    depth: p[1] * travel - COURT.halfLength,
    z: p[2],
  }
}

// Infer the player's body/torso center and foot stance from their previous shot (NEVER equating
// the previous ball contact point with the player's feet or torso!).
export function estimatePreviousBodyState(previousShotOrOrigin, incoming, hands) {
  if (!previousShotOrOrigin) return null
  const isObj = !Array.isArray(previousShotOrOrigin)
  const origin = isObj ? previousShotOrOrigin.origin : previousShotOrOrigin
  if (!origin) return null
  const prevContact = worldToReceiverFrame(origin, incoming, hands)
  if (!prevContact) return null

  const tech = isObj ? previousShotOrOrigin.tech : null
  const isServe = isObj
    ? Boolean(previousShotOrOrigin.isServe || !tech)
    : (prevContact.depth >= 0.03 && prevContact.depth <= 0.30 && Math.abs(prevContact.fhX) >= 0.10)

  let bodyFhX = prevContact.fhX
  let bodyDepth = Math.max(0.28, prevContact.depth + 0.18)
  let source = "previousStroke"

  if (isServe) {
    source = "previousServe"
    // During a forehand serve from the BH side, the torso stands slightly further behind the endline
    // and closer to the center than the outstretched racket-ball contact point.
    const inwardShift = prevContact.fhX < -0.15 ? 0.22 : prevContact.fhX > 0.15 ? -0.18 : 0.0
    bodyFhX = prevContact.fhX + inwardShift
    bodyDepth = Math.max(0.38, prevContact.depth + 0.30)
  } else if (prevContact.depth < 0) {
    source = "previousInTable"
    // On a short/flick contact inside the table, the torso leans forward while feet remain behind endline.
    const side = tech ? strokeLane(tech) : (prevContact.fhX >= 0 ? "fh" : "bh")
    bodyFhX = side === "fh" ? prevContact.fhX - 0.22 : prevContact.fhX + (tech === "banana" ? 0.16 : 0.10)
    bodyDepth = 0.20
  } else if (tech && isPivot(tech)) {
    source = "previousPivot"
    bodyFhX = prevContact.fhX - 0.36
    bodyDepth = Math.max(0.36, prevContact.depth + 0.18)
  } else if (tech && STROKES[tech]?.kind === "chop") {
    source = "previousChop"
    const side = strokeLane(tech)
    bodyFhX = side === "fh" ? prevContact.fhX - 0.32 : prevContact.fhX + 0.12
    bodyDepth = Math.max(0.85, prevContact.depth + 0.20)
  } else {
    const side = tech ? strokeLane(tech) : (prevContact.fhX >= 0 ? "fh" : "bh")
    bodyFhX = side === "fh" ? prevContact.fhX - 0.30 : prevContact.fhX + 0.08
    bodyDepth = Math.max(0.28, prevContact.depth + 0.16)
  }

  const feet = {
    fhX: bodyFhX,
    depth: Math.max(POSITIONING_PROVENANCE.constants.minFootBehindEndlineM, bodyDepth + 0.08),
  }
  return {
    source,
    previousContact: prevContact,
    body: { fhX: bodyFhX, depth: bodyDepth },
    feet,
    elbowFhX: bodyFhX + POSITIONING_PROVENANCE.constants.elbowOffsetFhM,
  }
}

export function classifyBodyRelativeSide(ballFhX, bodyFhX) {
  if (!Number.isFinite(ballFhX) || !Number.isFinite(bodyFhX)) {
    return { zone: "unknown", label: SIDE_LABELS.unknown, relBody: 0, relElbow: 0 }
  }
  const { elbowOffsetFhM, fhPocketMinRelBodyM, bhPocketMaxRelBodyM } = POSITIONING_PROVENANCE.constants
  const relBody = ballFhX - bodyFhX
  const relElbow = ballFhX - (bodyFhX + elbowOffsetFhM)
  let zone = "jammedElbow"
  if (relBody >= fhPocketMinRelBodyM) zone = "fhPocket"
  else if (relBody <= bhPocketMaxRelBodyM) zone = "bhPocket"
  return { zone, label: SIDE_LABELS[zone], relBody, relElbow }
}

function hasExplicitPlayerInput(playerContext) {
  if (!playerContext) return false
  return Boolean(
    (playerContext.stance && playerContext.stance !== "unknown") ||
    (playerContext.depth && playerContext.depth !== "unknown") ||
    (playerContext.movement && playerContext.movement !== "unknown") ||
    (playerContext.readiness && playerContext.readiness !== "unknown") ||
    Number.isFinite(playerContext.bodyFhX) ||
    Number.isFinite(playerContext.bodyDepth)
  )
}

// Resolve the receiver's estimated torso, elbow, feet, and initial movement vector at the moment
// the opponent hits the incoming ball, under a specific readiness hypothesis.
export function resolvePlayerStartState(playerContext, incoming, hands, previousShotOrOrigin, readinessId = "normalReady") {
  const ctx = playerContext ?? {}
  const styleId = PLAYER_STYLE_PRESETS[ctx.style] ? ctx.style : "attacker"
  const style = PLAYER_STYLE_PRESETS[styleId]
  const hypothesis = READINESS_HYPOTHESES[readinessId] ?? READINESS_HYPOTHESES.normalReady

  const prev = estimatePreviousBodyState(ctx.previousShot ?? previousShotOrOrigin, incoming, hands)
  const readyStance = PLAYER_STANCE_PRESETS.bhBias
  const defaultDepthSpec = PLAYER_DEPTH_PRESETS[style.defaultDepth]

  let bodyFhX = readyStance.fhX
  let bodyDepth = defaultDepthSpec.depth
  let vFhX = 0
  let vDepth = 0
  let originMode = "defaultReady"

  if (prev) {
    originMode = prev.source
    // After their previous shot, the player has partially recovered toward neutral ready stance
    // depending on the readiness hypothesis (rushing = barely moved from previous body position).
    const rec = hypothesis.postShotRecoveryFraction
    const targetReadyFhX = readyStance.fhX
    const targetReadyDepth = defaultDepthSpec.depth
    bodyFhX = prev.body.fhX + (targetReadyFhX - prev.body.fhX) * rec
    bodyDepth = prev.body.depth + (targetReadyDepth - prev.body.depth) * rec
    // Natural residual recovery velocity toward neutral ready position.
    if (rec < 0.7 && Math.abs(targetReadyFhX - prev.body.fhX) > 0.12) {
      vFhX = Math.sign(targetReadyFhX - prev.body.fhX) * (readinessId === "rushing" ? 0.35 : 0.70)
    }
  }

  // Apply explicit stance preset if given.
  if (ctx.stance && PLAYER_STANCE_PRESETS[ctx.stance]) {
    const sp = PLAYER_STANCE_PRESETS[ctx.stance]
    bodyFhX = sp.fhX
    if (sp.defaultDepth != null && (!ctx.depth || ctx.depth === "unknown")) {
      bodyDepth = sp.defaultDepth
    }
    originMode = `explicitStance:${ctx.stance}`
  }
  if (Number.isFinite(ctx.bodyFhX)) {
    bodyFhX = ctx.bodyFhX
    originMode = "explicitCoords"
  }

  // Apply explicit depth preset if given.
  if (ctx.depth && PLAYER_DEPTH_PRESETS[ctx.depth]) {
    bodyDepth = PLAYER_DEPTH_PRESETS[ctx.depth].depth
  }
  if (Number.isFinite(ctx.bodyDepth)) {
    bodyDepth = ctx.bodyDepth
  }

  // Apply explicit movement direction if given.
  if (ctx.movement && PLAYER_MOVEMENT_PRESETS[ctx.movement]) {
    const mv = PLAYER_MOVEMENT_PRESETS[ctx.movement]
    vFhX = mv.vFhX
    vDepth = mv.vDepth
  }

  const feet = {
    fhX: bodyFhX,
    depth: Math.max(POSITIONING_PROVENANCE.constants.minFootBehindEndlineM, bodyDepth + 0.08),
  }

  return {
    style: styleId,
    chopTrained: style.chopTrained,
    readiness: hypothesis.id,
    originMode,
    explicit: hasExplicitPlayerInput(ctx),
    previousContact: prev?.previousContact ?? null,
    previousBody: prev?.body ?? null,
    body: { fhX: bodyFhX, depth: bodyDepth },
    feet,
    elbowFhX: bodyFhX + POSITIONING_PROVENANCE.constants.elbowOffsetFhM,
    velocity: { fhX: vFhX, depth: vDepth },
  }
}

// Compute the comfortable 2D torso hitting band [fhMin..fhMax] x [depthMin..depthMax],
// swing setup overlap residual, and follow-through drift for a given stroke contacting at (ballFhX, ballDepth).
function strokeBodyDemand(tech, ballFhX, ballDepth, styleId) {
  const stroke = STROKES[tech]
  const kind = stroke?.kind ?? "drive"
  const side = strokeLane(tech)
  const fh = side === "fh"
  const pivot = isPivot(tech)
  const inTable = ballDepth < 0

  // Lateral torso band relative to ballFhX (arm+blade reach means torso does not need to teleport onto the ball).
  let latBand = fh ? [-0.42, -0.24] : [0.06, 0.28]
  if (pivot) latBand = [-0.44, -0.28]
  else if (tech === "banana") latBand = [0.06, 0.22]
  else if (inTable) latBand = fh ? [-0.32, -0.16] : [0.04, 0.22]

  // Comfortable depth band behind the ball for front-of-body acceleration space.
  let frontMin = 0.12
  let frontMax = 0.28
  let swingSetupExtra = 0.03
  let followDriftFhX = 0
  let followDriftDepth = 0.04
  let minFrontClearance = 0.14

  if (["short", "softBlock", "wipe", "antiBump"].includes(kind)) {
    frontMin = 0.08
    frontMax = 0.22
    swingSetupExtra = 0.01
    followDriftFhX = fh ? 0.03 : -0.02
    followDriftDepth = -0.04
    minFrontClearance = 0.10
  } else if (["block", "punchBlock", "knock", "flatPush", "drive"].includes(kind)) {
    frontMin = 0.10
    frontMax = 0.24
    swingSetupExtra = 0.015
    followDriftFhX = fh ? 0.05 : -0.03
    followDriftDepth = 0.02
    minFrontClearance = 0.12
  } else if (["push", "flick", "sideBrush", "cut", "scrape", "squeeze", "swipe", "pipPush"].includes(kind)) {
    frontMin = 0.12
    frontMax = 0.26
    swingSetupExtra = 0.03
    followDriftFhX = tech === "banana" ? 0.08 : fh ? 0.05 : -0.04
    followDriftDepth = inTable ? -0.05 : 0.03
    minFrontClearance = 0.14
  } else if (kind === "chop") {
    frontMin = 0.18
    frontMax = 0.40
    swingSetupExtra = styleId === "chopper" ? 0.025 : 0.075
    followDriftFhX = fh ? 0.10 : -0.08
    followDriftDepth = 0.16
    minFrontClearance = 0.20
  } else if (kind === "loop" || kind === "counter") {
    const compact = tech === "bhCounter" || ["fhLiftUnder", "bhShortLiftUnder", "fhRawLiftUnder", "bhLiftUnder"].includes(tech)
    frontMin = compact ? 0.12 : 0.16
    frontMax = compact ? 0.26 : 0.34
    swingSetupExtra = compact ? 0.03 : 0.065
    followDriftFhX = pivot ? -0.10 : fh ? 0.12 : -0.06
    followDriftDepth = compact ? 0.03 : 0.08
    minFrontClearance = compact ? 0.14 : 0.19
  } else {
    frontMin = 0.12
    frontMax = 0.26
    swingSetupExtra = 0.035
    followDriftFhX = fh ? 0.08 : -0.04
    followDriftDepth = 0.04
    minFrontClearance = 0.14
  }

  const fhMin = ballFhX + latBand[0]
  const fhMax = ballFhX + latBand[1]
  // Even for in-table balls, feet stay outside endline and torso leans near the endline.
  const depthMin = inTable
    ? Math.max(0.16, 0.18 + Math.max(0, ballDepth + 0.50) * 0.18)
    : Math.max(0.20, ballDepth + frontMin)
  const depthMax = inTable
    ? depthMin + 0.16
    : Math.max(depthMin + 0.12, ballDepth + frontMax)

  return {
    fhBand: [fhMin, fhMax],
    depthBand: [depthMin, depthMax],
    centerBodyFhX: (fhMin + fhMax) / 2,
    centerBodyDepth: (depthMin + depthMax) / 2,
    swingSetupExtra,
    followDriftFhX,
    followDriftDepth,
    minFrontClearance,
    reachForwardIntoTable: inTable ? Math.max(0, -ballDepth) : 0,
  }
}

const clampBand = (value, [lo, hi]) => Math.max(lo, Math.min(hi, value))

// Evaluate one readiness hypothesis for a specific contact window.
function evaluateSingleHypothesis(incoming, tech, windowCandidate, hands, previousShotOrOrigin, playerContext, readinessId) {
  const start = resolvePlayerStartState(playerContext, incoming, hands, previousShotOrOrigin, readinessId)
  const hypothesis = READINESS_HYPOTHESES[readinessId] ?? READINESS_HYPOTHESES.normalReady
  const state = windowCandidate?.state ?? null
  const ballFrame = state?.p ? worldToReceiverFrame(state.p, incoming, hands) : null

  // Fallback for synthetic balls without 3D trajectory points
  if (!ballFrame) {
    return {
      readiness: readinessId,
      reachStatus: "reachable",
      reachLabel: REACH_LABELS.reachable,
      bodyRelativeSide: { zone: "unknown", label: SIDE_LABELS.unknown, relBody: 0, relElbow: 0 },
      frontSpaceStatus: "ample",
      moveDist: 0,
      lateralDist: 0,
      depthDist: 0,
      tFromShot: incoming?.flightTime != null ? incoming.flightTime + (windowCandidate?.t ?? .15) : null,
      tMove: null,
      requiredSpeed: 0,
      brakingTime: 0,
      startBody: start.body,
      startFeet: start.feet,
      targetBody: start.body,
      recovery: { level: "low", exposedSide: "none", postBody: start.body, note: "" },
      note: "",
    }
  }

  const demand = strokeBodyDemand(tech, ballFrame.fhX, ballFrame.depth, start.style)

  // Under prePositioned without explicit stance, the player has already anticipated and shifted partially toward target.
  let effStartFhX = start.body.fhX
  let effStartDepth = start.body.depth
  const nearestFhX0 = clampBand(effStartFhX, demand.fhBand)
  const nearestDepth0 = clampBand(effStartDepth, demand.depthBand)
  if (!start.explicit && hypothesis.stanceShiftTowardBall > 0) {
    effStartFhX += (nearestFhX0 - effStartFhX) * hypothesis.stanceShiftTowardBall
    effStartDepth += (nearestDepth0 - effStartDepth) * hypothesis.stanceShiftTowardBall * 0.7
  } else if (!start.explicit && hypothesis.stanceShiftTowardBall < 0 && !start.previousBody) {
    // Rushing on unknown receive: slightly caught off-balance away from ball
    const away = Math.sign(demand.centerBodyFhX - effStartFhX) || 1
    effStartFhX -= away * 0.10
  }

  const targetBodyFhX = clampBand(effStartFhX, demand.fhBand)
  const targetBodyDepth = clampBand(effStartDepth, demand.depthBand)

  const sideInfo = classifyBodyRelativeSide(ballFrame.fhX, effStartFhX)
  const dFhX = targetBodyFhX - effStartFhX
  const dDepth = targetBodyDepth - effStartDepth
  const rawDist = Math.hypot(dFhX, dDepth)

  // Project initial movement velocity onto required travel direction.
  const dirX = rawDist > 1e-4 ? dFhX / rawDist : 0
  const dirD = rawDist > 1e-4 ? dDepth / rawDist : 0
  const alignedSpeed = start.velocity.fhX * dirX + start.velocity.depth * dirD

  // Moving opposite to target requires braking + direction reversal; moving with target reduces travel cost.
  const brakingTime = alignedSpeed < -0.15 ? Math.min(0.14, Math.abs(alignedSpeed) * 0.095) : 0
  const brakingDrift = alignedSpeed < -0.15 ? Math.abs(alignedSpeed) * 0.11 : 0
  const momentumAssist = alignedSpeed > 0.15 ? Math.min(rawDist * 0.32, alignedSpeed * 0.14) : 0
  const effectiveDist = Math.max(0, rawDist + brakingDrift - momentumAssist)

  // Time available from opponent's shot to this contact timestamp.
  const tFromShot = windowCandidate?.tFromShot
    ?? (incoming.flightTime != null ? incoming.flightTime + (windowCandidate?.t ?? 0.15) : 0.45)

  // Initiation lead overlaps with movement & backswing; only non-overlapped residual reduces movement time.
  const tMoveRaw = tFromShot - hypothesis.initiationLead - brakingTime - demand.swingSetupExtra
  const tMove = Math.max(0.04, tMoveRaw)
  const requiredSpeed = effectiveDist / tMove

  // Check front-of-body acceleration space (elbow jam, deep-ball crowding, or far-in-table overreach).
  const fh = strokeLane(tech) === "fh"
  const elbowJam = sideInfo.zone === "jammedElbow"
  const wrongSideStretch = (fh && sideInfo.zone === "bhPocket" && !isPivot(tech))
    || (!fh && sideInfo.zone === "fhPocket" && tech !== "banana")
  const depthCrowded = effStartDepth < ballFrame.depth + demand.minFrontClearance * 0.65 && ballFrame.depth > 0.05 && dDepth > 0.15
  const inTableOverreach = ballFrame.depth < -0.15 && effStartDepth > 0.85

  let frontSpaceStatus = "ample"
  if (requiredSpeed > 2.6 || inTableOverreach || (elbowJam && requiredSpeed > 1.5)) {
    frontSpaceStatus = "cramped"
  } else if (elbowJam || wrongSideStretch || depthCrowded || requiredSpeed > 1.65) {
    frontSpaceStatus = "tight"
  }

  // Classify reachStatus under provisional kinematic envelope (speed + braking + space, NOT a fixed distance cutoff).
  const { comfortableSpeedMps, upperEnvelopeSpeedMps } = POSITIONING_PROVENANCE.constants
  let reachStatus = "reachable"
  if (
    (tMoveRaw <= 0.05 && effectiveDist > 0.30) ||
    requiredSpeed > upperEnvelopeSpeedMps ||
    (inTableOverreach && requiredSpeed > 2.9)
  ) {
    reachStatus = "missed"
  } else if (
    requiredSpeed > comfortableSpeedMps ||
    (effectiveDist > 1.15 && requiredSpeed > 1.55) ||
    brakingTime >= 0.08 ||
    frontSpaceStatus === "cramped" ||
    (elbowJam && ["loop", "counter", "rip"].includes(STROKES[tech]?.kind))
  ) {
    reachStatus = "conditional"
  }

  // Estimate post-contact body state & recovery burden (open-court exposure).
  const postBody = {
    fhX: targetBodyFhX + demand.followDriftFhX,
    depth: Math.max(0.16, targetBodyDepth + demand.followDriftDepth),
  }
  const recovery = estimateRecoveryBurden(tech, ballFrame, postBody, start.style)

  // Construct concise, physically grounded note.
  const notes = []
  if (reachStatus === "missed") {
    notes.push(`按当前站位与移动方向预计已错过此时段（需移约 ${Math.round(effectiveDist * 100)} cm、距对手出拍约 ${Math.round(tFromShot * 1000)} ms），需提前启动或改选更晚触球`)
  } else {
    if (brakingTime >= 0.08) {
      notes.push("与当前移动方向相反，需先急停折返再到位")
    } else if (requiredSpeed > comfortableSpeedMps) {
      notes.push(`移动到位偏紧（需移约 ${Math.round(effectiveDist * 100)} cm、距对手出拍约 ${Math.round(tFromShot * 1000)} ms），需提前启动跟步`)
    }
    if (elbowJam) {
      notes.push("来球接近持拍肘（追身位），需小幅让位留出身前加速空间")
    } else if (depthCrowded) {
      notes.push("来球顶住身前，需略退让或改用紧凑动作")
    } else if (inTableOverreach) {
      notes.push("站位偏远，上步够台内短球距离较长")
    }
    if (recovery.level === "high" && recovery.note) {
      notes.push(recovery.note)
    }
  }

  return {
    readiness: readinessId,
    reachStatus,
    reachLabel: REACH_LABELS[reachStatus],
    bodyRelativeSide: sideInfo,
    movementTight: brakingTime >= .08 || requiredSpeed > comfortableSpeedMps ||
      (effectiveDist > 1.15 && requiredSpeed > 1.55) || inTableOverreach,
    frontSpaceStatus,
    moveDist: Number(effectiveDist.toFixed(3)),
    rawDist: Number(rawDist.toFixed(3)),
    lateralDist: Number(Math.abs(dFhX).toFixed(3)),
    depthDist: Number(Math.abs(dDepth).toFixed(3)),
    tFromShot: Number(tFromShot.toFixed(4)),
    tMove: Number(tMove.toFixed(4)),
    requiredSpeed: Number(requiredSpeed.toFixed(2)),
    brakingTime: Number(brakingTime.toFixed(3)),
    startBody: { fhX: Number(effStartFhX.toFixed(3)), depth: Number(effStartDepth.toFixed(3)) },
    startFeet: start.feet,
    targetBody: { fhX: Number(targetBodyFhX.toFixed(3)), depth: Number(targetBodyDepth.toFixed(3)) },
    ballFrame: { fhX: Number(ballFrame.fhX.toFixed(3)), depth: Number(ballFrame.depth.toFixed(3)), z: Number(ballFrame.z.toFixed(3)) },
    recovery,
    note: notes.join("；"),
  }
}

export function estimateRecoveryBurden(tech, ballFrame, postBody, styleId = "attacker") {
  const pivot = isPivot(tech)
  const kind = STROKES[tech]?.kind ?? "drive"
  const openFhGap = COURT.halfWidth - postBody.fhX
  const openBhGap = postBody.fhX + COURT.halfWidth
  const deepBehind = postBody.depth >= 1.05
  const inTable = ballFrame.depth < 0

  let exposedSide = "none"
  let level = "low"
  let note = ""

  if (pivot && postBody.fhX <= -0.32) {
    exposedSide = "fh"
    level = "high"
    note = "侧身后正手空当较大，打完需快速扑回正手"
  } else if (tech === "banana" && ballFrame.fhX > 0.22) {
    exposedSide = "bh"
    level = "high"
    note = "跨台反手拧拉后反手大角空当较大，需及时退步还原"
  } else if (postBody.fhX >= 0.34 && openBhGap >= 1.10) {
    exposedSide = deepBehind ? "bhAndShort" : "bh"
    level = kind === "block" || kind === "softBlock" ? "moderate" : "high"
    note = deepBehind
      ? "击球点靠正手大角且偏深，打完需防对手变反手大角或放短"
      : "正手位大跨步击球后，注意还原防反手大角"
  } else if (postBody.fhX <= -0.42 && openFhGap >= 1.15) {
    exposedSide = deepBehind ? "fhAndShort" : "fh"
    level = kind === "block" || kind === "softBlock" ? "moderate" : "high"
    note = "反手大角击球后，注意及时还原防正手空当"
  } else if (deepBehind && styleId !== "chopper") {
    exposedSide = "short"
    level = "moderate"
    note = "击球位置已退至中远台，打完需留意对手放短或调动两角"
  } else if (inTable && (kind === "flick" || kind === "short")) {
    exposedSide = "deep"
    level = "moderate"
    note = "上步台内触球后需退半步还原，防对手快速压底线"
  }

  return {
    level,
    exposedSide,
    postBody: { fhX: Number(postBody.fhX.toFixed(3)), depth: Number(postBody.depth.toFixed(3)) },
    openFhGap: Number(openFhGap.toFixed(3)),
    openBhGap: Number(openBhGap.toFixed(3)),
    note,
  }
}

// Compare all three readiness hypotheses ("已提前到位 / 正常准备 / 正在赶球") for one stroke window.
export function compareReadinessHypotheses(incoming, tech, windowCandidate, hands, previousShotOrOrigin, playerContext) {
  const prePositioned = evaluateSingleHypothesis(incoming, tech, windowCandidate, hands, previousShotOrOrigin, playerContext, "prePositioned")
  const normalReady = evaluateSingleHypothesis(incoming, tech, windowCandidate, hands, previousShotOrOrigin, playerContext, "normalReady")
  const rushing = evaluateSingleHypothesis(incoming, tech, windowCandidate, hands, previousShotOrOrigin, playerContext, "rushing")
  return { prePositioned, normalReady, rushing }
}

// Main entry point used by tactics.mjs (assessStroke & optionsFor).
export function evaluateStrokePositioning(incoming, tech, windowCandidate, hands, previousShotOrOrigin, playerContext) {
  const ctx = playerContext ?? {}
  const explicitReadiness = ctx.readiness && READINESS_HYPOTHESES[ctx.readiness] ? ctx.readiness : null
  const explicitState = hasExplicitPlayerInput(ctx)
  const hypotheses = compareReadinessHypotheses(incoming, tech, windowCandidate, hands, previousShotOrOrigin, ctx)

  const primary = explicitReadiness ? hypotheses[explicitReadiness] : hypotheses.normalReady

  // When player state is unknown, never hard-classify as "missed" from a single uncalibrated threshold;
  // distinguish reachable, conditional, and insufficientInfo if readiness hypotheses split.
  let reachStatus = primary.reachStatus
  let note = primary.note
  const sensitiveToReadiness =
    hypotheses.prePositioned.reachStatus !== hypotheses.rushing.reachStatus

  if (!explicitState && !explicitReadiness) {
    if (hypotheses.prePositioned.reachStatus === "reachable" && hypotheses.rushing.reachStatus === "missed") {
      reachStatus = "insufficientInfo"
      note = `到位状态敏感：提前到位时可达，正在赶球时可能错过这个点（需移约 ${Math.round(primary.moveDist * 100)} cm、可用约 ${Math.round((primary.tFromShot ?? 0) * 1000)} ms）`
    } else if (reachStatus === "missed" && hypotheses.prePositioned.reachStatus !== "missed") {
      reachStatus = "insufficientInfo"
      note = `站位未明：正常启动偏紧，仅在提前预判到位时可执行（需移约 ${Math.round(primary.moveDist * 100)} cm）`
    } else if (
      reachStatus === "reachable" &&
      hypotheses.rushing.reachStatus === "conditional" &&
      hypotheses.rushing.requiredSpeed >= 3.05 &&
      primary.moveDist >= 0.48
    ) {
      // Smooth the big cross-table lunge boundary (e.g. Case H fhDrive vs fhBlock/fhCounter) so a ball
      // barely under upperEnvelopeSpeedMps under rushing does not claim unconditional priority.
      reachStatus = "conditional"
      note = [
        `大范围移位对提前还原较敏感（需移约 ${Math.round(primary.moveDist * 100)} cm、赶球时移速偏紧），需及时启动跟步`,
        primary.recovery?.level === "high" ? primary.recovery.note : "",
      ].filter(Boolean).join("；")
    }
  }

  return {
    ...primary,
    style: PLAYER_STYLE_PRESETS[ctx.style] ? ctx.style : "attacker",
    explicitState,
    reachStatus,
    reachLabel: REACH_LABELS[reachStatus],
    sensitiveToReadiness,
    readinessHypotheses: {
      prePositioned: {
        reachStatus: hypotheses.prePositioned.reachStatus,
        reachLabel: hypotheses.prePositioned.reachLabel,
        moveDist: hypotheses.prePositioned.moveDist,
        requiredSpeed: hypotheses.prePositioned.requiredSpeed,
      },
      normalReady: {
        reachStatus: hypotheses.normalReady.reachStatus,
        reachLabel: hypotheses.normalReady.reachLabel,
        moveDist: hypotheses.normalReady.moveDist,
        requiredSpeed: hypotheses.normalReady.requiredSpeed,
      },
      rushing: {
        reachStatus: hypotheses.rushing.reachStatus,
        reachLabel: hypotheses.rushing.reachLabel,
        moveDist: hypotheses.rushing.moveDist,
        requiredSpeed: hypotheses.rushing.requiredSpeed,
      },
    },
    note,
    provisional: true,
    calibrationStatus: POSITIONING_PROVENANCE.calibrationStatus,
  }
}

// Suggest at most ONE user-answerable question ONLY when unknown player assumptions actually change
// the recommendation (never forces reaction time, running speed, or anthropometric inputs).
export function recommendClarifyingQuestion(options, incoming, playerContext) {
  if (!options?.length || !incoming?.valid) return null
  const ctx = playerContext ?? {}
  if (hasExplicitPlayerInput(ctx)) return null

  const top = options.slice(0, 4)
  // Ask about readiness ONLY if a top candidate splits into missed/insufficientInfo across readiness hypotheses
  // (or the top recommendation itself loses reachability when rushing).
  const topReadinessCritical = top.some(o =>
    o.positioning?.reachStatus === "insufficientInfo" ||
    o.positioning?.readinessHypotheses?.rushing?.reachStatus === "missed"
  )
  if (topReadinessCritical) {
    return {
      field: "readiness",
      question: "这一板你更接近哪种到位状态？",
      options: [
        { value: "prePositioned", label: "已提前到位／预判到线路" },
        { value: "normalReady", label: "正常准备" },
        { value: "rushing", label: "正在赶球／上板刚拉完还没还原" },
      ],
    }
  }

  // Ask about lateral stance on middle-lane balls where ballFhX falls in the stance-sensitive zone [-0.26, +0.26]
  // (changing stance between bhBias / center / fhBias flips FH pocket vs elbow jam vs BH pocket).
  const isMid = incoming.lane === "mid" || incoming.contactLane === "mid"
  const ballFhX = top[0]?.positioning?.ballFrame?.fhX
  if (isMid && Number.isFinite(ballFhX) && Math.abs(ballFhX) <= 0.28) {
    return {
      field: "stance",
      question: "这颗中路球落来时，你的站位更偏哪一侧？",
      options: [
        { value: "bhBias", label: "偏反手站位（让正手）" },
        { value: "center", label: "居中站位（易顶持拍肘）" },
        { value: "fhBias", label: "偏正手站位（反手更顺手）" },
      ],
    }
  }

  const hasDepthDivergence = top.some(o => STROKES[o.tech]?.kind === "chop")
    && top.some(o => ["block", "drive", "counter"].includes(STROKES[o.tech]?.kind))
  if (hasDepthDivergence && !ctx.depth && !ctx.style) {
    return {
      field: "depth",
      question: "你目前是守在近台，还是已经退到中远台？",
      options: [
        { value: "close", label: "近台（优先挡／带／反拉）" },
        { value: "mid", label: "已退至中台" },
        { value: "chopper", label: "擅长削攻打法" },
      ],
    }
  }

  return null
}

// Full-physics two-branch next-ball recovery rollout (used for Case G/H verification and multi-board analysis).
// Traces: our shot -> opponent's natural reply + opponent's open-court punishing reply -> our next board.
export function evaluateTwoBranchRecovery(incoming, shot, actor, hands, playerContext, { optionsForFn, previousShotOrOrigin } = {}) {
  if (!incoming?.valid || !shot || !optionsForFn) return null
  const reply = simulateReturn(incoming, shot, actor, hands)
  if (!reply?.valid) {
    return { valid: false, issue: reply?.issue ?? "回球未能有效落台", branches: [] }
  }

  const fhSign = forehand(actor, hands)
  const contactState = sampleTrajectoryAt(incoming, reply.contactTime ?? shot.contactTime ?? STROKES[shot.tech]?.delay ?? 0.15, {
    clock: "bounce",
    travel: incoming.travel,
    receiverForehandSign: fhSign,
    court: COURT,
  })
  const ourPos = evaluateStrokePositioning(
    incoming,
    shot.tech,
    { t: reply.contactTime ?? shot.contactTime, tFromShot: contactState?.tFromShot, state: contactState },
    hands,
    previousShotOrOrigin,
    playerContext,
  )

  // Opponent's realistic candidate responses (all placements so we can pick both natural & open-court replies).
  const oppOptions = optionsForFn(reply, hands, [], { allPlacements: true, expanded: true })
  if (!oppOptions.length) {
    return { valid: true, reply, ourPositioning: ourPos, branches: [], coverageSummary: "noOpponentReply" }
  }

  // Branch 1: Opponent's natural primary reply
  const naturalOpp = oppOptions[0]

  // Branch 2: Opponent redirects to our exposed side (different lane/length than naturalOpp!)
  const exposed = ourPos.recovery.exposedSide
  const preferredPunishZones = exposed === "fh" || exposed === "fhAndShort"
    ? ["fh-long", "fh-short", "mid-short"]
    : exposed === "bh" || exposed === "bhAndShort"
      ? ["bh-long", "bh-short", "mid-short"]
      : exposed === "short"
        ? ["mid-short", "fh-short", "bh-short", "bh-long"]
        : ["bh-long", "fh-long", "mid-short"]

  let punishOpp = null
  for (const targetZone of preferredPunishZones) {
    if (targetZone === naturalOpp.zone) continue
    const found = oppOptions.find(o => o.zone === targetZone && !o.conditional)
      ?? oppOptions.find(o => o.zone === targetZone)
    if (found) {
      punishOpp = found
      break
    }
  }
  if (!punishOpp) {
    punishOpp = oppOptions.find(o => o.zone !== naturalOpp.zone) ?? oppOptions[1] ?? null
  }

  const selectedOppBranches = [
    { role: "natural", label: "对手顺势回球", shot: naturalOpp },
    ...(punishOpp ? [{ role: "punish", label: "对手变线打空当", shot: punishOpp }] : []),
  ]

  // Build our next-board starting body state from post-shot position + partial recovery during reply flight!
  const postBody = ourPos.recovery.postBody
  const styleId = ourPos.style
  const nextBaseDepth = styleId === "chopper" ? 1.05 : 0.55
  // During our ball's flight + opponent's contact, we recover partially toward neutral stance (-0.12, nextBaseDepth).
  const availRecoveryTime = (reply.flightTime ?? 0.35) + (naturalOpp.contactTime ?? 0.14)
  const recoveryFrac = Math.min(0.65, Math.max(0.20, (availRecoveryTime - 0.12) * 0.95))
  const nextStartFhX = postBody.fhX + (-0.12 - postBody.fhX) * recoveryFrac
  const nextStartDepth = postBody.depth + (nextBaseDepth - postBody.depth) * recoveryFrac

  const branches = []
  for (const b of selectedOppBranches) {
    const oppBall = simulateReturn(reply, b.shot, reply.receiver, hands)
    if (!oppBall?.valid) {
      branches.push({ ...b, valid: false, nextOptions: [], bestNext: null })
      continue
    }
    const nextCtx = {
      style: styleId,
      bodyFhX: nextStartFhX,
      bodyDepth: nextStartDepth,
      readiness: playerContext?.readiness && playerContext.readiness !== "unknown" ? playerContext.readiness : "normalReady",
      previousShot: reply,
    }
    const nextOptions = optionsForFn(oppBall, hands, [], { previousOrigin: reply.origin, previousShot: reply, playerContext: nextCtx })
    const reachableCount = nextOptions.filter(o => o.positioning?.reachStatus === "reachable").length
    const conditionalCount = nextOptions.filter(o => o.positioning?.reachStatus === "conditional" || o.positioning?.reachStatus === "insufficientInfo").length
    const missedCount = nextOptions.filter(o => o.positioning?.reachStatus === "missed").length
    const bestNext = nextOptions[0] ?? null
    branches.push({
      role: b.role,
      label: b.label,
      valid: true,
      opponentShot: { tech: b.shot.tech, zone: b.shot.zone, contactTime: b.shot.contactTime },
      opponentBall: {
        zone: oppBall.zone,
        lane: oppBall.lane,
        short: oppBall.short,
        flightTime: Number((oppBall.flightTime ?? 0).toFixed(4)),
        pace: Number((oppBall.pace ?? 0).toFixed(2)),
      },
      ourStartForNext: { fhX: Number(nextStartFhX.toFixed(3)), depth: Number(nextStartDepth.toFixed(3)) },
      reachableCount,
      conditionalCount,
      missedCount,
      bestNext: bestNext ? {
        tech: bestNext.tech,
        zone: bestNext.zone,
        contactTime: bestNext.contactTime,
        reachStatus: bestNext.positioning?.reachStatus ?? "reachable",
        moveDist: bestNext.positioning?.moveDist ?? 0,
        tFromShot: bestNext.positioning?.tFromShot ?? null,
        requiredSpeed: bestNext.positioning?.requiredSpeed ?? 0,
      } : null,
      nextOptionsCount: nextOptions.length,
    })
  }

  const validBranches = branches.filter(b => b.valid)
  const allCovered = validBranches.length > 0 && validBranches.every(b => b.reachableCount > 0)
  const anyVulnerable = validBranches.some(b => b.reachableCount === 0 && b.conditionalCount === 0)
  const coverageSummary = anyVulnerable ? "vulnerable" : allCovered ? "bothCovered" : "stretched"

  return {
    valid: true,
    shot: { tech: shot.tech, zone: shot.zone, contactTime: reply.contactTime },
    reply: {
      zone: reply.zone,
      short: reply.short,
      flightTime: Number((reply.flightTime ?? 0).toFixed(4)),
      pace: Number((reply.pace ?? 0).toFixed(2)),
    },
    ourPositioning: ourPos,
    branches,
    coverageSummary,
  }
}

// Multi-route physical quality evaluation and comparison (R06).
// Decouples first-bounce zone, actual second-bounce stay/exit, exit edge/direction,
// and player stroke goal; classifies geometric line type (crosscourt / down-the-line / middle)
// from actual 3D coordinates (never assuming "FH-to-FH = crosscourt"); and exposes explainable
// quality dimensions (net/edge margins, launch vs arrival vs racket speed, spin, opponent
// contact height/window & comfort, own recovery) without prematurely collapsing into an opaque score.

import { STROKES, forehand, playerHand, zoneInfo, zoneName } from "./catalog.mjs"
import { COURT, isHalfLong, secondBounceDescription, simulateReturn, spinDescription, targetTolerance } from "./physics.mjs"
import { evaluateStrokePositioning } from "./positioning.mjs"
import { sampleTrajectoryAt } from "./trajectory.mjs"

export const LINE_QUALITY_PROVENANCE = {
  calibrationStatus: "explainablePhysicalDimensions",
  note: "过网余量、边线余量、出拍/到达/反求拍速、反弹高度、几何斜直线与对手可击窗口均来自当前三维轨迹；冒高与对手上手舒适度分档为教学启发式，不合成未标定总分。",
}

// Classify player's intended second-bounce goal from the stroke kind (decoupled from zone name!).
export function strokeBounceGoal(tech) {
  const kind = STROKES[tech]?.kind
  if (["short", "wipe", "antiBump"].includes(kind)) {
    return { id: "stayOnTable", label: "二跳台内控短", requiresStayOnTable: true, requiresExit: false }
  }
  if (["fhPush", "bhPush"].includes(tech)) {
    return { id: "deepExit", label: "压深出台", requiresStayOnTable: false, requiresExit: true }
  }
  if (kind === "softBlock") {
    return { id: "paceOrPlacementControl", label: "减力控速或控落点（不强求二跳台内）", requiresStayOnTable: false, requiresExit: false }
  }
  if (["loop", "counter", "drive", "rip", "hit", "pipHit", "antiHit"].includes(kind)) {
    return { id: "activeOffense", label: "主动进攻／上旋压制（允许浅落点后出台）", requiresStayOnTable: false, requiresExit: false }
  }
  return { id: "unconstrained", label: "常规控制或衔接", requiresStayOnTable: false, requiresExit: false }
}

// Check whether a simulated return satisfies the stroke's true bounce goal (NOT blind zone.endsWith("-short")).
export function routeMeetsBounceGoal(shot, result) {
  if (!result?.valid) return { ok: false, reason: result?.issue ?? "轨迹无效" }
  const goal = strokeBounceGoal(shot.tech)
  if (goal.requiresStayOnTable && !result.short) {
    const edge = result.exit?.edge === "side" ? "侧边" : "底线"
    return { ok: false, reason: `要求二跳台内，但预计从${edge}出台` }
  }
  if (goal.requiresExit && (result.short || result.zone?.endsWith("-short") || Math.abs(result.landing?.[1] ?? 0) < .62 * COURT.halfLength)) {
    return { ok: false, reason: "劈长预计落得不够深" }
  }
  return { ok: true, reason: "" }
}

// Classify actual 3D line geometry (crosscourt / down-the-line / middle) from origin -> landing.
// Works identically for same-hand and opposite-hand matchups without relying on "FH-to-FH" assumptions.
export function classifyLineGeometry(origin, landing, actor, receiver, hands) {
  if (!origin || !landing) {
    return { type: "unknown", label: "未定", horizontalDistanceM: 0, angleDeg: 0, crossesCenterline: false, sameHandMatchup: true }
  }
  const dx = landing[0] - origin[0]
  const dy = Math.abs(landing[1] - origin[1])
  const horizontalDistanceM = Math.hypot(dx, dy)
  const angleDeg = Math.atan2(Math.abs(dx), dy || 1e-6) * 180 / Math.PI
  const crossesCenterline = origin[0] * landing[0] < 0 && Math.abs(origin[0]) > 0.12 && Math.abs(landing[0]) > 0.12

  let type = "downTheLine"
  if (Math.abs(landing[0]) <= 0.16) {
    type = "toMiddle"
  } else if (crossesCenterline || Math.abs(dx) >= 0.48) {
    type = "crosscourt"
  }

  const label = type === "crosscourt" ? "斜线" : type === "toMiddle" ? "中路" : "直线"
  const sameHandMatchup = hands ? playerHand("me", hands) === playerHand("opponent", hands) : true
  const receiverFhSign = hands && receiver ? forehand(receiver, hands) : 1
  const landingFhX = landing[0] * receiverFhSign
  const opponentWing = Math.abs(landingFhX) <= COURT.halfWidth / 3 ? "mid" : landingFhX > 0 ? "fh" : "bh"

  return {
    type,
    label,
    horizontalDistanceM: Number(horizontalDistanceM.toFixed(3)),
    angleDeg: Number(angleDeg.toFixed(1)),
    crossesCenterline,
    sameHandMatchup,
    opponentWing,
  }
}

// Classify failure reason cleanly for any failed route candidate.
export function classifyRouteFailure(shot, result, requestedZone) {
  if (!result) return { kind: "solverNull", reason: "求解器未返回轨迹" }
  if (result.status === "net" || result.net?.blocked) return { kind: "netBlocked", reason: "回球擦网/下网" }
  if (result.status === "table" || result.table?.blocked) return { kind: "tableCollision", reason: result.issue || "低位回球撞台或穿台" }
  if (result.status === "unavailable") return { kind: "unavailable", reason: result.issue || "拍速超限或触球窗口不可用" }
  if (result.status === "unresolved") return { kind: "unresolved", reason: result.issue || "未解出保留应有旋转的线路" }
  if (!result.valid) return { kind: "outOfBounds", reason: result.issue || "回球出界未上台" }
  if (requestedZone && result.zone !== requestedZone) {
    return { kind: "wrongZone", reason: `实际落在${zoneName(result.zone)}而非${zoneName(requestedZone)}` }
  }
  if (result.targetError >= targetTolerance) {
    return { kind: "targetError", reason: `落点偏差 ${(result.targetError * 100).toFixed(1)} cm 超出容差` }
  }
  const goalCheck = routeMeetsBounceGoal(shot, result)
  if (!goalCheck.ok) return { kind: "bounceGoalMismatch", reason: goalCheck.reason }
  return { kind: "none", reason: "" }
}

// Build full explainable multi-dimensional quality profile for one valid simulated return.
export function evaluateLineQuality(incoming, shot, result, hands, { positioning = null } = {}) {
  if (!result?.valid || !result.landing) return null
  const stroke = STROKES[shot.tech]
  const kind = stroke?.kind ?? "drive"
  const isHighLoop = kind === "loop" && stroke?.arc === "high"
  const bounceGoal = strokeBounceGoal(shot.tech)

  // 1. Placement & second-bounce decoupling
  const firstBounceZone = result.zone
  const firstBounceLength = zoneInfo(firstBounceZone)?.length ?? "long"
  const firstBounceDepthCm = Number((Math.abs(result.landing[1]) * 100).toFixed(1))
  const secondBounce = {
    staysOnTable: Boolean(result.short),
    exitEdge: result.exit?.edge ?? null,
    exitSideDirection: result.exit?.sideDirection ?? null,
    isHalfLong: isHalfLong(result),
    description: secondBounceDescription(result) || (result.short ? "二跳台内" : "二跳出台"),
  }
  const shallowAttackExit = firstBounceLength === "short" && !result.short && bounceGoal.id === "activeOffense"

  // 2. Geometric line type
  const geometry = classifyLineGeometry(result.origin, result.landing, result.actor, result.receiver, hands)

  // 3. Safety margins
  const netClearanceM = result.net?.clearance ?? null
  const sidelineMarginM = Math.max(0, COURT.halfWidth - Math.abs(result.landing[0]))
  const endlineMarginM = Math.max(0, COURT.halfLength - Math.abs(result.landing[1]))
  const minTableEdgeMarginM = Math.min(sidelineMarginM, endlineMarginM)

  const netRisk = netClearanceM == null ? "unknown"
    : netClearanceM < 0.018 ? "tight"
      : netClearanceM < 0.085 ? "low"
        : netClearanceM < 0.175 ? "moderate"
          : netClearanceM < 0.280 ? "high" : "popUp"
  const edgeRisk = minTableEdgeMarginM < 0.10 ? "tight" : minTableEdgeMarginM < 0.22 ? "moderate" : "safe"

  // 4. Kinematics — strictly separate launch speed, arrival horizontal speed, and inverse-solved racket speed!
  const v0 = result.points?.[0]?.v ?? result.provenance?.actual?.launchVelocity ?? null
  const launchSpeedMps = v0 ? Math.hypot(v0[0], v0[1], v0[2]) : null
  const arrivalHorizontalSpeedMps = result.pace ?? 0
  const racketSpeedMps = result.racketSpeed ?? null
  const flightTimeMs = Math.round((result.flightTime ?? 0) * 1000)
  const topspinRadS = result.top ?? 0
  const sidespinRadS = result.side ?? 0
  const totalSpinRadS = Math.hypot(topspinRadS, sidespinRadS)
  const solved = result.provenance?.solved
  const needsForwardHelp = solved?.addedNormal > Math.max(0, solved?.passiveNormal)
  // A soft block can still be legal, but this placement relies more on
  // racket motion than on rebound. Do not teach it as simply taking pace off.
  const softBlockNeedsDrive = kind === "softBlock" && needsForwardHelp
  const liftedDefense = ["knock", "chop"].includes(kind) && solved?.racketVelocity?.[2] >= 0
  const highRacketSpeedForSpin = racketSpeedMps != null && launchSpeedMps != null && racketSpeedMps > launchSpeedMps + 1.0

  // 5. Opponent contact height, playable window & attack comfort
  const apexHeightM = result.apex?.height ?? null
  const apexTimeMs = result.apex?.time != null ? Math.round(result.apex.time * 1000) : null
  const playableWindowMs = result.playableWindow
    ? [Math.round(result.playableWindow.start * 1000), Math.round(result.playableWindow.end * 1000)]
    : null
  const timeToOpponentApexMs = Math.round(((result.flightTime ?? 0) + (result.apex?.time ?? 0.14)) * 1000)

  // Pop-up severity: a short or soft return that pops high above net with weak spin is a severe tactical defect!
  // Intentional high-arc loops and defensive chops are excluded from the generic flat-pop-up flag.
  const intentionalHighArc = isHighLoop || kind === "chop"
  let popUpSeverity = "none"
  if (
    !intentionalHighArc && (
      (apexHeightM != null && apexHeightM >= 0.36 && Math.abs(topspinRadS) < 220) ||
      (netClearanceM != null && netClearanceM >= 0.28)
    )
  ) {
    popUpSeverity = "severe"
  } else if (
    !intentionalHighArc && (
      (apexHeightM != null && apexHeightM >= 0.27 && arrivalHorizontalSpeedMps < 3.4 && Math.abs(topspinRadS) < 180) ||
      (netClearanceM != null && netClearanceM >= 0.22)
    )
  ) {
    popUpSeverity = "moderate"
  }

  let opponentAttackComfort = "neutral"
  if (
    popUpSeverity === "severe" ||
    (!intentionalHighArc && apexHeightM != null && apexHeightM >= 0.32 && totalSpinRadS < 130)
  ) {
    opponentAttackComfort = "easyPunish"
  } else if (
    popUpSeverity === "moderate" ||
    (result.short && apexHeightM != null && apexHeightM >= 0.23 && totalSpinRadS < 150) ||
    (!result.short && topspinRadS > 120 && arrivalHorizontalSpeedMps < 4.3 && (netClearanceM ?? 0) >= 0.16 && (apexHeightM ?? 0) >= 0.24)
  ) {
    opponentAttackComfort = "comfortableAttack"
  } else if (
    (result.short && (apexHeightM ?? 0.2) < 0.18 && (netClearanceM ?? 0.1) < 0.085) ||
    (!result.short && arrivalHorizontalSpeedMps >= 5.2 && (apexHeightM ?? 0.2) < 0.22) ||
    (topspinRadS < -120 && (apexHeightM ?? 0.2) < 0.18 && endlineMarginM < 0.35) ||
    (shallowAttackExit && secondBounce.exitEdge === "side" && topspinRadS >= 180)
  ) {
    opponentAttackComfort = "pressured"
  }

  // 6. Own recovery (reusing R05 positioning when available)
  const recovery = {
    level: positioning?.recovery?.level ?? "low",
    exposedSide: positioning?.recovery?.exposedSide ?? "none",
    postBody: positioning?.recovery?.postBody ?? null,
    recoveryTimeAvailableMs: flightTimeMs,
  }

  // 7. Human-readable explainable diagnostic tags (no opaque composite score)
  const qualityFlags = []
  if (popUpSeverity === "severe") {
    qualityFlags.push(`能上台但严重冒高（过网 ${(netClearanceM * 100).toFixed(1)} cm、反弹 ${(apexHeightM * 100).toFixed(1)} cm），对手易直接抢攻或扣杀`)
  } else if (popUpSeverity === "moderate") {
    qualityFlags.push(`弧线偏高（过网 ${(netClearanceM * 100).toFixed(1)} cm、反弹 ${(apexHeightM * 100).toFixed(1)} cm），对手较易上手`)
  }
  if (opponentAttackComfort === "easyPunish" && popUpSeverity === "none") {
    qualityFlags.push("落台后弹得高、旋转又弱，容易被迎前抢攻")
  }
  if (liftedDefense) qualityFlags.push("这条模拟线路靠向上托球，与向下挥拍不符。试着提早触球或换落点")
  if (netRisk === "tight") {
    qualityFlags.push(`过网余量偏贴（${(netClearanceM * 100).toFixed(1)} cm），下网容错较小`)
  }
  if (edgeRisk === "tight") {
    qualityFlags.push(`落点贴近台边（余量 ${(minTableEdgeMarginM * 100).toFixed(1)} cm），偏角容错偏小`)
  }
  if (shallowAttackExit) {
    qualityFlags.push(`浅落点拉球（首落点距网 ${firstBounceDepthCm} cm），${secondBounce.description}`)
  }
  if (highRacketSpeedForSpin) {
    qualityFlags.push(`高拍速换旋转（反求拍速 ${racketSpeedMps.toFixed(1)} m/s > 出球速 ${launchSpeedMps.toFixed(1)} m/s，球慢不等于省力）`)
  }
  if (result.short && popUpSeverity !== "none") {
    qualityFlags.push("虽二跳台内但弧线偏高，短不等于质量高")
  }

  // Flag as poor quality ONLY for genuine severe pop-up or easy-punish defects (never penalizing a tight low short touch!).
  const isPoorQuality = liftedDefense || popUpSeverity === "severe" || opponentAttackComfort === "easyPunish"

  return {
    firstBounceZone,
    firstBounceLength,
    firstBounceDepthCm,
    secondBounce,
    bounceGoal,
    shallowAttackExit,
    geometry,
    margins: {
      netClearanceM: netClearanceM != null ? Number(netClearanceM.toFixed(4)) : null,
      netRisk,
      sidelineMarginM: Number(sidelineMarginM.toFixed(3)),
      endlineMarginM: Number(endlineMarginM.toFixed(3)),
      minTableEdgeMarginM: Number(minTableEdgeMarginM.toFixed(3)),
      edgeRisk,
    },
    kinematics: {
      racketSpeedMps: racketSpeedMps != null ? Number(racketSpeedMps.toFixed(2)) : null,
      launchSpeedMps: launchSpeedMps != null ? Number(launchSpeedMps.toFixed(2)) : null,
      arrivalHorizontalSpeedMps: Number(arrivalHorizontalSpeedMps.toFixed(2)),
      flightTimeMs,
      topspinRadS: Number(topspinRadS.toFixed(1)),
      sidespinRadS: Number(sidespinRadS.toFixed(1)),
      totalSpinRadS: Number(totalSpinRadS.toFixed(1)),
      spinLabel: spinDescription(result),
      highRacketSpeedForSpin,
      needsForwardHelp,
      softBlockNeedsDrive,
      liftedDefense,
    },
    opponentContact: {
      apexHeightM: apexHeightM != null ? Number(apexHeightM.toFixed(4)) : null,
      apexTimeMs,
      playableWindowMs,
      timeToOpponentApexMs,
      popUpSeverity,
      opponentAttackComfort,
    },
    recovery,
    qualityFlags,
    isPoorQuality,
    requiresPrecision: netRisk === "tight",
    executionCaveat: [
      softBlockNeedsDrive && "单靠卸力送不到这个点，仍要主动向前送。",
      netRisk === "tight" && "这条线贴网，稍压拍就可能下网。",
    ].filter(Boolean).join(" "),
    targetErrorM: Number((result.targetError ?? 0).toFixed(4)),
    provisional: true,
    calibrationStatus: LINE_QUALITY_PROVENANCE.calibrationStatus,
  }
}

// Lexicographic guardrail comparator for selecting the representative route of ONE technique
// among its tactically distinct candidate zones (avoids severe pop-ups & tight net clips without
// inventing an uncalibrated weighted sum, while respecting tactical intent among comparable routes).
export function compareRouteCandidates(a, b, preferredZone) {
  const qa = a.lineQuality
  const qb = b.lineQuality
  if (!qa || !qb) return 0

  // Rank actual contacts before comparing geometrical margins. A missed
  // window remains available for replay, not as a replacement for a live one.
  const missed = route => Number(route.positioning?.reachStatus === "missed")
  if (missed(a) !== missed(b)) return missed(a) - missed(b)
  // 1. Reject a poor tactical fit before comparing marginal differences.
  if (qa.isPoorQuality !== qb.isPoorQuality) return qa.isPoorQuality ? 1 : -1
  if (Boolean(a.conditional) !== Boolean(b.conditional)) return a.conditional ? 1 : -1
  const popRank = q => q.opponentContact.popUpSeverity === "severe" ? 2 : q.opponentContact.popUpSeverity === "moderate" ? 1 : 0
  if (popRank(qa) !== popRank(qb)) return popRank(qa) - popRank(qb)

  // 2. Avoid razor-thin net clearance (< 1.8 cm) when a cleaner arc exists
  const tightNetA = qa.margins.netRisk === "tight" ? 1 : 0
  const tightNetB = qb.margins.netRisk === "tight" ? 1 : 0
  if (tightNetA !== tightNetB) return tightNetA - tightNetB

  // 3. Avoid giving the opponent an easy-punish ball when a non-easy-punish line exists
  const easyA = qa.opponentContact.opponentAttackComfort === "easyPunish" ? 1 : 0
  const easyB = qb.opponentContact.opponentAttackComfort === "easyPunish" ? 1 : 0
  if (easyA !== easyB) return easyA - easyB

  // 4. A pairwise 4 cm dead band was non-transitive. Use the same observable
  // attack-comfort classes as the quality report and keep close choices tied.
  if (STROKES[a.tech]?.kind === "softBlock" && STROKES[b.tech]?.kind === "softBlock") {
    const comfortable = q => Number(q.opponentContact.opponentAttackComfort === "comfortableAttack")
    if (comfortable(qa) !== comfortable(qb)) return comfortable(qa) - comfortable(qb)
  }

  // 5. Among comparable clean routes, preserve the tactical preferred zone (e.g. diagonal / deep BH)
  if (preferredZone) {
    const prefA = a.zone === preferredZone ? 0 : 1
    const prefB = b.zone === preferredZone ? 0 : 1
    if (prefA !== prefB) return prefA - prefB
  }

  // 6. Otherwise prefer safer table edge margin & lower target error
  const edgeRank = q => q.margins.edgeRisk === "tight" ? 1 : 0
  if (edgeRank(qa) !== edgeRank(qb)) return edgeRank(qa) - edgeRank(qb)
  return (qa.targetErrorM ?? 0) - (qb.targetErrorM ?? 0)
}

// Build compact set of tactically distinct candidate zones for one stroke (never brute-forcing the whole table).
export function tacticalZonesForStroke(tech, preferredZone, { allPlacements = false, includeShallow = false } = {}) {
  const stroke = STROKES[tech]
  const kind = stroke?.kind
  const shortZones = ["mid-short", "bh-short", "fh-short"]
  const longZones = ["mid-long", "bh-long", "fh-long"]

  if (["short", "wipe", "antiBump"].includes(kind)) {
    return [...new Set([preferredZone, ...shortZones])]
  }
  if (kind === "softBlock") {
    // Soft block controls pace or placement; evaluate short lanes AND mid-long without forcing short!
    const base = [preferredZone, ...shortZones, "mid-long"]
    return allPlacements ? [...new Set([...base, ...longZones])] : [...new Set(base)]
  }
  if (["fhPush", "bhPush"].includes(tech)) {
    return [...new Set([preferredZone, ...longZones])]
  }
  if (allPlacements || includeShallow) {
    const first = preferredZone?.endsWith("-short") ? shortZones : longZones
    const second = preferredZone?.endsWith("-short") ? longZones : shortZones
    return [...new Set([preferredZone, ...first, ...second])]
  }
  const primary = preferredZone?.endsWith("-short") ? shortZones : longZones
  return [...new Set([preferredZone, ...primary])]
}

// Compare multiple target zones (or exact points) for the SAME ball and SAME stroke,
// reporting full explainable physical differences, failure reasons, solver timing, and next-board continuability.
export function compareRoutesForStroke(incoming, tech, targets, actor, hands, { optionsForFn, contactTime, previousShotOrOrigin, playerContext } = {}) {
  const started = performance.now()
  const routes = []
  let solveCalls = 0

  for (const spec of targets) {
    const shot = typeof spec === "string"
      ? { tech, zone: spec, ...(contactTime != null ? { contactTime } : {}) }
      : { tech, ...spec, ...(contactTime != null && spec.contactTime == null ? { contactTime } : {}) }
    const t0 = performance.now()
    const result = simulateReturn(incoming, shot, actor, hands)
    const solveMs = Number((performance.now() - t0).toFixed(2))
    solveCalls++

    const failure = classifyRouteFailure(shot, result, shot.zone)
    const usable = result?.valid && failure.kind === "none"
    let positioning = null
    if (result?.contactTime != null) {
      const fhSign = forehand(actor, hands)
      const st = sampleTrajectoryAt(incoming, result.contactTime, {
        clock: "bounce",
        travel: incoming.travel,
        receiverForehandSign: fhSign,
        court: COURT,
      })
      positioning = evaluateStrokePositioning(
        incoming, tech,
        { t: result.contactTime, tFromShot: st?.tFromShot, state: st },
        hands, previousShotOrOrigin, playerContext,
      )
    }
    const lineQuality = result?.valid ? evaluateLineQuality(incoming, shot, result, hands, { positioning }) : null
    const nextOptions = result?.valid && optionsForFn ? optionsForFn(result, hands) : []
    routes.push({
      requestedZone: shot.zone,
      requestedPoint: shot.point ?? null,
      valid: Boolean(result?.valid),
      usable: Boolean(usable),
      failure,
      solveMs,
      contactTime: result?.contactTime ?? null,
      lineQuality,
      nextBoardContinuable: nextOptions.length > 0,
      nextBoardTopOptions: nextOptions.slice(0, 3).map(o => ({ tech: o.tech, zone: o.zone, conditional: o.conditional })),
    })
  }

  return {
    tech,
    actor,
    solveCalls,
    totalSolveMs: Number((performance.now() - started).toFixed(2)),
    routes,
  }
}

// Compare high-arc loop vs forward loop on the SAME incoming ball, SAME side, and SAME target zone.
export function compareHighVsForwardLoop(incoming, side, zone, actor, hands, opts = {}) {
  const highTech = side === "fh" ? "fhHighUnder" : "bhHighUnder"
  const forwardTech = side === "fh" ? "fhRushUnder" : "bhRushUnder"
  const high = compareRoutesForStroke(incoming, highTech, [zone], actor, hands, opts)
  const forward = compareRoutesForStroke(incoming, forwardTech, [zone], actor, hands, opts)
  const hq = high.routes[0]?.lineQuality
  const fq = forward.routes[0]?.lineQuality

  const differences = hq && fq ? {
    netClearanceDiffCm: Number(((hq.margins.netClearanceM - fq.margins.netClearanceM) * 100).toFixed(1)),
    racketSpeedDiffMps: Number((hq.kinematics.racketSpeedMps - fq.kinematics.racketSpeedMps).toFixed(2)),
    launchSpeedDiffMps: Number((hq.kinematics.launchSpeedMps - fq.kinematics.launchSpeedMps).toFixed(2)),
    arrivalSpeedDiffMps: Number((hq.kinematics.arrivalHorizontalSpeedMps - fq.kinematics.arrivalHorizontalSpeedMps).toFixed(2)),
    flightTimeDiffMs: hq.kinematics.flightTimeMs - fq.kinematics.flightTimeMs,
    topspinDiffRadS: Number((hq.kinematics.topspinRadS - fq.kinematics.topspinRadS).toFixed(1)),
    opponentApexDiffCm: Number(((hq.opponentContact.apexHeightM - fq.opponentContact.apexHeightM) * 100).toFixed(1)),
    timeToOpponentApexDiffMs: hq.opponentContact.timeToOpponentApexMs - fq.opponentContact.timeToOpponentApexMs,
    contactTimeDiffMs: Math.round(((high.routes[0].contactTime ?? 0) - (forward.routes[0].contactTime ?? 0)) * 1000),
    highMoreRacketSpeedDespiteSlowerBall: hq.kinematics.racketSpeedMps > fq.kinematics.racketSpeedMps && hq.kinematics.launchSpeedMps < fq.kinematics.launchSpeedMps,
  } : null

  return {
    side,
    zone,
    high: high.routes[0],
    forward: forward.routes[0],
    differences,
    totalSolveMs: Number((high.totalSolveMs + forward.totalSolveMs).toFixed(2)),
  }
}

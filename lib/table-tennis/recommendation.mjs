// Match & training recommendation engine (R08).
// Operates strictly on fixed upstream feasible candidates (never injecting missing candidates via
// hardcoded bonuses), evaluates 3 sequential gates (trajectory legality -> player feasibility ->
// purpose/mode worthiness), replaces the single 17 cm apex cliff with smooth multi-factor
// underspin loop assessment (high-arc / spinny / forward / light-brush / quick-rush), distinguishes
// open-up / pressure / finish opportunities, avoids double-counting ball speed or flight time,
// supports preferred / tied / conditional / undetermined statuses, and generates synchronized
// 4-part actionable advice ("何时做什么、落到哪里、为什么、下一板防什么") for suggestions,
// manual placement edits, and rally continuations alike.

import { STROKES, strokeLane } from "./catalog.mjs"
import { COURT } from "./physics.mjs"
import { shotTeaching } from "./coaching.mjs"
import { evaluateLineQuality } from "./line-quality.mjs"

export const RECOMMENDATION_PROVENANCE = {
  calibrationStatus: "provisionalUnvalidated",
  note: "比赛与训练优先次序、高吊/加转/前冲/轻挂/抢冲权衡及机会球分级均为教学暂定规则，尚未经真人对抗或专业教练盲评校准，不代表真实胜率或固定使用比例。",
  modes: ["match", "training", "feasibleOnly"],
  statuses: ["preferred", "tied", "conditional", "undetermined"],
}

const OPPORTUNITY_LABELS = {
  finish: "可以终结",
  pressure: "可以施压",
  openUp: "可以起板",
  control: "控制过渡",
  defend: "防守救球",
}

const STATUS_LABELS = {
  preferred: "首选（暂定）",
  tied: "并列可选（暂定）",
  conditional: "满足条件才推荐",
  undetermined: "目前无法判断",
  feasible: "可行方案（未排序对照）",
}

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x))
const isUnderLoop = tech => ["fhHighUnder", "bhHighUnder", "fhRushUnder", "bhRushUnder", "pivotHigh", "pivotRush"].includes(tech)

// Classify opportunity level (open-up / pressure / finish / control / defend) from actual contact,
// spin, positioning, and line quality — never from technique name alone.
export function classifyOpportunity(incoming, tech, { contactState, positioning, lineQuality, clearanceStatus } = {}) {
  const stroke = STROKES[tech]
  const kind = stroke?.kind ?? "drive"
  const contactZ = contactState?.centerHeight ?? contactState?.p?.[2] ?? incoming?.apex?.height ?? 0.16
  const top = contactState?.top ?? incoming?.top ?? 0
  const side = contactState?.side ?? incoming?.side ?? 0
  const combinedSpin = Math.hypot(top, side)
  const strongSide = Math.abs(side) >= 190
  const reachable = !positioning || positioning.reachStatus === "reachable"
  const ampleSpace = !positioning || positioning.frontSpaceStatus === "ample"
  const clearPath = clearanceStatus !== "unconfirmed"
  const oppComfort = lineQuality?.opponentContact?.opponentAttackComfort ?? "neutral"

  // Finish: high weak-spin ball with clean reach/space, or clear finishing strike/counter on slow high arc.
  if (
    ["hit", "pipHit", "antiHit"].includes(kind) &&
    contactZ >= COURT.net + 0.045 && !strongSide && combinedSpin < 190 && reachable && ampleSpace && clearPath && !lineQuality?.isPoorQuality
  ) {
    return { type: "finish", label: OPPORTUNITY_LABELS.finish }
  }
  if (
    kind === "counter" && contactZ >= COURT.net + 0.05 && !strongSide && !lineQuality?.isPoorQuality &&
    (contactState?.horizontalSpeed ?? incoming?.pace ?? 0) < 5.5 && reachable && ampleSpace && clearPath && oppComfort === "pressured"
  ) {
    return { type: "finish", label: OPPORTUNITY_LABELS.finish }
  }
  if (
    stroke?.arc === "forward" && contactZ >= COURT.net + 0.06 &&
    Math.abs(top) < 120 && combinedSpin < 190 && !strongSide && reachable && ampleSpace && clearPath && !lineQuality?.isPoorQuality
  ) {
    return { type: "finish", label: OPPORTUNITY_LABELS.finish }
  }

  // Pressure: forward rush, active topspin loop/rip/counter, fast deep push, aggressive flick/banana, fast drive.
  if (
    stroke?.arc === "forward" ||
    ["rip", "counter", "drive", "flick", "pipPush", "punchBlock"].includes(kind) ||
    ["fhPush", "bhPush", "fhFlatPush", "bhFlatPush", "bhPenhold"].includes(tech) ||
    (kind === "loop" && !isUnderLoop(tech))
  ) {
    // Low/heavy-spin flick or cramped counter downgrades from pressure to openUp
    if (kind === "flick" && (strongSide || contactZ < COURT.net || Math.abs(top) >= 180)) {
      return { type: "openUp", label: OPPORTUNITY_LABELS.openUp }
    }
    if (!reachable || !ampleSpace || !clearPath) {
      return { type: "openUp", label: OPPORTUNITY_LABELS.openUp }
    }
    return { type: "pressure", label: OPPORTUNITY_LABELS.pressure }
  }

  // Open-up: spinny/high underspin loops, pips lifts, anti brush
  if (["loop", "antiBrush", "scrape", "hit", "pipHit", "antiHit", "antiLift"].includes(kind)) {
    return { type: "openUp", label: OPPORTUNITY_LABELS.openUp }
  }

  // Defend: block, softBlock, chop, cut, knock
  if (["block", "softBlock", "chop", "cut", "knock"].includes(kind)) {
    return { type: "defend", label: OPPORTUNITY_LABELS.defend }
  }

  return { type: "control", label: OPPORTUNITY_LABELS.control }
}

// Smooth, multi-factor underspin loop assessment (NO single 17cm apex cutoff, NO fixed ratio!).
// Evaluates actual contact height, separate backspin & sidespin components, incoming pace/momentum,
// swing-path clearance, body/elbow support, and opponent guard/comfort to compare:
//   高吊／加转 (high/spinny) vs 轻挂 (compact light-brush) vs 前冲 (forward) vs 抢冲 (early quick-rush).
export function evaluateUnderspinLoopFit(incoming, tech, { contactState, positioning, lineQuality, clearanceStatus, contactRegime, playerContext } = {}) {
  const stroke = STROKES[tech]
  if (!stroke || !isUnderLoop(tech)) return null

  const isForward = stroke.arc === "forward"
  const contactZ = contactState?.centerHeight ?? contactState?.p?.[2] ?? incoming?.apex?.height ?? 0.15
  const bottomZ = contactState?.bottomHeight ?? (contactZ - COURT.radius)
  const phase = contactState?.verticalPhase ?? "falling"
  const backspinMag = Math.max(0, -(contactState?.top ?? incoming?.top ?? 0))
  const sidespinMag = Math.abs(contactState?.side ?? incoming?.side ?? 0)
  const pace = contactState?.horizontalSpeed ?? incoming?.pace ?? 4.2
  const nearSideExit = incoming?.exit?.edge === "side" && Math.abs(incoming.exit.p[1]) < 0.65 * COURT.halfLength

  const reachStatus = positioning?.reachStatus ?? "reachable"
  const frontSpace = positioning?.frontSpaceStatus ?? "ample"
  const elbowJam = positioning?.bodyRelativeSide?.zone === "jammedElbow"
  const jammedOrCrowded = elbowJam || frontSpace === "cramped" || reachStatus === "missed" || pace >= 5.6
  const tightClearance = clearanceStatus === "unconfirmed" || contactRegime === "edge" || bottomZ < 0.015

  // Smooth continuous advantage index for forward rush (+1 favors forward/rush, -1 favors spinny/high/light-brush).
  // Every term is smooth/continuous around real physical quantities — zero single-apex step cliffs!
  const heightFactor = clamp((contactZ - 0.140) / 0.052, -0.80, 0.75)           // smooth around ~14.0cm contact
  const backspinFactor = clamp((155 - backspinMag) / 105, -0.70, 0.65)          // light (<115) -> +, heavy (>210) -> -
  const sidespinPenalty = sidespinMag >= 150 ? -clamp((sidespinMag - 150) / 110, 0, 0.55) : 0
  const spacePenalty = jammedOrCrowded ? -0.55 : frontSpace === "tight" ? -0.22 : 0
  const clearancePenalty = tightClearance ? -0.45 : nearSideExit ? -0.25 : 0
  const supportBonus = reachStatus === "reachable" && frontSpace === "ample" && !tightClearance && contactZ >= 0.130 ? 0.10 : 0
  // Opponent standing close waiting to counter slow high arcs nudges toward forward when feasible.
  const oppGuardBonus = playerContext?.opponentStyle === "closeCounter" && !jammedOrCrowded && !tightClearance ? 0.18 : 0

  const forwardAdvantage = clamp(
    heightFactor * 0.45 +
    backspinFactor * 0.50 +
    sidespinPenalty +
    spacePenalty +
    clearancePenalty +
    supportBonus +
    oppGuardBonus,
    -1,
    1,
  )

  // Determine natural execution style tag (轻挂 / 抢冲 / 前冲 / 加转拉 / 高吊)
  let executionStyle = isForward ? "前冲" : "加转拉"
  if (isForward) {
    if ((phase === "rising" || phase === "apex") && contactZ >= 0.155 && !jammedOrCrowded) {
      executionStyle = "抢冲"
    } else {
      executionStyle = "前冲"
    }
  } else {
    if (tightClearance || jammedOrCrowded || nearSideExit) {
      executionStyle = "轻挂"
    } else if (backspinMag >= 200 || contactZ < 0.13) {
      executionStyle = "高吊／加转"
    } else {
      executionStyle = "加转拉"
    }
  }

  // Genuine physical/biomechanical condition for forward rush (NOT a single 17 cm apex cliff!):
  // Only mark forward rush conditional when there is a concrete physical or biomechanical constraint.
  const forwardConditions = []
  if (bottomZ < 0.015) forwardConditions.push("球比较低，多往上摩擦，先保证过网。")
  if (jammedOrCrowded) {
    forwardConditions.push(elbowJam
      ? "球顶到持拍肘了，先让开身体。来不及让位，就缩小动作轻挂一板。"
      : "这球有点顶，前冲不好发力，可以轻挂或拉加转。")
  }
  if (sidespinMag >= 190) {
    forwardConditions.push("侧旋比较强，先调好拍形，别把落点压得太靠边。")
  }
  if (backspinMag >= 210 && contactZ < 0.145) {
    forwardConditions.push("球低、下旋重，拉加转更稳。要前冲，得加快挥拍，多往上摩擦。")
  }
  if (tightClearance || nearSideExit) {
    forwardConditions.push("靠近台边，引拍空间小，缩短动作轻挂更稳。")
  }

  // Heavy backspin when HIGH (重下旋但稍高): explicitly note BOTH forward rush (with friction) & spinny loop are viable!
  const heavyHighCoequal = backspinMag >= 190 && contactZ >= 0.16 && !jammedOrCrowded && !tightClearance && sidespinMag < 190

  // Smooth preference band: [-0.24, +0.24] is a genuine TIE zone (no artificial millimeter flip!).
  // Below-13cm low contact cannot claim sole unconditional forward preference over high-arc loop.
  let pairPreference = "tied"
  if (heavyHighCoequal) {
    pairPreference = "tied"
  } else if (forwardAdvantage >= 0.24 && forwardConditions.length === 0 && contactZ >= 0.130) {
    pairPreference = "forward"
  } else if (forwardAdvantage <= -0.24 || forwardConditions.length > 0) {
    pairPreference = "high"
  }

  return {
    isForward,
    executionStyle,
    contactHeightCm: Number((contactZ * 100).toFixed(1)),
    backspinRadS: Number(backspinMag.toFixed(1)),
    sidespinRadS: Number(sidespinMag.toFixed(1)),
    forwardAdvantage: Number(forwardAdvantage.toFixed(3)),
    pairPreference,
    heavyHighCoequal,
    jammedOrCrowded,
    tightClearance,
    forwardConditions,
  }
}

// Compute 6 non-redundant evaluation dimensions (NEVER double-counting speed or flight time!).
function nonRedundantDimensions(option, incoming, mode) {
  const q = option.lineQuality
  const pos = option.positioning
  const clear = option.clearanceStatus

  // 1. Execution safety (error cost: clearance + reachability + net/edge margin)
  let safety = 0
  if (clear === "unconfirmed") safety -= 0.45
  if (pos?.reachStatus === "missed") safety -= 1.2
  else if (pos?.reachStatus === "insufficientInfo") safety -= 0.45
  else if (pos?.reachStatus === "conditional") safety -= 0.30
  if (pos?.frontSpaceStatus === "cramped") safety -= 0.35
  else if (pos?.frontSpaceStatus === "tight") safety -= 0.12
  if (q?.margins?.netRisk === "tight") safety -= 0.25
  if (q?.opponentContact?.popUpSeverity === "severe") safety -= 0.70
  else if (q?.opponentContact?.popUpSeverity === "moderate") safety -= 0.20

  // 2. Offensive quality (spin + opponent bounce awkwardness — does NOT reuse flightTime!)
  let quality = 0
  const comfort = q?.opponentContact?.opponentAttackComfort
  if (comfort === "pressured") quality += 0.35
  else if (comfort === "comfortableAttack") quality -= 0.15
  else if (comfort === "easyPunish") quality -= 0.60
  if (q?.shallowAttackExit && q.secondBounce?.exitEdge === "side") quality += 0.15

  // 3. Opponent preparation time pressure (counted ONCE here via timeToOpponentApexMs only!)
  const oppTimeMs = q?.opponentContact?.timeToOpponentApexMs ?? 520
  const timePressure = clamp((540 - oppTimeMs) / 260, -0.30, 0.35)

  // 4. Placement risk (edge margin only — separate from net margin)
  const edgeRisk = q?.margins?.edgeRisk === "tight" ? -0.18 : q?.margins?.edgeRisk === "moderate" ? -0.05 : 0.05

  // 5. Own recovery burden (from R05)
  const recLevel = pos?.recovery?.level ?? "low"
  const recovery = recLevel === "high" ? -0.22 : recLevel === "moderate" ? -0.08 : 0.08

  // 6. Mode-specific repeatability vs training value
  const stroke = STROKES[option.tech]
  const isAdvancedTraining = option.tech === "banana" && (incoming?.contactLane ?? incoming?.lane) === "fh"
    || option.tech.startsWith("pivot")
    || (stroke?.arc === "forward" && option.conditional)
    || ["bhSideCut", "bhSideBrush", "bhTurnFlip"].includes(option.tech)
  const modeFit = mode === "training"
    ? (isAdvancedTraining ? 0.35 : 0)
    : (isAdvancedTraining ? -0.18 : 0.06)

  return {
    executionSafety: Number(safety.toFixed(3)),
    offensiveQuality: Number(quality.toFixed(3)),
    opponentTimePressure: Number(timePressure.toFixed(3)),
    placementRisk: Number(edgeRisk.toFixed(3)),
    ownRecovery: Number(recovery.toFixed(3)),
    modeFit: Number(modeFit.toFixed(3)),
    isAdvancedTraining,
  }
}

// Build synchronized 4-part actionable advice ("何时做什么、落到哪里、为什么、下一板防什么")
// directly from actual incoming state + actual simulated return result (shared by suggestions,
// manual placement edits, and continuation boards!).
export function explainShotChoice(incoming, shot, result, hands, {
  assessment = null,
  positioning = null,
  lineQuality = null,
  loopFit = null,
  opportunity = null,
  mode = "match",
  recommendationStatus = null,
  nextContactTime,
  plannedReply,
} = {}) {
  const tech = shot?.tech
  const stroke = STROKES[tech]
  if (!stroke) return null

  const q = lineQuality ?? (result?.valid ? evaluateLineQuality(incoming, shot, result, hands, { positioning }) : null)
  const contactState = assessment?.contactState ?? shot.contactState ?? assessment?.contactEval?.best?.state ?? null
  const opp = opportunity ?? classifyOpportunity(incoming, tech, {
    contactState,
    positioning,
    lineQuality: q,
    clearanceStatus: assessment?.clearanceStatus,
  })
  const lf = loopFit ?? (isUnderLoop(tech) ? evaluateUnderspinLoopFit(incoming, tech, {
    contactState,
    positioning,
    lineQuality: q,
    clearanceStatus: assessment?.clearanceStatus,
    contactRegime: assessment?.contactRegime,
  }) : null)

  const reply = plannedReply && {
    ...plannedReply,
    quality: evaluateLineQuality(result, plannedReply.step, plannedReply.result, hands, {
      positioning: plannedReply.assessment.positioning,
    }),
  }
  const teaching = shotTeaching(incoming, shot, result, hands, {
    assessment, positioning, q, contactState, fit: lf, mode, nextContactTime, plannedReply: reply,
  })
  return {
    ...teaching,
    opportunityType: opp.type,
    opportunityLabel: opp.label,
    executionStyle: lf?.executionStyle ?? null,
    recommendationStatus: recommendationStatus ?? null,
    statusLabel: recommendationStatus ? STATUS_LABELS[recommendationStatus] : null,
  }
}

// Reorder and annotate fixed upstream feasible options for match, training, or feasibleOnly mode.
// Strictly preserves the exact upstream candidate set (never adds or deletes candidates!).
export function applyRecommendationPolicy(options, incoming, hands, {
  mode = "match",
  playerContext = null,
  tDecisionFromShot = null,
} = {}) {
  if (!options?.length) return options
  const effectiveMode = RECOMMENDATION_PROVENANCE.modes.includes(mode) ? mode : "match"

  // Step 1: Enrich each candidate with opportunityType, underspin loop fit, and non-redundant dimensions.
  const enriched = options.map((opt, idx) => {
    const opportunity = classifyOpportunity(incoming, opt.tech, {
      contactState: opt.contactState,
      positioning: opt.positioning,
      lineQuality: opt.lineQuality,
      clearanceStatus: opt.clearanceStatus,
    })
    const loopFit = evaluateUnderspinLoopFit(incoming, opt.tech, {
      contactState: opt.contactState,
      positioning: opt.positioning,
      lineQuality: opt.lineQuality,
      clearanceStatus: opt.clearanceStatus,
      contactRegime: opt.contactRegime,
      playerContext,
    })
    const dimensions = nonRedundantDimensions(opt, incoming, effectiveMode)

    // In training mode, developmental conditional strokes keep their condition text but get a training note.
    let trainingNote = ""
    if (effectiveMode === "training" && dimensions.isAdvancedTraining) {
      trainingNote = "先用定点或半随机练习找准触球点，练好还原，再在比赛里用。"
    }
    return {
      ...opt,
      _origIndex: idx,
      opportunityType: opportunity.type,
      opportunityLabel: opportunity.label,
      loopFit,
      evaluationFactors: dimensions,
      trainingNote,
      provisionalPriority: true,
    }
  })

  // Baseline comparison mode: keep exact feasible set and conditions WITHOUT priority ordering!
  if (effectiveMode === "feasibleOnly") {
    return enriched.map(({ _origIndex, _simResult, ...opt }) => {
      const status = opt.positioning?.reachStatus === "insufficientInfo"
        ? "undetermined"
        : opt.conditional ? "conditional" : "feasible"
      const advice = explainShotChoice(incoming, opt, _simResult ?? null, hands, {
        assessment: { contactRegime: opt.contactRegime, clearanceStatus: opt.clearanceStatus, conditional: opt.conditional },
        positioning: opt.positioning,
        lineQuality: opt.lineQuality,
        loopFit: opt.loopFit,
        opportunity: { type: opt.opportunityType, label: opt.opportunityLabel },
        mode: effectiveMode,
        recommendationStatus: status,
      })
      return {
        ...opt,
        priority: false,
        tied: false,
        recommendationStatus: status,
        statusLabel: STATUS_LABELS[status],
        structuredAdvice: advice,
      }
    })
  }

  // Step 2: Reconcile same-side HighUnder vs RushUnder pairs using smooth multi-factor loopFit
  // (replacing the legacy 17 cm apex cliff!) and compute a strictly transitive total-order score
  // from nonRedundantDimensions + loopFit + upstream tactical anchor.
  const loopTies = new Map()
  for (const side of ["fh", "bh", "pivot"]) {
    const highId = side === "pivot" ? "pivotHigh" : side + "HighUnder"
    const rushId = side === "pivot" ? "pivotRush" : side + "RushUnder"
    const hi = enriched.find(o => o.tech === highId)
    const ru = enriched.find(o => o.tech === rushId)
    if (!hi?.loopFit || !ru?.loopFit) continue

    // A later, lower high-arc contact does not disqualify an earlier rush.
    // A tie, however, needs two genuinely playable alternatives.
    const ready = o => !o.conditional && !o.lineQuality?.isPoorQuality &&
      o.positioning?.reachStatus === "reachable" && o.decisionTimeline?.liveStatus !== "replayOnlyMissed"
    let pref = ru.loopFit.pairPreference
    if (ready(hi) !== ready(ru)) pref = ready(hi) ? "high" : "forward"
    if (pref === "tied" && ready(hi) && ready(ru)) {
      const limited = o => o.loopFit.jammedOrCrowded || o.loopFit.tightClearance ||
        o.lineQuality?.margins?.netRisk === "tight"
      if (limited(hi) !== limited(ru)) pref = limited(hi) ? "forward" : "high"
    }
    // Align same-side pair's upstream anchor cleanly without causing non-transitive sort cycles
    // or crowding out the opposite wing on middle-lane balls!
    const sharedAnchor = Math.min(hi._origIndex, ru._origIndex)
    if (pref === "forward") {
      ru._tacticalAnchor = sharedAnchor
      hi._tacticalAnchor = sharedAnchor + 1.5
      ru._loopBonus = 0.24
      hi._loopBonus = 0
    } else if (pref === "high") {
      hi._tacticalAnchor = sharedAnchor
      ru._tacticalAnchor = sharedAnchor + 1.5
      hi._loopBonus = 0.24
      ru._loopBonus = 0
    } else {
      // On two supported lines use net margin for display order. Leave room
      // for the other wing on a middle ball. Keep the existing pair prior.
      const lowMargin = hi.lineQuality?.margins?.netClearanceM < ru.lineQuality?.margins?.netClearanceM
      const [first, second] = lowMargin ? [ru, hi] : [hi, ru]
      first._tacticalAnchor = sharedAnchor
      second._tacticalAnchor = (incoming?.lane === "mid" || incoming?.contactLane === "mid") ? sharedAnchor + 1.2 : sharedAnchor
      first._loopBonus = 0.20
      second._loopBonus = 0.08
      if (ready(hi) && ready(ru)) {
        loopTies.set(hi, ru)
        loopTies.set(ru, hi)
      }
    }
  }

  // On a manageable ball clearly leaving the table, the early table
  // controls were enumerated first to cover that window. Do not read
  // enumeration order as a match preference over a well-supported opener.
  // Compare on the same prior, then let margins, pressure and recovery decide.
  // This never changes feasibleOnly or opponent branch order.
  for (const o of enriched) {
    const c = o.facts?.incoming
    if (!c || incoming.short || c.halfLong || c.nearSideExit || c.rushed ||
        c.spin !== "neutral" || c.combinedSpin >= 190 || o.conditional ||
        o.positioning?.reachStatus !== "reachable" || o.positioning.frontSpaceStatus !== "ample" ||
        // "edge" also covers a ball already clear of the table by up
        // to 14 cm. Require actual ball and swing clearance at this time.
        !(o.contactRegime === "offTable" || o.contactRegime === "edge" &&
          o.contactState?.overTableBody === false && o.clearanceStatus === "clear") ||
        o.lineQuality?.isPoorQuality ||
        !["loop", "rip", "hit"].includes(STROKES[o.tech]?.kind)) continue
    const early = enriched.find(other => other.contactRegime === "inTable" &&
      strokeLane(other.tech) === strokeLane(o.tech) && ["short", "push", "flatPush"].includes(STROKES[other.tech]?.kind))
    if (early) o._tacticalAnchor = Math.min(o._origIndex, early._origIndex)
  }

  // Step 3: Build a strictly transitive scalar sort tuple per option!
  // Integrates all 6 nonRedundantDimensions (executionSafety, offensiveQuality, opponentTimePressure,
  // placementRisk, ownRecovery, modeFit) + loopFit preference + gentle upstream tactical anchor.
  const missedInPlayOrder = o => o.decisionTimeline?.liveStatus === "replayOnlyMissed" ? 1 : 0
  const reachOrder = o => {
    const st = o.positioning?.reachStatus
    if (st === "missed") return 2
    if (st === "conditional" || st === "insufficientInfo") return 1
    return 0
  }
  const conditionalOrder = o => {
    if (effectiveMode === "training" && o.evaluationFactors.isAdvancedTraining && o.positioning?.reachStatus === "reachable" && o.clearanceStatus !== "unconfirmed") {
      return 0
    }
    return Number(o.conditional)
  }

  const dimensionScore = d =>
    d.executionSafety * 0.55 +
    d.offensiveQuality * 0.35 +
    d.opponentTimePressure * 0.20 +
    d.placementRisk * 0.25 +
    d.ownRecovery * 0.30 +
    d.modeFit * 0.45

  for (const o of enriched) {
    const d = o.evaluationFactors
    const partner = loopTies.get(o)
    // A tied pair competes with other options on both lines' quality.
    // Pressure on one line cannot silently undo the declared display order.
    const dimScore = partner ? (dimensionScore(d) + dimensionScore(partner.evaluationFactors)) / 2 : dimensionScore(d)
    const anchor = o._tacticalAnchor ?? o._origIndex
    // Gentle upstream anchor preserves established tactical ordering (e.g. control vs attack defaults,
    // chopper preference, body-side preference) while nonRedundantDimensions & loopBonus actively break
    // close ties and demote risky/high-pop-up/high-recovery options transitively.
    const anchorTerm = -anchor * 0.14
    o._rankKey = {
      missed: missedInPlayOrder(o),
      reach: reachOrder(o),
      poor: Number(Boolean(o.lineQuality?.isPoorQuality)),
      cond: conditionalOrder(o),
      trainAdv: effectiveMode === "training" ? Number(!d.isAdvancedTraining) : 0,
      crossBanana: (incoming?.contactLane ?? incoming?.lane) === "fh" && effectiveMode === "match"
        ? Number(o.tech === "banana")
        : 0,
      score: Number((dimScore + (o._loopBonus ?? 0) + anchorTerm).toFixed(6)),
      orig: o._origIndex,
    }
  }

  // Strictly transitive lexicographic comparator on precomputed _rankKey tuples!
  enriched.sort((a, b) =>
    a._rankKey.missed - b._rankKey.missed ||
    a._rankKey.reach - b._rankKey.reach ||
    a._rankKey.poor - b._rankKey.poor ||
    a._rankKey.cond - b._rankKey.cond ||
    a._rankKey.trainAdv - b._rankKey.trainAdv ||
    a._rankKey.crossBanana - b._rankKey.crossBanana ||
    b._rankKey.score - a._rankKey.score ||
    a._rankKey.orig - b._rankKey.orig
  )

  // Step 4: Assign recommendationStatus (preferred / tied / conditional / undetermined) & priority flag.
  const top = enriched[0]
  const second = enriched[1]
  const topBlocked = Boolean(
    top.conditional || top.lineQuality?.isPoorQuality ||
    top.decisionTimeline?.liveStatus === "replayOnlyMissed" ||
    top.positioning?.reachStatus === "missed" ||
    top.positioning?.reachStatus === "insufficientInfo"
  )

  // A same-side tie may straddle another option. Label both partners:
  // 1) Same-side HighUnder & RushUnder in transition band or heavy-high coequal;
  // 2) Middle-lane FH & BH both reachable when player stance is unknown and ball is genuinely near center.
  const topLoopTie = !topBlocked && loopTies.has(top)
  const midBallCentered = Math.abs(top.positioning?.ballFrame?.fhX ?? 0) <= 0.18
  const topTwoMidUnknownTie = Boolean(
    !topBlocked && second && !second.conditional &&
    (incoming?.lane === "mid" || incoming?.contactLane === "mid") &&
    !playerContext?.stance &&
    strokeLane(top.tech) !== strokeLane(second.tech) &&
    STROKES[top.tech]?.kind === STROKES[second.tech]?.kind &&
    (top.positioning?.bodyRelativeSide?.zone === "jammedElbow" || (midBallCentered && Math.abs(top._rankKey.score - second._rankKey.score) <= 0.22))
  )
  const isTopTied = topLoopTie || topTwoMidUnknownTie

  return enriched.map(({ _origIndex, _tacticalAnchor, _loopBonus, _simResult, _rankKey, ...opt }, i) => {
    let status = "conditional"
    let priority = false
    let tied = false

    if (opt.decisionTimeline?.liveStatus === "replayOnlyMissed" || opt.positioning?.reachStatus === "missed") {
      status = "conditional"
    } else if (opt.positioning?.reachStatus === "insufficientInfo") {
      status = "undetermined"
    } else if (opt.conditional) {
      status = "conditional"
    } else if (i === 0 && !topBlocked) {
      if (isTopTied) {
        status = "tied"
        tied = true
        priority = false
      } else {
        status = "preferred"
        priority = true
      }
    } else if ((i === 1 && topTwoMidUnknownTie) || loopTies.has(enriched[i])) {
      status = "tied"
      tied = true
    } else {
      status = "feasible"
    }

    const advice = explainShotChoice(incoming, opt, _simResult ?? null, hands, {
      assessment: { contactRegime: opt.contactRegime, clearanceStatus: opt.clearanceStatus, conditional: opt.conditional },
      positioning: opt.positioning,
      lineQuality: opt.lineQuality,
      loopFit: opt.loopFit,
      opportunity: { type: opt.opportunityType, label: opt.opportunityLabel },
      mode: effectiveMode,
      recommendationStatus: status,
    })

    return {
      ...opt,
      priority,
      tied,
      recommendationMode: effectiveMode,
      recommendationStatus: status,
      statusLabel: STATUS_LABELS[status] ?? status,
      structuredAdvice: advice,
      // Keep option.reason informative & synchronized with actual chosen zone and conditions!
      reason: advice?.summary || opt.reason,
    }
  })
}

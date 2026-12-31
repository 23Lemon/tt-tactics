// Opponent prediction and review decoupling (R09).
// Explicitly separates:
//   1. Shared public physics/contact/positioning/line-quality evaluation
//   2. My-side match/training recommendation (recommendation.mjs)
//   3. Opponent-specific prediction & observation layers (manualFilter / personalHabits / actualObservations)
// Answers three distinct questions without conflating them:
//   - 对手最常做什么 (mostCommon — strictly from actual observations, never fabricated or copied from me's #1)
//   - 漏防哪一路代价最大 (highestCostIfUnprepared — physical cost to me if caught unprepared/rushing)
//   - 自己应该怎么接 (myRecommendation — via recommendation.mjs when actor === "me")

import { STROKES, defaultStepCount, normalizeContactTime, shotActor, strokeEffort, strokeFace, strokeMeta, validateSteps, zoneName } from "./catalog.mjs"
import { classifyLineGeometry } from "./line-quality.mjs"
import { spinReadingCue } from "./coaching.mjs"
import { contactAt, simulateReturn, simulateServe } from "./physics.mjs"
import { receiveGroups, receiveSelection } from "./repertoire.mjs"
import { assessReviewTransferability, openingObservations } from "./round-review.mjs"

export const PUBLIC_VS_OPPONENT_BOUNDARY = {
  sharedPublicLayers: [
    "trajectory.mjs / physics.mjs（三维轨迹、二跳与台外投影、碰撞净空）",
    "contact-windows.mjs（台上/台边/台外多时段触球窗口与台角净空）",
    "positioning.mjs（身体中线、持拍肘、移动与到位假设）",
    "line-quality.mjs（首落点与二跳解耦、三维斜直线、过网/边线余量与对手上手舒适度）",
    "catalog.mjs / rubbers.mjs（动作分类、胶面适用性与合法性校验）",
  ],
  mySideOnlyLayers: [
    "recommendation.mjs（我方比赛/训练模式、可重复性权衡、起板/施压/终结分级与四段式推荐理由）",
  ],
  opponentSpecificLayers: [
    "opponent-prediction.mjs（手动候选筛选、个人常用记录与实测观察三层隔离；漏防代价排序；无样本时仅给主要备战方向与高威胁变化）",
    "round-review.mjs（实测发球落点核对归因、按动作/单组合/方向分开汇总、小样本分母与跨对手/换手/换胶迁移检查）",
  ],
  isolationGuarantees: [
    "对手候选池固定来自上游物理可行解（mode: 'feasibleOnly'），绝不直接把我方比赛推荐第一项当作对手最可能的接法。",
    "手动筛选（preferences）、主观个人习惯（opponentHabits）与实战观察（openingObservations）在数据结构与输出中严格分列。",
    "无实战记录时 mostCommon 保持为 null，只列出值得准备的主要方向与高威胁变化。",
    "2×2 连续多分支推演仅作备战分支预案，不把各板首项串接解释为整段比赛预测。",
  ],
}

export const OPPONENT_PREDICTION_PROVENANCE = {
  calibrationStatus: "provisionalUnvalidated",
  note: "漏防分级假设已读对旋转，根据来球、仓促应对时间和移动空间估计。误读旋转另作提醒。无实战样本时不估计出手频率。",
}

function summarizeManualFilter(preferences, incoming) {
  const applies = Boolean(incoming?.isServe && incoming?.receiver === "opponent")
  if (!applies) {
    return {
      appliesToThisBoard: false,
      mode: "notApplicable",
      activeGroupCount: receiveGroups.length,
      selectedGroups: [],
      note: "手动「对手常用解法」仅作用于对手接我方发球的第二板。",
    }
  }
  if (!preferences?.length) {
    return {
      appliesToThisBoard: true,
      mode: "all",
      activeGroupCount: receiveGroups.length,
      selectedGroups: [],
      note: "未设手动过滤（默认全选，保持常规适用候选，不展开无关偏门技术）。",
    }
  }
  if (preferences.includes("none")) {
    return {
      appliesToThisBoard: true,
      mode: "explicitEmpty",
      activeGroupCount: 0,
      selectedGroups: ["none"],
      note: "还没有勾选对手常用的接法。",
    }
  }
  const selected = receiveSelection(preferences)
  return {
    appliesToThisBoard: true,
    mode: selected ? "filteredSubset" : "all",
    activeGroupCount: preferences.length,
    selectedGroups: [...preferences],
    note: selected
      ? `已手动限定 ${preferences.length}/${receiveGroups.length} 组接法（仅过滤适用项，取消不适用项不会展开无关技术）。`
      : "已覆盖全部接法分组（等同全选）。",
  }
}

function normalizePersonalHabits(opponentHabits = []) {
  if (!Array.isArray(opponentHabits) || !opponentHabits.length) {
    return {
      provided: false,
      entries: [],
      note: "还没有记下这位对手的习惯。",
    }
  }
  const entries = opponentHabits
    .filter(item => item && STROKES[item.tech])
    .map(item => ({
      tech: item.tech,
      techName: STROKES[item.tech].name,
      zone: item.zone ?? null,
      zoneName: item.zone ? zoneName(item.zone) : null,
      note: item.note ?? "手动记下的习惯，不计入实战次数",
    }))
  return {
    provided: entries.length > 0,
    entries,
    note: entries.length
      ? `记下了对手的 ${entries.length} 个习惯，不计入实战次数。`
      : "未提供有效的对手习惯记录。",
  }
}

function evaluateUnpreparedCostForOption(incoming, oppOption, hands, { myPreviousShot, optionsForFn }) {
  const oppBall = simulateReturn(incoming, oppOption, "opponent", hands)
  if (!oppBall?.valid) return null

  // Simulate MY next board assuming I was NOT pre-positioned for this branch (readiness: "rushing").
  const myRepliesUnprepared = optionsForFn(oppBall, hands, [], {
    mode: "feasibleOnly",
    previousOrigin: myPreviousShot?.origin ?? incoming.origin,
    previousShot: myPreviousShot ?? incoming,
    playerContext: { readiness: "rushing" },
  })

  const myReachableReplies = myRepliesUnprepared.filter(opt => opt.positioning?.reachStatus !== "missed")
  const myCleanReplies = myReachableReplies.filter(opt => !opt.conditional)
  const moveDists = (myReachableReplies.length ? myReachableReplies : myRepliesUnprepared)
    .map(opt => opt.positioning?.moveDist)
    .filter(Number.isFinite)
  const minMoveDistM = moveDists.length ? Number(Math.min(...moveDists).toFixed(2)) : null

  const timeToMyApexMs = oppBall.apex?.time != null && oppBall.flightTime != null
    ? Math.round((oppBall.flightTime + oppBall.apex.time) * 1000)
    : oppBall.playableWindow?.start != null && oppBall.flightTime != null
      ? Math.round((oppBall.flightTime + oppBall.playableWindow.start) * 1000)
      : null

  const pace = Number((oppBall.pace ?? 0).toFixed(2))
  const combinedSpin = Math.round(Math.hypot(oppBall.top ?? 0, oppBall.side ?? 0))
  const effort = oppOption.effort ?? strokeEffort(oppOption.tech)
  const isActiveEffort = strokeMeta(oppOption.tech)?.effort === "active"
  const geometry = oppOption.lineQuality?.geometry
    ?? classifyLineGeometry(oppBall.origin, oppBall.landing, oppBall.actor ?? "opponent", oppBall.receiver ?? "me", hands)
  const lineType = geometry?.type ?? "unknown"
  const lineLabel = geometry?.label ?? "未定"
  const sideExit = Boolean(oppBall.exit?.edge === "side")

  // Transparent physical severity tiering (never mixes in opponent frequency).
  let costTier = "low"
  const drivers = []
  if (myCleanReplies.length === 0) {
    costTier = "high"
    drivers.push(myReachableReplies.length === 0 ? "仓促下几乎无可达回球" : "仓促下缺少无条件稳定回球")
  }
  const fastAttack = isActiveEffort && (pace >= 7.2 || (timeToMyApexMs != null && timeToMyApexMs <= 420))
  const wideMove = minMoveDistM != null && minMoveDistM >= 0.72 && (timeToMyApexMs == null || timeToMyApexMs <= 520)
  if (fastAttack) {
    costTier = "high"
    drivers.push(`对手发力主动进攻（球速约 ${pace} m/s）`)
  }
  if (wideMove) {
    costTier = "high"
    drivers.push(`大范围调动（需横向/纵深移动约 ${minMoveDistM} m）`)
  }
  if (sideExit) {
    if (costTier === "low") costTier = "medium"
    drivers.push("球从侧边出台，未提前让位易被挤住")
  }
  if (costTier === "low") {
    if (isActiveEffort || pace >= 5.5 || (minMoveDistM != null && minMoveDistM >= 0.45) || combinedSpin >= 140) {
      costTier = "medium"
      if (isActiveEffort) drivers.push("对手主动发力上手")
      else if (pace >= 5.5) drivers.push("来球较快，先缩短准备动作")
      if (combinedSpin >= 140) drivers.push(`旋转较强`)
      if (minMoveDistM != null && minMoveDistM >= 0.45) drivers.push(`需移动约 ${minMoveDistM} m`)
    } else {
      drivers.push("读对旋转后，仍有时间和空间调整")
    }
  } else {
    if (isActiveEffort && !fastAttack) {
      drivers.push(`对手主动发力上手（球速约 ${pace} m/s）`)
    }
    if (minMoveDistM != null && minMoveDistM >= 0.45 && !wideMove) {
      drivers.push(`需移动约 ${minMoveDistM} m`)
    }
  }
  if (timeToMyApexMs != null && timeToMyApexMs <= 430) {
    drivers.push(`反应窗口较短（约 ${timeToMyApexMs} ms）`)
  }

  const tierRank = costTier === "high" ? 3 : costTier === "medium" ? 2 : 1
  const techName = STROKES[oppOption.tech]?.name ?? oppOption.tech
  const targetName = zoneName(oppOption.zone)
  const spinCue = spinReadingCue(contactAt(incoming, oppBall.contactTime, { hands }), oppBall)
  const costReason = `若漏防对手${techName}落我方${targetName}（${lineLabel}），${drivers.join("，")}。` +
    (spinCue ? `这一路是${spinCue.received}。${spinCue.advice}。` : "")

  return {
    tech: oppOption.tech,
    techName,
    zone: oppOption.zone,
    zoneName: targetName,
    effort,
    conditional: Boolean(oppOption.conditional),
    lineType,
    lineLabel,
    costTier,
    spinCue,
    tierRank,
    myCleanReplyCountUnprepared: myCleanReplies.length,
    myReachableCountUnprepared: myReachableReplies.length,
    myBestMoveDistM: minMoveDistM,
    timeToMyApexMs,
    oppBallPace: pace,
    oppBallCombinedSpin: combinedSpin,
    sideExit,
    drivers,
    costReason,
  }
}

function compareUnpreparedCost(a, b) {
  if (a.tierRank !== b.tierRank) return b.tierRank - a.tierRank
  if (a.myCleanReplyCountUnprepared !== b.myCleanReplyCountUnprepared) {
    return a.myCleanReplyCountUnprepared - b.myCleanReplyCountUnprepared
  }
  if (a.myReachableCountUnprepared !== b.myReachableCountUnprepared) {
    return a.myReachableCountUnprepared - b.myReachableCountUnprepared
  }
  const timeA = a.timeToMyApexMs ?? 9999
  const timeB = b.timeToMyApexMs ?? 9999
  // Fixed bands keep the ordering transitive when adjacent pairs are close.
  const timeBand = Math.floor(timeA / 35) - Math.floor(timeB / 35)
  if (timeBand) return timeBand
  const moveA = a.myBestMoveDistM ?? 0
  const moveB = b.myBestMoveDistM ?? 0
  const moveBand = Math.floor(moveB / .08) - Math.floor(moveA / .08)
  if (moveBand) return moveBand
  return b.oppBallPace - a.oppBallPace
}

function buildPrimaryDirectionsToPrepare(feasibleOptions) {
  const byZone = new Map()
  for (const opt of feasibleOptions) {
    const routes = [
      { zone: opt.zone, tech: opt.tech, effort: opt.effort, conditional: Boolean(opt.conditional) },
      ...(opt.alternativeRoutes ?? []).slice(0, 2).map(alt => ({
        zone: alt.zone,
        tech: opt.tech,
        effort: opt.effort,
        conditional: Boolean(alt.conditional ?? opt.conditional),
      })),
    ]
    for (const r of routes) {
      if (!byZone.has(r.zone)) byZone.set(r.zone, { zone: r.zone, zoneName: zoneName(r.zone), strokes: new Map() })
      const bucket = byZone.get(r.zone)
      if (!bucket.strokes.has(r.tech)) {
        bucket.strokes.set(r.tech, {
          tech: r.tech,
          techName: STROKES[r.tech]?.name ?? r.tech,
          effort: r.effort,
          conditional: r.conditional,
        })
      }
    }
  }
  return [...byZone.values()]
    .map(b => {
      const strokes = [...b.strokes.values()]
      const unconditionalCount = strokes.filter(s => !s.conditional).length
      return {
        zone: b.zone,
        zoneName: b.zoneName,
        strokeCount: strokes.length,
        unconditionalCount,
        strokes,
        prepNote: `对手有 ${strokes.length} 种可行手法可回至我方${b.zoneName}，值得作为主要准备方向。`,
      }
    })
    .sort((a, b) => (b.unconditionalCount - a.unconditionalCount) || (b.strokeCount - a.strokeCount))
}

/**
 * Predict opponent's possible replies strictly separated from my-side recommendation.
 * Uses shared upstream physical feasibility (mode: "feasibleOnly") and NEVER treats
 * my-side match #1 as the opponent's most likely shot.
 */
export function predictOpponentResponses(incoming, hands, {
  preferences = [],
  records = [],
  opening = null,
  mode = "serve",
  opponentCategory = null,
  opponentHabits = [],
  previousOrigin = null,
  previousShot = null,
  myPreviousShot = null,
  playerContext = null,
  optionsForFn,
} = {}) {
  if (!incoming?.valid) {
    return {
      role: "opponent",
      valid: false,
      feasibleOptions: [],
      mostCommon: null,
      highestCostIfUnprepared: [],
      spinChecks: [],
      primaryDirectionsToPrepare: [],
      highThreatVariations: [],
      evidenceLayers: {
        manualFilter: summarizeManualFilter(preferences, incoming),
        personalHabits: normalizePersonalHabits(opponentHabits),
        actualObservations: null,
      },
      boundary: PUBLIC_VS_OPPONENT_BOUNDARY,
      provenance: OPPONENT_PREDICTION_PROVENANCE,
    }
  }
  if (typeof optionsForFn !== "function") {
    throw new TypeError("predictOpponentResponses requires optionsForFn")
  }

  // 1. Fixed upstream feasible opponent candidates (mode: "feasibleOnly" so my match ranking NEVER leaks in).
  const isServeReceive = Boolean(incoming.isServe && incoming.receiver === "opponent")
  const observations = isServeReceive && opening
    ? openingObservations(records, mode, hands, opening, { opponentCategory })
    : null
  const observedTechniques = observations
    ? [...new Set([...observations.counts.keys()].map(k => k.split(":")[0]))]
    : []

  const feasibleOptions = optionsForFn(incoming, hands, preferences, {
    mode: "feasibleOnly",
    previousOrigin,
    previousShot,
    playerContext,
    observedTechniques,
  })

  // 2. Three strictly separated evidence layers.
  const manualFilter = summarizeManualFilter(preferences, incoming)
  const personalHabits = normalizePersonalHabits(opponentHabits)
  const actualObservations = observations
    ? {
      hasData: true,
      total: observations.total,
      smallSample: observations.smallSample,
      byTechnique: observations.byTechnique,
      byCombo: observations.byCombo,
      byZone: observations.byZone,
      topTechnique: observations.topTechnique,
      topCombo: observations.topCombo,
      topZone: observations.topZone,
      planOnlyCount: observations.planOnlyCount,
      verifiedCount: observations.verifiedCount,
      reattributedCount: observations.reattributedCount,
      excludedDeviations: observations.excludedDeviations,
      scope: observations.scope,
      sampleSizeNote: observations.sampleSizeNote,
      scopeNote: observations.scopeNote,
      attributionNote: observations.attributionNote,
    }
    : {
      hasData: false,
      total: 0,
      smallSample: false,
      byTechnique: [],
      byCombo: [],
      byZone: [],
      topTechnique: null,
      topCombo: null,
      topZone: null,
      scope: opponentCategory != null ? "specificOpponent" : "globalBySetupNoOpponentId",
      sampleSizeNote: "这条线路还没有实战记录，暂时看不出对手最常用哪种接法。",
      scopeNote: opponentCategory != null
        ? `「${opponentCategory}」分类里还没有符合条件的实战记录。`
        : "相同发球、持拍手和胶皮条件下的记录可能来自不同对手。",
      attributionNote: "还没有符合条件的实战记录。",
    }

  // 3. Question 1: 对手最常做什么 (mostCommon) — ONLY from verified actual observations!
  const mostCommon = actualObservations.hasData
    ? {
      status: "observed",
      total: actualObservations.total,
      smallSample: actualObservations.smallSample,
      byTechnique: actualObservations.byTechnique,
      byCombo: actualObservations.byCombo,
      byZone: actualObservations.byZone,
      topTechnique: actualObservations.topTechnique,
      topCombo: actualObservations.topCombo,
      topZone: actualObservations.topZone,
      sampleSizeNote: actualObservations.sampleSizeNote,
      scopeNote: actualObservations.scopeNote,
      attributionNote: actualObservations.attributionNote,
      note: "按动作合计、单一动作+落点组合、来球方向合计分开报告，避免把不同维度的次数混为一谈。",
    }
    : null

  // 4. Question 2: 漏防哪一路代价最大 (highestCostIfUnprepared)
  const costEntries = feasibleOptions
    .map(opt => evaluateUnpreparedCostForOption(incoming, opt, hands, { myPreviousShot, optionsForFn }))
    .filter(Boolean)
    .sort(compareUnpreparedCost)

  // 5. When no observations exist (and always useful as prep guidance):
  //    primary directions to prepare + high-threat variations (never claiming "most common").
  const primaryDirectionsToPrepare = buildPrimaryDirectionsToPrepare(feasibleOptions)
  const highThreatVariations = costEntries
    .filter(entry => entry.costTier === "high" || strokeMeta(entry.tech)?.effort === "active" || entry.sideExit)
    .slice(0, 4)
    .map(entry => ({
      tech: entry.tech,
      techName: entry.techName,
      zone: entry.zone,
      zoneName: entry.zoneName,
      lineType: entry.lineType,
      lineLabel: entry.lineLabel,
      effort: entry.effort,
      costTier: entry.costTier,
      conditional: entry.conditional,
      myBestMoveDistM: entry.myBestMoveDistM,
      reason: entry.costReason,
    }))

  const transferability = records?.length && opening
    ? assessReviewTransferability(records, mode, hands, opening, { opponentCategory })
    : null

  return {
    role: "opponent",
    valid: true,
    feasibleOptions,
    mostCommon,
    noObservationNote: mostCommon
      ? null
      : "这个开局还没有实战记录，暂时看不出对手最常用哪种接法。先看哪一路来不及赶，再分清回球的旋转。",
    highestCostIfUnprepared: costEntries,
    // Keep even a slow change of spin visible. No fabricated risk weights.
    spinChecks: costEntries.filter(e => e.spinCue).map(e => ({
      tech: e.tech, zone: e.zone, conditional: e.conditional, ...e.spinCue,
    })),
    primaryDirectionsToPrepare,
    highThreatVariations,
    evidenceLayers: {
      manualFilter,
      personalHabits,
      actualObservations,
    },
    transferability,
    boundary: PUBLIC_VS_OPPONENT_BOUNDARY,
    provenance: OPPONENT_PREDICTION_PROVENANCE,
  }
}

/**
 * Inspect a specific board along either:
 *   - "serve" mode (me serves board 1 -> opponent receives board 2 -> me 3rd board -> ...)
 *   - "receive" mode (opponent serves board 1 -> me receives board 2 -> opponent 3rd board -> me 4th board -> ...)
 * Returns explicitly role-separated analysis:
 *   - actor === "me": myRecommendation (from recommendation.mjs)
 *   - actor === "opponent": opponentPrediction (mostCommon vs highestCostIfUnprepared, decoupled from myRecommendation)
 */
export function analyzeBoardRole(mode, boardIndex, incoming, hands, {
  preferences = [],
  records = [],
  opening = null,
  opponentCategory = null,
  opponentHabits = [],
  previousOrigin = null,
  previousShot = null,
  myPreviousShot = null,
  playerContext = null,
  recommendationMode = "match",
  optionsForFn,
} = {}) {
  const actor = shotActor(mode, boardIndex)
  const board = boardIndex + 1

  if (boardIndex === 0) {
    return {
      mode,
      board,
      actor,
      roleLabel: actor === "me" ? "我方发球（开局设计）" : "对手发球（来球设定）",
      question: actor === "me" ? "设计发球与第三板预案" : "设定对手发球以准备接发与第四板",
      myRecommendation: null,
      opponentPrediction: null,
    }
  }

  if (actor === "opponent") {
    const opponentPrediction = predictOpponentResponses(incoming, hands, {
      preferences,
      records,
      opening,
      mode,
      opponentCategory,
      opponentHabits,
      previousOrigin,
      previousShot,
      myPreviousShot,
      playerContext,
      optionsForFn,
    })
    return {
      mode,
      board,
      actor: "opponent",
      roleLabel: board === 2 ? "对手接发预判（第二板）" : `对手第${board}板预判`,
      question: "区分「对手最常做什么」与「漏防哪一路代价最大」",
      opponentPrediction,
      myRecommendation: null,
    }
  }

  const myOptions = optionsForFn(incoming, hands, [], {
    mode: recommendationMode,
    previousOrigin,
    previousShot,
    playerContext,
  })
  return {
    mode,
    board,
    actor: "me",
    roleLabel: board === 2 ? "我方接发建议（第二板）" : `我方第${board}板建议`,
    question: "自己应该怎么接（比赛/训练推荐）",
    myRecommendation: {
      mode: recommendationMode,
      options: myOptions,
      topOption: myOptions[0] ?? null,
    },
    opponentPrediction: null,
  }
}

function pickDistinctBranches(options, count = 2) {
  const picked = []
  const usedTech = new Set()
  const usedCombo = new Set()
  // Pass 1: prefer distinct techniques (most meaningful tactical branching).
  for (const opt of options) {
    const combo = `${opt.tech}:${opt.zone}`
    if (usedTech.has(opt.tech) || usedCombo.has(combo)) continue
    usedTech.add(opt.tech)
    usedCombo.add(combo)
    picked.push(opt)
    if (picked.length >= count) return picked
  }
  // Pass 2: if fewer than `count` distinct techniques exist, expand distinct zones from alternativeRoutes.
  for (const opt of options) {
    for (const alt of opt.alternativeRoutes ?? []) {
      const combo = `${opt.tech}:${alt.zone}`
      if (usedCombo.has(combo)) continue
      usedCombo.add(combo)
      picked.push({ ...opt, zone: alt.zone, contactTime: alt.contactTime ?? opt.contactTime })
      if (picked.length >= count) return picked
    }
  }
  return picked
}

function toCleanStep(opt) {
  const step = { tech: opt.tech, zone: opt.zone }
  if (opt.face && opt.face !== strokeFace(opt.tech)) step.face = opt.face
  if (
    opt.contactTime != null &&
    Number.isFinite(opt.contactTime) &&
    (opt.defaultContactTime == null || Math.abs(opt.contactTime - opt.defaultContactTime) > 1e-4)
  ) {
    step.contactTime = normalizeContactTime(opt.contactTime)
  }
  return step
}

/**
 * Build a genuine 2x2 continuous preparation rollout (at least 2 reasonable responses per side)
 * for either "serve" mode (me serve -> 2 opp receives -> 2 my 3rd-board responses each)
 * or "receive" mode (opp serve -> 2 my receives -> 2 opp 3rd-board replies each -> my 4th board).
 *
 * Explicitly NOT a single-match forecast!
 */
export function buildTwoByTwoRollout(mode, serve, hands, {
  preferences = [],
  records = [],
  opponentCategory = null,
  playerContext = null,
  recommendationMode = "match",
  optionsForFn,
} = {}) {
  if (typeof optionsForFn !== "function") {
    throw new TypeError("buildTwoByTwoRollout requires optionsForFn")
  }
  const serveActor = shotActor(mode, 0)
  const serveBall = simulateServe(serve, serveActor, hands)
  if (!serveBall?.valid) {
    return {
      valid: false,
      mode,
      isSingleMatchForecast: false,
      disclaimer: "发球本身无效，无法生成 2×2 备战分支。",
      branches: [],
      routes: [],
      routineSteps: null,
    }
  }

  const pickActorBranches = (boardIndex, incoming, prevShot, myPrevShot) => {
    const roleAnalysis = analyzeBoardRole(mode, boardIndex, incoming, hands, {
      preferences: boardIndex === 1 && mode === "serve" ? preferences : [],
      records,
      opening: serve,
      opponentCategory,
      previousOrigin: prevShot?.origin ?? null,
      previousShot: prevShot ?? null,
      myPreviousShot: myPrevShot ?? null,
      playerContext,
      recommendationMode,
      optionsForFn,
    })
    if (roleAnalysis.actor === "opponent") {
      const pred = roleAnalysis.opponentPrediction
      // Pick a balanced pair of opponent branches:
      // 1) Most common observed combo (if observations exist), otherwise an unconditional main-direction reply
      // 2) Highest-cost threat variation (distinct from #1)
      const ordered = []
      const byCombo = new Map()
      for (const o of pred.feasibleOptions) {
        byCombo.set(`${o.tech}:${o.zone}`, o)
        for (const alt of o.alternativeRoutes ?? []) {
          const altKey = `${o.tech}:${alt.zone}`
          if (!byCombo.has(altKey)) {
            byCombo.set(altKey, {
              ...o,
              zone: alt.zone,
              contactTime: alt.contactTime ?? o.contactTime,
              defaultContactTime: alt.defaultContactTime ?? o.defaultContactTime,
              contactRegime: alt.contactRegime ?? o.contactRegime,
              lineQuality: alt.lineQuality ?? o.lineQuality,
            })
          }
        }
      }
      if (pred.mostCommon?.topCombo) {
        const key = `${pred.mostCommon.topCombo.tech}:${pred.mostCommon.topCombo.zone}`
        if (byCombo.has(key)) ordered.push(byCombo.get(key))
      } else {
        const mainUnconditional = pred.feasibleOptions.find(o => !o.conditional)
        if (mainUnconditional) ordered.push(mainUnconditional)
      }
      for (const cost of pred.highestCostIfUnprepared) {
        const key = `${cost.tech}:${cost.zone}`
        if (byCombo.has(key)) ordered.push(byCombo.get(key))
      }
      for (const opt of pred.feasibleOptions) ordered.push(opt)
      return { roleAnalysis, choices: pickDistinctBranches(ordered, 2) }
    }
    const opts = roleAnalysis.myRecommendation?.options ?? []
    return { roleAnalysis, choices: pickDistinctBranches(opts, 2) }
  }

  const board2 = pickActorBranches(1, serveBall, null, serveActor === "me" ? serveBall : null)
  const tree = []
  const routes = []

  for (const b2 of board2.choices) {
    const b2Step = toCleanStep(b2)
    const b2Ball = simulateReturn(serveBall, b2Step, shotActor(mode, 1), hands)
    if (!b2Ball?.valid) continue

    const board3 = pickActorBranches(2, b2Ball, serveBall, shotActor(mode, 0) === "me" ? serveBall : b2Ball)
    const b3Nodes = []

    for (const b3 of board3.choices) {
      const b3Step = toCleanStep(b3)
      const b3Ball = simulateReturn(b2Ball, b3Step, shotActor(mode, 2), hands)
      if (!b3Ball?.valid) continue

      if (mode === "serve") {
        const steps = [serve, b2Step, b3Step]
        routes.push({
          steps,
          summary: `第2板(${shotActor(mode, 1) === "opponent" ? "对手" : "我方"}): ${STROKES[b2Step.tech].name}→${zoneName(b2Step.zone)} ｜ 第3板(我方): ${STROKES[b3Step.tech].name}→${zoneName(b3Step.zone)}`,
        })
        b3Nodes.push({
          board: 3,
          actor: shotActor(mode, 2),
          step: b3Step,
          techName: STROKES[b3Step.tech].name,
          zoneName: zoneName(b3Step.zone),
          children: [],
        })
      } else {
        // receive mode requires 4 boards (defaultStepCount("receive") === 4)
        const board4 = pickActorBranches(3, b3Ball, b2Ball, b2Ball)
        const b4Choice = board4.choices.find(c => simulateReturn(b3Ball, toCleanStep(c), "me", hands)?.valid)
        if (!b4Choice) continue
        const b4Step = toCleanStep(b4Choice)
        const steps = [serve, b2Step, b3Step, b4Step]
        routes.push({
          steps,
          summary: `第2板(我方): ${STROKES[b2Step.tech].name}→${zoneName(b2Step.zone)} ｜ 第3板(对手): ${STROKES[b3Step.tech].name}→${zoneName(b3Step.zone)} ｜ 第4板(我方): ${STROKES[b4Step.tech].name}→${zoneName(b4Step.zone)}`,
        })
        b3Nodes.push({
          board: 3,
          actor: "opponent",
          step: b3Step,
          techName: STROKES[b3Step.tech].name,
          zoneName: zoneName(b3Step.zone),
          children: [{
            board: 4,
            actor: "me",
            step: b4Step,
            techName: STROKES[b4Step.tech].name,
            zoneName: zoneName(b4Step.zone),
          }],
        })
      }
    }

    if (b3Nodes.length) {
      tree.push({
        board: 2,
        actor: shotActor(mode, 1),
        step: b2Step,
        techName: STROKES[b2Step.tech].name,
        zoneName: zoneName(b2Step.zone),
        children: b3Nodes,
      })
    }
  }

  // Convert into standard multi-route steps format compatible with validateSteps / routineRoutes / sharing.mjs
  let routineSteps = null
  if (routes.length) {
    const [primary, ...rest] = routes.map(r => r.steps.slice(1))
    const cleanServe = { ...serve }
    delete cleanServe.alternatives
    const candidate = rest.length
      ? [{ ...cleanServe, alternatives: rest }, ...primary]
      : [cleanServe, ...primary]
    routineSteps = validateSteps(mode, candidate)
  }

  return {
    valid: routes.length >= 2 && Boolean(routineSteps),
    mode,
    minBoards: defaultStepCount(mode),
    isSingleMatchForecast: false,
    disclaimer: "此为备战分支推演（双方各保留多路合理回应），仅用于赛前预案与衔接准备，不可将各板首项串接误读为整段比赛预测。",
    board2Role: board2.roleAnalysis.roleLabel,
    branchCountBoard2: tree.length,
    totalRoutes: routes.length,
    branches: tree,
    routes,
    routineSteps,
    boundary: PUBLIC_VS_OPPONENT_BOUNDARY,
  }
}

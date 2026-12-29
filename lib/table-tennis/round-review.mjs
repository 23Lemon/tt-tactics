import { MAX_ROUTINE_STEPS, MAX_SERVE_ROUTES, STROKES, patternKey, pointZone, routineRoutes, shotActor, snapPoint, validateSteps, zoneInfo, zoneName } from "./catalog.mjs"

import { simulateServe } from "./physics.mjs"
import { rubberFor } from "./rubbers.mjs"

export const reviewKinds = {
  receive: { name: "对手接法", actor: "opponent", side: "我方", ratings: ["常见", "偶尔"] },
  response: { name: "我方应对", actor: "me", side: "对手", ratings: ["高", "中", "低"] },
}

export const reviewShotKey = ({ kind, tech, zone }) => `${kind}:${tech}:${zone}`
export const reviewEntryKey = (entry) => `${reviewShotKey(entry)}:${entry.board ?? ""}`
export const reviewShotLabel = ({ kind, tech, zone }) => `${STROKES[tech].name} · ${reviewKinds[kind].side}${zoneName(zone)}`

function matchesRecordedStroke(label, planned, tech) {
  const stroke = STROKES[tech]
  return [planned.label, stroke.name, ...(stroke.aliases ?? [])].includes(label)
}

export function reviewCountTarget(mode, index, planned, actual) {
  if (!planned?.tech) return null
  const kind = shotActor(mode, index) === "opponent" ? "receive" : "response"
  const label = actual?.label?.trim()
  if (!actual?.tech && label && !matchesRecordedStroke(label, planned, planned.tech)) return null
  return {
    kind, board: index + 1, tech: actual?.tech ?? planned.tech,
    zone: kind === "receive" && actual?.point ? pointZone(actual.point) : planned.zone,
  }
}

export function reviewOptions(item) {
  const shots = new Map()
  for (const route of routineRoutes(item.steps)) {
    route.slice(1).forEach(({ tech, zone }, index) => {
      const kind = shotActor(item.mode, index + 1) === "opponent" ? "receive" : "response"
      const shot = { kind, tech, zone }
      shots.set(reviewShotKey(shot), shot)
    })
  }
  return [...shots.values()]
}

export function readReviewEntry(entry) {
  if (!entry || !Object.hasOwn(reviewKinds, entry.kind) ||
      !Object.hasOwn(STROKES, entry.tech) || !zoneInfo(entry.zone)) return null
  const { kind, tech, zone, board, rating, count, attempts, successes } = entry
  if (board !== undefined && (!Number.isInteger(board) || board < 2 || board > MAX_ROUTINE_STEPS || rating !== undefined)) return null
  const shot = { kind, tech, zone, ...(board === undefined ? {} : { board }) }
  if (rating !== undefined) return reviewKinds[kind].ratings.includes(rating) ? { ...shot, rating } : null
  if (kind === "receive") return Number.isSafeInteger(count) && count >= 1 ? { ...shot, count } : null
  return Number.isSafeInteger(attempts) && attempts >= 1 && Number.isSafeInteger(successes) &&
    successes >= 0 && successes <= attempts ? { ...shot, attempts, successes } : null
}

export const maxSummaryLength = 1000
export const maxObservedShots = 64

export function lastOpponentReplyIndex(mode, length) {
  if (!length) return null
  const last = length - 1
  const reply = shotActor(mode, last) === "me" ? length : last
  return reply >= 1 && reply < maxObservedShots ? reply : null
}

// Actual observations are independent of a routine's planned shots. Gaps are
// meaningful: only adjacent recorded points may be connected on the court.
function observedRally(value) {
  if (!value || !["serve", "receive"].includes(value.mode) ||
      ![value.myHand, value.hand].every(hand => ["left", "right"].includes(hand)) ||
      !Number.isSafeInteger(value.route) || value.route < 0 || value.route >= MAX_SERVE_ROUTES ||
      !Array.isArray(value.shots) || value.shots.length > maxObservedShots) return null
  const shots = []
  for (const shot of value.shots) {
    if (shot === null) { shots.push(null); continue }
    if (!shot || typeof shot !== "object" || Array.isArray(shot)) return null
    if (shot.label !== undefined && (typeof shot.label !== "string" || shot.label.length > 48)) return null
    const { bounce, tech } = shot
    if (tech !== undefined && !Object.hasOwn(STROKES, tech)) return null
    if (bounce !== undefined && !["short", "end", "side"].includes(bounce)) return null
    const rate = shot.estimatedRate
    if (rate !== undefined && (!Number.isInteger(rate) || rate < 0 || rate > 100)) return null
    const label = shot.label?.trim()
    const p = shot.point
    if (p !== undefined && (!p || !Number.isFinite(p.lateral) || Math.abs(p.lateral) > 1 ||
        !Number.isFinite(p.depth) || p.depth < 0 || p.depth > 1)) return null
    shots.push(label || tech || p || bounce || rate !== undefined ? {
      ...(label ? { label } : {}), ...(tech ? { tech } : {}), ...(p ? { point: snapPoint(p.lateral, p.depth) } : {}),
      ...(rate !== undefined ? { estimatedRate: rate } : {}), ...(bounce ? { bounce } : {}),
    } : null)
  }
  while (shots.length && !shots.at(-1)) shots.pop()
  if (!shots.length && value.plan === undefined) return null
  const rally = { mode: value.mode, myHand: value.myHand, hand: value.hand, route: value.route, shots }
  if (value.plan !== undefined) {
    // Snapshot one branch so a later routine edit cannot move an old assessment to another shot.
    if (value.plan?.[0]?.alternatives !== undefined) return null
    const plan = validateSteps(value.mode, value.plan)
    if (!plan) return null
    rally.plan = plan
  }
  return rally
}

export function validateRoundReview(value) {
  if (!value || typeof value.id !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.id) ||
      !Number.isSafeInteger(value.recordedAt) || !Number.isFinite(new Date(value.recordedAt).getTime()) ||
      !Array.isArray(value.entries)) return null
  const entries = value.entries.map(readReviewEntry)
  if (entries.some(entry => !entry) || new Set(entries.map(reviewEntryKey)).size !== entries.length) return null
  if (value.summary !== undefined && (typeof value.summary !== "string" || value.summary.length > maxSummaryLength)) return null
  const summary = value.summary?.trim()
  const { games, opportunityGames } = value
  if (games !== undefined && (!Number.isSafeInteger(games) || games < 1)) return null
  if (opportunityGames !== undefined && (!Number.isSafeInteger(opportunityGames) || games === undefined ||
      opportunityGames < 0 || opportunityGames > games ||
      (opportunityGames === 0 && entries.some(entry => entry.attempts > 0)))) return null
  const rally = value.rally === undefined ? undefined : observedRally(value.rally)
  if (rally === null || (rally && !rally.shots.length && !entries.some(entry => entry.board !== undefined)) ||
      !(entries.length || summary || games || rally)) return null
  return {
    id: value.id, recordedAt: value.recordedAt, entries,
    ...(summary ? { summary } : {}), ...(games !== undefined ? { games } : {}),
    ...(opportunityGames !== undefined ? { opportunityGames } : {}), ...(rally ? { rally } : {}),
  }
}

export function changeRoundSummary(reviews, id, previous, summary) {
  const round = reviews.find(item => item.id === id)
  if (!round) throw new Error("这条实战记录已删除，请重新打开笔记本。")
  const next = validateRoundReview({ ...round, summary })
  if (!next) throw new Error("请保留实战记录的内容，小结最多 1000 字。")
  if (round.summary === next.summary) return reviews
  if ((round.summary ?? "") !== previous) throw new Error("小结已在另一处更新，请重新打开后修改。")
  return reviews.map(item => item.id === id ? next : item)
}

export function changeRoundLastReply(reviews, id, index, previous, rate) {
  const round = reviews.find(item => item.id === id)
  if (!round?.rally) throw new Error("找不到这次实战球路，请重新打开笔记本。")
  const { rally } = round
  const lastReply = lastOpponentReplyIndex(rally.mode, Math.max(rally.plan?.length ?? 0, rally.shots.length))
  if (index === null || index !== lastReply) throw new Error("这次实战的末板已变化，请重新打开后修改。")
  if (rate !== undefined && (!Number.isInteger(rate) || rate < 0 || rate > 100)) {
    throw new Error("请输入 0 到 100 之间的整数。")
  }
  const current = rally.shots[index]?.estimatedRate
  if (current === rate) return reviews
  if (current !== previous) throw new Error("末板回球率已在另一处更新，请重新打开后修改。")

  const shots = Array.from({ length: Math.max(rally.shots.length, index + 1) }, (_, i) =>
    i === index ? { ...rally.shots[i], estimatedRate: rate } : rally.shots[i] ?? null)
  const next = validateRoundReview({ ...round, rally: { ...rally, shots } })
  if (!next) throw new Error("回球率是这次球路唯一的记录，请保留一个数值。")
  return reviews.map(item => item.id === id ? next : item)
}

/**
 * Unified, explainable route matcher for historical reviews & estimates.
 * Returns `{ status, routeIndex, candidateIndices, legacyRouteIndex? }`:
 * - `matched`: uniquely attributed to `routeIndex` (unique `patternKey` match, or duplicate match
 *   whose `rally.route` is still one of the matching indices).
 * - `ambiguous`: multiple duplicate routes share `rally.plan`, and `rally.route` no longer points
 *   to any matching index (e.g. after reordering duplicates); refuses to guess `matches[0]`.
 * - `legacy`: legacy v4 round without `rally.plan`; never attributed solely from `routes.length === 1`
 *   and array index (since reordering/deleting multi-routes down to 1 would misattribute it).
 *   Preserved in full history & routine-wide totals without polluting per-route stats or latest rated estimates.
 * - `unmatched`: `rally.plan` no longer matches any route in `item`, or invalid mode/index.
 */
export function resolveReviewRouteMatch(item, rally) {
  if (!rally || !item?.steps?.length) {
    return { status: "unmatched", routeIndex: -1, candidateIndices: [] }
  }
  const routes = routineRoutes(item.steps)
  if (!rally.plan) {
    const validIndex = Number.isSafeInteger(rally.route) && rally.route >= 0 && rally.route < routes.length
    return {
      status: "legacy",
      routeIndex: -1,
      legacyRouteIndex: validIndex ? rally.route : -1,
      candidateIndices: [],
    }
  }
  if (rally.mode !== item.mode) {
    return { status: "unmatched", routeIndex: -1, candidateIndices: [] }
  }
  const targetKey = patternKey(rally.mode, rally, rally.plan)
  const matches = []
  for (let i = 0; i < routes.length; i++) {
    if (patternKey(item.mode, item, routes[i]) === targetKey) matches.push(i)
  }
  if (matches.length === 1) {
    return { status: "matched", routeIndex: matches[0], candidateIndices: matches }
  }
  if (matches.length > 1) {
    if (matches.includes(rally.route)) {
      return { status: "matched", routeIndex: rally.route, candidateIndices: matches }
    }
    return { status: "ambiguous", routeIndex: -1, candidateIndices: matches }
  }
  return { status: "unmatched", routeIndex: -1, candidateIndices: [] }
}

/**
 * Resolve which current route index in `item.steps` corresponds to a saved `rally`.
 * Returns -1 whenever attribution is ambiguous, legacy-unverified on multi-route, or unmatched.
 */
export function matchReviewRouteIndex(item, rally) {
  const result = resolveReviewRouteMatch(item, rally)
  return result.status === "matched" ? result.routeIndex : -1
}

export function reviewMatchesRoute(item, review, routeIndex) {
  if (!review?.rally || !Number.isSafeInteger(routeIndex) || routeIndex < 0) return false
  return matchReviewRouteIndex(item, review.rally) === routeIndex
}

/** Latest rated session for this exact planned route; manual estimates have no attempt denominator. */
export function latestRatedRally(item, routeIndex, steps) {
  if (!item.reviews?.length) return null
  const key = patternKey(item.mode, item, steps)
  const hasRoutineSteps = Boolean(item.steps?.length)
  let latest = null
  for (const review of item.reviews) {
    const rally = review.rally
    if (!rally?.plan || rally.mode !== item.mode || (latest && latest.recordedAt > review.recordedAt)) continue
    if (!rally.shots.some((s, index) => index < steps.length && s?.estimatedRate !== undefined)) continue
    if (patternKey(rally.mode, rally, rally.plan) !== key) continue
    if (hasRoutineSteps) {
      const match = resolveReviewRouteMatch(item, rally)
      if (match.status !== "matched" || match.routeIndex !== routeIndex) continue
    } else if (rally.route !== routeIndex) {
      continue
    }
    latest = review
  }
  return latest?.rally ?? null
}

const observationIndexes = new WeakMap()
const openingSignature = (players, serve) =>
  patternKey("serve", { ...players, rubbers: players.rubbers ?? serve.rubbers }, [serve])

// Check whether actual recorded serve (rally.shots[0]) deviated from the planned serve (rally.plan[0]).
// Returns:
//   - { status: "matchedActual", serve, basis: "actualServeVerified" } when actual point lands in planned zone
//   - { status: "reattributedActualZone", serve, basis: "actualServeReattributed" } when actual point landed in another zone
//   - { status: "excludedBounceConflict", serve: null, basis: "excludedServeDeviation" } when the recorded second bounce conflicts with the opening
//   - { status: "planOnly", serve: plannedServe, basis: "planOnly" } when no actual serve landing/bounce was recorded
export function resolveObservedServeAttribution(rally) {
  const plannedServe = rally?.plan?.[0]
  if (!plannedServe) return { status: "missingPlan", serve: null, basis: "missingPlan" }
  const actualServe = rally.shots?.[0]
  if (!actualServe || (!actualServe.point && !actualServe.bounce)) {
    return { status: "planOnly", serve: plannedServe, basis: "planOnly" }
  }
  const actualZone = actualServe.point ? pointZone(actualServe.point) : plannedServe.zone
  const reattribute = actualZone !== plannedServe.zone
  const { point: _omitPoint, ...baseServe } = plannedServe
  const opening = reattribute ? { ...baseServe, zone: actualZone } : plannedServe
  // The target zone describes the FIRST bounce in the receiving half.
  // A shallow first bounce can still exit over the end line or sideline.
  // A recorded second bounce must also match when a first point was entered.
  if (actualServe.bounce) {
    const sim = simulateServe(opening, "me", rally)
    const expected = sim.valid ? sim.short ? "short" : sim.exit?.edge : null
    if (expected !== actualServe.bounce) {
      return {
        status: "excludedBounceConflict", serve: null, plannedZone: plannedServe.zone,
        expectedBounce: expected, actualBounce: actualServe.bounce, basis: "excludedServeDeviation",
      }
    }
  }
  if (reattribute) {
    return {
      status: "reattributedActualZone", serve: opening, plannedZone: plannedServe.zone,
      actualZone, actualPoint: actualServe.point, basis: "actualServeReattributed",
    }
  }
  return { status: "matchedActual", serve: plannedServe, basis: "actualServeVerified" }
}

// Aggregate a counts Map ("tech:zone" -> count) into three distinct views (Case M):
//   - byTechnique (e.g. 普通搓 8/13)
//   - byCombo     (e.g. 劈长·反手长 5/13)
//   - byZone      (e.g. 反手长 9/13)
// Never fabricates fake decimal probabilities on small samples; always reports raw counts & denominator.
export function summarizeObservationCounts(counts, total, {
  planOnlyCount = 0,
  verifiedCount = 0,
  reattributedCount = 0,
  excludedDeviations = 0,
  scope = "globalBySetupNoOpponentId",
} = {}) {
  const byTechMap = new Map()
  const byZoneMap = new Map()
  const byCombo = []

  for (const [key, count] of counts.entries()) {
    if (!(count > 0)) continue
    const [tech, zone] = key.split(":")
    byCombo.push({ tech, zone, count, denominator: total })
    byTechMap.set(tech, (byTechMap.get(tech) ?? 0) + count)
    byZoneMap.set(zone, (byZoneMap.get(zone) ?? 0) + count)
  }

  const byTechnique = [...byTechMap.entries()]
    .map(([tech, count]) => ({ tech, count, denominator: total }))
    .sort((a, b) => b.count - a.count)
  byCombo.sort((a, b) => b.count - a.count)
  const byZone = [...byZoneMap.entries()]
    .map(([zone, count]) => ({ zone, count, denominator: total }))
    .sort((a, b) => b.count - a.count)

  const sampleSizeNote = total === 0
    ? "还没有实战记录，暂时看不出对手最常用哪种接法。"
    : total < 20
      ? `目前只记了 ${total} 次，先看实际次数。`
      : `共记录了 ${total} 次。`
  const scopeNote = scope === "specificOpponent"
    ? "只统计所选对手分类中的记录。"
    : "这里汇总了相同发球、持拍手和胶皮条件下的记录，可能来自不同对手。"
  // A verified serve may have only a second-bounce observation, without a measured point.
  const checked = verifiedCount + reattributedCount
  const attributionNote = [
    checked > 0 && `有 ${checked} 次按实际发球落点或二跳核对过。`,
    planOnlyCount > 0 && (planOnlyCount === total
      ? "这些记录都按计划发球统计，实际落点和二跳未核实。"
      : `另有 ${planOnlyCount} 次按计划发球统计，实际落点和二跳未核实。`),
  ].filter(Boolean).join("")

  return {
    total,
    byTechnique,
    byCombo,
    byZone,
    topTechnique: byTechnique[0] ?? null,
    topCombo: byCombo[0] ?? null,
    topZone: byZone[0] ?? null,
    planOnlyCount,
    verifiedCount,
    reattributedCount,
    excludedDeviations,
    scope,
    smallSample: total > 0 && total < 20,
    sampleSizeNote,
    scopeNote,
    attributionNote,
  }
}

function indexOpeningObservations(records, { opponentCategory = null } = {}) {
  const openings = new Map()
  for (const record of records) {
    if (opponentCategory != null && (record.category ?? "") !== opponentCategory) continue
    for (const round of record.reviews ?? []) {
      const rally = round.rally
      if (rally?.mode !== "serve" || !rally.plan) continue
      const actual = rally.shots?.[1]
      const planned = rally.plan[1]
      const entries = round.entries.filter(entry => {
        if (entry.kind !== "receive" || entry.board !== 2 || !(entry.count > 0)) return false
        if (actual?.tech) return entry.tech === actual.tech
        if (!actual?.label || entry.tech !== planned?.tech) return true
        // Older recordings could label a different actual stroke while counting the planned one.
        return matchesRecordedStroke(actual.label, planned, entry.tech)
      })
      if (!entries.length) continue
      // R09: check actual serve (rally.shots[0]) before attributing! Never reinforce a wrong plan.
      const serveAttr = resolveObservedServeAttribution(rally)
      if (!serveAttr.serve) {
        // Record excluded deviation against the planned opening for transparency without polluting its counts!
        const planSig = openingSignature(rally, rally.plan[0])
        if (!openings.has(planSig)) {
          openings.set(planSig, { counts: new Map(), total: 0, rounds: new Set(), planOnlyCount: 0, verifiedCount: 0, reattributedCount: 0, excludedDeviations: 0 })
        }
        const obs = openings.get(planSig)
        if (!obs.rounds.has(round.id)) {
          if (round.id) obs.rounds.add(round.id)
          obs.excludedDeviations += entries.reduce((sum, e) => sum + e.count, 0)
        }
        continue
      }
      const signature = openingSignature(rally, serveAttr.serve)
      if (!openings.has(signature)) {
        openings.set(signature, { counts: new Map(), total: 0, rounds: new Set(), planOnlyCount: 0, verifiedCount: 0, reattributedCount: 0, excludedDeviations: 0 })
      }
      const observation = openings.get(signature)
      if (observation.rounds.has(round.id)) continue
      if (round.id) observation.rounds.add(round.id)
      let added = 0
      for (const entry of entries) {
        const key = entry.tech + ":" + entry.zone
        observation.counts.set(key, (observation.counts.get(key) ?? 0) + entry.count)
        observation.total += entry.count
        added += entry.count
      }
      if (serveAttr.basis === "planOnly") observation.planOnlyCount += added
      else if (serveAttr.basis === "actualServeReattributed") observation.reattributedCount += added
      else observation.verifiedCount += added
    }
  }
  return openings
}

// Callers replace the records array when the notebook is reloaded or changed.
export function openingObservations(records, mode, hands, opening, { opponentCategory = null } = {}) {
  if (mode !== "serve" || !opening || !records.length) return null
  if (opponentCategory != null) {
    const idx = indexOpeningObservations(records, { opponentCategory })
    const obs = idx.get(openingSignature(hands, opening))
    if (!obs || !obs.total) return null
    const summary = summarizeObservationCounts(obs.counts, obs.total, { ...obs, scope: "specificOpponent" })
    return { counts: obs.counts, total: obs.total, ...summary }
  }
  if (!observationIndexes.has(records)) observationIndexes.set(records, indexOpeningObservations(records))
  const observation = observationIndexes.get(records).get(openingSignature(hands, opening))
  if (!observation || !observation.total) return null
  const summary = summarizeObservationCounts(observation.counts, observation.total, { ...observation, scope: "globalBySetupNoOpponentId" })
  return { counts: observation.counts, total: observation.total, ...summary }
}

// Explicitly report which review records remain usable (and why others do not transfer) when changing
// opponent, server/mode, handedness, or rubbers.
export function assessReviewTransferability(records, targetMode, targetHands, targetOpening, { opponentCategory = null } = {}) {
  const usable = []
  const excluded = []
  const targetSig = targetMode === "serve" && targetOpening ? openingSignature(targetHands, targetOpening) : null

  for (const record of records ?? []) {
    for (const round of record.reviews ?? []) {
      const rally = round.rally
      if (!rally?.plan) continue
      const reasons = []
      if (opponentCategory != null && (record.category ?? "") !== opponentCategory) reasons.push("opponentChanged")
      if (rally.mode !== targetMode) reasons.push("serverOrModeChanged")
      if (rally.myHand !== (targetHands.myHand ?? "right") || rally.hand !== targetHands.hand) reasons.push("handednessChanged")
      const rec = { rubbers: rally.rubbers ?? rally.plan[0]?.rubbers }
      const tgt = { rubbers: targetHands.rubbers ?? targetOpening?.rubbers }
      if (["me", "opponent"].some(actor => ["fh", "bh"].some(face =>
        rubberFor(rec, actor, face) !== rubberFor(tgt, actor, face)))) reasons.push("rubberChanged")
      const attr = resolveObservedServeAttribution(rally)
      if (!attr.serve) reasons.push("actualServeDeviatedFromPlan")
      else if (targetSig && openingSignature(rally, attr.serve) !== targetSig && !reasons.length) reasons.push("differentOpeningServe")

      if (reasons.length) {
        excluded.push({ roundId: round.id, category: record.category ?? "", reasons })
      } else {
        usable.push({ roundId: round.id, category: record.category ?? "", attributionBasis: attr.basis })
      }
    }
  }
  return {
    usableCount: usable.length,
    excludedCount: excluded.length,
    usable,
    excluded,
    hasOpponentIdentity: opponentCategory != null,
    scopeNote: opponentCategory != null
      ? `仅汇总分类「${opponentCategory}」下的匹配记录`
      : "相同模式、持拍手、胶皮和发球落点的记录会一起统计，可能来自不同对手。",
  }
}

export function summarizeReviews(reviews) {
  const totals = new Map()
  for (const round of reviews) {
    for (const entry of round.entries) {
      if (entry.rating !== undefined) continue
      const key = reviewShotKey(entry)
      const total = totals.get(key) ?? { kind: entry.kind, tech: entry.tech, zone: entry.zone, count: 0, attempts: 0, successes: 0 }
      total.count += entry.count ?? 0
      total.attempts += entry.attempts ?? 0
      total.successes += entry.successes ?? 0
      totals.set(key, total)
    }
  }
  return [...totals.values()]
}

export function summarizeReviewHistory(item, { activeRoute = 0, routeDetached = false } = {}) {
  const reviews = item?.reviews ?? []
  const routeCount = routineRoutes(item?.steps ?? []).length
  const multiRoute = routeCount > 1
  const hasValidRoute = !routeDetached && Number.isSafeInteger(activeRoute) && activeRoute >= 0 && activeRoute < routeCount
  const hasUnmatchedOrLegacy = reviews.some(r => r.rally && resolveReviewRouteMatch(item, r.rally).status !== "matched")
  const showBranchStats = (multiRoute || hasUnmatchedOrLegacy) && hasValidRoute
  const totals = summarizeReviews(reviews)
  const branchRounds = showBranchStats ? reviews.filter(r => reviewMatchesRoute(item, r, activeRoute)) : []
  const branchTotals = showBranchStats ? summarizeReviews(branchRounds) : []
  const rounds = [...reviews].sort((a, b) => b.recordedAt - a.recordedAt)
  const measured = reviews.filter(r => r.games !== undefined)
  const games = measured.reduce((sum, r) => sum + r.games, 0)
  const chances = measured.reduce((sum, r) => sum + (r.opportunityGames ?? 0), 0)
  return {
    routeCount,
    multiRoute,
    hasValidRoute,
    showBranchStats,
    detachedNotice: hasValidRoute ? null : "当前线路已移除或未匹配，以下仅展示整套球的实战记录与统计。",
    totals,
    branchRounds,
    branchTotals,
    rounds,
    measured,
    games,
    chances,
    showRouteBadge: multiRoute || !hasValidRoute || hasUnmatchedOrLegacy,
  }
}

export async function reviewRevision(reviews = []) {
  const bytes = new TextEncoder().encode(JSON.stringify(reviews ?? []))
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, '0')).join('')
}

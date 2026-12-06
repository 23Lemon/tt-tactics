import { MAX_ROUTINE_STEPS, MAX_SERVE_ROUTES, STROKES, patternKey, pointZone, routineRoutes, shotActor, snapPoint, validateSteps, zoneInfo, zoneName } from "./catalog.mjs"

export const reviewKinds = {
  receive: { name: "对方接法", actor: "opponent", side: "我方", ratings: ["常见", "偶尔"] },
  response: { name: "我方应对", actor: "me", side: "对方", ratings: ["高", "中", "低"] },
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

/** Latest rated session for this exact planned route; manual estimates have no attempt denominator. */
export function latestRatedRally(item, routeIndex, steps) {
  if (!item.reviews?.length) return null
  const key = patternKey(item.mode, item, steps)
  const repeated = !item.steps || routineRoutes(item.steps).some((route, index) =>
    index !== routeIndex && patternKey(item.mode, item, route) === key)
  let latest = null
  for (const review of item.reviews) {
    const rally = review.rally
    if (!rally?.plan || (repeated && rally.route !== routeIndex) || rally.mode !== item.mode ||
        (latest && latest.recordedAt > review.recordedAt)) continue
    if (!rally.shots.some((s, index) => index < steps.length && s?.estimatedRate !== undefined)) continue
    if (patternKey(rally.mode, rally, rally.plan) === key) latest = review
  }
  return latest?.rally ?? null
}

const observationIndexes = new WeakMap()
const openingSignature = (players, serve) =>
  patternKey("serve", { ...players, rubbers: players.rubbers ?? serve.rubbers }, [serve])

function indexOpeningObservations(records) {
  const openings = new Map()
  for (const record of records) {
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
      const signature = openingSignature(rally, rally.plan[0])
      if (!openings.has(signature)) openings.set(signature, { counts: new Map(), total: 0, rounds: new Set() })
      const observation = openings.get(signature)
      if (observation.rounds.has(round.id)) continue
      if (round.id) observation.rounds.add(round.id)
      for (const entry of entries) {
        const key = entry.tech + ":" + entry.zone
        observation.counts.set(key, (observation.counts.get(key) ?? 0) + entry.count)
        observation.total += entry.count
      }
    }
  }
  return openings
}

// Callers replace the records array when the notebook is reloaded or changed.
export function openingObservations(records, mode, hands, opening) {
  if (mode !== "serve" || !opening || !records.length) return null
  if (!observationIndexes.has(records)) observationIndexes.set(records, indexOpeningObservations(records))
  const observation = observationIndexes.get(records).get(openingSignature(hands, opening))
  return observation ? { counts: observation.counts, total: observation.total } : null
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

export async function reviewRevision(reviews = []) {
  const bytes = new TextEncoder().encode(JSON.stringify(reviews ?? []))
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, '0')).join('')
}

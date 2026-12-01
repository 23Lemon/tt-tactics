import { STROKES, routineRoutes, shotActor, zoneInfo, zoneName } from "./catalog.mjs"

export const reviewKinds = {
  receive: { name: "对方接法", actor: "opponent", side: "我方", ratings: ["常见", "偶尔"] },
  response: { name: "我方应对", actor: "me", side: "对方", ratings: ["高", "中", "低"] },
}

export const reviewShotKey = ({ kind, tech, zone }) => `${kind}:${tech}:${zone}`
export const reviewShotLabel = ({ kind, tech, zone }) => `${STROKES[tech].name} · ${reviewKinds[kind].side}${zoneName(zone)}`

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
  const { kind, tech, zone, rating, count, attempts, successes } = entry
  const shot = { kind, tech, zone }
  if (rating !== undefined) return reviewKinds[kind].ratings.includes(rating) ? { ...shot, rating } : null
  if (kind === "receive") return Number.isSafeInteger(count) && count >= 1 ? { ...shot, count } : null
  return Number.isSafeInteger(attempts) && attempts >= 1 && Number.isSafeInteger(successes) &&
    successes >= 0 && successes <= attempts ? { ...shot, attempts, successes } : null
}

export function validateRoundReview(value) {
  if (!value || typeof value.id !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.id) ||
      !Number.isSafeInteger(value.recordedAt) || !Number.isFinite(new Date(value.recordedAt).getTime()) ||
      !Array.isArray(value.entries) || !value.entries.length) return null
  const entries = value.entries.map(readReviewEntry)
  if (entries.some(entry => !entry) || new Set(entries.map(reviewShotKey)).size !== entries.length) return null
  return { id: value.id, recordedAt: value.recordedAt, entries }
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

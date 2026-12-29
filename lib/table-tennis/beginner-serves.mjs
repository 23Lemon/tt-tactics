import {
  DEFAULT_POSITION,
  SERVES,
  SERVE_DISTANCE,
  serveShot,
  shotActor,
  zoneName,
} from "./catalog.mjs"
import { LONG_RUBBERS, normalizeRubbers, rubberFor } from "./rubbers.mjs"
import { simulateServe } from "./physics.mjs"
import { describeServeDisplay } from "./serve-display.mjs"

// Beginner library serve family order (latest user consensus):
// 顺旋 -> 逆旋 -> 反手 -> 勾手 -> 转不转 -> 奔球
export const BEGINNER_FAMILY_ORDER = Object.freeze([
  "pendulum",
  "reverse",
  "backhand",
  "hook",
  "plain",
  "topspin",
])

// When opponent has long pips on either face, both modes restrict to non-sidespin serves (转不转 + 奔球 = 8 serves).
export const BEGINNER_LONG_OX_FAMILIES = Object.freeze(["plain", "topspin"])
const LONG_OX_FAMILY_SET = new Set(BEGINNER_LONG_OX_FAMILIES)

// First-time hands-on practical tutorial serves (in order):
// 1. 顺旋侧下旋反手长  2. 上旋奔球中间长  3. 不转正手短
export const BEGINNER_TUTORIAL_KEYS = Object.freeze([
  "pendulumub",
  "topspinam",
  "plainnf",
])

export const BEGINNER_RUBBER_OPTIONS = Object.freeze([
  "inverted",
  "short",
  "raw",
  "longOx",
])

const PRESET_CODES = {
  pendulum: ["uf", "ub", "tb", "tm", "ur"],
  reverse: ["uf", "tf", "uc", "um", "tm"],
  backhand: ["uf", "tf", "ub", "tb", "um"],
  hook: ["uf", "tf", "ub", "tb", "um"],
  plain: ["df", "nf", "dc", "nb", "db"],
  topspin: ["al", "am", "ab"],
}

const SPIN_BY_CODE = {
  u: "sideUnder",
  t: "sideTop",
  a: "top",
  n: "dead",
  d: "under",
}

const ZONE_BY_CODE = {
  l: "fh-long",
  f: "fh-short",
  b: "bh-long",
  c: "mid-short",
  m: "mid-long",
  r: "bh-short",
}

// 28 teaching-default serves (Appendix A), ordered by BEGINNER_FAMILY_ORDER.
export const BEGINNER_SERVES = Object.freeze(
  BEGINNER_FAMILY_ORDER.flatMap(family =>
    PRESET_CODES[family].map(code => {
      const spin = SPIN_BY_CODE[code[0]]
      const zone = ZONE_BY_CODE[code[1]]
      const pace = family === "topspin" ? "fast" : "normal"
      return Object.freeze({
        key: family + code,
        family,
        familyName: SERVES[family].name,
        spin,
        zone,
        strength: "medium",
        pace,
        position: DEFAULT_POSITION,
        distance: SERVE_DISTANCE.default,
      })
    }),
  ),
)

export const BEGINNER_SERVE_BY_KEY = Object.freeze(
  Object.fromEntries(BEGINNER_SERVES.map(spec => [spec.key, spec])),
)

export function hasOpponentLongPips(hands) {
  const fh = rubberFor(hands, "opponent", "fh")
  const bh = rubberFor(hands, "opponent", "bh")
  return LONG_RUBBERS.includes(fh) || LONG_RUBBERS.includes(bh)
}

export function normalizeBeginnerRubberId(id) {
  if (id === "short" || id === "raw" || id === "longOx" || id === "inverted") return id
  if (id === "longSponge") return "longOx"
  return "inverted"
}

export function normalizeBeginnerRubbers(rubbers) {
  const clean = normalizeRubbers(rubbers) ?? {}
  const next = {}
  for (const actor of ["me", "opponent"]) {
    if (!clean[actor]) continue
    for (const face of ["fh", "bh"]) {
      const mapped = normalizeBeginnerRubberId(clean[actor][face])
      if (mapped !== "inverted") {
        (next[actor] ??= {})[face] = mapped
      }
    }
  }
  return next
}

export function beginnerFamiliesFor(hands) {
  return hasOpponentLongPips(hands) ? [...BEGINNER_LONG_OX_FAMILIES] : [...BEGINNER_FAMILY_ORDER]
}

export function beginnerTutorialKeysFor(hands) {
  if (!hasOpponentLongPips(hands)) return [...BEGINNER_TUTORIAL_KEYS]
  return BEGINNER_TUTORIAL_KEYS.filter(key => {
    const spec = BEGINNER_SERVE_BY_KEY[key]
    return spec && LONG_OX_FAMILY_SET.has(spec.family)
  })
}

export function isServeAllowedForHands(specOrKey, hands) {
  const spec = typeof specOrKey === "string" ? BEGINNER_SERVE_BY_KEY[specOrKey] : specOrKey
  if (!spec) return false
  if (hasOpponentLongPips(hands) && !LONG_OX_FAMILY_SET.has(spec.family)) return false
  return true
}

export function toBeginnerServeShot(spec) {
  return serveShot(
    spec.family,
    spec.spin,
    spec.zone,
    spec.strength ?? "medium",
    spec.position ?? DEFAULT_POSITION,
    undefined,
    spec.pace ?? (spec.family === "topspin" ? "fast" : "normal"),
    spec.distance ?? SERVE_DISTANCE.default,
  )
}

const MAX_SERVES_CACHE = 8
const servesCache = new Map()

export function beginnerServesFor(mode, hands, family = null) {
  const actor = shotActor(mode, 0)
  const restricted = hasOpponentLongPips(hands)
  const key = JSON.stringify([
    mode,
    hands?.myHand ?? "right",
    hands?.hand ?? "right",
    rubberFor(hands, "me", "fh"),
    rubberFor(hands, "me", "bh"),
    rubberFor(hands, "opponent", "fh"),
    rubberFor(hands, "opponent", "bh"),
    family ?? "",
  ])
  if (servesCache.has(key)) {
    const hit = servesCache.get(key)
    servesCache.delete(key)
    servesCache.set(key, hit)
    return hit
  }
  const list = []
  for (const spec of BEGINNER_SERVES) {
    if (restricted && !LONG_OX_FAMILY_SET.has(spec.family)) continue
    if (family && spec.family !== family) continue
    const shot = toBeginnerServeShot(spec)
    const outcome = simulateServe(shot, actor, hands)
    if (!outcome?.valid) continue
    // The stable shot describes the serve action. The card also reports the simulated spin.
    const info = describeServeDisplay(shot, actor, hands, { outcome })
    const actionLabel = info.actionSpin
    const spinLabel = info.actualSpin
    const title = info.libraryName
    const zoneLabel = zoneName(spec.zone)
    list.push({
      ...spec,
      shot,
      outcome,
      actionLabel,
      actionCaption: info.cardCaption,
      spinLabel,
      cardHeading: info.cardHeading,
      spinDiffers: info.differs,
      zoneLabel,
      title,
      shortTitle: info.cardHeading !== spinLabel ? info.cardHeading : title.replace(" · ", ""),
      displayLabel: `${title} → ${zoneLabel}`,
    })
  }
  if (servesCache.size >= MAX_SERVES_CACHE) {
    servesCache.delete(servesCache.keys().next().value)
  }
  servesCache.set(key, list)
  return list
}

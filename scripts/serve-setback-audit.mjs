// Hold the serve, zone and horizontal stance fixed. Sweep the whole 5–25 cm
// range in 1 cm increments, including stances near both ends of the slider.
import { forehand, pointZone, snapPoint, serveShot, SERVE_DISTANCE, SERVE_POSITION_LIMITS } from "../lib/table-tennis/catalog.mjs"
import { COURT, simulateServe } from "../lib/table-tennis/physics.mjs"
import { RUBBERS } from "../lib/table-tennis/rubbers.mjs"
import { strict as assert } from "node:assert"

const families = [
  ["plain", "under"], ["plain", "dead"], ["topspin", "top"],
  ...["pendulum", "hook"].flatMap(f => ["sideUnder", "side", "sideTop"].map(spin => [f, spin])),
]
const positions = [SERVE_POSITION_LIMITS.min, -1, 0, SERVE_POSITION_LIMITS.max]
const round = n => +n.toFixed(5)
const dist = (a, b) => Math.hypot(...a.map((v, i) => b[i] - v))
const levels = ["light", "medium", "heavy"], speeds = ["normal", "slow", "fast"]
const bars = { speed: .3, spin: 15, first: .04, landing: .01, gap: .025 }
const modes = process.argv.includes("--ring") ? [] : ["zone", "near"]
const result = {}
for (const m of modes) result[m] = { serves: 0, pairs: 0, unresolved: {}, invalid: [], warnings: {}, peaks: {}, flagged: 0, exits: 0 }
for (const [r, rubber] of Object.keys(RUBBERS).entries()) {
  const rubbers = { me: { fh: rubber, bh: rubber } }
  for (const [i, [family, spin]] of families.entries()) for (const [j, lane] of ["fh", "mid", "bh"].entries()) {
    for (const [k, strength] of levels.entries()) {
      const pace = speeds[(k + j + r + i) % 3]
      const hands = { myHand: "right", hand: (r + j + i + k) % 2 ? "right" : "left", rubbers }
      const zone = lane + "-short"
      const pt = { lateral: [.47, 0, -.47][j], depth: .24 }
      if (!modes.length) continue
      const previous = {}
      for (let distance = SERVE_DISTANCE.min; distance <= SERVE_DISTANCE.max; distance++) {
        for (const mode of modes) for (const position of positions) {
          const stat = result[mode]
          const shot = serveShot(family, spin, zone, strength, position, mode === "near" ? pt : undefined, pace, distance)
          const b = simulateServe(shot, "me", hands)
          const id = [mode, position].join("/")
          const a = previous[id]
          previous[id] = b
          stat.serves++
          const cfg = [rubber, family, spin, zone, strength, pace, hands.hand, position, distance]
          if (!b?.valid) {
            const status = b?.status || "noFit"
            stat.unresolved[status] = (stat.unresolved[status] || 0) + 1
            if (stat.invalid.length < 5) stat.invalid.push({ status, cfg })
            continue
          }
          if (!a?.valid) continue
          assert.ok(Math.abs(a.points[0].p[1] - b.points[0].p[1] - .01) < 1e-8)
          stat.pairs++
          const delta = {
            speed: Math.abs(b.pace - a.pace), spin: Math.hypot(b.top - a.top, b.side - a.side),
            first: dist(a.serviceBounce, b.serviceBounce), landing: dist(a.landing, b.landing),
            gap: Math.abs(b.net.clearance - a.net.clearance),
          }
          let flagged = false
          for (const [metric, value] of Object.entries(delta)) {
            if (value > bars[metric]) {
              stat.warnings[metric] = (stat.warnings[metric] || 0) + 1
              flagged = true
            }
            if (value > (stat.peaks[metric]?.max ?? 0)) stat.peaks[metric] = { max: round(value), cfg }
          }
          if (flagged) stat.flagged++
          if (a.exit?.edge !== b.exit?.edge) stat.exits++
        }
      }
    }
  }
}
// Scan 69 points along each axis and a diagonal, anchored to the actual
// preset landing. Discontinuous status changes are counted separately.
function placementScan() {
  const stats = { n: 0, missedAnchor: 0, invalid: 0, unresolved: {}, byDepth: {}, largeError: 0,
    comparison: 0, firstJumps: 0, gapJumps: 0, landingJumps: 0, toggles: 0, max: 0 }
  const count = (obj, key) => { obj[key] = (obj[key] ?? 0) + 1 }
  for (const [r, rubber] of Object.keys(RUBBERS).entries()) {
    for (const [i, [family, spin]] of families.entries()) for (const [j, lane] of ["fh", "bh", "mid"].entries()) {
      for (const [k, strength] of levels.entries()) {
        const pace = speeds[(k + j + r + i) % 3]
        const h = { myHand: "right", hand: (r + j + i + k) % 2 ? "right" : "left", rubbers: { me: { fh: rubber, bh: rubber } } }
        const position = positions[(r + i + j + k) % 4], distance = [25, 30, 45][(r + 2 * i + k) % 3]
        const hit = pt => simulateServe(serveShot(family, spin, pt ? pointZone(pt) : lane + "-short",
          strength, position, pt, pace, distance), "me", h)
        const preset = hit()
        if (!preset?.valid) { stats.missedAnchor++; continue }
        const x0 = preset.landing[0] * forehand("opponent", h) / COURT.halfWidth
        const y0 = preset.landing[1] / COURT.halfLength
        for (const [x, y] of [[.003, 0], [0, .001], [.002, .003]]) {
          let prev
          for (let u = -34; u <= 34; u++) {
            const pt = snapPoint(x0 + x * u, y0 + y * u), b = hit(pt)
            stats.n++
            const cfg = { rubber, family, spin, lane, strength, position, pace, distance, hand: h.hand, x, y, u, pt }
            if (!b?.valid) {
              stats.invalid++
              count(stats.unresolved, b?.status ?? "noFit")
              count(stats.byDepth, Math.floor(pt.depth * 10) / 10)
              if (process.argv.includes("--issues")) console.error(JSON.stringify({ ...cfg, issue: b?.issue }))
              prev = null
              continue
            }
            if (b.targetError > .004) {
              stats.largeError++
              if (process.argv.includes("--issues")) console.error(JSON.stringify({ ...cfg, error: b.targetError }))
            }
            if (prev) {
              stats.comparison++
              const delta = dist(prev.serviceBounce, b.serviceBounce)
              if (delta > bars.first) stats.firstJumps++
              if (dist(prev.landing, b.landing) > bars.landing) stats.landingJumps++
              if (Math.abs(prev.net.clearance - b.net.clearance) > bars.gap) stats.gapJumps++
              if (b.short !== prev.short) stats.toggles++
              if (delta > stats.max) {
                stats.max = delta
                stats.worst = { ...cfg, prev: prev.targetError, err: b.targetError, b0: prev.serviceBounce, b1: b.serviceBounce }
              }
            }
            prev = b
          }
        }
      }
    }
  }
  return stats
}
if (!modes.length) result.ring = placementScan()
console.log(JSON.stringify({ bars, result }, null, 2))

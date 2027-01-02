// Distinguish changes of label at a known boundary from a jump of trajectory.
// "Flag" is a diagnostic cutoff for finding examples, not a law or a test oracle.
import assert from "node:assert/strict"
import { SERVES, pointZone, serveShot } from "../lib/table-tennis/catalog.mjs"
import { RUBBERS } from "../lib/table-tennis/rubbers.mjs"
import { simulateServe, spinDescription, spinAt } from "../lib/table-tennis/physics.mjs"
import { optionsFor, readIncoming } from "../lib/table-tennis/tactics.mjs"

const pairs = Object.entries(SERVES).flatMap(([key, s]) => s.spins.map(spin => [key, spin]))
const surfaces = Object.keys(RUBBERS)
const centers = [[-.64, .24], [.64, .24], [-.64, .87], [0, .87], [.64, .87],
  [0, .24], [.333, .50], [-.333, .50], [.925, .115], [-.94, .945]]
const axes = ["lateral", "depth", "position", "distance"]
const inc = (obj, k) => { obj[k] = (obj[k] || 0) + 1 }
const round = n => Number.isFinite(n) ? +n.toFixed(6) : null
const summary = arr => {
  arr.sort((a, b) => a - b)
  return [.5, .95, .99, 1].map(q => round(arr[Math.floor((arr.length - 1) * q)]))
}
const dist = (a, b) => Math.hypot(...a.map((v, i) => b[i] - v))
const rows = process.argv.includes("--rows")
const counts = {}, groups = {}, peaks = {}, deltas = {}, thresholds = {}
const bars = { speed: .3, spin: 15, first: .04, landing: .01, gap: .025 }

function note(key, values, obj) {
  const agg = deltas[key] ??= {}
  for (const [k, v] of Object.entries(values)) {
    assert.ok(Number.isFinite(v), k)
    ;(agg[k] ??= []).push(v)
    if (v > (peaks[key + "/" + k]?.max ?? 0)) peaks[key + "/" + k] = { max: round(v), ...obj }
  }
}
function describe(ball) {
  if (!ball.valid) return { status: ball.status, valid: false }
  const c = readIncoming(ball)
  return {
    speed: round(ball.pace), top: round(ball.top), side: round(ball.side),
    launch: round(spinAt(ball.points[0]).top), gap: round(ball.net.clearance),
    zone: ball.zone, exit: ball.exit?.edge ?? "table", lane: c.lane, half: c.halfLong,
    first: ball.serviceBounce.map(round), landing: ball.landing.map(round),
    rushed: c.rushed, spin: spinDescription(ball),
  }
}
function compare(key, h, value, a, b, useAdvice) {
  const g = groups[key] ??= {}
  const count = k => { inc(counts, k); inc(g, k) }
  count("pairs")
  if (!a.valid || !b.valid) {
    count("unsolved")
    if (rows) console.log(JSON.stringify({ key, value, a: describe(a), b: describe(b) }))
    return
  }
  const values = {
    speed: Math.abs(a.pace - b.pace), spin: Math.hypot(a.top - b.top, a.side - b.side),
    first: dist(a.serviceBounce, b.serviceBounce), landing: dist(a.landing, b.landing),
    gap: Math.abs(a.net.clearance - b.net.clearance),
  }
  const before = describe(a), after = describe(b)
  const switches = ["zone", "exit", "lane", "spin", "half", "rushed"].filter(k => before[k] !== after[k])
  if (switches.length) count("changedLabel")
  const flags = Object.keys(values).filter(k => values[k] > bars[k])
  if (flags.length) count("flagged")
  for (const k of flags) count("large_" + k)
  const result = { key, value, before, after, switches, flags }
  if (useAdvice) {
    const first = ball => {
      const choice = optionsFor(ball, h)[0]
      return choice ? [choice.tech, choice.zone, choice.conditional, choice.priority] : []
    }
    result.plans = [first(a), first(b)]
    count("recommendations")
    const [p, q] = result.plans
    if (!p.length || !q.length) count("empty")
    if (p[0] !== q[0]) {
      count("techChanged")
      if (!switches.length && !flags.length) count("sameLabelTechChanged")
    }
    if (p.join() !== q.join()) count("planChanged")
  }
  note(key, values, result)
  if (rows) console.log(JSON.stringify(result))
}

for (const [si, rb] of surfaces.entries()) for (const [fi, [family, spin]] of pairs.entries()) {
  for (const [i, [lateral, depth]] of centers.entries()) {
    const r = si * pairs.length + fi
    const receiving = surfaces[(fi + i) % surfaces.length]
    const hands = { myHand: "right", hand: (r + i) % 2 ? "left" : "right",
      rubbers: { opponent: { fh: rb, bh: rb }, me: { fh: receiving, bh: receiving } } }
    const strength = ["light", "medium", "heavy"][(i + r) % 3]
    const pace = ["normal", "slow", "fast"][(i + Math.floor(r / 3)) % 3]
    const spec = { lateral, depth, position: [-.75, -.25, 0, .2][(r + i) % 4], distance: [25, 30, 40][r % 3] }
    const hit = ({ lateral, depth, position, distance }) => {
      const pt = { lateral, depth }
      return simulateServe(serveShot(family, spin, pointZone(pt), strength, position, pt, pace, distance), "opponent", hands)
    }
    const a = hit(spec)
    for (const [j, key] of axes.entries()) {
      const delta = [0.001, .001, .01, 1][j] * (key === "lateral" && lateral < 0 ? -1 : 1)
      const b = hit({ ...spec, [key]: +(spec[key] + delta).toFixed(3) })
      if (key === "distance" && a.valid && b.valid)
        assert.ok(Math.abs(b.points[0].p[1] - a.points[0].p[1] - .01) < 1e-8, "setback")
      const value = { rb, receiving, family, spin, strength, pace, hand: hands.hand, ...spec, delta }
      compare(key, hands, value, a, b, j === (r + i) % axes.length)
    }
  }
}
// These are scalar branch probes only. They never masquerade as simulated balls.
for (const [key, limits] of Object.entries({
  top: [-190, -80, -10, 30, 80, 190], side: [-190, -50, 50, 190],
  pace: [4.5, 4.65, 5.4, 6.4], height: [.1525, .17, .18],
})) for (const n of limits) {
  thresholds[key + "/" + n] = [-.0001, 0, .0001].map(e => {
    const x = { top: 0, side: 0, pace: 4, height: .15, [key]: n + e }
    const ball = { ...x, apex: { height: x.height } }
    const c = readIncoming(ball)
    return [spinDescription(ball), c.strong, c.strongSide, c.rushed, c.low]
  })
}
const quantiles = Object.fromEntries(Object.entries(deltas).map(([k, data]) =>
  [k, Object.fromEntries(Object.entries(data).map(([metric, arr]) => [metric, summary(arr)]))]))
if (!rows) console.log(JSON.stringify({ counts, bars, groups, quantiles, peaks, thresholds }, null, 2))

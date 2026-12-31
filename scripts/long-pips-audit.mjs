// Long pips. All entries are model fixtures, not recorded player frequencies.
// Run from scripts/ in either checkout. --rows emits JSONL for additional slicing.
import assert from "node:assert/strict"
import { pointZone, serveShot } from "../lib/table-tennis/catalog.mjs"
import { RUBBERS } from "../lib/table-tennis/rubbers.mjs"
import { contactAt, simulateReturn, simulateServe, simulateWithPaddleMotion, spinAt } from "../lib/table-tennis/physics.mjs"
import { assessStroke, evaluateLineQuality, optionsFor, readIncoming, strokePlacementIssue } from "../lib/table-tennis/tactics.mjs"

const rows = process.argv.includes("--rows")
const rubbers = ["longOx", "longSponge"]
const round = n => Number.isFinite(n) ? +n.toFixed(5) : null
const dist = (a, b) => Math.hypot(...a.map((x, i) => x - b[i]))
const inc = (g, k) => { g[k] = (g[k] || 0) + 1 }
const totals = {}, groups = {}, bySurface = {}, coverage = {}, samples = {}
const hands = { myHand: "right", hand: "right" }
const ids = ["Knock", "Block", "SoftBlock", "PipPush", "PipHit", "Scrape", "Squeeze", "Swipe", "Chop"]
function summary(s) {
  s.sort((a, b) => a - b)
  return [0, .5, .95, 1].map(p => round(s[Math.floor((s.length - 1) * p)]))
}
function measure(serve, actor, gear, wing, details) {
  const incoming = simulateServe(serve, actor, gear)
  assert.ok(incoming.valid)
  for (const rb of rubbers) {
    inc(totals, "inputs")
    const h = { ...gear, rubbers: { ...gear.rubbers, me: { [wing]: rb } } }
    const c = readIncoming(incoming)
    const label = [rb, c.spin, c.strongSide ? "side" : "plain",
      incoming.short ? "short" : c.halfLong ? "half" : "out"].join("/")
    inc(coverage, label)
    for (const id of ids) {
      const tech = wing + id
      const a = assessStroke(incoming, tech, h)
      if (!a.allowed) continue
      const zones = id === "SoftBlock" ? ["bh-short", "bh-long"]
        : id === "Knock" ? ["bh-long", "mid-long", "bh-short"] : ["bh-long"]
      for (const zone of zones) {
        const step = { tech, zone }
        const key = id + "/" + zone
        const g = groups[key] ??= {}
        const b = bySurface[rb + "/" + key] ??= {}
        const count = k => { inc(g, k); inc(b, k); inc(totals, k) }
        count("attempts")
        const r = simulateReturn(incoming, step, "me", h)
        const data = { ...details, rb, tech, zone, status: r?.status }
        if (!r?.valid) {
          count("noSolution")
          if (rows) console.log(JSON.stringify(data))
          continue
        }
        count("onTable")
        const s = r.provenance.solved
        const touch = contactAt(incoming, r.contactTime, { hands: h })
        const q = evaluateLineQuality(incoming, step, r, h)
        const fixed = simulateWithPaddleMotion(incoming, step,
          { normal: s.racketNormal, velocity: s.racketVelocity }, "me", h)
        if (!fixed.valid || dist(r.landing, fixed.landing) >= 1e-6 ||
            dist(r.points[0].w, fixed.points[0].w) >= 1e-6) count("notReproducible")
        if (strokePlacementIssue(step, r)) count("placementIssue")
        if (q.isPoorQuality) count("poor")
        if (a.conditional) count("conditional")
        if (a.positioning?.reachStatus === "missed") count("missed")
        if (s.racketVelocity[2] >= 0) count("nonDescending")
        const metrics = {
          net: r.net.clearance, apex: r.apex.height, speed: r.pace, time: r.contactTime,
          paddle: r.racketSpeed, up: s.racketVelocity[2], out: r.top, side: r.side,
          residual: dist(r.points[0].v, s.aimedVelocity),
        }
        const sample = samples[key] ??= {}
        for (const [k, n] of Object.entries(metrics)) (sample[k] ??= []).push(n)
        if (rows) console.log(JSON.stringify({
          ...data, ...metrics, launch: spinAt(r.points[0]), arrival: spinAt(touch),
          height: touch.p[2], phase: touch.verticalPhase, reach: a.positioning.reachStatus,
          velocity: s.racketVelocity, normal: s.racketNormal, quality: q.opponentContact,
          short: r.short, poor: q.isPoorQuality,
        }))
      }
    }
  }
}

const families = [["plain", "under"], ["plain", "dead"], ["topspin", "top"],
  ["hook", "sideTop"], ["hook", "sideUnder"], ["hook", "side"]]
for (const [family, spin] of families) for (const server of Object.keys(RUBBERS)) {
  for (const strength of ["light", "medium", "heavy"]) for (const pace of ["normal", "fast", "slow"]) {
    for (const depth of [.25, .38, .43, .50, .61, .77, .895, .96]) {
      const point = { lateral: -.64, depth }
      const h = { ...hands, rubbers: { opponent: { fh: server } } }
      measure(serveShot(family, spin, pointZone(point), strength, -1, point, pace), "opponent", h,
        "bh", { family, spin, server, strength, pace, depth })
    }
  }
}
for (const [key, sample] of Object.entries(samples)) {
  groups[key].quantiles = Object.fromEntries(Object.entries(sample).map(([k, a]) => [k, summary(a)]))
}

// Replay an actual faster forward loop via the forward model. Do not overwrite
// the incoming speed, spin, bounce or flight clock on an existing solution.
function fastLoop(rb, boost, tilt) {
  const h = { ...hands, rubbers: { me: { bh: rb } } }
  const point = { lateral: -.54, depth: .90 }
  const shot = serveShot("plain", "under", pointZone(point), "light", -1, point, "slow")
  const a = simulateServe(shot, "me", h)
  const step = { tech: "bhRushUnder", zone: "bh-long" }
  const base = simulateReturn(a, step, "opponent", h)
  const { racketNormal: n, racketVelocity: u } = base.provenance.solved
  const d = base.points[0].v
  const [c, s] = [Math.cos(tilt), Math.sin(tilt)]
  const motion = {
    normal: [n[0], n[1] * c - n[2] * s, n[2] * c + n[1] * s],
    velocity: u.map((v, k) => v + boost * d[k] / Math.hypot(...d)),
  }
  const b = simulateWithPaddleMotion(a, step, motion, "opponent", h)
  const result = { rb, boost, tilt, valid: b.valid, status: b.status, net: round(b.net?.clearance) }
  if (!b.valid) return result
  const plans = {}
  for (const readiness of ["prePositioned", "normalReady", "rushing"]) {
    const opt = { playerContext: { readiness }, previousShot: a }
    plans[readiness] = optionsFor(b, h, [], opt).slice(0, 4).map(o =>
      [o.tech, o.zone, o.conditional, o.positioning?.reachStatus, round(o.contactTime)])
  }
  return { ...result, zone: b.zone, launched: round(Math.hypot(...b.points[0].v)), top: round(b.top),
    pace: round(b.pace), time: round(b.flightTime), height: round(b.apex.height), plans }
}
const pressure = rubbers.flatMap(rb => [0, 2.8, 3, 3.2].flatMap(boost =>
  (boost === 0 ? [0] : [.04, .05, .06]).map(tilt => fastLoop(rb, boost, tilt))))
if (!rows) console.log(JSON.stringify({ totals, groups, bySurface, coverage, pressure }, null, 2))
assert.equal(totals.notReproducible || 0, 0)

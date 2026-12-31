// Matched feeds. Solving the same placement and repeating the same motion
// answer different questions. These are requests, not player occurrences.
import assert from "node:assert/strict"
import { serveShot } from "../lib/table-tennis/catalog.mjs"
import { RUBBERS } from "../lib/table-tennis/rubbers.mjs"
import { simulateReturn, simulateServe, simulateWithPaddleMotion, spinAt, verticalSpin } from "../lib/table-tennis/physics.mjs"
import { assessStroke, evaluateLineQuality, strokePlacementIssue } from "../lib/table-tennis/tactics.mjs"
import { classifyRouteFailure } from "../lib/table-tennis/line-quality.mjs"

const feeds = [["plain", "dead"], ["topspin", "top"], ["hook", "sideTop"], ["hook", "side"],
  ["plain", "under"], ["hook", "sideUnder"], ["reverse", "sideUnder"], ["backhand", "sideUnder"]]
const compact = n => Number.isFinite(n) ? +n.toFixed(5) : null
const details = process.argv.includes("--rows")
const totals = {}, match = {}
const inc = (g, k) => { g[k] = (g[k] || 0) + 1 }
const hands = { myHand: "right", hand: "right" }
const gear = bh => ({ ...hands, rubbers: { me: { bh } } })
const blade = solved => ({ normal: solved.racketNormal, velocity: solved.racketVelocity })

function describe(r) {
  const first = r?.points?.[0]
  const raw = first && spinAt(first)
  return { status: r?.valid ? "in" : r?.status, launch: compact(raw?.top), top: r?.valid ? compact(r.top) : null, side: r?.valid ? compact(r.side) : null,
    speed: r?.valid ? compact(r.pace) : null, gap: compact(r?.net?.clearance), paddle: compact(r?.racketSpeed), actualZone: r?.zone }
}

for (const [family, spin] of feeds) for (const length of ["short", "long"]) {
  for (const strength of ["light", "medium", "heavy"]) for (const pace of ["normal", "slow", "fast"]) {
    if (spin === "dead" && strength !== "medium") continue
    const serve = serveShot(family, spin, "bh-" + length, strength, -1, undefined, pace)
    const ball = simulateServe(serve, "opponent", hands)
    assert.ok(ball?.valid)
    for (const tech of ["bhBlock", "bhSoftBlock", "bhDrive", "bhPushControl", "bhPush", "bhTouch"]) {
      const shot = { tech, zone: tech === "bhTouch" || tech === "bhSoftBlock" ? "bh-short" : "bh-long" }
      // Zero-sweep block on OX as one common blade. Ordinary inverted
      // technique as the other anchor and for strokes not used by OX.
      const anchors = {}
      for (const rb of tech === "bhBlock" ? ["longOx", "inverted"] : ["inverted"]) {
        const a = simulateReturn(ball, shot, "me", gear(rb))
        if (a?.valid) anchors[rb] = blade(a.provenance.solved)
      }
      for (const rb of Object.keys(RUBBERS)) {
        const h = gear(rb), a = assessStroke(ball, tech, h)
        if (!a.rubberFit?.supported) continue
        const r = simulateReturn(ball, shot, "me", h)
        const s = r?.provenance?.solved
        const failure = classifyRouteFailure(shot, r, shot.zone)
        const ok = failure.kind === "none" && !strokePlacementIssue(shot, r)
        const q = r?.valid ? evaluateLineQuality(ball, shot, r, h, { positioning: a.positioning }) : null
        const group = totals[rb + "/" + tech] ??= {}
        inc(group, "attempts")
        const row = { family, spin, length, strength, pace, rb, tech, eligible: a.allowed,
          incoming: compact(r?.provenance?.actual?.incomingSpin.top), time: r?.contactTime,
          ...describe(r), ok, poor: q?.isPoorQuality, fail: failure.kind, fixed: {} }
        if (s) {
          const { normal: n, velocity: v } = blade(s)
          const un = v.reduce((sum, u, i) => sum + n[i] * u, 0)
          row.up = compact(v[2])
          row.sweep = compact(v[2] - n[2] * un)
          row.norm = n.map(compact)
          row.velocity = v.map(compact)
          const replay = simulateWithPaddleMotion(ball, shot, blade(s), "me", h)
          if (r.valid) {
            assert.ok(replay.valid)
            assert.ok(Math.abs(replay.top - r.top) < 1e-7)
            assert.ok(Math.hypot(...r.landing.map((x, i) => x - replay.landing[i])) < 1e-7)
            inc(group, "replayed")
          }
        }
        if (a.allowed) {
          inc(group, "eligible")
          if (ok) {
            inc(group, "onTarget")
            if (q?.isPoorQuality) inc(group, "poor")
            inc(group, verticalSpin(r))
            if (["bhPushControl", "bhPush", "bhTouch"].includes(tech) &&
                verticalSpin(r.provenance.actual.incomingSpin) === "under") assert.equal(verticalSpin(r), "under")
          } else inc(group, r?.valid ? failure.kind : r?.status ?? "none")
        }
        for (const [anchor, motion] of Object.entries(anchors)) {
          const f = simulateWithPaddleMotion(ball, shot, motion, "me", h)
          row.fixed[anchor] = describe(f)
          const pair = match[anchor + "/" + rb + "/" + tech] ??= {}
          inc(pair, "trials")
          if (f?.valid) inc(pair, "in")
        }
        if (details) console.log(JSON.stringify(row))
      }
    }
  }
}
const out = details ? console.error : console.log
out(JSON.stringify({ totals, match }, null, 2))

// A controlled misread at an identical point, time and velocity. Change only
// the expected transverse spin. Strike the original ball with the blade that
// was solved for that expectation. No label edits or re-solving on a miss.
import assert from "node:assert/strict"
import { serveShot } from "../lib/table-tennis/catalog.mjs"
import { contactAt, simulateReturn, simulateServe, simulateWithPaddleMotion, spinAt } from "../lib/table-tennis/physics.mjs"
import { assessStroke } from "../lib/table-tennis/tactics.mjs"

// Paired = opposite response (block vs chop-block) to the same zone.
// Zero and +100 are deliberate stress inputs. A planned stroke need not
// be tactically appropriate for that false reading. Report separately.
const rows = process.argv.includes("--rows")
const groups = {}
const stats = { pairs: 0, skippedPair: 0, plans: 0, skippedPlan: 0, unavailable: 0 }
const round = n => Number.isFinite(n) ? +n.toFixed(4) : null

function misread(ball, s, top) {
  // Only a synthetic impact input. No claim about the flight leading to
  // this spin. The velocity-axis component, sidespin and all positions stay.
  // Insert the exact sample to avoid re-integrating the interval with
  // different Magnus acceleration before the prescribed contact.
  const [x, y] = s.v
  const f = (top - spinAt(s).top) / Math.hypot(x, y)
  const sample = { t: s.t, v: s.v, p: s.p, w: [s.w[0] - y * f, s.w[1] + x * f, s.w[2]] }
  const reboundStates = ball.reboundStates.filter(r => Math.abs(r.t - s.t) > 1e-9)
  reboundStates.push(sample)
  reboundStates.sort((a, b) => a.t - b.t)
  return { ...ball, reboundStates }
}

for (const myHand of ["right", "left"]) for (const hand of ["right", "left"]) {
  for (const rubber of ["longOx", "longSponge"]) for (const strength of ["light", "medium", "heavy"]) {
    const hands = { myHand, hand, rubbers: { opponent: { bh: rubber } } }
    const serve = simulateServe(serveShot("topspin", "top", "bh-long", strength, -1, undefined, "fast"), "me", hands)
    for (const receive of ["bh-long", "mid-long", "fh-long"]) {
      stats.pairs++
      const pair = ["bhKnock", "bhBlock"].map(tech => {
        const a = assessStroke(serve, tech, hands)
        if (!a.allowed || a.positioning?.reachStatus === "missed") return null
        return simulateReturn(serve, { tech, zone: receive, contactTime: a.contactTime }, "opponent", hands)
      })
      if (!pair.every(b => b?.valid && b.zone === receive)) { stats.skippedPair++; continue }
      for (const [i, ball] of pair.entries()) {
        const side = receive === "fh-long" ? "fh" : "bh"
        for (const kind of ["HighUnder", "RushUnder", "PushControl"]) {
          const tech = side + kind
          const check = assessStroke(ball, tech, hands, serve.origin, { previousShot: serve })
          const t = check.contactTime
          const other = t && contactAt(pair[1-i], t, { hands })
          for (const zone of ["bh-long", "mid-long", "fh-long"]) {
            stats.plans++
            const step = { tech, contactTime: t, zone }
            const ideal = check.allowed && check.positioning.reachStatus !== "missed" &&
              simulateReturn(ball, step, "me", hands)
            if (!ideal?.valid || ideal.zone !== zone || !other?.available) { stats.skippedPlan++; continue }
            const actual = contactAt(ball, t, { hands })
            for (const [hypothesis, top] of [["paired", other.top], ["dead", 0], ["top", 100]]) {
              const expected = misread(ball, actual, top)
              const at = contactAt(expected, t, { hands })
              assert.deepEqual(at.v, actual.v)
              assert.deepEqual(at.p, actual.p)
              assert.equal(at.side, actual.side)
              assert.ok(Math.abs(at.top - top) < 0.01)
              const plan = simulateReturn(expected, step, "me", hands)
              if (!plan?.valid || plan.zone !== zone) { stats.unavailable++; continue }
              const { racketNormal: normal, racketVelocity: velocity } = plan.provenance.solved
              const strike = b => simulateWithPaddleMotion(b, step, { normal, velocity }, "me", hands)
              const replay = strike(expected)
              assert.ok(replay.valid && Math.abs(replay.targetError - plan.targetError) < 1e-6)
              const result = strike(ball)
              const group = groups[[rubber, ball.tech, hypothesis].join("/")] ??=
                { n: 0, in: 0, onTarget: 0, net: 0, out: 0, other: 0, lower: 0, gapN: 0 }
              group.n++
              if (result.valid) {
                group.in++
                if (result.zone === zone) group.onTarget++
              } else if (["net", "out"].includes(result.status)) group[result.status]++
              else group.other++
              const gap = result.net?.clearance
              if (Number.isFinite(gap)) {
                group.gapN++
                if (gap < ideal.net.clearance) group.lower++
              }
              if (rows) console.log(JSON.stringify({
                myHand, hand, rubber, strength, receive, actual: ball.tech, tech, zone, t, hypothesis,
                expected: round(top), received: round(actual.top), gap: round(gap),
                correct: round(ideal.net.clearance), status: result.valid ? "in" : result.status,
                landing: result.zone, error: round(result.targetError),
              }))
            }
          }
        }
      }
    }
  }
}
assert.ok(Object.keys(groups).length && stats.plans > stats.skippedPlan)
const report = JSON.stringify({ stats, groups }, null, 2)
if (rows) console.error(report)
else console.log(report)

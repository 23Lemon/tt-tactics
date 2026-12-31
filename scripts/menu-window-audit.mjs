// Inspect every enabled menu entry, including strokes that have a contact
// window but no automatically solved target. Do not count those as routes.
import { beginnerServesFor } from "../lib/table-tennis/beginner-serves.mjs"
import { SERVES, STROKES, ZONES, serveShot } from "../lib/table-tennis/catalog.mjs"
import { RUBBERS } from "../lib/table-tennis/rubbers.mjs"
import { classifyRouteFailure } from "../lib/table-tennis/line-quality.mjs"
import { optionsFor, strokePlacementIssue } from "../lib/table-tennis/tactics.mjs"
import * as domain from "../app/rally/rally-domain.mjs"

const groups = {}
const failures = []
const edges = Object.entries(SERVES).flatMap(([family, { spins }]) =>
  spins.flatMap(spin => ZONES.flatMap(({ id }) => ["light", "heavy"].map((strength, i) => ({
    key: [family, spin, id, strength].join("/"),
    shot: serveShot(family, spin, id, strength, i ? 0 : -1, undefined, i ? "fast" : "slow"),
  })))))
for (const group of ["library", "edges"]) {
  for (const hand of group === "edges" ? ["right"] : ["right", "left"]) for (const rubber of Object.keys(RUBBERS)) {
    const id = [group, hand, rubber].join("/")
    const stats = groups[id] = { feeds: 0, allowed: 0, tight: 0, needsPlacement: 0, unresolved: 0, valid: 0 }
    const player = domain.createDraft("receive", "right", hand, { me: { fh: rubber, bh: rubber } })
    for (const { key, shot } of group === "edges" ? edges : beginnerServesFor("receive", player)) {
      const draft = domain.updateServe(player, shot)
      const results = domain.getAnalysis(draft)
      if (!results[0]?.valid) { failures.push([id, key, "serve"]); continue }
      stats.feeds++
      const plans = optionsFor(results[0], draft, [], { expanded: true, mode: "feasibleOnly" })
      for (const [tech, choice] of Object.entries(domain.manualChoices(draft, 1, results))) {
        if (STROKES[tech].legacy || STROKES[tech].menuTech || !choice.allowed) continue
        stats.allowed++
        const plan = plans.find(o => o.tech === tech)
        const after = domain.chooseStroke(draft, 1, { tech })
        const step = after.steps[1], result = domain.getAnalysis(after)[1]
        const failure = classifyRouteFailure(step, result, step.zone)
        const note = reason => failures.push([id, key, tech, reason])
        if (plan && choice.needsPlacement) note("falseAlarm")
        if (!plan) {
          if (choice.needsPlacement && choice.conditional && choice.hint && choice.summary) stats.needsPlacement++
          else note("unannouncedFallback")
        }
        if (failure.kind !== "none" || strokePlacementIssue(step, result)) {
          stats.unresolved++
          if (plan || domain.getStatus(after).invalidIndex !== 1) note(failure.kind)
          continue
        }
        stats.valid++
        if (result.rubber !== rubber) note("surface")
        if (plan && plan.contactTime !== result.contactTime) note("time")
        if (plan?.lineQuality.margins.netRisk === "tight") {
          stats.tight++
          if (!choice.conditional || choice.priority) note("unqualifiedTight")
        }
      }
    }
  }
}
console.log(JSON.stringify({ groups, failureCount: failures.length, examples: failures.slice(0, 8) }, null, 2))
if (failures.length) process.exitCode = 1

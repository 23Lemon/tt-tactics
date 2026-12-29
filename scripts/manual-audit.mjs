// Compare an explicit face and the same physical rubber in the normal
// orientation. Each branch uses a fresh synthetic draft. No stored data.
import { beginnerServesFor } from "../lib/table-tennis/beginner-serves.mjs"
import { STROKES, strokeFace } from "../lib/table-tennis/catalog.mjs"
import { RUBBERS } from "../lib/table-tennis/rubbers.mjs"
import { evaluateLineQuality } from "../lib/table-tennis/line-quality.mjs"
import { optionsFor, strokePlacementIssue } from "../lib/table-tennis/tactics.mjs"
import * as domain from "../app/rally/rally-domain.mjs"

const quick = process.argv.includes("--quick")
const failures = {}
const groups = {}
const count = (key, sample) => {
  const f = failures[key] ??= { n: 0, examples: [] }
  f.n++
  if (f.examples.length < 4) f.examples.push(sample)
}
const actors = quick ? ["me"] : ["me", "opponent"]
const pairs = quick ? ["RR"] : ["RR", "RL", "LR", "LL"]
for (const actor of actors) for (const pair of pairs) {
  const myHand = pair[0] === "R" ? "right" : "left"
  const hand = pair[1] === "R" ? "right" : "left"
  const mode = actor === "me" ? "receive" : "serve"
  // Hold the incoming ball fixed, including the server's actual rubber.
  const catalog = beginnerServesFor(mode, { myHand, hand })
  for (const rubber of Object.keys(RUBBERS)) for (const face of quick ? ["bh"] : ["fh", "bh"]) {
    const alt = face === "fh" ? "bh" : "fh"
    const group = groups[[actor, pair, rubber, face].join("/")] = { normal: 0, twiddle: 0, penhold: 0, nonDefault: 0 }
    const base = domain.createDraft(mode, myHand, hand, { [actor]: { [face]: rubber } })
    const turned = domain.createDraft(mode, myHand, hand, { [actor]: { [alt]: rubber } })
    for (const { shot, key } of catalog) {
      const reference = domain.updateServe(base, shot)
      const [incoming] = domain.getAnalysis(reference)
      const plans = optionsFor(incoming, reference, [], { expanded: true, mode: "feasibleOnly" })
        .filter(option => strokeFace(option.tech) === face)
      for (const twiddle of [false, true]) {
        const draft = twiddle ? domain.updateServe(turned, shot) : reference
        const results = domain.getAnalysis(draft)
        const menu = domain.manualChoices?.(draft, 1, results, twiddle)
        const explicitFace = twiddle ? alt : undefined
        for (const plan of plans) {
          const tech = plan.tech
          const id = [actor, pair, rubber, face, key, tech, twiddle]
          group[twiddle ? "twiddle" : "normal"]++
          if (tech === "bhPenhold") group.penhold++
          const entry = menu?.[tech] ?? domain.assessChoice(draft, 1, tech, results, explicitFace)
          if (!entry.allowed) {
            count("hiddenInMenu", id)
            continue
          }
          if (entry.contactRegime === "offTable" && entry.hint?.includes("上步进台")) count("menuTiming", id)
          const next = domain.chooseStroke(draft, 1, { tech, face: explicitFace })
          const step = next.steps[1]
          const ball = domain.getAnalysis(next)[1]
          if (step.contactTime != null) group.nonDefault++
          if (!ball?.valid || ball.zone !== step.zone || strokePlacementIssue(step, ball)) {
            count("invalid", id)
            continue
          }
          if (step.face !== explicitFace || ball.rubber !== rubber || ball.face !== (explicitFace ?? face)) count("surface", id)
          if (!plan.conditional && evaluateLineQuality(incoming, step, ball, draft)?.isPoorQuality) count("poor", id)
          if (Math.abs(ball.contactTime - plan.contactTime) > 1e-4) count("time", id)
          if (step.zone !== plan.zone) count("placement", id)
          if (!STROKES[step.tech] || step.tech !== tech) count("wrongStroke", id)
        }
      }
    }
  }
}
const totals = Object.values(groups).reduce((acc, row) => {
  for (const [k, n] of Object.entries(row)) acc[k] = (acc[k] ?? 0) + n
  return acc
}, {})
console.log(JSON.stringify({ quick, totals, failures, groups }, null, 2))
if (Object.keys(failures).length) process.exitCode = 1

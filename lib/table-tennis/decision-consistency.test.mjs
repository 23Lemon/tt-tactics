import assert from "node:assert/strict"
import test from "node:test"
import { serveShot } from "./catalog.mjs"
import { simulateServe } from "./physics.mjs"
import { optionsFor } from "./tactics.mjs"
import { evaluateBeginnerBoard } from "./beginner-policy.mjs"

const long = bh => ({ myHand: "right", hand: "right", rubbers: { me: { bh } } })

test("借力不足是线路条件。不能把主动送到落点的减力挡排成无条件首选", () => {
  for (const bh of ["longOx", "longSponge"]) {
    const h = long(bh)
    for (const [zone, pace] of [["bh-short", "normal"], ["bh-long", "slow"], ["bh-long", "normal"]]) {
      const b = simulateServe(serveShot("plain", "dead", zone, "medium", -1, undefined, pace), "opponent", h)
      const options = optionsFor(b, h)
      const soft = options.find(o => o.tech === "bhSoftBlock")
      assert.ok(soft)
      if (soft.lineQuality.kinematics.needsForwardHelp) {
        assert.ok(soft.conditional && !soft.priority)
        assert.match(soft.condition, /补力|向前送/)
        assert.match(soft.structuredAdvice.why, /补力|往前送|向前送/)
      }
      if (bh !== "longOx") continue
      const cards = evaluateBeginnerBoard({ mode: "receive", index: 1, hands: h, incoming: b }).cards
      const block = cards.find(o => ["bhBlock", "bhSoftBlock"].includes(o.tech))
      assert.ok(block, zone)
      const { addedNormal, passiveNormal } = block.simBall.provenance.solved
      if (addedNormal > passiveNormal) {
        assert.doesNotMatch(block.tip, /减力|卸力|借力挡/)
        assert.match(block.tip, /补力|前送/)
      }
    }
    const fast = simulateServe(serveShot("topspin", "top", "bh-long", "medium", -1, undefined, "fast"), "opponent", h)
    const variation = optionsFor(fast, h).find(o => o.tech === "bhSoftBlock")
    assert.ok(variation && !variation.lineQuality.kinematics.needsForwardHelp)
    assert.doesNotMatch(variation.condition, /补力|向前送/)
  }
})

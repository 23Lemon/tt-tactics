import assert from "node:assert/strict"
import test from "node:test"
import { serveShot, serveSpinName } from "./catalog.mjs"
import { RUBBERS } from "./rubbers.mjs"
import { simulateServe, spinDescription, spinStages } from "./physics.mjs"
import { describeServeDisplay } from "./serve-display.mjs"

test("两种发球视角和七种拍面都保留动作，并独立显示模拟旋转", () => {
  for (const actor of ["me", "opponent"]) for (const hand of ["right", "left"]) {
    for (const rubber of Object.keys(RUBBERS)) {
      const hands = { myHand: hand, hand, rubbers: { [actor]: { fh: rubber } } }
      for (const [family, spin] of [["plain", "dead"], ["plain", "under"], ["hook", "sideUnder"], ["topspin", "top"]]) {
        const shot = serveShot(family, spin, "bh-long")
        const copy = structuredClone(shot)
        const outcome = simulateServe(shot, actor, hands)
        assert.ok(outcome.valid)
        const info = describeServeDisplay(shot, actor, hands, { outcome })
        assert.equal(info.actionSpin, serveSpinName(shot, actor, hands))
        assert.equal(info.actualSpin, spinDescription(outcome))
        assert.equal(info.rubber, rubber)
        assert.deepEqual(info, describeServeDisplay({ ...shot, rubbers: hands.rubbers }, actor, { hand, myHand: hand }))
        assert.ok([info.cardHeading, info.cardCaption].some(text => text.includes(info.actualSpin)))
        if (info.differs) {
          assert.ok(info.editorNote.includes(info.actionSpin))
          assert.ok(info.editorNote.includes(info.actualSpin))
          assert.ok(info.displayName.includes(info.actualSpin))
        }
        assert.deepEqual(shot, copy)
      }
    }
  }
})

test("基准不转保留手法名，在卡片和汇总中交代弹后的弱上旋", () => {
  const shot = serveShot("plain", "dead", "fh-short")
  const info = describeServeDisplay(shot)
  assert.equal(info.cardHeading, "不转")
  assert.equal(info.cardCaption, "弹后弱上旋")
  assert.equal(info.displayName, "不转（弹后弱上旋）")
  const stages = spinStages(simulateServe(shot, "me", {}))
  assert.ok(stages.referenceOnly)
  assert.equal(spinDescription(stages.reception), info.actualSpin)
  assert.notEqual(spinDescription(stages.launch), info.actualSpin)
  assert.ok(stages.launch.top < stages.serviceBounce.top && stages.serviceBounce.top < stages.receivingBounce.top)
})

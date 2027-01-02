import assert from "node:assert/strict"
import test from "node:test"
import { serveShot } from "./catalog.mjs"
import { COURT, simulateReturn, simulateServe, simulateWithPaddleMotion } from "./physics.mjs"
import { assessStroke, evaluateLineQuality, explainShotChoice, optionsFor } from "./tactics.mjs"
import { buildCoachTip, evaluateBeginnerBoard } from "./beginner-policy.mjs"

const hands = { myHand: "right", hand: "right" }
const fast = simulateServe(serveShot("topspin", "top", "bh-long", "medium", -1, undefined, "fast"), "opponent", hands)
const under = simulateServe(serveShot("plain", "under", "bh-long", "medium", -1), "me", hands)
const loop = tech => simulateReturn(under, { tech, zone: "bh-long" }, "opponent", hands)

test("奔球、前冲和高吊的普通反手挡，比较实际借力和挥拍贡献，不能靠改提示过关", () => {
  for (const incoming of [fast, loop("bhRushUnder"), loop("bhHighUnder")]) {
    for (const bh of ["inverted", "short", "raw"]) {
      const h = { ...hands, rubbers: { me: { bh } } }
      const shot = { tech: "bhBlock", zone: "bh-long" }
      const result = simulateReturn(incoming, shot, "me", h)
      assert.ok(result.valid && result.zone === shot.zone)
      const { addedNormal, passiveNormal } = result.provenance.solved
      assert.ok(passiveNormal > addedNormal)
      const q = evaluateLineQuality(incoming, shot, result, h)
      assert.ok(!q.kinematics.needsForwardHelp && !q.isPoorQuality)
      const assessment = assessStroke(incoming, shot.tech, h)
      const tip = buildCoachTip({ ...shot, actualRubber: bh, lineQuality: q, facts: assessment.facts }, { incoming })
      assert.doesNotMatch(tip, /补力/)
      assert.doesNotMatch(explainShotChoice(incoming, shot, result, h, { assessment, lineQuality: q }).why, /借力不够|补力/)
    }
  }
})

test("长胶快球磕与削仍下扫，普通深度留有拍形余量，指定深点不得偷换", () => {
  for (const incoming of [fast, loop("bhRushUnder")]) {
    for (const bh of ["longOx", "longSponge"]) {
      const h = { ...hands, rubbers: { me: { bh } } }
      for (const tech of ["bhKnock", "bhChop"]) {
        const shot = { tech, zone: "bh-long" }
        const r = simulateReturn(incoming, shot, "me", h)
        assert.ok(r.valid && r.top < -80)
        const { racketNormal: n, racketVelocity: velocity } = r.provenance.solved
        assert.ok(velocity[2] < 0)
        // Local regression envelope for these feeds, not a physical speed limit.
        assert.ok(Math.hypot(...r.points[0].v) < 8)
        if (tech === "bhChop") continue
        const q = evaluateLineQuality(incoming, shot, r, h)
        if (q.kinematics.needsForwardHelp) {
          assert.doesNotMatch(explainShotChoice(incoming, shot, r, h, { lineQuality: q }).why, /收住向前的力/)
        }
        const yaw = Math.atan2(n[0], n[1])
        const perturbed = [-2, 2].map(degrees => {
          const pitch = Math.asin(n[2]) + degrees * Math.PI / 180
          const normal = [Math.sin(yaw) * Math.cos(pitch), Math.cos(yaw) * Math.cos(pitch), Math.sin(pitch)]
          return simulateWithPaddleMotion(incoming, shot, { normal, velocity }, "me", h)
        })
        assert.ok(perturbed.some(x => x.valid))
        const point = { lateral: -.48 / COURT.halfWidth, depth: 1.13 / COURT.halfLength }
        const deep = simulateReturn(incoming, { ...shot, point, contactTime: r.contactTime }, "me", h)
        assert.ok(deep.valid && Math.abs(deep.landing[1] - 1.13) < .005)
        assert.equal(deep.contactTime, r.contactTime)
      }
    }
  }
})

test("普通长下旋起板先找高点，低于网的边缘弹击仅供有条件试练", () => {
  for (const bh of ["short", "raw"]) for (const strength of ["light", "medium", "heavy"]) {
    const h = { ...hands, rubbers: { me: { bh } } }
    const incoming = simulateServe(serveShot("plain", "under", "bh-long", strength, -1), "opponent", h)
    const options = optionsFor(incoming, h)
    const lift = options.find(o => o.tech === (bh === "raw" ? "bhLiftUnder" : "bhShortLiftUnder"))
    assert.equal(lift.facts.phase, "apex")
    const punch = options.find(o => o.tech === "bhPunchUnder")
    const cards = evaluateBeginnerBoard({ mode: "receive", index: 1, hands: h, incoming }).cards
    assert.ok(cards.length && !cards.some(c => c.tech === "bhPunchUnder"))
    if (strength === "heavy") {
      assert.equal(punch, undefined)
      continue
    }
    assert.ok(punch.conditional && !punch.facts.highEnough)
    assert.match(punch.condition, /高点.*前上弹/)
    assert.ok(simulateReturn(incoming, punch, "me", h).valid)
    assert.equal(assessStroke(incoming, "bhPunchUnder", h, null, { contactTime: .205 }).allowed, false)
  }
})

test("慢而高的挡球不等于高吊，可有条件推接。强上旋和下旋仍不推", () => {
  const b = simulateServe(serveShot("topspin", "top", "bh-long", "medium", -1, undefined, "fast"), "me", hands)
  const high = simulateReturn(b, { tech: "bhBlock", zone: "mid-long" }, "opponent", hands)
  const push = assessStroke(high, "bhFlatPush", hands)
  assert.ok(push.allowed && push.conditional && push.facts.incoming.highArc)
  assert.match(push.reason, /压住拍形/)
  for (const ball of [loop("bhHighUnder"), under, fast]) assert.equal(assessStroke(ball, "bhFlatPush", hands).allowed, false)
})

test("短球追身，搓接提示同时交代上步和让肘", () => {
  const incoming = simulateServe(serveShot("plain", "under", "mid-short", "medium", -1), "opponent", hands)
  assert.ok(incoming.short)
  const opt = { tech: "bhPushControl", zone: "mid-long", facts: { elbowJam: true } }
  assert.match(buildCoachTip(opt, { incoming }), /上步.*肘.*中路/)
})

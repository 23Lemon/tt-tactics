import assert from "node:assert/strict"
import test from "node:test"
import { SERVES, STROKES, ZONES, matchesStroke, serveShot } from "../../lib/table-tennis/catalog.mjs"
import { simulateServe, simulateReturn } from "../../lib/table-tennis/physics.mjs"
import { assessStroke, optionsFor } from "../../lib/table-tennis/tactics.mjs"
import { validateRoundReview } from "../../lib/table-tennis/round-review.mjs"
import { exportRoutine, importRoutine } from "../../lib/table-tennis/sharing.mjs"
import { chooseStroke, createDraft, getAnalysis, getStatus, getSuggestions, goTo, moveLanding, updateServe } from "./rally-domain.mjs"

const hands = { myHand: "right", hand: "right" }

test("反手长的不转和上旋可侧身正手拉，短球不允许完整引拍", () => {
  for (const shot of [serveShot("plain", "dead", "bh-long"), serveShot("topspin", "top", "bh-long")]) {
    const ball = simulateServe(shot, "opponent", hands)
    const pivot = optionsFor(ball, hands).find(option => option.tech === "pivotLoopTop")
    assert.ok(pivot?.conditional)
    assert.ok(simulateReturn(ball, pivot, "me", hands)?.valid)
  }
  const short = simulateServe(serveShot("hook", "sideUnder", "bh-short"), "opponent", hands)
  assert.equal(assessStroke(short, "pivotLoopTop", hands).allowed, false)
  assert.equal(STROKES.bhRip.name, "反手撕")
  assert.equal(STROKES.bhDrive.name, "反手拨")
  assert.ok(matchesStroke("bhRip", "快撕"))
  assert.ok(matchesStroke("bhDrive", "快拨"))
})

test("正胶与生胶接发在 252 种默认胶面场景均有可行建议", () => {
  for (const rubber of ["short", "raw"]) {
    const players = { ...hands, rubbers: { opponent: { fh: rubber, bh: rubber } } }
    for (const [family, { spins }] of Object.entries(SERVES)) {
      for (const spin of spins) for (const { id } of ZONES) {
        const incoming = simulateServe(serveShot(family, spin, id), "me", players)
        assert.ok(optionsFor(incoming, players).length, [rubber, family, spin, id].join("/"))
      }
    }
  }
})

test("手工修改摆短或劈长的落点后，矛盾球路不能继续推进", () => {
  const draft = goTo(updateServe(createDraft(), serveShot("hook", "sideUnder", "fh-short")), 1)
  for (const [tech, aim, message] of [
    ["fhTouch", [.20, .75], /摆短预计从.*出台/],
    ["fhPush", [.80, .50], /劈长预计落得不够深/],
  ]) {
    const reply = moveLanding(chooseStroke(draft, 1, tech), 1, ...aim)
    const status = getStatus(reply)
    assert.equal(status.ready, false)
    assert.match(status.error, message)
    assert.equal(goTo(reply, 2), reply)
  }
})

test("实战可保存摆短出台，只有同发球的实际第二板计数影响排序", () => {
  const draft = goTo(updateServe(createDraft(), serveShot("hook", "side", "bh-short")), 1)
  const plan = [draft.steps[0], { tech: "bhSideBrush", zone: "mid-long" }, { tech: "fhLoopTop", zone: "mid-long" }]
  const base = { id: "f9776209-83f7-4fdb-9789-ad3b9e0c00b6", recordedAt: 2, entries: [
    { kind: "receive", board: 2, tech: "bhSideBrush", zone: "mid-long", count: 3 },
    { kind: "receive", board: 4, tech: "bhTouch", zone: "mid-short", count: 12 },
  ] }
  const rally = { mode: "serve", ...hands, route: 0, plan, shots: [null, { bounce: "side" }] }
  const checked = validateRoundReview({ ...base, rally })
  assert.equal(checked.rally.shots[1].bounce, "side")
  const counted = validateRoundReview({ ...base, rally: { ...rally, shots: [] } })
  const results = getAnalysis(draft)
  const [first] = getSuggestions(draft, 1, [], results, [{ reviews: [counted] }])
  assert.equal(first.tech, "bhSideBrush")
  assert.equal(first.observedCount, 3)
  assert.equal(first.observationTotal, 3)
  assert.equal(first.priority, false)
})

test("反手发球可以选直拍正面，旧套路默认按反手胶面", () => {
  const players = { ...hands, rubbers: { me: { fh: "short", bh: "raw" } } }
  const draft = createDraft("serve", hands.myHand, hands.hand, players.rubbers)
  const backhand = updateServe(draft, serveShot("backhand", "sideUnder", "bh-short"))
  const front = updateServe(backhand, { face: "fh" })
  const [ordinary] = getAnalysis(backhand)
  const [traditional] = getAnalysis(front)
  assert.equal(ordinary.rubber, "raw")
  assert.equal(traditional.rubber, "short")
  const steps = [{ ...front.steps[0], rubbers: players.rubbers }, { tech: "bhTouch", zone: "mid-short" }, { tech: "bhTouch", zone: "mid-short" }]
  const reloaded = importRoutine(exportRoutine({ ...hands, mode: "serve", status: "practice", title: "正面发球", steps }))
  assert.equal(reloaded.steps[0].face, "fh")
})

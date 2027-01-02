import assert from "node:assert/strict"
import test from "node:test"
import { SERVES, STROKES, ZONES, matchesStroke, serveShot } from "../../lib/table-tennis/catalog.mjs"
import { simulateServe, simulateReturn } from "../../lib/table-tennis/physics.mjs"
import { assessStroke, optionsFor } from "../../lib/table-tennis/tactics.mjs"
import { validateRoundReview } from "../../lib/table-tennis/round-review.mjs"
import { exportRoutine, importRoutine } from "../../lib/table-tennis/sharing.mjs"
import { chooseStroke, createDraft, getAnalysis, getLandingView, getStatus, getSuggestions, goTo, moveLanding, updateServe } from "./rally-domain.mjs"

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

test("预案不推测使用频率，我方保留比赛取舍；未观察到的组合不能借用优先预判", () => {
  const start = serveShot("hook", "sideUnder", "fh-short")
  const draft = goTo(updateServe(createDraft(), start), 1)
  const opp = getSuggestions(draft)
  assert.ok(opp.length > 1 && opp.every(o => !o.priority && !o.tied))
  const back = chooseStroke(draft, 1, opp[0])
  assert.ok(getSuggestions(back, 2).some(o => o.priority || o.tied))
  const plan = [draft.steps[0], { tech: "fhPushControl", zone: "bh-long" }, { tech: "bhHighUnder", zone: "bh-long" }]
  const counted = validateRoundReview({
    id: "1583a709-fe5b-4e93-87b5-1f1763ae3308", recordedAt: 3,
    entries: [{ kind: "receive", board: 2, tech: "fhPushControl", zone: "bh-long", count: 4 }],
    rally: { mode: "serve", ...hands, route: 0, plan, shots: [] },
  })
  const filtered = getSuggestions(draft, 1, ["touch"], getAnalysis(draft), [{ reviews: [counted] }])
  assert.ok(filtered.length && filtered.every(o => !o.observedCount && !o.priority && !o.tied))
})

test("用户手改线路、倒板或时刻，不能继续显示原线路的优先标签和实战次数", async () => {
  const { matchesSuggestedRoute } = await import("./rally-domain.mjs")
  const base = { tech: "bhBlock", zone: "mid-long", contactTime: 0.125, defaultContactTime: 0.125 }
  const shot = { tech: "bhBlock", zone: "mid-long" }
  assert.ok(matchesSuggestedRoute(shot, base))
  for (const change of [{ zone: "fh-long" }, { face: "fh" }, { point: { lateral: 0.1, depth: 0.8 } }, { contactTime: 0.09 }]) {
    assert.equal(matchesSuggestedRoute({ ...shot, ...change }, base), false)
  }
  assert.ok(matchesSuggestedRoute({ ...shot, contactTime: 0.09 }, { ...base, contactTime: 0.09 }))
})

test("胶面与线路驱动说明，对手只说观察和我方准备，移动目标要重算覆盖方向", async () => {
  const { getShotExplanation } = await import("./rally-domain.mjs")
  for (const hand of ["left", "right"]) {
    let d = updateServe(createDraft("serve", "right", hand, { opponent: { bh: "longOx" } }),
      serveShot("topspin", "top", "bh-long", "heavy", -1, undefined, "fast"))
    d = chooseStroke(d, 1, "bhKnock", "bh-long")
    const reply = getShotExplanation(d, 1)
    assert.match(reply.whenAndWhat, /对手.*磕.*长胶/)
    assert.match(reply.why, /我方送出上旋.*回球是下旋/)
    assert.match(reply.nextBoardWatch, /我方.*摩擦/)
    assert.doesNotMatch(reply.summary, /防我方|对手回到|一定会|最常/)
    const opening = chooseStroke(d, 2, "bhHighUnder", "bh-long")
    const backhand = getShotExplanation(opening, 2)
    assert.match(backhand.nextBoardWatch, /长胶.*磕/)
    const changed = chooseStroke(opening, 2, "bhHighUnder", "fh-long")
    const forehand = getShotExplanation(changed, 2)
    assert.match(forehand.where, /对手正手长/)
    assert.doesNotMatch(forehand.nextBoardWatch, /长胶/)
    assert.match(forehand.nextBoardWatch, hand === "right" ? /斜线到正手/ : /斜线到反手/)
    assert.notEqual(backhand.why, forehand.why)
  }
})

test("同技术取消倒板时使用建议实际胶面，原记录不随之改写", async () => {
  const start = updateServe(createDraft("receive", "right", "right", { me: { fh: "raw" } }),
    serveShot("topspin", "top", "bh-long"))
  const flipped = chooseStroke(start, 1, { tech: "bhBlock", zone: "bh-long", face: "fh" })
  const block = getSuggestions(flipped, 1).find(c => c.tech === "bhBlock")
  assert.ok(block)
  const reset = chooseStroke(flipped, 1, block)
  assert.equal(getAnalysis(flipped)[1].rubber, "raw")
  assert.equal(getAnalysis(reset)[1].rubber, "inverted")
  assert.equal(reset.steps[1].face, undefined)
  assert.equal(flipped.steps[1].face, "fh")
})

test("自选保留建议的备用触球时刻，倒板摆短用本板胶面找能回短的落点", async () => {
  const { manualChoices } = await import("./rally-domain.mjs")
  const { beginnerServesFor } = await import("../../lib/table-tennis/beginner-serves.mjs")
  const setup = (key, rubber) => {
    const draft = createDraft("receive", "right", "right", { me: { fh: rubber } })
    return updateServe(draft, beginnerServesFor("receive", draft).find(c => c.key === key).shot)
  }
  const a = setup("plainnb", "raw")
  const choices = manualChoices(a, 1)
  assert.ok(choices.bhDrive.allowed)
  const drive = chooseStroke(a, 1, { tech: "bhDrive" })
  assert.ok(getAnalysis(drive)[1].valid)
  assert.equal(getAnalysis(drive)[1].contactTime, choices.bhDrive.contactTime)
  const short = setup("plaindc", "short")
  const drop = chooseStroke(short, 1, { tech: "bhTouch", face: "fh" })
  const b = getAnalysis(drop)[1]
  assert.equal(b.rubber, "short")
  assert.ok(b.valid && b.short)
  const long = setup("pendulumub", "short")
  const flipped = manualChoices(long, 1, getAnalysis(long), true)
  assert.equal(flipped.bhPushControl.contactRegime, "offTable")
  assert.doesNotMatch(flipped.bhPushControl.hint, /上步进台/)
})

test("同来球同技术换胶面，可留作不同的末板方案并分别重开", async () => {
  const { previewFinalShot, addFinalShot, finalShotRoutes, buildRoutineSteps, fromRoutine, switchRoute } = await import("./rally-domain.mjs")
  const start = updateServe(createDraft("serve", "right", "right", { me: { fh: "raw" } }),
    serveShot("plain", "dead", "bh-long"))
  const receive = chooseStroke(start, 1, "bhLoopTop", "bh-long")
  const normal = chooseStroke(receive, 2, { tech: "bhBlock", zone: "bh-long" })
  const trial = previewFinalShot(normal, { tech: "bhBlock", face: "fh" })
  const both = addFinalShot(normal, trial)
  assert.equal(getAnalysis(trial)[2].rubber, "raw")
  assert.deepEqual(finalShotRoutes(both, 2).map(x => x.shot.face), [undefined, "fh"])
  const item = { ...hands, title: "两面挡", status: "practice", mode: "serve", steps: buildRoutineSteps(both) }
  const reopened = fromRoutine(importRoutine(exportRoutine(item)))
  assert.deepEqual(finalShotRoutes(reopened, 2).map(x => x.shot.face), [undefined, "fh"])
  const changed = goTo(switchRoute(reopened, 1), 2)
  assert.equal(changed.active, 2)
  assert.equal(getAnalysis(changed)[2].rubber, "raw")
  assert.deepEqual(changed.steps[2], trial.steps[2])
  assert.deepEqual(goTo(switchRoute(changed, 0), 2).steps[2], normal.steps[2])
})

test("已编好的下一板以所选方案为准，倒板反胶拨与原面长胶磕不能互相借用提示", async () => {
  const { fromRoutine, getShotExplanation } = await import("./rally-domain.mjs")
  const knock = { tech: "bhKnock", zone: "bh-long" }
  const loop = { tech: "bhHighUnder", zone: "bh-long" }
  const flipped = { tech: "bhDrive", zone: "mid-long", face: "fh", point: { lateral: 0, depth: .865 } }
  const first = { ...serveShot("topspin", "top", "bh-long", "medium", -1, undefined, "fast"),
    rubbers: { me: { bh: "longOx" } }, alternatives: [[knock, loop, flipped]] }
  const item = { mode: "receive", hand: "right", myHand: "right", steps: [first, knock, loop, knock] }
  const primary = fromRoutine(item)
  const secondary = fromRoutine(item, 1)
  assert.match(getShotExplanation(primary, 2).nextBoardWatch, /长胶.*反手磕/)
  const text = getShotExplanation(secondary, 2).nextBoardWatch
  assert.match(text, /我方.*倒板.*反胶.*反手拨/)
  const how = getShotExplanation(secondary, 3).whenAndWhat
  assert.match(how, /提前倒板.*反胶.*上升期.*反手拨/)
  assert.doesNotMatch(how, /期倒板/)
  assert.doesNotMatch(text, /长胶|磕/)
  assert.match(getShotExplanation(secondary, 1).nextBoardWatch, /对手.*高吊.*我方反手长.*上旋/)
})

test("下旋发反手长，长胶拱回，第三板改打生胶正手后不再预教反手拨弹", async () => {
  const { getShotExplanation } = await import("./rally-domain.mjs")
  let d = updateServe(createDraft("serve", "right", "right", { opponent: { bh: "longOx", fh: "raw" } }),
    serveShot("plain", "under", "bh-long"))
  d = chooseStroke(d, 1, "bhPipPush", "bh-long")
  d = chooseStroke(d, 2, "bhLoopTop", "bh-long")
  assert.match(getShotExplanation(d, 2).nextBoardWatch, /长胶/)
  d = chooseStroke(d, 2, "bhLoopTop", "fh-long")
  const changed = getShotExplanation(d, 2).nextBoardWatch
  assert.match(changed, /快带|快攻/)
  assert.doesNotMatch(changed, /长胶|拨|反手弹/)
})

test("调整上游落点后，明确重选时机才修复失效的拨球，保留拍面、叫法和连续点", async () => {
  const { getShotExplanation } = await import("./rally-domain.mjs")
  for (const hand of ["right", "left"]) for (const tech of ["fhDrive", "bhDrive"]) {
    const face = tech.startsWith("bh") ? "fh" : "bh"
    const draft = updateServe(createDraft("receive", hand, hand, { me: { [face === "fh" ? "bh" : "fh"]: "longOx" } }),
      serveShot("topspin", "top", tech.slice(0, 2) + "-long", "medium", -1, undefined, "fast"))
    const plain = { ...draft, rubbers: {} }
    const original = getSuggestions(plain, 1).find(o => o.tech === tech)
    const reply = chooseStroke(draft, 1, { ...original, face, label: "我练的拨", point: { lateral: -.55, depth: .78 } })
    assert.ok(reply.steps[1].contactTime > 0)
    assert.equal(getStatus(reply).invalidIndex, -1)
    const move = depth => moveLanding(reply, 0, 1 - depth, getLandingView(reply, 0).v)
    const changed = move(.55)
    const before = JSON.stringify(changed)
    const status = getStatus(changed)
    assert.equal(status.invalidIndex, 1)
    assert.equal(status.invalidKind, "timing")
    // A physical return can still be drawn with a stroke that misses its usable window.
    assert.equal(getShotExplanation(changed, 1), null)
    assert.match(status.error, /时机/)
    assert.equal(goTo(changed, 2), changed)
    assert.throws(() => chooseStroke(changed, 1, { tech, contactTime: reply.steps[1].contactTime }))
    for (const choice of [tech, status.retimedStep]) {
      const fixed = chooseStroke(changed, 1, choice)
      assert.equal(getStatus(fixed).invalidIndex, -1)
      assert.ok(getShotExplanation(fixed, 1)?.nextBoardWatch)
      assert.notEqual(getAnalysis(fixed)[1].contactTime, reply.steps[1].contactTime)
      assert.deepEqual({ ...fixed.steps[1], contactTime: undefined }, { ...reply.steps[1], contactTime: undefined })
    }
    assert.equal(JSON.stringify(changed), before)
    const valid = move(.92)
    assert.equal(getStatus(valid).invalidIndex, -1)
    assert.equal(chooseStroke(valid, 1, tech).steps[1].contactTime, reply.steps[1].contactTime)
    const wrong = { ...changed, steps: [changed.steps[0], { ...changed.steps[1], face: undefined }] }
    assert.equal(getStatus(wrong).invalidKind, "technique")
    assert.ok(!getStatus(wrong).retimedStep)
    assert.equal(getShotExplanation(wrong, 1), null)
    assert.throws(() => chooseStroke(wrong, 1, tech))
  }
})

test("自选摆短复查备用时机和同区外侧，贴网有条件，未解出常用落点时提前告知", async () => {
  const { manualChoices } = await import("./rally-domain.mjs")
  const { beginnerServesFor } = await import("../../lib/table-tennis/beginner-serves.mjs")
  const base = rubber => createDraft("receive", "right", "right", { me: { fh: rubber } })
  const raw = base("raw")
  const feed = key => updateServe(raw, beginnerServesFor("receive", raw).find(c => c.key === key).shot)
  const short = updateServe(base("short"), serveShot("pendulum", "sideUnder", "mid-short", "heavy", 0, undefined, "fast"))
  const choice = manualChoices(short, 1).fhTouch
  const touched = chooseStroke(short, 1, { tech: "fhTouch" })
  const b = getAnalysis(touched)[1]
  assert.ok(b.valid && b.short && b.top < -10 && b.zone === choice.zone)
  assert.ok(b.contactTime === choice.contactTime && !choice.needsPlacement)
  const tight = manualChoices(feed("plaindf"), 1).fhTouch
  assert.ok(tight.lineQuality?.requiresPrecision && tight.conditional && !tight.priority)
  assert.match(tight.hint, /贴网/)
  const unresolved = feed("plaindc")
  const entry = manualChoices(unresolved, 1).fhTouch
  assert.ok(entry.allowed && entry.needsPlacement && entry.conditional)
  assert.match(entry.summary, /落点.*手调/)
  const trial = chooseStroke(unresolved, 1, { tech: "fhTouch" })
  assert.equal(getStatus(trial).invalidIndex, 1)
  assert.equal(getAnalysis(trial)[1].status, "unresolved")
})

test("台内回摆只给一次进退提示，中路双面长胶按实际下旋准备拱刮", async () => {
  const { getShotExplanation } = await import("./rally-domain.mjs")
  const start = updateServe(createDraft(), serveShot("plain", "under", "mid-short"))
  const next = chooseStroke(start, 1, "bhTouch", "mid-short")
  const end = chooseStroke(next, 2, "fhTouch", "mid-short")
  const text = getShotExplanation(end, 2).nextBoardWatch
  assert.match(text, /近台|回摆/)
  assert.ok((text.match(/退半步/g) || []).length <= 1)
  const long = { ...next, rubbers: { me: { fh: "longOx", bh: "longOx" } } }
  const reply = getShotExplanation(long, 1)
  assert.match(reply.nextBoardWatch, /拱|刮/)
  assert.doesNotMatch(reply.nextBoardWatch, /搓或摆短/)
})

test("推荐开局比较不同回合，换器材后不沿用另一套胶皮的去重记录", async () => {
  const { getIdeas, applySteps } = await import("./rally-domain.mjs")
  for (const hand of ["right", "left"]) {
    const start = createDraft("serve", hand, hand)
    const { openers } = getIdeas(start)
    const chains = openers.map(o => o.steps.slice(1).map(s => [s.tech, s.zone].join("/")).join("|"))
    assert.equal(new Set(chains).size, chains.length)
    assert.ok(new Set(openers.map(o => o.steps[0].zone)).size >= 2)
    const other = openers.map(o => ({ ...start, steps: [{ ...o.steps[0], rubbers: { me: { bh: "short" } } }, ...o.steps.slice(1)] }))
    for (const item of other) delete item.rubbers
    assert.deepEqual(getIdeas(start, other).openers, openers)
    const mixed = createDraft("serve", hand, hand, { opponent: { bh: "longOx" } })
    const rehearsals = getIdeas(mixed).openers
    const outcomes = rehearsals.map(o => getStatus(applySteps(mixed, o.steps)))
    assert.ok(outcomes.every(o => o.complete))
    assert.ok(outcomes.some(o => o.results[1].rubber === "longOx"))
    assert.ok(getIdeas(mixed, [], ["none"]).openers.length === 0)
    const knock = getIdeas(mixed, [], ["pipKnock"]).openers
    assert.ok(knock.length && knock.every(o => o.steps[1].tech === "bhKnock"))
  }
})

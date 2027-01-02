import assert from "node:assert/strict"
import test from "node:test"
import {
  BEGINNER_FAMILY_ORDER,
  BEGINNER_LONG_OX_FAMILIES,
  BEGINNER_RUBBER_OPTIONS,
  BEGINNER_SERVES,
  BEGINNER_SERVE_BY_KEY,
  BEGINNER_TUTORIAL_KEYS,
  beginnerFamiliesFor,
  beginnerServesFor,
  beginnerTutorialKeysFor,
  hasOpponentLongPips,
  normalizeBeginnerRubbers,
  toBeginnerServeShot,
} from "./beginner-serves.mjs"
import {
  BEGINNER_ALLOWED_TECHS,
  beginnerTechDisplayName,
  buildCoachTip,
  evaluateBeginnerBoard,
  isSpecialTouchContext,
  isWeakUnderspin,
} from "./beginner-policy.mjs"
import { SERVES, serveShot, validateSteps } from "./catalog.mjs"
import { analyze, isHalfLong, simulateReturn, simulateServe, simulateWithPaddleMotion, spinDescription, verticalSpin } from "./physics.mjs"
import { exportRoutine, importRoutine } from "./sharing.mjs"
import { reserveContactTimes } from "./contact-windows.mjs"
import { assessStroke, evaluateLineQuality, optionsFor } from "./tactics.mjs"

const BANNED_COPY = /劈长|摆短|轻搓|侧身正手拉|侧拐|有转|蹭|别压太死|偏正手|偏反手|高吊|前冲|减力挡|正手拨|拧拉|反撕|反拉|削球|侧切|侧剌|抹|翻挑|侧挤|撇|直拍/
const OPPONENT_COACHING_COPY = /放松手腕|轻挡回去|调拍形|步法偏紧|提前移脚|先让开|上步轻碰|迎前补|稍往上带|稍压拍形|非下旋，|盯球到位|加摩擦|迎前打|压好拍形|抢上升期|亮拍迎前/
const UNGROUNDED_PREDICTION_COPY = /大概率|最常|容易失误|一定会|可能失误|习惯/
const METRIC_NUMBERS = /\d|ms|cm|m\/s/i

function runOpening(mode, key, hands, preferences = []) {
  const spec = BEGINNER_SERVE_BY_KEY[key]
  const shot0 = toBeginnerServeShot(spec)
  const b0 = simulateServe(shot0, mode === "serve" ? "me" : "opponent", hands)
  assert.ok(b0?.valid, `${mode}|${key} serve should be valid`)
  return { shot0, b0, b2: evaluateBeginnerBoard({ mode, index: 1, hands, incoming: b0, preferences }) }
}

test("发球目录顺序、28 球范围、长胶 8 球与实操教程顺序严格符合共识", () => {
  assert.deepEqual(BEGINNER_FAMILY_ORDER, ["pendulum", "reverse", "backhand", "hook", "plain", "topspin"])
  assert.deepEqual(
    BEGINNER_FAMILY_ORDER.map(f => SERVES[f].name),
    ["顺旋", "逆旋", "反手", "勾手", "转不转", "奔球"],
  )
  assert.equal(BEGINNER_SERVES.length, 28)
  assert.equal(BEGINNER_SERVES.some(s => s.key === "hooktm"), false)
  assert.deepEqual(BEGINNER_TUTORIAL_KEYS, ["pendulumub", "topspinam", "plainnf"])
  assert.deepEqual(BEGINNER_RUBBER_OPTIONS, ["inverted", "short", "raw", "longOx"])
  assert.deepEqual(BEGINNER_LONG_OX_FAMILIES, ["plain", "topspin"])

  // Opponent long pips on either face restricts BOTH modes to 8 non-sidespin serves & drops tutorial 1
  for (const rubbers of [
    { opponent: { bh: "longOx" } },
    { opponent: { fh: "longOx" } },
    { opponent: { fh: "longOx", bh: "longOx" } },
  ]) {
    const h = { myHand: "right", hand: "right", rubbers }
    assert.equal(hasOpponentLongPips(h), true)
    assert.deepEqual(beginnerFamiliesFor(h), ["plain", "topspin"])
    assert.deepEqual(beginnerTutorialKeysFor(h), ["topspinam", "plainnf"])
    for (const mode of ["serve", "receive"]) {
      const serves = beginnerServesFor(mode, h)
      assert.equal(serves.length, 8)
      assert.ok(serves.every(s => s.family === "plain" || s.family === "topspin"))
    }
  }

  // Normalization keeps short/raw/longOx and maps longSponge->longOx, anti->inverted without mutating input
  const rawDefaults = { me: { fh: "softAnti", bh: "longSponge" }, opponent: { fh: "short", bh: "raw" } }
  const normalized = normalizeBeginnerRubbers(rawDefaults)
  assert.deepEqual(normalized, { me: { bh: "longOx" }, opponent: { fh: "short", bh: "raw" } })
  assert.equal(rawDefaults.me.fh, "softAnti")
  assert.equal(rawDefaults.me.bh, "longSponge")
})

test("正手碰特例仅限我发不转正手短对方正手反胶，走真实校验、可保存分享且不影响自己编", () => {
  const handsRR = { myHand: "right", hand: "right", rubbers: {} }
  const handsRL = { myHand: "right", hand: "left", rubbers: {} }
  const handsBhLong = { myHand: "right", hand: "right", rubbers: { opponent: { bh: "longOx" } } }
  const handsFhShort = { myHand: "right", hand: "right", rubbers: { opponent: { fh: "short" } } }
  const handsFhLong = { myHand: "right", hand: "right", rubbers: { opponent: { fh: "longOx" } } }

  // Allowed contexts: serve + plainnf + opponent FH inverted (RR, RL, and bh-longOx)
  for (const hands of [handsRR, handsRL, handsBhLong]) {
    const { shot0, b0, b2 } = runOpening("serve", "plainnf", hands)
    assert.equal(b2.cards[0].name, "正手碰")
    assert.equal(b2.cards[0].zoneLabel, "中间长")
    assert.equal(b2.cards[0].title, "正手碰 → 中间长")
    assert.equal(b2.cards[0].tech, "fhBlock")
    assert.equal(b2.cards[0].stepSpec.label, "正手碰")
    assert.equal(b2.cards[0].isSpecialTouch, true)
    assert.equal(isSpecialTouchContext("serve", 1, b0, "fhBlock", hands), true)

    // Real engine assessStroke + simulateReturn + validateSteps + sharing roundtrip
    const assess = assessStroke(b0, "fhBlock", hands)
    assert.equal(assess.allowed, true)
    assert.equal(assess.conditional, true)
    const b1 = simulateReturn(b0, b2.cards[0].stepSpec, "opponent", hands)
    assert.ok(b1?.valid)
    const b3 = evaluateBeginnerBoard({ mode: "serve", index: 2, hands, incoming: b1, prevShot: b0 })
    assert.ok(b3.cards.length >= 2)
    if (hands === handsRR) assert.equal(b3.cards[0].title, "正手拉 → 正手长")
    if (hands === handsRL) assert.equal(b3.cards[0].title, "反手拉 → 正手长")

    const steps = [shot0, b2.cards[0].stepSpec, b3.cards[0].stepSpec]
    if (Object.keys(hands.rubbers).length) steps[0] = { ...steps[0], rubbers: hands.rubbers }
    const validated = validateSteps("serve", steps)
    assert.ok(validated, "正手碰线路必须通过 validateSteps")
    const analyzed = analyze("serve", hands, validated)
    assert.ok(analyzed.every(r => r?.valid), "正手碰线路必须通过真实物理 analyze")
    const shared = exportRoutine({
      title: "不转正手短正手碰",
      mode: "serve",
      myHand: hands.myHand,
      hand: hands.hand,
      status: "practice",
      category: "",
      note: "",
      steps: validated,
    })
    const reimported = importRoutine(shared)
    assert.equal(reimported.steps[1].tech, "fhBlock")
    assert.equal(reimported.steps[1].label, "正手碰")
    assert.equal(reimported.steps[1].zone, "mid-long")

    // Verify 自己编 default optionsFor is NOT polluted with fhBlock on plainnf,
    // while 自己编 retains legitimate editing freedom when moving fhBlock to another legal zone!
    const editorOpts = optionsFor(b0, hands)
    assert.equal(editorOpts.some(o => o.tech === "fhBlock"), false, "自己编默认推荐不得被正手碰特例改变")
    const editorMoved = simulateReturn(b0, { tech: "fhBlock", zone: "bh-long", label: "正手碰" }, "opponent", hands)
    assert.ok(editorMoved?.valid, "自己编中合法调整正手碰落点仍应放行")
    // Beginner library strictly restricts 正手碰 to 中间长 only
    assert.equal(b2.cards.filter(c => c.tech === "fhBlock").every(c => c.zone === "mid-long"), true)
  }

  // Disallowed contexts: receive mode, non-plainnf, opponent FH non-inverted
  assert.equal(runOpening("receive", "plainnf", handsRR).b2.cards.some(c => c.name === "正手碰"), false)
  assert.equal(runOpening("serve", "plaindf", handsRR).b2.cards.some(c => c.name === "正手碰"), false)
  assert.equal(runOpening("serve", "plainnf", handsFhShort).b2.cards.some(c => c.name === "正手碰"), false)
  assert.equal(runOpening("serve", "plainnf", handsFhLong).b2.cards.some(c => c.name === "正手碰"), false)
})

test("右右双反特例与最新技战术共识：挑打、顺旋搓序、两搓一拉、意外短球、慢高吊反拉、快压先挡、不常规搓、长胶磕回一拉一搓", () => {
  const handsRR = { myHand: "right", hand: "right", rubbers: {} }
  const handsRL = { myHand: "right", hand: "left", rubbers: {} }

  // 1. 勾手右侧上旋正手短 -> 对方正手挑到我正手长 (镜像左手 -> 反手长)
  const hookRR = runOpening("serve", "hooktf", handsRR)
  assert.ok(hookRR.b2.cards.some(c => c.title === "正手挑打 → 正手长"))
  const hookRL = runOpening("serve", "hooktf", handsRL)
  assert.ok(hookRL.b2.cards.some(c => c.title === "正手挑打 → 反手长"))

  // 2. 顺旋左侧下旋正手短 -> 先正手搓中间长再反手长
  const penduf = runOpening("serve", "pendulumuf", handsRR)
  assert.deepEqual(penduf.b2.cards.map(c => c.title), ["正手搓 → 中间长", "正手搓 → 反手长"])

  // 3. 顺旋侧下反手长 -> 两搓一拉，且对方拉起慢高吊时允许反拉（显示「反手拉」）
  const pendub = runOpening("serve", "pendulumub", handsRR)
  assert.deepEqual(
    pendub.b2.cards.map(c => c.title),
    ["反手搓 → 反手长", "反手搓 → 中间长", "反手拉下旋 → 反手长"],
  )
  const oppLoopCard = pendub.b2.cards[2]
  const myVsSlowHigh = evaluateBeginnerBoard({
    mode: "serve", index: 2, hands: handsRR, incoming: oppLoopCard.simBall, prevShot: pendub.b0,
  })
  const counter = myVsSlowHigh.cards.find(c => c.tech === "bhCounterLoop")
  assert.equal(counter.name, "反手拉")
  assert.match(counter.tip, /压拍迎着拉/)
  assert.notEqual(myVsSlowHigh.cards[0], counter, "身前空间偏紧且有更宽裕的紧凑接法时，反拉作为进阶选项")
  assert.ok(myVsSlowHigh.cards.some(c => c.name === "反手拨"))
  assert.ok(myVsSlowHigh.cards.some(c => c.name === "反手挡"))

  // Backhand long underspin: 反手拉下旋 first; 侧身拉下旋 only when slow & reachable (never 侧身正手拉)
  const myVsPushBh = evaluateBeginnerBoard({
    mode: "serve", index: 2, hands: handsRR, incoming: pendub.b2.cards[0].simBall, prevShot: pendub.b0,
  })
  assert.equal(myVsPushBh.cards[0].name, "反手拉下旋")
  const pivotCard = myVsPushBh.cards.find(c => c.tech.startsWith("pivot"))
  assert.ok(pivotCard)
  assert.equal(pivotCard.name, "侧身拉下旋")
  assert.match(pivotCard.tip, /提前到位才侧身拉/)

  // 4. All 8 long topspin/side-topspin serves give opponent reasonable FH/BH loop threat
  const expectedOppLoops = {
    pendulumtb: "反手拉", pendulumtm: "正手拉", reversetm: "反手拉",
    backhandtb: "反手拉", hooktb: "反手拉", topspinal: "正手拉", topspinam: "正手拉", topspinab: "反手拉",
  }
  for (const [key, expectedLoop] of Object.entries(expectedOppLoops)) {
    const { b2 } = runOpening("serve", key, handsRR)
    assert.ok(b2.cards.some(c => c.name === expectedLoop), `serve|${key} should include opponent ${expectedLoop}`)
  }

  // 5. Fast wide-angle opponent loop -> 快压身先挡 + 大角先移脚 tip
  const topAm = runOpening("serve", "topspinam", handsRR)
  const oppFhLoop = topAm.b2.cards.find(c => c.name === "正手拉")
  assert.ok(oppFhLoop)
  const myVsFastWide = evaluateBeginnerBoard({
    mode: "serve", index: 2, hands: handsRR, incoming: oppFhLoop.simBall, prevShot: topAm.b0,
  })
  assert.equal(myVsFastWide.cards[0].name, "正手挡", "快压大角应先挡")
  assert.match(myVsFastWide.cards[0].tip, /移脚/)

  // 6. Real accidental short push on pure short underspin (plaindf) -> 叫搓→反手短，不叫轻搓或摆短
  const plainDf = runOpening("serve", "plaindf", handsRR)
  const shortPush = plainDf.b2.cards.find(c => c.zone.endsWith("-short"))
  assert.ok(shortPush, "plaindf 应允许少量真实意外短搓")
  assert.equal(shortPush.name, "正手搓")
  assert.equal(shortPush.simBall.short, true)
  assert.equal(verticalSpin(shortPush.simBall), "under")
  const myVsAccidentalShort = evaluateBeginnerBoard({
    mode: "serve", index: 2, hands: handsRR, incoming: shortPush.simBall, prevShot: plainDf.b0,
  })
  assert.ok(myVsAccidentalShort.cards.length >= 1)
  assert.ok(myVsAccidentalShort.cards.every(c => !c.tech.endsWith("Flip")), "真实短下旋绝不挑下旋")

  // 7. Ordinary long neutral ball (receive|plainnb): 我方不常规搓!
  const rcvPlainNb = runOpening("receive", "plainnb", handsRR)
  assert.equal(rcvPlainNb.b2.cards.some(c => c.tech.includes("PushControl")), false, "不转长球我方不常规搓")
  assert.equal(rcvPlainNb.b2.cards[0].name, "反手拉")

  // 8. Receive Board 4 after opponent slow block -> 继续拉, NO 反手拨 when too slow to borrow!
  const rcvTopAm = runOpening("receive", "topspinam", handsRR)
  const myRcvLoop = rcvTopAm.b2.cards[0]
  const oppB3 = evaluateBeginnerBoard({
    mode: "receive", index: 2, hands: handsRR, incoming: myRcvLoop.simBall, prevShot: rcvTopAm.b0,
  })
  const oppSlowBlk = oppB3.cards.find(c => (c.tech === "bhBlock" || c.tech === "fhBlock") && c.zone === "mid-long")
  assert.ok(oppSlowBlk, `expected slow block on B3, got ${oppB3.cards.map(c => c.title).join(", ")}`)
  const myB4 = evaluateBeginnerBoard({
    mode: "receive", index: 3, hands: handsRR, incoming: oppSlowBlk.simBall, prevShot: myRcvLoop.simBall,
  })
  assert.ok(myB4.cards[0].name === "正手拉" || myB4.cards[0].name === "反手拉", "接发第四板慢挡继续拉")
  assert.equal(myB4.cards.some(c => c.tech === "bhDrive"), false, "慢挡不适合借力时不出反手拨")

  // 9. Weak underspin from raw/short pips push -> 显示「拉」+ 「稍往上带，别提太多」
  const oppRawBh = { myHand: "right", hand: "right", rubbers: { opponent: { bh: "raw" } } }
  const pendRaw = runOpening("serve", "pendulumub", oppRawBh)
  const rawPushBh = pendRaw.b2.cards.find(c => c.tech === "bhPushControl" && c.zone === "bh-long")
  assert.ok(rawPushBh)
  assert.equal(isWeakUnderspin(rawPushBh.simBall), true)
  const myVsRawPush = evaluateBeginnerBoard({
    mode: "serve", index: 2, hands: oppRawBh, incoming: rawPushBh.simBall, prevShot: pendRaw.b0,
  })
  assert.equal(myVsRawPush.cards[0].name, "反手拉")
  assert.equal(myVsRawPush.cards[0].tip, "稍往上带，别提太多")

  // 10. Pips block sinking (raw block -> neutral, NOT underspin):
  // - Wide FH corner (fh-long from side stance): Priority 1 (到位) -> 大角移脚
  // - Mid-long (elbow): Priority 1 (到位) -> 让开
  // - In-front wing (bh-long): Priority 2 (旋转误判) -> 迎前加摩擦!
  const topRaw = runOpening("serve", "topspinab", oppRawBh)
  const rawBlkMid = topRaw.b2.cards.find(c => c.tech === "bhBlock" && c.zone === "mid-long")
  assert.ok(rawBlkMid)
  assert.notEqual(verticalSpin(rawBlkMid.simBall), "under")
  const myVsMidRaw = evaluateBeginnerBoard({ mode: "serve", index: 2, hands: oppRawBh, incoming: rawBlkMid.simBall, prevShot: topRaw.b0 })
  assert.match(myVsMidRaw.cards[0].tip, /让开/)

  const cleanRawBh = simulateReturn(topRaw.b0, { tech: "bhBlock", zone: "bh-long" }, "opponent", oppRawBh)
  assert.ok(cleanRawBh?.valid)
  assert.notEqual(verticalSpin(cleanRawBh), "under")
  const myVsBhRaw = evaluateBeginnerBoard({ mode: "serve", index: 2, hands: oppRawBh, incoming: cleanRawBh, prevShot: topRaw.b0 })
  assert.match(myVsBhRaw.cards[0].tip, /迎前加摩擦/)

  // 11. Long-pips knock reversing strong topspin -> 一拉一搓 (拉下旋 + 搓) + 多加摩擦!
  const oppLongBh = { myHand: "right", hand: "right", rubbers: { opponent: { bh: "longOx" } } }
  const topLong = runOpening("serve", "topspinab", oppLongBh)
  const longKnock = topLong.b2.cards.find(c => c.tech === "bhKnock")
  assert.ok(longKnock)
  assert.equal(verticalSpin(longKnock.simBall), "under")
  const myVsKnock = evaluateBeginnerBoard({
    mode: "serve", index: 2, hands: oppLongBh, incoming: longKnock.simBall, prevShot: topLong.b0,
  })
  assert.equal(myVsKnock.cards.length, 2)
  assert.equal(myVsKnock.cards[0].name, "反手拉下旋")
  assert.match(myVsKnock.cards[0].tip, /是下旋.*多加摩擦/)
  assert.equal(myVsKnock.cards[1].name, "反手搓")

  // 12. Half-long high-arc underspin loop uses 「挂」 without globally replacing 「拉」
  const halfLongServe = simulateServe({
    ...serveShot("plain", "under", "fh-short"),
    point: { lateral: 0.55, depth: 0.455 },
  }, "me", handsRR)
  if (halfLongServe.valid && isHalfLong(halfLongServe) && verticalSpin(halfLongServe) === "under") {
    assert.match(beginnerTechDisplayName("fhHighUnder", { incoming: halfLongServe }), /挂/)
  }
  assert.equal(beginnerTechDisplayName("fhHighUnder", { incoming: pendub.b0 }), "正手拉下旋")
})

test("左右手全矩阵严格镜像等价（RR≡LL、RL≡LR），顺旋与勾手正手短参照系正确", () => {
  const rr = { myHand: "right", hand: "right", rubbers: {} }
  const ll = { myHand: "left", hand: "left", rubbers: {} }
  const rl = { myHand: "right", hand: "left", rubbers: {} }
  const lr = { myHand: "left", hand: "right", rubbers: {} }

  // 1. Physical sidespin reference frame: pendulumuf deflects toward server's BH in ALL 4 matchups,
  // while hookuf/reverseuf/backhanduf deflect toward server's FH in ALL 4 matchups.
  for (const hands of [rr, ll, rl, lr]) {
    const pend = runOpening("serve", "pendulumuf", hands)
    assert.deepEqual(pend.b2.cards.map(c => c.title), ["正手搓 → 中间长", "正手搓 → 反手长"])
    for (const key of ["hookuf", "reverseuf", "backhanduf"]) {
      const side = runOpening("serve", key, hands)
      assert.deepEqual(side.b2.cards.map(c => c.title), ["正手搓 → 反手长", "正手搓 → 中间长"])
    }
  }

  // Relative wings (正手/反手) stay the same, literal left/right directions reverse.
  const mirrorTip = tip => tip.replace(/[左右]/g, side => side === "左" ? "右" : "左")
  // 2. Full 28-serve x 2-mode mirror symmetry across ALL B2 branches -> B3 (and representative B4)
  for (const [tag, h1, h2] of [["RR/LL", rr, ll], ["RL/LR", rl, lr]]) {
    for (const mode of ["serve", "receive"]) {
      const s1 = beginnerServesFor(mode, h1)
      const s2 = beginnerServesFor(mode, h2)
      assert.equal(s1.length, 28)
      assert.equal(s2.length, 28)
      for (let i = 0; i < s1.length; i++) {
        assert.equal(s1[i].key, s2[i].key)
        const b2a = evaluateBeginnerBoard({ mode, index: 1, hands: h1, incoming: s1[i].outcome })
        const b2b = evaluateBeginnerBoard({ mode, index: 1, hands: h2, incoming: s2[i].outcome })
        assert.deepEqual(
          b2a.cards.map(c => [c.title, c.tip]),
          b2b.cards.map(c => [c.title, mirrorTip(c.tip)]),
          `${tag}|${mode}|${s1[i].key} B2 mirror mismatch`,
        )
        for (let j = 0; j < b2a.cards.length; j++) {
          const b3a = evaluateBeginnerBoard({ mode, index: 2, hands: h1, incoming: b2a.cards[j].simBall, prevShot: s1[i].outcome })
          const b3b = evaluateBeginnerBoard({ mode, index: 2, hands: h2, incoming: b2b.cards[j].simBall, prevShot: s2[i].outcome })
          assert.deepEqual(
            b3a.cards.map(c => [c.title, c.tip]),
            b3b.cards.map(c => [c.title, mirrorTip(c.tip)]),
            `${tag}|${mode}|${s1[i].key} B3[${j}] mirror mismatch`,
          )
          if (mode === "receive") {
            const b4a = evaluateBeginnerBoard({ mode, index: 3, hands: h1, incoming: b3a.cards[0].simBall, prevShot: b2a.cards[j].simBall })
            const b4b = evaluateBeginnerBoard({ mode, index: 3, hands: h2, incoming: b3b.cards[0].simBall, prevShot: b2b.cards[j].simBall })
            assert.deepEqual(
              b4a.cards.map(c => [c.title, c.tip]),
              b4b.cards.map(c => [c.title, mirrorTip(c.tip)]),
              `${tag}|${mode}|${s1[i].key} B4[${j}][0] mirror mismatch`,
            )
          }
        }
      }
    }
  }
})

test("全矩阵抽查（含非首选分支、正手颗粒与双面混合颗粒）：零死路、零禁词、零数值、全部可校验且性能达标", () => {
  const matchups = [
    { tag: "RR-inv", myHand: "right", hand: "right", rubbers: {}, allB2Branches: true },
    { tag: "RL-inv", myHand: "right", hand: "left", rubbers: {}, allB2Branches: true },
    { tag: "LR-inv", myHand: "left", hand: "right", rubbers: {} },
    { tag: "LL-inv", myHand: "left", hand: "left", rubbers: {} },
    { tag: "RR-opp-bh-short", myHand: "right", hand: "right", rubbers: { opponent: { bh: "short" } } },
    { tag: "RR-opp-bh-raw", myHand: "right", hand: "right", rubbers: { opponent: { bh: "raw" } } },
    { tag: "RR-opp-bh-longOx", myHand: "right", hand: "right", rubbers: { opponent: { bh: "longOx" } }, allB2Branches: true },
    { tag: "RL-opp-fh-longOx", myHand: "right", hand: "left", rubbers: { opponent: { fh: "longOx" } }, allB2Branches: true },
    { tag: "RR-opp-fh-short", myHand: "right", hand: "right", rubbers: { opponent: { fh: "short" } }, sampleServes: true, allB2Branches: true },
    { tag: "RR-opp-fh-raw", myHand: "right", hand: "right", rubbers: { opponent: { fh: "raw" } }, sampleServes: true, allB2Branches: true },
    { tag: "RR-me-bh-short", myHand: "right", hand: "right", rubbers: { me: { bh: "short" } } },
    { tag: "RR-me-bh-raw", myHand: "right", hand: "right", rubbers: { me: { bh: "raw" } } },
    { tag: "RR-me-bh-longOx", myHand: "right", hand: "right", rubbers: { me: { bh: "longOx" } } },
    { tag: "RR-me-fh-raw", myHand: "right", hand: "right", rubbers: { me: { fh: "raw" } }, sampleServes: true, allB2Branches: true },
    { tag: "RR-me-fh-longOx", myHand: "right", hand: "right", rubbers: { me: { fh: "longOx" } }, sampleServes: true, allB2Branches: true },
    { tag: "LR-me-fh-short", myHand: "left", hand: "right", rubbers: { me: { fh: "short" } } },
    { tag: "RR-mix-short-raw", myHand: "right", hand: "right", rubbers: { me: { fh: "short", bh: "raw" }, opponent: { fh: "raw", bh: "short" } }, sampleServes: true, allB2Branches: true },
    { tag: "LR-mix-longOx", myHand: "left", hand: "right", rubbers: { me: { fh: "raw", bh: "longOx" }, opponent: { fh: "short", bh: "longOx" } }, allB2Branches: true },
  ]
  const SAMPLE_KEYS = new Set([
    "pendulumuf", "pendulumub", "pendulumtm",
    "reverseuf", "backhandtb", "hookuf", "hooktf",
    "plaindf", "plainnf", "plainnb", "topspinal", "topspinam", "topspinab",
  ])

  let boards = 0
  let cards = 0
  let nonPrimaryChecked = 0
  const t0 = performance.now()

  const assertCardClean = (card, label, incomingBall, actor) => {
    cards++
    assert.equal(BANNED_COPY.test(card.name + card.zoneLabel + card.tip), false, `banned word ${label}: ${card.title} ${card.tip}`)
    if (/挡$/.test(card.name)) assert.doesNotMatch(card.tip, /摩擦|迎前打|提拉/, label)
    if (/拱|刮/.test(card.name)) assert.doesNotMatch(card.tip, /搓稳|上步搓/, label)
    if (actor === "opponent") {
      assert.equal(OPPONENT_COACHING_COPY.test(card.tip), false, `opponent coaching tip ${label}: ${card.title} -> ${card.tip}`)
      assert.equal(UNGROUNDED_PREDICTION_COPY.test(card.tip), false, `ungrounded prediction ${label}: ${card.title} -> ${card.tip}`)
      if (verticalSpin(card.simBall) === "top") {
        assert.doesNotMatch(card.tip, /球沉|发沉|是下旋|弱下旋|偏不转|近似不转|弱上旋/, `opponent topspin mismatch ${label}: ${card.tip}`)
      }
      if (card.rubber === "longOx") {
        const outDesc = spinDescription(card.simBall)
        if (outDesc.includes("弱上旋")) {
          assert.doesNotMatch(card.tip, /偏不转|近似不转|球沉|发沉|下旋/, `opponent longOx weakTop mismatch ${label}: ${card.tip}`)
        } else if (outDesc === "近似不转") {
          assert.doesNotMatch(card.tip, /上旋|下旋/, `opponent longOx dead mismatch ${label}: ${card.tip}`)
        }
      }
    } else {
      if (verticalSpin(incomingBall) === "top") {
        assert.doesNotMatch(card.tip, /球沉|发沉|别压太多|弱下旋|是下旋|加摩擦/, `my topspin mismatch ${label}: ${card.title} -> ${card.tip}`)
      }
      if (incomingBall.rubber === "longOx") {
        const inDesc = spinDescription(incomingBall)
        if (inDesc.includes("弱上旋")) {
          assert.doesNotMatch(card.tip, /偏不转|近似不转|球沉|发沉|下旋/, `my vs longOx weakTop mismatch ${label}: ${card.title} -> ${card.tip}`)
        } else if (inDesc === "近似不转") {
          assert.doesNotMatch(card.tip, /上旋|下旋/, `my vs longOx dead mismatch ${label}: ${card.title} -> ${card.tip}`)
        }
      }
      if (/搓$/.test(card.name)) assert.doesNotMatch(card.tip, /别压太多|别提太多|迎前打/, label)
      if (/推$/.test(card.name)) assert.doesNotMatch(card.tip, /摩擦|别压太多/, label)
      if (/拨$/.test(card.name)) assert.doesNotMatch(card.tip, /摩擦/, label)
    }
    assert.ok(card.tip.length >= 6 && card.tip.length <= 12, `tip outside 6–12 ${label}: ${card.tip}`)
    assert.equal(METRIC_NUMBERS.test(card.tip), false, `tip has metric ${label}: ${card.tip}`)
    assert.equal(card.tech === "fhPush" || card.tech === "bhPush", false, `no 劈长 ${label}`)
    if (card.tech.endsWith("Flip")) {
      assert.notEqual(verticalSpin(incomingBall), "under", `no 挑下旋 ${label}`)
      assert.equal(incomingBall.short, true, `flip only on short ${label}`)
    }
    assert.ok(BEGINNER_ALLOWED_TECHS[card.rubber]?.has(card.tech), `allowed tech ${label}: ${card.rubber}/${card.tech}`)
  }

  for (const m of matchups) {
    for (const mode of ["serve", "receive"]) {
      const allServes = beginnerServesFor(mode, m)
      assert.equal(allServes.length, hasOpponentLongPips(m) ? 8 : 28)
      const serves = m.sampleServes ? allServes.filter(s => SAMPLE_KEYS.has(s.key)) : allServes

      for (const s of serves) {
        const b2 = evaluateBeginnerBoard({ mode, index: 1, hands: m, incoming: s.outcome })
        boards++
        assert.ok(b2.cards.length >= 1 && b2.cards.length <= 3, `${m.tag}|${mode}|${s.key} B2 empty or >3`)
        const seenB2 = new Set()
        for (const c2 of b2.cards) {
          assert.equal(seenB2.has(c2.title), false)
          seenB2.add(c2.title)
          assertCardClean(c2, `${m.tag}|${mode}|${s.key}|B2`, s.outcome, b2.actor)
        }

        // Check primary AND non-preferred B2 branches (cards[1], cards[2]) on designated matchups
        const b2Targets = m.allB2Branches ? b2.cards : [b2.cards[0]]
        for (let b2Idx = 0; b2Idx < b2Targets.length; b2Idx++) {
          const c2 = b2Targets[b2Idx]
          if (b2Idx > 0) nonPrimaryChecked++
          const b3 = evaluateBeginnerBoard({ mode, index: 2, hands: m, incoming: c2.simBall, prevShot: s.outcome })
          boards++
          assert.ok(b3.cards.length >= 1 && b3.cards.length <= 3, `${m.tag}|${mode}|${s.key} B3[${b2Idx}] empty or >3`)
          for (const c3 of b3.cards) {
            assertCardClean(c3, `${m.tag}|${mode}|${s.key}|B3[${b2Idx}]`, c2.simBall, b3.actor)
          }
          if (mode === "receive") {
            const b3Targets = (m.allB2Branches && b2Idx === 0 && SAMPLE_KEYS.has(s.key)) ? b3.cards : [b3.cards[0]]
            for (let b3Idx = 0; b3Idx < b3Targets.length; b3Idx++) {
              const c3 = b3Targets[b3Idx]
              if (b3Idx > 0) nonPrimaryChecked++
              const b4 = evaluateBeginnerBoard({ mode, index: 3, hands: m, incoming: c3.simBall, prevShot: c2.simBall })
              boards++
              assert.ok(b4.cards.length >= 1 && b4.cards.length <= 3, `${m.tag}|${mode}|${s.key} B4[${b2Idx}][${b3Idx}] empty or >3`)
              for (const c4 of b4.cards) {
                assertCardClean(c4, `${m.tag}|${mode}|${s.key}|B4[${b2Idx}][${b3Idx}]`, c3.simBall, b4.actor)
              }
            }
          }
        }
      }
    }
  }

  const elapsed = performance.now() - t0
  const avgMs = elapsed / boards
  assert.ok(cards > 0, "should inspect beginner cards across matrix")
  assert.ok(nonPrimaryChecked >= 200, `should audit non-primary branches, got ${nonPrimaryChecked}`)
  assert.ok(avgMs < 25, `Average board evaluation too slow: ${avgMs.toFixed(2)} ms`)

  // The matrix exceeds the eight-entry serve cache. A new incoming object
  // is a cold WeakMap key, even if this configuration ran at the start.
  const rr = { myHand: "right", hand: "right", rubbers: {} }
  const incoming = beginnerServesFor("serve", rr)[0].outcome
  const input = { mode: "serve", index: 1, hands: rr, incoming }
  const first = evaluateBeginnerBoard(input)
  assert.ok(first.cards.length)
  const c0 = performance.now()
  const repeats = 100
  for (let i = 0; i < repeats; i++) assert.strictEqual(evaluateBeginnerBoard({ ...input }), first)
  const cachedMs = (performance.now() - c0) / repeats
  assert.ok(cachedMs < 2, `Cached evaluation should be <2ms, got ${cachedMs.toFixed(2)}ms`)
  const filtered = evaluateBeginnerBoard({ ...input, preferences: ["none"] })
  assert.notStrictEqual(filtered, first)
  assert.equal(filtered.cards.length, 0)
  assert.strictEqual(evaluateBeginnerBoard(input), first)
})

test("教练提示严格区分我方/对手视角，并对齐长胶拱/刮/挡/磕与挡/搓/拉/拨/推的实际旋转", () => {
  const rr = { myHand: "right", hand: "right", rubbers: {} }
  const oppBhLong = { myHand: "right", hand: "right", rubbers: { opponent: { bh: "longOx" } } }
  const oppFhLong = { myHand: "right", hand: "right", rubbers: { opponent: { fh: "longOx" } } }
  const meBhLong = { myHand: "right", hand: "right", rubbers: { me: { bh: "longOx" } } }
  const oppRaw = { myHand: "right", hand: "right", rubbers: { opponent: { fh: "raw", bh: "raw" } } }

  // 1. Opponent turn perspective: never coach the opponent; routine long push sets up a possible opening
  const nf = runOpening("serve", "plainnf", rr)
  assert.equal(nf.b2.cards[0].tip, "对方轻碰回长，准备上手")
  assert.match(nf.b2.cards[1].tip, /带下旋.*起板/)
  const afterTouch = evaluateBeginnerBoard({
    mode: "serve", index: 2, hands: rr, incoming: nf.b2.cards[0].simBall, prevShot: nf.b0,
  })
  assert.match(afterTouch.cards.find(c => c.name === "正手拉").tip, /调开正手|变直线/)
  assert.match(afterTouch.cards.find(c => c.name === "正手推").tip, /推深.*防/)

  const df = runOpening("serve", "plaindf", rr)
  assert.equal(df.b2.cards.find(c => c.zone.endsWith("-short"))?.tip, "对方搓短，注意上步")

  // 2. Opponent long-pips 拱/刮 underspin -> actual topspin! Both B2 (observer) & B3 (my stroke) match topspin
  const dbLong = runOpening("serve", "plaindb", oppBhLong)
  const oppPipPush = dbLong.b2.cards.find(c => c.tech === "bhPipPush")
  const oppScrape = dbLong.b2.cards.find(c => c.tech === "bhScrape")
  assert.ok(oppPipPush && oppScrape)
  assert.equal(verticalSpin(oppPipPush.simBall), "top")
  assert.equal(verticalSpin(oppScrape.simBall), "top")
  assert.equal(oppPipPush.tip, "拱回是上旋，准备压拍")
  assert.ok(Math.abs(oppScrape.simBall.side) >= 50)
  assert.match(oppScrape.tip, /侧上旋/)

  const myAfterPipPush = evaluateBeginnerBoard({
    mode: "serve", index: 2, hands: oppBhLong, incoming: oppPipPush.simBall, prevShot: dbLong.b0,
  })
  // No need to assume the slow ball permits borrowing pace. The first
  // attacking option still needs to recognize the actual topspin.
  assert.equal(myAfterPipPush.cards.find(c => c.tech === "bhLoopTop")?.tip, "拱回是上旋，压拍迎前拉")
  for (const card of myAfterPipPush.cards) assert.doesNotMatch(card.tip, /下旋|沉|借力/)
  assert.equal(buildCoachTip({ tech: "bhBlock" }, { incoming: oppPipPush.simBall }), "拱回是上旋，压拍挡稳")

  // 3. A floating soft block is not a useful change of length.
  const nbLong = runOpening("serve", "plainnb", oppBhLong)
  const oppWeakTopScrape = nbLong.b2.cards.find(c => c.tech === "bhScrape")
  const regular = nbLong.b2.cards.find(c => c.tech === "bhBlock")
  assert.ok(regular && !regular.simBall.short)
  const quality = evaluateLineQuality(nbLong.b0, regular.stepSpec, regular.simBall, oppBhLong)
  assert.equal(quality.opponentContact.popUpSeverity, "none")
  assert.equal(quality.isPoorQuality, false)
  assert.equal(nbLong.b2.cards.some(c => c.tech === "bhSoftBlock" && !c.simBall.short), false)
  assert.match(spinDescription(oppWeakTopScrape.simBall), /侧旋.*弱上旋/)
  assert.match(oppWeakTopScrape.tip, /侧旋.*弱上旋/)
  const afterScrape = evaluateBeginnerBoard({
    mode: "serve", index: 2, hands: oppBhLong, incoming: oppWeakTopScrape.simBall, prevShot: nbLong.b0,
  })
  assert.ok(afterScrape.cards.length)
  for (const card of afterScrape.cards) assert.match(card.tip, /侧旋/)

  // Receive B3 and B4 use the new post-bounce spin, not a block = reversal shortcut.
  const rcvPlainNfLong = runOpening("receive", "plainnf", oppBhLong)
  const myRcvFlat = rcvPlainNfLong.b2.cards.find(c => c.tech === "fhFlatPush")
  assert.ok(myRcvFlat)
  const oppB3AfterFlat = evaluateBeginnerBoard({
    mode: "receive", index: 2, hands: oppBhLong, incoming: myRcvFlat.simBall, prevShot: rcvPlainNfLong.b0,
  })
  const oppB3Block = oppB3AfterFlat.cards.find(c => c.tech === "bhBlock")
  assert.equal(spinDescription(oppB3Block.simBall), "近似不转")
  assert.match(oppB3Block.tip, /挡回近似不转/)
  const myB4AfterBlock = evaluateBeginnerBoard({
    mode: "receive", index: 3, hands: oppBhLong, incoming: oppB3Block.simBall, prevShot: myRcvFlat.simBall,
  })
  assert.ok(myB4AfterBlock.cards.length)
  for (const card of myB4AfterBlock.cards) {
    assert.match(card.tip, /挡回近似不转/)
    assert.doesNotMatch(card.tip, /球沉|上旋|下旋/)
  }

  const rcvPlainNbLong = runOpening("receive", "plainnb", oppBhLong)
  const myRcvBhFlat = rcvPlainNbLong.b2.cards.find(c => c.tech === "bhFlatPush")
  assert.ok(myRcvBhFlat)
  const oppB3AfterBhFlat = evaluateBeginnerBoard({
    mode: "receive", index: 2, hands: oppBhLong, incoming: myRcvBhFlat.simBall, prevShot: rcvPlainNbLong.b0,
  })
  const oppB3DeadBlk = oppB3AfterBhFlat.cards.find(c => c.tech === "bhBlock" && spinDescription(c.simBall) === "近似不转")
  assert.ok(oppB3DeadBlk)
  assert.equal(oppB3DeadBlk.tip, "挡回近似不转，准备迎前")

  const amLong = runOpening("serve", "topspinam", oppBhLong)
  const oppWeakBlk = amLong.b2.cards.find(c => c.tech === "bhBlock" && c.zone === "mid-long")
  const oppKnock = amLong.b2.cards.find(c => c.tech === "bhKnock")
  assert.equal(oppWeakBlk?.tip, "挡回弱下旋，准备迎前")
  assert.equal(oppKnock?.tip, "磕回是下旋，准备起板")
  const myAfterWeakBlk = evaluateBeginnerBoard({
    mode: "serve", index: 2, hands: oppBhLong, incoming: oppWeakBlk.simBall, prevShot: amLong.b0,
  })
  assert.equal(myAfterWeakBlk.cards.find(c => ["fhHighUnder", "fhRushUnder"].includes(c.tech))?.name, "正手拉")
  assert.equal(myAfterWeakBlk.cards.find(c => ["fhHighUnder", "fhRushUnder"].includes(c.tech))?.tip, "挡回弱下旋，稍往上带")
  assert.equal(myAfterWeakBlk.cards.find(c => c.tech === "fhPushControl")?.tip, "挡回弱下旋，搓稳送长")

  // 4. My long-pips 拱/刮/磕/挡 cues match stroke mechanics and incoming spin
  const rcvDbMeLong = runOpening("receive", "plaindb", meBhLong)
  assert.equal(rcvDbMeLong.b2.cards.find(c => c.tech === "bhPipPush")?.tip, "亮拍迎前，把下旋拱深")
  assert.match(rcvDbMeLong.b2.cards.find(c => c.tech === "bhScrape")?.tip, /亮拍侧刮/)
  const rcvAbMeLong = runOpening("receive", "topspinab", meBhLong)
  assert.equal(rcvAbMeLong.b2.cards[0].tech, "bhKnock")
  assert.match(rcvAbMeLong.b2.cards[0].tip, /抢.*向下磕/)
  const meLongBlockTop = rcvAbMeLong.b2.cards.find(c => c.tech === "bhBlock")
  assert.match(meLongBlockTop?.tip, /拍形.*前送/)
  assert.doesNotMatch(meLongBlockTop.tip, /补力|亮拍|摩擦/)

  // 5. Receiving opponent long-pips serves: 搓/推/挡/拨 cues align with action & actual spin
  const rcvDfOppLong = runOpening("receive", "plaindf", oppFhLong)
  assert.equal(rcvDfOppLong.b2.cards.find(c => c.tech === "fhPushControl")?.tip, "来球近似不转，压拍搓稳")
  assert.equal(rcvDfOppLong.b2.cards.find(c => c.tech === "fhFlatPush")?.tip, "来球近似不转，迎前推稳")

  const rcvNfOppLong = runOpening("receive", "plainnf", oppFhLong)
  assert.equal(rcvNfOppLong.b2.cards.find(c => c.tech === "fhPushControl")?.tip, "来球弱上旋，压拍搓稳")
  assert.equal(rcvNfOppLong.b2.cards.find(c => c.tech === "fhFlatPush")?.tip, "来球弱上旋，迎前推稳")

  const rcvAmOppLong = runOpening("receive", "topspinam", oppFhLong)
  assert.equal(rcvAmOppLong.b2.cards.find(c => c.tech.endsWith("Block"))?.tip, "来球是上旋，压拍挡稳")

  const rcvAbOppLong = runOpening("receive", "topspinab", oppFhLong)
  assert.equal(rcvAbOppLong.b2.cards.find(c => c.tech === "bhDrive")?.tip, "来球是上旋，压拍迎前拨")

  // 6. Opponent raw-pips bhDrive (actual topspin) is never mislabeled as sinking; weak-under push keeps 拉 + 稍往上带
  const abRaw = runOpening("serve", "topspinab", oppRaw)
  const rawDrive = abRaw.b2.cards.find(c => c.tech === "bhDrive")
  assert.ok(rawDrive && verticalSpin(rawDrive.simBall) === "top")
  assert.doesNotMatch(rawDrive.tip, /沉/)
  const myAfterRawDrive = evaluateBeginnerBoard({
    mode: "serve", index: 2, hands: oppRaw, incoming: rawDrive.simBall, prevShot: abRaw.b0,
  })
  for (const card of myAfterRawDrive.cards) {
    assert.doesNotMatch(card.tip, /发沉|球沉/)
  }
})

test("强侧旋接发正手推（含勾手右侧上旋正手短及四组左右手镜像）提示补偿拍形并保留挑打提示", () => {
  const matchups = [
    { myHand: "right", hand: "right", rubbers: {} },
    { myHand: "left", hand: "left", rubbers: {} },
    { myHand: "right", hand: "left", rubbers: {} },
    { myHand: "left", hand: "right", rubbers: {} },
  ]
  for (const hands of matchups) {
    for (const key of ["hooktf", "reversetf", "backhandtf"]) {
      const { b0, b2 } = runOpening("receive", key, hands)
      const aim = b0.side < 0 ? "左" : "右"
      const pushes = b2.cards.filter(c => c.tech === "fhFlatPush")
      const flip = b2.cards.find(c => c.tech === "fhFlip")
      assert.equal(pushes.length, 2, `${hands.myHand}/${hands.hand} ${key} should offer two fhFlatPush cards`)
      for (const push of pushes) {
        assert.ok(push.tip.includes("往" + aim + "补侧旋"), `${hands.myHand}/${hands.hand} ${key} ${push.title} missing sidespin tip`)
      }
      assert.ok(flip, `${hands.myHand}/${hands.hand} ${key} should retain fhFlip card`)
      assert.ok(flip.tip.includes("侧旋") && flip.tip.includes("朝" + aim + "再挑"), `${hands.myHand}/${hands.hand} ${key} fhFlip tip must stay intact`)
    }
    // Non-strong-sidespin dead serve does not falsely attach strong sidespin cue to flatPush
    const dead = runOpening("receive", "plainnf", hands)
    const deadPush = dead.b2.cards.find(c => c.tech === "fhFlatPush")
    assert.ok(deadPush)
    assert.doesNotMatch(deadPush.tip, /侧旋/)
  }
})

test("新手取舍：正胶小提、生胶拉与弹击分开，高点才练弹下旋，急球保留挡", () => {
  for (const [rubber, lift, label, cue] of [
    ["short", "bhShortLiftUnder", "反手小提拉", /小动作.*快攻/],
    ["raw", "bhLiftUnder", "反手拉下旋", /向前上带/],
  ]) {
    const hands = { myHand: "right", hand: "right", rubbers: { me: { bh: rubber } } }
    const { b2: low } = runOpening("receive", "plaindb", hands)
    const lifting = low.cards.find(c => c.tech === lift)
    assert.equal(lifting?.name, label)
    assert.match(lifting.tip, cue)
    assert.equal(low.cards.some(c => c.tech === "bhPunchUnder"), false)
    const { b0: serve, b2: reply } = runOpening("serve", "pendulumub", hands)
    const higher = reply.cards.find(c => c.tech === "bhPushControl" && c.zone === "bh-long")
    const third = evaluateBeginnerBoard({ mode: "serve", hands, index: 2, prevShot: serve, incoming: higher.simBall })
    assert.ok(third.cards.some(c => c.tech === lift))
    const punch = third.cards.find(c => c.tech === "bhPunchUnder")
    assert.ok(punch && !punch.conditional && punch.rubber === rubber)
    assert.match(punch.tip, /高点.*弹/)
    const { b2: weak } = runOpening("receive", "plainnb", hands)
    assert.match(weak.cards.find(c => c.tech === "bhDrive")?.tip, /主动.*拨/)
    const { b2: fast } = runOpening("receive", "topspinab", hands)
    assert.ok(fast.cards.some(c => c.tech === "bhBlock"))
    assert.ok(fast.cards.every(c => c.tech !== "bhPunch"))
  }
})

test("提示根据结构化接触事实，换掉整段中文说明也不会改判侧旋和到位", () => {
  const incoming = { valid: true, tech: "bhScrape", top: 35, side: 82, rubber: "longOx", pace: 4 }
  const opt = { tech: "bhLoopTop", zone: "bh-long", facts: { incoming: { ...incoming, spin: "neutral" } } }
  const cue = buildCoachTip(opt, { incoming })
  assert.match(cue, /侧旋/)
  assert.doesNotMatch(cue, /不转|沉/)
  assert.equal(buildCoachTip({ ...opt, condition: "持拍肘、移动到位偏紧、近网小三角" }, { incoming }), cue)
  assert.match(buildCoachTip({ ...opt, facts: { ...opt.facts, elbowJam: true } }, { incoming }), /让开/)
  assert.equal(isWeakUnderspin({ valid: true, top: -79.99 }), true)
  assert.equal(isWeakUnderspin({ valid: true, top: -80 }), false)
  assert.equal(isWeakUnderspin({ valid: true, top: -10 }), false)
  for (const side of [189.99, 190, 190.01]) {
    const ball = { ...incoming, rubber: "inverted", side, top: -42 }
    const tip = buildCoachTip({ tech: "fhHighUnder", zone: "bh-long" }, { incoming: ball })
    if (side >= 190) assert.match(tip, /侧下旋/)
    assert.doesNotMatch(tip, /重下旋|近似不转/)
  }
})

test("我方反手长胶等对方起板时盯早磕，明确下旋时看拱刮，不预教对手", () => {
  const hands = { myHand: "right", hand: "right", rubbers: { me: { bh: "longOx" } } }
  const { b0, b2 } = runOpening("receive", "topspinab", hands)
  const knock = b2.cards.find(c => c.tech === "bhKnock")
  const { cards } = evaluateBeginnerBoard({
    mode: "receive", index: 2, hands, incoming: knock.simBall, prevShot: b0,
  })
  const loop = cards.find(c => ["bhHighUnder", "bhRushUnder"].includes(c.tech) && c.zone === "bh-long")
  const push = cards.find(c => c.tech === "bhPushControl" && c.zone === "bh-long")
  assert.match(loop.tip, /上旋.*早磕/)
  assert.doesNotMatch(loop.tip, /压拍/)
  assert.match(push.tip, /下旋.*拱/)
})

test("正手快带和反手拨先找上升后段，有合法早接时记下时刻，重开不套用旧的下降期", () => {
  const hands = { myHand: "right", hand: "right" }
  for (const [tech, key] of [["fhDrive", "topspinal"], ["bhDrive", "pendulumtb"]]) {
    const { b0: incoming, b2 } = runOpening("receive", key, hands)
    const chosen = b2.cards.find(o => o.tech === tech)
    assert.ok(chosen, tech)
    const legacy = simulateReturn(incoming, { tech, zone: chosen.zone }, "me", hands)
    const saved = simulateReturn(incoming, chosen.stepSpec, "me", hands)
    assert.equal(chosen.stepSpec.contactTime, saved.contactTime)
    assert.ok(saved.contactTime < incoming.apex.time && saved.contactTime < legacy.contactTime, tech)
    assert.equal(saved.top, chosen.simBall.top)
    const editor = optionsFor(incoming, hands).find(o => o.tech === tech)
    assert.equal(editor.contactState.verticalPhase, "rising")
  }
})

test("减力挡代表时刻冒高时仍有备用时机，备选不自动压过更平的磕和挡", () => {
  const hands = { myHand: "right", hand: "right", rubbers: { me: { fh: "longOx", bh: "longOx" } } }
  const first = simulateServe(serveShot("plain", "under", "fh-long", "medium"), "me", hands)
  const incoming = simulateReturn(first, { tech: "fhHighUnder", zone: "mid-long" }, "opponent", hands)
  const tech = "bhSoftBlock"
  const assess = assessStroke(incoming, tech, hands, first.origin, { previousShot: first })
  const shot = { tech, zone: "mid-long" }
  const high = simulateReturn(incoming, shot, "me", hands)
  assert.ok(evaluateLineQuality(incoming, shot, high, hands).isPoorQuality)
  const times = reserveContactTimes(assess.contactEval, [assess.contactTime])
  assert.ok(!times.includes(assess.contactTime))
  const choice = optionsFor(incoming, hands, [], { mode: "feasibleOnly", previousShot: first, previousOrigin: first.origin })
    .find(o => o.tech === tech)
  assert.ok(choice && times.includes(choice.contactTime) && !choice.lineQuality.isPoorQuality)
  const early = simulateReturn(incoming, choice, "me", hands)
  assert.ok(early.valid && early.contactTime < high.contactTime && early.net.clearance < high.net.clearance)
  const { cards } = evaluateBeginnerBoard({ mode: "serve", index: 2, incoming, hands, prevShot: first })
  assert.ok(cards.length > 0 && cards[0].simBall.net.clearance < early.net.clearance)
  assert.ok(cards.every(c => !evaluateLineQuality(incoming, c.stepSpec, c.simBall, hands).isPoorQuality))
})

test("长胶看实际来球区分高弧线与低平强上旋，已经在赶球时保留挡的预案", () => {
  const hands = { myHand: "right", hand: "right", rubbers: { me: { bh: "longOx" } } }
  const first = simulateServe(serveShot("plain", "under", "fh-long", "medium"), "me", hands)
  const times = []
  for (const tech of ["fhHighUnder", "fhRushUnder"]) {
    const incoming = simulateReturn(first, { tech, zone: "bh-long" }, "opponent", hands)
    const board = evaluateBeginnerBoard({ mode: "serve", index: 2, hands, incoming, prevShot: first })
    const { simBall, tip } = board.cards.find(c => c.tech === "bhKnock")
    times.push(incoming.flightTime + simBall.contactTime)
    assert.match(tip, tech === "fhHighUnder" ? /没跳高/ : /来不及就挡/)
    const prev = { previousOrigin: first.origin, previousShot: first }
    const ready = optionsFor(incoming, hands, [], prev).find(o => o.tech === "bhKnock")
    assert.match(ready.structuredAdvice.why, tech === "fhHighUnder" ? /弧线高/ : /弧线较平/)
    const late = optionsFor(incoming, hands, [], { ...prev, playerContext: { readiness: "rushing" } })
    assert.ok(!late.some(o => o.tech === "bhKnock" && o.priority))
    assert.ok(late.some(o => o.tech === "bhBlock"))
  }
  assert.ok(times[1] < times[0])
})

test("异手奔球磕向正手大角后，另防已经回位的对方起板，第四板按实际回球准备", () => {
  for (const myHand of ["right", "left"]) {
    const hands = { myHand, hand: myHand === "right" ? "left" : "right",
      rubbers: { me: { bh: "longOx" }, opponent: { bh: "raw" } } }
    const { b0, b2 } = runOpening("receive", "topspinab", hands)
    const knock = b2.cards.find(c => c.tech === "bhKnock").simBall
    const afterKnock = evaluateBeginnerBoard({ mode: "receive", index: 2, hands, incoming: knock, prevShot: b0 })
    const threat = afterKnock.cards.find(c => ["fhHighUnder", "fhRushUnder"].includes(c.tech))
    const push = afterKnock.cards.find(c => c.tech === "fhPushControl" && c.zone === "bh-long")
    assert.ok(!threat.conditional && threat.simBall.top > 80)
    assert.match(threat.tip, /上旋.*早磕/)
    // Replay the old, much faster push through the ball. The extra pace
    // removes time for a full stroke. Mirror the blade, not the outcome.
    const sign = myHand === "right" ? 1 : -1
    const faster = simulateWithPaddleMotion(b0, { tech: "bhKnock", zone: "fh-long", contactTime: .0705 },
      { normal: [.21056 * sign, .97729, -.02368], velocity: [.80426 * sign, 3.75007, -1.40231] }, "me", hands)
    assert.ok(faster.valid && faster.pace > knock.pace)
    const hurried = evaluateBeginnerBoard({ mode: "receive", index: 2, hands, incoming: faster, prevShot: b0 }).cards
    const high = hurried.find(c => c.tech === "fhHighUnder")
    const control = hurried.findIndex(c => c.tech === "fhPushControl")
    assert.ok(high.conditional && control >= 0 && control < hurried.indexOf(high))
    assert.match(high.tip, /若到位.*防拉/)
    const next = card => evaluateBeginnerBoard({ mode: "receive", index: 3, hands,
      incoming: card.simBall, prevShot: knock }).cards
    assert.ok(next(threat).some(c => c.tech === "bhKnock"))
    assert.ok(next(push).some(c => c.tech === "bhPipPush"))
  }
})

test("追身先让位，也说清楚正胶小提、生胶向前上带和反胶摩擦的区别", () => {
  for (const hand of ["right", "left"]) {
    for (const [rubber, tech, cue] of [
      ["short", "bhShortLiftUnder", /让开.*小提拉/],
      ["raw", "bhLiftUnder", /让开.*向前上带/],
      ["inverted", "fhHighUnder", /让开.*摩擦/],
    ]) {
      const hands = { myHand: hand, hand, rubbers: { me: { bh: rubber } } }
      const { b0, b2 } = runOpening("serve", "pendulumub", hands)
      const incoming = b2.cards.find(c => c.tech === "bhPushControl" && c.zone === "mid-long").simBall
      const { cards } = evaluateBeginnerBoard({ mode: "serve", index: 2, hands, incoming, prevShot: b0 })
      const loop = cards.find(c => c.tech === tech)
      assert.ok(loop?.conditional && loop.simBall.valid)
      assert.match(loop.tip, cue)
      assert.ok(cards.some(c => !c.conditional && c.tech.endsWith("PushControl")))
      const punch = cards.find(c => c.tech === "bhPunchUnder")
      if (punch) assert.match(punch.tip, /高点.*弹/)
    }
  }
})

test("中路慢球打到反手长胶，补力挡和正手变线拉要分别提示来力与还原", () => {
  const hands = { myHand: "right", hand: "left", rubbers: { me: { bh: "longOx" } } }
  const { b0, b2 } = runOpening("serve", "plainnf", hands)
  const incoming = b2.cards.find(c => c.isSpecialTouch).simBall
  const { cards } = evaluateBeginnerBoard({ mode: "serve", index: 2, hands, incoming, prevShot: b0 })
  const block = cards.find(c => c.tech === "bhBlock")
  assert.ok(block.conditional)
  assert.match(block.tip, /让开.*补力/)
  assert.match(cards.find(c => c.tech === "fhLoopTop").tip, /回位/)
})

test("中路与反手两张挡球卡区分落点，追身慢球仍要让位补力", () => {
  const hands = { myHand: "right", hand: "right", rubbers: { opponent: { bh: "short" } } }
  const { b0, b2 } = runOpening("receive", "reversetf", hands)
  const second = b2.cards.find(c => c.tech === "fhFlatPush" && c.zone === "mid-long").simBall
  const third = evaluateBeginnerBoard({ mode: "receive", index: 2, hands, incoming: second, prevShot: b0 })
  const steady = third.cards.find(c => c.tech === "bhBlock" && c.zone === "mid-long").simBall
  const unhurried = evaluateBeginnerBoard({ mode: "receive", index: 3, hands, incoming: steady, prevShot: second })
  assert.ok(unhurried.cards.some(c => c.tech === "fhLoopTop"))
  // Same target as the steady block, driven through the middle as in 0955f0b.
  const incoming = simulateWithPaddleMotion(second, { tech: "bhBlock", zone: "mid-long", contactTime: .125 },
    { normal: [.04753, -.99882, -.00998], velocity: [.19127, -4.02031, .20411] }, "opponent", hands)
  assert.ok(incoming.valid && incoming.pace > steady.pace)
  const { cards } = evaluateBeginnerBoard({ mode: "receive", index: 3, hands, incoming, prevShot: second })
  const blocks = cards.filter(c => c.tech === "bhBlock")
  assert.equal(blocks.length, 2)
  const mid = blocks.find(c => c.zone === "mid-long")
  assert.match(mid.tip, /让开.*补力.*中路/)
  assert.notEqual(mid.tip, blocks.find(c => c.zone === "bh-long").tip)
})

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  actorAt, addFinalShot, addRoute, appendStep, applySteps, boardCount, buildRoutineSteps, buildSteps, canVisit, cancelFinalShot, checkRoutes, chooseStroke, createDraft, distinguishingShotIndex, finalShotRoutes, fromRoutine,
  getAnalysis, getFlightReview, getIdeas, getLandingView, getStatus, routeWarning, getSuggestions, goTo, halfToPoint, hasUnsavedWork,
  moveLanding, planFinalShot, pointToHalf, previewFinalShot, receiverAt, removeLastStep, removeRoute, routeTails, setHands, setRubber, stepCount, switchRoute, titleAt, toRoutinePayload, updateServe,
} from './rally-domain.mjs'
import { commonRoutineBoards, MAX_ROUTINE_STEPS, pointZone, routineRoutes, validateSteps } from '../../lib/table-tennis/catalog.mjs'
import { optionsFor } from '../../lib/table-tennis/tactics.mjs'
import { COURT, simulateReturn, targetPoint } from '../../lib/table-tennis/physics.mjs'
import { exportRoutine, exportRoutineLibrary, importRoutine, importRoutineLibrary } from '../../lib/table-tennis/sharing.mjs'

const form = { title: '侧下旋衔接', note: '接发后准备下一板', status: 'practice', category: '接发' }
const approx = (a, b, epsilon = .00051) => assert.ok(Math.abs(a - b) <= epsilon, `${a} != ${b}`)

function opening(mode = 'serve', myHand = 'right', hand = 'right') {
  return updateServe(createDraft(mode, myHand, hand), { family: 'hook', spin: 'sideUnder', zone: 'fh-short' })
}

function finish(draft) {
  for (let i = draft.steps.length; i < stepCount(draft.mode); i++) {
    const options = getSuggestions(draft, i)
    assert.ok(options.length, `第 ${i + 1} 板应有真实可行建议`)
    draft = chooseStroke(draft, i, options[0])
  }
  return draft
}

test('同一发球的两条接法可独立编辑、保存、分享和核验', () => {
  const original = finish(opening())
  const old = toRoutinePayload(original, form)
  assert.equal(JSON.parse(exportRoutine(old)).version, 1)
  assert.deepEqual(importRoutine(exportRoutine(old, true)), old)
  const extra = addRoute(original)
  assert.equal(extra.active, 1)
  assert.equal(extra.steps.length, 1)
  assert.throws(() => toRoutinePayload(switchRoute(extra, 0), form), /每条线路/)
  const other = getSuggestions(extra, 1).find(option => option.tech !== original.steps[1].tech)
  assert.ok(other)
  const multi = finish(chooseStroke(extra, 1, other))
  assert.equal(multi.routeIndex, 1)
  const payload = toRoutinePayload(multi, form)
  assert.equal(JSON.parse(exportRoutine(payload)).version, 2)
  assert.deepEqual(importRoutineLibrary(exportRoutineLibrary([old, payload])), [old, payload])
  const stored = importRoutine(exportRoutine(payload, true))
  const routes = routineRoutes(stored.steps)
  assert.deepEqual(routes, [buildSteps(original), buildSteps(multi)])
  const reopened = fromRoutine(stored, 1)
  assert.equal(reopened.active, -1)
  assert.ok(checkRoutes(reopened).every(route => route.complete))
  assert.notDeepEqual(getAnalysis(reopened)[1].landing, getAnalysis(switchRoute(reopened, 0))[1].landing)
  const moved = moveLanding(goTo(reopened, 1), 1, .98, .5)
  assert.equal(moved.steps.length, 2)
  assert.equal(checkRoutes(moved)[0].complete, true)
  assert.equal(checkRoutes(moved)[1].complete, false)
  assert.throws(() => toRoutinePayload(switchRoute(moved, 0), form), /每条线路/)
  assert.deepEqual(toRoutinePayload(removeRoute(moved), form), old)
  assert.equal(validateSteps('serve', [{ ...payload.steps[0], alternatives: [[other]] }, ...payload.steps.slice(1)]), null)
})

test('更换胶皮后重新推荐受影响的板次，并随套路保存和回读', () => {
  const inverted = updateServe(createDraft(), { family: 'plain', spin: 'under', zone: 'bh-long', position: -.8 })
  const draft = setRubber(inverted, 'opponent', 'bh', 'longOx')
  const option = getSuggestions(draft, 1).find(choice => choice.tech === 'bhPipPush')
  assert.ok(option)
  assert.ok(!getSuggestions(inverted, 1).some(choice => choice.tech === option.tech))
  const selected = chooseStroke(draft, 1, option)
  assert.ok(getAnalysis(selected)[1].top > 0)
  const payload = toRoutinePayload(finish(selected), form)
  assert.deepEqual(payload.steps[0].rubbers, { opponent: { bh: 'longOx' } })
  const restored = fromRoutine(importRoutine(exportRoutine(payload, true)))
  assert.deepEqual(buildSteps(restored), payload.steps)
  assert.ok(getStatus(restored).complete)
  const changed = setRubber(restored, 'opponent', 'bh', 'inverted')
  assert.equal(changed.steps.length, 1)
  assert.equal(changed.active, 1)
  assert.deepEqual(changed.rubbers, {})
})

test('只查看已存套路不会触发覆盖确认，编辑或追加空白板会触发', () => {
  const saved = toRoutinePayload(finish(opening()), form)
  const draft = fromRoutine(saved)
  assert.equal(hasUnsavedWork(goTo(draft, 1)), false)
  assert.equal(hasUnsavedWork(updateServe(draft, { pace: 'fast' })), true)
  assert.equal(hasUnsavedWork(appendStep(draft)), true)
  assert.equal(hasUnsavedWork(createDraft()), false)
})

test('续板使用的胶面改变后保留待重选的板次', () => {
  const three = finish(opening())
  const pending = appendStep(three)
  const fourth = getSuggestions(pending, 3).find(option => option.tech === 'bhCounter')
  assert.ok(fourth)
  const four = chooseStroke(pending, 3, fourth)
  const changed = setRubber(four, 'opponent', 'bh', 'longOx')
  assert.equal(boardCount(changed), 4)
  assert.equal(changed.active, 3)
  assert.equal(canVisit(changed, 3), true)
  assert.equal(getStatus(changed).complete, false)
  const [reply] = getSuggestions(changed, 3)
  assert.ok(reply)
  assert.equal(toRoutinePayload(chooseStroke(changed, 3, reply), form).steps.length, 4)
})

test('原推荐完整串联三板和四板，并按模式固定左右身份', () => {
  for (const mode of ['serve', 'receive']) {
    const draft = finish(opening(mode))
    assert.equal(draft.steps.length, mode === 'serve' ? 3 : 4)
    assert.equal(draft.steps[1].tech, 'fhPushControl')
    assert.equal(draft.steps[1].zone, 'bh-long')
    // R08 replaces the legacy 17 cm apex cliff: against this slow 16.2 cm moderate-backspin push,
    // both bhHighUnder and bhRushUnder are valid backhand underspin loops.
    assert.match(draft.steps[2].tech, /^bh(High|Rush)Under$/)
    assert.equal(getStatus(draft).complete, true)
    assert.ok(getAnalysis(draft).every(result => result.valid))
    assert.deepEqual(draft.steps.map((_, i) => actorAt(draft, i)),
      mode === 'serve' ? ['me', 'opponent', 'me'] : ['opponent', 'me', 'opponent', 'me'])
    assert.notEqual(actorAt(draft, 1), receiverAt(draft, 1))
    assert.ok(validateSteps(mode, draft.steps))
  }
})

test('半台六区在双方和左右持拍手下均映射正确，球网方向不随手别改变', () => {
  const expected = {
    'me:right': [['bh-long', 'bh-short'], ['mid-long', 'mid-short'], ['fh-long', 'fh-short']],
    'me:left': [['fh-long', 'fh-short'], ['mid-long', 'mid-short'], ['bh-long', 'bh-short']],
    'opponent:right': [['fh-short', 'fh-long'], ['mid-short', 'mid-long'], ['bh-short', 'bh-long']],
    'opponent:left': [['bh-short', 'bh-long'], ['mid-short', 'mid-long'], ['fh-short', 'fh-long']],
  }
  for (const receiver of ['me', 'opponent']) {
    for (const hand of ['right', 'left']) {
      const hands = receiver === 'me' ? { myHand: hand, hand: 'right' } : { myHand: 'right', hand }
      for (const [r, v] of [.18, .5, .82].entries()) {
        for (const [c, u] of [.18, .82].entries()) {
          const point = halfToPoint(u, v, receiver, hands)
          assert.equal(pointZone(point), expected[`${receiver}:${hand}`][r][c])
          const back = pointToHalf(point, receiver, hands)
          approx(back.u, u)
          approx(back.v, v)
          const world = targetPoint(pointZone(point), receiver, hands, point)
          // 俯视球台顺时针转为左右对打后，屏幕纵向位置不随持拍手改变。
          approx(world[0], (2 * v - 1) * COURT.halfWidth)
          assert.equal(Math.sign(world[1]), receiver === 'me' ? -1 : 1)
        }
      }
    }
  }
})

test('落点保留连续位置，两个同区点击不会吸附到格子中心', () => {
  const base = opening()
  const a = moveLanding(base, 0, .371, .273)
  const b = moveLanding(base, 0, .374, .279)
  assert.equal(a.setup.zone, b.setup.zone)
  assert.notDeepEqual(a.setup.point, b.setup.point)
  assert.notDeepEqual(a.setup.point, { lateral: .5, depth: .25 })
  const view = getLandingView(a, 0)
  approx(view.u, .371)
  approx(view.v, .273)
  assert.equal(view.precise, true)
  assert.deepEqual(base.setup, opening().setup)
  assert.equal(base.setup.point, undefined)
})

test('两种模式都提示贴网落点无法实现，并在重新点选后恢复推进', () => {
  for (const mode of ['serve', 'receive']) {
    const draft = updateServe(createDraft(mode), { family: 'pendulum', spin: 'side', position: -.96 })
    const fromNet = depth => mode === 'serve' ? depth : 1 - depth
    const touchingNet = moveLanding(draft, 0, fromNet(.008), .52)
    assert.match(getStatus(touchingNet).error, /会碰网.*往端线/)
    assert.equal(getStatus(touchingNet).ready, false)
    assert.equal(goTo(touchingNet, 1), touchingNet)

    const missingTarget = moveLanding(touchingNet, 0, fromNet(.015), .52)
    assert.match(getStatus(missingTarget).error, /当前设置下.*往端线/)
    assert.equal(getAnalysis(missingTarget)[0].valid, false)

    const corrected = moveLanding(missingTarget, 0, fromNet(.25), .52)
    assert.ok(getStatus(corrected).ready)
    assert.equal(getStatus(corrected).error, '')
    const reply = chooseStroke(corrected, 1, getSuggestions(corrected, 1)[0])
    const nearNetReturn = moveLanding(reply, 1, 1 - fromNet(.008), .52)
    assert.equal(getStatus(nearNetReturn).invalidIndex, 1)
    assert.match(getStatus(nearNetReturn).error, /会碰网.*往端线/)
  }
})

test('无自定义坐标时半台圆点使用原引擎 targetPoint，而非演示网格中心', () => {
  const draft = opening()
  const view = getLandingView(draft, 0)
  assert.equal(view.receiver, 'opponent')
  assert.equal(view.precise, false)
  approx(view.u, .345 / COURT.halfLength)
  assert.notEqual(view.u, .25)
  assert.deepEqual(view.depths, ['short', 'long'])
  assert.deepEqual(view.lanes, ['fh', 'mid', 'bh'])
  const leftHand = getLandingView(setHands(draft, { hand: 'left' }), 0)
  assert.deepEqual(leftHand.lanes, ['bh', 'mid', 'fh'])
  approx(view.v + leftHand.v, 1)
})

test('单线微调早期落点保留可行后续板；冲突停在第一处；改发球参数或持拍手会截断后续板，原草稿不被修改', () => {
  const original = finish(opening())
  const before = JSON.stringify(original)
  const view0 = getLandingView(original, 0)
  const microServe = moveLanding(original, 0, view0.u + .004, view0.v + .002)
  assert.equal(microServe.steps.length, 3)
  assert.equal(microServe.active, 0)
  assert.equal(getStatus(microServe).complete, true)
  const view = getLandingView(original, 1)
  const moved = moveLanding(original, 1, view.u + .004, view.v + .002)
  assert.equal(moved.steps.length, 3)
  assert.equal(moved.active, 1)
  assert.equal(getStatus(moved).complete, true)
  assert.equal(JSON.stringify(original), before)
  // Conflicting serve landing move (short -> deep backhand long) stops at first conflicting board (board 2).
  const conflicted = moveLanding(original, 0, .86, .84)
  assert.equal(getStatus(conflicted).complete, false)
  assert.equal(getStatus(conflicted).invalidIndex, 1)
  assert.equal(canVisit(conflicted, 1), true)
  assert.equal(conflicted.steps.length, 2)
  const stronger = updateServe(original, { strength: 'heavy' })
  assert.equal(stronger.steps.length, 1)
  assert.equal(stronger.active, 0)
  const left = setHands(original, { myHand: 'left' })
  assert.equal(left.steps.length, 1)
  assert.equal(left.active, 0)
  assert.equal(updateServe(original, { strength: original.setup.strength }), original)
  assert.equal(setHands(original, { myHand: original.myHand }), original)
  assert.equal(goTo(createDraft(), 2).active, 0)
  assert.equal(canVisit(createDraft(), 1), false)
})

test('连续点选后的套路可用原 JSON 格式往返，打开时各板折叠', () => {
  for (const mode of ['serve', 'receive']) {
    let draft = opening(mode)
    const start = getLandingView(draft, 0)
    draft = moveLanding(draft, 0, start.u + .001, start.v + .001)
    draft = finish(draft)
    const payload = toRoutinePayload(draft, { ...form, title: ` ${form.title} ` })
    assert.equal(payload.title, form.title)
    assert.ok(payload.steps[0].point)
    const parsed = importRoutine(exportRoutine(payload, true))
    assert.deepEqual(parsed, payload)
    const record = { ...parsed, id: 'fixture-routine', revision: 2, updatedAt: 1 }
    const reopened = fromRoutine(record)
    assert.equal(reopened.saved, record)
    assert.equal(reopened.active, -1)
    assert.equal(getStatus(reopened).complete, true)
    assert.equal(getAnalysis(reopened).length, stepCount(mode))
    for (let index = 0; index < stepCount(mode); index++) {
      const edited = goTo(reopened, index)
      assert.equal(edited.active, index)
      assert.deepEqual(buildSteps(edited), payload.steps)
    }
    assert.equal(applySteps(createDraft(mode), payload.steps).active, 0)
  }
})

test('结构合法但接法不适用的导入套路不能继续或保存，并指明首个问题板', () => {
  const payload = toRoutinePayload(finish(opening()), form)
  payload.steps[1].tech = 'fhBlock'
  assert.ok(validateSteps('serve', payload.steps))
  const invalid = fromRoutine(payload)
  assert.equal(invalid.active, -1)
  const status = getStatus(invalid)
  assert.equal(status.complete, false)
  assert.equal(status.ready, false)
  assert.equal(status.invalidIndex, 1)
  assert.equal(goTo(invalid, status.invalidIndex).active, 1)
  assert.ok(status.error)
  assert.throws(() => toRoutinePayload(invalid, form), /有效/)
  assert.throws(() => chooseStroke(opening(), 1, 'fhBlock'), /台内|下旋/)
})

test('原 findIdeas 可直接应用为本草稿，且物理分析不会被示例规则替代', () => {
  const draft = opening()
  const ideas = getIdeas(draft)
  const idea = ideas.branches[0] ?? ideas.openers[0]
  assert.ok(idea)
  const next = applySteps(draft, idea.steps)
  assert.equal(getStatus(next).complete, true)
  assert.equal(next.saved, null)
  assert.equal(next.active, 0)
})

test('同一板重复连续点选只替换最终 point，不积累点击历史或物理轨迹', () => {
  const oneClick = moveLanding(opening(), 0, .26, .27)
  let repeated = opening()
  for (let i = 0; i < 250; i++) {
    repeated = moveLanding(repeated, 0, .259 + i % 5 * .0002, .269 + i % 7 * .0001)
  }
  repeated = moveLanding(repeated, 0, .26, .27)
  assert.deepEqual(repeated, oneClick)
  assert.deepEqual(repeated.steps[0].point, { lateral: .46, depth: .26 })
  const beforeAnalysis = JSON.stringify(repeated)
  assert.ok(getAnalysis(repeated)[0].valid)
  assert.equal(JSON.stringify(repeated), beforeAnalysis)
  const payload = toRoutinePayload(finish(repeated), form)
  assert.deepEqual(payload.steps[0].point, { lateral: .46, depth: .26 })
  assert.equal(JSON.stringify(payload).includes('history'), false)
  assert.equal(JSON.stringify(payload).includes('results'), false)
  assert.equal(JSON.stringify(payload).includes('"points"'), false)
})

test('原 JSON 分享只含原schema，完整连续点线路及合法字段极值体量有界', t => {
  function preciseFixture(mode) {
    let draft = opening(mode)
    for (let i = 0; i < stepCount(mode); i++) {
      if (i) draft = chooseStroke(draft, i, getSuggestions(draft, i)[0])
      const point = getLandingView(draft, i)
      draft = moveLanding(draft, i, point.u, point.v)
    }
    assert.equal(getStatus(draft).complete, true)
    return draft
  }
  function fields(draft, character) {
    const labeled = { ...draft, steps: draft.steps.map((shot, i) => i ? { ...shot, label: character.repeat(28) } : shot) }
    return toRoutinePayload(labeled, {
      title: character.repeat(60), category: character.repeat(60), note: character.repeat(1000), status: 'practice',
    })
  }
  function verifySchema(payload) {
    assert.deepEqual(Object.keys(payload).sort(), ['category', 'hand', 'mode', 'myHand', 'note', 'status', 'steps', 'title'])
    payload.steps.forEach((shot, i) => {
      const keys = i ? ['point', 'tech', 'zone'] : ['distance', 'family', 'pace', 'point', 'position', 'spin', 'strength', 'zone']
      if (i && shot.label !== undefined) keys.push('label')
      assert.deepEqual(Object.keys(shot).sort(), keys.sort())
      assert.deepEqual(Object.keys(shot.point).sort(), ['depth', 'lateral'])
    })
  }
  for (const mode of ['serve', 'receive']) {
    const draft = preciseFixture(mode)
    const ordinary = toRoutinePayload(draft, form)
    verifySchema(ordinary)
    const ordinaryJSON = exportRoutine(ordinary, true)
    const envelope = JSON.parse(ordinaryJSON)
    assert.deepEqual(Object.keys(envelope).sort(), ['format', 'routine', 'version'])
    const ordinaryBytes = Buffer.byteLength(ordinaryJSON, 'utf8')
    assert.ok(ordinaryBytes < 2 * 1024, `普通${stepCount(mode)}板分享为 ${ordinaryBytes} B`)
    const byteCounts = {}
    // NUL is legal under the original string validator and JSON encodes it as
    // six ASCII bytes (\u0000), exceeding ordinary Chinese's three UTF-8 bytes.
    for (const [name, character] of [['中文满长度', '字'], ['转义字符满长度', '\u0000']]) {
      const payload = fields(draft, character)
      verifySchema(payload)
      const json = exportRoutine(payload, true)
      const imported = importRoutine(json)
      // JSON canonicalizes -0 to 0; the physical coordinate is unchanged.
      assert.deepEqual(imported, JSON.parse(JSON.stringify(payload)))
      assert.equal(imported.note.length, 1000)
      assert.ok(imported.steps.slice(1).every(shot => shot.label.length === 28))
      const bytes = Buffer.byteLength(json, 'utf8')
      // 分类上限由 32 放宽至 60 后，极限转义 \u0000 最多增加 28*6=168 B，4板总长仍远低于 64 KB 上限。
      assert.ok(bytes < 9 * 1024, `${name}${stepCount(mode)}板分享为 ${bytes} B`)
      byteCounts[name] = bytes
    }
    t.diagnostic(`${stepCount(mode)}板 UTF-8：普通 ${ordinaryBytes} B；中文满长度 ${byteCounts['中文满长度']} B；转义字符满长度 ${byteCounts['转义字符满长度']} B`)
  }
})

test('未指定连续点时，挡球拖动起点沿用实际求解目标', () => {
  const start = updateServe(createDraft(), { family: 'topspin', spin: 'top', zone: 'bh-long', position: -1 })
  const draft = chooseStroke(start, 1, 'bhBlock', 'mid-long')
  const { point, precise } = getLandingView(draft, 1)
  assert.equal(precise, false)
  approx(point.depth, Math.abs(getAnalysis(draft)[1].target[1]) / COURT.halfLength)
})

test('手调挡球能命中原先跨区的点，另一个实际跨区的推接仍不能推进或保存', () => {
  const aim = (patch, tech, depth) => {
    const opening = updateServe(createDraft(), {
      ...patch, zone: 'bh-long', position: -1, point: { lateral: -.63, depth: .825 },
    })
    const reply = chooseStroke(opening, 1, tech, 'mid-long')
    return moveLanding(reply, 1, 1 - depth, (1 + .32) / 2)
  }
  const block = aim({ family: 'topspin', spin: 'top' }, 'bhBlock', .49)
  assert.equal(getAnalysis(block)[1].zone, 'mid-short')
  assert.ok(getAnalysis(block)[1].targetError < .004)
  assert.ok(getStatus(block).ready)
  const miss = aim({ family: 'hook', spin: 'sideTop', strength: 'light', pace: 'slow' }, 'bhFlatPush', .48)
  const outcome = getAnalysis(miss)[1]
  assert.equal(outcome.zone, 'fh-short')
  assert.ok(outcome.targetError > .05)
  assert.match(getStatus(miss).error, new RegExp(`中间短.*正手短.*${Math.round(outcome.targetError * 100)} cm`))
  assert.equal(canVisit(miss, 2), false)

  const saved = fromRoutine({ ...miss, steps: [...miss.steps, { tech: 'fhFlip', zone: 'mid-long' }] })
  assert.equal(getStatus(saved).invalidIndex, 1)
  assert.throws(() => toRoutinePayload(saved, form), /有效的整条线路/)
  assert.ok(getStatus(chooseStroke(miss, 1, 'bhFlatPush', 'mid-long')).ready)
})

test('只修改或清除第二板叫法时，保留精确落点和后续球路', () => {
  let draft = opening()
  draft = chooseStroke(draft, 1, getSuggestions(draft, 1)[0])
  const landing = getLandingView(draft, 1)
  draft = finish(moveLanding(draft, 1, landing.u, landing.v))
  const named = chooseStroke(draft, 1, { tech: draft.steps[1].tech, label: '控长' })
  assert.deepEqual(named.steps[1], { ...draft.steps[1], label: '控长' })
  assert.deepEqual(named.steps.slice(2), draft.steps.slice(2))
  assert.ok(getStatus(named).complete)
  const cleared = chooseStroke(named, 1, { tech: draft.steps[1].tech, label: '' })
  assert.deepEqual(cleared.steps, draft.steps)
})

test('从旧套路换胶后生成和打开新分支，沿用当前胶皮', () => {
  const old = finish(setRubber(opening(), 'opponent', 'bh', 'longOx'))
  const loaded = fromRoutine(toRoutinePayload(old, form))
  for (const rubber of ['raw', 'inverted']) {
    const edited = setRubber(loaded, 'opponent', 'bh', rubber)
    assert.equal(edited.steps[0].rubbers.opponent.bh, 'longOx')
    const [branch] = getIdeas(edited).branches
    assert.ok(branch)
    const next = applySteps(edited, branch.steps)
    assert.deepEqual(next.rubbers, edited.rubbers)
    assert.deepEqual(buildSteps(next)[0].rubbers, rubber === 'inverted' ? undefined : edited.rubbers)
    assert.ok(getStatus(next).complete)
  }
})
test('新增线路可以保留精确接发并直接选择我方回球', () => {
  const start = opening()
  const receive = getSuggestions(start, 1)[0]
  const selected = chooseStroke(start, 1, { ...receive, label: '比赛里的接法' })
  const placed = moveLanding(selected, 1, -.55, .78)
  const original = finish(placed)
  assert.equal(getStatus(original).complete, true)
  const alternate = addRoute(original, { keepReceive: true })
  assert.equal(alternate.active, 2)
  assert.equal(alternate.steps[1].label, '比赛里的接法')
  assert.deepEqual(alternate.steps[1], original.steps[1])
  assert.equal(alternate.steps.length, 2)
  const changed = getSuggestions(alternate, 2).find(shot => shot.tech !== original.steps[2].tech)
  assert.ok(changed)
  const finished = chooseStroke(alternate, 2, changed)
  const reopened = fromRoutine(toRoutinePayload(finished, form), 1)
  assert.deepEqual(reopened.steps[1], switchRoute(reopened, 0).steps[1])
  assert.notEqual(reopened.steps[2].tech, switchRoute(reopened, 0).steps[2].tech)
  assert.equal(addRoute(reopened, { keepReceive: false }).active, 1)
})

test('短下旋发球接摆短、反手劈长及侧身第五板，可保存和回读', () => {
  let draft = updateServe(createDraft(), { family: 'plain', spin: 'under', zone: 'fh-short' })
  draft = chooseStroke(draft, 1, 'fhTouch', 'mid-short')
  draft = chooseStroke(draft, 2, 'bhPush', 'bh-long')
  assert.equal(boardCount(draft), 3)
  assert.equal(getStatus(draft).complete, true)
  assert.equal(canVisit(draft, 3), false)

  draft = appendStep(draft)
  assert.equal(titleAt(draft, 3), '对手第四板')
  assert.equal(getStatus(draft).complete, false)
  assert.equal(boardCount(goTo(draft, 2)), 4)
  assert.equal(boardCount(removeLastStep(draft)), 3)
  draft = chooseStroke(draft, 3, 'bhPushControl', 'bh-long')
  draft = appendStep(draft)
  assert.equal(titleAt(draft, 4), '我的第五板')
  assert.ok(getSuggestions(draft).some(({ tech }) => tech === 'pivotRush'))
  draft = chooseStroke(draft, 4, 'pivotRush', 'bh-long')
  const item = toRoutinePayload(draft, form)
  const shared = exportRoutine(item, true)
  assert.equal(JSON.parse(shared).version, 3)
  assert.deepEqual(fromRoutine(importRoutine(shared)).steps, item.steps)

  // Micro-adjusting board 2 within valid short touch preserves all 5 boards; moving fhTouch to deep long stops at conflict.
  const fineTuned = moveLanding(goTo(draft, 1), 1, .7, .65)
  assert.equal(fineTuned.steps.length, 5)
  assert.equal(getStatus(fineTuned).complete, true)
  const conflicted = moveLanding(goTo(draft, 1), 1, .18, .75)
  assert.equal(conflicted.steps.length, 2)
  assert.equal(boardCount(conflicted), 3)
  assert.equal(getStatus(conflicted).complete, false)
  assert.equal(getStatus(conflicted).invalidIndex, 1)
})

test('两种模式都按来球续加到八板，可以移除末板', () => {
  for (const mode of ['serve', 'receive']) {
    let draft = finish(opening(mode))
    assert.equal(boardCount(draft), stepCount(mode))
    while (draft.steps.length < MAX_ROUTINE_STEPS) {
      draft = appendStep(draft)
      assert.equal(draft.active, draft.steps.length)
      assert.notEqual(actorAt(draft, draft.active), actorAt(draft, draft.active - 1))
      draft = chooseStroke(draft, draft.active, getSuggestions(draft)[0])
      assert.equal(getStatus(draft).complete, true)
    }
    assert.equal(appendStep(draft), draft)
    assert.equal(validateSteps(mode, [...draft.steps, draft.steps.at(-1)]), null)
    const shorter = removeLastStep(draft)
    assert.equal(shorter.steps.length, MAX_ROUTINE_STEPS - 1)
    assert.ok(getStatus(shorter).complete)
  }
})

test('同一发球可以保存不同板数的线路，实战记录的第五板随整库备份往返', () => {
  const original = finish(opening())
  let draft = finish(addRoute(original, { keepReceive: true }))
  while (draft.steps.length < 5) {
    draft = appendStep(draft)
    draft = chooseStroke(draft, draft.active, getSuggestions(draft)[0])
  }
  const item = toRoutinePayload(draft, form)
  const routes = routineRoutes(item.steps)
  assert.deepEqual(routes.map(route => route.length), [3, 5])
  assert.equal(JSON.parse(exportRoutine(item)).version, 3)
  assert.deepEqual(fromRoutine(item, 1).steps, routes[1])

  const entries = [{ kind: 'response', tech: routes[1][4].tech, zone: routes[1][4].zone, board: 5, attempts: 3, successes: 2 }]
  const rally = { mode: 'serve', myHand: item.myHand, hand: item.hand, route: 1, plan: routes[1], shots: [null, null, null, null, { estimatedRate: 70 }] }
  const reviews = [{ id: '11111111-1111-4111-8111-111111111111', recordedAt: 1000, entries, rally }]
  const old = { ...toRoutinePayload(original, form), reviews }
  const backup = exportRoutineLibrary([old, item])
  assert.equal(JSON.parse(backup).version, 7)
  assert.deepEqual(importRoutineLibrary(backup), [old, item])
})

test('第三、四板分支在球台选点后加入，旧分支可改落点和取消', () => {
  for (const mode of ['serve', 'receive']) {
    const last = stepCount(mode) - 1
    let draft = opening(mode)
    for (let index = 1; index < last; index++) draft = chooseStroke(draft, index, getSuggestions(draft, index)[0])
    draft = moveLanding(draft, 0, 0.28, 0.16)
    for (let index = 1; index < last; index++) draft = chooseStroke(draft, index, getSuggestions(draft, index)[0])
    draft = goTo(draft, last)
    const [first, second] = getSuggestions(draft, last)
    const pending = previewFinalShot(draft, first)
    assert.equal(finalShotRoutes(draft).length, 0)
    draft = addFinalShot(draft, pending)
    const shared = draft.steps.slice(0, last)
    const next = previewFinalShot(draft, second)
    assert.equal(finalShotRoutes(draft).length, 1)
    draft = addFinalShot(draft, next)
    assert.deepEqual(finalShotRoutes(draft).map(item => item.shot.tech), [first.tech, second.tech])
    const original = toRoutinePayload(draft, form)
    const withPoint = moveLanding(draft, last, 0.8, 0.7)
    assert.equal(commonRoutineBoards(routineRoutes(buildRoutineSteps(withPoint))), last)
    const roundTrip = importRoutine(exportRoutine(original))
    assert.deepEqual(roundTrip.steps, original.steps)
    draft = goTo(fromRoutine(roundTrip, 1), last)
    const firstRoute = previewFinalShot(draft, first)
    assert.equal(firstRoute.routeIndex, 0)
    const adjusted = moveLanding(firstRoute, last, 0.8, 0.7)
    assert.equal(finalShotRoutes(adjusted).length, 2)
    assert.ok(adjusted.steps[last].point)
    assert.equal(finalShotRoutes(adjusted)[1].shot.point, undefined)
    draft = cancelFinalShot(adjusted, 0)
    assert.equal(draft.steps[last].tech, second.tech)
    draft = cancelFinalShot(draft, 0)
    assert.deepEqual(draft.steps, shared)
    assert.equal(getStatus(draft).complete, false)
  }
})

test('续加板次的末板分支可共用完整前缀，取消后仍能给这一板选技术', () => {
  let draft = opening()
  for (let index = 1; index < stepCount(draft.mode); index++) {
    draft = chooseStroke(draft, index, getSuggestions(draft, index)[0])
  }
  draft = appendStep(draft)
  const index = draft.active
  const prefix = draft.steps
  const [first, second] = getSuggestions(draft)
  draft = addFinalShot(draft, previewFinalShot(draft, first))
  draft = addFinalShot(draft, previewFinalShot(draft, second))
  assert.equal(finalShotRoutes(draft).length, 2)
  draft = cancelFinalShot(cancelFinalShot(draft, 1), 0)
  assert.deepEqual(draft.steps, prefix)
  assert.equal(boardCount(draft), index + 1)
  assert.equal(draft.pendingStep, true)
})


test('接发四板和发球五板可以从倒数第二板分支，并保留原线路和目标板数', () => {
  for (const mode of ['serve', 'receive']) {
    let original = finish(opening(mode))
    if (mode === 'serve') {
      while (original.steps.length < 5) {
        original = appendStep(original)
        original = chooseStroke(original, original.active, getSuggestions(original)[0])
      }
    }
    const count = original.steps.length
    const branchIndex = count - 2
    let branch = addRoute(original)
    assert.equal(branch.active, branchIndex)
    assert.equal(boardCount(branch), count)
    assert.deepEqual(branch.steps, original.steps.slice(0, branchIndex))
    branch = chooseStroke(branch, branchIndex, getSuggestions(branch)[0])
    assert.equal(getStatus(branch).complete, false)
    const switched = switchRoute(branch, 0)
    assert.deepEqual(switched.steps, original.steps)
    assert.equal(checkRoutes(switched)[1].complete, false)
    branch = switchRoute(switched, 1)
    assert.equal(branch.active, count - 1)
    const preview = previewFinalShot(branch, getSuggestions(branch)[0])
    assert.equal(getStatus(preview).complete, true)
    const saved = toRoutinePayload(addFinalShot(branch, preview), form)
    assert.deepEqual(routineRoutes(importRoutine(exportRoutine(saved)).steps), [original.steps, preview.steps])
  }
})

test('接发候选较少时可扩展已验证的建议，推挡减少落台侧折', () => {
  const setup = { family: 'pendulum', spin: 'sideTop' }
  const draft = updateServe(createDraft('receive'), { ...setup, point: { lateral: -.1, depth: .39 } })
  const [incoming] = getAnalysis(draft)
  const initial = getSuggestions(draft, 1)
  const expanded = optionsFor(incoming, draft, [], { expanded: true })
  // Half-long serve exposes early in-table returns; expanded still surfaces additional verified strokes.
  assert.ok(initial.length >= 2)
  assert.ok(expanded.length > initial.length)
  assert.ok(initial.every(base => expanded.some(extra => extra.tech === base.tech && extra.zone === base.zone)))
  for (const option of expanded) {
    const result = simulateReturn(incoming, option, 'me', draft)
    assert.ok(result.valid && result.zone === option.zone)
  }

  const middle = updateServe(createDraft('receive'), { ...setup, point: { lateral: 0, depth: .44 } })
  const reply = chooseStroke(middle, 1, 'bhFlatPush', 'fh-short')
  const [, ball] = getAnalysis(reply)
  assert.ok(ball.valid)
  const before = ball.points.at(-1).v
  const after = ball.follow.states[0].v
  const turn = Math.abs(Math.atan2(before[0] * after[1] - before[1] * after[0], before[0] * after[0] + before[1] * after[1]))
  assert.ok(turn < .2, `落台后水平转向约 ${turn * 180 / Math.PI}°`)
})

test('线路标签区分同接发的不同应对，兼容待选和不同长度的分支', () => {
  const receive = { tech: 'bhPush', zone: 'bh-long' }
  const third = { tech: 'bhLoopUnder', zone: 'mid-long' }
  const tails = [[receive, third], [{ ...receive }, { ...third, zone: 'fh-long' }],
    [{ ...receive, zone: 'fh-long' }], [], [receive, third, receive]]
  assert.deepEqual(tails.map((_, i) => distinguishingShotIndex(tails, i)), [1, 1, 0, -1, 2])
})

test('预览中换技术和微调不会写入第一条线路，切回已选线路保留原有落点和叫法', () => {
  let draft = opening('serve', 'right', 'left')
  draft = goTo(chooseStroke(draft, 1, getSuggestions(draft, 1)[0]), 2)
  const [first, second] = getSuggestions(draft, 2)
  const trial = previewFinalShot(draft, { ...first, label: '起板' })
  assert.equal(draft.steps.length, 2)
  const saved = addFinalShot(draft, moveLanding(trial, 2, .8, .7))
  const before = structuredClone(saved)
  const other = moveLanding(previewFinalShot(saved, second), 2, .7, .5)
  assert.deepEqual(saved, before)
  assert.equal(finalShotRoutes(saved).length, 1)
  const both = addFinalShot(saved, other)
  const restored = previewFinalShot(both, { tech: first.tech }, 0)
  assert.equal(restored.steps[2].label, '起板')
  assert.deepEqual(restored.steps[2].point, before.steps[2].point)
  assert.equal(finalShotRoutes(restored).length, 2)
})

test('F-5：toRoutinePayload 分类名称统一按 MAX_CATEGORY_LENGTH(60) 校验并做前后空格 trim', () => {
  const draft = finish(opening())
  for (const len of [32, 33, 59, 60]) {
    const raw = `  ${'分'.repeat(len)}  `
    const payload = toRoutinePayload(draft, { ...form, category: raw })
    assert.equal(payload.category, '分'.repeat(len))
    assert.equal(payload.category.length, len)
  }
  assert.throws(
    () => toRoutinePayload(draft, { ...form, category: '分'.repeat(61) }),
    /分类/,
  )
  assert.throws(
    () => toRoutinePayload(draft, { ...form, category: `  ${'分'.repeat(61)}  ` }),
    /分类/,
  )
})

test('原线路能模拟上台但技术已不合适，提示改技术并保留原板次、胶皮与连续落点', () => {
  const item = { ...form, mode: 'serve', myHand: 'right', hand: 'left', steps: [
    { family: 'plain', spin: 'dead', zone: 'fh-short', strength: 'medium', position: -1, distance: 30,
      pace: 'normal', rubbers: { me: { bh: 'longOx' } } },
    { tech: 'fhBlock', label: '正手碰', zone: 'mid-long', point: { lateral: -.18, depth: .65 } },
    { tech: 'bhKnock', zone: 'fh-long' },
  ] }
  const before = JSON.stringify(item)
  const draft = fromRoutine(item)
  const status = getStatus(draft)
  assert.equal(status.invalidIndex, 2)
  assert.equal(status.results[2].valid, true)
  assert.equal(status.invalidKind, 'technique')
  assert.match(routeWarning(status), /第 3 板.*来球近似不转.*上旋/)
  assert.equal(getFlightReview(draft, 2).warning, routeWarning(status))
  assert.equal(getFlightReview(draft, 2).fixed, undefined)
  const edit = goTo(draft, 2)
  const option = getSuggestions(edit, 2).find(o => o.tech !== 'bhKnock')
  const proposal = planFinalShot(edit, option)
  assert.ok(proposal.repairing && proposal.replacing)
  assert.equal(routeTails(proposal.trial).length, 1)
  assert.equal(getStatus(proposal.trial).complete, true)
  assert.equal(proposal.trial.steps[2].tech, option.tech)
  assert.deepEqual(proposal.trial.steps.slice(0, 2), draft.steps.slice(0, 2))
  assert.equal(proposal.base.steps[2].tech, 'bhKnock')
  const different = getSuggestions(proposal.trial, 2).find(o => o.tech !== option.tech)
  const another = planFinalShot(proposal.trial, different)
  assert.ok(!another.repairing && !another.replacing)
  assert.equal(routeWarning(getStatus(finish(opening()))), '')
  assert.equal(JSON.stringify(item), before)
  assert.equal(hasUnsavedWork(draft), false)
})

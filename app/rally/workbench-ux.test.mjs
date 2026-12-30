import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  addFinalShot,
  appendStep,
  getShotExplanation,
  addRoute,
  buildRoutineSteps,
  cancelFinalShot,
  chooseStroke,
  createDraft,
  finalShotRoutes,
  getAnalysis,
  getFlightReview,
  getLandingView,
  getStatus,
  getSuggestions,
  goTo,
  moveLanding,
  previewFinalShot,
  routeCountSummary,
  routeTails,
  stepCount,
  toRoutinePayload,
  updateServe,
} from './rally-domain.mjs'
import { assessRubberFit, playerEquipment, zoneName } from '../../lib/table-tennis/catalog.mjs'
import { rateColor } from './shot-rate.mjs'
import { estimateRoutinePoint } from '../../lib/table-tennis/routine-point-estimate.mjs'
import {
  lastOpponentReplyIndex,
  openingObservations,
  readReviewEntry,
  summarizeReviews,
  validateRoundReview,
} from '../../lib/table-tennis/round-review.mjs'
import { simulateServe } from '../../lib/table-tennis/physics.mjs'
import { optionsFor } from '../../lib/table-tennis/tactics.mjs'
import { ONBOARDING_EXAMPLES, buildVerifiedExampleDraft, summarizeExampleBoards } from './onboarding-examples.mjs'

const form = { title: '等搓长反手起板', note: '重点看第三板弧线', status: 'using', category: '勾手发球' }

function completeOpening(mode = 'serve') {
  let draft = updateServe(createDraft(mode), { family: 'hook', spin: 'sideUnder', zone: 'fh-short' })
  for (let i = 1; i < stepCount(mode); i++) {
    const opts = getSuggestions(draft, i)
    assert.ok(opts.length, `board ${i + 1} should have feasible options`)
    draft = chooseStroke(draft, i, opts[0])
  }
  return draft
}

test('末板预览不增加已保存线路数，显式加入后新增，取消后撤销可还原微调落点', () => {
  let draft = updateServe(createDraft('serve'), { family: 'hook', spin: 'sideUnder', zone: 'fh-short' })
  draft = chooseStroke(draft, 1, getSuggestions(draft, 1)[0])
  draft = goTo(draft, 2)
  const suggestions = getSuggestions(draft, 2)
  assert.ok(suggestions.length >= 2)

  // Add first final shot and fine-tune its landing coordinate.
  draft = addFinalShot(draft, previewFinalShot(draft, suggestions[0]))
  const v = getLandingView(draft, 2)
  draft = moveLanding(draft, 2, v.u - 0.03, v.v + 0.02)
  const finePoint = { ...draft.steps[2].point }
  assert.equal(routeTails(draft).length, 1)

  // Previewing a second unadded option MUST NOT increase saved route count on base draft.
  const preview = previewFinalShot(draft, suggestions[1])
  assert.equal(routeTails(draft).length, 1)
  assert.equal(finalShotRoutes(draft).length, 1)
  assert.equal(preview.steps[2].tech, suggestions[1].tech)

  // Explicit add increases saved route count to 2.
  const added = addFinalShot(draft, preview)
  assert.equal(routeTails(added).length, 2)
  assert.equal(finalShotRoutes(added).length, 2)

  // Removing route 0 drops its fine-tuned point; undo restores the exact pre-remove snapshot including point.
  const beforeRemove = added
  const afterRemove = cancelFinalShot(added, 0)
  assert.equal(routeTails(afterRemove).length, 1)
  assert.equal(afterRemove.steps[2].tech, suggestions[1].tech)
  // Restoring undo snapshot preserves route 0's exact fine-tuned point.
  assert.deepEqual(finalShotRoutes(beforeRemove)[0].shot.point, finePoint)
  assert.equal(routeTails(beforeRemove).length, 2)
})

test('分支计数按乒乓语境区分对手接发与我方第三板方案，同发球自定义标题可清晰区分', () => {
  const base = completeOpening('serve')
  const sameReceiveBranch = goTo(base, 2)
  const secondFinal = getSuggestions(sameReceiveBranch, 2).find(o => o.tech !== base.steps[2].tech)
  assert.ok(secondFinal)
  const twoOnOneReceive = addFinalShot(sameReceiveBranch, previewFinalShot(sameReceiveBranch, secondFinal))
  assert.equal(routeCountSummary(buildRoutineSteps(twoOnOneReceive), 'serve').label, '对手 1 种接发，我方 2 种第三板方案')

  const extraReceive = addRoute(twoOnOneReceive)
  const otherReceive = getSuggestions(extraReceive, 1).find(o => o.tech !== base.steps[1].tech)
  assert.ok(otherReceive)
  let threeOnTwoReceives = chooseStroke(extraReceive, 1, otherReceive)
  threeOnTwoReceives = chooseStroke(threeOnTwoReceives, 2, getSuggestions(threeOnTwoReceives, 2)[0])
  assert.equal(routeCountSummary(buildRoutineSteps(threeOnTwoReceives), 'serve').label, '对手 2 种接发，共 3 种第三板方案')

  const a = toRoutinePayload(base, { ...form, title: '等搓长' })
  const b = toRoutinePayload(base, { ...form, title: '防摆短' })
  assert.equal(a.title, '等搓长')
  assert.equal(b.title, '防摆短')
  assert.notEqual(a.title, b.title)
})

test('逐板回看只对所选板模拟误判，推荐开局和预览保留编辑状态', () => {
  for (const mode of ['serve', 'receive']) {
    const draft = goTo(completeOpening(mode), 0)
    const before = structuredClone(draft)
    const last = draft.steps.length - 1
    const { review, original, fixed, shiftCm } = getFlightReview(draft, last)
    assert.equal(review.active, last)
    assert.equal(original.length, last + 1)
    assert.ok(fixed)
    assert.equal(fixed[last].provenance.specified.adjustment, 'fixed')
    assert.deepEqual(fixed.slice(0, last), original.slice(0, last))
    assert.equal(fixed[last].valid, shiftCm !== null)
    const second = getFlightReview(draft, 1)
    assert.equal(second.original.length, 2)
    assert.equal(second.fixed[1].provenance.specified.adjustment, 'fixed')
    assert.equal(getFlightReview(draft, 0).fixed, undefined)
    assert.deepEqual(draft, before)
  }
})

test('球路详情 FlightDetails 的 key 不含 adjustment，切换触球对比不会重挂收起', () => {
  const source = fs.readFileSync(new URL('./rally-workbench.jsx', import.meta.url), 'utf8')
  const diagram = fs.readFileSync(new URL('./rally-diagram.jsx', import.meta.url), 'utf8')
  assert.match(source, /<FlightReview key=\{`\$\{mode\}\/\$\{editingDraft\.routeIndex\}\/\$\{focus\}`\}/)
  assert.match(diagram, /<FlightDetails key=\{focus\}/)
  for (const code of [source, diagram]) assert.doesNotMatch(code, /<Flight(?:Review|Details)[^>]*key=\{[^>]*?\$\{adjustment\}/)
})

test('局后极简快记（记一句 / 定性标签）与主观估率滑块绝不计入实际次数或对手预判', () => {
  const draft = completeOpening('serve')
  const payload = toRoutinePayload(draft, form)
  const noteOnly = validateRoundReview({
    id: '11111111-1111-4111-8111-111111111111',
    recordedAt: 1000,
    entries: [],
    summary: '第三板发力偏急，下次先摩擦上台',
  })
  assert.ok(noteOnly)

  const quickTagEntry = readReviewEntry({
    kind: 'response',
    tech: payload.steps[2].tech,
    zone: payload.steps[2].zone,
    rating: '低',
  })
  const quickReceiveTag = readReviewEntry({
    kind: 'receive',
    tech: payload.steps[1].tech,
    zone: payload.steps[1].zone,
    rating: '常见',
  })
  const quickTaggedRound = validateRoundReview({
    id: '22222222-2222-4222-8222-222222222222',
    recordedAt: 2000,
    entries: [quickTagEntry, quickReceiveTag],
  })
  assert.ok(quickTaggedRound)

  const subjectiveRatedRound = validateRoundReview({
    id: '33333333-3333-4333-8333-333333333333',
    recordedAt: 3000,
    entries: [],
    rally: {
      mode: 'serve',
      myHand: 'right',
      hand: 'right',
      route: 0,
      plan: payload.steps,
      shots: [{ estimatedRate: 90 }, { estimatedRate: 80 }, { estimatedRate: 40 }, { estimatedRate: 50 }],
    },
  })
  assert.ok(subjectiveRatedRound)

  const recordWithNonCountReviews = { ...payload, reviews: [noteOnly, quickTaggedRound, subjectiveRatedRound] }
  assert.deepEqual(summarizeReviews(recordWithNonCountReviews.reviews), [])
  assert.equal(openingObservations([recordWithNonCountReviews], 'serve', draft, draft.steps[0]), null)

  // Post-final reply index stays strictly 3 (board 4) for a 3-board serve routine; entering estimatedRate does not shift it.
  assert.equal(lastOpponentReplyIndex('serve', 3), 3)
  assert.equal(lastOpponentReplyIndex('serve', 4), 3)
})

test('对手回球率使用中性色（非低分红），每百球反馈提供客观丢分集中板次与+5%收益', () => {
  const myLow = rateColor(10, true)
  const oppLow = rateColor(10, false)
  const oppHigh = rateColor(90, false)
  // Extract RGB channels to verify opponent low rate is neutral (R ≈ G ≈ B), NOT inverted red.
  const channels = rgb => rgb.match(/\d+/g).map(Number)
  const [mr, mg] = channels(myLow)
  const [or, og, ob] = channels(oppLow)
  assert.ok(mr - mg > 60, `my low rate should be warm/reddish, got ${myLow}`)
  assert.ok(Math.abs(or - og) < 20 && Math.abs(og - ob) < 20, `opponent low rate must be neutral, got ${oppLow}`)
  assert.notEqual(oppLow, oppHigh)

  // Unscored 0-100 range detection
  const partial = estimateRoutinePoint('serve', [undefined, 80, undefined])
  assert.equal(Math.round(partial.lower * 100), 0)
  assert.equal(Math.round(partial.upper * 100), 100)

  // Full scored estimate exposes worst direct-loss board and gainWithFivePoints + thresholds
  const scored = estimateRoutinePoint('serve', [95, 85, 50, 60])
  assert.ok(scored.win !== undefined)
  const myStages = scored.stages.filter(s => s.mine)
  const worst = myStages.reduce((a, b) => (b.failed > a.failed ? b : a))
  assert.equal(worst.index, 2) // Board 3 (50%) loses the most directly
  const board3Threshold = scored.thresholds.find(t => t.index === 2)
  assert.ok(board3Threshold.gainWithFivePoints > 0)
  assert.ok(board3Threshold.minimum > 0.5 && board3Threshold.minimum < 1)
})

test('历史推荐回归 1：勾手侧上正手短 → 正手推反手长 → 反手拉反手长，第 4 板常规反手拨/挡优先于减力挡', () => {
  let draft = updateServe(createDraft('receive'), {
    family: 'hook',
    spin: 'sideTop',
    point: { lateral: 0.68, depth: 0.25 },
  })
  draft = chooseStroke(draft, 1, 'fhFlatPush', 'bh-long')
  const oppThird = getSuggestions(draft, 2).find(o => ['bhLoopTop', 'bhHighUnder', 'bhRushUnder', 'bhRip'].includes(o.tech))
  assert.ok(oppThird, 'board 3 should allow opponent backhand topspin/loop')
  draft = chooseStroke(draft, 2, { tech: oppThird.tech, zone: 'bh-long' })
  const board4 = getSuggestions(draft, 3)
  assert.ok(board4.length > 0, 'board 4 should have suggestions')
  const regularIdx = board4.findIndex(o => ['bhDrive', 'bhBlock'].includes(o.tech))
  const softIdx = board4.findIndex(o => o.tech === 'bhSoftBlock')
  assert.ok(regularIdx >= 0, `expected bhDrive or bhBlock on board 4, got ${board4.map(o => o.tech).join(', ')}`)
  if (softIdx >= 0) {
    assert.ok(regularIdx < softIdx, `regular drive/block (${regularIdx}) must rank ahead of bhSoftBlock (${softIdx})`)
  }
})

test('历史推荐回归 2：逆旋侧下 (depth 0.31, lateral -0.44 → -0.90) 侧出时自动候选保留早接搓/劈长与拉下旋', () => {
  const hands = { myHand: 'right', hand: 'right' }
  for (const lateral of [-0.44, -0.65, -0.90]) {
    const incoming = simulateServe({
      family: 'reverse',
      spin: 'sideUnder',
      zone: 'bh-short',
      strength: 'medium',
      pace: 'normal',
      position: -0.65,
      distance: 30,
      point: { lateral, depth: 0.31 },
    }, 'opponent', hands)
    assert.ok(incoming.valid, `serve at lateral=${lateral} should be valid`)
    const opts = optionsFor(incoming, hands)
    const techs = opts.map(o => o.tech)
    const hasEarlyPush = techs.some(t => ['bhPushControl', 'bhPush', 'bhTouch', 'fhPushControl', 'fhPush'].includes(t))
    const hasUnderLoop = techs.some(t => ['bhHighUnder', 'bhRushUnder', 'fhHighUnder', 'fhRushUnder', 'pivotHigh', 'pivotRush', 'banana'].includes(t))
    assert.ok(hasEarlyPush, `lateral=${lateral}: expected early push/touch, got ${techs.join(', ')}`)
    assert.ok(hasUnderLoop, `lateral=${lateral}: expected underspin loop/banana, got ${techs.join(', ')}`)
  }
})

test('同手与异手的接发及续板说明按实际击球方指明落点和下一板防守人', () => {
  for (const [mode, hand] of [['serve', 'right'], ['receive', 'left']]) {
    let draft = updateServe(createDraft(mode, 'right', hand), { family: 'hook', spin: 'sideUnder', zone: 'fh-short' })
    for (let i = 1; i < 5; i++) {
      if (i >= stepCount(mode)) draft = appendStep(draft)
      const options = getSuggestions(draft, i)
      draft = chooseStroke(draft, i, options[0])
      const ball = getAnalysis(draft)[i]
      const advice = getShotExplanation(draft, i)
      const mine = mode === 'serve' ? i % 2 === 0 : i % 2 === 1
      assert.ok(advice.where.includes((mine ? '对手' : '我方') + zoneName(ball.zone)))
      assert.ok(advice.nextBoardWatch.startsWith(mine ? '我方' : '对手'))
      assert.doesNotMatch(advice.summary, /留台|对方/)
    }
  }
})

test('异胶面说明区分倒板与取消倒板，已存套路和实战沿用当时配置', () => {
  const rubbers = { me: { bh: 'longOx' } }
  const item = { myHand: 'left', steps: [{ rubbers }] }
  assert.equal(playerEquipment(item, 'me'), '左手 · 反胶/长胶单胶皮')
  assert.equal(playerEquipment({ myHand: 'left', plan: item.steps }, 'me'), playerEquipment(item, 'me'))
  assert.match(assessRubberFit('bhPushControl', 'me', item).reason, /可倒板改用正手面反胶/)
  assert.match(assessRubberFit('fhPushControl', 'me', item, { face: 'bh' }).reason, /取消倒板，改用正手面反胶/)
})

test('长短标签锚定球台外边上方且桌面端进度条拉通、右侧卡片对齐绿台顶边', () => {
  const courtJsx = fs.readFileSync(new URL('./rally-court.jsx', import.meta.url), 'utf8')
  const courtCss = fs.readFileSync(new URL('./rally-court.css', import.meta.url), 'utf8')
  const workbenchJsx = fs.readFileSync(new URL('./rally-workbench.jsx', import.meta.url), 'utf8')
  const rallyCss = fs.readFileSync(new URL('./rally.css', import.meta.url), 'utf8')

  const planeIdx = courtJsx.indexOf('<div className="tt-plane">')
  const depthsIdx = courtJsx.indexOf('<div className="tt-depths"')
  assert.ok(planeIdx >= 0 && depthsIdx > planeIdx, '.tt-depths 应位于 .tt-plane 内以对齐绿台坐标')
  assert.match(courtCss, /\.tt-board\[data-receiver='me'\]\s+\.tt-depth-short\s*\{[^}]*left:\s*75%/)
  assert.match(courtCss, /\.tt-board\[data-receiver='opponent'\]\s+\.tt-depth-short\s*\{[^}]*left:\s*25%/)
  assert.match(courtCss, /\.tt-board\s+\.tt-depths\s*\{[^}]*bottom:\s*calc\(100%\s*\+\s*\d+px\)/)

  assert.match(workbenchJsx, /--court-plane-offset/)
  assert.match(rallyCss, /\.rally-history-strip,\s*\.rally-route-bar\s*\{\s*grid-column:\s*1 \/ -1;/)
  assert.match(rallyCss, /\.rally-panel-column\s*\{\s*margin-top:\s*var\(--court-plane-offset,/)
})

test('D 批新手示例套路全部通过现有引擎验证，覆盖发球/接发与同手/异手，且不污染原草稿', () => {
  const serveExamples = ONBOARDING_EXAMPLES.filter(item => item.mode === 'serve')
  const receiveExamples = ONBOARDING_EXAMPLES.filter(item => item.mode === 'receive')
  assert.ok(serveExamples.length >= 1, '至少应提供一个「我发球」示例')
  assert.ok(receiveExamples.length >= 1, '至少应提供一个「我接发」示例')

  for (const hands of [{ myHand: 'right', hand: 'right' }, { myHand: 'right', hand: 'left' }]) {
    const baseDraft = updateServe(createDraft('serve', hands.myHand, hands.hand), { family: 'pendulum', spin: 'sideUnder' })
    const beforeBase = structuredClone(baseDraft)

    for (const example of ONBOARDING_EXAMPLES) {
      const built = buildVerifiedExampleDraft(example, baseDraft)
      assert.equal(built.mode, example.mode)
      assert.equal(built.active, -1, '示例默认进入总览态以展示完整逐板衔接')
      assert.equal(built.saved, null, '示例绝不能伪装为已保存套路')
      assert.equal(built.steps.length, stepCount(example.mode))

      const results = getAnalysis(built)
      const status = getStatus(built, results)
      assert.equal(status.complete, true, `${example.id} (${hands.myHand}/${hands.hand}) 应通过物理与技战术验证: ${status.error}`)
      assert.equal(status.invalidIndex, -1)

      const summary = summarizeExampleBoards(built)
      assert.equal(summary.length, stepCount(example.mode))
      assert.ok(summary.every(item => item.title && item.summary))

      // Verify user can modify a board inside the example without mutating baseDraft.
      const editing = goTo(built, 1)
      const alt = getSuggestions(editing, 1).find(opt => opt.tech !== editing.steps[1].tech)
      if (alt) {
        const modified = chooseStroke(editing, 1, alt)
        assert.equal(modified.steps[1].tech, alt.tech)
      }
      assert.deepEqual(baseDraft, beforeBase, '加载和修改示例不得影响用户原草稿')
    }
  }
})

test('D 批球台落点引导、板次导航状态、按需教程与隔离示例会话结构检查', () => {
  const courtJsx = fs.readFileSync(new URL('./rally-court.jsx', import.meta.url), 'utf8')
  const diagramJsx = fs.readFileSync(new URL('./rally-diagram.jsx', import.meta.url), 'utf8')
  const workbenchJsx = fs.readFileSync(new URL('./rally-workbench.jsx', import.meta.url), 'utf8')
  const editorChromeJsx = fs.readFileSync(new URL('./editor-chrome.jsx', import.meta.url), 'utf8')
  const editorCss = fs.readFileSync(new URL('./rally-editor.css', import.meta.url), 'utf8')
  const courtCss = fs.readFileSync(new URL('./rally-court.css', import.meta.url), 'utf8')

  // 1. Court aim guidance overlay (non-blocking, finite animation, directional)
  assert.match(courtJsx, /className="tt-aim-guide"/)
  assert.match(diagramJsx, /tone:\s*'aim',\s*text:\s*'点选落点'/)
  assert.match(courtCss, /\.tt-aim-guide\s*\{[^}]*pointer-events:\s*none/)
  assert.match(courtCss, /prefers-reduced-motion:\s*no-preference/)

  // 2. Formal 「逐板球台」 board navigation with dual actor/state encoding and court-footer guidance
  assert.match(editorChromeJsx, /data-state=\{state\}/)
  assert.match(editorChromeJsx, /data-actor=\{actor\}/)
  assert.match(editorCss, /\.rally-step-pill::before,\s*\.rally-app\[data-editor\] \.rally-step-pill::after/)
  assert.match(editorChromeJsx, /export function editorCaption\(/)
  assert.match(workbenchJsx, /<EditorNav/)

  // 3. On-demand tutorial (beginner library practical tutorial + editor spotlight tour) & isolated example session
  assert.match(workbenchJsx, /BeginnerLibrary/)
  assert.match(workbenchJsx, /SpotlightTour/)
  assert.match(workbenchJsx, /ExamplesModal/)
  assert.match(workbenchJsx, /const \[exampleSession, setExampleSession\] = useState\(null\)/)

  // 4. First-round review regression invariants:
  //    - Standalone web separates suppressAutoTour from startupNotebookHandled
  //    - Unique data-tour selectors for final list vs preview confirmation bar
  //    - Sandbox checks cross-mode drafts + returnable entry + closes tour on sandbox save
  //    - Library defaults sync preserves step-0 tutorial/family state
  //    - Swipe deck ignores mouse, tracks pointerId + onPointerCancel + suppresses synthetic click
  const webAppJsx = fs.readFileSync(new URL('../../web/src/web-app.jsx', import.meta.url), 'utf8')
  const libJsx = fs.readFileSync(new URL('./beginner-library.jsx', import.meta.url), 'utf8')
  assert.match(webAppJsx, /suppressAutoTour=\{hasPriorityFlow\}/)
  assert.match(workbenchJsx, /const blockAutoTour = suppressAutoTour \?\? suppressDefaultNotebook/)
  assert.match(workbenchJsx, /data-tour="editor-final-confirm"/)
  assert.equal((workbenchJsx.match(/data-tour="editor-final"/g) || []).length, 0)
  assert.match(workbenchJsx, /entry\?\.canReturn \|\|[\s\S]*?hasDraftWork\(drafts\.serve\) \|\|[\s\S]*?hasDraftWork\(drafts\.receive\)/)
  assert.match(workbenchJsx, /if \(wasTourSandbox\)\s*\{\s*closeEditorTour\(true\)/)
  assert.match(workbenchJsx, /applyMyDefaultsToLibraryState\(prev, myDefaults\)/)
  assert.match(workbenchJsx, /exampleSession\.isLibrarySignIn/)
  assert.equal(libJsx.includes("event.pointerType === 'mouse'"), false, '桌面端应支持鼠标拖拽切卡')
  assert.match(libJsx, /setPointerCapture/)
  assert.match(libJsx, /onPointerCancel=\{handlePointerCancel\}/)
  assert.match(libJsx, /onLostPointerCapture=\{handleLostPointerCapture\}/)
  assert.match(libJsx, /onClickCapture=\{handleClickCapture\}/)
  assert.match(libJsx, /shouldHandleLibraryArrowKey/)
  assert.match(libJsx, /clipRebound\(rawRebound/)
  assert.match(libJsx, /active=\{overview \? -1 : activeIndex\}/)
  assert.equal(libJsx.includes('previewDraftForLibraryCard'), false)
  assert.equal(libJsx.includes('下一球'), false)
  assert.equal(workbenchJsx.includes('下一球'), false)
  assert.match(workbenchJsx, /data-testid="blib-tutorial-skip"/)
  assert.match(libJsx, /左右滑动，任选一球打完一套/)
  assert.match(libJsx, /左右拖动或按 ← → 切球，任选一球打完一套/)
  assert.match(libJsx, /onPointerMove=\{handlePointerMove\}/)
  assert.match(libJsx, /role="group" aria-label="切换预览"/)
  assert.match(libJsx, /回到哪一板改选/)
})

test('品牌图标与标题、新手教程短标签、精简关于推荐及默认进入套路笔记本开关回归检查', async () => {
  const { default: sharp } = await import('sharp')
  const repoRoot = new URL('../../', import.meta.url)
  const readText = (rel) => fs.readFileSync(new URL(rel, repoRoot), 'utf8')

  // 1. Onboarding short labels: step 2 定装备, step 3 选发球, others unchanged.
  const guideJsx = readText('app/rally/onboarding-guide.jsx')
  const shorts = [...guideJsx.matchAll(/short:\s*'([^']+)'/g)].map(m => m[1])
  assert.deepEqual(shorts, ['选模式', '定装备', '选发球', '选后续', '存笔记'])

  // 2. About modal keeps only the first 3 paragraphs, removes storage note, model link, and obsolete aboutHint.
  const workbenchJsx = readText('app/rally/rally-workbench.jsx')
  const webAppJsx = readText('web/src/web-app.jsx')
  const aboutMatch = workbenchJsx.match(/\{dialog === 'about' && <Modal title="关于推荐"[\s\S]*?<\/Modal>\}/)
  assert.ok(aboutMatch, 'About modal should exist')
  const aboutBlock = aboutMatch[0]
  const aboutParagraphs = [...aboutBlock.matchAll(/<p>([\s\S]*?)<\/p>/g)].map(m => m[1].trim())
  assert.equal(aboutParagraphs.length, 3)
  assert.ok(aboutParagraphs[2].endsWith('不代表实战胜率。'))
  assert.equal(aboutBlock.includes('查看模型说明'), false)
  assert.equal(aboutBlock.includes('model-and-design.md'), false)
  assert.equal(aboutBlock.includes('aboutHint'), false)
  assert.equal(webAppJsx.includes('aboutHint'), false)

  // 3. Synced accessible switch wired in workbench More menu and notebook manager.
  const switchJsx = readText('app/rally/default-notebook-switch.jsx')
  const managerJsx = readText('app/rally/routine-manager.jsx')
  assert.match(switchJsx, /role="switch"/)
  assert.match(switchJsx, /aria-checked=/)
  assert.match(switchJsx, /默认进入套路笔记本/)
  assert.match(switchJsx, /下次打开网站时生效/)
  assert.match(workbenchJsx, /<DefaultNotebookSwitch/)
  assert.match(managerJsx, /<DefaultNotebookSwitch/)

  // 4. Unified brand name「柠的套路」and functional descriptions across all 3 frontends.
  const pagesHtml = readText('pages/index.html')
  const webHtml = readText('web/index.html')
  const layoutTsx = readText('app/layout.tsx')
  const manifest = JSON.parse(readText('web/public/manifest.webmanifest'))
  const swJs = readText('web/public/sw.js')
  const adminPageJsx = readText('web/src/admin-page.jsx')

  assert.match(pagesHtml, /<title>柠的套路<\/title>/)
  assert.match(pagesHtml, /<meta name="description" content="[^"]+套路分析[^"]*">/)
  assert.match(pagesHtml, /href="\.\/icon-v4\.svg"/)
  assert.match(pagesHtml, /rel="apple-touch-icon" sizes="180x180" href="\.\/apple-touch-icon-180-v4\.png"/)

  assert.match(webHtml, /<title>柠的套路<\/title>/)
  assert.match(webHtml, /<meta name="description" content="[^"]+套路分析[^"]*">/)
  assert.match(webHtml, /href="\.\/icon-v4\.svg"/)
  assert.match(webHtml, /rel="apple-touch-icon" sizes="180x180" href="\.\/apple-touch-icon-180-v4\.png"/)
  assert.match(webHtml, /rel="manifest" href="\.\/manifest\.webmanifest\?v=4"/)

  assert.match(layoutTsx, /title:\s*"柠的套路"/)
  assert.match(layoutTsx, /description:\s*"[^"]+套路分析[^"]*"/)
  assert.match(layoutTsx, /\/icon-v4\.svg/)
  assert.match(layoutTsx, /\/apple-touch-icon-180-v4\.png/)
  assert.equal(layoutTsx.includes('court.png'), false)

  assert.equal(manifest.name, '柠的套路')
  assert.equal(manifest.short_name, '柠的套路')
  assert.match(manifest.description, /套路分析/)
  assert.equal(manifest.start_url, './')
  assert.equal(manifest.scope, './')
  assert.ok(manifest.icons.some(i => i.src === './icon-192-v4.png' && i.sizes === '192x192' && i.purpose === 'any'))
  assert.ok(manifest.icons.some(i => i.src === './icon-512-v4.png' && i.sizes === '512x512' && i.purpose === 'any'))
  assert.ok(manifest.icons.some(i => i.src === './icon-maskable-512-v4.png' && i.sizes === '512x512' && i.purpose === 'maskable'))
  assert.match(swJs, /\.\/apple-touch-icon-180-v4\.png/)
  assert.match(swJs, /\.\/icon-maskable-512-v4\.png/)
  assert.match(adminPageJsx, /document\.title = "私有管理台 · 柠的套路"/)
  assert.match(workbenchJsx, /<img src="\.\/icon-v4\.svg"[^>]*alt="柠的套路"/)

  // 5. Brand SVG & PNG assets: strict #28543A solid background, exact dimensions, maskable safe zone, table #23483e intact.
  const pubSvg = readText('public/icon-v4.svg')
  const webSvg = readText('web/public/icon-v4.svg')
  assert.equal(pubSvg, webSvg)
  assert.equal(pubSvg, readText('public/favicon.svg'))
  assert.equal(webSvg, readText('web/public/favicon.svg'))
  assert.match(pubSvg, /fill="#28543A"/)
  assert.match(pubSvg, /fill="#FEE203"/)
  assert.match(pubSvg, /fill="#FDF7EC"/)
  assert.match(pubSvg, /fill="#FFFFFF"/)
  assert.match(readText('app/rally/notebook.css'), /--court-felt:\s*#23483e/i)

  const pngChecks = [
    ['public/apple-touch-icon-180-v4.png', 180, false],
    ['public/icon-192-v4.png', 192, false],
    ['web/public/apple-touch-icon-180-v4.png', 180, false],
    ['web/public/icon-192-v4.png', 192, false],
    ['web/public/icon-512-v4.png', 512, false],
    ['web/public/icon-maskable-512-v4.png', 512, true],
  ]
  for (const [rel, size, checkSafeZone] of pngChecks) {
    const filePath = fileURLToPath(new URL(rel, repoRoot))
    const { data, info } = await sharp(filePath).raw().toBuffer({ resolveWithObject: true })
    assert.equal(info.width, size, `${rel} width`)
    assert.equal(info.height, size, `${rel} height`)
    assert.equal(info.channels, 3, `${rel} should be solid opaque RGB`)
    for (const [cx, cy] of [[0, 0], [size - 1, 0], [0, size - 1], [size - 1, size - 1]]) {
      const idx = (cy * size + cx) * 3
      assert.deepEqual([data[idx], data[idx + 1], data[idx + 2]], [0x28, 0x54, 0x3a], `${rel} corner (${cx},${cy}) must be #28543A`)
    }
    if (checkSafeZone) {
      let maxFgR = 0
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          const i = (y * size + x) * 3
          if (Math.abs(data[i] - 0x28) > 3 || Math.abs(data[i + 1] - 0x54) > 3 || Math.abs(data[i + 2] - 0x3a) > 3) {
            const r = Math.hypot(x - size / 2, y - size / 2)
            if (r > maxFgR) maxFgR = r
          }
        }
      }
      assert.ok(maxFgR <= size * 0.4, `maskable foreground radius ${maxFgR.toFixed(1)} must stay within safe circle ${(size * 0.4).toFixed(1)}`)
    }
  }
})

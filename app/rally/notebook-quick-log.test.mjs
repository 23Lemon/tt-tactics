import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import {
  addIncomingBranch,
  addResponseRoute,
  chooseStroke,
  createDraft,
  getSuggestions,
  moveLanding,
  toRoutinePayload,
  updateServe,
} from './rally-domain.mjs'
import {
  THUMB_TABLE_HEIGHT,
  THUMB_TABLE_WIDTH,
  buildRoutineThumbGeometry,
} from './notebook-thumb.mjs'
import {
  buildQuickLogPayload,
  canSubmitQuickLog,
  describeQuickLogAction,
  describeQuickLogFeedback,
  isQuickLogDirty,
  resolveQuickLogTargets,
} from './quick-log.mjs'
import {
  latestRatedRally,
  openingObservations,
  summarizeReviews,
  validateRoundReview,
} from '../../lib/table-tennis/round-review.mjs'
import { estimateRoutinePoint } from '../../lib/table-tennis/routine-point-estimate.mjs'
import {
  exportRoutine,
  exportRoutineLibrary,
  importRoutine,
  importRoutineLibrary,
} from '../../lib/table-tennis/sharing.mjs'
import { routineRoutes } from '../../lib/table-tennis/catalog.mjs'

function makeRoutine(mode = 'serve', myHand = 'right', hand = 'right', extraBranches = false) {
  let d = updateServe(createDraft(mode, myHand, hand), {
    family: 'hook',
    spin: 'sideUnder',
    zone: 'fh-short',
  })
  const b1 = getSuggestions(d, 1)
  assert.ok(b1.length > 0)
  d = chooseStroke(d, 1, b1[0])
  const b2 = getSuggestions(d, 2)
  assert.ok(b2.length > 0)
  d = chooseStroke(d, 2, b2[0])
  if (mode === 'receive') {
    const b3 = getSuggestions(d, 3)
    assert.ok(b3.length > 0)
    d = chooseStroke(d, 3, b3[0])
  }
  if (extraBranches && mode === 'serve') {
    if (b2.length > 1) {
      d = addResponseRoute(d)
      d = chooseStroke(d, 2, b2[1])
    }
    if (b1.length > 1) {
      d = addIncomingBranch(d)
      d = chooseStroke(d, 1, b1[1])
      const altThird = getSuggestions(d, 2)
      if (altThird.length) d = chooseStroke(d, 2, altThird[0])
    }
  }
  return toRoutinePayload(d, {
    title: '测试勾手套路',
    category: '周六球馆',
    status: 'using',
    note: '个人长期备注：第一板先盯短球',
  })
}

test('球路缩略图：准确投影发/接发坐标、同/异手镜像对称、区分旧无点与新精确点、缓存且百条长列表快速', () => {
  // 1. Both modes produce valid segments & landings within table bounds
  for (const mode of ['serve', 'receive']) {
    const item = makeRoutine(mode, 'right', 'right')
    const geom = buildRoutineThumbGeometry(item)
    assert.equal(geom.mode, mode)
    assert.equal(geom.routeCount, 1)
    assert.ok(geom.origin)
    assert.equal(geom.primarySegments.length, mode === 'serve' ? 3 : 4)
    assert.equal(geom.landings.length, mode === 'serve' ? 3 : 4)
    for (const pt of geom.landings) {
      assert.ok(pt.x >= 0 && pt.x <= THUMB_TABLE_WIDTH)
      assert.ok(pt.y >= 0 && pt.y <= THUMB_TABLE_HEIGHT)
    }
    // WeakMap cache returns identical object reference
    assert.strictEqual(buildRoutineThumbGeometry(item), geom)
  }

  // 2. Exact left/right mirror symmetry (RR vs LL)
  const rr = makeRoutine('serve', 'right', 'right')
  const ll = { ...structuredClone(rr), myHand: 'left', hand: 'left' }
  const gRR = buildRoutineThumbGeometry(rr)
  const gLL = buildRoutineThumbGeometry(ll)
  assert.equal(gRR.landings.length, gLL.landings.length)
  for (let i = 0; i < gRR.landings.length; i++) {
    assert.ok(Math.abs(gRR.landings[i].x - gLL.landings[i].x) < 0.01, `board ${i + 1} x symmetry`)
    assert.ok(
      Math.abs((gRR.landings[i].y + gLL.landings[i].y) - THUMB_TABLE_HEIGHT) < 0.01,
      `board ${i + 1} y mirror symmetry`,
    )
  }

  // 3. Old v1 record without .point falls back cleanly; precise .point shifts thumbnail landing
  const legacyNoPoint = structuredClone(rr)
  for (const step of legacyNoPoint.steps) delete step.point
  const gLegacy = buildRoutineThumbGeometry(legacyNoPoint)
  assert.equal(gLegacy.landings.length, 3)

  let preciseDraft = updateServe(createDraft('serve', 'right', 'right'), {
    family: 'hook',
    spin: 'sideUnder',
    zone: 'fh-short',
  })
  preciseDraft = moveLanding(preciseDraft, 0, 0.14, 0.88)
  preciseDraft = chooseStroke(preciseDraft, 1, getSuggestions(preciseDraft, 1)[0])
  preciseDraft = chooseStroke(preciseDraft, 2, getSuggestions(preciseDraft, 2)[0])
  const preciseItem = toRoutinePayload(preciseDraft, { title: '精确点', category: '', status: 'using', note: '' })
  const gPrecise = buildRoutineThumbGeometry(preciseItem)
  const delta = Math.hypot(
    gPrecise.landings[0].x - gLegacy.landings[0].x,
    gPrecise.landings[0].y - gLegacy.landings[0].y,
  )
  assert.ok(delta > 5, `precise landing should visibly differ from default zone center (delta=${delta.toFixed(1)})`)

  // 4. Multi-route caps secondary ghost segments cleanly & 100 routines compute fast
  const multi = makeRoutine('serve', 'right', 'right', true)
  const gMulti = buildRoutineThumbGeometry(multi)
  assert.ok(gMulti.routeCount >= 2)
  assert.ok(gMulti.secondarySegments.length >= 1 && gMulti.secondarySegments.length <= 4)

  const batch = Array.from({ length: 100 }, (_, idx) => ({ ...multi, id: `r-${idx}` }))
  const t0 = performance.now()
  for (const rec of batch) buildRoutineThumbGeometry(rec)
  const elapsedMs = performance.now() - t0
  assert.ok(elapsedMs < 200, `100 routine thumbnails should compute quickly, took ${elapsedMs.toFixed(1)}ms`)

  // 5. Malformed / empty defensive handling
  assert.equal(buildRoutineThumbGeometry(null).primarySegments.length, 0)
  assert.equal(buildRoutineThumbGeometry({ mode: 'serve', steps: [] }).primarySegments.length, 0)
})

test('局后快记：支持仅写一句、仅点感受与同填原子保存，绝不误丢另一输入且零统计污染', () => {
  const item = makeRoutine('serve', 'right', 'right', true)
  const { targets, defaultIndex } = resolveQuickLogTargets(item, null)
  assert.equal(targets.length, 2) // board 2 (receive), board 3 (response)
  assert.equal(defaultIndex, 1) // defaults to last 'me' board
  const target = targets[defaultIndex]

  // Empty / whitespace rejected
  assert.equal(canSubmitQuickLog({ note: '   ', rating: '', target }), false)
  assert.equal(isQuickLogDirty({ note: '   ', rating: '' }), false)
  assert.equal(buildQuickLogPayload({
    id: '11111111-1111-4111-8111-111111111111',
    recordedAt: 1000,
    note: '   ',
    rating: '',
    target,
  }), null)

  // 1) One-line summary ONLY (even if customTech was changed, no feeling selected -> entries MUST stay empty!)
  assert.equal(canSubmitQuickLog({ note: '第三板发力太急', rating: '', target }), true)
  assert.equal(isQuickLogDirty({ note: '第三板发力太急', rating: '' }), true)
  assert.equal(describeQuickLogAction({ note: '第三板发力太急', rating: '' }), '保存这句话')
  const noteOnly = buildQuickLogPayload({
    id: '11111111-1111-4111-8111-111111111111',
    recordedAt: 1000,
    note: '  第三板发力太急  ',
    rating: '',
    target,
    customTech: 'fhDrive',
  })
  assert.ok(noteOnly)
  assert.deepEqual(noteOnly.round.entries, [], 'prefill/customTech without feeling must NEVER leak into entries')
  assert.equal(noteOnly.round.summary, '第三板发力太急')
  assert.equal(noteOnly.round.rally, undefined)
  assert.equal(describeQuickLogFeedback(noteOnly), '已记下这句话。')

  // 2) Qualitative feeling ONLY (no keyboard note needed)
  assert.equal(canSubmitQuickLog({ note: '', rating: '高', target }), true)
  assert.equal(describeQuickLogAction({ note: '', rating: '高' }), '保存快记 · 稳')
  const feelingOnly = buildQuickLogPayload({
    id: '22222222-2222-4222-8222-222222222222',
    recordedAt: 2000,
    note: '',
    rating: '高',
    target,
  })
  assert.ok(feelingOnly)
  assert.equal(feelingOnly.round.entries.length, 1)
  assert.equal(feelingOnly.round.entries[0].rating, '高')
  assert.equal(feelingOnly.round.entries[0].board, undefined)
  assert.equal(feelingOnly.round.entries[0].attempts, undefined)
  assert.equal(feelingOnly.round.entries[0].count, undefined)
  assert.equal(feelingOnly.round.summary, undefined)
  assert.equal(feelingOnly.round.rally, undefined)
  assert.ok(describeQuickLogFeedback(feelingOnly).startsWith('已快记：'))

  // 3) BOTH note AND feeling filled -> ONE atomic round preserving BOTH!
  assert.equal(describeQuickLogAction({ note: '上手弧线更稳', rating: '中' }), '一起保存 · 一般 + 一句话')
  const combined = buildQuickLogPayload({
    id: '33333333-3333-4333-8333-333333333333',
    recordedAt: 3000,
    note: '上手弧线更稳',
    rating: '中',
    target: targets[0], // opponent receive board 2
    customTech: '',
  })
  // Note: targets[0] is kind='receive', whose ratings are ['常见', '偶尔'] -> '中' must be rejected!
  assert.equal(combined, null)

  const combinedValid = buildQuickLogPayload({
    id: '33333333-3333-4333-8333-333333333333',
    recordedAt: 3000,
    note: '对手很爱搓反手长，我提前等位',
    rating: '常见',
    target: targets[0],
  })
  assert.ok(combinedValid)
  assert.equal(combinedValid.round.entries.length, 1)
  assert.equal(combinedValid.round.entries[0].kind, 'receive')
  assert.equal(combinedValid.round.entries[0].rating, '常见')
  assert.equal(combinedValid.round.summary, '对手很爱搓反手长，我提前等位')
  assert.ok(describeQuickLogFeedback(combinedValid).includes('并记下这句话'))

  // 4) Strict statistical isolation: none of these quick logs count as actual counts, estimates, or opponent prediction!
  const recordWithQuickLogs = {
    ...item,
    reviews: [noteOnly.round, feelingOnly.round, combinedValid.round],
  }
  assert.deepEqual(summarizeReviews(recordWithQuickLogs.reviews), [])
  assert.equal(openingObservations([recordWithQuickLogs], 'serve', item, item.steps[0]), null)
  assert.equal(latestRatedRally(recordWithQuickLogs, 0, routineRoutes(item.steps)[0]), null)
})

test('详细估率零值与未评严格区分、个人长期笔记与分享隐私/整库备份往返一致', () => {
  const item = makeRoutine('serve', 'right', 'right')
  const route0 = routineRoutes(item.steps)[0]

  // Zero-value (0%) vs unrated (undefined)
  const ratedWithZero = validateRoundReview({
    id: '44444444-4444-4444-8444-444444444444',
    recordedAt: 4000,
    entries: [],
    summary: '第三板失误偏多',
    rally: {
      mode: 'serve',
      myHand: 'right',
      hand: 'right',
      route: 0,
      plan: route0,
      shots: [{ estimatedRate: 90 }, { estimatedRate: 80 }, { estimatedRate: 0 }, { estimatedRate: 50 }],
    },
  })
  assert.ok(ratedWithZero)
  assert.equal(ratedWithZero.rally.shots[2].estimatedRate, 0)
  const estZero = estimateRoutinePoint('serve', [90, 80, 0, 50])
  assert.ok(estZero.win !== undefined)
  assert.ok(estZero.win < 0.25, '0% on board 3 must compute scored low win rate, not unrated')

  const estUnrated = estimateRoutinePoint('serve', [90, 80, undefined, 50])
  assert.equal(estUnrated.win, undefined, 'unrated board 3 must remain unscored')
  assert.ok(estUnrated.missing.includes(2))

  // Single-share privacy: default omits personal note AND ALWAYS omits practice reviews
  const itemWithData = { ...item, reviews: [ratedWithZero] }
  const defaultShare = importRoutine(exportRoutine(itemWithData, false))
  assert.equal(defaultShare.note, '')
  assert.equal(defaultShare.reviews, undefined)

  const shareWithNote = importRoutine(exportRoutine(itemWithData, true))
  assert.equal(shareWithNote.note, item.note)
  assert.equal(shareWithNote.reviews, undefined)

  // Full backup round-trip preserves BOTH personal long-term note AND reviews (including 0%)
  const backupJson = exportRoutineLibrary([itemWithData])
  const restored = importRoutineLibrary(backupJson)
  assert.equal(restored.length, 1)
  assert.equal(restored[0].note, item.note)
  assert.equal(restored[0].reviews.length, 1)
  assert.equal(restored[0].reviews[0].rally.shots[2].estimatedRate, 0)
})

test('第三批结构契约：统一防丢提交、并发锁、2D回放减动效、3D释放与严格CSS作用域', () => {
  const read = rel => fs.readFileSync(new URL(rel, import.meta.url), 'utf8')
  const reviewJsx = read('./routine-review.jsx')
  const detailJsx = read('./notebook-detail.jsx')
  const managerJsx = read('./routine-manager.jsx')
  const studioCss = read('./notebook-studio.css')

  // QuickLogPanel unified submit & concurrency protection: MUST call buildQuickLogPayload directly (no duplicated logic)
  const quickLogFn = reviewJsx.slice(
    reviewJsx.indexOf('export function QuickLogPanel'),
    reviewJsx.indexOf('export function ReviewEditor'),
  )
  assert.match(quickLogFn, /buildQuickLogPayload\(/)
  assert.equal(quickLogFn.includes('readReviewEntry('), false, 'QuickLogPanel must not duplicate readReviewEntry payload logic')
  assert.equal(quickLogFn.includes('validateRoundReview('), false, 'QuickLogPanel must not duplicate validateRoundReview payload logic')
  assert.match(quickLogFn, /<form className="notebook-quicklog-note" onSubmit=\{submitQuickLog\}>/)
  assert.match(quickLogFn, /onClick=\{\(\) => submitQuickLog\(\)\}/)
  assert.match(quickLogFn, /inFlightRef/)
  assert.match(quickLogFn, /pendingRoundRef/)
  assert.match(quickLogFn, /reportBusy\?\.\(false\)/)
  assert.match(quickLogFn, /重试保存/)

  // PracticeView replay isolation: QuickLogPanel stays mounted in hidden live container, separate busy flags, separate replay vs draft
  const practiceFn = detailJsx.slice(
    detailJsx.indexOf('function PracticeView'),
    detailJsx.indexOf('function RoutineNoteCard'),
  )
  assert.equal(
    /\{!historical\s*&&\s*\(\s*<QuickLogPanel/.test(practiceFn),
    false,
    'QuickLogPanel must NOT unmount when toggling historical replay',
  )
  assert.match(practiceFn, /className="nb-practice-live" hidden=\{Boolean\(historical\)\}/)
  assert.match(practiceFn, /const \[quickBusy, setQuickBusy\] = useState\(false\)/)
  assert.match(practiceFn, /const \[detailBusy, setDetailBusy\] = useState\(false\)/)
  assert.match(practiceFn, /onEdit=\{freezePlan\}/)
  assert.match(practiceFn, /if \(!quickDirty\) setSession\(null\)/)
  assert.match(practiceFn, /if \(!detailDirty && !hasRally\) setSession\(null\)/)

  // NotebookDetail: exact SimulatorCourt contract, 2D playback with reduced-motion, no duplicate note textarea in RoutineMetadataForm
  assert.ok(detailJsx.includes('<SimulatorCourt key={`${item.id}:${route}`} draft={draft} resetKey={`${item.id}:${route}`} replayRef={replayRef}>'))
  assert.match(detailJsx, /prefers-reduced-motion:\s*reduce/)
  assert.match(detailJsx, /RoutineCourtThumb/)
  const metaFormBlock = detailJsx.slice(
    detailJsx.indexOf('function RoutineMetadataForm'),
    detailJsx.indexOf('function useNotebookPlayback'),
  )
  assert.equal(metaFormBlock.includes('<textarea'), false, 'RoutineMetadataForm must not duplicate personal note editing')

  // RoutineManager: resets cursor on close, guards both unsavedNote and unsavedPractice, loads notebook-studio.css after notebook.css
  assert.match(managerJsx, /function doCloseLibrary\(\)\s*\{[\s\S]*?setCursor\(null\)/)
  assert.match(managerJsx, /const hasUnsaved = unsavedNote \|\| unsavedPractice/)
  const nbCssIdx = managerJsx.indexOf('import "./notebook.css"')
  const studioCssIdx = managerJsx.indexOf('import "./notebook-studio.css"')
  assert.ok(nbCssIdx >= 0 && studioCssIdx > nbCssIdx)

  // notebook-studio.css stays scoped to notebook dialogs & uses clean 899/900px breakpoint
  const studioRules = studioCss.replace(/\/\*[\s\S]*?\*\//g, '')
  assert.match(studioRules, /@media \(max-width:\s*899px\)/)
  assert.match(studioRules, /@media \(min-width:\s*900px\)/)
  assert.equal(studioRules.includes('[data-library]'), false)
  assert.equal(studioRules.includes('[data-editor]'), false)
})

test('快记预填显示所选分支的倒板和叫法，感受记录不反推击球面', () => {
  const normal = { tech: 'bhDrive', zone: 'mid-long' }
  const item = { mode: 'receive', steps: [{}, normal] }
  const draft = { steps: [{}, { ...normal, face: 'fh', label: '迎前拨' }] }
  const [target] = resolveQuickLogTargets(item, draft).targets
  assert.equal(target.planName, '迎前拨（倒板）')
  assert.equal(resolveQuickLogTargets(item, null).targets[0].planName, '反手拨')
  const input = { id: '11111111-1111-4111-8111-111111111111', recordedAt: 1000, rating: '高', target }
  const { entry } = buildQuickLogPayload(input)
  assert.deepEqual(entry, { ...normal, kind: 'response', rating: '高' })
  assert.deepEqual(buildQuickLogPayload({ ...input, customTech: 'bhBlock' }).entry, { ...entry, tech: 'bhBlock' })
})

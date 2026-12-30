import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import {
  analyzeTrainingFocus,
  buildPointEstimateModel,
  formatBalls,
  formatHeadlineBalls,
  formatTiedGainSummary,
  formatWinPercent,
  minimumIntPercent,
  summarizeHistoricalEstimate,
} from './practice-review-model.mjs'
import { estimateRoutinePoint } from '../../lib/table-tennis/routine-point-estimate.mjs'

const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-10, `${a} ≠ ${b}`)

const recvShots = (rates) => [
  { name: '勾手侧下', estimatedRate: rates[0] },
  { name: '正手劈长', estimatedRate: rates[1] },
  { name: '反手拉下旋', estimatedRate: rates[2] },
  { name: '反手反撕', estimatedRate: rates[3] },
  ...(rates.length > 4 ? [{ name: undefined, estimatedRate: rates[4] }] : []),
]

const serveShots = (rates) => [
  { name: '勾手侧下', estimatedRate: rates[0] },
  { name: '正手搓', estimatedRate: rates[1] },
  { name: '正手拉下旋', estimatedRate: rates[2] },
  ...(rates.length > 3 ? [{ name: undefined, estimatedRate: rates[3] }] : []),
]

test('可复现对照样例（接发4板）：第2板 55% vs 70% 手算核对、整数门槛向上取整与无误导舍入', () => {
  // Baseline: [null, 55, 50, 60, 30]
  const base = buildPointEstimateModel({
    mode: 'receive',
    shots: recvShots([undefined, 55, 50, 60, 30]),
    title: '接勾手劈长转第四板',
  })
  assert.equal(base.scored, true)
  assert.equal(base.summaryState, 'scored')
  assert.equal(base.summaryValue, '约赢 42 球')
  assert.equal(base.exactWinPercent, '41.5%')

  // Exact probabilities:
  near(base.audit.win, 0.41525)
  near(base.audit.directWins, 0.3905)
  near(base.audit.directLosses, 0.56)
  near(base.audit.openRally, 0.0495)
  near(base.audit.openRallyWins, 0.02475)
  near(base.audit.directWins + base.audit.directLosses + base.audit.openRally, 1)

  // Rounding discrepancy detected & never writes false "= 100 球" or "精确"
  assert.equal(base.audit.hasRoundingDiff, true)
  assert.match(base.shareText, /四舍五入/)
  assert.equal(base.shareText.includes('= 100 球'), false)
  assert.equal(base.shareText.includes('精确'), false)
  assert.equal(base.shareText.includes('+5%'), false)

  // Ceiling integer thresholds: 66.225% -> 67%, 96.256% -> 97%
  assert.equal(base.focus.worstLossGroup.status, 'single')
  assert.equal(base.focus.worstLossGroup.boards[0].index, 1)
  near(base.focus.worstLossGroup.failed, 0.45)
  assert.equal(base.focus.bestGainGroup.status, 'single')
  assert.equal(base.focus.bestGainGroup.boards[0].index, 1)
  near(base.focus.bestGainGroup.gainWithFivePoints, 0.03775)
  assert.equal(base.focus.myBoards[0].minimumIntPercent, 67)
  assert.equal(base.focus.myBoards[1].minimumIntPercent, 97)
  assert.match(base.focus.myBoards[0].thresholdText, /至少 67%/)
  assert.match(base.focus.myBoards[1].thresholdText, /至少 97%/)
  assert.equal(base.focus.diverges, false)

  // Raised Board 2 from 55% -> 70%, others unchanged: [null, 70, 50, 60, 30]
  const raised = buildPointEstimateModel({
    mode: 'receive',
    shots: recvShots([undefined, 70, 50, 60, 30]),
    title: '接勾手劈长转第四板',
  })
  near(raised.audit.win, 0.5285)
  near(raised.audit.win - base.audit.win, 0.11325)
  assert.equal(raised.summaryValue, '约赢 53 球')
  assert.equal(raised.exactWinPercent, '52.9%')
  assert.match(raised.focus.myBoards[0].thresholdText, /当前已超一半.*至少 67%/)
  assert.match(raised.shareText, /主观估计/)
  assert.match(raised.shareText, /五五开/)
})

test('终审回归 1：接发 [99,99,99,99]（49.9900995/100）不误报 50% 或 99% 门槛，且捕获 2+2+96.1 舍入差异', () => {
  const model = buildPointEstimateModel({
    mode: 'receive',
    shots: recvShots([undefined, 99, 99, 99, 99]),
    title: '接发全99临界回归',
  })
  assert.equal(model.scored, true)
  near(model.audit.win, 0.499900995)
  // Must NEVER falsely display 50 球 or 50%!
  assert.equal(model.summaryValue, '略低于 50 球')
  assert.equal(model.exactWinPercent, '略低于 50%')
  assert.equal(model.audit.winTotalText, '略低于 50 球')
  // Must detect conservation (2 + 2 + 96.1 = 100.1) & openRally split (48 + 48 = 96 != 96.1) rounding!
  assert.equal(model.audit.hasRoundingDiff, true)
  assert.equal(model.shareText.includes('= 100 球'), false)
  assert.equal(model.shareText.includes('精确'), false)
  assert.match(model.shareText, /四舍五入/)
  // Both Board 2 and Board 4 thresholds must ceil to 100% (99% is NOT enough!)
  assert.equal(model.focus.myBoards[0].minimumIntPercent, 100)
  assert.equal(model.focus.myBoards[1].minimumIntPercent, 100)
  assert.match(model.focus.myBoards[0].thresholdText, /至少 100%/)
  assert.match(model.focus.myBoards[1].thresholdText, /至少 100%/)
  assert.equal(model.shareText.includes('达约 99%'), false)
  assert.equal(model.shareText.includes('50%（'), false)
  // Partial cap (+1pp only)
  assert.equal(model.focus.myBoards[0].deltaPoints, 1)
  assert.match(model.focus.myBoards[0].gainActionText, /仅能提高 1 个百分点/)
})

test('终审回归 2：并列部分封顶 serve[99,100,99,98] 与极小正收益 serve[1,100,1,100]', () => {
  // 1) Tied partial cap: serve [99, 100, 99, 98] -> both Board 1 & Board 3 capped at +1pp!
  const tiedCap = buildPointEstimateModel({
    mode: 'serve',
    shots: serveShots([99, 100, 99, 98]),
    title: '并列封顶回归',
  })
  assert.equal(tiedCap.focus.bestGainGroup.status, 'tied')
  assert.deepEqual(tiedCap.focus.bestGainGroup.boards.map(b => b.index), [0, 2])
  assert.match(tiedCap.focus.bestGainGroup.summaryText, /仅能提高 1 个百分点/)
  assert.equal(tiedCap.focus.bestGainGroup.summaryText.includes('5 个百分点'), false)
  assert.match(tiedCap.shareText, /仅能提高 1 个百分点/)
  assert.equal(tiedCap.shareText.includes('每提高 5 个百分点'), false)
  // Win is 0.99 * 0.99 * 0.51 = 0.499851 (< 0.5) -> must say 略低于 50 球
  assert.equal(tiedCap.summaryValue, '略低于 50 球')
  assert.equal(tiedCap.focus.myBoards[0].minimumIntPercent, 100)

  // 2) Mixed-cap tie helper check
  const mixedText = formatTiedGainSummary(
    [{ boardNumber: 1, deltaPoints: 2 }, { boardNumber: 3, deltaPoints: 5 }],
    0.015,
  )
  assert.match(mixedText, /第 1 板提 2 个百分点/)
  assert.match(mixedText, /第 3 板提 5 个百分点/)
  assert.match(mixedText, /最高 100%/)

  // 3) Tiny positive gain: serve [1, 100, 1, 100] -> win = 0.00005, +5pp gain = 0.00025 (0.025 balls > 0!)
  const tiny = buildPointEstimateModel({
    mode: 'serve',
    shots: serveShots([1, 100, 1, 100]),
    title: '极小正收益回归',
  })
  near(tiny.audit.win, 0.00005)
  assert.equal(tiny.summaryValue, '不足 0.1 球')
  assert.equal(tiny.exactWinPercent, '< 0.1%')
  assert.equal(tiny.audit.winTotalText, '不足 0.1 球')
  assert.equal(tiny.focus.bestGainGroup.status, 'tied')
  assert.match(tiny.focus.bestGainGroup.summaryText, /多赢不足 0\.1 球/)
  assert.equal(tiny.focus.bestGainGroup.summaryText.includes('多赢 0 球'), false)
  assert.equal(tiny.focus.bestGainGroup.summaryText.includes('多赢约 0 球'), false)
  assert.equal(tiny.shareText.includes('多赢 0 球'), false)
  assert.equal(tiny.audit.hasRoundingDiff, true)
  // Stage 4 open-rally continuation is 0.01 balls -> 不足 0.1 球 (not 0 球)
  assert.equal(formatBalls(0.0001), '不足 0.1 球')
})

test('边界语义完整矩阵：0 / 极小正 / 略低50 / 刚好50 / 略高50 / 略低100 / 100 与浮点向上取整', () => {
  assert.equal(formatHeadlineBalls(0), '约赢 0 球')
  assert.equal(formatWinPercent(0), '0%')
  assert.equal(formatHeadlineBalls(0.0002), '不足 0.1 球')
  assert.equal(formatWinPercent(0.0002), '< 0.1%')
  assert.equal(formatHeadlineBalls(0.004), '约赢 0.4 球')
  assert.equal(formatWinPercent(0.004), '0.4%')
  assert.equal(formatHeadlineBalls(0.496), '约赢 49.6 球')
  assert.equal(formatWinPercent(0.496), '49.6%')
  assert.equal(formatHeadlineBalls(0.4999), '略低于 50 球')
  assert.equal(formatWinPercent(0.4999), '略低于 50%')
  assert.equal(formatHeadlineBalls(0.5), '刚好赢 50 球')
  assert.equal(formatWinPercent(0.5), '50%')
  assert.equal(formatHeadlineBalls(0.5001), '略高于 50 球')
  assert.equal(formatWinPercent(0.5001), '略高于 50%')
  assert.equal(formatHeadlineBalls(0.504), '约赢 50.4 球')
  assert.equal(formatWinPercent(0.504), '50.4%')
  assert.equal(formatHeadlineBalls(0.996), '约赢 99.6 球')
  assert.equal(formatWinPercent(0.996), '99.6%')
  assert.equal(formatHeadlineBalls(0.9999), '略低于 100 球')
  assert.equal(formatWinPercent(0.9999), '略低于 100%')
  assert.equal(formatHeadlineBalls(1), '约赢 100 球')
  assert.equal(formatWinPercent(1), '100%')

  // Exact 50% routine uses "刚好一半" semantics
  const exactHalf = buildPointEstimateModel({
    mode: 'serve',
    shots: serveShots([100, 100, 100, 100]),
  })
  assert.equal(exactHalf.summaryValue, '刚好赢 50 球')
  assert.equal(exactHalf.winSubLabel, '胜率 50%（刚好一半）')
  assert.match(exactHalf.focus.myBoards[0].thresholdText, /当前刚好一半.*至少保持 100%/)

  // Floating-point safe integer ceiling
  assert.equal(minimumIntPercent(0), 0)
  assert.equal(minimumIntPercent(0.14000000000000002), 14)
  assert.equal(minimumIntPercent(0.5000000000000001), 50)
  assert.equal(minimumIntPercent(0.5001), 51)
  assert.equal(minimumIntPercent(0.9901960687), 100)
  assert.equal(minimumIntPercent(1), 100)
  assert.equal(minimumIntPercent(null), null)
})

test('丢分最多与提分收益最高不是同一板时明确区分并给出分歧依据', () => {
  // serve [80, 50, 40, 80]: win = 0.496
  const model = buildPointEstimateModel({
    mode: 'serve',
    shots: serveShots([80, 50, 40, 80]),
    title: '发球三板对比',
  })
  assert.equal(model.focus.worstLossGroup.status, 'single')
  assert.equal(model.focus.worstLossGroup.boards[0].index, 2) // Board 3 loses 24 > 20
  assert.equal(model.focus.bestGainGroup.status, 'single')
  assert.equal(model.focus.bestGainGroup.boards[0].index, 0) // Board 1 gains +3.1 > +1.2
  assert.equal(model.focus.diverges, true)
  near(model.audit.win, 0.496)
  assert.equal(model.summaryValue, '约赢 49.6 球')
  assert.equal(model.focus.myBoards[0].minimumIntPercent, 81)
  assert.equal(model.focus.myBoards[1].minimumIntPercent, 42)
  assert.equal(model.audit.hasRoundingDiff, false) // 43.2 + 44 + 12.8 = 100 exact
})

test('并列、100% 封顶、接近 100% 封顶、0% 前序不可达板次均如实呈现且不强推', () => {
  const tieLoss = buildPointEstimateModel({ mode: 'serve', shots: serveShots([80, 100, 75, 50]) })
  assert.equal(tieLoss.focus.worstLossGroup.status, 'tied')
  assert.deepEqual(tieLoss.focus.worstLossGroup.boards.map(b => b.index), [0, 2])
  assert.match(tieLoss.shareText, /直接丢分最多（并列）/)

  const tieGain = buildPointEstimateModel({ mode: 'serve', shots: serveShots([80, 100, 80, 50]) })
  assert.equal(tieGain.focus.bestGainGroup.status, 'tied')
  assert.deepEqual(tieGain.focus.bestGainGroup.boards.map(b => b.index), [0, 2])
  assert.match(tieGain.shareText, /提高上台率收益最高（并列，最高 100%）/)

  const allHundred = buildPointEstimateModel({ mode: 'serve', shots: serveShots([100, 80, 100, 60]) })
  assert.equal(allHundred.focus.worstLossGroup.status, 'none')
  assert.equal(allHundred.focus.bestGainGroup.status, 'none')
  assert.equal(allHundred.focus.bestGainGroup.reason, 'allHundred')
  assert.equal(allHundred.focus.myBoards[0].cappedAtHundred, true)
  assert.match(allHundred.focus.myBoards[0].gainActionText, /已满 100%/)

  const partialCap = buildPointEstimateModel({ mode: 'serve', shots: serveShots([98, 50, 90, 40]) })
  assert.equal(partialCap.focus.myBoards[0].partialCap, true)
  assert.equal(partialCap.focus.myBoards[0].deltaPoints, 2)
  assert.match(partialCap.focus.myBoards[0].gainActionText, /仅能提高 2 个百分点/)

  const zeroUpstream = buildPointEstimateModel({ mode: 'receive', shots: recvShots([undefined, 0, 50, 60, 30]) })
  assert.equal(zeroUpstream.scored, true)
  assert.equal(zeroUpstream.summaryValue, '约赢 0 球')
  assert.equal(zeroUpstream.rows[1].unreachable, true)
  assert.equal(zeroUpstream.rows[2].unreachable, true)
  assert.match(zeroUpstream.rows[2].arrivalText, /前序未到达/)
  assert.equal(zeroUpstream.focus.myBoards[1].unreachable, true)
  assert.match(zeroUpstream.focus.myBoards[1].thresholdText, /前序未到达/)
  assert.equal(zeroUpstream.focus.bestGainGroup.boards[0].index, 1)

  const oppZero = buildPointEstimateModel({ mode: 'serve', shots: serveShots([90, 0, 60, 40]) })
  near(oppZero.audit.win, 0.9)
  assert.equal(oppZero.rows[2].unreachable, true)
  assert.equal(oppZero.focus.myBoards[1].unreachable, true)
  assert.equal(oppZero.focus.bestGainGroup.boards[0].index, 0)
})

test('全空、部分填与 0–100 无法判断区间绝不编造胜率与训练重点', () => {
  const empty = buildPointEstimateModel({ mode: 'serve', shots: serveShots([undefined, undefined, undefined]) })
  assert.equal(empty.scored, false)
  assert.equal(empty.summaryState, 'empty')
  assert.equal(empty.summaryValue, '待填写')
  assert.equal(empty.focus, null)
  assert.equal(empty.shareText, '')

  const undet = buildPointEstimateModel({ mode: 'serve', shots: serveShots([undefined, 80, undefined]) })
  assert.equal(undet.scored, false)
  assert.equal(undet.summaryState, 'undetermined')
  assert.equal(undet.summaryValue, '暂不能估计得分')
  assert.equal(undet.ratedShots.length, 1)
  assert.equal(undet.focus, null)

  const partial = buildPointEstimateModel({ mode: 'receive', shots: recvShots([undefined, 55, undefined, 60, 30]) })
  assert.equal(partial.scored, false)
  assert.equal(partial.summaryState, 'range')
  assert.equal(partial.summaryValue, '约赢 28–55 球')
  assert.deepEqual(partial.missing, [2])
  assert.equal(partial.focus, null)

  const zeroRated = buildPointEstimateModel({ mode: 'serve', shots: serveShots([90, 80, 0, 50]) })
  assert.equal(zeroRated.scored, true)
  assert.equal(zeroRated.missing.length, 0)
  assert.equal(zeroRated.focus.myBoards[1].ratePercent, 0)
})

test('续板、历史摘要与视图文案契约（无歧义 +5%、无精确/错误等式）', () => {
  const extended = buildPointEstimateModel({
    mode: 'serve',
    shots: [
      { name: '发球', estimatedRate: 90 },
      { name: '接发', estimatedRate: 70 },
      { name: '第三板', estimatedRate: 80 },
      { name: '第四板', estimatedRate: 60 },
      { name: '第五板', estimatedRate: 75 },
      { name: '第六板', estimatedRate: 50 },
    ],
  })
  assert.equal(extended.scored, true)
  assert.equal(extended.rows.length, 7)
  assert.equal(extended.focus.myBoards.length, 3)

  assert.equal(summarizeHistoricalEstimate({ entries: [], summary: '仅一句话' }), null)
  const scoredHist = summarizeHistoricalEstimate({
    rally: {
      mode: 'receive',
      plan: Array(4).fill({}),
      shots: [null, { estimatedRate: 55 }, { estimatedRate: 50 }, { estimatedRate: 60 }, { estimatedRate: 30 }],
    },
  })
  assert.deepEqual(scoredHist, { scored: true, label: '主观估率 · 约赢 42 球' })
  const nearHalfHist = summarizeHistoricalEstimate({
    rally: {
      mode: 'receive',
      plan: Array(4).fill({}),
      shots: [null, { estimatedRate: 99 }, { estimatedRate: 99 }, { estimatedRate: 99 }, { estimatedRate: 99 }],
    },
  })
  assert.deepEqual(nearHalfHist, { scored: true, label: '主观估率 · 略低于 50 球' })

  const directFocus = analyzeTrainingFocus(estimateRoutinePoint('serve', [95, 85, 50, 60]), serveShots([95, 85, 50, 60]))
  assert.equal(directFocus.worstLoss.index, 2)
  assert.equal(directFocus.bestGain.index, 2)

  // Source contract: UI component must NOT use ambiguous "+5%" or fake "= 100 球"
  const jsxSource = fs.readFileSync(new URL('./routine-point-estimate.jsx', import.meta.url), 'utf8')
  assert.equal(jsxSource.includes('+5%'), false, 'UI must use 提高 5 个百分点 rather than ambiguous +5%')
  assert.equal(jsxSource.includes('= 100 球'), false, 'UI must not print a literal "= 100 球" after rounded terms')
})

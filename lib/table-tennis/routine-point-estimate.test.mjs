import assert from 'node:assert/strict'
import test from 'node:test'
import { estimateRoutinePoint } from './routine-point-estimate.mjs'

const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-10, `${actual} ≠ ${expected}`)

test('接发从第二板开始，劈长与侧身冲按到板概率贡献整分胜率', () => {
  const rates = [0, 55, 50, 60, 30]
  const estimate = estimateRoutinePoint('receive', rates, 45)
  assert.equal(estimate.start, 1)
  near(estimate.win, 0.41525)
  assert.deepEqual(estimate.stages.map(({ index, mine }) => [index, mine]), [[1, true], [2, false], [3, true], [4, false]])
  const expectedFlow = [
    [1, .45, .55],
    [.55, .275, .275],
    [.275, .11, .165],
    [.165, .1155, .0495],
  ]
  estimate.stages.forEach(({ arriving, failed, continued }, i) => {
    const [a, f, c] = expectedFlow[i]
    near(arriving, a)
    near(failed, f)
    near(continued, c)
  })
  near(estimate.winners[0].probability, 0.275)
  near(estimate.winners[1].probability, 0.1155)
  near(estimate.openRally, 0.0495)
  near(estimate.openRallyWins, 0.02475)
  near(estimate.directWins + estimate.directLosses + estimate.openRally, 1)
  near(estimate.thresholds[0].minimum, 0.45 / 0.755)
  near(estimate.thresholds[1].minimum, (0.45 - 0.275) / (0.275 * 0.85))
  near(estimate.thresholds[0].gainWithFivePoints, 0.03775)
  near(estimate.thresholds[1].gainWithFivePoints, 0.0116875)
  const even = estimateRoutinePoint('receive', rates)
  near(even.thresholds[0].minimum, 0.5 / 0.755)
  near(even.thresholds[1].minimum, (0.5 - 0.275) / (0.275 * 0.85))
  const improved = estimateRoutinePoint('receive', [100, 80, 50, 60, 30])
  near(improved.win, 0.604)
  near(improved.thresholds[1].minimum, (0.5 - 0.4) / (0.4 * 0.85))
  near(estimateRoutinePoint('receive', [null, 65, 50, 65, 30]).win, 0.5045625)
})

test('缺少对手最后的回球率时给出上下界，真零回球率可直接得分', () => {
  const rates = [null, 55, 50, 60]
  const incomplete = estimateRoutinePoint('receive', rates)
  assert.deepEqual(incomplete.missing, [4])
  near(incomplete.lower, 0.3575)
  near(incomplete.upper, 0.44)
  assert.equal(incomplete.win, undefined)
  near(incomplete.stages.at(-1).arriving, .165)
  assert.equal(incomplete.stages.at(-1).continued, null)
  assert.equal(incomplete.stages.at(-1).failed, null)
  assert.equal(incomplete.openRally, null)
  near(estimateRoutinePoint('receive', [...rates, 0]).win, 0.44)
  near(estimateRoutinePoint('receive', [...rates, 100]).win, 0.3575)
  const noAdvance = estimateRoutinePoint('receive', [null, 0, null, 60])
  assert.equal(noAdvance.upper, 0)
  assert.deepEqual(noAdvance.missing, [2, 4])
  assert.ok(noAdvance.stages.slice(1).every(({ failed, continued }) => failed === 0 && continued === 0))
  assert.equal(noAdvance.openRallyWins, 0)
})

test('发球计入首板，以对手回球结束时直接进入五五开的相持', () => {
  const estimate = estimateRoutinePoint('serve', [80, 25, 75, 100])
  assert.equal(estimate.start, 0)
  assert.deepEqual(estimate.missing, [])
  near(estimate.directWins, 0.6)
  near(estimate.directLosses, 0.25)
  near(estimate.win, 0.675)
  assert.equal(estimate.thresholds[1].minimum, 0)
  assert.equal(estimateRoutinePoint('serve', [40, 100, 70, 100]).thresholds[1].minimum, null)
  assert.deepEqual(estimateRoutinePoint('serve', [80, 0, 70, 100], null).thresholds, [])
})

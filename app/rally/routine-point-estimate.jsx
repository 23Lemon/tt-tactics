import { useId, useRef, useState } from 'react'
import { estimateRoutinePoint } from '../../lib/table-tennis/routine-point-estimate.mjs'

const percentage = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 1 })
const oneDecimal = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 })
const percent = (value) => percentage.format(Math.round(value * 1000 + 1e-9) / 1000)
const count = (value) => oneDecimal.format(Math.round(value * 1000 + 1e-9) / 10)
const balls = (value) => (value == null ? '—' : count(value) + ' 球')
const thresholdText = (minimum) => (minimum === null ? '只提高这一板还不够' : percent(minimum))

export function analyzeTrainingFocus(estimate, shots) {
  if (!estimate || estimate.win === undefined) return null
  const myStages = estimate.stages.filter(stage => stage.mine && stage.failed != null)
  const worstLoss = myStages.reduce((best, stage) => {
    if (!best || stage.failed > best.failed) return stage
    return best
  }, null)
  const thresholds = estimate.thresholds ?? []
  const bestGain = thresholds.reduce((best, item) => {
    if (!best) return item
    if (item.gainWithFivePoints > best.gainWithFivePoints + 1e-9) return item
    if (Math.abs(item.gainWithFivePoints - best.gainWithFivePoints) <= 1e-9 && worstLoss && item.index === worstLoss.index) {
      return item
    }
    return best
  }, null)
  const nameOf = index => shots?.[index]?.name || '我方击球'
  return {
    worstLoss: worstLoss && worstLoss.failed > 0 ? {
      index: worstLoss.index,
      name: nameOf(worstLoss.index),
      failed: worstLoss.failed,
    } : null,
    bestGain: bestGain ? {
      index: bestGain.index,
      name: nameOf(bestGain.index),
      gainWithFivePoints: bestGain.gainWithFivePoints,
      minimum: bestGain.minimum,
    } : null,
    win: estimate.win,
  }
}

export default function RoutinePointEstimate({ mode, shots, title, onRate, canRate }) {
  const heading = useId()
  const disclosure = useRef(null)
  const [copyFeedback, setCopyFeedback] = useState(null)
  const estimate = estimateRoutinePoint(mode, shots.map(shot => shot.estimatedRate))
  if (!estimate) return null

  const { start, lower, upper, missing, stages, win, openRally, openRallyWins } = estimate
  const scored = win !== undefined
  const ratedShots = shots.slice(start).map((shot, offset) => ({ ...shot, index: start + offset })).filter(shot => shot.estimatedRate != null)
  const hasRatings = ratedShots.length > 0
  const firstMissing = missing[0]
  const lastReply = stages.at(-1).index
  const missingLabel = index => index === lastReply ? '末板后对手回球率' : `第 ${index + 1} 板`
  const boardName = (index, fallback) => `第 ${index + 1} 板 · ${shots[index]?.name || fallback}`
  const scope = start ? '假设对手发了 100 次同样的球' : '假设我方发了 100 次球'
  const low = Math.round(lower * 100)
  const high = Math.round(upper * 100)
  const undeterminedRange = !scored && low === 0 && high === 100
  const range = low === high ? low : `${low}–${high}`
  const summaryValue = scored
    ? `约赢 ${Math.round(win * 100)} 球`
    : !hasRatings
      ? '待填写'
      : undeterminedRange
        ? '暂不能估计得分'
        : `约赢 ${range} 球`
  const focus = analyzeTrainingFocus(estimate, shots)

  const rows = stages.map(({ index, mine, rate, arriving, failed, continued }, i) => {
    const next = i === stages.length - 1 ? '进入相持' : mine ? '上台继续' : '接回继续'
    return {
      title: boardName(index, mine ? '我方击球' : '对手回球'),
      arriving,
      arrivalLabel: '到这板',
      branches: [
        { label: mine ? '不上台 · 丢分' : '接不回 · 得分', tone: mine ? 'loss' : 'win', amount: failed },
        { label: rate == null ? next : `${next} · ${percent(rate)}`, tone: 'continue', amount: continued },
      ],
    }
  })
  rows.push({
    title: '后续相持 · 五五开',
    arriving: openRally,
    arrivalLabel: '进入相持',
    branches: [
      { label: '赢下这一分', tone: 'win', amount: openRallyWins },
      { label: '丢掉这一分', tone: 'loss', amount: openRally == null ? null : openRally - openRallyWins },
    ],
  })
  const terms = scored ? rows.flatMap(({ branches }) => branches
    .filter(({ tone, amount }) => tone === 'win' && amount > 0).map(({ amount }) => count(amount))) : []
  const share = scored ? [
    `《${title}》 · 按各板成功率估算，每 100 球${summaryValue}（${percent(win)}）`,
    scope + '。每一板上台后，都按选好的线路继续计算。',
    ...rows.map(row => row.title + ' · ' +
      row.branches.map(({ label, amount }) => `${label} ${balls(amount)}`).join('，')),
    `得分合计 ${balls(win)}`,
    '其他板维持当前水平时，每 100 球赢 50 球所需上台率',
    ...estimate.thresholds.map(({ index, minimum }) => `${boardName(index, '我方击球')} · ${thresholdText(minimum)}`),
  ].join('\n') : ''

  async function copy() {
    try {
      await navigator.clipboard.writeText(share)
      setCopyFeedback({ share, copied: true })
    } catch {
      setCopyFeedback({ share, copied: false })
    }
  }

  function close() {
    disclosure.current.open = false
    const summary = disclosure.current.querySelector('summary')
    summary.focus({ preventScroll: true })
    summary.scrollIntoView({ block: 'nearest' })
  }

  return (
    <section className="notebook-point-estimate" aria-labelledby={heading}>
      <div className="notebook-point-heading">
        <h4 id={heading}>每 100 球（主观估计）</h4>
        <output>{summaryValue}</output>
      </div>
      <p>{scored ? '按你填写的各板成功率估算，这一分的胜率约为 ' + percent(win) : scope}</p>

      {undeterminedRange && hasRatings && (
        <ul className="notebook-partial-ratings" aria-label="已填写的单板主观估计">
          {ratedShots.map(shot => (
            <li key={shot.index}>
              <span>第 {shot.index + 1} 板 · {shot.name || (shot.receiver === 'opponent' ? '我方击球' : '对手回球')}</span>
              <strong>主观估计 {shot.estimatedRate}%</strong>
            </li>
          ))}
        </ul>
      )}

      {focus && (
        <div className="notebook-training-focus" aria-label="根据估计选择训练重点">
          <div className="notebook-focus-item">
            <span className="notebook-focus-label">预计丢分最多的一板</span>
            {focus.worstLoss ? <>
              <strong>第 {focus.worstLoss.index + 1} 板 · {focus.worstLoss.name}</strong>
              <small>每 100 球约在这一板丢 {balls(focus.worstLoss.failed)}</small>
            </> : <>
              <strong>预计我方各板都能上台</strong>
              <small>按当前估计，我方各板均为 100%</small>
            </>}
          </div>
          {focus.bestGain && (
            <div className="notebook-focus-item">
              <span className="notebook-focus-label">练好这一板能多赢几球？</span>
              <strong>第 {focus.bestGain.index + 1} 板成功率提高 5 个百分点，每 100 球约多赢 {balls(focus.bestGain.gainWithFivePoints)}</strong>
              <small>
                {focus.win >= 0.5
                  ? '按目前的估计，每 100 球能赢至少 50 球'
                  : focus.bestGain.minimum !== null
                    ? `这板成功率达到约 ${percent(focus.bestGain.minimum)}，预计每 100 球能赢 50 球`
                    : '只练好这一板，估算胜率还不到 50%，其他几板也得练。'}
              </small>
            </div>
          )}
        </div>
      )}

      {missing.length > 0 && (
        <div className="notebook-point-missing">
          <p>待补：{missing.map(missingLabel).join('、')}</p>
          {canRate?.(firstMissing) && <button type="button" className="routine-text-button" onClick={() => onRate(firstMissing)}>
            {firstMissing === lastReply ? '填写末板后对手回球率' : `填写第${firstMissing + 1}板`}
          </button>}
        </div>
      )}

      <details ref={disclosure}>
        <summary>看得分怎么来</summary>
        <p>{scope}。每一板上台后，都按选好的线路继续计算。</p>
        <ol className="notebook-point-tree" aria-label="每板得分、失分及继续打的球数">
          {rows.map(({ title: stage, arriving, arrivalLabel, branches }, index) => (
            <li key={index}>
              <div className="notebook-point-stage">
                <strong>{stage}</strong>
                <span>{arriving == null ? '待补前面板次' : `${balls(arriving)} ${arrivalLabel}`}</span>
              </div>
              <div className="notebook-point-branches">
                {branches.map(({ tone, label, amount }) => (
                  <div className="notebook-point-branch" data-outcome={tone} key={tone}>
                    <span>{label}</span>
                    <strong>{balls(amount)}</strong>
                  </div>
                ))}
              </div>
            </li>
          ))}
        </ol>
        {scored && <>
          <div className="notebook-point-total">
            <span>得分合计</span><strong>{balls(win)}</strong>
            {terms.length > 1 && <small>{terms.join(' + ')}</small>}
          </div>
          <details>
            <summary>每 100 球赢 50 球所需上台率</summary>
            <p>其他板维持当前水平。</p>
            <dl className="notebook-point-thresholds">
              {estimate.thresholds.map(({ index, minimum, gainWithFivePoints }) => (
                <div key={index}>
                  <dt>{boardName(index, '我方击球')}</dt>
                  <dd>{thresholdText(minimum)} <small>（+5% 约多赢 {balls(gainWithFivePoints)}）</small></dd>
                </div>
              ))}
            </dl>
          </details>
          {copyFeedback?.share === share && (copyFeedback.copied
            ? <p role="status">已复制评估。</p>
            : <label className="routine-field">选择评估文字后复制
                <textarea readOnly value={share} onFocus={event => event.currentTarget.select()} />
              </label>)}
        </>}
        <div className="notebook-point-actions">
          {scored && <button type="button" className="routine-text-button" onClick={copy}>复制评估</button>}
          <button type="button" className="routine-text-button" onClick={close}>收起得分明细 ↑</button>
        </div>
      </details>
    </section>
  )
}

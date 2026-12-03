import { useId, useState } from 'react'
import { estimateRoutinePoint } from '../lib/table-tennis/routine-point-estimate.mjs'

const percentage = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 1 })
const percent = (value) => percentage.format(Math.round(value * 1000 + 1e-9) / 1000)

export default function RoutinePointEstimate({ mode, shots, title, onRate, canRate }) {
  const heading = useId()
  const [comparison, setComparison] = useState('50')
  const [copyFeedback, setCopyFeedback] = useState(null)
  const entered = Number(comparison)
  const benchmark = comparison !== '' && entered >= 0 && entered <= 100 ? entered : null
  const estimate = estimateRoutinePoint(mode, shots.map(shot => shot.estimatedRate), benchmark)
  if (!estimate) return null

  const { start, lower, upper, missing, win, directWins, directLosses, openRally, openRallyWins } = estimate
  const scored = win !== undefined
  const hasRatings = shots.slice(start).some(shot => shot.estimatedRate != null)
  const firstMissing = missing[0]
  const boardName = (index) => `第${index + 1}板${shots[index]?.name ? ' ' + shots[index].name : ''}`
  const scope = start ? '从接发起算，比较同一种来球' : '从我方发球起算'
  const assumptions = '上台后按这条线路继续，任何一方不上台即失分。打完这条线路且球仍在继续，后续按五五开。'
  const difference = scored && benchmark !== null ? (win - benchmark / 100) * 100 : null
  const comparisonText = difference === null ? '' : Math.abs(difference) < 0.05
    ? `与对比胜率 ${benchmark}% 基本持平`
    : `${difference > 0 ? '高于' : '低于'}对比胜率 ${benchmark}%，相差 ${Math.abs(difference).toFixed(1)} 个百分点`
  const summaryValue = scored ? percent(win) : !hasRatings ? '待填写'
    : Math.abs(upper - lower) < 1e-10 ? percent(lower) : `${percent(lower)}–${percent(upper)}`
  const breakdown = scored ? [
    ...estimate.winners.filter(row => row.probability > 0).map(row => ({
      label: `${boardName(row.index - 1)}直接得分`,
      value: percent(row.probability),
    })),
    { label: '后续相持得分', value: percent(openRallyWins) },
  ] : []
  const thresholdText = (minimum) => minimum === null ? '仅提高此板仍达不到' : percent(minimum)
  const share = scored ? [
    `《${title}》 · 预计整分胜率 ${percent(win)}`,
    scope,
    ...breakdown.map(({ label, value }) => `${label} ${value}`),
    `直接失分 ${percent(directLosses)}，进入后续相持 ${percent(openRally)}`,
    comparisonText,
    ...(benchmark === null ? [] : ['其他板维持当前水平时，打平所需的上台率',
      ...estimate.thresholds.map(({ index, minimum }) => `${boardName(index)} · ${thresholdText(minimum)}`)]),
    assumptions,
  ].filter(Boolean).join('\n') : ''

  async function copy() {
    try {
      await navigator.clipboard.writeText(share)
      setCopyFeedback({ share, message: '已复制评估。' })
    } catch {
      setCopyFeedback({ share, message: '浏览器未能复制。可以选中评估文字后复制。' })
    }
  }

  return (
    <section className="notebook-point-estimate" aria-labelledby={heading}>
      <div className="notebook-point-heading">
        <h4 id={heading}>预计整分胜率</h4>
        <strong>{summaryValue}</strong>
      </div>
      <p>{scored && comparisonText ? comparisonText : scope}</p>
      {missing.length > 0 && (
        <div className="notebook-point-missing">
          <p>待补 {missing.map(index => `第${index + 1}板`).join('、')} 的估计。</p>
          {canRate?.(firstMissing) && <button type="button" className="routine-text-button" onClick={() => onRate(firstMissing)}>
            {firstMissing === shots.length ? '填写末板后对手回球率' : `填写第${firstMissing + 1}板`}
          </button>}
        </div>
      )}
      <details>
        <summary>得分明细与练习门槛</summary>
        <p>{scope}。{assumptions} 逐板比例以打到该板的球为分母。合法回球即算上台，落点偏离计划但回球合法也算上台。</p>
        <label className="notebook-point-benchmark">
          <span>对比打法整分胜率</span>
          <input type="number" min="0" max="100" step="0.1" inputMode="decimal"
            value={comparison} onChange={event => setComparison(event.currentTarget.value)} />
          <span aria-hidden="true">%</span>
        </label>
        {benchmark === null && <p>输入 0–100 之间的百分比。</p>}
        {scored && <>
          <dl className="notebook-point-breakdown">
            {breakdown.map(({ label, value }) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
            <div><dt>直接得分合计</dt><dd>{percent(directWins)}</dd></div>
            <div><dt>直接失分</dt><dd>{percent(directLosses)}</dd></div>
            <div><dt>进入后续相持</dt><dd>{percent(openRally)}</dd></div>
          </dl>
          {benchmark !== null && <>
            <p>其他板维持当前水平时，和 {benchmark}% 打平所需的上台率。</p>
            <ul className="notebook-point-thresholds">
              {estimate.thresholds.map(({ index, minimum, gainWithFivePoints }) => (
                <li key={index}>
                  <span>{boardName(index)}</span>
                  <strong>{thresholdText(minimum)}</strong>
                  {gainWithFivePoints > 0 && <small>本板提高至多 5 个百分点，整分胜率可提高 {(gainWithFivePoints * 100).toFixed(1)} 个百分点</small>}
                </li>
              ))}
            </ul>
          </>}
          <button type="button" className="routine-text-button" onClick={copy}>复制评估</button>
          {copyFeedback?.share === share && <p role="status">{copyFeedback.message}</p>}
        </>}
      </details>
    </section>
  )
}

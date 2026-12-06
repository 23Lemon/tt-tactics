import { useId, useRef, useState } from 'react'
import { estimateRoutinePoint } from '../../lib/table-tennis/routine-point-estimate.mjs'

const percentage = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 1 })
const counts = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 3 })
const percent = (value) => percentage.format(Math.round(value * 1000 + 1e-9) / 1000)
const count = (value) => counts.format(value * 100)
const balls = (value) => value == null ? '—' : count(value) + ' 球'
const thresholdText = (minimum) => minimum === null ? '仅提高此板仍达不到' : percent(minimum)

export default function RoutinePointEstimate({ mode, shots, title, onRate, canRate }) {
  const heading = useId()
  const disclosure = useRef(null)
  const [copyFeedback, setCopyFeedback] = useState(null)
  const estimate = estimateRoutinePoint(mode, shots.map(shot => shot.estimatedRate))
  if (!estimate) return null

  const { start, lower, upper, missing, stages, win, openRally, openRallyWins } = estimate
  const scored = win !== undefined
  const hasRatings = shots.slice(start).some(shot => shot.estimatedRate != null)
  const firstMissing = missing[0]
  const lastReply = stages.at(-1).index
  const missingLabel = index => index === lastReply ? '末板后对手回球率' : `第 ${index + 1} 板`
  const boardName = (index, fallback) => `第 ${index + 1} 板 · ${shots[index]?.name || fallback}`
  const scope = start ? '以 100 球收到同一种发球起算' : '以我方发出 100 球起算'
  const low = Math.round(lower * 100)
  const high = Math.round(upper * 100)
  const range = low === high ? low : `${low}–${high}`
  const summaryValue = scored ? `约赢 ${Math.round(win * 100)} 球` : hasRatings ? `约赢 ${range} 球` : '待填写'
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
    `《${title}》 · 每 100 球${summaryValue}（${percent(win)}）`,
    scope + '。合法上台后沿所选线路继续。',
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
        <h4 id={heading}>每 100 球</h4>
        <output>{summaryValue}</output>
      </div>
      <p>{scored ? '预计整分胜率 ' + percent(win) : scope}</p>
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
        <p>{scope}。合法上台后沿所选线路继续。</p>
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
              {estimate.thresholds.map(({ index, minimum }) => (
                <div key={index}>
                  <dt>{boardName(index, '我方击球')}</dt>
                  <dd>{thresholdText(minimum)}</dd>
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

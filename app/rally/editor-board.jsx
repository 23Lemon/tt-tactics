import { useLayoutEffect, useRef } from 'react'
import { Check, ChevronDown, ChevronRight, CircleDashed } from 'lucide-react'
import { actorAt, canVisit, resultForDisplay, titleAt } from './rally-domain.mjs'
import { routeDifference } from './editor-coordinates.mjs'
import { EditorBat } from './editor-chrome.jsx'
import { zoneName } from '../../lib/table-tennis/catalog.mjs'
import { shotDisplayName } from '../../lib/table-tennis/serve-display.mjs'
import { COURT, secondBounceDescription, spinDescription } from '../../lib/table-tennis/physics.mjs'

export function EditorBatBadge({ actor }) {
  return <EditorBat mirror={actor === 'opponent'} className="editor-emblem"/>
}

function boardShotLabel(draft, i, results) {
  return draft.steps[i]
    ? shotDisplayName(draft.steps[i], actorAt(draft, i), draft, { outcome: resultForDisplay(results, i) })
    : ''
}

export function IncomingLine({ draft, results }) {
  const i = draft.active - 1
  const previous = draft.steps[i]
  const incoming = resultForDisplay(results, i)
  if (!previous) return null
  const title = boardShotLabel(draft, i, results)
  const spin = incoming?.valid ? spinDescription(incoming) : ''
  return (
    <div className="editor-incoming">
      <span>来球</span>
      <p>
        {[title, zoneName(previous.zone), !title.includes(spin) && spin, incoming?.valid && secondBounceDescription(incoming)]
          .filter(Boolean)
          .join(' · ')}
      </p>
    </div>
  )
}

export function EditorReady({ draft, results, invalidIndex, finalRoutes, aiming, showWhy, children }) {
  const active = draft.steps[draft.active]
  const pending = invalidIndex >= 0
  const heading = pending ? `第 ${invalidIndex + 1} 板需调整`
    : aiming || !active ? `已选方案 ${finalRoutes.length}` : `已连成 ${draft.steps.length} 板`
  return (
    <div className="editor-won">
      <details className="editor-done" key={String(Boolean(aiming))}>
        <summary>
          {aiming || pending ? <CircleDashed size={18} aria-hidden="true"/> : <Check size={18} aria-hidden="true"/>}
          <strong>{heading}</strong>
          <ChevronDown size={16} aria-hidden="true"/>
          {!aiming && active && <span>{boardShotLabel(draft, draft.active, results)} → {zoneName(active.zone)}</span>}
        </summary>
        {children}
      </details>
      {!aiming && showWhy}
    </div>
  )
}

// Desktop ledger mirrors the step strip on mobile.
export function EditorScore({ draft, count, results, visitStep, aiming, inDialog }) {
  return (
    <nav className="editor-score" aria-label="逐板明细">
      <h2>{inDialog ? `第 ${draft.routeIndex + 1} 条线路` : '逐板回看'}</h2>
      <div>
        {Array.from({ length: count }, (_, i) => {
          const shot = draft.steps[i]
          const active = draft.active === i
          return (
            <button
              type="button"
              key={i}
              onClick={() => visitStep(i)}
              aria-current={active ? 'step' : undefined}
              disabled={!active && !canVisit(draft, i, results)}
            >
              <b className="editor-ball-number" data-actor={actorAt(draft, i)}>{i + 1}</b>
              <span>{titleAt(draft, i)}</span>
              <strong>{shot ? boardShotLabel(draft, i, results) : active ? '待选' : '—'}</strong>
              <span>{active && aiming ? '预览 · ' : null}{shot ? zoneName(shot.zone) : ''}</span>
            </button>
          )
        })}
      </div>
    </nav>
  )
}

export function EditorLineSummary({ info, against, difference }) {
  const { routeIndex, groupSize, rank } = info
  return (
    <div className="editor-summary" aria-live="polite">
      <strong>
        线路 {routeIndex + 1}
        {groupSize > 1 ? (rank === 1 ? ' · 本组首选' : ` · 本组方案 ${rank}`) : ''}
      </strong>
      {difference ? (
        <span>
          {difference.what === '板数' ? '板数' : `第 ${difference.index + 1} 板${difference.what}`}与线路 {against + 1} 不同
        </span>
      ) : (
        <span>{info.planLabel}</span>
      )}
    </div>
  )
}

// On desktop overview, use the space below the court for per-board simulated readouts.
export function EditorFacts({ draft, results, changed }) {
  const scrollBox = useRef(null)
  useLayoutEffect(() => {
    const el = scrollBox.current
    if (!el) return
    const fit = () => {
      if (!el.clientHeight) return
      const headHeight = el.querySelector('thead')?.offsetHeight ?? 0
      const room = el.clientHeight - headHeight
      const rows = el.querySelectorAll('tbody tr').length
      const visible = Math.min(rows, Math.max(1, Math.floor(room / 28)))
      const height = Math.min(42, Math.floor(room / Math.max(1, visible)))
      el.style.setProperty('--stat-row', `${Math.max(28, height)}px`)
      el.toggleAttribute('data-dense', height < 34)
      const row = el.querySelector('tr[data-change]')
      el.scrollTop = 0
      if (!row) return
      const delta = row.getBoundingClientRect().bottom - el.getBoundingClientRect().bottom
      if (delta > 0) el.scrollTop = Math.ceil(delta)
    }
    fit()
    const observer = new ResizeObserver(fit)
    observer.observe(el)
    return () => observer.disconnect()
  }, [changed, draft.routeIndex, draft.steps.length])

  return (
    <div className="editor-facts" ref={scrollBox}>
      <table aria-label="当前线路逐板模拟值">
        <thead>
          <tr>
            <th scope="col">模拟值</th>
            <th scope="col">出球 <small>m/s</small></th>
            <th scope="col">过网余量 <small>cm</small></th>
            <th scope="col">弹起后旋转</th>
            <th scope="col">二跳</th>
          </tr>
        </thead>
        <tbody>
          {draft.steps.map((_, i) => {
            const ball = resultForDisplay(results, i)
            if (!ball?.valid) return null
            const velocity = ball.points?.[0]?.v
            const margin = ball.net?.clearance
            return (
              <tr key={i} data-change={i === changed || undefined}>
                <th scope="row">
                  <b className="editor-ball-number" data-actor={actorAt(draft, i)} aria-label={`第 ${i + 1} 板 · ${titleAt(draft, i)}`}>
                    {i + 1}
                  </b>
                </th>
                <td>{velocity ? Math.hypot(...velocity).toFixed(1) : '—'}</td>
                <td>{Number.isFinite(margin) ? (margin * 100).toFixed(1) : '—'}</td>
                <td>{spinDescription(ball)}</td>
                <td>{secondBounceDescription(ball).replace(/^二跳/, '') || '—'}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

// Disambiguate alternatives that share the same first divergent shot by also showing their later split.
export function EditorLinePicker({ draft, tails, onPick, label }) {
  const here = draft.routeIndex
  const describe = (shots, cross) => {
    const shot = cross && shots[cross.index - 1]
    if (!shot) return `共 ${shots.length + 1} 板`
    let detail = ''
    if (cross.what === '落点设置' && shot.point) {
      const { lateral, depth } = shot.point
      const lead = lateral < 0 ? '偏反手' : lateral > 0 ? '偏正手' : '中线'
      const side = lateral ? `${lead}${Math.round(Math.abs(lateral) * COURT.halfWidth * 100)} cm` : lead
      detail = ` · 距网 ${Math.round(depth * COURT.halfLength * 100)} cm，${side}`
    } else if (cross.what === '触球时刻' || cross.what === '拍面') {
      detail = ` · 换${cross.what}`
    }
    return `第 ${cross.index + 1} 板 · ${label(shot, actorAt(draft, cross.index), draft)}${detail}`
  }
  const choices = tails
    .map((shots, i) => ({
      i,
      shots,
      caption: describe(shots, routeDifference(tails[here], shots)),
    }))
    .filter(item => item.i !== here)

  return (
    <nav className="editor-other-lines" aria-label="其他线路">
      <h2>其他线路</h2>
      {choices.map(({ i, shots, caption }) => {
        const later = choices
          .filter(option => option.i !== i && option.caption === caption)
          .map(option => routeDifference(option.shots, shots))
          .filter(Boolean)
          .sort((a, b) => b.index - a.index)[0]
        const follow = later && describe(shots, later)
        return (
          <button type="button" onClick={() => onPick(i)} key={i}>
            <strong>线路 {i + 1}</strong>
            <span>
              {caption}
              {follow && follow !== caption && <small>{follow}</small>}
            </span>
            <ChevronRight size={16} aria-hidden="true"/>
          </button>
        )
      })}
    </nav>
  )
}

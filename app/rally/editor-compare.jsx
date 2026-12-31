import { useMemo, useRef, useState } from 'react'
import { AlertCircle, ArrowLeftRight, ArrowUpRight, Check, ChevronDown } from 'lucide-react'
import { Modal } from '../routine-controls.jsx'
import { focusAppliedChoice } from './editor-layout.jsx'
import { actorAt, chooseStroke, getAnalysis, getStatus, previewFinalShot, resultForDisplay, sameStrokeFace } from './rally-domain.mjs'
import { draftOrigin, draftShots } from './rally-diagram.jsx'
import { RallyCourt, projectWorld } from './rally-court.jsx'
import { projectedTracks } from './court-projection.mjs'
import { shotName, strokeFace, zoneName } from '../../lib/table-tennis/catalog.mjs'
import { shotDisplayName } from '../../lib/table-tennis/serve-display.mjs'
import { secondBounceDescription, spinDescription } from '../../lib/table-tennis/physics.mjs'

const choiceId = o => o.face && o.face !== strokeFace(o.tech) ? o.tech + "/" + o.face : o.tech

// Both previews are derived from the same base draft without mutating state.
function simulateCandidate(base, option, last) {
  try {
    const next = option.useCurrent
      ? option.currentDraft
      : last
        ? previewFinalShot(base, option)
        : chooseStroke(base, base.active, option)
    const results = getAnalysis(next)
    const status = getStatus(next, results)
    const i = base.active
    const flight = results[i]
    if (!flight?.valid || (status.error && status.invalidIndex <= i)) {
      return { error: status.error || '这条球路需要调整落点。' }
    }
    return {
      next,
      flight,
      results,
      i,
      shot: next.steps[i],
      truncated: !last && next.steps.length < base.steps.length,
    }
  } catch (error) {
    return { error: error.message }
  }
}

function Proposal({ index, choices, base, last, selectedId, otherId, setChoice, onApply }) {
  const option = choices.find(o => choiceId(o) === selectedId) || choices[index]
  const result = useMemo(() => simulateCandidate(base, option, last), [base, option, last])
  const { error, next, flight, results, i, shot, truncated } = result
  const velocity = flight?.points?.[0]?.v ?? flight?.provenance?.actual?.launchVelocity
  const speed = velocity ? Math.hypot(...velocity) : null
  const clearance = flight?.net?.clearance
  const path = arr => arr?.map(s => projectWorld(s.p))
  const optionTitle = shotName(option, actorAt(base, base.active), base)

  return (
    <section className="ec-item" aria-label={index ? '方案 B' : '方案 A'} data-current={option.useCurrent || undefined}>
      <div className="ec-top">
        <label>
          <span aria-hidden="true">{index === 0 ? 'A' : 'B'}</span>
          <strong className="ec-name" aria-hidden="true">{optionTitle}</strong>
          <select
            aria-label={index === 0 ? '对比技术 A' : '对比技术 B'}
            value={choiceId(option)}
            onChange={event => setChoice(event.target.value)}
          >
            {choices.map(o => (
              <option key={choiceId(o)} value={choiceId(o)} disabled={choiceId(o) === otherId}>
                {shotName(o, actorAt(base, base.active), base)}
              </option>
            ))}
          </select>
          <ChevronDown size={16} aria-hidden="true"/>
        </label>
        <button
          type="button"
          disabled={Boolean(error)}
          onClick={() => onApply(option)}
          aria-label={(option.useCurrent ? '沿用' : last ? '预览' : '选用') + optionTitle}
        >
          {option.useCurrent ? '沿用' : last ? '预览' : '选用'}
          {last ? <ArrowUpRight size={16} aria-hidden="true"/> : <Check size={16} aria-hidden="true"/>}
        </button>
      </div>
      {error ? (
        <p className="ec-error" role="alert">
          <AlertCircle size={15} aria-hidden="true"/>
          <span>{error}</span>
        </p>
      ) : (
        <>
          <div className="ec-map">
            <RallyCourt
              hands={next}
              shots={draftShots(next).slice(0, i + 1)}
              active={i}
              origin={draftOrigin(next)}
              tracks={projectedTracks(results.slice(0, i + 1))}
              rebound={path(flight.follow?.states)}
              presentation="editor"
              labelSides={false}
              flightMargin
              preview
            />
          </div>
          <p className="ec-outcome">
            <strong>{zoneName(flight.zone || shot.zone)}</strong> · {spinDescription(resultForDisplay(results, i))}
            <span>{secondBounceDescription(flight)}</span>
          </p>
          <p className="ec-facts">
            {Number.isFinite(speed) && <span>出球 <b>{speed.toFixed(1)}</b> m/s</span>}
            {Number.isFinite(clearance) && <span>过网余量 <b>{(clearance * 100).toFixed(1)}</b> cm</span>}
          </p>
          <div className="ec-notes">
            <p className="ec-caveat">
              {option.useCurrent
                ? `当前选择${shot.point ? ' · 已调落点' : ''}`
                : [
                    option.effort,
                    option.conditional
                      ? '有条件'
                      : option.tied
                        ? (actorAt(base, i) === 'me' ? '并列可选' : '实战次数并列')
                        : option.priority
                          ? (actorAt(base, i) === 'me' ? '优先考虑' : '优先预判')
                          : null,
                    option.condition,
                  ].filter(Boolean).join(' · ')}
            </p>
            {truncated && <p className="ec-caveat is-warn">改用这板需重新选后续板。</p>}
          </div>
        </>
      )}
    </section>
  )
}

export function EditorCompare({ draft, currentDraft, current, choices: original, last, results, onChoose }) {
  const [pair, setPair] = useState(null)
  const trigger = useRef(null)
  const choices = original.map(o => (sameStrokeFace(o, current) ? { ...current, currentDraft, useCurrent: true } : o))
  if (current && !choices.some(o => o.useCurrent)) choices.unshift({ ...current, currentDraft, useCurrent: true })
  if (choices.length < 2) return null

  const open = () => {
    const a = choices.find(o => o.useCurrent) || choices[0]
    setPair([choiceId(a), choiceId(choices.find(o => !sameStrokeFace(a, o)))])
  }
  const prev = draft.active - 1
  const prevLabel = draft.steps[prev]
    ? shotDisplayName(draft.steps[prev], actorAt(draft, prev), draft, { outcome: results?.[prev] })
    : ''

  return (
    <>
      <button ref={trigger} type="button" className="editor-compare" aria-haspopup="dialog" onClick={open}>
        <ArrowLeftRight size={16} aria-hidden="true"/>
        对比
      </button>
      {pair && (
        <Modal title="同一来球，两种接法" wide close={() => setPair(null)}>
          <p className="ec-from">
            第 {draft.active + 1} 板 · {actorAt(draft, draft.active) === 'me' ? '我方' : '对手'}接{prevLabel} · {zoneName(draft.steps[prev].zone)}
            <br/>
            <small>出球速度与过网余量为模拟值。</small>
          </p>
          <div className="ec-duo">
            {pair.map((id, index) => (
              <Proposal
                key={index}
                index={index}
                choices={choices}
                base={draft}
                last={last}
                selectedId={id}
                otherId={pair[1 - index]}
                setChoice={tech => setPair(pair.map((val, k) => (k === index ? tech : val)))}
                onApply={option => {
                  setPair(null)
                  if (option.useCurrent) return
                  onChoose(option)
                  focusAppliedChoice(trigger.current?.closest('.rally-panel'))
                }}
              />
            ))}
          </div>
        </Modal>
      )}
    </>
  )
}

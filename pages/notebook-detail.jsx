import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft } from 'lucide-react'
import { pointZone, responseRouteLabel, routineRoutes, shotActor, zoneName } from '../lib/table-tennis/catalog.mjs'
import { maxObservedShots } from '../lib/table-tennis/round-review.mjs'
import { fromRoutine, receiverAt } from './rally-domain.mjs'
import { RallyCourt } from './rally-court.jsx'
import { draftOrigin, draftShots } from './rally-diagram.jsx'
import { ReviewEditor, ReviewHistory } from './routine-review.jsx'

export function NotebookMenu({ label, children }) {
  const menu = useRef(null)
  useEffect(() => {
    function dismiss(event) {
      if (menu.current?.open && !menu.current.contains(event.target)) menu.current.open = false
    }
    document.addEventListener('pointerdown', dismiss)
    return () => document.removeEventListener('pointerdown', dismiss)
  }, [])
  return (
    <details
      className="notebook-more"
      ref={menu}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !menu.current.open) return
        event.preventDefault()
        event.stopPropagation()
        menu.current.open = false
        menu.current.querySelector('summary').focus()
      }}
    >
      <summary>{label}</summary>
      <div
        onClick={(event) => {
          if (event.target.closest('button')) menu.current.open = false
        }}
      >
        {children}
      </div>
    </details>
  )
}

function StrokeList({ shots, active, onSelect }) {
  return (
    <ol className="notebook-strokes" aria-label="逐板线路">
      {shots.map((shot, i) => (
        <li key={i} className={shot.receiver === 'opponent' ? 'from-me' : 'from-them'}>
          <span aria-hidden="true">{i + 1}</span>
          <button
            type="button"
            onClick={() => onSelect(i)}
            aria-pressed={active === i}
            aria-label={`第${i + 1}板，${shot.name || '待记录'}`}
          >
            <strong>{shot.name || (shot.receiver === 'opponent' ? '我方击球' : '对手击球')}</strong>
            <small>{shot.zone ? (shot.receiver === 'opponent' ? '对手' : '我方') + zoneName(shot.zone) : '落点待记'}</small>
          </button>
        </li>
      ))}
    </ol>
  )
}

function PracticeView({ item, routeIndex, planned, response, focusStep, onFocus, onSaved }) {
  const [observed, setObserved] = useState(() => Array(planned.length).fill(null))
  const [replayStep, setReplayStep] = useState(0)
  const [recent, setRecent] = useState(null)
  const [replay, setReplay] = useState(null)
  const [busy, setBusy] = useState(false)
  const [formKey, setFormKey] = useState(0)
  const court = useRef(null)
  const historical = replay && item.reviews?.find((r) => r.id === replay)
  const hands = historical?.rally || item
  const raw = historical ? historical.rally?.shots ?? [null] : observed
  const active = Math.min(historical ? replayStep : focusStep, raw.length - 1)
  const setStep = historical ? setReplayStep : onFocus
  const shots = raw.map((shot, i) => ({
    receiver: receiverAt(hands, i),
    name: shot?.label,
    point: shot?.point,
    zone: shot?.point ? pointZone(shot.point) : null,
  }))
  const shot = shots[active]
  const goal = !historical && planned[active]?.zone ? planned[active] : undefined
  function changeShot(patch) {
    if (busy || historical) return
    setObserved((current) => current.map((value, i) => (i === active ? { ...value, ...patch } : value)))
  }
  const hasRally = observed.some((s) => s?.label?.trim() || s?.point)
  const rally = hasRally
    ? { mode: item.mode, myHand: item.myHand ?? 'right', hand: item.hand, route: routeIndex, shots: observed }
    : undefined
  function save(reviews, id) {
    onSaved(reviews)
    setRecent(id)
    setFormKey((i) => i + 1)
    setObserved(Array(planned.length).fill(null))
    setStep(0)
  }
  function viewRound(id) {
    setReplay(id)
    setReplayStep(0)
    court.current?.scrollIntoView({ block: 'nearest' })
  }
  return (
    <section className="notebook-practice" aria-label="实战">
      <div ref={court}>
        <RallyCourt
          shots={shots}
          active={active}
          hands={hands}
          goal={goal}
          onSelect={setStep}
          onAim={historical || busy ? undefined : (point) => changeShot({ point })}
          label={
            historical ? '已记录的球路' : `第${active + 1}板 · ${shot.zone ? zoneName(shot.zone) : '点接球半台记录实际落点'}`
          }
        />
      </div>
      {historical && (
        <div className="notebook-replay">
          <p className="routine-note">{historical.summary}</p>
          <button
            type="button"
            className="routine-text-button"
            onClick={() => {
              setReplay(null)
              setStep(0)
            }}
          >
            <ArrowLeft size={14} />
            返回当前实战
          </button>
        </div>
      )}
      <div hidden={Boolean(historical)}>
        <ReviewEditor
          key={formKey}
          item={item}
          rally={rally}
          defaultResponse={response}
          busy={busy}
          setBusy={setBusy}
          onSaved={save}
        />
        {recent && (
          <p className="routine-feedback" role="status">
            已保存到下方的实战记录。
          </p>
        )}
      </div>
      <StrokeList shots={shots} active={active} onSelect={setStep} />
      {!historical && (
        <fieldset className="notebook-actual" disabled={busy}>
          <label className="routine-field">
            第 {active + 1} 板实际手法
            <input
              value={observed[active]?.label ?? ''}
              maxLength={48}
              placeholder={planned[active] ? '计划 · ' + planned[active].name : '例如：侧身反拉'}
              onChange={(e) => changeShot({ label: e.target.value })}
            />
          </label>
          <div className="routine-actions">
            {planned[active] && (
              <button
                type="button"
                className="routine-text-button"
                onClick={() => changeShot({ label: planned[active].name })}
              >
                沿用计划手法
              </button>
            )}
            {shot.point && (
              <button type="button" className="routine-text-button" onClick={() => changeShot({ point: undefined })}>
                清除这板落点
              </button>
            )}
            {observed.length < maxObservedShots && (
              <button
                type="button"
                className="routine-text-button"
                onClick={() => {
                  setObserved((values) => [...values, null])
                  setStep(observed.length)
                }}
              >
                ＋ 加记下一板
              </button>
            )}
          </div>
        </fieldset>
      )}
      <ReviewHistory item={item} recentlySaved={recent} onSaved={onSaved} onReplay={viewRound} />
    </section>
  )
}

export default function NotebookDetail({ item, cursor, setCursor, onBack, onEdit, onAction, onSaved }) {
  const [visited, setVisited] = useState([])
  const routes = useMemo(() => routineRoutes(item.steps), [item.steps])
  const route = Math.min(cursor.route, routes.length - 1)
  const draft = useMemo(() => fromRoutine(item, route), [item, route])
  const planned = draftShots(draft)
  const step = Math.min(cursor.step, planned.length - 1),
    match = cursor.tab === 'round'
  function choose(tab, nextRoute = route, nextStep = step) {
    if (tab === 'round') setVisited((previous) => (previous.includes(nextRoute) ? previous : [...previous, nextRoute]))
    setCursor({ id: item.id, route: nextRoute, step: nextStep, tab })
  }
  function action(type) {
    if (type === 'check') onEdit(route)
    else onAction(type, route)
  }
  return (
    <section className="notebook-detail" aria-label="套路详情">
      <div className="notebook-nav">
        <button type="button" className="routine-text-button" onClick={onBack}>
          <ArrowLeft size={15} />
          目录
        </button>
        <button type="button" className="routine-text-button" onClick={() => onEdit(route, step)}>
          编辑套路
        </button>
      </div>
      <div className="notebook-title">
        <div>
          <small>
            {item.mode === 'serve' ? '我发球' : '我接发'} · {item.category || '未分类'} ·{' '}
            {item.status === 'using' ? '在用' : '想练'}
          </small>
          <h3>{item.title}</h3>
        </div>
        <NotebookMenu label="更多">
          {[
            ['share', '分享套路'],
            ['card', '生成套路卡片'],
            ['category', '调整分类'],
            ['check', '核验所选线路'],
            ['delete', '删除套路'],
          ].map(([key, name]) => (
            <button type="button" key={key} onClick={() => action(key)}>
              {name}
            </button>
          ))}
        </NotebookMenu>
      </div>
      <div className="notebook-tabs" role="group" aria-label="笔记本页签">
        <button type="button" aria-pressed={!match} onClick={() => choose('route')}>
          套路
        </button>
        <button type="button" aria-pressed={match} onClick={() => choose('round')}>
          实战
        </button>
      </div>
      {routes.length > 1 && (
        <label className="notebook-route">
          线路
          <select aria-label="选择线路" value={route} onChange={(e) => choose(cursor.tab, Number(e.target.value), 0)}>
            {routes.map((r, i) => (
              <option key={i} value={i}>
                {i + 1} / {routes.length}　{responseRouteLabel(r.slice(1), item) || '线路 ' + (i + 1)}
              </option>
            ))}
          </select>
        </label>
      )}
      <div hidden={match}>
        <RallyCourt
          hands={item}
          shots={planned}
          active={step}
          origin={draftOrigin(draft)}
          onSelect={(i) => choose('route', route, i)}
          label={`第${step + 1}板 · ${planned[step].name} · ${zoneName(planned[step].zone)}`}
        />
        <StrokeList shots={planned} active={step} onSelect={(i) => choose('route', route, i)} />
        {item.note && <p className="notebook-routine-note">{item.note}</p>}
      </div>
      {routes.map((steps, i) => {
        if (!visited.includes(i) && !(match && route === i)) return null
        const last = steps.findLast((s, j) => j > 0 && shotActor(item.mode, j) === 'me')
        const response = last && { kind: 'response', tech: last.tech, zone: last.zone }
        const plan = i === route ? planned : draftShots(fromRoutine(item, i))
        return (
          <div key={i} hidden={!match || route !== i}>
            <PracticeView
              item={item}
              planned={plan}
              response={response}
              routeIndex={i}
              focusStep={cursor.step}
              onFocus={(n) => choose('round', i, n)}
              onSaved={onSaved}
            />
          </div>
        )
      })}
    </section>
  )
}

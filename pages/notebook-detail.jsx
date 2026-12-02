import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { ArrowLeft } from 'lucide-react'
import { patternKey, pointZone, responseRouteLabel, routineRoutes, zoneName } from '../lib/table-tennis/catalog.mjs'
import { latestRatedRally, maxObservedShots } from '../lib/table-tennis/round-review.mjs'
import { fromRoutine, receiverAt } from './rally-domain.mjs'
import { RallyCourt } from './rally-court.jsx'
import { draftOrigin, draftShots } from './rally-diagram.jsx'
import { rateColor, rateGradient } from './shot-rate.mjs'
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

function ShotRateSlider({ index, rate, onChange, disabled }) {
  const id = useId()
  return (
    <div className="notebook-rate-editor">
      <div className="notebook-rate-heading">
        <label htmlFor={id}>本次估计成功率</label>
        {rate != null && (
          <button
            type="button"
            className="notebook-rate-clear"
            disabled={disabled}
            aria-label={`清除第${index + 1}板的成功率`}
            onClick={() => onChange(undefined)}
          >
            清除
          </button>
        )}
      </div>
      <div className="notebook-rate-scale" style={{ '--rate-gradient': rateGradient, '--rate-thumb': rateColor(rate) }}>
        <span>0%</span>
        <input
          id={id}
          type="range"
          min="0"
          max="100"
          step="1"
          value={rate ?? 50}
          aria-label={`第${index + 1}板估计成功率`}
          aria-valuetext={rate == null ? '未评' : rate + '%'}
          data-unrated={rate == null}
          disabled={disabled}
          onChange={(event) => onChange(event.currentTarget.valueAsNumber)}
          onClick={(event) => {
            if (rate == null) onChange(event.currentTarget.valueAsNumber)
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              onChange(event.currentTarget.valueAsNumber)
            }
          }}
        />
        <span>100%</span>
      </div>
    </div>
  )
}

function StrokeList({ shots, active, onSelect, reference, showRates = false, onRate, disabled }) {
  return (
    <ol className="notebook-strokes" aria-label="逐板线路">
      {shots.map((shot, i) => {
        const planned = reference?.shots[i]
        const zone = shot.zone || planned?.zone
        const landing = zone ? (shot.receiver === 'opponent' ? '对手' : '我方') + zoneName(zone) : '落点待记'
        const rate = shot.estimatedRate,
          rating = rate == null ? '未评' : rate + '%'
        const title = shot.name || (shot.receiver === 'opponent' ? '我方击球' : '对手击球')
        return (
          <li key={i} className={shot.receiver === 'opponent' ? 'from-me' : 'from-them'}>
            <span aria-hidden="true">{i + 1}</span>
            <div className="notebook-stroke-body">
              <button
                type="button"
                className="notebook-stroke-button"
                onClick={() => onSelect(i)}
                aria-pressed={active === i}
                aria-label={`第${i + 1}板，${title}${showRates ? '，' + rating : ''}`}
              >
                <span>
                  <strong>{title}</strong>
                  <small>
                    {reference && zone ? (shot.point ? '实际 · ' : '计划 · ') : ''}
                    {landing}
                  </small>
                </span>
                {showRates && (
                  <span className="notebook-rate-value" style={{ '--shot-ink': rateColor(rate) }}>
                    {rating}
                  </span>
                )}
              </button>
              {active === i && onRate && <ShotRateSlider index={i} rate={rate} onChange={onRate} disabled={disabled} />}
            </div>
          </li>
        )
      })}
    </ol>
  )
}

function PracticeView({ item, routeIndex, draft: currentDraft, focusStep, onFocus, onSaved }) {
  const [session, setSession] = useState(null)
  const draft = session?.draft ?? currentDraft
  const sessionItem = session?.item ?? item
  function freezePlan() {
    setSession((current) => current ?? { draft: currentDraft, item })
  }
  const planChanged = session && (!currentDraft || patternKey(sessionItem.mode, sessionItem, draft.steps) !==
    patternKey(item.mode, item, currentDraft.steps))
  const [observed, setObserved] = useState(() => Array(currentDraft?.steps.length ?? 0).fill(null))
  const [replayStep, setReplayStep] = useState(0)
  const [recent, setRecent] = useState(null)
  const [replay, setReplay] = useState(null)
  const [busy, setBusy] = useState(false)
  const [formKey, setFormKey] = useState(0)
  const court = useRef(null)
  const historical = replay && item.reviews?.find((r) => r.id === replay)
  const archivedRally = historical?.rally
  const hands = archivedRally || sessionItem
  const reference = useMemo(() => {
    // Old recorded rallies have no snapshot; never substitute today's plan on replay.
    const source = archivedRally ? archivedRally.plan && fromRoutine({ ...archivedRally, steps: archivedRally.plan }) : draft
    return source ? { shots: draftShots(source), origin: draftOrigin(source) } : undefined
  }, [archivedRally, draft])
  if (!draft && !archivedRally) return <p role="status">这条线路已移除，请选择其他线路。</p>
  const raw = archivedRally?.shots ?? observed
  const shots = Array.from({ length: Math.max(raw.length, reference?.shots.length ?? 0) }, (_, i) => {
    const actual = raw[i]
    return {
      receiver: receiverAt(hands, i),
      name: actual?.label?.trim() || reference?.shots[i]?.name,
      point: actual?.point,
      zone: actual?.point ? pointZone(actual.point) : null,
      estimatedRate: actual?.estimatedRate,
    }
  })
  const active = Math.min(historical ? replayStep : focusStep, shots.length - 1)
  const setStep = historical ? setReplayStep : onFocus
  const shot = shots[active],
    target = reference?.shots[active]
  const technique = draft?.steps[active]
  const countTarget = technique?.tech
    ? {
        kind: shot.receiver === 'opponent' ? 'response' : 'receive',
        tech: technique.tech,
        zone: technique.zone,
        board: active + 1,
      }
    : null

  function changeShot(patch) {
    if (busy || historical) return
    freezePlan()
    setObserved((current) => current.map((value, i) => (i === active ? { ...value, ...patch } : value)))
  }
  const hasRally = observed.some((s) => s?.label?.trim() || s?.point || s?.estimatedRate != null)
  const rally = hasRally
    ? {
        mode: sessionItem.mode,
        myHand: sessionItem.myHand ?? 'right',
        hand: sessionItem.hand,
        route: routeIndex,
        plan: draft?.steps,
        shots: observed,
      }
    : undefined
  function save(reviews, id) {
    onSaved(reviews)
    setRecent(id)
    setFormKey((i) => i + 1)
    if (observed.some((s) => s?.estimatedRate != null)) {
      setReplay(id)
      setReplayStep(active)
    }
    setSession(null)
    setObserved(Array(currentDraft?.steps.length ?? 0).fill(null))
    onFocus(0)
  }
  function viewRound(id) {
    setReplay(id)
    setReplayStep(0)
    court.current?.scrollIntoView({ block: 'nearest' })
  }
  return (
    <section className="notebook-practice" aria-label="实战" data-replay={Boolean(historical)}>
      {historical && (
        <div className="notebook-replay-heading">
          <strong role="status">
            {recent === historical.id ? '本次实战已保存' : '实战回看'} · 当时线路 {archivedRally.route + 1}
          </strong>
          <button type="button" className="routine-text-button" onClick={() => setReplay(null)}>
            <ArrowLeft size={14} />
            返回当前实战
          </button>
        </div>
      )}
      {!historical && planChanged && (
        <p role="status" className="routine-feedback">套路已在另一处更新。这次实战仍按开始填写时的线路保存。</p>
      )}
      <div className="notebook-rate-layout">
        <div className="notebook-practice-court" ref={court}>
          <RallyCourt
            shots={shots}
            active={active}
            hands={hands}
            reference={reference}
            showRates
            goal={!historical && shot.point && target?.zone && target.zone !== shot.zone ? target : undefined}
            onSelect={setStep}
            onAim={historical || busy ? undefined : (point) => changeShot({ point })}
            label={!target && !historical && !shot.point ? `第${active + 1}板 · 点接球半台记录实际落点` : undefined}
          />
          <div className="notebook-trace-legend">
            {reference && <span className="legend-plan">套路球路</span>}
            <span className="legend-actual">实战球路</span>
            <span className="legend-unrated" style={{ '--shot-ink': rateColor() }}>
              未评
            </span>
          </div>
        </div>
        <StrokeList
          shots={shots}
          active={active}
          onSelect={setStep}
          reference={reference}
          showRates
          onRate={historical ? undefined : (estimatedRate) => changeShot({ estimatedRate })}
          disabled={busy}
        />
      </div>
      {historical ? (
        <div className="notebook-replay">{historical.summary && <p className="routine-note">{historical.summary}</p>}</div>
      ) : (
        <fieldset className="notebook-actual" disabled={busy}>
          <label className="routine-field">
            第 {active + 1} 板实际手法
            <input
              value={observed[active]?.label ?? ''}
              maxLength={48}
              placeholder={target ? '计划 · ' + target.name : '例如：侧身反拉'}
              onChange={(e) => changeShot({ label: e.target.value })}
            />
          </label>
          <div className="routine-actions">
            {target && (
              <button type="button" className="routine-text-button" onClick={() => changeShot({ label: target.name })}>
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
                  freezePlan()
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
      <div hidden={Boolean(historical)}>
        <ReviewEditor
          key={formKey}
          item={sessionItem}
          rally={rally}
          countTarget={countTarget}
          step={active}
          busy={busy}
          setBusy={setBusy}
          onEdit={freezePlan}
          onSaved={save}
        />
        {recent && (
          <p className="routine-feedback" role="status">
            已保存到下方的实战记录。
          </p>
        )}
      </div>
      <ReviewHistory item={item} recentlySaved={recent} onSaved={onSaved} onReplay={viewRound} />
    </section>
  )
}

export default function NotebookDetail({ item, cursor, setCursor, onBack, onEdit, onAction, onSaved }) {
  const [visited, setVisited] = useState([])
  const routes = useMemo(() => routineRoutes(item.steps), [item.steps])
  const route = Math.min(cursor.route, routes.length - 1)
  const draft = useMemo(() => fromRoutine(item, route), [item, route])
  const lastRated = useMemo(() => latestRatedRally(item, route, draft.steps), [item, route, draft])
  const planned = draftShots(draft).map((shot, i) => ({ ...shot, estimatedRate: lastRated?.shots[i]?.estimatedRate }))
  const step = Math.min(cursor.step, planned.length - 1),
    match = cursor.tab === 'round'
  const practiceRoute = match && visited.includes(cursor.route) ? cursor.route : route
  const practiceViews = Math.max(routes.length, ...visited.map((index) => index + 1))
  function choose(tab, nextRoute = tab === 'round' ? practiceRoute : route, nextStep = step) {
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
      {(routes.length > 1 || practiceRoute >= routes.length) && (
        <label className="notebook-route">
          线路
          <select aria-label="选择线路" value={match ? practiceRoute : route} onChange={(e) => choose(cursor.tab, Number(e.target.value), 0)}>
            {practiceRoute >= routes.length && <option value={practiceRoute}>原线路已移除</option>}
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
          showRates={Boolean(lastRated)}
          onSelect={(i) => choose('route', route, i)}
          label={`第${step + 1}板 · ${planned[step].name} · ${zoneName(planned[step].zone)}`}
        />
        {lastRated && <p className="notebook-previous-rate">最近一次逐板估计</p>}
        <StrokeList
          shots={planned}
          active={step}
          onSelect={(i) => choose('route', route, i)}
          showRates={Boolean(lastRated)}
        />
        {item.note && <p className="notebook-routine-note">{item.note}</p>}
      </div>
      {Array.from({ length: practiceViews }, (_, i) => {
        if (!visited.includes(i) && !(match && practiceRoute === i)) return null
        return (
          <div key={i} hidden={!match || practiceRoute !== i}>
            <PracticeView
              item={item}
              draft={i === route ? draft : routes[i] ? fromRoutine(item, i) : undefined}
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

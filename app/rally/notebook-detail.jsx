import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, ChevronRight, Trash2 } from 'lucide-react'
import { STROKES, commonRoutineBoards, patternKey, pointZone, responseRouteLabel, routineRoutes, shotActor, shotName, zoneName } from '../../lib/table-tennis/catalog.mjs'
import { lastOpponentReplyIndex, maxObservedShots, reviewCountTarget } from '../../lib/table-tennis/round-review.mjs'
import { fromRoutine, receiverAt } from './rally-domain.mjs'
import { RallyCourt } from './rally-court.jsx'
import { draftOrigin, draftShots, notebookRoute } from './rally-diagram.jsx'
import { rateColor, rateGradient } from './shot-rate.mjs'
import { LastReplyRate, ReviewDate, ReviewEditor, ReviewHistory, ReviewStrokeSelect } from './routine-review.jsx'
import RoutinePointEstimate from './routine-point-estimate.jsx'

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

const describeShot = (item, shot, index) => shotName(shot, shotActor(item.mode, index), item)

export function NotebookSummary({ item, metadata = false, windowed = false }) {
  const routes = routineRoutes(item.steps)
  const [first] = routes
  const multiroute = routes.length > 1
  const shared = multiroute ? commonRoutineBoards(routes) : first.length
  const trail = first.slice(1, shared)
  const compact = multiroute && windowed && trail.length > 1
  const moves = (compact ? trail.slice(-1) : trail)
    .map(shot => describeShot(item, shot, first.indexOf(shot))).join(' → ')
  const branch = Math.min(shared + 1, Math.max(...routes.map(route => route.length)))
  return <span className="notebook-item-copy">
    <strong className="notebook-serve-title">{describeShot(item, first[0], 0)} <span>发{zoneName(first[0].zone)}</span></strong>
    {(moves || multiroute) && <span className="notebook-subtitle">
      {moves && <span className="notebook-moves">{compact ? '… → ' : ''}{moves}{multiroute && ' →'}</span>}
      {multiroute && <span className="notebook-line-count">第 {branch} 板 · {routes.length} 条线路</span>}
    </span>}
    {metadata && <small>{item.mode === 'serve' ? '我发球' : '我接发'} · {item.category || '未分类'}{!multiroute && ' · 1 条线路'}</small>}
  </span>
}

export function NotebookDirectoryRow({ item, selected, revealed, onReveal, onOpen, onDelete }) {
  const gesture = useRef(null)
  const cancelClick = useRef(false)
  function start(event) {
    if (event.pointerType === 'mouse') return
    cancelClick.current = false
    gesture.current = { x: event.clientX, y: event.clientY }
  }
  function finish(event) {
    if (!gesture.current) return
    const dx = event.clientX - gesture.current.x
    const dy = event.clientY - gesture.current.y
    gesture.current = null
    if (Math.abs(dx) < 35 || Math.abs(dx) < Math.abs(dy) * 1.4) return
    cancelClick.current = true
    onReveal(dx < 0)
  }
  return <div className="notebook-swipe-row" data-revealed={revealed}
      onPointerDown={start} onPointerUp={finish} onPointerCancel={() => { gesture.current = null }}>
    <button className="notebook-swipe-delete" type="button" aria-label={`删除套路：${item.title}`}
      tabIndex={revealed ? 0 : -1} aria-hidden={!revealed} onClick={onDelete}>
      <Trash2 size={16}/>删除
    </button>
    <button type="button" className="notebook-item" data-routine-id={item.id} title={item.title}
      aria-current={selected ? 'true' : undefined} onClick={() => {
        if (cancelClick.current) { cancelClick.current = false; return }
        if (revealed) onReveal(false)
        else onOpen()
      }}>
      <NotebookSummary item={item} metadata windowed/><ChevronRight size={17} aria-hidden="true"/>
    </button>
  </div>
}

const hasObservation = shot => Boolean(shot?.label?.trim() || shot?.tech || shot?.point || shot?.bounce || shot?.estimatedRate != null)

function practiceShots(hands, planned, recorded) {
  return Array.from({ length: Math.max(recorded.length, planned.length) }, (_, i) => {
    const actual = recorded[i]
    return {
      receiver: receiverAt(hands, i),
      name: actual?.label?.trim() || STROKES[actual?.tech]?.name || planned[i]?.name,
      point: actual?.point,
      zone: actual?.point ? pointZone(actual.point) : null,
      estimatedRate: actual?.estimatedRate,
      bounce: actual?.bounce,
    }
  })
}

function ShotRateSlider({ index, mine, rate, onChange, disabled }) {
  const id = useId()
  const label = mine ? '我方上台率' : '对手回球率'
  return (
    <div className="notebook-rate-editor">
      <div className="notebook-rate-heading">
        <label htmlFor={id}>{label}</label>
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
          aria-label={`第${index + 1}板${label}`}
          aria-valuetext={rate == null ? '未评' : rate + '%'}
          data-shot-rate={index}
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

function StrokeList({ shots, active, onSelect, reference, showRates = false, onRate, disabled, lastReply, actualDetails }) {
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
              {active === i && i !== lastReply && onRate && <ShotRateSlider index={i} mine={shot.receiver === 'opponent'} rate={rate} onChange={onRate} disabled={disabled} />}
              {active === i && actualDetails}
            </div>
          </li>
        )
      })}
    </ol>
  )
}

const bounceLabels = { short: '二跳留台', end: '二跳从底线出台', side: '二跳从侧边出台' }

function PracticeShotDetails({ draft, active, technique, target, observation, shot, missedPlacement, onChange, disabled }) {
  const recorded = observation?.tech || observation?.bounce || observation?.label?.trim() || shot.point
  return (
    <details className="notebook-shot-details">
      <summary>补记本板实际情况 <small>{recorded ? '已记' : '选填'}</small></summary>
      <fieldset className="notebook-shot-fields" disabled={disabled}>
        {active > 0 && <ReviewStrokeSelect
          label="实际动作"
          placeholder={technique?.tech ? `沿用计划 · ${STROKES[technique.tech].name}` : '选择动作'}
          hands={draft} actor={shotActor(draft.mode, active)} value={observation?.tech ?? ''}
          onChange={tech => onChange({ tech: tech || undefined })}
        />}
        <label className="routine-field">
          <span>第二跳</span>
          <select value={observation?.bounce ?? ''} onChange={event => onChange({ bounce: event.target.value || undefined })}>
            <option value="">未记录</option>
            {Object.entries(bounceLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        {missedPlacement && <p className="routine-feedback">{missedPlacement}</p>}
        <label className="routine-field notebook-shot-label">
          <span>{active === 0 ? '实际发球' : '个人叫法'} <small>选填</small></span>
          <input value={observation?.label ?? ''} maxLength={48}
            placeholder={active === 0 && target ? '计划 · ' + target.name : undefined}
            onChange={event => onChange({ label: event.target.value })}
          />
        </label>
        {(target || shot.point) && <div className="notebook-shot-actions">
          {target && <button type="button" className="routine-text-button" onClick={() => onChange(technique?.tech
            ? { tech: technique.tech, label: undefined } : { label: target.name })}>沿用计划手法</button>}
          {shot.point && <button type="button" className="routine-text-button"
            onClick={() => onChange({ point: undefined })}>清除这板落点</button>}
        </div>}
      </fieldset>
    </details>
  )
}

function revealNotebook(target) {
  if (!target) return
  const dialog = target.closest('dialog')
  const header = dialog?.querySelector('.routine-modal-header')
  target.focus({ preventScroll: true })
  if (header) {
    dialog.scrollTop += target.getBoundingClientRect().top - header.getBoundingClientRect().bottom - 8
  } else {
    target.scrollIntoView({ block: 'start' })
  }
}

function PracticeView({ item, routeIndex, draft: currentDraft, focusStep, onFocus, onSaved, replay, onReplay, visible }) {
  const [session, setSession] = useState(null)
  const draft = session?.draft ?? currentDraft
  const sessionItem = session?.item ?? item
  function freezePlan() {
    setSession((current) => current ?? { draft: currentDraft, item })
  }
  const planChanged = session && (!currentDraft || patternKey(sessionItem.mode, sessionItem, draft.steps) !==
    patternKey(item.mode, item, currentDraft.steps))
  const [observed, setObserved] = useState(() => Array(currentDraft?.steps.length ?? 0).fill(null))
  const [replayStep, setReplayStep] = useState(null)
  const [recent, setRecent] = useState(null)
  const [busy, setBusy] = useState(false)
  const [formKey, setFormKey] = useState(0)
  const start = useRef(null)
  const historyList = useRef(null)
  const lastReplyField = useRef(null)
  const wasReplaying = useRef(false)
  const rateLayout = useRef(null)
  const historical = replay && item.reviews?.find((r) => r.id === replay && r.rally)
  const historicalId = historical?.id
  const archivedRally = historical?.rally
  const hands = archivedRally || sessionItem
  const reference = useMemo(() => {
    // Old recorded rallies have no snapshot; never substitute today's plan on replay.
    const source = archivedRally ? archivedRally.plan && fromRoutine({ ...archivedRally, steps: archivedRally.plan }) : draft
    return source ? { shots: draftShots(source), origin: draftOrigin(source) } : undefined
  }, [archivedRally, draft])
  useLayoutEffect(() => {
    if (!visible) return
    if (historicalId || wasReplaying.current) revealNotebook(start.current)
    wasReplaying.current = Boolean(historicalId)
  }, [historicalId, visible])
  if (!draft && !archivedRally) return <p role="status">这条线路已移除，请选择其他线路。</p>
  const raw = archivedRally?.shots ?? observed
  const shots = practiceShots(hands, reference?.shots ?? [], raw)
  const lastObserved = raw.findLastIndex(hasObservation)
  const assessedShots = shots.slice(0, Math.max(lastObserved + 1, reference?.shots.length ?? 0))
  const replyIndex = lastOpponentReplyIndex(hands.mode, assessedShots.length)
  const selectedStep = historical ? (replayStep?.id === historicalId ? replayStep.index : 0) : focusStep
  const active = Math.min(selectedStep, shots.length - 1)
  const setStep = historical ? index => setReplayStep({ id: historicalId, index }) : onFocus
  const shot = shots[active],
    target = reference?.shots[active]
  const technique = historical ? archivedRally.plan?.[active] : draft?.steps[active]
  const missedPlacement = shot.bounce && (['fhTouch', 'bhTouch'].includes(technique?.tech) && shot.bounce !== 'short'
    ? '计划摆短，实际出台。' : ['fhPush', 'bhPush'].includes(technique?.tech) && shot.bounce === 'short'
      ? '计划劈长，实际留台。' : '')
  const countTargets = draft?.steps.map((planned, index) =>
    reviewCountTarget(sessionItem.mode, index, planned, observed[index])) ?? []

  function changeShot(patch, index = active) {
    if (busy || historical) return
    freezePlan()
    setObserved(current => Array.from({ length: Math.max(current.length, index + 1) }, (_, i) =>
      i === index ? { ...current[i], ...patch } : current[i] ?? null))
  }
  function appendObservation() {
    freezePlan()
    setObserved(values => Array.from({ length: shots.length + 1 }, (_, i) => values[i] ?? null))
    onFocus(shots.length)
  }
  function focusRate(index) {
    if (index === replyIndex) {
      revealNotebook(lastReplyField.current)
      return
    }
    if (index >= shots.length) appendObservation()
    else onFocus(index)
    requestAnimationFrame(() => {
      const slider = rateLayout.current?.querySelector(`input[data-shot-rate="${index}"]`)
      slider?.focus({ preventScroll: true })
      slider?.scrollIntoView({ block: 'start' })
    })
  }
  const hasRally = observed.some(hasObservation)
  const rallyPlan = draft && {
    mode: sessionItem.mode,
    myHand: sessionItem.myHand ?? 'right',
    hand: sessionItem.hand,
    route: routeIndex,
    plan: draft.steps,
    shots: [],
  }
  const rally = hasRally && rallyPlan ? { ...rallyPlan, shots: observed } : undefined
  function save(reviews, id) {
    onSaved(reviews)
    setRecent(id)
    setFormKey((i) => i + 1)
    if (observed.some((s) => s?.estimatedRate != null)) {
      onReplay(id)
      setReplayStep({ id, index: active })
    }
    setSession(null)
    setObserved(Array(currentDraft?.steps.length ?? 0).fill(null))
    onFocus(0)
  }
  function viewRound(id) {
    setReplayStep(null)
    if (id === historicalId) revealNotebook(start.current)
    else onReplay(id)
  }
  return (
    <section className="notebook-practice" aria-label="实战" data-replay={Boolean(historical)}>
      <div className="notebook-practice-top" tabIndex={-1} ref={start}>
        {historical && <div className="notebook-replay-heading">
          <strong role="status">
            {recent === historical.id ? '本次实战已保存' : '实战回看'} · <ReviewDate recordedAt={historical.recordedAt}/>
          </strong>
          <small>当时线路 {archivedRally.route + 1}</small>
        </div>}
        {(historical || Boolean(item.reviews?.length)) && <div className="notebook-practice-jumps">
          {historical && <button type="button" className="routine-text-button" onClick={() => onReplay(null)}>
            <ArrowLeft size={14} />
            返回当前实战
          </button>}
          {Boolean(item.reviews?.length) && <button type="button" className="routine-text-button"
            onClick={() => revealNotebook(historyList.current)}>实战记录 · {item.reviews.length} 条 ↓</button>}
        </div>}
      </div>
      {!historical && planChanged && (
        <p role="status" className="routine-feedback">套路已在另一处更新。这次实战仍按开始填写时的线路保存。</p>
      )}
      <div className="notebook-rate-layout" ref={rateLayout}>
        <div className="notebook-practice-court">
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
          lastReply={replyIndex}
          actualDetails={!historical && <PracticeShotDetails draft={draft} active={active} technique={technique}
            target={target} observation={observed[active]} shot={shot} missedPlacement={missedPlacement}
            onChange={changeShot} disabled={busy} />}
        />
      </div>
      {!historical && shots.length < maxObservedShots && <div className="notebook-strokes-footer">
        <button type="button" className="routine-text-button" disabled={busy} onClick={appendObservation}>
          ＋ 加记下一板
        </button>
      </div>}
      {replyIndex !== null && <LastReplyRate key={`${historicalId ?? 'draft'}:${replyIndex}`} itemId={item.id} round={historical}
        index={replyIndex} rate={raw[replyIndex]?.estimatedRate} inputRef={lastReplyField} disabled={busy}
        onRate={estimatedRate => changeShot({ estimatedRate }, replyIndex)} onSaved={onSaved} />}
      {historical && shot.bounce && <p className="routine-feedback">{bounceLabels[shot.bounce]}{missedPlacement && ' · ' + missedPlacement}</p>}
      {historical && (
        <div className="notebook-replay">
          <RoutinePointEstimate mode={hands.mode} shots={assessedShots} title={sessionItem.title}
            onRate={focusRate} canRate={index => index === replyIndex} />
          {historical.summary && <p className="routine-note">{historical.summary}</p>}
        </div>
      )}
      <div hidden={Boolean(historical)}>
        <ReviewEditor
          key={formKey}
          item={sessionItem}
          rally={rally}
          rallyPlan={rallyPlan}
          countTargets={countTargets}
          step={active}
          busy={busy}
          setBusy={setBusy}
          onEdit={freezePlan}
          onSaved={save}
        >
          {!historical && <RoutinePointEstimate mode={hands.mode} shots={assessedShots} title={sessionItem.title}
            onRate={focusRate} canRate={index => !busy && index < maxObservedShots} />}
        </ReviewEditor>
        {recent && (
          <p className="routine-feedback" role="status">
            已保存到下方的实战记录。
          </p>
        )}
      </div>
      <ReviewHistory item={item} recentlySaved={recent} activeRound={historicalId} onSaved={onSaved}
        onReplay={viewRound} listRef={historyList} />
    </section>
  )
}

export default function NotebookDetail({ item, customTitle, cursor, setCursor, onEdit, onAction, onSaved }) {
  const [visited, setVisited] = useState([])
  const [replays, setReplays] = useState({})
  const routes = useMemo(() => routineRoutes(item.steps), [item.steps])
  const shared = commonRoutineBoards(routes)
  const route = Math.min(cursor.route, routes.length - 1)
  const { draft, shots: planned, origin, showRates, rated } = useMemo(() => notebookRoute(item, route), [item, route])
  const step = Math.min(cursor.step, planned.length - 1),
    match = cursor.tab === 'round'
  const practiceRoute = match && visited.includes(cursor.route) ? cursor.route : route
  const practiceViews = Math.max(routes.length, ...visited.map((index) => index + 1))
  const latestRound = rated && item.reviews?.find(round => round.rally === rated)
  function selectReplay(i, id) {
    setReplays(previous => ({ ...previous, [i]: id }))
  }
  function choose(tab, nextRoute = tab === 'round' ? practiceRoute : route, nextStep = step) {
    if (tab === 'round') setVisited((previous) => (previous.includes(nextRoute) ? previous : [...previous, nextRoute]))
    setCursor({ id: item.id, route: nextRoute, step: nextStep, tab })
  }
  return (
    <section className="notebook-detail" aria-label="套路详情">
      <div className="notebook-title">
        <div>
          <small>
            {item.mode === 'serve' ? '我发球' : '我接发'} · {item.category || '未分类'} ·{' '}
            {item.status === 'using' ? '在用' : '想练'}
          </small>
          <h3><NotebookSummary item={item}/></h3>
          {customTitle && <small className="notebook-saved-title">{item.title}</small>}
        </div>
      </div>
      <div className="notebook-detail-actions">
        <button type="button" className="routine-button" onClick={() => onEdit(route, step)}>编辑套路</button>
        <NotebookMenu label="更多">
          {[
            ['share', '分享套路'],
            ['card', '生成套路卡片'],
            ['category', '调整分类'],
          ].map(([key, name]) => (
            <button type="button" key={key} onClick={() => onAction(key, route, step)}>{name}</button>
          ))}
        </NotebookMenu>
        <button type="button" className="routine-button notebook-delete-button" onClick={() => onAction('delete', route, step)}>
          删除套路
        </button>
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
          <select aria-label="选择线路" value={match ? practiceRoute : route} onChange={(e) => {
            const next = Number(e.target.value)
            choose(cursor.tab, next, match ? 0 : routes[next].length - 1)
          }}>
            {practiceRoute >= routes.length && <option value={practiceRoute}>原线路已移除</option>}
            {routes.map((r, i) => (
              <option key={i} value={i}>
                {i + 1} / {routes.length}　{r.length - shared === 1
                  ? `${describeShot(item, r.at(-1), r.length - 1)} → ${zoneName(r.at(-1).zone)}`
                  : responseRouteLabel(r.slice(1), item) || '线路 ' + (i + 1)}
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
          origin={origin}
          showRates={showRates}
          onSelect={(i) => choose('route', route, i)}
          label={`第${step + 1}板 · ${planned[step].name} · ${zoneName(planned[step].zone)}`}
        />
        {showRates && <div className="notebook-previous-rate">
          <span>最近一次逐板估计</span>
          {latestRound && <button type="button" className="routine-text-button" onClick={() => {
            selectReplay(route, latestRound.id)
            choose('round', route, 0)
          }}>查看这次实战</button>}
        </div>}
        {rated && <RoutinePointEstimate key={route} mode={item.mode} shots={practiceShots(rated, planned, rated.shots)} title={item.title} />}
        <StrokeList
          shots={planned}
          active={step}
          onSelect={(i) => choose('route', route, i)}
          showRates={showRates}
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
              visible={match && practiceRoute === i}
              replay={replays[i]}
              onReplay={id => selectReplay(i, id)}
            />
          </div>
        )
      })}
    </section>
  )
}

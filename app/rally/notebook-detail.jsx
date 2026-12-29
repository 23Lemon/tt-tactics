import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useRoutineStorage } from './routine-storage-context.js'
import { ArrowLeft, Folder, ChevronRight, Image as ImageIcon, Share2, Trash2 } from 'lucide-react'
import { MAX_ROUTINE_TITLE_LENGTH, STROKES, patternKey, pointZone, routineRoutes, shotActor, zoneName } from '../../lib/table-tennis/catalog.mjs'
import { shotDisplayName } from '../../lib/table-tennis/serve-display.mjs'
import { lastOpponentReplyIndex, maxObservedShots, resolveReviewRouteMatch, reviewCountTarget } from '../../lib/table-tennis/round-review.mjs'
import { describeCurrentRoute, fromRoutine, receiverAt, reorderRoutineSteps, routeCountSummary, suggestRoutineTitle } from './rally-domain.mjs'
import { buildPracticeEntries, createPracticeSlots, markSlotVisited, reconcilePracticeSlots, setSlotReplay, setSlotReplayById, swapPracticeSlots } from './practice-slots.mjs'
import { resolveShotActor } from './actor-palette.mjs'
import { CourtActorLegend, RallyCourt } from './rally-court.jsx'
import SimulatorCourt from './simulator-court.jsx'
import { draftOrigin, draftShots, notebookRoute } from './rally-diagram.jsx'
import RouteGroupNav from './route-group-nav.jsx'
import { rateColor, rateGradientFor } from './shot-rate.mjs'
import { acceptExternalNote, beginNoteEdit, buildNoteSavePayload, continueNoteEdit, createNoteDraftState, isNoteDraftDirty, reconcileNoteDraftWithItem, requestCancelNoteEdit, updateNoteDraft } from './note-draft.mjs'
import { LastReplyRate, QuickLogPanel, ReviewDate, ReviewEditor, ReviewHistory, ReviewStrokeSelect } from './routine-review.jsx'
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
      onToggle={event => {
        if (event.currentTarget.open) menu.current.querySelector('button:enabled')?.focus({ preventScroll: true })
      }}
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
          if (event.target.closest('button')) {
            menu.current.open = false
            menu.current.querySelector('summary').focus({ preventScroll: true })
          }
        }}
      >
        {children}
      </div>
    </details>
  )
}

const describeShot = (item, shot, index) => shotDisplayName(shot, shotActor(item.mode, index), item)

export function formatRoutineHeadline(item) {
  const routes = routineRoutes(item.steps)
  const [first] = routes
  const serveText = first?.[0]
    ? (item.mode === 'receive'
      ? `接${describeShot(item, first[0], 0)}${zoneName(first[0].zone)}`
      : `${describeShot(item, first[0], 0)}发${zoneName(first[0].zone)}`)
    : ''
  const title = item.title?.trim().slice(0, MAX_ROUTINE_TITLE_LENGTH) || serveText || '未命名套路'
  const countInfo = routeCountSummary(item.steps, item.mode)
  return { title, serveText, countInfo, multiroute: routes.length > 1 }
}

export function NotebookSummary({ item, metadata = false }) {
  const { title, serveText, countInfo, multiroute } = formatRoutineHeadline(item)
  const showServe = Boolean(serveText && serveText !== title)
  return <span className="notebook-item-copy">
    <strong className="notebook-serve-title">{title}</strong>
    <span className="notebook-subtitle">
      {showServe && <span className="notebook-moves">{serveText}</span>}
      {multiroute && <span className="notebook-line-count">{countInfo.label}</span>}
    </span>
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
      <NotebookSummary item={item} metadata/><ChevronRight size={17} aria-hidden="true"/>
    </button>
  </div>
}

const hasObservation = shot => Boolean(shot?.label?.trim() || shot?.tech || shot?.point || shot?.bounce || shot?.estimatedRate != null)
const hasStructuralObservation = shot => Boolean(shot?.label?.trim() || shot?.tech || shot?.point || shot?.bounce)

function practiceShots(hands, planned, recorded) {
  return Array.from({ length: Math.max(recorded.length, planned.length) }, (_, i) => {
    const actual = recorded[i]
    return {
      actor: shotActor(hands.mode, i),
      receiver: receiverAt(hands, i),
      name: actual?.label?.trim() || STROKES[actual?.tech]?.name || planned[i]?.name,
      point: actual?.point,
      zone: actual?.point ? pointZone(actual.point) : null,
      estimatedRate: actual?.estimatedRate,
      bounce: actual?.bounce,
    }
  })
}

const QUICK_RATE_PRESETS = [30, 50, 70, 90]

function ShotRateSlider({ index, mine, rate, onChange, disabled }) {
  const id = useId()
  const label = mine ? '我方上台率（自己估计）' : '对手回球率（自己估计）'
  return (
    <div className="notebook-rate-editor" data-actor={mine ? 'me' : 'opponent'}>
      <div className="notebook-rate-heading">
        <label htmlFor={id}>{label} <strong>{rate == null ? '未评' : `${rate}%`}</strong></label>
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
      <div className="notebook-rate-scale" style={{ '--rate-gradient': rateGradientFor(mine), '--rate-thumb': rateColor(rate, mine) }}>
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
          data-actor={mine ? 'me' : 'opponent'}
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
      <div className="notebook-rate-presets" role="group" aria-label="快捷档位">
        {QUICK_RATE_PRESETS.map(value => (
          <button key={value} type="button" disabled={disabled} aria-pressed={rate === value} onClick={() => onChange(value)}>
            {value}%
          </button>
        ))}
      </div>
    </div>
  )
}

function StrokeList({ shots, mode, active, onSelect, reference, showRates = false, onRate, disabled, lastReply, actualDetails }) {
  return (
    <ol className="notebook-strokes" aria-label="逐板线路">
      {shots.map((shot, i) => {
        const planned = reference?.shots[i]
        const zone = shot.zone || planned?.zone
        const landing = zone ? (shot.receiver === 'opponent' ? '对手' : '我方') + zoneName(zone) : '落点待记'
        const actor = resolveShotActor(shot, i, mode)
        const mine = actor === 'me'
        const rate = shot.estimatedRate
        const rating = rate == null ? '未评' : `估 ${rate}%`
        const title = shot.name || (mine ? '我方击球' : '对手击球')
        return (
          <li key={i} className={mine ? 'from-me' : 'from-them'} data-actor={actor} data-active={active === i || undefined}>
            <span aria-hidden="true">{i + 1}</span>
            <div className="notebook-stroke-body">
              <button
                type="button"
                className="notebook-stroke-button"
                onClick={() => onSelect(i)}
                aria-pressed={active === i}
                aria-label={`第${i + 1}板（${mine ? '我方' : '对手'}），${title}${showRates ? '，' + (rate == null ? '未评' : `自己估计 ${rate}%`) : ''}`}
              >
                <span>
                  <strong>{title}</strong>
                  <small>
                    {mine ? '我方' : '对手'} · {reference && zone ? (shot.point ? '实际 ' : '计划 ') : ''}
                    {landing}
                  </small>
                </span>
                {showRates && (
                  <span className="notebook-rate-value" data-zero={rate === 0} style={{ '--shot-ink': rateColor(rate, mine) }}>
                    {rating}
                  </span>
                )}
              </button>
              {active === i && i !== lastReply && onRate && <ShotRateSlider index={i} mine={mine} rate={rate} onChange={onRate} disabled={disabled} />}
              {active === i && actualDetails}
            </div>
          </li>
        )
      })}
    </ol>
  )
}

const bounceLabels = { short: '二跳台内', end: '二跳从底线出台', side: '二跳从侧边出台' }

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
  target.focus({ preventScroll: true })
  target.scrollIntoView({ block: 'start', behavior: 'smooth' })
}

function PracticeView({ item, routeIndex, draft: currentDraft, focusStep, onFocus, onSaved, replay, onReplay, visible, orphaned = false }) {
  const [session, setSession] = useState(null)
  const draft = session?.draft ?? currentDraft
  const sessionItem = session?.item ?? item
  function freezePlan() {
    setSession((current) => current ?? { draft: currentDraft, item })
  }
  const planChanged = session && (!currentDraft || patternKey(sessionItem.mode, sessionItem, draft.steps) !==
    patternKey(item.mode, item, currentDraft.steps))
  const [observed, setObserved] = useState(() => Array(currentDraft?.steps.length ?? 0).fill(null))
  const [extraBoards, setExtraBoards] = useState(0)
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
    const source = archivedRally ? archivedRally.plan && fromRoutine({ ...archivedRally, steps: archivedRally.plan }) : draft
    return source ? { shots: draftShots(source), origin: draftOrigin(source) } : undefined
  }, [archivedRally, draft])
  useLayoutEffect(() => {
    if (!visible) return
    if (historicalId || wasReplaying.current) revealNotebook(start.current)
    wasReplaying.current = Boolean(historicalId)
  }, [historicalId, visible])
  if (!draft && !archivedRally) return <p role="status">{recent ? '实战已保存。这条线路已移除，请选择其他线路。' : '这条线路已移除，请选择其他线路。'}</p>

  const raw = archivedRally?.shots ?? observed
  const allShots = practiceShots(hands, reference?.shots ?? [], raw)
  const plannedLength = reference?.shots.length ?? 0
  const lastObserved = raw.findLastIndex(hasObservation)
  const lastStructural = raw.findLastIndex(hasStructuralObservation)
  const assessedLength = Math.max(lastObserved + 1, plannedLength)
  const assessedShots = allShots.slice(0, assessedLength)
  const replyIndex = lastOpponentReplyIndex(hands.mode, assessedLength)

  // Keep a synthetic post-final-board reply rate ONLY in LastReplyRate — never materialize a duplicate "第 N 板 落点待记" row!
  const visibleLength = Math.min(
    allShots.length,
    Math.max(plannedLength, plannedLength + extraBoards, lastStructural + 1),
  )
  const visibleShots = allShots.slice(0, Math.max(1, visibleLength))

  const selectedStep = historical ? (replayStep?.id === historicalId ? replayStep.index : 0) : focusStep
  const active = Math.min(selectedStep, visibleShots.length - 1)
  const setStep = historical ? index => setReplayStep({ id: historicalId, index }) : onFocus
  const shot = visibleShots[active]
  const target = reference?.shots[active]
  const technique = historical ? archivedRally.plan?.[active] : draft?.steps[active]
  const missedPlacement = shot.bounce && (['fhTouch', 'bhTouch'].includes(technique?.tech) && shot.bounce !== 'short'
    ? '计划摆短，实际出台。' : ['fhPush', 'bhPush'].includes(technique?.tech) && shot.bounce === 'short'
      ? '计划劈长，实际二跳在台内。' : '')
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
    const nextLen = visibleShots.length + 1
    setExtraBoards(Math.max(0, nextLen - plannedLength))
    setObserved(values => Array.from({ length: Math.max(values.length, nextLen) }, (_, i) => values[i] ?? null))
    onFocus(nextLen - 1)
  }
  function focusRate(index) {
    if (index === replyIndex) {
      if (lastReplyField.current?.tagName === 'BUTTON') lastReplyField.current.click()
      requestAnimationFrame(() => revealNotebook(lastReplyField.current))
      return
    }
    if (index >= visibleShots.length) appendObservation()
    else onFocus(index)
    requestAnimationFrame(() => {
      const slider = rateLayout.current?.querySelector(`input[data-shot-rate="${index}"]`)
      slider?.focus({ preventScroll: true })
      slider?.scrollIntoView({ block: 'center' })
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

  function save(reviews, id, { fromQuick = false } = {}) {
    onSaved(reviews)
    setRecent(id)
    if (!fromQuick) {
      setFormKey((i) => i + 1)
      if (observed.some((s) => s?.estimatedRate != null)) {
        onReplay(id)
        setReplayStep({ id, index: active })
      }
      setSession(null)
      setExtraBoards(0)
      setObserved(Array(currentDraft?.steps.length ?? 0).fill(null))
      onFocus(0)
    }
  }
  function viewRound(id) {
    setReplayStep(null)
    if (id === historicalId) revealNotebook(start.current)
    else onReplay(id)
  }

  return (
    <section className="notebook-practice" aria-label="实战" data-replay={Boolean(historical)}>
      <div className="notebook-practice-top" tabIndex={-1} ref={start}>
        {historical && (() => {
          const matchInfo = resolveReviewRouteMatch(item, archivedRally)
          const matchedDesc = matchInfo.status === 'matched' ? describeCurrentRoute(item, matchInfo.routeIndex) : null
          const attributionText = matchedDesc
            ? `对应线路：${matchedDesc.summaryText}`
            : matchInfo.status === 'ambiguous'
              ? `同内容多条线路（原记录于线路 ${archivedRally.route + 1}，归属待确认）`
              : matchInfo.status === 'legacy'
                ? `旧版记录（当时线路 ${archivedRally.route + 1}，未保存计划快照）`
                : `当时线路 ${archivedRally.route + 1}（已变更）`
          return <div className="notebook-replay-heading">
            <strong role="status">
              {recent === historical.id ? '本次实战已保存' : '实战回看'} · <ReviewDate recordedAt={historical.recordedAt}/>
            </strong>
            <small>{attributionText}</small>
          </div>
        })()}
        {(historical || Boolean(item.reviews?.length)) && <div className="notebook-practice-jumps">
          {historical && <button type="button" className="routine-text-button" onClick={() => onReplay(null)}>
            <ArrowLeft size={14} />
            返回当前实战
          </button>}
          {Boolean(item.reviews?.length) && <button type="button" className="routine-text-button"
            onClick={() => revealNotebook(historyList.current)}>实战记录 · {item.reviews.length} 条 ↓</button>}
        </div>}
      </div>

      {!historical && (
        <QuickLogPanel
          item={sessionItem}
          draft={draft}
          busy={busy}
          setBusy={setBusy}
          onEdit={freezePlan}
          onSaved={(reviews, id) => save(reviews, id, { fromQuick: true })}
        />
      )}

      {!historical && planChanged && (
        <p role="status" className="routine-feedback">套路已在另一处更新。这次实战仍按开始填写时的线路保存。</p>
      )}

      {!historical && (
        <div className="notebook-section-divider">
          <h3>逐板记录成功率、实际落点和次数</h3>
          <small>自己估的成功率、文字小结和快记标签都不计入实战次数。</small>
        </div>
      )}

      <div className="notebook-rate-layout" ref={rateLayout}>
        <div className="notebook-practice-court">
          <RallyCourt
            shots={visibleShots}
            active={active}
            hands={hands}
            reference={reference}
            showRates
            goal={!historical && shot.point && target?.zone && target.zone !== shot.zone ? target : undefined}
            onSelect={setStep}
            onAim={historical || busy ? undefined : (point) => changeShot({ point })}
            label={!target && !historical && !shot.point ? `第${active + 1}板 · 点接球半台记录实际落点` : undefined}
          />
          {target?.zone && (
            <div className="notebook-landing-compare" role="status">
              <strong>第{active + 1}板</strong>
              <span>计划 · {zoneName(target.zone)}</span>
              <span>实战 · {shot?.point ? zoneName(shot.zone) : '未记录'}</span>
            </div>
          )}
          <div className="notebook-trace-legend">
            {reference && <span className="legend-plan">套路球路</span>}
            <span className="legend-actual">实战球路</span>
            <span className="legend-unrated" style={{ '--shot-ink': rateColor() }}>
              未评
            </span>
          </div>
        </div>
        <StrokeList
          shots={visibleShots}
          mode={hands.mode}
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

      {!historical && visibleShots.length < maxObservedShots && <div className="notebook-strokes-footer">
        <button type="button" className="routine-text-button" disabled={busy} onClick={appendObservation}>
          ＋ 加记下一板
        </button>
      </div>}

      {replyIndex !== null && <LastReplyRate key={`${historicalId ?? 'draft'}:${replyIndex}`} itemId={item.id} round={historical}
        index={replyIndex} isPostFinal={replyIndex >= plannedLength} rate={raw[replyIndex]?.estimatedRate} inputRef={lastReplyField} disabled={busy}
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

      <ReviewHistory item={item} activeRoute={orphaned ? null : routeIndex} routeDetached={orphaned} recentlySaved={recent} activeRound={historicalId} onSaved={onSaved}
        onReplay={viewRound} listRef={historyList} />
    </section>
  )
}

function RoutineNoteCard({ item, state, setState, metadataEditing = false, onSaved }) {
  const { saveRoutine } = useRoutineStorage()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [savedTip, setSavedTip] = useState('')
  const savedNote = item.note ?? ''
  const dirty = isNoteDraftDirty(state)

  function startEdit() {
    if (metadataEditing) return
    setError('')
    setSavedTip('')
    setState(beginNoteEdit(item))
  }

  function requestCancel() {
    setError('')
    setState(prev => requestCancelNoteEdit(reconcileNoteDraftWithItem(prev, item)))
  }

  async function saveWith({ forceOverwrite = false } = {}) {
    if (busy) return
    if (state.draft.length > 1000) {
      setError('套路笔记最多 1000 字。')
      return
    }
    setBusy(true)
    setError('')
    try {
      const payload = buildNoteSavePayload(item, state, { forceOverwrite })
      const saved = await saveRoutine(payload)
      onSaved(saved)
      setState(createNoteDraftState(saved))
      setSavedTip(payload.note ? '笔记已保存。' : '已清空笔记。')
    } catch (problem) {
      setError(problem.message || '保存笔记失败，请重试。')
    } finally {
      setBusy(false)
    }
  }

  async function submit(event) {
    event.preventDefault()
    if (state.externalConflict) return
    await saveWith({ forceOverwrite: false })
  }

  if (!state.editing) {
    return (
      <section className="notebook-note-card" aria-label="套路笔记">
        <div className="notebook-note-head">
          <h4>套路笔记</h4>
          <button
            type="button"
            className="routine-text-button"
            disabled={metadataEditing}
            title={metadataEditing ? '请先完成上方名称与状态编辑' : undefined}
            onClick={startEdit}
          >
            {savedNote ? '编辑笔记' : '＋ 写笔记'}
          </button>
        </div>
        {savedNote ? (
          <p className="notebook-routine-note">{savedNote}</p>
        ) : (
          <p className="notebook-note-empty">可记录针对某位对手的心得、发球节奏或关键提醒（默认仅自己可见）。</p>
        )}
        {savedTip && <p className="routine-feedback" role="status">{savedTip}</p>}
      </section>
    )
  }

  return (
    <form className="routine-form notebook-note-card is-editing" onSubmit={submit}>
      <div className="notebook-note-head">
        <h4>编辑套路笔记</h4>
        <small className="notebook-note-counter">{state.draft.length} / 1000</small>
      </div>
      <textarea
        aria-label="套路笔记"
        value={state.draft}
        onChange={event => {
          setState(prev => updateNoteDraft(reconcileNoteDraftWithItem(prev, item), event.target.value))
          setError('')
        }}
        rows={4}
        maxLength={1000}
        disabled={busy}
        autoFocus
        placeholder="记录对阵某位对手的战术心得、旋转变化或实战注意事项…"
      />
      {state.externalConflict && (
        <div className="notebook-discard-guard" role="alert">
          <span>这条套路的笔记已在另一处更新，你的未保存草稿已保留，避免静默覆盖。</span>
          <div className="routine-actions">
            <button type="button" className="routine-button" disabled={busy} onClick={() => { setError(''); setState(acceptExternalNote(item)) }}>载入最新笔记</button>
            <button type="button" className="routine-button routine-primary" disabled={busy} onClick={() => saveWith({ forceOverwrite: true })}>以当前草稿覆盖保存</button>
          </div>
        </div>
      )}
      {error && <p className="routine-error" role="alert">{error}</p>}
      {state.confirmDiscard ? (
        <div className="notebook-discard-guard" role="alert">
          <span>笔记尚未保存，确定放弃本次修改？</span>
          <div className="routine-actions">
            <button type="button" className="routine-button" disabled={busy} onClick={() => setState(prev => continueNoteEdit(prev))}>继续编辑</button>
            <button type="button" className="routine-button routine-danger" disabled={busy} onClick={() => { setError(''); setState(createNoteDraftState(item)) }}>放弃修改</button>
          </div>
        </div>
      ) : (
        <div className="routine-actions">
          <button type="button" className="routine-button" disabled={busy} onClick={requestCancel}>取消</button>
          <button type="submit" className="routine-button routine-primary" disabled={busy || !dirty || state.externalConflict}>
            {busy ? '保存中…' : '保存笔记'}
          </button>
        </div>
      )}
    </form>
  )
}

function RoutineMetadata({ item, noteEditing = false, onEditingChange, onNoteDirtyChange, onSaved }) {
  const { saveRoutine } = useRoutineStorage()
  const [base, setBase] = useState(null)
  const [titleValue, setTitleValue] = useState('')
  const [noteValue, setNoteValue] = useState('')
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const editing = Boolean(base)
  const metaNoteDirty = editing && !noteEditing && noteValue.trim() !== (base?.note ?? '').trim()

  useEffect(() => {
    onEditingChange?.(editing)
    return () => onEditingChange?.(false)
  }, [editing, onEditingChange])

  useEffect(() => {
    onNoteDirtyChange?.(metaNoteDirty)
    return () => onNoteDirtyChange?.(false)
  }, [metaNoteDirty, onNoteDirtyChange])

  if (!base) return <button type="button" className="routine-text-button" onClick={() => {
    setError('')
    setConfirmDiscard(false)
    setTitleValue(item.title || '')
    setNoteValue(item.note || '')
    setBase(item)
  }}>{noteEditing ? '修改名称与状态' : '修改名称、状态与笔记'}</button>

  const suggested = suggestRoutineTitle(base)

  function requestClose() {
    if (metaNoteDirty && !confirmDiscard) {
      setConfirmDiscard(true)
      return
    }
    setConfirmDiscard(false)
    setError('')
    setBase(null)
  }

  async function submit(event) {
    event.preventDefault()
    if (busy) return
    const form = new FormData(event.currentTarget)
    const title = titleValue.trim()
    if (!title) return setError('请填写套路名称。')
    if (title.length > MAX_ROUTINE_TITLE_LENGTH) return setError(`套路名称最多 ${MAX_ROUTINE_TITLE_LENGTH} 个字。`)
    setBusy(true)
    try {
      const nextNote = noteEditing ? (item.note ?? '') : noteValue.trim()
      const saved = await saveRoutine({ ...base, title, status: form.get('status'), note: nextNote })
      onSaved(saved)
      setConfirmDiscard(false)
      setBase(null)
    } catch (problem) {
      setError(problem.message)
    } finally {
      setBusy(false)
    }
  }

  return <form className="routine-form notebook-metadata" onSubmit={submit}>
    <label className="routine-field">
      <span className="routine-field-head">
        <span>套路名称</span>
        {suggested && suggested !== titleValue.trim() && (
          <button type="button" className="routine-text-button" disabled={busy} onClick={() => setTitleValue(suggested)}>
            填入建议名称
          </button>
        )}
      </span>
      <input name="title" value={titleValue} onChange={event => setTitleValue(event.target.value)} maxLength={60} required disabled={busy}/>
    </label>
    <label className="routine-field">状态<select name="status" defaultValue={base.status} disabled={busy}>
      <option value="using">在用</option><option value="practice">想练</option>
    </select></label>
    {noteEditing ? (
      <p className="routine-muted">下方正在编辑套路笔记，这里仅保存名称与状态，不会覆盖未保存的笔记草稿。</p>
    ) : (
      <label className="routine-field">套路笔记<textarea name="note" value={noteValue} onChange={event => { setNoteValue(event.target.value); setConfirmDiscard(false) }} rows={3} maxLength={1000} disabled={busy}/></label>
    )}
    {error && <p className="routine-error" role="alert">{error}</p>}
    {confirmDiscard ? (
      <div className="notebook-discard-guard" role="alert">
        <span>笔记尚未保存，确定放弃本次修改？</span>
        <div className="routine-actions">
          <button type="button" className="routine-button" disabled={busy} onClick={() => setConfirmDiscard(false)}>继续编辑</button>
          <button type="button" className="routine-button routine-danger" disabled={busy} onClick={() => { setConfirmDiscard(false); setBase(null) }}>放弃修改</button>
        </div>
      </div>
    ) : (
      <div className="routine-actions">
        <button type="button" className="routine-button" disabled={busy} onClick={requestClose}>取消</button>
        <button className="routine-button routine-primary" disabled={busy}>{busy ? '保存中…' : '保存修改'}</button>
      </div>
    )}
  </form>
}

export default function NotebookDetail({ item, onMetadataSaved, cursor, setCursor, onEdit, onAction, onSaved, onUnsavedNoteChange }) {
  const { saveRoutine } = useRoutineStorage()
  const replayRef = useRef(null)
  const routes = useMemo(() => routineRoutes(item.steps), [item.steps])
  const routeKeys = useMemo(() => routes.map(r => patternKey(item.mode, item, r)), [item, routes])
  const rawRoute = Math.min(cursor.route, routes.length - 1)
  const match = cursor.tab === 'round'
  const [slotState, setSlotState] = useState(() => {
    const initial = createPracticeSlots(routeKeys, match ? rawRoute : null)
    return {
      itemId: item.id,
      ...initial,
      activeSlotId: initial.slots[rawRoute] ?? null,
    }
  })
  const [reordering, setReordering] = useState(false)
  const [reorderError, setReorderError] = useState('')
  const [noteDraft, setNoteDraft] = useState(() => createNoteDraftState(item))
  const [metadataEditing, setMetadataEditing] = useState(false)
  const [metadataNoteDirty, setMetadataNoteDirty] = useState(false)
  const effectiveNoteDraft = useMemo(() => reconcileNoteDraftWithItem(noteDraft, item), [noteDraft, item])
  const noteDirty = isNoteDraftDirty(effectiveNoteDraft)
  const hasUnsavedNote = noteDirty || metadataNoteDirty
  useEffect(() => {
    onUnsavedNoteChange?.(hasUnsavedNote)
    return () => onUnsavedNoteChange?.(false)
  }, [hasUnsavedNote, onUnsavedNoteChange])
  const normalizedSlots = useMemo(() => {
    if (slotState.itemId !== item.id) {
      const fresh = createPracticeSlots(routeKeys, match ? rawRoute : null)
      return {
        itemId: item.id,
        ...fresh,
        activeSlotId: fresh.slots[rawRoute] ?? null,
      }
    }
    const reconciled = reconcilePracticeSlots(slotState, routeKeys)
    const activeSlotIndex = slotState.activeSlotId ? reconciled.slots.indexOf(slotState.activeSlotId) : -1
    const resolvedIndex = activeSlotIndex >= 0 ? activeSlotIndex : rawRoute
    const visitedState = match ? markSlotVisited(reconciled, resolvedIndex) : reconciled
    return {
      ...visitedState,
      itemId: item.id,
      activeSlotId: slotState.activeSlotId ?? reconciled.slots[rawRoute] ?? null,
    }
  }, [slotState, item.id, routeKeys, match, rawRoute])

  // Follow the selected route's stable slot when another tab reorders or deletes routes externally.
  const trackedSlotIndex = normalizedSlots.activeSlotId
    ? normalizedSlots.slots.indexOf(normalizedSlots.activeSlotId)
    : -1
  const orphanEntry = match && trackedSlotIndex < 0 && normalizedSlots.activeSlotId
    ? (normalizedSlots.orphans ?? []).find(entry => entry.slotId === normalizedSlots.activeSlotId) ?? null
    : null
  const route = trackedSlotIndex >= 0 ? trackedSlotIndex : rawRoute
  const { draft, shots: planned, origin, showRates, rated, warning } = useMemo(() => notebookRoute(item, route), [item, route])
  const step = Math.min(cursor.step, planned.length - 1)
  const missingRoute = match && (Boolean(orphanEntry) || (cursor.route >= routes.length && trackedSlotIndex < 0))
  const practiceRoute = missingRoute ? cursor.route : route
  const activeSlotId = orphanEntry?.slotId ?? (missingRoute ? null : normalizedSlots.slots[route])
  const practiceEntries = useMemo(
    () => buildPracticeEntries(normalizedSlots, match, activeSlotId),
    [normalizedSlots, match, activeSlotId],
  )
  const latestRound = rated && item.reviews?.find(round => round.rally === rated)
  const headline = formatRoutineHeadline(item)
  const currentRoute = useMemo(() => describeCurrentRoute(item, match ? practiceRoute : route), [item, match, practiceRoute, route])

  function selectPlanStep(index) {
    replayRef.current?.select(index)
    choose('route', route, index)
  }
  function selectReplay(i, id) {
    setSlotState(previous => {
      const base = previous.itemId === item.id
        ? reconcilePracticeSlots(previous, routeKeys)
        : createPracticeSlots(routeKeys, i)
      const next = setSlotReplay(base, i, id)
      return { ...next, itemId: item.id, activeSlotId: next.slots[i] ?? previous.activeSlotId ?? null }
    })
  }
  function selectReplayById(slotId, id) {
    setSlotState(previous => {
      const base = previous.itemId === item.id
        ? reconcilePracticeSlots(previous, routeKeys)
        : createPracticeSlots(routeKeys, rawRoute)
      const next = setSlotReplayById(base, slotId, id)
      return { ...next, itemId: item.id, activeSlotId: previous.activeSlotId ?? slotId }
    })
  }
  function choose(tab, nextRoute = tab === 'round' ? practiceRoute : route, nextStep = step) {
    setSlotState(previous => {
      const base = previous.itemId === item.id
        ? reconcilePracticeSlots(previous, routeKeys)
        : createPracticeSlots(routeKeys, tab === 'round' ? nextRoute : null)
      const next = tab === 'round' ? markSlotVisited(base, nextRoute) : base
      return { ...next, itemId: item.id, activeSlotId: next.slots[nextRoute] ?? null }
    })
    setCursor({ id: item.id, route: nextRoute, step: nextStep, tab })
  }
  async function reorderPlan(routeIndex, direction) {
    if (reordering) return
    const next = reorderRoutineSteps(item, routeIndex, direction)
    if (!next) return
    setReordering(true)
    setReorderError('')
    try {
      const saved = await saveRoutine({ ...item, steps: next.steps })
      const activeIdx = match ? practiceRoute : route
      const nextCursorRoute = activeIdx === routeIndex
        ? next.nextRouteIndex
        : activeIdx === next.nextRouteIndex
          ? routeIndex
          : activeIdx
      setSlotState(previous => {
        const base = previous.itemId === item.id
          ? reconcilePracticeSlots(previous, routeKeys)
          : createPracticeSlots(routeKeys, match ? activeIdx : null)
        const ensured = match ? markSlotVisited(base, activeIdx) : base
        const swapped = swapPracticeSlots(ensured, routeIndex, next.nextRouteIndex, activeIdx)
        return {
          ...swapped.state,
          itemId: item.id,
          activeSlotId: swapped.state.slots[swapped.nextActiveRoute] ?? null,
        }
      })
      onMetadataSaved(saved)
      if (nextCursorRoute !== activeIdx) {
        setCursor({ id: item.id, route: nextCursorRoute, step, tab: cursor.tab })
      }
    } catch (problem) {
      setReorderError(problem.message || '保存顺序失败，请重试。')
    } finally {
      setReordering(false)
    }
  }
  return (
    <section className="notebook-detail" aria-label="套路详情">
      <div className="notebook-title">
        <div>
          <small>
            {item.mode === 'serve' ? '我发球' : '我接发'} · {item.category || '未分类'} ·{' '}
            {item.status === 'using' ? '在用' : '想练'}
          </small>
          <h3>{headline.title}</h3>
          <div className="notebook-subtitle">
            {headline.serveText && headline.serveText !== headline.title && <span>{headline.serveText}</span>}
            {headline.multiroute && <span className="notebook-line-count">{headline.countInfo.label}</span>}
          </div>
        </div>
      </div>
      <RoutineMetadata
        item={item}
        noteEditing={effectiveNoteDraft.editing}
        onEditingChange={setMetadataEditing}
        onNoteDirtyChange={setMetadataNoteDirty}
        onSaved={onMetadataSaved}
      />
      <div className="notebook-detail-actions">
        <button type="button" className="routine-button routine-primary" onClick={() => onEdit(route, step)}>编辑套路</button>
        <button type="button" className="routine-button" onClick={() => onAction('share', route, step)}><Share2 size={15} aria-hidden="true"/>分享</button>
        <button type="button" className="routine-button" onClick={() => onAction('card', route, step)}><ImageIcon size={15} aria-hidden="true"/>套路卡片</button>
        <NotebookMenu label="更多">
          <button type="button" onClick={() => onAction('category', route, step)}><Folder size={15} aria-hidden="true"/>调整分类</button>
          <button type="button" className="notebook-menu-danger" onClick={() => onAction('delete', route, step)}>
            <Trash2 size={15} aria-hidden="true"/>删除套路
          </button>
        </NotebookMenu>
      </div>
      <div className="notebook-tabs" role="group" aria-label="笔记本页签">
        <button type="button" aria-pressed={!match} onClick={() => choose('route')}>
          套路{match && noteDirty ? ' · 未保存笔记' : ''}
        </button>
        <button type="button" aria-pressed={match} onClick={() => choose('round')}>
          实战
        </button>
      </div>
      {(routes.length > 1 || missingRoute) && (
        <RouteGroupNav
          context={item}
          routes={routes}
          activeRoute={orphanEntry ? -1 : (match ? practiceRoute : route)}
          onSelect={next => choose(cursor.tab, next, match ? 0 : routes[next].length - 1)}
          onReorder={reorderPlan}
          reordering={reordering}
          missingRoute={missingRoute}
        />
      )}
      {reorderError && <p className="routine-error" role="alert">{reorderError}</p>}
      {routes.length > 1 && currentRoute && !orphanEntry && (
        <div className="current-route-strip" aria-label="当前查看线路">
          <span className="current-route-badge">{currentRoute.rankLabel}</span>
          <strong>{currentRoute.summaryText}</strong>
        </div>
      )}
      {!match && warning && <p className="routine-error" role="status">{warning} 可在「编辑套路」里调整。</p>}
      {!match && <div className="notebook-plan">
        <SimulatorCourt key={`${item.id}:${route}`} draft={draft} resetKey={`${item.id}:${route}`} replayRef={replayRef}>
          <RallyCourt
            hands={item}
            shots={planned}
            active={step}
            origin={origin}
            showRates={showRates}
            onSelect={selectPlanStep}
            label={`第${step + 1}板 · ${planned[step].name} · ${zoneName(planned[step].zone)}`}
          />
        </SimulatorCourt>
        <CourtActorLegend showActive showRates={showRates} />
        {showRates && <div className="notebook-previous-rate">
          <span>最近一次估计的各板成功率</span>
          {latestRound && <button type="button" className="routine-text-button" onClick={() => {
            selectReplay(route, latestRound.id)
            choose('round', route, 0)
          }}>查看这次实战</button>}
        </div>}
        {rated && <RoutinePointEstimate key={route} mode={item.mode} shots={practiceShots(rated, planned, rated.shots)} title={item.title} />}
        <StrokeList
          shots={planned}
          mode={item.mode}
          active={step}
          onSelect={selectPlanStep}
          showRates={showRates}
        />
        <RoutineNoteCard
          key={item.id}
          item={item}
          state={effectiveNoteDraft}
          setState={setNoteDraft}
          metadataEditing={metadataEditing}
          onSaved={onMetadataSaved}
        />
      </div>}
      {missingRoute && !orphanEntry && <p role="status">这条线路已移除，请选择其他线路。</p>}
      {practiceEntries.map(({ slotId, routeIndex, orphaned }) => (
        <div key={slotId} hidden={!match || activeSlotId !== slotId}>
          {orphaned ? (
            <p role="status" className="routine-feedback">这条线路已在另一处变更或移除，当前草稿已保留。</p>
          ) : null}
          <PracticeView
            item={item}
            draft={orphaned ? undefined : (routeIndex === route ? draft : routes[routeIndex] ? fromRoutine(item, routeIndex) : undefined)}
            routeIndex={routeIndex}
            orphaned={orphaned}
            focusStep={cursor.step}
            onFocus={(n) => orphaned
              ? setCursor({ id: item.id, route: practiceRoute, step: n, tab: 'round' })
              : choose('round', routeIndex, n)}
            onSaved={onSaved}
            visible={match && activeSlotId === slotId}
            replay={normalizedSlots.replays[slotId]}
            onReplay={id => orphaned ? selectReplayById(slotId, id) : selectReplay(routeIndex, id)}
          />
        </div>
      ))}
    </section>
  )
}

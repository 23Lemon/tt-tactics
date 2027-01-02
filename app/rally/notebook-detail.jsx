import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useRoutineStorage } from './routine-storage-context.js'
import { ArrowLeft, ArrowLeftRight, ChevronDown, ChevronRight, Folder, Image as ImageIcon, Pencil, Play, Share2, Square, Trash2 } from 'lucide-react'
import { MAX_ROUTINE_TITLE_LENGTH, STROKES, patternKey, playerEquipment, pointZone, routineRoutes, shotActor, zoneName } from '../../lib/table-tennis/catalog.mjs'
import { sampleBallAt } from '../../lib/table-tennis/physics.mjs'
import { shotDisplayName } from '../../lib/table-tennis/serve-display.mjs'
import { lastOpponentReplyIndex, maxObservedShots, resolveReviewRouteMatch, reviewCountTarget } from '../../lib/table-tennis/round-review.mjs'
import { describeCurrentRoute, fromRoutine, getAnalysis, receiverAt, reorderRoutineSteps, routeCountSummary, suggestRoutineTitle } from './rally-domain.mjs'
import { buildPracticeEntries, createPracticeSlots, markSlotVisited, reconcilePracticeSlots, setSlotReplay, setSlotReplayById, swapPracticeSlots } from './practice-slots.mjs'
import { resolveShotActor } from './actor-palette.mjs'
import { CourtActorLegend, RallyCourt, projectWorld } from './rally-court.jsx'
import SimulatorCourt from './simulator-court.jsx'
import { projectedTracks } from './court-projection.mjs'
import { draftOrigin, draftShots, notebookRoute } from './rally-diagram.jsx'
import RouteGroupNav from './route-group-nav.jsx'
import { rateColor, rateGradientFor } from './shot-rate.mjs'
import { acceptExternalNote, beginNoteEdit, buildNoteSavePayload, continueNoteEdit, createNoteDraftState, isNoteDraftDirty, reconcileNoteDraftWithItem, requestCancelNoteEdit, updateNoteDraft } from './note-draft.mjs'
import { LastReplyRate, QuickLogPanel, ReviewDate, ReviewEditor, ReviewHistory, ReviewStrokeSelect } from './routine-review.jsx'
import RoutinePointEstimate, { LivePointEstimateStrip } from './routine-point-estimate.jsx'
import { RoutineCourtThumb } from './notebook-thumb.jsx'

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

function hasCustomEquipment(item) {
  if (!item) return false
  if ((item.myHand ?? 'right') !== 'right' || (item.hand ?? 'right') !== 'right') return true
  const rubbers = item.steps?.[0]?.rubbers
  if (!rubbers) return false
  return ['me', 'opponent'].some(side => ['fh', 'bh'].some(face => rubbers[side]?.[face] && rubbers[side][face] !== 'inverted'))
}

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
  const { title, serveText } = formatRoutineHeadline(item)
  const showServe = Boolean(serveText && serveText !== title)
  const reviewCount = item.reviews?.length ?? 0
  return <span className="notebook-item-copy">
    <strong className="notebook-serve-title">{title}</strong>
    {showServe && <span className="notebook-subtitle">
      <span className="notebook-moves">{serveText}</span>
    </span>}
    {metadata && (
      <small className="nb-item-meta">
        <span className="nb-meta-mode">{item.mode === 'serve' ? '我发球' : '我接发'}</span>
        <span className="nb-meta-sep" aria-hidden="true">·</span>
        <span className="nb-meta-cat">{item.category || '未分类'}</span>
        {reviewCount > 0 && <>
          <span className="nb-meta-sep" aria-hidden="true">·</span>
          <span className="nb-meta-review">{reviewCount} 次实战</span>
        </>}
      </small>
    )}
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
      <RoutineCourtThumb item={item} active={selected}/>
      <NotebookSummary item={item} metadata/>
      <ChevronRight size={17} aria-hidden="true" className="nb-row-chevron"/>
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
        const isReceiveOpening = mode === 'receive' && i === 0
        const rate = shot.estimatedRate
        const rating = isReceiveOpening && rate == null ? '起算点' : rate == null ? '未评' : `估 ${rate}%`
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
                aria-label={`第${i + 1}板（${mine ? '我方' : '对手'}），${title}${showRates ? '，' + (isReceiveOpening && rate == null ? '接发估算从第 2 板起算' : rate == null ? '未评' : `自己估计 ${rate}%`) : ''}`}
              >
                <span>
                  <strong>{title}</strong>
                  <small>
                    {mine ? '我方' : '对手'} · {reference && zone ? (shot.point ? '实际 ' : '计划 ') : ''}
                    {landing}
                  </small>
                </span>
                {showRates && (
                  isReceiveOpening && rate == null ? (
                    <span className="pr-rate-origin">{rating}</span>
                  ) : (
                    <span className="notebook-rate-value" data-zero={rate === 0} style={{ '--shot-ink': rateColor(rate, mine) }}>
                      {rating}
                    </span>
                  )
                )}
              </button>
              {active === i && isReceiveOpening && onRate && (
                <p className="pr-receive-origin-note">
                  接发估算假设对手已发出此球，估率从第 2 板接发起算；你仍可在球台点击记录对手实际发球落点。
                </p>
              )}
              {active === i && !isReceiveOpening && i !== lastReply && onRate && <ShotRateSlider index={i} mine={mine} rate={rate} onChange={onRate} disabled={disabled} />}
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

function PracticeView({ item, slotId, routeIndex, draft: currentDraft, focusStep, onFocus, onSaved, replay, onReplay, visible, orphaned = false, onSlotDirtyChange }) {
  const [session, setSession] = useState(null)
  const draft = session?.draft ?? currentDraft
  const sessionItem = session?.item ?? item
  const freezePlan = useCallback(() => {
    setSession((current) => current ?? { draft: currentDraft, item })
  }, [currentDraft, item])
  const planChanged = session && (!currentDraft || patternKey(sessionItem.mode, sessionItem, draft.steps) !==
    patternKey(item.mode, item, currentDraft.steps))
  const [observed, setObserved] = useState(() => Array(currentDraft?.steps.length ?? 0).fill(null))
  const [extraBoards, setExtraBoards] = useState(0)
  const [replayStep, setReplayStep] = useState(null)
  const [recent, setRecent] = useState(null)
  const [quickBusy, setQuickBusy] = useState(false)
  const [detailBusy, setDetailBusy] = useState(false)
  const busy = quickBusy || detailBusy
  const [formKey, setFormKey] = useState(0)
  const [quickDirty, setQuickDirty] = useState(false)
  const [detailDirty, setDetailDirty] = useState(false)
  const start = useRef(null)
  const historyList = useRef(null)
  const liveEstimateRef = useRef(null)
  const draftLastReplyField = useRef(null)
  const replayLastReplyField = useRef(null)
  const wasReplaying = useRef(false)
  const rateLayout = useRef(null)
  const historical = replay && item.reviews?.find((r) => r.id === replay && r.rally)
  const historicalId = historical?.id
  const archivedRally = historical?.rally

  // Completely isolated references for current live draft vs historical replay.
  const draftReference = useMemo(
    () => (draft ? { shots: draftShots(draft), origin: draftOrigin(draft) } : undefined),
    [draft],
  )
  const replayReference = useMemo(() => {
    if (!archivedRally?.plan) return undefined
    const source = fromRoutine({ ...archivedRally, steps: archivedRally.plan })
    return { shots: draftShots(source), origin: draftOrigin(source) }
  }, [archivedRally])

  const hasRally = observed.some(hasObservation)
  const anyDirty = quickDirty || detailDirty || hasRally

  useEffect(() => {
    onSlotDirtyChange?.(slotId, anyDirty)
    return () => onSlotDirtyChange?.(slotId, false)
  }, [slotId, anyDirty, onSlotDirtyChange])

  useLayoutEffect(() => {
    if (!visible) return
    if (historicalId || wasReplaying.current) revealNotebook(start.current)
    wasReplaying.current = Boolean(historicalId)
  }, [historicalId, visible])
  if (!draft && !archivedRally) return <p role="status">{recent ? '实战已保存。这条线路已移除，请选择其他线路。' : '这条线路已移除，请选择其他线路。'}</p>

  // Live current-practice derived state (never reads archivedRally or replayStep).
  const draftAllShots = draft ? practiceShots(sessionItem, draftReference?.shots ?? [], observed) : []
  const draftPlannedLength = draftReference?.shots.length ?? 0
  const draftLastObserved = observed.findLastIndex(hasObservation)
  const draftLastStructural = observed.findLastIndex(hasStructuralObservation)
  const draftAssessedLength = Math.max(draftLastObserved + 1, draftPlannedLength)
  const draftAssessedShots = draftAllShots.slice(0, draftAssessedLength)
  const draftReplyIndex = draft ? lastOpponentReplyIndex(sessionItem.mode, draftAssessedLength) : null
  // Keep a synthetic post-final-board reply rate ONLY in LastReplyRate — never materialize a duplicate "第 N 板 落点待记" row!
  const draftVisibleLength = Math.min(
    draftAllShots.length,
    Math.max(draftPlannedLength, draftPlannedLength + extraBoards, draftLastStructural + 1),
  )
  const draftVisibleShots = draft ? draftAllShots.slice(0, Math.max(1, draftVisibleLength)) : []
  const draftActive = Math.min(focusStep, Math.max(0, draftVisibleShots.length - 1))
  const draftShot = draftVisibleShots[draftActive]
  const draftTarget = draftReference?.shots[draftActive]
  const draftTechnique = draft?.steps[draftActive]
  const draftMissedPlacement = draftShot?.bounce && (['fhTouch', 'bhTouch'].includes(draftTechnique?.tech) && draftShot.bounce !== 'short'
    ? '计划摆短，实际出台。' : ['fhPush', 'bhPush'].includes(draftTechnique?.tech) && draftShot.bounce === 'short'
      ? '计划劈长，实际二跳在台内。' : '')
  const countTargets = draft?.steps.map((planned, index) =>
    reviewCountTarget(sessionItem.mode, index, planned, observed[index])) ?? []

  // Historical replay derived state (strictly read-only except historical LastReplyRate/summary edits).
  const replayAllShots = archivedRally ? practiceShots(archivedRally, replayReference?.shots ?? [], archivedRally.shots) : []
  const replayPlannedLength = replayReference?.shots.length ?? 0
  const replayLastObserved = archivedRally ? archivedRally.shots.findLastIndex(hasObservation) : -1
  const replayLastStructural = archivedRally ? archivedRally.shots.findLastIndex(hasStructuralObservation) : -1
  const replayAssessedLength = Math.max(replayLastObserved + 1, replayPlannedLength)
  const replayAssessedShots = replayAllShots.slice(0, replayAssessedLength)
  const replayReplyIndex = archivedRally ? lastOpponentReplyIndex(archivedRally.mode, replayAssessedLength) : null
  const replayVisibleLength = Math.min(
    replayAllShots.length,
    Math.max(replayPlannedLength, replayLastStructural + 1),
  )
  const replayVisibleShots = archivedRally ? replayAllShots.slice(0, Math.max(1, replayVisibleLength)) : []
  const replayActive = Math.min(
    replayStep && historicalId && replayStep.id === historicalId ? replayStep.index : 0,
    Math.max(0, replayVisibleShots.length - 1),
  )
  const replayShot = replayVisibleShots[replayActive]
  const replayTarget = replayReference?.shots[replayActive]
  const replayTechnique = archivedRally?.plan?.[replayActive]
  const replayMissedPlacement = replayShot?.bounce && (['fhTouch', 'bhTouch'].includes(replayTechnique?.tech) && replayShot.bounce !== 'short'
    ? '计划摆短，实际出台。' : ['fhPush', 'bhPush'].includes(replayTechnique?.tech) && replayShot.bounce === 'short'
      ? '计划劈长，实际二跳在台内。' : '')

  function changeShot(patch, index = draftActive) {
    if (busy || historical || !draft) return
    freezePlan()
    setObserved(current => Array.from({ length: Math.max(current.length, index + 1) }, (_, i) =>
      i === index ? { ...current[i], ...patch } : current[i] ?? null))
  }
  function appendObservation() {
    if (busy || historical || !draft) return
    freezePlan()
    const nextLen = draftVisibleShots.length + 1
    setExtraBoards(Math.max(0, nextLen - draftPlannedLength))
    setObserved(values => Array.from({ length: Math.max(values.length, nextLen) }, (_, i) => values[i] ?? null))
    onFocus(nextLen - 1)
  }
  function focusDraftRate(index) {
    if (historical || !draft) return
    if (index === draftReplyIndex) {
      if (draftLastReplyField.current?.tagName === 'BUTTON') draftLastReplyField.current.click()
      requestAnimationFrame(() => revealNotebook(draftLastReplyField.current))
      return
    }
    if (index >= draftVisibleShots.length) appendObservation()
    else onFocus(index)
    requestAnimationFrame(() => {
      const slider = rateLayout.current?.querySelector(`input[data-shot-rate="${index}"]`)
      slider?.focus({ preventScroll: true })
      slider?.scrollIntoView({ block: 'center' })
    })
  }
  function focusReplayRate(index) {
    if (!historical || index !== replayReplyIndex) return
    if (replayLastReplyField.current?.tagName === 'BUTTON') replayLastReplyField.current.click()
    requestAnimationFrame(() => revealNotebook(replayLastReplyField.current))
  }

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
    if (fromQuick) {
      // Keep frozen plan if detailed record still holds unsaved edits.
      if (!detailDirty && !hasRally) setSession(null)
      return
    }
    // Detailed record saved: reset ONLY detailed form state; never drop QuickLogPanel input.
    setFormKey((i) => i + 1)
    if (observed.some((s) => s?.estimatedRate != null)) {
      onReplay(id)
      setReplayStep({ id, index: draftActive })
    }
    if (!quickDirty) setSession(null)
    setExtraBoards(0)
    setObserved(Array((quickDirty ? draft : currentDraft)?.steps.length ?? 0).fill(null))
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
        {historical && anyDirty && (
          <p className="nb-replay-draft-notice" role="status">当前未保存的实战内容已暂存，返回即可继续。</p>
        )}
      </div>

      {historical && (() => {
        const matchInfo = resolveReviewRouteMatch(item, archivedRally)
        const replayRouteTag = matchInfo.status === 'matched'
          ? `线路 ${matchInfo.routeIndex + 1}`
          : matchInfo.status === 'ambiguous'
            ? '归属待确认'
            : matchInfo.status === 'legacy'
              ? '旧版未锁线路'
              : `原线路 ${archivedRally.route + 1}`
        return (
          <div className="nb-practice-replay">
            <div className="notebook-rate-layout">
              <div className="notebook-practice-court">
                <RallyCourt
                  shots={replayVisibleShots}
                  active={replayActive}
                  hands={archivedRally}
                  reference={replayReference}
                  showRates
                  onSelect={index => setReplayStep({ id: historicalId, index })}
                />
                {replayTarget?.zone && (
                  <div className="notebook-landing-compare" role="status">
                    <strong>第{replayActive + 1}板</strong>
                    <span>计划 · {zoneName(replayTarget.zone)}</span>
                    <span>实战 · {replayShot?.point ? zoneName(replayShot.zone) : '未记录'}</span>
                  </div>
                )}
                <div className="notebook-trace-legend">
                  {replayReference && <span className="legend-plan">套路球路</span>}
                  <span className="legend-actual">实战球路</span>
                  <span className="legend-unrated" style={{ '--shot-ink': rateColor() }}>
                    未评
                  </span>
                </div>
              </div>
              <div className="notebook-practice-strokes">
                <StrokeList
                  shots={replayVisibleShots}
                  mode={archivedRally.mode}
                  active={replayActive}
                  onSelect={index => setReplayStep({ id: historicalId, index })}
                  reference={replayReference}
                  showRates
                  disabled={busy}
                  lastReply={replayReplyIndex}
                />
                {replayReplyIndex !== null && <LastReplyRate key={`replay:${historicalId}:${replayReplyIndex}`} itemId={item.id} round={historical}
                  index={replayReplyIndex} isPostFinal={replayReplyIndex >= replayPlannedLength} rate={archivedRally.shots[replayReplyIndex]?.estimatedRate} inputRef={replayLastReplyField} disabled={busy}
                  onSaved={onSaved} />}
              </div>
            </div>

            {replayShot?.bounce && <p className="routine-feedback">{bounceLabels[replayShot.bounce]}{replayMissedPlacement && ' · ' + replayMissedPlacement}</p>}

            <div className="notebook-replay">
              <RoutinePointEstimate
                mode={archivedRally.mode}
                shots={replayAssessedShots}
                title={sessionItem.title}
                context="replay"
                sourceMeta={<><ReviewDate recordedAt={historical.recordedAt} /> · {replayRouteTag}</>}
                onRate={focusReplayRate}
                canRate={index => index === replayReplyIndex}
              />
              {historical.summary && (
                <div className="pr-replay-summary">
                  <small>本次局后小结</small>
                  <p className="routine-note">{historical.summary}</p>
                </div>
              )}
            </div>
          </div>
        )
      })()}

      {draft && (() => {
        const liveRouteLabel = routineRoutes(sessionItem.steps).length > 1 ? `线路 ${routeIndex + 1}` : ''
        return (
          <div className="nb-practice-live" hidden={Boolean(historical)}>
            <QuickLogPanel
              item={sessionItem}
              draft={draft}
              hidden={!visible || Boolean(historical)}
              busy={busy}
              onBusyChange={setQuickBusy}
              onEdit={freezePlan}
              onDirtyChange={setQuickDirty}
              onSaved={(reviews, id) => save(reviews, id, { fromQuick: true })}
            />

            {planChanged && (
              <p role="status" className="routine-feedback">套路已在另一处更新。这次实战仍按开始填写时的线路保存。</p>
            )}

            <div className="notebook-section-divider">
              <h3>详细记录 · 逐板估率、实测落点与次数</h3>
              <small>估率、文字小结和快记感受都不计入实际次数。</small>
            </div>

            <div className="notebook-rate-layout" ref={rateLayout}>
              <div className="notebook-practice-court">
                <RallyCourt
                  shots={draftVisibleShots}
                  active={draftActive}
                  hands={sessionItem}
                  reference={draftReference}
                  showRates
                  goal={draftShot?.point && draftTarget?.zone && draftTarget.zone !== draftShot.zone ? draftTarget : undefined}
                  onSelect={onFocus}
                  onAim={busy ? undefined : (point) => changeShot({ point })}
                  label={!draftTarget && !draftShot?.point ? `第${draftActive + 1}板 · 点接球半台记录实际落点` : undefined}
                />
                {draftTarget?.zone && (
                  <div className="notebook-landing-compare" role="status">
                    <strong>第{draftActive + 1}板</strong>
                    <span>计划 · {zoneName(draftTarget.zone)}</span>
                    <span>实战 · {draftShot?.point ? zoneName(draftShot.zone) : '未记录'}</span>
                  </div>
                )}
                <div className="notebook-trace-legend">
                  {draftReference && <span className="legend-plan">套路球路</span>}
                  <span className="legend-actual">实战球路</span>
                  <span className="legend-unrated" style={{ '--shot-ink': rateColor() }}>
                    未评
                  </span>
                </div>
                <LivePointEstimateStrip
                  mode={sessionItem.mode}
                  shots={draftAssessedShots}
                  routeLabel={liveRouteLabel}
                  onRate={focusDraftRate}
                  canRate={index => !busy && index < maxObservedShots}
                  onJumpToDetail={() => revealNotebook(liveEstimateRef.current)}
                />
              </div>
              <div className="notebook-practice-strokes">
                <StrokeList
                  shots={draftVisibleShots}
                  mode={sessionItem.mode}
                  active={draftActive}
                  onSelect={onFocus}
                  reference={draftReference}
                  showRates
                  onRate={(estimatedRate) => changeShot({ estimatedRate })}
                  disabled={busy}
                  lastReply={draftReplyIndex}
                  actualDetails={<PracticeShotDetails draft={draft} active={draftActive} technique={draftTechnique}
                    target={draftTarget} observation={observed[draftActive]} shot={draftShot} missedPlacement={draftMissedPlacement}
                    onChange={changeShot} disabled={busy} />}
                />
                {draftVisibleShots.length < maxObservedShots && <div className="notebook-strokes-footer">
                  <button type="button" className="routine-text-button" disabled={busy} onClick={appendObservation}>
                    ＋ 加记下一板
                  </button>
                </div>}
                {draftReplyIndex !== null && <LastReplyRate key={`draft:${draftReplyIndex}`} itemId={item.id} round={undefined}
                  index={draftReplyIndex} isPostFinal={draftReplyIndex >= draftPlannedLength} rate={observed[draftReplyIndex]?.estimatedRate} inputRef={draftLastReplyField} disabled={busy}
                  onRate={estimatedRate => changeShot({ estimatedRate }, draftReplyIndex)} onSaved={onSaved} />}
              </div>
            </div>

            <RoutinePointEstimate
              sectionRef={liveEstimateRef}
              mode={sessionItem.mode}
              shots={draftAssessedShots}
              title={sessionItem.title}
              context="live"
              sourceMeta={liveRouteLabel || undefined}
              onRate={focusDraftRate}
              canRate={index => !busy && index < maxObservedShots}
            />

            <ReviewEditor
              key={formKey}
              item={sessionItem}
              hidden={!visible || Boolean(historical)}
              rally={rally}
              rallyPlan={rallyPlan}
              countTargets={countTargets}
              step={draftActive}
              busy={busy}
              onBusyChange={setDetailBusy}
              onEdit={freezePlan}
              onDirtyChange={setDetailDirty}
              onSaved={save}
            />
            {recent && (
              <p className="routine-feedback" role="status">
                已保存到下方的单次实战记录。
              </p>
            )}
          </div>
        )
      })()}

      <ReviewHistory item={item} activeRoute={orphaned ? null : routeIndex} routeDetached={orphaned} recentlySaved={recent} activeRound={historicalId} onSaved={onSaved}
        onReplay={viewRound} listRef={historyList} />
    </section>
  )
}

export function RoutineNoteCard({ item, state, setState, metadataEditing = false, onSaved }) {
  const { saveRoutine } = useRoutineStorage()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [savedTip, setSavedTip] = useState('')
  const mountedRef = useRef(true)
  const submittingRef = useRef(false)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  const savedNote = item.note ?? ''
  const dirty = isNoteDraftDirty(state)

  function startEdit() {
    if (metadataEditing) return
    setError('')
    setSavedTip('')
    setState(beginNoteEdit(item))
  }

  function requestCancel() {
    if (submittingRef.current) return
    setError('')
    setState(prev => requestCancelNoteEdit(reconcileNoteDraftWithItem(prev, item)))
  }

  async function saveWith({ forceOverwrite = false } = {}) {
    if (submittingRef.current) return
    if (state.draft.length > 1000) {
      setError('套路笔记最多 1000 字。')
      return
    }
    submittingRef.current = true
    setBusy(true)
    setError('')
    try {
      const payload = buildNoteSavePayload(item, state, { forceOverwrite })
      const saved = await saveRoutine(payload)
      if (!mountedRef.current) return
      onSaved(saved)
      setState(createNoteDraftState(saved))
      setSavedTip(payload.note ? '套路笔记已保存。' : '已清空套路笔记。')
    } catch (problem) {
      if (!mountedRef.current) return
      setError(problem?.message || '保存笔记失败，请重试。')
    } finally {
      submittingRef.current = false
      if (mountedRef.current) setBusy(false)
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
          <div className="nb-note-title-group">
            <h4>套路笔记</h4>
            <span>个人长期备忘 · 分享默认不带</span>
          </div>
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
          <p className="notebook-note-empty">可记录发球节奏、对阵特定对手的长期心得或关键提醒（与「实战」中的单次局后小结分开保存）。</p>
        )}
        {savedTip && <p className="routine-feedback" role="status">{savedTip}</p>}
      </section>
    )
  }

  return (
    <form className="routine-form notebook-note-card is-editing" onSubmit={submit}>
      <div className="notebook-note-head">
        <div className="nb-note-title-group">
          <h4>编辑套路笔记</h4>
          <span>个人长期备忘 · 仅自己可见</span>
        </div>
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
        placeholder="记录对阵某位对手的长期战术心得、旋转变化或实战注意事项…"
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
          <span>套路笔记尚未保存，确定放弃本次修改？</span>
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

export function RoutineMetadataForm({ item, base, onClose, onSaved }) {
  const { saveRoutine } = useRoutineStorage()
  const [titleValue, setTitleValue] = useState(() => base.title || '')
  const [statusValue, setStatusValue] = useState(() => base.status || 'practice')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const mountedRef = useRef(true)
  const submittingRef = useRef(false)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  const suggested = suggestRoutineTitle(base)

  async function submit(event) {
    event.preventDefault()
    if (submittingRef.current) return
    const title = titleValue.trim()
    if (!title) return setError('请填写套路名称。')
    if (title.length > MAX_ROUTINE_TITLE_LENGTH) return setError(`套路名称最多 ${MAX_ROUTINE_TITLE_LENGTH} 个字。`)
    submittingRef.current = true
    setBusy(true)
    setError('')
    try {
      const saved = await saveRoutine({ ...base, title, status: statusValue, note: item.note ?? '' })
      if (!mountedRef.current) return
      onSaved(saved)
      onClose()
    } catch (problem) {
      if (!mountedRef.current) return
      submittingRef.current = false
      setError(problem?.message || '保存修改失败，请重试。')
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
      <input name="title" value={titleValue} onChange={event => setTitleValue(event.target.value)} maxLength={60} required disabled={busy} autoFocus/>
    </label>
    <fieldset className="routine-status-field">
      <legend>状态</legend>
      <div className="routine-segments">
        {[['using', '在用'], ['practice', '想练']].map(([val, label]) => (
          <button key={val} type="button" disabled={busy} aria-pressed={statusValue === val} onClick={() => setStatusValue(val)}>{label}</button>
        ))}
      </div>
    </fieldset>
    {error && <p className="routine-error" role="alert">{error}</p>}
    <div className="routine-actions">
      <button type="button" className="routine-button" disabled={busy} onClick={onClose}>取消</button>
      <button type="submit" className="routine-button routine-primary" disabled={busy}>{busy ? '保存中…' : '保存修改'}</button>
    </div>
  </form>
}

function useNotebookPlayback(analysis, routeKey, onBoardChange) {
  const [playState, setPlayState] = useState({ key: null, frame: null })
  const boardChangeRef = useRef(onBoardChange)

  useEffect(() => {
    boardChangeRef.current = onBoardChange
  }, [onBoardChange])

  const canPlay = useMemo(
    () => Array.isArray(analysis) && analysis.length > 0 && analysis.every(ball => ball?.valid && ball.points?.length),
    [analysis],
  )

  const playing = playState.key === routeKey && canPlay
  const frame = playing ? playState.frame : null

  const stop = useCallback(() => {
    setPlayState(prev => (prev.key === null && prev.frame === null ? prev : { key: null, frame: null }))
  }, [])

  useEffect(() => {
    if (!playing) return
    const shots = analysis
    const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches

    if (reduced) {
      let stepIdx = 0
      boardChangeRef.current?.(0)
      const timer = window.setInterval(() => {
        stepIdx += 1
        if (stepIdx >= shots.length) {
          window.clearInterval(timer)
          setPlayState({ key: null, frame: null })
          return
        }
        boardChangeRef.current?.(stepIdx)
      }, 720)
      return () => window.clearInterval(timer)
    }

    const durations = shots.map(
      (item, i) => item.flightTime + (shots[i + 1]?.contactTime ?? item.follow?.states?.at(-1)?.t ?? 0.25),
    )
    let rafId = null
    let start = null
    let lastBoard = -1

    function tick(now) {
      start ??= now
      let t = (now - start) / 3200
      let i = 0
      while (i < durations.length && t > durations[i]) {
        t -= durations[i]
        i += 1
      }
      if (i >= shots.length) {
        setPlayState({ key: null, frame: null })
        return
      }
      if (i !== lastBoard) {
        lastBoard = i
        boardChangeRef.current?.(i)
      }
      const sample = sampleBallAt(shots[i], t, { clock: 'shot' })
      if (!sample) {
        setPlayState({ key: null, frame: null })
        return
      }
      setPlayState({ key: routeKey, frame: projectWorld(sample.p) })
      rafId = requestAnimationFrame(tick)
    }

    rafId = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(rafId)
  }, [playing, analysis, routeKey])

  const toggle = useCallback(() => {
    if (!canPlay) return
    setPlayState(prev => (prev.key === routeKey ? { key: null, frame: null } : { key: routeKey, frame: null }))
  }, [canPlay, routeKey])

  return { playing, frame, canPlay, stop, toggle }
}

export default function NotebookDetail({
  item,
  onMetadataSaved,
  cursor,
  setCursor,
  onEdit,
  onAction,
  onSaved,
  onUnsavedNoteChange,
  onUnsavedPracticeChange,
}) {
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
  const detailMountedRef = useRef(true)
  const reorderingRef = useRef(false)
  useEffect(() => {
    detailMountedRef.current = true
    return () => { detailMountedRef.current = false }
  }, [])
  const [noteDraft, setNoteDraft] = useState(() => createNoteDraftState(item))
  const [metadataBase, setMetadataBase] = useState(null)
  const [routeNavOpen, setRouteNavOpen] = useState(false)
  const [dirtySlots, setDirtySlots] = useState({})

  const effectiveNoteDraft = useMemo(() => reconcileNoteDraftWithItem(noteDraft, item), [noteDraft, item])
  const noteDirty = isNoteDraftDirty(effectiveNoteDraft)
  const practiceDirty = useMemo(() => Object.values(dirtySlots).some(Boolean), [dirtySlots])

  useEffect(() => {
    onUnsavedNoteChange?.(noteDirty)
    return () => onUnsavedNoteChange?.(false)
  }, [noteDirty, onUnsavedNoteChange])

  useEffect(() => {
    onUnsavedPracticeChange?.(practiceDirty)
    return () => onUnsavedPracticeChange?.(false)
  }, [practiceDirty, onUnsavedPracticeChange])

  const setSlotDirty = useCallback((slotId, isDirty) => {
    setDirtySlots(prev => {
      if (Boolean(prev[slotId]) === Boolean(isDirty)) return prev
      const next = { ...prev }
      if (isDirty) next[slotId] = true
      else delete next[slotId]
      return next
    })
  }, [])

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
  const analysis = useMemo(() => (match ? [] : getAnalysis(draft)), [draft, match])
  const tracks = useMemo(() => projectedTracks(analysis), [analysis])
  const step = Math.min(cursor.step, planned.length - 1)
  const rebound = useMemo(
    () => (match ? null : analysis[step]?.follow?.states?.map(state => projectWorld(state.p))),
    [analysis, step, match],
  )
  const serveBounce = !match && step === 0 && analysis[0]?.serviceBounce
    ? projectWorld(analysis[0].serviceBounce)
    : null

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
  const customEquip = useMemo(() => hasCustomEquipment(item), [item])

  const syncPlayBoard = useCallback((boardIndex) => {
    setCursor(previous => {
      if (!previous || previous.id !== item.id || previous.tab !== 'route' || previous.step === boardIndex) return previous
      return { ...previous, step: boardIndex }
    })
  }, [item.id, setCursor])

  const playback = useNotebookPlayback(analysis, `${item.id}:${route}:${match ? 'r' : 'p'}`, syncPlayBoard)

  function selectPlanStep(index) {
    playback.stop()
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
    if (tab !== 'route' || nextRoute !== route) playback.stop()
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
    if (reorderingRef.current) return
    const next = reorderRoutineSteps(item, routeIndex, direction)
    if (!next) return
    reorderingRef.current = true
    setReordering(true)
    setReorderError('')
    try {
      const saved = await saveRoutine({ ...item, steps: next.steps })
      if (!detailMountedRef.current) return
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
      if (!detailMountedRef.current) return
      setReorderError(problem?.message || '保存顺序失败，请重试。')
    } finally {
      reorderingRef.current = false
      if (detailMountedRef.current) setReordering(false)
    }
  }

  const activeRouteIndex = match ? practiceRoute : route
  const nextRouteIndex = routes.length > 1 ? (activeRouteIndex + 1) % routes.length : 0
  const showCollapsedRouteBar = routes.length > 1 && !missingRoute && !orphanEntry && !routeNavOpen
  const showFullRouteNav = (routes.length > 1 || missingRoute) && !showCollapsedRouteBar

  return (
    <section className="notebook-detail" aria-label="套路详情">
      <header className="notebook-title">
        <div className="nb-title-main">
          <small className="nb-detail-kicker">
            <span>{item.mode === 'serve' ? '我发球' : '我接发'}</span>
            <span>{item.category || '未分类'}</span>
            <span className={`nb-status-dot is-${item.status}`}>{item.status === 'using' ? '在用' : '想练'}</span>
          </small>
          <div className="nb-title-row">
            <h3>{headline.title}</h3>
            {!metadataBase && (
              <button
                type="button"
                className="nb-meta-edit-btn"
                aria-label="修改套路名称与状态"
                onClick={() => setMetadataBase(item)}
              >
                <Pencil size={14} aria-hidden="true"/>
                <span>改名</span>
              </button>
            )}
          </div>
          {(headline.serveText && headline.serveText !== headline.title || customEquip) && (
            <div className="notebook-subtitle">
              {headline.serveText && headline.serveText !== headline.title && <span>{headline.serveText}</span>}
              {customEquip && (
                <span className="nb-equip-echo">
                  我方 {playerEquipment(item, 'me')} · 对手 {playerEquipment(item, 'opponent')}
                </span>
              )}
            </div>
          )}
        </div>
      </header>

      {metadataBase && (
        <RoutineMetadataForm
          item={item}
          base={metadataBase}
          onClose={() => setMetadataBase(null)}
          onSaved={onMetadataSaved}
        />
      )}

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

      {showCollapsedRouteBar && currentRoute && (
        <div className="nb-route-bar" role="region" aria-label="当前查看线路">
          <div className="nb-route-bar-copy">
            <span className="current-route-badge">线路 {activeRouteIndex + 1}/{routes.length}</span>
            <strong>{currentRoute.summaryText}</strong>
          </div>
          <div className="nb-route-bar-actions">
            <button
              type="button"
              className="nb-route-bar-toggle"
              aria-label={`切换到下一条线路（线路 ${nextRouteIndex + 1}）`}
              onClick={() => choose(cursor.tab, nextRouteIndex, match ? 0 : Math.min(step, routes[nextRouteIndex].length - 1))}
            >
              <ArrowLeftRight size={14} aria-hidden="true"/>
              <span>换线</span>
            </button>
            <button
              type="button"
              className="nb-route-bar-toggle is-list"
              aria-expanded="false"
              onClick={() => setRouteNavOpen(true)}
            >
              <span>全部</span>
              <ChevronDown size={14} aria-hidden="true"/>
            </button>
          </div>
        </div>
      )}

      {showFullRouteNav && (
        <div className="nb-route-nav-wrap">
          {routes.length > 1 && !missingRoute && !orphanEntry && (
            <div className="nb-route-collapse-row">
              <button
                type="button"
                className="routine-text-button"
                onClick={() => setRouteNavOpen(false)}
              >
                收起线路列表 ↑
              </button>
            </div>
          )}
          <RouteGroupNav
            context={item}
            routes={routes}
            activeRoute={orphanEntry ? -1 : activeRouteIndex}
            onSelect={next => {
              choose(cursor.tab, next, match ? 0 : routes[next].length - 1)
              setRouteNavOpen(false)
            }}
            onReorder={reorderPlan}
            reordering={reordering}
            compact
            missingRoute={missingRoute}
          />
        </div>
      )}

      {reorderError && <p className="routine-error" role="alert">{reorderError}</p>}

      {!match && warning && <p className="routine-error" role="status">{warning} 可在「编辑套路」里调整。</p>}
      {!match && <div className="notebook-plan">
        <div className="notebook-plan-stage">
          <div
            className="notebook-plan-court"
            onClickCapture={event => {
              if (event.target.closest('.rally-display-switch')) playback.stop()
            }}
          >
            <SimulatorCourt key={`${item.id}:${route}`} draft={draft} resetKey={`${item.id}:${route}`} replayRef={replayRef}>
              <RallyCourt
                hands={item}
                shots={planned}
                active={step}
                origin={origin}
                tracks={tracks}
                rebound={rebound}
                bounce={serveBounce}
                playback={playback.frame}
                flightMargin
                showRates={showRates}
                onSelect={selectPlanStep}
                label={`第${step + 1}板 · ${planned[step].name} · ${zoneName(planned[step].zone)}`}
                footAction={playback.canPlay ? (
                  <button
                    type="button"
                    className="nb-play-btn"
                    aria-pressed={playback.playing}
                    aria-label={playback.playing ? '停止 2D 球路回放' : '回放当前线路 2D 球路'}
                    onClick={playback.toggle}
                  >
                    {playback.playing ? <Square size={12} fill="currentColor" aria-hidden="true"/> : <Play size={13} fill="currentColor" aria-hidden="true"/>}
                    <span>{playback.playing ? '停止' : '回放'}</span>
                  </button>
                ) : null}
              />
            </SimulatorCourt>
            <CourtActorLegend showActive showRates={showRates} compact />
          </div>

          <div className="notebook-plan-steps">
            <div className="nb-steps-head">
              <strong>逐板动作</strong>
              <small>点击板次对照球台</small>
            </div>
            <StrokeList
              shots={planned}
              mode={item.mode}
              active={step}
              onSelect={selectPlanStep}
              showRates={showRates}
            />
          </div>
        </div>

        {rated && (
          <RoutinePointEstimate
            key={route}
            mode={item.mode}
            shots={practiceShots(rated, planned, rated.shots)}
            title={item.title}
            context="latest"
            sourceMeta={<>
              {latestRound && <ReviewDate recordedAt={latestRound.recordedAt} />}
              {routes.length > 1 && `${latestRound ? ' · ' : ''}线路 ${route + 1}`}
            </>}
            sourceAction={latestRound ? (
              <button type="button" className="pr-source-action" onClick={() => {
                selectReplay(route, latestRound.id)
                choose('round', route, 0)
              }}>查看这次实战</button>
            ) : null}
          />
        )}

        <RoutineNoteCard
          key={item.id}
          item={item}
          state={effectiveNoteDraft}
          setState={setNoteDraft}
          metadataEditing={Boolean(metadataBase)}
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
            slotId={slotId}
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
            onSlotDirtyChange={setSlotDirty}
          />
        </div>
      ))}
    </section>
  )
}

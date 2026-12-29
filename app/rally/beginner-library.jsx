import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { ArrowLeft, ArrowRight, Bookmark, Check, ChevronDown, ChevronRight, MessageSquareText, Play, Settings2, Target } from 'lucide-react'
import { SERVES } from '../../lib/table-tennis/catalog.mjs'
import { secondLanding } from '../../lib/table-tennis/physics.mjs'
import { Modal } from '../routine-controls.jsx'
import { clipRebound, flightInsets, projectedTracks, rallyTimeline, replayPosition } from './court-projection.mjs'
import { RallyCourt, pointAtWorldLanding, projectWorld } from './rally-court.jsx'
import { actorAt } from './rally-domain.mjs'
import {
  describeLibrarySetup,
  getLibraryStepView,
  libraryServeCardCaption,
  shouldHandleLibraryArrowKey,
  stepLibraryCardIndex,
} from './beginner-library.mjs'
import './beginner-library.css'

const roleName = actor => actor === 'me' ? '我' : '对手'
const pathOf = states => states?.map(state => projectWorld(state.p))
const questions = {
  serve: ['先试一个发球', '对手会怎么接？', '下一板怎么打？'],
  receive: ['先选对手的发球', '你怎么接？', '对手会怎么打？', '你怎么回？'],
}
const actions = {
  serve: ['就发这球', '选这种接法', '看完整套路'],
  receive: ['选这个来球', '就这样接', '选这一板', '看完整套路'],
}

const FINE_POINTER_QUERY = '(hover: hover) and (pointer: fine)'
function subscribeFinePointer(callback) {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {}
  const mql = window.matchMedia(FINE_POINTER_QUERY)
  mql.addEventListener?.('change', callback)
  return () => mql.removeEventListener?.('change', callback)
}
function getFinePointerSnapshot() {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia(FINE_POINTER_QUERY).matches
}
function useIsFinePointer() {
  return useSyncExternalStore(subscribeFinePointer, getFinePointerSnapshot, () => false)
}

// Neighboring cards already carry their verified simulation. Never re-run selection while dragging.
function LibraryCardCourt({ draft, results, playback, overview = false }) {
  const activeIndex = results.length - 1
  const tracks = useMemo(() => projectedTracks(results), [results])
  const shots = results.map((ball, i) => {
    const actor = actorAt(draft, i)
    const receiver = actor === 'me' ? 'opponent' : 'me'
    return { actor, receiver, zone: ball.zone, point: pointAtWorldLanding(ball.landing, receiver, draft) }
  })
  const current = results[activeIndex]
  const rebound = overview ? secondLanding(current) : current.follow
  return (
    <div className="blib-court-wrap" aria-hidden="true">
      <RallyCourt
        hands={draft}
        shots={shots}
        active={overview ? -1 : activeIndex}
        origin={projectWorld(results[0].points[0].p)}
        tracks={tracks}
        rebound={pathOf(rebound?.states)}
        playback={playback}
        bounce={activeIndex === 0 && current.serviceBounce ? projectWorld(current.serviceBounce) : null}
        presentation="editor"
        overview={overview}
        labelSides={false}
        flightMargin
        fitTracks
      />
    </div>
  )
}

function useReplay(results, overview = false, active = true) {
  const [frame, setFrame] = useState(null)
  const animRef = useRef(null)
  // A card can stay mounted as a neighbour. Clear its old ball before it re-enters.
  if (!active && frame !== null) setFrame(null)
  useEffect(() => () => cancelAnimationFrame(animRef.current), [active])
  function replay() {
    const last = results.at(-1)
    const tail = (overview ? secondLanding(last) : last.follow)?.states ?? []
    const rawRebound = pathOf(tail)
    const rebound = clipRebound(rawRebound, flightInsets(projectedTracks(results), false)).points
    const frames = rallyTimeline(overview ? results : [last], tail, rebound)
    if (!frames.length || window.matchMedia('(prefers-reduced-motion:reduce)').matches) return
    const start = performance.now()
    const flightSeconds = frames.at(-1).t
    const duration = Math.max(900, flightSeconds * 1800)
    function tick(now) {
      const f = Math.min(1, (now - start) / duration)
      setFrame(f < 1 ? replayPosition(frames, f * flightSeconds) : null)
      if (f < 1) animRef.current = requestAnimationFrame(tick)
    }
    cancelAnimationFrame(animRef.current)
    animRef.current = requestAnimationFrame(tick)
  }
  return [frame, replay]
}

function Paddle() {
  return (
    <svg className="blib-paddle" aria-hidden="true" viewBox="0 0 100 100" fill="none" stroke="#102f29" strokeWidth="2.7" strokeLinejoin="round" strokeLinecap="round">
      <g transform="rotate(30 55 48)">
        <path d="M39 62Q24 55 24 34A30 29 0 0 1 84 34Q84 55 69 62L60 69L62 91Q54 96 46 91L48 69Z" fill="#102f29" transform="translate(3 2)"/>
        <path d="M39 62Q24 55 24 34A30 29 0 0 1 84 34Q84 55 69 62L60 69L62 91Q54 96 46 91L48 69Z" fill="#ffe2ac"/>
        <path d="M34 58Q24 49 24 34A30 29 0 0 1 84 34Q84 49 74 58Z" fill="var(--bat)"/>
        <path d="M33 31q2-11 12-15" stroke="#fff8dd" opacity=".56" strokeWidth="4"/>
        <path d="M49 66h10l2 25H47Z" fill="#102f29"/>
        <path d="M54 70v18" stroke="#ffe2ac"/>
      </g>
      <path d="m5 44 10-5M5 53l7-4M15 34l9-4"/>
      <circle cx="30" cy="39" r="12" fill="#18312c"/>
      <circle cx="29" cy="36" r="12" fill="#fffef5"/>
      <path d="M31 43q4-1 5-5" stroke="#bbbcb1" strokeWidth="2"/>
    </svg>
  )
}

function SetupEchoChip({ setupInfo, simplification, onOpenSettings }) {
  if (!setupInfo && !simplification) return null
  const ariaParts = [
    setupInfo?.ariaLabel,
    simplification?.detailNote,
    !setupInfo ? '点击查看或修改双方设置' : '',
  ].filter(Boolean)
  return (
    <div className="blib-setup-bar">
      <button
        type="button"
        className="blib-setup-chip"
        data-testid="blib-setup-badge"
        data-longox={setupInfo?.longPipsRestricted ? 'true' : undefined}
        data-simplified={simplification ? 'true' : undefined}
        aria-label={ariaParts.join(' ')}
        onClick={onOpenSettings}
      >
        <Settings2 size={13} aria-hidden="true" className="blib-setup-icon"/>
        <span className="blib-setup-parts">
          {setupInfo?.myPart && <span className="blib-setup-part">{setupInfo.myPart}</span>}
          {setupInfo?.opponentPart && <span className="blib-setup-part">{setupInfo.opponentPart}</span>}
          {setupInfo?.restrictionTag && (
            <span className="blib-setup-tag" data-testid="blib-longox-note">{setupInfo.restrictionTag}</span>
          )}
          {simplification && (
            <span className="blib-setup-note" data-testid="blib-simplified-note">{simplification.shortLabel}</span>
          )}
        </span>
        <ChevronDown size={13} aria-hidden="true" className="blib-setup-chevron"/>
      </button>
    </div>
  )
}

function Primary({ testId, onClick, disabled = false, children, icon = <ArrowRight/> }) {
  return <button type="button" className="blib-primary" data-testid={testId} disabled={disabled} onClick={onClick}>
    {children}<span aria-hidden="true">{icon}</span>
  </button>
}

function History({ state, onRewind }) {
  return <ol className="blib-summary-list" aria-label="已选线路明细">
    {state.selectedCards.map((card, i) => {
      const actor = actorAt(state.draft, i)
      return (
        <li key={i}>
          <button type="button" className="blib-summary-row" onClick={() => onRewind(i)}
            aria-label={`改选第${i + 1}板，${card.title}`}>
            <span data-actor={actor}>{i + 1}</span><small>{roleName(actor)}</small>
            <strong>{card.title}</strong><ChevronRight size={17} aria-hidden="true"/>
          </button>
        </li>
      )
    })}
  </ol>
}

function CompletionView({
  view,
  setupInfo,
  simplification,
  onOpenSettings,
  onRewind,
  onSave,
  onDiscard,
  onEditInWorkbench,
  savedRecord = null,
  onOpenSaved,
  saveBusy = false,
}) {
  const { state, previewDraft, previewResults, tutorialInfo } = view
  const [frame, replay] = useReplay(previewResults, true)
  const isSaved = Boolean(savedRecord?.id)
  const savedLabel = savedRecord?.title ? `已保存「${savedRecord.title}」` : '已保存到我的笔记'
  return (
    <section className="blib-complete" aria-label="完整套路卡" data-testid="blib-complete" data-saved={isSaved || undefined}>
      <div className="blib-complete-head">
        <h1>完整套路</h1>
        <button type="button" className="blib-replay-btn" onClick={replay}><Play size={17}/>回放球路</button>
      </div>
      <SetupEchoChip setupInfo={setupInfo} simplification={simplification} onOpenSettings={onOpenSettings}/>
      <div className="blib-complete-court">
        <LibraryCardCourt draft={previewDraft} results={previewResults} playback={frame} overview/>
      </div>
      <History state={state} onRewind={onRewind}/>
      {isSaved && (
        <div className="blib-saved-banner" role="status" aria-live="polite" data-testid="blib-saved-status">
          <span className="blib-saved-badge" aria-hidden="true"><Check size={14}/></span>
          <span className="blib-saved-text" title={savedLabel}>{savedLabel}</span>
        </div>
      )}
      {isSaved ? (
        <div className="blib-secondary-actions is-saved">
          <button type="button" data-testid="blib-view-saved-btn" onClick={() => onOpenSaved?.(savedRecord.id, 'route')}>查看套路</button>
          <button type="button" data-testid="blib-practice-saved-btn" onClick={() => onOpenSaved?.(savedRecord.id, 'round')}>记一次实战</button>
          <button type="button" data-testid="blib-edit-btn" onClick={() => onEditInWorkbench(null)}>继续自编</button>
        </div>
      ) : (
        <div className="blib-secondary-actions">
          <button type="button" data-testid="blib-discard-btn" onClick={onDiscard}>
            {tutorialInfo ? '不保存，结束教程' : '放弃重选'}
          </button>
          <button type="button" data-testid="blib-edit-btn" onClick={() => onEditInWorkbench(null)}>继续自编</button>
        </div>
      )}
      {isSaved ? (
        <Primary testId="blib-next-route-btn" onClick={onDiscard} icon={<ArrowRight/>}>
          再选一套
        </Primary>
      ) : (
        <Primary testId="blib-save-btn" onClick={onSave} disabled={saveBusy} icon={<Bookmark/>}>
          保存到我的笔记
        </Primary>
      )}
    </section>
  )
}

function Ticket({ view, card, offset, tone, onPick }) {
  const { state, previewResults, previewDraft, tutorialInfo } = view
  const active = offset === 0
  const results = active ? previewResults : [...previewResults.slice(0, state.step), card.outcome ?? card.simBall]
  const [frame, replay] = useReplay(results, false, active)
  const serve = card.kind === 'serve'
  const caption = serve
    ? libraryServeCardCaption(card, state.mode)
    : [roleName(actorAt(previewDraft, state.step)), card.effort].filter(Boolean).join(' · ')
  const name = serve ? card.cardHeading ?? card.spinLabel : card.name
  const showOrientation = Boolean(tutorialInfo?.active && state.step === 0 && active)
  return (
    <article className="blib-card" data-tone={tone} data-active={active} data-testid={active ? 'blib-active-card' : undefined}
      style={{ '--offset': offset, '--distance': Math.abs(offset) }}>
      <div className="blib-card-surface">
        <div className="blib-card-top">
          <span data-testid={active ? 'blib-card-caption' : undefined}>{caption}</span>
          <h2 data-long={name.length >= 8 || undefined} data-testid={active ? 'blib-card-title' : undefined}>{name}</h2>
          <Paddle/>
        </div>
        <div className="blib-middle" data-oriented={showOrientation || undefined}>
          {showOrientation && (
            <div className="blib-orientation-guide" data-testid="blib-orientation-guide" aria-hidden="true">
              <span className="is-me">我方（左）</span>
              <span className="is-opponent">对手（右）</span>
            </div>
          )}
          <LibraryCardCourt draft={previewDraft} results={results} playback={active ? frame : null}/>
        </div>
        <div className="blib-stub">
          <Target size={18}/>落点<strong>{card.zoneLabel}</strong>
          <span className="blib-play" aria-hidden="true"><Play size={17} fill="currentColor"/></span>
        </div>
      </div>
      <button type="button" className="blib-hit" tabIndex={active ? 0 : -1} draggable={false}
        aria-label={(active ? '回放' : '预览') + card.title} onClick={active ? replay : onPick}/>
    </article>
  )
}

function cardOffset(index, current, count) {
  const delta = index - current
  if (delta > count / 2) return delta - count
  if (delta < -count / 2) return delta + count
  return delta
}

function Deck({ view, onPreviewIndex, onConfirmCard, blocked = false }) {
  const { cards, previewIndex, activeCard } = view
  const count = cards.length
  const deckRef = useRef(null)
  const pointer = useRef(null)
  const blockClick = useRef(false)
  const blockClickTimer = useRef(null)
  const goRef = useRef(null)
  const atEdge = dx => count === 2 && (previewIndex === 0 ? dx > 0 : dx < 0)
  const go = delta => {
    const next = stepLibraryCardIndex(previewIndex, delta, count)
    if (next !== previewIndex) onPreviewIndex(next)
  }

  useEffect(() => {
    goRef.current = delta => {
      const next = stepLibraryCardIndex(previewIndex, delta, count)
      if (next !== previewIndex) onPreviewIndex(next)
    }
  }, [previewIndex, count, onPreviewIndex])

  function armBlockClick() {
    blockClick.current = true
    clearTimeout(blockClickTimer.current)
    blockClickTimer.current = setTimeout(() => { blockClick.current = false }, 240)
  }

  function releasePointer(deck, start) {
    if (start?.captured && deck?.hasPointerCapture?.(start.id)) {
      try { deck.releasePointerCapture(start.id) } catch { /* ignore synthetic capture state */ }
    }
    if (deck) {
      delete deck.dataset.dragging
      deck.style.removeProperty('--drag')
    }
    pointer.current = null
  }

  useEffect(() => {
    function onWindowBlur() {
      const start = pointer.current
      if (!start) return
      if (start.locked === 'x') armBlockClick()
      releasePointer(deckRef.current, start)
    }
    window.addEventListener('blur', onWindowBlur)
    return () => {
      window.removeEventListener('blur', onWindowBlur)
      clearTimeout(blockClickTimer.current)
    }
  }, [])

  useEffect(() => {
    if (count <= 1 || blocked) return
    function onWindowKeyDown(event) {
      if (!shouldHandleLibraryArrowKey(event, { count, blocked })) return
      event.preventDefault()
      if (event.target?.closest?.('.blib-hit')) {
        deckRef.current?.focus({ preventScroll: true })
      }
      goRef.current?.(event.key === 'ArrowLeft' ? -1 : 1)
    }
    window.addEventListener('keydown', onWindowKeyDown)
    return () => window.removeEventListener('keydown', onWindowKeyDown)
  }, [count, blocked])

  function handlePointerDown(event) {
    if (pointer.current) return
    clearTimeout(blockClickTimer.current)
    blockClick.current = false
    if (!event.isPrimary || event.button !== 0 || count < 2) return
    pointer.current = {
      id: event.pointerId,
      type: event.pointerType,
      x: event.clientX,
      y: event.clientY,
      locked: null,
      captured: false,
    }
  }

  function handlePointerMove(event) {
    const start = pointer.current
    if (!start || event.pointerId !== start.id) return
    const deck = deckRef.current
    if (start.type === 'mouse' && event.buttons === 0) {
      if (start.locked === 'x') armBlockClick()
      releasePointer(deck, start)
      return
    }
    const dx = event.clientX - start.x
    const dy = event.clientY - start.y
    if (start.locked === 'y') return
    if (!start.locked) {
      if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return
      if (start.type !== 'mouse' && Math.abs(dy) > Math.abs(dx) * 1.1) {
        start.locked = 'y'
        return
      }
      if (start.type === 'mouse' && Math.abs(dy) > Math.abs(dx) * 1.4 && Math.abs(dx) < 10) {
        return
      }
      if (Math.abs(dx) < 6) return
      start.locked = 'x'
      blockClick.current = true
      if (start.type !== 'touch') {
        try {
          deck?.setPointerCapture?.(event.pointerId)
          start.captured = true
        } catch {
          start.captured = false
        }
      }
    }
    if (!deck) return
    deck.dataset.dragging = 'true'
    const limit = Math.min(deck.clientWidth * .68, 300)
    const edge = atEdge(dx)
    deck.style.setProperty('--drag', Math.max(-limit, Math.min(limit, dx * (edge ? .16 : .86))) + 'px')
  }

  function handlePointerCancel(event) {
    const start = pointer.current
    if (!start || (event?.pointerId != null && event.pointerId !== start.id)) return
    if (start.locked === 'x') armBlockClick()
    releasePointer(deckRef.current, start)
  }

  function handleLostPointerCapture(event) {
    if (event.target !== deckRef.current) return
    handlePointerCancel(event)
  }

  function handlePointerUp(event) {
    const start = pointer.current
    if (!start || event.pointerId !== start.id) return
    const wasDraggingX = start.locked === 'x'
    const dx = event.clientX - start.x
    const dy = event.clientY - start.y
    releasePointer(deckRef.current, start)
    if (wasDraggingX) armBlockClick()
    if (!wasDraggingX) return
    if (Math.abs(dx) < 38 || Math.abs(dx) < Math.abs(dy) * 1.2) return
    if (atEdge(dx)) return
    go(dx < 0 ? 1 : -1)
  }

  function handleClickCapture(event) {
    if (!blockClick.current || !event.detail) return
    clearTimeout(blockClickTimer.current)
    blockClick.current = false
    event.preventDefault()
    event.stopPropagation()
  }

  function handleDeckKeyDown(event) {
    if (event.key === 'Enter' && event.target === deckRef.current) {
      event.preventDefault()
      onConfirmCard(activeCard)
    }
  }

  return <>
    <div className="blib-center" onKeyDown={handleDeckKeyDown}>
      <div className="blib-deck" role="region" aria-label="左右切换球卡" tabIndex={0} ref={deckRef}
        data-draggable={count > 1 ? 'true' : undefined}
        data-count={count}
        onDragStart={event => event.preventDefault()}
        onPointerDown={handlePointerDown} onPointerMove={handlePointerMove} onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel} onLostPointerCapture={handleLostPointerCapture}
        onClickCapture={handleClickCapture}>
        {cards.map((card, index) => {
          const offset = cardOffset(index, previewIndex, count)
          if (Math.abs(offset) > 1) return null
          return <Ticket key={card.id} view={view} card={card} tone={index} offset={offset}
            onPick={() => onPreviewIndex(index)}/>
        })}
      </div>
      <div aria-live="polite" className="blib-caption">
        <span className="blib-sr">{previewIndex + 1} / {count}，{activeCard.title}</span>
        {activeCard.tip && <p data-testid="blib-card-tip"><MessageSquareText size={17}/>{activeCard.tip}</p>}
      </div>
      {count > 1 ? <div className="blib-pager">
        <button type="button" className="blib-nav-arrow" aria-label="上一张卡片" disabled={count === 2 && !previewIndex} onClick={() => go(-1)}><ArrowLeft size={21}/></button>
        <div data-testid="blib-pill-strip" role="group" aria-label="切换预览">
          {cards.map((card, i) => <button key={card.id} type="button" aria-pressed={i === previewIndex}
            data-index={i} aria-label={card.title} onClick={() => onPreviewIndex(i)}><span/></button>)}
        </div>
        <span className="blib-pager-count" aria-hidden="true" data-testid="blib-pager-count">{previewIndex + 1}/{count}</span>
        <button type="button" className="blib-nav-arrow" aria-label="下一张卡片" disabled={count === 2 && previewIndex === 1} onClick={() => go(1)}><ArrowRight size={21}/></button>
      </div> : <p className="blib-single-note" data-testid="blib-single-note">当前仅 1 项推荐 · 点球卡可回放</p>}
    </div>
    <Primary testId="blib-confirm-btn" onClick={() => onConfirmCard(activeCard)}>
      {actions[view.state.mode][view.state.step]}
    </Primary>
  </>
}

export default function BeginnerLibrary({
  state, preferences, onSelectMode, onSelectFamily, onPreviewIndex, onConfirmCard,
  onRewindStep, onOpenSettings, onRestorePreferences, onSaveRoutine,
  onDiscardRoutine, onEditInWorkbench, savedRecord = null, onOpenSaved, saveBusy = false,
  defaultSimplification = null,
}) {
  const view = useMemo(() => getLibraryStepView(state, preferences), [state, preferences])
  const { state: safe, isDone, families, tutorialInfo, cards, activeCard, emptyKind, emptyReason } = view
  const { mode, step, family } = safe
  const previous = safe.selectedCards.at(-1)
  const [history, setHistory] = useState(false)
  const isFinePointer = useIsFinePointer()
  const setupInfo = useMemo(() => describeLibrarySetup(safe), [safe])
  const hasSetupEcho = Boolean(setupInfo || defaultSimplification)
  const deckKey = [mode, step, family, tutorialInfo?.total, safe.myHand, safe.hand, JSON.stringify(safe.rubbers)].join(':')
  const tutorialHint = cards.length <= 1
    ? '点球卡回放球路，确认后练下一板'
    : isFinePointer
      ? '左右拖动或按 ← → 切球，任选一球打完一套'
      : '左右滑动，任选一球打完一套'

  return (
    <div className="blib-shell" data-testid="beginner-library" data-has-setup={hasSetupEcho || undefined}>
      {isDone ? (
        <CompletionView view={view} setupInfo={setupInfo} simplification={defaultSimplification}
          onOpenSettings={onOpenSettings} onRewind={onRewindStep} onSave={onSaveRoutine}
          onDiscard={onDiscardRoutine} onEditInWorkbench={onEditInWorkbench}
          savedRecord={savedRecord} onOpenSaved={onOpenSaved} saveBusy={saveBusy}/>
      ) : (
        <section className="blib-step-section" data-step={step} aria-label={view.heading.title}>
          <header className="blib-intro">
            {step === 0 && !tutorialInfo ? <>
              <div className="blib-roles" role="group" aria-label="发球或接发">
                <button type="button" data-testid="mode-tab-serve" aria-pressed={mode === 'serve'} onClick={() => onSelectMode('serve')}>我发球</button>
                <button type="button" data-testid="mode-tab-receive" aria-pressed={mode === 'receive'} onClick={() => onSelectMode('receive')}>我接发</button>
              </div>
              <div className="blib-family-tabs" role="group" aria-label="发球手法分类"
                data-compact={families.length < 6 || undefined} data-testid="blib-family-tabs">
                {families.map(fam => <button type="button" key={fam} data-family={fam}
                  aria-pressed={family === fam} onClick={() => onSelectFamily(fam)}>{SERVES[fam].name}</button>)}
              </div>
              <SetupEchoChip setupInfo={setupInfo} simplification={defaultSimplification} onOpenSettings={onOpenSettings}/>
            </> : <>
              <h1>{questions[mode][step]}</h1>
              {step === 0 ? <p data-testid="blib-tutorial-hint">{tutorialHint}</p> :
                <button type="button" className="blib-previous" onClick={() => setHistory(true)} aria-haspopup="dialog">
                  上一板 · {previous?.title}<ChevronDown size={15}/>
                </button>}
              <SetupEchoChip setupInfo={setupInfo} simplification={defaultSimplification} onOpenSettings={onOpenSettings}/>
            </>}
          </header>
          {activeCard ? <Deck key={deckKey}
            view={view} onPreviewIndex={onPreviewIndex} onConfirmCard={onConfirmCard} blocked={history}/> :
            <div className="blib-empty" data-testid="blib-empty">
              <p role="status">{emptyReason || '当前设置下暂无推荐方案。'}</p>
              {emptyKind === 'preferencesFiltered' && onRestorePreferences &&
                <button type="button" onClick={onRestorePreferences}>恢复全部接法</button>}
              <button type="button" onClick={onOpenSettings}>调整双方设置</button>
              <button type="button" onClick={() => onEditInWorkbench(null)}>去自己编</button>
            </div>}
        </section>
      )}
      {history && <Modal title="回到哪一板改选？" close={() => setHistory(false)}>
        <History state={safe} onRewind={index => { setHistory(false); onRewindStep(index) }}/>
      </Modal>}
    </div>
  )
}

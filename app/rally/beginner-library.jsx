import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, Bookmark, Check, ChevronDown, ChevronRight, MessageSquareText, Play, Target } from 'lucide-react'
import { SERVES } from '../../lib/table-tennis/catalog.mjs'
import { secondLanding } from '../../lib/table-tennis/physics.mjs'
import { Modal } from '../routine-controls.jsx'
import { clipRebound, flightInsets } from './court-projection.mjs'
import { RallyCourt, pointAtWorldLanding, projectWorld } from './rally-court.jsx'
import { actorAt } from './rally-domain.mjs'
import { getLibraryStepView } from './beginner-library.mjs'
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

// Neighboring cards already carry their verified simulation. Never re-run selection while dragging.
function LibraryCardCourt({ draft, results, playback, overview = false }) {
  const activeIndex = results.length - 1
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
        tracks={results.map(ball => pathOf(ball.points))}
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
    const rawRebound = pathOf((overview ? secondLanding(last) : last.follow)?.states)
    const rebound = rawRebound?.length ? clipRebound(rawRebound, flightInsets(results.map(ball => pathOf(ball.points)), false)).points : []
    const points = [...(overview ? results : [last]).flatMap(ball => pathOf(ball.points)), ...rebound]
    const start = performance.now()
    const duration = Math.max(900, points.length * 9)
    function tick(now) {
      const f = Math.min(1, (now - start) / duration)
      setFrame(f < 1 ? points[Math.floor(f * points.length)] : null)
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

function Primary({ testId, onClick, disabled = false, children, icon = <ArrowRight/> }) {
  return <button type="button" className="blib-primary" data-testid={testId} disabled={disabled} onClick={onClick}>
    {children}<span aria-hidden="true">{icon}</span>
  </button>
}

function History({ state, onRewind }) {
  return <ol className="blib-summary-list" aria-label="已选线路明细">
    {state.selectedCards.map((card, i) => (
      <li key={i}>
        <button type="button" className="blib-summary-row" onClick={() => onRewind(i)}
          aria-label={`改选第${i + 1}板，${card.title}`}>
          <span>{i + 1}</span><small>{roleName(actorAt(state.draft, i))}</small>
          <strong>{card.title}</strong><ChevronRight size={17} aria-hidden="true"/>
        </button>
      </li>
    ))}
  </ol>
}

function CompletionView({
  view,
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
            {tutorialInfo ? '放弃并结束教程' : '放弃重选'}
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
  const { state, previewResults, previewDraft } = view
  const active = offset === 0
  const results = active ? previewResults : [...previewResults.slice(0, state.step), card.outcome ?? card.simBall]
  const [frame, replay] = useReplay(results, false, active)
  const serve = card.kind === 'serve'
  const caption = serve
    ? card.caption
    : [roleName(actorAt(previewDraft, state.step)), card.effort].filter(Boolean).join(' · ')
  const name = serve ? card.spinLabel : card.name
  return (
    <article className="blib-card" data-tone={tone} data-active={active} data-testid={active ? 'blib-active-card' : undefined}
      style={{ '--offset': offset, '--distance': Math.abs(offset) }}>
      <div className="blib-card-top">
        <span>{caption}</span>
        <h2 data-testid={active ? 'blib-card-title' : undefined}>{name}</h2>
        <Paddle/>
      </div>
      <div className="blib-middle">
        <LibraryCardCourt draft={previewDraft} results={results} playback={active ? frame : null}/>
      </div>
      <div className="blib-stub">
        <Target size={18}/>落点<strong>{card.zoneLabel}</strong>
        <span className="blib-play"><Play size={17} fill="currentColor"/></span>
      </div>
      <button type="button" className="blib-hit" tabIndex={active ? 0 : -1}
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

function Deck({ view, onPreviewIndex, onConfirmCard }) {
  const { cards, previewIndex, activeCard } = view
  const count = cards.length
  const deckRef = useRef(null)
  const pointer = useRef(null)
  const blockClick = useRef(false)
  const atEdge = dx => count === 2 && (previewIndex === 0 ? dx > 0 : dx < 0)
  const go = delta => onPreviewIndex((previewIndex + delta + count) % count)

  function handlePointerDown(event) {
    if (pointer.current) return
    blockClick.current = false
    if (event.pointerType === 'mouse') return
    if (!event.isPrimary || event.button !== 0 || count < 2) return
    pointer.current = { id: event.pointerId, x: event.clientX, y: event.clientY }
  }

  function handlePointerMove(event) {
    const start = pointer.current
    if (event.pointerId !== start?.id) return
    const dx = event.clientX - start.x
    if (Math.abs(dx) < 6 && !blockClick.current) return
    blockClick.current = true
    const deck = deckRef.current
    deck.dataset.dragging = 'true'
    const limit = Math.min(deck.clientWidth * .68, 300)
    const edge = atEdge(dx)
    deck.style.setProperty('--drag', Math.max(-limit, Math.min(limit, dx * (edge ? .16 : .86))) + 'px')
  }

  function handlePointerCancel(event) {
    if (event.pointerId !== pointer.current?.id) return
    pointer.current = null
    delete deckRef.current.dataset.dragging
    deckRef.current.style.removeProperty('--drag')
  }

  function handlePointerUp(event) {
    const start = pointer.current
    if (event.pointerId !== start?.id) return
    handlePointerCancel(event)
    const dx = event.clientX - start.x
    if (Math.abs(dx) < 38 || Math.abs(dx) < Math.abs(event.clientY - start.y) * 1.2) return
    blockClick.current = true
    if (atEdge(dx)) return
    go(dx < 0 ? 1 : -1)
  }

  function handleClickCapture(event) {
    if (!blockClick.current || !event.detail) return
    blockClick.current = false
    event.preventDefault()
    event.stopPropagation()
  }

  function handleKeys(event) {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault()
      if (count > 1) {
        if (event.target.closest('.blib-hit')) deckRef.current.focus({ preventScroll: true })
        go(event.key === 'ArrowLeft' ? -1 : 1)
      }
    } else if (event.key === 'Enter' && event.target === deckRef.current) {
      event.preventDefault()
      onConfirmCard(activeCard)
    }
  }

  return <>
    <div className="blib-center" onKeyDown={handleKeys}>
      <div className="blib-deck" role="region" aria-label="左右切换球卡" tabIndex={0} ref={deckRef}
        onPointerDown={handlePointerDown} onPointerMove={handlePointerMove} onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel} onClickCapture={handleClickCapture}>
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
      {count > 1 && <div className="blib-pager">
        <button type="button" className="blib-nav-arrow" aria-label="上一张卡片" disabled={count === 2 && !previewIndex} onClick={() => go(-1)}><ArrowLeft size={21}/></button>
        <div data-testid="blib-pill-strip" role="group" aria-label="切换预览">
          {cards.map((card, i) => <button key={card.id} type="button" aria-pressed={i === previewIndex}
            data-index={i} aria-label={card.title} onClick={() => onPreviewIndex(i)}><span/></button>)}
        </div>
        <button type="button" className="blib-nav-arrow" aria-label="下一张卡片" disabled={count === 2 && previewIndex === 1} onClick={() => go(1)}><ArrowRight size={21}/></button>
      </div>}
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
}) {
  const view = useMemo(() => getLibraryStepView(state, preferences), [state, preferences])
  const { state: safe, isDone, families, longPipsRestricted, tutorialInfo, activeCard, emptyKind, emptyReason } = view
  const { mode, step, family } = safe
  const previous = safe.selectedCards.at(-1)
  const [history, setHistory] = useState(false)
  const deckKey = [mode, step, family, tutorialInfo?.total, safe.myHand, safe.hand, JSON.stringify(safe.rubbers)].join(':')

  return (
    <div className="blib-shell" data-testid="beginner-library">
      {isDone ? (
        <CompletionView view={view} onRewind={onRewindStep} onSave={onSaveRoutine}
          onDiscard={onDiscardRoutine} onEditInWorkbench={onEditInWorkbench}
          savedRecord={savedRecord} onOpenSaved={onOpenSaved} saveBusy={saveBusy}/>
      ) : (
        <section className="blib-step-section" aria-label={view.heading.title}>
          <header className="blib-intro">
            {step === 0 && !tutorialInfo ? <>
              <div className="blib-roles" role="group" aria-label="发球或接发">
                <button type="button" data-testid="mode-tab-serve" aria-pressed={mode === 'serve'} onClick={() => onSelectMode('serve')}>我发球</button>
                <button type="button" data-testid="mode-tab-receive" aria-pressed={mode === 'receive'} onClick={() => onSelectMode('receive')}>我接发</button>
              </div>
              <div className="blib-family-tabs" role="group" aria-label="发球手法分类" data-testid="blib-family-tabs">
                {families.map(fam => <button type="button" key={fam} data-family={fam}
                  aria-pressed={family === fam} onClick={() => onSelectFamily(fam)}>{SERVES[fam].name}</button>)}
                {longPipsRestricted && <button type="button" data-testid="blib-longox-note" onClick={onOpenSettings}>对手长胶 · 8 球 <ChevronDown size={14}/></button>}
              </div>
            </> : <>
              <h1>{questions[mode][step]}</h1>
              {step === 0 ? <p>左右滑动，任选一球打完一套</p> :
                <button type="button" className="blib-previous" onClick={() => setHistory(true)} aria-haspopup="dialog">
                  上一板 · {previous?.title}<ChevronDown size={15}/>
                </button>}
            </>}
          </header>
          {activeCard ? <Deck key={deckKey}
            view={view} onPreviewIndex={onPreviewIndex} onConfirmCard={onConfirmCard}/> :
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

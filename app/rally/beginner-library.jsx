import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft,
  ArrowRight,
  Bookmark,
  Check,
  ChevronLeft,
  ChevronRight,
  PenLine,
  Play,
  RotateCcw,
  Settings2,
  Sparkles,
  X,
} from 'lucide-react'
import { SERVES, handName, playerHand, shotName, zoneName } from '../../lib/table-tennis/catalog.mjs'
import { RUBBERS, rubberFor } from '../../lib/table-tennis/rubbers.mjs'
import { secondLanding } from '../../lib/table-tennis/physics.mjs'
import { clipRebound, flightInsets } from './court-projection.mjs'
import { RallyCourt, pointAtWorldLanding, projectWorld } from './rally-court.jsx'
import { draftOrigin, draftShots } from './rally-diagram.jsx'
import { actorAt } from './rally-domain.mjs'
import { getLibraryStepView } from './beginner-library.mjs'
import './beginner-library.css'

const roleName = actor => actor === 'me' ? '我方' : '对手'
const rubberShort = id => RUBBERS[id]?.shortName ?? RUBBERS[id]?.name ?? id

function rubberSummary(hands, actor) {
  const fh = rubberFor(hands, actor, 'fh')
  const bh = rubberFor(hands, actor, 'bh')
  if (fh === 'inverted' && bh === 'inverted') return '双反'
  return `${rubberShort(fh)}/${rubberShort(bh)}`
}

const pathOf = states => states?.map(state => projectWorld(state.p))

function LibraryCardCourt({ draft, results, activeIndex, playback = null, overview = false }) {
  const shots = useMemo(() => {
    const raw = draftShots(draft).slice(0, activeIndex + 1)
    return raw.map((shot, i) => {
      const ball = results[i]
      if (!ball?.valid || !ball.landing) return shot
      return {
        ...shot,
        point: pointAtWorldLanding(ball.landing, shot.receiver, draft),
        zone: ball.zone,
        approx: false,
      }
    })
  }, [draft, results, activeIndex])

  const tracks = useMemo(() => results.slice(0, activeIndex + 1).map(ball => pathOf(ball?.points)), [results, activeIndex])
  const currentBall = results[activeIndex]
  const rebound = useMemo(() => {
    if (overview) {
      const next = currentBall?.valid ? secondLanding(currentBall) : null
      return pathOf(next?.states)
    }
    return pathOf(currentBall?.follow?.states)
  }, [currentBall, overview])
  const serveBounce = activeIndex === 0 && results[0]?.serviceBounce ? projectWorld(results[0].serviceBounce) : null

  return (
    <div className="blib-court-wrap" aria-hidden="true">
      <RallyCourt
        hands={draft}
        shots={shots}
        active={overview ? -1 : activeIndex}
        origin={draftOrigin(draft)}
        tracks={tracks}
        rebound={rebound}
        playback={playback}
        bounce={serveBounce}
        presentation="editor"
        overview={overview}
        labelSides={false}
        flightMargin
      />
    </div>
  )
}

function StepBreadcrumb({ state, totalSteps, onRewind }) {
  const isDone = state.step === 'done'
  const activeNum = isDone ? totalSteps : state.step
  const labels = state.mode === 'serve'
    ? ['我的发球', '对手接发', '我的第三板']
    : ['对手发球', '我的接发', '对手第三板', '我的第四板']

  return (
    <nav className="blib-trail" aria-label="套路步骤与回退">
      {Array.from({ length: totalSteps }, (_, idx) => {
        const picked = state.selectedCards[idx]
        const done = idx < activeNum
        const current = !isDone && idx === state.step
        const chipText = picked
          ? (picked.kind === 'serve' ? `${picked.shortTitle}·${picked.zoneLabel}` : `${picked.name}·${picked.zoneLabel}`)
          : labels[idx]
        return (
          <Fragment key={idx}>
            {idx > 0 && <ChevronRight size={13} className="blib-trail-sep" aria-hidden="true"/>}
            <button
              type="button"
              className="blib-trail-step"
              data-state={current ? 'active' : done ? 'done' : 'pending'}
              aria-current={current ? 'step' : undefined}
              disabled={!done}
              onClick={() => done && onRewind(idx)}
              title={done ? `回到第 ${idx + 1} 步改选` : labels[idx]}
            >
              <span className="blib-trail-num">
                {done ? <Check size={11} aria-hidden="true"/> : idx + 1}
              </span>
              <span className="blib-trail-text">{chipText}</span>
            </button>
          </Fragment>
        )
      })}
    </nav>
  )
}

function CompletionView({
  view,
  onRewind,
  onSave,
  onDiscard,
  onEditInWorkbench,
  isSaved,
}) {
  const { state, previewDraft, previewResults, tutorialInfo } = view
  const [frame, setFrame] = useState(null)
  const animRef = useRef(null)

  useEffect(() => () => cancelAnimationFrame(animRef.current), [])

  const replay = useCallback(() => {
    const tracks = previewResults.map(ball => pathOf(ball?.points))
    const last = previewResults.at(-1)
    const next = last?.valid ? secondLanding(last) : null
    const rawRebound = pathOf(next?.states)
    const rebound = rawRebound?.length
      ? clipRebound(rawRebound, flightInsets([], false)).points
      : null
    const points = [...tracks.flatMap(t => t || []), ...(rebound || [])]
    if (!points.length) return
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return
    const start = performance.now()
    const duration = Math.max(1200, points.length * 9)
    function tick(now) {
      const f = Math.min(1, (now - start) / duration)
      setFrame(f < 1 ? points[Math.floor(f * points.length)] : null)
      if (f < 1) animRef.current = requestAnimationFrame(tick)
    }
    cancelAnimationFrame(animRef.current)
    animRef.current = requestAnimationFrame(tick)
  }, [previewResults])

  const lastIndex = Math.max(0, previewDraft.steps.length - 1)
  const discardLabel = tutorialInfo?.active ? '放弃，进入套路库' : '放弃重选'

  return (
    <section className="blib-complete" aria-label="完整套路卡" data-testid="blib-complete">
      <div className="blib-complete-head">
        <div>
          <span className="blib-step-badge is-done">已完成</span>
          <h1 className="blib-heading">{view.heading.title}</h1>
        </div>
        <button
          type="button"
          className="rally-button blib-replay-btn"
          onClick={replay}
          disabled={!previewResults.some(b => b?.points?.length)}
        >
          <Play size={15} aria-hidden="true"/>
          <span>回放球路</span>
        </button>
      </div>

      <div className="blib-complete-body">
        <div className="blib-complete-court">
          <LibraryCardCourt
            draft={previewDraft}
            results={previewResults}
            activeIndex={lastIndex}
            playback={frame}
            overview
          />
        </div>

        <div className="blib-complete-summary">
          <ol className="blib-summary-list" aria-label="已选线路明细">
            {previewDraft.steps.map((shot, idx) => {
              const card = state.selectedCards[idx]
              const actor = actorAt(previewDraft, idx)
              const label = card
                ? card.title
                : `${shotName(shot, actor, previewDraft)} → ${zoneName(shot.zone)}`
              return (
                <li key={idx}>
                  <button
                    type="button"
                    className="blib-summary-row"
                    onClick={() => onRewind(idx)}
                  >
                    <span className="blib-summary-num" data-actor={actor}>{idx + 1}</span>
                    <span className="blib-summary-copy">
                      <strong>{label}</strong>
                      <small>{roleName(actor)} · 点此改选第 {idx + 1} 板</small>
                      {card?.tip && <span className="blib-summary-tip">{card.tip}</span>}
                    </span>
                    <ChevronRight size={15} className="blib-summary-chevron" aria-hidden="true"/>
                  </button>
                </li>
              )
            })}
          </ol>

          <div className="blib-complete-actions">
            <button
              type="button"
              className="rally-button primary blib-primary-cta"
              data-testid="blib-save-btn"
              onClick={onSave}
            >
              <Bookmark size={16} aria-hidden="true"/>
              <span>{isSaved ? '再次保存到我的笔记' : '保存到我的笔记'}</span>
            </button>
            <div className="blib-secondary-actions">
              <button
                type="button"
                className="rally-button"
                data-testid="blib-edit-btn"
                onClick={onEditInWorkbench}
              >
                <PenLine size={15} aria-hidden="true"/>
                <span>继续自编</span>
              </button>
              <button
                type="button"
                className="rally-button"
                data-testid="blib-discard-btn"
                onClick={onDiscard}
              >
                <RotateCcw size={15} aria-hidden="true"/>
                <span>{discardLabel}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </section>
  )
}

export default function BeginnerLibrary({
  state,
  preferences,
  onSelectFamily,
  onPreviewIndex,
  onConfirmCard,
  onRewindStep,
  onOpenSettings,
  onRestorePreferences,
  onSaveRoutine,
  onDiscardRoutine,
  onEditInWorkbench,
  onSkipTutorial,
  isSaved = false,
}) {
  const view = useMemo(() => getLibraryStepView(state, preferences), [state, preferences])
  const {
    state: safeState,
    totalSteps,
    isDone,
    families,
    longPipsRestricted,
    tutorialInfo,
    heading,
    cards,
    previewIndex,
    activeCard,
    previewDraft,
    previewResults,
    emptyKind,
    emptyReason,
  } = view

  const pointerStartRef = useRef(null)
  const suppressClickRef = useRef(false)
  const suppressTimerRef = useRef(null)
  const deckRef = useRef(null)

  useEffect(() => () => clearTimeout(suppressTimerRef.current), [])

  const stepIndex = isDone ? totalSteps - 1 : safeState.step
  const canPrev = !isDone && previewIndex > 0
  const canNext = !isDone && previewIndex < cards.length - 1

  const goPrev = useCallback(() => {
    if (canPrev) onPreviewIndex(previewIndex - 1)
  }, [canPrev, onPreviewIndex, previewIndex])

  const goNext = useCallback(() => {
    if (canNext) onPreviewIndex(previewIndex + 1)
  }, [canNext, onPreviewIndex, previewIndex])

  // Keyboard navigation for swipe deck (Left/Right preview, Enter confirm)
  const handleDeckKeyDown = useCallback(event => {
    if (isDone || !cards.length) return
    if (event.key === 'ArrowLeft') {
      event.preventDefault()
      goPrev()
    } else if (event.key === 'ArrowRight') {
      event.preventDefault()
      goNext()
    } else if (event.key === 'Enter' && event.target === deckRef.current) {
      event.preventDefault()
      if (activeCard) onConfirmCard(activeCard)
    }
  }, [isDone, cards.length, goPrev, goNext, activeCard, onConfirmCard])

  // Touch / pen swipe handlers on card stage (never hijacks mouse text selection or double-fires child buttons)
  const handlePointerDown = useCallback(event => {
    if (event.pointerType === 'mouse') return
    if (pointerStartRef.current !== null) return
    clearTimeout(suppressTimerRef.current)
    suppressClickRef.current = false
    pointerStartRef.current = { id: event.pointerId, x: event.clientX, y: event.clientY }
  }, [])

  const handlePointerUp = useCallback(event => {
    const start = pointerStartRef.current
    if (!start || start.id !== event.pointerId) return
    pointerStartRef.current = null
    const dx = event.clientX - start.x
    const dy = event.clientY - start.y
    if (Math.abs(dx) >= 42 && Math.abs(dx) > Math.abs(dy) * 1.2) {
      suppressClickRef.current = true
      clearTimeout(suppressTimerRef.current)
      suppressTimerRef.current = setTimeout(() => { suppressClickRef.current = false }, 400)
      if (dx < 0) goNext()
      else goPrev()
    }
  }, [goNext, goPrev])

  const handlePointerCancel = useCallback(event => {
    if (pointerStartRef.current && pointerStartRef.current.id === event.pointerId) {
      pointerStartRef.current = null
    }
  }, [])

  const handleClickCapture = useCallback(event => {
    if (!suppressClickRef.current) return
    suppressClickRef.current = false
    clearTimeout(suppressTimerRef.current)
    event.preventDefault()
    event.stopPropagation()
  }, [])

  // Precompute neighbor peek card labels for wide screens (windowed, no unnecessary SVG mount)
  const prevCard = canPrev ? cards[previewIndex - 1] : null
  const nextCard = canNext ? cards[previewIndex + 1] : null

  const confirmButtonLabel = useMemo(() => {
    if (!activeCard) return '选定'
    if (safeState.step === 0) {
      return safeState.mode === 'serve' ? '选这板发球，看对手接发' : '选对方发球，看我怎么接'
    }
    if (safeState.step === totalSteps - 1) return '选定并查看完整套路'
    return '选这一板，进入下一步'
  }, [activeCard, safeState.step, safeState.mode, totalSteps])

  return (
    <div className="blib-shell" data-testid="beginner-library">
      {tutorialInfo?.active && (
        <div className="blib-tutorial-banner" role="region" aria-label="新手实操教程" data-testid="blib-tutorial-banner">
          <div className="blib-tutorial-copy">
            <span className="blib-tutorial-tag">
              <Sparkles size={13} aria-hidden="true"/>
              实操教程 · {tutorialInfo.total} 选 1
            </span>
            <span className="blib-tutorial-desc">
              任选 1 组典型球路走完体验，保存或放弃即进入套路库
            </span>
          </div>
          <button
            type="button"
            className="blib-tutorial-skip"
            data-testid="blib-tutorial-skip"
            onClick={onSkipTutorial}
          >
            <span>跳过教程</span>
            <X size={14} aria-hidden="true"/>
          </button>
        </div>
      )}

      <div className="blib-meta-bar">
        <div className="blib-players" aria-label="双方持拍手与胶皮">
          {['me', 'opponent'].map(actor => (
            <button
              key={actor}
              type="button"
              className="blib-player-chip"
              data-actor={actor}
              data-testid={`blib-player-${actor}`}
              onClick={onOpenSettings}
            >
              <strong>{roleName(actor)}</strong>
              <span>{handName(playerHand(actor, view.state))} · {rubberSummary(view.state, actor)}</span>
            </button>
          ))}
        </div>
        <button type="button" className="blib-settings-link" onClick={onOpenSettings}>
          <Settings2 size={14} aria-hidden="true"/>
          <span>调手别/胶皮</span>
        </button>
      </div>

      {longPipsRestricted && (
        <p className="blib-longox-note" role="status" data-testid="blib-longox-note">
          对手含长胶，已聚焦转不转与奔球（8 球），避开复杂侧旋变化。
        </p>
      )}

      <StepBreadcrumb state={view.state} totalSteps={totalSteps} onRewind={onRewindStep}/>

      {isDone ? (
        <CompletionView
          view={view}
          onRewind={onRewindStep}
          onSave={onSaveRoutine}
          onDiscard={onDiscardRoutine}
          onEditInWorkbench={() => onEditInWorkbench(null)}
          isSaved={isSaved}
        />
      ) : (
        <section className="blib-step-section" aria-label={`第 ${safeState.step + 1} 步：${heading.title}`}>
          <header className="blib-step-head">
            <div className="blib-step-title-row">
              <span className="blib-step-badge">0{safeState.step + 1} / 0{totalSteps}</span>
              <h1 className="blib-heading">{heading.title}</h1>
            </div>
            <p className="blib-prompt">{heading.prompt}</p>
          </header>

          {safeState.step === 0 && !tutorialInfo?.active && (
            <div className="blib-family-tabs" role="tablist" aria-label="发球手法分类" data-testid="blib-family-tabs">
              {families.map(fam => {
                const selected = fam === safeState.family
                return (
                  <button
                    key={fam}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    data-family={fam}
                    className="blib-family-tab"
                    onClick={() => onSelectFamily(fam)}
                  >
                    {SERVES[fam].name}
                  </button>
                )
              })}
            </div>
          )}

          {!cards.length ? (
            <div className="blib-empty" role="status" data-testid="blib-empty">
              <p className="blib-empty-title">{emptyReason || '当前设置下暂无新手推荐方案。'}</p>
              <div className="blib-empty-actions">
                {emptyKind === 'preferencesFiltered' && onRestorePreferences && (
                  <button type="button" className="rally-button primary" onClick={onRestorePreferences}>
                    恢复全部接法
                  </button>
                )}
                {safeState.step > 0 && (
                  <button type="button" className="rally-button" onClick={() => onRewindStep(safeState.step - 1)}>
                    <ArrowLeft size={14} aria-hidden="true"/>返回上一步
                  </button>
                )}
                <button type="button" className="rally-button" onClick={onOpenSettings}>
                  <Settings2 size={14} aria-hidden="true"/>调整双方设置
                </button>
                <button type="button" className="rally-button" onClick={() => onEditInWorkbench(null)}>
                  <PenLine size={14} aria-hidden="true"/>去自己编
                </button>
              </div>
            </div>
          ) : (
            <>
              <div
                ref={deckRef}
                className="blib-deck"
                tabIndex={0}
                role="region"
                aria-roledescription="滑动卡片"
                aria-label={`${heading.title}候选，第 ${previewIndex + 1} 张，共 ${cards.length} 张`}
                onKeyDown={handleDeckKeyDown}
                onPointerDown={handlePointerDown}
                onPointerUp={handlePointerUp}
                onPointerCancel={handlePointerCancel}
                onClickCapture={handleClickCapture}
              >
                {cards.length > 1 && (
                  <button
                    type="button"
                    className="blib-nav-arrow is-prev"
                    aria-label="上一张卡片"
                    disabled={!canPrev}
                    onClick={goPrev}
                  >
                    <ChevronLeft size={20} aria-hidden="true"/>
                  </button>
                )}

                {prevCard && (
                  <button
                    type="button"
                    className="blib-peek is-prev"
                    tabIndex={-1}
                    aria-label={`预览上一张：${prevCard.title}`}
                    onClick={goPrev}
                  >
                    <strong>{prevCard.name}</strong>
                    <span>{prevCard.zoneLabel}</span>
                  </button>
                )}

                <article
                  className="blib-card"
                  data-testid="blib-active-card"
                  aria-live="polite"
                >
                  <LibraryCardCourt
                    draft={previewDraft}
                    results={previewResults}
                    activeIndex={stepIndex}
                  />
                  <div className="blib-card-info">
                    <div className="blib-card-top">
                      <h2 className="blib-card-title" data-testid="blib-card-title">{activeCard.title}</h2>
                      <div className="blib-card-badges">
                        {activeCard.effort && <span className="blib-effort-tag">{activeCard.effort}</span>}
                        {cards.length > 1 && (
                          <span className="blib-card-counter">{previewIndex + 1} / {cards.length}</span>
                        )}
                      </div>
                    </div>
                    {activeCard.tip && (
                      <p className="blib-coach-tip" data-testid="blib-card-tip">{activeCard.tip}</p>
                    )}
                  </div>
                </article>

                {nextCard && (
                  <button
                    type="button"
                    className="blib-peek is-next"
                    tabIndex={-1}
                    aria-label={`预览下一张：${nextCard.title}`}
                    onClick={goNext}
                  >
                    <strong>{nextCard.name}</strong>
                    <span>{nextCard.zoneLabel}</span>
                  </button>
                )}

                {cards.length > 1 && (
                  <button
                    type="button"
                    className="blib-nav-arrow is-next"
                    aria-label="下一张卡片"
                    disabled={!canNext}
                    onClick={goNext}
                  >
                    <ChevronRight size={20} aria-hidden="true"/>
                  </button>
                )}
              </div>

              {cards.length > 1 && (
                <div className="blib-pill-strip" role="group" aria-label="快速切换预览卡片" data-testid="blib-pill-strip">
                  {cards.map((card, idx) => (
                    <button
                      key={card.id}
                      type="button"
                      className="blib-choice-pill"
                      aria-pressed={idx === previewIndex}
                      data-index={idx}
                      onClick={() => onPreviewIndex(idx)}
                    >
                      <span className="blib-choice-pill-idx">{idx + 1}</span>
                      <span className="blib-choice-pill-text">
                        {card.kind === 'serve'
                          ? (tutorialInfo?.active
                              ? `${card.family === 'plain' ? card.spinLabel : `${card.familyName}${card.spinLabel}`}·${card.zoneLabel}`
                              : `${card.spinLabel}·${card.zoneLabel}`)
                          : card.title}
                      </span>
                    </button>
                  ))}
                </div>
              )}

              <div className="blib-action-bar">
                {safeState.step > 0 && (
                  <button
                    type="button"
                    className="rally-button blib-back-btn"
                    data-testid="blib-back-btn"
                    onClick={() => onRewindStep(safeState.step - 1)}
                  >
                    <ArrowLeft size={15} aria-hidden="true"/>
                    <span>上一步</span>
                  </button>
                )}
                <button
                  type="button"
                  className="rally-button primary blib-confirm-btn"
                  data-testid="blib-confirm-btn"
                  onClick={() => onConfirmCard(activeCard)}
                >
                  <span>{confirmButtonLabel}</span>
                  <ArrowRight size={16} aria-hidden="true"/>
                </button>
              </div>

              <div className="blib-foot-handoff">
                <button
                  type="button"
                  className="rally-link-button"
                  data-testid="blib-handoff-link"
                  onClick={() => onEditInWorkbench(activeCard)}
                >
                  都不是？去自己编自定义调整
                </button>
              </div>
            </>
          )}
        </section>
      )}
    </div>
  )
}

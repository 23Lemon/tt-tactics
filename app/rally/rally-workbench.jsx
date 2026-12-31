import SimulatorCourt from './simulator-court.jsx'
import { ServeSlider } from './serve-slider.jsx'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { AlertCircle, ArrowDown, ArrowLeft, ArrowLeftRight, ArrowRight, ArrowUp, Bookmark, BookOpen, Route, Check, ChevronRight, ChevronDown, ChevronUp, Compass, Info, Library, MoreHorizontal, PlayCircle, Plus, RotateCcw, Settings2, SlidersHorizontal, X } from 'lucide-react'
import { contactSetbackCm, storedServeDistance, DEFAULT_POSITION, MAX_ROUTINE_STEPS, MAX_SERVE_ROUTES, SERVE_DISTANCE, SERVE_POSITION_LIMITS, STROKE_GROUPS, matchesStroke, handName, playerHand, servePositionName, serveSpinName, shotName, strokeFace, strokeFitsRubber, zoneName } from '../../lib/table-tennis/catalog.mjs'
import { RUBBERS, rubberFor } from '../../lib/table-tennis/rubbers.mjs'
import { describeServeDisplay, shotDisplayName } from '../../lib/table-tennis/serve-display.mjs'
import { emptySuggestionReason, optionsFor } from '../../lib/table-tennis/tactics.mjs'
import { availableReceiveGroups, checkedReceiveGroups, noReceiveGroups } from '../../lib/table-tennis/repertoire.mjs'
import { extractMyDefaults, formatMyDefaultsSummary, mergeDefaultRubbersForMe, sameMyDefaults } from '../../lib/table-tennis/preferences.mjs'
import { Modal, RouteSummary } from '../routine-controls.jsx'
import { FlightReview, StartingCourt, WorkbenchLanding } from './rally-diagram.jsx'
import RouteGroupNav from './route-group-nav.jsx'
import { usePreferences } from '../use-preferences.js'
import { PACES, SERVES, STRENGTHS, STROKES, actorAt, addFinalShot, addIncomingBranch, addResponseRoute, addRoute, appendStep, applySteps, boardCount, buildRoutineSteps, canVisit, cancelFinalShot, checkRoutes, chooseStroke, createDraft, describeCurrentRoute, finalShotRoutes, focusedStep, fromRoutine, getAnalysis, getIdeas, getShotExplanation, getStatus, getSuggestions, goTo, groupRoutineRoutes, hasUnsavedWork, manualChoices, matchesSuggestedRoute, sameStrokeFace, moveLanding, previewFinalShot, removeLastStep, removeRouteAt, reorderRouteInGroup, routeCountSummary, routeMinimum, routeTails, setHands, setRubber, switchRoute, titleAt, updateServe } from './rally-domain.mjs'
import { ExamplesModal } from './onboarding-guide.jsx'
import RoutineManager from './routine-manager.jsx'
import { RoutineStorage } from './routine-storage-context.js'
import { draftModes } from './draft-storage.mjs'
import { DefaultNotebookSwitch } from './default-notebook-switch.jsx'
import {
  createDefaultNotebookPreference,
  createLibrarySessionStore,
  createTourCompletedPreference,
  createTourSeenPreference,
  createViewModePreference,
  hasStartupPriorityUrl,
  resolveInitialViewMode,
  shouldAutoOpenNotebookOnStartup,
} from './startup-preference.mjs'
import { createRoutineId } from './routine-id.mjs'
import { BEGINNER_RUBBER_OPTIONS } from '../../lib/table-tennis/beginner-serves.mjs'
import BeginnerLibrary from './beginner-library.jsx'
import {
  advanceLibraryTutorial,
  applyMyDefaultsToLibraryState,
  classifyLibraryHandoffConflict,
  clearLibrarySavedRecord,
  confirmLibraryCard,
  createLibraryState,
  describeBeginnerRubberSimplification,
  getLibraryStepView,
  libraryRouteSignature,
  libraryStepCount,
  markLibraryRouteSaved,
  prepareLibrarySaveAttempt,
  reconcileLibrarySavedRecord,
  resetLibraryRoute,
  restoreLibraryState,
  rewindLibraryStep,
  selectLibraryFamily,
  selectLibraryMode,
  serializeLibrarySession,
  setLibraryPreview,
  skipLibraryTutorial,
  startLibraryTutorial,
  toEditorHandoffDraft,
  updateLibraryHands,
  updateLibraryRubber,
} from './beginner-library.mjs'
import { SpotlightTour } from './spotlight-tour.jsx'
import {
  advanceEditorTour,
  autoAdvanceEditorTour,
  createEditorTourState,
} from './spotlight-tour.mjs'
import './rally.css'
import {
  EditorAdjust,
  EditorLandingHeading,
  EditorNav,
  EditorServeIcon,
  EditorTitle,
  EditorWhy,
  ZoneMark,
  editorCaption,
} from './editor-chrome.jsx'
import {
  EditorBatBadge,
  EditorFacts,
  EditorLinePicker,
  EditorLineSummary,
  EditorReady,
  EditorScore,
  IncomingLine,
} from './editor-board.jsx'
import { routeDifference } from './editor-coordinates.mjs'
import { EditorCompare } from './editor-compare.jsx'
import { EditorDetails, focusAppliedChoice, useEditorLayout } from './editor-layout.jsx'
import './rally-editor.css'

const roleName = actor => actor === 'me' ? '我方' : '对手'
const EMPTY_GROUPS = []
const BOARD_NAMES = '一二三四五六七八'
const hasDraftWork = draft => Boolean(draft.saved || draft.steps.length || draft.setup.family)
const rubberName = id => RUBBERS[id].shortName ?? RUBBERS[id].name

function rubberPairSummary(draft, actor) {
  const fh = rubberFor(draft, actor, 'fh')
  const bh = rubberFor(draft, actor, 'bh')
  if (fh === 'inverted' && bh === 'inverted') return '双反'
  return `${rubberName(fh)}/${rubberName(bh)}`
}

function Segments({ values, value, onChange, label }) {
  return <div className="rally-segments" role="group" aria-label={label}>
    {Object.entries(values).map(([key, name]) => (
      <button type="button" key={key} aria-pressed={key === value} onClick={() => onChange(key)}>{name}</button>
    ))}
  </div>
}

function CourtPlayersBar({ draft, onOpenSettings, tourId }) {
  return <div className="rally-court-players" aria-label="双方持拍手与胶皮" data-tour={tourId}>
    {['me', 'opponent'].map(actor => (
      <button key={actor} type="button" className="rally-player-chip" data-actor={actor} onClick={onOpenSettings}>
        <EditorBatBadge actor={actor}/>
        <strong>{roleName(actor)} <em>{handName(playerHand(actor, draft))}</em></strong>
        <span className="editor-surface">
          {rubberPairSummary(draft, actor).split('/').map((part, n) => <i key={n}>{n ? ' / ' : null}{part}</i>)}
        </span>
      </button>
    ))}
  </div>
}

function OverflowMenu({
  switchingExample = false,
  inLibrary = false,
  inPractice = false,
  libraryStep = 0,
  onHandoff,
  entry,
  hasSteps,
  onGuide,
  onExamples,
  onIdeas,
  onCourt,
  onPlayers,
  onNew,
  onAbout,
  defaultNotebook,
  defaultNotebookError,
  onToggleDefaultNotebook,
}) {
  const [open, setOpen] = useState(false)
  const container = useRef(null)
  useEffect(() => {
    if (!open) return
    container.current.querySelector('[role="menuitem"], [role="switch"]')?.focus({ preventScroll: true })
    function onPointerDown(event) {
      if (container.current && !container.current.contains(event.target)) setOpen(false)
    }
    function onKeyDown(event) {
      if (event.key === 'Escape') {
        setOpen(false)
        container.current.querySelector('button').focus({ preventScroll: true })
      }
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  function run(action) {
    container.current.querySelector('button').focus({ preventScroll: true })
    setOpen(false)
    action()
  }

  return <div className="rally-overflow" ref={container}>
    <button type="button" className="rally-icon-button" aria-label="更多操作" aria-expanded={open} onClick={() => setOpen(v => !v)}>
      <MoreHorizontal size={18} aria-hidden="true"/>
    </button>
    {open && <div className="rally-overflow-menu" role="menu">
      {!(inLibrary && inPractice && libraryStep === 0) && (
        <button type="button" role="menuitem" onClick={() => run(onGuide)}>
          <BookOpen size={15} aria-hidden="true"/>
          {inLibrary ? (inPractice ? '重选教程发球' : '重做实操教程') : '新手教程'}
        </button>
      )}
      <button type="button" role="menuitem" onClick={() => run(onExamples)}><PlayCircle size={15} aria-hidden="true"/>{switchingExample ? '换个示例' : '示例套路'}</button>
      {inLibrary && <button type="button" role="menuitem" onClick={() => run(onHandoff)}><Route size={15} aria-hidden="true"/>{libraryStep === 0 ? '用当前发球自编' : '继续自编'}</button>}
      {!inLibrary && !entry && <button type="button" role="menuitem" onClick={() => run(onIdeas)}><Compass size={15} aria-hidden="true"/>推荐开局</button>}
      {!inLibrary && !entry && hasSteps && <button type="button" role="menuitem" onClick={() => run(onCourt)}><Route size={15} aria-hidden="true"/>球路详情</button>}
      <button type="button" role="menuitem" onClick={() => run(onPlayers)}><Settings2 size={15} aria-hidden="true"/>双方设置</button>
      {!inLibrary && !entry && <button type="button" role="menuitem" onClick={() => run(onNew)}><Plus size={15} aria-hidden="true"/>新建套路</button>}
      <button type="button" role="menuitem" onClick={() => run(onAbout)}><Info size={15} aria-hidden="true"/>关于推荐</button>
      <div className="rally-overflow-sep" role="separator"/>
      <DefaultNotebookSwitch
        checked={defaultNotebook}
        error={defaultNotebookError}
        onToggle={onToggleDefaultNotebook}
        className="rally-overflow-switch"
      />
    </div>}
  </div>
}

function AddServeRoute({ draft, count, onAdd }) {
  const index = count - 2
  return <button type="button" className="rally-link-button" onClick={onAdd}>＋ {index === 1 ? (draft.mode === 'receive' ? '新增我方接发' : '新增对手接发') : `新增${titleAt(draft, index)}分支`}</button>
}

function playLabel(shot, actor, draft) {
  const name = shotDisplayName(shot, actor, draft)
  const target = zoneName(shot.zone)
  if (!target) return name
  return shot.family ? name + ' · ' + target : name + ' → ' + target
}

function LandingExtras({ records, onOpenNotebook, onOpenRoutine, onOpenGuide }) {
  const recent = records.slice(0, 3)
  return <>
    <div className="rally-landing-tools" role="region" aria-label="新手引导">
      <button type="button" className="rally-landing-tool" onClick={onOpenGuide}>
        <BookOpen size={15} aria-hidden="true"/>
        <span>新手教程</span>
      </button>
    </div>
    {recent.length > 0 && (
      <section className="rally-landing-section" aria-label="最近套路">
        <div className="rally-landing-section-head">
          <h2>最近套路</h2>
          <button type="button" className="rally-link-button" onClick={onOpenNotebook}>查看全部（{records.length}）</button>
        </div>
        <div className="rally-recent-list">
          {recent.map(item => {
            const summary = routeCountSummary(item.steps, item.mode)
            const openingText = item.mode === 'receive'
              ? `接${shotDisplayName(item.steps[0], actorAt(item, 0), item)}${zoneName(item.steps[0].zone)}`
              : `${shotDisplayName(item.steps[0], actorAt(item, 0), item)}发${zoneName(item.steps[0].zone)}`
            return <div key={item.id} className="rally-recent-row">
              <button type="button" className="rally-recent-open" onClick={() => onOpenRoutine(item.id, 'route')}>
                <strong>{item.title}</strong>
                <span>{item.mode === 'serve' ? '我发球' : '我接发'} · {openingText} · {summary.label}</span>
              </button>
              <button type="button" className="rally-recent-practice" onClick={() => onOpenRoutine(item.id, 'round')}>记实战</button>
            </div>
          })}
        </div>
      </section>
    )}
  </>
}

function IdeasDialog({ draft, ideas, close, onPick, onTechnique }) {
  return <Modal title="推荐开局" close={close} wide>
    <div className="rally-ideas">
      {draft.steps[1] && <label>比较接发落点 <select defaultValue="" onChange={event => onTechnique(event.target.value || undefined)}>
        <option value="">比较不同手法</option>
        <option value={draft.steps[1].tech}>固定{STROKES[draft.steps[1].tech].name}，换落点</option>
      </select></label>}
      {[['openers', '试试这些开局'], ['branches', '同一发球的接发线路']].map(([key, title]) => <section key={key}>
        <h3>{title}</h3>
        {ideas?.[key]?.length ? ideas[key].map((idea, index) => <article className="rally-idea" key={index}>
          <div className="rally-idea-heading">
            <div>
              <strong>{playLabel(idea.steps[0], actorAt(draft, 0), draft)}</strong>
              <small>{idea.steps.slice(1).map((shot, i) => (shotName(shot, actorAt(draft, i + 1), draft) + '到' + zoneName(shot.zone))).join(' → ')}</small>
            </div>
          </div>
          <details><summary>查看详情</summary>
            <RouteSummary mode={draft.mode} hands={draft} steps={idea.steps}/>
            <p>{idea.reason}</p>
          </details>
          <button type="button" className="rally-button" onClick={() => onPick(idea.steps)}>查看线路<ArrowRight size={14}/></button>
        </article>) : <p className="rally-muted">这组设置下没有其他推荐了。</p>}
      </section>)}
    </div>
  </Modal>
}

function ServeEditor({ draft, onChange, part, setPart, setPreview, outcome, settingsOpen, onSettingsToggle, adjustUndo }) {
  const setup = draft.setup
  const expanded = part || (!setup.family ? 'family' : !setup.spin ? 'spin' : null)
  const server = actorAt(draft, 0)
  const changedSettings = [
    setup.position !== DEFAULT_POSITION && servePositionName(setup.position),
    setup.distance !== SERVE_DISTANCE.default && `端线后 ${contactSetbackCm(setup.distance)} cm`,
    setup.face === 'fh' && '正面发球',
    setup.spin !== 'dead' && setup.strength !== 'medium' && `${STRENGTHS[setup.strength]}旋转`,
  ].filter(Boolean).join(' · ')
  const group = (key, title, options) => <div className="rally-field" key={key} data-field={key}>
    <button className="rally-field-toggle" type="button" aria-expanded={expanded === key} onClick={() => setPart(expanded === key ? null : key)}>
      <span>{title}</span>
      <strong>{key === 'family' ? SERVES[setup.family]?.name || '请选择' : setup.spin ? serveSpinName(setup, server, draft) : '请选择'}</strong>
      {expanded === key ? <ChevronUp size={15} aria-hidden="true"/> : <ChevronDown size={15} aria-hidden="true"/>}
    </button>
    <div className={`rally-pick-list${key === 'family' ? ' rally-serve-picker' : ''}`}>{options.map(([value, label]) => (
      <button key={value} type="button" aria-pressed={setup[key] === value} onClick={event => {
        const byKeyboard = event.detail === 0
        const scope = event.currentTarget.closest('.rally-workspace')
        onChange({ [key]: value })
        setPart(key === 'family' ? 'spin' : null)
        if (byKeyboard) requestAnimationFrame(() => {
          const target = key === 'family' ? '[data-field=spin] button[aria-pressed]' : '.tt-aim'
          scope?.querySelector(target)?.focus({ preventScroll: key === 'spin' })
        })
      }}>
        <EditorServeIcon type={key} name={value} label={label} hand={playerHand(server, draft)}/>
        <span>{label}</span>
        {setup[key] === value && <Check size={14} aria-hidden="true"/>}
      </button>
    ))}</div>
  </div>
  const serveInfo = setup.family && setup.spin && outcome?.valid
    ? describeServeDisplay(setup, server, draft, { outcome })
    : null
  return <>
    {settingsOpen && <p className="editor-adjust-name">
      {adjustUndo || <>{SERVES[setup.family]?.name} {setup.spin && serveSpinName(setup, server, draft)}{changedSettings && ` · ${changedSettings}`}</>}
    </p>}
    {group('family', '发球手法', Object.entries(SERVES).map(([key, value]) => [key, value.name]))}
    {setup.family && <div className="editor-rotation"><strong>旋转</strong></div>}
    {setup.family && group('spin', '旋转', SERVES[setup.family].spins.map(spin => [spin, serveSpinName({ ...setup, spin }, server, draft)]))}
    {setup.family && !settingsOpen && changedSettings && <p className="rally-inline-message">{changedSettings}</p>}
    {serveInfo?.editorNote && <p className="rally-inline-message">{serveInfo.editorNote}</p>}
    {setup.family === 'topspin' && outcome?.valid && outcome.short &&
      <p className="rally-inline-message">当前发球二跳台内。练奔球可把落点移向端线，保持球速。</p>}
    {setup.family && <details open={settingsOpen} className="rally-disclosure rally-serve-settings" onToggle={event => onSettingsToggle?.(event.currentTarget.open)}><summary>
      <Settings2 size={15} aria-hidden="true"/>
      <span><strong>发球设置</strong>{changedSettings && <small>{changedSettings}</small>}</span>
      <ChevronDown size={15} className="rally-serve-settings-chevron" aria-hidden="true"/>
    </summary><div className="rally-advanced-fields">
      {setup.family === 'backhand' && <label>发球触球面<select value={setup.face || 'bh'} onChange={event => onChange({ face: event.target.value })}>
        <option value="bh">反手胶面</option><option value="fh">正面胶皮（如传统直拍反手发球）</option>
      </select></label>}
      <label>球速<select aria-label="发球球速" value={setup.pace} onChange={event => onChange({ pace: event.target.value })}>{Object.entries(PACES).map(([key, name]) => <option key={key} value={key}>{name}</option>)}</select></label>
      {setup.spin !== 'dead' && <label>旋转强度<select aria-label="旋转强度" value={setup.strength} onChange={event => onChange({ strength: event.target.value })}>{Object.entries(STRENGTHS).map(([key, name]) => <option key={key} value={key}>{name}</option>)}</select></label>}
      <ServeSlider label="发球横向站位" description={`横向站位 · ${servePositionName(setup.position)}`}
        {...SERVE_POSITION_LIMITS} step={0.01} home={DEFAULT_POSITION} setPreview={setPreview}
        value={Math.min(setup.position, SERVE_POSITION_LIMITS.max)} onChange={position => onChange({ position })} />
      <ServeSlider label="触球点距端线的水平距离" description={`触球点 · 端线后 ${contactSetbackCm(setup.distance)} cm`}
        min={contactSetbackCm(SERVE_DISTANCE.min)} max={contactSetbackCm(SERVE_DISTANCE.max)} step={1}
        home={contactSetbackCm(SERVE_DISTANCE.default)} setPreview={setPreview}
        value={contactSetbackCm(setup.distance)} onChange={cm => onChange({ distance: storedServeDistance(cm) })} />
    </div></details>}
  </>
}

function SelectedRoutes({ routes, active, draft, onChoose, onRemove, onReorder }) {
  const [menu, setMenu] = useState(null)
  const actor = actorAt(draft, draft.active)
  const label = item => playLabel(item.shot, actor, draft)
  const showPriority = routes.length > 1
  const eligibleRoutes = routes.map(item => item.route)
  const primaryGroupRoute = useMemo(() => {
    if (!draft.steps[0] || !routes.length) return -1
    const allRoutes = routeTails(draft).map(tail => [draft.steps[0], ...tail])
    const groups = groupRoutineRoutes(draft, allRoutes)
    const group = groups.find(g => g.items.some(entry => entry.routeIndex === routes[0].route))
    return group?.items[0]?.routeIndex ?? -1
  }, [draft, routes])
  return <section className="rally-selected-routes" aria-label="已选应对方案">
    <div className="rally-selected-routes-head">
      <h2 className="rally-route-heading">已选方案（{routes.length}）</h2>
      {showPriority && onReorder && <small>按个人偏好排序</small>}
    </div>
    {routes.map((item, idx) => {
      const current = item.route === active
      const isPrimary = showPriority && item.route === primaryGroupRoute
      return <div key={item.route} className="rally-option-row" data-current={current}>
        <button type="button" className="rally-option" aria-current={current || undefined}
          onClick={() => onChoose({ tech: item.shot.tech }, item.route)}>
          <span className="rally-option-headline">
            {showPriority && <span className="route-plan-rank" data-primary={isPrimary ? 'true' : undefined}>{idx + 1}</span>}
            <strong>{label(item)}</strong>
            {isPrimary && <span className="route-plan-tag is-primary">首选</span>}
            {current && <span className="rally-state-pill is-editing">编辑中</span>}
          </span>
        </button>
        {showPriority && onReorder && <div className="rally-selected-priority">
          <button type="button" className="route-plan-icon-btn" aria-label={`提高优先级：${label(item)}`} title="提高优先级"
            disabled={idx === 0} onClick={() => onReorder(item.route, 'up', eligibleRoutes)}><ArrowUp size={15} aria-hidden="true"/></button>
          <button type="button" className="route-plan-icon-btn" aria-label={`降低优先级：${label(item)}`} title="降低优先级"
            disabled={idx === routes.length - 1} onClick={() => onReorder(item.route, 'down', eligibleRoutes)}><ArrowDown size={15} aria-hidden="true"/></button>
        </div>}
        <button type="button" className="rally-route-menu" aria-label={`管理方案：${label(item)}`}
          aria-haspopup="dialog" onClick={() => setMenu(item)}><MoreHorizontal size={19}/></button>
      </div>
    })}
    {menu && <Modal title="管理方案" close={() => setMenu(null)}>
      <p>{label(menu)}</p>
      <div className="rally-route-actions">
        <button type="button" className="rally-button" onClick={() => setMenu(null)}>取消</button>
        <button type="button" className="rally-button" onClick={() => {
          setMenu(null)
          onRemove(menu.route)
        }}>移除方案</button>
      </div>
    </Modal>}
  </section>
}

function DecisionEditor({ draft, baseDraft, retimedStep, panelHeading, results, options, onChoose, onCustom, onRestore, finalRoutes, onRemove, onReorder, aiming, preferences }) {
  const incoming = results[draft.active - 1]
  const shot = draft.steps[draft.active]
  const actor = actorAt(draft, draft.active)
  const [more, setMore] = useState(false)
  const expandReceive = draft.mode === 'receive' && draft.active === 1 && incoming?.valid && options.length <= 3
  const suggestions = useMemo(() => more && expandReceive
    ? optionsFor(incoming, draft, preferences, { expanded: true }) : options,
  [more, expandReceive, incoming, draft, preferences, options])
  const observations = suggestions[0]?.observationSummary
  const selected = suggestions.find(option => sameStrokeFace(shot, option))
  const exactRoute = !retimedStep && matchesSuggestedRoute(shot, selected)
  const syncedExplanation = useMemo(() => shot ? getShotExplanation(draft, draft.active, results) : null, [draft, results, shot])
  const candidates = finalRoutes
    ? suggestions.filter(option => !finalRoutes.some(item => sameStrokeFace(item.shot, option)))
    : suggestions
  const rows = candidates.filter((option, index) => more || index < 3 || selected === option)
  if (aiming && !rows.some(option => sameStrokeFace(shot, option))) rows.unshift(shot)

  const showWhy = shot && syncedExplanation && <EditorWhy selected={exactRoute ? selected : null} syncedExplanation={syncedExplanation} shot={shot} draft={draft} results={results}/>
  const selectedRoutes = finalRoutes?.length > 0 && <SelectedRoutes routes={finalRoutes} active={aiming ? null : draft.routeIndex}
    draft={draft} onChoose={onChoose} onRemove={onRemove} onReorder={!aiming ? onReorder : undefined}/>

  return <>
    {panelHeading(<EditorCompare draft={baseDraft} currentDraft={draft} current={shot} choices={candidates} last={Boolean(finalRoutes)} results={results} onChoose={onChoose}/>)}
    <IncomingLine draft={draft} results={results}/>
    {selectedRoutes && <EditorReady draft={draft} results={results} finalRoutes={finalRoutes} aiming={aiming} showWhy={showWhy}>{selectedRoutes}</EditorReady>}
    {shot && !selected && !finalRoutes && <div className="editor-custom">{playLabel(shot, actor, draft)}{showWhy}</div>}
    <div className="rally-decisions" role="group" aria-label={`${roleName(actor)}第${draft.active + 1}板接法`}>
      {rows.map(option => {
        const picking = aiming && sameStrokeFace(shot, option)
        const chosen = !finalRoutes && sameStrokeFace(shot, option) ? shot : null
        const retry = chosen && retimedStep
        const display = picking ? shot : chosen || option
        const edited = (picking || chosen) && !exactRoute
        const title = edited ? shotName(display, actor, draft) : display.label || STROKES[option.tech].name
        const target = zoneName(display.zone)
        return <div key={option.tech + (option.face ?? '')} className="rally-option-row" data-current={Boolean(chosen)} data-preview={picking || undefined}>
          <button type="button" className="rally-option" aria-pressed={Boolean(chosen || picking)}
            onClick={() => { if (!picking) onChoose(retry || chosen || option) }}>
            <ZoneMark draft={draft} display={display}/>
            <span className="rally-option-copy">
              <span className="rally-option-headline">
                <strong>{title}</strong>
              </span>
              <span className="rally-option-meta">
                <span className="editor-target">{target}</span>
                {retry ? <span className="rally-tag rally-conditional">重选时机</span>
                  : option.effort && <span className="rally-tag">{option.effort}</span>}
                {!edited && option.priority && <span className="rally-tag rally-priority">{actor === 'me' ? '优先考虑' : '优先预判'}</span>}
                {!edited && !option.priority && option.tied && <span className="rally-tag">{actor === 'me' ? '并列可选' : '实战次数并列'}</span>}
                {(edited ? syncedExplanation?.conditional : option.conditional) && <span className="rally-tag rally-conditional">有条件</span>}
                {!edited && option.observedCount > 0 && <span className="rally-tag">实战 {option.observedCount}/{option.observationTotal} 次{option.observedTechCount > option.observedCount ? `（同动作 ${option.observedTechCount}/${option.observationTotal}）` : ''}</span>}
              </span>
            </span>
            {chosen || picking
              ? <span className="editor-pin" aria-hidden="true"><Check size={12}/></span>
              : finalRoutes
                ? <span className="rally-preview-label">预览<ChevronRight size={16} aria-hidden="true"/></span>
                : <span className="rally-selection" aria-hidden="true"/>}
          </button>
          {(chosen || picking) && showWhy}
        </div>
      })}
    </div>
    {observations?.total > 0 && <details className="rally-disclosure">
      <summary>这 {observations.total} 次接发怎么统计？</summary>
      <p>{observations.scopeNote}{observations.attributionNote}{observations.smallSample && observations.sampleSizeNote}</p>
    </details>}
    {finalRoutes && !rows.length && suggestions.length > 0 && <p className="rally-inline-message">推荐的线路都加好了，也可以自己选接法。</p>}
    {onRestore ? <div className="rally-inline-message">尚未勾选对手常用解法。<button type="button" className="rally-button" onClick={onRestore}>恢复全选</button></div> : !suggestions.length && <p className="rally-inline-message">{emptySuggestionReason(incoming, draft, preferences)}</p>}
    <div className="rally-choice-tools">
      {(candidates.length > 3 || expandReceive) && <button type="button" onClick={() => setMore(!more)} aria-expanded={more}>{more ? '收起建议' : '更多建议'}</button>}
      <button type="button" onClick={() => onCustom(false)}><Plus size={16} aria-hidden="true"/>自选技术</button>
      {rubberFor(draft, actor, 'fh') !== rubberFor(draft, actor, 'bh') &&
        <button type="button" onClick={() => onCustom(true)}>倒板选技术</button>}
    </div>
    {!more && <EditorDetails draft={draft} results={results} explanation={syncedExplanation} preview={aiming}/>}
    {more && expandReceive && suggestions.length <= options.length && suggestions.length > 0 && <p className="rally-inline-message">这个落点没有其他推荐接法，换个落点试试。</p>}
  </>
}

function CustomTechnique({ draft, results, retimedStep, close, choose, startTwiddled, finalBoard }) {
  const existing = draft.steps[draft.active]
  const [query, setQuery] = useState(''), [all, setAll] = useState(false), [tech, setTech] = useState(existing?.tech || ''), [label, setLabel] = useState(existing?.label || '')
  const [twiddle, setTwiddle] = useState(startTwiddled || Boolean(existing?.face && existing.face !== strokeFace(existing.tech)))
  const actor = actorAt(draft, draft.active)
  const hasMixedRubbers = rubberFor(draft, actor, 'fh') !== rubberFor(draft, actor, 'bh')
  const faceFor = useCallback(id => twiddle && hasMixedRubbers
    ? (strokeFace(id) === 'fh' ? 'bh' : 'fh') : undefined, [twiddle, hasMixedRubbers])
  const assessments = useMemo(() => manualChoices(draft, draft.active, results, twiddle && hasMixedRubbers),
    [results, draft, twiddle, hasMixedRubbers])
  const include = id => (all || (strokeFitsRubber(id, actor, draft, faceFor(id)) && assessments[id].allowed)) && matchesStroke(id, query)
  const selection = { tech, label, face: faceFor(tech) }
  const retry = sameStrokeFace(selection, retimedStep)
  const applyLabel = retry ? (finalBoard ? '预览新时机' : '重选触球时机') : (finalBoard ? '预览球路' : '选用这板')
  const empty = !STROKE_GROUPS.some(group => group.strokes.some(include))
  const unavailable = empty && !all && STROKE_GROUPS.some(group => group.strokes.some(id => matchesStroke(id, query)))
  return <Modal title="自选技术" close={close} wide>
    <div className="rally-custom-form"><input type="search" placeholder="搜索技术，如抢冲、快撕、侧兜" aria-label="搜索技术" value={query} onChange={event => setQuery(event.target.value)} />
      {hasMixedRubbers && <label className="rally-check"><input type="checkbox" checked={twiddle} onChange={event => setTwiddle(event.target.checked)} />倒板用另一面胶皮（正手 {RUBBERS[rubberFor(draft, actor, 'fh')].name} ／ 反手 {RUBBERS[rubberFor(draft, actor, 'bh')].name}）</label>}
      <label className="rally-check"><input type="checkbox" checked={all} onChange={event => setAll(event.target.checked)} />显示不适用的技术和原因</label>
      <div className="rally-technique-list" tabIndex={0} aria-label="自选技术目录">
        {empty && <div className="editor-no-match" role="status">
          <p>{unavailable ? '当前来球或胶皮不适合这些技术。' : '没有找到这个名称。试试“侧剌”或“快撕”。'}</p>
          {unavailable && <button type="button" onClick={() => setAll(true)}>查看不适用的原因</button>}
          {query && <button type="button" onClick={() => setQuery('')}>清空搜索</button>}
        </div>}
        {STROKE_GROUPS.map(group => {
          const items = group.strokes.filter(include)
          return items.length ? <section key={group.name}><h3>{group.name}</h3>{items.map(id => {
            const surfaces = ['颗粒胶起板', '机会球击打'].includes(group.name)
              ? STROKES[id].rubbers?.map(rubberName).join('/') : ''
            return <button key={id} type="button" disabled={!assessments[id].allowed} aria-pressed={tech === id} onClick={() => { setTech(id); setLabel(id === existing?.tech ? existing.label || '' : '') }}>
              <strong>{STROKES[id].name}{surfaces && ' · ' + surfaces}</strong>
              <small>{tech === id ? assessments[id].hint : assessments[id].summary}</small>
              {tech === id && <span className="rally-selection rally-technique-selected" aria-hidden="true"/>}
            </button>
          })}</section> : null
        })}
      </div>
      {tech && include(tech) && <><label>自定义叫法（选填）<input value={label} aria-label="自定义叫法" maxLength={28} onChange={event => setLabel(event.target.value)} /></label><button className="rally-button primary" type="button" disabled={!assessments[tech]?.allowed} onClick={() => choose(retry ? { ...retimedStep, label } : selection)}>{applyLabel}</button></>}
    </div>
  </Modal>
}

function applyMyDefaultsToDraft(draft, myDefaults) {
  const nextRubbers = mergeDefaultRubbersForMe(draft.rubbers, myDefaults.rubbers) ?? draft.rubbers
  if (draft.myHand === myDefaults.myHand &&
    (draft.rubbers?.me?.fh ?? 'inverted') === (nextRubbers.me?.fh ?? 'inverted') &&
    (draft.rubbers?.me?.bh ?? 'inverted') === (nextRubbers.me?.bh ?? 'inverted')) {
    return draft
  }
  return { ...draft, myHand: myDefaults.myHand, rubbers: nextRubbers }
}

function PlayerSettings({ draft, preferences, signIn, storageCopy, onHands, onRubber, openRepertoire = false, beginnerMode = false, simplification = null, close }) {
  const [groups, setGroups] = useState(null)
  const [defaultFeedback, setDefaultFeedback] = useState(null)
  const selectedGroups = checkedReceiveGroups(groups ?? preferences.snapshot?.groups)
  const availableGroups = availableReceiveGroups(draft)
  const checkedCount = availableGroups.filter(([id]) => selectedGroups.includes(id)).length
  const myCurrentProfile = {
    myHand: draft.myHand,
    rubbers: { me: { fh: rubberFor(draft, 'me', 'fh'), bh: rubberFor(draft, 'me', 'bh') } },
  }
  const matchesDefault = Boolean(preferences.snapshot) && sameMyDefaults(myCurrentProfile, preferences.snapshot)
  const activeConflict = preferences.conflict || preferences.snapshot?.conflict || null
  const scopeLabel = activeConflict
    ? '版本冲突'
    : preferences.snapshot?.pendingSync
      ? '离线待同步'
      : preferences.snapshot?.account
        ? '账号云端同步'
        : (storageCopy?.playerDefaultsScope ?? (signIn ? '本机暂存（未登录）' : '本机浏览器保存'))

  function toggleGroup(key) {
    setGroups(old => {
      const current = checkedReceiveGroups(old ?? preferences.snapshot?.groups)
      const next = current.includes(key) ? current.filter(group => group !== key) : [...current, key]
      return availableGroups.some(([id]) => next.includes(id)) ? next : [noReceiveGroups]
    })
  }

  async function saveAsMyDefaults() {
    if (!preferences.snapshot || preferences.busy || activeConflict) return
    setDefaultFeedback(null)
    const saved = await preferences.save(preferences.snapshot, {
      defaultMyHand: draft.myHand,
      defaultRubbers: myCurrentProfile.rubbers,
    })
    if (saved) {
      setDefaultFeedback(saved.pendingSync
        ? { tone: 'warm', text: '当前离线，已保存在本机并立即生效，联网后自动同步到云端。' }
        : { tone: 'ok', text: saved.account ? '已保存为账号个人默认，新建或切换空白套路自动使用。' : '已保存为本机个人默认，新建或切换空白套路自动使用。' })
    }
  }

  async function handleResolveConflict(strategy) {
    setDefaultFeedback(null)
    const resolved = await preferences.resolveConflict(strategy)
    if (resolved) {
      setDefaultFeedback({
        tone: 'ok',
        text: strategy === 'keep_remote' ? '已采用云端最新个人默认设置。' : '已用本地修改覆盖云端默认设置。',
      })
    }
  }

  const inEditorModal = !beginnerMode
  const repertoire = <details open={openRepertoire || undefined}>
        <summary>对手常用解法 · {checkedCount}/{availableGroups.length}</summary>
        <div className="rally-choice-tools">
          <button type="button" disabled={!preferences.snapshot || preferences.busy} onClick={() => setGroups([])}>{checkedCount ? '全选' : '恢复全选'}</button>
          <button type="button" disabled={!preferences.snapshot || preferences.busy || !checkedCount} onClick={() => setGroups([noReceiveGroups])}>清空</button>
        </div>
        <p className="rally-muted">取消勾选可排除对手不使用的技术。</p>
        <div className="rally-preferences">{availableGroups.map(([key, title]) =>
          <label key={key}><input type="checkbox" checked={selectedGroups.includes(key)}
            disabled={!preferences.snapshot || preferences.busy} onChange={() => toggleGroup(key)}/>{title}</label>
        )}</div>
      </details>

  return <Modal title="双方设置" close={close}>
    <div className="rally-settings-form">
      {inEditorModal && openRepertoire && repertoire}
      {inEditorModal && <p className="editor-scope">持拍手和胶皮只影响当前套路。需要沿用时，可以把我方设置存为默认。</p>}
      {['me', 'opponent'].map(actor => <fieldset className="rally-player-settings" key={actor}>
        <legend>{roleName(actor)}</legend>
        {inEditorModal ? (
          <strong className="editor-profile-name" aria-hidden="true"><EditorBatBadge actor={actor}/>{roleName(actor)}</strong>
        ) : (
          <p className="rally-player-scope-note">{actor === 'me'
            ? '修改会保留在当前套路库练习中（不覆盖「自己编」草稿）；点下方可存为个人默认。'
            : '修改会保留在当前套路库练习中（不覆盖「自己编」草稿）。'}</p>
        )}
        <Segments label={roleName(actor) + '持拍手'} values={{ right: '右手', left: '左手' }} value={playerHand(actor, draft)}
          onChange={value => onHands(actor === 'me' ? { myHand: value } : { hand: value })}/>
        <div className="rally-rubber-fields">{[['fh', '正手'], ['bh', '反手']].map(([face, label]) => {
          const rubber = rubberFor(draft, actor, face)
          const rubberIds = beginnerMode ? BEGINNER_RUBBER_OPTIONS : Object.keys(RUBBERS)
          return <label key={face}>{label}胶皮<span className="rally-rubber-select"><select aria-label={roleName(actor) + label + '胶皮'} value={rubber}
            onChange={event => onRubber(actor, face, event.target.value)}>
            {rubberIds.map(id => <option key={id} value={id}>{inEditorModal ? rubberName(id) : RUBBERS[id].name}</option>)}
          </select><ChevronDown size={14} aria-hidden="true"/></span>{RUBBERS[rubber]?.description && <small>{RUBBERS[rubber].description}</small>}</label>
        })}</div>
        {actor === 'me' && beginnerMode && simplification && (
          <p className="rally-player-simplification-note" role="status" data-testid="player-simplification-note">
            {simplification.detailNote}
          </p>
        )}
        {actor === 'me' && <div className="rally-player-defaults-bar" data-testid="workbench-player-defaults">
          <div className="rally-player-defaults-meta">
            <span className="rally-player-defaults-badge" data-tone={activeConflict ? 'danger' : preferences.snapshot?.pendingSync ? 'warm' : undefined}>{scopeLabel}</span>
            <span className="rally-player-defaults-summary">
              {preferences.snapshot ? `当前默认：${formatMyDefaultsSummary(preferences.snapshot)}` : '正在读取个人默认…'}
            </span>
          </div>
          <button type="button" className="rally-button rally-player-defaults-action"
            disabled={!preferences.snapshot || preferences.busy || Boolean(activeConflict) || matchesDefault}
            onClick={saveAsMyDefaults}>
            {preferences.busy ? '保存中…' : matchesDefault && !activeConflict ? '与当前默认一致' : '保存为我的默认设置'}
          </button>
          {defaultFeedback && <p className="rally-player-defaults-feedback" data-tone={defaultFeedback.tone} role="status">{defaultFeedback.text}</p>}
          {activeConflict && <div className="rally-player-defaults-conflict" role="alert">
            <p>检测到版本冲突：云端最新为「{formatMyDefaultsSummary(activeConflict.remote)}」。</p>
            <div className="rally-player-defaults-conflict-actions">
              <button type="button" className="rally-button" disabled={preferences.busy} onClick={() => handleResolveConflict('keep_remote')}>采用云端最新</button>
              <button type="button" className="rally-button primary" disabled={preferences.busy} onClick={() => handleResolveConflict('overwrite_remote')}>以本地覆盖云端</button>
            </div>
          </div>}
        </div>}
      </fieldset>)}
      {!(inEditorModal && openRepertoire) && repertoire}
      {storageCopy?.preferencesHint ? <p className="rally-muted">{storageCopy.preferencesHint}</p>
        : signIn && preferences.snapshot && <p className="rally-muted">{preferences.snapshot.account
          ? '偏好与个人默认随 ChatGPT 账号同步。' : <a href={signIn.href} target="_top">登录 ChatGPT 同步偏好与个人默认</a>}</p>}
      {preferences.error && <p className="rally-error" role="alert">{preferences.error}</p>}
      <button className="rally-button primary" type="button" disabled={preferences.busy} onClick={async () => { if (groups === null || await preferences.save(preferences.snapshot, { groups })) close() }}>{preferences.busy ? '保存中…' : '完成'}</button>
    </div>
  </Modal>
}

export default function RallyWorkbench({
  routines,
  draftStore,
  signIn,
  topBarRight,
  storageCopy,
  preferencesAdapter,
  startupPreference,
  startupNotebookReady = true,
  suppressDefaultNotebook = false,
  suppressAutoTour,
  onStartupNotebookHandled,
}) {
  const blockAutoTour = suppressAutoTour ?? suppressDefaultNotebook
  // Pages and the standalone app mount in the browser. Site must first hydrate
  // the server's blank view, then read account and pending sign-in drafts.
  const resolvedStartupPref = useMemo(
    () => startupPreference ?? createDefaultNotebookPreference(() => window.localStorage, () => 'default'),
    [startupPreference],
  )
  const viewModePref = useMemo(
    () => createViewModePreference(
      resolvedStartupPref.getStorage ?? (() => window.localStorage),
      resolvedStartupPref.scope ?? (() => 'default'),
    ),
    [resolvedStartupPref],
  )
  const libTutorialPref = useMemo(
    () => createTourSeenPreference(
      resolvedStartupPref.getStorage ?? (() => window.localStorage),
      resolvedStartupPref.scope ?? (() => 'default'),
      'library-tutorial',
    ),
    [resolvedStartupPref],
  )
  const libTutorialCompletedPref = useMemo(
    () => createTourCompletedPreference(
      resolvedStartupPref.getStorage ?? (() => window.localStorage),
      resolvedStartupPref.scope ?? (() => 'default'),
      'library-tutorial',
    ),
    [resolvedStartupPref],
  )
  const editorTourPref = useMemo(
    () => createTourSeenPreference(
      resolvedStartupPref.getStorage ?? (() => window.localStorage),
      resolvedStartupPref.scope ?? (() => 'default'),
      'editor-spotlight',
    ),
    [resolvedStartupPref],
  )
  const settingsHint = useMemo(
    () => createTourSeenPreference(
      resolvedStartupPref.getStorage ?? (() => window.localStorage),
      resolvedStartupPref.scope ?? (() => 'default'),
      'serve-settings',
    ),
    [resolvedStartupPref],
  )
  const settingsButton = useRef(null)
  const librarySessionStore = useMemo(
    () => createLibrarySessionStore(
      () => window.sessionStorage,
      resolvedStartupPref.scope ?? (() => 'default'),
    ),
    [resolvedStartupPref],
  )

  const [initial] = useState(() => signIn ? null : draftStore.restore())
  const [initialLibrarySession] = useState(() => {
    if (signIn) return null
    const raw = librarySessionStore.read()
    if (!raw) return null
    const restored = restoreLibraryState(raw)
    return { viewMode: raw.viewMode, raw, restored }
  })
  const [defaultNotebook, setDefaultNotebook] = useState(() => signIn ? false : resolvedStartupPref.read())
  const [defaultNotebookError, setDefaultNotebookError] = useState('')
  const [viewMode, setViewMode] = useState(() => signIn
    ? 'library'
    : resolveInitialViewMode({
        storedViewMode: viewModePref.read(),
        hasUnsavedEditorDraft: Boolean(initial?.resume),
        sessionViewMode: initialLibrarySession?.viewMode ?? null,
        hasRestoredLibrarySession: Boolean(initialLibrarySession?.viewMode === 'library' && initialLibrarySession?.restored?.state),
      }))
  const [libraryState, setLibraryState] = useState(() =>
    initialLibrarySession?.restored?.state ?? createLibraryState({ mode: 'serve' }))
  const [librarySavePending, setLibrarySavePending] = useState(null)
  const [libraryHandoffPending, setLibraryHandoffPending] = useState(null)
  const [libraryManualMeRubber, setLibraryManualMeRubber] = useState(() => Boolean(initialLibrarySession?.restored?.manualMe))
  const manualLibraryEditRef = useRef(Boolean(initialLibrarySession?.restored?.manualMe))
  const partialLibraryRestoreRef = useRef(
    initialLibrarySession?.restored?.partial ? initialLibrarySession.raw : null,
  )
  const clearNextLibraryProgressRef = useRef(false)
  const libraryStateRef = useRef(libraryState)
  const librarySaveSeqRef = useRef(0)
  const librarySaveTokenRef = useRef(null)
  const libraryAutoTutCheckedRef = useRef(false)
  const [editorTour, setEditorTour] = useState(null)
  const editorAutoTourCheckedRef = useRef(false)
  const tourSandboxRef = useRef(null)
  const [mode, setMode] = useState(initial?.resume ?? 'serve')
  const [entry, setEntry] = useState(() => initial?.resume ? null : { draft: createDraft('serve') })
  const [exampleSession, setExampleSession] = useState(null)
  const [replaceMode, setReplaceMode] = useState(null)
  const [drafts, setDrafts] = useState(() => initial?.drafts ?? { serve: createDraft('serve'), receive: createDraft('receive') })
  const [draftStorageReady, setDraftStorageReady] = useState(Boolean(initial))
  const [signInDraft, setSignInDraft] = useState(null)
  const previousDrafts = useRef(drafts)
  const didRestoreDrafts = useRef(Boolean(initial))
  const didApplyDefaultNotebookRef = useRef(false)
  const pendingSignInStartupRef = useRef(false)
  const manualPlayerEditRef = useRef({ entry: false, serve: false, receive: false })
  const [stancePreview, setStancePreview] = useState(null)
  const [serveSettingsOpen, setServeSettingsOpen] = useState(false)
  const [keyboardOpen, setKeyboardOpen] = useState(false)
  const [pendingFinal, setPendingFinal] = useState(null)
  const [undoSnapshot, setUndoSnapshot] = useState(null)
  const [pointHistory, setPointHistory] = useState(null)
  const [servePart, setServePart] = useState(initial?.resume ? null : 'family')
  const [dialog, setDialog] = useState(null)
  const [playersOpenRepertoire, setPlayersOpenRepertoire] = useState(false)
  const [manager, setManager] = useState(null)
  const [managerTarget, setManagerTarget] = useState(null)
  const [toast, setToast] = useState(null)
  const [toastPaused, setToastPaused] = useState(false)
  const [recordsState, setRecordsState] = useState({ items: [], version: 0, loaded: false })
  const records = recordsState.items
  const recordsVersionRef = useRef(0)
  const librarySavedTrackerRef = useRef(null)
  const fromNotebook = useRef({ serve: Boolean(drafts.serve.saved), receive: Boolean(drafts.receive.saved) })
  const replayRef = useRef(null)
  const [replayReset, setReplayReset] = useState(0)
  const workspaceRef = useRef(null)
  const panelRef = useRef(null)
  const focusActiveStep = useRef(false)
  const strip = useRef(null)
  const footer = useRef(null)
  const inExample = Boolean(exampleSession)
  const atEntry = Boolean(entry)
  useLayoutEffect(() => {
    const bar = footer.current
    if (!bar) return
    const main = bar.closest('.rally-main')
    const measure = () => main.style.setProperty('--bar-height', bar.offsetHeight + 'px')
    const observer = new ResizeObserver(measure)
    observer.observe(bar)
    measure()
    return () => observer.disconnect()
  }, [atEntry, inExample])

  useLayoutEffect(() => {
    const root = workspaceRef.current
    if (!root) return
    const stage = root.querySelector('.rally-court-stage')
    if (!stage) return
    function syncCourtOffset() {
      const plane = stage.querySelector('.tt-plane')
      if (!plane?.getClientRects().length) return
      const offset = Math.max(0, plane.getBoundingClientRect().top - stage.getBoundingClientRect().top)
      root.style.setProperty('--court-plane-offset', `${offset}px`)
    }
    syncCourtOffset()
    const observer = new ResizeObserver(syncCourtOffset)
    observer.observe(stage)
    return () => observer.disconnect()
  }, [atEntry, inExample])

  const draft = entry?.draft ?? exampleSession?.draft ?? drafts[mode]
  const results = useMemo(() => getAnalysis(draft), [draft])
  const status = useMemo(() => getStatus(draft, results), [draft, results])
  const tails = useMemo(() => routeTails(draft), [draft])
  const routeChecks = useMemo(() => checkRoutes(draft, status), [draft, status])
  const multiRoute = tails.length > 1
  const minimum = routeMinimum(draft)
  const count = boardCount(draft)
  const finalBoard = draft.active >= minimum - 1 && draft.active === count - 1
  const finalRoutes = finalBoard ? finalShotRoutes(draft) : null
  const aiming = pendingFinal?.base === draft ? pendingFinal.trial : null
  const editingDraft = aiming ?? draft
  const editingResults = aiming ? getAnalysis(aiming) : results
  const editingStatus = aiming ? getStatus(aiming, editingResults) : status
  const retimedStep = status.invalidIndex === draft.active ? status.retimedStep : null
  const routeActionIndex = count - 1
  const canAddRoute = !aiming && tails.length < MAX_SERVE_ROUTES && routeChecks.every(route => route.complete)
  const preferences = usePreferences(dialog === 'players', !signIn && !preferencesAdapter, preferencesAdapter)
  const myDefaults = useMemo(() => extractMyDefaults(preferences.snapshot), [preferences.snapshot])
  const createBlankDraft = useCallback(
    targetMode => createDraft(targetMode, myDefaults.myHand, 'right', myDefaults.rubbers),
    [myDefaults.myHand, myDefaults.rubbers],
  )
  const pickedGroups = preferences.snapshot?.groups || EMPTY_GROUPS
  const availableGroups = useMemo(() => availableReceiveGroups(draft), [draft])
  const selectedGroups = useMemo(() => checkedReceiveGroups(preferences.snapshot?.groups), [preferences.snapshot?.groups])
  const activeGroupCount = availableGroups.filter(([key]) => selectedGroups.includes(key)).length
  const isReceiveFiltered = Boolean(availableGroups.length && activeGroupCount < availableGroups.length)
  const options = useMemo(() => getSuggestions(draft, draft.active, pickedGroups, results, records), [draft, results, pickedGroups, records])
  const [ideas, setIdeas] = useState(null)
  const [previewIdea, setPreviewIdea] = useState(null)
  const canStoreRoutines = !signIn || signIn.signedIn
  const librarySequence = useRef(0)

  const showToast = useCallback((text, actions = []) => {
    setToastPaused(false)
    setToast(text ? { id: Date.now(), text, actions } : null)
  }, [])

  const dismissToast = useCallback(() => {
    if (document.activeElement?.closest('.rally-toast')) {
      document.querySelector('.rally-topbar .rally-view-switch [aria-pressed="true"], .rally-topbar button')?.focus({ preventScroll: true })
    }
    setToastPaused(false)
    setToast(null)
  }, [])

  const updateLibrary = useCallback(updater => {
    partialLibraryRestoreRef.current = null
    setLibraryState(updater)
  }, [])

  useLayoutEffect(() => {
    libraryStateRef.current = libraryState
  }, [libraryState])

  const refreshRecords = useCallback(() => {
    const request = ++librarySequence.current
    routines.listRoutines().then(items => {
      if (request === librarySequence.current && Array.isArray(items)) {
        const nextVersion = ++recordsVersionRef.current
        setRecordsState({ items, version: nextVersion, loaded: true })
      }
    }).catch(() => {})
  }, [routines])

  useEffect(() => {
    if (!canStoreRoutines) return
    refreshRecords()
    return routines.subscribeRoutines(refreshRecords)
  }, [canStoreRoutines, refreshRecords, routines])

  useEffect(() => {
    if (!recordsState.loaded) return
    const currentSaved = libraryStateRef.current.savedRecord
    if (!currentSaved?.id) return
    const tracker = librarySavedTrackerRef.current
    const tracked = tracker?.id === currentSaved.id ? tracker : null
    const exists = recordsState.items.some(item => item?.id === currentSaved.id)
    if (tracked && exists) {
      tracked.seen = true
    } else if (tracked && (recordsState.version > tracked.savedAtVersion || tracked.seen)) {
      librarySavedTrackerRef.current = null
    }
    setLibraryState(prev => reconcileLibrarySavedRecord(prev, recordsState.items, {
      recordsLoaded: recordsState.loaded,
      recordsVersion: recordsState.version,
      savedAtVersion: tracked ? tracked.savedAtVersion : recordsState.version,
      hasSeenRecord: Boolean(tracked?.seen),
    }))
  }, [recordsState])

  // Track soft-keyboard / focused text input so mobile court sticky auto-releases.
  useEffect(() => {
    function onFocusIn(event) {
      if (event.target?.matches?.('input:not([type="range"]):not([type="checkbox"]), textarea, select')) {
        setKeyboardOpen(true)
      }
    }
    function onFocusOut() {
      requestAnimationFrame(() => {
        const active = document.activeElement
        if (!active?.matches?.('input:not([type="range"]):not([type="checkbox"]), textarea, select')) {
          setKeyboardOpen(false)
        }
      })
    }
    const vp = window.visualViewport
    function onViewportResize() {
      if (vp && vp.height < window.innerHeight * 0.78) setKeyboardOpen(true)
      else if (!document.activeElement?.matches?.('input:not([type="range"]):not([type="checkbox"]), textarea, select')) setKeyboardOpen(false)
    }
    document.addEventListener('focusin', onFocusIn)
    document.addEventListener('focusout', onFocusOut)
    vp?.addEventListener('resize', onViewportResize)
    return () => {
      document.removeEventListener('focusin', onFocusIn)
      document.removeEventListener('focusout', onFocusOut)
      vp?.removeEventListener('resize', onViewportResize)
    }
  }, [])

  const openSignInDraft = useCallback(restored => {
    const restoredStatus = getStatus(restored)
    const index = restoredStatus.complete ? restored.steps.length - 1 : restoredStatus.invalidIndex
    fromNotebook.current[restored.mode] = false
    setDrafts(old => ({ ...old, [restored.mode]: goTo(restored, index) }))
    setMode(restored.mode)
    setEntry(null)
    setServePart(null)
    if (restoredStatus.complete) setManager('save')
  }, [])

  useLayoutEffect(() => {
    if (didRestoreDrafts.current) return
    didRestoreDrafts.current = true
    const { drafts: restored, resume } = draftStore.restore()
    previousDrafts.current = restored
    fromNotebook.current = { serve: Boolean(restored.serve.saved), receive: Boolean(restored.receive.saved) }
    setDrafts(restored)
    if (resume) {
      // The server cannot read localStorage. Restore both modes and the active
      // selection together before paint, without writing the blank SSR state.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setMode(resume)
      setEntry(null)
      setServePart(null)
    }
    setDraftStorageReady(true)
    setDefaultNotebook(resolvedStartupPref.read())
    const rawLibSession = librarySessionStore.read()
    const restoredLib = rawLibSession ? restoreLibraryState(rawLibSession) : null
    if (restoredLib?.state) {
      setLibraryState(restoredLib.state)
      manualLibraryEditRef.current = Boolean(restoredLib.manualMe)
      setLibraryManualMeRubber(Boolean(restoredLib.manualMe))
      partialLibraryRestoreRef.current = restoredLib.partial ? rawLibSession : null
    }
    let pending = null
    if (signIn?.signedIn) {
      try {
        pending = signIn.readDraft(restored)
        if (pending) pendingSignInStartupRef.current = true
        if (pending?.example) {
          const fromLibrary = pending.source === 'library'
          setExampleSession({
            title: fromLibrary ? '套路库线路' : '示例套路',
            isLibrarySignIn: fromLibrary,
            origin: {
              mode: resume || 'serve',
              entry: resume ? null : entry,
              ...(fromLibrary ? { viewMode: 'library' } : {}),
            },
            draft: pending.draft,
          })
          setMode(pending.draft.mode)
          setEntry(null)
          setViewMode('editor')
          if (getStatus(pending.draft).complete) setManager('save')
          signIn.clearDraft()
        } else if (pending?.conflict) {
          setSignInDraft(pending.draft)
          setViewMode('editor')
        } else if (pending) {
          openSignInDraft(pending.draft)
          setViewMode('editor')
          signIn.clearDraft()
        }
      } catch { /* Account drafts remain usable when session storage is unavailable. */ }
    }
    if (!pending) {
      setViewMode(resolveInitialViewMode({
        storedViewMode: viewModePref.read(),
        hasUnsavedEditorDraft: Boolean(resume),
        hasPendingSignInDraft: false,
        sessionViewMode: rawLibSession?.viewMode ?? null,
        hasRestoredLibrarySession: Boolean(rawLibSession?.viewMode === 'library' && restoredLib?.state),
      }))
    }
  }, [draftStore, signIn, openSignInDraft, entry, resolvedStartupPref, viewModePref, librarySessionStore])

  useLayoutEffect(() => {
    if (!draftStorageReady || !startupNotebookReady || didApplyDefaultNotebookRef.current) return
    didApplyDefaultNotebookRef.current = true
    const enabled = resolvedStartupPref.read()
    setDefaultNotebook(enabled)
    const shouldOpen = shouldAutoOpenNotebookOnStartup({
      enabled,
      alreadyConsumed: false,
      startupReady: true,
      hasPriorityFlow: suppressDefaultNotebook,
      hasPendingSignInDraft: pendingSignInStartupRef.current || Boolean(signInDraft),
      hasUrlPriority: hasStartupPriorityUrl(),
      currentManager: manager,
      currentDialog: dialog,
    })
    if (shouldOpen) {
      setManager('library')
    }
    onStartupNotebookHandled?.()
  }, [
    draftStorageReady,
    startupNotebookReady,
    suppressDefaultNotebook,
    resolvedStartupPref,
    signInDraft,
    manager,
    dialog,
    onStartupNotebookHandled,
  ])

  useEffect(() => {
    function onStorage(event) {
      if (event.key === null || event.key === resolvedStartupPref.key()) {
        setDefaultNotebook(resolvedStartupPref.read())
        setDefaultNotebookError('')
      }
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [resolvedStartupPref])

  const toggleDefaultNotebook = useCallback(() => {
    const result = resolvedStartupPref.write(!defaultNotebook)
    setDefaultNotebook(result.value)
    if (!result.ok) {
      const msg = '当前浏览器存储不可用，无法保存此设置。'
      setDefaultNotebookError(msg)
      showToast(msg)
    } else {
      setDefaultNotebookError('')
    }
  }, [defaultNotebook, resolvedStartupPref, showToast])

  useLayoutEffect(() => {
    if (!draftStorageReady) return
    for (const key of draftModes) {
      const previous = previousDrafts.current[key]
      if (previous !== drafts[key]) draftStore.store(key, previous, drafts[key])
    }
    previousDrafts.current = drafts
  }, [draftStorageReady, draftStore, drafts])

  useEffect(() => {
    if (!draftStorageReady || !preferences.loaded) return
    setEntry(previous => {
      if (!previous || previous.draft.saved || hasDraftWork(previous.draft) || manualPlayerEditRef.current.entry) {
        return previous
      }
      const nextDraft = applyMyDefaultsToDraft(previous.draft, myDefaults)
      return nextDraft === previous.draft ? previous : { ...previous, draft: nextDraft }
    })
    setDrafts(old => {
      let changed = false
      const next = { ...old }
      for (const key of draftModes) {
        const current = old[key]
        if (!current.saved && !hasDraftWork(current) && !manualPlayerEditRef.current[key]) {
          const updated = applyMyDefaultsToDraft(current, myDefaults)
          if (updated !== current) {
            next[key] = updated
            changed = true
          }
        }
      }
      return changed ? next : old
    })
    if (!manualLibraryEditRef.current) {
      setLibraryState(prev => applyMyDefaultsToLibraryState(prev, myDefaults))
    }
  }, [draftStorageReady, preferences.loaded, myDefaults])

  // If initial library restore partially stopped because filtered opponent preferences had not loaded yet, retry once.
  useEffect(() => {
    if (!draftStorageReady || !preferences.loaded || !partialLibraryRestoreRef.current) return
    const raw = partialLibraryRestoreRef.current
    partialLibraryRestoreRef.current = null
    const retried = restoreLibraryState(raw, pickedGroups)
    if (!retried?.state) return
    const curStep = libraryStateRef.current.step
    const nextStep = retried.state.step
    const improved =
      (nextStep === 'done' && curStep !== 'done') ||
      (typeof nextStep === 'number' && typeof curStep === 'number' && nextStep > curStep)
    if (improved) {
      manualLibraryEditRef.current = Boolean(retried.manualMe)
      const frame = requestAnimationFrame(() => {
        setLibraryManualMeRubber(Boolean(retried.manualMe))
        setLibraryState(retried.state)
      })
      return () => cancelAnimationFrame(frame)
    }
  }, [draftStorageReady, preferences.loaded, pickedGroups])

  // Persist minimal tab-local UI state for 套路库 refresh recovery and active view tracking.
  useEffect(() => {
    if (!draftStorageReady) return
    if (partialLibraryRestoreRef.current && !preferences.loaded) return
    const clearProgress = clearNextLibraryProgressRef.current
    clearNextLibraryProgressRef.current = false
    const persistedViewMode = exampleSession?.origin?.viewMode ?? viewMode
    librarySessionStore.write(
      serializeLibrarySession(libraryState, {
        viewMode: persistedViewMode,
        manualMe: manualLibraryEditRef.current,
        clearProgress,
      }),
    )
  }, [draftStorageReady, preferences.loaded, librarySessionStore, libraryState, viewMode, exampleSession])

  const closeEditorTour = useCallback((markSeen = true) => {
    if (markSeen) editorTourPref.write(true)
    setEditorTour(null)
    const snap = tourSandboxRef.current
    if (snap) {
      tourSandboxRef.current = null
      if (snap.manualPlayerEdit) manualPlayerEditRef.current = { ...snap.manualPlayerEdit }
      setExampleSession(snap.exampleSession ?? null)
      setPendingFinal(snap.pendingFinal ?? null)
      setUndoSnapshot(snap.undoSnapshot ?? null)
      setServeSettingsOpen(Boolean(snap.serveSettingsOpen))
      setServePart(snap.servePart ?? null)
      setStancePreview(null)
      setMode(snap.mode)
      setEntry(snap.entry)
    }
  }, [editorTourPref])

  // Auto-start first-time hands-on practical tutorial in 套路库 (remembered per scope, skipped on high-priority flows)
  useEffect(() => {
    if (viewMode !== 'library' || !draftStorageReady || !startupNotebookReady) return
    if (libraryAutoTutCheckedRef.current) return
    if (blockAutoTour || hasStartupPriorityUrl() || pendingSignInStartupRef.current) return
    if (manager || dialog || signInDraft || replaceMode || libraryHandoffPending) return
    if (libTutorialPref.read()) {
      libraryAutoTutCheckedRef.current = true
      return
    }
    const frame = requestAnimationFrame(() => {
      if (libraryAutoTutCheckedRef.current) return
      libraryAutoTutCheckedRef.current = true
      setLibraryState(prev => {
        if (prev.tutorial?.active || prev.step !== 0 || prev.selectedCards.length > 0) return prev
        return startLibraryTutorial(prev)
      })
    })
    return () => cancelAnimationFrame(frame)
  }, [
    viewMode,
    draftStorageReady,
    startupNotebookReady,
    blockAutoTour,
    manager,
    dialog,
    signInDraft,
    replaceMode,
    libraryHandoffPending,
    libTutorialPref,
  ])

  // Auto-start interactive Spotlight Tour ONLY in 自己编 when entering clean blank landing for the first time
  useEffect(() => {
    if (viewMode !== 'editor' || !draftStorageReady || !startupNotebookReady) return
    if (editorAutoTourCheckedRef.current || editorTour?.active || tourSandboxRef.current) return
    // Never auto-start un-sandboxed tour when any mode already has draft work, an example session, or a returnable entry
    if (!entry || entry.canReturn || exampleSession || hasDraftWork(drafts.serve) || hasDraftWork(drafts.receive)) return
    if (blockAutoTour || hasStartupPriorityUrl() || pendingSignInStartupRef.current) return
    if (manager || dialog || signInDraft || replaceMode || libraryHandoffPending) return
    if (editorTourPref.read()) {
      editorAutoTourCheckedRef.current = true
      return
    }
    const frame = requestAnimationFrame(() => {
      if (editorAutoTourCheckedRef.current) return
      editorAutoTourCheckedRef.current = true
      setEditorTour(createEditorTourState({ startAtEntry: true, sandboxed: false }))
    })
    return () => cancelAnimationFrame(frame)
  }, [
    viewMode,
    draftStorageReady,
    startupNotebookReady,
    editorTour,
    entry,
    exampleSession,
    drafts,
    blockAutoTour,
    manager,
    dialog,
    signInDraft,
    replaceMode,
    libraryHandoffPending,
    editorTourPref,
  ])

  const editorTourCtx = useMemo(() => ({
    atEntry: Boolean(entry),
    setupFamily: draft.setup.family,
    setupSpin: draft.setup.spin,
    stepCount: draft.steps.length,
    serveValid: Boolean(results[0]?.valid),
    active: draft.active,
    minimum,
    activeStepFilled: draft.active >= 0 && Boolean(draft.steps[draft.active]),
    activeStepValid: draft.active >= 0 && Boolean(results[draft.active]?.valid),
    aiming: Boolean(aiming),
    complete: Boolean(status.complete),
  }), [entry, draft, results, minimum, aiming, status.complete])

  // Auto-advance interactive Spotlight Tour steps in 自己编 when user completes real actions
  useEffect(() => {
    if (viewMode !== 'editor' || !editorTour?.active) return
    const nextTour = autoAdvanceEditorTour(editorTour, editorTourCtx)
    if (nextTour === editorTour) return
    const frame = requestAnimationFrame(() => {
      if (!nextTour.active) {
        closeEditorTour(true)
      } else {
        setEditorTour(nextTour)
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [viewMode, editorTour, editorTourCtx, closeEditorTour])

  function finishSignInDraft(useVisitorDraft) {
    if (useVisitorDraft) openSignInDraft(signInDraft)
    try { signIn.clearDraft() } catch { /* The visitor draft may be offered again on reload. */ }
    setSignInDraft(null)
  }

  useEffect(() => {
    if (!toast || toastPaused) return
    const duration = toast.actions?.length ? 6500 : 4500
    const id = setTimeout(() => setToast(null), duration)
    return () => clearTimeout(id)
  }, [toast, toastPaused])

  useLayoutEffect(() => {
    const nav = strip.current
    const pill = nav?.querySelector('[aria-current="step"]')
    if (!pill) return
    function revealStep() {
      const bounds = nav.getBoundingClientRect()
      const active = pill.getBoundingClientRect()
      if (active.left < bounds.left - 1 || active.right > bounds.right + 1) {
        nav.scrollLeft += active.left - bounds.left - (bounds.width - active.width) / 2
      }
    }
    revealStep()
    const observer = new ResizeObserver(revealStep)
    observer.observe(nav)
    observer.observe(pill)
    if (focusActiveStep.current && nav.getBoundingClientRect().top < 0) nav.scrollIntoView({ block: 'nearest' })
    return () => observer.disconnect()
  }, [editingDraft, entry])

  useEffect(() => {
    if (!focusActiveStep.current) return
    focusActiveStep.current = false
    const heading = panelRef.current?.querySelector('.rally-panel-heading')
    heading?.focus({ preventScroll: true })
  }, [draft.active, mode, entry])

  function update(transform, { keepToast = false, keepUndo = false } = {}) {
    setPendingFinal(null)
    if (exampleSession) {
      setExampleSession(old => old ? { ...old, draft: transform(old.draft) } : old)
    } else {
      setDrafts(old => ({ ...old, [mode]: transform(old[mode]) }))
    }
    if (!keepToast) setToast(null)
    if (!keepUndo) setUndoSnapshot(null)
  }

  function reviseStep(next, adjusting = false) {
    const first = Math.max(draft.active + 1, next.steps.length) + 1
    const last = draft.steps.length
    const truncated = !next.pendingRoutes && first <= last
    update(() => next, { keepToast: adjusting && Boolean(undoSnapshot), keepUndo: adjusting && Boolean(undoSnapshot) })
    if (!truncated) return
    const snapshot = { mode, draft, isExample: Boolean(exampleSession) }
    setUndoSnapshot(snapshot)
    showToast(`已清空后续第 ${first === last ? last : first + '–' + last} 板`, [
      { label: '撤销', onClick: () => restoreUndo(snapshot) },
    ])
    if (!adjusting) requestAnimationFrame(() => strip.current?.scrollIntoView({ block: 'nearest' }))
  }

  function restoreUndo(snapshot) {
    if (!snapshot) return
    setPendingFinal(null)
    if (snapshot.isExample) {
      setExampleSession(old => old ? { ...old, draft: snapshot.draft } : old)
    } else {
      setDrafts(old => ({ ...old, [snapshot.mode]: snapshot.draft }))
    }
    setUndoSnapshot(null)
    setPointHistory(null)
    setToast(null)
  }

  function point(index, u, v, gesture = 'nudge') {
    const nextDraft = moveLanding(editingDraft, index, u, v)
    const nextStatus = getStatus(nextDraft)
    if (editingDraft.steps[index] && nextDraft !== editingDraft) {
      // Bind reversible point edits to the exact draft so switching boards, branches, or saving never inherits stale undo.
      setPointHistory(prev => ({
        after: nextDraft,
        gesture,
        before: gesture === 'nudge' && prev?.gesture === 'nudge' && prev.after === editingDraft ? prev.before : editingDraft,
      }))
    }
    if (aiming) {
      setPendingFinal({ ...pendingFinal, trial: nextDraft })
      if (nextStatus.invalidIndex === index) showToast(nextStatus.error)
      return
    }
    const hadDownstream = draft.steps.length > index + 1
    const affectedDownstream = hadDownstream && (nextDraft.steps.length < draft.steps.length || nextStatus.invalidIndex >= 0)
    if (affectedDownstream) {
      const snap = undoSnapshot?.fromMovement ? undoSnapshot : {
        mode,
        draft: gesture === 'nudge' && pointHistory?.gesture === 'nudge' && pointHistory.after === editingDraft ? pointHistory.before : draft,
        isExample: Boolean(exampleSession),
        fromMovement: true,
      }
      setUndoSnapshot(snap)
      update(() => nextDraft, { keepToast: true, keepUndo: true })
      const issue = nextStatus.invalidIndex > index
        ? `微调后第 ${nextStatus.invalidIndex + 1} 板需调整`
        : nextStatus.error || '落点微调影响了后续板次'
      const firstRemoved = nextDraft.steps.length + 1
      const msg = firstRemoved > draft.steps.length ? issue
        : `${issue}，已清空第 ${firstRemoved === draft.steps.length ? firstRemoved : firstRemoved + '–' + draft.steps.length} 板`
      showToast(msg, [{ label: '撤销', onClick: () => restoreUndo(snap) }])
      return
    }
    const keepMovement = Boolean(undoSnapshot?.fromMovement)
    update(() => nextDraft, { keepUndo: keepMovement, keepToast: keepMovement })
    if (nextStatus.invalidIndex === index) showToast(nextStatus.error)
    else if (index === 0 && nextStatus.ready) {
      try {
        const key = 'tt-tactics:flight-hint:v1'
        if (!localStorage.getItem(key)) {
          localStorage.setItem(key, 'seen')
          showToast('点「球路详情」，看看这球第二跳落在哪儿。')
        }
      } catch { /* A blocked browser store must not interrupt aiming. */ }
    }
  }

  function changeServe(patch) {
    reviseStep(updateServe(draft, patch), 'position' in patch || 'distance' in patch)
    if (!patch.family || serveSettingsOpen || settingsHint.read()) return
    requestAnimationFrame(() => {
      const button = settingsButton.current
      if (!button || settingsHint.read()) return
      settingsHint.write(true)
      if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
      button.animate?.([
        { backgroundColor: 'transparent' },
        { backgroundColor: '#a5f0bf' },
        { backgroundColor: 'transparent' },
      ], { duration: 680, iterations: 2, easing: 'ease-in-out' })
    })
  }

  function confirmPreview() {
    if (!aiming || !editingStatus.complete) return
    update(() => pendingFinal.replacing ? aiming : addFinalShot(draft, aiming))
  }

  function choose(option, preferredRoute) {
    try {
      if (finalBoard) {
        const trial = previewFinalShot(draft, option, preferredRoute)
        if (preferredRoute != null) {
          update(() => trial)
        } else {
          // A custom name edits the same stroke. Another face is a separate line.
          const replacing = finalRoutes.some(item => sameStrokeFace(item.shot, option))
          setPendingFinal({ base: draft, trial, replacing })
          setToast(null)
        }
      } else {
        reviseStep(chooseStroke(draft, draft.active, option))
      }
      setDialog(null)
      if (dialog === 'custom' || dialog === 'twiddle') {
        focusAppliedChoice(panelRef.current)
      }
    } catch (error) { showToast(error.message) }
  }

  function removeFinalRoute(route) {
    const target = finalRoutes?.find(item => item.route === route)
    const snap = { mode, draft, isExample: Boolean(exampleSession) }
    setUndoSnapshot(snap)
    update(value => cancelFinalShot(value, route), { keepToast: true, keepUndo: true })
    const name = target ? (target.shot.label || STROKES[target.shot.tech]?.name || '该线路') : '该线路'
    showToast(`已移除「${name}」`, [{ label: '撤销', onClick: () => restoreUndo(snap) }])
  }

  function activateMode(value) {
    setPendingFinal(null)
    setUndoSnapshot(null)
    setServeSettingsOpen(false)
    setMode(value)
    setEntry(null)
    setDialog(null)
    setServePart(null)
    setStancePreview(null)
    setToast(null)
  }

  function switchMode(value) {
    if (entry) {
      chooseStarter(value)
      return
    }
    if (exampleSession) {
      setExampleSession(null)
    } else if (value === mode) {
      return
    }
    if (!hasDraftWork(drafts[value])) {
      fromNotebook.current[value] = fromNotebook.current[mode]
      if (!drafts[value].saved && !manualPlayerEditRef.current[value]) {
        setDrafts(old => {
          const target = old[value]
          if (target.saved || hasDraftWork(target) || manualPlayerEditRef.current[value]) return old
          const next = applyMyDefaultsToDraft(target, myDefaults)
          return next === target ? old : { ...old, [value]: next }
        })
      }
    }
    focusActiveStep.current = true
    activateMode(value)
  }

  function startEditorTour() {
    editorAutoTourCheckedRef.current = true
    setDialog(null)
    setManager(null)
    const needsSandbox = Boolean(
      exampleSession ||
      entry?.canReturn ||
      hasDraftWork(drafts.serve) ||
      hasDraftWork(drafts.receive),
    )
    if (needsSandbox && !tourSandboxRef.current) {
      tourSandboxRef.current = {
        mode,
        entry,
        exampleSession,
        pendingFinal,
        undoSnapshot,
        servePart,
        serveSettingsOpen,
        manualPlayerEdit: { ...manualPlayerEditRef.current },
      }
      setExampleSession({
        title: '新手引导体验',
        isTourSandbox: true,
        origin: tourSandboxRef.current,
        draft: createBlankDraft('serve'),
      })
      setEntry({ draft: createBlankDraft('serve') })
      setMode('serve')
      setServePart('family')
      setPendingFinal(null)
      setUndoSnapshot(null)
      setServeSettingsOpen(false)
      setStancePreview(null)
      setEditorTour(createEditorTourState({ startAtEntry: true, sandboxed: true }))
      return
    }
    setEditorTour(createEditorTourState({ startAtEntry: Boolean(entry), sandboxed: Boolean(tourSandboxRef.current) }))
  }

  function switchViewMode(nextView, { persist = false } = {}) {
    if (nextView === viewMode) return
    if (editorTour?.active) closeEditorTour(true)
    setDialog(null)
    setToast(null)
    setViewMode(nextView)
    if (persist) viewModePref.write(nextView)
  }

  function handleGuideAction() {
    if (viewMode === 'library') {
      updateLibrary(prev => startLibraryTutorial(prev))
      return
    }
    startEditorTour()
  }

  function applyLibraryHandoff(handoffDraft) {
    setLibraryHandoffPending(null)
    clearNextLibraryProgressRef.current = true
    setExampleSession(null)
    fromNotebook.current[handoffDraft.mode] = false
    setDrafts(old => ({ ...old, [handoffDraft.mode]: handoffDraft }))
    setReplayReset(n => n + 1)
    activateMode(handoffDraft.mode)
    setViewMode('editor') // Contextual handoff: does NOT overwrite saved view-mode preference
  }

  function handoffLibraryToEditor(previewCard) {
    const handoffDraft = toEditorHandoffDraft(libraryState, previewCard)
    const targetMode = handoffDraft.mode
    const conflict = classifyLibraryHandoffConflict(drafts[targetMode], {
      hasPendingFinal: pendingFinal?.base === drafts[targetMode],
    })
    if (conflict.conflict) {
      setLibraryHandoffPending({ draft: handoffDraft, conflict })
      return
    }
    applyLibraryHandoff(handoffDraft)
  }

  function handleLibrarySave() {
    if (librarySaveTokenRef.current !== null || manager === 'save') return
    const current = libraryStateRef.current
    const attempt = prepareLibrarySaveAttempt(current, createRoutineId)
    if (attempt.alreadySaved) return
    if (!attempt.draft) {
      showToast('请先走完当前套路的全部板次后再保存。')
      return
    }
    if (attempt.state !== current) {
      libraryStateRef.current = attempt.state
      updateLibrary(attempt.state)
    }
    const token = ++librarySaveSeqRef.current
    librarySaveTokenRef.current = token
    setLibrarySavePending({
      draft: attempt.draft,
      saveId: attempt.saveId,
      token,
      routeSignature: attempt.routeSignature,
      isTutorial: Boolean(attempt.state.tutorial?.active),
    })
    setManager('save')
  }

  function handleLibraryDiscard() {
    if (libraryState.tutorial?.active) {
      const { state: nextLib, completed } = advanceLibraryTutorial(libraryState, { saved: false })
      updateLibrary(nextLib)
      if (completed) {
        libTutorialPref.write(true)
        libTutorialCompletedPref.write(true)
        showToast('已结束实操教程，现在可自由挑选套路。')
      }
      return
    }
    setToast(null)
    updateLibrary(prev => resetLibraryRoute(prev))
  }

  function handleSkipLibraryTutorial() {
    libTutorialPref.write(true)
    setToast(null)
    updateLibrary(prev => skipLibraryTutorial(prev))
  }

  function changeHands(patch) {
    if (viewMode === 'library') {
      if (Object.hasOwn(patch, 'myHand')) {
        manualLibraryEditRef.current = true
      }
      updateLibrary(prev => updateLibraryHands(prev, patch))
      return
    }
    if (entry) {
      if (Object.hasOwn(patch, 'myHand')) manualPlayerEditRef.current.entry = true
      setEntry(previous => ({ ...previous, draft: setHands(previous.draft, patch) }))
    } else if (exampleSession) {
      setExampleSession(old => old ? { ...old, draft: setHands(old.draft, patch) } : old)
    } else {
      if (Object.hasOwn(patch, 'myHand')) manualPlayerEditRef.current[mode] = true
      setDrafts(old => ({ ...old, [mode]: setHands(old[mode], patch) }))
    }
    setServePart(null)
  }

  function changeRubber(actor, face, id) {
    if (viewMode === 'library') {
      if (actor === 'me') {
        manualLibraryEditRef.current = true
        setLibraryManualMeRubber(true)
      }
      updateLibrary(prev => updateLibraryRubber(prev, actor, face, id))
      return
    }
    if (entry) {
      if (actor === 'me') manualPlayerEditRef.current.entry = true
      setEntry(previous => ({ ...previous, draft: setRubber(previous.draft, actor, face, id) }))
    } else if (exampleSession) {
      setExampleSession(old => old ? { ...old, draft: setRubber(old.draft, actor, face, id) } : old)
    } else {
      if (actor === 'me') manualPlayerEditRef.current[mode] = true
      setDrafts(old => ({ ...old, [mode]: setRubber(old[mode], actor, face, id) }))
    }
    setServePart(null)
  }

  function openPlayers(openRep = false) {
    setPlayersOpenRepertoire(openRep)
    setDialog('players')
  }

  function openNotebookAt(id, tab = 'route') {
    // A success toast disappears when its action opens the notebook.
    if (document.activeElement?.closest('.rally-toast')) {
      document.querySelector('.rally-library-button')?.focus({ preventScroll: true })
    }
    setManagerTarget(id ? { id, tab, nonce: Date.now() } : null)
    setManager('library')
  }

  function openRoutine(item, routeIndex = 0, boardIndex) {
    try {
      const loaded = fromRoutine(item, routeIndex)
      const value = Number.isInteger(boardIndex) ? goTo(loaded, boardIndex) : loaded
      if ((hasUnsavedWork(drafts[item.mode]) || pendingFinal?.base === drafts[item.mode]) &&
        !window.confirm('这个模式已有未保存的草稿。要用所选套路替换吗？')) return false
      setExampleSession(null)
      fromNotebook.current[item.mode] = true
      setDrafts(old => ({ ...old, [item.mode]: value }))
      setReplayReset(n => n + 1)
      activateMode(item.mode)
      setViewMode('editor')
      setManager(null)
    } catch (error) { showToast(error.message); return false }
  }

  function showStartingCourt(fromLibrary = false) {
    setExampleSession(null)
    manualPlayerEditRef.current.entry = false
    setEntry({
      draft: createBlankDraft(mode),
      fromLibrary,
      canReturn: !entry,
      replacing: true,
    })
    setViewMode('editor')
    setStancePreview(null)
    setServeSettingsOpen(false)
    setToast(null)
  }

  function newFromNotebook() {
    setManager(null)
    showStartingCourt(true)
  }

  function startRoutine(value) {
    const { myHand, hand, rubbers } = entry.draft
    if (tourSandboxRef.current) {
      setExampleSession({
        title: '新手引导体验',
        isTourSandbox: true,
        origin: tourSandboxRef.current,
        draft: createDraft(value, myHand, hand, rubbers),
      })
      setReplaceMode(null)
      focusActiveStep.current = true
      activateMode(value)
      setServePart('family')
      return
    }
    setExampleSession(null)
    setDrafts(old => ({ ...old, [value]: createDraft(value, myHand, hand, rubbers) }))
    manualPlayerEditRef.current[value] = manualPlayerEditRef.current.entry
    fromNotebook.current[value] = Boolean(entry.fromLibrary)
    setReplaceMode(null)
    focusActiveStep.current = true
    activateMode(value)
    setServePart('family')
  }

  function startExample(example, exampleDraft) {
    if (!exampleDraft) {
      showToast('当前器材下无法生成完整示例，请调整双方设置后重试。')
      return
    }
    const origin = exampleSession?.origin ?? { entry, mode, pendingFinal, undoSnapshot, servePart, serveSettingsOpen, viewMode }
    setExampleSession({ title: example.title, origin, draft: exampleDraft })
    setReplayReset(n => n + 1)
    focusActiveStep.current = true
    activateMode(exampleDraft.mode)
    setViewMode('editor')
  }

  function exitExample() {
    const origin = exampleSession.origin
    setExampleSession(null)
    setPendingFinal(origin.pendingFinal ?? null)
    setUndoSnapshot(origin.undoSnapshot ?? null)
    setServeSettingsOpen(Boolean(origin.serveSettingsOpen))
    setServePart(origin.servePart ?? null)
    setStancePreview(null)
    setToast(null)
    setReplayReset(n => n + 1)
    setMode(origin.mode)
    setEntry(origin.entry)
    if (origin.viewMode) setViewMode(origin.viewMode)
  }

  function chooseStarter(value) {
    if (tourSandboxRef.current) {
      startRoutine(value)
      return
    }
    const existing = drafts[value]
    if (!hasDraftWork(existing)) {
      startRoutine(value)
    } else if (!entry?.replacing) {
      setMode(value)
      setEntry(null)
      setServePart(null)
    } else if (hasUnsavedWork(existing) || pendingFinal?.base === existing) {
      setReplaceMode(value)
    } else {
      startRoutine(value)
    }
  }

  function savedRoutine(item) {
    if (librarySavePending) {
      if (librarySaveTokenRef.current !== librarySavePending.token || !item?.id) return
      librarySaveTokenRef.current = null
      const pendingSave = librarySavePending
      setLibrarySavePending(null)
      setManager(null)
      refreshRecords()
      const currentLib = libraryStateRef.current
      const sameRoute = libraryRouteSignature(currentLib) === pendingSave.routeSignature
      if (!sameRoute) {
        showToast(`已保存「${item.title}」`, [
          { label: '查看套路', onClick: () => { setToast(null); openNotebookAt(item.id, 'route') } },
          { label: '记一次实战', onClick: () => { setToast(null); openNotebookAt(item.id, 'round') } },
        ])
        return
      }
      if (currentLib.tutorial?.active && pendingSave.isTutorial) {
        const { state: nextLib, completed } = advanceLibraryTutorial(currentLib, { saved: true })
        updateLibrary(nextLib)
        if (completed) {
          libTutorialPref.write(true)
          libTutorialCompletedPref.write(true)
          showToast(`已保存「${item.title}」，已进入套路库`, [
            { label: '查看套路', onClick: () => { setToast(null); openNotebookAt(item.id, 'route') } },
            { label: '记一次实战', onClick: () => { setToast(null); openNotebookAt(item.id, 'round') } },
          ])
        }
      } else {
        setToast(null)
        librarySavedTrackerRef.current = {
          id: item.id,
          savedAtVersion: recordsVersionRef.current,
          seen: false,
        }
        updateLibrary(prev =>
          libraryRouteSignature(prev) === pendingSave.routeSignature
            ? markLibraryRouteSaved(prev, item)
            : prev,
        )
      }
      return
    }
    const wasTourSandbox = Boolean(exampleSession?.isTourSandbox)
    const wasExample = Boolean(exampleSession)
    const empty = createBlankDraft(item.mode)
    const openedFromNotebook = !wasExample && fromNotebook.current[item.mode]
    if (wasTourSandbox) {
      closeEditorTour(true)
    } else if (wasExample) {
      exitExample()
    } else {
      if (editorTour?.active) closeEditorTour(true)
      manualPlayerEditRef.current[item.mode] = false
      manualPlayerEditRef.current.entry = false
      setDrafts(old => ({ ...old, [item.mode]: empty }))
      setEntry({ draft: empty })
    }
    if (!wasExample) setServePart('family')
    refreshRecords()
    if (openedFromNotebook) {
      setManager('library')
      setManagerTarget({ id: item.id, tab: 'route', nonce: Date.now() })
    } else {
      setManager(null)
      showToast(`已保存「${item.title}」`, [
        { label: '查看套路', onClick: () => { setToast(null); openNotebookAt(item.id, 'route') } },
        { label: '记一次实战', onClick: () => { setToast(null); openNotebookAt(item.id, 'round') } },
      ])
    }
    if (!wasExample) fromNotebook.current[item.mode] = false
  }

  function selectRoute(index) {
    update(value => switchRoute(value, index))
    setServePart(null)
    setStancePreview(null)
  }

  function addAlternative() {
    const nextDraft = addRoute(draft)
    if (nextDraft === draft) return
    focusActiveStep.current = true
    update(() => nextDraft)
    setServePart(null)
  }

  function addSameIncomingPlan() {
    const nextDraft = addResponseRoute(draft)
    if (nextDraft === draft) return
    focusActiveStep.current = true
    update(() => nextDraft)
    setServePart(null)
  }

  function addNewIncomingBranch(opts) {
    const nextDraft = addIncomingBranch(draft, opts)
    if (nextDraft === draft) return
    focusActiveStep.current = true
    update(() => nextDraft)
    setServePart(null)
  }

  function reorderDraftRoute(routeIndex, direction, eligibleRoutes) {
    update(value => reorderRouteInGroup(value, routeIndex, direction, eligibleRoutes ? { eligibleRoutes } : undefined))
  }

  function removeDraftRoute(routeIndex) {
    const targetTail = tails[routeIndex]
    if (targetTail?.length && !window.confirm('从这条套路移除这条方案？')) return
    const snap = { mode, draft, isExample: Boolean(exampleSession) }
    setUndoSnapshot(snap)
    update(value => removeRouteAt(value, routeIndex), { keepToast: true, keepUndo: true })
    showToast('已移除方案', [{ label: '撤销', onClick: () => restoreUndo(snap) }])
  }

  function saveRoutes() {
    const unfinished = routeChecks.findIndex(route => !route.complete)
    if (unfinished === -1) {
      setManager('save')
    } else {
      selectRoute(unfinished)
      showToast(`请先完成或调整线路 ${unfinished + 1}。`)
    }
  }

  function continueRally() {
    if (aiming) return
    const nextDraft = appendStep(draft)
    if (nextDraft === draft) return
    focusActiveStep.current = true
    update(() => nextDraft)
  }

  function visitStep(index) {
    replayRef.current?.select(index)
    if (index === draft.active || !canVisit(draft, index, results)) return
    focusActiveStep.current = true
    setServeSettingsOpen(false)
    update(value => goTo(value, index))
    setServePart(null)
    setStancePreview(null)
  }

  function showIdeas() {
    setIdeas(getIdeas(draft, records, pickedGroups))
    setDialog('ideas')
  }

  const saveDraft = { mode, myHand: draft.myHand, hand: draft.hand, steps: buildRoutineSteps(draft), ...(draft.saved ? { id: draft.saved.id, revision: draft.saved.revision, title: draft.saved.title, note: draft.saved.note, category: draft.saved.category, status: draft.saved.status } : {}) }
  const focus = focusedStep(editingDraft)
  const courtIndex = draft.active >= 0 ? draft.active : Math.max(0, focus)
  const idea = dialog === 'idea-preview' ? previewIdea : null
  const openFlight = () => setDialog('court')
  const shouldStickyCourt = !keyboardOpen
  const activeStepName = draft.active >= 0 ? titleAt(draft, draft.active) : (draft.saved?.title || '套路总览')

  const invalidDirectionLabel = editingStatus.invalidIndex >= 0 && editingStatus.invalidIndex !== draft.active
    ? (editingStatus.invalidIndex > draft.active
      ? `前往调整第 ${editingStatus.invalidIndex + 1} 板`
      : `返回检查第 ${editingStatus.invalidIndex + 1} 板`)
    : null

  const replayAvailable = !entry && !aiming && status.complete
  const captionTone = editingStatus.invalidIndex === courtIndex && editingStatus.error
    ? 'error'
    : aiming
      ? 'preview'
      : undefined
  const court = !entry && <WorkbenchLanding
    draft={editingDraft}
    index={courtIndex}
    results={editingResults}
    onPoint={point}
    inspector={<EditorAdjust key={`${mode}-${draft.active}-${draft.routeIndex}-${Boolean(aiming)}`} draft={editingDraft} onPoint={point} stance={Boolean(stancePreview)}/>}
    caption={editorCaption(editingDraft, editingResults, editingStatus, Boolean(aiming))}
    captionTone={captionTone}
    preview={Boolean(aiming)}
    hasError={editingStatus.invalidIndex === courtIndex}
    invalidKind={editingStatus.invalidKind}
    onReview={editingDraft.steps.length ? openFlight : undefined}
    foldable={draft.active >= 0 && !serveSettingsOpen && !editorTour?.active}
    showStance={Boolean(stancePreview && draft.active === 0)}
  />

  const liveLibrarySavedRecord = useMemo(() => {
    const rec = libraryState.savedRecord
    if (!rec?.id) return null
    const live = records.find(item => item.id === rec.id)
    return live ? { id: rec.id, title: live.title || rec.title } : rec
  }, [libraryState.savedRecord, records])

  const defaultSimplification = useMemo(
    () => (preferences.loaded ? describeBeginnerRubberSimplification(myDefaults) : null),
    [preferences.loaded, myDefaults],
  )
  const mainScreenSimplification = useMemo(() => {
    if (!defaultSimplification || libraryManualMeRubber) return null
    const expected = defaultSimplification.items.every(
      item => (libraryState.rubbers?.me?.[item.face] ?? 'inverted') === item.mappedId,
    )
    return expected ? defaultSimplification : null
  }, [defaultSimplification, libraryManualMeRubber, libraryState.rubbers])
  const inLibrary = viewMode === 'library'
  const inPractice = inLibrary && Boolean(libraryState.tutorial?.active)
  const libraryDone = inLibrary && libraryState.step === 'done'
  const practiceProgress = inPractice
    ? (libraryDone ? '完成' : `${libraryState.step + 1}/${libraryStepCount(libraryState.mode)}`)
    : ''
  const libraryBack = inLibrary && libraryState.step !== 0
  const previousBoard = libraryState.step === 'done' ? libraryState.selectedCards.length - 1 : libraryState.step - 1
  const activeSaveDraft = librarySavePending?.draft ?? saveDraft
  const playersModalDraft = inLibrary ? libraryState.draft : draft

  useLayoutEffect(() => {
    if (inLibrary || !panelRef.current) return
    const panel = panelRef.current
    panel.scrollTop = 0
    const change = draft.active < 0 && panel.querySelector('.rally-overview-list li[data-change]')
    if (change) {
      const offset = change.getBoundingClientRect().bottom - panel.getBoundingClientRect().bottom
      if (offset > 0) panel.scrollTop = Math.ceil(offset)
    }
    if (window.scrollY && window.matchMedia('(min-height: 540px)').matches) {
      window.scrollTo({ top: 0, behavior: 'instant' })
    }
  }, [inLibrary, mode, draft.active, draft.routeIndex, viewMode, atEntry])

  useLayoutEffect(() => {
    if (inLibrary || !serveSettingsOpen || !panelRef.current) return
    panelRef.current.scrollTop = 0
  }, [inLibrary, serveSettingsOpen])

  useEditorLayout(true, panelRef, editingDraft, Boolean(aiming), Boolean(editorTour?.active), inLibrary)

  const routeTools = (multiRoute || canAddRoute) && <section className="rally-route-bar" aria-label="多条线路切换">
    {multiRoute && draft.steps[0] ? (
      <RouteGroupNav
        context={{ ...draft, steps: buildRoutineSteps(draft) }}
        routes={tails.map(tail => [draft.steps[0], ...tail])}
        activeRoute={draft.routeIndex}
        routeChecks={routeChecks}
        onSelect={selectRoute}
        onReorder={!aiming ? reorderDraftRoute : undefined}
        onRemove={!aiming ? removeDraftRoute : undefined}
        onAddResponse={canAddRoute ? addSameIncomingPlan : undefined}
        onAddIncoming={canAddRoute ? () => addNewIncomingBranch() : undefined}
        onAddMyReceive={canAddRoute && mode === 'receive' ? () => addNewIncomingBranch({ myReceive: true }) : undefined}
        canAdd={canAddRoute}
        compact
      />
    ) : (
      <div className="rally-route-bar-actions">
        {canAddRoute && <button type="button" className="rally-link-button" onClick={addSameIncomingPlan}>＋ 同来球加方案</button>}
        {canAddRoute && <button type="button" className="rally-link-button" onClick={() => addNewIncomingBranch()}>＋ {mode === 'receive' ? '新增对手第三板' : '新增对手接发'}</button>}
        {canAddRoute && mode === 'receive' && <button type="button" className="rally-link-button" onClick={() => addNewIncomingBranch({ myReceive: true })}>＋ 新增我方接发</button>}
      </div>
    )}
  </section>

  const dockStatus = !inLibrary && !entry
  const canCycle = dockStatus && multiRoute && !aiming && status.complete && routeChecks.every(route => route.complete)
  const nextLine = canCycle ? (draft.routeIndex + 1) % tails.length : -1
  const differs = canCycle && draft.active < 0 ? routeDifference(tails[draft.routeIndex], tails[nextLine]) : null
  const showAdjustUndo = dockStatus && serveSettingsOpen && draft.active === 0 && undoSnapshot && !editingStatus.error && !aiming
  const showIdleUndo = dockStatus && !showAdjustUndo && !toast && !editingStatus.error && !aiming &&
    undoSnapshot?.mode === mode && undoSnapshot.isExample === Boolean(exampleSession)
  const canUndoMovement = dockStatus && pointHistory?.after === editingDraft && (aiming || !undoSnapshot)

  function undoMovement() {
    if (!canUndoMovement) return
    if (aiming) {
      setPendingFinal({ ...pendingFinal, trial: pointHistory.before })
      setToast(null)
    } else {
      update(() => pointHistory.before)
    }
    setPointHistory(null)
  }

  const notification = toast && <div className="rally-toast" role="status">
    <span className="rally-toast-text">{toast.text}</span>
    {toast.actions?.length > 0 && <div className="rally-toast-actions">
      {toast.actions.map((action, idx) => (
        <button key={idx} type="button" className="rally-toast-action" onClick={action.onClick}>{action.label}</button>
      ))}
    </div>}
    <button type="button" className="rally-toast-close" onClick={dismissToast} aria-label="关闭提示"><X size={16}/></button>
  </div>

  const errorActions = editingStatus.error && <div className="rally-inline-error" role="alert">
    <div className="rally-inline-error-head">
      <AlertCircle size={16} aria-hidden="true"/>
      <p>{editingStatus.error}</p>
    </div>
    <div className="rally-inline-error-actions">
      {!aiming && editingStatus.retimedStep && editingStatus.invalidIndex === draft.active &&
        <button type="button" onClick={() => reviseStep(chooseStroke(draft, draft.active, editingStatus.retimedStep))}>重选触球时机</button>}
      {invalidDirectionLabel && <button type="button" onClick={() => visitStep(editingStatus.invalidIndex)}>{invalidDirectionLabel}</button>}
      {undoSnapshot && <button type="button" onClick={() => restoreUndo(undoSnapshot)}><RotateCcw size={13} aria-hidden="true"/>撤销微调</button>}
    </div>
  </div>

  const panelHeading = action => <header className="rally-panel-header">
    <div className="rally-panel-heading" tabIndex={-1}>
      <EditorTitle
        draft={editingDraft}
        preview={Boolean(aiming)}
        title={draft.active >= 0 ? activeStepName : (exampleSession?.title || activeStepName)}
        settings={serveSettingsOpen}
      />
    </div>
    {draft.active === 0 && draft.setup.family && <button
      type="button"
      aria-expanded={serveSettingsOpen}
      className="editor-settings-btn"
      ref={settingsButton}
      onClick={() => setServeSettingsOpen(!serveSettingsOpen)}
    >
      <Settings2 size={17} aria-hidden="true"/>{serveSettingsOpen ? '返回手法' : '发球设置'}
    </button>}
    {draft.active === 1 && draft.mode === 'serve' && <button
      type="button"
      className="rally-repertoire-chip"
      aria-label={`对手常用解法，${isReceiveFiltered ? `${activeGroupCount} / ${availableGroups.length}` : '全部'}`}
      data-filtered={isReceiveFiltered || undefined}
      onClick={() => openPlayers(true)}
    >
      <SlidersHorizontal size={13} aria-hidden="true"/>
      <span>常用解法 · {isReceiveFiltered ? `${activeGroupCount}/${availableGroups.length}` : '全部'}</span>
    </button>}
    {action}
  </header>

  return <div
    className="rally-app"
    data-library={inLibrary || undefined}
    data-editor={!inLibrary || undefined}
    data-home={(!inLibrary && atEntry) || undefined}
    data-keyboard={keyboardOpen || undefined}
    data-has-toast={(inLibrary && Boolean(toast)) || undefined}
  >
    <header className="rally-topbar">
      <div className="rally-topbar-inner">
        <div className="rally-topbar-left">
          {libraryBack ? <button className="rally-icon-button" type="button" aria-label="上一步"
            data-testid="blib-back-btn" onClick={() => updateLibrary(prev => rewindLibraryStep(prev, previousBoard, pickedGroups))}>
            <ArrowLeft size={21} aria-hidden="true"/>
          </button> : <img src="./icon-v4.svg" width="24" height="24" alt="柠的套路" className="rally-brand-icon"/>}
          {inPractice ? <strong data-testid="blib-tutorial-banner">实操教程<span className="blib-tut-progress" data-testid="blib-tutorial-progress">{practiceProgress}</span></strong> :
          <div className="rally-mode-switch rally-view-switch" role="group" aria-label="切换套路库或自己编">
            <button type="button" data-testid="view-tab-library" aria-pressed={inLibrary} onClick={() => switchViewMode('library', { persist: true })}>套路库</button>
            <button type="button" data-testid="view-tab-editor" aria-pressed={!inLibrary} onClick={() => switchViewMode('editor', { persist: true })}>自己编</button>
          </div>}
        </div>
        <div className="rally-topbar-right">
          {topBarRight}
          {dockStatus && exampleSession && <button className="editor-short-exit" type="button"
            onClick={exampleSession.isTourSandbox ? () => closeEditorTour(true) : exitExample}>
            {exampleSession.isTourSandbox ? '退出引导' : exampleSession.isLibrarySignIn ? '返回套路库' : '退出示例'}
          </button>}
          {showAdjustUndo && <button type="button" aria-label="撤销发球调整" className="editor-trim-undo editor-small-undo" onClick={() => restoreUndo(undoSnapshot)}>
            <RotateCcw size={16} aria-hidden="true"/>撤销
          </button>}
          {showIdleUndo && <button type="button" className="editor-move-undo" onClick={() => restoreUndo(undoSnapshot)} aria-label="撤销上一次修改">
            <RotateCcw size={16} aria-hidden="true"/><span>撤销</span>
          </button>}
          {canUndoMovement && <button type="button" className="editor-move-undo" onClick={undoMovement} aria-label="撤销本次落点微调">
            <RotateCcw size={16} aria-hidden="true"/><span>撤销</span>
          </button>}
          {inPractice && !libraryDone ? <button className="blib-skip" type="button" data-testid="blib-tutorial-skip" onClick={handleSkipLibraryTutorial}>跳过教程</button> :
          <button className="rally-library-button" aria-label="我的笔记" title="我的笔记" type="button" onClick={() => openNotebookAt(null)}>
            <Library size={16} aria-hidden="true"/>我的笔记
          </button>}
          <OverflowMenu
            switchingExample={Boolean(dockStatus && exampleSession && !exampleSession.isTourSandbox && !exampleSession.isLibrarySignIn)}
            onHandoff={() => handoffLibraryToEditor(getLibraryStepView(libraryState, pickedGroups).activeCard)}
            inLibrary={inLibrary}
            inPractice={inPractice}
            libraryStep={libraryState.step}
            entry={Boolean(entry)}
            hasSteps={Boolean(draft.steps.length)}
            onGuide={handleGuideAction}
            onExamples={() => setDialog('examples')}
            onIdeas={showIdeas}
            onCourt={openFlight}
            onPlayers={() => openPlayers(false)}
            onNew={() => showStartingCourt()}
            onAbout={() => setDialog('about')}
            defaultNotebook={defaultNotebook}
            defaultNotebookError={defaultNotebookError}
            onToggleDefaultNotebook={toggleDefaultNotebook}
          />
        </div>
      </div>
    </header>

    {inLibrary && toast && <div
      className="rally-toast blib-toast"
      role="status"
      aria-live="polite"
      data-testid="blib-toast"
      onMouseEnter={() => setToastPaused(true)}
      onMouseLeave={() => setToastPaused(false)}
      onFocus={() => setToastPaused(true)}
      onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) setToastPaused(false)
      }}
    >
      <span className="blib-toast-icon" aria-hidden="true"><Check size={14}/></span>
      <span className="rally-toast-text">{toast.text}</span>
      {toast.actions?.length > 0 && <div className="rally-toast-actions">
        {toast.actions.map((action, idx) => (
          <button key={idx} type="button" className="rally-toast-action" onClick={action.onClick}>{action.label}</button>
        ))}
      </div>}
      <button type="button" className="rally-toast-close" onClick={dismissToast} aria-label="关闭提示"><X size={16}/></button>
    </div>}

    <main className="rally-main" data-entry={!inLibrary && Boolean(entry)} data-view={viewMode}>
      {inLibrary ? <BeginnerLibrary
        state={libraryState}
        preferences={pickedGroups}
        onSelectMode={value => updateLibrary(prev => selectLibraryMode(prev, value))}
        onSelectFamily={fam => updateLibrary(prev => selectLibraryFamily(prev, fam))}
        onPreviewIndex={idx => updateLibrary(prev => setLibraryPreview(prev, idx))}
        onConfirmCard={card => updateLibrary(prev => confirmLibraryCard(prev, card))}
        onRewindStep={stepIdx => updateLibrary(prev => rewindLibraryStep(prev, stepIdx, pickedGroups))}
        onOpenSettings={() => openPlayers(false)}
        onRestorePreferences={async () => { if (!await preferences.save(preferences.snapshot, { groups: [] })) openPlayers(true) }}
        onSaveRoutine={handleLibrarySave}
        onDiscardRoutine={handleLibraryDiscard}
        onEditInWorkbench={handoffLibraryToEditor}
        savedRecord={liveLibrarySavedRecord}
        onOpenSaved={openNotebookAt}
        saveBusy={Boolean(librarySavePending)}
        defaultSimplification={mainScreenSimplification}
      /> : entry ? <div className="rally-landing" data-tour="editor-landing">
        {entry.canReturn && <div className="rally-landing-back">
          <button type="button" className="rally-link-button" onClick={() => { if (entry.fromLibrary) setManager('library'); setEntry(null) }}>
            <ArrowLeft size={15} aria-hidden="true"/>{entry.fromLibrary ? '返回笔记本' : '返回草稿'}
          </button>
        </div>}
        <EditorLandingHeading/>
        <StartingCourt
          draft={draft}
          onPick={chooseStarter}
          header={<CourtPlayersBar draft={draft} onOpenSettings={() => openPlayers(false)} tourId="editor-players"/>}
        />
        <LandingExtras
          records={records}
          onOpenNotebook={() => openNotebookAt(null)}
          onOpenRoutine={openNotebookAt}
          onOpenGuide={startEditorTour}
        />
      </div> : <div
        className="rally-workspace"
        ref={workspaceRef}
        onKeyDown={event => {
          if (event.key !== 'Enter' || event.repeat || !event.target.matches('.tt-aim') || editorTour?.active) return
          const cta = footer.current?.querySelector('.primary:enabled')
          if (cta?.getClientRects().length) {
            event.preventDefault()
            cta.focus({ preventScroll: true })
          }
        }}
        data-active={draft.active}
        data-preview={Boolean(aiming)}
        data-complete={status.complete}
        data-actor={draft.active >= 0 ? actorAt(draft, draft.active) : undefined}
      >
        {exampleSession && <div className="rally-example-banner" role="region" aria-label={exampleSession.isTourSandbox ? '引导体验提示' : exampleSession.isLibrarySignIn ? '套路库登录续存提示' : '示例体验提示'}>
          <div className="rally-example-banner-text">
            <span className="rally-example-badge">{exampleSession.isTourSandbox ? '引导体验' : exampleSession.isLibrarySignIn ? '套路库' : '示例体验'}</span>
            <strong>{exampleSession.title}</strong>
            <span className="rally-example-hint">{exampleSession.isTourSandbox ? '退出引导后自动恢复你原来的草稿' : exampleSession.isLibrarySignIn ? '登录后可继续保存，不影响你已有的编辑草稿' : '可自由修改试玩，不影响你的草稿'}</span>
          </div>
          <div className="rally-example-banner-actions">
            {!exampleSession.isTourSandbox && !exampleSession.isLibrarySignIn && <button type="button" className="rally-link-button" onClick={() => setDialog('examples')}>换个示例</button>}
            <button type="button" className="rally-example-exit" onClick={exampleSession.isTourSandbox ? () => closeEditorTour(true) : exitExample}>{exampleSession.isTourSandbox ? '退出引导' : exampleSession.isLibrarySignIn ? '返回套路库' : '退出示例'}</button>
          </div>
        </div>}

        <EditorNav
          mode={mode}
          switchMode={switchMode}
          count={count}
          editingDraft={editingDraft}
          draft={draft}
          results={results}
          editingResults={editingResults}
          editingStatus={editingStatus}
          visitStep={visitStep}
          strip={strip}
          routeTools={routeTools}
          tails={tails}
          aiming={aiming}
          overview={<EditorScore draft={editingDraft} count={count} results={editingResults} visitStep={visitStep} aiming={aiming} inDialog/>}
        />

        <div className="rally-court-column">
          <div className="rally-court-stage" data-sticky={shouldStickyCourt} data-adjusting={serveSettingsOpen} data-tour="editor-court">
            <CourtPlayersBar draft={editingDraft} onOpenSettings={() => openPlayers(false)} tourId="editor-players"/>
            {replayAvailable
              ? <SimulatorCourt key={`${mode}:${draft.saved?.id ?? ''}:${draft.routeIndex}:${replayReset}`} draft={draft} resetKey={`${mode}:${replayReset}`} replayRef={replayRef}>{court}</SimulatorCourt>
              : court}
          </div>
          {draft.active < 0 && status.complete
            ? <EditorFacts draft={draft} results={results} changed={differs?.index}/>
            : <EditorScore draft={editingDraft} count={count} results={editingResults} visitStep={visitStep} aiming={aiming}/>}
        </div>

        <div className="rally-panel-column">
          <section className="rally-panel" ref={panelRef} aria-label={draft.active >= 0 ? `第${draft.active + 1}板，${activeStepName}` : (exampleSession ? '示例套路总览' : '已存套路总览')}>
            {draft.active <= 0 && panelHeading(null)}

            {draft.active < 0 ? <div className="rally-panel-body">
              {multiRoute && draft.steps[0] && (() => {
                const currentInfo = describeCurrentRoute({ ...draft, steps: buildRoutineSteps(draft) }, draft.routeIndex)
                if (canCycle && currentInfo) return <EditorLineSummary info={currentInfo} against={nextLine} difference={differs}/>
                return currentInfo ? (
                  <div className="current-route-strip" aria-label="当前查看线路">
                    <span className="current-route-badge">{currentInfo.rankLabel}</span>
                    <strong>{currentInfo.summaryText}</strong>
                  </div>
                ) : null
              })()}
              {(!canCycle || exampleSession) && <p className="rally-inline-message">{exampleSession ? '点任意一板试改，原草稿会保留。' : '点任意一板，修改技术和落点。'}</p>}
              <ol className="rally-overview-list">
                {draft.steps.map((shot, i) => (
                  <li key={i} data-change={differs?.index === i || undefined}>
                    <button type="button" onClick={() => visitStep(i)}>
                      <span className="editor-ball-number" data-actor={actorAt(draft, i)}>{i + 1}</span>
                      <strong>{titleAt(draft, i)}</strong>
                      <span>{playLabel(shot, actorAt(draft, i), draft)}</span>
                    </button>
                  </li>
                ))}
              </ol>
              {canCycle && <EditorLinePicker draft={draft} tails={tails} onPick={selectRoute} label={playLabel}/>}
              {status.error && <div className="rally-inline-error" role="alert">
                <div className="rally-inline-error-head">
                  <AlertCircle size={16} aria-hidden="true"/>
                  <p>{status.error}</p>
                </div>
                {status.invalidIndex >= 0 && <button type="button" onClick={() => visitStep(status.invalidIndex)}>前往调整第 {status.invalidIndex + 1} 板</button>}
              </div>}
            </div> : <div className="rally-panel-body">
              {draft.active === 0 ? (
                <div data-tour="editor-serve">
                  <ServeEditor
                    draft={draft}
                    outcome={results[0]}
                    onChange={changeServe}
                    part={servePart}
                    setPart={setServePart}
                    setPreview={setStancePreview}
                    settingsOpen={serveSettingsOpen}
                    onSettingsToggle={setServeSettingsOpen}
                    adjustUndo={showAdjustUndo && <span className="editor-adjust-notice" role="status">
                      <strong>{toast?.text || '已调整发球'}</strong>
                      <button type="button" className="editor-trim-undo" onClick={() => restoreUndo(undoSnapshot)}>
                        <RotateCcw size={15} aria-hidden="true"/>撤销
                      </button>
                    </span>}
                  />
                  {!draft.setup.family && !editorTour?.active && <button type="button" className="editor-openers" onClick={showIdeas}>
                    <Compass size={20} aria-hidden="true"/>看看推荐开局<ChevronRight size={16} aria-hidden="true"/>
                  </button>}
                </div>
              ) : (
                <div data-tour={finalBoard ? 'editor-final' : 'editor-decisions'}>
                  <DecisionEditor
                    key={`${mode}-${draft.active}`}
                    draft={editingDraft}
                    baseDraft={draft}
                    retimedStep={aiming ? null : retimedStep}
                    panelHeading={panelHeading}
                    results={editingResults}
                    options={options}
                    onChoose={choose}
                    onCustom={twiddle => setDialog(twiddle ? 'twiddle' : 'custom')}
                    onRestore={mode === 'serve' && draft.active === 1 && isReceiveFiltered && !activeGroupCount
                      ? async () => { if (!await preferences.save(preferences.snapshot, { groups: [] })) openPlayers(true) } : null}
                    finalRoutes={finalRoutes}
                    preferences={pickedGroups}
                    aiming={Boolean(aiming)}
                    onRemove={removeFinalRoute}
                    onReorder={reorderDraftRoute}
                  />
                </div>
              )}
            </div>}

            {draft.active === routeActionIndex && canAddRoute &&
              <div className="editor-branch"><AddServeRoute draft={draft} count={count} onAdd={addAlternative}/></div>}
            {!aiming && count > minimum && <div className="rally-panel-subactions">
              <button type="button" className="rally-link-button is-muted" onClick={() => update(removeLastStep)}>
                {draft.pendingStep ? '取消续板' : '移除末板'}
              </button>
            </div>}
          </section>

          <footer className="rally-page-footer">
            <span>{draft.saved ? `正在编辑：${draft.saved.title}` : `${BOARD_NAMES[count - 1]}板衔接 · ${routeCountSummary(buildRoutineSteps(draft), draft.mode).label}`}</span>
          </footer>

          {!showAdjustUndo && (errorActions || notification)}
          <div ref={footer} hidden={!aiming && draft.active >= 0 && !status.ready} className="rally-bottom-bar" role="region" aria-label="当前板操作">
            {aiming ? <div className="rally-bottom-bar-inner" data-tour="editor-final-confirm">
              <button type="button" className="rally-button" onClick={() => { setPendingFinal(null); setToast(null) }}>取消预览</button>
              <button type="button" className="rally-button primary rally-grow" disabled={!editingStatus.complete} onClick={confirmPreview}>
                {pendingFinal.replacing ? '应用修改' : '＋加入此线路'}
                <Check size={20} aria-hidden="true"/>
              </button>
            </div> : draft.active >= 0 && draft.active + 1 < count ? <div className="rally-bottom-bar-inner">
              {status.complete && <button type="button" className="rally-button" onClick={saveRoutes}><Bookmark size={16} aria-hidden="true"/>保存</button>}
              <button className="rally-button primary rally-grow" type="button" data-tour="editor-next" onClick={() => visitStep(draft.active + 1)}>
                轮到{roleName(actorAt(draft, draft.active + 1))}
                <ArrowRight size={15} aria-hidden="true"/>
              </button>
            </div> : <div className="rally-bottom-bar-inner">
              {status.complete && count < MAX_ROUTINE_STEPS && <button type="button" className="rally-button" onClick={continueRally}>
                <Plus size={15} aria-hidden="true"/>加一板
              </button>}
              {canCycle && <button type="button" className="rally-button editor-next-line" onClick={() => selectRoute(nextLine)}
                aria-label={`换线，切换到线路 ${nextLine + 1}，当前线路 ${draft.routeIndex + 1}`}
                title={`切换到线路 ${nextLine + 1}`}>
                <ArrowLeftRight size={17} aria-hidden="true"/>换线
              </button>}
              <button className="rally-button primary rally-grow" type="button" data-tour="editor-save" disabled={!status.complete} onClick={saveRoutes}>
                {tails.length === 1 ? '保存套路' : `保存 ${tails.length} 条线路`}
                <Bookmark size={19} aria-hidden="true"/>
              </button>
            </div>}
          </div>
        </div>
      </div>}
    </main>

    {!inLibrary && !dockStatus && notification}

    <RoutineStorage.Provider value={routines}>
      <RoutineManager
        editorSave={dockStatus && !librarySavePending}
        open={manager}
        initialTarget={managerTarget}
        signIn={signIn}
        storageCopy={storageCopy}
        defaultNotebook={defaultNotebook}
        defaultNotebookError={defaultNotebookError}
        onToggleDefaultNotebook={toggleDefaultNotebook}
        onBeforeSignIn={() => signIn.rememberDraft({
          ...activeSaveDraft,
          example: Boolean(exampleSession || librarySavePending),
          ...(librarySavePending ? { source: 'library' } : exampleSession ? { source: 'example' } : {}),
        })}
        onClose={() => {
          librarySaveTokenRef.current = null
          setManager(null)
          setManagerTarget(null)
          setLibrarySavePending(null)
        }}
        draftToSave={activeSaveDraft}
        defaultNewId={librarySavePending?.saveId ?? null}
        saveSessionKey={librarySavePending ? `lib-${librarySavePending.token}` : null}
        savedRoute={librarySavePending ? 0 : draft.routeIndex}
        savedStep={librarySavePending ? 0 : Math.max(0, focusedStep(draft))}
        onOpen={openRoutine}
        onNew={newFromNotebook}
        onSaved={savedRoutine}
        onDeleted={deletedItem => {
          if (deletedItem?.id) {
            if (librarySavedTrackerRef.current?.id === deletedItem.id) {
              librarySavedTrackerRef.current = null
            }
            updateLibrary(prev => clearLibrarySavedRecord(prev, deletedItem.id))
            refreshRecords()
          }
        }}
      />
    </RoutineStorage.Provider>

    {libraryHandoffPending && <Modal title="继续自编" close={() => setLibraryHandoffPending(null)}>
      <p className="rally-muted">
        {libraryHandoffPending.conflict.kind === 'editing-dirty'
          ? `「自己编」正在编辑已有套路「${libraryHandoffPending.conflict.title || '未命名套路'}」，且有未保存修改。要用套路库的当前线路替换吗？`
          : libraryHandoffPending.conflict.kind === 'editing-clean'
            ? `「自己编」正在编辑已有套路「${libraryHandoffPending.conflict.title || '未命名套路'}」。继续自编会退出当前套路的编辑并换为套路库线路，是否继续？`
            : '「自己编」的该模式已有未保存的草稿。要用套路库的当前线路替换吗？'}
      </p>
      <div className="rally-restart-actions">
        <button className="rally-button" type="button" onClick={() => setLibraryHandoffPending(null)}>
          {libraryHandoffPending.conflict.kind === 'unsaved-draft' ? '保留原草稿' : '保留原编辑'}
        </button>
        <button className="rally-button primary" type="button" onClick={() => applyLibraryHandoff(libraryHandoffPending.draft)}>替换并继续自编</button>
      </div>
    </Modal>}

    {signInDraft && <Modal title="选择要继续的草稿" close={() => setSignInDraft(null)}>
      <p className="rally-muted">账号已有一份同模式的未保存草稿。用登录前的草稿继续保存，会替换这份账号草稿。</p>
      <div className="rally-restart-actions">
        <button className="rally-button" type="button" onClick={() => finishSignInDraft(false)}>保留账号草稿</button>
        <button className="rally-button primary" type="button" onClick={() => finishSignInDraft(true)}>替换并继续保存</button>
      </div>
    </Modal>}

    {replaceMode && <Modal title="新建套路" close={() => setReplaceMode(null)}>
      <p className="rally-muted">所选模式已有未保存的草稿，继续新建会清空这份草稿。</p>
      <div className="rally-restart-actions">
        <button className="rally-button" type="button" onClick={() => setReplaceMode(null)}>返回选边</button>
        <button className="rally-button primary" type="button" onClick={() => startRoutine(replaceMode)}>确认新建</button>
      </div>
    </Modal>}

    {(dialog === 'custom' || dialog === 'twiddle') && <CustomTechnique retimedStep={retimedStep} finalBoard={finalBoard} startTwiddled={dialog === 'twiddle'} draft={draft} results={results} close={() => setDialog(null)} choose={choose}/>}
    {dialog === 'players' && <PlayerSettings draft={playersModalDraft} preferences={preferences} signIn={signIn} storageCopy={storageCopy} onHands={changeHands} onRubber={changeRubber} openRepertoire={playersOpenRepertoire} beginnerMode={inLibrary} simplification={inLibrary ? defaultSimplification : null} close={() => setDialog(null)}/>}
    {dialog === 'ideas' && <IdeasDialog draft={draft} ideas={ideas} onTechnique={tech => setIdeas(getIdeas(draft, records, pickedGroups, tech))} close={() => setDialog(null)}
      onPick={steps => {
        try { setPreviewIdea(applySteps(draft, steps)); setDialog('idea-preview') }
        catch (error) { setDialog(null); showToast(error.message) }
      }}/>}
    {idea && <Modal title="线路预览" close={() => setDialog(null)} wide>
      <RouteSummary mode={mode} hands={idea} steps={idea.steps}/>
      <div className="rally-full-court"><FlightReview draft={idea} initialFocus={idea.steps.length - 1}/></div>
      <div className="rally-restart-actions">
        <button className="rally-button" type="button" onClick={() => setDialog('ideas')}>返回推荐</button>
        <button className="rally-button primary" type="button" onClick={() => {
          update(() => idea); setServePart(null); setDialog(null)
        }}>{hasUnsavedWork(draft) || aiming ? '替换当前草稿' : '使用这条线路'}</button>
      </div>
    </Modal>}
    {dialog === 'court' && <Modal title={aiming ? '球路详情 · 预览' : '球路详情'} close={() => setDialog(null)} wide>
      {multiRoute && !aiming && draft.steps[0] && (
        <RouteGroupNav
          context={{ ...draft, steps: buildRoutineSteps(draft) }}
          routes={tails.map(tail => [draft.steps[0], ...tail])}
          activeRoute={draft.routeIndex}
          routeChecks={routeChecks}
          onSelect={selectRoute}
          compact
        />
      )}
      <div className="rally-full-court">
        <FlightReview key={`${mode}/${editingDraft.routeIndex}/${focus}`} draft={editingDraft}/>
      </div>
    </Modal>}
    {dialog === 'examples' && <ExamplesModal draft={playersModalDraft} close={() => setDialog(null)} onLoadExample={startExample}/>}
    {!inLibrary && editorTour?.active && !dialog && !manager && !signInDraft && !replaceMode && (
      <SpotlightTour
        tour={editorTour}
        ctx={editorTourCtx}
        onAdvance={() => setEditorTour(prev => {
          const next = advanceEditorTour(prev)
          if (!next?.active) {
            closeEditorTour(true)
            return null
          }
          return next
        })}
        onClose={() => closeEditorTour(true)}
      />
    )}
    {dialog === 'about' && <Modal title="关于推荐" close={() => setDialog(null)}>
      <div className="rally-about">
        <p>系统会根据来球的旋转、落点、速度和你的击球位置，推荐几种接法，并模拟后面的球路。</p>
        <p>排在前面的接法可以优先试试。实战中怎么选，还得看你能不能跑到位、用什么胶皮，以及哪种技术最熟。</p>
        <p>球路是模拟结果，推荐顺序也不代表实战胜率。</p>
      </div>
    </Modal>}
  </div>
}

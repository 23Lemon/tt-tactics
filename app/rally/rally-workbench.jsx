import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, Bookmark, Check, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Compass, Info, Library, Plus, Settings2, UserRound, X } from 'lucide-react'
import { contactSetbackCm, storedServeDistance, DEFAULT_POSITION, MAX_ROUTINE_STEPS, MAX_SERVE_ROUTES, SERVE_DISTANCE, SERVE_POSITION_LIMITS, STROKE_GROUPS, matchesStroke, handName, playerHand, responseRouteLabel, servePositionName, serveSpinName, shotName, strokeFace, strokeFitsRubber, strokeMeta, zoneName } from '../../lib/table-tennis/catalog.mjs'
import { RUBBERS, rubberFor } from '../../lib/table-tennis/rubbers.mjs'
import { secondBounceDescription, spinDescription } from '../../lib/table-tennis/physics.mjs'
import { emptySuggestionReason, optionsFor, techniqueDescription } from '../../lib/table-tennis/tactics.mjs'
import { availableReceiveGroups, checkedReceiveGroups, noReceiveGroups } from '../../lib/table-tennis/repertoire.mjs'
import { Modal, RouteSummary } from '../routine-controls.jsx'
import { FlightDetails, RallyThumbnail, StartingCourt, WorkbenchLanding } from './rally-diagram.jsx'
import { usePreferences } from '../use-preferences.js'
import { PACES, SERVES, STRENGTHS, STROKES, actorAt, addFinalShot, addRoute, appendStep, applySteps, assessChoice, boardCount, buildRoutineSteps, canVisit, cancelFinalShot, checkRoutes, chooseStroke, createDraft, finalShotRoutes, focusedStep, fromRoutine, getAnalysis, getIdeas, getShotExplanation, getStatus, getSuggestions, goTo, hasUnsavedWork, moveLanding, previewFinalShot, removeLastStep, removeRoute, routeMinimum, routeTails, setHands, setRubber, switchRoute, titleAt, updateServe } from './rally-domain.mjs'
import RoutineManager from './routine-manager.jsx'
import { RoutineStorage } from './routine-storage-context.js'
import { draftModes } from './draft-storage.mjs'
import './rally.css'

const roleName = actor => actor === 'me' ? '我方' : '对手'
const EMPTY_GROUPS = []
const BOARD_NAMES = '一二三四五六七八'
const hasDraftWork = draft => Boolean(draft.saved || draft.steps.length || draft.setup.family)

function Segments({ values, value, onChange, label }) {
  return <div className="rally-segments" role="group" aria-label={label}>
    {Object.entries(values).map(([key, name]) => (
      <button type="button" key={key} aria-pressed={key === value} onClick={() => onChange(key)}>{name}</button>
    ))}
  </div>
}

function ServeRouteChoices({ draft, tails, checks, onSelect }) {
  return <div className="rally-route-choices" role="group" aria-label="同一发球的线路">
    {tails.map((tail, index) => {
      const state = checks[index]
      return <button type="button" key={index} aria-pressed={index === draft.routeIndex} disabled={!draft.steps[0]} onClick={() => onSelect(index)}>
        <span>线路 {index + 1}{state.error ? ' · 待调整' : state.complete ? ' · 可行' : ' · 待选完'}</span>
        <strong>{responseRouteLabel(tail, draft, draft.mode) || '请选择下一板'}</strong>
      </button>
    })}
  </div>
}

function AddServeRoute({ draft, count, onAdd }) {
  const index = count - 2
  return <button type="button" onClick={onAdd}>另建{titleAt(draft, index)}线路</button>
}

function playLabel(shot, actor, draft) {
  const name = shotName(shot, actor, draft)
  const target = zoneName(shot.zone)
  if (!target) return name
  return shot.family ? name + ' · ' + target : name + ' → ' + target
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
            <button type="button" className="rally-button" onClick={() => onPick(idea.steps)}>查看线路<ArrowRight size={14}/></button>
          </details>
        </article>) : <p className="rally-muted">当前条件暂无新组合。</p>}
      </section>)}
    </div>
  </Modal>
}

function ServeEditor({ draft, onChange, part, setPart, setPreview, outcome }) {
  const setup = draft.setup
  const expanded = part || (!setup.family ? 'family' : !setup.spin ? 'spin' : null)
  const changedSettings = [
    setup.position !== DEFAULT_POSITION && servePositionName(setup.position),
    setup.distance !== SERVE_DISTANCE.default && `端线后 ${contactSetbackCm(setup.distance)} cm`,
    setup.pace !== 'normal' && PACES[setup.pace],
    setup.face === 'fh' && '正面发球',
    setup.spin !== 'dead' && setup.strength !== 'medium' && `${STRENGTHS[setup.strength]}旋转`,
  ].filter(Boolean).join(' · ')
  function endPreview(event) {
    const input = event.currentTarget
    // Clicking another slider can focus it after its pointerdown already opened the preview.
    setPreview(activeInput => activeInput === input ? null : activeInput)
  }
  const previewEvents = {
    onPointerDown: event => {
      const input = event.currentTarget
      input.setPointerCapture(event.pointerId)
      setPreview(input)
    },
    onPointerCancel: endPreview,
    onPointerUp: endPreview,
    onLostPointerCapture: endPreview,
    onKeyDown: event => {
      if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(event.key)) setPreview(event.currentTarget)
    },
    onKeyUp: endPreview,
    onBlur: endPreview,
  }
  const group = (key, title, options) => <div className="rally-field" key={key}>
    <button className="rally-field-toggle" type="button" aria-expanded={expanded === key} onClick={() => setPart(expanded === key ? null : key)}><span>{title}</span><strong>{key === 'family' ? SERVES[setup.family]?.name || '请选择' : setup.spin ? serveSpinName(setup, actorAt(draft, 0), draft) : '请选择'}</strong>{expanded === key ? <ChevronUp size={13} /> : <ChevronDown size={13} />}</button>
    {expanded === key && <div className={`rally-pick-list${key === "family" ? " rally-serve-picker" : ""}`}>{options.map(([value, label]) => <button key={value} type="button" aria-pressed={setup[key] === value} onClick={() => { onChange({ [key]: value }); setPart(key === 'family' ? 'spin' : null) }}>{label}{setup[key] === value && <Check size={13} />}</button>)}</div>}
  </div>
  return <>
    {group('family', '发球手法', Object.entries(SERVES).map(([key, value]) => [key, value.name]))}
    {setup.family && group('spin', '旋转', SERVES[setup.family].spins.map(spin => [spin, serveSpinName({ ...setup, spin }, actorAt(draft, 0), draft)]))}
    {setup.family === 'topspin' && outcome?.valid && outcome.short &&
      <p className="rally-inline-message">当前发球二跳留台。练奔球可把落点移向端线，保持球速。</p>}
    {setup.family && <details className="rally-disclosure rally-serve-settings"><summary>
      <Settings2 size={16} aria-hidden="true"/>
      <span><strong>发球设置</strong>{changedSettings && <small>{changedSettings}</small>}</span>
      <ChevronDown size={15} className="rally-serve-settings-chevron" aria-hidden="true"/>
    </summary><div className="rally-advanced-fields">
      {setup.family === 'backhand' && <label>发球触球面<select value={setup.face || 'bh'} onChange={event => onChange({ face: event.target.value })}>
        <option value="bh">反手胶面</option><option value="fh">正面胶皮（如传统直拍反手发球）</option>
      </select></label>}
      <label>球速<select aria-label="发球球速" value={setup.pace} onChange={event => onChange({ pace: event.target.value })}>{Object.entries(PACES).map(([key, name]) => <option key={key} value={key}>{name}</option>)}</select></label>
      {setup.spin !== 'dead' && <label>旋转强度<select aria-label="旋转强度" value={setup.strength} onChange={event => onChange({ strength: event.target.value })}>{Object.entries(STRENGTHS).map(([key, name]) => <option key={key} value={key}>{name}</option>)}</select></label>}
      <label>横向站位 · {servePositionName(setup.position)}<input {...previewEvents} type="range" aria-label="发球横向站位" min={SERVE_POSITION_LIMITS.min} max={SERVE_POSITION_LIMITS.max} step=".01" value={Math.min(setup.position, SERVE_POSITION_LIMITS.max)} onChange={event => onChange({ position: Number(event.target.value) })} /></label>
      <label>触球点 · 端线后 {contactSetbackCm(setup.distance)} 厘米<input {...previewEvents} type="range" aria-label="触球点距端线的水平距离" aria-valuetext={contactSetbackCm(setup.distance) + " 厘米"} min={contactSetbackCm(SERVE_DISTANCE.min)} max={contactSetbackCm(SERVE_DISTANCE.max)} step="1" value={contactSetbackCm(setup.distance)} onChange={event => onChange({ distance: storedServeDistance(Number(event.target.value)) })} /></label>
    </div></details>}
  </>
}

function DecisionEditor({ draft, results, options, onChoose, onCustom, finalRoutes, onRemove, aiming, onCancelAim, preferences }) {
  const incoming = results[draft.active - 1]
  const shot = draft.steps[draft.active]
  const actor = actorAt(draft, draft.active)
  const [more, setMore] = useState(false)
  const expandReceive = draft.mode === 'receive' && draft.active === 1 && incoming?.valid && options.length <= 3
  const suggestions = useMemo(() => more && expandReceive
    ? optionsFor(incoming, draft, preferences, { expanded: true }) : options,
  [more, expandReceive, incoming, draft, preferences, options])
  const selected = suggestions.find(option => option.tech === shot?.tech)
  const syncedExplanation = useMemo(() => shot ? getShotExplanation(draft, draft.active, results) : null, [draft, results, shot])
  const visible = more ? suggestions : options.filter((option, index) =>
    index < 3 || (aiming && selected === option) || finalRoutes?.some(({ shot: saved }) => saved.tech === option.tech))
  const rows = visible.flatMap(option => {
    const saved = finalRoutes?.filter(item => item.shot.tech === option.tech) ?? []
    return saved.length > 1
      ? saved.map(item => ({ option, saved: item, key: `${option.tech}-${item.route}` }))
      : [{ option, saved: saved[0], key: option.tech }]
  })
  for (const saved of finalRoutes ?? []) {
    if (!suggestions.some(option => option.tech === saved.shot.tech)) rows.push({ option: saved.shot, saved, key: `custom-${saved.route}` })
  }
  if (aiming && !selected) rows.push({ option: shot, key: shot.tech })

  return <>
    <div className="rally-incoming">
      {incoming?.valid ? <>
        <strong>{zoneName(incoming.zone)}</strong><span>{spinDescription(incoming)}</span>
        {secondBounceDescription(incoming) && <strong>{secondBounceDescription(incoming)}</strong>}
      </> : <strong>上一板待调整</strong>}
    </div>
    <div className="rally-decisions" role="group" aria-label={`${roleName(actor)}第${draft.active + 1}板接法`}>
      {rows.map(({ option, saved, key }) => {
        const picking = aiming && shot?.tech === option.tech && !saved
        const viewing = !aiming && saved?.route === draft.routeIndex
        const active = picking || viewing
        const chosen = finalRoutes ? saved?.shot : shot?.tech === option.tech ? shot : null
        const display = picking ? shot : chosen || option
        const title = display.label || STROKES[option.tech].name
        const target = zoneName(display.zone)
        return <div key={key} className="rally-option-row" data-current={active} data-final={Boolean(finalRoutes)}>
          <button type="button" className="rally-option" aria-pressed={Boolean(chosen)} aria-current={active || undefined}
            onClick={() => onChoose(chosen || option, saved?.route)}>
            <span>
              <strong>{title} <span className="rally-option-target">→ {target}</span></strong>
              <span className="rally-option-meta">
                {option.effort && <span>{option.effort}</span>}
                {option.priority && <span className="rally-priority">{actor === 'me' ? '优先考虑' : '优先预判'}</span>}
                {!option.priority && option.tied && <span>并列可选</span>}
                {option.conditional && <span className="rally-conditional">有条件</span>}
                {option.observedCount > 0 && <span>同发球此线 {option.observedCount}/{option.observationTotal} 次{option.observedTechCount > option.observedCount ? `（该动作共 ${option.observedTechCount}/${option.observationTotal} 次）` : ''}</span>}
              </span>
            </span>
            {!finalRoutes && <span className="rally-selection" aria-hidden="true"/>}
          </button>
          {saved && <button className="rally-route-check" type="button" data-checked="" aria-label={`移除线路：${title} → ${target}`} onClick={() => onRemove(saved.route)}>
            <span className="rally-selection" aria-hidden="true"><Check size={12}/></span>
          </button>}
          {picking && <button className="rally-route-check rally-cancel-aim" type="button" aria-label="取消选落点" onClick={onCancelAim}>取消</button>}
          {finalRoutes && !saved && !picking && <button className="rally-route-check" type="button"
            aria-label={`加入线路：${title} → ${target}`} onClick={() => onChoose(option)}>
            <span className="rally-selection" aria-hidden="true"/>
          </button>}
        </div>
      })}
    </div>
    {!suggestions.length && <p className="rally-inline-message">{emptySuggestionReason(incoming, draft, preferences)}</p>}
    {shot && !selected && !finalRoutes && <div className="rally-custom-selected"><span className="rally-selection" aria-hidden="true"/>{shotName(shot, actor, draft)}</div>}
    <div className="rally-choice-tools">{(options.length > 3 || expandReceive) && <button type="button" onClick={() => setMore(!more)} aria-expanded={more}>{more ? '收起建议' : '更多建议'}</button>}<button type="button" onClick={onCustom}>自选技术</button></div>
    {more && expandReceive && suggestions.length <= options.length && suggestions.length > 0 && <p className="rally-inline-message">这个落点下暂无其他可行建议。</p>}
    {shot && <details className="rally-disclosure"><summary>为什么这样选</summary><p>{syncedExplanation?.summary || selected?.reason || techniqueDescription(shot.tech)}</p>{selected?.condition && <p>{selected.condition}</p>}</details>}
  </>
}

function CustomTechnique({ draft, results, close, choose }) {
  const existing = draft.steps[draft.active]
  const [query, setQuery] = useState(''), [all, setAll] = useState(false), [tech, setTech] = useState(existing?.tech || ''), [label, setLabel] = useState(existing?.label || '')
  const [twiddle, setTwiddle] = useState(Boolean(existing?.face && existing.face !== strokeFace(existing.tech)))
  const actor = actorAt(draft, draft.active)
  const hasMixedRubbers = rubberFor(draft, actor, 'fh') !== rubberFor(draft, actor, 'bh')
  const faceFor = id => twiddle && hasMixedRubbers ? (strokeFace(id) === 'fh' ? 'bh' : 'fh') : undefined
  const assessments = useMemo(() => Object.fromEntries(
    Object.keys(STROKES).map(key => [key, assessChoice(draft, draft.active, key, results, faceFor(key))]),
  ), [results, draft, twiddle, hasMixedRubbers])
  return <Modal title="自选技术" close={close} wide>
    <div className="rally-custom-form"><input type="search" placeholder="搜索技术（如 轻挂、抢冲、快撕、快拨、侧兜）" aria-label="搜索技术" value={query} onChange={event => setQuery(event.target.value)} />
      {hasMixedRubbers && <label className="rally-check"><input type="checkbox" checked={twiddle} onChange={event => setTwiddle(event.target.checked)} />倒板用另一面胶皮（正手 {RUBBERS[rubberFor(draft, actor, 'fh')].name} ／ 反手 {RUBBERS[rubberFor(draft, actor, 'bh')].name}）</label>}
      <label className="rally-check"><input type="checkbox" checked={all} onChange={event => setAll(event.target.checked)} />显示不适用的技术及原因（含胶面未标定／不存在）</label>
      <div className="rally-technique-list">{STROKE_GROUPS.map(group => {
        const items = group.strokes.filter(id => (all || (strokeFitsRubber(id, actor, draft, faceFor(id)) && assessments[id].allowed)) && matchesStroke(id, query))
        return items.length ? <section key={group.name}><h3>{group.name}</h3>{items.map(id => {
          const meta = strokeMeta(id)
          const layers = [meta?.footwork !== 'standard' && meta?.footworkLabel, meta?.timingLabel, meta?.contactLabel].filter(Boolean).join(' · ')
          return <button key={id} type="button" disabled={!assessments[id].allowed} aria-pressed={tech === id} onClick={() => setTech(id)}><strong>{STROKES[id].name}</strong><small>{assessments[id].reason || (layers ? `${layers} — ${techniqueDescription(id)}` : techniqueDescription(id))}</small>{tech === id && <span className="rally-selection rally-technique-selected" aria-hidden="true"/>}</button>
        })}</section> : null
      })}</div>
      {tech && <><label>自定义叫法（选填）<input value={label} aria-label="自定义叫法" maxLength={28} onChange={event => setLabel(event.target.value)} /></label><button className="rally-button primary" type="button" disabled={!assessments[tech]?.allowed} onClick={() => choose({ tech, label, face: faceFor(tech) })}>选用这板</button></>}
    </div>
  </Modal>
}

const rubberName = id => RUBBERS[id].shortName ?? RUBBERS[id].name

function PlayerSettings({ draft, preferences, signIn, onHands, onRubber, close }) {
  const [groups, setGroups] = useState(null)
  const selectedGroups = checkedReceiveGroups(groups ?? preferences.snapshot?.groups)
  const availableGroups = availableReceiveGroups(draft)
  function toggleGroup(key) {
    setGroups(old => {
      const current = checkedReceiveGroups(old ?? preferences.snapshot?.groups)
      const next = current.includes(key) ? current.filter(group => group !== key) : [...current, key]
      return next.length ? next : [noReceiveGroups]
    })
  }
  return <Modal title="双方设置" close={close}>
    <div className="rally-settings-form">
      {['me', 'opponent'].map(actor => <fieldset className="rally-player-settings" key={actor}>
        <legend>{roleName(actor)}</legend>
        <Segments label={roleName(actor) + '持拍手'} values={{ right: '右手', left: '左手' }} value={playerHand(actor, draft)}
          onChange={value => onHands(actor === 'me' ? { myHand: value } : { hand: value })}/>
        <div className="rally-rubber-fields">{[['fh', '正手'], ['bh', '反手']].map(([face, label]) => {
          const rubber = rubberFor(draft, actor, face)
          return <label key={face}>{label}胶皮<span className="rally-rubber-select"><select aria-label={roleName(actor) + label + '胶皮'} value={rubber}
            onChange={event => onRubber(actor, face, event.target.value)}>
            {Object.entries(RUBBERS).map(([id, info]) => <option key={id} value={id}>{info.name}</option>)}
          </select><ChevronDown size={14} aria-hidden="true"/></span>{RUBBERS[rubber].description && <small>{RUBBERS[rubber].description}</small>}</label>
        })}</div>
      </fieldset>)}
      <details>
        <summary>对手常用解法</summary>
        <p className="rally-muted">默认所有技术对方都可能使用；可取消对方不使用的技术</p>
        <div className="rally-preferences">{availableGroups.map(([key, title]) =>
          <label key={key}><input type="checkbox" checked={selectedGroups.includes(key)}
            disabled={!preferences.snapshot || preferences.busy} onChange={() => toggleGroup(key)}/>{title}</label>
        )}</div>
      </details>
      {signIn && preferences.snapshot && <p className="rally-muted">{preferences.snapshot.account
        ? '接法偏好随 ChatGPT 账号同步。' : <a href={signIn.href} target="_top">登录 ChatGPT 同步接法偏好</a>}</p>}
      {preferences.error && <p className="rally-error" role="alert">{preferences.error}</p>}
      <button className="rally-button primary" type="button" disabled={preferences.busy} onClick={async () => { if (groups === null || await preferences.save(preferences.snapshot, groups)) close() }}>{preferences.busy ? '保存中…' : '完成'}</button>
    </div>
  </Modal>
}

export default function RallyWorkbench({ routines, draftStore, signIn }) {
  const [mode, setMode] = useState('serve')
  const [entry, setEntry] = useState(() => ({ draft: createDraft('serve') }))
  const [replaceMode, setReplaceMode] = useState(null)
  const [drafts, setDrafts] = useState(() => ({ serve: createDraft('serve'), receive: createDraft('receive') }))
  const [draftStorageReady, setDraftStorageReady] = useState(false)
  const [signInDraft, setSignInDraft] = useState(null)
  const previousDrafts = useRef(drafts)
  const didRestoreDrafts = useRef(false)
  const [stancePreview, setStancePreview] = useState(null)
  const [pendingFinal, setPendingFinal] = useState(null)
  const [collapsedPanel, setCollapsedPanel] = useState(null)
  const [servePart, setServePart] = useState('family')
  const [dialog, setDialog] = useState(null), [manager, setManager] = useState(null), [message, setMessage] = useState(''), [records, setRecords] = useState([]), [adjustment, setAdjustment] = useState('read')
  const fromNotebook = useRef({ serve: false, receive: false })
  const rally = useRef(null)
  const focusActiveStep = useRef(false)
  const draft = entry?.draft ?? drafts[mode]
  const otherMode = mode === 'serve' ? 'receive' : 'serve'
  const otherModeName = otherMode === 'serve' ? '我发球' : '我接发'
  const quickSwitch = !entry && !stancePreview && !draft.saved && draft.active === 0 &&
    !draft.steps.length && !draft.setup.spin
  const results = useMemo(() => getAnalysis(draft), [draft])
  const status = useMemo(() => getStatus(draft, results), [draft, results])
  const tails = useMemo(() => routeTails(draft), [draft])
  const routeChecks = useMemo(() => checkRoutes(draft, status), [draft, status])
  const multiRoute = tails.length > 1
  const minimum = routeMinimum(draft)
  const count = boardCount(draft)
  const finalBoard = draft.active >= minimum - 1 && draft.active === count - 1
  const finalRoutes = finalBoard ? finalShotRoutes(draft) : null
  const showAllRoutes = multiRoute && finalRoutes?.length !== tails.length
  const aiming = pendingFinal?.base === draft ? pendingFinal.trial : null
  const editingDraft = aiming ?? draft
  const editingResults = aiming ? getAnalysis(aiming) : results
  const editingStatus = aiming ? getStatus(aiming, editingResults) : status
  const panelKey = `${mode}-${draft.active}`
  const panelClosed = collapsedPanel === panelKey
  const routeActionIndex = count - 1
  const canAddRoute = !aiming && tails.length < MAX_SERVE_ROUTES && routeChecks.every(route => route.complete)
  const preferences = usePreferences(dialog === 'players', !signIn)
  const pickedGroups = preferences.snapshot?.groups || EMPTY_GROUPS
  const options = useMemo(() => getSuggestions(draft, draft.active, pickedGroups, results, records), [draft, results, pickedGroups, records])
  const [ideas, setIdeas] = useState(null)
  const [previewIdea, setPreviewIdea] = useState(null)
  const canStoreRoutines = !signIn || signIn.signedIn
  const librarySequence = useRef(0)
  const refreshRecords = useCallback(() => {
    const request = ++librarySequence.current
    routines.listRoutines().then(items => {
      if (request === librarySequence.current) setRecords(items)
    }).catch(() => {})
  }, [routines])
  useEffect(() => {
    if (!canStoreRoutines) return
    refreshRecords()
    return routines.subscribeRoutines(refreshRecords)
  }, [canStoreRoutines, refreshRecords, routines])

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
      setMode(resume)
      setEntry(null)
      setServePart(null)
    }
    setDraftStorageReady(true)
    if (!signIn?.signedIn) return
    try {
      const pending = signIn.readDraft(restored)
      if (pending?.conflict) setSignInDraft(pending.draft)
      else if (pending) {
        openSignInDraft(pending.draft)
        signIn.clearDraft()
      }
    } catch { /* Account drafts remain usable when session storage is unavailable. */ }
  }, [draftStore, signIn, openSignInDraft])
  useLayoutEffect(() => {
    if (!draftStorageReady) return
    for (const key of draftModes) {
      const previous = previousDrafts.current[key]
      if (previous !== drafts[key]) draftStore.store(key, previous, drafts[key])
    }
    previousDrafts.current = drafts
  }, [draftStorageReady, draftStore, drafts])

  function finishSignInDraft(useVisitorDraft) {
    if (useVisitorDraft) openSignInDraft(signInDraft)
    try { signIn.clearDraft() } catch { /* The visitor draft may be offered again on reload. */ }
    setSignInDraft(null)
  }
  useEffect(() => { if (!message) return; const id = setTimeout(() => setMessage(''), 4500); return () => clearTimeout(id) }, [message])
  function update(transform) { setPendingFinal(null); setDrafts(old => ({ ...old, [mode]: transform(old[mode]) })); setAdjustment('read'); setMessage('') }
  function point(index, u, v) {
    const nextDraft = moveLanding(editingDraft, index, u, v)
    const nextStatus = getStatus(nextDraft)
    if (aiming && !nextStatus.complete) {
      setPendingFinal({ base: draft, trial: nextDraft })
      return
    }
    update(() => aiming ? addFinalShot(draft, nextDraft) : nextDraft)
    if (nextStatus.invalidIndex === index) setMessage(nextStatus.error)
  }
  function choose(option, preferredRoute) {
    try {
      if (finalBoard) {
        const existing = finalRoutes.some(({ shot }) => shot.tech === option.tech)
        const next = previewFinalShot(draft, option, preferredRoute)
        if (existing) {
          update(() => next)
        } else {
          const checked = getStatus(next)
          if (checked.complete) update(() => addFinalShot(draft, next))
          else {
            setPendingFinal({ base: draft, trial: next })
            setMessage('')
            setDialog(null)
            return
          }
        }
      } else {
        update(() => chooseStroke(draft, draft.active, option))
      }
      setAdjustment('read')
      setMessage('')
      setDialog(null)
    } catch (error) { setMessage(error.message) }
  }
  function togglePanel() {
    setCollapsedPanel(panelClosed ? null : panelKey)
    requestAnimationFrame(() => rally.current?.querySelector(panelClosed ? '.rally-collapse-panel' : '.rally-expand-panel')?.focus({ preventScroll: true }))
  }
  function activateMode(value) {
    setPendingFinal(null)
    setCollapsedPanel(null)
    setMode(value)
    setEntry(null)
    setDialog(null)
    setServePart(null)
    setAdjustment('read')
    setStancePreview(null)
    setMessage('')
  }
  function switchMode(value) {
    if (!hasDraftWork(drafts[value])) fromNotebook.current[value] = fromNotebook.current[mode]
    focusActiveStep.current = true
    activateMode(value)
  }
  function changeHands(patch) {
    if (entry) {
      setEntry(previous => ({ ...previous, draft: setHands(previous.draft, patch) }))
    } else {
      setDrafts(old => Object.fromEntries(Object.entries(old).map(([key, value]) =>
        [key, setHands(value, key === mode ? patch : Object.hasOwn(patch, 'myHand') ? { myHand: patch.myHand } : {})])))
    }
    setServePart(null)
  }
  function changeRubber(actor, face, id) {
    if (entry) {
      setEntry(previous => ({ ...previous, draft: setRubber(previous.draft, actor, face, id) }))
    } else {
      setDrafts(old => Object.fromEntries(Object.entries(old).map(([key, value]) =>
        [key, key === mode || actor === 'me' ? setRubber(value, actor, face, id) : value])))
    }
    setServePart(null)
    setAdjustment('read')
  }
  function openRoutine(item, routeIndex = 0, boardIndex) {
    try {
      const loaded = fromRoutine(item, routeIndex)
      const value = Number.isInteger(boardIndex) ? goTo(loaded, boardIndex) : loaded
      if ((hasUnsavedWork(drafts[item.mode]) || pendingFinal?.base === drafts[item.mode]) &&
        !window.confirm('这个模式已有未保存的草稿。要用所选套路替换吗？')) return false
      fromNotebook.current[item.mode] = true
      setDrafts(old => ({ ...old, [item.mode]: value }))
      activateMode(item.mode)
      setManager(null)
    } catch (error) { setMessage(error.message); return false }
  }
  function showStartingCourt(fromLibrary = false) {
    setEntry({
      draft: createDraft(mode, draft.myHand, draft.hand, draft.rubbers),
      fromLibrary,
      canReturn: !entry,
      replacing: true,
    })
    setStancePreview(null)
    setMessage('')
  }
  function newFromNotebook() {
    setManager(null)
    showStartingCourt(true)
  }
  function startRoutine(value) {
    const { myHand, hand, rubbers } = entry.draft
    const alternateMode = value === 'serve' ? 'receive' : 'serve'
    setDrafts(old => {
      const alternate = old[alternateMode]
      return {
        [value]: createDraft(value, myHand, hand, rubbers),
        [alternateMode]: hasDraftWork(alternate)
          ? alternate : createDraft(alternateMode, myHand, hand, rubbers),
      }
    })
    fromNotebook.current[value] = Boolean(entry.fromLibrary)
    setReplaceMode(null)
    focusActiveStep.current = true
    activateMode(value)
    setServePart('family')
  }
  function chooseStarter(value) {
    const existing = drafts[value]
    if (!hasDraftWork(existing)) {
      startRoutine(value)
    } else if (!entry.replacing) {
      switchMode(value)
    } else if (hasUnsavedWork(existing) || pendingFinal?.base === existing) {
      setReplaceMode(value)
    } else {
      startRoutine(value)
    }
  }
  function savedRoutine(item) {
    const empty = createDraft(item.mode, item.myHand, item.hand, item.steps[0].rubbers)
    setDrafts(old => ({ ...old, [item.mode]: empty }))
    setEntry({ draft: empty })
    setServePart('family')
    setMessage('已保存到套路笔记本')
    refreshRecords()
    setManager(fromNotebook.current[item.mode] ? 'library' : null)
    fromNotebook.current[item.mode] = false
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
  function saveRoutes() {
    const unfinished = routeChecks.findIndex(route => !route.complete)
    if (unfinished === -1) {
      setManager('save')
    } else {
      selectRoute(unfinished)
      setMessage(`请先完成或调整线路 ${unfinished + 1}。`)
    }
  }
  function continueRally() {
    if (aiming) return
    setCollapsedPanel(null)
    const nextDraft = appendStep(draft)
    if (nextDraft === draft) return
    focusActiveStep.current = true
    update(() => nextDraft)
  }
  function visitStep(index) {
    if (index === draft.active || !canVisit(draft, index, results)) return
    focusActiveStep.current = true
    setCollapsedPanel(null)
    update(value => goTo(value, index))
    setServePart(null)
    setStancePreview(null)
  }
  function showIdeas() { setIdeas(getIdeas(draft, records, pickedGroups)); setDialog('ideas') }
  useLayoutEffect(() => {
    if (!rally.current) return
    function align() {
      rally.current?.querySelectorAll('.rally-turn').forEach(row => {
        const source = row.querySelector('.rally-card'), destination = row.querySelector('.rally-destination'), table = row.querySelector('.tt-plane'), arrow = row.querySelector('.rally-arrow')
        if (!source || !destination || !table || !arrow) return
        if (row.classList.contains('panel-closed')) {
          source.style.marginTop = ''
          destination.style.marginTop = ''
          arrow.style.marginTop = ''
          return
        }
        const s = source.getBoundingClientRect(), d = destination.getBoundingClientRect(), t = table.getBoundingClientRect()
        if (row.classList.contains('show-stance') && stancePreview) {
          const label = stancePreview.closest('label')
          source.style.marginTop = '0px'
          destination.style.marginTop = Math.max(0, (label?.getBoundingClientRect().top ?? s.top) - s.top - d.height - 5) + 'px'
          return
        }
        const tableCenter = t.top - d.top + t.height / 2
        const range = source.querySelector('.rally-serve-settings[open] input[type="range"]')?.closest('label')
        const preferredCenter = range ? range.getBoundingClientRect().top - s.top - t.height * .46 - 8 : s.height / 2
        const center = Math.max(preferredCenter, tableCenter)
        source.style.marginTop = `${range ? 0 : center - s.height / 2}px`
        destination.style.marginTop = `${center - tableCenter}px`
        arrow.style.marginTop = `${center - 12}px`
      })
    }
    align()
    if (focusActiveStep.current) {
      focusActiveStep.current = false
      const card = rally.current.querySelector('.rally-card.open')
      const heading = card?.querySelector('.rally-card-heading')
      if (card && heading) {
        heading.focus({ preventScroll: true })
        const rect = card.getBoundingClientRect()
        const height = window.visualViewport?.height ?? window.innerHeight
        if (rect.top < 0 || rect.bottom > height) card.scrollIntoView({ block: rect.height > height ? 'start' : 'nearest' })
      }
    }
    let frame
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(align)
    })
    observer.observe(rally.current)
    rally.current.querySelectorAll('.rally-card, .rally-destination').forEach(item => observer.observe(item))
    return () => { observer.disconnect(); cancelAnimationFrame(frame) }
  }, [draft, options, status.error, stancePreview, entry, panelClosed])

  const saveDraft = { mode, myHand: draft.myHand, hand: draft.hand, steps: buildRoutineSteps(draft), ...(draft.saved ? { id: draft.saved.id, revision: draft.saved.revision, title: draft.saved.title, note: draft.saved.note, category: draft.saved.category, status: draft.saved.status } : {}) }
  const focus = focusedStep(draft)
  const projected = dialog === 'court' && adjustment === 'fixed' ? getAnalysis(draft, 'fixed').slice(0, focus + 1) : results.slice(0, focus + 1)
  function actionCard(index) {
    const current = index === draft.active, shot = draft.steps[index], allowed = canVisit(draft, index, results)
    const heading = <span className="rally-card-title"><b className="rally-number">{index + 1}</b><strong>{titleAt(draft, index)}</strong></span>
    if (!current) {
      const play = shot ? playLabel(shot, actorAt(draft, index), draft) : null
      return <button type="button" className={`rally-step-summary${shot ? ' has-shot' : ''}`} disabled={!allowed}
        onClick={() => visitStep(index)} aria-expanded="false"
        aria-label={`第${index + 1}板，${titleAt(draft, index)}${play ? '，' + play : ''}`}>
        <span className="rally-number" aria-hidden="true">{index + 1}</span>
        <strong>{play || titleAt(draft, index)}</strong>
        {shot ? <RallyThumbnail ball={results[index]}/> : <span className="rally-pending">待选择</span>}
        {allowed && <ChevronDown size={15} aria-hidden="true"/>}
      </button>
    }
    return <section className="rally-card open" hidden={panelClosed} aria-current="step" aria-label={`第${index + 1}板，${titleAt(draft, index)}，在${actorAt(draft, index) === 'me' ? '左' : '右'}侧选择`}>
      <header className="rally-card-heading" tabIndex={-1}>{heading}
        <button type="button" className="rally-collapse-panel" onClick={togglePanel} aria-label="收起选项">
          <span>收起</span>{actorAt(draft, index) === 'me' ? <ChevronLeft size={15}/> : <ChevronRight size={15}/>}
        </button>
      </header>
      <div className="rally-card-fields">{index === 0 ? <ServeEditor draft={draft} outcome={results[0]} onChange={patch => update(value => updateServe(value, patch))} part={servePart} setPart={setServePart} setPreview={setStancePreview} /> : <DecisionEditor key={`${mode}-${index}`} draft={editingDraft} results={editingResults} options={options} onChoose={choose} onCustom={() => setDialog('custom')} finalRoutes={finalRoutes}
        preferences={pickedGroups} aiming={Boolean(aiming)} onCancelAim={() => { setPendingFinal(null); setMessage('') }}
        onRemove={route => update(value => cancelFinalShot(value, route))} />}
        {editingStatus.error && <div className="rally-inline-error" role="alert"><p>{editingStatus.error}</p>{editingStatus.invalidIndex >= 0 && editingStatus.invalidIndex !== index && <button type="button" onClick={() => visitStep(editingStatus.invalidIndex)}>返回第 {editingStatus.invalidIndex + 1} 板</button>}</div>}
      </div>
      {index + 1 < count && <button className="rally-next" type="button" disabled={!status.ready} onClick={() => visitStep(index + 1)}>{actorAt(draft, index + 1) === 'me' && <ArrowLeft size={14}/>}轮到{roleName(actorAt(draft, index + 1))}{actorAt(draft, index + 1) !== 'me' && <ArrowRight size={14}/>}</button>}
      {index === routeActionIndex && canAddRoute && <div className="rally-route-actions rally-card-route-action"><AddServeRoute draft={draft} count={count} onAdd={addAlternative}/></div>}
    </section>
  }
  function destination(index) {
    return <WorkbenchLanding draft={editingDraft} index={index} results={editingResults} onPoint={point}
      showStance={Boolean(stancePreview && index === 0)} switchMode={quickSwitch ? otherMode : undefined} onSwitch={switchMode}/>
  }
  const idea = dialog === 'idea-preview' ? previewIdea : null
  const ideaResults = idea ? getAnalysis(idea) : null
  return <div className="rally-app">
    <header className="rally-topbar"><div className="rally-brand"><img src="./favicon.svg" width="26" height="26" alt=""/><strong>发接发套路分析</strong></div><button className="rally-library-button" type="button" onClick={() => setManager('library')}><Library size={17}/>套路笔记本</button></header>
    <main className="rally-main">
      {!entry && <div className="rally-selected-mode">
        <div><strong>{mode === 'serve' ? '我发球' : '我接发'}</strong><span>{mode === 'serve' ? '一三板' : '二四板'}</span></div>
        {!quickSwitch && <button type="button" onClick={() => switchMode(otherMode)}>切到{otherModeName}</button>}
      </div>}
      <div className="rally-toolbar">
        <div className="rally-context-actions">
          <button type="button" disabled={Boolean(entry)} onClick={showIdeas}><Compass size={15} aria-hidden="true"/>推荐开局</button>
          <button type="button" disabled={Boolean(entry) || !draft.steps.length} onClick={() => { setAdjustment('read'); setDialog('court') }}>球路详情</button>
        </div>
        <div className="rally-top-actions">
          {entry?.canReturn
            ? <button type="button" onClick={() => { if (entry.fromLibrary) setManager('library'); setEntry(null) }}>
              <ArrowLeft size={15} aria-hidden="true"/>{entry.fromLibrary ? '返回笔记本' : '返回草稿'}
            </button>
            : <button type="button" disabled={Boolean(entry)} onClick={() => showStartingCourt()}><Plus size={15} aria-hidden="true"/>新建套路</button>}
          <button type="button" onClick={() => setDialog('players')}><Settings2 size={16} aria-hidden="true"/>双方设置</button>
        </div>
      </div>
      {!entry && (showAllRoutes || canAddRoute && draft.active !== routeActionIndex) && <section className="rally-serve-routes" aria-label="同一发球，多条线路">
        {showAllRoutes && <ServeRouteChoices draft={draft} tails={tails} checks={routeChecks} onSelect={selectRoute}/>}
        <div className="rally-route-actions">
          {canAddRoute && draft.active !== routeActionIndex && <AddServeRoute draft={draft} count={count} onAdd={addAlternative}/>}
          {showAllRoutes && draft.steps[0] && <button type="button" onClick={() => {
            if (!draft.steps[1] || window.confirm(`从这条套路移除线路 ${draft.routeIndex + 1}？`)) update(removeRoute)
          }}>移除当前线路</button>}
        </div>
      </section>}
      <section className="rally-sides" aria-label="双方持拍手与胶皮">{['me', 'opponent'].map(actor => <button key={actor} type="button" onClick={() => setDialog('players')}><span><UserRound size={18}/><strong>{roleName(actor)}</strong></span><small>{handName(playerHand(actor, draft))} · {rubberName(rubberFor(draft, actor, 'fh'))}／{rubberName(rubberFor(draft, actor, 'bh'))}</small></button>)}<span className="rally-net-label">球网</span></section>
      {entry ? <StartingCourt draft={draft} onPick={chooseStarter}/> : <>
        <div className="rally-exchanges" ref={rally} aria-label="球网两侧的逐板选择">
          {Array.from({ length: count }, (_, index) => {
            const key = `${mode}-${index}`
            if (index !== draft.active) return <div key={key}>{actionCard(index)}</div>
            const mine = actorAt(draft, index) === 'me'
            return <div key={key} className={`rally-turn current${index === 0 ? ' rally-serve-turn' : ''}${stancePreview && index === 0 ? ' show-stance' : ''}${panelClosed ? ' panel-closed' : ''}`}>
              {mine ? actionCard(index) : destination(index)}
              <div className="rally-arrow" aria-hidden="true">{mine ? <ArrowRight size={24}/> : <ArrowLeft size={24}/>}</div>
              {mine ? destination(index) : actionCard(index)}
              {panelClosed && <button type="button" className="rally-expand-panel" data-side={mine ? 'left' : 'right'} onClick={togglePanel}>
                {mine && <ChevronRight size={15}/>}展开选项{!mine && <ChevronLeft size={15}/>}
              </button>}
            </div>
          })}
        </div>
        {draft.active < 0 && status.error && <div className="rally-inline-error" role="alert">
          <p>{status.error}</p><button type="button" onClick={() => visitStep(status.invalidIndex)}>检查第 {status.invalidIndex + 1} 板</button>
        </div>}
        {(status.complete || count > minimum) && <div className="rally-continuation">
          {!aiming && status.complete && (count < MAX_ROUTINE_STEPS ?
            <button type="button" className="rally-add-step" onClick={continueRally}><Plus size={16} aria-hidden="true"/>加一板</button> :
            <span className="rally-step-limit">已达 {BOARD_NAMES[MAX_ROUTINE_STEPS - 1]}板上限</span>)}
          {count > minimum && <button type="button" className="rally-remove-step" onClick={() => update(removeLastStep)}>{draft.pendingStep ? '取消续板' : '移除末板'}</button>}
        </div>}
        <footer className="rally-page-footer"><span>{draft.saved ? (draft.active < 0 ? draft.saved.title : '正在编辑已存套路') : `${BOARD_NAMES[count - 1]}板衔接`}</span><button type="button" onClick={() => setDialog('about')}><Info size={13}/>关于推荐</button></footer>
        <div className="rally-save"><button className="rally-next" type="button" disabled={Boolean(aiming) || !status.complete} onClick={saveRoutes}><Bookmark size={16} aria-hidden="true"/>保存套路</button></div>
      </>}
    </main>
    {message && <div className="rally-toast" role="status"><span>{message}</span><button type="button" onClick={() => setMessage('')} aria-label="关闭提示"><X size={16}/></button></div>}
    <RoutineStorage.Provider value={routines}>
      <RoutineManager open={manager} signIn={signIn} onBeforeSignIn={() => signIn.rememberDraft(saveDraft)}
        onClose={() => setManager(null)} draftToSave={saveDraft} savedRoute={draft.routeIndex}
        savedStep={Math.max(0,focus)} onOpen={openRoutine} onNew={newFromNotebook} onSaved={savedRoutine}/>
    </RoutineStorage.Provider>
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
    {dialog === 'custom' && <CustomTechnique draft={draft} results={results} close={() => setDialog(null)} choose={choose}/>}
    {dialog === 'players' && <PlayerSettings draft={draft} preferences={preferences} signIn={signIn} onHands={changeHands} onRubber={changeRubber} close={() => setDialog(null)}/>}
    {dialog === 'ideas' && <IdeasDialog draft={draft} ideas={ideas} onTechnique={tech => setIdeas(getIdeas(draft, records, pickedGroups, tech))} close={() => setDialog(null)}
      onPick={steps => {
        try { setPreviewIdea(applySteps(draft, steps)); setAdjustment('read'); setDialog('idea-preview') }
        catch (error) { setDialog(null); setMessage(error.message) }
      }}/>}
    {idea && <Modal title="线路预览" close={() => setDialog(null)} wide>
      <RouteSummary mode={mode} hands={idea} steps={idea.steps}/>
      <div className="rally-full-court"><FlightDetails draft={idea} focus={idea.steps.length - 1}
        results={adjustment === 'fixed' ? getAnalysis(idea, 'fixed') : ideaResults} original={ideaResults.at(-1)}
        adjustment={adjustment} setAdjustment={setAdjustment}/></div>
      <div className="rally-restart-actions">
        <button className="rally-button" type="button" onClick={() => setDialog('ideas')}>返回推荐</button>
        <button className="rally-button primary" type="button" onClick={() => {
          update(() => idea); setServePart(null); setDialog(null)
        }}>{hasUnsavedWork(draft) || aiming ? '替换当前草稿' : '使用这条线路'}</button>
      </div>
    </Modal>}
    {dialog === 'court' && <Modal title="球路详情" close={() => setDialog(null)} wide>{multiRoute && <ServeRouteChoices draft={draft} tails={tails} checks={routeChecks} onSelect={selectRoute}/>}<div className="rally-full-court"><FlightDetails key={`${mode}/${draft.routeIndex}/${focus}/${adjustment}`} draft={draft} focus={focus} results={projected} original={results[focus]} adjustment={adjustment} setAdjustment={setAdjustment}/></div></Modal>}
    {dialog === 'about' && <Modal title="关于推荐" close={() => setDialog(null)}><div className="rally-about"><p>按来球旋转、落点、球速和击球条件，比较可行接法与后续衔接。</p><p>推荐与球路由原站的技术规则和物理近似计算。具体排序是教学参考，需结合到位情况、器材和熟练度判断。</p><p>{signIn ? '登录 ChatGPT 后，套路随账号同步，也可用 JSON 与 GitHub Pages 版互相导入。' : '套路保存在当前浏览器，可用 JSON 与 ChatGPT Site 版互相导入。'}</p><a href="https://github.com/23Lemon/tt-tactics/blob/main/docs/model-and-design.md" target="_blank" rel="noreferrer">查看模型说明<ArrowRight size={14}/></a></div></Modal>}
  </div>
}

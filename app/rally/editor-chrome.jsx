import { useState } from 'react'
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ChevronDown,
  CircleDashed,
  CircleHelp,
  Crosshair,
  GitFork,
} from 'lucide-react'
import { actorAt, canVisit, getLandingView, receiverAt, resultForDisplay, titleAt } from './rally-domain.mjs'
import { NUDGE_DIRECTIONS, formatNudgeCoordinates, stepNudgeTarget } from './editor-coordinates.mjs'
import { forehand, zoneName } from '../../lib/table-tennis/catalog.mjs'
import { shotDisplayName } from '../../lib/table-tennis/serve-display.mjs'
import { secondBounceDescription, spinDescription } from '../../lib/table-tennis/physics.mjs'
import { techniqueDescription } from '../../lib/table-tennis/tactics.mjs'
import { Modal } from '../routine-controls.jsx'

const ARROW_ICONS = {
  left: ArrowLeft,
  right: ArrowRight,
  up: ArrowUp,
  down: ArrowDown,
}

const who = actor => (actor === 'me' ? '我方' : '对手')

function shotLabel(draft, index, results) {
  const s = draft.steps[index]
  return s ? shotDisplayName(s, actorAt(draft, index), draft, { outcome: resultForDisplay(results, index) }) : ''
}

export function EditorBat({ mirror = false, className }) {
  return (
    <svg className={className} viewBox="0 0 84 78" aria-hidden="true" fill="none">
      <g transform={mirror ? 'translate(84 0) scale(-1 1)' : undefined} stroke="currentColor" strokeLinecap="round" strokeLinejoin="round">
        <g transform="rotate(31 43 41)" strokeWidth="2.6">
          <path d="M34 42l3 25q0 6 11 3l3-28" fill="#efc65b"/>
          <path d="M42 51v15" strokeWidth="3"/>
          <path d="M20 28C20-1 65-2 65 29Q65 51 43 51Q20 51 20 28Z" fill="#5ca88a"/>
          <path d="M24 28Q25 12 39 11" stroke="#b8f1d5"/>
          <path d="M23 36Q35 50 61 38" stroke="#123e35" strokeWidth="3.5"/>
        </g>
        <path d="M4 32l11-7M9 37l13-8M6 26l6-4" strokeWidth="2"/>
        <circle cx="24" cy="19" r="9.8" fill="#fffef4" strokeWidth="2.4"/>
        <path d="M25 25q5-1 5-6" strokeWidth="1.8" stroke="#749c83"/>
      </g>
    </svg>
  )
}

export function EditorLandingHeading() {
  return (
    <div className="editor-landing-heading">
      <h1>谁先发球？</h1>
      <p>点半边球台，开始编一套球。</p>
    </div>
  )
}

// Right-handed server looking down at contact. Mirror the whole gesture, including the ball.
const serveGestures = {
  hook:     { x: 19, y: 12, angle: 45, tilt: .78, ball: [6, 11] },
  backhand: { x: 11, y: 16, angle: -76, tilt: .79, ball: [21, 9] },
}

export function EditorServeIcon({ type, name, label, hand }) {
  if (type === 'spin') {
    const left = label.startsWith('左')
    const angle = name === 'side' ? 0 : name === 'sideTop' ? -40 : name === 'sideUnder' ? 40 : name === 'under' ? 90 : -90
    return (
      <svg className="editor-spin-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="12" cy="12" r="8.2" opacity=".55"/>
        {name === 'dead' ? (
          <path d="M8 12h8"/>
        ) : (
          <g transform={(left ? 'translate(24,0) scale(-1,1) ' : '') + `rotate(${angle} 12 12)`}>
            <path d="M2 9q4 8 19 4m-4-3 4 3-2 5"/>
          </g>
        )}
      </svg>
    )
  }
  const pose = serveGestures[name]
  return (
    <svg className="editor-stroke-icon" viewBox="0 0 32 32" aria-hidden="true" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" fill="none" strokeWidth="1.9">
      {name === 'topspin' ? (
        <>
          <path d="M2 13h8M4 9h12M2 17h6"/>
          <circle cx="20" cy="16" r="8"/>
          <path d="M16 16q0-3 3-4"/>
        </>
      ) : (
        <g transform={hand === 'left' ? 'translate(32 0) scale(-1 1)' : undefined}>
          {pose ? <>
            <g transform={`translate(${pose.x} ${pose.y}) rotate(${pose.angle})`}>
              <rect x="-2.1" y="6" width="4.2" height="12" rx="1.2"/>
              <g transform={`scale(${pose.tilt} 1)`}>
                <path d="M-8 0a8 8.5 0 1 1 16 0Q8 9 0 9T-8 0" fill="var(--bat)"/>
                <path d="M-5 -1q0-3 3-4" stroke="#fff" strokeWidth="1.5"/>
              </g>
            </g>
            <circle cx={pose.ball[0]} cy={pose.ball[1]} r="3" fill="#efc65b"/>
          </> : <g transform={name === 'reverse' ? 'translate(32 0) scale(-1 1)' : undefined}>
            <g transform={`rotate(${name === 'plain' ? 0 : 30} 17 17)`}>
              <rect x="15" y="16" width="4.5" height="13" rx="1.6"/>
              <path d="M8 12a9.2 9.2 0 1 1 18.4 0q0 9-9.2 9T8 12" fill="var(--bat)"/>
              <path d="M11.5 10q1-3 4-3.5" stroke="#fff"/>
            </g>
            <circle cx="5" cy="11" r="2.7" fill="#efc65b"/>
          </g>}
        </g>
      )}
    </svg>
  )
}

export function EditorNav({
  mode,
  switchMode,
  count,
  editingDraft,
  draft,
  results,
  editingResults,
  editingStatus,
  visitStep,
  strip,
  routeTools,
  tails,
  aiming,
  overview,
}) {
  const [routesOpen, setRoutesOpen] = useState(false)
  return (
    <div className="editor-nav">
      <nav className="editor-modes" aria-label="发球或接发">
        <button type="button" data-testid="mode-tab-serve" aria-pressed={mode === 'serve'} onClick={() => switchMode('serve')}>我发球</button>
        <button type="button" data-testid="mode-tab-receive" aria-pressed={mode === 'receive'} onClick={() => switchMode('receive')}>我接发</button>
      </nav>
      <nav ref={strip} className="rally-history-strip" aria-label="逐板进度">
        {Array.from({ length: count }, (_, i) => {
          const active = i === draft.active
          const current = editingDraft.steps[i]
          const actor = actorAt(draft, i)
          const state = editingStatus.invalidIndex === i ? 'error' : active ? 'active' : current ? 'done' : 'pending'
          const name = titleAt(draft, i)
          return (
            <button
              type="button"
              key={i}
              className="rally-step-pill"
              aria-current={active ? 'step' : undefined}
              title={current ? `${shotLabel(editingDraft, i, editingResults)} · ${zoneName(current.zone)}` : name}
              aria-label={`${name}，${({ active: '当前', error: '异常', done: '已完成', pending: '待选' })[state]}`}
              data-state={state}
              data-actor={actor}
              data-filled={Boolean(current) || undefined}
              disabled={!active && !canVisit(draft, i, results)}
              onClick={() => visitStep(i)}
            >
              <b>{i + 1}</b>
              {state === 'error' && <span className="editor-fault" aria-hidden="true">!</span>}
            </button>
          )
        })}
      </nav>
      {(routeTools || overview) && (
        <button
          type="button"
          className="editor-routes-trigger"
          data-multi={tails.length > 1 || undefined}
          aria-haspopup="dialog"
          onClick={() => setRoutesOpen(true)}
          aria-label={`管理线路，当前第${draft.routeIndex + 1}条，共${tails.length}条`}
        >
          <GitFork size={17} aria-hidden="true"/>
          线路
          {tails.length > 1 && <span>{draft.routeIndex + 1}/{tails.length}</span>}
          <ChevronDown size={14} aria-hidden="true"/>
        </button>
      )}
      {routesOpen && (routeTools || overview) && (
        <Modal title="切换与管理线路" close={() => setRoutesOpen(false)} wide>
          {aiming && <p className="editor-route-notice">切换线路将取消当前预览。</p>}
          {overview && (
            <div
              className="editor-outline"
              onClick={event => {
                if (event.target.closest('button:enabled')) setRoutesOpen(false)
              }}
            >
              {overview}
            </div>
          )}
          <div
            className="editor-route-list"
            onClick={event => {
              const target = event.target.closest('.route-plan-select,.route-group-add-btn,.rally-link-button')
              if (target && !target.disabled) setRoutesOpen(false)
            }}
          >
            {routeTools || <p className="rally-muted">先编完当前线路，再来添加分支。</p>}
          </div>
        </Modal>
      )}
    </div>
  )
}

export function EditorTitle({ draft, title, preview, settings }) {
  const i = draft.active
  return (
    <h1>
      {i >= 0 && <span className="editor-ball-number" data-actor={actorAt(draft, i)}>{i + 1}</span>}
      <span>{i === 0 ? (settings ? '发球设置' : draft.mode === 'serve' ? '我的发球' : '对手发球') : title}</span>
      {i > 0 && preview && (
        <span className="editor-trial-badge">
          <CircleDashed size={13} aria-hidden="true"/>
          预览中
        </span>
      )}
    </h1>
  )
}

export function ZoneMark({ draft, display }) {
  if (!display.zone) return null
  const [lane, length] = display.zone.split('-')
  const side = receiverAt(draft, draft.active)
  const upper = forehand(side, draft) > 0 ? 'bh' : 'fh'
  const row = lane === upper ? 0 : lane === 'mid' ? 1 : 2
  const col = side === 'me' ? (length === 'long' ? 0 : 1) : (length === 'long' ? 3 : 2)
  return (
    <svg className="editor-zone" viewBox="0 0 48 28" aria-hidden="true">
      <rect x="0" y="0" width="48" height="28" rx="3" fill="var(--mini-surface)"/>
      <rect x={col * 12 + 0.8} y={row * 9.33 + 0.8} width="10.4" height="7.7" rx="1" fill="currentColor"/>
      <path d="M24 0v28M0 9.33h48M0 18.66h48M12 0v28M36 0v28" stroke="#fff" strokeWidth="1.2"/>
      <path d="M24 -1v30" stroke="currentColor" opacity=".6" strokeWidth="1.3"/>
    </svg>
  )
}

export function EditorWhy({ selected, syncedExplanation: ex, shot, draft, results }) {
  const [open, setOpen] = useState(false)
  const opponent = actorAt(draft, draft.active) === 'opponent'
  const label = opponent ? '观察与准备' : selected ? '为什么推荐' : '打法说明'
  return (
    <div className="editor-why">
      <button type="button" aria-haspopup="dialog" onClick={() => setOpen(true)}>
        <CircleHelp size={16} aria-hidden="true"/>
        {label}
      </button>
      {open && (
        <Modal title={label} close={() => setOpen(false)}>
          <p className="editor-why-head">{shotLabel(draft, draft.active, results)} → {zoneName(shot.zone)}</p>
          {ex ? (
            <dl className="rally-explanation-grid">
              <div><dt>{opponent ? '看对手出手' : '这板怎么打'}</dt><dd>{ex.whenAndWhat}</dd></div>
              <div><dt>落到哪里</dt><dd>{ex.where}</dd></div>
              <div><dt>{opponent ? '来球特点' : '这样打的理由'}</dt><dd>{ex.why}</dd></div>
              <div><dt>{opponent ? '我方怎么接' : '下一板防什么'}</dt><dd>{ex.nextBoardWatch}</dd></div>
            </dl>
          ) : (
            <p>{opponent ? '先核对来球，再看对方出手和回球落点。' : selected?.reason || techniqueDescription(shot.tech)}</p>
          )}
          {ex?.condition && <p className="rally-explanation-condition">{ex.condition}</p>}
          {ex?.provisionalNote && <p className="rally-explanation-note">{ex.provisionalNote}</p>}
        </Modal>
      )}
    </div>
  )
}

export function EditorAdjust({ draft, onPoint, stance }) {
  const [adjust, setAdjust] = useState(false)
  const i = draft.active
  if (i < 0 || !draft.steps[i] || stance) return null
  const view = getLandingView(draft, i)
  const coords = formatNudgeCoordinates(view)
  if (!coords) return null
  return (
    <div className="editor-fine">
      <button type="button" className="editor-nudge" aria-expanded={adjust} onClick={() => setAdjust(v => !v)}>
        <Crosshair size={16} aria-hidden="true"/>
        {adjust ? '收起' : '微调'}
      </button>
      {adjust && (
        <div role="group" aria-label="微调当前落点" className="editor-arrows">
          {NUDGE_DIRECTIONS.map(({ key, dx, dy, label }) => {
            const Icon = ARROW_ICONS[key]
            return (
              <button
                key={key}
                aria-label={`落点向${label}微调`}
                type="button"
                onClick={() => {
                  const next = stepNudgeTarget(view, dx, dy)
                  onPoint(i, next.u, next.v, 'nudge')
                }}
              >
                <Icon size={18} aria-hidden="true"/>
              </button>
            )
          })}
          <small aria-live="polite" data-testid="nudge-coords">
            {coords.netLabel}
            <br/>
            {coords.bottomLabel}
          </small>
        </div>
      )}
    </div>
  )
}

export function editorCaption(draft, results, status, preview) {
  const i = draft.active
  const shot = draft.steps[i]
  if (i < 0) return `全程 · ${draft.steps.length} 板`
  if (i === status.invalidIndex && status.error) {
    if (status.invalidKind === 'timing') return '触球时机待调整'
    return status.invalidKind === 'technique' ? '接法待调整' : '落点待调整'
  }
  if (!shot && i > 0) {
    return i === draft.steps.length && i + 1 >= (draft.mode === 'serve' ? 3 : 4)
      ? '选一种接法，预览新线路'
      : '选接法，球台会画出回球'
  }
  if (!shot && i === 0 && draft.setup.spin) return '点选或拖动，松开定落点'
  if (!shot) {
    return i === 0
      ? (draft.setup.family ? '选旋转，再点球台' : '先选手法，再定旋转和落点')
      : `第 ${i + 1} 板 · ${who(actorAt(draft, i))}选技术`
  }
  const flight = resultForDisplay(results, i)
  const bounce = flight?.valid
    ? secondBounceDescription(flight).replace('二跳出台 · ', '').replace(/^(底线|侧边)$/, '$1出台')
    : ''
  const parts = [
    preview ? '预览' : !shot.point ? '建议' : null,
    zoneName(shot.zone),
    i > 0 && flight?.valid && spinDescription(flight),
    bounce,
  ].filter(Boolean)
  return parts.join('\u2009·\u2009')
}

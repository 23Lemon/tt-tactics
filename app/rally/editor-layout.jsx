import { useLayoutEffect } from 'react'
import { resultForDisplay } from './rally-domain.mjs'
import { spinDescription } from '../../lib/table-tennis/physics.mjs'

// Restore focus to the applied row inside the active panel after closing custom/compare dialogs.
export function focusAppliedChoice(panel) {
  if (!panel) return
  requestAnimationFrame(() => {
    if (!panel.isConnected || document.querySelector('dialog[open]')) return
    const selected = panel.querySelector(
      '.rally-option-row[data-preview=true], .rally-option-row[data-current=true], .editor-custom',
    )
    const action = selected?.querySelector('.rally-option, .editor-why button')
    if (!action) return
    const view = panel.getBoundingClientRect()
    const row = selected.getBoundingClientRect()
    const top = row.top - view.top + panel.scrollTop
    const bottom = top + row.height
    if (bottom <= panel.clientHeight + 1) panel.scrollTop = 0
    else if (row.top < view.top || row.bottom > view.bottom) {
      panel.scrollTop = Math.max(0, top - Math.max(0, (panel.clientHeight - row.height) / 2))
    }
    action.focus({ preventScroll: true })
  })
}

export function useEditorLayout(enabled, panelRef, draft, preview, tour, inLibrary) {
  const active = draft.active
  const id = draft.steps[active]?.tech
  const index = draft.routeIndex

  useLayoutEffect(() => {
    if (!enabled || inLibrary) return
    const view = window.visualViewport
    const root = document.querySelector('.rally-app[data-editor]')
    if (!root || !view) return
    let frame
    const fit = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        const reduced = view.scale === 1 && view.height < window.innerHeight - 10
        root.style.setProperty('--visible-height', reduced ? `${view.height}px` : '100dvh')
        root.style.setProperty('--visible-bottom', reduced ? `${Math.max(0, window.innerHeight - view.height - view.offsetTop)}px` : '0px')
        root.style.setProperty('--visible-top', reduced ? `${view.offsetTop}px` : '0px')
        const el = document.activeElement
        if (!el?.closest('dialog[open]') || !el.matches('input,textarea,select')) return
        const r = el.getBoundingClientRect()
        if (r.top < view.offsetTop + 8 || r.bottom > view.height + view.offsetTop - 8) {
          el.scrollIntoView({ block: 'center', behavior: 'instant' })
        }
      })
    }
    view.addEventListener('resize', fit)
    view.addEventListener('scroll', fit)
    document.addEventListener('focusin', fit)
    fit()
    return () => {
      cancelAnimationFrame(frame)
      view.removeEventListener('resize', fit)
      view.removeEventListener('scroll', fit)
      document.removeEventListener('focusin', fit)
      for (const k of ['--visible-height', '--visible-bottom', '--visible-top']) root.style.removeProperty(k)
    }
  }, [enabled, inLibrary])

  useLayoutEffect(() => {
    const panel = panelRef.current
    if (!enabled || inLibrary || tour || !panel || !id) return
    // Reveal only the missing portion of the selected row inside the panel without displacing the table.
    const row = panel.querySelector(
      '.rally-decisions .rally-option-row[data-preview=true],.rally-decisions .rally-option-row[data-current=true],.editor-won,.editor-custom',
    )
    if (!row || panel.clientHeight === panel.scrollHeight) return
    const area = panel.getBoundingClientRect()
    const box = row.getBoundingClientRect()
    if (box.top < area.top || box.height > area.height) panel.scrollTop += box.top - area.top - 3
    else if (box.bottom > area.bottom) panel.scrollTop += box.bottom - area.bottom + 3
  }, [enabled, panelRef, active, id, preview, index, tour, inLibrary])
}

export function EditorDetails({ draft, results, explanation, preview }) {
  const active = draft.active
  const i = draft.steps[active] ? active : active - 1
  const ball = resultForDisplay(results, i)
  if (i < 0 || !ball?.valid) return null
  const heading = i !== active ? '上一板来球' : !explanation ? '待调整出球' : preview ? '预览出球' : '本板出球'
  const v = ball.points?.[0]?.v
  const height = ball.net?.clearance
  return (
    <aside className="editor-details" aria-label="模拟球路数据">
      <h2>
        {heading}
        <span>第 {i + 1} 板 · 模拟值</span>
      </h2>
      <dl>
        {v && (
          <div>
            <dt>出球速度</dt>
            <dd>{Math.hypot(...v).toFixed(1)} <small>m/s</small></dd>
          </div>
        )}
        {Number.isFinite(height) && (
          <div>
            <dt>过网余量</dt>
            <dd>{(height * 100).toFixed(1)} <small>cm</small></dd>
          </div>
        )}
        <div>
          <dt>弹起后旋转</dt>
          <dd>{spinDescription(ball)}</dd>
        </div>
      </dl>
      {i === active && explanation?.nextBoardWatch && (
        <p>
          <strong>下一板</strong>
          {explanation.nextBoardWatch}
        </p>
      )}
    </aside>
  )
}

import { useEffect, useRef, useState } from 'react'
import { AlertCircle, AlertTriangle } from 'lucide-react'
import { getAnalysis, getLandingView, getStatus, moveLanding } from './rally-domain.mjs'
import { zoneName } from '../../lib/table-tennis/catalog.mjs'
import { COURT, secondBounceDescription } from '../../lib/table-tennis/physics.mjs'

// Work on a disposable draft while the pointer is captured so dragging through
// an infeasible area never erases valid downstream shots before release.
function evaluateDragSample(base, index, u, v) {
  const draft = moveLanding(base, index, u, v)
  const results = getAnalysis(draft)
  const check = getStatus(draft, results)
  const view = getLandingView(draft, index)
  const needsReview = check.invalidIndex > index || draft.steps.length < base.steps.length
  const failed = check.invalidIndex === index
  const desc = failed
    ? '球路不可行'
    : needsReview
      ? '后续需调整'
      : secondBounceDescription(results[index]).replace('二跳出台 · ', '').replace(/^(底线|侧边)$/, '$1出台')
  const shot = `${zoneName(view.zone)} · 距网 ${Math.round(view.point.depth * COURT.halfLength * 100)} cm`
  const tone = failed ? 'error' : needsReview ? 'warn' : 'ok'
  return { base, index, draft, results, desc, shot, tone, view }
}

export function useEditorDrag(enabled, draft, index, onPoint) {
  const active = useRef(null)
  const skipClick = useRef(false)
  const [sample, setSample] = useState(null)
  const drag = enabled && sample?.base === draft && sample.index === index ? sample : null

  useEffect(() => {
    if (!enabled) return
    const cancel = () => {
      if (!active.current) return
      cancelAnimationFrame(active.current.frame)
      active.current = null
      skipClick.current = true
      setSample(null)
    }
    const onEscape = event => {
      if (event.key === 'Escape') cancel()
    }
    const onExtraPointer = event => {
      if (active.current && active.current.id !== event.pointerId) cancel()
    }
    window.addEventListener('blur', cancel)
    window.addEventListener('resize', cancel)
    window.addEventListener('keydown', onEscape)
    window.addEventListener('pointerdown', onExtraPointer, true)
    return () => {
      window.removeEventListener('blur', cancel)
      window.removeEventListener('resize', cancel)
      window.removeEventListener('keydown', onEscape)
      window.removeEventListener('pointerdown', onExtraPointer, true)
      if (active.current) {
        cancelAnimationFrame(active.current.frame)
        active.current = null
        skipClick.current = true
      }
    }
  }, [enabled, draft, index])

  function begin(event) {
    if (!event.isPrimary || event.button !== 0 || !event.target.matches('.tt-aim')) return
    skipClick.current = false
    const rect = event.target.getBoundingClientRect()
    const point = getLandingView(draft, index)
    const offsetX = event.clientX - rect.x - point.u * rect.width
    const offsetY = event.clientY - rect.y - point.v * rect.height
    const nearby = point.u != null && Math.hypot(offsetX, offsetY) < (event.pointerType === 'touch' ? 18 : 10)
    active.current = {
      rect,
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      dx: nearby ? offsetX : 0,
      dy: nearby ? offsetY : 0,
      touch: event.pointerType === 'touch',
    }
    event.target.setPointerCapture(event.pointerId)
  }

  function readPointer(event, move) {
    const { rect, dx, dy } = move
    const x = event.clientX - dx - rect.left
    const y = event.clientY - dy - rect.top
    const pad = move.touch ? 9 : 3
    const outside = x < -pad || y < -pad || x > rect.width + pad || y > rect.height + pad
    return { u: x / rect.width, v: y / rect.height, outside }
  }

  function slide(event) {
    const move = active.current
    if (!move || move.id !== event.pointerId) return
    if (!move.dragging && Math.hypot(event.clientX - move.x, event.clientY - move.y) < (move.touch ? 6 : 4)) return
    move.dragging = true
    const { u, v, outside } = readPointer(event, move)
    cancelAnimationFrame(move.frame)
    move.frame = requestAnimationFrame(() => {
      if (active.current !== move) return
      setSample(outside ? { base: draft, index, outside: true, tone: 'warn' } : evaluateDragSample(draft, index, u, v))
    })
  }

  function finish(event) {
    const move = active.current
    if (!move || move.id !== event.pointerId) return
    active.current = null
    cancelAnimationFrame(move.frame)
    if (!move.dragging) return
    skipClick.current = true
    setSample(null)
    const { u, v, outside } = readPointer(event, move)
    if (!outside && event.type === 'pointerup') onPoint(index, u, v, 'drag')
  }

  const events = enabled
    ? {
        onPointerDown: begin,
        onPointerMove: slide,
        onPointerUp: finish,
        onPointerCancel: finish,
        onLostPointerCapture: finish,
        onClickCapture: event => {
          if (!skipClick.current || !event.detail || !event.target.matches('.tt-aim')) return
          event.preventDefault()
          event.stopPropagation()
          skipClick.current = false
        },
        'data-drag': drag?.outside ? 'cancel' : drag ? 'move' : undefined,
        style: drag?.view
          ? {
              '--drag-x': `${(Number(drag.view.receiver === 'opponent') + drag.view.u) * 50}%`,
              '--drag-y': `${drag.view.v * 100}%`,
            }
          : undefined,
      }
    : {}

  return { events, drag }
}

export function EditorDragNote({ sample }) {
  const tone = sample.outside ? 'warn' : sample.tone
  return (
    <span aria-hidden="true" data-tone={tone} className="editor-drag-note">
      <b>
        {tone === 'error' && <AlertCircle size={14} aria-hidden="true"/>}
        {tone === 'warn' && <AlertTriangle size={14} aria-hidden="true"/>}
        {sample.outside ? '已移出接球区' : sample.shot}
      </b>
      <span>{sample.outside ? '松开取消' : sample.desc}</span>
    </span>
  )
}

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowRight, X } from 'lucide-react'
import { computePopoverPlacement, currentTourStep } from './spotlight-tour.mjs'
import './spotlight-tour.css'

const PAD = 6

function measureSelector(selector, vw, vh) {
  if (!selector) return null
  const el = document.querySelector(selector)
  if (!el) return null
  const box = el.getBoundingClientRect()
  if (box.width === 0 && box.height === 0) return null
  const panel = el.closest('.rally-panel')?.getBoundingClientRect()
  // The serve settings button sits in the panel heading, above the choices.
  const start = el.dataset.tour === 'editor-serve' && panel ? panel.top : box.top
  const top = Math.max(4, start - PAD, panel ? panel.top - PAD : 0)
  const left = Math.max(4, box.left - PAD)
  const right = Math.min(vw - 4, box.right + PAD)
  const bottom = Math.min(vh - 4, box.bottom + PAD, panel ? panel.bottom + PAD : vh)
  return {
    el,
    top,
    left,
    right,
    bottom,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
  }
}

function holePath(r) {
  return `M${r.left} ${r.top} H${r.right} V${r.bottom} H${r.left} Z`
}

export function SpotlightTour({ tour, ctx = null, onAdvance, onClose }) {
  const step = currentTourStep(tour, ctx)
  const [rect, setRect] = useState(null)
  const [secondaryRect, setSecondaryRect] = useState(null)
  const [viewport, setViewport] = useState(() => ({
    width: typeof window !== 'undefined' ? window.innerWidth : 390,
    height: typeof window !== 'undefined' ? window.innerHeight : 844,
  }))
  const popoverRef = useRef(null)
  const [popoverHeight, setPopoverHeight] = useState(172)

  // Track Escape key to dismiss cleanly at any step
  useEffect(() => {
    if (!step) return
    function onKeyDown(event) {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [step, onClose])

  const targetSelector = step?.id === 'landing'
    ? '[data-tour="editor-landing"] .starting-court'
    : step?.target ?? null
  const secondarySelector = step?.secondaryTarget ?? null
  const stepId = step?.id ?? null

  // Track highlighted target geometry + auto-skip if target never mounts (never traps user)
  useLayoutEffect(() => {
    if (!targetSelector) return
    let missingTimer = null
    let frame = null

    function measure() {
      const vw = window.visualViewport?.width ?? window.innerWidth
      const vh = window.visualViewport?.height ?? window.innerHeight
      setViewport({ width: Math.round(vw), height: Math.round(vh) })
      const primary = measureSelector(targetSelector, vw, vh)
      const secondary = measureSelector(secondarySelector, vw, vh)
      setSecondaryRect(secondary ? {
        top: secondary.top,
        left: secondary.left,
        right: secondary.right,
        bottom: secondary.bottom,
        width: secondary.width,
        height: secondary.height,
      } : null)
      if (!primary) {
        setRect(null)
        return false
      }
      setRect({
        top: primary.top,
        left: primary.left,
        right: primary.right,
        bottom: primary.bottom,
        width: primary.width,
        height: primary.height,
      })
      return true
    }

    const el = document.querySelector(targetSelector)
    const secondaryEl = secondarySelector ? document.querySelector(secondarySelector) : null
    if (el) {
      const box = el.getBoundingClientRect()
      const panel = el.closest('.rally-panel')
      if (panel) {
        const r = panel.getBoundingClientRect()
        if (box.top < r.top - 2 || box.top >= r.bottom - 30) panel.scrollTo({ top: 0, behavior: 'instant' })
      } else if (box.top < 8 || box.top > window.innerHeight - 44) {
        const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
        el.scrollIntoView({ block: 'center', behavior: reduced ? 'instant' : 'smooth' })
      }
    }

    const found = measure()
    if (!found) {
      missingTimer = setTimeout(() => {
        if (!measure()) onAdvance()
      }, 320)
    }

    const schedule = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => measure())
    }

    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedule) : null
    if (ro && el) ro.observe(el)
    if (ro && secondaryEl) ro.observe(secondaryEl)
    if (ro) ro.observe(document.documentElement)

    window.addEventListener('scroll', schedule, true)
    window.addEventListener('resize', schedule)
    window.visualViewport?.addEventListener('resize', schedule)
    window.visualViewport?.addEventListener('scroll', schedule)

    return () => {
      clearTimeout(missingTimer)
      cancelAnimationFrame(frame)
      ro?.disconnect()
      window.removeEventListener('scroll', schedule, true)
      window.removeEventListener('resize', schedule)
      window.visualViewport?.removeEventListener('resize', schedule)
      window.visualViewport?.removeEventListener('scroll', schedule)
    }
  }, [stepId, targetSelector, secondarySelector, onAdvance])

  useLayoutEffect(() => {
    const el = popoverRef.current
    if (!el) return
    const h = Math.round(el.getBoundingClientRect().height)
    if (h > 0 && Math.abs(h - popoverHeight) > 4) setPopoverHeight(h)
  }, [stepId, targetSelector, rect, popoverHeight])

  if (!step) return null

  const stepNum = tour.index + 1
  const totalSteps = tour.steps.length
  const isLast = stepNum >= totalSteps
  const pos = computePopoverPlacement(rect, viewport, popoverHeight)
  if (rect && viewport.width >= 640 && viewport.height < 550) {
    const spaceLeft = rect.left - 16
    const spaceRight = viewport.width - rect.right - 16
    if (secondaryRect && rect.width > 240) {
      pos.width = Math.min(330, rect.width)
      pos.left = rect.left + (rect.width - pos.width) / 2
      pos.top = Math.max(8, rect.top - popoverHeight - 12)
    } else if (Math.max(spaceLeft, spaceRight) > 244) {
      pos.width = Math.min(330, Math.max(spaceLeft, spaceRight) - 6)
      pos.left = spaceLeft > spaceRight ? 10 : viewport.width - pos.width - 10
      pos.top = Math.max(8, (viewport.height - popoverHeight) / 2)
    }
  }
  const hints = {
    landing: ['谁先发球？', '点左半台练我发球，点右半台练我接发。'],
    players: ['先看双方球拍', '点球员名能改持拍手和胶皮。换手后，正反手位置和侧旋会跟着变。'],
    serve: ['选手法和旋转', '先点发球手法，再选旋转。站位、触球距离和球速在标题右侧的「发球设置」里。'],
    court: ['定下第一个落点', '点亮起的半台，球台会画出第一跳和后面的走向。'],
    next: ['接着编第二板', '点底部按钮，换到接球方。'],
    decisions: ['挑一种接法', '点建议直接选用。「对比」能试两种接法，「自选技术」能查完整目录。'],
    final: ['看看最后一板', '点一种技术，先看虚线预览的球路。'],
    save: [
      '保存到我的笔记',
      tour.sandboxed
        ? '这里可以保存线路。点「完成」退出练习，回到原来的草稿。'
        : '教程结束后，点「保存套路」。以后可以再编辑、分享或记实战。',
    ],
  }
  const custom = !step.resolve?.(ctx) && hints[step.id]
  const showNext = !step.interactive

  const blockClick = event => {
    event.preventDefault()
    event.stopPropagation()
  }

  const dualMaskPath = rect && secondaryRect
    ? `M0 0 H${viewport.width} V${viewport.height} H0 Z ${holePath(rect)} ${holePath(secondaryRect)}`
    : null

  return (
    <div className="tour-layer" data-testid="editor-spotlight-tour" data-tour-step={step.id} data-tour-target={step.target}>
      {rect && secondaryRect ? (
        <>
          <svg
            className="tour-mask-svg"
            viewBox={`0 0 ${viewport.width} ${viewport.height}`}
            width={viewport.width}
            height={viewport.height}
            aria-hidden="true"
          >
            <path className="tour-mask" fillRule="evenodd" d={dualMaskPath} onClick={blockClick}/>
          </svg>
          <div
            className="tour-ring is-secondary"
            aria-hidden="true"
            style={{ top: secondaryRect.top, left: secondaryRect.left, width: secondaryRect.width, height: secondaryRect.height }}
          />
          <div
            className="tour-ring"
            aria-hidden="true"
            style={{ top: rect.top, left: rect.left, width: rect.width, height: rect.height }}
          />
        </>
      ) : rect ? (
        <>
          <div className="tour-mask" style={{ top: 0, left: 0, right: 0, height: rect.top }} onClick={blockClick}/>
          <div className="tour-mask" style={{ top: rect.top, left: 0, width: rect.left, height: rect.height }} onClick={blockClick}/>
          <div className="tour-mask" style={{ top: rect.top, left: rect.right, right: 0, height: rect.height }} onClick={blockClick}/>
          <div className="tour-mask" style={{ top: rect.bottom, left: 0, right: 0, bottom: 0 }} onClick={blockClick}/>
          <div
            className="tour-ring"
            aria-hidden="true"
            style={{ top: rect.top, left: rect.left, width: rect.width, height: rect.height }}
          />
        </>
      ) : (
        <div className="tour-mask tour-mask-full" onClick={blockClick}/>
      )}

      <div
        ref={popoverRef}
        className="tour-popover"
        role="dialog"
        aria-modal="false"
        aria-live="polite"
        aria-label={`自己编引导 第${stepNum}步，共${totalSteps}步`}
        style={{ top: pos.top, left: pos.left, width: pos.width }}
      >
        <div className="tour-popover-head">
          <span className="tour-progress">{stepNum} / {totalSteps}</span>
          {tour.sandboxed && <span className="tour-sandbox-badge">体验草稿 · 原稿受保护</span>}
          <button type="button" className="tour-skip" onClick={onClose}>
            <span>跳过</span>
            <X size={14} aria-hidden="true"/>
          </button>
        </div>
        <h3 className="tour-title">{custom?.[0] || step.title}</h3>
        <p className="tour-body">{custom?.[1] || step.body}</p>
        {showNext && <div className="tour-popover-foot">
          <span className="tour-hint">
            {step.interactive ? '可直接点高亮区域体验' : '看完可点右侧继续'}
          </span>
          <button
            type="button"
            className="rally-button primary tour-next-btn"
            onClick={isLast ? onClose : onAdvance}
          >
            <span>{isLast ? '完成' : '下一步'}</span>
            {!isLast && <ArrowRight size={14} aria-hidden="true"/>}
          </button>
        </div>}
      </div>
    </div>
  )
}

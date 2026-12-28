"use client"
import { useEffect, useRef } from "react"
import { X } from "lucide-react"
import { shotActor, zoneName } from "../lib/table-tennis/catalog.mjs"
import { shotDisplayName } from "../lib/table-tennis/serve-display.mjs"
import { numberBadgeStyle, resolveBadgeActor } from "./rally/actor-palette.mjs"

export function NumberBadge({ index, actor, mode }) {
  const resolvedActor = resolveBadgeActor(index, actor, mode)
  return <span className="ball-number" data-actor={resolvedActor} style={numberBadgeStyle(resolvedActor)}>{index + 1}</span>
}

export function RouteSummary({ mode, hands, steps }) {
  return <ol className="route-summary">
    {steps.map((step, index) => {
      const actor = shotActor(mode, index)
      return <li key={index} data-actor={actor}>
        <NumberBadge index={index} actor={actor} />
        <span><strong>{shotDisplayName(step, actor, hands)}</strong><small>{actor === "me" ? "我方 → 对手" : "对手 → 我方"}{zoneName(step.zone)}</small></span>
      </li>
    })}
  </ol>
}


export function Modal({ title, children, close, wide = false, busy }) {
  const element = useRef(null)
  useEffect(() => {
    const dialog = element.current
    const opener = document.activeElement
    dialog.showModal()
    return () => {
      if (dialog.open) dialog.close()
      if (opener?.isConnected) opener.focus({ preventScroll: true })
    }
  }, [])
  return <dialog ref={element} className={"modal" + (wide ? " wide" : "")} aria-labelledby="dialog-title"
    onCancel={event => { event.preventDefault(); if (!busy) close() }}
    onClick={event => { if (event.target === element.current && !busy) close() }}>
    <div className="modal-content">
      <header><h2 id="dialog-title">{title}</h2>
        <button className="button icon subtle" type="button" disabled={busy} aria-label="关闭" onClick={close}><X size={19} /></button>
      </header>
      {children}
    </div>
  </dialog>
}


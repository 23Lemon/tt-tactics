import { useEffect, useId, useRef, useState } from "react"
import { ChevronDown, Ellipsis } from "lucide-react"
import { handName, playerHand, routineRoutes, shotActor, shotName, zoneName } from "../lib/table-tennis/catalog.mjs"
import "./routine-notebook-record.css"

const statuses = { practice: "想练", using: "在用" }

export default function NotebookRecord({ item, onOpen, onAction, children }) {
  const id = useId()
  const [expanded, setExpanded] = useState(false)
  const [routeIndex, setRouteIndex] = useState(0)
  const menu = useRef(null)
  const routes = routineRoutes(item.steps)
  const selected = routes[routeIndex] ?? routes[0]
  const describe = (shot, index) => shotName(shot, shotActor(item.mode, index), item)
  const summary = selected.slice(1).map((shot, index) => describe(shot, index + 1)).join(" → ")

  useEffect(() => {
    function dismiss(event) {
      if (menu.current?.open && !menu.current.contains(event.target)) menu.current.open = false
    }
    document.addEventListener("click", dismiss)
    return () => document.removeEventListener("click", dismiss)
  }, [])

  function action(type) {
    menu.current.open = false
    onAction(type, routeIndex)
  }

  return <article className="routine-record notebook-record">
    <div className="notebook-record-header">
      <button type="button" className="notebook-record-toggle" aria-expanded={expanded}
        aria-controls={id} onClick={() => setExpanded(!expanded)}>
        <span>{summary}</span>
        <span className={`routine-status ${item.status}`}>{statuses[item.status]}</span>
        <ChevronDown size={16} aria-hidden="true"/>
      </button>
      <details ref={menu} className="notebook-record-menu" onKeyDown={event => {
        if (event.key !== "Escape" || !menu.current.open) return
        event.preventDefault()
        event.stopPropagation()
        menu.current.open = false
        menu.current.querySelector("summary").focus()
      }}>
        <summary aria-label={`更多操作 · ${item.title}`}><Ellipsis size={20} aria-hidden="true"/></summary>
        <div>
          <button type="button" onClick={() => action("share")}>分享</button>
          <button type="button" onClick={() => action("card")}>生成套路卡片</button>
          <button type="button" onClick={() => action("category")}>调整分类</button>
          <button type="button" onClick={() => action("delete")}>删除套路</button>
        </div>
      </details>
    </div>
    <div id={id} hidden={!expanded}>
      <div className="notebook-record-content">
        <div className="notebook-record-name">
          <strong>{item.title}</strong>
          {item.category && <span className="routine-muted">{item.category}</span>}
        </div>
        {routes.length > 1 && <div role="group" aria-label="选择线路" className="routine-segments">
          {routes.map((_, index) => <button key={index} type="button" aria-pressed={selected === routes[index]}
            onClick={() => setRouteIndex(index)}>线路 {index + 1}</button>)}
        </div>}
        <ol className="notebook-lineup" aria-label="逐板线路">
          {selected.map((shot, index) => {
            const mine = shotActor(item.mode, index) === "me"
            return <li key={index}>
              <span className={`notebook-side ${mine ? "notebook-my-side" : ""}`}>{mine ? "我方" : "对方"}</span>
              <strong>{describe(shot, index)}</strong>
              <span className="notebook-target">{mine ? "对方" : "我方"}{zoneName(shot.zone)}</span>
            </li>
          })}
        </ol>
        <div className="routine-muted">我方{handName(playerHand("me", item))} · 对方{handName(playerHand("opponent", item))}</div>
        {item.note && <p className="routine-note">{item.note}</p>}
        <div className="notebook-record-actions">
          <button type="button" className="routine-button routine-primary" onClick={() => onAction("review")}>局后复盘</button>
          <button type="button" className="routine-button" onClick={() => onOpen(routeIndex)}>编辑套路</button>
          {routes.length > 1 && <button type="button" className="routine-button" onClick={() => onOpen(routeIndex)}>核验线路</button>}
        </div>
        {children}
      </div>
    </div>
  </article>
}

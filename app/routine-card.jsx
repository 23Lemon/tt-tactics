import { useEffect, useMemo, useRef, useState } from "react"
import { Download } from "lucide-react"
import { routineRoutes, zoneName } from "../lib/table-tennis/catalog.mjs"
import { routineCardTitle } from "../lib/table-tennis/routine-card.mjs"
import { resolveShotActor } from "./rally/actor-palette.mjs"
import { describeCurrentRoute, groupRoutineRoutes } from "./rally/route-structure.mjs"
import { RallyCourt } from "./rally/rally-court.jsx"
import { notebookRoute } from "./rally/rally-diagram.jsx"
import { drawRoutineCard } from "./routine-card-canvas.mjs"
import "./routine-card.css"

export default function RoutineCardPreview({ item, initialRoute = 0 }) {
  const [routeIndex, setRouteIndex] = useState(initialRoute)
  // Default to full overview (-1) so static PNG shares show all boards at full clarity;
  // users can optionally highlight a specific board with the selector below.
  const [focusStep, setFocusStep] = useState(-1)
  const [preview, setPreview] = useState(null)
  const court = useRef(null)
  const routes = useMemo(() => routineRoutes(item.steps), [item.steps])
  const groups = useMemo(() => groupRoutineRoutes(item, routes), [item, routes])
  const currentRoute = useMemo(() => describeCurrentRoute(item, routeIndex), [item, routeIndex])
  const hasAlternatives = routes.length > 1
  const model = useMemo(() => notebookRoute(item, routeIndex), [item, routeIndex])
  const active = focusStep >= 0 ? Math.min(focusStep, model.shots.length - 1) : -1
  const [includeRates, setIncludeRates] = useState(false)
  const showRates = includeRates && model.showRates
  const title = routineCardTitle(item.mode, routes[routeIndex][0], item.title)
  const label = active >= 0
    ? `第${active + 1}板（${resolveShotActor(model.shots[active], active, item.mode) === "me" ? "我方" : "对手"}）· ${model.shots[active].name} · ${zoneName(model.shots[active].zone)}`
    : `共 ${model.shots.length} 板全览 · ${item.mode === "serve" ? "我发球" : "我接发"}`

  useEffect(() => {
    let cancelled = false
    let url
    async function render() {
      try {
        const routeSubtitle = hasAlternatives && currentRoute
          ? `${currentRoute.rankLabel}：${currentRoute.planLabel}`
          : null
        const blob = await drawRoutineCard(court.current, {
          title,
          subtitle: [item.mode === "serve" ? "我发球" : "我接发", item.category || "未分类",
            routeSubtitle || (item.status === "using" ? "在用" : "想练")].filter(Boolean).join(" · "),
          mode: item.mode,
          ...model,
          showRates,
          active,
          label,
        })
        if (cancelled) return
        url = URL.createObjectURL(blob)
        setPreview({
          url,
          filename: `${title}${hasAlternatives ? `-线路${routeIndex + 1}` : ""}.png`,
          description: [title, ...model.shots.map((shot, i) => `第${i + 1}板 ${shot.name} ${zoneName(shot.zone)}`)].join("。"),
        })
      } catch (error) {
        if (!cancelled) setPreview({ error: error.message || "暂时无法生成套路卡片。" })
      }
    }
    render()
    return () => {
      cancelled = true
      if (url) URL.revokeObjectURL(url)
    }
  }, [item, model, showRates, active, label, title, routeIndex, hasAlternatives, currentRoute])

  return <div className="routine-card-preview">
    <div className="routine-card-court-source" aria-hidden="true" ref={court}>
      <RallyCourt hands={item} shots={model.shots} active={active} origin={model.origin}
        showRates={showRates} staticExport label={label}/>
    </div>
    {hasAlternatives && <label className="routine-field routine-card-route">
      <span>选择要导出的线路</span>
      <select value={routeIndex} onChange={event => {
        setPreview(null)
        setIncludeRates(false)
        setFocusStep(-1)
        setRouteIndex(Number(event.target.value))
      }}>
        {groups.map(group => (
          <optgroup key={group.key} label={`${group.title}（${group.countLabel}）`}>
            {group.items.map(entry => (
              <option key={entry.routeIndex} value={entry.routeIndex}>
                {group.items.length > 1 ? (entry.rank === 1 ? "方案 1（首选）" : `方案 ${entry.rank}`) : "应对"} · {entry.planLabel}{entry.hasFollowup ? `（续：${entry.followupLabel}）` : ""}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
    </label>}
    <div className="routine-card-focus" role="group" aria-label="图片高亮板次">
      <button type="button" aria-pressed={active === -1} onClick={() => { setPreview(null); setFocusStep(-1) }}>
        全览
      </button>
      {model.shots.map((shot, index) => {
        const actor = resolveShotActor(shot, index, item.mode)
        return (
          <button
            key={index}
            type="button"
            data-actor={actor}
            aria-pressed={active === index}
            onClick={() => { setPreview(null); setFocusStep(index) }}
          >
            第{index + 1}板
          </button>
        )
      })}
    </div>
    {model.showRates && <label className="routine-check">
      <input type="checkbox" checked={includeRates} onChange={event => {
        setPreview(null)
        setIncludeRates(event.target.checked)
      }}/>在图片中附上最近一次逐板估计
    </label>}
    {!preview && <p className="routine-muted" role="status">正在生成图片…</p>}
    {preview?.error && <p className="routine-error" role="alert">{preview.error}</p>}
    {preview?.url && <>
      <div className="routine-card-image"><img src={preview.url} alt={preview.description}/></div>
      <div className="routine-actions">
        <a className="routine-button routine-primary routine-card-download" href={preview.url} download={preview.filename}>
          <Download size={16} aria-hidden="true"/>下载图片
        </a>
      </div>
    </>}
  </div>
}

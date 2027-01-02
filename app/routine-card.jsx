import { useEffect, useMemo, useRef, useState } from "react"
import { Download, RotateCw } from "lucide-react"
import { routineRoutes, zoneName } from "../lib/table-tennis/catalog.mjs"
import { routineCardTitle } from "../lib/table-tennis/routine-card.mjs"
import { resolveShotActor } from "./rally/actor-palette.mjs"
import { describeCurrentRoute, groupRoutineRoutes } from "./rally/route-structure.mjs"
import { RallyCourt } from "./rally/rally-court.jsx"
import { notebookRoute } from "./rally/rally-diagram.jsx"
import { drawRoutineCard } from "./routine-card-canvas.mjs"
import {
  buildCardRenderKey,
  createRoutineCardState,
  isPreviewErrorForKey,
  isPreviewReadyForKey,
  retryCardRender,
  selectCardFocus,
  selectCardRoute,
  setCardIncludeRates,
} from "./routine-card-state.mjs"
import "./routine-card.css"

export default function RoutineCardPreview({ item, initialRoute = 0 }) {
  const [cardState, setCardState] = useState(() => createRoutineCardState(initialRoute))
  const [preview, setPreview] = useState(null)
  const court = useRef(null)
  const renderSeq = useRef(0)
  const activeUrlRef = useRef(null)

  const routes = useMemo(() => routineRoutes(item.steps), [item.steps])
  const safeRouteIndex = Math.max(0, Math.min(cardState.routeIndex, routes.length - 1))
  const groups = useMemo(() => groupRoutineRoutes(item, routes), [item, routes])
  const currentRoute = useMemo(() => describeCurrentRoute(item, safeRouteIndex), [item, safeRouteIndex])
  const hasAlternatives = routes.length > 1
  const model = useMemo(() => notebookRoute(item, safeRouteIndex), [item, safeRouteIndex])
  const active = cardState.focusStep >= 0 ? Math.min(cardState.focusStep, model.shots.length - 1) : -1
  const showRates = cardState.includeRates && model.showRates
  const title = routineCardTitle(item.mode, routes[safeRouteIndex][0], item.title, item)
  const focusLabel = active >= 0
    ? `第${active + 1}板（${resolveShotActor(model.shots[active], active, item.mode) === "me" ? "我方" : "对手"}）· ${model.shots[active].name} · ${zoneName(model.shots[active].zone)}`
    : `共 ${model.shots.length} 板全览 · ${item.mode === "serve" ? "我发球" : "我接发"}`

  const label = model.warning ? `第 ${model.invalidIndex + 1} 板需调整 · ${focusLabel}` : focusLabel
  const renderKey = useMemo(() => buildCardRenderKey({
    itemId: item.id,
    revision: item.revision,
    routeIndex: safeRouteIndex,
    active,
    showRates,
    title,
    label,
    retryNonce: cardState.retryNonce,
  }), [item.id, item.revision, safeRouteIndex, active, showRates, title, label, cardState.retryNonce])

  // Revoke any active Blob URL on unmount
  useEffect(() => {
    return () => {
      if (activeUrlRef.current) {
        URL.revokeObjectURL(activeUrlRef.current)
        activeUrlRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    const seq = ++renderSeq.current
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
        if (cancelled || seq !== renderSeq.current) return
        const nextUrl = URL.createObjectURL(blob)
        const prevUrl = activeUrlRef.current
        activeUrlRef.current = nextUrl
        setPreview({
          key: renderKey,
          url: nextUrl,
          filename: `${title}${hasAlternatives ? `-线路${safeRouteIndex + 1}` : ""}.png`,
          description: [title, ...(model.warning ? [model.warning] : []), ...model.shots.map((shot, i) => `第${i + 1}板 ${shot.name} ${zoneName(shot.zone)}`)].join("。"),
        })
        if (prevUrl && prevUrl !== nextUrl) {
          URL.revokeObjectURL(prevUrl)
        }
      } catch (error) {
        if (cancelled || seq !== renderSeq.current) return
        setPreview({ key: renderKey, error: error.message || "暂时无法生成套路卡片。" })
      }
    }
    render()
    return () => {
      cancelled = true
    }
  }, [renderKey, item, model, showRates, active, label, title, safeRouteIndex, hasAlternatives, currentRoute])

  const ready = isPreviewReadyForKey(preview, renderKey)
  const failed = isPreviewErrorForKey(preview, renderKey)
  const loading = !ready && !failed

  return <div className="routine-card-preview">
    <div className="routine-card-court-source" aria-hidden="true" ref={court}>
      <RallyCourt hands={item} shots={model.shots} active={active} origin={model.origin}
        showRates={showRates} staticExport label={label}/>
    </div>
    {model.warning && <p className="routine-error" role="status">{model.warning}</p>}
    {hasAlternatives && <label className="routine-field routine-card-route">
      <span>选择要导出的线路</span>
      <select value={safeRouteIndex} onChange={event => {
        const nextRoute = Number(event.target.value)
        setCardState(prev => selectCardRoute(prev, nextRoute))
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
      <button
        type="button"
        aria-pressed={active === -1}
        onClick={() => setCardState(prev => selectCardFocus(prev, -1, model.shots.length))}
      >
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
            onClick={() => setCardState(prev => selectCardFocus(prev, index, model.shots.length))}
          >
            第{index + 1}板
          </button>
        )
      })}
    </div>
    {model.showRates && <label className="routine-check">
      <input
        type="checkbox"
        checked={cardState.includeRates}
        onChange={event => setCardState(prev => setCardIncludeRates(prev, event.target.checked))}
      />在图片中附上最近一次逐板估计
    </label>}
    {loading && <p className="routine-muted" role="status">正在生成图片…</p>}
    {failed && <div className="routine-form">
      <p className="routine-error" role="alert">{preview.error}</p>
      <div className="routine-actions">
        <button type="button" className="routine-button" onClick={() => setCardState(retryCardRender)}>
          <RotateCw size={15} aria-hidden="true"/>重新生成
        </button>
      </div>
    </div>}
    {ready && <>
      <div className="routine-card-image"><img src={preview.url} alt={preview.description}/></div>
      <div className="routine-actions">
        <a className="routine-button routine-primary routine-card-download" href={preview.url} download={preview.filename}>
          <Download size={16} aria-hidden="true"/>下载图片
        </a>
      </div>
    </>}
  </div>
}

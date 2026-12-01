import { useEffect, useState } from "react"
import { Download } from "lucide-react"
import { responseRouteLabel, routineRoutes } from "../lib/table-tennis/catalog.mjs"
import { buildRoutineCard } from "../lib/table-tennis/routine-card.mjs"
import { drawRoutineCard } from "./routine-card-canvas.mjs"
import "./routine-card.css"

export default function RoutineCardPreview({ item, initialRoute = 0 }) {
  const [routeIndex, setRouteIndex] = useState(initialRoute)
  const [preview, setPreview] = useState(null)
  const routes = routineRoutes(item.steps)
  const hasAlternatives = routes.length > 1

  useEffect(() => {
    let active = true
    let url
    try {
      const card = buildRoutineCard(item, routeIndex)
      const canvas = document.createElement("canvas")
      drawRoutineCard(canvas, card)
      canvas.toBlob(blob => {
        if (!active) return
        if (!blob) {
          setPreview({ error: "无法生成图片，请重新打开卡片试一次。" })
          return
        }
        url = URL.createObjectURL(blob)
        setPreview({
          url,
          filename: `${card.title}${hasAlternatives ? `-线路${routeIndex + 1}` : ""}.png`,
          description: [card.title, ...card.rows.map(row => `${row.role} ${row.technique} ${row.target}`)].join("。"),
        })
      }, "image/png")
    } catch (error) {
      setPreview({ error: error.message || "暂时无法生成套路卡片。" })
    }
    return () => {
      active = false
      if (url) URL.revokeObjectURL(url)
    }
  }, [item, routeIndex, hasAlternatives])

  return <div className="routine-card-preview">
    {hasAlternatives && <label className="routine-field routine-card-route">
      <span>选择线路</span>
      <select value={routeIndex} onChange={event => {
        setPreview(null)
        setRouteIndex(Number(event.target.value))
      }}>
        {routes.map((route, index) => <option key={index} value={index}>
          线路 {index + 1} · {responseRouteLabel(route.slice(1), item)}
        </option>)}
      </select>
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

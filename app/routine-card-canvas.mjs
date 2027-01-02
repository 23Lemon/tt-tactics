import { zoneName } from "../lib/table-tennis/catalog.mjs"
import { ACTOR_PALETTE, resolveActorPalette, resolveShotActor } from "./rally/actor-palette.mjs"
import { courtRateColor } from "./rally/shot-rate.mjs"

const font = 'system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif'
const width = 720
const padding = 36
const boardWidth = width - 2 * padding
const rowHeight = 62
const svgStyles = ["fill", "fill-opacity", "stroke", "stroke-opacity", "stroke-width", "stroke-dasharray",
  "stroke-linejoin", "stroke-linecap", "color", "vector-effect", "opacity"]

function write(ctx, value, x, y, size, color, { weight = 400, align = "left", max } = {}) {
  ctx.fillStyle = color
  ctx.font = `${weight} ${size}px ${font}`
  ctx.textAlign = align
  ctx.textBaseline = "middle"
  if (max) ctx.fillText(value, x, y, max)
  else ctx.fillText(value, x, y)
}

function wrapText(ctx, text, maxWidth, size, weight, maxLines = 2) {
  ctx.font = `${weight} ${size}px ${font}`
  if (ctx.measureText(text).width <= maxWidth) return [text]
  const lines = []
  let current = ""
  for (const ch of text) {
    const next = current + ch
    if (ctx.measureText(next).width > maxWidth && current) {
      lines.push(current)
      current = ch
      if (lines.length === maxLines - 1) break
    } else {
      current = next
    }
  }
  const rest = text.slice(lines.join("").length)
  if (rest) {
    let tail = rest
    while (tail.length > 1 && ctx.measureText(tail + "…").width > maxWidth) {
      tail = tail.slice(0, -1)
    }
    lines.push(tail === rest ? tail : tail + "…")
  }
  return lines.slice(0, maxLines)
}

function drawRoundedRect(ctx, x, y, w, h, r) {
  const rad = Math.min(r, w / 2, h / 2)
  ctx.beginPath()
  ctx.moveTo(x + rad, y)
  ctx.lineTo(x + w - rad, y)
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad)
  ctx.lineTo(x + w, y + h - rad)
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h)
  ctx.lineTo(x + rad, y + h)
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad)
  ctx.lineTo(x, y + rad)
  ctx.quadraticCurveTo(x, y, x + rad, y)
  ctx.closePath()
}

function drawActorBadge(ctx, x, y, radius, actor, { fill, stroke, lineWidth = 1.6, dashed = false, ringColor = null }) {
  ctx.save()
  if (ringColor) {
    if (actor === "opponent") {
      const rOuter = radius + 3.2
      drawRoundedRect(ctx, x - rOuter, y - rOuter, rOuter * 2, rOuter * 2, 7.5)
    } else {
      ctx.beginPath()
      ctx.arc(x, y, radius + 3.2, 0, 2 * Math.PI)
    }
    ctx.strokeStyle = ringColor
    ctx.lineWidth = 2.2
    ctx.stroke()
  }
  if (actor === "opponent") {
    drawRoundedRect(ctx, x - radius, y - radius, radius * 2, radius * 2, 5.5)
  } else {
    ctx.beginPath()
    ctx.arc(x, y, radius, 0, 2 * Math.PI)
  }
  ctx.fillStyle = fill
  ctx.fill()
  if (stroke) {
    ctx.strokeStyle = stroke
    ctx.lineWidth = lineWidth
    if (dashed) ctx.setLineDash([2.5, 2.5])
    ctx.stroke()
  }
  ctx.restore()
}

/**
 * Resolve overlapping or edge-hugging pins so board numbers never stack or clip on static PNGs.
 * Returns array of `{ ...pin, dx, dy }` where `(dx, dy)` is the visual badge center.
 */
export function layoutCardPins(pins, bounds) {
  const minDist = 27
  const pad = 15
  const items = pins.map(pin => ({
    ...pin,
    dx: Math.max(bounds.left + pad, Math.min(bounds.right - pad, pin.x)),
    dy: Math.max(bounds.top + pad, Math.min(bounds.bottom - pad, pin.y)),
  }))
  // Prioritize keeping selected pin near its exact landing point; gently push older/non-selected pins away.
  for (let pass = 0; pass < 6; pass++) {
    for (let i = 0; i < items.length; i++) {
      for (let j = i + 1; j < items.length; j++) {
        const a = items[i]
        const b = items[j]
        let vx = b.dx - a.dx
        let vy = b.dy - a.dy
        let dist = Math.hypot(vx, vy)
        if (dist >= minDist) continue
        if (dist < 0.01) {
          vx = (j % 2 === 0 ? 1 : -1)
          vy = (j % 2 === 0 ? -0.6 : 0.6)
          dist = Math.hypot(vx, vy)
        }
        const push = (minDist - dist) / 2 + 0.5
        const ux = vx / dist
        const uy = vy / dist
        if (a.selected && !b.selected) {
          b.dx += ux * push * 2
          b.dy += uy * push * 2
        } else if (b.selected && !a.selected) {
          a.dx -= ux * push * 2
          a.dy -= uy * push * 2
        } else {
          a.dx -= ux * push
          a.dy -= uy * push
          b.dx += ux * push
          b.dy += uy * push
        }
        a.dx = Math.max(bounds.left + pad, Math.min(bounds.right - pad, a.dx))
        a.dy = Math.max(bounds.top + pad, Math.min(bounds.bottom - pad, a.dy))
        b.dx = Math.max(bounds.left + pad, Math.min(bounds.right - pad, b.dx))
        b.dy = Math.max(bounds.top + pad, Math.min(bounds.bottom - pad, b.dy))
      }
    }
  }
  return items
}

/**
 * Position percentage pill labels near pins while preventing pill-to-pill overlap,
 * pill-to-pin badge overlap, and board clipping.
 */
export function layoutRatePills(pins, bounds) {
  const pillW = 42
  const pillH = 19
  const padX = pillW / 2 + 4
  const padY = pillH / 2 + 3
  const clamp = (x, y) => ({
    x: Math.max(bounds.left + padX, Math.min(bounds.right - padX, x)),
    y: Math.max(bounds.top + padY, Math.min(bounds.bottom - padY, y)),
  })
  const overlapsPin = (px, py, pin) => {
    const pinR = (pin.selected ? 13 : 11.5) + 3
    return Math.abs(px - pin.dx) < pillW / 2 + pinR && Math.abs(py - pin.dy) < pillH / 2 + pinR
  }
  const pills = pins
    .filter(pin => Boolean(pin.rate))
    .map(pin => {
      const preferredDy = pin.above ? -24 : 24
      const candidates = [
        clamp(pin.dx, pin.dy + preferredDy),
        clamp(pin.dx, pin.dy - preferredDy),
        clamp(pin.dx + 36, pin.dy),
        clamp(pin.dx - 36, pin.dy),
        clamp(pin.dx + 32, pin.dy + preferredDy),
        clamp(pin.dx - 32, pin.dy + preferredDy),
      ]
      // Pick the first candidate that doesn't cover any pin badge (including neighbor pins).
      let chosen = candidates[0]
      for (const cand of candidates) {
        if (!pins.some(other => overlapsPin(cand.x, cand.y, other))) {
          chosen = cand
          break
        }
      }
      return { shotIndex: pin.shotIndex, x: chosen.x, y: chosen.y, pin }
    })
  for (let pass = 0; pass < 8; pass++) {
    for (let i = 0; i < pills.length; i++) {
      for (let j = i + 1; j < pills.length; j++) {
        const a = pills[i]
        const b = pills[j]
        const overlapX = pillW + 3 - Math.abs(b.x - a.x)
        const overlapY = pillH + 2 - Math.abs(b.y - a.y)
        if (overlapX <= 0 || overlapY <= 0) continue
        if (overlapY <= overlapX) {
          const shift = overlapY / 2 + 0.5
          if (a.y <= b.y) { a.y -= shift; b.y += shift }
          else { a.y += shift; b.y -= shift }
        } else {
          const shift = overlapX / 2 + 0.5
          if (a.x <= b.x) { a.x -= shift; b.x += shift }
          else { a.x += shift; b.x -= shift }
        }
        Object.assign(a, clamp(a.x, a.y))
        Object.assign(b, clamp(b.x, b.y))
      }
    }
    // Keep pills clear of every pin badge after pill-to-pill separation.
    for (const pill of pills) {
      for (const pin of pins) {
        const pinR = (pin.selected ? 13 : 11.5) + 3
        const ox = pillW / 2 + pinR - Math.abs(pill.x - pin.dx)
        const oy = pillH / 2 + pinR - Math.abs(pill.y - pin.dy)
        if (ox <= 0 || oy <= 0) continue
        if (oy <= ox) {
          pill.y += pill.y >= pin.dy ? oy + 1 : -(oy + 1)
        } else {
          pill.x += pill.x >= pin.dx ? ox + 1 : -(ox + 1)
        }
        Object.assign(pill, clamp(pill.x, pill.y))
      }
    }
  }
  return new Map(pills.map(item => [item.shotIndex, { x: item.x, y: item.y }]))
}

// Keep a lane name inside its third of the court and clear of the actual
// landing markers. Only move the text, never change a pin to fit a label.
export function laneLabelY(x, center, laneHeight, isMiddle, pins, rates) {
  const blocked = y =>
    pins.some(p => Math.abs(p.dx - x) < 32 && Math.abs(p.dy - y) < 27) ||
    [...rates.values()].some(p => Math.abs(p.x - x) < 37 && Math.abs(p.y - y) < 19)
  const offsets = [isMiddle ? -10 : 0, -22, 22, -36, 36, -46, 46]
  for (const offset of offsets) {
    if (Math.abs(offset) + 8 <= laneHeight / 2 && !blocked(center + offset)) return center + offset
  }
  // Cluttered lane: keep the landing and rate legible.
  return null
}

async function courtImage(svg) {
  const copy = svg.cloneNode(true)
  const sources = svg.querySelectorAll("*")
  const targets = copy.querySelectorAll("*")
  // Resolve theme variables and styles before loading the detached SVG as an image.
  sources.forEach((element, index) => {
    const styles = getComputedStyle(element)
    for (const property of svgStyles) {
      const value = styles.getPropertyValue(property)
      // Fragment references belong to the exported SVG, not the surrounding page.
      if (value && !value.startsWith("url(")) targets[index].style.setProperty(property, value)
    }
  })
  copy.setAttribute("width", boardWidth)
  const { width, height } = svg.viewBox.baseVal
  copy.setAttribute("height", boardWidth * height / width)
  const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(copy)], { type: "image/svg+xml;charset=utf-8" }))
  try {
    const image = new Image()
    image.src = url
    await image.decode()
    return image
  } finally { URL.revokeObjectURL(url) }
}

export async function drawRoutineCard(source, { title, subtitle, mode, shots, showRates, active = -1, label }) {
  const styles = getComputedStyle(source)
  const token = name => styles.getPropertyValue(name).trim()
  const ink = token("--book-ink") || "#18241d"
  const muted = token("--book-muted") || "#52635a"
  const accent = token("--book-action") || "#1b6a4b"
  const rule = token("--book-rule") || "#d8e0da"
  const paper = token("--book-paper") || "#ffffff"
  const soft = token("--book-directory") || "#f5f7f5"
  const felt = token("--court-felt") || "#23483e"
  const svg = source.querySelector(".tt-map")
  const dimensions = svg.viewBox.baseVal
  const boardHeight = boardWidth * dimensions.height / dimensions.width
  const heads = [...source.querySelectorAll(".tt-top > span")].map(node => node.textContent)
  const lanes = [...source.querySelectorAll(".tt-lanes")].map(node => ({
    left: node.classList.contains("me"), names: [...node.children].map(labelNode => labelNode.textContent),
  }))

  // Measure title wrapping before final canvas sizing
  const measureCanvas = document.createElement("canvas")
  const measureCtx = measureCanvas.getContext("2d")
  if (!measureCtx) throw new Error("当前浏览器无法生成套路卡片。")
  const titleLines = wrapText(measureCtx, title, boardWidth, 28, 650, 2)
  const headerHeight = titleLines.length > 1 ? 132 : 102
  const legendY = headerHeight + 22
  const boardY = legendY + 42

  const rawPins = [...source.querySelectorAll(".tt-pin")].map((node, idx) => {
    const shotIndex = Number(node.dataset.shot ?? idx)
    const actor = node.dataset.actor || resolveShotActor(shots[shotIndex], shotIndex, mode)
    const palette = resolveActorPalette(actor)
    const percent = node.querySelector(".tt-pin-percent")
    const selected = active >= 0 && shotIndex === active
    const estimatedRate = shots[shotIndex]?.estimatedRate
    const rateFill = courtRateColor(estimatedRate, actor === "me")
    return {
      shotIndex,
      actor,
      x: padding + parseFloat(node.style.left) * boardWidth / 100,
      y: boardY + parseFloat(node.style.top) * boardHeight / 100,
      name: node.querySelector("span").textContent,
      fill: showRates ? rateFill : (selected ? palette.courtActive : palette.courtLine),
      stroke: "#11241c",
      ink: palette.courtInk,
      selected,
      isZeroRate: showRates && estimatedRate === 0,
      approximate: node.dataset.approx === "true",
      rate: showRates && percent?.textContent,
      above: percent?.dataset.below !== "true",
    }
  })
  const pins = layoutCardPins(rawPins, {
    left: padding,
    right: padding + boardWidth,
    top: boardY,
    bottom: boardY + boardHeight,
  })

  const image = await courtImage(svg)
  const summaryY = boardY + boardHeight + 24
  const rowsY = summaryY + (showRates ? 52 : 30)
  const height = rowsY + shots.length * rowHeight + padding
  const canvas = document.createElement("canvas")
  canvas.width = width * 2
  canvas.height = Math.ceil(height * 2)
  const ctx = canvas.getContext("2d")
  if (!ctx) throw new Error("当前浏览器无法生成套路卡片。")
  ctx.scale(2, 2)

  // Background & header
  ctx.fillStyle = paper
  ctx.fillRect(0, 0, width, height)
  ctx.fillStyle = soft
  ctx.fillRect(0, 0, width, headerHeight)
  ctx.fillStyle = rule
  ctx.fillRect(0, headerHeight - 1, width, 1)

  write(ctx, subtitle, padding, 30, 14.5, muted, { max: boardWidth })
  titleLines.forEach((line, i) => {
    write(ctx, line, padding, 66 + i * 34, 28, ink, { weight: 650, max: boardWidth })
  })

  // Self-contained actor legend strip above the table (readable off-site)
  drawActorBadge(ctx, padding + 7, legendY, 6.5, "me", { fill: ACTOR_PALETTE.me.courtLine, stroke: "#8f5e08", lineWidth: 1 })
  write(ctx, "我方击球（圆）", padding + 19, legendY, 13, ink, { weight: 600 })
  const oppLegendX = padding + 140
  drawActorBadge(ctx, oppLegendX, legendY, 6.5, "opponent", { fill: ACTOR_PALETTE.opponent.courtLine, stroke: "#185d8e", lineWidth: 1 })
  write(ctx, "对手击球（方）", oppLegendX + 12, legendY, 13, ink, { weight: 600 })
  if (active >= 0) {
    const actLegendX = oppLegendX + 132
    const activeActor = resolveShotActor(shots[active], active, mode)
    const activePalette = resolveActorPalette(activeActor)
    drawActorBadge(ctx, actLegendX, legendY, 5.5, activeActor, {
      fill: activePalette.courtActive,
      stroke: "#ffffff",
      lineWidth: 1.5,
      ringColor: felt,
    })
    write(ctx, `当前高亮：第${active + 1}板`, actLegendX + 13, legendY, 12.5, muted, { weight: 500 })
  }
  if (showRates) {
    write(ctx, "球路色按逐板估率显示", width - padding, legendY, 12.5, muted, { align: "right" })
  }

  // Player equipment headers & court SVG
  write(ctx, heads[0] || "我方", padding, boardY - 14, 13.5, muted, { max: boardWidth / 2 - 8 })
  write(ctx, heads[1] || "对手", width - padding, boardY - 14, 13.5, muted, { align: "right", max: boardWidth / 2 - 8 })
  ctx.drawImage(image, padding, boardY, boardWidth, boardHeight)
  const pillPositions = showRates
    ? layoutRatePills(pins, { left: padding, right: padding + boardWidth, top: boardY, bottom: boardY + boardHeight })
    : new Map()
  for (const { left, names } of lanes) {
    const x = left ? padding + 9 : width - padding - 9
    names.forEach((name, index) => {
      const center = boardY + (index + .5) * boardHeight / 3
      const y = laneLabelY(x + (left ? 13 : -13), center, boardHeight / 3, index === 1, pins, pillPositions)
      if (y != null) write(ctx, name, x, y, 12.5, "#e0ece4", { align: left ? "left" : "right" })
    })
  }

  // Draw pins (non-selected first, selected last on top)
  const orderedPins = [...pins].sort((a, b) => Number(a.selected) - Number(b.selected))
  for (const pin of orderedPins) {
    const moved = Math.hypot(pin.dx - pin.x, pin.dy - pin.y) > 4
    if (moved) {
      ctx.save()
      ctx.beginPath()
      ctx.moveTo(pin.x, pin.y)
      ctx.lineTo(pin.dx, pin.dy)
      ctx.strokeStyle = "#ffffffcc"
      ctx.lineWidth = 1.2
      ctx.stroke()
      ctx.beginPath()
      ctx.arc(pin.x, pin.y, 2.5, 0, 2 * Math.PI)
      ctx.fillStyle = pin.fill
      ctx.fill()
      ctx.restore()
    }
    const radius = pin.selected ? 13 : 11.5
    drawActorBadge(ctx, pin.dx, pin.dy, radius, pin.actor, {
      fill: pin.fill,
      stroke: pin.selected ? "#ffffff" : pin.stroke,
      lineWidth: pin.selected ? 2.2 : 1.6,
      dashed: (pin.approximate || pin.isZeroRate) && !pin.selected,
      ringColor: pin.selected ? "#ffffff" : null,
    })
    write(ctx, pin.name, pin.dx, pin.dy + 0.5, pin.selected ? 13.5 : 12.5, pin.ink, { weight: 700, align: "center" })
  }
  if (showRates) {
    for (const pin of orderedPins) {
      if (!pin.rate) continue
      const pos = pillPositions.get(pin.shotIndex)
      if (!pos) continue
      ctx.save()
      ctx.fillStyle = "#132c24"
      drawRoundedRect(ctx, pos.x - 21, pos.y - 9.5, 42, 19, 5)
      ctx.fill()
      ctx.strokeStyle = pin.fill
      ctx.lineWidth = 1.1
      ctx.stroke()
      ctx.restore()
      write(ctx, pin.rate, pos.x, pos.y + 0.5, 11.5, pin.fill, { weight: 700, align: "center" })
    }
  }

  write(ctx, label, padding, summaryY, 15.5, ink, { weight: 600, max: boardWidth })
  if (showRates) write(ctx, "最近一次逐板估计（仅自己估计，不含隐私笔记）", padding, summaryY + 24, 13, muted)

  // Bottom stroke list with matching dual-player color & shape badges
  shots.forEach((shot, index) => {
    const actor = resolveShotActor(shot, index, mode)
    const palette = resolveActorPalette(actor)
    const mine = actor === "me"
    const isActive = active >= 0 && index === active
    const y = rowsY + index * rowHeight
    const x = mine ? padding + 40 : padding + 76
    const rowWidth = boardWidth - 116
    const rowH = rowHeight - 7

    ctx.save()
    drawRoundedRect(ctx, x, y, rowWidth, rowH, 8)
    ctx.fillStyle = isActive ? palette.uiSoft : "#fafbfa"
    ctx.fill()
    ctx.strokeStyle = isActive ? palette.uiBorder : "#e5ebe7"
    ctx.lineWidth = isActive ? 1.5 : 1
    ctx.stroke()
    ctx.restore()

    // Actor accent edge bar
    ctx.fillStyle = isActive ? palette.uiAccent : palette.uiBorder
    ctx.fillRect(mine ? x : x + rowWidth - 3.5, y + 4, 3.5, rowH - 8)

    // Number badge matching court shape (circle = me, rounded square = opponent)
    const badgeX = mine ? padding + 16 : width - padding - 16
    drawActorBadge(ctx, badgeX, y + rowH / 2, 13, actor, {
      fill: palette.uiAccent,
      stroke: isActive ? "#ffffff" : null,
      lineWidth: 1.5,
      ringColor: isActive ? palette.uiAccent : null,
    })
    write(ctx, String(index + 1), badgeX, y + rowH / 2 + 0.5, 13, "#ffffff", { weight: 700, align: "center" })

    const textMax = rowWidth - (showRates ? 96 : 26)
    write(ctx, shot.name || `${palette.label}击球`, x + 14, y + 19, 17, ink, { weight: 650, max: textMax })
    const landingSide = shot.receiver === "opponent" ? "对手" : "我方"
    const subText = `${palette.label} · ${landingSide}${zoneName(shot.zone)}`
    write(ctx, subText, x + 14, y + 40, 13.5, muted, { max: textMax })

    if (showRates) {
      const rate = shot.estimatedRate
      write(ctx, rate == null ? "未评" : rate + "%", x + rowWidth - 14, y + rowH / 2, 14.5, accent, { weight: 650, align: "right" })
    }
  })

  return new Promise((resolve, reject) => canvas.toBlob(blob => {
    if (blob) resolve(blob)
    else reject(new Error("无法生成图片，请重新打开卡片试一次。"))
  }, "image/png"))
}

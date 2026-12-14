import { zoneName } from "../lib/table-tennis/catalog.mjs"

const font = 'system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif'
const width = 720
const padding = 40
const boardWidth = width - 2 * padding
const boardY = 132
const rowHeight = 58
const svgStyles = ["fill", "fill-opacity", "stroke", "stroke-opacity", "stroke-width", "stroke-dasharray",
  "stroke-linejoin", "stroke-linecap", "color", "vector-effect"]

function write(ctx, value, x, y, size, color, { weight = 400, align = "left", max } = {}) {
  ctx.fillStyle = color
  ctx.font = `${weight} ${size}px ${font}`
  ctx.textAlign = align
  ctx.textBaseline = "middle"
  if (max) ctx.fillText(value, x, y, max)
  else ctx.fillText(value, x, y)
}

function circle(ctx, x, y, radius, fill, stroke, dashed = false) {
  ctx.save()
  ctx.beginPath()
  ctx.arc(x, y, radius, 0, 2 * Math.PI)
  ctx.fillStyle = fill
  ctx.fill()
  ctx.strokeStyle = stroke
  ctx.lineWidth = 1.5
  if (dashed) ctx.setLineDash([2, 2])
  ctx.stroke()
  ctx.restore()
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

export async function drawRoutineCard(source, { title, subtitle, shots, showRates, active, label }) {
  const styles = getComputedStyle(source)
  const token = name => styles.getPropertyValue(name).trim()
  const ink = token("--book-ink")
  const muted = token("--book-muted")
  const accent = token("--book-action")
  const rule = token("--book-rule")
  const paper = token("--book-paper")
  const picked = token("--book-selected")
  const soft = token("--book-directory")
  const svg = source.querySelector(".tt-map")
  const dimensions = svg.viewBox.baseVal
  const boardHeight = boardWidth * dimensions.height / dimensions.width
  const heads = [...source.querySelectorAll(".tt-top > span")].map(node => node.textContent)
  const lanes = [...source.querySelectorAll(".tt-lanes")].map(node => ({
    left: node.classList.contains("me"), names: [...node.children].map(label => label.textContent),
  }))
  const pins = [...source.querySelectorAll(".tt-pin")].map(node => {
    const mark = getComputedStyle(node.querySelector("span"))
    const percent = node.querySelector(".tt-pin-percent")
    return {
      x: padding + parseFloat(node.style.left) * boardWidth / 100,
      y: boardY + parseFloat(node.style.top) * boardHeight / 100,
      name: node.querySelector("span").textContent,
      fill: mark.backgroundColor, stroke: mark.borderTopColor, ink: mark.color, outline: mark.outlineColor,
      selected: node.classList.contains("tt-current"), approximate: node.dataset.approx === "true",
      rate: showRates && percent?.textContent, above: percent?.dataset.below !== "true",
    }
  })
  const image = await courtImage(svg)
  const rowsY = boardY + boardHeight + (showRates ? 82 : 58)
  const height = rowsY + shots.length * rowHeight + padding
  const canvas = document.createElement("canvas")
  canvas.width = width * 2
  canvas.height = Math.ceil(height * 2)
  const ctx = canvas.getContext("2d")
  if (!ctx) throw new Error("当前浏览器无法生成套路卡片。")
  ctx.scale(2, 2)
  ctx.fillStyle = paper
  ctx.fillRect(0, 0, width, height)
  ctx.fillStyle = soft
  ctx.fillRect(0, 0, width, 104)
  ctx.fillStyle = rule
  ctx.fillRect(0, 103, width, 1)
  write(ctx, subtitle, padding, 32, 15, muted, { max: boardWidth })
  write(ctx, title, padding, 68, 31, ink, { weight: 650, max: boardWidth })

  write(ctx, heads[0], padding, boardY - 13, 14, muted, { max: boardWidth / 2 - 8 })
  write(ctx, heads[1], width - padding, boardY - 13, 14, muted, { align: "right", max: boardWidth / 2 - 8 })
  ctx.drawImage(image, padding, boardY, boardWidth, boardHeight)
  for (const { left, names } of lanes) {
    names.forEach((name, index) => write(ctx, name, left ? padding + 9 : width - padding - 9,
      boardY + (index + .5) * boardHeight / 3 - (index === 1 ? 10 : 0), 13, "#e0ece4", { align: left ? "left" : "right" }))
  }
  for (const pin of pins) {
    if (pin.selected) circle(ctx, pin.x, pin.y, 14, pin.fill, pin.outline)
    circle(ctx, pin.x, pin.y, 12, pin.fill, pin.stroke, pin.approximate && !pin.selected)
    write(ctx, pin.name, pin.x, pin.y, 13, pin.ink, { weight: 650, align: "center" })
    if (pin.rate) {
      const y = pin.y + (pin.above ? -25 : 25)
      ctx.fillStyle = token("--court-felt")
      ctx.fillRect(pin.x - 20, y - 9, 40, 18)
      write(ctx, pin.rate, pin.x, y, 12, pin.fill, { weight: 650, align: "center" })
    }
  }
  write(ctx, label, padding, boardY + boardHeight + 21, 16, ink, { weight: 600, max: boardWidth })
  if (showRates) write(ctx, "最近一次逐板估计", padding, boardY + boardHeight + 46, 14, muted)

  shots.forEach((shot, index) => {
    const mine = shot.receiver === "opponent"
    const y = rowsY + index * rowHeight
    const x = mine ? padding + 40 : padding + 76
    const rowWidth = boardWidth - 116
    if (index === active) {
      ctx.fillStyle = picked
      ctx.fillRect(x, y, rowWidth, rowHeight - 5)
    }
    ctx.fillStyle = index === active ? accent : rule
    ctx.fillRect(mine ? x : x + rowWidth - 2, y, 2, rowHeight - 5)
    const badge = mine ? padding + 14 : width - padding - 14
    circle(ctx, badge, y + 23, 13, paper, rule)
    write(ctx, String(index + 1), badge, y + 23, 13, muted, { align: "center" })
    write(ctx, shot.name, x + 12, y + 17, 18, ink, { weight: 650, max: rowWidth - (showRates ? 90 : 22) })
    write(ctx, (mine ? "对手" : "我方") + zoneName(shot.zone), x + 12, y + 39, 14, muted)
    if (showRates) {
      const rate = shot.estimatedRate
      write(ctx, rate == null ? "未评" : rate + "%", x + rowWidth - 12, y + 25, 15, accent, { weight: 650, align: "right" })
    }
  })

  return new Promise((resolve, reject) => canvas.toBlob(blob => {
    if (blob) resolve(blob)
    else reject(new Error("无法生成图片，请重新打开卡片试一次。"))
  }, "image/png"))
}

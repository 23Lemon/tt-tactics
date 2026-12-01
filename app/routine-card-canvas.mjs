const palette = {
  background: "#F2F5EF", ink: "#172D25", muted: "#4D6258", accent: "#315B4A",
  border: "#D8E2DA", paper: "#FFFFFF", badge: "#E5EEE8", surface: "#29483E",
  target: "#3D6858", grid: "#6F9281", net: "#C3D5C8", route: "#FFE098", ball: "#FFF2CB",
}
const fontFamily = '"PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif'
const width = 960
const scale = 1.5
const rowHeight = 249
const rowPitch = 264
const firstRow = 229
const courtX = 466
const courtWidth = 407
const courtHeight = 227

function text(ctx, value, x, y, size, { bold = false, color = palette.ink, align = "left", maxWidth } = {}) {
  ctx.fillStyle = color
  ctx.font = `${bold ? 700 : 400} ${size}px ${fontFamily}`
  ctx.textAlign = align
  ctx.textBaseline = "middle"
  if (maxWidth) ctx.fillText(value, x, y, maxWidth)
  else ctx.fillText(value, x, y)
}
function line(ctx, points, color, thickness) {
  ctx.strokeStyle = color
  ctx.lineWidth = thickness
  ctx.beginPath()
  points.forEach(([x, y], index) => index === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y))
  ctx.stroke()
}
function circle(ctx, [x, y], radius, color, outline) {
  ctx.fillStyle = color
  ctx.beginPath()
  ctx.arc(x, y, radius, 0, Math.PI * 2)
  ctx.fill()
  if (outline) {
    ctx.lineWidth = 3
    ctx.strokeStyle = outline
    ctx.stroke()
  }
}
function arrow(ctx, [x, y], angle, color, size) {
  ctx.save()
  ctx.translate(x, y)
  ctx.rotate(angle)
  ctx.fillStyle = color
  ctx.beginPath()
  ctx.moveTo(0, 0)
  ctx.lineTo(-size, -size * .44)
  ctx.lineTo(-size, size * .44)
  ctx.closePath()
  ctx.fill()
  ctx.restore()
}

function routeArrow(ctx, points) {
  const distances = points.slice(1).map(([x, y], index) => Math.hypot(x - points[index][0], y - points[index][1]))
  let remaining = distances.reduce((sum, value) => sum + value, 0) * .70
  for (const [index, distance] of distances.entries()) {
    if (distance > 0 && remaining <= distance) {
      const [x, y] = points[index]
      const dx = points[index + 1][0] - x
      const dy = points[index + 1][1] - y
      const fraction = remaining / distance
      arrow(ctx, [x + dx * fraction, y + dy * fraction], Math.atan2(dy, dx), palette.route, 19)
      return
    }
    remaining -= distance
  }
}

function drawCourt(ctx, y, row) {
  const right = courtX + courtWidth
  const bottom = y + courtHeight
  const net = courtX + courtWidth / 2
  ctx.fillStyle = palette.surface
  ctx.fillRect(courtX, y, courtWidth, courtHeight)
  ctx.fillStyle = palette.target
  ctx.fillRect(courtX + row.zoneColumn * courtWidth / 4, y + row.zoneRow * courtHeight / 3, courtWidth / 4, courtHeight / 3)
  ctx.setLineDash([6, 6])
  for (const column of [.25, .75]) {
    const x = courtX + column * courtWidth
    line(ctx, [[x, y], [x, bottom]], palette.grid, 1)
  }
  for (const lane of [1/3, 2/3]) {
    const gridY = y + lane * courtHeight
    line(ctx, [[courtX, gridY], [right, gridY]], palette.grid, 1)
  }
  ctx.setLineDash([])
  ctx.lineWidth = 2
  ctx.strokeStyle = palette.grid
  ctx.strokeRect(courtX, y, courtWidth, courtHeight)
  line(ctx, [[net, y - 5], [net, bottom + 5]], palette.net, 3)
  circle(ctx, [net, y - 5], 2.7, palette.net)
  circle(ctx, [net, bottom + 5], 2.7, palette.net)

  const track = row.track.map(([x, v]) => [courtX + x * courtWidth, y + v * courtHeight])
  ctx.save()
  ctx.beginPath()
  ctx.rect(courtX - 25, y - 7, courtWidth + 50, courtHeight + 14)
  ctx.clip()
  ctx.lineCap = "round"
  ctx.lineJoin = "round"
  if (row.schematic) ctx.setLineDash([9, 7])
  line(ctx, track, palette.ink, 7)
  line(ctx, track, palette.route, 4)
  ctx.setLineDash([])
  routeArrow(ctx, track)
  circle(ctx, track.at(-1), 10, palette.ball, palette.ink)
  ctx.restore()
}

function wrapLabel(ctx, label, size) {
  ctx.font = `700 ${size}px ${fontFamily}`
  const lines = [""]
  for (const character of label) {
    const index = lines.length - 1
    const candidate = lines[index] + character
    if (ctx.measureText(candidate).width > 338) lines.push(character)
    else lines[index] = candidate
  }
  return lines
}

function drawRow(ctx, y, row, index) {
  ctx.beginPath()
  ctx.roundRect(54, y, 852, rowHeight, 17)
  ctx.fillStyle = palette.paper
  ctx.fill()
  ctx.lineWidth = 2
  ctx.strokeStyle = palette.border
  ctx.stroke()

  circle(ctx, [106, y + 59], 19, palette.badge)
  text(ctx, String(index + 1), 106, y + 59, 23, { bold: true, color: palette.accent, align: "center" })
  text(ctx, row.role, 138, y + 59, 27, { bold: true, color: palette.muted })
  let size = 43
  let labels = wrapLabel(ctx, row.technique, size)
  while (labels.length > 2 && size > 30) {
    size = Math.max(30, size - 6)
    labels = wrapLabel(ctx, row.technique, size)
  }
  labels.forEach((word, i) => text(ctx, word, 86, y + 115 + i * (size + 3), size, { bold: true }))
  const targetY = Math.max(y + 177, y + 115 + (labels.length - 1) * (size + 3) + 36)
  text(ctx, row.target, 87, targetY, 30, { maxWidth: 338, color: palette.accent })
  drawCourt(ctx, y + 11, row)
}

export function drawRoutineCard(canvas, { title, rows }) {
  const height = 1110 + (rows.length - 3) * rowPitch
  canvas.width = width * scale
  canvas.height = height * scale
  const ctx = canvas.getContext("2d")
  if (!ctx) throw new Error("当前浏览器无法绘制套路卡片。")
  ctx.scale(scale, scale)
  ctx.fillStyle = palette.background
  ctx.fillRect(0, 0, width, height)

  text(ctx, "套路卡片", 56, 60, 27, { bold: true, color: palette.accent })
  text(ctx, title, 52, 123, 61, { bold: true, maxWidth: 854 })
  line(ctx, [[54, 177], [906, 177]], "#CFDDD2", 2)
  text(ctx, "我方", courtX + courtWidth / 4, 211, 25, { bold: true, color: palette.muted, align: "center" })
  text(ctx, "对方", courtX + courtWidth * .75, 211, 25, { bold: true, color: palette.muted, align: "center" })
  rows.forEach((row, index) => drawRow(ctx, firstRow + index * rowPitch, row, index))

  const legendY = height - 61
  line(ctx, [[58, legendY], [86, legendY]], palette.accent, 3)
  arrow(ctx, [88, legendY], 0, palette.accent, 11)
  text(ctx, "球路方向", 101, legendY, 24, { color: palette.muted })
  circle(ctx, [253, legendY], 6.5, palette.accent)
  text(ctx, "落点", 273, legendY, 24, { color: palette.muted })
  text(ctx, rows.some(row => row.schematic) ? "俯视示意 · 虚线为计划线路" : "俯视示意",
    903, legendY, 24, { color: palette.muted, align: "right" })
}

import assert from "node:assert/strict"
import test from "node:test"
import { courtRateColor, rateColor } from "./shot-rate.mjs"
import { layoutRatePills } from "../routine-card-canvas.mjs"

function parseColor(str) {
  if (str.startsWith("#")) {
    const hex = str.slice(1)
    return [
      parseInt(hex.slice(0, 2), 16),
      parseInt(hex.slice(2, 4), 16),
      parseInt(hex.slice(4, 6), 16),
    ]
  }
  const m = str.match(/rgb\((\d+),\s*(\d+),\s*(\d+)\)/)
  assert.ok(m, `unexpected color format: ${str}`)
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

function relativeLuminance([r, g, b]) {
  const srgb = [r, g, b].map(v => {
    const c = v / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * srgb[0] + 0.7152 * srgb[1] + 0.0722 * srgb[2]
}

function contrastRatio(c1, c2) {
  const l1 = relativeLuminance(parseColor(c1))
  const l2 = relativeLuminance(parseColor(c2))
  const [hi, lo] = l1 > l2 ? [l1, l2] : [l2, l1]
  return (hi + 0.05) / (lo + 0.05)
}

test("F-6：逐板估率在深绿球台 (#23483e) 上对我方与对手全区间均保持高对比度 (>= 5.0:1)", () => {
  const felt = "#23483e"
  const pillBg = "#132c24"
  const badgeInk = "#102119"
  const samples = [null, 0, 25, 50, 80, 100]

  for (const mine of [true, false]) {
    for (const rate of samples) {
      const color = courtRateColor(rate, mine)
      const ratioFelt = contrastRatio(color, felt)
      const ratioPill = contrastRatio(color, pillBg)
      const ratioInk = contrastRatio(color, badgeInk)
      assert.ok(
        ratioFelt >= 5.0,
        `courtRateColor(${rate}, mine=${mine})=${color} contrast on felt (${ratioFelt.toFixed(2)}) must be >= 5.0`,
      )
      assert.ok(
        ratioPill >= 7.5,
        `courtRateColor(${rate}, mine=${mine})=${color} contrast on pillBg (${ratioPill.toFixed(2)}) must be >= 7.5`,
      )
      assert.ok(
        ratioInk >= 8.0,
        `courtRateColor(${rate}, mine=${mine})=${color} contrast against dark badge ink (${ratioInk.toFixed(2)}) must be >= 8.0`,
      )
    }
  }

  // Light-surface UI rateColor remains intact for white-background controls
  assert.equal(rateColor(null, true), "#9aa7a0")
})

test("F-6：layoutRatePills 在相邻或贴边落点时自动避让重叠并限制在球台边界内", () => {
  const bounds = { left: 36, right: 684, top: 160, bottom: 520 }
  const crowdedPins = [
    { shotIndex: 0, dx: 45, dy: 170, rate: "95%", above: true },
    { shotIndex: 1, dx: 52, dy: 174, rate: "40%", above: true },
    { shotIndex: 2, dx: 676, dy: 512, rate: "0%", above: false },
    { shotIndex: 3, dx: 672, dy: 508, rate: "100%", above: false },
  ]
  const map = layoutRatePills(crowdedPins, bounds)
  assert.equal(map.size, 4)

  const list = [...map.values()]
  for (const pos of list) {
    assert.ok(pos.x >= bounds.left + 21, `pill x=${pos.x} clipped left`)
    assert.ok(pos.x <= bounds.right - 21, `pill x=${pos.x} clipped right`)
    assert.ok(pos.y >= bounds.top + 9.5, `pill y=${pos.y} clipped top`)
    assert.ok(pos.y <= bounds.bottom - 9.5, `pill y=${pos.y} clipped bottom`)
  }

  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const dx = Math.abs(list[i].x - list[j].x)
      const dy = Math.abs(list[i].y - list[j].y)
      assert.ok(dx >= 40 || dy >= 18, `pills ${i} and ${j} still overlap: dx=${dx}, dy=${dy}`)
    }
  }
})

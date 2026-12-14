import assert from "node:assert/strict"
import test from "node:test"
import { serveShot } from "./catalog.mjs"
import { buildRoutineCard } from "./routine-card.mjs"

const receive = { tech: "fhPush", zone: "bh-long" }
const reply = { tech: "bhHighUnder", zone: "bh-long" }
const first = serveShot("reverse", "sideUnder", "fh-short", "medium", -.56)
const item = { mode: "serve", myHand: "right", hand: "right", steps: [first, receive, reply] }

test("serve card uses the custom title and projects one court per saved shot", () => {
  const card = buildRoutineCard({ ...item, title: "我的练习", note: "仅自己可见" })
  assert.equal(card.title, "我的练习")
  assert.equal(buildRoutineCard(item).title, "逆旋侧下发正手短")
  assert.deepEqual(card.rows.map(row => [row.role, row.technique, row.target]), [
    ["我方发球", "逆旋侧下", "对手正手短"],
    ["对手接发", "正手劈长", "我方反手长"],
    ["我方应对", "反手拉下旋", "高吊 · 对手反手长"],
  ])
  assert.deepEqual(card.rows.map(row => [row.zoneColumn, row.zoneRow]), [[2, 0], [0, 0], [3, 2]])
  assert.ok(card.rows.every(row => !row.schematic))
  assert.equal(JSON.stringify(card).includes("仅自己可见"), false)
})

test("target columns are preserved for an alternate route and the third shot uses its own technique", () => {
  const other = { tech: "bhRushUnder", zone: "mid-long" }
  const alternate = { ...item, steps: [{ ...first, alternatives: [[receive, other]] }, receive, reply] }
  assert.equal(buildRoutineCard(alternate, 0).rows[2].target, "高吊 · 对手反手长")
  assert.equal(buildRoutineCard(alternate, 1).rows[2].target, "前冲 · 对手中间长")
  assert.throws(() => buildRoutineCard(alternate, 2), /线路不完整/)
})

test("four-shot receive card puts the opponent on the right and mirrors a left-handed receiver", () => {
  const firstReceive = { tech: "bhTouch", zone: "fh-short" }
  const steps = [first, firstReceive, receive, reply]
  const card = buildRoutineCard({ mode: "receive", myHand: "left", hand: "right", steps })
  assert.equal(card.title, "对手逆旋侧下发正手短")
  assert.deepEqual(card.rows.map(row => row.role), ["对手发球", "我方接发", "对手应对", "我方应对"])
  assert.deepEqual(card.rows.map(row => [row.zoneColumn, row.zoneRow]), [[1, 0], [2, 0], [0, 2], [3, 2]])
  assert.ok(card.rows[0].track.at(-1)[0] < .5)
  const rightHanded = buildRoutineCard({ mode: "receive", myHand: "right", hand: "right", steps })
  assert.equal(rightHanded.rows[0].zoneRow, 2)
  assert.ok(rightHanded.rows[0].track.at(-1)[1] > .5)
})

test("an unresolved legacy shot keeps the saved exact point as a planned path", () => {
  const point = { lateral: .8, depth: .008 }
  const blocked = { ...first, point }
  const card = buildRoutineCard({ ...item, steps: [blocked, receive, reply] })
  assert.ok(card.rows.every(row => row.schematic))
  const [x, y] = card.rows[0].track.at(-1)
  assert.equal(x, .504)
  assert.ok(Math.abs(y - .1) < 1e-6)
})

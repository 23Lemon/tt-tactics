import test from 'node:test'
import assert from 'node:assert/strict'
import { clipRebound, courtLayers, directionArrow, flightInsets, pinOffsets, projectWorld } from './court-projection.mjs'

test('straight paths stay straight across either end and side, including 25 cm serves', () => {
  for (const side of [-1, 1]) {
    const [a, b, c] = [-1, 0, 1].map(t => projectWorld([side * (.7625 + t * .1), side * (1.37 + t * .25)]))
    for (const k of [0, 1]) assert.ok(Math.abs(a[k] + c[k] - 2 * b[k]) < 1e-8)
    assert.equal(Math.round(Math.abs(c[0] - b[0])), 25)
  }
})

test('editor clips on the outgoing segment, details preserve endpoints in both orientations', () => {
  const box = flightInsets([])
  for (const end of [[400,110], [-200,20], [180,-120], [60,340], [500,300]]) {
    const path = [[137,75], end]
    const { points, clipped } = clipRebound(path, box)
    assert.equal(clipped, true)
    const [x,y] = points.at(-1)
    assert.ok(Math.abs((x-137)*(end[1]-75)-(y-75)*(end[0]-137)) < 1e-7)
    assert.ok(x >= -25.001 && x <= 299.001 && y >= -20.001 && y <= 172.501)
    for (const portrait of [true, false]) assert.equal(clipRebound(path, flightInsets([path], portrait)).clipped, false)
  }
  assert.equal(clipRebound([[240,70],[280,80]],box).clipped, false)
})

test('放大接球半台保留台内二跳，左右底线与侧边出界显示方向，全程仍保留落地点', () => {
  for (const side of ['me', 'opponent']) {
    const x = side === 'me' ? 20 : 254
    const box = flightInsets([], false, side)
    const short = [[x, 70], [x, 82]]
    assert.equal(clipRebound(short, box).clipped, false)
    for (const end of [[side === 'me' ? -80 : 354, 80], [x, -70], [x, 210]]) {
      const path = [[x, 70], end]
      const near = clipRebound(path, box)
      assert.ok(near.clipped)
      const [u, v] = near.points.at(-1)
      assert.ok(u < 0 || u > 274 || v < 0 || v > 152.5)
      assert.equal(clipRebound(path, flightInsets([path])).clipped, false)
    }
  }
})

test('编辑保留当前及前两板，详情与总览保留完整板序', () => {
  for (let active = 0; active < 8; active++) {
    const options = { editing: true, active, placed: true, aiming: true }
    const { first } = courtLayers(options)
    assert.equal(active - first + 1, Math.min(active + 1, 3))
    assert.equal(courtLayers({ ...options, overview: true }).first, 0)
    assert.equal(courtLayers({ active }).first, 0)
  }
})

test('待选、已选、发球调整与只读回看分别控制分区提示', () => {
  const options = { editing: true, active: 0 }
  assert.equal(courtLayers(options).guides, 'ready')
  assert.equal(courtLayers({ ...options, placed: true }).guides, 'quiet')
  assert.equal(courtLayers({ ...options, stance: true }).guides, 'off')
  assert.equal(courtLayers({ ...options, overview: true }).guides, 'off')
  assert.equal(courtLayers({ active: 1 }).guides, 'off')
  assert.equal(courtLayers({ active: 1, aiming: true }).guides, 'ready')
})

test('方向箭头避开球网，正反方向都沿局部球路切线', () => {
  const path = [[-40, 0], [120, 40], [137, 45], [245, 65]]
  const forward = directionArrow(path)
  assert.ok(forward.x < 125)
  assert.equal(forward.y, (forward.x + 40) / 4)
  assert.ok(forward.angle > 0)
  const reverse = directionArrow(path.map(([x,y]) => [274-x,y]))
  assert.equal(reverse.x, 274 - forward.x)
  assert.equal(reverse.angle, 180 - forward.angle)
  assert.equal(directionArrow([[1,1], [1,1]]), null)
})

test('重叠编号优先保留当前板位置，老编号向台内避让', () => {
  const points = [{ index: 1, x: 11, y: 41 }, { index: 3, x: 11, y: 43 }, { index: 5, x: 11, y: 41 }]
  const offsets = pinOffsets(points, 150, 270)
  assert.equal(offsets.has(5), false)
  assert.deepEqual(offsets.get(3), [24, 0])
  assert.deepEqual(offsets.get(1), [0, 24])
  assert.equal(pinOffsets([points[0], { index: 5, x: 120, y: 100 }], 150, 270).size, 0)
})

test("连续回放包含两次弹起至触球的状态，下一板从选定时刻连续出发", async () => {
  const { analyze } = await import("../../lib/table-tennis/physics.mjs")
  const { serveShot } = await import("../../lib/table-tennis/catalog.mjs")
  const { rallyTimeline, projectedTracks, replayPosition } = await import("./court-projection.mjs")
  for (const time of [0.18, 0.225]) {
    const results = analyze("serve", { myHand: "right", hand: "right" }, [
      serveShot("hook", "sideUnder", "fh-short"),
      { tech: "fhPush", zone: "bh-long" },
      { tech: "bhHighUnder", zone: "bh-long", contactTime: time },
    ])
    assert.ok(results.every(b => b.valid))
    const frames = rallyTimeline(results)
    const paths = projectedTracks(results)
    let t = 0
    for (const [i, ball] of results.entries()) {
      t += ball.flightTime
      assert.deepEqual(replayPosition(frames, t), projectWorld(ball.landing))
      if (i === 2) break
      const next = results[i + 1]
      const sample = ball.reboundStates[8]
      assert.ok(sample.t < next.contactTime)
      assert.deepEqual(replayPosition(frames, t + sample.t), projectWorld(sample.p))
      t += next.contactTime
      assert.deepEqual(replayPosition(frames, t), projectWorld(next.origin))
      assert.deepEqual(paths[i].at(-1), paths[i + 1][0])
    }
    assert.ok(Math.abs(frames.at(-1).t - t) < 1e-9)
    assert.ok(frames.every((f, i) => !i || f.t > frames[i - 1].t))
    const states = results[2].follow.states
    const tail = clipRebound(states.map(s => projectWorld(s.p)), flightInsets(paths)).points
    const clipped = rallyTimeline(results, states, tail)
    assert.ok(clipped.at(-1).t > t && clipped.at(-1).t <= t + states.at(-1).t)
    assert.deepEqual(clipped.at(-1).point, tail.at(-1))
  }
})

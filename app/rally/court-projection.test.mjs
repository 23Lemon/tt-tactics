import test from 'node:test'
import assert from 'node:assert/strict'
import { clipRebound, flightInsets, projectWorld } from './court-projection.mjs'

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

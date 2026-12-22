import assert from "node:assert/strict"
import test from "node:test"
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

test("F-2：重复点击当前已选中的「全览」或第 N 板是严格幂等操作，不会改变状态引用", () => {
  const initial = createRoutineCardState(0)
  assert.equal(initial.focusStep, -1)

  // Re-clicking active 全览 (-1) returns the exact same state object
  const sameOverview = selectCardFocus(initial, -1, 4)
  assert.equal(sameOverview, initial)

  // Switching to board 2 (index 1) updates focusStep
  const board2 = selectCardFocus(initial, 1, 4)
  assert.notEqual(board2, initial)
  assert.equal(board2.focusStep, 1)

  // Re-clicking active board 2 (index 1) returns the exact same state object
  const sameBoard2 = selectCardFocus(board2, 1, 4)
  assert.equal(sameBoard2, board2)

  // Clamping out-of-range focusStep and re-clicking the clamped last board is also idempotent
  const lastBoard = selectCardFocus(board2, 99, 4)
  assert.equal(lastBoard.focusStep, 3)
  assert.equal(selectCardFocus(lastBoard, 3, 4), lastBoard)
  assert.equal(selectCardFocus(lastBoard, 99, 4), lastBoard)
})

test("F-2：重复点击当前线路或当前估率开关保持幂等，切换线路重置板次和估率", () => {
  let state = createRoutineCardState(0)
  assert.equal(selectCardRoute(state, 0), state)
  assert.equal(setCardIncludeRates(state, false), state)

  state = selectCardFocus(state, 2, 5)
  state = setCardIncludeRates(state, true)
  assert.equal(setCardIncludeRates(state, true), state)

  const switched = selectCardRoute(state, 1)
  assert.equal(switched.routeIndex, 1)
  assert.equal(switched.focusStep, -1)
  assert.equal(switched.includeRates, false)
})

test("F-2：renderKey 精确隔离快速连续切换与重试，过期异步结果不覆盖最新选择", () => {
  const base = {
    itemId: "r-1",
    revision: 3,
    routeIndex: 0,
    active: -1,
    showRates: false,
    title: "测试套路",
    label: "全览",
    retryNonce: 0,
  }
  const keyOverview = buildCardRenderKey(base)
  const keyBoard1 = buildCardRenderKey({ ...base, active: 0, label: "第1板" })
  const keyRates = buildCardRenderKey({ ...base, showRates: true })

  assert.notEqual(keyOverview, keyBoard1)
  assert.notEqual(keyOverview, keyRates)

  // Stale preview from overview must NOT be treated as ready when user switched to board 1
  const previewOverview = { key: keyOverview, url: "blob:overview", error: "" }
  assert.equal(isPreviewReadyForKey(previewOverview, keyOverview), true)
  assert.equal(isPreviewReadyForKey(previewOverview, keyBoard1), false)

  // Error preview allows explicit retry via retryCardRender -> new key clears error state
  const errPreview = { key: keyBoard1, url: "", error: "无法生成图片" }
  assert.equal(isPreviewErrorForKey(errPreview, keyBoard1), true)
  assert.equal(isPreviewReadyForKey(errPreview, keyBoard1), false)

  const state = retryCardRender(createRoutineCardState(0))
  assert.equal(state.retryNonce, 1)
  const retryKey = buildCardRenderKey({ ...base, active: 0, label: "第1板", retryNonce: state.retryNonce })
  assert.notEqual(retryKey, keyBoard1)
  assert.equal(isPreviewErrorForKey(errPreview, retryKey), false)
})

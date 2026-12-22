import assert from "node:assert/strict"
import test from "node:test"
import {
  acceptExternalNote,
  beginNoteEdit,
  buildNoteSavePayload,
  continueNoteEdit,
  createNoteDraftState,
  isNoteDraftDirty,
  reconcileNoteDraftWithItem,
  requestCancelNoteEdit,
  updateNoteDraft,
} from "./note-draft.mjs"

const itemV1 = { id: "routine-1", revision: 1, title: "勾手抢攻", note: "原始笔记" }

test("F-3：开始编辑、修改草稿、未修改取消不弹确认、已修改取消先弹二次确认", () => {
  let state = createNoteDraftState(itemV1)
  assert.equal(state.editing, false)
  assert.equal(isNoteDraftDirty(state), false)

  state = beginNoteEdit(itemV1)
  assert.equal(state.editing, true)
  assert.equal(state.draft, "原始笔记")
  assert.equal(isNoteDraftDirty(state), false)

  // Cancel without edits closes immediately without confirmation
  const cleanClosed = requestCancelNoteEdit(state)
  assert.equal(cleanClosed.editing, false)
  assert.equal(cleanClosed.confirmDiscard, false)

  // Modify draft -> dirty becomes true; whitespace-only change stays clean
  state = updateNoteDraft(state, "  原始笔记  ")
  assert.equal(isNoteDraftDirty(state), false)

  state = updateNoteDraft(state, "原始笔记 + 盯住反手长")
  assert.equal(isNoteDraftDirty(state), true)

  // First cancel prompts discard confirmation without losing draft
  const prompting = requestCancelNoteEdit(state)
  assert.equal(prompting.editing, true)
  assert.equal(prompting.confirmDiscard, true)
  assert.equal(prompting.draft, "原始笔记 + 盯住反手长")

  // Continue editing clears confirmation and keeps draft
  const resumed = continueNoteEdit(prompting)
  assert.equal(resumed.editing, true)
  assert.equal(resumed.confirmDiscard, false)
  assert.equal(resumed.draft, "原始笔记 + 盯住反手长")

  // Explicit second cancel discards and exits editor
  const discarded = requestCancelNoteEdit(requestCancelNoteEdit(resumed))
  assert.equal(discarded.editing, false)
  assert.equal(discarded.confirmDiscard, false)
})

test("F-3：同套路非笔记字段更新（如切页/改顺序/改状态）不丢失未保存草稿并同步新 revision", () => {
  let state = updateNoteDraft(beginNoteEdit(itemV1), "未保存的新笔记")

  // Simulate another action bumping revision without changing note (e.g. route reorder)
  const itemV2SameNote = { ...itemV1, revision: 2, title: "勾手抢攻（改名）" }
  state = reconcileNoteDraftWithItem(state, itemV2SameNote)
  assert.equal(state.editing, true)
  assert.equal(state.draft, "未保存的新笔记")
  assert.equal(state.externalConflict, false)
  assert.equal(state.baseRevision, 2)

  const payload = buildNoteSavePayload(itemV2SameNote, state)
  assert.equal(payload.revision, 2)
  assert.equal(payload.note, "未保存的新笔记")
})

test("F-3：跨标签页或其他入口修改笔记时标记冲突，绝不静默覆盖草稿或以旧 revision 覆盖新笔记", () => {
  let state = updateNoteDraft(beginNoteEdit(itemV1), "我当前正在写的草稿")

  // Another tab updates the note to revision 3
  const itemV3OtherNote = { ...itemV1, revision: 3, note: "另一标签页刚保存的新笔记" }
  state = reconcileNoteDraftWithItem(state, itemV3OtherNote)
  assert.equal(state.editing, true)
  assert.equal(state.draft, "我当前正在写的草稿", "unsaved user draft must never be clobbered")
  assert.equal(state.externalConflict, true)
  assert.equal(state.latestExternalNote, "另一标签页刚保存的新笔记")
  assert.equal(state.baseRevision, 1, "baseRevision stays at 1 so normal save cannot silently overwrite v3")

  // Normal save still sends baseRevision=1 so store/API rejects stale overwrite
  const normalPayload = buildNoteSavePayload(itemV3OtherNote, state)
  assert.equal(normalPayload.revision, 1)

  // Explicit forceOverwrite uses latest revision 3
  const overwritePayload = buildNoteSavePayload(itemV3OtherNote, state, { forceOverwrite: true })
  assert.equal(overwritePayload.revision, 3)
  assert.equal(overwritePayload.note, "我当前正在写的草稿")

  // Accepting external note reloads latest content cleanly
  const accepted = acceptExternalNote(itemV3OtherNote)
  assert.equal(accepted.editing, true)
  assert.equal(accepted.draft, "另一标签页刚保存的新笔记")
  assert.equal(accepted.baseRevision, 3)
  assert.equal(accepted.externalConflict, false)
  assert.equal(isNoteDraftDirty(accepted), false)
})

test("F-3：切换到不同套路时重置草稿状态，避免串套路写入", () => {
  const state = updateNoteDraft(beginNoteEdit(itemV1), "套路1未保存草稿")
  const itemOther = { id: "routine-2", revision: 5, title: "另一套路", note: "套路2笔记" }
  const next = reconcileNoteDraftWithItem(state, itemOther)
  assert.equal(next.itemId, "routine-2")
  assert.equal(next.editing, false)
  assert.equal(next.baseNote, "套路2笔记")
})

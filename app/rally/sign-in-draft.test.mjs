import assert from "node:assert/strict"
import test from "node:test"
import { createDraft, getIdeas, applySteps, buildSteps, getStatus, updateServe } from "./rally-domain.mjs"
import { createDraftStorage } from "./draft-storage.mjs"
import { clearDraftAfterSignIn, readDraftAfterSignIn, rememberDraftForSignIn } from "./sign-in-draft.mjs"

function memoryStorage() {
  const values = new Map()
  return {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
  }
}

function completeDraft(mode, lateral = .5) {
  const base = updateServe(createDraft(mode, "left", "right", { me: { bh: "short" } }), {
    family: "hook", spin: "sideUnder", point: { lateral, depth: .25 },
  })
  const [idea] = getIdeas(base).branches
  return applySteps(base, idea.steps)
}

test("login restores either mode with its handedness and rubbers, stripping the saved ID", () => {
  for (const mode of ["serve", "receive"]) {
    const storage = memoryStorage()
    const draft = completeDraft(mode)
    const steps = buildSteps(draft)
    rememberDraftForSignIn(storage, { ...draft, steps, id: "existing-id", revision: 9 })
    const { draft: restored, conflict } = readDraftAfterSignIn(storage, { [mode]: createDraft(mode) })
    assert.equal(conflict, false)
    assert.equal(restored.mode, mode)
    assert.equal(restored.myHand, draft.myHand)
    assert.equal(restored.hand, draft.hand)
    assert.deepEqual(restored.steps, steps)
    assert.deepEqual(restored.rubbers, draft.rubbers)
    assert.equal(restored.saved, null)
    assert.equal(getStatus(restored).complete, true)
    clearDraftAfterSignIn(storage)
    assert.equal(readDraftAfterSignIn(storage, {}), null)
  }
})

test("a login handoff with same-mode work leaves the account and visitor drafts intact", () => {
  const local = memoryStorage(), session = memoryStorage()
  const accountStorage = createDraftStorage(() => local, () => "account")
  const guestStorage = createDraftStorage(() => local, () => "guest")
  const blank = createDraft("serve")
  const account = completeDraft("serve", .25)
  const guest = completeDraft("serve")
  accountStorage.store("serve", blank, account)
  guestStorage.store("serve", blank, guest)
  rememberDraftForSignIn(session, { ...guest, steps: buildSteps(guest) })

  const pending = readDraftAfterSignIn(session, accountStorage.restore().drafts)
  assert.equal(pending.conflict, true)
  assert.deepEqual(pending.draft.steps, guest.steps)
  assert.deepEqual(readDraftAfterSignIn(session, accountStorage.restore().drafts), pending)
  clearDraftAfterSignIn(session) // Keep the account draft.
  assert.deepEqual(accountStorage.restore().drafts.serve.steps, account.steps)
  assert.deepEqual(guestStorage.restore().drafts.serve.steps, guest.steps)
})

test("browser draft keys preserve the deployed pathname and account scopes", () => {
  const local = memoryStorage()
  const draft = completeDraft("receive")
  const key = "tt-tactics:draft:v1:/tt-tactics/:receive"
  local.setItem(key, JSON.stringify({ draft, updatedAt: 10 }))
  const pages = createDraftStorage(() => local, () => "/tt-tactics/")
  const account = createDraftStorage(() => local, () => "account")
  assert.equal(pages.restore().resume, "receive")
  assert.deepEqual(pages.restore().drafts.receive.steps, draft.steps)
  assert.equal(account.restore().resume, null)
  pages.store("receive", draft, createDraft("receive"))
  assert.equal(local.getItem(key), null)
})

test("example sign-in resumes separately even with an existing account draft", () => {
  const storage = memoryStorage()
  const account = completeDraft("receive", .25)
  const example = completeDraft("receive")
  rememberDraftForSignIn(storage, { ...example, steps: buildSteps(example), example: true })
  const pending = readDraftAfterSignIn(storage, { receive: account })
  assert.equal(pending.example, true)
  assert.equal(pending.source, "example")
  assert.deepEqual(pending.draft.steps, example.steps)
  assert.notDeepEqual(pending.draft.steps, account.steps)
})

test("beginner library sign-in preserves source='library' separately from account drafts", () => {
  const storage = memoryStorage()
  const account = completeDraft("serve", .25)
  const libraryRoutine = completeDraft("serve")
  rememberDraftForSignIn(storage, { ...libraryRoutine, steps: buildSteps(libraryRoutine), example: true, source: "library" })
  const pending = readDraftAfterSignIn(storage, { serve: account })
  assert.equal(pending.example, true)
  assert.equal(pending.source, "library")
  assert.equal(pending.conflict, undefined)
  assert.deepEqual(pending.draft.steps, libraryRoutine.steps)
})

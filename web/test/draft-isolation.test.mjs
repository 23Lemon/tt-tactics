import assert from "node:assert/strict"
import test from "node:test"
import { createDraftStorage } from "../../app/rally/draft-storage.mjs"
import { applySteps, createDraft, getIdeas, updateServe } from "../../app/rally/rally-domain.mjs"
import { createLibrarySessionStore, resolveWebStartupScope } from "../../app/rally/startup-preference.mjs"
import { GUEST_PREFS_KEY, createGuestStore, createMemoryGuestBackend } from "../src/guest-store.mjs"
import { clearWebDrafts, createWebDraftStorage, resolveWebDraftScope } from "../src/scoped-drafts.mjs"

function memoryStorage() {
  const map = new Map()
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
    keys: () => [...map.keys()],
  }
}

function makeDraft(mode, lateral) {
  const base = updateServe(createDraft(mode), {
    family: "hook",
    spin: "sideUnder",
    point: { lateral, depth: 0.25 },
  })
  const [idea] = getIdeas(base).branches
  return applySteps(base, idea.steps)
}

test("guest, account A, account B, GitHub Pages, and ChatGPT Site drafts are strictly isolated", () => {
  const local = memoryStorage()
  const guestDrafts = createWebDraftStorage(null, () => local)
  const userADrafts = createWebDraftStorage("user-alpha", () => local)
  const userBDrafts = createWebDraftStorage("user-beta", () => local)
  const pagesDrafts = createDraftStorage(() => local, () => "/tt-tactics/")
  const siteAccountDrafts = createDraftStorage(() => local, () => "account")

  assert.equal(resolveWebDraftScope(null), "web:guest")
  assert.equal(resolveWebDraftScope("user-alpha"), "web:user:user-alpha")
  assert.equal(resolveWebDraftScope("user-beta"), "web:user:user-beta")

  const blankServe = createDraft("serve")
  const blankReceive = createDraft("receive")

  const dGuest = makeDraft("serve", 0.55)
  const dUserA = makeDraft("serve", 0.25)
  const dUserB = makeDraft("receive", 0.72)
  const dPages = makeDraft("serve", 0.40)

  guestDrafts.store("serve", blankServe, dGuest)
  userADrafts.store("serve", blankServe, dUserA)
  userBDrafts.store("receive", blankReceive, dUserB)
  pagesDrafts.store("serve", blankServe, dPages)

  // Each scope reads ONLY its own draft
  assert.deepEqual(guestDrafts.restore().drafts.serve.steps, dGuest.steps)
  assert.equal(guestDrafts.restore().resume, "serve")

  assert.deepEqual(userADrafts.restore().drafts.serve.steps, dUserA.steps)
  assert.equal(userADrafts.restore().resume, "serve")

  assert.deepEqual(userBDrafts.restore().drafts.receive.steps, dUserB.steps)
  assert.equal(userBDrafts.restore().drafts.serve.steps.length, 0)
  assert.equal(userBDrafts.restore().resume, "receive")

  assert.deepEqual(pagesDrafts.restore().drafts.serve.steps, dPages.steps)
  assert.equal(siteAccountDrafts.restore().resume, null)

  // Clearing Account A's draft does NOT touch guest, Account B, or Pages
  userADrafts.store("serve", dUserA, blankServe)
  assert.equal(userADrafts.restore().resume, null)
  assert.deepEqual(guestDrafts.restore().drafts.serve.steps, dGuest.steps)
  assert.deepEqual(userBDrafts.restore().drafts.receive.steps, dUserB.steps)
  assert.deepEqual(pagesDrafts.restore().drafts.serve.steps, dPages.steps)
})

test("guest preferences use isolated web guest key and never collide with Pages/Site device key", async () => {
  const local = memoryStorage()
  local.setItem("tt-receive-preferences", JSON.stringify(["short"]))

  const guestStore = createGuestStore({
    backend: createMemoryGuestBackend(),
    getLocalStorage: () => local,
    targetWindow: () => null,
    BroadcastChannelImpl: () => undefined,
  })

  // Unset guest preferences should NOT inherit legacy Pages/Site key
  const initial = await guestStore.preferencesAdapter.load()
  assert.deepEqual(initial.groups, [])

  await guestStore.preferencesAdapter.write(initial, ["push", "flip"])
  assert.equal(local.getItem(GUEST_PREFS_KEY), JSON.stringify(["push", "flip"]))
  // Legacy key untouched
  assert.equal(local.getItem("tt-receive-preferences"), JSON.stringify(["short"]))
})

test("temporary library session state stays isolated across guest/accounts and clears on logout cleanup", () => {
  const local = memoryStorage()
  const session = memoryStorage()
  const guestSession = createLibrarySessionStore(() => session, () => resolveWebStartupScope(null))
  const userASession = createLibrarySessionStore(() => session, () => resolveWebStartupScope("user-alpha"))
  const userBSession = createLibrarySessionStore(() => session, () => resolveWebStartupScope("user-beta"))

  const guestPayload = { v: 1, viewMode: "library", mode: "serve", family: "plain", serveKey: "plainnf", replies: [] }
  const userAPayload = { v: 1, viewMode: "library", mode: "receive", family: "hook", serveKey: "hookuf", replies: [] }
  const userBPayload = { v: 1, viewMode: "editor", mode: "serve", family: "pendulum", serveKey: null, replies: [] }

  guestSession.write(guestPayload)
  userASession.write(userAPayload)
  userBSession.write(userBPayload)

  const userADrafts = createWebDraftStorage("user-alpha", () => local)
  userADrafts.store("serve", createDraft("serve"), makeDraft("serve", 0.35))

  // Logout cleanup for user-alpha clears BOTH its local drafts AND its temporary library session,
  // while leaving guest and user-beta completely intact!
  const removedDrafts = clearWebDrafts("user-alpha", local, session)
  assert.equal(removedDrafts, 1)
  assert.equal(userASession.read(), null)
  assert.deepEqual(guestSession.read(), guestPayload)
  assert.deepEqual(userBSession.read(), userBPayload)
})

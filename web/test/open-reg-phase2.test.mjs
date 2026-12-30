import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import {
  createTourCompletedPreference,
  createTourSeenPreference,
  resolveWebStartupScope,
} from "../../app/rally/startup-preference.mjs"
import { createAuthClient, formatWaitDuration } from "../src/auth-client.mjs"
import { carryOverGuestTutorialCompletion } from "../src/migration.mjs"

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)))

function createMemoryStorage() {
  const map = new Map()
  return {
    getItem(k) {
      return map.has(k) ? map.get(k) : null
    },
    setItem(k, v) {
      map.set(k, String(v))
    },
    removeItem(k) {
      map.delete(k)
    },
  }
}

test("P1-1 client: getRegistrationPolicy reads no-store policy, handles 3 modes, fails closed on error, and propagates AbortError", async () => {
  const calls = []
  let nextResponse = () => new Response(JSON.stringify({ mode: "open" }), { status: 200 })
  const client = createAuthClient({
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      return nextResponse(init)
    },
  })

  const openRes = await client.getRegistrationPolicy()
  assert.equal(openRes.status, "ready")
  assert.equal(openRes.mode, "open")
  assert.equal(calls[0].url, "/api/auth/registration-policy")
  assert.equal(calls[0].init.cache, "no-store")

  nextResponse = () => new Response(JSON.stringify({ mode: "invite-only" }), { status: 200 })
  assert.equal((await client.getRegistrationPolicy()).mode, "invite-only")

  nextResponse = () => new Response(JSON.stringify({ mode: "closed" }), { status: 200 })
  assert.equal((await client.getRegistrationPolicy()).mode, "closed")

  // 503 fails closed
  nextResponse = () =>
    new Response(JSON.stringify({ error: "db down", code: "AUTH_STORAGE_UNAVAILABLE" }), { status: 503 })
  const fail503 = await client.getRegistrationPolicy()
  assert.equal(fail503.status, "unavailable")
  assert.equal(fail503.mode, null)

  // Invalid mode fails closed
  nextResponse = () => new Response(JSON.stringify({ mode: "bogus" }), { status: 200 })
  const failInvalid = await client.getRegistrationPolicy()
  assert.equal(failInvalid.status, "unavailable")
  assert.equal(failInvalid.mode, null)

  // Network error fails closed
  nextResponse = () => {
    throw new TypeError("Failed to fetch")
  }
  const failNet = await client.getRegistrationPolicy()
  assert.equal(failNet.status, "unavailable")
  assert.equal(failNet.code, "NETWORK_ERROR")

  // AbortError propagates for stale-request cancellation
  const ac = new AbortController()
  ac.abort()
  nextResponse = () => {
    const err = new Error("aborted")
    err.name = "AbortError"
    throw err
  }
  await assert.rejects(() => client.getRegistrationPolicy({ signal: ac.signal }), (e) => e.name === "AbortError")
})

test("P2-2 & P2-3 client: wait duration formatting, Retry-After parsing, pendingEmailSaved propagation, and X-TT-Expected-Account isolation", async () => {
  assert.equal(formatWaitDuration(45), "45 秒")
  assert.equal(formatWaitDuration(120), "2 分钟")
  assert.equal(formatWaitDuration(810), "13 分 30 秒")
  assert.equal(formatWaitDuration(3660), "1 小时 1 分钟")

  const seen = []
  const client = createAuthClient({
    fetchImpl: async (url, init) => {
      seen.push({ url, headers: init.headers })
      if (url === "/api/auth/sign-up/username") {
        return new Response(
          JSON.stringify({ error: "操作过于频繁", code: "RATE_LIMITED" }),
          { status: 429, headers: { "Content-Type": "application/json", "Retry-After": "95" } },
        )
      }
      if (url === "/api/auth/bind-email") {
        return new Response(
          JSON.stringify({
            error: "待验证邮箱已保存，但验证邮件发送失败。",
            code: "MAIL_TIMEOUT",
            pendingEmailSaved: true,
            pendingEmail: "pending@example.test",
          }),
          { status: 503, headers: { "Content-Type": "application/json" } },
        )
      }
      return new Response(JSON.stringify({ status: true }), { status: 200 })
    },
  })

  await assert.rejects(
    () => client.signUp({ username: "rl_test", password: "Password!123", confirmPassword: "Password!123" }),
    (err) => err.status === 429 && err.retryAfterSeconds === 95 && /1 分 35 秒/.test(err.message),
  )

  await assert.rejects(
    () => client.bindEmail({ email: "pending@example.test", currentPassword: "Password!123", expectedAccountId: "acct-77" }),
    (err) =>
      err.status === 503 &&
      err.pendingEmailSaved === true &&
      err.pendingEmail === "pending@example.test" &&
      err.code === "MAIL_TIMEOUT",
  )
  assert.equal(seen.find((x) => x.url === "/api/auth/bind-email").headers["X-TT-Expected-Account"], "acct-77")

  await client.sendVerificationEmail("pending@example.test", { expectedAccountId: "acct-77" })
  assert.equal(seen.find((x) => x.url === "/api/auth/send-verification-email").headers["X-TT-Expected-Account"], "acct-77")
})

test("P3 tutorial migration: carries over ONLY genuinely completed guest library tutorial on successful migration to a NEW account (never skipped/seen-only/editor-spotlight, and never throws on storage failure)", () => {
  const storage = createMemoryStorage()
  const guestScope = resolveWebStartupScope(null)
  const guestLibSeen = createTourSeenPreference(() => storage, () => guestScope, "library-tutorial")
  const guestLibCompleted = createTourCompletedPreference(() => storage, () => guestScope, "library-tutorial")
  const guestEditorSeen = createTourSeenPreference(() => storage, () => guestScope, "editor-spotlight")
  const guestEditorCompleted = createTourCompletedPreference(() => storage, () => guestScope, "editor-spotlight")

  // Seed an untouched guest draft key to prove we never mutate guest drafts
  storage.setItem("tt-tactics:draft:web:guest:serve", JSON.stringify({ sentinel: true }))

  // 1. Guest has ONLY tour-seen (e.g. skipped tutorial or historical record) AND even editor-spotlight completed -> MUST NOT carry over!
  guestLibSeen.write(true)
  guestEditorSeen.write(true)
  guestEditorCompleted.write(true)
  const rSeenOnly = carryOverGuestTutorialCompletion({
    targetAccountId: "new-acct-seen-only",
    migrationResult: { skipped: false, migratedCount: 1, prefsMigrated: false },
    isNewAccount: true,
    storage,
  })
  assert.deepEqual(rSeenOnly.carriedChannels, [])
  assert.equal(
    createTourSeenPreference(() => storage, () => resolveWebStartupScope("new-acct-seen-only"), "library-tutorial").read(),
    false,
  )
  assert.equal(
    createTourCompletedPreference(() => storage, () => resolveWebStartupScope("new-acct-seen-only"), "library-tutorial").read(),
    false,
  )
  assert.equal(
    createTourSeenPreference(() => storage, () => resolveWebStartupScope("new-acct-seen-only"), "editor-spotlight").read(),
    false,
  )

  // Now guest genuinely completes library-tutorial (writes tour-completed)
  guestLibCompleted.write(true)
  assert.equal(guestLibCompleted.read(), true)

  // 2. Skipped migration -> must NOT carry over
  const rSkip = carryOverGuestTutorialCompletion({
    targetAccountId: "new-acct-skip",
    migrationResult: { skipped: true, migratedCount: 0, prefsMigrated: false },
    isNewAccount: true,
    storage,
  })
  assert.deepEqual(rSkip.carriedChannels, [])
  assert.equal(
    createTourSeenPreference(() => storage, () => resolveWebStartupScope("new-acct-skip"), "library-tutorial").read(),
    false,
  )

  // 3. Existing / switched account (isNewAccount: false) -> must NOT pollute other account!
  const rOther = carryOverGuestTutorialCompletion({
    targetAccountId: "existing-acct-b",
    migrationResult: { skipped: false, migratedCount: 2, prefsMigrated: true },
    isNewAccount: false,
    storage,
  })
  assert.deepEqual(rOther.carriedChannels, [])
  assert.equal(
    createTourSeenPreference(() => storage, () => resolveWebStartupScope("existing-acct-b"), "library-tutorial").read(),
    false,
  )

  // 4. Failed / empty migration -> must NOT carry over
  const rEmpty = carryOverGuestTutorialCompletion({
    targetAccountId: "new-acct-empty",
    migrationResult: { skipped: false, migratedCount: 0, prefsMigrated: false },
    isNewAccount: true,
    storage,
  })
  assert.deepEqual(rEmpty.carriedChannels, [])

  // 5. Successful migration to newly registered account -> carries over ONLY library-tutorial (NEVER editor-spotlight)!
  const rSuccess = carryOverGuestTutorialCompletion({
    targetAccountId: "new-acct-ok",
    migrationResult: { skipped: false, migratedCount: 1, prefsMigrated: false },
    isNewAccount: true,
    storage,
  })
  assert.deepEqual(rSuccess.carriedChannels, ["library-tutorial"])
  assert.equal(
    createTourSeenPreference(() => storage, () => resolveWebStartupScope("new-acct-ok"), "library-tutorial").read(),
    true,
  )
  assert.equal(
    createTourCompletedPreference(() => storage, () => resolveWebStartupScope("new-acct-ok"), "library-tutorial").read(),
    true,
  )
  assert.equal(
    createTourSeenPreference(() => storage, () => resolveWebStartupScope("new-acct-ok"), "editor-spotlight").read(),
    false,
  )
  assert.equal(
    createTourCompletedPreference(() => storage, () => resolveWebStartupScope("new-acct-ok"), "editor-spotlight").read(),
    false,
  )
  // Guest draft & guest tutorial flags remain completely untouched
  assert.equal(storage.getItem("tt-tactics:draft:web:guest:serve"), JSON.stringify({ sentinel: true }))
  assert.equal(guestLibSeen.read(), true)
  assert.equal(guestLibCompleted.read(), true)

  // 6. Storage access exception (SecurityError getter or QuotaExceededError setItem) NEVER throws or blocks migration!
  const rThrowingGetter = carryOverGuestTutorialCompletion({
    targetAccountId: "new-acct-blocked",
    migrationResult: { skipped: false, migratedCount: 1, prefsMigrated: false },
    isNewAccount: true,
    getStorage: () => {
      throw new Error("SecurityError: localStorage blocked")
    },
  })
  assert.deepEqual(rThrowingGetter.carriedChannels, [])

  const quotaStorage = {
    getItem: (k) => storage.getItem(k),
    setItem: () => {
      throw new Error("QuotaExceededError")
    },
    removeItem: () => {
      throw new Error("QuotaExceededError")
    },
  }
  const rQuota = carryOverGuestTutorialCompletion({
    targetAccountId: "new-acct-quota",
    migrationResult: { skipped: false, migratedCount: 1, prefsMigrated: false },
    isNewAccount: true,
    storage: quotaStorage,
  })
  assert.deepEqual(rQuota.carriedChannels, [])
})

test("P2-5 & P3 UI contracts: mobile guest keeps icon+登录, login form has forgot-password & no-email hint, important errors & signup mail-failure notice persist without cross-account leakage", () => {
  const webCss = fs.readFileSync(path.join(REPO_ROOT, "web", "src", "web-app.css"), "utf8")
  const webAppSrc = fs.readFileSync(path.join(REPO_ROOT, "web", "src", "web-app.jsx"), "utf8")
  const workbenchSrc = fs.readFileSync(path.join(REPO_ROOT, "app", "rally", "rally-workbench.jsx"), "utf8")

  // P2-5: mobile only hides label for signed-in users, never signed-out 「登录」
  assert.match(webCss, /\.web-account-button\[data-signed-in='true'\] \.web-account-label\s*\{\s*display:\s*none;/)
  assert.equal(/@media\s*\(max-width:\s*560px\)\s*\{\s*\.web-account-label\s*\{/.test(webCss), false)

  // P3 login forgot-password entry & no-email recovery expectation
  assert.match(webAppSrc, /忘记密码？前往找回密码/)
  assert.match(webAppSrc, /未绑定邮箱的账号暂无法自助找回，请联系管理员协助处理/)

  // P3 persistent error banner & account-scoped signup mail-failure persistent alert
  assert.match(webAppSrc, /if \(!banner \|\| banner\.persistent\) return undefined/)
  assert.match(webAppSrc, /data-tone=\{banner\.tone\}/)
  assert.match(webAppSrc, /role=\{banner\.tone === "error" \? "alert" : "status"\}/)
  assert.match(webCss, /\.web-banner\[data-tone='error'\]/)
  assert.match(webAppSrc, /data-testid="web-persistent-account-notice"/)
  assert.match(webAppSrc, /user && persistentAccountNotice && persistentAccountNotice\.accountId === user\.id/)
  assert.match(webAppSrc, /await onSignedIn\(result\.sessionState, \{ extraNotice, persistentNotice, isNewAccount: true \}\)/)

  // P3 workbench: handleSkipLibraryTutorial writes ONLY libTutorialPref (never libTutorialCompletedPref)
  const skipFn = workbenchSrc.match(/function handleSkipLibraryTutorial\(\)\s*\{[\s\S]*?\n  \}/)
  assert.ok(skipFn, "handleSkipLibraryTutorial should exist")
  assert.equal(skipFn[0].includes("libTutorialPref.write(true)"), true)
  assert.equal(skipFn[0].includes("libTutorialCompletedPref"), false)
})

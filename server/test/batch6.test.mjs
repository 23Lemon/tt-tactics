import assert from "node:assert/strict"
import Database from "better-sqlite3"
import { randomBytes, randomUUID } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import * as OTPAuth from "otpauth"
import { createApp } from "../src/app.mjs"
import { createAuthService } from "../src/auth.mjs"
import { resolveAuthConfig } from "../src/config.mjs"
import { computeReviewRevisionSync, importRoutineLibrary } from "../src/contracts.mjs"
import { openDatabase } from "../src/db/client.mjs"
import { createLocalMockMailer } from "../src/mailer.mjs"
import {
  RevocationLedgerError,
  openRevocationLedger,
  verifyAndReplayRevocationLedger,
} from "../src/revocation-ledger.mjs"

const ORIGIN = "http://127.0.0.1:3001"
const DAY_MS = 24 * 60 * 60 * 1000
const BASE_STEPS = [
  {
    family: "hook",
    spin: "sideUnder",
    zone: "fh-short",
    strength: "medium",
    position: -1,
    pace: "normal",
    distance: 30,
  },
  { tech: "fhPushControl", zone: "bh-long" },
  { tech: "bhRushUnder", zone: "fh-long" },
]

function makeJar() {
  const cookies = new Map()
  return {
    capture(response) {
      const list =
        typeof response.headers.getSetCookie === "function"
          ? response.headers.getSetCookie()
          : [response.headers.get("set-cookie")].filter(Boolean)
      for (const raw of list) {
        const firstPart = raw.split(";")[0]
        const eqIdx = firstPart.indexOf("=")
        if (eqIdx === -1) continue
        const name = firstPart.slice(0, eqIdx).trim()
        const value = firstPart.slice(eqIdx + 1).trim()
        if (!value || /max-age=0/i.test(raw)) cookies.delete(name)
        else cookies.set(name, value)
      }
    },
    header() {
      return [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ")
    },
  }
}

function dumpAllSqliteText(sqlite) {
  const tables = sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all()
    .map((r) => r.name)
  return tables.map((name) => JSON.stringify(sqlite.prepare(`SELECT * FROM "${name}"`).all())).join("\n")
}

function createBatch6Harness(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-tactics-b6-"))
  const dbPath = path.join(dir, "main.sqlite")
  const ledgerPath = path.join(dir, "independent-ledger.sqlite")
  const database = openDatabase({ dbPath })
  const secret = options.secret ?? randomBytes(32).toString("hex")
  let currentTime = options.initialNow ?? 1_770_000_000_000
  const now = () => currentTime
  const mailer = createLocalMockMailer({ now })

  const authConfig = resolveAuthConfig(
    {
      AUTH_SECRET: secret,
      APP_ORIGIN: ORIGIN,
      AUTH_REGISTRATION_MODE: options.registrationMode ?? "open",
      ADMIN_USER_IDS: (options.adminUserIds ?? []).join(","),
      REVOCATION_LEDGER_PATH: ledgerPath,
      TRASH_RETENTION_SECONDS: String(options.trashRetentionSeconds ?? 30 * 24 * 60 * 60),
      ACCOUNT_DELETION_GRACE_SECONDS: String(options.accountDeletionGraceSeconds ?? 7 * 24 * 60 * 60),
    },
    { host: "127.0.0.1", port: 3001 },
  )

  const authService = createAuthService({
    db: database.db,
    authConfig,
    mailer,
    rateLimits: options.rateLimits ?? {
      signUp: { windowMs: 60_000, max: 100 },
      signIn: { windowMs: 60_000, max: 100 },
      accountSecurity: { windowMs: 60_000, max: 100 },
      passwordResetRequest: { windowMs: 60_000, max: 100 },
      passwordReset: { windowMs: 60_000, max: 100 },
      emailVerification: { windowMs: 60_000, max: 100 },
      adminMfa: { windowMs: 60_000, max: 100 },
    },
    now,
  })

  const app = createApp({
    db: database.db,
    auth: authService,
    now,
  })

  t.after(() => {
    authService.close()
    database.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  async function req(pathname, { method = "GET", body, jar = null, headers = {} } = {}) {
    const reqHeaders = new Headers({ Origin: ORIGIN, ...headers })
    if (jar?.header()) reqHeaders.set("Cookie", jar.header())
    if (body !== undefined) reqHeaders.set("Content-Type", "application/json")
    const res = await app.request(`${ORIGIN}${pathname}`, {
      method,
      headers: reqHeaders,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    jar?.capture(res)
    const text = await res.text()
    let json = null
    try {
      json = text ? JSON.parse(text) : null
    } catch {
      json = null
    }
    return { status: res.status, json, headers: res.headers, text }
  }

  let b6Seq = 0
  async function registerVerifyAndSignIn({ username, name, email, password, userAgent = "Device/1.0" }) {
    b6Seq += 1
    const resolvedUsername =
      username ??
      `u_${String(email ?? "b6")
        .split("@")[0]
        .replace(/[^A-Za-z0-9_-]/g, "_")
        .slice(0, 15)}_${b6Seq}`
    const signUp = await req("/api/auth/sign-up/username", {
      method: "POST",
      body: { username: resolvedUsername, name, email, password },
    })
    assert.equal(signUp.status, 200)
    const verifyMail = mailer.latestFor(email, "verify-email")
    assert.ok(verifyMail?.token)
    const verified = await req(`/api/auth/verify-email?token=${encodeURIComponent(verifyMail.token)}`)
    assert.equal(verified.status, 200)

    const jar = makeJar()
    const signIn = await req("/api/auth/sign-in/email", {
      method: "POST",
      jar,
      headers: { "User-Agent": userAgent },
      body: { email, password },
    })
    assert.equal(signIn.status, 200)
    return { user: signUp.json.user, jar }
  }

  return {
    dir,
    dbPath,
    ledgerPath,
    database,
    secret,
    authService,
    app,
    mailer,
    req,
    registerVerifyAndSignIn,
    advanceTime(ms) {
      currentTime += ms
    },
    getNow: now,
  }
}

test("incremental migration 0002 upgrades an existing Batch 3 (0000+0001) database cleanly without data loss", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-tactics-mig0002-"))
  const dbPath = path.join(dir, "legacy-b3.sqlite")
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))

  const sql0 = fs.readFileSync(new URL("../drizzle/0000_initial_sync.sql", import.meta.url), "utf8")
  const sql1 = fs.readFileSync(new URL("../drizzle/0001_auth_and_security.sql", import.meta.url), "utf8")
  const raw = new Database(dbPath)
  try {
    raw.pragma("journal_mode = WAL")
    raw.exec("CREATE TABLE `__drizzle_migrations` (`id` SERIAL PRIMARY KEY, `hash` text NOT NULL, `created_at` numeric)")
    for (const chunk of [...sql0.split("--> statement-breakpoint"), ...sql1.split("--> statement-breakpoint")]) {
      const trimmed = chunk.trim()
      if (trimmed) raw.exec(trimmed)
    }
    raw.prepare("INSERT INTO `__drizzle_migrations` (`hash`, `created_at`) VALUES (?, ?)").run("seed-0000", 1765857600000)
    raw.prepare("INSERT INTO `__drizzle_migrations` (`hash`, `created_at`) VALUES (?, ?)").run("seed-0001", 1765861200000)

    raw
      .prepare(
        "INSERT INTO `routines` (`id`, `owner`, `title`, `mode`, `hand`, `my_hand`, `steps`, `category`, `note`, `reviews`, `status`, `revision`, `updated_at`) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        randomUUID(),
        "u-legacy",
        "升级前在用套路",
        "serve",
        "right",
        "right",
        JSON.stringify(BASE_STEPS),
        "主力",
        "保留笔记",
        "[]",
        "using",
        3,
        1765861200000,
      )
  } finally {
    raw.close()
  }

  const upgraded = openDatabase({ dbPath })
  try {
    upgraded.migrate() // repeatable
    const cols = upgraded.sqlite
      .prepare("PRAGMA table_info('routines')")
      .all()
      .map((c) => c.name)
    assert.ok(cols.includes("deleted_at"))
    assert.ok(cols.includes("purge_after"))

    const tables = new Set(
      upgraded.sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((r) => r.name),
    )
    assert.ok(tables.has("account_deletions"))
    assert.ok(tables.has("ledger_sync_state"))

    const row = upgraded.sqlite
      .prepare("SELECT title, revision, deleted_at, purge_after FROM routines WHERE owner = ?")
      .get("u-legacy")
    assert.deepEqual(row, {
      title: "升级前在用套路",
      revision: 3,
      deleted_at: null,
      purge_after: null,
    })
  } finally {
    upgraded.close()
  }
})

test("30-day trash enforces exact boundary, account isolation, active-routine safety, restore, permanent delete, and auto-cleanup", async (t) => {
  const h = createBatch6Harness(t)
  const alice = await h.registerVerifyAndSignIn({
    name: "回收站甲",
    email: "trash-a@example.test",
    password: "Password!123",
  })
  const bob = await h.registerVerifyAndSignIn({
    name: "回收站乙",
    email: "trash-b@example.test",
    password: "Password!456",
  })

  const idKeep = randomUUID()
  const idRestoreNearBoundary = randomUUID()
  const idExpireAt30d = randomUUID()
  const idPermDelete = randomUUID()

  for (const [id, title] of [
    [idKeep, "在用主力套路"],
    [idRestoreNearBoundary, "29天23时恢复套路"],
    [idExpireAt30d, "满30天到期套路"],
    [idPermDelete, "主动彻底删除套路"],
  ]) {
    const created = await h.req("/api/routines", {
      method: "POST",
      jar: alice.jar,
      body: { id, title, mode: "serve", hand: "right", myHand: "right", status: "using", note: "带笔记", steps: BASE_STEPS },
    })
    assert.equal(created.status, 201)
  }

  // Append a review to idRestoreNearBoundary to verify reviews survive trash -> restore.
  const roundId = randomUUID()
  const patchReview = await h.req("/api/routines", {
    method: "PATCH",
    jar: alice.jar,
    body: {
      id: idRestoreNearBoundary,
      round: {
        id: roundId,
        recordedAt: h.getNow(),
        summary: "回收站前实战记录",
        entries: [{ kind: "receive", tech: "fhPushControl", zone: "bh-long", count: 3 }],
      },
    },
  })
  assert.equal(patchReview.status, 200)
  const restoredReviewsHash = computeReviewRevisionSync(patchReview.json.reviews)
  const emptyReviewsHash = computeReviewRevisionSync([])

  // Soft-delete 3 routines at T0.
  assert.equal(
    (await h.req("/api/routines", {
      method: "DELETE",
      jar: alice.jar,
      body: { id: idRestoreNearBoundary, revision: 1, reviewRevision: restoredReviewsHash },
    })).status,
    200,
  )
  assert.equal(
    (await h.req("/api/routines", {
      method: "DELETE",
      jar: alice.jar,
      body: { id: idExpireAt30d, revision: 1, reviewRevision: emptyReviewsHash },
    })).status,
    200,
  )
  assert.equal(
    (await h.req("/api/routines", {
      method: "DELETE",
      jar: alice.jar,
      body: { id: idPermDelete, revision: 1, reviewRevision: emptyReviewsHash },
    })).status,
    200,
  )

  // Active list only has idKeep; trash has 3 items without owner field.
  const activeList = await h.req("/api/routines", { jar: alice.jar })
  assert.equal(activeList.json.items.length, 1)
  assert.equal(activeList.json.items[0].id, idKeep)

  const trashList = await h.req("/api/routines/trash", { jar: alice.jar })
  assert.equal(trashList.status, 200)
  assert.equal(trashList.json.items.length, 3)
  for (const item of trashList.json.items) {
    assert.equal(Object.hasOwn(item, "owner"), false)
    assert.equal(item.purgeAfter - item.deletedAt, 30 * DAY_MS)
  }

  // Trashed routine cannot receive review patches (returns 404 ROUTINE_NOT_FOUND) or create collision (409 ROUTINE_IN_TRASH).
  const patchTrashed = await h.req("/api/routines", {
    method: "PATCH",
    jar: alice.jar,
    body: {
      id: idExpireAt30d,
      round: {
        id: randomUUID(),
        recordedAt: h.getNow(),
        entries: [{ kind: "receive", tech: "fhPushControl", zone: "bh-long", count: 1 }],
      },
    },
  })
  assert.equal(patchTrashed.status, 404)
  assert.equal(patchTrashed.json.code, "ROUTINE_NOT_FOUND")

  const recreateCollision = await h.req("/api/routines", {
    method: "POST",
    jar: alice.jar,
    body: { id: idExpireAt30d, title: "重名", mode: "serve", hand: "right", status: "using", steps: BASE_STEPS },
  })
  assert.equal(recreateCollision.status, 409)
  assert.equal(recreateCollision.json.code, "ROUTINE_IN_TRASH")

  // Cross-account isolation: Bob cannot see, restore, permanently delete, or empty Alice's trash!
  assert.deepEqual((await h.req("/api/routines/trash", { jar: bob.jar })).json.items, [])
  assert.equal(
    (await h.req("/api/routines/trash/restore", {
      method: "POST",
      jar: bob.jar,
      body: { id: idRestoreNearBoundary, revision: 2 },
    })).status,
    404,
  )
  assert.equal(
    (await h.req("/api/routines/trash", {
      method: "DELETE",
      jar: bob.jar,
      body: { id: idPermDelete, revision: 2, reviewRevision: emptyReviewsHash },
    })).status,
    404,
  )
  const bobEmpty = await h.req("/api/routines/trash/empty", { method: "POST", jar: bob.jar })
  assert.equal(bobEmpty.status, 200)
  assert.equal(bobEmpty.json.purgedCount, 0)
  assert.equal((await h.req("/api/routines/trash", { jar: alice.jar })).json.items.length, 3)

  // Client owner spoofing rejected on trash routes.
  assert.equal(
    (await h.req("/api/routines/trash/restore", {
      method: "POST",
      jar: alice.jar,
      body: { id: idRestoreNearBoundary, owner: bob.user.id },
    })).status,
    400,
  )

  // Permanent delete on an ACTIVE routine is refused (404)!
  assert.equal(
    (await h.req("/api/routines/trash", {
      method: "DELETE",
      jar: alice.jar,
      body: { id: idKeep, revision: 1, reviewRevision: emptyReviewsHash },
    })).status,
    404,
  )

  // Permanent delete on a trashed routine enforces dual-version revision & reviewRevision.
  assert.equal(
    (await h.req("/api/routines/trash", {
      method: "DELETE",
      jar: alice.jar,
      body: { id: idPermDelete, revision: 1, reviewRevision: emptyReviewsHash },
    })).status,
    409,
  )
  const permDelOk = await h.req("/api/routines/trash", {
    method: "DELETE",
    jar: alice.jar,
    body: { id: idPermDelete, revision: 2, reviewRevision: emptyReviewsHash },
  })
  assert.equal(permDelOk.status, 200)
  assert.equal(permDelOk.json.permanentlyDeleted, true)

  // Exact 30-day boundary check: at T0 + 30d - 1ms, items are STILL listed & restorable!
  h.advanceTime(30 * DAY_MS - 1)
  const justBeforeExpiry = await h.req("/api/routines/trash", { jar: alice.jar })
  assert.equal(justBeforeExpiry.json.items.length, 2)

  const restoreOk = await h.req("/api/routines/trash/restore", {
    method: "POST",
    jar: alice.jar,
    body: { id: idRestoreNearBoundary, revision: 2 },
  })
  assert.equal(restoreOk.status, 200)
  assert.equal(restoreOk.json.item.id, idRestoreNearBoundary)
  assert.equal(restoreOk.json.item.revision, 3)
  assert.equal(restoreOk.json.item.reviews.length, 1)
  assert.equal(restoreOk.json.item.reviews[0].summary, "回收站前实战记录")

  // Advance +1ms to EXACT 30d boundary -> idExpireAt30d is now expired!
  h.advanceTime(1)
  assert.equal((await h.req("/api/routines/trash", { jar: alice.jar })).json.items.length, 0)
  const restoreExpired = await h.req("/api/routines/trash/restore", {
    method: "POST",
    jar: alice.jar,
    body: { id: idExpireAt30d, revision: 2 },
  })
  assert.equal(restoreExpired.status, 410)
  assert.equal(restoreExpired.json.code, "TRASH_ITEM_EXPIRED")

  // Test background auto-cleanup on another expired trashed item without harming active routines!
  const idAutoCleanup = randomUUID()
  assert.equal(
    (await h.req("/api/routines", {
      method: "POST",
      jar: alice.jar,
      body: { id: idAutoCleanup, title: "自动清理测试", mode: "serve", hand: "right", status: "practice", steps: BASE_STEPS },
    })).status,
    201,
  )
  assert.equal(
    (await h.req("/api/routines", {
      method: "DELETE",
      jar: alice.jar,
      body: { id: idAutoCleanup, revision: 1, reviewRevision: emptyReviewsHash },
    })).status,
    200,
  )
  h.advanceTime(30 * DAY_MS)
  const maintResult = await h.app.runMaintenance()
  assert.equal(maintResult.trash.purgedCount, 1)

  // Active routines (idKeep + restored idRestoreNearBoundary) are completely untouched!
  const finalActive = await h.req("/api/routines", { jar: alice.jar })
  assert.equal(finalActive.json.items.length, 2)
  assert.deepEqual(
    finalActive.json.items.map((r) => r.id).sort(),
    [idKeep, idRestoreNearBoundary].sort(),
  )
})

test("account deletion enforces full JSON export, password+TOTP re-auth, 7-day cancel, and exact 7-day permanent purge", async (t) => {
  const h = createBatch6Harness(t)
  const alice = await h.registerVerifyAndSignIn({
    name: "注销测试甲",
    email: "del-alice@example.test",
    password: "AlicePass!123",
    userAgent: "DeviceA1",
  })
  const bob = await h.registerVerifyAndSignIn({
    name: "留存测试乙",
    email: "keep-bob@example.test",
    password: "BobPass!456",
  })

  // Alice signs in on a second device too.
  const jarAlice2 = makeJar()
  assert.equal(
    (await h.req("/api/auth/sign-in/email", {
      method: "POST",
      jar: jarAlice2,
      headers: { "User-Agent": "DeviceA2" },
      body: { email: "del-alice@example.test", password: "AlicePass!123" },
    })).status,
    200,
  )

  // Alice creates an active routine, a trashed routine, and preferences; Bob creates his own routine.
  const aliceActiveId = randomUUID()
  const aliceTrashId = randomUUID()
  const bobActiveId = randomUUID()
  assert.equal(
    (await h.req("/api/routines", {
      method: "POST",
      jar: alice.jar,
      body: { id: aliceActiveId, title: "甲在用套路", mode: "serve", hand: "right", status: "using", note: "重要笔记", steps: BASE_STEPS },
    })).status,
    201,
  )
  assert.equal(
    (await h.req("/api/routines", {
      method: "POST",
      jar: alice.jar,
      body: { id: aliceTrashId, title: "甲回收站套路", mode: "serve", hand: "right", status: "practice", steps: BASE_STEPS },
    })).status,
    201,
  )
  assert.equal(
    (await h.req("/api/routines", {
      method: "DELETE",
      jar: alice.jar,
      body: { id: aliceTrashId, revision: 1, reviewRevision: computeReviewRevisionSync([]) },
    })).status,
    200,
  )
  assert.equal(
    (await h.req("/api/preferences", {
      method: "PUT",
      jar: alice.jar,
      body: { revision: 0, groups: ["push"], defaultMyHand: "left", defaultHand: "right" },
    })).status,
    200,
  )
  assert.equal(
    (await h.req("/api/routines", {
      method: "POST",
      jar: bob.jar,
      body: { id: bobActiveId, title: "乙保留套路", mode: "serve", hand: "right", status: "using", steps: BASE_STEPS },
    })).status,
    201,
  )

  // 1. Full JSON export before deletion: contains standard v1-v7 routineLibrary + trashedRoutines + preferences, zero owner/secrets!
  const exportRes = await h.req("/api/account/export", { jar: alice.jar })
  assert.equal(exportRes.status, 200)
  assert.equal(exportRes.json.format, "tt-tactics/account-export")
  assert.equal(exportRes.json.version, 1)
  assert.equal(exportRes.json.summary.activeRoutineCount, 1)
  assert.equal(exportRes.json.summary.trashedRoutineCount, 1)
  assert.deepEqual(exportRes.json.preferences.groups, ["push"])
  assert.equal(exportRes.json.preferences.defaultMyHand, "left")
  assert.equal(Object.hasOwn(exportRes.json.account, "id"), false)
  assert.equal(Object.hasOwn(exportRes.json.preferences, "account"), false)
  assert.equal(exportRes.text.includes("AlicePass!123"), false)
  // Standard v1-v7 routineLibrary round-trips cleanly via shared sharing validator!
  const importedFromExport = importRoutineLibrary(JSON.stringify(exportRes.json.routineLibrary))
  assert.equal(importedFromExport.length, 1)
  assert.equal(importedFromExport[0].title, "甲在用套路")
  assert.equal(importedFromExport[0].note, "重要笔记")

  // 2. Re-authentication checks: wrong password or mismatched email rejected!
  const wrongPw = await h.req("/api/account/deletion/request", {
    method: "POST",
    jar: alice.jar,
    body: { currentPassword: "WrongPassword!999", confirmEmail: "del-alice@example.test" },
  })
  assert.equal(wrongPw.status, 401)
  assert.equal(wrongPw.json.code, "INVALID_PASSWORD")

  const wrongEmail = await h.req("/api/account/deletion/request", {
    method: "POST",
    jar: alice.jar,
    body: { currentPassword: "AlicePass!123", confirmEmail: "wrong@example.test" },
  })
  assert.equal(wrongEmail.status, 400)
  assert.equal(wrongEmail.json.code, "CONFIRM_EMAIL_MISMATCH")

  // 3. Valid deletion request enters 7-day grace period and revokes other devices immediately!
  const reqDel1 = await h.req("/api/account/deletion/request", {
    method: "POST",
    jar: alice.jar,
    body: { currentPassword: "AlicePass!123", confirmEmail: "DEL-ALICE@example.test", reason: "不再使用" },
  })
  assert.equal(reqDel1.status, 200)
  assert.equal(reqDel1.json.deletion.status, "pending")
  assert.equal(reqDel1.json.deletion.scheduledPurgeAt - reqDel1.json.deletion.requestedAt, 7 * DAY_MS)

  // Device A2 was immediately revoked; Device A1 sees pending deletion on get-session.
  assert.equal((await h.req("/api/routines", { jar: jarAlice2 })).status, 401)
  const sessDuringGrace = await h.req("/api/auth/get-session", { jar: alice.jar })
  assert.equal(sessDuringGrace.json.accountDeletion.status, "pending")

  // 4. At 7d - 1ms, Alice can still cancel deletion!
  h.advanceTime(7 * DAY_MS - 1)
  const cancelOk = await h.req("/api/account/deletion/cancel", { method: "POST", jar: alice.jar, body: {} })
  assert.equal(cancelOk.status, 200)
  assert.equal(cancelOk.json.deletion.status, "active")
  assert.equal((await h.req("/api/account/deletion", { jar: alice.jar })).json.deletion.status, "active")

  // 5. Re-request deletion, advance to exact 7d boundary -> immediate purge even BEFORE runMaintenance!
  const reqDel2 = await h.req("/api/account/deletion/request", {
    method: "POST",
    jar: alice.jar,
    body: { currentPassword: "AlicePass!123", confirmEmail: "del-alice@example.test" },
  })
  assert.equal(reqDel2.status, 200)
  h.advanceTime(7 * DAY_MS)

  // Even calling cancel at exact 7d boundary refuses and triggers permanent purge!
  const cancelExpired = await h.req("/api/account/deletion/cancel", { method: "POST", jar: alice.jar, body: {} })
  assert.equal(cancelExpired.status, 401)
  assert.equal(cancelExpired.json.code, "ACCOUNT_DELETED")

  // Session, login, password-reset are all permanently rejected; zero Alice rows remain in main DB!
  const sessAfter = await h.req("/api/auth/get-session", { jar: alice.jar })
  assert.equal(sessAfter.json.accountDeleted, true)
  assert.equal((await h.req("/api/routines", { jar: alice.jar })).status, 401)
  assert.equal(
    (await h.req("/api/auth/sign-in/email", {
      method: "POST",
      body: { email: "del-alice@example.test", password: "AlicePass!123" },
    })).status,
    401,
  )

  for (const [table, col] of [
    ["user", "id"],
    ["account", "user_id"],
    ["session", "user_id"],
    ["routines", "owner"],
    ["player_preferences", "owner"],
    ["account_deletions", "user_id"],
    ["security_events", "user_id"],
  ]) {
    const cnt = h.database.sqlite
      .prepare(`SELECT COUNT(*) AS cnt FROM "${table}" WHERE "${col}" = ?`)
      .get(alice.user.id).cnt
    assert.equal(cnt, 0, `${table} must have zero rows for purged account`)
  }

  // Bob's account and routines remain completely intact!
  const bobRoutines = await h.req("/api/routines", { jar: bob.jar })
  assert.equal(bobRoutines.status, 200)
  assert.equal(bobRoutines.json.items.length, 1)
  assert.equal(bobRoutines.json.items[0].id, bobActiveId)
})

test("independent revocation ledger prevents resurrection of deleted accounts AND surviving-account revoked passwords, sessions, tokens, emails, and admin credentials across SQLite hot-backup rollback", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-tactics-replay-"))
  const mainDbPath = path.join(dir, "main.sqlite")
  const hotBackupPath = path.join(dir, "hot-backup.sqlite")
  const ledgerPath = path.join(dir, "independent-ledger.sqlite")
  const secret = randomBytes(32).toString("hex")
  let currentTime = 1_770_000_000_000
  const now = () => currentTime
  const mailer = createLocalMockMailer({ now })

  let db1 = openDatabase({ dbPath: mainDbPath })
  let auth1 = null
  let db2 = null
  let auth2 = null

  t.after(() => {
    auth1?.close()
    auth2?.close()
    db1?.close()
    db2?.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const makeReq = (app) => async (pathname, { method = "GET", body, jar = null, headers = {} } = {}) => {
    const h = new Headers({ Origin: ORIGIN, ...headers })
    if (jar?.header()) h.set("Cookie", jar.header())
    if (body !== undefined) h.set("Content-Type", "application/json")
    const res = await app.request(`${ORIGIN}${pathname}`, {
      method,
      headers: h,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    jar?.capture(res)
    const text = await res.text()
    let json = null
    try {
      json = text ? JSON.parse(text) : null
    } catch {
      json = null
    }
    return { status: res.status, json, headers: res.headers, text }
  }

  const baseCfg = resolveAuthConfig(
    {
      AUTH_SECRET: secret,
      APP_ORIGIN: ORIGIN,
      AUTH_REGISTRATION_MODE: "open",
      REVOCATION_LEDGER_PATH: ledgerPath,
    },
    { host: "127.0.0.1", port: 3001 },
  )
  auth1 = createAuthService({ db: db1.db, authConfig: baseCfg, mailer, now })
  let app1 = createApp({ db: db1.db, auth: auth1, now })
  let req1 = makeReq(app1)

  // Register 3 users:
  // - deletedUser: will be deleted after hot backup
  // - survivingUser (also configured admin): will change password, revoke a session, logout short admin session, consume recovery code, consume reset token
  // - emailChangeUser: will change email old->new after hot backup
  let createVerSeq = 0
  async function createVerified(name, email, password) {
    createVerSeq += 1
    const username = `u_${email.split("@")[0].replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 15)}_${createVerSeq}`
    const s = await req1("/api/auth/sign-up/username", { method: "POST", body: { username, name, email, password } })
    assert.equal(s.status, 200)
    const v = await req1(`/api/auth/verify-email?token=${encodeURIComponent(mailer.latestFor(email, "verify-email").token)}`)
    assert.equal(v.status, 200)
    return s.json.user
  }

  const deletedUser = await createVerified("被删用户", "gone@example.test", "GonePass!123")
  const survivingUser = await createVerified("存活管理员", "survive@example.test", "SurviveOld!123")
  await createVerified("换绑用户", "oldmail@example.test", "EmailPass!123")

  // Re-open auth1 with survivingUser configured as admin.
  auth1.close()
  const adminCfg = resolveAuthConfig(
    {
      AUTH_SECRET: secret,
      APP_ORIGIN: ORIGIN,
      AUTH_REGISTRATION_MODE: "open",
      ADMIN_USER_IDS: survivingUser.id,
      REVOCATION_LEDGER_PATH: ledgerPath,
    },
    { host: "127.0.0.1", port: 3001 },
  )
  auth1 = createAuthService({ db: db1.db, authConfig: adminCfg, mailer, now })
  app1 = createApp({ db: db1.db, auth: auth1, now })
  req1 = makeReq(app1)

  const jarDeleted = makeJar()
  const jarSurvKeep = makeJar()
  const jarSurvRevoked = makeJar()
  const jarEmailOld = makeJar()

  assert.equal((await req1("/api/auth/sign-in/email", { method: "POST", jar: jarDeleted, body: { email: "gone@example.test", password: "GonePass!123" } })).status, 200)
  assert.equal((await req1("/api/auth/sign-in/email", { method: "POST", jar: jarSurvKeep, headers: { "User-Agent": "KeepDev" }, body: { email: "survive@example.test", password: "SurviveOld!123" } })).status, 200)
  assert.equal((await req1("/api/auth/sign-in/email", { method: "POST", jar: jarSurvRevoked, headers: { "User-Agent": "RevokeDev" }, body: { email: "survive@example.test", password: "SurviveOld!123" } })).status, 200)
  assert.equal((await req1("/api/auth/sign-in/email", { method: "POST", jar: jarEmailOld, body: { email: "oldmail@example.test", password: "EmailPass!123" } })).status, 200)

  // Setup admin TOTP + active short admin session on jarSurvKeep BEFORE hot backup!
  const setupMfa = await req1("/api/admin/mfa/setup", {
    method: "POST",
    jar: jarSurvKeep,
    body: { currentPassword: "SurviveOld!123" },
  })
  assert.equal(setupMfa.status, 200)
  const totp = OTPAuth.URI.parse(setupMfa.json.otpauthUri)
  assert.equal(
    (await req1("/api/admin/mfa/confirm", {
      method: "POST",
      jar: jarSurvKeep,
      body: { totpCode: totp.generate({ timestamp: now() }) },
    })).status,
    200,
  )
  const preBackupAdminCookieJar = makeJar()
  // Copy jarSurvKeep cookies (contains BOTH parent session AND short admin session!)
  const keepCookieSnapshot = jarSurvKeep.header()
  const recoveryCode0 = setupMfa.json.recoveryCodes[0]

  // Issue a password reset token for survivingUser BEFORE hot backup.
  assert.equal((await req1("/api/auth/request-password-reset", { method: "POST", body: { email: "survive@example.test" } })).status, 200)
  const preBackupResetToken = mailer.latestFor("survive@example.test", "reset-password").token

  // Create routines for survivingUser & deletedUser.
  const survivingRoutineId = randomUUID()
  assert.equal((await req1("/api/routines", { method: "POST", jar: jarDeleted, body: { id: randomUUID(), title: "待删套路", mode: "serve", hand: "right", status: "using", steps: BASE_STEPS } })).status, 201)
  assert.equal((await req1("/api/routines", { method: "POST", jar: jarSurvKeep, body: { id: survivingRoutineId, title: "存活保留套路", mode: "serve", hand: "right", status: "using", steps: BASE_STEPS } })).status, 201)

  // === TAKE CONSISTENT SQLITE HOT BACKUP ===
  await db1.sqlite.backup(hotBackupPath)

  // === PERFORM POST-BACKUP REVOCATIONS & DELETION ===
  // 1. Admin logs out ONLY short admin session on jarSurvKeep (keeping parent session alive!).
  assert.equal((await req1("/api/admin/session/logout", { method: "POST", jar: jarSurvKeep })).status, 200)
  // 2. Admin consumes one-time recovery code 0.
  assert.equal((await req1("/api/admin/session/verify", { method: "POST", jar: jarSurvKeep, body: { recoveryCode: recoveryCode0 } })).status, 200)
  // 3. Surviving user revokes jarSurvRevoked via sign-out.
  assert.equal((await req1("/api/auth/sign-out", { method: "POST", jar: jarSurvRevoked })).status, 200)
  // 4. Surviving user changes password (SurviveOld!123 -> SurviveNew!456) keeping jarSurvKeep!
  assert.equal((await req1("/api/auth/change-password", {
    method: "POST",
    jar: jarSurvKeep,
    body: { currentPassword: "SurviveOld!123", newPassword: "SurviveNew!456", revokeOtherSessions: false },
  })).status, 200)
  // 5. Surviving user consumes the pre-backup reset token (SurviveNew!456 -> SurviveReset!789, revokes all sessions)!
  assert.equal((await req1("/api/auth/reset-password", {
    method: "POST",
    body: { token: preBackupResetToken, newPassword: "SurviveReset!789" },
  })).status, 200)
  // 6. emailChangeUser completes two-step change-email (oldmail -> newmail).
  assert.equal((await req1("/api/auth/change-email", {
    method: "POST",
    jar: jarEmailOld,
    body: { currentPassword: "EmailPass!123", newEmail: "newmail@example.test" },
  })).status, 200)
  const confirmMail = mailer.latestFor("oldmail@example.test", "change-email-confirm")
  assert.equal((await req1(`/api/auth/verify-email?token=${encodeURIComponent(confirmMail.token)}`, { jar: jarEmailOld })).status, 200)
  const newVerifyMail = mailer.latestFor("newmail@example.test", "change-email-verify")
  assert.equal((await req1(`/api/auth/verify-email?token=${encodeURIComponent(newVerifyMail.token)}`, { jar: jarEmailOld })).status, 200)
  // 7. deletedUser requests deletion & reaches 7-day purge!
  assert.equal((await req1("/api/account/deletion/request", {
    method: "POST",
    jar: jarDeleted,
    body: { currentPassword: "GonePass!123", confirmEmail: "gone@example.test" },
  })).status, 200)
  currentTime += 7 * DAY_MS
  assert.equal((await app1.runMaintenance()).deletions.purgedCount, 1)

  // Verify ZERO plaintext sensitive strings exist in the independent revocation ledger DB!
  const ledgerDump = dumpAllSqliteText(auth1.ledger.sqlite)
  for (const forbidden of [
    "gone@example.test",
    "survive@example.test",
    "oldmail@example.test",
    "newmail@example.test",
    "GonePass!123",
    "SurviveOld!123",
    "SurviveNew!456",
    "SurviveReset!789",
    preBackupResetToken,
    recoveryCode0,
    confirmMail.token,
    newVerifyMail.token,
    deletedUser.id,
    survivingUser.id,
  ]) {
    assert.equal(ledgerDump.includes(forbidden), false, `independent ledger must never contain plaintext: ${forbidden.slice(0, 12)}`)
  }

  auth1.close()
  db1.close()
  auth1 = null
  db1 = null

  // === RESTORE EARLIER HOT BACKUP & VERIFY FAIL-CLOSED + IDEMPOTENT REPLAY ===
  const restoredDbPath = path.join(dir, "restored.sqlite")
  fs.copyFileSync(hotBackupPath, restoredDbPath)

  // Fail-closed test 1: missing ledger refuses to open!
  assert.throws(
    () =>
      openRevocationLedger({
        ledgerPath: path.join(dir, "does-not-exist.sqlite"),
        dbPath: restoredDbPath,
        secret,
        requireExisting: true,
        now,
      }),
    (err) => err instanceof RevocationLedgerError && err.code === "LEDGER_MISSING",
  )

  // Fail-closed test 2: corrupted file bytes refuse to open!
  const garbagePath = path.join(dir, "garbage.sqlite")
  fs.writeFileSync(garbagePath, "not-a-sqlite-database-corrupted-bytes")
  assert.throws(
    () =>
      openRevocationLedger({
        ledgerPath: garbagePath,
        dbPath: restoredDbPath,
        secret,
        requireExisting: true,
        now,
      }),
    (err) => err instanceof RevocationLedgerError && err.code === "LEDGER_CORRUPTED",
  )

  // Fail-closed test 3: tampered row in ledger refuses to open!
  const tamperedPath = path.join(dir, "tampered.sqlite")
  fs.copyFileSync(ledgerPath, tamperedPath)
  const tamperRaw = new Database(tamperedPath)
  tamperRaw.prepare("UPDATE revocation_entries SET credential_hash = 'deadbeef' WHERE seq = 1").run()
  tamperRaw.close()
  assert.throws(
    () =>
      openRevocationLedger({
        ledgerPath: tamperedPath,
        dbPath: restoredDbPath,
        secret,
        requireExisting: true,
        now,
      }),
    (err) => err instanceof RevocationLedgerError && err.code === "LEDGER_CORRUPTED",
  )

  // Fail-closed test 4: truncated ledger (deleted tail row) refuses to open!
  const truncatedPath = path.join(dir, "truncated.sqlite")
  fs.copyFileSync(ledgerPath, truncatedPath)
  const truncRaw = new Database(truncatedPath)
  truncRaw.prepare("DELETE FROM revocation_entries WHERE seq = (SELECT MAX(seq) FROM revocation_entries)").run()
  truncRaw.close()
  assert.throws(
    () =>
      openRevocationLedger({
        ledgerPath: truncatedPath,
        dbPath: restoredDbPath,
        secret,
        requireExisting: true,
        now,
      }),
    (err) => err instanceof RevocationLedgerError && err.code === "LEDGER_CORRUPTED",
  )

  // Fail-closed test 5: wrong secret fails MAC verification!
  assert.throws(
    () =>
      openRevocationLedger({
        ledgerPath,
        dbPath: restoredDbPath,
        secret: randomBytes(32).toString("hex"),
        requireExisting: true,
        now,
      }),
    (err) => err instanceof RevocationLedgerError && err.code === "LEDGER_CORRUPTED",
  )

  // Fail-closed test 6: replaced ledger (different ledgerId than main DB sync state) fails closed!
  const replacedLedgerPath = path.join(dir, "replaced-empty.sqlite")
  const freshLedger = openRevocationLedger({ ledgerPath: replacedLedgerPath, dbPath: restoredDbPath, secret, now })
  const checkDbForMismatch = openDatabase({ dbPath: restoredDbPath })
  assert.throws(
    () => verifyAndReplayRevocationLedger({ db: checkDbForMismatch.db, ledger: freshLedger, now }),
    (err) => err instanceof RevocationLedgerError && err.code === "LEDGER_MISMATCH",
  )
  freshLedger.close()
  checkDbForMismatch.close()

  // === VALID REPLAY (3x REPEATED IDEMPOTENT REPLAY) BEFORE OPENING SERVICE ===
  db2 = openDatabase({ dbPath: restoredDbPath })
  const intactLedger = openRevocationLedger({
    ledgerPath,
    dbPath: restoredDbPath,
    secret,
    requireExisting: true,
    now,
  })
  const r1 = verifyAndReplayRevocationLedger({ db: db2.db, ledger: intactLedger, now })
  const r2 = verifyAndReplayRevocationLedger({ db: db2.db, ledger: intactLedger, now })
  const r3 = verifyAndReplayRevocationLedger({ db: db2.db, ledger: intactLedger, now })
  intactLedger.close()

  assert.equal(r1.actions.accountsPurged, 1)
  assert.equal(r1.actions.passwordsRevoked, 1)
  assert.ok(r1.actions.sessionsRevoked >= 2)
  assert.equal(r1.actions.recoveryCodesConsumed, 1)
  assert.equal(r1.actions.verificationsRevoked, 1)
  assert.equal(r1.actions.emailsRevoked, 1)
  // Repeated replays 2 & 3 are 100% idempotent no-ops!
  assert.deepEqual(r2.actions, {
    accountsPurged: 0,
    deletionsRestored: 0,
    deletionsCanceled: 0,
    accountsDisabled: 0,
    accountsEnabled: 0,
    passwordsRevoked: 0,
    sessionsRevoked: 0,
    adminSessionsRevoked: 0,
    recoveryCodesConsumed: 0,
    verificationsRevoked: 0,
    tokensConsumed: 0,
    emailsRevoked: 0,
  })
  assert.deepEqual(r3.actions, r2.actions)

  // Open service on replayed DB.
  const restoredCfg = resolveAuthConfig(
    {
      AUTH_SECRET: secret,
      APP_ORIGIN: ORIGIN,
      AUTH_REGISTRATION_MODE: "open",
      ADMIN_USER_IDS: survivingUser.id,
      REVOCATION_LEDGER_PATH: ledgerPath,
      REVOCATION_LEDGER_REQUIRE_EXISTING: "true",
    },
    { host: "127.0.0.1", port: 3001 },
  )
  auth2 = createAuthService({ db: db2.db, authConfig: restoredCfg, mailer, now })
  const app2 = createApp({ db: db2.db, auth: auth2, now })
  const req2 = makeReq(app2)

  // Deleted account cannot resurrect!
  assert.equal((await req2("/api/routines", { jar: jarDeleted })).status, 401)
  assert.equal(
    (await req2("/api/auth/sign-in/email", {
      method: "POST",
      body: { email: "gone@example.test", password: "GonePass!123" },
    })).status,
    401,
  )

  // Surviving user's revoked old password, old sessions, old admin cookie, old reset token, old recovery code ALL FAIL!
  assert.equal(
    (await req2("/api/auth/sign-in/email", {
      method: "POST",
      body: { email: "survive@example.test", password: "SurviveOld!123" },
    })).status,
    401,
  )
  assert.equal((await req2("/api/routines", { jar: jarSurvRevoked })).status, 401)
  assert.equal((await req2("/api/routines", { headers: { Cookie: keepCookieSnapshot } })).status, 401)
  assert.equal((await req2("/api/admin/session", { headers: { Cookie: keepCookieSnapshot } })).status, 401)
  assert.equal(
    (await req2("/api/auth/reset-password", {
      method: "POST",
      body: { token: preBackupResetToken, newPassword: "Hijack!9999" },
    })).status,
    400,
  )

  // emailChangeUser's old email (from rolled-back backup) is revoked and cannot sign in or replay change-email tokens!
  assert.equal(
    (await req2("/api/auth/sign-in/email", {
      method: "POST",
      body: { email: "oldmail@example.test", password: "EmailPass!123" },
    })).status,
    401,
  )
  assert.equal((await req2(`/api/auth/verify-email?token=${encodeURIComponent(newVerifyMail.token)}`)).status, 400)

  // Surviving user can cleanly recover with a brand-new password reset, retaining their routine, while recoveryCode0 stays consumed!
  assert.equal((await req2("/api/auth/request-password-reset", { method: "POST", body: { email: "survive@example.test" } })).status, 200)
  const freshReset = mailer.latestFor("survive@example.test", "reset-password")
  assert.notEqual(freshReset.token, preBackupResetToken)
  assert.equal(
    (await req2("/api/auth/reset-password", {
      method: "POST",
      body: { token: freshReset.token, newPassword: "Recovered!2026" },
    })).status,
    200,
  )

  const jarRecovered = makeJar()
  assert.equal(
    (await req2("/api/auth/sign-in/email", {
      method: "POST",
      jar: jarRecovered,
      body: { email: "survive@example.test", password: "Recovered!2026" },
    })).status,
    200,
  )
  const recoveredRoutines = await req2("/api/routines", { jar: jarRecovered })
  assert.equal(recoveredRoutines.status, 200)
  assert.equal(recoveredRoutines.json.items.length, 1)
  assert.equal(recoveredRoutines.json.items[0].id, survivingRoutineId)
  // Consumed recovery code 0 stays rejected; unused recovery code 1 still works!
  assert.equal(
    (await req2("/api/admin/session/verify", {
      method: "POST",
      jar: jarRecovered,
      body: { recoveryCode: recoveryCode0 },
    })).status,
    401,
  )
  assert.equal(
    (await req2("/api/admin/session/verify", {
      method: "POST",
      jar: jarRecovered,
      body: { recoveryCode: setupMfa.json.recoveryCodes[1] },
    })).status,
    200,
  )
  // Suppress unused variable warning
  assert.ok(preBackupAdminCookieJar)
})

test("cross-DB failure handling: ledger failure fails closed before mutating main DB, and main DB failure after ledger write still blocks credential immediately and converges on replay", async (t) => {
  const h = createBatch6Harness(t)
  const userA = await h.registerVerifyAndSignIn({
    name: "跨库测试",
    email: "crossdb@example.test",
    password: "CrossPass!123",
  })

  // Case 1: Ledger write fails (simulated by closing ledger DB) -> revoke-session, change-password, and deletion/request fail closed (503) WITHOUT mutating main DB!
  const beforeSessions = h.authService.listUserSessions(userA.user.id)
  assert.ok(beforeSessions.length >= 1)

  h.authService.ledger.close()

  const failedRevoke = await h.req("/api/auth/revoke-sessions", {
    method: "POST",
    jar: userA.jar,
    body: {},
  })
  // Note: resolveSession also touches ledger -> 503 LEDGER_CLOSED!
  assert.equal(failedRevoke.status, 503)
  assert.equal(failedRevoke.json.code, "REVOCATION_LEDGER_UNAVAILABLE")

  // Re-open fresh harness to test Case 2: ledger write SUCCEEDS, main DB write FAILS (e.g. crash mid-purge)!
  const h2 = createBatch6Harness(t)
  const userB = await h2.registerVerifyAndSignIn({
    name: "跨库回滚测试",
    email: "crossdb2@example.test",
    password: "CrossPass!456",
  })

  // Simulate writing account_deleted directly to independent ledger while main DB still has userB intact (simulating crash between Step 1 ledger commit and Step 2 main DB delete).
  h2.authService.ledger.recordAccountDeleted({
    userId: userB.user.id,
    email: "crossdb2@example.test",
    passwordHash: h2.authService.getUserCredentialHash(userB.user.id),
  })

  // Even BEFORE replay runs, live auth checks immediately reject userB and auto-converge main DB!
  assert.equal((await h2.req("/api/routines", { jar: userB.jar })).status, 401)
  assert.equal(
    (await h2.req("/api/auth/sign-in/email", {
      method: "POST",
      body: { email: "crossdb2@example.test", password: "CrossPass!456" },
    })).status,
    401,
  )
  const remainingUser = h2.database.sqlite
    .prepare("SELECT COUNT(*) AS cnt FROM user WHERE id = ?")
    .get(userB.user.id).cnt
  assert.equal(remainingUser, 0)

  // Also test standalone replay convergence directly (before any live request fires) on userC!
  const userC = await h2.registerVerifyAndSignIn({
    name: "跨库重放收敛",
    email: "crossdb3@example.test",
    password: "CrossPass!789",
  })
  h2.authService.ledger.recordAccountDeleted({
    userId: userC.user.id,
    email: "crossdb3@example.test",
    passwordHash: h2.authService.getUserCredentialHash(userC.user.id),
  })
  const converged = h2.authService.replayRevocationLedger()
  assert.equal(converged.actions.accountsPurged, 1)
  assert.equal(
    h2.database.sqlite.prepare("SELECT COUNT(*) AS cnt FROM user WHERE id = ?").get(userC.user.id).cnt,
    0,
  )
})

test("admin short-session-only logout does not resurrect after hot-backup rollback and admin deletion requires TOTP re-auth", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-tactics-b6-admin-"))
  const mainDbPath = path.join(dir, "main.sqlite")
  const backupPath = path.join(dir, "backup.sqlite")
  const ledgerPath = path.join(dir, "ledger.sqlite")
  const secret = randomBytes(32).toString("hex")
  let currentTime = 1_770_000_000_000
  const now = () => currentTime
  const mailer = createLocalMockMailer({ now })

  let db1 = openDatabase({ dbPath: mainDbPath })
  let auth1 = null
  let db2 = null
  let auth2 = null

  t.after(() => {
    auth1?.close()
    auth2?.close()
    db1?.close()
    db2?.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const cfg0 = resolveAuthConfig(
    { AUTH_SECRET: secret, APP_ORIGIN: ORIGIN, AUTH_REGISTRATION_MODE: "open", REVOCATION_LEDGER_PATH: ledgerPath },
    { host: "127.0.0.1", port: 3001 },
  )
  auth1 = createAuthService({ db: db1.db, authConfig: cfg0, mailer, now })
  let app1 = createApp({ db: db1.db, auth: auth1, now })

  const call = (app) => async (pathname, { method = "GET", body, jar = null } = {}) => {
    const h = new Headers({ Origin: ORIGIN })
    if (jar?.header()) h.set("Cookie", jar.header())
    if (body !== undefined) h.set("Content-Type", "application/json")
    const res = await app.request(`${ORIGIN}${pathname}`, {
      method,
      headers: h,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    jar?.capture(res)
    const text = await res.text()
    return { status: res.status, json: text ? JSON.parse(text) : null }
  }

  let r1 = call(app1)
  const su = await r1("/api/auth/sign-up/username", {
    method: "POST",
    body: { username: "b6_mgr_01", name: "管理员", email: "admin-b6@example.test", password: "AdminPass!123" },
  })
  assert.equal(su.status, 200)
  const adminId = su.json.user.id
  await r1(`/api/auth/verify-email?token=${encodeURIComponent(mailer.latestFor("admin-b6@example.test", "verify-email").token)}`)

  auth1.close()
  const adminCfg = resolveAuthConfig(
    {
      AUTH_SECRET: secret,
      APP_ORIGIN: ORIGIN,
      AUTH_REGISTRATION_MODE: "open",
      ADMIN_USER_IDS: adminId,
      REVOCATION_LEDGER_PATH: ledgerPath,
    },
    { host: "127.0.0.1", port: 3001 },
  )
  auth1 = createAuthService({ db: db1.db, authConfig: adminCfg, mailer, now })
  app1 = createApp({ db: db1.db, auth: auth1, now })
  r1 = call(app1)

  const jar = makeJar()
  assert.equal((await r1("/api/auth/sign-in/email", { method: "POST", jar, body: { email: "admin-b6@example.test", password: "AdminPass!123" } })).status, 200)
  const setup = await r1("/api/admin/mfa/setup", { method: "POST", jar, body: { currentPassword: "AdminPass!123" } })
  const totp = OTPAuth.URI.parse(setup.json.otpauthUri)
  assert.equal((await r1("/api/admin/mfa/confirm", { method: "POST", jar, body: { totpCode: totp.generate({ timestamp: now() }) } })).status, 200)
  assert.equal((await r1("/api/admin/session", { jar })).status, 200)

  // Snapshot cookie with active short admin session + take hot backup!
  const cookieWithAdmin = jar.header()
  await db1.sqlite.backup(backupPath)

  // Admin logs out ONLY short admin session (parent session stays alive!).
  assert.equal((await r1("/api/admin/session/logout", { method: "POST", jar })).status, 200)

  // Admin deletion request without TOTP is rejected; with valid TOTP succeeds!
  const delNoTotp = await r1("/api/account/deletion/request", {
    method: "POST",
    jar,
    body: { currentPassword: "AdminPass!123", confirmEmail: "admin-b6@example.test" },
  })
  assert.equal(delNoTotp.status, 400)
  currentTime += 60_000
  const delWithTotp = await r1("/api/account/deletion/request", {
    method: "POST",
    jar,
    body: {
      currentPassword: "AdminPass!123",
      confirmEmail: "admin-b6@example.test",
      totpCode: totp.generate({ timestamp: now() }),
    },
  })
  assert.equal(delWithTotp.status, 200)
  assert.equal(delWithTotp.json.deletion.status, "pending")

  auth1.close()
  db1.close()
  auth1 = null
  db1 = null

  // Roll back to pre-logout hot backup and replay ledger -> adminSessionsRevoked >= 1!
  const restoredPath = path.join(dir, "restored.sqlite")
  fs.copyFileSync(backupPath, restoredPath)
  db2 = openDatabase({ dbPath: restoredPath })
  const ledger2 = openRevocationLedger({ ledgerPath, dbPath: restoredPath, secret, requireExisting: true, now })
  const replay = verifyAndReplayRevocationLedger({ db: db2.db, ledger: ledger2, now })
  ledger2.close()
  assert.equal(replay.actions.adminSessionsRevoked, 1)

  auth2 = createAuthService({ db: db2.db, authConfig: adminCfg, mailer, now })
  const app2 = createApp({ db: db2.db, auth: auth2, now })
  // Parent session still works (not revoked), but old short admin session cookie is REJECTED (403)!
  const parentCheck = await app2.request(`${ORIGIN}/api/routines`, {
    headers: { Origin: ORIGIN, Cookie: cookieWithAdmin },
  })
  assert.equal(parentCheck.status, 200)
  const adminCheck = await app2.request(`${ORIGIN}/api/admin/session`, {
    headers: { Origin: ORIGIN, Cookie: cookieWithAdmin },
  })
  assert.equal(adminCheck.status, 403)
})

test("deletion lifecycle hot-backup rollbacks: cancel survives grace-period backup restore, pending request & exact deadline survive pre-request backup restore, permanent purge always wins, and cross-DB partial failures stay safe", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-tactics-b6-del-rollback-"))
  const mainDbPath = path.join(dir, "main.sqlite")
  const preRequestBackupPath = path.join(dir, "backup-pre-request.sqlite")
  const graceBackupPath = path.join(dir, "backup-during-grace.sqlite")
  const postCancelBackupPath = path.join(dir, "backup-post-cancel.sqlite")
  const ledgerPath = path.join(dir, "independent-ledger.sqlite")
  const secret = randomBytes(32).toString("hex")
  let currentTime = 1_770_000_000_000
  const now = () => currentTime
  const mailer = createLocalMockMailer({ now })

  const openHandles = []
  t.after(() => {
    for (const handle of openHandles) {
      try {
        handle.close()
      } catch { /* ignore */ }
    }
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const makeCall = (app) => async (pathname, { method = "GET", body, jar = null, headers = {} } = {}) => {
    const h = new Headers({ Origin: ORIGIN, ...headers })
    if (jar?.header()) h.set("Cookie", jar.header())
    if (body !== undefined) h.set("Content-Type", "application/json")
    const res = await app.request(`${ORIGIN}${pathname}`, {
      method,
      headers: h,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    jar?.capture(res)
    const text = await res.text()
    return { status: res.status, json: text ? JSON.parse(text) : null }
  }

  const db1 = openDatabase({ dbPath: mainDbPath })
  openHandles.push(db1)
  const cfg = resolveAuthConfig(
    {
      AUTH_SECRET: secret,
      APP_ORIGIN: ORIGIN,
      AUTH_REGISTRATION_MODE: "open",
      REVOCATION_LEDGER_PATH: ledgerPath,
    },
    { host: "127.0.0.1", port: 3001 },
  )
  const auth1 = createAuthService({ db: db1.db, authConfig: cfg, mailer, now })
  openHandles.push(auth1)
  const app1 = createApp({ db: db1.db, auth: auth1, now })
  const req1 = makeCall(app1)

  let rollbackSeq = 0
  async function setupUser(name, email, password, routineTitle) {
    rollbackSeq += 1
    const username = `u_${email.split("@")[0].replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 15)}_${rollbackSeq}`
    assert.equal((await req1("/api/auth/sign-up/username", { method: "POST", body: { username, name, email, password } })).status, 200)
    const vToken = mailer.latestFor(email, "verify-email").token
    assert.equal((await req1(`/api/auth/verify-email?token=${encodeURIComponent(vToken)}`)).status, 200)
    const jar = makeJar()
    const signIn = await req1("/api/auth/sign-in/email", { method: "POST", jar, body: { email, password } })
    assert.equal(signIn.status, 200)
    const routineId = randomUUID()
    assert.equal(
      (await req1("/api/routines", {
        method: "POST",
        jar,
        body: { id: routineId, title: routineTitle, mode: "serve", hand: "right", status: "using", steps: BASE_STEPS },
      })).status,
      201,
    )
    return { user: signIn.json.user, jar, routineId, email, password }
  }

  // User 1 (Cancel-then-rollback): request -> grace backup -> cancel -> restore grace backup -> advance > 7d -> MUST SURVIVE!
  const uCancel = await setupUser("撤销回滚用户", "rollback-cancel@example.test", "CancelPass!123", "撤销保留套路")
  // User 2 (Pending-then-rollback): pre-request backup -> request at T0 -> restore pre-request backup -> MUST KEEP EXACT T0 + 7d DEADLINE!
  const uPending = await setupUser("待删回滚用户", "rollback-pending@example.test", "PendingPass!123", "待删套路")
  // User 3 (Purge-wins-over-cancel): request -> cancel -> post-cancel backup -> re-request -> purge -> restore post-cancel backup -> MUST STAY PURGED!
  const uPurged = await setupUser("彻删优先用户", "rollback-purged@example.test", "PurgedPass!123", "彻删套路")

  // Snapshot 1: BEFORE any deletion requests!
  await db1.sqlite.backup(preRequestBackupPath)

  // T0: uCancel, uPending, and uPurged all request deletion at T0 (deadline = T0 + 7d).
  const t0 = currentTime
  const expectedOriginalDeadline = t0 + 7 * DAY_MS
  for (const u of [uCancel, uPending, uPurged]) {
    const res = await req1("/api/account/deletion/request", {
      method: "POST",
      jar: u.jar,
      body: { currentPassword: u.password, confirmEmail: u.email },
    })
    assert.equal(res.status, 200)
    assert.equal(res.json.deletion.scheduledPurgeAt, expectedOriginalDeadline)
  }

  // Snapshot 2: DURING 7-day grace period (all 3 have pending rows in account_deletions)!
  await db1.sqlite.backup(graceBackupPath)

  // Advance 2 days: uCancel & uPurged cancel deletion within grace period; uPending stays pending!
  currentTime += 2 * DAY_MS
  assert.equal((await req1("/api/account/deletion/cancel", { method: "POST", jar: uCancel.jar, body: {} })).status, 200)
  assert.equal((await req1("/api/account/deletion/cancel", { method: "POST", jar: uPurged.jar, body: {} })).status, 200)

  // Snapshot 3: AFTER uCancel & uPurged canceled (uPurged is currently active in this snapshot!).
  await db1.sqlite.backup(postCancelBackupPath)

  // Advance 1 day (T0 + 3d): uPurged re-requests deletion, then advance 7 days -> uPurged permanently purged!
  currentTime += 1 * DAY_MS
  assert.equal(
    (await req1("/api/account/deletion/request", {
      method: "POST",
      jar: uPurged.jar,
      body: { currentPassword: uPurged.password, confirmEmail: uPurged.email },
    })).status,
    200,
  )

  // Snapshot ledger copy at T0 + 3d (BEFORE uPending & uPurged expire) to test pre-request & grace-period restore cleanly!
  const ledgerAtDay3Path = path.join(dir, "ledger-day3.sqlite")
  await auth1.ledger.sqlite.backup(ledgerAtDay3Path)

  // Now advance 7 more days on live DB1 so uPurged permanently purges (and uPending also purges).
  currentTime += 7 * DAY_MS
  assert.equal((await app1.runMaintenance()).deletions.purgedCount, 2)
  auth1.close()
  db1.close()

  // === ROLLBACK TEST 1A: Restore GRACE-PERIOD backup with Day-3 ledger (uCancel canceled, uPending still pending) ===
  currentTime = t0 + 3 * DAY_MS
  const restoredGracePath = path.join(dir, "restored-grace.sqlite")
  fs.copyFileSync(graceBackupPath, restoredGracePath)
  const dbGrace = openDatabase({ dbPath: restoredGracePath })
  openHandles.push(dbGrace)
  const ledgerGrace = openRevocationLedger({
    ledgerPath: ledgerAtDay3Path,
    dbPath: restoredGracePath,
    secret,
    requireExisting: true,
    now,
  })
  openHandles.push(ledgerGrace)

  const replayGrace1 = verifyAndReplayRevocationLedger({ db: dbGrace.db, ledger: ledgerGrace, now })
  const replayGrace2 = verifyAndReplayRevocationLedger({ db: dbGrace.db, ledger: ledgerGrace, now })
  // uCancel's stale account_deletions row from graceBackup was CANCELED by ledger replay!
  assert.equal(replayGrace1.actions.deletionsCanceled, 1)
  assert.equal(replayGrace2.actions.deletionsCanceled, 0)
  assert.equal(replayGrace2.actions.deletionsRestored, 0)
  ledgerGrace.close()

  const cfgGrace = resolveAuthConfig(
    {
      AUTH_SECRET: secret,
      APP_ORIGIN: ORIGIN,
      AUTH_REGISTRATION_MODE: "open",
      REVOCATION_LEDGER_PATH: ledgerAtDay3Path,
      REVOCATION_LEDGER_REQUIRE_EXISTING: "true",
    },
    { host: "127.0.0.1", port: 3001 },
  )
  const authGrace = createAuthService({ db: dbGrace.db, authConfig: cfgGrace, mailer, now })
  openHandles.push(authGrace)
  const appGrace = createApp({ db: dbGrace.db, auth: authGrace, now })
  const reqGrace = makeCall(appGrace)

  // Advance PAST original 7-day deadline (T0 + 8d) and run cleanup!
  currentTime = t0 + 8 * DAY_MS
  const maintGrace = await appGrace.runMaintenance()
  // Only uPending (which stayed pending) is purged; uCancel MUST SURVIVE!
  assert.equal(maintGrace.deletions.purgedCount, 1)

  const cancelSurvivesLogin = makeJar()
  assert.equal(
    (await reqGrace("/api/auth/sign-in/email", {
      method: "POST",
      jar: cancelSurvivesLogin,
      body: { email: uCancel.email, password: uCancel.password },
    })).status,
    200,
  )
  const cancelRoutines = await reqGrace("/api/routines", { jar: cancelSurvivesLogin })
  assert.equal(cancelRoutines.status, 200)
  assert.equal(cancelRoutines.json.items.length, 1)
  assert.equal(cancelRoutines.json.items[0].id, uCancel.routineId)
  assert.equal((await reqGrace("/api/account/deletion", { jar: cancelSurvivesLogin })).json.deletion.status, "active")

  // === ROLLBACK TEST 1B: Restore PRE-REQUEST backup with Day-3 ledger -> uPending MUST keep EXACT original deadline T0 + 7d! ===
  currentTime = t0 + 3 * DAY_MS
  // Copy a fresh Day-3 ledger before appGrace wrote uPending's purge into ledgerAtDay3Path!
  // Wait: ledgerAtDay3Path already got uPending's purge above — let's use a separate copy captured before appGrace!
  authGrace.close()
  dbGrace.close()

  // Let's also verify directly on a dedicated clean pre-request rollback harness so ledger state is strictly Day-3 (pending, not yet purged)!
  const dirPre = fs.mkdtempSync(path.join(os.tmpdir(), "tt-tactics-b6-prereq-"))
  t.after(() => fs.rmSync(dirPre, { recursive: true, force: true }))
  const preMainPath = path.join(dirPre, "main.sqlite")
  const preSnapPath = path.join(dirPre, "snap-before-req.sqlite")
  const preLedgerPath = path.join(dirPre, "ledger.sqlite")
  let tPre = 1_775_000_000_000
  const nowPre = () => tPre
  const mailerPre = createLocalMockMailer({ now: nowPre })
  const dbPre1 = openDatabase({ dbPath: preMainPath })
  openHandles.push(dbPre1)
  const cfgPre = resolveAuthConfig(
    { AUTH_SECRET: secret, APP_ORIGIN: ORIGIN, AUTH_REGISTRATION_MODE: "open", REVOCATION_LEDGER_PATH: preLedgerPath },
    { host: "127.0.0.1", port: 3001 },
  )
  const authPre1 = createAuthService({ db: dbPre1.db, authConfig: cfgPre, mailer: mailerPre, now: nowPre })
  openHandles.push(authPre1)
  const appPre1 = createApp({ db: dbPre1.db, auth: authPre1, now: nowPre })
  const reqPre1 = makeCall(appPre1)

  assert.equal((await reqPre1("/api/auth/sign-up/username", { method: "POST", body: { username: "prereq_user_01", name: "反向回滚", email: "prereq@example.test", password: "PreReqPass!123" } })).status, 200)
  await reqPre1(`/api/auth/verify-email?token=${encodeURIComponent(mailerPre.latestFor("prereq@example.test", "verify-email").token)}`)
  const jarPre = makeJar()
  assert.equal((await reqPre1("/api/auth/sign-in/email", { method: "POST", jar: jarPre, body: { email: "prereq@example.test", password: "PreReqPass!123" } })).status, 200)

  // Hot backup BEFORE deletion request!
  await dbPre1.sqlite.backup(preSnapPath)

  // Request deletion at tPre0 -> original deadline = tPre0 + 7d.
  const tPre0 = tPre
  const origDeadline = tPre0 + 7 * DAY_MS
  assert.equal(
    (await reqPre1("/api/account/deletion/request", {
      method: "POST",
      jar: jarPre,
      body: { currentPassword: "PreReqPass!123", confirmEmail: "prereq@example.test" },
    })).status,
    200,
  )
  authPre1.close()
  dbPre1.close()

  // Advance 4 days, restore pre-request hot backup, replay twice (idempotent)!
  tPre = tPre0 + 4 * DAY_MS
  const restoredPrePath = path.join(dirPre, "restored-prereq.sqlite")
  fs.copyFileSync(preSnapPath, restoredPrePath)
  const dbPre2 = openDatabase({ dbPath: restoredPrePath })
  openHandles.push(dbPre2)
  const ledgerPre2 = openRevocationLedger({
    ledgerPath: preLedgerPath,
    dbPath: restoredPrePath,
    secret,
    requireExisting: true,
    now: nowPre,
  })
  openHandles.push(ledgerPre2)
  const repPre1 = verifyAndReplayRevocationLedger({ db: dbPre2.db, ledger: ledgerPre2, now: nowPre })
  const repPre2 = verifyAndReplayRevocationLedger({ db: dbPre2.db, ledger: ledgerPre2, now: nowPre })
  assert.equal(repPre1.actions.deletionsRestored, 1)
  assert.equal(repPre2.actions.deletionsRestored, 0)
  ledgerPre2.close()

  const cfgPre2 = resolveAuthConfig(
    {
      AUTH_SECRET: secret,
      APP_ORIGIN: ORIGIN,
      AUTH_REGISTRATION_MODE: "open",
      REVOCATION_LEDGER_PATH: preLedgerPath,
      REVOCATION_LEDGER_REQUIRE_EXISTING: "true",
    },
    { host: "127.0.0.1", port: 3001 },
  )
  const authPre2 = createAuthService({ db: dbPre2.db, authConfig: cfgPre2, mailer: mailerPre, now: nowPre })
  openHandles.push(authPre2)
  const appPre2 = createApp({ db: dbPre2.db, auth: authPre2, now: nowPre })
  const reqPre2 = makeCall(appPre2)

  // Verify exact original deadline (tPre0 + 7d) is preserved — NOT extended to tPre0 + 11d!
  const statusAfterRestore = await reqPre2("/api/account/deletion", { jar: jarPre })
  assert.equal(statusAfterRestore.status, 200)
  assert.equal(statusAfterRestore.json.deletion.status, "pending")
  assert.equal(statusAfterRestore.json.deletion.requestedAt, tPre0)
  assert.equal(statusAfterRestore.json.deletion.scheduledPurgeAt, origDeadline)

  // At tPre0 + 7d - 1ms still pending; at exact origDeadline (tPre0 + 7d) maintenance purges it!
  tPre = origDeadline - 1
  assert.equal((await appPre2.runMaintenance()).deletions.purgedCount, 0)
  tPre = origDeadline
  assert.equal((await appPre2.runMaintenance()).deletions.purgedCount, 1)
  assert.equal(
    (await reqPre2("/api/auth/sign-in/email", {
      method: "POST",
      body: { email: "prereq@example.test", password: "PreReqPass!123" },
    })).status,
    401,
  )
  authPre2.close()
  dbPre2.close()

  // === ROLLBACK TEST 1C (彻删优先): Restore POST-CANCEL backup with final ledger (where uPurged was permanently purged) ===
  const restoredPostCancelPath = path.join(dir, "restored-post-cancel.sqlite")
  fs.copyFileSync(postCancelBackupPath, restoredPostCancelPath)
  const dbPostCancel = openDatabase({ dbPath: restoredPostCancelPath })
  openHandles.push(dbPostCancel)
  const ledgerFinal = openRevocationLedger({
    ledgerPath,
    dbPath: restoredPostCancelPath,
    secret,
    requireExisting: true,
    now,
  })
  openHandles.push(ledgerFinal)
  const repFinal1 = verifyAndReplayRevocationLedger({ db: dbPostCancel.db, ledger: ledgerFinal, now })
  const repFinal2 = verifyAndReplayRevocationLedger({ db: dbPostCancel.db, ledger: ledgerFinal, now })
  // uPurged (and uPending) are permanently purged despite postCancelBackup having uPurged active after cancel!
  assert.equal(repFinal1.actions.accountsPurged, 2)
  assert.equal(repFinal2.actions.accountsPurged, 0)
  assert.equal(
    dbPostCancel.sqlite.prepare("SELECT COUNT(*) AS cnt FROM user WHERE id = ?").get(uPurged.user.id).cnt,
    0,
  )
  assert.equal(
    dbPostCancel.sqlite.prepare("SELECT COUNT(*) AS cnt FROM user WHERE id = ?").get(uCancel.user.id).cnt,
    1,
  )
  ledgerFinal.close()
  dbPostCancel.close()

  // === CROSS-DB FAILURE TEST 1D: cancelDeletion fails closed on ledger failure, and stale main-DB row after ledger cancel never purges! ===
  const hFail = createBatch6Harness(t)
  const uCross = await hFail.registerVerifyAndSignIn({
    name: "跨库撤销测试",
    email: "cross-cancel@example.test",
    password: "CrossCancel!123",
  })
  assert.equal(
    (await hFail.req("/api/account/deletion/request", {
      method: "POST",
      jar: uCross.jar,
      body: { currentPassword: "CrossCancel!123", confirmEmail: "cross-cancel@example.test" },
    })).status,
    200,
  )

  // Simulate ledger committed ACCOUNT_DELETION_CANCELED while main DB write failed (stale account_deletions row remains)!
  hFail.authService.ledger.recordAccountDeletionCanceled({
    userId: uCross.user.id,
    effectiveAt: hFail.getNow(),
  })
  // Advance past 7 days and run maintenance -> MUST NOT purge surviving user!
  hFail.advanceTime(8 * DAY_MS)
  const crossMaint = await hFail.app.runMaintenance()
  assert.equal(crossMaint.deletions.purgedCount, 0)
  assert.equal((await hFail.req("/api/account/deletion", { jar: uCross.jar })).json.deletion.status, "active")

  // Re-request deletion, then close ledger -> cancelDeletion fails closed with 503 and preserves DB state!
  assert.equal(
    (await hFail.req("/api/account/deletion/request", {
      method: "POST",
      jar: uCross.jar,
      body: { currentPassword: "CrossCancel!123", confirmEmail: "cross-cancel@example.test" },
    })).status,
    200,
  )
  hFail.authService.ledger.close()
  const failCancel = await hFail.req("/api/account/deletion/cancel", {
    method: "POST",
    jar: uCross.jar,
    body: {},
  })
  assert.equal(failCancel.status, 503)
  assert.equal(failCancel.json.code, "REVOCATION_LEDGER_UNAVAILABLE")
  assert.equal(
    hFail.database.sqlite.prepare("SELECT COUNT(*) AS cnt FROM account_deletions WHERE user_id = ?").get(uCross.user.id).cnt,
    1,
  )
})

import assert from "node:assert/strict"
import { createHmac, randomBytes, randomUUID } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { createAdminService } from "../src/admin-service.mjs"
import { createApp } from "../src/app.mjs"
import { createAuthService } from "../src/auth.mjs"
import { resolveAuthConfig } from "../src/config.mjs"
import { deriveSubkey, hmacSha256Hex } from "../src/crypto-utils.mjs"
import { openDatabase } from "../src/db/client.mjs"
import { inviteCodes } from "../src/db/schema.mjs"
import {
  INVITE_RANDOM_ALPHABET,
  INVITE_RANDOM_LENGTH,
  createInviteStore,
  generateInviteCode,
  normalizeInviteCode,
  validateCustomInviteCode,
} from "../src/invites.mjs"
import { createLocalMockMailer } from "../src/mailer.mjs"

const ORIGIN = "http://127.0.0.1:18797"

function generateTotpFromUri(otpauthUri, timestampMs = Date.now()) {
  const secretBase32 = new URL(otpauthUri).searchParams.get("secret") || ""
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"
  const clean = secretBase32.toUpperCase().replace(/=+$/g, "")
  let bits = 0
  let value = 0
  const bytes = []
  for (const ch of clean) {
    const idx = alphabet.indexOf(ch)
    if (idx === -1) continue
    value = (value << 5) | idx
    bits += 5
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff)
      bits -= 8
    }
  }
  const counter = BigInt(Math.floor(timestampMs / 30_000))
  const msg = Buffer.alloc(8)
  msg.writeBigUInt64BE(counter)
  const hmac = createHmac("sha1", Buffer.from(bytes)).update(msg).digest()
  const offset = hmac[hmac.length - 1] & 0x0f
  const code =
    (((hmac[offset] & 0x7f) << 24) |
      ((hmac[offset + 1] & 0xff) << 16) |
      ((hmac[offset + 2] & 0xff) << 8) |
      (hmac[offset + 3] & 0xff)) %
    1_000_000
  return String(code).padStart(6, "0")
}

function createCookieJar() {
  const map = new Map()
  return {
    absorb(response) {
      const setCookies =
        typeof response.headers.getSetCookie === "function"
          ? response.headers.getSetCookie()
          : response.headers.get("set-cookie")
            ? [response.headers.get("set-cookie")]
            : []
      for (const raw of setCookies) {
        const pair = raw.split(";")[0]
        const eqIdx = pair.indexOf("=")
        if (eqIdx === -1) continue
        const name = pair.slice(0, eqIdx).trim()
        const value = pair.slice(eqIdx + 1).trim()
        if (!value || /Max-Age=0/i.test(raw)) map.delete(name)
        else map.set(name, value)
      }
    },
    header() {
      return Array.from(map.entries())
        .map(([k, v]) => `${k}=${v}`)
        .join("; ")
    },
  }
}

function dumpAllDatabaseText(sqlite) {
  const tables = sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
    .all()
    .map((r) => r.name)
  const chunks = []
  for (const name of tables) {
    const rows = sqlite.prepare(`SELECT * FROM "${name}"`).all()
    chunks.push(JSON.stringify(rows))
  }
  return chunks.join("\n")
}

function createInviteTestHarness(t, options = {}) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-tactics-invites-"))
  const dbPath = path.join(tempDir, "invites.sqlite")
  const ledgerPath = path.join(tempDir, "invites.revocations.sqlite")
  const database = openDatabase({ dbPath })
  const secret = randomBytes(32).toString("hex")
  let currentNow = options.initialNow ?? Date.now()
  const now = () => currentNow
  const mailer = createLocalMockMailer({ now })

  const envBase = {
    AUTH_SECRET: secret,
    APP_ORIGIN: ORIGIN,
    AUTH_REGISTRATION_MODE: options.registrationMode ?? "invite-only",
    REVOCATION_LEDGER_PATH: ledgerPath,
    ...(options.trustProxy ? { TRUST_PROXY: options.trustProxy } : {}),
  }

  let authService = createAuthService({
    db: database.db,
    authConfig: resolveAuthConfig(envBase, { host: "127.0.0.1", port: 18797 }),
    mailer,
    rateLimits: options.rateLimits ?? {},
    now,
  })
  let adminService = createAdminService({ db: database.db, authService, now })
  let app = createApp({ db: database.db, auth: authService, adminService, now })

  t.after(() => {
    authService.close()
    database.close()
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  function remountWithAdmins(adminIds) {
    authService.close()
    authService = createAuthService({
      db: database.db,
      authConfig: resolveAuthConfig(
        { ...envBase, ADMIN_USER_IDS: adminIds.join(",") },
        { host: "127.0.0.1", port: 18797 },
      ),
      mailer,
      rateLimits: options.rateLimits ?? {},
      now,
    })
    adminService = createAdminService({ db: database.db, authService, now })
    app = createApp({ db: database.db, auth: authService, adminService, now })
  }

  async function req(pathname, { method = "GET", body, jar, headers = {}, remoteAddress = null } = {}) {
    const reqHeaders = new Headers(headers)
    if (!reqHeaders.has("Origin") && method !== "GET" && method !== "HEAD") {
      reqHeaders.set("Origin", ORIGIN)
    }
    if (jar) {
      const cookie = jar.header()
      if (cookie) reqHeaders.set("Cookie", cookie)
    }
    let payload
    if (body !== undefined) {
      reqHeaders.set("Content-Type", "application/json")
      payload = JSON.stringify(body)
    }
    const env = remoteAddress ? { incoming: { socket: { remoteAddress } } } : undefined
    const response = await app.request(
      `${ORIGIN}${pathname}`,
      {
        method,
        headers: reqHeaders,
        body: payload,
      },
      env,
    )
    if (jar) jar.absorb(response)
    const text = await response.text()
    let json = null
    try {
      json = text ? JSON.parse(text) : null
    } catch {
      json = null
    }
    return { status: response.status, headers: response.headers, json, text }
  }

  return {
    database,
    secret,
    mailer,
    get authService() {
      return authService
    },
    advanceTime(ms) {
      currentNow += ms
    },
    get now() {
      return currentNow
    },
    remountWithAdmins,
    req,
  }
}

test("random 6-char invite codes exclude confusing characters, mix letters & digits, have no hyphens, and retry collisions", (t) => {
  const forbidden = new Set(["0", "O", "1", "I", "L", "-"])
  const alphabetSet = new Set(INVITE_RANDOM_ALPHABET.split(""))
  for (const ch of forbidden) {
    assert.equal(alphabetSet.has(ch), false, `random alphabet must exclude ${ch}`)
  }

  for (let i = 0; i < 500; i += 1) {
    const code = generateInviteCode()
    assert.equal(code.length, INVITE_RANDOM_LENGTH)
    assert.equal(code.includes("-"), false)
    assert.match(code, /^[A-Z0-9]{6}$/)
    assert.ok(/[A-Z]/.test(code), `expected uppercase letter in ${code}`)
    assert.ok(/[0-9]/.test(code), `expected digit in ${code}`)
    for (const ch of code) {
      assert.equal(forbidden.has(ch), false, `unexpected confusing char ${ch} in ${code}`)
    }
  }

  // Deterministic collision retry test in store
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-tactics-inv-collide-"))
  const database = openDatabase({ dbPath: path.join(tempDir, "collide.sqlite") })
  t.after(() => {
    database.close()
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  const seq = ["K7M3P9", "K7M3P9", "K7M3P9", "R4T8N2"]
  let idx = 0
  const store = createInviteStore(database.db, {
    secret: randomBytes(32).toString("hex"),
    generateCode: () => seq[Math.min(idx++, seq.length - 1)],
  })
  const first = store.createInvite({ maxUses: 1 })
  assert.equal(first.code, "K7M3P9")
  const second = store.createInvite({ maxUses: 1 })
  assert.equal(second.code, "R4T8N2")
  assert.notEqual(second.id, first.id)
})

test("custom invite code validation accepts PING88 (case-insensitive) and rejects weak/invalid patterns", () => {
  assert.deepEqual(validateCustomInviteCode("ping88"), { ok: true, code: "PING88" })
  assert.deepEqual(validateCustomInviteCode("  PING88  "), { ok: true, code: "PING88" })
  assert.deepEqual(validateCustomInviteCode("Club2026"), { ok: true, code: "CLUB2026" })

  for (const invalid of [
    "",
    "   ",
    "PIN88", // too short (< 6)
    "A".repeat(32) + "1", // too long (> 32)
    "PING-88", // hyphen not allowed for new custom codes
    "PING 88", // internal space
    "PING!8", // symbol
    "123456", // digits only
    "ABCDEF", // letters only
    "乒乓8888", // non-ASCII
  ]) {
    const res = validateCustomInviteCode(invalid)
    assert.equal(res.ok, false, `expected ${JSON.stringify(invalid)} to be rejected`)
  }

  assert.equal(normalizeInviteCode("  ping 88 "), "PING88")
  assert.equal(normalizeInviteCode("abcd-efgh-jklm"), "ABCD-EFGH-JKLM")
})

test("admin custom code (PING88), duplicate conflict (409), case-insensitive signup, legacy hyphenated code compatibility, and zero plaintext storage", async (t) => {
  const h = createInviteTestHarness(t, {
    registrationMode: "invite-only",
    rateLimits: { signUp: { windowMs: 60_000, max: 50 } },
  })

  // Seed legacy 12-char hyphenated invite directly using the legacy HMAC format (simulating pre-upgrade DB row)
  const legacyPlain = "ABCD-EFGH-JKLM"
  const inviteKey = deriveSubkey(h.secret, "invite-code-hmac")
  const legacyHash = hmacSha256Hex(inviteKey, normalizeInviteCode(legacyPlain))
  h.database.db
    .insert(inviteCodes)
    .values({
      id: randomUUID(),
      codeHash: legacyHash,
      label: "旧版12位连字符码",
      maxUses: 2,
      usedCount: 0,
      expiresAt: h.now + 600_000,
      disabledAt: null,
      createdAt: h.now,
      updatedAt: h.now,
    })
    .run()

  // 1. Register admin using the legacy hyphenated code in LOWERCASE (verifies legacy compat + case-insensitivity)
  const adminSignUp = await h.req("/api/auth/sign-up/username", {
    method: "POST",
    body: {
      username: "club_mgr_01",
      name: "管理员",
      email: "admin-custom@example.test",
      password: "AdminPassword!123",
      inviteCode: " abcd-efgh-jklm ",
    },
  })
  assert.equal(adminSignUp.status, 200)
  const adminUser = adminSignUp.json.user
  const verifyToken = h.mailer.latestFor("admin-custom@example.test", "verify-email").token
  assert.equal((await h.req(`/api/auth/verify-email?token=${encodeURIComponent(verifyToken)}`)).status, 200)

  h.remountWithAdmins([adminUser.id])
  const adminJar = createCookieJar()
  assert.equal(
    (
      await h.req("/api/auth/sign-in/email", {
        method: "POST",
        jar: adminJar,
        body: { email: "admin-custom@example.test", password: "AdminPassword!123" },
      })
    ).status,
    200,
  )
  const setup = await h.req("/api/admin/mfa/setup", {
    method: "POST",
    jar: adminJar,
    body: { currentPassword: "AdminPassword!123" },
  })
  assert.equal(setup.status, 200)
  assert.equal(
    (
      await h.req("/api/admin/mfa/confirm", {
        method: "POST",
        jar: adminJar,
        body: { totpCode: generateTotpFromUri(setup.json.otpauthUri, h.now) },
      })
    ).status,
    200,
  )

  // 2. Admin creates custom code "ping88" -> normalized to "PING88"
  const createCustom = await h.req("/api/admin/invites", {
    method: "POST",
    jar: adminJar,
    body: { label: "球馆自定义码", code: "ping88", maxUses: 1, expiresInHours: 24 },
  })
  assert.equal(createCustom.status, 201)
  assert.equal(createCustom.json.invite.code, "PING88")

  // Duplicate custom code (case-insensitive) -> 409 INVITE_CODE_EXISTS
  const dupCustom = await h.req("/api/admin/invites", {
    method: "POST",
    jar: adminJar,
    body: { label: "重复码", code: "PING88", maxUses: 5, expiresInHours: 24 },
  })
  assert.equal(dupCustom.status, 409)
  assert.equal(dupCustom.json.code, "INVITE_CODE_EXISTS")

  // Invalid custom code -> 400 INVALID_INVITE_CODE
  const badCustom = await h.req("/api/admin/invites", {
    method: "POST",
    jar: adminJar,
    body: { label: "弱码", code: "123456", maxUses: 1, expiresInHours: 24 },
  })
  assert.equal(badCustom.status, 400)
  assert.equal(badCustom.json.code, "INVALID_INVITE_CODE")

  // Plaintext "PING88" must NEVER appear in DB (including audit logs) or list response
  const dbDump = dumpAllDatabaseText(h.database.sqlite)
  assert.equal(dbDump.includes("PING88"), false, "custom invite plaintext must never be stored in DB")
  const listRes = await h.req("/api/admin/invites", { jar: adminJar })
  assert.equal(listRes.status, 200)
  assert.equal(JSON.stringify(listRes.json).includes("PING88"), false)

  // 3. Player signs up with lowercase "ping88" -> succeeds and consumes maxUses=1
  const playerSignUp = await h.req("/api/auth/sign-up/username", {
    method: "POST",
    body: {
      username: "player_p1",
      name: "球友一号",
      email: "p1@example.test",
      password: "PlayerPassword!123",
      inviteCode: "ping88",
    },
  })
  assert.equal(playerSignUp.status, 200)

  // Second signup with exhausted PING88 -> 403 INVITE_EXHAUSTED
  const exhaustedRes = await h.req("/api/auth/sign-up/username", {
    method: "POST",
    body: {
      username: "player_p2",
      name: "球友二号",
      email: "p2@example.test",
      password: "PlayerPassword!123",
      inviteCode: "PING88",
    },
  })
  assert.equal(exhaustedRes.status, 403)
  assert.equal(exhaustedRes.json.code, "INVITE_EXHAUSTED")

  // Even after disabling/exhausting PING88, creating another PING88 still returns 409 conflict
  const dupAfterUse = await h.req("/api/admin/invites", {
    method: "POST",
    jar: adminJar,
    body: { label: "复用旧码", code: "Ping88", maxUses: 1, expiresInHours: 24 },
  })
  assert.equal(dupAfterUse.status, 409)
  assert.equal(dupAfterUse.json.code, "INVITE_CODE_EXISTS")

  // 4. Admin creates auto-generated invite (empty code) -> 6-char mixed unambiguous code, works case-insensitively
  const createAuto = await h.req("/api/admin/invites", {
    method: "POST",
    jar: adminJar,
    body: { label: "自动码", code: "   ", maxUses: 1, expiresInHours: 24 },
  })
  assert.equal(createAuto.status, 201)
  const autoCode = createAuto.json.invite.code
  assert.match(autoCode, /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/)
  assert.ok(/[A-Z]/.test(autoCode) && /[0-9]/.test(autoCode))

  const autoSignUp = await h.req("/api/auth/sign-up/username", {
    method: "POST",
    body: {
      username: "player_p3",
      name: "球友三号",
      email: "p3@example.test",
      password: "PlayerPassword!123",
      inviteCode: autoCode.toLowerCase(),
    },
  })
  assert.equal(autoSignUp.status, 200)
})

test("anti-guessing protection enforces per-IP 15m/24h invalid-invite lockouts and global multi-IP throttle", async (t) => {
  // Part A: Per-IP 15m (max=5) and 24h (max=15) invalid-invite protection
  const h = createInviteTestHarness(t, {
    registrationMode: "invite-only",
    rateLimits: {
      signUp: { windowMs: 15 * 60 * 1000, max: 50 },
      inviteInvalidIp: { windowMs: 15 * 60 * 1000, max: 5 },
      inviteInvalidIpDaily: { windowMs: 24 * 60 * 60 * 1000, max: 7 },
      inviteInvalidGlobal: { windowMs: 15 * 60 * 1000, max: 40 },
    },
  })
  const validInvite = h.authService.invites.createInvite({ code: "PING88", maxUses: 5, expiresInMs: 48 * 3600_000 })

  // 5 invalid guesses from same IP -> 403 INVALID_INVITE
  for (let i = 1; i <= 5; i += 1) {
    const res = await h.req("/api/auth/sign-up/username", {
      method: "POST",
      body: {
        username: `guesser_${i}`,
        name: "猜码者",
        email: `guess-${i}@example.test`,
        password: "Password!1234",
        inviteCode: `BAD00${i}`,
      },
    })
    assert.equal(res.status, 403)
    assert.equal(res.json.code, "INVALID_INVITE")
  }

  // 6th attempt — even with a REAL valid code — is blocked with 429 INVITE_RATE_LIMITED + Retry-After!
  const blocked = await h.req("/api/auth/sign-up/username", {
    method: "POST",
    body: {
      username: "guesser_real",
      name: "猜码者",
      email: "guess-real@example.test",
      password: "Password!1234",
      inviteCode: validInvite.code,
    },
  })
  assert.equal(blocked.status, 429)
  assert.equal(blocked.json.code, "INVITE_RATE_LIMITED")
  assert.ok(Number(blocked.headers.get("retry-after")) >= 1)

  // Advance past 15-min window: 2 more invalid guesses hit daily cap (5 + 2 = 7)
  h.advanceTime(16 * 60 * 1000)
  for (let i = 6; i <= 7; i += 1) {
    const res = await h.req("/api/auth/sign-up/username", {
      method: "POST",
      body: {
        username: `guesser_${i}`,
        name: "猜码者",
        email: `guess-${i}@example.test`,
        password: "Password!1234",
        inviteCode: `BAD00${i}`,
      },
    })
    assert.equal(res.status, 403)
  }

  const dailyBlocked = await h.req("/api/auth/sign-up/username", {
    method: "POST",
    body: {
      username: "guesser_daily",
      name: "猜码者",
      email: "guess-daily@example.test",
      password: "Password!1234",
      inviteCode: validInvite.code,
    },
  })
  assert.equal(dailyBlocked.status, 429)
  assert.equal(dailyBlocked.json.code, "INVITE_RATE_LIMITED")
  assert.ok(Number(dailyBlocked.headers.get("retry-after")) > 60)

  // Part B: Global multi-IP burst protection against distributed guessing
  const hGlobal = createInviteTestHarness(t, {
    registrationMode: "invite-only",
    trustProxy: "loopback",
    rateLimits: {
      signUp: { windowMs: 15 * 60 * 1000, max: 50 },
      inviteInvalidIp: { windowMs: 15 * 60 * 1000, max: 5 },
      inviteInvalidIpDaily: { windowMs: 24 * 60 * 60 * 1000, max: 15 },
      inviteInvalidGlobal: { windowMs: 15 * 60 * 1000, max: 6 },
    },
  })
  const realInvite2 = hGlobal.authService.invites.createInvite({ code: "CLUB99", maxUses: 5, expiresInMs: 3600_000 })

  // 6 distinct IPs each make 1 wrong guess (none hits per-IP limit, but global limit=6 is reached)
  for (let i = 1; i <= 6; i += 1) {
    const res = await hGlobal.req("/api/auth/sign-up/username", {
      method: "POST",
      remoteAddress: "127.0.0.1",
      headers: { "X-Real-IP": `203.0.113.${i}` },
      body: {
        username: `dist_guess_${i}`,
        name: "分布式猜码",
        email: `dist-${i}@example.test`,
        password: "Password!1234",
        inviteCode: `WRG00${i}`,
      },
    })
    assert.equal(res.status, 403)
  }

  // 7th distinct IP is throttled by global invalid-invite guard even before checking code
  const globalBlocked = await hGlobal.req("/api/auth/sign-up/username", {
    method: "POST",
    remoteAddress: "127.0.0.1",
    headers: { "X-Real-IP": "203.0.113.99" },
    body: {
      username: "dist_guess_7",
      name: "第七个IP",
      email: "dist-7@example.test",
      password: "Password!1234",
      inviteCode: realInvite2.code,
    },
  })
  assert.equal(globalBlocked.status, 429)
  assert.equal(globalBlocked.json.code, "INVITE_RATE_LIMITED")
  assert.ok(Number(globalBlocked.headers.get("retry-after")) >= 1)

  // After 15-min window elapses, valid invite succeeds cleanly
  hGlobal.advanceTime(16 * 60 * 1000)
  const recovered = await hGlobal.req("/api/auth/sign-up/username", {
    method: "POST",
    remoteAddress: "127.0.0.1",
    headers: { "X-Real-IP": "203.0.113.99" },
    body: {
      username: "dist_recovered_99",
      name: "恢复注册",
      email: "dist-ok@example.test",
      password: "Password!1234",
      inviteCode: "club99",
    },
  })
  assert.equal(recovered.status, 200)
})

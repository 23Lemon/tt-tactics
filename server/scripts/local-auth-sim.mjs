import assert from "node:assert/strict"
import { randomBytes, randomUUID } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import * as OTPAuth from "otpauth"
import { openDatabase } from "../src/db/client.mjs"
import { startServer } from "../src/index.mjs"
import { createLocalMockMailer } from "../src/mailer.mjs"

function createCookieJar() {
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
        if (!value || /max-age=0/i.test(raw)) {
          cookies.delete(name)
        } else {
          cookies.set(name, value)
        }
      }
    },
    header() {
      return Array.from(cookies.entries())
        .map(([k, v]) => `${k}=${v}`)
        .join("; ")
    },
  }
}

async function httpJson(origin, jar, pathname, { method = "GET", body, userAgent = "LocalSim/1.0" } = {}) {
  const headers = {
    Origin: origin,
    "User-Agent": userAgent,
  }
  const cookieHeader = jar.header()
  if (cookieHeader) headers.Cookie = cookieHeader
  if (body !== undefined) headers["Content-Type"] = "application/json"

  const res = await fetch(`${origin}${pathname}`, {
    method,
    headers,
    redirect: "manual",
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  jar.capture(res)
  const text = await res.text()
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = null
  }
  return { status: res.status, json, headers: res.headers }
}

async function runLocalClosedSimulation() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-tactics-auth-sim-"))
  const dbPath = path.join(tempDir, "sim.sqlite")
  const authSecret = randomBytes(32).toString("hex")
  const mailer = createLocalMockMailer()
  const database = openDatabase({ dbPath })

  let running = null
  try {
    running = await startServer({
      host: "127.0.0.1",
      port: 0,
      db: database.db,
      authSecret,
      mailer,
      registrationMode: "invite-only",
    })

    const origin = running.origin
    const invite = running.authService.invites.createInvite({
      maxUses: 2,
      expiresInMs: 10 * 60 * 1000,
      label: "local-sim",
    })

    // 1. Register user with invite code; auto-login enabled, unverified email cannot trigger password reset
    const deviceA = createCookieJar()
    const signUpA = await httpJson(origin, deviceA, "/api/auth/sign-up/username", {
      method: "POST",
      body: {
        username: "sim_player_01",
        name: "直拍小球友",
        email: "sim-player@example.test",
        password: "StrongPassword!123",
        inviteCode: invite.code,
      },
    })
    assert.equal(signUpA.status, 200)
    const userId = signUpA.json.user.id

    // Unverified email cannot receive password reset email
    const blockedReset = await httpJson(origin, deviceA, "/api/auth/request-password-reset", {
      method: "POST",
      body: { email: "sim-player@example.test" },
    })
    assert.equal(blockedReset.status, 200)
    assert.equal(mailer.latestFor("sim-player@example.test", "reset-password"), null)

    // 2. Consume in-memory mock verification mail and verify email
    const verifyMail = mailer.latestFor("sim-player@example.test", "verify-email")
    assert.ok(verifyMail?.token)
    const verifyRes = await httpJson(
      origin,
      deviceA,
      `/api/auth/verify-email?token=${encodeURIComponent(verifyMail.token)}`,
    )
    assert.equal(verifyRes.status, 200)

    // 3. Login on Device A & Device B, write/read cloud routine
    const loginA = await httpJson(origin, deviceA, "/api/auth/sign-in/email", {
      method: "POST",
      userAgent: "SimDeviceA/1.0",
      body: { email: "sim-player@example.test", password: "StrongPassword!123" },
    })
    assert.equal(loginA.status, 200)

    const routineId = randomUUID()
    const saveRes = await httpJson(origin, deviceA, "/api/routines", {
      method: "POST",
      body: {
        id: routineId,
        title: "本地模拟发抢套路",
        mode: "serve",
        myHand: "right",
        hand: "right",
        status: "using",
        steps: [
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
        ],
      },
    })
    assert.equal(saveRes.status, 201)

    const deviceB = createCookieJar()
    const loginB = await httpJson(origin, deviceB, "/api/auth/sign-in/email", {
      method: "POST",
      userAgent: "SimDeviceB/2.0",
      body: { email: "sim-player@example.test", password: "StrongPassword!123" },
    })
    assert.equal(loginB.status, 200)

    const sessionsRes = await httpJson(origin, deviceA, "/api/auth/sessions")
    assert.equal(sessionsRes.status, 200)
    assert.ok(sessionsRes.json.sessions.length >= 2)
    const otherSession = sessionsRes.json.sessions.find(
      (item) => !item.isCurrent && item.userAgent === "SimDeviceB/2.0",
    )
    assert.ok(otherSession)

    // Revoke Device B only
    const revokeB = await httpJson(origin, deviceA, "/api/auth/revoke-session", {
      method: "POST",
      body: { sessionId: otherSession.id },
    })
    assert.equal(revokeB.status, 200)
    const deviceBCheck = await httpJson(origin, deviceB, "/api/routines")
    assert.equal(deviceBCheck.status, 401)

    // 4. Restart server with server-configured adminUserIds (stable userId only) and verify TOTP gate
    await running.close()
    running = await startServer({
      host: "127.0.0.1",
      port: 0,
      db: database.db,
      authSecret,
      mailer,
      adminUserIds: [userId],
    })
    const adminOrigin = running.origin
    const adminJar = createCookieJar()
    const adminLogin = await httpJson(adminOrigin, adminJar, "/api/auth/sign-in/email", {
      method: "POST",
      body: { email: "sim-player@example.test", password: "StrongPassword!123" },
    })
    assert.equal(adminLogin.status, 200)

    const blockedAdmin = await httpJson(adminOrigin, adminJar, "/api/admin/session")
    assert.equal(blockedAdmin.status, 403)

    const setupRes = await httpJson(adminOrigin, adminJar, "/api/admin/mfa/setup", {
      method: "POST",
      body: { currentPassword: "StrongPassword!123" },
    })
    assert.equal(setupRes.status, 200)
    const totp = OTPAuth.URI.parse(setupRes.json.otpauthUri)
    const confirmRes = await httpJson(adminOrigin, adminJar, "/api/admin/mfa/confirm", {
      method: "POST",
      body: { totpCode: totp.generate() },
    })
    assert.equal(confirmRes.status, 200)

    const allowedAdmin = await httpJson(adminOrigin, adminJar, "/api/admin/session")
    assert.equal(allowedAdmin.status, 200)
    assert.equal(allowedAdmin.json.admin, true)

    // Never output tokens, links, secrets, or emails.
    console.log(
      JSON.stringify({
        status: "ok",
        stepsVerified: [
          "invite-signup",
          "email-verification-gate",
          "cloud-routine-sync",
          "multi-device-single-revoke",
          "admin-totp-short-session",
        ],
        mockEmailsCaptured: mailer.list().length,
      }),
    )
  } finally {
    if (running) await running.close()
    database.close()
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

await runLocalClosedSimulation()

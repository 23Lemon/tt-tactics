import assert from "node:assert/strict"
import test from "node:test"
import { readLastAccount, writeActiveAccount } from "../src/account-session-store.mjs"
import { createAuthClient } from "../src/auth-client.mjs"

function createMemoryStorage() {
  const map = new Map()
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  }
}

test("offline account continuity preserves real username, pendingEmail, and emailVerified=false without hardcoding true", () => {
  const storage = createMemoryStorage()
  const expiresAt = Date.now() + 86_400_000
  writeActiveAccount(
    {
      id: "user-no-email-1",
      name: "直拍球友",
      username: "Penhold_01",
      email: "",
      pendingEmail: "pending@example.test",
      emailVerified: false,
    },
    { expiresAt },
    storage,
  )

  const cached = readLastAccount(storage)
  assert.equal(cached.accountId, "user-no-email-1")
  assert.equal(cached.username, "Penhold_01")
  assert.equal(cached.email, "")
  assert.equal(cached.pendingEmail, "pending@example.test")
  assert.equal(cached.emailVerified, false)
  assert.equal(cached.active, true)
})

test("authClient preserves uniform Chinese unverified-email login hint and forwards currentPassword on bindEmail", async () => {
  const calls = []
  const client = createAuthClient({
    fetchImpl: async (url, init) => {
      calls.push({ url, body: init?.body ? JSON.parse(init.body) : null })
      if (url === "/api/auth/sign-in/identifier") {
        return new Response(
          JSON.stringify({
            code: "INVALID_CREDENTIALS",
            message: "邮箱或密码错误；如该邮箱尚未完成验证，请改用注册用户名登录。",
          }),
          { status: 401, headers: { "Content-Type": "application/json" } },
        )
      }
      if (url === "/api/auth/bind-email") {
        return new Response(JSON.stringify({ status: true, pendingEmail: "bind@example.test" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      }
      return new Response(JSON.stringify(null), { status: 200 })
    },
  })

  await assert.rejects(
    () => client.signIn({ identifier: "unverified@example.test", password: "Password!123" }),
    (err) => {
      assert.equal(err.status, 401)
      assert.match(err.message, /如该邮箱尚未完成验证，请改用注册用户名登录/)
      return true
    },
  )

  const bindRes = await client.bindEmail({
    email: "  bind@example.test ",
    currentPassword: "CurrentPass!123",
  })
  assert.equal(bindRes.status, true)
  const bindCall = calls.find((c) => c.url === "/api/auth/bind-email")
  assert.deepEqual(bindCall.body, {
    email: "bind@example.test",
    currentPassword: "CurrentPass!123",
  })
})

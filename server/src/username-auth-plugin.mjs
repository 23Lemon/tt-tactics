import { APIError } from "better-auth"
import { createAuthEndpoint } from "better-auth/api"
import { setSessionCookie } from "better-auth/cookies"
import { and, eq } from "drizzle-orm"
import {
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  classifyLoginIdentifier,
  validateOptionalEmail,
  validateUsername,
} from "../../lib/auth/username.mjs"
import { user as userTable } from "./db/schema.mjs"

function sanitizeUserResponse(userRow) {
  if (!userRow) return null
  return {
    id: userRow.id,
    name: userRow.name ?? "",
    username: userRow.username ?? null,
    email: userRow.email ?? null,
    pendingEmail: userRow.pendingEmail ?? null,
    emailVerified: Boolean(userRow.emailVerified),
    image: userRow.image ?? null,
    createdAt: userRow.createdAt,
    updatedAt: userRow.updatedAt,
  }
}

function isSqliteUniqueConstraintError(error, columnHint = "") {
  const code = String(error?.code ?? error?.cause?.code ?? "")
  const message = String(error?.message ?? error?.cause?.message ?? "")
  if (!code.includes("SQLITE_CONSTRAINT_UNIQUE") && !message.includes("UNIQUE constraint failed")) {
    return false
  }
  return !columnHint || message.includes(columnHint)
}

export function createUsernameAuthPlugin({
  db,
  onSendBindVerification,
  onResolveUserForSignIn,
  onFailedLogin,
  onSucceededLogin,
}) {
  return {
    id: "tt-username-auth",
    endpoints: {
      signUpUsername: createAuthEndpoint(
        "/sign-up/username",
        {
          method: "POST",
        },
        async (ctx) => {
          const body = ctx.body && typeof ctx.body === "object" ? ctx.body : {}
          const usernameCheck = validateUsername(body.username)
          if (!usernameCheck.ok) {
            throw new APIError("BAD_REQUEST", {
              code: usernameCheck.code,
              message: usernameCheck.error,
            })
          }

          const password = typeof body.password === "string" ? body.password : ""
          if (password.length < PASSWORD_MIN_LENGTH || password.length > PASSWORD_MAX_LENGTH) {
            throw new APIError("BAD_REQUEST", {
              code: "INVALID_PASSWORD",
              message: `密码长度须为 ${PASSWORD_MIN_LENGTH} 至 ${PASSWORD_MAX_LENGTH} 个字符。`,
            })
          }

          if (body.confirmPassword !== undefined && body.confirmPassword !== password) {
            throw new APIError("BAD_REQUEST", {
              code: "PASSWORD_MISMATCH",
              message: "两次输入的密码不一致，请重新确认。",
            })
          }

          const emailCheck = validateOptionalEmail(body.email)
          if (!emailCheck.ok) {
            throw new APIError("BAD_REQUEST", {
              code: emailCheck.code,
              message: emailCheck.error,
            })
          }
          const optionalEmail = emailCheck.email

          // Check username uniqueness before creating user (DB UNIQUE index also enforces concurrency)
          const existingByUsername = db
            .select({ id: userTable.id })
            .from(userTable)
            .where(eq(userTable.usernameNormalized, usernameCheck.normalized))
            .get()
          if (existingByUsername) {
            throw new APIError("CONFLICT", {
              code: "USERNAME_TAKEN",
              message: "该用户名已被使用，请换一个用户名。",
            })
          }

          // Check if the optional email is already an existing account's user.email (verified or legacy unverified).
          // Existing user.email is a protected login identifier; new accounts' pending_email remains non-exclusive
          // so unverified pending claims never block registration.
          if (optionalEmail) {
            const existingEmailOwner = db
              .select({ id: userTable.id })
              .from(userTable)
              .where(eq(userTable.email, optionalEmail))
              .get()
            if (existingEmailOwner) {
              throw new APIError("CONFLICT", {
                code: "EMAIL_ALREADY_IN_USE",
                message: "该邮箱已被现有账号使用，请直接用原账号登录或更换其他邮箱。",
              })
            }
          }

          const rawName = typeof body.name === "string" ? body.name.trim() : ""
          const nickname = rawName ? Array.from(rawName).slice(0, 40).join("") : usernameCheck.username

          let createdUser
          try {
            createdUser = await ctx.context.internalAdapter.createUser({
              name: nickname,
              username: usernameCheck.username,
              usernameNormalized: usernameCheck.normalized,
              email: null,
              pendingEmail: optionalEmail,
              emailVerified: false,
            })
          } catch (error) {
            if (isSqliteUniqueConstraintError(error, "username_normalized")) {
              throw new APIError("CONFLICT", {
                code: "USERNAME_TAKEN",
                message: "该用户名已被使用，请换一个用户名。",
              })
            }
            throw error
          }

          const hashedPassword = await ctx.context.password.hash(password)
          await ctx.context.internalAdapter.linkAccount({
            userId: createdUser.id,
            accountId: createdUser.id,
            providerId: "credential",
            password: hashedPassword,
          })

          const session = await ctx.context.internalAdapter.createSession(createdUser.id)
          if (!session) {
            throw new APIError("INTERNAL_SERVER_ERROR", {
              code: "FAILED_TO_CREATE_SESSION",
              message: "创建登录会话失败，请稍后重试。",
            })
          }
          await setSessionCookie(ctx, { session, user: createdUser })

          let emailVerificationSent = false
          let emailVerificationError = null
          if (optionalEmail && typeof onSendBindVerification === "function") {
            try {
              await onSendBindVerification({
                user: createdUser,
                pendingEmail: optionalEmail,
                callbackURL: typeof body.callbackURL === "string" ? body.callbackURL : undefined,
              })
              emailVerificationSent = true
            } catch (error) {
              emailVerificationError =
                error?.publicMessage || "验证邮件发送失败，您已自动登录，可稍后在账号设置中重发验证邮件。"
            }
          }

          return ctx.json({
            user: sanitizeUserResponse(createdUser),
            session: {
              id: session.id,
              expiresAt: session.expiresAt,
            },
            emailVerificationSent,
            ...(emailVerificationError ? { emailVerificationError } : {}),
          })
        },
      ),

      signInIdentifier: createAuthEndpoint(
        "/sign-in/identifier",
        {
          method: "POST",
        },
        async (ctx) => {
          const body = ctx.body && typeof ctx.body === "object" ? ctx.body : {}
          const rawIdentifier =
            typeof body.identifier === "string"
              ? body.identifier
              : typeof body.username === "string"
                ? body.username
                : typeof body.email === "string"
                  ? body.email
                  : ""
          const password = typeof body.password === "string" ? body.password : ""
          const rememberMe = body.rememberMe !== false

          const classified = classifyLoginIdentifier(rawIdentifier)
          if (!classified.ok) {
            throw new APIError("BAD_REQUEST", {
              code: classified.code,
              message: classified.error,
            })
          }
          const invalidCredMessage =
            classified.kind === "email"
              ? "邮箱或密码错误；如该邮箱尚未完成验证，请改用注册用户名登录。"
              : "用户名或密码错误，请检查输入是否正确。"

          if (!password || password.length > PASSWORD_MAX_LENGTH) {
            throw new APIError("UNAUTHORIZED", {
              code: "INVALID_CREDENTIALS",
              message: invalidCredMessage,
            })
          }

          let foundUser = null
          if (classified.kind === "email") {
            foundUser = db
              .select()
              .from(userTable)
              .where(eq(userTable.email, classified.email))
              .get()
          } else {
            foundUser = db
              .select()
              .from(userTable)
              .where(eq(userTable.usernameNormalized, classified.normalized))
              .get()
          }

          if (typeof onResolveUserForSignIn === "function") {
            const gate = await onResolveUserForSignIn({ user: foundUser, classified })
            if (gate && !gate.ok) {
              const statusMap = {
                401: "UNAUTHORIZED",
                403: "FORBIDDEN",
                429: "TOO_MANY_REQUESTS",
                503: "SERVICE_UNAVAILABLE",
              }
              throw new APIError(statusMap[gate.status] || "FORBIDDEN", {
                code: gate.code || "ACCESS_DENIED",
                message: gate.error || "暂时无法登录，请稍后重试。",
              })
            }
          }

          if (!foundUser) {
            // Equalize timing to prevent account enumeration
            await ctx.context.password.hash(password)
            throw new APIError("UNAUTHORIZED", {
              code: "INVALID_CREDENTIALS",
              message: invalidCredMessage,
            })
          }

          const credentialAccount = await ctx.context.internalAdapter.findCredentialAccount(foundUser.id)
          if (!credentialAccount?.password) {
            await ctx.context.password.hash(password)
            throw new APIError("UNAUTHORIZED", {
              code: "INVALID_CREDENTIALS",
              message: invalidCredMessage,
            })
          }

          const validPassword = await ctx.context.password.verify({
            hash: credentialAccount.password,
            password,
          })
          if (!validPassword) {
            if (typeof onFailedLogin === "function") {
              await onFailedLogin(foundUser.id)
            }
            throw new APIError("UNAUTHORIZED", {
              code: "INVALID_CREDENTIALS",
              message: invalidCredMessage,
            })
          }

          if (typeof onSucceededLogin === "function") {
            onSucceededLogin(foundUser.id)
          }

          const session = await ctx.context.internalAdapter.createSession(foundUser.id, !rememberMe)
          if (!session) {
            throw new APIError("INTERNAL_SERVER_ERROR", {
              code: "FAILED_TO_CREATE_SESSION",
              message: "创建登录会话失败，请稍后重试。",
            })
          }
          await setSessionCookie(ctx, { session, user: foundUser }, !rememberMe)

          return ctx.json({
            user: sanitizeUserResponse(foundUser),
            session: {
              id: session.id,
              expiresAt: session.expiresAt,
            },
          })
        },
      ),

      establishVerifiedSession: createAuthEndpoint(
        "/internal/establish-session",
        {
          method: "POST",
        },
        async (ctx) => {
          const userId = typeof ctx.body?.userId === "string" ? ctx.body.userId.trim() : ""
          if (!userId) {
            throw new APIError("BAD_REQUEST", {
              code: "INVALID_USER",
              message: "Missing userId",
            })
          }
          const foundUser = db.select().from(userTable).where(eq(userTable.id, userId)).get()
          if (!foundUser) {
            throw new APIError("NOT_FOUND", {
              code: "USER_NOT_FOUND",
              message: "User not found",
            })
          }
          const session = await ctx.context.internalAdapter.createSession(foundUser.id)
          if (!session) {
            throw new APIError("INTERNAL_SERVER_ERROR", {
              code: "FAILED_TO_CREATE_SESSION",
              message: "Failed to create session",
            })
          }
          await setSessionCookie(ctx, { session, user: foundUser })
          return ctx.json({
            user: sanitizeUserResponse(foundUser),
            session: {
              id: session.id,
              expiresAt: session.expiresAt,
            },
          })
        },
      ),
    },
  }
}

export const DEFAULT_SIGNUP_IP_WINDOW_SECONDS = 15 * 60
export const DEFAULT_SIGNUP_IP_MAX = 30
export const DEFAULT_SIGNUP_GLOBAL_WINDOW_SECONDS = 15 * 60
export const DEFAULT_SIGNUP_GLOBAL_MAX = 180

export const DEFAULT_RATE_LIMITS = {
  signUp: { windowMs: DEFAULT_SIGNUP_IP_WINDOW_SECONDS * 1000, max: DEFAULT_SIGNUP_IP_MAX },
  signUpGlobal: { windowMs: DEFAULT_SIGNUP_GLOBAL_WINDOW_SECONDS * 1000, max: DEFAULT_SIGNUP_GLOBAL_MAX },
  inviteInvalidIp: { windowMs: 15 * 60 * 1000, max: 5 },
  inviteInvalidIpDaily: { windowMs: 24 * 60 * 60 * 1000, max: 15 },
  inviteInvalidGlobal: { windowMs: 15 * 60 * 1000, max: 40 },
  signIn: { windowMs: 15 * 60 * 1000, max: 20 },
  passwordResetRequest: { windowMs: 15 * 60 * 1000, max: 6 },
  passwordReset: { windowMs: 15 * 60 * 1000, max: 10 },
  emailVerification: { windowMs: 15 * 60 * 1000, max: 12 },
  accountSecurity: { windowMs: 15 * 60 * 1000, max: 12 },
  adminMfa: { windowMs: 15 * 60 * 1000, max: 10 },
  adminAction: { windowMs: 15 * 60 * 1000, max: 60 },
}

export function createRateLimiter({ now = () => Date.now(), rules = {} } = {}) {
  const effectiveRules = { ...DEFAULT_RATE_LIMITS, ...rules }
  const buckets = new Map()
  let lastPruneAt = now()

  function pruneExpired(currentTime) {
    if (currentTime - lastPruneAt < 60_000 && buckets.size < 500) return
    lastPruneAt = currentTime
    for (const [key, entry] of buckets.entries()) {
      if (entry.resetAt <= currentTime) {
        buckets.delete(key)
      }
    }
  }

  return {
    check(ruleName, subjectKey) {
      const rule = effectiveRules[ruleName]
      if (!rule) return { allowed: true, remaining: Infinity, retryAfterSeconds: 0 }

      const currentTime = now()
      pruneExpired(currentTime)

      const compositeKey = `${ruleName}:${subjectKey}`
      const existing = buckets.get(compositeKey)
      if (!existing || existing.resetAt <= currentTime) {
        return {
          allowed: true,
          remaining: Math.max(0, rule.max),
          retryAfterSeconds: 0,
        }
      }

      if (existing.count >= rule.max) {
        const retryAfterSeconds = Math.max(1, Math.ceil((existing.resetAt - currentTime) / 1000))
        return {
          allowed: false,
          remaining: 0,
          retryAfterSeconds,
        }
      }

      return {
        allowed: true,
        remaining: Math.max(0, rule.max - existing.count),
        retryAfterSeconds: 0,
      }
    },

    consume(ruleName, subjectKey) {
      const rule = effectiveRules[ruleName]
      if (!rule) return { allowed: true, remaining: Infinity, retryAfterSeconds: 0 }

      const currentTime = now()
      pruneExpired(currentTime)

      const compositeKey = `${ruleName}:${subjectKey}`
      const existing = buckets.get(compositeKey)
      if (!existing || existing.resetAt <= currentTime) {
        buckets.set(compositeKey, {
          count: 1,
          resetAt: currentTime + rule.windowMs,
        })
        return {
          allowed: true,
          remaining: Math.max(0, rule.max - 1),
          retryAfterSeconds: 0,
        }
      }

      if (existing.count >= rule.max) {
        const retryAfterSeconds = Math.max(1, Math.ceil((existing.resetAt - currentTime) / 1000))
        return {
          allowed: false,
          remaining: 0,
          retryAfterSeconds,
        }
      }

      existing.count += 1
      return {
        allowed: true,
        remaining: Math.max(0, rule.max - existing.count),
        retryAfterSeconds: 0,
      }
    },

    reset() {
      buckets.clear()
    },
  }
}

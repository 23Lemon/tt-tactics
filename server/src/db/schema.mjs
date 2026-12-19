import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core"

export const routines = sqliteTable(
  "routines",
  {
    id: text("id").notNull(),
    owner: text("owner").notNull(),
    title: text("title").notNull(),
    mode: text("mode", { enum: ["serve", "receive"] }).notNull(),
    hand: text("hand", { enum: ["right", "left"] }).notNull(),
    myHand: text("my_hand", { enum: ["right", "left"] }).notNull().default("right"),
    steps: text("steps", { mode: "json" }).notNull(),
    category: text("category").notNull().default(""),
    note: text("note").notNull().default(""),
    reviews: text("reviews", { mode: "json" }).notNull().default([]),
    status: text("status", { enum: ["using", "practice"] }).notNull(),
    revision: integer("revision").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
    purgeAfter: integer("purge_after"),
  },
  (table) => [
    primaryKey({ columns: [table.owner, table.id] }),
    index("routines_owner_updated").on(table.owner, table.updatedAt),
    index("routines_owner_deleted_idx").on(table.owner, table.deletedAt),
    index("routines_purge_after_idx").on(table.purgeAfter),
  ],
)

export const playerPreferences = sqliteTable("player_preferences", {
  owner: text("owner").primaryKey(),
  groups: text("receive_groups", { mode: "json" }).notNull(),
  defaultMyHand: text("default_my_hand", { enum: ["right", "left"] }).notNull().default("right"),
  defaultHand: text("default_hand", { enum: ["right", "left"] }).notNull().default("right"),
  defaultRubbers: text("default_rubbers", { mode: "json" }).notNull().default({}),
  revision: integer("revision").notNull(),
  updatedAt: integer("updated_at").notNull(),
})

export const routineImports = sqliteTable(
  "routine_imports",
  {
    owner: text("owner").notNull(),
    importId: text("import_id").notNull(),
    payloadHash: text("payload_hash").notNull(),
    routineCount: integer("routine_count").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.owner, table.importId] })],
)

export const user = sqliteTable(
  "user",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    username: text("username"),
    usernameNormalized: text("username_normalized").unique(),
    email: text("email").unique(),
    pendingEmail: text("pending_email"),
    emailVerified: integer("email_verified", { mode: "boolean" }).notNull().default(false),
    image: text("image"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [index("user_pending_email_idx").on(table.pendingEmail)],
)

export const session = sqliteTable(
  "session",
  {
    id: text("id").primaryKey(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    token: text("token").notNull().unique(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
  },
  (table) => [index("session_user_id_idx").on(table.userId)],
)

export const account = sqliteTable(
  "account",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: integer("access_token_expires_at", { mode: "timestamp_ms" }),
    refreshTokenExpiresAt: integer("refresh_token_expires_at", { mode: "timestamp_ms" }),
    scope: text("scope"),
    password: text("password"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [index("account_user_id_idx").on(table.userId)],
)

export const verification = sqliteTable(
  "verification",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [index("verification_identifier_idx").on(table.identifier)],
)

export const inviteCodes = sqliteTable("invite_codes", {
  id: text("id").primaryKey(),
  codeHash: text("code_hash").notNull().unique(),
  label: text("label").notNull().default(""),
  maxUses: integer("max_uses").notNull(),
  usedCount: integer("used_count").notNull().default(0),
  expiresAt: integer("expires_at").notNull(),
  disabledAt: integer("disabled_at"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
})

export const inviteRedemptions = sqliteTable(
  "invite_redemptions",
  {
    id: text("id").primaryKey(),
    inviteId: text("invite_id")
      .notNull()
      .references(() => inviteCodes.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    redeemedAt: integer("redeemed_at").notNull(),
  },
  (table) => [
    index("invite_redemptions_invite_idx").on(table.inviteId),
    uniqueIndex("invite_redemptions_user_unique").on(table.userId),
  ],
)

export const consumedTokens = sqliteTable(
  "consumed_tokens",
  {
    tokenHash: text("token_hash").primaryKey(),
    purpose: text("purpose").notNull(),
    expiresAt: integer("expires_at").notNull(),
    consumedAt: integer("consumed_at").notNull(),
  },
  (table) => [index("consumed_tokens_expires_idx").on(table.expiresAt)],
)

export const adminMfa = sqliteTable("admin_mfa", {
  userId: text("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  secretEnc: text("secret_enc").notNull(),
  enabledAt: integer("enabled_at"),
  lastTotpStep: integer("last_totp_step"),
  failedAttempts: integer("failed_attempts").notNull().default(0),
  lockedUntil: integer("locked_until"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
})

export const adminRecoveryCodes = sqliteTable(
  "admin_recovery_codes",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    codeHash: text("code_hash").notNull(),
    usedAt: integer("used_at"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("admin_recovery_codes_user_idx").on(table.userId),
    uniqueIndex("admin_recovery_codes_user_hash_unique").on(table.userId, table.codeHash),
  ],
)

export const adminSessions = sqliteTable(
  "admin_sessions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    authSessionId: text("auth_session_id")
      .notNull()
      .references(() => session.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    expiresAt: integer("expires_at").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("admin_sessions_user_idx").on(table.userId),
    index("admin_sessions_auth_session_idx").on(table.authSessionId),
  ],
)

export const securityEvents = sqliteTable(
  "security_events",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    eventType: text("event_type").notNull(),
    ipHash: text("ip_hash").notNull().default(""),
    uaHash: text("ua_hash").notNull().default(""),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [index("security_events_user_type_idx").on(table.userId, table.eventType, table.createdAt)],
)

export const accountDeletions = sqliteTable(
  "account_deletions",
  {
    userId: text("user_id")
      .primaryKey()
      .references(() => user.id, { onDelete: "cascade" }),
    status: text("status", { enum: ["pending"] }).notNull().default("pending"),
    requestedAt: integer("requested_at").notNull(),
    scheduledPurgeAt: integer("scheduled_purge_at").notNull(),
    exportDownloadedAt: integer("export_downloaded_at"),
    reason: text("reason").notNull().default(""),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [index("account_deletions_purge_idx").on(table.scheduledPurgeAt)],
)

export const ledgerSyncState = sqliteTable("ledger_sync_state", {
  singleton: integer("singleton").primaryKey(),
  ledgerId: text("ledger_id").notNull(),
  lastAppliedSeq: integer("last_applied_seq").notNull().default(0),
  lastAppliedMac: text("last_applied_mac").notNull(),
  replayedAt: integer("replayed_at").notNull(),
})

export const accountControls = sqliteTable(
  "account_controls",
  {
    userId: text("user_id")
      .primaryKey()
      .references(() => user.id, { onDelete: "cascade" }),
    disabledAt: integer("disabled_at"),
    disabledReason: text("disabled_reason").notNull().default(""),
    disabledBy: text("disabled_by").notNull().default(""),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [index("account_controls_disabled_idx").on(table.disabledAt)],
)

export const siteSettings = sqliteTable("site_settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: integer("updated_at").notNull(),
  updatedBy: text("updated_by").notNull().default(""),
})

export const dailyActiveUsers = sqliteTable(
  "daily_active_users",
  {
    dayUtc: text("day_utc").notNull(),
    userHash: text("user_hash").notNull(),
    lastActiveAt: integer("last_active_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.dayUtc, table.userHash] }),
    index("daily_active_users_last_active_idx").on(table.lastActiveAt),
  ],
)

export const featureUsageDaily = sqliteTable(
  "feature_usage_daily",
  {
    dayUtc: text("day_utc").notNull(),
    featureKey: text("feature_key").notNull(),
    count: integer("count").notNull().default(0),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.dayUtc, table.featureKey] }),
    index("feature_usage_daily_feature_idx").on(table.featureKey, table.dayUtc),
  ],
)

export const adminAuditLogs = sqliteTable(
  "admin_audit_logs",
  {
    id: text("id").primaryKey(),
    adminUserId: text("admin_user_id").notNull(),
    action: text("action").notNull(),
    targetType: text("target_type").notNull(),
    targetId: text("target_id").notNull().default(""),
    detailJson: text("detail_json").notNull().default("{}"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [index("admin_audit_logs_created_idx").on(table.createdAt)],
)

export const mailQuotaCounters = sqliteTable(
  "mail_quota_counters",
  {
    periodType: text("period_type").notNull(),
    periodKey: text("period_key").notNull(),
    sentCount: integer("sent_count").notNull().default(0),
    reservedCount: integer("reserved_count").notNull().default(0),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.periodType, table.periodKey] })],
)

export const mailDeliveryLog = sqliteTable(
  "mail_delivery_log",
  {
    idempotencyKey: text("idempotency_key").primaryKey(),
    mailType: text("mail_type").notNull(),
    recipientHash: text("recipient_hash").notNull(),
    status: text("status").notNull(),
    provider: text("provider").notNull(),
    providerMessageId: text("provider_message_id").notNull().default(""),
    attemptCount: integer("attempt_count").notNull().default(0),
    httpStatus: integer("http_status"),
    errorCode: text("error_code").notNull().default(""),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
  },
  (table) => [
    index("mail_delivery_log_expires_idx").on(table.expiresAt),
    index("mail_delivery_log_status_idx").on(table.status, table.updatedAt),
  ],
)

export const schema = {
  routines,
  playerPreferences,
  routineImports,
  user,
  session,
  account,
  verification,
  inviteCodes,
  inviteRedemptions,
  consumedTokens,
  adminMfa,
  adminRecoveryCodes,
  adminSessions,
  securityEvents,
  accountDeletions,
  ledgerSyncState,
  accountControls,
  siteSettings,
  dailyActiveUsers,
  featureUsageDaily,
  adminAuditLogs,
  mailQuotaCounters,
  mailDeliveryLog,
}

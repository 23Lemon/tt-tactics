import Database from "better-sqlite3"
import { drizzle } from "drizzle-orm/better-sqlite3"
import { migrate } from "drizzle-orm/better-sqlite3/migrator"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { DEFAULT_BUSY_TIMEOUT_MS, DEFAULT_DB_PATH, tightenProcessUmask } from "../config.mjs"
import { schema } from "./schema.mjs"

export const DEFAULT_MIGRATIONS_FOLDER = fileURLToPath(new URL("../../drizzle", import.meta.url))

export function openDatabase({
  dbPath = DEFAULT_DB_PATH,
  busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS,
  migrationsFolder = DEFAULT_MIGRATIONS_FOLDER,
  runMigrations = true,
} = {}) {
  if (typeof dbPath !== "string" || !dbPath.trim()) {
    throw new Error("Database path must be a non-empty string.")
  }
  const normalizedPath = dbPath.trim()
  if (normalizedPath === ":memory:") {
    throw new Error("File-backed SQLite path is required for WAL persistence.")
  }
  if (!Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 100 || busyTimeoutMs > 60_000) {
    throw new Error("Database busy timeout must be an integer between 100 and 60000 ms.")
  }

  tightenProcessUmask()
  const resolvedPath = path.resolve(normalizedPath)
  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true })

  const sqlite = new Database(resolvedPath)
  try {
    sqlite.pragma("journal_mode = WAL")
    sqlite.pragma(`busy_timeout = ${busyTimeoutMs}`)
    sqlite.pragma("synchronous = NORMAL")
    sqlite.pragma("foreign_keys = ON")

    const journalMode = String(sqlite.pragma("journal_mode", { simple: true })).toLowerCase()
    const appliedBusyTimeoutMs = Number(sqlite.pragma("busy_timeout", { simple: true }))
    const db = drizzle(sqlite, { schema })

    const runMigrate = () => {
      // Disable foreign_keys outside the migration transaction so SQLite table rebuilds
      // (e.g. 0005 making user.email nullable) never trigger ON DELETE CASCADE on child tables,
      // then re-enable and run PRAGMA foreign_key_check immediately afterward.
      sqlite.pragma("foreign_keys = OFF")
      try {
        migrate(db, { migrationsFolder })
      } finally {
        sqlite.pragma("foreign_keys = ON")
      }
      const fkViolations = sqlite.pragma("foreign_key_check")
      if (Array.isArray(fkViolations) && fkViolations.length > 0) {
        throw new Error(`SQLite foreign_key_check failed after migration (${fkViolations.length} violations).`)
      }
    }

    if (runMigrations) {
      runMigrate()
    }

    return {
      db,
      sqlite,
      dbPath: resolvedPath,
      journalMode,
      busyTimeoutMs: appliedBusyTimeoutMs,
      migrate: runMigrate,
      close() {
        if (sqlite.open) {
          sqlite.close()
        }
      },
    }
  } catch (error) {
    if (sqlite.open) {
      sqlite.close()
    }
    throw error
  }
}

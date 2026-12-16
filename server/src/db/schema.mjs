import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core"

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
  },
  (table) => [
    primaryKey({ columns: [table.owner, table.id] }),
    index("routines_owner_updated").on(table.owner, table.updatedAt),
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

export const schema = {
  routines,
  playerPreferences,
  routineImports,
}

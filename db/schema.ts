import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

type Target = { zone: string; point?: { lateral: number; depth: number } };
type ResponseStep = Target & { tech: string; label?: string };
type ServeStep = Target & {
  family: string; spin: string; strength: string; position?: number; distance?: number; pace?: string;
  alternatives?: ResponseStep[][];
};
type Step = ServeStep | ResponseStep;
type ReviewShot = { tech: string; zone: string; board?: number };
type RoundEntry = ReviewShot & (
  | { kind: "receive"; rating: "常见" | "偶尔" }
  | { kind: "receive"; count: number }
  | { kind: "response"; rating: "高" | "中" | "低" }
  | { kind: "response"; attempts: number; successes: number }
);
type RoundReview = {
  id: string;
  recordedAt: number;
  entries: RoundEntry[];
  summary?: string;
  games?: number;
  opportunityGames?: number;
  rally?: {
    mode: "serve" | "receive";
    myHand: "left" | "right";
    hand: "left" | "right";
    route: number;
    shots: ({ label?: string; point?: Target["point"]; estimatedRate?: number } | null)[];
    plan?: Step[];
  };
};

export const routines = sqliteTable("routines", {
  id: text("id").primaryKey(),
  owner: text("owner").notNull(),
  title: text("title").notNull(),
  mode: text("mode", { enum: ["serve", "receive"] }).notNull(),
  hand: text("hand", { enum: ["right", "left"] }).notNull(),
  myHand: text("my_hand", { enum: ["right", "left"] }).notNull().default("right"),
  steps: text("steps", { mode: "json" }).$type<Step[]>().notNull(),
  category: text("category").notNull().default(""),
  note: text("note").notNull(),
  reviews: text("reviews", { mode: "json" }).$type<RoundReview[]>().notNull().default([]),
  status: text("status", { enum: ["using", "practice"] }).notNull(),
  revision: integer("revision").notNull(),
  updatedAt: integer("updated_at").notNull(),
}, (table) => [
  index("routines_owner_updated").on(table.owner, table.updatedAt),
]);

export const playerPreferences = sqliteTable("player_preferences", {
  owner: text("owner").primaryKey(),
  groups: text("receive_groups", { mode: "json" }).$type<string[]>().notNull(),
  defaultMyHand: text("default_my_hand", { enum: ["right", "left"] }).notNull().default("right"),
  defaultRubbers: text("default_rubbers", { mode: "json" }).$type<Record<string, Record<string, string>>>().notNull().default({}),
  revision: integer("revision").notNull(),
});

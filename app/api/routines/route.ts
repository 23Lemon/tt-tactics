import { readRequest, respond } from "../request";
import { and, desc, eq, getTableColumns, sql } from "drizzle-orm";
import { getChatGPTUser } from "../../chatgpt-auth";
import { getDb } from "../../../db";
import { routines } from "../../../db/schema";
import { MAX_CATEGORY_LENGTH, MAX_ROUTINE_TITLE_LENGTH, validateSteps } from "../../../lib/table-tennis/catalog.mjs";

import { changeRoundLastReply, changeRoundSummary, maxSummaryLength, reviewRevision, validateRoundReview } from "../../../lib/table-tennis/round-review.mjs";

export const dynamic = "force-dynamic";

const { owner: _owner, ...fields } = getTableColumns(routines);
const idFormat = /^[a-f0-9-]{36}$/i;
const reviewRevisionFormat = /^[a-f0-9]{64}$/;

export async function GET() {
  const user = await getChatGPTUser();
  if (!user) return respond({ error: "请登录 ChatGPT 后读取套路。" }, 401);
  const items = await getDb().select(fields).from(routines)
    .where(eq(routines.owner, user.userId)).orderBy(desc(routines.updatedAt));
  return respond({ items: items.map(item => ({ ...item, steps: validateSteps(item.mode, item.steps) ?? item.steps })) });
}

const ROUTINE_SAVE_MAX_LENGTH = 64_000;

async function save(request: Request, update: boolean) {
  const user = await getChatGPTUser();
  if (!user) return respond({ error: "请登录 ChatGPT 后保存套路。" }, 401);
  const data = await readRequest(request, ROUTINE_SAVE_MAX_LENGTH);
  if (!data || typeof data.id !== "string" || !idFormat.test(data.id) ||
    (data.mode !== "serve" && data.mode !== "receive") ||
    (data.hand !== "left" && data.hand !== "right") ||
    (data.myHand !== undefined && data.myHand !== "left" && data.myHand !== "right") ||
    (data.status !== "using" && data.status !== "practice") ||
    typeof data.title !== "string" || !data.title.trim() || data.title.trim().length > MAX_ROUTINE_TITLE_LENGTH ||
    (data.category !== undefined && (typeof data.category !== "string" || data.category.trim().length > MAX_CATEGORY_LENGTH)) ||
    typeof data.note !== "string" || data.note.length > 1000) {
    return respond({ error: "请检查套路名称、备注和线路。" }, 400);
  }
  const steps = validateSteps(data.mode, data.steps);
  if (!steps) return respond({ error: "请选完这条套路的线路。" }, 400);
  const values = {
    mode: data.mode,
    hand: data.hand,
    ...(data.myHand !== undefined ? { myHand: data.myHand } : {}),
    status: data.status,
    title: data.title.trim(),
    note: data.note.trim(),
    ...(data.category === undefined ? {} : { category: data.category.trim() }),
    steps,
    updatedAt: Date.now(),
  };
  const db = getDb();
  if (update) {
    if (!Number.isInteger(data.revision)) return respond({ error: "缺少套路的版本信息。" }, 400);
    const [item] = await db.update(routines)
      .set({ ...values, revision: data.revision + 1 })
      .where(and(eq(routines.id, data.id), eq(routines.owner, user.userId), eq(routines.revision, data.revision)))
      .returning(fields);
    return item ? respond({ item }) : respond({ error: "这条套路已在另一处更新。可以另存一条，或从套路库重新打开。" }, 409);
  }
  const [item] = await db.insert(routines).values({
    ...values, id: data.id, owner: user.userId, revision: 1,
  }).onConflictDoNothing().returning(fields);
  if (item) return respond({ item }, 201);

  const [existing] = await db.select(fields).from(routines)
    .where(and(eq(routines.id, data.id), eq(routines.owner, user.userId)));
  return existing ? respond({ item: existing }) : respond({ error: "保存失败，请重试。" }, 409);
}

export async function POST(request: Request) {
  return save(request, false);
}

export async function PUT(request: Request) {
  return save(request, true);
}

async function setCategories(owner: string, records: unknown, category: unknown) {
  if (typeof category !== "string" || category.trim().length > MAX_CATEGORY_LENGTH ||
      !Array.isArray(records) || !records.length ||
      !records.every(item => typeof item?.id === "string" && idFormat.test(item.id) &&
        Number.isSafeInteger(item.revision) && item.revision > 0) ||
      new Set(records.map(item => item.id)).size !== records.length) {
    return respond({ error: "请选择套路，并检查分类名称。" }, 400);
  }

  const selected = JSON.stringify(records.map(({ id, revision }) => ({ id, revision })));
  const updated = await getDb().update(routines)
    .set({ category: category.trim(), updatedAt: Date.now(), revision: sql`${routines.revision} + 1` })
    .where(and(eq(routines.owner, owner), sql`EXISTS (
      SELECT 1 FROM json_each(${selected}) AS entry
      WHERE json_extract(entry.value, '$.id') = ${routines.id}
        AND json_extract(entry.value, '$.revision') = ${routines.revision}
    )`, sql`(
      SELECT count(*) FROM routines AS existing JOIN json_each(${selected}) AS entry
        ON existing.id = json_extract(entry.value, '$.id')
        AND existing.revision = json_extract(entry.value, '$.revision')
      WHERE existing.owner = ${owner}
    ) = ${records.length}`))
    .returning({ id: routines.id });
  return updated.length === records.length
    ? respond({ count: updated.length })
    : respond({ error: "所选套路已在另一处更新，请刷新后重试。" }, 409);
}

export async function PATCH(request: Request) {
  const user = await getChatGPTUser();
  if (!user) return respond({ error: "请登录 ChatGPT 后编辑套路。" }, 401);
  const data = await readRequest(request, 128_000);
  if (data?.action === "categories") return setCategories(user.userId, data.records, data.category);
  if (!data || typeof data.id !== "string" || !idFormat.test(data.id)) {
    return respond({ error: "请检查本局复盘内容。" }, 400);
  }

  const db = getDb();
  const routine = and(eq(routines.id, data.id), eq(routines.owner, user.userId));
  if (data.roundId !== undefined && data.index !== undefined) {
    const { roundId, index, previous, rate } = data;
    if (typeof roundId !== "string" || !idFormat.test(roundId) || !Number.isSafeInteger(index) ||
        !(previous === null || Number.isInteger(previous) && previous >= 0 && previous <= 100) ||
        !(rate === undefined || Number.isInteger(rate) && rate >= 0 && rate <= 100)) {
      return respond({ error: "请检查末板回球率。" }, 400);
    }
    const snapshot = sql<string>`cast(${routines.reviews} as text)`;
    for (let attempt = 0; attempt < 3; attempt++) {
      const [current] = await db.select({ reviews: routines.reviews, snapshot }).from(routines).where(routine);
      if (!current) return respond({ error: "这条套路已删除，请刷新笔记本。" }, 404);
      let reviews;
      try { reviews = changeRoundLastReply(current.reviews, roundId, index, previous ?? undefined, rate); }
      catch (error) {
        return respond({ error: error instanceof Error ? error.message : "请重新加载实战记录。" }, 409);
      }
      if (reviews === current.reviews) return respond({ reviews });
      const [updated] = await db.update(routines).set({ reviews })
        .where(and(routine, sql`${snapshot} = ${current.snapshot}`))
        .returning({ reviews: routines.reviews });
      if (updated) return respond(updated);
    }
    return respond({ error: "实战记录已在另一处更新，请刷新后重试。" }, 409);
  }

  if (data.roundId !== undefined) {
    const { roundId, previous, summary } = data;
    if (typeof roundId !== "string" || !idFormat.test(roundId) ||
        typeof previous !== "string" || typeof summary !== "string" || summary.length > maxSummaryLength) {
      return respond({ error: "请检查这次实战小结。" }, 400);
    }
    const snapshot = sql<string>`cast(${routines.reviews} as text)`;
    for (let attempt = 0; attempt < 3; attempt++) {
      const [current] = await db.select({ reviews: routines.reviews, snapshot }).from(routines).where(routine);
      if (!current) return respond({ error: "这条套路已删除，请刷新笔记本。" }, 404);
      let reviews;
      try { reviews = changeRoundSummary(current.reviews, roundId, previous, summary); }
      catch (error) {
        return respond({ error: error instanceof Error ? error.message : "请重新加载实战记录。" }, 409);
      }
      if (reviews === current.reviews) return respond({ reviews });
      const [updated] = await db.update(routines).set({ reviews })
        .where(and(routine, sql`${snapshot} = ${current.snapshot}`))
        .returning({ reviews: routines.reviews });
      if (updated) return respond(updated);
    }
    return respond({ error: "实战记录已在另一处更新，请刷新后重试。" }, 409);
  }

  const round = validateRoundReview(data.round);
  if (!round) return respond({ error: "请检查本局复盘内容。" }, 400);
  const [saved] = await db.update(routines)
    .set({ reviews: sql`json_insert(${routines.reviews}, '$[#]', json(${JSON.stringify(round)}))` })
    .where(and(routine, sql`NOT EXISTS (
      SELECT 1 FROM json_each(${routines.reviews}) AS saved_round
      WHERE json_extract(saved_round.value, '$.id') = ${round.id}
    )`))
    .returning({ reviews: routines.reviews });
  if (saved) return respond(saved);

  // A retry after a successful write returns the same history without appending again.
  const [existing] = await db.select({ reviews: routines.reviews }).from(routines).where(routine);
  return existing ? respond(existing) : respond({ error: "这条套路已删除，请刷新笔记本。" }, 404);
}

export async function DELETE(request: Request) {
  const user = await getChatGPTUser();
  if (!user) return respond({ error: "请登录 ChatGPT 后编辑套路。" }, 401);
  const data = await readRequest(request);
  if (!data || typeof data.id !== "string" || !idFormat.test(data.id) ||
      !Number.isSafeInteger(data.revision) || data.revision < 1 ||
      typeof data.reviewRevision !== "string" || !reviewRevisionFormat.test(data.reviewRevision)) {
    return respond({ error: "请从套路库重新打开这条套路。" }, 400);
  }
  const db = getDb();
  const routine = and(eq(routines.id, data.id), eq(routines.owner, user.userId));
  const snapshot = sql<string>`cast(${routines.reviews} as text)`;
  const [current] = await db.select({ reviews: routines.reviews, snapshot }).from(routines).where(routine);
  if (!current) return respond({ error: "这条套路已变更，请刷新套路库。" }, 409);
  if (await reviewRevision(current.reviews ?? []) !== data.reviewRevision) {
    return respond({ error: "确认删除前有新的实战改动。请刷新套路库后再确认。" }, 409);
  }
  const [removed] = await db.delete(routines)
    .where(and(routine, eq(routines.revision, data.revision), sql`${snapshot} = ${current.snapshot}`))
    .returning({ id: routines.id });
  return removed ? respond({ id: removed.id }) : respond({ error: "这条套路已变更，请刷新套路库。" }, 409);
}

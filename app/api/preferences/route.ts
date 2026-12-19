import { and, eq } from "drizzle-orm";
import { getChatGPTUser } from "../../chatgpt-auth";
import { getDb } from "../../../db";
import { playerPreferences } from "../../../db/schema";
import { validReceiveGroups } from "../../../lib/table-tennis/repertoire.mjs";
import { normalizeRubbers } from "../../../lib/table-tennis/rubbers.mjs";
import { readRequest, respond } from "../request";

export const dynamic = "force-dynamic";
const HANDS = new Set(["right", "left"]);
const fields = {
  groups: playerPreferences.groups,
  defaultMyHand: playerPreferences.defaultMyHand,
  defaultRubbers: playerPreferences.defaultRubbers,
  revision: playerPreferences.revision,
};

async function current(account: string) {
  const [row] = await getDb().select(fields).from(playerPreferences).where(eq(playerPreferences.owner, account));
  return {
    account,
    groups: row?.groups ?? [],
    defaultMyHand: row?.defaultMyHand ?? "right",
    defaultRubbers: row?.defaultRubbers && typeof row.defaultRubbers === "object" ? row.defaultRubbers : {},
    revision: row?.revision ?? 0,
  };
}

export async function GET() {
  const user = await getChatGPTUser();
  if (!user) return respond({ error: "登录 ChatGPT 后可同步偏好设置。" }, 401);
  return respond(await current(user.userId));
}

export async function PUT(request: Request) {
  const user = await getChatGPTUser();
  if (!user) return respond({ error: "登录状态已改变，请重新打开设置。" }, 401);
  const data = await readRequest(request);
  if (!data || !Number.isSafeInteger(data.revision) || data.revision < 0)
    return respond({ error: "偏好设置或版本无效。" }, 400);

  const hasGroups = data.groups !== undefined;
  const hasHand = data.defaultMyHand !== undefined;
  const hasRubbers = data.defaultRubbers !== undefined;
  if (!hasGroups && !hasHand && !hasRubbers)
    return respond({ error: "未提供可保存的偏好设置。" }, 400);
  if (hasGroups && !validReceiveGroups(data.groups))
    return respond({ error: "接法选择无效。" }, 400);
  if (hasHand && !HANDS.has(data.defaultMyHand))
    return respond({ error: "默认我方持拍手无效。" }, 400);
  const normalizedRubbers = hasRubbers ? normalizeRubbers(data.defaultRubbers) : undefined;
  if (hasRubbers && !normalizedRubbers)
    return respond({ error: "默认胶皮配置无效。" }, 400);

  const account = user.userId;
  if (data.account !== account) return respond({ error: "账号已切换，请重新选择。" }, 409);
  const existing = await current(account);
  if (data.revision !== existing.revision)
    return respond({ error: "其他设备已更新，已载入最新偏好。请重新确认后保存。", current: existing }, 409);

  const values = {
    groups: hasGroups ? data.groups : existing.groups,
    defaultMyHand: hasHand ? data.defaultMyHand : existing.defaultMyHand,
    defaultRubbers: hasRubbers ? (normalizedRubbers ?? {}) : existing.defaultRubbers,
    revision: data.revision + 1,
  };
  const db = getDb();
  const [row] = data.revision === 0
    ? await db.insert(playerPreferences).values({ ...values, owner: account }).onConflictDoNothing().returning(fields)
    : await db.update(playerPreferences).set(values)
        .where(and(eq(playerPreferences.owner, account), eq(playerPreferences.revision, data.revision))).returning(fields);
  if (row) return respond({ account, ...row });
  return respond({ error: "其他设备已更新，已载入最新偏好。请重新确认后保存。", current: await current(account) }, 409);
}

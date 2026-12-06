import { readRequest, respond } from "../../request";
import { getChatGPTUser } from "../../../chatgpt-auth";
import { getDb } from "../../../../db";
import { importRoutineLibrary } from "../../../../lib/table-tennis/sharing.mjs";

const importIdFormat = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const maxRequestLength = 16_000_000;

async function importPrefix(owner: string, id: string) {
  const key = new TextEncoder().encode(JSON.stringify([owner, id.toLowerCase()]));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", key));
  const hex = Array.from(digest.subarray(0, 12), byte => byte.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

export async function POST(request: Request) {
  const user = await getChatGPTUser();
  if (!user) return respond({ error: "请登录 ChatGPT 后导入套路。" }, 401);
  const owner = user.userId;
  const data = await readRequest(request, maxRequestLength);
  if (!data || typeof data.backup !== "string" || typeof data.importId !== "string" || !importIdFormat.test(data.importId)) {
    return respond({ error: "无法读取套路备份，文件过大或格式有误。" }, 400);
  }

  let items: ReturnType<typeof importRoutineLibrary>;
  try {
    items = importRoutineLibrary(data.backup);
  } catch (problem) {
    return respond({ error: problem instanceof Error ? problem.message : "无法读取套路备份。" }, 400);
  }
  if (!items.length) return respond({ count: 0 });

  const prefix = await importPrefix(owner, data.importId);
  const updatedAt = Date.now();
  const database = getDb().$client;
  const statements: D1PreparedStatement[] = [];
  let chunk: string[] = [];
  let length = 2;
  function addChunk() {
    const rows = "[" + chunk.join(",") + "]";
    statements.push(database.prepare(`
      INSERT INTO routines (id, owner, title, mode, hand, my_hand, steps, category, note, status, revision, updated_at, reviews)
      SELECT json_extract(value, '$.id'), ?, json_extract(value, '$.title'),
        json_extract(value, '$.mode'), json_extract(value, '$.hand'), json_extract(value, '$.myHand'),
        json_extract(value, '$.steps'), json_extract(value, '$.category'), json_extract(value, '$.note'),
        json_extract(value, '$.status'), 1, ?, COALESCE(json_extract(value, '$.reviews'), '[]')
      FROM json_each(?) WHERE 1
      ON CONFLICT(id) DO NOTHING
    `).bind(owner, updatedAt, rows));
    chunk = [];
    length = 2;
  }
  for (const [index, item] of items.entries()) {
    const row = JSON.stringify({ ...item, id: prefix + index.toString(16).padStart(8, "0") });
    // Keep each bound JSON value below D1's size limit, including UTF-8 text.
    if (chunk.length && length + row.length + 1 > 500_000) addChunk();
    chunk.push(row);
    length += row.length + 1;
  }
  addChunk();

  // D1 runs the batch as a transaction. Reusing the import ID makes a retry safe.
  await database.batch(statements);
  return respond({ count: items.length }, 201);
}

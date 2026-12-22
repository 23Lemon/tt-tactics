import { MAX_CATEGORY_LENGTH } from "../../lib/table-tennis/catalog.mjs"

export function normalizeCategoryName(raw) {
  return typeof raw === "string" ? raw.trim() : ""
}

export function validateCategoryName(raw, { allowEmpty = true } = {}) {
  if (typeof raw !== "string") {
    return { ok: false, value: "", error: "分类名称格式无效。" }
  }
  const value = raw.trim()
  if (!allowEmpty && !value) {
    return { ok: false, value: "", error: "请输入分类名称，不能全为空格。" }
  }
  if (value.length > MAX_CATEGORY_LENGTH) {
    return { ok: false, value, error: `分类名称最多 ${MAX_CATEGORY_LENGTH} 个字。` }
  }
  return { ok: true, value, error: "" }
}

export function summarizeCategories(records = []) {
  const byName = new Map()
  let uncategorizedCount = 0
  for (const item of records) {
    const name = normalizeCategoryName(item?.category ?? "")
    if (!name) {
      uncategorizedCount += 1
      continue
    }
    const updatedAt = Number.isFinite(item?.updatedAt) ? item.updatedAt : 0
    const prev = byName.get(name)
    if (prev) {
      prev.count += 1
      if (updatedAt > prev.latestUpdatedAt) prev.latestUpdatedAt = updatedAt
    } else {
      byName.set(name, { name, count: 1, latestUpdatedAt: updatedAt })
    }
  }
  const items = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name, "zh"))
  const recent = [...byName.values()]
    .sort((a, b) => (b.latestUpdatedAt - a.latestUpdatedAt) || a.name.localeCompare(b.name, "zh"))
    .slice(0, 6)
  return {
    items,
    recent,
    uncategorizedCount,
    totalCount: records.length,
  }
}

export function filterCategories(items = [], query = "") {
  const needle = normalizeCategoryName(query).toLocaleLowerCase()
  if (!needle) return items
  return items.filter(item => item.name.toLocaleLowerCase().includes(needle))
}

export function categoryImpact(records = [], sourceName = "", targetName = "") {
  const from = normalizeCategoryName(sourceName)
  const to = normalizeCategoryName(targetName)
  const affected = records.filter(item => normalizeCategoryName(item?.category ?? "") === from)
  const existingTargetCount = to && to !== from
    ? records.filter(item => normalizeCategoryName(item?.category ?? "") === to).length
    : 0
  return {
    affected,
    affectedCount: affected.length,
    existingTargetCount,
    willMerge: existingTargetCount > 0,
  }
}

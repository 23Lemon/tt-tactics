# 独立站后端服务（`server/`）

本目录承载独立自托管站的 Node.js（ESM）后端服务，采用独立依赖与锁文件，与仓库根目录依赖、GitHub Pages 与 ChatGPT Site 保持隔离。

完整技术方案与八批串行演进计划见：

- [../BACKEND-PLAN.md](../BACKEND-PLAN.md)
- [../BACKEND-ROADMAP.md](../BACKEND-ROADMAP.md)
- [../DEPLOYMENT.md](../DEPLOYMENT.md)

## 当前范围（第 2 批：核心业务数据同步与 SQLite WAL + Drizzle）

- ESM Node 服务（`hono` + `@hono/node-server`），仅允许绑定本机回环地址（默认 `127.0.0.1:3001`）。
- 持久化存储采用 `better-sqlite3`（开启 `WAL`、`busy_timeout`、`synchronous = NORMAL`、`foreign_keys = ON`）+ `drizzle-orm` 同步查询与可重复运行时迁移（`drizzle/`）。
- 健康与未知路由：
  - `GET /api/health` 返回最小状态 `{"status":"ok"}`（`Cache-Control: no-store`）。
  - 未知与未实现路径（含尚未进入第 3/7 批的认证与管理路由）统一返回 `404`。
- **安全门禁（第 2 批未接入真实认证）**：
  - 默认运行态下所有业务路由（`/api/routines`、`/api/routines/import`、`/api/preferences`）统一拒绝并返回 `401`（`Cache-Control: private, no-store`），不泄露任何用户数据。
  - **严禁任何 HTTP Header 或环境变量测试后门**；自动化测试仅通过 `createApp({ db, getAuthenticatedUser })` 构造注入服务端可信身份。
- 业务同步接口（保持 ChatGPT Site 接口语义，全链路复用 `lib/table-tennis/*.mjs` 校验，分块有上限读取 UTF-8 JSON 请求体，全局迭代拒绝客户端传入 `owner` / `ownerId` / `userId` 等归属字段，含嵌套对象与备份 JSON 字符串）：
  - `GET /api/routines`、`POST /api/routines`、`PUT /api/routines`：套路读写（含笔记、分类、多线路 `alternatives`、续板、胶皮），`revision` 乐观锁冲突返回 `409` 不覆盖；同账号同 `id` 重复 `POST` 幂等返回。
  - `PATCH /api/routines`：支持原子批量分类（`action: "categories"`）、实战复盘追加（按 `round.id` 幂等去重）、实战小结更新及末板回球率更新（过期状态返回 `409`）。
  - `DELETE /api/routines`：强制双版本核对（套路 `revision` + 64 位 SHA-256 复盘摘要 `reviewRevision`，含空复盘），缺失或格式非法返回 `400`，版本或摘要不一致返回 `409`。
  - `POST /api/routines/import`：服务端校验 v1–v7 整库备份，单事务原子导入（主键冲突或异常整体回滚，不静默跳过），按账号绑定 `importId` 与校验后内容摘要去重（相同内容重试返回 `200`，同 `importId` 不同内容返回 `409`）。
  - `GET /api/preferences`、`PUT /api/preferences`：接法偏好、默认持拍手（`defaultMyHand` / `defaultHand`）与默认胶皮（`defaultRubbers`）读写与 `revision` / `account` 冲突保护（`409`）。
- 本批**尚未引入** Better Auth 真实认证（第 3 批）、独立站前端与离线队列（第 4–5 批）、回收站/注销（第 6 批）、私有管理页（第 7 批）或 Docker 编排（第 8 批）。

## 本地运行与测试

要求 Node.js `>= 22.13.0`。在 `server/` 目录内独立安装与运行，不触碰仓库根目录依赖：

```sh
cd server
npm ci
npm test
npm start
```

### 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | 仅允许回环地址（`127.0.0.1`、`::1`、`localhost`），传入非回环地址将直接拒绝启动 |
| `PORT` | `3001` | 监听端口（`0`–`65535`，测试可传 `0` 分配临时端口） |
| `DB_PATH` | `server/data/tt-tactics.sqlite` | SQLite 持久化文件路径（要求文件路径以支持 WAL 持久化） |
| `DB_BUSY_TIMEOUT_MS` | `5000` | SQLite `busy_timeout` 锁等待毫秒数（`100`–`60000`） |

## 目录结构

- `drizzle/`：Drizzle SQLite 迁移文件与 `_journal.json`。
- `src/config.mjs`：回环监听地址、端口、数据库路径与 `busy_timeout` 校验。
- `src/db/schema.mjs`：Drizzle 表结构定义（`routines`、`player_preferences`、`routine_imports`）。
- `src/db/client.mjs`：`better-sqlite3` WAL 打开、pragma 设置与 Drizzle 运行时可重复迁移。
- `src/contracts.mjs`：复用 `lib/table-tennis/*.mjs` 的服务端共享校验契约、迭代式归属字段拦截、同步 `reviewRevision` 与导入内容摘要计算。
- `src/sync-store.mjs`：基于 Drizzle + `BEGIN IMMEDIATE` 同步事务的业务数据读写层。
- `src/app.mjs`：Hono 应用实例（健康检查、默认拒绝门禁、核心同步路由、404 与最小 500 兜底）。
- `src/index.mjs`：`@hono/node-server` 启动入口、数据库连接管理与优雅退出。
- `test/server.test.mjs`：配置校验、健康检查、默认运行态 401 门禁（含伪造 Header 拦截）、未知路由 404 与真实回环 HTTP 测试。
- `test/contracts.test.mjs`：套路、复盘、偏好/胶皮、递归客户端 `owner` 拒绝、同步 `reviewRevision` 一致性与 v1–v7 备份校验测试。
- `test/sync.test.mjs`：WAL/`busy_timeout`/可重复迁移/持久重开、跨账号隔离、409 冲突不覆盖、原子批量分类、`round.id` 去重、小结/末板率更新、双版本删除、偏好与默认持拍手/胶皮、以及 v1–v7 导入去重与事务失败回滚测试。

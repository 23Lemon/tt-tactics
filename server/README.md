# 独立站后端服务（`server/`）

本目录承载独立自托管站的 Node.js（ESM）后端服务，采用独立依赖与锁文件，与仓库根目录依赖、GitHub Pages 与 ChatGPT Site 保持隔离。

完整技术方案与八批串行演进计划见：

- [../BACKEND-PLAN.md](../BACKEND-PLAN.md)
- [../BACKEND-ROADMAP.md](../BACKEND-ROADMAP.md)
- [../DEPLOYMENT.md](../DEPLOYMENT.md)

## 当前范围（第 1 批）

- 最小可运行 ESM 服务（`hono` + `@hono/node-server`），仅允许绑定本机回环地址（默认 `127.0.0.1:3001`）。
- 仅暴露 `GET /api/health`（返回最小状态 `{"status":"ok"}`，附带 `Cache-Control: no-store`）。
- 其余路径与未实现业务路由统一返回 `404`。
- `src/contracts.mjs` 直接复用 `../lib/table-tennis/` 中的纯 `.mjs` 校验函数（`validateSteps`、`validateRoundReview`、`validReceiveGroups`、`normalizeRubbers`、`importRoutine` / `importRoutineLibrary` / `inspectRoutineImport`），并在契约层拒绝客户端传入 `owner` / `ownerId` / `userId`。
- 本批**尚未引入**数据库驱动、Drizzle ORM（第 2 批）、Better Auth（第 3 批）或 Docker 编排（第 8 批）。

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

## 目录结构

- `src/config.mjs`：回环监听地址与端口解析校验。
- `src/app.mjs`：Hono 应用实例（健康检查、404 与最小 500 兜底）。
- `src/index.mjs`：`@hono/node-server` 启动入口与优雅退出。
- `src/contracts.mjs`：复用 `lib/table-tennis/*.mjs` 的服务端共享校验契约。
- `test/server.test.mjs`：健康检查、回环限制、无业务路由 404 与真实本地 HTTP 测试。
- `test/contracts.test.mjs`：套路、复盘、偏好/胶皮、客户端 `owner` 拒绝与备份校验的正反例真实测试（备份校验复用支持 v1–v7 的共享解析器，并以旧版 `v1` 与当前版导出格式作为代表样本）。

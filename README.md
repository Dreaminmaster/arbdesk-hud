# ArbDesk HUD

实盘加密套利引擎 ArbDesk 的自主可视化控制台。页面为简体中文游戏 HUD 风格，浏览器每 3 秒拉取一次，也可走 SSE。引擎把脱敏遥测推到本服务后，无需再消耗 AI token。

## 本地运行

```bash
npm install
npm start
```

打开 `http://127.0.0.1:3000`。尚未收到实盘推送时，界面处于 **模拟预览 / Demo**。

## 遥测推送

```bash
curl -X POST http://127.0.0.1:3000/api/telemetry \
  -H "Content-Type: application/json" \
  --data-binary @fixtures/live-okx-status.json
```

若设置了环境变量 `TELEMETRY_WRITE_TOKEN`，请求需带：

- `Authorization: Bearer <token>`
- 或 `X-Telemetry-Token: <token>`
- 或查询参数 `?token=<token>`

未设置该变量时，写入接口对测试开放。

## 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `POST` | `/api/telemetry` | 接收 ArbDesk 快照，合并操作历史与权益曲线 |
| `GET` | `/api/live` | 最新快照、合并后的操作历史、PnL 序列、同步新鲜度 |
| `GET` | `/api/stream` | SSE 实时推送，与 `/api/live` 同结构 |
| `GET` | `/api/health` | 健康检查 |

操作历史按 `id` 去重，至少保留最近 300 笔。权益序列至少保留 1000 个点。本地默认 SQLite；存在 `DATABASE_URL` 时改用 Postgres；否则若设置了 `BLOB_READ_WRITE_TOKEN` 则使用 Vercel Blob（`arbdesk-hud/state.json`）。

## 托管

`package.json` 的 `start` 读取 `PORT`。`cursor-app.json` 声明托管 Postgres，表结构见 `migrations/001_init.sql`，进程启动时也会自动建表。

Vercel 部署时导出根目录 `index.js` 中的 Express 应用。持久化优先 `DATABASE_URL`（Postgres），否则 `BLOB_READ_WRITE_TOKEN`（Vercel Blob）。Blob 存储同时兼容 public 与 private store。

实盘新鲜度默认 20 分钟（`LIVE_STALE_MS=1200000`），以便 10–15 分钟一次的心跳保持「实盘运行中」。

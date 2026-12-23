# ArbDesk Desktop

macOS Apple Silicon 桌面工作台。代码与打包脚本全部位于 `desktop/`，与仓库根目录的 Vercel HUD 隔离。

## 开发

```bash
cd desktop/engine && npm install
cd .. && npm install
npm test
npm start
```

数据目录：`~/Library/Application Support/ArbDesk`，可用 `ARBDESK_DATA_DIR` 覆盖。

引擎目录按优先级解析，无需重新打包 `.dmg` 即可替换 bypass/proxy/exchange/strategy 模块，或接入同一 HTTP/status 约定的后续引擎：

1. `ARBDESK_ENGINE_DIR`（已设置且目录存在）
2. `~/Library/Application Support/ArbDesk/engine`（含 `runtime.json` 或 `server.mjs`）
3. 应用内打包的 `engine/`

覆盖目录可只放改过的 `.mjs`；若缺少 `node_modules`，启动时会链接到打包引擎的依赖。也可用 `runtime.json` 指定自定义 `command`/`args`（例如未来的 Python 策略进程）。

## 打包

```bash
cd desktop
CSC_IDENTITY_AUTO_DISCOVERY=false npm run dist
```

产物：`desktop/dist/ArbDesk-arm64.dmg`。

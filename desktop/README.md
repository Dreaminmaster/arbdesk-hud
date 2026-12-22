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

## 打包

```bash
cd desktop
CSC_IDENTITY_AUTO_DISCOVERY=false npm run dist
```

产物：`desktop/dist/ArbDesk-arm64.dmg`。

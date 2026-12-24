# ArbDesk：产品路线图、架构、实时进度与零上下文交接指南

本文是 `Dreaminmaster/arbdesk-hud` 的唯一入口文档。新工程师或 AI 助手只读本文件，即可理解产品目标、核对当前进度、定位代码、跑通测试，并按优先级把剩余工作做完。

核对基线：`main` @ `743c0fb7`（PR #17）之后的 Smart Capital Allocator 工作分支，进度快照日期 **2026-12-25**。路径、HTTP 接口、IPC 通道、测试命令均按当前仓库源码核对。

---

## 1. 项目定位与核心原则（Vision & Non-Negotiables）

ArbDesk 是面向真实资金的本地加密交易工作台。盈利优先，用户可独立操作。桌面端在本机跑引擎与界面；根目录另有一套只读遥测 HUD，部署在 Vercel。

### 1.1 盈利导向与用户为核心

- 默认目标是可执行、可核算、可风控的交易，而不是演示页面。
- 用户不依赖 AI 助手也能：切换策略、按磁带分仓、调参、导入/导出/自建策略、查看盈亏与持仓。
- 首次启动不需要 API Key。默认 `paper` 模式读取 OKX 公开行情。
- **双端一等公民，Windows 不可放弃**：
  - macOS Apple Silicon：`arm64` DMG（`ArbDesk-arm64.dmg`）
  - Windows x64：便携版 `ArbDesk-Portable-x64.exe` + NSIS 安装包 `ArbDesk-Setup-x64.exe`
- 发给朋友应能零门槛打开：下载 Release 包即可运行，引擎依赖（含 `ccxt`）已打进安装包。

### 1.2 策略磁带（Strategy Cartridge）架构

策略与底层引擎解耦：

- 每张磁带是标准化 JSON，落在本机 `<dataDir>/strategies/<id>.json`。
- 可选自定义插件：同目录相对路径 `./xxx.mjs`，必须 `export async function evaluate(ctx)`。
- 用户可独立切换、启停、调参、按 `strategyId` 分仓（固定 `allocationUsd` 或按净值 `allocationPct`）并独立核算权益/成交。
- Smart Capital Allocator 按账户净值、安全缓冲、闲置资金调度和回撤降仓计算每张磁带的 `effectiveAllocationUsd`。
- 出厂三张磁带首次启动自动写入；已存在的用户文件不会被覆盖。

### 1.3 断网 / 合盖 / 关机风控生存预案

电脑关机后，本地进程无法继续开平仓。当前已落地的生存能力：

- 实盘开仓走 OKX 原生条件止损：`POST /api/v5/trade/order-algo`，入场单可带 `attachAlgoOrds`。
- 启动（`boot`）、行情重连、系统唤醒（Electron `powerMonitor` 的 `resume` / `unlock-screen`）、以及手动 `POST /api/recover`，都会做持仓与保护单对账，缺止损则补挂。
- 因此：**关机后已有仓位仍有交易所侧止损，不会裸奔**。关机期间持续开平仓/调仓需要另外部署 24/7 执行节点（见第 2 节 P1，待负责人决策）。

### 1.4 目录隔离与安全红线

| 区域 | 职责 |
| --- | --- |
| 仓库根目录 | Vercel HUD：`server/`、`public/`、`index.js`。`.vercelignore` 排除 `desktop/` 与 `.github/`。 |
| `desktop/` | 桌面工作台全部代码、引擎、UI、测试、打包脚本。禁止把桌面引擎逻辑写回根目录。 |

本仓库是**公开仓库**。严禁提交：

- 任何 OKX / 其他交易所的 API Key、Secret、Passphrase
- `credentials.bin`、`vault.key`
- `arbdesk.sqlite` 及 WAL/SHM
- 真实账户账本、本机 `runtime.json`、策略运行时账本 `strategies/.runtime/`
- `.env`（仅允许 `.env.example`）

这些文件应只存在于用户本机数据目录。根目录 `.gitignore` 已忽略 `*.sqlite*`、`.env`、`desktop/dist/`，但 **没有** 单独列出 `credentials.bin` / `vault.key`。一旦这些文件被拷进仓库工作树，必须立刻移出，不得 `git add`。

---

## 2. 整体进度总览（Current Progress — 截至 2026-12-25）

状态约定：**已完成** = 已合并 `main` 且（如适用）已发版；**进行中** = 线上/本机仍在跑验证；**待推进** = 尚未完成。

### 2.1 状态表

| 事项 | 状态 | 证据 |
| --- | --- | --- |
| 双端打包与 CI/CD | 已完成 | `.github/workflows/build-mac-dmg.yml`；Release `desktop-latest`；Build #12 = `0e0c1b76` |
| Hyperliquid/OKX 风格暗黑终端 UI | 已完成 | PR #14 `5a140f89`；`desktop/ui/` |
| 纯 Node.js v2 盈利引擎接入桌面 | 已完成 | PR #13 `46139685`；`desktop/engine/lib/v2-*.mjs` |
| 策略磁带后端 + OKX 原生止损/对账 | 已完成 | PR #15 `2a00a617` |
| 策略磁带机 UI + 受控 Electron IPC | 已完成 | PR #16 `0e0c1b76` |
| Smart Capital Allocator（按净值分仓 / 闲置调度 / 回撤降仓 / 最小名义保护） | 进行中 | 本分支已实现：`desktop/engine/lib/allocator.mjs`；`desktop/test/allocator.test.mjs` |
| v2 策略 5 天真实行情模拟盘 | 进行中 | 见 2.3；目标验收 **2026-12-28 晚（AEDT）** |
| P0 实盘资金切换 | 待推进 | 等模拟盘验收或负责人决定小资金提前试跑 |
| P1 Windows 实机人工验收 | 待推进 | CI 已打包并冒烟，缺真实 Windows 桌面点击验收 |
| P1 24/7 云端执行器 | 待决策 | 关机保护已有；关机期间持续交易尚未做 |
| P2 UI/策略生态打磨 | 待推进 | 见 2.4 |

### 2.2 已完成并合并到 `main`（PR #9 ~ PR #17）与当前 Allocator 工作

Release [`desktop-latest`](https://github.com/Dreaminmaster/arbdesk-hud/releases/tag/desktop-latest) 已发布双端包：

- `ArbDesk-arm64.dmg`
- `ArbDesk-Portable-x64.exe`
- `ArbDesk-Setup-x64.exe`

最新成功流水线：**Build #12**，commit `0e0c1b76`，workflow `Build desktop apps`，结论 `success`（2026-12-23）。

#### 双端打包与 CI/CD

- 工作流：`.github/workflows/build-mac-dmg.yml`
- 触发：`push` 到 `main` 且改动 `desktop/**` 或该 workflow；或 `workflow_dispatch`（可选 macOS runner，默认 `macos-26-intel`）
- macOS job：`macos-26-intel`（可改），Node 24，`npm test` 后 `npm run dist` → `ArbDesk-arm64.dmg`
- Windows job：`windows-latest`，Node 24，`npm test` 后 `npm run dist:win` → 两个 `.exe`
- `release` job 下载产物并覆盖上传到 tag `desktop-latest`（tag `desktop-v*` 则发对应版本）

#### 专业暗黑终端 UI

- macOS：`titleBarStyle: 'hiddenInset'`，`trafficLightPosition: {x:14,y:16}`，给红绿灯留安全区
- K 线：TradingView Lightweight Charts（`desktop/ui/vendor/lightweight-charts.standalone.production.js`，`desktop/ui/charts.js`）
- 持仓开仓线：`createPriceLine`，标题 `入场`
- PnL：红绿分色 `BaselineSeries`（基准 0）
- 盘口：asks 在上、spread 居中、bids 在下（`desktop/ui/app.js` 的 ladder）
- 持仓与行情、交易对切换联动

#### 纯 Node.js v2 盈利引擎

接入 `desktop/engine/lib/v2-strategies.mjs` + `v2-paper-engine.mjs` + `v2-paper-runtime.mjs`：

- **Sleeve C**：4H、6 对 OLS 统计套利  
  `ETH/BTC`、`SOL/ETH`、`ARB/OP`、`LTC/BCH`、`AAVE/UNI`、`AVAX/NEAR`  
  默认 `z_entry=2.0`，`lookback_bars=180`
- **Sleeve B**：1D 波动率目标趋势，17 个 OKX `*-USDT-SWAP`，Donchian 20 日突破 + ATR(14)×3.0 追踪止损，目标组合波动 12.5%
- 模拟成交：实时 bid/ask + Taker `0.0005`（0.05%）+ 资金费率模型
- 零密钥：只访问 OKX 公开接口 `/api/v5/public/*`、`/api/v5/market/*`
- 状态落盘：`<dataDir>/v2-paper/paper-state.json`、`paper-status.json`
- 轮询间隔：`V2PaperRuntime` 默认 `15000` ms

#### 策略磁带后端（PR #15，`2a00a617`）

- 三张出厂磁带自动初始化到 `<dataDir>/strategies/`：
  - `v1-funding-arb`（`kind: funding-arb`，默认分仓 45 USD）
  - `v2-stat-arb-6pair`（`kind: stat-arb`，默认 `paper`，500 USD）
  - `v2-trend-1d`（`kind: trend-1d`，默认 `paper`，500 USD）
- 自定义 `.mjs` 插件、`strategyId` 独立分仓账本（`<dataDir>/strategies/.runtime/<id>.json`）
- HTTP：`/api/strategies*`（见第 5 节）
- `GET /api/state` 在 `paper` 与 `live` 下都返回 `cartridges` 与 `v2`（`desktop/test/strategies-api.test.mjs` 覆盖）
- OKX 原生条件止损 + 启动/重连/手动 recover 对账

#### 策略磁带机 UI 与受控 Electron IPC（PR #16，`0e0c1b76`）

- 界面页签「策略磁带」：切换、分仓、启停、调参、导入/导出、克隆、重置、删除
- IPC（preload 暴露为 `window.arbdesk`，不暴露原始 `fs`）：
  - `openStrategiesDir`
  - `pickStrategyFile`
  - `exportStrategyFile`

#### Smart Capital Allocator

实现：`desktop/engine/lib/allocator.mjs`，由 `cartridge-runtime.mjs` 在每轮评估前计算组合配额。

- 旧磁带缺省 `allocationMode` 时按 `"fixed"` 加载，`schemaVersion` 仍为 `1`
- `allocationMode: "percent"` 时用 `allocationPct`（0–100）乘以可分配净值
- 默认保留 `reserveBufferPct=5` 作为手续费与维持保证金缓冲
- 固定金额 + 百分比合计超过可分配净值时按比例归一，避免超额占用保证金
- `idleCapitalSharing` 默认开启：仅在启用的 `percent` 磁带之间调度闲置预算。`fixed` 磁带（如 `v1-funding-arb`）的 `allocationUsd` 是硬上限，不会借入百分比磁带的闲置资金。若所有 `percent` 磁带都闲置，各自保留基础 `effectiveAllocationUsd`，不会掉到 `$0`。借出闲置预算不计为交易亏损
- `drawdownThrottle` 默认开启：回撤达到 `maxDrawdownPct` 的 50% 后，风险乘数从 `1.0x` 平滑降到 `0.5x`；触及 100% 时目标仓位归零
- 账户净值：`live` 用 OKX 统一账户可用 USDT + 实盘敞口；`paper`/`demo` 用模拟盘权益
- 工作台顶部 KPI 与底部持仓表在 `live` 模式展示真实 OKX 可用余额、实盘敞口、实盘净盈亏和 `state.positions`（外加实盘磁带持仓）；仅 `paper` 模式回退到 `state.v2` 模拟盘数字
- 最小名义保护：目标名义落在最小合约名义的 50%–100% 且加到 1 张最小合约仍不超过风险上限时向上取整；否则写入 `runtime.skippedMinNotional`
- 组合设置落盘 `<dataDir>/strategies/.allocator.json`，可用 `POST /api/strategies/allocator` 热更新

更早的基础能力（PR #1 ~ #8）包括：Vercel HUD、Blob 并发修复、macOS DMG、热替换引擎目录。PR #11 关闭未合并；Release 仓库查找修复以 PR #12 合并。

### 2.3 正在运行验证中

**v2 策略 5 天真实行情模拟盘验证**

| 项 | 值 |
| --- | --- |
| 启动 | `2026-12-23 12:13 AEDT` |
| 密钥 | 零实盘密钥 |
| 数据 | OKX 实时公开盘口与 4H/1D K 线；真实价差；0.05% Taker；资金费率模型 |
| 快照 | 截至 `2026-12-25 03:51 AEDT`：连续稳定 **39.6 小时**，**320 个周期**，**0 运行报错**，实时半价差中位数 **0.625 bps** |
| 开仓 | 暂未触发。Sleeve C z-score 最高 **1.75**，阈值 **2.0** |
| 目标验收 | **2026-12-28 晚（AEDT）** |

接手后不要把上述数字当成永远有效。用本机数据目录复核：

1. 读 `<dataDir>/v2-paper/paper-status.json`：`updatedUtc`、`sleeves.C.pairs` 的 `z`、`liveSpreadsBps.medianHalfSpreadBps`、`clientStats.errors`
2. 读 `<dataDir>/logs/engine.log`
3. 引擎起来后看 `GET /api/state` 的 `v2.lastError`、`v2.ready`、`v2.pairs`

未满 5 天或出现运行报错，不得把 v2 磁带切到 `live`，除非负责人书面决定小资金提前试跑。

### 2.4 尚未完成 / 待推进（Exact Remaining Work）

#### P0 — v2 策略实盘资金切换

等 5 天模拟盘验收（2026-12-28 晚 AEDT），或负责人决定小资金提前试跑之后：

1. 确认模拟盘无运行报错、行情与半价差正常、风控参数未被误改。
2. 在桌面端接入真实 OKX API（只存在本机，禁止写入仓库）。
3. 将 `v2-stat-arb-6pair` 与/或 `v2-trend-1d` 的磁带 `mode` 从 `paper` 改为 `live`，并保证全局引擎也是 `live`（代码要求 `cart.mode === 'live' && getEngineMode() === 'live'` 才走 `liveFill`）。
4. 核对首笔真实开仓是否带上 OKX 条件止损（`order-algo` / `attachAlgoOrds`）。
5. 重启应用，确认 `boot` 对账日志：持仓被交易所真相接管、缺失止损被补挂、无重复开仓。

**Done Definition：** 至少一张 v2 磁带在 `live` 下完成一笔真实开仓；OKX 侧能查到对应 conditional algo；重启后 `/api/recover` 或启动对账日志显示保护单仍在；仓库与日志中无密钥。

#### P1 — Windows 实机人工验收

当前 Windows `.exe` 已通过 GitHub `windows-latest` 打包与 `npm test` 冒烟。仍需在真实 Windows 桌面验证：

- NSIS 安装与卸载后数据目录保留（`deleteAppDataOnUninstall: false`）
- Portable 直接双击启动
- 首次启动（无 Key，公开行情）
- 磁带导入/导出（系统文件对话框）
- 高 DPI 布局
- 常见杀软是否误报

**Done Definition：** 在至少一台真实 Windows x64 机器上，Portable 与 Setup 都能完成上述清单，问题已记录或已修。

#### P1 — 断网/关机 24/7 云端执行器方案（待负责人决策）

当前已具备：交易所原生条件止损 + 重启对账。电脑关机期间**不会继续开平仓与调仓**。

若需要 24/7 交易，需负责人决定是否部署云端执行节点，桌面端退化为远程控制台。未决策前不要擅自上云，也不要把 API Key 放到任何公共环境。

**Done Definition：** 负责人书面选择「维持本机 + 交易所止损」或「上 24/7 节点」。若选后者，另开设计文档与密钥托管方案后再写代码。

#### P2 — UI/体验细节与策略生态

例如：增加官方示例磁带模板、多交易所适配器、自动更新提示。自定义磁带上的重复「自定义」标签已在 Smart Allocator UI 中去掉。不阻塞 P0/P1。

**Done Definition：** 每项单独开 PR，有对应测试或手工验收记录，不回归 `cd desktop && npm test`。

---

## 3. 完整分阶段规划（Full Roadmap: Phase 1 → Phase 5）

### Phase 1 — 远程遥测 HUD

- **目标：** 引擎把脱敏快照推到网页，浏览器查看实盘，不再消耗 AI token。
- **交付物：** 根目录 Express HUD；`POST /api/telemetry`、`GET /api/live`、`GET /api/stream`、`GET /api/health`；Vercel + Blob/Postgres。
- **验收：** `npm start` 后打开 `http://127.0.0.1:3000`；推送 `fixtures/live-okx-status.json` 后页面从 Demo 切到实盘快照。
- **状态：** 已完成（PR #1 ~ #3）。

### Phase 2 — 隔离的 macOS 桌面端

- **目标：** Apple Silicon 本地工作台，代码全部在 `desktop/`。
- **交付物：** Electron 壳、本机引擎、DMG CI、热替换引擎目录（`ARBDESK_ENGINE_DIR` 或数据目录下 `engine/`）。
- **验收：** 产出 `ArbDesk-arm64.dmg`；无 Key 可看公开行情。
- **状态：** 已完成（PR #4 ~ #8）。

### Phase 3 — 双端交易终端 + v2 模拟引擎

- **目标：** Windows 成为一等公民；UI 达到交易所终端水准；v2 以零密钥模拟盘接入。
- **交付物：** Windows Portable + NSIS；暗黑终端 UI 与 Lightweight Charts；Sleeve C + Sleeve B 模拟引擎。
- **验收：** CI 产出三个安装包；`cd desktop && npm test` 在 macOS 与 Windows runner 通过；模拟盘读取 OKX 公开行情。
- **状态：** 代码与 CI 已完成（PR #9 ~ #14）。Windows **实机**验收仍属 P1。

### Phase 4 — 策略磁带、原生止损、磁带机 UI

- **目标：** 策略可插拔、可分仓、可脱离 AI 独立运营；关机后仓位仍有交易所止损。
- **交付物：** JSON 磁带 + `.mjs` 插件；`/api/strategies*`；OKX `order-algo` 与对账；策略磁带页与受控 IPC。
- **验收：** 出厂三张磁带自动落地；`GET /api/state` 在 live/paper 均含 `cartridges` 与 `v2`；自定义 `evaluate(ctx)` 分仓隔离；导入导出不暴露 `fs`。
- **状态：** 已完成（PR #15 ~ #16）。

### Phase 5 — 实盘切换、实机验收、可选 24/7、生态

- **目标：** 在风控前提下把已验证的 v2 磁带切到小资金实盘；Windows 真人验收；决定是否上云端执行器；再打磨体验。
- **交付物：** P0 实盘切换记录；P1 Windows 验收记录；P1 云端方案决策；P2 体验与策略模板。
- **验收：** 见第 2.4 节各条 Done Definition。模拟盘目标验收日 **2026-12-28 晚（AEDT）**。
- **状态：** 未完成。按 P0 → P1 → P2 推进。

---

## 4. 仓库架构与核心模块地图（Architecture & File Map）

### 4.1 目录树（与当前仓库一致）

```
arbdesk-hud/
├── README.md                          # 本交接文档
├── package.json                       # HUD：npm start / npm test；Node >=22.13.0
├── index.js                           # Vercel Express 入口
├── cursor-app.json                    # 托管 Postgres 声明
├── .env.example                       # HUD 可选环境变量模板（无密钥）
├── .vercelignore                      # 排除 desktop/ 与 .github/
├── server/                            # HUD 服务：index.js / store.js / demo.js / util.js
├── public/                            # HUD 前端
├── fixtures/live-okx-status.json      # HUD 遥测样例
├── migrations/001_init.sql
├── scripts/                           # HUD：blob-concurrency.js、smoke.js
├── .github/workflows/build-mac-dmg.yml
└── desktop/                           # 桌面端（与 HUD 隔离）
    ├── package.json                   # Electron 45；Node >=22.15.0
    ├── README.md                      # 桌面端简短说明（细节以根 README 为准）
    ├── electron/
    │   ├── main.mjs                   # 窗口、引擎子进程、凭证、IPC、唤醒 recover
    │   ├── preload.cjs                # window.arbdeskDesktop + window.arbdesk
    │   └── engine-runtime.mjs         # 引擎目录解析与启动
    ├── engine/
    │   ├── server.mjs                 # 本机 HTTP 引擎入口，默认端口 17876
    │   ├── run-live-okx.mjs           # 实盘启动辅助脚本
    │   ├── push-telemetry.mjs
    │   ├── 本地接口.md                 # 旧版本机接口说明（磁带接口以本文第 5 节为准）
    │   ├── package.json               # ccxt / decimal.js / proxy agents
    │   └── lib/
    │       ├── service.mjs            # HTTP 路由、会话、磁带与 v2 装配
    │       ├── engine.mjs             # v1 引擎循环、recover、kill switch
    │       ├── cartridges.mjs         # 磁带校验、出厂种子、导入导出、Allocator 设置
    │       ├── allocator.mjs          # 净值分仓、闲置调度、回撤降仓
    │       ├── cartridge-runtime.mjs  # 分仓账本、evaluate、live/paper 成交、最小名义保护
    │       ├── v2-strategies.mjs      # Sleeve C / B 数学
    │       ├── v2-paper-engine.mjs    # 零密钥 OKX 公开行情模拟
    │       ├── v2-paper-runtime.mjs   # 模拟盘循环与 HUD 状态
    │       ├── v2-okx-protection.mjs  # order-algo 载荷与对账算法
    │       ├── live-protection.mjs    # 实盘止损会话
    │       ├── okx-live-client.mjs    # OKX 私有接口封装
    │       ├── paths.mjs              # 数据目录 / sqlite / strategies
    │       ├── vault.mjs              # vault.key + AES-256-GCM
    │       ├── desktop.mjs            # 代理、遥测、runtime.json
    │       └── …                      # feed/ledger/orders/executor 等 v1 模块
    ├── ui/                            # 桌面 UI：index.html / app.js / charts.js / styles.css
    ├── test/                          # node:test
    │   ├── cartridges.test.mjs
    │   ├── cartridge-runtime.test.mjs
    │   ├── allocator.test.mjs
    │   ├── strategies-api.test.mjs
    │   ├── live-protection.test.mjs
    │   └── strategy-deck.test.mjs
    └── scripts/                       # smoke.mjs、build-dmg.mjs、build-win.mjs、vendor-charts.mjs
```

### 4.2 运行时关系

```
Electron main.mjs
  ├─ spawn 引擎（默认 Electron 当 Node 跑 server.mjs）
  ├─ 加载 http://127.0.0.1:<port>（开发/打包后由引擎提供 UI）
  └─ IPC：数据目录、凭证、策略文件对话框

引擎 server.mjs  →  Desk (service.mjs)
  ├─ v1 Engine：demo / paper / live 套利循环
  ├─ V2PaperRuntime：公开行情模拟盘（live 模式下仍保持 v2 信号）
  ├─ CartridgeManager + CartridgeRuntime：磁带与分仓
  └─ LiveProtectionSession：OKX 条件止损与对账
```

引擎目录解析优先级（`desktop/electron/engine-runtime.mjs`）：

1. 环境变量 `ARBDESK_ENGINE_DIR`（已设置且目录存在）
2. `<dataDir>/engine`（含 `runtime.json` 或 `server.mjs`）
3. 应用内打包的 `engine/`

数据目录下的 `engine/runtime.json` 可改写启动 `command` / `args`。这与数据目录根上的 `runtime.json`（引擎写入的 url/port/pid）不是同一个文件。

### 4.3 用户本地运行时数据目录

由 `desktop/engine/lib/paths.mjs` 与 `desktop/electron/main.mjs` 解析。可用 `ARBDESK_DATA_DIR` 覆盖。

| 平台 | 默认路径 |
| --- | --- |
| macOS | `~/Library/Application Support/ArbDesk` |
| Windows | `%APPDATA%\ArbDesk` |
| 其他 | `~/.arbdesk` |

目录内容（均不得进入 git）：

| 路径 | 含义 |
| --- | --- |
| `credentials.bin` | Electron `safeStorage` 加密后的交易所凭证 |
| `vault.key` | 引擎本地 32 字节密钥，用于封装 SQLite 中的 vault |
| `arbdesk.sqlite` | 账本、偏好、可选 vault 密文 |
| `runtime.json` | 当前引擎 `url` / `port` / `pid` / `dataDir` / `sqlitePath` / `startedAt` |
| `logs/engine.log` | 引擎日志 |
| `strategies/*.json` | 策略磁带 |
| `strategies/*.mjs` | 自定义插件 |
| `strategies/.allocator.json` | 组合级 Smart Allocator 设置 |
| `strategies/.runtime/<id>.json` | 按 `strategyId` 隔离的分仓账本 |
| `v2-paper/paper-state.json` | v2 模拟盘内部状态 |
| `v2-paper/paper-status.json` | v2 HUD 状态（含半价差、z-score） |
| `engine/` | 可选的热替换引擎目录 |

---

## 5. 策略磁带（Strategy Cartridge）规范与 API 速查

### 5.1 JSON 磁带字段

实现：`desktop/engine/lib/cartridges.mjs`。`schemaVersion` 必须为 `1`。

| 字段 | 规则 |
| --- | --- |
| `schemaVersion` | `1` |
| `id` | `^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$`，且等于文件名去掉 `.json` |
| `name` | 非空，最长 80 |
| `version` | 默认 `1.0.0`，最长 32 |
| `kind` | `funding-arb` \| `stat-arb` \| `trend-1d` \| `custom` |
| `builtin` | 出厂为 `true`；导入后强制 `false` |
| `entry` | `null`，或 `strategies/` 内相对路径 `./xxx.mjs` |
| `description` | 最长 500 |
| `enabled` | 布尔，默认 true |
| `mode` | `paper` \| `live` |
| `allocationUsd` | 固定分仓额度，`0` ~ `1e9`；`allocationMode` 缺省或为 `fixed` 时使用 |
| `allocationMode` | `fixed` \| `percent`，缺省 `fixed`（兼容旧 JSON） |
| `allocationPct` | `0` ~ `100`；仅当 `allocationMode === "percent"` 时按可分配净值计算 |
| `risk.maxLeverage` | `0.01` ~ `20`，默认 `1` |
| `risk.stopLossPct` | `0.01` ~ `90` |
| `risk.maxDrawdownPct` | `0.1` ~ `100` |
| `risk.nativeStopLoss` | 默认 `true`（`!== false` 即开启） |
| `params` | 对象；按 `paramSchema` 校验 |
| `paramSchema[]` | `key` / `label` / `type`（`number` \| `integer` \| `boolean` \| `select`），可选 `min` `max` `step` `options` |

组合级 Allocator 设置（`<dataDir>/strategies/.allocator.json`，缺省如下）：

| 字段 | 默认 | 规则 |
| --- | --- | --- |
| `reserveBufferPct` | `5` | `0` ~ `50`，始终从账户总净值预留 |
| `idleCapitalSharing` | `true` | 仅 `percent` 磁带之间借用闲置预算；`fixed` 磁带不参与借入/借出 |
| `drawdownThrottle` | `true` | 回撤超过 `maxDrawdownPct` 一半后平滑降仓 |

出厂默认参数：

- `v1-funding-arb`：`minAprPct=12`，`holdHours=168`，`maxExposureUsd=45`，`stopLossPct=2`
- `v2-stat-arb-6pair`：`lookbackBars=180`，`zEntry=2.0`，`zExit=0.3`，`zStop=3.8`，`cooldownBars=6`，`pairBudgetFrac=0.25`，`stopLossPct=3.5`
- `v2-trend-1d`：`breakoutDays=20`，`atrPeriod=14`，`atrStopMult=3.0`，`targetVolPct=12.5`，`maxGrossLeverage=1.0`，`stopLossPct=5`

导出包结构（`GET /api/strategies/export?id=`）：

```json
{
  "schemaVersion": 1,
  "exportedAt": "<ISO-8601>",
  "cartridge": { "...": "完整磁带" },
  "script": "<mjs 源码或 null>"
}
```

导入时：`filename` 必须等于 `<id>.json`；已存在则需 `overwrite: true`。脚本上限 200000 字符。路径穿越会被拒绝。

内置磁带不可删除，只能 `reset`。克隆结果：`builtin=false`，`enabled=false`，`mode=paper`。

### 5.2 自定义 `.mjs` 插件约定

`CartridgeManager.loadEvaluate` 要求：

```js
export async function evaluate(ctx) {
  // 返回目标仓位数组
  return [
    { symbol: "BTC-USDT-SWAP", targetContracts: 0.2, stopLossPx: 88450.38, reason: "enter" }
  ];
}
```

运行时传入的 `ctx`（`cartridge-runtime.mjs`）：

| 字段 | 含义 |
| --- | --- |
| `cartridge` | 当前磁带对象（含 `params` / `risk` / `allocationUsd` / `allocationMode` / `allocationPct`；运行时会附带上一轮 `effectiveAllocationUsd`） |
| `nowMs` | 当前毫秒时间戳 |
| `quotes` | 行情，键为 instId |
| `bars4h` / `bars1d` | K 线 |
| `positions` | 该磁带自己的持仓，带 `strategyId` |
| `equityUsd` | 该磁带独立权益 |

返回值必须是数组。运行时先由 Allocator 算出 `effectiveAllocationUsd` 与 `riskMultiplier`，再套 `applyRiskCaps`：触及 `maxDrawdownPct` 或风险乘数为 0 则目标仓位归零；名义价值超过 `effectiveAllocationUsd * maxLeverage` 则按比例缩小。随后做最小名义保护，必要时写入 `runtime.skippedMinNotional`。

每张磁带 `runtime` 额外暴露：`effectiveAllocationUsd`、`allocationSource`（`fixed` \| `percent` \| `shared`）、`riskMultiplier`、`skippedMinNotional`。

成交规则摘要：

- 有 `entry` 或 `kind === 'custom'`：paper 走独立模拟账本；live 且全局 live 才 `liveFill`
- 内置 `funding-arb` 的实盘执行仍走 v1 引擎，避免打乱已有期现仓
- 内置 v2 磁带在全局 + 磁带均为 `live` 时走 `liveFill`，并按 `nativeStopLoss` 挂 OKX 条件止损
- 磁带评估周期默认 `5000` ms

### 5.3 本机引擎 HTTP 约定

- 默认地址：`http://127.0.0.1:17876`（`ARBDESK_PORT` / `PORT` 可改；Electron 传 `0` 表示随机端口）
- 页面 `GET /` 的 `<meta name="arbdesk-session" content="...">` 为会话令牌
- 所有 `/api/*` 请求头必须带 `X-ArbDesk: <token>`
- 只接受本机 Host；`POST` 还要求同源 `Origin` 与 `Content-Type: application/json`，正文上限 256000 字节
- 错误体：`{ "error": "..." }`

#### 磁带与核心状态

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/strategies` | `{ strategiesDir, totalAllocationUsd, allocator, cartridges }`，cartridge 含 `runtime` |
| `GET` | `/api/strategies/export?id=` | 导出包 `{ schemaVersion, exportedAt, cartridge, script }` |
| `POST` | `/api/strategies/update` | `{ id, enabled?, mode?, allocationUsd?, allocationMode?, allocationPct?, risk?, params?, name?, description? }`，热生效 |
| `POST` | `/api/strategies/allocator` | `{ reserveBufferPct?, idleCapitalSharing?, drawdownThrottle? }`，热生效并写入 `.allocator.json` |
| `POST` | `/api/strategies/import` | `{ filename, content, scriptFilename?, scriptContent?, overwrite? }` |
| `POST` | `/api/strategies/clone` | `{ id, newId, name? }` |
| `POST` | `/api/strategies/delete` | `{ id }`，内置磁带拒绝 |
| `POST` | `/api/strategies/reset` | `{ id }`，仅内置磁带 |
| `GET` | `/api/state` | 引擎快照，**始终**附带 `v2`、`cartridges` 与 `allocator` |
| `GET` | `/api/meta` | 配置、默认值、桌面状态，以及 `v2`、`cartridges`、`allocator` |

`allocator` 摘要字段：`accountEquityUsd`、`reserveBufferUsd`、`deployableEquityUsd`、`allocatedUsd`、`idleUsd`、`reserveBufferPct`、`idleCapitalSharing`、`drawdownThrottle`。
| `POST` | `/api/recover` | 重连行情、核对未结订单与仓位，并做保护单对账 |

#### 其他常用本机接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/desktop` | 数据目录、sqlite、代理与遥测状态 |
| `POST` | `/api/desktop/settings` | 保存代理 / 遥测开关 |
| `POST` | `/api/desktop/open` | `{ target: "data" \| "strategies" }` 打开本机目录 |
| `POST` | `/api/start` | `{ cfg, keys, remember, useSaved }`；`live` 会真实下单 |
| `POST` | `/api/pause` `/api/resume` | 暂停或恢复自动委托 |
| `POST` | `/api/kill` 或 `/api/emergency-stop` | 紧急停止 |
| `POST` | `/api/close` | `{ id }` 平仓 |
| `POST` | `/api/check` `/api/hand` `/api/funding` `/api/forget` | 查单、人工接管、资金费核对、清除进程内凭证 |
| `GET` | `/api/pnl` 或 `/api/pnl-history?tf=1h\|4h\|1d\|all` | 盈亏序列；paper 且 v2 就绪时走 v2 |
| `GET` | `/api/candles?symbol=&tf=&limit=` | K 线 |
| `GET` | `/api/depth?id=` | 盘口 |
| `GET` | `/api/orders?id=` | 批次详情 |
| `GET` | `/api/csv` | 账本 CSV |
| `GET` | `/api/pairs` `/api/sample` | 市场列表 / 内置样本 |
| `POST` | `/api/scout` `/api/depth-check` `/api/chain` `/api/parity` `/api/carry` | 扫描与只读研究工具 |

`liveFill` 使用 OKX：`POST /api/v5/trade/order`（可附 `attachAlgoOrds`）以及 `POST /api/v5/trade/order-algo`。

### 5.4 Electron IPC

`desktop/electron/preload.cjs`：

**`window.arbdeskDesktop`**

| 渲染进程方法 | IPC channel |
| --- | --- |
| `openDataDir()` | `arbdesk:open-data-dir` |
| `engineInfo()` | `arbdesk:engine-info` |
| `saveCredentials(payload)` | `arbdesk:save-credentials` |
| `loadCredentials()` | `arbdesk:load-credentials` |
| `clearCredentials()` | `arbdesk:clear-credentials` |
| `platform` / `isMac` | 只读属性，非 invoke |

**`window.arbdesk`**

| 渲染进程方法 | IPC channel | 行为 |
| --- | --- | --- |
| `openStrategiesDir()` | `arbdesk:open-strategies-dir` | 打开 `<dataDir>/strategies` |
| `pickStrategyFile()` | `arbdesk:pick-strategy-file` | 选 `.json`/`.mjs`，上限 2MB，返回 `{ canceled, fileName, content }` |
| `exportStrategyFile({ suggestedName, content })` | `arbdesk:export-strategy-file` | 保存对话框，先写 `.tmp` 再 rename |

`contextIsolation: true`，`nodeIntegration: false`，`sandbox: true`。唤醒与解锁屏幕时主进程调用 `POST /api/recover`。

### 5.5 根目录 HUD 接口（与桌面引擎分离）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `POST` | `/api/telemetry` | 接收脱敏快照。若设置 `TELEMETRY_WRITE_TOKEN`，需 Bearer / `X-Telemetry-Token` / `?token=` |
| `GET` | `/api/live` | 最新快照 |
| `GET` | `/api/stream` | SSE |
| `GET` | `/api/health` | 健康检查 |

桌面端默认可选遥测地址：`https://arbdesk-hud.vercel.app/api/telemetry`（默认关闭）。

---

## 6. 本地开发、测试、构建与发版命令

需要 Node.js。HUD 要求 `>=22.13.0`，桌面端要求 `>=22.15.0`。CI 使用 Node 24。

### 6.1 根目录 HUD

```bash
npm install
npm test
npm start
```

打开 `http://127.0.0.1:3000`。`npm test` = `node scripts/blob-concurrency.js && node scripts/smoke.js`。

推送样例遥测：

```bash
curl -X POST http://127.0.0.1:3000/api/telemetry \
  -H "Content-Type: application/json" \
  --data-binary @fixtures/live-okx-status.json
```

### 6.2 桌面端开发与测试

```bash
cd desktop/engine && npm install
cd .. && npm install
npm test
npm start
```

`desktop/package.json` 中：

- `npm test` = `node scripts/smoke.mjs && node --test --test-concurrency=1 test/*.test.mjs`
- `pretest` / `postinstall` 会执行 `node scripts/vendor-charts.mjs`
- 仅跑引擎、不启 Electron：`cd desktop && npm run engine`（即 `node engine/server.mjs`）
- 引擎单次模拟冒烟：`node desktop/engine/lib/v2-paper-engine.mjs --once`

测试使用临时目录与内存账本，不提交真实密钥，不调用真实交易所私有接口。`live-protection.test.mjs` 使用 mock OKX transport。

无图形界面时，至少保证 `cd desktop && npm test` 通过，再用 `GET /api/state` 确认 `cartridges`、`allocator` 与 `v2`。

### 6.3 本地打包

macOS Apple Silicon DMG（需在 macOS 上）：

```bash
cd desktop
CSC_IDENTITY_AUTO_DISCOVERY=false npm run dist
```

产物：`desktop/dist/ArbDesk-arm64.dmg`。`after-pack.mjs` 对 `.app` 做 ad-hoc `codesign --sign -`。

Windows x64（需在 Windows 上）：

```bash
cd desktop
CSC_IDENTITY_AUTO_DISCOVERY=false npm run dist:win
```

产物：`desktop/dist/ArbDesk-Portable-x64.exe`、`desktop/dist/ArbDesk-Setup-x64.exe`。`build-win.mjs` 会确认已捆绑 `engine/node_modules/ccxt`。

### 6.4 CI 与 Release

- 工作流文件：`.github/workflows/build-mac-dmg.yml`（名称 `Build desktop apps`）
- `main` 上改 `desktop/**` 或该 yml 会自动构建并更新 `desktop-latest`
- 也可在 GitHub Actions 里手动 `workflow_dispatch`
- 下载：https://github.com/Dreaminmaster/arbdesk-hud/releases/tag/desktop-latest
- 直接文件：
  - https://github.com/Dreaminmaster/arbdesk-hud/releases/download/desktop-latest/ArbDesk-arm64.dmg
  - https://github.com/Dreaminmaster/arbdesk-hud/releases/download/desktop-latest/ArbDesk-Portable-x64.exe
  - https://github.com/Dreaminmaster/arbdesk-hud/releases/download/desktop-latest/ArbDesk-Setup-x64.exe

发版后确认三个 asset 都在，且对应 `main` 最新成功的 Build。当前文档基线为 Build #12 / `0e0c1b76`。

---

## 7. 无损交接指南（Zero-Context Handoff Playbook — 额度用完/新人接手必读）

按顺序做。不要先改交易逻辑。

### 步骤 1 — 先读什么

1. 本 README 全文，尤其第 1 节红线、第 2 节剩余工作、第 7 节 Done Definition。
2. `git log --oneline -20` 与 `git status`，确认自己在最新 `main`（基线应为 `743c0fb7` 或更新）。
3. `desktop/engine/lib/service.mjs`（路由）、`cartridges.mjs`、`allocator.mjs`、`cartridge-runtime.mjs`、`v2-paper-runtime.mjs`、`live-protection.mjs`。
4. `desktop/electron/main.mjs` 与 `preload.cjs`。
5. `.github/workflows/build-mac-dmg.yml`。

### 步骤 2 — 验证本地环境

```bash
node -v          # 桌面端需 >= 22.15.0
git rev-parse HEAD
git status
```

确认工作树中没有 `credentials.bin`、`vault.key`、`*.sqlite`、`.env`。若有，移出仓库后再继续。

### 步骤 3 — 跑测试

```bash
npm install && npm test
cd desktop/engine && npm install
cd .. && npm install && npm test
```

桌面测试失败时先看 `desktop/scripts/smoke.mjs` 与 `desktop/test/*.test.mjs`，不要先改策略参数去“让测试绿”。

### 步骤 4 — 核对模拟盘是否仍在跑

在**实际跑模拟盘的那台机器**上：

1. 找到数据目录（macOS：`~/Library/Application Support/ArbDesk`；Windows：`%APPDATA%\ArbDesk`）。
2. 看 `v2-paper/paper-status.json` 的更新时间是否接近现在。
3. 看 `logs/engine.log` 有无持续报错。
4. 记录：运行时长、周期数、`clientStats.errors`、`liveSpreadsBps.medianHalfSpreadBps`、Sleeve C 各 pair 的 `|z|` 最大值、是否已有模拟成交。

把新快照补进第 2.3 节（只改 README 或另附运行记录，仍然禁止提交账本文件）。

### 步骤 5 — 按 P0 → P1 → P2 继续

**在 2026-12-28 晚（AEDT）验收完成前：** 默认保持 v2 磁带为 `paper`。继续观察，不切实盘。

**P0 Done Definition（实盘切换）**

- [ ] 5 天模拟盘到期，或负责人书面批准小资金提前试跑
- [ ] 模拟盘 0 运行报错，公开行情与半价差正常
- [ ] 本机配置 OKX 密钥，密钥未出现在 git、README、日志、截图
- [ ] 全局 `live`，目标磁带 `mode=live` 且 `enabled=true`
- [ ] 首笔真实订单在 OKX 可查；若 `nativeStopLoss` 开启，存在对应 conditional algo（`order-algo`）
- [ ] 重启应用后启动对账完成：仓位与交易所一致，缺失止损被补挂，无重复开仓
- [ ] `POST /api/recover` 返回含 `protection` 的结果
- [ ] `cd desktop && npm test` 仍通过

**P1 Done Definition（Windows 实机）**

- [ ] 真实 Windows x64 安装 `ArbDesk-Setup-x64.exe` 成功，开始菜单/桌面快捷方式可用
- [ ] `ArbDesk-Portable-x64.exe` 免安装可启动
- [ ] 首次启动无 Key，能看到公开行情与策略磁带页
- [ ] 导入一张自定义 `.json` 或 `.mjs`，再导出，文件可再次导入
- [ ] 高 DPI（如 150%/200%）下主界面与磁带页可操作、无明显裁切
- [ ] 记录杀软是否拦截；若误报，记录产品名与解决方式（签名/白名单），不把 Windows 支持降级

**P1 Done Definition（24/7 云端执行器）**

- [ ] 负责人明确选择：维持“本机交易 + 交易所止损”，或批准云端 24/7 节点
- [ ] 若上云：密钥只放在受控密钥库；桌面端改为远程控制台；有独立威胁模型与回滚方案
- [ ] 未决策前不部署、不把密钥放到 Vercel/GitHub

**P2 Done Definition（打磨）**

- [x] 自定义磁带 UI 无重复标签
- [ ] 至少一份官方示例磁带模板可导入
- [ ] 其他体验项单独 PR，不与 P0 实盘切换混在同一变更

### 步骤 6 — 改代码时的硬约束

- 桌面改动只放 `desktop/`；HUD 改动留在根目录。
- 先补/保持测试：磁带看 `desktop/test/cartridges.test.mjs`、`cartridge-runtime.test.mjs`、`allocator.test.mjs`、`strategies-api.test.mjs`；止损看 `live-protection.test.mjs`；IPC 看 `strategy-deck.test.mjs`。
- 合并进 `main` 且改了 `desktop/**` 后，等待 `Build desktop apps` 成功，并确认 `desktop-latest` 三个产物已更新。
- 任何实盘操作都在用户机器上完成。文档与 PR 描述里只写步骤，不写密钥。

### 步骤 7 — 你交接给下一个人时

更新本 README 第 2 节的日期、模拟盘快照、已完成/待推进表。保证下一位只读 `README.md` 仍能继续，而不需要聊天记录。

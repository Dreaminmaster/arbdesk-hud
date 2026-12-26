# ArbDesk Trade 5.0 RC · Apple Silicon

本分支是可发送真实订单的测试构建。使用 GitHub Actions 的 ArbDesk-5.0.0-trade-arm64 附件，解压并核对 SHA256SUMS.txt，打开 DMG 后拖入「应用程序」。临时签名，未经 Apple 公证。不要关闭系统安全保护。

## 从 4.1 升级

新包仍叫 ArbDesk Trade，和 4.1 使用同一数据目录。旧版有订单时先在交易所核对委托、止损及持仓，暂停旧程序并退出，备份应用和 ~/Library/Application Support/ArbDesk Trade，再替换应用。保留原 ArbDesk 和 ArbDesk Preview。不要让不同版本同时管理同一账户。不要删除有未决订单的账本。上次运行的真实交易不会自动恢复。

## 日常使用

主窗口「模拟工作台」仍运行旧的本机模拟账本，不控制交易窗口。点顶部「交易账户 / 实盘」，在未连接状态点「管理磁带与插件」。也可以在已连接窗口点「新交易窗口」，另开一份未连接工作区。

- 复制 V4 或 V5，修改新 ID、名称、预算 allocationUsd、价格止损 stopLossPct、突破天数 breakoutDays、退出天数 exitDays、ATR 倍数 atrMult、目标波动率 targetVolPct 和模型 model。内置模块保留原样。所有自定义磁带可导入、替换、导出和删除。替换时选中原项，保持相同 ID 和类型。修改前先暂停、核对空仓及未决委托、断开连接。其他窗口若已打开，请重新打开管理面板刷新列表。
- 点「脚本策略」或「本地模型」生成模板，可粘贴或导入 JSON 和独立 JS/MJS 策略文件。离线试算使用合成行情，没有真实委托，不是回测。核对后点添加。脚本未经验证可能产生亏损，勿直接用于实盘。旧的 V4/V5 导出包仅迁移参数，旧 V1/V2 在主窗口模拟工作台使用。
- 关闭编辑器，选择平台、模拟环境、策略、模型和预算。仅使用独立账户的只读及交易权限，禁用提现。OKX 国际版需要 Passphrase，Binance USD-M 需读取账户与 API 权限，Bybit 需统一账户逐仓。均需 BTC 和 ETH 的 USDT 永续，单向、逐仓 1 倍。按平台资格使用。交易所模拟使用对应模拟密钥，Binance 使用 USD-M 测试网，Bybit 使用 Demo Trading。密钥不保存在磁带或账本中。
- 「连接并检查账户」只读。核对账户、平台、环境和持仓，确认模拟盘的下单、止损、退出和重启流程。输入「确认模拟」或「确认实盘」并点击开启才启动自动交易。有信号时可以立即成交。每窗口一个账户和一张磁带。新窗口可同时连接其他账户，分别确认。每个账户独立限制风险，没有跨平台总额限制、搬砖或联动对冲。
- 切换前先暂停。暂停不会撤回已发委托，也不会平仓。手动平仓需先暂停、核对第一行、输入「确认平仓」并点击按钮，逐笔核对。断开、关窗、退出或休眠后不再主动管理持仓。持仓和交易所委托可能仍然存在。账户权益变化包含资金划转和其他操作，以交易所账单为准。
- 订单状态不明、部分成交、止损未确认或断线时直接在交易所检查，必要时手动减仓、补保护或平仓。不要重复下单。已知交易所外部退出后，检查遗留条件单，空仓时才确认已核对。币安在收到成交后单独发送止损，存在无保护时间，超时可能完全没有止损。其他平台的附带止损也可能失败。不要依赖本软件保证损失上限。

## 策略接口

脚本提供 function evaluate(ctx) 或 export async function evaluate(ctx)，不依赖其他模块。QuickJS 独立执行，内存与时间受限，无文件、网络或交易所密钥。ctx 提供 symbols、nowMs、bars1d（UTC 收盘毫秒时间和 OHLC）、quotes、specs、positions、fills、localRisk、equityUsd、cartridge.params。合约统一以 BTC-USDT-SWAP、ETH-USDT-SWAP 表示。数量单位用交易所原生数量，按 ctVal × ctMult 换算。空数组维持现状，正负数对应目标多空数量，0 请求平仓。不能直接反手或加仓。自定义模型返回 0 到 1 的新仓倍率，不改变退出。模型关闭用 off，内置近邻模型用 knn。

```js
function evaluate(ctx) {
  const symbol = ctx.symbols[1]
  const held = ctx.positions.find(p => p.symbol === symbol)
  const bars = ctx.bars1d[symbol]
  if (held && bars.at(-1)[4] < bars.at(-2)[4]) return [{symbol, targetContracts: 0, reason: '示例退出'}]
  return []
}
```

V4/V5 在 UTC 新日首小时检查前 20 天突破。10 日通道、3 ATR 和约 5% 价格止损退出。V5 只在近邻预测误差改善超过 5% 且预测波动超过基准 1.5 倍时减半新仓。自定义脚本全天检查。新日最初 30 秒等待日线，之后约每 20 秒检查，每轮最多一单，先退出。单账户计算预算最多 54 USDT，单币新仓估值最多 35%，按数量步长向下取整，低于最小金额不交易。单币 UTC 当天成交后不重复开仓。当日 USDT 权益比首次检查降低到预算 3% 的损失阈值后禁止新仓。成交滑点、断线、手续费和跳空可能导致超过预期的亏损。

## 新交易所插件

内置 OKX、Binance USD-M、Bybit USDT。其他平台需要实现本机适配服务。管理器点「交易所插件」，输入新 id、name、port，保存后选择该平台。凭证栏仅填写独立本机访问令牌，真实交易所密钥由自己的服务管理。不要把密钥写在 JSON 中。只连接可信服务，不要通过更换插件 ID 让多个窗口接管同一账户。

协议为 POST http://127.0.0.1:端口/arbdesk/v1 ，Authorization 为 Bearer 加本机令牌，JSON 请求 {venue,env,path,params}，响应 {venue,env,code:"0",data:[]}，env 为 demo 或 live，必须原样匹配。实现 engine/lib/venues.mjs 的标准化接口。只读请求包括 account/config、account/balance、account/positions、account/leverage-info、trade/orders-pending、trade/orders-algo-pending、public/instruments、market/candles、market/tickers。trade/order 有 side 才是提交，否则按 clOrdId 查询。按 engine/lib/okx-trade.mjs、broker.mjs 和 test/broker.test.mjs 的字段及语义实现。必须保证客户端订单幂等、按环境隔离、真实止损核对和交易权限验证。格式一致不代表交易安全，需要独立测试。

## 验证边界

自动化用合成账户测试，未替用户连接交易所私有接口。Bybit 公开行情在开发环境遇到 403。端到端模拟及真实账户交易尚未验证。模型和历史正收益都不能保证盈利。

在 desktop 安装锁定依赖后可运行以下检查。重放依赖单独的历史数据，使用模拟成交和交易决策函数，不包含真实撮合、拒单和全部日内限制。

```sh
node --test --test-concurrency=1 test/*.test.mjs
node scripts/preview-check.mjs .
node scripts/replay-preview.mjs /path/to/ArbStudy --trade
```

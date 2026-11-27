# 缠论图表 · Chanlun Chart

分型 · 笔 · 线段 · 中枢 的确定性实现 + 加密货币实时图表（KLineChart v10）。

## 架构

```
index.html     脚本按依赖顺序加载（无构建步骤）
│
├─ src/                缠论算法核心（独立模块，UMD 风格，浏览器/Node 双端可用）
│  ├─ config.js        配置：全部规则参数化（bi.minGap / center.minElements / divergence…）
│  ├─ merge.js         包含关系处理（mergeBars 全量 / resumeMerge 增量续接）
│  ├─ fractal.js       分型识别（calcFractals 全量 / resumeFractals 尾部重判 / 全局交替过滤）
│  ├─ stroke.js        笔（可回放状态机 createStrokeMachine）
│  ├─ segment.js       线段（特征序列法，segmentScan 可恢复扫描）
│  ├─ center.js        中枢（区间重叠 + 延伸）
│  ├─ divergence.js    笔背驰（MACD 动量强度 + 大级别=线段动量确认）
│  └─ analyzer.js      增量计算（createAnalyzer：update / updateLast）
├─ chanlun.js          模块装配层 → window.chanlun / module.exports（API 与旧版单文件一致）
├─ data-layer.js       可靠数据层：K线缓存、指数退避重试、WS 自动重连、图表加载器
├─ exchange-adapters.js Binance / OKX REST 与 WebSocket 协议适配
├─ realtime.js         实时行情更新策略（内容签名判末根变化，P0 修复）
├─ chart-drawing.js    缠论主图与背驰副图绘制
├─ main.js             页面状态、图表集成、缠论绘制与 UI 交互
├─ package.json        测试脚本 + eslint 开发依赖（无运行时依赖）
├─ LICENSE             MIT
├─ .github/workflows/  CI
└─ tests/              零依赖测试（node tests/run.js）
   ├─ merge / fractal / stroke / segment / center / divergence / analyzer .test.js   各层单元 + 增量一致性
   ├─ segment-edge.test.js   线段判定边界（第二种情况/否定/确认/锚点恢复）+ 回归
   ├─ fixtures.js + fixtures.test.js   可复用测试数据 + 锁定结构
   ├─ data-layer.test.js    数据层单元测试（假 fetch/WS/定时器）
   ├─ realtime.test.js    实时更新策略（P0：对象复用场景回归）
   ├─ realtime-stress.test.js   5000 K 实时链路压测（原地跳动/收盘/新K，逐 tick 与全量一致）
   ├─ draw.test.js    绘制可见窗口过滤回归（线段中枢横跨左边界漏画修复）
   ├─ exchange-adapters.test.js   Binance/OKX 适配器契约 + 分页集成（vm 加载真实适配模块与 main.js）
   ├─ live-network.test.js  真实网络压测（LIVE_NETWORK=1 启用，默认跳过）
   └─ browser-smoke.test.js 浏览器装配冒烟（vm 模拟，验证 index.html 脚本路径）
```

流水线：`原始K线 → 包含关系合并 → 分型 → 笔 → 线段 → 中枢 → 笔背驰`

## 笔背驰（结合大级别走势动量）

`src/divergence.js`，判据分两层：

1. **局部（笔级别）**：在 `maxLookbackStrokes`（默认 8 笔）范围内向前找最近一根
   「可超越」的同向笔（遇到未创新高/新低的同向笔即停止回溯），两笔之间需存在笔中枢（中枢起于两笔之间，或单一延伸
   大中枢覆盖两笔——盘整背驰）。后笔创出极值但**动量强度**弱于前笔
   （强度比 < `divergence.minMomentumDrop`）→ 笔背驰。动量为 0 的同向笔
   （如早期反转笔尚无同向 MACD 柱）不参与比较，继续向前找有实际同向动量的
   同向笔，仍受「未创新高/新低即停止」约束。
2. **大级别（线段级别）确认**：后笔所在线段 vs 其前一条已完结同向线段比较动量：
   - 大级别动量同步衰减 + 线段方向与笔同向 → **强背驰**（confirmed）；
   - 大级别动量仍在扩张或无比价 → **弱背驰**（更可能是中枢震荡/回调）。

> `divergenceType` 由两笔比较区间内的同向中枢数量决定：≥2 个为 `trend`（趋背），
> 1 个为 `consolidation`（盘背）。`strength` 只表示大级别动量是否同步衰减，
> 两者不再混用。

动量度量 = **单位K线同向 MACD 柱面积**：`hist = 2*(DIF-DEA)`（12/26/9），
区间只累计与移动方向同向的柱（上行取正柱、下行取负柱绝对值）再除以窗口K线数。
与 `rangeMomentum` 同口径；逆势柱不计入，避免方向定向的净面积为负时被误判为
强动量。归一化时长使不同长度的两笔/两线段可公度。

事件字段：

```
{
  si, kind: 'top'|'bottom', dir, prevSi,   // 背驰笔与被比较笔
  lookback, rawIndex, value, provisional,  // 回溯笔数；位置；尾笔未定型标记
  momentum: { current, previous, ratio },  // 动量强度与比值
  bigLevel: { segmentSi, aligned, momentumRatio, fading },
  strength: 'strong'|'weak', confirmed,
  divergenceType: 'trend'|'consolidation', trendCenterCount
}
```

## 实时行情更新策略（realtime.js）

klinecharts 在实时行情下会【复用同一个 K 线对象】并原地修改 OHLC（`bar.close = x`），
此时对象引用判断（`dataList[n-1] !== lastLastBar`）会漏判 —— 引用没变但内容已变，
缠论不刷新。`realtime.js` 改用**内容签名**判断：

```
barSignature(bar) = timestamp|open|high|low|close|volume|isBarClosed
```

更新策略（`createRealtimeUpdater`）：
- 首次 / 首根时间戳变化 / 首根内容变化 / 长度收缩 → `init`（整体重建）
- 长度增加 → `append`（增量 update）
- 长度不变但末根签名变化（原地跳动 / 收盘定型）→ `replaceLast`（updateLast 回退重放）
- 完全相同 → `skip`；任一步异常 → `error`（下次调用自愈重建）

## 运行测试

```bash
node tests/run.js            # 全部测试（130+ 项，不含真实网络）
LIVE_NETWORK=1 node tests/run.js tests/live-network.test.js   # 真实 Binance/OKX 链路压测
node tests/run.js tests/segment-edge.test.js   # 单文件
npm ci && npm run lint        # ESLint 静态检查（问题导向规则，需 Node 18+）
```

真实 Chromium 浏览器冒烟测试（需联网安装 Playwright / Chromium，并访问固定版本的 KLineChart CDN）：

```bash
npm run test:browser:setup   # 等价于下面两条：安装 playwright@1.65.0 + chromium
npm run test:browser
```

## 增量计算

`createAnalyzer` 首次全量，之后：
- `update(newBars)`：追加新K线，merge/fractal/stroke 三层精确增量
  （O(新K线数)），线段/中枢基于已增量更新的笔全量重扫（数量少、开销可接受、
  彻底避免锚漂移）；
- `updateLast(bar)`：替换末根（收盘定型/实时跳动），unmerge 回退末根贡献 → merge 层
  增量续接 → 分型窗口重判 → 笔公共前缀重放，仅尾部重扫；
- 一致性由测试保证：增量结果与 `analyze(全部数据)` 逐字段一致。

## 线段判定（重点）

线段采用《教你炒股票》67/71 课特征序列法，状态机含 `pending`（第二种情况/缺口）
`pendingFeatures`（新线段特征序列）与否定判断（`negExtreme`）。

每个线段附带 `features`（特征序列可视化数据）：扫描过程中实际用到的特征方向笔，
按原始顺序记录（不做包含合并），含确认分型的第三个元素；第二种情况确认时，
`pendingRaw` 作为新线段特征序列挂载。图表「特征序列」开关默认开启。

> ⚠️ 已修复（2024-08）：旧版在“缺口分型被否定”时 `features.concat(pendingFeatures)`，
> 把新线段方向（旧线段的非特征元素）混入旧线段特征序列、同时丢失待确认期间被
> 跳过的旧方向笔，导致线段终点漂移。差分探针在 4000 组随机笔序列中发现 202 组分歧。
> 现改为否定时把待确认期间被跳过的笔按正常分支重放（与“该缺口分型从未发生”等价）。
> 回归用例见 `tests/segment-edge.test.js`（seed 52 / 145 / 209）。

## 输出格式

`analyze()` / `createAnalyzer().state` 输出：

```
{
  merged,          // 合并后K线（含 rawIndices / rawMiddle / rawStart / rawEnd / hiIdx / loIdx）
  fractals,        // 有效分型（笔端点）
  strokes,         // 笔（si/dir/from/to/fromRaw/toRaw/fromValue/toValue/high/low）
  segments,        // 线段（dir/from/to/fromRaw/toRaw/finished/features）
  strokeCenters,   // 笔中枢（startIndex/endIndex/startRaw/endRaw/zsLow/zsHigh）
  segmentCenters,  // 线段中枢
  divergences,     // 笔背驰事件（见「笔背驰」一节）
  dataLen
}
```

`segments[].features` 是**特征序列可视化数据**：该线段特征方向的原始笔（未做包含
合并），按扫描顺序记录，含确认分型的第三个元素；每项为
`{ si, dir, high, low, fromRaw, toRaw, fromValue, toValue }`。图表「特征序列」
开关默认开启，绘制为特征方向的虚拟K线（影线 + 开盘/收盘小横线）。

`segments[].mergedFeatures` 是**包含合并后的标准特征K线**（判定即基于它）：把包含
关系的特征元素就地合并（向上取高、向下取低，方向看前两个元素），每根合并K线的
`fromRaw/toRaw` 覆盖参与合并的全部原始笔、`fromValue/toValue` 为最左开盘到最右收盘。
图表「特征序列·合并」开关默认开启，以实体K线（实体+影线，沿用青/粉）叠加绘制。

## 图表可视化

- **K线配色**：默认西式（阳=绿 / 阴=红）；勾选「红涨绿跌」一键切换为中国习惯
  （阳=红 / 阴=绿），VOL / MACD 柱颜色同步切换。
- **中枢级别标注**：线段中枢（高级别）= 粗实线框 + 框内「线段中枢」标签 + 上下轨
  价格标签；笔中枢（低级别）= 细虚线框 + 框内「笔中枢」标签。框只覆盖中枢核心
  区间（`startRaw` → `coreEndRaw`，即前三笔/线段形成重叠的时间跨度），不再把延伸
  段画进长框，避免盖住离开中枢后的走势；上下轨价格标签贴在核心区间右边界外侧。
  中枢颜色跟随 K线涨跌色（勾选「红涨绿跌」后向上红/向下绿，否则向上绿/向下红），
  方向 = 价格进入中枢前的最后一条线段方向，开关独立。
- **特征序列包含高亮**：「特征序列」图层中，被包含合并“吃掉”的原始特征笔以黄色
  高亮并加圆点标记，直观展示算法如何处理包含关系（青色/粉色为未被合并的独立笔）。
- **背驰标注**：
  - 趋背 = 比较区间内 ≥2 个同向中枢；盘背 = 1 个中枢；
  - 强/弱背驰（大级别动量是否同步衰减）用实心/空心圆点区分；
  - 最后一笔未完成时显示灰色虚线圈 + 「预警」，不与已确认背驰同权；
  - 顶背驰 ▼ / 底背驰 ▲ 方向箭头 + 标签；
  - 当前笔与被比较笔之间用虚线连接，中点标注强度比（当前/前笔动量 %）；
  - 标签下方标注**面积数值** `A x · B y`（面积 = 单位强度 × 窗口K线数）。
- **MACD 副图面积高亮**（需开启 MACD）：背驰的两段走势在 MACD 副图上以半透明色
  高亮对应的柱状线区域（顶背驰红 / 底背驰绿），虚线连接两段，并在各自末端标注
  `A:`（背驰段）/ `B:`（基准段）面积数值。由 `CHAN_DIV` 指标附加到 MACD pane 实现。
  > ⚠️ 实现要点：`createIndicator({ name: 'CHAN_DIV', paneId }, true)` 必须传
  > `isStack=true`——klinecharts v10 `addIndicator` 在 `!isStack` 时会先
  > `removeIndicator({paneId})` 清空该 pane 内全部指标，漏传会把 MACD 一并删掉
  > （曾出现的真实故障：副图只剩孤立的「背驰面积」文字，MACD 消失）。回归用例见
  > `tests/browser-smoke.test.js`。
- **成交量均量线**：VOL 附带 MA5 / MA10 / MA20 均量线。

## 参数化

```js
chanlun.analyze(bars, {
  bi: { minGap: 4 },              // 笔内合并K线最小间隔
  segment: { method: 'feature-sequence', destroyOnBreach: false }, // 非标准扩展规则默认关
  center: { minElements: 3 },
  divergence: {
    macdFast: 12,                 // 动量度量 MACD 快线
    macdSlow: 26,                 // 慢线
    macdSignal: 9,                // 信号线
    minMomentumDrop: 0.9,         // 后笔动量 < 前同向笔 × 该值 → 局部背驰
    requireCenter: true,          // 两笔间需存在笔中枢（趋势背驰口径）
    maxLookbackStrokes: 8         // 背驰最多向前回溯的笔数
  }
})
```

## 行为变更（近期）

- **线段破坏默认关闭**：`segment.destroyOnBreach` 改为默认 `false`（标准 67/71 课
  特征序列规则）；可在 UI 勾选「线段破坏」或配置中显式开启。被破坏终结的线段
  以黄色虚线绘制。
- **笔端点定位**：合并K线新增 `hiIdx`/`loIdx`，分型端点取真实最高/最低价所在
  原始K线，不再使用合并组中间下标。
- **背驰回溯/类型**：新增 `divergence.maxLookbackStrokes`（默认 8 笔）；
  `divergenceType` 用同向中枢数量区分趋背/盘背；未完成笔以灰色预警显示。
- **背驰动量口径**：改为只累计同向 MACD 柱面积（与 `rangeMomentum` 统一），
  不再对方向定向的净面积取绝对值。逆势动量不再被当成强动量，信号数量会减少；
  同时动量为 0 的同向笔会被跳过，继续向前找有实际同向动量的同向笔。
- **移除 `fractal.mode`**：包含合并后相邻K线互不包含，`strict` 与 `relaxed`
  等价，故只保留原 `strict` 口径。
- **重连回补**：WebSocket 重连后会通过 REST 补拉断线期间的K线；回补期间再次
  断线时，陈旧回补会作废，由最新连接自行回补/订阅。
- **静默断线看门狗**：连接打开后超过 `idleTimeoutMs` 未收到任何报文就立即让
  旧 socket 失效并直接调度重连，不等待可能迟迟不触发的 `onclose`；休眠唤醒/
  网络切换不再停在旧价格。默认 60s，Binance 使用 180s（冷门 kline 流可能长时间
  无成交推送），OKX 公共频道另有心跳。
- **OKX 心跳**：公共频道每 25s 发送字符串 `"ping"` 保活；收到任意报文（包括
  非 JSON 的 `"pong"`）都会重置看门狗。
- **持久化指标开关**：`createChartView` 使用 `state.indOptions` 初始化，刷新或
  切换交易所后不会把已关闭的 VOL/MACD 重新打开。
- **OKX `isBarClosed`**：改用 candles 频道的 `confirm` 字段，不再恒为 `false`。
- **数据层修正**：init 复用缓存时重新包含末根（刷新其终值），并在离线较久时
  循环补齐或（缺口过大时）重载，避免末根陈旧/时间断层。
- **实时更新器**：追加路径会先处理同批被修改的旧末根，保证与全量 `analyze`
  逐字段一致。

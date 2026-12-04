/*!
 * tests/draw.test.js —— 绘制可见窗口过滤回归（线段中枢不显示）
 *
 * 背景：drawChan 用 lowerBound 按起点二分定位可见元素，会漏掉「起点 < from
 * 但终点 >= from」的横跨左边界元素。线段中枢通常只有 1~2 个，一旦横跨左边界
 * 就整体消失（看最新数据时尤甚）；笔中枢遍布全数据所以不明显。
 *
 * 覆盖：
 *   - visibleInRange 单元：横跨左/右边界、完全在窗口外、空窗口
 *   - drawChan 端到端：fake 绘制环境驱动，断言横跨左边界的线段中枢被绘制
 */
'use strict'
const vm = require('vm')
const fs = require('fs')
const path = require('path')
const assert = require('assert')
const { randomWalk } = require('./helpers')
const t = (name, fn) => global.__registerTest('draw: ' + name, fn)

const CORE = ['src/config.js', 'src/merge.js', 'src/fractal.js', 'src/stroke.js', 'src/segment.js', 'src/center.js', 'src/divergence.js', 'src/analyzer.js', 'chanlun.js', 'data-layer.js', 'exchange-adapters.js', 'realtime.js', 'chart-drawing.js', 'main.js']

function loadApp() {
  const sb = { console, __CHANLUN_TEST__: true, fetch: async () => ({ ok: false, status: 500, text: async () => '' }) }
  sb.window = sb
  sb.globalThis = sb
  sb.WebSocket = class { constructor() { throw new Error('no real WS') } }
  sb.setTimeout = (fn) => { fn(); return 0 }
  sb.clearTimeout = () => {}
  const statusWrites = []
  const fakeEl = {
    addEventListener() {},
    classList: { toggle() {} },
    _textContent: '',
    get textContent() { return this._textContent },
    set textContent(v) { this._textContent = v; statusWrites.push(v) },
    value: '',
    querySelectorAll: () => []
  }
  sb.__statusWrites = statusWrites
  sb.document = {
    readyState: 'loading',
    addEventListener() {},
    querySelector: () => fakeEl,
    querySelectorAll: () => [],
    createElement: () => ({ getContext: () => ({}), width: 0, height: 0, toDataURL: () => '' }),
    head: { appendChild() {} }
  }
  vm.createContext(sb)
  for (const f of CORE) vm.runInContext(fs.readFileSync(path.join(__dirname, '..', f), 'utf8'), sb, { filename: f })
  return sb
}

function center(startRaw, endRaw) {
  return { startRaw, endRaw, zsLow: 90, zsHigh: 110 }
}

t('状态栏：skip / 文本未变时不重复写 aria-live DOM', () => {
  const app = loadApp()
  const writes = app.__statusWrites
  const bars = randomWalk(300, 7)
  writes.length = 0

  app.__chanlunChart.runChanCalc(bars) // init
  assert.strictEqual(writes.length, 1, '首次计算写入一次状态栏')
  assert(writes[0] && writes[0].length > 0)

  app.__chanlunChart.runChanCalc(bars) // 完全相同 → skip
  assert.strictEqual(writes.length, 1, 'skip 不应触碰 DOM')

  const bars2 = bars.slice()
  const last = bars2[bars2.length - 1]
  bars2[bars2.length - 1] = Object.assign({}, last, { close: last.close + 0.25 })
  app.__chanlunChart.runChanCalc(bars2) // replaceLast，但计数文本未变
  assert.strictEqual(writes.length, 1, '文本未变不应重复写 DOM')

  // 文本确实变化时仍必须写入（防止 diff 把该写的也吞掉）
  app.__chanlunChart.state.symbol = 'ETHUSDT'
  const bars3 = bars2.concat([{
    timestamp: last.timestamp + 60000,
    open: last.close, high: last.close + 1, low: last.close - 1,
    close: last.close + 0.5, volume: 1
  }])
  app.__chanlunChart.runChanCalc(bars3)
  assert.strictEqual(writes.length, 2, '文本变化时必须写入')
  assert(writes[1].indexOf('ETHUSDT') >= 0)
})

t('visibleInRange：横跨左边界的中枢必须返回（旧版漏画回归）', () => {
  const app = loadApp()
  const vir = app.__chanlunChart.visibleInRange
  const centers = [
    center(0, 500),
    center(600, 1200),
    center(1300, 3000) // 长中枢
  ]
  // 窗口 [2000, 3000]：1300-3000 横跨左边界 → 必须返回
  const r = vir(centers, (z) => z.startRaw, (z) => z.endRaw, 2000, 3000)
  // 跨 realm 数组原型不同，用 JSON 比较
  assert.strictEqual(JSON.stringify(r.map((z) => z.startRaw)), '[1300]', '横跨左边界的 1300-3000 必须返回')
})

t('visibleInRange：完全在窗口外 / 横跨右边界 / 空窗口', () => {
  const app = loadApp()
  const vir = app.__chanlunChart.visibleInRange
  const centers = [center(0, 500), center(600, 1200), center(1300, 3000)]

  // 窗口 [1500, 2500]：1300-3000 同时横跨左右边界（起点<from 且 终点>to）
  let r = vir(centers, (z) => z.startRaw, (z) => z.endRaw, 1500, 2500)
  assert.strictEqual(JSON.stringify(r.map((z) => z.startRaw)), '[1300]')

  // 窗口 [0, 100]：只含第一个（0-500 横跨右边界）
  r = vir(centers, (z) => z.startRaw, (z) => z.endRaw, 0, 100)
  assert.strictEqual(JSON.stringify(r.map((z) => z.startRaw)), '[0]')

  // 窗口 [5000, 6000]：全部在左侧 → 空
  r = vir(centers, (z) => z.startRaw, (z) => z.endRaw, 5000, 6000)
  assert.strictEqual(JSON.stringify(r), '[]')

  // 空数组
  assert.strictEqual(JSON.stringify(vir([], (z) => z.startRaw, (z) => z.endRaw, 0, 10)), '[]')
  // 零宽窗口 [10,10]：中枢 0-500 与之相交（横跨）→ 仍返回（“相交即绘制”语义）
  assert.strictEqual(JSON.stringify(vir(centers, (z) => z.startRaw, (z) => z.endRaw, 10, 10).map((z) => z.startRaw)), '[0]')
})

t('visibleInRange：窗口完全包含中枢 / 多个中枢', () => {
  const app = loadApp()
  const vir = app.__chanlunChart.visibleInRange
  const centers = [center(100, 200), center(300, 400), center(500, 600)]
  const r = vir(centers, (z) => z.startRaw, (z) => z.endRaw, 150, 550)
  assert.strictEqual(JSON.stringify(r.map((z) => z.startRaw)), '[100,300,500]', '横跨左边界 + 窗口内 + 横跨右边界')
})

t('drawChan：横跨左边界的线段中枢被绘制（端到端回归）', () => {
  const app = loadApp()
  // 数据：seed 99 的 3000 根随机K线 → 标准规则下线段中枢 [1893-2989]
  const bars = randomWalk(3000, 99)
  app.__chanlunChart.runChanCalc(bars)
  const centers = app.__chanlunChart.chanState.segmentCenters
  assert(centers.length >= 1, '数据应产生线段中枢')

  // fake 绘制环境
  const rects = []
  const ctx = {
    fillStyle: '', strokeStyle: '', lineWidth: 0,
    fillRect(x, y, w, h) { rects.push({ kind: 'fill', x, y, w, h }) },
    strokeRect(x, y, w, h) { rects.push({ kind: 'stroke', x, y, w, h }) },
    beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, closePath() {}, fill() {}, arc() {}, fillText() {}
  }
  const chart = {
    getVisibleRange: () => ({ realFrom: 2500, realTo: 3000 }),
    getBarSpace: () => ({ gapBar: 8, halfGapBar: 4 })
  }
  const xAxis = { convertToPixel: (v) => v } // 像素 = 索引
  const yAxis = { convertToPixel: (v) => 1000 - v }
  const args = { ctx, chart, indicator: {}, bounding: {}, xAxis, yAxis }

  // 只看线段中枢：关闭其他图层，避免噪音
  app.__chanlunChart.state.chanOptions.fractal = false
  app.__chanlunChart.state.chanOptions.stroke = false
  app.__chanlunChart.state.chanOptions.segment = false
  app.__chanlunChart.state.chanOptions.segmentCenter = true
  app.__chanlunChart.state.chanOptions.strokeCenter = false

  const ret = app.__chanlunChart.drawChan(args)
  assert.strictEqual(ret, true)

  const fills = rects.filter((r) => r.kind === 'fill')
  assert(fills.length >= 1, '窗口 [2500,3000] 下必须绘制线段中枢（旧版漏画）')
  // 框只框出核心区间 [startRaw, coreEndRaw]：x = startRaw - halfGapBar，
  // w = (coreEndRaw - startRaw) + gapBar；不再把后续延伸段一起铺进矩形。
  const cc = centers.find((z) => z.startRaw < 2500 && z.endRaw >= 2500)
  assert(cc, '应存在横跨左边界的线段中枢')
  assert(cc.coreEndRaw < cc.endRaw, '该中枢应带延伸段，才能验证框被收窄')
  const expectedX = cc.startRaw - 4
  const expectedW = cc.coreEndRaw - cc.startRaw + 8
  const hit = fills.find((r) => Math.abs(r.x - expectedX) < 0.01 && Math.abs(r.w - expectedW) < 0.01)
  assert(hit, '框必须只覆盖核心区间 [' + cc.startRaw + '-' + cc.coreEndRaw + ']，实际: ' + JSON.stringify(fills))
  const fullW = cc.endRaw - cc.startRaw + 8
  assert(!fills.some((r) => Math.abs(r.w - fullW) < 0.01), '不应再绘制拉到 endRaw 的长框')
})

t('centerDirOf：中枢方向 = 价格进入中枢前的最后一条线段方向', () => {
  const app = loadApp()
  const segments = [
    { dir: 'up', fromRaw: 0, toRaw: 100 },
    { dir: 'down', fromRaw: 100, toRaw: 200 },
    { dir: 'up', fromRaw: 200, toRaw: 300 },
    { dir: 'down', fromRaw: 300, toRaw: 400 }
  ]
  // 第二参为预计算的 segToRaws（与 drawChan 内部调用同口径）
  const segToRaws = segments.map((s) => s.toRaw)
  // 中枢 [200,300]：进入前的最后一条线段是 100-200(down) → 向下中枢
  assert.strictEqual(app.__chanlunChart.centerDirOf(segments, segToRaws, { startRaw: 200, endRaw: 300 }), 'down')
  // 中枢 [100,200]：进入前的最后一条是 0-100(up) → 向上中枢
  assert.strictEqual(app.__chanlunChart.centerDirOf(segments, segToRaws, { startRaw: 100, endRaw: 200 }), 'up')
  // 无前线段（中枢在最左）：兜底用第一条覆盖中枢起点的线段方向
  assert.strictEqual(app.__chanlunChart.centerDirOf(segments, segToRaws, { startRaw: 0, endRaw: 100 }), 'up')
})

t('fmtPrice：按量级自适应小数位', () => {
  const app = loadApp()
  assert.strictEqual(app.__chanlunChart.fmtPrice(43520.6), '43,520.6')
  assert.strictEqual(app.__chanlunChart.fmtPrice(0.0000342), '0.000034')
  assert.strictEqual(app.__chanlunChart.fmtPrice(12.345), '12.35')
})

t('drawChan：全图层开启（含特征序列/合并/背驰/方向中枢）不崩溃且每中枢一矩形', () => {
  const app = loadApp()
  const bars = randomWalk(3000, 123)
  app.__chanlunChart.runChanCalc(bars)
  const centers = app.__chanlunChart.chanState.segmentCenters
  assert(centers.length >= 1, '数据应产生线段中枢')

  const rects = []
  const ctx = {
    fillStyle: '', strokeStyle: '', lineWidth: 0, font: '',
    setLineDash() {},
    fillRect(...a) { rects.push({ kind: 'fill', ...a }) },
    strokeRect(...a) { rects.push({ kind: 'stroke', ...a }) },
    beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, closePath() {}, fill() {}, arc() {}, fillText() {}
  }
  const chart = {
    getVisibleRange: () => ({ realFrom: 0, realTo: 3000 }),
    getBarSpace: () => ({ gapBar: 8, halfGapBar: 4 })
  }
  const xAxis = { convertToPixel: (v) => v }
  const yAxis = { convertToPixel: (v) => 1000 - v }

  // 全部图层默认开，只跑绘制
  const o = app.__chanlunChart.state.chanOptions
  o.fractal = true; o.stroke = true; o.segment = true
  o.segmentCenter = true; o.strokeCenter = true; o.divergence = true

  const ret = app.__chanlunChart.drawChan({ ctx, chart, indicator: {}, bounding: {}, xAxis, yAxis })
  assert.strictEqual(ret, true)
  // 重跑一次（rects 清零后），全窗口下每中枢恰好 1 个填充矩形（中枢本身）
  rects.length = 0
  app.__chanlunChart.drawChan({ ctx, chart, indicator: {}, bounding: {}, xAxis, yAxis })
  const fills = rects.filter((r) => r.kind === 'fill')
  assert.strictEqual(
    fills.length,
    app.__chanlunChart.chanState.segmentCenters.length + app.__chanlunChart.chanState.strokeCenters.length,
    '全窗口下绘制全部中枢，且无额外矩形污染'
  )
})

t('drawChan：笔/线段/分型按颜色合并为单条路径（调用数下降，几何与配色不变）', () => {
  const app = loadApp()
  const bars = randomWalk(3000, 99)
  app.__chanlunChart.runChanCalc(bars)
  const chanState = app.__chanlunChart.chanState

  // 记录每次 stroke()/fill() 提交时的样式与全部子路径坐标，用于断言「合并后几何不变」
  function makeCtx() {
    const committed = []
    const counts = { beginPath: 0, stroke: 0, fill: 0, moveTo: 0, lineTo: 0, closePath: 0 }
    let subpaths = null
    let dash = ''
    const ctx = {
      fillStyle: '', strokeStyle: '', lineWidth: 0, font: '', textAlign: '', textBaseline: '',
      setLineDash(v) { dash = (v || []).join(',') },
      fillRect() {}, strokeRect() {},
      beginPath() { counts.beginPath++; subpaths = [] },
      moveTo(x, y) { counts.moveTo++; subpaths.push([[x, y]]) },
      lineTo(x, y) { counts.lineTo++; subpaths[subpaths.length - 1].push([x, y]) },
      closePath() { counts.closePath++ },
      stroke() { counts.stroke++; committed.push({ op: 'stroke', style: ctx.strokeStyle, dash, subpaths }) },
      fill() { counts.fill++; committed.push({ op: 'fill', style: ctx.fillStyle, dash, subpaths }) },
      arc() {}, fillText() {}
    }
    return { ctx, committed, counts }
  }
  const chart = {
    getVisibleRange: () => ({ realFrom: 0, realTo: 3000 }),
    getBarSpace: () => ({ gapBar: 8, halfGapBar: 4 })
  }
  const xAxis = { convertToPixel: (v) => v }
  const yAxis = { convertToPixel: (v) => 1000 - v }
  const o = app.__chanlunChart.state.chanOptions
  const LAYERS = ['fractal', 'stroke', 'segment', 'segmentCenter', 'strokeCenter', 'divergence']
  const only = (key) => { for (const k of LAYERS) o[k] = k === key }
  const draw = (ctx) => app.__chanlunChart.drawChan({ ctx, chart, indicator: {}, bounding: {}, xAxis, yAxis })
  const visible = (arr, a, b) => arr.filter((e) => e[a] <= 2999 && e[b] >= 0)

  // ---- 笔：up / down 各一条路径，各一次 stroke() ----
  only('stroke')
  let { ctx, committed, counts } = makeCtx()
  draw(ctx)
  const strokes = visible(chanState.strokes, 'fromRaw', 'toRaw')
  const strokePts = (dir) => strokes.filter((s) => s.dir === dir)
    .map((s) => [[s.fromRaw, 1000 - s.fromValue], [s.toRaw, 1000 - s.toValue]])
  assert(strokes.some((s) => s.dir === 'up') && strokes.some((s) => s.dir === 'down'), '数据应同时含上下笔')
  assert.strictEqual(counts.beginPath, 2, '笔应只建 2 条路径')
  assert.strictEqual(counts.stroke, 2, '笔应只提交 2 次 stroke()（旧实现每笔一次）')
  assert.strictEqual(counts.moveTo, strokes.length, '每笔一个子路径起点')
  assert.strictEqual(counts.lineTo, strokes.length, '每笔一条线段')
  assert.notStrictEqual(committed[0].style, committed[1].style, 'up / down 路径颜色必须不同')
  assert.strictEqual(JSON.stringify(committed[0].subpaths), JSON.stringify(strokePts('up')), 'up 笔路径几何不变')
  assert.strictEqual(JSON.stringify(committed[1].subpaths), JSON.stringify(strokePts('down')), 'down 笔路径几何不变')

  // ---- 分型：顶 / 底各一条路径，各一次 fill() ----
  only('fractal')
  ;({ ctx, committed, counts } = makeCtx())
  draw(ctx)
  const fractals = visible(chanState.fractals, 'rawMiddle', 'rawMiddle')
  const marker = Math.max(3.5, Math.min(7, 8 * 0.3))
  const fxPts = (type) => fractals.filter((f) => f.type === type).map((f) => {
    const x = f.rawMiddle
    const y = type === 'top' ? 1000 - f.high + 3 : 1000 - f.low - 3
    return type === 'top'
      ? [[x, y - marker], [x - marker, y], [x + marker, y]]
      : [[x, y + marker], [x - marker, y], [x + marker, y]]
  })
  assert(fractals.some((f) => f.type === 'top') && fractals.some((f) => f.type === 'bottom'), '数据应同时含顶底分型')
  assert.strictEqual(counts.beginPath, 2, '分型应只建 2 条路径')
  assert.strictEqual(counts.fill, 2, '分型应只提交 2 次 fill()（旧实现每个分型一次）')
  assert.strictEqual(counts.moveTo, fractals.length, '每个分型一个三角形起点')
  assert.strictEqual(counts.lineTo, fractals.length * 2, '每个分型两条边')
  assert.strictEqual(counts.closePath, fractals.length, '每个三角形必须 closePath（否则填充会连成折线）')
  assert.notStrictEqual(committed[0].style, committed[1].style, '顶 / 底路径颜色必须不同')
  assert.strictEqual(JSON.stringify(committed[0].subpaths), JSON.stringify(fxPts('top')), '顶分型路径几何不变')
  assert.strictEqual(JSON.stringify(committed[1].subpaths), JSON.stringify(fxPts('bottom')), '底分型路径几何不变')

  // ---- 线段：正常一条路径；被破坏段单独一条虚线路径 ----
  only('segment')
  ;({ ctx, committed, counts } = makeCtx())
  draw(ctx)
  const segments = visible(chanState.segments, 'fromRaw', 'toRaw')
  const segPts = (destroyed) => segments.filter((s) => (s.destroyed === true) === destroyed).map((s) => [
    [s.fromRaw, 1000 - (s.dir === 'up' ? s.from.low : s.from.high)],
    [s.toRaw, 1000 - (s.dir === 'up' ? s.to.high : s.to.low)]
  ])
  assert(segments.length >= 1, '数据应产生线段')
  assert.strictEqual(counts.stroke, 1, '无被破坏段时只提交 1 次 stroke()')
  assert.strictEqual(counts.beginPath, 1, '无被破坏段时只建 1 条路径')
  assert.strictEqual(committed[0].dash, '', '正常线段必须是实线')
  assert.strictEqual(JSON.stringify(committed[0].subpaths), JSON.stringify(segPts(false)), '正常线段几何不变')

  // 开启线段破坏扩展规则 → 出现第二条虚线路径。
  // 必须新建 app：updater 的算法 config 在创建时快照，复用旧 app 不会重算。
  const app2 = loadApp()
  app2.__chanlunChart.state.chanOptions.segmentDestroy = true
  app2.__chanlunChart.runChanCalc(bars)
  const o2 = app2.__chanlunChart.state.chanOptions
  for (const k of LAYERS) o2[k] = k === 'segment'
  const r2 = makeCtx()
  app2.__chanlunChart.drawChan({ ctx: r2.ctx, chart, indicator: {}, bounding: {}, xAxis, yAxis })
  const segs2 = visible(app2.__chanlunChart.chanState.segments, 'fromRaw', 'toRaw')
  const destroyed = segs2.filter((s) => s.destroyed === true)
  assert(destroyed.length >= 1, '扩展规则下应出现 destroyed 线段')
  assert.strictEqual(r2.counts.stroke, 2, '正常 + 被破坏各提交一次 stroke()')
  assert.strictEqual(r2.committed[0].dash, '', '正常线段必须是实线')
  assert.strictEqual(r2.committed[1].dash, '6,4', '被破坏线段必须是虚线')
  assert.notStrictEqual(r2.committed[0].style, r2.committed[1].style, '被破坏线段必须用警示色')
  assert.strictEqual(r2.counts.moveTo, segs2.length, '两条路径合起来仍覆盖全部线段')
})

t('darkStyles：红涨绿跌切换生效', () => {
  const app = loadApp()
  app.__chanlunChart.state.indOptions.chinaColors = false
  let s = app.__chanlunChart.darkStyles()
  assert.strictEqual(s.candle.bar.upColor, '#00cc00', '默认阳=绿')
  assert.strictEqual(s.indicator.bars[0].upColor, '#00cc00')
  app.__chanlunChart.state.indOptions.chinaColors = true
  s = app.__chanlunChart.darkStyles()
  assert.strictEqual(s.candle.bar.upColor, '#ef5350', '红涨绿跌阳=红')
  assert.strictEqual(s.indicator.bars[0].upColor, '#ef5350')
  app.__chanlunChart.state.indOptions.chinaColors = false
})

t('centerPalette：中枢配色跟随红涨绿跌开关', () => {
  const app = loadApp()
  const cp = app.__chanlunChart.centerPalette
  app.__chanlunChart.state.indOptions.chinaColors = false
  assert.strictEqual(cp(true).border, 'rgb(0, 204, 0)', '默认向上中枢=绿')
  assert.strictEqual(cp(false).border, 'rgb(239, 83, 80)', '默认向下中枢=红')
  app.__chanlunChart.state.indOptions.chinaColors = true
  assert.strictEqual(cp(true).border, 'rgb(239, 83, 80)', '红涨绿跌下向上中枢=红')
  assert.strictEqual(cp(false).border, 'rgb(0, 204, 0)', '红涨绿跌下向下中枢=绿')
  app.__chanlunChart.state.indOptions.chinaColors = false
})

t('drawChan：背驰比较连线为虚线；未完成笔用灰色虚线圈 + 预警标签', () => {
  const app = loadApp()
  const bars = randomWalk(3000, 99)
  app.__chanlunChart.runChanCalc(bars)
  const chanState = app.__chanlunChart.chanState
  assert(chanState.divergences.length >= 1, '数据应产生背驰')
  // 人为把首个事件标为未完成，验证视觉降级（真实尾笔也可能出现）
  chanState.divergences[0].provisional = true

  const dashCalls = []
  const texts = []
  const ctx = {
    fillStyle: '', strokeStyle: '', lineWidth: 0, font: '', textAlign: '', textBaseline: '',
    setLineDash(v) { dashCalls.push((v || []).join(',')) },
    fillRect() {}, strokeRect() {},
    beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, closePath() {}, fill() {}, arc() {},
    fillText(s) { texts.push(s) }
  }
  const chart = {
    getVisibleRange: () => ({ realFrom: 0, realTo: 3000 }),
    getBarSpace: () => ({ gapBar: 8, halfGapBar: 4 })
  }
  const xAxis = { convertToPixel: (v) => v }
  const yAxis = { convertToPixel: (v) => 1000 - v }
  const o = app.__chanlunChart.state.chanOptions
  o.fractal = false; o.stroke = false; o.segment = false; o.segmentCenter = false; o.strokeCenter = false
  o.divergence = true
  app.__chanlunChart.drawChan({ ctx, chart, indicator: {}, bounding: {}, xAxis, yAxis })

  assert(dashCalls.includes('3,3'), '比较连线必须设置虚线（setLineDash(true)）')
  assert(texts.includes('顶预警') || texts.includes('底预警'), '未完成笔应显示预警标签, got ' + JSON.stringify(texts.slice(0, 12)))
})

t('drawChan：被线段破坏规则终结的线段以虚线绘制', () => {
  const app = loadApp()
  app.__chanlunChart.state.chanOptions.segmentDestroy = true
  app.__chanlunChart.runChanCalc(randomWalk(3000, 99))
  const destroyed = app.__chanlunChart.chanState.segments.filter((s) => s.destroyed)
  assert(destroyed.length >= 1, '扩展规则下应出现 destroyed 线段')

  const dashCalls = []
  const ctx = {
    fillStyle: '', strokeStyle: '', lineWidth: 0, font: '', textAlign: '', textBaseline: '',
    setLineDash(v) { dashCalls.push((v || []).join(',')) },
    fillRect() {}, strokeRect() {},
    beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, closePath() {}, fill() {}, arc() {}, fillText() {}
  }
  const chart = {
    getVisibleRange: () => ({ realFrom: 0, realTo: 3000 }),
    getBarSpace: () => ({ gapBar: 8, halfGapBar: 4 })
  }
  const xAxis = { convertToPixel: (v) => v }
  const yAxis = { convertToPixel: (v) => 1000 - v }
  const o = app.__chanlunChart.state.chanOptions
  o.segment = true; o.segmentCenter = false; o.strokeCenter = false
  o.fractal = false; o.stroke = false; o.divergence = false
  app.__chanlunChart.drawChan({ ctx, chart, indicator: {}, bounding: {}, xAxis, yAxis })
  assert(dashCalls.includes('6,4'), '被破坏线段必须使用虚线')
})

t('drawChanDiv：MACD副图按可见背驰绘制两段面积高亮 + 虚线连接', () => {
  const app = loadApp()
  const bars = randomWalk(3000, 99)
  app.__chanlunChart.runChanCalc(bars)
  const divs = app.__chanlunChart.chanState.divergences
  assert(divs.length >= 1, '数据应产生背驰')

  let fillRectCount = 0
  let strokeCount = 0
  let text = []
  const ctx = {
    fillStyle: '', strokeStyle: '', lineWidth: 0, font: '', textAlign: '', textBaseline: '',
    setLineDash() {},
    fillRect() { fillRectCount++ },
    strokeRect() {},
    beginPath() {}, moveTo() {}, lineTo() {},
    stroke() { strokeCount++ },
    fill() {}, arc() {},
    fillText(s) { text.push(s) }
  }
  const chart = {
    getVisibleRange: () => ({ realFrom: 2500, realTo: 3000 }),
    getBarSpace: () => ({ gapBar: 8, halfGapBar: 4 })
  }
  const xAxis = { convertToPixel: (v) => v }
  const yAxis = { convertToPixel: (v) => 1000 - v }

  // 模拟 CHAN_DIV.calc 输出（hist，与副图 MACD 同一算法）
  const hist = app.chanlun.macdHistogram(bars.map((b) => b.close), 12, 26, 9)
  const indicator = { result: hist.map((h) => ({ value: h })) }
  const ret = app.__chanlunChart.drawChanDiv({ ctx, chart, indicator, bounding: {}, xAxis, yAxis })
  assert.strictEqual(ret, true)
  // 有可见背驰时：至少高亮两段面积（每段多根柱 → 多个 fillRect）并绘制虚线连接
  assert(fillRectCount > 0, '应绘制面积高亮矩形, got ' + fillRectCount)
  assert(strokeCount >= 1, '应绘制虚线连接, got ' + strokeCount)
  assert(text.some((t) => /^[AB]:/.test(t)), '应标注 A:/B: 面积数值, got ' + JSON.stringify(text))
})

t('drawChan：窗口包含中枢主体时正常绘制（不回归）', () => {
  const app = loadApp()
  const bars = randomWalk(3000, 7)
  app.__chanlunChart.runChanCalc(bars)
  const centers = app.__chanlunChart.chanState.segmentCenters

  const rects = []
  const ctx = {
    fillStyle: '', strokeStyle: '', lineWidth: 0,
    fillRect(x, y, w, h) { rects.push({ kind: 'fill', x, y, w, h }) },
    strokeRect(x, y, w, h) { rects.push({ kind: 'stroke', x, y, w, h }) },
    beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, closePath() {}, fill() {}, arc() {}, fillText() {}
  }
  const chart = {
    getVisibleRange: () => ({ realFrom: 0, realTo: 3000 }),
    getBarSpace: () => ({ gapBar: 8, halfGapBar: 4 })
  }
  const xAxis = { convertToPixel: (v) => v }
  const yAxis = { convertToPixel: (v) => 1000 - v }
  const o = app.__chanlunChart.state.chanOptions
  o.fractal = false; o.stroke = false; o.segment = false
  o.segmentCenter = true; o.strokeCenter = false

  app.__chanlunChart.drawChan({ ctx, chart, indicator: {}, bounding: {}, xAxis, yAxis })
  const fills = rects.filter((r) => r.kind === 'fill')
  assert.strictEqual(fills.length, centers.length, '全窗口下绘制全部线段中枢')
})

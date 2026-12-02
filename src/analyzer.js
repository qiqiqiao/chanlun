/*!
 * src/analyzer.js —— 增量计算模块
 *
 * 首次全量，之后 update() 精确增量 / updateLast() 回退重放。
 *   分层锚点：
 *     - merge/fractals/strokes 精确增量（O(新K线数)）
 *     - updateLast：unmerge 回退末根对 merged 的贡献后续接新值（merge 层
 *       增量），分型窗口重判、笔公共前缀重放
 *     - segments 全量重扫（锚点重扫无法覆盖“新K线推翻旧 pending/待确认段”的
 *       连锁聚合，而线段/中枢数量少，全量重扫开销可接受，且彻底避免锚漂移）
 *     - centers 全量重扫
 *     - divergences 依赖笔+线段+笔中枢，随之上游重算后全量重算（O(n) 纯函数）
 *   一致性：增量结果与 analyze(全部数据) 逐字段一致（tests 覆盖）
 *
 * 依赖注入：本模块以 core（Chanlun 命名空间）为工厂参数，
 * 浏览器中由 src/analyzer.js 加载时用全局 Chanlun 实例化，
 * Node 中由 chanlun.js 装配后调用工厂。
 */
(function (global) {
  'use strict'

  function createAnalyzerModule(core) {
    const { normalizeConfig } = core.config
    const { resumeMerge, mergeBars } = core.merge
    const { resumeFractals, rebuildFilteredFractals } = core.fractal
    const { createStrokeMachine } = core.stroke
    const { calcSegmentsFull } = core.segment
    const { calcCenters } = core.center
    const {
      macdHistogramState, macdStep,
      createDivergenceContext, calcDivergencesWithContext, refreshDivergenceTail
    } = core.divergence

    function createAnalyzer(config) {
      const cfg = normalizeConfig(config)
      let raw = [] // 完整原始K线（updateLast 回退重放需要）
      let closes = [] // 与 raw 对齐的收盘价缓存（背驰 MACD 用，避免每次重算时 map 分配）
      let hists = [] // 与 closes 对齐的 MACD 柱序列（增量维护，避免每 tick 全量重算）
      let macdCur = null // 处理完末根收盘价后的 EMA 递推状态（{emaFast, emaSlow, dea}）
      let macdPrev = null // 处理完倒数第二根后的状态（updateLast 回算末根用）
      let macdKf = 0
      let macdKs = 0
      let macdKg = 0
      // 笔/线段动量缓存：keyed by (fromRaw, toRaw, dir)，dirtyFrom = 最近一次 hists
      // 变化的最左侧下标（hists 只在尾部变化），toRaw < dirtyFrom 的窗口可复用上次结果。
      // cache = { map: Map<fromRaw, Map<toRaw*2+dirBit, number>>, dirtyFrom }。
      const momCache = { map: new Map(), dirtyFrom: Infinity }
      const MOM_CACHE_MAX_ENTRIES = 512

      // 动量缓存容量控制：map 只随 fromRaw 单调增长（K线只追加），
      // 超过上限时淘汰最早插入（最小 fromRaw）的条目，避免长时运行下内存无界增长。
      // 缓存仅是性能优化，缺失重计算即可，不影响结果一致性。
      function pruneMomCache() {
        while (momCache.map.size > MOM_CACHE_MAX_ENTRIES) {
          momCache.map.delete(momCache.map.keys().next().value)
        }
      }
      let merged = []
      let dirs = []
      let fxAll = [] // 过滤后的分型流（喂给笔状态机）
      let machine = null
      let segments = []
      let strokeCenters = []
      let segmentCenters = []
      let divergences = []
      let divCtx = null // 背驰上下文：结构未变时复用，只刷新尾部（实时热路径）
      let dataLen = 0
      let prevFilteredFxs = [] // 上轮重建后的过滤分型流（计算公共前缀）
      const fxFracEq = (a, b) => a.mi === b.mi && a.type === b.type

      const strokes = () => (machine ? machine.state.strokes : [])

      function computeResult() {
        return {
          merged,
          fractals: machine ? machine.state.endpoints : [],
          strokes: machine ? machine.state.strokes : [],
          segments,
          strokeCenters,
          segmentCenters,
          divergences,
          // 增量维护的 MACD 柱序列（只在尾部追加/末元素原地更新）。
          // 暴露给 CHAN_DIV 等消费方复用，避免每 tick 全量重算 MACD。
          hists,
          dataLen
        }
      }

      function reset() {
        raw = []
        closes = []
        hists = []
        macdCur = null
        macdPrev = null
        momCache.map.clear()
        momCache.dirtyFrom = Infinity
        merged = []
        dirs = []
        fxAll = []
        machine = null
        segments = []
        strokeCenters = []
        segmentCenters = []
        divergences = []
        divCtx = null
        dataLen = 0
        prevFilteredFxs = []
      }

      function fullInit(bars) {
        const n = bars.length
        // 一趟拷贝同时构建 raw 与 closes（旧实现 slice + map 两趟两次分配）
        const newRaw = new Array(n)
        const newCloses = new Array(n)
        for (let i = 0; i < n; i++) {
          newRaw[i] = bars[i]
          newCloses[i] = bars[i].close
        }
        raw = newRaw
        closes = newCloses
        const dcfg = cfg.divergence
        macdKf = 2 / (dcfg.macdFast + 1)
        macdKs = 2 / (dcfg.macdSlow + 1)
        macdKg = 2 / (dcfg.macdSignal + 1)
        const mst = macdHistogramState(newCloses, dcfg.macdFast, dcfg.macdSlow, dcfg.macdSignal)
        hists = mst.hists
        macdCur = mst.cur
        macdPrev = mst.prev
        momCache.map.clear()
        momCache.dirtyFrom = 0
        const m = mergeBars(raw)
        merged = m.merged
        dirs = m.dirs
        fxAll = []
        resumeFractals(fxAll, merged, 1) // 原始分型流（不含交替过滤）
        const initFiltered = rebuildFilteredFractals(fxAll)
        prevFilteredFxs = initFiltered
        machine = createStrokeMachine(cfg.bi.minGap)
        machine.replay(initFiltered, 0)
        const r = calcSegmentsFull(strokes(), cfg)
        segments = r.segments
        strokeCenters = calcCenters(strokes(), cfg)
        segmentCenters = calcCenters(segments, cfg)
        recalcDivergences()
        dataLen = bars.length
      }

      // 找到两个数组第一个不同元素的下标（公共前缀长度即“变化起点”）
      function firstDiffIndex(prev, next, eq) {
        const m = Math.min(prev.length, next.length)
        for (let i = 0; i < m; i++) {
          if (!eq(prev[i], next[i])) return i
        }
        return m
      }

      // 笔背驰依赖笔+线段+笔中枢+原始收盘价，随上游全量重算（纯函数 O(n)）
      // hists 已增量维护好，动量缓存复用未变化窗口，避免每 tick 重算整段。
      // 结构变化时必须重建 divCtx（它持有 strokes/merged/hists 引用与预计算动量）。
      function recalcDivergences() {
        divCtx = createDivergenceContext(
          strokes(), segments, strokeCenters, merged, closes, cfg, hists, momCache
        )
        divergences = calcDivergencesWithContext(divCtx)
        // 动量缓存已同步到当前 hists，重置脏区间
        momCache.dirtyFrom = Infinity
        pruneMomCache()
      }

      // 分型重判 → 交替过滤重建 → 笔重放 → 线段/中枢重扫（增量核心）
      // merge/fractal/stroke 三层精确增量；线段与两种中枢基于已增量更新的 strokes
      // 全量重扫：增量锚点重扫无法覆盖“新K线推翻旧 pending/待确认段”的连锁聚合，
      // 而线段/中枢数量少，全量重扫开销可接受，且彻底避免锚漂移。
      function recomputeTail(fromMi) {
        // fxAll 维护的是原始分型流；交替过滤整体重建，保证与全量口径一致
        resumeFractals(fxAll, merged, fromMi)
        const filteredFxs = rebuildFilteredFractals(fxAll)
        // 笔状态机公共前缀重放：仅从分型流仍一致处恢复，规避交替过滤前缀变化
        const prefixLen = prevFilteredFxs.length
          ? firstDiffIndex(prevFilteredFxs, filteredFxs, fxFracEq)
          : 0
        prevFilteredFxs = filteredFxs
        const anchor = Math.min(prefixLen, machine.snapCount() - 1, filteredFxs.length - 1)
        machine.replay(filteredFxs, anchor)
        const fullSeg = calcSegmentsFull(strokes(), cfg)
        segments = fullSeg.segments
        strokeCenters = calcCenters(strokes(), cfg)
        segmentCenters = calcCenters(segments, cfg)
        recalcDivergences()
      }

      // 追加新K线（实时行情增量主路径）
      function update(newBars) {
        if (!newBars || !newBars.length) return computeResult()
        if (!machine) {
          fullInit(newBars)
          return computeResult()
        }
        const r = resumeMerge(merged, dirs, newBars, dataLen)
        dataLen += newBars.length
        const oldLen = closes.length
        // 逐根追加（spread push 在大批量追加时可能触发参数上限）
        for (let i = 0; i < newBars.length; i++) {
          raw.push(newBars[i])
          closes.push(newBars[i].close)
          const mc = macdStep(macdCur, newBars[i].close, macdKf, macdKs, macdKg)
          macdPrev = macdCur
          macdCur = mc.cur
          hists.push(mc.hist)
        }
        // 新 K 线只在 oldLen 起追加，hists 脏区间从 oldLen 开始
        momCache.dirtyFrom = Math.min(momCache.dirtyFrom, oldLen)
        let fromMi
        if (r.pushedCount > 0) {
          fromMi = r.lastUpdated ? r.baseLen - 2 : r.baseLen - 1
        } else if (r.lastUpdated) {
          fromMi = r.baseLen - 2
        } else {
          return computeResult()
        }
        recomputeTail(fromMi)
        return computeResult()
      }

      // 回退末根原始K线对 merged 的贡献（updateLast 增量用）：
      //   - 末根独占末元素 → 弹出该元素（dirs 同步弹出）；
      //   - 末根并入末元素 → 用其余 rawIndices 以当时的合并方向 dirs[末元素]
      //     重放包含合并，得到“末根出现之前”的末元素状态。
      // 之后由调用方 resumeMerge 续接新末根，结果与“末根从未取过旧值”的
      // 全量流式合并逐字段一致。
      // 返回 false 表示内部状态与预期不符（防御），调用方应整体重建。
      function unmergeLastRaw() {
        const n = raw.length
        if (!n || !merged.length) return false
        const lastIdx = merged.length - 1
        const el = merged[lastIdx]
        const ris = el.rawIndices
        if (ris[ris.length - 1] !== n - 1) return false
        if (ris.length === 1) {
          merged.pop()
          dirs.pop()
          return true
        }
        const d = dirs[lastIdx]
        const keep = ris.length - 1
        const base = raw[ris[0]]
        let high = base.high
        let low = base.low
        let hiIdx = ris[0]
        let loIdx = ris[0]
        for (let t = 1; t < keep; t++) {
          const k = raw[ris[t]]
          const gi = ris[t]
          const prevHigh = high
          const prevLow = low
          if (d === 1) {
            // 向上：高高
            high = Math.max(high, k.high)
            low = Math.max(low, k.low)
          } else if (d === -1) {
            // 向下：低低
            high = Math.min(high, k.high)
            low = Math.min(low, k.low)
          } else {
            // 方向未知：更大区间
            high = Math.max(high, k.high)
            low = Math.min(low, k.low)
          }
          // 与 resumeMerge 同口径：只有极值真正变化时才迁移下标，相等保留原下标
          if (high !== prevHigh) hiIdx = gi
          if (low !== prevLow) loIdx = gi
        }
        el.high = high
        el.low = low
        el.hiIdx = hiIdx
        el.loIdx = loIdx
        ris.length = keep
        return true
      }

      // 替换最后一根K线（实时行情末根跳动 / 收盘定型）。
      // 实时链路下末根每个 tick 都可能原地变化（不只收盘一次），因此这里是
      // 热路径：先 unmergeLastRaw 回退末根贡献，再 resumeMerge 续接新值
      // （merge 层增量），随后只重算尾部（分型窗口重判 → 笔重放 →
      // 线段/中枢/背驰重扫）。回退的前提是 resumeFractals 能清除 merged
      // 收缩产生的过期分型（mi > merged.length-2 随窗口截断删除），
      // 否则必须整体重建——异常时回退 fullInit 保证绝不错位。
      function updateLast(newLastBar) {
        if (!machine) {
          update([newLastBar])
          return computeResult()
        }
        const n = raw.length
        if (!n) {
          fullInit([newLastBar])
          return computeResult()
        }
        // 快照 unmerge 前的尾元素，用于短路：末根在包含关系内跳动（merged 尾元素
        // 高/低/长度不变）时，分型→笔→线段→中枢整条链都不变，无需尾部重算。
        const oldClose = closes.length === n ? closes[n - 1] : null
        const snapLen = merged.length
        const snapLast = merged[snapLen - 1]
        const snapHigh = snapLast ? snapLast.high : 0
        const snapLow = snapLast ? snapLast.low : 0
        raw[n - 1] = newLastBar
        if (closes.length === n) {
          closes[n - 1] = newLastBar.close
          // 末根收盘价变化只影响最后一根 MACD 柱：用倒数第二根的状态回算（O(1)）
          const mc = macdStep(macdPrev, newLastBar.close, macdKf, macdKs, macdKg)
          macdCur = mc.cur
          hists[n - 1] = mc.hist
          momCache.dirtyFrom = Math.min(momCache.dirtyFrom, n - 1)
        }
        if (!unmergeLastRaw()) {
          fullInit(raw)
          return computeResult()
        }
        resumeMerge(merged, dirs, [newLastBar], n - 1)
        const last = merged[merged.length - 1]
        const mergedUnchanged =
          merged.length === snapLen &&
          !!last &&
          last.high === snapHigh &&
          last.low === snapLow
        if (!mergedUnchanged) {
          recomputeTail(merged.length - 2)
        } else if (oldClose !== newLastBar.close) {
          // merged 未变但原始收盘价变了：笔/线段/中枢结构完全没动，只有 MACD
          // 柱尾部变化。复用持久化的 divCtx，只刷新受影响窗口的动量与尾部背驰
          // 事件；上下文尚未建立时退回全量重算。
          if (divCtx) {
            divergences = refreshDivergenceTail(divCtx, divergences, momCache.dirtyFrom)
            momCache.dirtyFrom = Infinity
            pruneMomCache()
          } else {
            recalcDivergences()
          }
        }
        return computeResult()
      }

      return {
        update,
        updateLast,
        reset,
        get state() {
          return computeResult()
        }
      }
    }

    return { createAnalyzer }
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = createAnalyzerModule
  } else {
    global.Chanlun = global.Chanlun || {}
    global.Chanlun.analyzer = createAnalyzerModule(global.Chanlun)
  }
})(typeof window !== 'undefined' ? window : globalThis)

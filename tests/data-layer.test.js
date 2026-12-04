/*!
 * tests/data-layer.test.js —— 可靠数据层单元测试
 *
 * 全部使用假实现（假 fetch / 假 WebSocket / 假定时器），不依赖网络。
 * 覆盖：去重排序、缓存合并与上限、重试分类与退避、WS 重连与主动关闭、加载器分页与订阅。
 */
'use strict'
const dl = require('../data-layer.js')
const assert = require('assert')
const t = (name, fn) => global.__registerTest('data-layer: ' + name, fn)

function bar(ts, close) {
  return { timestamp: ts, open: close, high: close + 1, low: close - 1, close, volume: 1 }
}

// ---------------------------------------------------------------------------
t('normalizeKlines 按时间戳去重并升序', () => {
  const list = [bar(3, 3), bar(1, 1), bar(2, 2), bar(1, 100), bar(3, 300)]
  const out = dl.normalizeKlines(list)
  assert.deepStrictEqual(out.map((b) => b.timestamp), [1, 2, 3])
  assert.strictEqual(out[0].close, 100, '重复时间戳保留后者（新取数据优先）')
  assert.strictEqual(out[2].close, 300)
})

// ---------------------------------------------------------------------------
t('缓存：merge 去重合并 + 升序', () => {
  const cache = dl.createKlineCache()
  cache.set('k', [bar(1, 1), bar(3, 3)])
  cache.merge('k', [bar(2, 2), bar(3, 300), bar(4, 4)])
  const v = cache.get('k')
  assert.deepStrictEqual(v.map((b) => b.timestamp), [1, 2, 3, 4])
  assert.strictEqual(v[2].close, 300, '3 去重保留新取数据')
  assert.strictEqual(cache.size(), 1)
})

t('缓存：单键上限保留最新', () => {
  const cache = dl.createKlineCache({ maxPerKey: 5 })
  cache.set('k', [bar(1, 1), bar(2, 2), bar(3, 3), bar(4, 4), bar(5, 5), bar(6, 6), bar(7, 7)])
  assert.deepStrictEqual(cache.get('k').map((b) => b.timestamp), [3, 4, 5, 6, 7])
})

t('缓存：键数上限 LRU 淘汰', () => {
  const cache = dl.createKlineCache({ maxKeys: 3 })
  cache.set('a', [bar(1, 1)])
  cache.set('b', [bar(1, 1)])
  cache.set('c', [bar(1, 1)])
  assert.strictEqual(cache.size(), 3)
  cache.get('a') // 触碰 a → 变为最近使用
  cache.set('d', [bar(1, 1)])
  assert.strictEqual(cache.size(), 3, '超过上限淘汰最久未用')
  assert(cache.has('a'), 'a 被触碰后不被淘汰')
  assert(!cache.has('b'), 'b 最久未用被淘汰')
})

// ---------------------------------------------------------------------------
// merge 有序归并快路径：与旧版「concat + 全量去重排序」逐字段等价。
// legacyMergeCache 独立复刻旧 put + merge，不复用被测代码。
function legacyMergeCache(cur, list, maxPerKey) {
  const map = new Map()
  for (const k of cur.concat(list)) {
    if (k && typeof k.timestamp === 'number') map.set(k.timestamp, k)
  }
  return [...map.values()].sort((a, b) => a.timestamp - b.timestamp).slice(-maxPerKey)
}

t('缓存：merge 有序归并与旧版全量归一化逐字段等价（多场景）', () => {
  const maxPerKey = 8
  const scenarios = [
    { name: '尾部追加', cur: [bar(1, 1), bar(3, 3)], list: [bar(4, 4), bar(5, 5)] },
    { name: '头部插入', cur: [bar(3, 3), bar(5, 5)], list: [bar(1, 1), bar(2, 2)] },
    { name: '中间插入+乱序', cur: [bar(1, 1), bar(5, 5)], list: [bar(3, 30), bar(2, 20), bar(4, 40)] },
    { name: '同ts覆盖+新数据内重复', cur: [bar(1, 1), bar(3, 3)], list: [bar(3, 300), bar(3, 301), bar(2, 2)] },
    { name: '无效项过滤', cur: [bar(1, 1), bar(2, 2)], list: [null, undefined, { close: 9 }, bar(3, 3)] },
    { name: '空新数据', cur: [bar(1, 1)], list: [] },
    { name: '空缓存+乱序', cur: [], list: [bar(2, 2), bar(1, 1)] },
    {
      name: '触发单键截断',
      cur: [1, 2, 3, 4, 5, 6, 7].map((i) => bar(i, i)),
      list: [bar(8, 8), bar(9, 9)]
    }
  ]
  for (const s of scenarios) {
    const cache = dl.createKlineCache({ maxPerKey })
    cache.set('k', s.cur)
    const baseline = cache.get('k') // 缓存内部归一化后的真实基线
    cache.merge('k', s.list)
    assert.deepStrictEqual(cache.get('k'), legacyMergeCache(baseline, s.list, maxPerKey), s.name)
  }
})

t('缓存：merge 有序归并与全量归一化随机差分一致（300 轮）', () => {
  let seed = 20261112
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    return seed / 0x7fffffff
  }
  const maxPerKey = 40
  const cache = dl.createKlineCache({ maxPerKey })
  cache.set('k', [])
  let reference = []
  for (let round = 0; round < 300; round++) {
    const list = []
    const count = 1 + Math.floor(rnd() * 6)
    for (let i = 0; i < count; i++) {
      const ts = Math.floor(rnd() * 60)
      const r = rnd()
      if (r < 0.08) list.push(null)
      else if (r < 0.12) list.push({ close: ts }) // timestamp 非 number
      else list.push(bar(ts, ts * 10 + round))
    }
    cache.merge('k', list)
    reference = legacyMergeCache(reference, list, maxPerKey)
    assert.deepStrictEqual(cache.get('k'), reference, 'round ' + round)
  }
})

t('缓存：时间戳含 NaN 时回退全量归一化，语义不变', () => {
  const maxPerKey = 10
  const nanBar = { timestamp: NaN, open: 0, high: 1, low: -1, close: 9, volume: 1 }
  const cache = dl.createKlineCache({ maxPerKey })
  cache.set('k', [bar(1, 1), nanBar, bar(3, 3)])
  let baseline = cache.get('k')
  const list1 = [bar(2, 2), bar(4, 4)]
  cache.merge('k', list1)
  assert.deepStrictEqual(cache.get('k'), legacyMergeCache(baseline, list1, maxPerKey), '缓存含 NaN')
  baseline = cache.get('k')
  const list2 = [bar(5, 5), nanBar]
  cache.merge('k', list2)
  assert.deepStrictEqual(cache.get('k'), legacyMergeCache(baseline, list2, maxPerKey), '新数据含 NaN')
})

t('缓存：大缓存逐根追加保持有序、上限与末根刷新', () => {
  const maxPerKey = 5000
  const cache = dl.createKlineCache({ maxPerKey })
  const initial = []
  for (let i = 0; i < 3000; i++) initial.push(bar(i, i))
  cache.set('k', initial)
  for (let i = 3000; i < 3200; i++) cache.merge('k', [bar(i, i)])
  let v = cache.get('k')
  assert.strictEqual(v.length, 3200)
  assert.strictEqual(v[0].timestamp, 0)
  assert.strictEqual(v[3199].timestamp, 3199)
  // init 缓存复用补拉会重新包含末根：同时间戳必须覆盖为终值
  cache.merge('k', [bar(3199, 99999)])
  assert.strictEqual(cache.get('k')[3199].close, 99999)
  for (let i = 3200; i < 5100; i++) cache.merge('k', [bar(i, i)])
  v = cache.get('k')
  assert.strictEqual(v.length, maxPerKey)
  assert.strictEqual(v[0].timestamp, 100)
  assert.strictEqual(v[v.length - 1].timestamp, 5099)
})

t('缓存：merge 不改变 LRU 顺序与 get 副本语义', () => {
  const cache = dl.createKlineCache({ maxKeys: 2 })
  cache.set('a', [bar(1, 1)])
  cache.set('b', [bar(1, 1)])
  cache.merge('a', [bar(2, 2)]) // 与旧版一致：merge 不触碰 LRU
  cache.set('c', [bar(1, 1)])
  assert(!cache.has('a'), 'a 仍是最久未用，应被淘汰')
  assert(cache.has('b') && cache.has('c'))
  const snap = cache.get('b')
  snap.push(bar(99, 99))
  assert.strictEqual(cache.get('b').length, 1, 'get 返回副本')
})

t('缓存：merge 非数组入参保持旧版 concat 行为', () => {
  const cache = dl.createKlineCache()
  cache.set('k', [bar(1, 1)])
  cache.merge('k', bar(2, 2))
  assert.deepStrictEqual(cache.get('k').map((b) => b.timestamp), [1, 2])
})

// ---------------------------------------------------------------------------
t('重试：可重试错误按退避重试后成功', async () => {
  let attempts = 0
  const delays = []
  const retryFetch = dl.createRetryFetch({
    retries: 4,
    jitter: false,
    sleep: async (ms) => { delays.push(ms) },
    classify: (e) => ({ retryable: e.retryable !== false })
  })
  const r = await retryFetch(async () => {
    attempts++
    if (attempts < 3) throw { retryable: true, message: 'flaky' }
    return 'ok'
  })
  assert.strictEqual(r, 'ok')
  assert.strictEqual(attempts, 3)
  assert.deepStrictEqual(delays, [800, 1600], '指数退避 800 → 1600')
})

t('重试：不可重试错误立即抛出', async () => {
  const retryFetch = dl.createRetryFetch({
    retries: 3,
    classify: (e) => ({ retryable: e.retryable !== false })
  })
  let attempts = 0
  await assert.rejects(
    retryFetch(async () => { attempts++; throw { retryable: false, message: 'bad request' } }),
    (e) => e.message === 'bad request'
  )
  assert.strictEqual(attempts, 1, '不可重试不重试')
})

t('重试：次数耗尽后抛出最后错误', async () => {
  const retryFetch = dl.createRetryFetch({
    retries: 2,
    jitter: false,
    sleep: async () => {},
    classify: () => ({ retryable: true })
  })
  let attempts = 0
  await assert.rejects(retryFetch(async () => { attempts++; throw new Error('x') }))
  assert.strictEqual(attempts, 2)
})

t('重试：retries=0 保留一次初始请求且不重试', async () => {
  let attempts = 0
  const delays = []
  const retryFetch = dl.createRetryFetch({
    retries: 0,
    sleep: async (ms) => { delays.push(ms) },
    classify: () => ({ retryable: true })
  })
  await assert.rejects(retryFetch(async () => { attempts++; throw new Error('offline') }), /offline/)
  assert.strictEqual(attempts, 1, '零重试仍应执行一次初始请求')
  assert.deepStrictEqual(delays, [], '零重试不应等待后再次请求')
})

t('重试：零退避配置被尊重', async () => {
  for (const opts of [
    { baseDelay: 0 },
    { baseDelay: 100, maxDelay: 0 }
  ]) {
    let attempts = 0
    const delays = []
    const retryFetch = dl.createRetryFetch({
      ...opts,
      retries: 3,
      jitter: false,
      sleep: async (ms) => { delays.push(ms) },
      classify: () => ({ retryable: true })
    })
    await assert.rejects(retryFetch(async () => { attempts++; throw new Error('offline') }), /offline/)
    assert.strictEqual(attempts, 3)
    assert.deepStrictEqual(delays, [0, 0], '零退避应立即执行下一次尝试')
  }
})

// ---------------------------------------------------------------------------
// 假 WebSocket：可触发 onopen/onmessage/onclose
function FakeWs() {
  this.onopen = null
  this.onmessage = null
  this.onclose = null
  this.onerror = null
  this.closed = false
  this.sent = []
}
FakeWs.prototype.close = function () {
  this.closed = true
  if (this.onclose) this.onclose()
}
FakeWs.prototype.send = function (msg) {
  this.sent.push(msg)
}

t('WS：断线自动重连（退避）且 close() 后不再重连', () => {
  const connects = []
  const scheduled = []
  const received = []
  const opened = []
  const ws = dl.createReconnectingSocket('wss://x', {
    onMessage: (m) => { received.push(m) },
    onOpen: (w) => { opened.push(w) }
  }, {
    connect: (url) => {
      const w = new FakeWs()
      w.url = url
      connects.push(w)
      return w
    },
    schedule: (delay, fn) => { scheduled.push({ delay, fn }); return { delay, fn } },
    clear: () => {},
    baseDelay: 1000,
    maxDelay: 5000,
    jitter: false
  })

  // 首次连接
  assert.strictEqual(connects.length, 1)
  connects[0].onopen()
  assert.strictEqual(opened.length, 1, 'onOpen 分发')
  connects[0].onclose() // 断线
  assert.strictEqual(scheduled.length, 1)
  assert.strictEqual(scheduled[0].delay, 1000, '首次重连退避 1000ms')
  scheduled[0].fn() // 执行重连
  assert.strictEqual(connects.length, 2)
  connects[1].onclose() // 再断
  assert.strictEqual(scheduled.length, 2)
  assert.strictEqual(scheduled[1].delay, 2000, '指数退避 2000ms')
  scheduled[1].fn()
  assert.strictEqual(connects.length, 3)
  // 主动关闭 → 不再重连
  ws.close()
  connects[2].onclose()
  assert.strictEqual(scheduled.length, 2, 'close 后不再调度重连')
})

t('WS：重连触发 onReconnect，回补完成前暂停消息、完成后再重新订阅', async () => {
  const log = []
  const sockets = []
  let release
  const gate = new Promise((r) => { release = r })
  const sock = dl.createReconnectingSocket('wss://x', {
    onMessage: (m) => log.push('msg:' + m.v),
    onOpen: () => log.push('open'),
    onReconnect: async () => { log.push('reconnect'); await gate }
  }, {
    connect: () => { const w = new FakeWs(); sockets.push(w); return w },
    schedule: (d, fn) => { sock._next = fn; return {} },
    clear: () => {},
    jitter: false
  })

  sockets[0].onopen()
  assert.deepStrictEqual(log, ['open'], '首次 open 不触发 onReconnect')
  sockets[0].onclose()
  sock._next()
  sockets[1].onopen()
  await Promise.resolve()
  await Promise.resolve()
  assert(log.includes('reconnect'), '重连触发 onReconnect')

  sockets[1].onmessage({ data: '{"v":1}' }) // 回补中 → 缓冲
  assert(!log.includes('msg:1'), '回补期间消息被缓冲')
  assert.strictEqual(log.filter((e) => e === 'open').length, 1, '回补完成前不重新订阅')

  release()
  await gate
  await new Promise((r) => setTimeout(r, 0))
  assert.strictEqual(log.filter((e) => e === 'open').length, 2, '回补完成后重新订阅')
  assert(log.includes('msg:1'), '回补后放行缓冲消息')
})

t('WS：回补期间再次断线 → 陈旧回补作废且不对新 socket 抛异常', async () => {
  const sockets = []
  const opens = []
  const gates = []
  let id = 0
  let sock = null
  sock = dl.createReconnectingSocket('wss://x', {
    onMessage: () => {},
    onOpen: (s) => {
      if (s.connecting) throw new Error('InvalidStateError')
      opens.push(s.id)
    },
    onReconnect: () => new Promise((resolve) => { gates.push(resolve) })
  }, {
    connect: () => {
      const w = new FakeWs()
      w.id = ++id
      w.connecting = false
      sockets.push(w)
      return w
    },
    schedule: (d, fn) => { sock._next = fn; return {} },
    clear: () => {},
    jitter: false
  })

  sockets[0].onopen()
  assert.deepStrictEqual(opens, [1], '首次 open 订阅 socket1')

  // socket1 断线 → socket2 重连，回补挂起
  sockets[0].onclose(); sock._next(); sockets[1].onopen()
  await Promise.resolve(); await Promise.resolve()
  assert.strictEqual(gates.length, 1)

  // 回补期间又断线 → socket3 建立但仍 CONNECTING（尚未 onopen）
  sockets[1].onclose(); sock._next()
  assert.strictEqual(sockets.length, 3)
  sockets[2].connecting = true

  // 旧回补完成：使用捕获的 sock2；sock2 !== ws(sock3) → 不订阅、不抛错
  gates[0]()
  await new Promise((r) => setTimeout(r, 0))
  assert.deepStrictEqual(opens, [1], '陈旧回补不得对新 socket 订阅/发消息')

  // socket3 打开 → 自己的回补 → 完成后订阅
  sockets[2].connecting = false
  sockets[2].onopen()
  await Promise.resolve(); await Promise.resolve()
  assert.strictEqual(gates.length, 2)
  gates[1]()
  await new Promise((r) => setTimeout(r, 0))
  assert.deepStrictEqual(opens, [1, 3], '最新连接回补完成后订阅')
})

t('WS：onmessage 解析 JSON 并分发', () => {
  const received = []
  let fake = null
  dl.createReconnectingSocket('wss://x', {
    onMessage: (m) => received.push(m)
  }, {
    connect: () => { fake = new FakeWs(); return fake },
    schedule: () => { return {} },
    clear: () => {}
  })
  fake.onmessage({ data: '{"a":1}' })
  fake.onmessage({ data: 'not-json' }) // 忽略解析失败
  assert.deepStrictEqual(received, [{ a: 1 }])
})

t('WS：半开连接 onclose 永不触发时，看门狗直接调度重连', () => {
  const sockets = []
  const scheduled = []
  const timers = []
  dl.createReconnectingSocket('wss://x', {}, {
    connect: () => { const w = new FakeWs(); sockets.push(w); return w },
    schedule: (delay, fn) => { scheduled.push({ delay, fn }); return {} },
    clear: () => {},
    setTimer: (delay, fn) => { const t = { delay, fn }; timers.push(t); return t },
    clearTimer: () => {},
    idleTimeoutMs: 30000,
    heartbeatInterval: 0,
    jitter: false
  })
  assert.strictEqual(timers.length, 0, '连接打开前不启动看门狗')
  sockets[0].onopen()
  assert.strictEqual(timers.length, 1)
  assert.strictEqual(timers[0].delay, 30000, '按 idleTimeoutMs 计时')

  // 半开连接：close() 不触发 onclose（真实浏览器可能等关闭握手超时）
  const lateOnclose = sockets[0].onclose
  sockets[0].close = function () { this.closed = true }
  timers[0].fn() // 模拟 30s 没收到任何报文；close() 不触发 onclose
  assert.strictEqual(sockets[0].closed, true, '看门狗必须主动关闭静默连接')
  assert.strictEqual(scheduled.length, 1, '不得等待 onclose，必须直接调度重连')
  scheduled[0].fn()
  assert.strictEqual(sockets.length, 2, '看门狗调度后必须真正建立新连接')
  if (lateOnclose) lateOnclose()
  assert.strictEqual(scheduled.length, 1, '迟到的 onclose 不得重复调度重连')
})

t('WS：任何报文都会重置静默看门狗（含非 JSON 的 pong）', () => {
  const sockets = []
  const timers = []
  const cleared = []
  dl.createReconnectingSocket('wss://x', {}, {
    connect: () => { const w = new FakeWs(); sockets.push(w); return w },
    schedule: () => ({}),
    clear: () => {},
    setTimer: (delay, fn) => { const t = { delay, fn }; timers.push(t); return t },
    clearTimer: (t) => { cleared.push(t) },
    idleTimeoutMs: 30000,
    heartbeatInterval: 0
  })
  sockets[0].onopen()
  const first = timers[0]
  sockets[0].onmessage({ data: 'pong' }) // OKX 心跳响应：非 JSON，但证明连接活着
  assert(cleared.includes(first), '旧看门狗被清除')
  assert.strictEqual(timers.length, 2, '收到报文后重新计时')
  assert.strictEqual(sockets[0].closed, false)
})

t('WS：应用层心跳按间隔发送（OKX ping）', () => {
  const sockets = []
  const timers = []
  dl.createReconnectingSocket('wss://x', {}, {
    connect: () => { const w = new FakeWs(); sockets.push(w); return w },
    schedule: () => ({}),
    clear: () => {},
    setTimer: (delay, fn) => { const t = { delay, fn }; timers.push(t); return t },
    clearTimer: () => {},
    idleTimeoutMs: 0, // 本用例只观察心跳
    heartbeatInterval: 25000,
    heartbeatMessage: 'ping'
  })
  sockets[0].onopen()
  assert.strictEqual(timers.length, 1)
  assert.strictEqual(timers[0].delay, 25000)
  timers[0].fn()
  assert.deepStrictEqual(sockets[0].sent, ['ping'], '到点发送 ping')
  assert.strictEqual(timers.length, 2, '发送后继续调度下一次心跳')
})

// ---------------------------------------------------------------------------
// 假交易所
function FakeExchange(klinesByOpts) {
  this.label = 'Fake'
  this.calls = []
  this.periodStr = (type, span) => type + '-' + span
  this.fetchKlines = async (symbol, period, opts) => {
    this.calls.push({ symbol, period, opts })
    const key = JSON.stringify(opts)
    return klinesByOpts[key] || []
  }
  this.subscribe = (symbol, period, cb, opts) => {
    this.subCb = cb
    this.subArgs = { symbol, period }
    this.subOpts = opts
    return { close: () => { this.subClosed = true; this.subClosedCount = (this.subClosedCount || 0) + 1 } }
  }
}

function mkLoader(ex) {
  const cache = dl.createKlineCache()
  const errors = []
  const loading = []
  const dataEvts = []
  return {
    loader: dl.createKlineLoader({
      getExchange: () => ex,
      cache,
      onError: (msg) => errors.push(msg),
      onLoadingChange: (on) => loading.push(on),
      onData: () => dataEvts.push(1)
    }),
    cache,
    errors,
    loading,
    dataEvts
  }
}

t('加载器：init 无缓存 → 拉取并写缓存', async () => {
  const ex = new FakeExchange({
    '{"limit":1000}': [bar(1, 1), bar(2, 2)]
  })
  const env = mkLoader(ex)
  let cbArgs = null
  await env.loader.getBars({ type: 'init', symbol: { ticker: 'BTC' }, period: { type: 'day', span: 1 }, callback: (d, more) => { cbArgs = { d, more } } })
  assert.strictEqual(cbArgs.d.length, 2)
  assert.deepStrictEqual(cbArgs.more, { forward: true, backward: true })
  assert.strictEqual(env.cache.get('Fake:BTC:day-1').length, 2)
  assert.deepStrictEqual(env.loading, [true, false], '加载状态开合')
  assert.strictEqual(env.dataEvts.length, 1)
})

t('加载器：init 有缓存 → 补齐更新的K线（左边界固定）', async () => {
  const ex = new FakeExchange({
    // after:lastTs（= afterOf(lastTs-1)，重新包含末根）
    '{"limit":1000,"after":11}': [bar(11, 11), bar(12, 12), bar(13, 13)]
  })
  const env = mkLoader(ex)
  env.cache.set('Fake:BTC:day-1', [bar(10, 10), bar(11, 11)])
  let cbArgs = null
  await env.loader.getBars({ type: 'init', symbol: { ticker: 'BTC' }, period: { type: 'day', span: 1 }, callback: (d, more) => { cbArgs = { d, more } } })
  assert.deepStrictEqual(cbArgs.d.map((b) => b.timestamp), [10, 11, 12, 13], '缓存首根 10 保持，补齐 12/13')
  // 用 afterOf(lastTs - 1) 重新包含末根（首次缓存时末根可能未收盘）
  assert.deepStrictEqual(ex.calls[0].opts, { limit: 1000, after: 11 })
})

t('加载器：init 缓存末根重新拉取以覆盖终值（陈旧修复）', async () => {
  const ex = new FakeExchange({
    // lastTs=11 被重新包含，返回已收盘终值 104
    '{"limit":1000,"after":11}': [bar(11, 104), bar(12, 12)]
  })
  const env = mkLoader(ex)
  env.cache.set('Fake:BTC:day-1', [bar(10, 10), bar(11, 100.5)]) // 缓存末根是未收盘值
  await env.loader.getBars({ type: 'init', symbol: { ticker: 'BTC' }, period: { type: 'day', span: 1 }, callback: () => {} })
  const v = env.cache.get('Fake:BTC:day-1')
  const b11 = v.find((b) => b.timestamp === 11)
  assert.strictEqual(b11.close, 104, '末根终值必须覆盖陈旧缓存')
  assert.deepStrictEqual(v.map((b) => b.timestamp), [10, 11, 12])
})

function seqBars(from, to, closeOf) {
  const out = []
  for (let ts = from; ts <= to; ts++) out.push(bar(ts, closeOf ? closeOf(ts) : ts))
  return out
}

t('加载器：离线较久 → 循环补齐直到追平（时间断层修复）', async () => {
  const ex = new FakeExchange({})
  ex.fetchKlines = async (symbol, period, opts) => {
    ex.calls.push({ symbol, period, opts })
    if (opts.after === 11) return seqBars(11, 20)
    if (opts.after === 20) return seqBars(20, 30)
    if (opts.after === 30) return seqBars(30, 31)
    return []
  }
  const env = mkLoader(ex)
  env.cache.set('Fake:BTC:day-1', [bar(10, 10), bar(11, 11)])
  await env.loader.getBars({ type: 'init', symbol: { ticker: 'BTC' }, period: { type: 'day', span: 1 }, callback: () => {} })
  const ts = env.cache.get('Fake:BTC:day-1').map((b) => b.timestamp)
  assert.strictEqual(ts[ts.length - 1], 31, '末根追平到最新')
  assert.deepStrictEqual(ts.slice(0, 2), [10, 11], '左边界保持不变')
  assert.strictEqual(ts.length, 22, '10..31 连续无缺口')
})

t('加载器：交易所只返回最新段（有缺口）→ 丢弃缓存重载', async () => {
  let freshCalls = 0
  const ex = new FakeExchange({})
  ex.fetchKlines = async (symbol, period, opts) => {
    ex.calls.push({ symbol, period, opts })
    if (opts.after === 11) return seqBars(500, 505) // 首根 500 > lastTs 11 → 缺口
    freshCalls++
    return seqBars(500, 510) // 重载最新段
  }
  const env = mkLoader(ex)
  env.cache.set('Fake:BTC:day-1', [bar(10, 10), bar(11, 11)])
  await env.loader.getBars({ type: 'init', symbol: { ticker: 'BTC' }, period: { type: 'day', span: 1 }, callback: () => {} })
  assert.strictEqual(freshCalls, 1, '缺口触发一次完整重载')
  const ts = env.cache.get('Fake:BTC:day-1').map((b) => b.timestamp)
  assert.deepStrictEqual(ts, seqBars(500, 510).map((b) => b.timestamp), '缓存被最新段替换，无内部断层')
})

t('加载器：forward/backward 分页合并去重', async () => {
  const ex = new FakeExchange({
    '{"limit":1000,"before":11}': [bar(8, 8), bar(9, 9), bar(10, 10)],
    // backward 发 after:timestamp+1（边界排除，与 init 补齐一致）
    '{"limit":1000,"after":13}': [bar(13, 13), bar(14, 14), bar(10, 10)]
  })
  const env = mkLoader(ex)
  env.cache.set('Fake:BTC:day-1', [bar(10, 10), bar(11, 11), bar(12, 12)])
  let fwd = null
  await env.loader.getBars({ type: 'forward', timestamp: 11, symbol: { ticker: 'BTC' }, period: { type: 'day', span: 1 }, callback: (d, more) => { fwd = { d, more } } })
  assert.deepStrictEqual(fwd.more, { forward: true, backward: false })
  assert.deepStrictEqual(env.cache.get('Fake:BTC:day-1').map((b) => b.timestamp), [8, 9, 10, 11, 12], 'forward 合并去重升序')
  let bwd = null
  await env.loader.getBars({ type: 'backward', timestamp: 12, symbol: { ticker: 'BTC' }, period: { type: 'day', span: 1 }, callback: (d, more) => { bwd = { d, more } } })
  assert.deepStrictEqual(bwd.more, { forward: false, backward: true })
  assert.deepStrictEqual(env.cache.get('Fake:BTC:day-1').map((b) => b.timestamp), [8, 9, 10, 11, 12, 13, 14], 'backward 合并去重升序')
})

t('加载器：拉取失败 → onError + 空回调', async () => {
  const ex = new FakeExchange({})
  ex.fetchKlines = async () => { throw new Error('network down') }
  const env = mkLoader(ex)
  let got = null
  await env.loader.getBars({ type: 'init', symbol: { ticker: 'BTC' }, period: { type: 'day', span: 1 }, callback: (d) => { got = d } })
  assert.deepStrictEqual(got, [])
  assert.deepStrictEqual(env.errors, ['network down'])
})

t('加载器：订阅/解绑', () => {
  const ex = new FakeExchange({})
  const env = mkLoader(ex)
  const bars = []
  env.loader.subscribeBar({ symbol: { ticker: 'BTC' }, period: { type: 'day', span: 1 }, callback: (b) => bars.push(b) })
  ex.subCb({ timestamp: 1, close: 1 })
  assert.strictEqual(bars.length, 1)
  assert.strictEqual(env.dataEvts.length, 1, '订阅推送后触发 onData')
  env.loader.unsubscribeBar()
  assert.strictEqual(ex.subClosed, true)
})

t('加载器：重复订阅必须先关闭旧订阅（旧回调不再收推送）', () => {
  const ex = new FakeExchange({})
  const env = mkLoader(ex)
  const first = []
  env.loader.subscribeBar({ symbol: { ticker: 'BTC' }, period: { type: 'day', span: 1 }, callback: (b) => first.push(b) })
  const second = []
  env.loader.subscribeBar({ symbol: { ticker: 'ETH' }, period: { type: 'day', span: 1 }, callback: (b) => second.push(b) })
  assert.strictEqual(ex.subClosedCount, 1, '旧订阅必须先关闭，不得残留')
  ex.subCb(bar(1, 1))
  assert.deepStrictEqual(first, [], '旧回调不得再收到推送')
  assert.strictEqual(second.length, 1, '只有最新订阅的回调收到推送')
})

t('加载器：换到不支持订阅的交易所（早退）也必须关闭旧订阅并失效回补', async () => {
  const ex = new FakeExchange({})
  let current = ex
  const cache = dl.createKlineCache()
  const errors = []
  const loader = dl.createKlineLoader({
    getExchange: () => current,
    cache,
    onError: (msg) => errors.push(msg),
    onData: () => {}
  })
  const bars = []
  loader.subscribeBar({ symbol: { ticker: 'BTC' }, period: { type: 'day', span: 1 }, callback: (b) => bars.push(b) })
  const oldOnReconnect = ex.subOpts.onReconnect
  cache.set('Fake:BTC:day-1', [bar(10, 10), bar(11, 11)])

  // 切到没有 subscribe 的交易所：subscribeBar 走早退路径
  current = { label: 'NoSub', periodStr: (type, span) => type + '-' + span, fetchKlines: async () => [] }
  loader.subscribeBar({ symbol: { ticker: 'ETH' }, period: { type: 'day', span: 1 }, callback: (b) => bars.push(b) })
  assert.strictEqual(ex.subClosed, true, '早退路径也必须关闭旧订阅（否则旧 socket 继续往新图表推数据）')

  // 旧代际的重连回补不得再打到新图表
  await oldOnReconnect()
  assert.deepStrictEqual(bars, [], '旧代际回补必须失效')
  assert.deepStrictEqual(errors, [], '旧代际回补不得再上报错误')
})

t('加载器：实时订阅同步缓存并按时间戳覆盖', () => {
  const ex = new FakeExchange({})
  const env = mkLoader(ex)
  const key = 'Fake:BTC:day-1'
  env.cache.set(key, [bar(1, 10)])
  const updates = []
  env.loader.subscribeBar({
    symbol: { ticker: 'BTC' },
    period: { type: 'day', span: 1 },
    callback: (b) => updates.push(b)
  })

  ex.subCb(bar(1, 11)) // 更新当前未收盘 K 线
  ex.subCb(bar(2, 20)) // 新时间戳追加
  const cached = env.cache.get(key)
  assert.deepStrictEqual(cached.map((b) => b.timestamp), [1, 2])
  assert.strictEqual(cached[0].close, 11, '同时间戳实时值覆盖旧缓存')
  assert.strictEqual(cached[1].close, 20, '新 K 线写入缓存')
  assert.strictEqual(updates.length, 2, '图表订阅回调仍收到每条实时更新')
})

t('加载器：WS 重连 → REST 回补断线期间的K线', async () => {
  const all = [bar(10, 10), bar(11, 11), bar(12, 12), bar(13, 13), bar(14, 14), bar(15, 15)]
  const ex = new FakeExchange({})
  ex.fetchKlines = async (symbol, period, opts) => {
    ex.calls.push({ symbol, period, opts })
    if (opts.before !== undefined) return all.filter((b) => b.timestamp <= opts.before)
    return all.slice(-4) // 最新一页：12..15
  }
  const env = mkLoader(ex)
  const key = 'Fake:BTC:day-1'
  env.cache.set(key, [bar(10, 10), bar(11, 11)])
  const got = []
  env.loader.subscribeBar({
    symbol: { ticker: 'BTC' },
    period: { type: 'day', span: 1 },
    callback: (b) => got.push(b.timestamp)
  })
  assert.strictEqual(typeof ex.subOpts.onReconnect, 'function', '订阅时应下传 onReconnect')
  await ex.subOpts.onReconnect()
  // 含末根 11（刷新终值）→ 12..15；按升序逐根喂给图表
  assert.deepStrictEqual(got, [11, 12, 13, 14, 15])
  assert.deepStrictEqual(
    env.cache.get(key).map((b) => b.timestamp),
    [10, 11, 12, 13, 14, 15],
    '回补结果写入缓存'
  )
})

t('加载器：WS 重连回补失败 → 上报错误并恢复订阅流程', async () => {
  const ex = new FakeExchange({})
  ex.fetchKlines = async () => { throw new Error('REST unavailable') }
  const env = mkLoader(ex)
  env.cache.set('Fake:BTC:day-1', [bar(10, 10), bar(11, 11)])
  env.loader.subscribeBar({
    symbol: { ticker: 'BTC' },
    period: { type: 'day', span: 1 },
    callback: () => {}
  })

  // 回补错误被 loader 消化并报告；回调正常结束后，socket 层可继续放行 WS 消息。
  await ex.subOpts.onReconnect()
  assert.deepStrictEqual(env.errors, ['重连行情回补失败：REST unavailable'])
})

t('加载器：回补锚点随实时末根推进（只补断线缺口）', async () => {
  const all = []
  for (let ts = 1; ts <= 20; ts++) all.push(bar(ts, ts))
  const ex = new FakeExchange({})
  ex.fetchKlines = async (symbol, period, opts) => {
    ex.calls.push({ symbol, period, opts })
    if (opts.before !== undefined) return all.filter((b) => b.timestamp <= opts.before)
    return all.slice(-5) // 最新：16..20
  }
  const env = mkLoader(ex)
  env.cache.set('Fake:BTC:day-1', [bar(1, 1), bar(10, 10)])
  const got = []
  env.loader.subscribeBar({
    symbol: { ticker: 'BTC' },
    period: { type: 'day', span: 1 },
    callback: (b) => got.push(b.timestamp)
  })
  // 实时推进到 18（期间 WS 已收到），回补应从 18 起而非缓存里的 10
  ex.subCb(bar(18, 18))
  got.length = 0
  await ex.subOpts.onReconnect()
  assert.deepStrictEqual(got, [18, 19, 20], '只补 18 之后的缺口（含 18 刷新）')
})

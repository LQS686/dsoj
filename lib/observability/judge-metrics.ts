/**
 * lib/observability/judge-metrics.ts
 * 判题耗时直方图（进程内，供 /api/metrics 输出 Prometheus 文本）。
 *
 * 为什么需要：现在只有「队列 waiting/active」这类 gauge，判题到底是编译慢还是
 * 某个测点慢完全看不出来；出问题只能翻日志（日志是 JSON，没法直接算分位）。
 *
 * 设计：
 *   - 只保留固定桶（见 BUCKETS），内存占用恒定（O(桶数)），不保存单条样本；
 *   - 总量（count/sum）与桶计数一起输出，Prometheus 侧可直接算分位；
 *   - 纯内存、无锁：Node 单线程，递增不会丢；
 *   - 进程重启即清零（与其它进程内指标一致）。
 */

/** 桶上界（秒），最后自动追加 +Inf */
export const JUDGE_BUCKETS_SEC = [0.1, 0.25, 0.5, 1, 2, 3, 5, 10, 20, 30, 60] as const

interface Histogram {
  counts: number[]
  count: number
  sum: number
}

function createHistogram(): Histogram {
  return { counts: new Array(JUDGE_BUCKETS_SEC.length).fill(0), count: 0, sum: 0 }
}

interface JudgeMetricsState {
  total: Histogram
  compile: Histogram
}

const state: JudgeMetricsState = (() => {
  const g = globalThis as typeof globalThis & { __judgeMetrics?: JudgeMetricsState }
  if (!g.__judgeMetrics) {
    g.__judgeMetrics = { total: createHistogram(), compile: createHistogram() }
  }
  return g.__judgeMetrics
})()

function observe(hist: Histogram, seconds: number): void {
  if (!Number.isFinite(seconds) || seconds < 0) return
  hist.count++
  hist.sum += seconds
  for (let i = 0; i < JUDGE_BUCKETS_SEC.length; i++) {
    if (seconds <= JUDGE_BUCKETS_SEC[i]) {
      hist.counts[i]++
      return
    }
  }
  // 超过最大桶：只计入 count/sum（+Inf 桶由渲染时补）
}

/** 记录一次判题耗时（毫秒） */
export function recordJudgeTiming(input: { totalMs: number; compileMs?: number }): void {
  observe(state.total, input.totalMs / 1000)
  if (typeof input.compileMs === 'number' && input.compileMs >= 0) {
    observe(state.compile, input.compileMs / 1000)
  }
}

export function getJudgeMetrics(): {
  total: {
    buckets: ReadonlyArray<{ le: number | '+Inf'; count: number }>
    count: number
    sum: number
  }
  compile: {
    buckets: ReadonlyArray<{ le: number | '+Inf'; count: number }>
    count: number
    sum: number
  }
} {
  const render = (hist: Histogram) => {
    // Prometheus 的 _bucket 必须是**累积**语义（le = 耗时 ≤ le 的样本数），
    // 而我们只在第一个命中的桶上 +1，所以这里要做前缀和。
    let cumulative = 0
    const buckets: { le: number | '+Inf'; count: number }[] = JUDGE_BUCKETS_SEC.map((le, i) => {
      cumulative += hist.counts[i]
      return { le, count: cumulative }
    })
    buckets.push({ le: '+Inf', count: hist.count })
    return { buckets, count: hist.count, sum: hist.sum }
  }
  return { total: render(state.total), compile: render(state.compile) }
}

/** 仅供测试：清零 */
export function resetJudgeMetrics(): void {
  state.total = createHistogram()
  state.compile = createHistogram()
}

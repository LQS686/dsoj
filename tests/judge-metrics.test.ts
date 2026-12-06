/**
 * tests/judge-metrics.test.ts
 * 判题耗时直方图：桶累积语义、+Inf、超最大桶、非法输入、compile 独立统计。
 */
import { describe, it, expect, beforeEach } from 'vitest'
import {
  recordJudgeTiming,
  getJudgeMetrics,
  resetJudgeMetrics,
  JUDGE_BUCKETS_SEC,
} from '@/lib/observability/judge-metrics'

function bucketOf(hist: ReturnType<typeof getJudgeMetrics>['total'], le: number | '+Inf'): number {
  const hit = hist.buckets.find((b) => b.le === le)
  if (!hit) throw new Error(`bucket ${String(le)} not found`)
  return hit.count
}

describe('判题耗时直方图', () => {
  beforeEach(() => {
    resetJudgeMetrics()
  })

  it('默认全 0', () => {
    const m = getJudgeMetrics()
    expect(m.total.count).toBe(0)
    expect(m.total.sum).toBe(0)
    expect(bucketOf(m.total, '+Inf')).toBe(0)
  })

  it('桶是累积语义（le 表示 ≤ le 的样本数）', () => {
    recordJudgeTiming({ totalMs: 50, compileMs: 5 }) // 0.05s
    recordJudgeTiming({ totalMs: 300, compileMs: 20 }) // 0.3s
    recordJudgeTiming({ totalMs: 2500, compileMs: 500 }) // 2.5s
    recordJudgeTiming({ totalMs: 90_000, compileMs: 60_000 }) // 90s，超过最大桶

    const m = getJudgeMetrics()
    expect(m.total.count).toBe(4)
    expect(m.total.sum).toBeCloseTo(92.85, 5)

    expect(bucketOf(m.total, 0.1)).toBe(1) // 0.05
    expect(bucketOf(m.total, 0.25)).toBe(1)
    expect(bucketOf(m.total, 0.5)).toBe(2) // + 0.3
    expect(bucketOf(m.total, 3)).toBe(3) // + 2.5
    expect(bucketOf(m.total, 60)).toBe(3)
    expect(bucketOf(m.total, '+Inf')).toBe(4) // 90s 落在这里

    // compile 独立统计
    expect(m.compile.count).toBe(4)
    expect(bucketOf(m.compile, 0.1)).toBe(2) // 0.005 + 0.02
    expect(bucketOf(m.compile, '+Inf')).toBe(4)
  })

  it('负数 / NaN 被忽略（不污染统计）', () => {
    recordJudgeTiming({ totalMs: -100 })
    recordJudgeTiming({ totalMs: Number.NaN })
    const m = getJudgeMetrics()
    expect(m.total.count).toBe(0)
    expect(m.total.sum).toBe(0)
  })

  it('未提供 compileMs 时只记总耗时', () => {
    recordJudgeTiming({ totalMs: 1200 })
    const m = getJudgeMetrics()
    expect(m.total.count).toBe(1)
    expect(m.compile.count).toBe(0)
  })

  it('桶上界单调递增（防止配置写错）', () => {
    for (let i = 1; i < JUDGE_BUCKETS_SEC.length; i++) {
      expect(JUDGE_BUCKETS_SEC[i]).toBeGreaterThan(JUDGE_BUCKETS_SEC[i - 1])
    }
  })
})

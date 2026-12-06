import { beforeEach, describe, expect, it, vi } from 'vitest'

const prismaMock = vi.hoisted(() => ({
  classAssignmentProblemProgress: {
    findMany: vi.fn(),
    update: vi.fn(),
    create: vi.fn(),
  },
  classAssignment: { findUnique: vi.fn() },
}))

vi.mock('@/lib/prisma', () => ({ prisma: prismaMock }))

import { syncTiming, finalizeTiming } from '../lib/gamification/timing'

type Progress = {
  id: string
  timeStarted: Date
  timeElapsedMs: number
  isPaused: boolean
  completedAt: Date | null
  finalTimeMs: number | null
  updatedAt: Date
}

function makeProgress(overrides: Partial<Progress> = {}): Progress {
  const now = Date.now()
  return {
    id: 'p1',
    timeStarted: new Date(now - 10 * 60_000),
    timeElapsedMs: 0,
    isPaused: false,
    completedAt: null,
    finalTimeMs: null,
    updatedAt: new Date(now),
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  prismaMock.classAssignmentProblemProgress.update.mockImplementation(
    async ({ data }: { data: Partial<Progress> }) => ({ ...makeProgress(), ...data })
  )
  prismaMock.classAssignmentProblemProgress.create.mockImplementation(
    async ({ data }: { data: Partial<Progress> }) => ({ ...makeProgress(), ...data })
  )
  prismaMock.classAssignment.findUnique.mockResolvedValue({ endTime: null })
})

describe('计时记账（前端计时 / 服务端只存）', () => {
  it('首次上报会创建记录并保存上报值', async () => {
    prismaMock.classAssignmentProblemProgress.findMany.mockResolvedValue([])
    prismaMock.classAssignmentProblemProgress.create.mockResolvedValue(
      makeProgress({ timeElapsedMs: 5000 })
    )

    await syncTiming('a1', 'p1', 'u1', 5000, false, null)

    expect(prismaMock.classAssignmentProblemProgress.create).toHaveBeenCalledTimes(1)
    const data = prismaMock.classAssignmentProblemProgress.create.mock.calls[0][0].data
    expect(data.timeElapsedMs).toBe(5000)
  })

  it('只增不减：上报值变小时保留已记录值', async () => {
    prismaMock.classAssignmentProblemProgress.findMany.mockResolvedValue([
      makeProgress({ timeElapsedMs: 60_000 }),
    ])

    await syncTiming('a1', 'p1', 'u1', 10_000, false, null)

    const data = prismaMock.classAssignmentProblemProgress.update.mock.calls[0][0].data
    expect(data.timeElapsedMs).toBe(60_000)
  })

  it('超过墙钟上限（含容差）时封顶', async () => {
    const now = Date.now()
    prismaMock.classAssignmentProblemProgress.findMany.mockResolvedValue([
      makeProgress({ timeStarted: new Date(now - 60_000), timeElapsedMs: 0 }),
    ])

    await syncTiming('a1', 'p1', 'u1', 10 * 60_000, false, null)

    const data = prismaMock.classAssignmentProblemProgress.update.mock.calls[0][0].data
    // 60s 实际经过 + 10s 容差
    expect(data.timeElapsedMs).toBeLessThanOrEqual(70_000)
    expect(data.timeElapsedMs).toBeGreaterThanOrEqual(65_000)
  })

  it('已完成记录不接受增长（幂等返回）', async () => {
    const done = makeProgress({
      completedAt: new Date(),
      finalTimeMs: 42_000,
      timeElapsedMs: 42_000,
    })
    prismaMock.classAssignmentProblemProgress.findMany.mockResolvedValue([done])

    const result = await syncTiming('a1', 'p1', 'u1', 999_999, false, null)

    expect(result?.timeElapsedMs).toBe(42_000)
    expect(prismaMock.classAssignmentProblemProgress.update).not.toHaveBeenCalled()
  })

  it('AC 结算：最终用时限到作业结束时间', async () => {
    const now = Date.now()
    // 作业 5 分钟前结束，前端上报 30 分钟
    prismaMock.classAssignment.findUnique.mockResolvedValue({ endTime: new Date(now - 5 * 60_000) })
    prismaMock.classAssignmentProblemProgress.findMany.mockResolvedValue([
      makeProgress({ timeStarted: new Date(now - 40 * 60_000), timeElapsedMs: 30 * 60_000 }),
    ])

    const finalMs = await finalizeTiming('a1', 'p1', 'u1')

    // 40min - 5min = 35min，上报 30min 未超上限 → 取 30min
    expect(finalMs).toBeGreaterThanOrEqual(30 * 60_000 - 1000)
  })
})

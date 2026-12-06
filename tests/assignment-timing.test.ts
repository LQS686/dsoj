import { beforeEach, describe, expect, it, vi } from 'vitest'

const prismaMock = vi.hoisted(() => ({
  classAssignmentProblemProgress: {
    findMany: vi.fn(),
    update: vi.fn(),
    create: vi.fn(),
  },
  classAssignment: {
    findUnique: vi.fn(),
  },
}))

vi.mock('@/lib/prisma', () => ({ prisma: prismaMock }))

import {
  finalizeTiming,
  getProgress,
  heartbeatTiming,
  pauseTiming,
  startOrResumeTiming,
} from '../lib/gamification/timing'

type Progress = {
  id: string
  assignmentId: string
  problemId: string
  userId: string
  timeStarted: Date
  timeElapsedMs: number
  lastResumedAt: Date | null
  isPaused: boolean
  completedAt: Date | null
  finalTimeMs: number | null
  createdAt: Date
  updatedAt: Date
}

function makeProgress(overrides: Partial<Progress> = {}): Progress {
  const now = Date.now()
  return {
    id: 'progress-1',
    assignmentId: 'assignment-1',
    problemId: 'problem-1',
    userId: 'user-1',
    timeStarted: new Date(now - 10 * 60_000),
    timeElapsedMs: 1_000,
    lastResumedAt: new Date(now - 5 * 60_000),
    isPaused: false,
    completedAt: null,
    finalTimeMs: null,
    createdAt: new Date(now - 10 * 60_000),
    updatedAt: new Date(now - 5 * 60_000),
    ...overrides,
  }
}

function mockUpdateEcho() {
  prismaMock.classAssignmentProblemProgress.update.mockImplementation(
    async ({ where, data }: { where: { id: string }; data: Partial<Progress> }) => ({
      ...makeProgress(),
      id: where.id,
      ...data,
    })
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  mockUpdateEcho()
  prismaMock.classAssignment.findUnique.mockResolvedValue({ endTime: null })
})

describe('班级作业计时（墙钟语义：后台时间计入）', () => {
  it('运行中的记录即使很久没心跳，也按真实时间累计（不再截断到最后活跃时间）', async () => {
    const row = makeProgress({
      lastResumedAt: new Date(Date.now() - 10 * 60_000),
      updatedAt: new Date(Date.now() - 9 * 60_000), // 9 分钟没心跳（旧实现会截断）
      timeElapsedMs: 1_000,
    })
    prismaMock.classAssignmentProblemProgress.findMany.mockResolvedValue([row])

    const result = await getProgress('assignment-1', 'problem-1', 'user-1')

    expect(result?.isPaused).toBe(false)
    expect(result?.lastResumedAt).not.toBeNull()
    // 1000 + 10min 全部计入（允许几百毫秒误差）
    expect(result?.timeElapsedMs).toBeGreaterThanOrEqual(1_000 + 10 * 60_000)
    expect(result?.timeElapsedMs).toBeLessThan(1_000 + 10 * 60_000 + 5_000)
  })

  it('恢复已暂停的记录时，从当前时刻继续累加（不把暂停时长算进去）', async () => {
    const paused = makeProgress({
      isPaused: true,
      lastResumedAt: null,
      timeElapsedMs: 60_000,
    })
    prismaMock.classAssignmentProblemProgress.findMany.mockResolvedValue([paused])

    const before = Date.now()
    const result = await startOrResumeTiming('assignment-1', 'problem-1', 'user-1')
    const after = Date.now()

    expect(prismaMock.classAssignmentProblemProgress.update).toHaveBeenCalledTimes(1)
    const data = prismaMock.classAssignmentProblemProgress.update.mock.calls[0][0].data
    expect(data.isPaused).toBe(false)
    expect(data).not.toHaveProperty('timeElapsedMs') // 恢复时不动累计值
    const resumedAt = new Date(data.lastResumedAt).getTime()
    expect(resumedAt).toBeGreaterThanOrEqual(before)
    expect(resumedAt).toBeLessThanOrEqual(after)
    expect(result?.isPaused).toBe(false)
  })

  it('对已在计时的记录重复 start：只刷新 updatedAt，幂等', async () => {
    const running = makeProgress()
    prismaMock.classAssignmentProblemProgress.findMany.mockResolvedValue([running])

    await startOrResumeTiming('assignment-1', 'problem-1', 'user-1')

    const data = prismaMock.classAssignmentProblemProgress.update.mock.calls[0][0].data
    expect(Object.keys(data)).toEqual(['updatedAt'])
  })

  it('暂停时一并暂停同键的所有运行中记录，避免幽灵计时', async () => {
    const first = makeProgress({ id: 'p1', lastResumedAt: new Date(Date.now() - 10_000) })
    const other = makeProgress({ id: 'p2', lastResumedAt: new Date(Date.now() - 60_000) })
    prismaMock.classAssignmentProblemProgress.findMany
      .mockResolvedValueOnce([first, other])
      .mockResolvedValueOnce([
        { ...first, isPaused: true, lastResumedAt: null },
        { ...other, isPaused: true, lastResumedAt: null },
      ])

    const result = await pauseTiming('assignment-1', 'problem-1', 'user-1')

    expect(prismaMock.classAssignmentProblemProgress.update).toHaveBeenCalledTimes(2)
    expect(result?.isPaused).toBe(true)
    expect(result?.lastResumedAt).toBeNull()
  })

  it('作业结束时暂停会截到 endTime（结束后的停留不计入）', async () => {
    const now = Date.now()
    const endMs = now - 60_000 // 作业 1 分钟前结束
    const row = makeProgress({
      timeElapsedMs: 0,
      lastResumedAt: new Date(now - 10 * 60_000),
      timeStarted: new Date(now - 10 * 60_000),
    })
    prismaMock.classAssignmentProblemProgress.findMany.mockResolvedValue([row])

    await pauseTiming('assignment-1', 'problem-1', 'user-1', endMs)

    const data = prismaMock.classAssignmentProblemProgress.update.mock.calls[0][0].data
    // 只累计到 endTime：10min - 1min = 9min
    expect(data.timeElapsedMs).toBeGreaterThanOrEqual(9 * 60_000 - 1000)
    expect(data.timeElapsedMs).toBeLessThanOrEqual(9 * 60_000 + 1000)
    expect(data.isPaused).toBe(true)
  })

  it('心跳只更新 updatedAt，不改累计时间', async () => {
    const row = makeProgress()
    prismaMock.classAssignmentProblemProgress.findMany.mockResolvedValue([row])

    await heartbeatTiming('assignment-1', 'problem-1', 'user-1')

    const data = prismaMock.classAssignmentProblemProgress.update.mock.calls[0][0].data
    expect(Object.keys(data)).toEqual(['updatedAt'])
  })

  it('心跳返回实时用时（不能把落库值回给前端，否则显示会倒退）', async () => {
    const row = makeProgress({
      timeElapsedMs: 1_000,
      lastResumedAt: new Date(Date.now() - 5 * 60_000),
    })
    prismaMock.classAssignmentProblemProgress.findMany.mockResolvedValue([row])

    const result = await heartbeatTiming('assignment-1', 'problem-1', 'user-1')

    // 落库值只有 1s，实时值应包含本次运行的 5min
    expect(result?.timeElapsedMs).toBeGreaterThanOrEqual(5 * 60_000)
  })

  it('对已在计时的记录重复 start：返回实时用时', async () => {
    const running = makeProgress({
      timeElapsedMs: 2_000,
      lastResumedAt: new Date(Date.now() - 3 * 60_000),
    })
    prismaMock.classAssignmentProblemProgress.findMany.mockResolvedValue([running])

    const result = await startOrResumeTiming('assignment-1', 'problem-1', 'user-1')

    expect(result?.timeElapsedMs).toBeGreaterThanOrEqual(3 * 60_000)
  })
  it('首次 AC 结算：运行中的记录按当前时间冻结 finalTimeMs', async () => {
    const now = Date.now()
    const row = makeProgress({
      timeElapsedMs: 60_000,
      lastResumedAt: new Date(now - 120_000),
    })
    prismaMock.classAssignmentProblemProgress.findMany.mockResolvedValue([row])

    const finalMs = await finalizeTiming('assignment-1', 'problem-1', 'user-1')

    // 1min 已累计 + 2min 本次运行 = 3min
    expect(finalMs).toBeGreaterThanOrEqual(3 * 60_000 - 1000)
    expect(finalMs).toBeLessThanOrEqual(3 * 60_000 + 1000)
    const data = prismaMock.classAssignmentProblemProgress.update.mock.calls[0][0].data
    expect(data.completedAt).toBeInstanceOf(Date)
    expect(data.isPaused).toBe(true)
    expect(data.finalTimeMs).toBe(finalMs)
  })

  it('作业已结束时才 AC：最终用时不包含结束后的时间', async () => {
    const now = Date.now()
    const endMs = now - 5 * 60_000 // 作业 5 分钟前结束
    prismaMock.classAssignment.findUnique.mockResolvedValue({ endTime: new Date(endMs) })
    const row = makeProgress({
      timeElapsedMs: 0,
      lastResumedAt: new Date(now - 20 * 60_000),
    })
    prismaMock.classAssignmentProblemProgress.findMany.mockResolvedValue([row])

    const finalMs = await finalizeTiming('assignment-1', 'problem-1', 'user-1')

    // 20min - 5min = 15min
    expect(finalMs).toBeGreaterThanOrEqual(15 * 60_000 - 1000)
    expect(finalMs).toBeLessThanOrEqual(15 * 60_000 + 1000)
  })

  it('已完成记录：重复 finalize 幂等返回原值', async () => {
    const done = makeProgress({
      completedAt: new Date(),
      finalTimeMs: 42_000,
      isPaused: true,
      lastResumedAt: null,
    })
    prismaMock.classAssignmentProblemProgress.findMany.mockResolvedValue([done])

    const finalMs = await finalizeTiming('assignment-1', 'problem-1', 'user-1')

    expect(finalMs).toBe(42_000)
    expect(prismaMock.classAssignmentProblemProgress.update).not.toHaveBeenCalled()
  })
})

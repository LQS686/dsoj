import { beforeEach, describe, expect, it, vi } from 'vitest'

const pauseTimingMock = vi.hoisted(() => vi.fn(async () => null))
const prismaMock = vi.hoisted(() => ({
  classAssignmentProblemProgress: {
    findMany: vi.fn(async (): Promise<Array<{ problemId: string }>> => []),
  },
}))

vi.mock('server-only', () => ({}))
vi.mock('@/lib/gamification/timing', () => ({ pauseTiming: pauseTimingMock }))
vi.mock('@/lib/prisma', () => ({ prisma: prismaMock }))

import {
  bindTimingSession,
  unbindAllForSocket,
  unbindTimingSession,
  resetTimingSessionsForTest,
} from '../lib/class/timing-sessions'

const meta = (problemId = 'p1') => ({
  userId: 'u1',
  assignmentId: 'a1',
  problemId,
})

beforeEach(() => {
  vi.clearAllMocks()
  resetTimingSessionsForTest()
  prismaMock.classAssignmentProblemProgress.findMany.mockResolvedValue([])
})

describe('作业计时在线会话注册表', () => {
  it('同一作业绑定新题时，暂停其它正在计时的题', async () => {
    prismaMock.classAssignmentProblemProgress.findMany.mockResolvedValueOnce([{ problemId: 'p1' }])

    await bindTimingSession('s1', meta('p2'))

    expect(pauseTimingMock).toHaveBeenCalledTimes(1)
    expect(pauseTimingMock).toHaveBeenCalledWith('a1', 'p1', 'u1')
    expect(prismaMock.classAssignmentProblemProgress.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ problemId: { not: 'p2' }, isPaused: false }),
      })
    )
  })

  it('同一道题被两个标签绑定：关掉一个不暂停，全关才暂停', async () => {
    await bindTimingSession('s1', meta())
    await bindTimingSession('s2', meta())
    expect(pauseTimingMock).not.toHaveBeenCalled()

    await unbindAllForSocket('s1')
    expect(pauseTimingMock).not.toHaveBeenCalled()

    await unbindAllForSocket('s2')
    expect(pauseTimingMock).toHaveBeenCalledTimes(1)
    expect(pauseTimingMock).toHaveBeenCalledWith('a1', 'p1', 'u1')
  })

  it('显式 unbind（关标签/切题）会暂停', async () => {
    await bindTimingSession('s1', meta())
    await unbindTimingSession('s1', meta())

    expect(pauseTimingMock).toHaveBeenCalledTimes(1)
    expect(pauseTimingMock).toHaveBeenCalledWith('a1', 'p1', 'u1')
  })

  it('没有绑定的 socket 断开：不产生暂停操作', async () => {
    await unbindAllForSocket('unknown')
    expect(pauseTimingMock).not.toHaveBeenCalled()
  })

  it('断线后重新绑定不会重复暂停，且可继续绑定', async () => {
    await bindTimingSession('s1', meta())
    await unbindAllForSocket('s1')
    expect(pauseTimingMock).toHaveBeenCalledTimes(1)

    await bindTimingSession('s2', meta())
    expect(pauseTimingMock).toHaveBeenCalledTimes(1)

    await unbindAllForSocket('s2')
    expect(pauseTimingMock).toHaveBeenCalledTimes(2)
  })
})

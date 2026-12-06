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
  })

  it('同一道题两个标签：显式关掉一个不暂停，最后一个解绑才暂停', async () => {
    await bindTimingSession('s1', meta())
    await bindTimingSession('s2', meta())
    expect(pauseTimingMock).not.toHaveBeenCalled()

    await unbindTimingSession('s1', meta())
    expect(pauseTimingMock).not.toHaveBeenCalled()

    await unbindTimingSession('s2', meta())
    expect(pauseTimingMock).toHaveBeenCalledTimes(1)
    expect(pauseTimingMock).toHaveBeenCalledWith('a1', 'p1', 'u1')
  })

  it('断网/崩溃（socket 断开）不暂停计时：页面还开着就继续按墙钟累计', async () => {
    await bindTimingSession('s1', meta())
    await unbindAllForSocket('s1')

    expect(pauseTimingMock).not.toHaveBeenCalled()
  })

  it('没有绑定的 socket 断开：无副作用', async () => {
    await unbindAllForSocket('unknown')
    expect(pauseTimingMock).not.toHaveBeenCalled()
  })

  it('断线重连后重新绑定，不会误暂停；之后显式解绑才暂停一次', async () => {
    await bindTimingSession('s1', meta())
    await unbindAllForSocket('s1')
    expect(pauseTimingMock).not.toHaveBeenCalled()

    await bindTimingSession('s2', meta())
    expect(pauseTimingMock).not.toHaveBeenCalled()

    await unbindTimingSession('s2', meta())
    expect(pauseTimingMock).toHaveBeenCalledTimes(1)
  })
})

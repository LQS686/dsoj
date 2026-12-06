/**
 * lib/class/timing-sessions.ts
 * 作业计时的「在线会话」注册表（进程内）。
 *
 * 背景（2026-12 计时语义定稿）：
 *   - 浏览器切后台/最小化 → **继续计时**（不监听 visibilitychange）；
 *   - 正常操作（切题、关标签、关浏览器、离开题目页）→ 立即暂停（客户端显式 pause/unbind）；
 *   - 异常断开（断网、休眠、崩溃、强杀进程）→ 由 WebSocket 断开兜底暂停；
 *   - 断网期间不计时；恢复后重新开始累计。
 *
 * 这里维护 socketId ⇄ (userId, assignmentId, problemId) 的映射：
 *   - bind：登记绑定；同一作业只允许一道题在计时（开新题自动暂停其它题）
 *   - unbind / 断线：最后一个绑定该题的 socket 消失时，才真正 pause
 *     （多标签同时看同一道题时，关掉一个标签不应该把计时停掉）
 *
 * 说明：
 *   - 纯内存状态，进程重启后清空；重启后客户端会重新 bind，不影响正确性
 *     （重启瞬间的运行中记录会由下一次 start/pause 正常结算）；
 *   - 断线兜底按「断开时刻」结算，Socket.IO 的 ping 超时是已知的检测延迟
 *     （异常场景可接受，正常关闭走显式 pause，无延迟）。
 */
import 'server-only'
import { prisma } from '@/lib/prisma'
import { pauseTiming } from '@/lib/gamification/timing'
import { logger } from '@/lib/logger'

interface SessionMeta {
  userId: string
  assignmentId: string
  problemId: string
}

const sessionKey = (s: SessionMeta) => `${s.userId}|${s.assignmentId}|${s.problemId}`

/** 会话 → 绑定它的 socket 集合（多标签同一题） */
const socketsBySession = new Map<string, Set<string>>()
/** socket → 它绑定的会话集合（断线时批量清理） */
const sessionsBySocket = new Map<string, Set<string>>()
/** 会话 key → 元信息（断线时要知道是哪道题） */
const sessionMeta = new Map<string, SessionMeta>()

function addBinding(socketId: string, meta: SessionMeta): string {
  const key = sessionKey(meta)
  sessionMeta.set(key, meta)
  let sockets = socketsBySession.get(key)
  if (!sockets) {
    sockets = new Set()
    socketsBySession.set(key, sockets)
  }
  sockets.add(socketId)

  let sessions = sessionsBySocket.get(socketId)
  if (!sessions) {
    sessions = new Set()
    sessionsBySocket.set(socketId, sessions)
  }
  sessions.add(key)
  return key
}

/** 同一作业只允许一道题计时：把该用户在本作业里其它正在跑的题暂停 */
async function pauseOtherRunningProblems(meta: SessionMeta): Promise<void> {
  try {
    const rows = await prisma.classAssignmentProblemProgress.findMany({
      where: {
        userId: meta.userId,
        assignmentId: meta.assignmentId,
        isPaused: false,
        completedAt: null,
        problemId: { not: meta.problemId },
      },
      select: { problemId: true },
    })
    for (const row of rows) {
      await pauseTiming(meta.assignmentId, row.problemId, meta.userId)
      logger.info('[timing] 切换到其它题目，自动暂停', {
        assignmentId: meta.assignmentId,
        problemId: row.problemId,
      })
    }
  } catch (err) {
    logger.warn('[timing] 暂停其它题目失败', {
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

/**
 * 绑定一个计时会话（客户端在 start 成功后调用）。
 * 会暂停同一作业里其它正在计时的题目（跨标签也生效）。
 */
export async function bindTimingSession(socketId: string, meta: SessionMeta): Promise<void> {
  if (!meta.userId || !meta.assignmentId || !meta.problemId) return
  const key = addBinding(socketId, meta)
  logger.info('[timing] 会话已绑定', { key, socketId, sockets: socketsBySession.get(key)?.size })
  await pauseOtherRunningProblems(meta)
}

/**
 * 解绑（客户端切题/关页面时调用）。
 * 仅当没有其它 socket 还绑着这道题时才真正暂停。
 */
export async function unbindTimingSession(socketId: string, meta: SessionMeta): Promise<void> {
  const key = sessionKey(meta)
  const sockets = socketsBySession.get(key)
  if (sockets) {
    sockets.delete(socketId)
    if (sockets.size > 0) {
      logger.info('[timing] 仍有其它标签在计时，跳过暂停', { key, remaining: sockets.size })
      return
    }
    socketsBySession.delete(key)
  }
  sessionMeta.delete(key)

  const sessions = sessionsBySocket.get(socketId)
  sessions?.delete(key)
  if (sessions && sessions.size === 0) sessionsBySocket.delete(socketId)

  await pauseTiming(meta.assignmentId, meta.problemId, meta.userId)
  logger.info('[timing] 会话解绑并暂停', { key, socketId })
}

/**
 * socket 断开（断网/休眠/崩溃/强杀）：把它绑定的所有会话结算并暂停。
 * 这就是「异常断开」的兜底——检测延迟由 Socket.IO 的 ping 超时决定。
 */
export async function unbindAllForSocket(socketId: string): Promise<void> {
  const sessions = sessionsBySocket.get(socketId)
  if (!sessions || sessions.size === 0) {
    sessionsBySocket.delete(socketId)
    return
  }
  const keys = [...sessions]
  sessionsBySocket.delete(socketId)

  for (const key of keys) {
    const sockets = socketsBySession.get(key)
    if (sockets) {
      sockets.delete(socketId)
      if (sockets.size > 0) continue
      sessionsBySocket.delete(key)
    }
    socketsBySession.delete(key)
    const meta = sessionMeta.get(key)
    sessionMeta.delete(key)
    if (!meta) continue
    try {
      await pauseTiming(meta.assignmentId, meta.problemId, meta.userId)
      logger.info('[timing] 连接断开，暂停计时', {
        assignmentId: meta.assignmentId,
        problemId: meta.problemId,
      })
    } catch (err) {
      logger.warn('[timing] 断线暂停失败', {
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
}

/** 仅供测试：清空注册表 */
export function resetTimingSessionsForTest(): void {
  socketsBySession.clear()
  sessionsBySocket.clear()
  sessionMeta.clear()
}

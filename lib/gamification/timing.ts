/**
 * lib/gamification/timing.ts
 * 班级作业题目计时服务
 *
 * 核心模型：ClassAssignmentProblemProgress
 *  - 唯一约束 [assignmentId, problemId, userId]
 *  - 字段：timeStarted / timeElapsedMs / lastResumedAt / isPaused / completedAt / finalTimeMs
 *
 * 计时语义（2026-12 调整）：
 *   - **只要在计时中（isPaused=false），时间就按真实时间累加**，与页面是否可见无关：
 *     学生把浏览器放到后台、最小化、切到 Dev-C++ 写代码，这段时间照样计入；
 *   - 暂停只发生在三种情况：切到同页另一道题（active=false）、作业结束（截到 endTime）、
 *     首次 AC（finalize 冻结）；
 *   - 心跳仅用于刷新 updatedAt（诊断用），**不再**用「多久没心跳」来截断时间——
 *     旧实现会因此把「浏览器后台超过 90s」的时长直接抹掉。
 *
 * 为什么去掉 stale 截断：
 *   原来的防漏计策略是「90s 没心跳就按最后活跃时间结算」，但浏览器的后台标签页会把
 *   定时器节流到分钟级，甚至直接休眠（Chrome Memory Saver），于是学生明明在写代码，
 *   计时却被截断。现在改为信任「未暂停即计时」，作业结束时间就是天然的上限。
 *
 * 缓存策略：
 *   - progress 记录走 DB（避免 stale），CacheKeys.timing 仅用于后续 Phase 扩展
 *   - 已完成题目（completedAt != null）不再计时，仅展示最终用时
 */

import { prisma } from '@/lib/prisma'
import type { ClassAssignmentProblemProgress } from '@prisma/client'
import { logger } from '@/lib/logger'

type ProgressRecord = ClassAssignmentProblemProgress

function isRunning(progress: ProgressRecord): boolean {
  return !progress.completedAt && !progress.isPaused && progress.lastResumedAt !== null
}

/** 计算到 cutoff 为止的累计用时（不修改传入对象） */
function elapsedAt(progress: ProgressRecord, cutoffMs: number): number {
  if (!isRunning(progress) || !progress.lastResumedAt) return progress.timeElapsedMs
  return progress.timeElapsedMs + Math.max(0, cutoffMs - progress.lastResumedAt.getTime())
}

/**
 * 把数据库行转成「截至 now 的实时累计用时」再返回。
 *
 * 为什么所有写操作都要这样做：
 *   写操作返回的是**落库值**（timeElapsedMs 只在上次暂停时结算，不含本次运行增量）。
 *   如果直接把它回给客户端，前端会把显示重置成这个偏小的值 —— 表现就是
 *   「切后台再回来，计时先倒退，然后才重新涨」。
 *   统一返回实时值后，客户端只需「收到响应时记下时刻、之后按本地时钟推进」。
 */
function realtime(progress: ProgressRecord, now: number): ProgressRecord {
  return { ...progress, timeElapsedMs: elapsedAt(progress, now) }
}

/** 截止点：作业结束时间优先（结束后不再累计），否则当前时间 */
function cutoff(now: number, endMs?: number | null): number {
  return typeof endMs === 'number' && Number.isFinite(endMs) ? Math.min(now, endMs) : now
}

/**
 * 一条记录可能因历史原因重复存在。优先选择已完成记录（终态最可信），
 * 否则选择最近更新的记录。
 */
async function findProgressRows(
  assignmentId: string,
  problemId: string,
  userId: string
): Promise<ProgressRecord[]> {
  return prisma.classAssignmentProblemProgress.findMany({
    where: { assignmentId, problemId, userId },
    orderBy: { updatedAt: 'desc' },
  })
}

function pickProgress(rows: ProgressRecord[]): ProgressRecord | null {
  return rows.find((row) => row.completedAt) ?? rows[0] ?? null
}

/** 冻结同键其它运行中的记录（历史重复数据），避免幽灵计时 */
async function freezeRows(
  rows: ProgressRecord[],
  exceptId: string | undefined,
  atMs: number
): Promise<void> {
  const others = rows.filter((row) => row.id !== exceptId && isRunning(row))
  if (others.length === 0) return
  await Promise.all(
    others.map((row) =>
      prisma.classAssignmentProblemProgress.update({
        where: { id: row.id },
        data: {
          timeElapsedMs: elapsedAt(row, atMs),
          isPaused: true,
          lastResumedAt: null,
        },
      })
    )
  )
}

/* ============================================================================
 * 核心计时函数
 * ========================================================================== */

/**
 * 启动或恢复计时
 *
 * 行为：
 *   - 记录不存在 → 创建（timeStarted=now, lastResumedAt=now, isPaused=false）
 *   - 已完成 → 直接返回，不重启计时
 *   - 已暂停 → 置 isPaused=false, lastResumedAt=now（从当前时刻继续累加）
 *   - 计时中 → 只刷新 updatedAt（幂等）
 *   - 同键重复记录 → 其它运行中的记录冻结
 */
export async function startOrResumeTiming(assignmentId: string, problemId: string, userId: string) {
  const now = Date.now()
  const rows = await findProgressRows(assignmentId, problemId, userId)
  const existing = pickProgress(rows)

  if (existing?.completedAt) {
    return realtime(existing, now)
  }

  await freezeRows(rows, existing?.id, now)

  if (!existing) {
    const created = await prisma.classAssignmentProblemProgress.create({
      data: {
        assignmentId,
        problemId,
        userId,
        timeStarted: new Date(now),
        lastResumedAt: new Date(now),
        isPaused: false,
        timeElapsedMs: 0,
      },
    })
    return realtime(created, Date.now())
  }

  if (existing.isPaused) {
    const resumed = await prisma.classAssignmentProblemProgress.update({
      where: { id: existing.id },
      data: {
        isPaused: false,
        lastResumedAt: new Date(now),
        updatedAt: new Date(now),
      },
    })
    return realtime(resumed, Date.now())
  }

  const touched = await prisma.classAssignmentProblemProgress.update({
    where: { id: existing.id },
    data: { updatedAt: new Date(now) },
  })
  return realtime(touched, Date.now())
}

/**
 * 暂停计时
 *
 * 调用时机：切到同页另一道题（active=false）、作业结束（until=endTime）、或显式结算。
 * 页面隐藏/卸载**不再**调用它——后台时间要计入。
 *
 * @param untilMs 最多累计到该时间（作业结束时传 endTime）
 */
export async function pauseTiming(
  assignmentId: string,
  problemId: string,
  userId: string,
  untilMs?: number
) {
  const atMs = cutoff(Date.now(), untilMs)
  const rows = await findProgressRows(assignmentId, problemId, userId)
  const existing = pickProgress(rows)

  if (!existing) return null
  if (existing.completedAt) return existing

  if (isRunning(existing)) {
    await prisma.classAssignmentProblemProgress.update({
      where: { id: existing.id },
      data: {
        timeElapsedMs: elapsedAt(existing, atMs),
        isPaused: true,
        lastResumedAt: null,
        updatedAt: new Date(atMs),
      },
    })
  }

  await freezeRows(rows, existing.id, atMs)

  const refreshed = await findProgressRows(assignmentId, problemId, userId)
  return pickProgress(refreshed) ?? existing
}

/**
 * 终结计时（首次 AC 时调用）
 *
 * 行为：
 *   - 记录不存在 → null
 *   - 已完成 → 幂等返回已有 finalTimeMs
 *   - 计时中 → finalTimeMs = timeElapsedMs + (min(now, endTime) - lastResumedAt)
 *   - 已暂停 → 直接用已累计的 timeElapsedMs
 */
export async function finalizeTiming(
  assignmentId: string,
  problemId: string,
  userId: string
): Promise<number | null> {
  try {
    const now = Date.now()
    const rows = await findProgressRows(assignmentId, problemId, userId)
    const existing = pickProgress(rows)

    if (!existing) {
      logger.warn('finalizeTiming: progress 记录不存在', { assignmentId, problemId, userId })
      return null
    }

    if (existing.completedAt && existing.finalTimeMs != null) {
      return existing.finalTimeMs
    }

    // 作业结束后才 AC：最终用时应截到结束时刻
    const assignment = await prisma.classAssignment.findUnique({
      where: { id: assignmentId },
      select: { endTime: true },
    })
    const finalTimeMs = elapsedAt(existing, cutoff(now, assignment?.endTime?.getTime()))

    await prisma.classAssignmentProblemProgress.update({
      where: { id: existing.id },
      data: {
        timeElapsedMs: finalTimeMs,
        finalTimeMs,
        completedAt: new Date(now),
        isPaused: true,
        lastResumedAt: null,
        updatedAt: new Date(now),
      },
    })

    await freezeRows(rows, existing.id, now)
    return finalTimeMs
  } catch (err) {
    logger.error('finalizeTiming 失败', err instanceof Error ? err : new Error(String(err)), {
      assignmentId,
      problemId,
      userId,
    })
    return null
  }
}

/**
 * 心跳：只刷新 updatedAt（诊断用），不改变累计用时。
 *
 * 注意：不再因为「太久没心跳」而截断——后台标签页的定时器会被浏览器节流，
 * 用它判断学生是否还在做题会导致计时被误砍。已暂停/已完成记录不因心跳恢复。
 */
export async function heartbeatTiming(assignmentId: string, problemId: string, userId: string) {
  const rows = await findProgressRows(assignmentId, problemId, userId)
  const existing = pickProgress(rows)
  if (!existing || existing.completedAt || existing.isPaused) {
    return existing ? realtime(existing, Date.now()) : existing
  }

  const updated = await prisma.classAssignmentProblemProgress.update({
    where: { id: existing.id },
    data: { updatedAt: new Date() },
  })
  return realtime(updated, Date.now())
}

/**
 * 查询当前进度（含实时累计用时）。
 *
 * @param endMs 作业结束时间：若已结束，运行中的记录按 endTime 截断并返回暂停态
 */
export async function getProgress(
  assignmentId: string,
  problemId: string,
  userId: string,
  endMs?: number | null
) {
  const rows = await findProgressRows(assignmentId, problemId, userId)
  const progress = pickProgress(rows)
  if (!progress) return null

  const now = Date.now()
  // 作业已结束但记录仍在跑：按结束时间结算（不写库也可以，但写库能避免每次重复计算）
  if (isRunning(progress) && typeof endMs === 'number' && Number.isFinite(endMs) && now > endMs) {
    return {
      ...progress,
      timeElapsedMs: elapsedAt(progress, endMs),
      isPaused: true,
      lastResumedAt: null,
    }
  }

  if (isRunning(progress) && progress.lastResumedAt) {
    const delta = Math.max(0, now - progress.lastResumedAt.getTime())
    return { ...progress, timeElapsedMs: progress.timeElapsedMs + delta }
  }

  return progress
}

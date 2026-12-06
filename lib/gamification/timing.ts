/**
 * lib/gamification/timing.ts
 * 班级作业题目计时（2026-12 定稿：**前端计时、服务端记账**）
 *
 * 模型：ClassAssignmentProblemProgress（唯一键 assignmentId + problemId + userId）
 *  - timeStarted   首次打开时间（只用于「墙钟上限」校验）
 *  - timeElapsedMs **前端上报的累计用时**（服务端只存不推算）
 *  - isPaused      前端是否已离开该题（false=页面开着，true=已关闭/切走）
 *  - completedAt / finalTimeMs  首次 AC 时冻结
 *
 * 为什么改成前端计时：
 *   - 断网时页面仍开着，前端继续走秒；联网后把快照补报，时间不会丢、也不会回退；
 *   - 正常关闭/切题时前端立即上报最终值，服务端不需要猜测；
 *   - 服务端不再用 lastResumedAt + now 推导时间，避免「服务端与页面时钟不一致」。
 *
 * 校验（按练习参考定位，只做常规校验，不做复杂防作弊）：
 *   - 只增不减：上报值小于已记录值 → 保留已记录值；
 *   - 不超过墙钟：elapsedMs ≤ min(now, endTime) - timeStarted + 容差；
 *   - 已完成记录不接受增长（幂等忽略）。
 */
import { prisma } from '@/lib/prisma'
import type { ClassAssignmentProblemProgress } from '@prisma/client'
import { logger } from '@/lib/logger'

type ProgressRecord = ClassAssignmentProblemProgress

/** 允许的时钟偏差（毫秒）：前端 localStorage 快照与服务器时间之间可能差几秒 */
const CLOCK_TOLERANCE_MS = 10_000

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(Math.max(value, min), max)
}

/** 墙钟上限：从首次打开到 min(now, endTime) 实际经过的时间 */
function wallClockCap(progress: ProgressRecord, now: number, endMs?: number | null): number {
  const cutoff = typeof endMs === 'number' && Number.isFinite(endMs) ? Math.min(now, endMs) : now
  return Math.max(0, cutoff - progress.timeStarted.getTime()) + CLOCK_TOLERANCE_MS
}

/**
 * 把前端上报的用时合并进记录（只增不减 + 墙钟封顶）。
 * @param reportedElapsedMs 前端上报值；缺省时保持已记录值（用于纯状态变更）
 */
function mergeElapsed(
  progress: ProgressRecord,
  reportedElapsedMs: number | undefined,
  now: number,
  endMs?: number | null
): number {
  if (typeof reportedElapsedMs !== 'number' || !Number.isFinite(reportedElapsedMs)) {
    return progress.timeElapsedMs
  }
  const cap = wallClockCap(progress, now, endMs)
  const next = clamp(reportedElapsedMs, 0, cap)
  return Math.max(progress.timeElapsedMs, next)
}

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

/** 暂停同键的其它历史重复记录（只保留主记录） */
async function freezeOthers(
  rows: ProgressRecord[],
  exceptId: string | undefined,
  now: number
): Promise<void> {
  const others = rows.filter((row) => row.id !== exceptId && !row.completedAt && !row.isPaused)
  if (others.length === 0) return
  await Promise.all(
    others.map((row) =>
      prisma.classAssignmentProblemProgress.update({
        where: { id: row.id },
        data: { isPaused: true, updatedAt: new Date(now) },
      })
    )
  )
}

/**
 * 同步计时快照（页面打开/定时上报/关闭时调用）。
 *
 * @param reportedElapsedMs 前端累计用时（毫秒）
 * @param isPaused          true = 页面已关闭/离开；false = 正在作答
 * @param endMs             作业结束时间（用于封顶）
 */
export async function syncTiming(
  assignmentId: string,
  problemId: string,
  userId: string,
  reportedElapsedMs: number | undefined,
  isPaused: boolean,
  endMs?: number | null
) {
  const now = Date.now()
  const rows = await findProgressRows(assignmentId, problemId, userId)
  const existing = pickProgress(rows)

  if (existing?.completedAt) {
    return existing
  }

  await freezeOthers(rows, existing?.id, now)

  if (!existing) {
    const created = await prisma.classAssignmentProblemProgress.create({
      data: {
        assignmentId,
        problemId,
        userId,
        timeStarted: new Date(now),
        timeElapsedMs: mergeElapsed(
          { timeStarted: new Date(now), timeElapsedMs: 0 } as ProgressRecord,
          reportedElapsedMs,
          now,
          endMs
        ),
        isPaused,
        lastResumedAt: null,
      },
    })
    return created
  }

  const nextElapsed = mergeElapsed(existing, reportedElapsedMs, now, endMs)
  return prisma.classAssignmentProblemProgress.update({
    where: { id: existing.id },
    data: {
      timeElapsedMs: nextElapsed,
      isPaused,
      lastResumedAt: null,
      updatedAt: new Date(now),
    },
  })
}

/**
 * 首次 AC：立即停表。
 *
 * 最终用时取已记录值（前端上报 + 定时同步的结果），并截到作业结束时间。
 * 前端最多滞后一个同步周期（15s），对练习参考足够。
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

    const assignment = await prisma.classAssignment.findUnique({
      where: { id: assignmentId },
      select: { endTime: true },
    })
    const cap = wallClockCap(existing, now, assignment?.endTime?.getTime())
    const finalTimeMs = clamp(existing.timeElapsedMs, 0, cap)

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

/** 读取进度（返回已记录值，不做任何推算） */
export async function getProgress(assignmentId: string, problemId: string, userId: string) {
  const rows = await findProgressRows(assignmentId, problemId, userId)
  return pickProgress(rows)
}

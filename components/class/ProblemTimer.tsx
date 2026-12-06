'use client'

/**
 * 班级作业题目计时器（2026-12 定稿：前端计时 / 服务端记账）
 *
 * - 打开题目页即开始按本地墙钟累计（断网、后台都不受影响）；
 * - 每 5s 把快照写进 localStorage（仅保留最近一条），崩溃最多丢 5s；
 * - 每 15s 上报一次快照；关闭页面/切题时立即上报最终值（keepalive）；
 * - 重新打开时合并「服务端记录」与「本地快照」（取较大值），断网期间的时间不会丢；
 * - AC 后服务端冻结 finalTimeMs，前端只展示。
 */
import { useEffect, useRef, useState } from 'react'
import { useDeferredEffect } from '@/hooks/useDeferredEffect'
import { Clock, CheckCircle2 } from 'lucide-react'
import { fetchWithCookie } from '@/lib/api/base'
import { acquireAppSocket, releaseAppSocket } from '@/hooks/socket-client'
import { logger } from '@/lib/logger'

export interface ProblemTimerProgress {
  id?: string
  timeStarted?: string
  timeElapsedMs?: number
  isPaused?: boolean
  completedAt?: string | null
  finalTimeMs?: number | null
}

export interface ProblemTimerProps {
  classId: string
  assignmentId: string
  problemId: string
  acHint?: boolean
  assignmentEndTime?: string | Date | null
  className?: string
  active?: boolean
  compact?: boolean
}

const TICK_MS = 1000
const SAVE_MS = 5_000
const SYNC_MS = 60_000
const AC_POLL_MS = 3_000

interface Snapshot {
  elapsedMs: number
  at: number
  closedAt?: number
}

export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '00:00'
  const totalSec = Math.floor(ms / 1000)
  const h = Math.floor(totalSec / 3600)
  const m = Math.floor((totalSec % 3600) / 60)
  const s = totalSec % 60
  const pad = (n: number) => n.toString().padStart(2, '0')
  if (h > 0) return `${h}:${pad(m)}:${pad(s)}`
  return `${pad(m)}:${pad(s)}`
}

function storageKey(assignmentId: string, problemId: string) {
  return `dsoj:timing:${assignmentId}:${problemId}`
}

function readSnapshot(assignmentId: string, problemId: string): Snapshot | null {
  try {
    const raw = localStorage.getItem(storageKey(assignmentId, problemId))
    if (!raw) return null
    const parsed = JSON.parse(raw) as Snapshot
    if (typeof parsed?.elapsedMs !== 'number' || typeof parsed?.at !== 'number') return null
    return parsed
  } catch {
    return null
  }
}

function writeSnapshot(assignmentId: string, problemId: string, snapshot: Snapshot) {
  try {
    localStorage.setItem(storageKey(assignmentId, problemId), JSON.stringify(snapshot))
  } catch {
    // 隐私模式/配额满：忽略，不影响计时
  }
}

export default function ProblemTimer({
  classId,
  assignmentId,
  problemId,
  acHint,
  assignmentEndTime,
  className,
  active = true,
  compact = false,
}: ProblemTimerProps) {
  const [displayMs, setDisplayMs] = useState(0)
  const [completed, setCompleted] = useState(false)
  const [ended, setEnded] = useState(false)
  const [loading, setLoading] = useState(true)

  const urlRef = useRef('')
  const baseMsRef = useRef(0) // 基准累计用时
  const baseAtRef = useRef(0) // 基准对应的本地时刻
  const runningRef = useRef(false)
  const completedRef = useRef(false)
  const endedRef = useRef(false)
  const activeRef = useRef(active)
  // 最近一次精确用时（停表后重复触发 finalize 时不能把存档覆盖成更小的值）
  const lastElapsedRef = useRef(0)
  const finalizedRef = useRef(false)

  const currentElapsed = () =>
    baseMsRef.current + (runningRef.current ? Math.max(0, Date.now() - baseAtRef.current) : 0)

  const saveLocal = (closed: boolean, elapsedOverride?: number) => {
    const now = Date.now()
    const elapsed = Math.round(elapsedOverride ?? currentElapsed())
    lastElapsedRef.current = Math.max(lastElapsedRef.current, elapsed)
    writeSnapshot(assignmentId, problemId, {
      // 正常关闭/离开必须用「关闭瞬间」的精确值，不能等定时器：
      // 否则会退回上一次上报/存档的时刻（表现为停在附近而不是精确停止）
      elapsedMs: elapsed,
      at: now,
      ...(closed ? { closedAt: now } : {}),
    })
  }

  const report = async (isPaused: boolean, elapsedOverride?: number) => {
    const elapsedMs = Math.round(elapsedOverride ?? currentElapsed())
    try {
      const res = await fetchWithCookie(urlRef.current, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'sync', elapsedMs, isPaused }),
        keepalive: isPaused,
      })
      const data = await res.json()
      const p = data?.data?.progress as ProblemTimerProgress | undefined
      if (!p) return
      if (p.completedAt) {
        completedRef.current = true
        setCompleted(true)
        runningRef.current = false
        const finalMs = p.finalTimeMs ?? p.timeElapsedMs ?? elapsedMs
        baseMsRef.current = finalMs
        setDisplayMs(finalMs)
        return
      }
      // 服务端只增不减/封顶：以返回值为新基准，本地时钟继续推进
      baseMsRef.current = Math.max(baseMsRef.current, p.timeElapsedMs ?? elapsedMs)
      baseAtRef.current = Date.now()
      setDisplayMs(baseMsRef.current)
    } catch (err) {
      // 断网：静默失败，本地继续计时，恢复后由 online/定时上报补上
      logger.warn('ProblemTimer report failed', { err: String(err) })
    }
  }

  useEffect(() => {
    activeRef.current = active
  }, [active])

  useDeferredEffect(() => {
    urlRef.current = `/api/classes/${classId}/assignments/${assignmentId}/problems/${problemId}/timing`
    const endMs = assignmentEndTime ? new Date(assignmentEndTime).getTime() : NaN
    const isEnded = Number.isFinite(endMs) && Date.now() > endMs
    endedRef.current = isEnded
    setEnded(isEnded)
  }, [classId, assignmentId, problemId, assignmentEndTime])

  // 初始化：合并服务端记录与本地快照（取较大值），然后开始计时
  useEffect(() => {
    let cancelled = false
    const init = async () => {
      try {
        const res = await fetchWithCookie(urlRef.current, { method: 'GET' })
        const data = await res.json()
        if (cancelled) return
        const p = data?.data?.progress as ProblemTimerProgress | null
        if (p?.completedAt) {
          completedRef.current = true
          setCompleted(true)
          const finalMs = p.finalTimeMs ?? p.timeElapsedMs ?? 0
          baseMsRef.current = finalMs
          setDisplayMs(finalMs)
          setLoading(false)
          return
        }
        const serverElapsed = p?.timeElapsedMs ?? 0
        const snap = readSnapshot(assignmentId, problemId)
        // closedAt 存在 = 上次关闭时记下的最终值，不再叠加间隔；否则说明页面/进程是异常中断，补上间隔
        const localElapsed = snap
          ? snap.elapsedMs + (snap.closedAt ? 0 : Math.max(0, Date.now() - snap.at))
          : 0
        baseMsRef.current = Math.max(serverElapsed, localElapsed)
        lastElapsedRef.current = baseMsRef.current
        baseAtRef.current = Date.now()
        setDisplayMs(baseMsRef.current)
        setLoading(false)
        if (activeRef.current && !endedRef.current) {
          runningRef.current = true
          void report(false)
        }
      } catch (err) {
        logger.warn('ProblemTimer init failed', { err: String(err) })
        // 断网也能开始：直接用本地快照
        const snap = readSnapshot(assignmentId, problemId)
        baseMsRef.current = snap
          ? snap.elapsedMs + (snap.closedAt ? 0 : Math.max(0, Date.now() - snap.at))
          : 0
        baseAtRef.current = Date.now()
        setDisplayMs(baseMsRef.current)
        setLoading(false)
        if (activeRef.current) {
          runningRef.current = true
        }
      }
    }
    void init()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [classId, assignmentId, problemId])

  // 1s 刷新显示
  useEffect(() => {
    const id = setInterval(() => {
      if (completedRef.current) return
      setDisplayMs(currentElapsed())
    }, TICK_MS)
    return () => clearInterval(id)
  }, [])

  // 5s 本地存档（只保留最近一条）
  useEffect(() => {
    const id = setInterval(() => {
      if (completedRef.current) return
      saveLocal(false)
    }, SAVE_MS)
    return () => clearInterval(id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 15s 上报一次；离线时失败无妨，联网后由 online 事件补报
  useEffect(() => {
    const id = setInterval(() => {
      if (completedRef.current || !runningRef.current) return
      void report(false)
    }, SYNC_MS)
    return () => clearInterval(id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // AC 停止：直接用判题结果推送（submission:update），不再轮询。
  // - 事件里 status=AC、problemId 匹配 → 立即停表；
  // - 只有服务端确实冻结（completedAt）才停，避免把「练习提交 AC」误判为作业完成；
  // - socket 重连时补查一次，覆盖断网期间 AC（推送丢失）的情况。
  useEffect(() => {
    if (!active) return
    const socket = acquireAppSocket()

    const stopIfCompleted = async () => {
      if (completedRef.current) return
      try {
        const res = await fetchWithCookie(urlRef.current, { method: 'GET' })
        const data = await res.json()
        const p = data?.data?.progress as ProblemTimerProgress | null
        if (!p?.completedAt || completedRef.current) return
        const elapsedAtStop = runningRef.current
          ? currentElapsed()
          : Math.max(lastElapsedRef.current, currentElapsed())
        completedRef.current = true
        finalizedRef.current = true
        runningRef.current = false
        const finalMs = p.finalTimeMs ?? p.timeElapsedMs ?? elapsedAtStop
        baseMsRef.current = finalMs
        lastElapsedRef.current = finalMs
        setDisplayMs(finalMs)
        setCompleted(true)
        saveLocal(false, finalMs)
        void report(true, elapsedAtStop)
      } catch {
        // 断网：等 socket 重连或下一次上报再判断
      }
    }

    const onSubmission = (data: { problemId?: string; status?: string }) => {
      if (data?.status !== 'AC') return
      if (data.problemId !== problemId) return
      void stopIfCompleted()
    }
    const onConnect = () => {
      void stopIfCompleted()
    }

    socket.on('submission:update', onSubmission)
    socket.on('connect', onConnect)
    if (socket.connected) void stopIfCompleted()

    return () => {
      socket.off('submission:update', onSubmission)
      socket.off('connect', onConnect)
      releaseAppSocket()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [problemId, active])

  // 联网恢复：立即补报当前累计值
  useEffect(() => {
    const onOnline = () => {
      if (!completedRef.current && runningRef.current) void report(false)
    }
    window.addEventListener('online', onOnline)
    return () => window.removeEventListener('online', onOnline)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 页面关闭/离开：写 closedAt + 立即上报（keepalive）
  useEffect(() => {
    const finalize = () => {
      if (completedRef.current || finalizedRef.current) return
      finalizedRef.current = true
      // 先取精确用时再停表：顺序反了会丢掉「上次同步之后」的这一段；
      // 已经停表（切题）则沿用最近一次精确值，避免重复 finalize 覆盖成更小值
      const elapsed = runningRef.current
        ? currentElapsed()
        : Math.max(lastElapsedRef.current, currentElapsed())
      runningRef.current = false
      saveLocal(true, elapsed)
      queueMicrotask(() => {
        void report(true, elapsed)
      })
    }
    window.addEventListener('pagehide', finalize)
    return () => {
      window.removeEventListener('pagehide', finalize)
      finalize()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 切题：离开 A 立即结算并暂停；回到 A 从已记录值继续
  const firstRunRef = useRef(true)
  useEffect(() => {
    if (firstRunRef.current) {
      firstRunRef.current = false
      return
    }
    if (completedRef.current || endedRef.current) return
    if (active) {
      baseAtRef.current = Date.now()
      runningRef.current = true
      queueMicrotask(() => {
        void report(false)
      })
    } else {
      const elapsed = currentElapsed()
      runningRef.current = false
      saveLocal(true, elapsed)
      queueMicrotask(() => {
        void report(true, elapsed)
      })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active])

  // AC 提示：拉一次进度，感知服务端冻结
  useEffect(() => {
    if (!acHint || completedRef.current) return
    void (async () => {
      try {
        const res = await fetchWithCookie(urlRef.current, { method: 'GET' })
        const data = await res.json()
        const p = data?.data?.progress as ProblemTimerProgress | null
        if (p?.completedAt && !completedRef.current) {
          completedRef.current = true
          setCompleted(true)
          const finalMs = p.finalTimeMs ?? p.timeElapsedMs ?? 0
          baseMsRef.current = finalMs
          setDisplayMs(finalMs)
        }
      } catch {
        // 忽略
      }
    })()
  }, [acHint])

  if (loading) {
    return (
      <span
        className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded text-xs font-medium text-muted-foreground bg-muted/50 border border-border ${className || ''}`}
        title="计时加载中"
      >
        <Clock className="w-3 h-3 animate-pulse" />
        {!compact && '计时加载中'}
      </span>
    )
  }

  if (completed) {
    return (
      <span
        className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded text-xs font-medium bg-secondary/15 text-secondary border border-secondary/30 ${className || ''}`}
        title="首次 AC 用时"
      >
        <CheckCircle2 className="w-3 h-3" />
        {compact ? formatDurationMs(displayMs) : `用时 ${formatDurationMs(displayMs)}`}
      </span>
    )
  }

  if (ended) {
    return (
      <span
        className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded text-xs font-medium text-muted-foreground bg-muted/50 border border-border ${className || ''}`}
        title="作业已结束"
      >
        <Clock className="w-3 h-3" />
        {compact ? formatDurationMs(displayMs) : `用时 ${formatDurationMs(displayMs)}`}
      </span>
    )
  }

  return (
    <span
      className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded text-xs font-medium ${active ? 'text-secondary bg-secondary/10 border border-secondary/30' : 'text-muted-foreground bg-muted/50 border border-border'} ${className || ''}`}
      title={active ? '计时进行中' : '计时已暂停（离开题目）'}
    >
      <Clock className="w-3 h-3" />
      {compact
        ? formatDurationMs(displayMs)
        : `${active ? '计时 ' : '已暂停 '}${formatDurationMs(displayMs)}`}
    </span>
  )
}

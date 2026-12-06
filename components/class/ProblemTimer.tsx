'use client'

/**
 * 班级作业题目计时器组件
 *
 * 行为：
 *   - 挂载时：GET 当前 progress；若未完成则 POST start（自动恢复）
 *   - **不再因页面隐藏/切换窗口而暂停**：学生把浏览器放后台、去本地 Dev-C++
 *     写代码的时间必须计入（旧实现 visibilitychange → pause 会把这段时间丢掉）
 *   - 切到同页另一道题（active=false）→ POST pause（这是「离开这道题」，不是离开浏览器）
 *   - 30 秒心跳：仅刷新最后活跃时间（诊断用），不参与计时判断
 *   - 1 秒 tick：本地累加显示，避免页面静止时数字不动的视觉问题
 *
 * 显示规则：
 *   - 未完成且计时中：实时累加 "计时中 mm:ss"
 *   - 已完成（completedAt != null）：显示最终用时 "用时 mm:ss"，停止 tick
 *   - 加载中：显示 "—"
 *
 * 注意：本组件不直接查询 AC 状态，依赖后端 progress.completedAt 作为唯一真相源。
 *      当评测 Worker 调用 finalizeTiming 后，下次 GET / 心跳会感知到 completedAt。
 */

import { useEffect, useRef, useState } from 'react'
import { useDeferredEffect } from '@/hooks/useDeferredEffect'
import { Clock, CheckCircle2, PauseCircle } from 'lucide-react'
import { fetchWithCookie, getCsrfTokenFromCookie } from '@/lib/api/base'
import { CSRF_CONSTANTS } from '@/lib/security/csrf-constants'
import { acquireAppSocket, releaseAppSocket } from '@/hooks/socket-client'
import type { Socket } from 'socket.io-client'
import { logger } from '@/lib/logger'

export interface ProblemTimerProgress {
  id?: string
  timeStarted?: string
  timeElapsedMs?: number
  lastResumedAt?: string | null
  isPaused?: boolean
  completedAt?: string | null
  finalTimeMs?: number | null
}

export interface ProblemTimerProps {
  classId: string
  assignmentId: string
  problemId: string
  /** 父组件可选：传入已 AC 标志，用于在评测结果未回写前快速切换显示最终用时 */
  acHint?: boolean
  /** 父组件可选：传入作业结束时间，超过此时间后不再启动/恢复计时（仍展示已累计用时） */
  assignmentEndTime?: string | Date | null
  className?: string
  /**
   * 父组件可选：是否为当前选中题（被动展示模式）。
   * - true（默认）：完整计时逻辑（start/pause/visibility/heartbeat/tick）
   * - false：仅 fetchProgress 一次用于展示累计用时，不启动计时、不监听 visibility、不心跳、不 tick
   */
  active?: boolean
  /** 窄栏模式：仅图标 + 时长，省略中文前缀 */
  compact?: boolean
}

/**
 * 将毫秒格式化为 mm:ss 或 h:mm:ss
 * - < 1 小时：mm:ss（如 05:23）
 * - ≥ 1 小时：h:mm:ss（如 1:23:45）
 */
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

const HEARTBEAT_INTERVAL_MS = 30_000
const TICK_INTERVAL_MS = 1000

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
  const [progress, setProgress] = useState<ProblemTimerProgress | null>(null)
  const [displayMs, setDisplayMs] = useState<number>(0)
  const [isCompleted, setIsCompleted] = useState<boolean>(false)
  const [loading, setLoading] = useState<boolean>(true)
  const [assignmentEnded, setAssignmentEnded] = useState(false)

  // ref 镜像，避免 effect 闭包拿到陈旧值
  const isCompletedRef = useRef(false)
  const baseUrlRef = useRef('')
  const assignmentEndedRef = useRef(false)
  // active 镜像：供切题 effect 只读最新值
  const activeRef = useRef(true)
  // 标记 active 切换 effect 是否为首次挂载（首次由 init effect 处理）
  const firstRunRef = useRef(true)
  // 本地收到 progress 的时刻，用于 1s tick 平滑推进显示
  const syncedAtRef = useRef(0)
  // 全局 socket（与提交/通知共用一条连接），用于「断线兜底暂停」的会话绑定
  const socketRef = useRef<Socket | null>(null)
  // 计时响应序号：只接受最新一次响应，避免旧响应造成显示回跳
  const progressSeqRef = useRef(0)

  useEffect(() => {
    activeRef.current = active
  }, [active])

  useDeferredEffect(() => {
    baseUrlRef.current = `/api/classes/${classId}/assignments/${assignmentId}/problems/${problemId}/timing`
    if (assignmentEndTime) {
      const endMs = new Date(assignmentEndTime).getTime()
      const ended = !Number.isNaN(endMs) && Date.now() > endMs
      assignmentEndedRef.current = ended
      setAssignmentEnded(ended)
    } else {
      assignmentEndedRef.current = false
      setAssignmentEnded(false)
    }
  }, [classId, assignmentId, problemId, assignmentEndTime])

  const callTiming = async (action: 'start' | 'pause' | 'resume' | 'heartbeat') => {
    // 请求序号：并发时（心跳 vs 暂停/开始）只接受最新一次响应，
    // 避免旧响应把已推进/已暂停的状态覆盖回去（表现为计时回跳）
    const seq = ++progressSeqRef.current
    try {
      const res = await fetchWithCookie(baseUrlRef.current, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      })
      const data = await res.json()
      if (seq !== progressSeqRef.current) return
      if (data?.success && data?.data?.progress) {
        applyProgress(data.data.progress)
      }
    } catch (err) {
      // 计时失败不应阻断作答，仅记录
      logger.warn('ProblemTimer callTiming failed', { action, err: String(err) })
    }
  }

  /**
   * 正常关闭/离开页面时的暂停：普通 fetch 可能在页面销毁时被取消，
   * 而 sendBeacon 无法携带接口必需的 X-CSRF-Token，因此用 keepalive fetch。
   */
  const pauseKeepalive = () => {
    const url = baseUrlRef.current
    if (!url) return
    const body = JSON.stringify({ action: 'pause' })
    const token = getCsrfTokenFromCookie()
    if (token) {
      try {
        void fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            [CSRF_CONSTANTS.HEADER]: token,
          },
          body,
          credentials: 'include',
          keepalive: true,
        }).catch((err) => {
          logger.warn('ProblemTimer keepalive pause failed', { err: String(err) })
        })
        return
      } catch {
        // fetch 同步异常时退回下方异步路径
      }
    }
    void fetchWithCookie(url, { method: 'POST', body, keepalive: true }).catch((err) => {
      logger.warn('ProblemTimer pause fallback failed', { err: String(err) })
    })
  }

  /** 告诉服务端「本标签正在做这道题」：断线时按断开时刻暂停计时 */
  const bindTiming = () => {
    socketRef.current?.emit('timing:bind', { assignmentId, problemId })
  }

  /** 切题 / 离页：解除绑定（没有其它标签绑着这道题时才真正暂停） */
  const unbindTiming = () => {
    socketRef.current?.emit('timing:unbind', { assignmentId, problemId })
  }

  const fetchProgress = async () => {
    const seq = ++progressSeqRef.current
    try {
      const res = await fetchWithCookie(baseUrlRef.current, { method: 'GET' })
      const data = await res.json()
      if (seq !== progressSeqRef.current) return
      if (data?.success && data?.data?.progress) {
        applyProgress(data.data.progress)
      }
    } catch (err) {
      logger.warn('ProblemTimer fetchProgress failed', { err: String(err) })
    }
  }

  /**
   * 应用新的 progress 状态到本地 state：
   *   - 同步 isCompleted
   *   - 计算 displayMs（计时中包含 lastResumedAt → now 的增量；已完成用 finalTimeMs）
   */
  const applyProgress = (p: ProblemTimerProgress | null) => {
    if (!p) {
      setProgress(null)
      setDisplayMs(0)
      setIsCompleted(false)
      isCompletedRef.current = false
      setLoading(false)
      return
    }

    const completed = !!p.completedAt
    setIsCompleted(completed)
    isCompletedRef.current = completed

    // 服务端返回的 timeElapsedMs 对运行中的记录**已经包含**到响应时刻的增量，
    // 所以不能再用 lastResumedAt 加一次（旧实现会双计）。
    // 统一以「响应值 + 本地经过时间」推进显示：syncedAt 记录本地收到响应的时间。
    syncedAtRef.current = Date.now()
    if (completed) {
      setDisplayMs(p.finalTimeMs ?? p.timeElapsedMs ?? 0)
    } else {
      setDisplayMs(p.timeElapsedMs ?? 0)
    }

    setProgress(p)
    setLoading(false)
  }

  // 挂载：先 GET，再根据状态决定是否 start
  useEffect(() => {
    let cancelled = false

    const init = async () => {
      // baseUrlRef 由上方 useDeferredEffect 在微任务中赋值（queueMicrotask 排队先于本处），
      // 这里先让出一次微任务，确保挂载首次 fetch 时 baseUrlRef 已就绪，避免用空串发无效请求
      await new Promise<void>((resolve) => queueMicrotask(resolve))
      if (cancelled) return
      await fetchProgress()
      if (cancelled) return
      // 只要 active 且未完成、作业未结束就启动计时。
      // 不再要求「页面可见」：学生可能在后台标签页打开题目，随后去 Dev-C++ 写代码
      if (activeRef.current && !isCompletedRef.current && !assignmentEndedRef.current) {
        await callTiming('start')
        bindTiming()
      }
    }
    void init()

    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [classId, assignmentId, problemId])

  // 正常操作（关标签/关浏览器/离开题目页）：显式解绑并暂停，**无延迟**。
  // 异常断开（断网/休眠/崩溃/强杀）由服务端在 socket disconnect 时兜底暂停。
  useEffect(() => {
    const handlePageHide = () => {
      unbindTiming()
      if (!isCompletedRef.current) pauseKeepalive()
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', handlePageHide)
    }
    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('pagehide', handlePageHide)
      }
      // React 卸载（SPA 切页/切题）同样立即解绑并暂停
      unbindTiming()
      if (!isCompletedRef.current) pauseKeepalive()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [classId, assignmentId, problemId])

  // bfcache 返回（前进/后退回到该页）：恢复计时并重新绑定
  useEffect(() => {
    const handlePageShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return
      if (isCompletedRef.current || assignmentEndedRef.current) return
      void callTiming('start')
      bindTiming()
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('pageshow', handlePageShow)
    }
    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('pageshow', handlePageShow)
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [classId, assignmentId, problemId])

  // 全局 socket：重连后重新 start + bind（断线期间服务端已暂停）
  useEffect(() => {
    const socket = acquireAppSocket()
    socketRef.current = socket

    const handleConnect = () => {
      if (isCompletedRef.current || assignmentEndedRef.current) return
      if (!activeRef.current) return
      // 重连属于「异常断开后的恢复」：重新开始累计并绑定
      void callTiming('start')
      bindTiming()
    }
    socket.on('connect', handleConnect)

    // 首次挂载时 socket 可能已经连接（全局单例），不会再有 connect 事件：
    // 此时补一次绑定，否则「打开页面就开始计时」不会登记在线会话。
    if (
      socket.connected &&
      activeRef.current &&
      !isCompletedRef.current &&
      !assignmentEndedRef.current
    ) {
      bindTiming()
    }

    return () => {
      socket.off('connect', handleConnect)
      unbindTiming()
      socketRef.current = null
      releaseAppSocket()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [classId, assignmentId, problemId])

  // Web Lock 保活：持有锁的标签不会被浏览器冻结/丢弃，
  // 保证「浏览器后台写代码」时 socket 与心跳都保持在线的
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('locks' in navigator) || !navigator.locks) return
    const controller = new AbortController()
    navigator.locks
      .request(
        `dsoj:assignment-timer:${assignmentId}:${problemId}`,
        { signal: controller.signal },
        () => new Promise<void>(() => {})
      )
      .catch(() => {
        // 浏览器不支持/被拒绝时静默降级，不影响计时
      })
    return () => controller.abort()
  }, [assignmentId, problemId])

  // 30 秒心跳：只刷新「最后活跃时间」（诊断用）。
  // 计时不依赖心跳，浏览器把后台定时器节流/休眠也不会丢时间。
  useEffect(() => {
    if (isCompleted || !active || progress?.isPaused) return

    const intervalId = setInterval(() => {
      if (!isCompletedRef.current) {
        void callTiming('heartbeat')
      }
    }, HEARTBEAT_INTERVAL_MS)

    return () => clearInterval(intervalId)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isCompleted, active, progress?.isPaused])

  // 1 秒 tick：本地累加显示。
  // 后台标签页会被浏览器节流，但显示值始终以「服务端累计 + 本地墙钟差」计算，
  // 回到前台立即对齐，不会因为节流少算时间。
  useEffect(() => {
    if (isCompleted || !progress || !active) return
    if (progress.isPaused) return
    if (!progress.lastResumedAt) return

    const intervalId = setInterval(() => {
      const delta = Math.max(0, Date.now() - syncedAtRef.current)
      setDisplayMs((progress.timeElapsedMs ?? 0) + delta)
    }, TICK_INTERVAL_MS)

    return () => clearInterval(intervalId)
  }, [isCompleted, progress, active])

  // active 切换：处理 false → true（恢复计时）与 true → false（暂停）
  // 首次挂载由上面的 init effect 处理，这里跳过，避免重复 start
  useEffect(() => {
    if (firstRunRef.current) {
      firstRunRef.current = false
      return
    }
    if (active) {
      // false → true：刷新进度并恢复计时 + 重新绑定会话
      void (async () => {
        await fetchProgress()
        if (!isCompletedRef.current && !assignmentEndedRef.current) {
          await callTiming('start')
          bindTiming()
        }
      })()
    } else {
      // true → false：切到另一道题，立即暂停并解绑（无延迟）
      if (!isCompletedRef.current) {
        unbindTiming()
        void callTiming('pause')
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active])

  // 父组件传入 acHint → 主动刷新一次 progress，及时感知后端 finalizeTiming 结果
  useEffect(() => {
    if (acHint) {
      void fetchProgress()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [acHint])

  // 渲染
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

  if (isCompleted) {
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

  // 作业已结束但题目未 AC：展示累计用时 + 结束标记，不再计时
  if (assignmentEnded) {
    return (
      <span
        className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded text-xs font-medium bg-muted/50 text-muted-foreground border border-border ${className || ''}`}
        title="作业已结束（未 AC，仅保留累计用时）"
      >
        <PauseCircle className="w-3 h-3" />
        {compact ? formatDurationMs(displayMs) : `累计 ${formatDurationMs(displayMs)}`}
      </span>
    )
  }

  // 计时中或已暂停
  const isPaused = progress?.isPaused === true
  return (
    <span
      className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded text-xs font-medium border ${
        isPaused
          ? 'bg-muted/50 text-muted-foreground border-border'
          : 'bg-primary/10 text-primary-light border-primary/30'
      } ${className || ''}`}
      title={isPaused ? '计时已暂停（离开题目）' : '计时进行中'}
    >
      {isPaused ? <PauseCircle className="w-3 h-3" /> : <Clock className="w-3 h-3" />}
      {compact
        ? formatDurationMs(displayMs)
        : `${isPaused ? '已暂停 ' : '计时 '}${formatDurationMs(displayMs)}`}
    </span>
  )
}

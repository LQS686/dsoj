/**
 * GET /api/metrics - Prometheus 文本格式指标
 *
 * 为什么需要：当前只有日志，没有指标也没有外部告警。线上「队列堵了 / 内存涨了 /
 * 缓存没命中」只能靠人肉翻日志。这里用**零依赖**方式输出 Prometheus 文本格式，
 * 由 Prometheus / VictoriaMetrics 直接抓取。
 *
 * 鉴权（二者其一）：
 *   1. `Authorization: Bearer <METRICS_TOKEN>`（推荐给 Prometheus 用，避免共享登录态）
 *   2. 已登录且为 SYSTEM_ADMIN 的浏览器（便于人肉排查）
 * 两者都不满足时返回 404，不暴露该端点存在（减少扫描噪音）。
 */
import { NextResponse } from 'next/server'
import type { NextRequest } from 'next/server'
import { getBuildInfo } from '@/lib/build-info'
import { judgeQueue } from '@/lib/judge/queue'
import { isRedisQueueDriver } from '@/lib/judge/queue-driver'
import { getStreamStats } from '@/lib/judge/stream-queue'
import { getSandboxMode } from '@/lib/judge/sandbox'
import { cache, getCacheStats } from '@/lib/cache'
import { getUserFromRequest } from '@/lib/auth'
import { getCachedUser } from '@/lib/api/handler'
import { isSystemAdmin } from '@/lib/permissions'
import { getJudgeMetrics } from '@/lib/observability/judge-metrics'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

function unauthorized(): NextResponse {
  // 404 而非 401：尽量不要告诉扫描器「这里有个指标端点」
  return new NextResponse('Not Found', { status: 404 })
}

async function isAuthorized(req: NextRequest): Promise<boolean> {
  const expected = process.env.METRICS_TOKEN?.trim()
  if (expected) {
    const header = req.headers.get('authorization') || ''
    const match = header.match(/^Bearer\s+(.+)$/i)
    if (match && timingSafeEqualStr(match[1].trim(), expected)) return true
  }

  const session = getUserFromRequest(req)
  if (!session?.userId) return false
  const user = await getCachedUser(session.userId, session.tokenVersion)
  return isSystemAdmin(user)
}

/** 定长比较，避免通过响应时间猜测 token */
function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

function metric(
  lines: string[],
  name: string,
  help: string,
  type: 'gauge' | 'counter',
  value: number,
  labels?: Record<string, string>
): void {
  lines.push(`# HELP ${name} ${help}`)
  lines.push(`# TYPE ${name} ${type}`)
  const labelStr = labels
    ? '{' +
      Object.entries(labels)
        .map(([k, v]) => `${k}="${String(v).replace(/"/g, '\\"')}"`)
        .join(',') +
      '}'
    : ''
  lines.push(`${name}${labelStr} ${value}`)
}

export async function GET(req: NextRequest) {
  if (!(await isAuthorized(req))) return unauthorized()

  const mem = process.memoryUsage()
  const queue = judgeQueue.getStats()
  const build = getBuildInfo()
  const lines: string[] = []

  lines.push('# metrics for dashan-oj, Prometheus text format 0.0.4')

  metric(lines, 'app_up', 'Process is serving requests', 'gauge', 1)
  metric(
    lines,
    'app_uptime_seconds',
    'Process uptime in seconds',
    'gauge',
    Math.floor(process.uptime())
  )
  metric(lines, 'app_info', 'Build info (labels carry version)', 'gauge', 1, {
    git: build.gitHash,
    node: build.nodeVersion,
    env: build.env,
  })
  metric(lines, 'process_resident_memory_bytes', 'Resident set size', 'gauge', mem.rss)
  metric(lines, 'nodejs_heap_used_bytes', 'V8 heap used', 'gauge', mem.heapUsed)

  metric(lines, 'judge_queue_waiting', 'Jobs waiting in the judge queue', 'gauge', queue.waiting)
  metric(lines, 'judge_queue_active', 'Jobs currently being judged', 'gauge', queue.active)
  metric(
    lines,
    'judge_queue_completed_recent',
    'Recently completed jobs kept in memory',
    'gauge',
    queue.completed
  )

  // 拆分拓扑：队列在 Redis Stream 里，本地内存队列是空的，必须额外暴露 Stream 指标
  if (isRedisQueueDriver()) {
    const stream = await getStreamStats()
    if (stream) {
      metric(
        lines,
        'judge_stream_length',
        'Entries retained in the Redis Stream (incl. consumed history)',
        'gauge',
        stream.length
      )
      metric(
        lines,
        'judge_stream_pending',
        'Delivered but not ACKed (PEL) entries',
        'gauge',
        stream.pending
      )
      if (stream.lag !== null) {
        // 真正的「待消费积压」：length 含已消费历史，不能直接当 backlog 用
        metric(
          lines,
          'judge_stream_lag',
          'Entries not yet delivered to any consumer',
          'gauge',
          stream.lag
        )
      }
      metric(
        lines,
        'judge_stream_consumers',
        'Active consumers in the judge group',
        'gauge',
        stream.consumers
      )
    }
    metric(lines, 'judge_queue_driver_redis', 'Judge queue driver is redis', 'gauge', 1)
  }

  metric(
    lines,
    'app_cache_entries',
    'Entries held in the in-process L1 cache',
    'gauge',
    cache.size()
  )

  // 缓存命中率：只有 entries 数看不出「是否真的命中」，按层区分才能定位
  // 「Redis 挂了」或「key 设计导致永远 miss」。
  {
    const stats = getCacheStats()
    metric(
      lines,
      'app_cache_hits_total',
      'Cache hits since process start',
      'counter',
      stats.l1Hits,
      {
        layer: 'l1',
      }
    )
    metric(
      lines,
      'app_cache_hits_total',
      'Cache hits since process start',
      'counter',
      stats.redisHits,
      { layer: 'l2' }
    )
    metric(
      lines,
      'app_cache_misses_total',
      'Cache misses since process start',
      'counter',
      stats.misses
    )
  }

  // 判题耗时直方图（分编译 / 总耗时）：日志给单次细节，这里给趋势与分位
  {
    const jm = getJudgeMetrics()
    for (const [name, hist, help] of [
      ['judge_job_duration_seconds', jm.total, 'Total judge duration (compile + run)'],
      ['judge_compile_duration_seconds', jm.compile, 'Compile phase duration'],
    ] as const) {
      lines.push(`# HELP ${name} ${help}`)
      lines.push(`# TYPE ${name} histogram`)
      for (const b of hist.buckets) {
        const le = typeof b.le === 'number' ? String(b.le) : '+Inf'
        lines.push(`${name}_bucket{le="${le}"} ${b.count}`)
      }
      lines.push(`${name}_count ${hist.count}`)
      lines.push(`${name}_sum ${hist.sum.toFixed(6)}`)
    }
  }

  // 沙箱是否真的启用：0 表示选手程序只受 ulimit 限制（可读源码/联网），生产应该是 1
  metric(
    lines,
    'judge_sandbox_enabled',
    'Judge sandbox (bwrap) is active',
    'gauge',
    getSandboxMode() === 'bwrap' ? 1 : 0
  )

  return new NextResponse(lines.join('\n') + '\n', {
    status: 200,
    headers: {
      'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  })
}

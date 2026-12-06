/**
 * WebSocket 服务器 - Socket.IO
 * 用于实时推送评测结果和系统通知
 */

import type { Server as HTTPServer } from 'http'
import type { Socket } from 'socket.io'
import { Server as SocketIOServer } from 'socket.io'
import type { JWTPayload } from '@/lib/auth'
import { verifyToken } from '@/lib/auth'
import { canAccessAdmin } from '@/lib/permissions'
import { logger } from '@/lib/logger'
import { resolveClientIp } from '@/lib/http/client-ip'
import { readAuthTokenFromCookieHeader } from '@/lib/auth/cookie'

/**
 * WebSocket 实例必须通过 globalThis 共享，避免 Next.js standalone 模式下
 * server.ts（相对路径 import）与 API route（@/ 别名 import）加载成
 * 两个独立模块实例，导致 API route 持有的 io 永远为 null。
 */
type WSGlobal = typeof globalThis & {
  __wsIo?: SocketIOServer | null
  __wsRateLimitTimer?: ReturnType<typeof setInterval> | null
  __wsStaleConnTimer?: ReturnType<typeof setInterval> | null
}

const _g = globalThis as WSGlobal

function getIo(): SocketIOServer | null {
  return _g.__wsIo ?? null
}
function setIo(value: SocketIOServer | null): void {
  _g.__wsIo = value
}
function getRateLimitTimer(): ReturnType<typeof setInterval> | null {
  return _g.__wsRateLimitTimer ?? null
}
function setRateLimitTimer(value: ReturnType<typeof setInterval> | null): void {
  _g.__wsRateLimitTimer = value
}
function getStaleConnTimer(): ReturnType<typeof setInterval> | null {
  return _g.__wsStaleConnTimer ?? null
}
function setStaleConnTimer(value: ReturnType<typeof setInterval> | null): void {
  _g.__wsStaleConnTimer = value
}

const MAX_MESSAGE_SIZE = 1 * 1024 * 1024
const RATE_LIMIT_WINDOW = 60 * 1000
// 单 IP 每分钟最大连接数；可通过 WS_MAX_CONNECTIONS_PER_MIN 覆盖。
// 默认 30（生产）/ 100（开发）——兼容校园 NAT 多人共享出口 IP，同时防御恶意刷连接。
const RATE_LIMIT_MAX_CONNECTIONS = (() => {
  const v = process.env.WS_MAX_CONNECTIONS_PER_MIN
  if (v !== undefined && v !== '') {
    const n = parseInt(v, 10)
    if (Number.isFinite(n) && n > 0) return n
  }
  return process.env.NODE_ENV === 'development' ? 100 : 30
})()
const MAX_HEARTBEATS_PER_MINUTE = 30

const ALLOWED_EVENT_TYPES = [
  'join',
  'leave',
  'watchSubmission',
  'unwatchSubmission',
  // 作业计时在线会话：bind 成功后开始计时，unbind/断线时暂停
  'timing:bind',
  'timing:unbind',
  'ping',
  'pong',
] as const

/** 校验 24 位十六进制 ObjectId（socket 入参必须做格式校验，避免把任意字符串塞进查询） */
function isHexObjectId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{24}$/i.test(value)
}

function submissionRoom(submissionId: string) {
  return `submission:${submissionId}`
}

const connectionRateLimit = new Map<string, { count: number; resetAt: number }>()

function cleanupRateLimit(): void {
  const now = Date.now()
  for (const [ip, data] of connectionRateLimit.entries()) {
    if (now > data.resetAt) {
      connectionRateLimit.delete(ip)
    }
  }
}

setRateLimitTimer(setInterval(cleanupRateLimit, 60 * 1000))

async function authenticateSocket(socket: Socket): Promise<JWTPayload | null> {
  try {
    const token = readAuthTokenFromCookieHeader(socket.handshake.headers.cookie || '')

    if (!token) {
      return null
    }

    const payload = verifyToken(token)
    if (!payload?.userId) return null

    // 校验 tokenVersion / isBanned，与 HTTP withApi 一致
    const { getCachedUser } = await import('@/lib/api/handler')
    const user = await getCachedUser(payload.userId, payload.tokenVersion)
    if (!user) return null

    return {
      ...payload,
      role: user.role,
      username: user.username,
      email: user.email || payload.email,
    }
  } catch (error) {
    logger.error('❌ Socket 认证失败:', error)
    return null
  }
}

function getClientIP(socket: Socket): string {
  const forwarded = socket.handshake.headers['x-forwarded-for']
  const forwardedStr = Array.isArray(forwarded) ? forwarded[0] : forwarded
  return resolveClientIp(forwardedStr, socket.handshake.address || null)
}

function checkRateLimit(ip: string): { allowed: boolean; remaining: number } {
  const now = Date.now()
  const record = connectionRateLimit.get(ip)

  if (!record || now > record.resetAt) {
    connectionRateLimit.set(ip, {
      count: 1,
      resetAt: now + RATE_LIMIT_WINDOW,
    })
    return { allowed: true, remaining: RATE_LIMIT_MAX_CONNECTIONS - 1 }
  }

  if (record.count >= RATE_LIMIT_MAX_CONNECTIONS) {
    return { allowed: false, remaining: 0 }
  }

  record.count++
  return { allowed: true, remaining: RATE_LIMIT_MAX_CONNECTIONS - record.count }
}

/**
 * 初始化 WebSocket 服务器
 */
export function initWebSocketServer(httpServer: HTTPServer) {
  if (getIo()) {
    logger.info('⚠️  WebSocket 服务器已存在')
    return getIo()!
  }

  logger.info('🔧 正在初始化 WebSocket 服务器...')

  const ioInstance = new SocketIOServer(httpServer, {
    cors: {
      // P2 安全修复：开发环境不再使用通配 '*'，仅允许本地 Next.js 默认端口访问
      origin:
        process.env.NODE_ENV === 'production'
          ? process.env.FRONTEND_URL
          : ['http://localhost:3000', 'http://127.0.0.1:3000'],
      methods: ['GET', 'POST'],
      credentials: true,
    },
    path: '/socket.io/',
    // 仅 WebSocket：禁止 Engine.IO HTTP long-polling，降低延迟与代理歧义
    transports: ['websocket'],
    allowUpgrades: false,
    pingInterval: 10000,
    pingTimeout: 5000,
    maxHttpBufferSize: MAX_MESSAGE_SIZE,
  })

  const connectedClients = new Map<
    string,
    {
      socketId: string
      userId: string | null
      role: string | null
      tokenVersion: number | null
      /** 最近活跃时间（心跳刷新）；用于清理僵尸连接，勿用「建连年龄」 */
      lastSeenAt: number
      heartbeatCount: number
      heartbeatWindowStart: number
      isAuthenticated: boolean
      watchedSubmissionId: string | null
    }
  >()

  ioInstance.on('connection', async (socket) => {
    const clientIP = getClientIP(socket)

    const rateCheck = checkRateLimit(clientIP)
    if (!rateCheck.allowed) {
      logger.warn(`连接被速率限制拒绝: IP=${clientIP}, Socket=${socket.id}`)
      socket.emit('error', { event: 'connection', message: '连接过于频繁，请稍后再试' })
      socket.disconnect(true)
      return
    }

    const auth = await authenticateSocket(socket)
    const isAuthenticated = auth !== null

    logger.info(
      `✅ 客户端连接: ${socket.id}, IP=${clientIP}, 认证=${isAuthenticated}, 剩余配额=${rateCheck.remaining}`
    )

    connectedClients.set(socket.id, {
      socketId: socket.id,
      userId: auth?.userId ?? null,
      role: auth?.role ?? null,
      tokenVersion: typeof auth?.tokenVersion === 'number' ? auth.tokenVersion : null,
      lastSeenAt: Date.now(),
      heartbeatCount: 0,
      heartbeatWindowStart: Date.now(),
      isAuthenticated: isAuthenticated,
      watchedSubmissionId: null,
    })

    // P0 修复：所有客户端（含未认证）默认加入公共广播房间，
    // 但 broadcastMessage 改为房间隔离后，必须显式 join 才能收到。
    // 这里允许所有客户端加入（含未认证，因为 leaderboard 等公开信息），
    // joinPublicRoom 内部已做异常吞错。
    joinPublicRoom(socket)

    // 根因修复：认证成功后立刻加入 user:{id}，不依赖客户端 emit('join')。
    // 旧路径存在竞态——connection 里 await 认证期间 join 监听器尚未注册，
    // 客户端 connect 后立刻 emit('join') 会被丢掉，房间为空，
    // io.to(room).emit 仍“成功”但无人接收，弹窗永久停在「评测中」。
    if (auth?.userId) {
      const roomName = `user:${auth.userId}`
      socket.join(roomName)
      logger.info(`用户 ${auth.userId} 已自动加入房间: ${roomName}`)
      socket.emit('joined', { userId: auth.userId, room: roomName })
    }

    socket.use((packet, next) => {
      const [eventName, ...args] = packet
      const client = connectedClients.get(socket.id)
      if (client) {
        client.lastSeenAt = Date.now()
        connectedClients.set(socket.id, client)
      }

      if (!ALLOWED_EVENT_TYPES.includes(eventName as (typeof ALLOWED_EVENT_TYPES)[number])) {
        logger.warn(`⚠️  未知消息类型: ${eventName}, Socket=${socket.id}`)
        return next()
      }

      const messageSize = JSON.stringify(args).length
      if (messageSize > MAX_MESSAGE_SIZE) {
        logger.warn(
          `⚠️  消息大小超限: ${messageSize} bytes, Socket=${socket.id}, 事件=${eventName}`
        )
        return next(new Error('消息大小超过限制'))
      }

      if (
        eventName === 'join' ||
        eventName === 'leave' ||
        eventName === 'watchSubmission' ||
        eventName === 'unwatchSubmission'
      ) {
        if (!client?.isAuthenticated) {
          logger.warn(`🚫 未认证用户尝试访问私有房间: Socket=${socket.id}, 事件=${eventName}`)
          socket.emit('error', { event: eventName, message: '请先认证后再访问私有房间' })
          return next(new Error('未认证'))
        }
      }

      next()
    })

    socket.on('join', (data: string | { userId: string; token?: string }) => {
      try {
        const client = connectedClients.get(socket.id)
        if (!client?.isAuthenticated) {
          logger.warn(`🚫 未认证用户尝试加入私有房间: Socket=${socket.id}`)
          socket.emit('error', { event: 'join', message: '请先认证后再加入私有房间' })
          return
        }

        let userId: string
        if (typeof data === 'string') {
          userId = data
        } else {
          userId = data.userId
        }

        if (!userId) {
          logger.error('join 事件缺少 userId')
          socket.emit('error', { event: 'join', message: '缺少 userId 参数' })
          return
        }

        if (client.userId && client.userId !== userId) {
          logger.warn(
            `用户ID不匹配: Socket=${socket.id}, 认证用户=${client.userId}, 请求用户=${userId}`
          )
          socket.emit('error', { event: 'join', message: '用户ID不匹配' })
          return
        }

        const roomName = `user:${userId}`
        const alreadyInRoom = socket.rooms.has(roomName)
        if (!alreadyInRoom) {
          socket.join(roomName)
          logger.info(`用户 ${userId} 加入房间: ${roomName}`)
        }
        client.userId = userId
        connectedClients.set(socket.id, client)
        socket.emit('joined', { userId, room: roomName })
      } catch (error) {
        logger.error('❌ 处理 join 事件错误:', error)
        socket.emit('error', { event: 'join', message: '处理加入房间失败' })
      }
    })

    socket.on('leave', (userId: string) => {
      try {
        const client = connectedClients.get(socket.id)
        if (!client?.isAuthenticated) {
          socket.emit('error', { event: 'leave', message: '请先认证后再操作' })
          return
        }

        if (!userId) {
          socket.emit('error', { event: 'leave', message: '缺少 userId 参数' })
          return
        }
        if (client.userId !== userId) {
          socket.emit('error', { event: 'leave', message: '只能离开自己的房间' })
          return
        }

        const roomName = `user:${userId}`
        socket.leave(roomName)
        logger.info(`👋 用户 ${userId} 离开房间: ${roomName}`)
        socket.emit('left', { userId, room: roomName })
      } catch (error) {
        logger.error('❌ 处理 leave 事件错误:', error)
        socket.emit('error', { event: 'leave', message: '处理离开房间失败' })
      }
    })

    /** 管理员订阅单条提交房间（查看他人提交详情，不依赖选手 user 房间） */
    socket.on('watchSubmission', async (submissionId: string) => {
      try {
        const client = connectedClients.get(socket.id)
        if (!client?.isAuthenticated || !client.userId) {
          socket.emit('error', { event: 'watchSubmission', message: '请先认证' })
          return
        }
        if (!submissionId || typeof submissionId !== 'string') {
          socket.emit('error', { event: 'watchSubmission', message: '缺少 submissionId' })
          return
        }
        // 实时查库角色，避免连接时缓存的旧 role 在降权后仍可订阅
        const { getCachedUser } = await import('@/lib/api/handler')
        const fresh = await getCachedUser(client.userId)
        if (!fresh || !canAccessAdmin(fresh)) {
          client.role = fresh?.role ?? client.role
          connectedClients.set(socket.id, client)
          socket.emit('error', { event: 'watchSubmission', message: '需要管理员权限' })
          return
        }
        client.role = fresh.role
        if (client.watchedSubmissionId) {
          socket.leave(submissionRoom(client.watchedSubmissionId))
        }
        const room = submissionRoom(submissionId)
        socket.join(room)
        client.watchedSubmissionId = submissionId
        connectedClients.set(socket.id, client)
        logger.info(`管理员 ${client.userId} 订阅提交房间: ${room}`)
        socket.emit('watchingSubmission', { submissionId, room })
      } catch (error) {
        logger.error('❌ 处理 watchSubmission 错误:', error)
        socket.emit('error', { event: 'watchSubmission', message: '订阅提交失败' })
      }
    })

    socket.on('unwatchSubmission', async (submissionId?: string) => {
      try {
        const client = connectedClients.get(socket.id)
        if (!client?.isAuthenticated || !client.userId) {
          socket.emit('error', { event: 'unwatchSubmission', message: '请先认证' })
          return
        }
        // 允许离开房间：降权后仍须能离房，避免继续接收提交推送
        const targetId = submissionId || client.watchedSubmissionId
        if (!targetId) return
        socket.leave(submissionRoom(targetId))
        if (client.watchedSubmissionId === targetId) {
          client.watchedSubmissionId = null
          connectedClients.set(socket.id, client)
        }
        socket.emit('unwatchedSubmission', { submissionId: targetId })
      } catch (error) {
        logger.error('❌ 处理 unwatchSubmission 错误:', error)
      }
    })

    socket.on('disconnect', (reason) => {
      logger.info(`❌ 客户端断开: ${socket.id}, 原因: ${reason}`)

      connectedClients.delete(socket.id)
      // 断网/休眠/崩溃/强杀：按断开时刻结算该 socket 绑定的计时会话
      // （正常关闭会先走显式 pause/unbind，这里是异常路径的兜底）
      void import('@/lib/class/timing-sessions')
        .then((m) => m.unbindAllForSocket(socket.id))
        .catch((err) => logger.warn('[timing] 断线结算失败', { error: String(err) }))
    })

    /**
     * 作业计时：绑定当前题目。
     * 同一作业只允许一道题在计时（开新题自动暂停其它题，跨标签也生效）。
     */
    socket.on('timing:bind', (data: { assignmentId?: string; problemId?: string }) => {
      void (async () => {
        const client = connectedClients.get(socket.id)
        if (!client?.isAuthenticated || !client.userId) {
          socket.emit('error', { event: 'timing:bind', message: '请先认证' })
          return
        }
        const assignmentId = data?.assignmentId
        const problemId = data?.problemId
        if (!isHexObjectId(assignmentId) || !isHexObjectId(problemId)) {
          socket.emit('error', { event: 'timing:bind', message: '参数不合法' })
          return
        }
        const { bindTimingSession } = await import('@/lib/class/timing-sessions')
        await bindTimingSession(socket.id, {
          userId: client.userId,
          assignmentId,
          problemId,
        })
      })().catch((err) => logger.error('❌ 处理 timing:bind 错误:', err))
    })

    /**
     * 作业计时：解绑（切题 / 关闭标签 / 离开题目页时由客户端显式发送）。
     * 仅当没有其它标签还绑着这道题时才真正暂停。
     */
    socket.on('timing:unbind', (data: { assignmentId?: string; problemId?: string }) => {
      void (async () => {
        const client = connectedClients.get(socket.id)
        if (!client?.isAuthenticated || !client.userId) return
        const assignmentId = data?.assignmentId
        const problemId = data?.problemId
        if (!isHexObjectId(assignmentId) || !isHexObjectId(problemId)) return
        const { unbindTimingSession } = await import('@/lib/class/timing-sessions')
        await unbindTimingSession(socket.id, {
          userId: client.userId,
          assignmentId,
          problemId,
        })
      })().catch((err) => logger.error('❌ 处理 timing:unbind 错误:', err))
    })

    socket.on('error', (error) => {
      logger.error('❌ Socket 错误:', error)
      socket.emit('error', { event: 'unknown', message: '发生未知错误' })
    })

    socket.on('ping', () => {
      const client = connectedClients.get(socket.id)
      if (!client) return

      const now = Date.now()
      client.lastSeenAt = now
      if (now - client.heartbeatWindowStart > 60 * 1000) {
        client.heartbeatCount = 1
        client.heartbeatWindowStart = now
      } else {
        client.heartbeatCount++
      }

      if (client.heartbeatCount > MAX_HEARTBEATS_PER_MINUTE) {
        logger.warn(
          `检测到异常心跳模式: Socket=${socket.id}, 心跳次数=${client.heartbeatCount}/分钟`
        )
        socket.emit('error', { event: 'ping', message: '心跳频率异常' })
        socket.disconnect(true)
        return
      }

      // 已认证连接：周期性复核 tokenVersion / 封禁，吊销后立即断开
      if (client.isAuthenticated && client.userId) {
        void (async () => {
          try {
            const { getCachedUser } = await import('@/lib/api/handler')
            const user = await getCachedUser(client.userId!, client.tokenVersion ?? undefined)
            if (!user) {
              logger.warn(`会话已失效，断开 WebSocket: user=${client.userId}, socket=${socket.id}`)
              socket.emit('error', { event: 'auth', message: '会话已失效，请重新登录' })
              socket.disconnect(true)
              return
            }
            client.role = user.role
            socket.emit('pong')
            connectedClients.set(socket.id, client)
          } catch (err) {
            logger.error('心跳会话复核失败', err)
            socket.emit('pong')
            connectedClients.set(socket.id, client)
          }
        })()
        return
      }

      socket.emit('pong')
      connectedClients.set(socket.id, client)
    })

    socket.conn.on('heartbeat_timeout', () => {
      logger.warn(`⚠️  心跳超时: ${socket.id}`)
      socket.disconnect(true)
    })
  })

  // 仅清理长时间无心跳的僵尸连接（Engine.IO ping 已覆盖正常超时；此处兜底）
  setStaleConnTimer(
    setInterval(() => {
      const now = Date.now()
      const idleThreshold = 5 * 60 * 1000

      for (const [socketId, clientInfo] of connectedClients.entries()) {
        if (now - clientInfo.lastSeenAt > idleThreshold) {
          logger.warn(`⚠️  清理空闲连接: ${socketId}`)
          const targetSocket = getIo()?.sockets.sockets.get(socketId)
          if (targetSocket) {
            targetSocket.disconnect(true)
          }
          connectedClients.delete(socketId)
        }
      }
    }, 60 * 1000)
  )

  setIo(ioInstance)
  logger.info('WebSocket 服务器已启动')
  logger.info(`WebSocket 实例状态: ${getIo() ? '已初始化' : '未初始化'}`)
  return ioInstance
}

/**
 * 关闭 WebSocket 服务器并清理定时器
 * 供 server.ts 优雅关闭时调用：clearInterval 两个定时器 + io.close()
 */
export function closeWebSocket(): void {
  const rateTimer = getRateLimitTimer()
  if (rateTimer) {
    clearInterval(rateTimer)
    setRateLimitTimer(null)
  }
  const staleTimer = getStaleConnTimer()
  if (staleTimer) {
    clearInterval(staleTimer)
    setStaleConnTimer(null)
  }
  const ioInstance = getIo()
  if (ioInstance) {
    try {
      ioInstance.close()
    } catch (e) {
      logger.error('关闭 WebSocket 服务器失败', e)
    }
    setIo(null)
  }
}

/**
 * 获取 WebSocket 服务器实例
 */
export function getIO(): SocketIOServer | null {
  const ioInstance = getIo()
  if (!ioInstance) {
    logger.warn('⚠️  WebSocket 服务器尚未初始化')
    return null
  }
  return ioInstance
}

/**
 * 发送提交状态更新到指定用户
 */
export function emitSubmissionUpdate(
  userId: string,
  data: {
    id: string
    status: string
    score: number
    time?: number
    memory?: number
    passedTests?: number
    totalTests?: number
    problemId?: string
    message?: string
    testResults?: Array<{
      testId: string
      status: string
      time: number
      memory: number
      message?: string
    }>
    timeElapsedMs?: number
    assignmentSubmissionId?: string
  }
) {
  const ioInstance = getIO()
  if (!ioInstance) {
    logger.warn('⚠️  WebSocket 服务器未初始化，跳过推送')
    return
  }

  const roomName = `user:${userId}`
  const subRoom = submissionRoom(data.id)
  ioInstance.to(roomName).emit('submission:update', data)
  ioInstance.to(subRoom).emit('submission:update', data)

  // 热路径只打轻量日志；fetchSockets 会遍历适配器，高频终态/进度推送时成本偏高
  logger.debug(`📤 推送提交更新到 ${roomName} / ${subRoom}:`, {
    id: data.id,
    status: data.status,
    score: data.score,
    time: data.time,
    memory: data.memory,
  })
}

/** 同提交进度推送节流，避免多测点并行时打爆 WebSocket */
const progressThrottle = new Map<string, number>()
const PROGRESS_THROTTLE_MS = 150

/**
 * 发送评测进度到指定用户
 */
export function emitJudgeProgress(
  userId: string,
  data: {
    submissionId: string
    currentTest: number
    totalTests: number
    status: string
  }
) {
  const ioInstance = getIO()
  if (!ioInstance) return

  const now = Date.now()
  const isTerminalProgress =
    data.currentTest <= 0 || (data.totalTests > 0 && data.currentTest >= data.totalTests)
  const lastAt = progressThrottle.get(data.submissionId) ?? 0
  if (!isTerminalProgress && now - lastAt < PROGRESS_THROTTLE_MS) {
    return
  }
  if (isTerminalProgress && data.currentTest >= data.totalTests && data.totalTests > 0) {
    progressThrottle.delete(data.submissionId)
  } else {
    progressThrottle.set(data.submissionId, now)
  }

  const roomName = `user:${userId}`
  const subRoom = submissionRoom(data.submissionId)
  ioInstance.to(roomName).emit('judge:progress', data)
  ioInstance.to(subRoom).emit('judge:progress', data)
  logger.debug(`📊 推送评测进度到 ${roomName} / ${subRoom}: ${data.currentTest}/${data.totalTests}`)
}

/** 清理指定提交的进度节流条目（终态/失败时调用，防止长跑服务内存泄漏） */
export function cleanupJudgeProgress(submissionId: string): void {
  progressThrottle.delete(submissionId)
}

/**
 * 发送系统通知到指定用户
 */
export function emitNotification(
  userId: string,
  notification: {
    type: 'info' | 'success' | 'warning' | 'error'
    title: string
    message: string
    unreadCount?: number
    id?: string
  }
) {
  const ioInstance = getIO()
  if (!ioInstance) return

  const roomName = `user:${userId}`
  ioInstance.to(roomName).emit('notification', notification)
  logger.info(`🔔 发送通知到用户 ${userId}:`, notification.title)
}

/**
 * 广播消息到所有在线用户
 *
 * 修复 P0：改为房间隔离。
 *   - 之前用 ioInstance.emit(...) 推送给所有客户端（含未认证连接），
 *     可能导致跨用户信息泄漏。
 *   - 现在使用公共房间 'broadcast:public'，未订阅该房间的客户端拿不到。
 *   - 调用方需在用户 connect 时 socket.join('broadcast:public')。
 */
const BROADCAST_PUBLIC_ROOM = 'broadcast:public'

export function broadcastMessage(event: string, data: unknown) {
  const ioInstance = getIO()
  if (!ioInstance) return

  ioInstance.to(BROADCAST_PUBLIC_ROOM).emit(event, data)
  logger.info(`广播消息: ${event}`)
}

/**
 * 显式加入公共广播房间（已认证用户默认自动加入）
 */
export function joinPublicRoom(socket: Socket) {
  if (!socket) return
  try {
    socket.join(BROADCAST_PUBLIC_ROOM)
  } catch {
    // ignore
  }
}

/**
 * 获取在线用户数
 */
export function getOnlineUserCount(): number {
  const ioInstance = getIO()
  if (!ioInstance) return 0
  return ioInstance.sockets.sockets.size
}

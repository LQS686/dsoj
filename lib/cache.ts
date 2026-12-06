import 'server-only'

import type Redis from 'ioredis'
import { logger } from './logger'
import { isRedisConfigured } from './redis'
import { waitForRedisReady } from './redis-ready'

export interface CacheOptions {
  ttl?: number // 缓存过期时间（毫秒）
  key?: string // 自定义缓存键
}

const MAX_CACHE_SIZE = 10000
const REDIS_KEY_PREFIX = 'appcache:'

/**
 * 跨实例 L1 失效广播频道。
 *
 * 背景：L1（进程内 Map）在 `cache.delete` 时只会清掉本进程的副本；
 * 多实例部署下，其它实例会继续用旧值直到 TTL 到期（`problem:byId` 60s、
 * `contest:rank` 15s、默认 5 分钟），表现为「改了题面，别人刷新还是旧的」。
 *
 * 方案：删除/清空时向 Redis 发一条失效消息，各实例订阅后清理自己的 L1。
 * 失败（Redis 不可用/订阅未就绪）时静默忽略，退化为原有的「等 TTL」行为。
 */
const INVALIDATE_CHANNEL = 'dsoj:cache:invalidate'

/**
 * 命中统计（供 /api/metrics 使用）。
 *
 * 为什么需要：缓存是否真的生效，只看 entries 数量看不出来——大量请求仍然
 * 穿透到 DB 时 entries 也可能是满的。按层区分 L1/L2 才能定位「Redis 挂了」
 * 或「key 设计导致永远 miss」。
 */
interface CacheCounters {
  l1Hits: number
  redisHits: number
  misses: number
}
const counters: CacheCounters = (() => {
  const g = globalThis as typeof globalThis & { __cacheCounters?: CacheCounters }
  if (!g.__cacheCounters) g.__cacheCounters = { l1Hits: 0, redisHits: 0, misses: 0 }
  return g.__cacheCounters
})()

export function getCacheStats(): CacheCounters & { entries: number } {
  return { ...counters, entries: cache.size() }
}

interface InvalidateMessage {
  op: 'del' | 'prefix' | 'clear'
  key?: string
}

/** 前缀匹配规则（内存存储与 Redis SCAN 曾经语义不同，这里统一为「前缀 + ':' 或完全相等」） */
function matchesPrefix(key: string, prefix: string): boolean {
  return key === prefix || key.startsWith(prefix + ':')
}

/** Redis JSON 标记：避免 Date 被 toJSON 成裸 ISO 字符串后无法还原 */
const DATE_TAG = '__dsoj_date__'

/** 在 JSON.stringify 之前把 Date 打成标签（Date.toJSON 会抢先变成字符串，replacer 接不到 Date） */
function tagDatesForRedis(value: unknown): unknown {
  if (value instanceof Date) {
    return { [DATE_TAG]: value.toISOString() }
  }
  if (Array.isArray(value)) {
    return value.map(tagDatesForRedis)
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = tagDatesForRedis(v)
    }
    return out
  }
  return value
}

function redisReviver(_key: string, value: unknown): unknown {
  if (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    DATE_TAG in (value as Record<string, unknown>)
  ) {
    const iso = (value as Record<string, unknown>)[DATE_TAG]
    if (typeof iso === 'string') {
      const d = new Date(iso)
      if (!Number.isNaN(d.getTime())) return d
    }
  }
  return value
}

class Cache {
  private storage: Map<string, { value: unknown; expiry: number }> = new Map()
  private cleanupInterval: NodeJS.Timeout
  // PERF-05 singleflight：缓存 miss 时去重并发同 key 回源请求
  private inflight: Map<string, Promise<unknown>> = new Map()
  private redis: Redis | null = null
  private redisInit: Promise<boolean> | null = null
  /** 失效广播订阅连接（必须独立于命令连接：订阅模式下不能执行普通命令） */
  private subscriber: Redis | null = null
  private subscriberInit: Promise<void> | null = null
  /** 连接不可用时的退避截止时间：避免每个请求都重新探测 Redis */
  private redisRetryAt = 0

  constructor() {
    // 每5分钟清理一次过期缓存
    this.cleanupInterval = setInterval(() => this.cleanup(), 5 * 60 * 1000)
  }

  private cleanup() {
    const now = Date.now()
    for (const [key, { expiry }] of this.storage.entries()) {
      if (expiry < now) {
        this.storage.delete(key)
      }
    }
  }

  dispose() {
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval)
      this.cleanupInterval = null as unknown as NodeJS.Timeout
    }
    if (this.subscriber) {
      try {
        this.subscriber.disconnect()
      } catch {
        /* ignore */
      }
      this.subscriber = null
    }
    this.storage.clear()
    this.inflight.clear()
  }

  /**
   * 多实例：REDIS_URL 可用时 Redis 优先，内存作为本进程 L1。
   * 未配置 REDIS_URL 时仅内存（单实例 / 本地开发）。
   */
  private async ensureRedis(): Promise<boolean> {
    if (!isRedisConfigured()) return false
    if (this.redis) return true
    if (Date.now() < this.redisRetryAt) return false
    if (this.redisInit) return this.redisInit

    this.redisInit = (async () => {
      try {
        const { getRedisClient } = await import('./redis')
        const client = getRedisClient()
        // 冷启动时连接可能还没建立：先主动 connect 并给一小段宽限，再决定是否降级，
        // 否则前几秒的缓存只写 L1、且失效广播发不出去。
        if (!(await waitForRedisReady(client))) {
          this.redisRetryAt = Date.now() + 3000
          return false
        }
        this.redis = client
        // 首次连通后建立失效广播订阅（失败不影响缓存主链路）
        void this.ensureSubscriber()
        return true
      } catch (error) {
        this.redisRetryAt = Date.now() + 3000
        logger.warn('[cache] Redis 不可用，降级为内存缓存', {
          error: error instanceof Error ? error.message : String(error),
        })
        this.redis = null
        return false
      } finally {
        this.redisInit = null
      }
    })()

    return this.redisInit
  }

  private redisKey(key: string): string {
    return `${REDIS_KEY_PREFIX}${key}`
  }

  /** 建立 L1 失效广播订阅（幂等；失败静默降级） */
  private async ensureSubscriber(): Promise<void> {
    if (this.subscriber || !this.redis) return
    if (this.subscriberInit) return this.subscriberInit

    this.subscriberInit = (async () => {
      try {
        const sub = this.redis!.duplicate()
        // 必须挂 error 监听：ioredis 在无监听时会抛未捕获的 'error' 事件导致进程退出
        sub.on('error', (error) => {
          logger.warn('[cache] 失效订阅连接异常', {
            error: error instanceof Error ? error.message : String(error),
          })
        })
        // duplicate() 得到的是全新连接（status=wait）。若不等它就绪直接 subscribe，
        // 会因 enableOfflineQueue=false 抛 "Stream isn't writeable" 并被 catch 吞掉——
        // 结果是「订阅从未建立」，跨实例失效静默失效（单机测试看不出来，多实例才暴露）。
        if (!(await waitForRedisReady(sub))) {
          throw new Error(`subscriber status=${sub.status}`)
        }
        await sub.subscribe(INVALIDATE_CHANNEL)
        sub.on('message', (_channel, payload) => {
          try {
            this.applyInvalidation(JSON.parse(payload) as InvalidateMessage)
          } catch {
            /* 消息损坏忽略 */
          }
        })
        this.subscriber = sub
        logger.info('[cache] 已订阅跨实例失效频道', { channel: INVALIDATE_CHANNEL })
      } catch (error) {
        logger.warn('[cache] 建立失效订阅失败，跨实例失效将退化为 TTL 到期', {
          error: error instanceof Error ? error.message : String(error),
        })
      } finally {
        this.subscriberInit = null
      }
    })()

    return this.subscriberInit
  }

  /** 本进程收到失效消息：只清 L1，不再广播（避免风暴） */
  private applyInvalidation(msg: InvalidateMessage): void {
    if (msg.op === 'clear') {
      this.storage.clear()
      this.inflight.clear()
      return
    }
    if (!msg.key) return
    if (msg.op === 'del') {
      this.storage.delete(msg.key)
      this.inflight.delete(msg.key)
      return
    }
    for (const key of this.storage.keys()) {
      if (matchesPrefix(key, msg.key)) this.storage.delete(key)
    }
    for (const key of this.inflight.keys()) {
      if (matchesPrefix(key, msg.key)) this.inflight.delete(key)
    }
  }

  /** 广播失效消息（失败静默：不影响本地已完成的失效） */
  private async publishInvalidation(msg: InvalidateMessage): Promise<void> {
    if (!(await this.ensureRedis()) || !this.redis) return
    try {
      await this.redis.publish(INVALIDATE_CHANNEL, JSON.stringify(msg))
    } catch (error) {
      logger.warn('[cache] 广播失效消息失败', {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  /**
   * LRU 淘汰：容量超限时移除最久未使用的条目。
   * Map 按插入顺序遍历，首项即最旧。get/set 时重新写入以更新顺序。
   */
  private evictIfNeeded() {
    while (this.storage.size >= MAX_CACHE_SIZE) {
      const oldestKey = this.storage.keys().next().value
      if (oldestKey === undefined) break
      this.storage.delete(oldestKey)
    }
  }

  private generateKey(prefix: string, ...args: unknown[]): string {
    const serializedArgs = args
      .map((arg) => {
        if (typeof arg === 'object' && arg !== null) {
          return JSON.stringify(arg)
        }
        return String(arg)
      })
      .join(':')
    return `${prefix}:${serializedArgs}`
  }

  private setMemory(key: string, value: unknown, ttlMs: number) {
    this.evictIfNeeded()
    this.storage.set(key, {
      value,
      expiry: Date.now() + ttlMs,
    })
  }

  private async setRedis(key: string, value: unknown, ttlMs: number) {
    if (!(await this.ensureRedis()) || !this.redis) return
    try {
      const ttlSec = Math.max(1, Math.ceil(ttlMs / 1000))
      await this.redis.set(
        this.redisKey(key),
        JSON.stringify(tagDatesForRedis(value)),
        'EX',
        ttlSec
      )
    } catch (error) {
      logger.warn('[cache] Redis set 失败', {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private async getRedis<T>(key: string): Promise<T | undefined> {
    if (!(await this.ensureRedis()) || !this.redis) return undefined
    try {
      const raw = await this.redis.get(this.redisKey(key))
      if (raw == null) return undefined
      return JSON.parse(raw, redisReviver) as T
    } catch (error) {
      logger.warn('[cache] Redis get 失败', {
        error: error instanceof Error ? error.message : String(error),
      })
      return undefined
    }
  }

  async get<T>(
    prefix: string,
    args: unknown[],
    fn: () => Promise<T>,
    options: CacheOptions = {}
  ): Promise<T> {
    const key = options.key || this.generateKey(prefix, ...args)
    const now = Date.now()
    const ttl = options.ttl || 5 * 60 * 1000

    // L1 内存
    const cached = this.storage.get(key)
    if (cached && cached.expiry > now) {
      counters.l1Hits++
      this.storage.delete(key)
      this.storage.set(key, cached)
      return cached.value as T
    }

    // L2 Redis（多实例共享）
    const fromRedis = await this.getRedis<T>(key)
    if (fromRedis !== undefined) {
      counters.redisHits++
      this.setMemory(key, fromRedis, ttl)
      return fromRedis
    }
    counters.misses++

    // PERF-05 singleflight：缓存 miss 时复用同 key 的 in-flight Promise，避免并发重复回源
    const inflightPromise = this.inflight.get(key)
    if (inflightPromise) {
      return inflightPromise as Promise<T>
    }

    const promise = fn()
    this.inflight.set(key, promise)
    try {
      const value = await promise
      // delete()/deleteByPrefix 可能已摘掉本 inflight：禁止把过期值写回
      if (this.inflight.get(key) === promise) {
        this.setMemory(key, value, ttl)
        await this.setRedis(key, value, ttl)
      }
      return value
    } finally {
      if (this.inflight.get(key) === promise) {
        this.inflight.delete(key)
      }
    }
  }

  set(key: string, value: unknown, ttl: number = 5 * 60 * 1000) {
    this.setMemory(key, value, ttl)
    void this.setRedis(key, value, ttl)
  }

  delete(key: string) {
    this.storage.delete(key)
    this.inflight.delete(key)
    void this.deleteRedis(key)
    void this.publishInvalidation({ op: 'del', key })
  }

  private async deleteRedis(key: string) {
    if (!(await this.ensureRedis()) || !this.redis) return
    try {
      await this.redis.del(this.redisKey(key))
    } catch (error) {
      logger.warn('[cache] Redis delete 失败', {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  /**
   * 按前缀删除所有匹配 key（用于批量缓存失效）
   * 例：cache.deleteByPrefix('ranking:list') 会删除 ranking:list:xxx 所有 key
   */
  deleteByPrefix(prefix: string): number {
    let count = 0
    for (const key of this.storage.keys()) {
      if (matchesPrefix(key, prefix)) {
        this.storage.delete(key)
        count++
      }
    }
    for (const key of this.inflight.keys()) {
      if (matchesPrefix(key, prefix)) this.inflight.delete(key)
    }
    void this.deleteRedisByPrefix(prefix)
    void this.publishInvalidation({ op: 'prefix', key: prefix })
    return count
  }

  private async deleteRedisByPrefix(prefix: string) {
    if (!(await this.ensureRedis()) || !this.redis) return
    try {
      const pattern = `${REDIS_KEY_PREFIX}${prefix}*`
      let cursor = '0'
      do {
        const [next, keys] = await this.redis.scan(cursor, 'MATCH', pattern, 'COUNT', 100)
        cursor = next
        if (keys.length > 0) {
          await this.redis.del(...keys)
        }
      } while (cursor !== '0')
    } catch (error) {
      logger.warn('[cache] Redis deleteByPrefix 失败', {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  clear() {
    this.storage.clear()
    this.inflight.clear()
    void this.clearRedisAll()
    void this.publishInvalidation({ op: 'clear' })
  }

  private async clearRedisAll() {
    if (!(await this.ensureRedis()) || !this.redis) return
    try {
      const pattern = `${REDIS_KEY_PREFIX}*`
      let cursor = '0'
      do {
        const [next, keys] = await this.redis.scan(cursor, 'MATCH', pattern, 'COUNT', 100)
        cursor = next
        if (keys.length > 0) {
          await this.redis.del(...keys)
        }
      } while (cursor !== '0')
    } catch (error) {
      logger.warn('[cache] Redis clear 失败', {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  size(): number {
    return this.storage.size
  }
}

// 导出单例实例
export const cache = new Cache()

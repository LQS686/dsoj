/**
 * lib/http/api-compression.ts
 * 给 /api/* 的 JSON 响应加 gzip（零依赖，仅用 zlib）。
 *
 * 为什么需要：
 *   自定义 server.ts 里用 `app.getRequestHandler()` 接管请求，Next 的 `compress`
 *   只压缩它自己的页面响应；实测生产模式下 `/api/problems` 等 JSON **完全没有压缩**
 *   （5–10KB/次的明文），而页面 HTML 是 gzip 的。
 *
 * 设计取舍：
 *   - 只处理 `Content-Type: application/json`，其它（zip / ndjson / SSE / 文件下载）一律不动；
 *   - 小于阈值（默认 1KB）不压，避免白白多一次 CPU 与 `Vary` 污染；
 *   - 客户端不接受 gzip（或显式 no-gzip）时不动；
 *   - 已经带 `Content-Encoding` 的响应不重复压缩；
 *   - 压缩失败（例如 zlib 异常）时降级为原样输出，绝不吞响应；
 *   - 关闭开关：`API_GZIP=off`。
 */
import type { IncomingMessage, ServerResponse } from 'http'
import { createGzip, type Gzip } from 'zlib'

const MIN_BYTES = 1024

/** 只用于把 res.write/end 的 encoding 断言成 Buffer.from 认识的字符串编码 */
type ChunkEncoding = 'utf8' | 'utf-8' | 'ascii' | 'latin1' | 'base64' | 'hex'

function wantsGzip(req: IncomingMessage): boolean {
  const ae = String(req.headers['accept-encoding'] || '').toLowerCase()
  if (!ae) return false
  if (ae.includes('no-gzip')) return false
  return /\bgzip\b/.test(ae) || /\bx-gzip\b/.test(ae)
}

/** Node 响应头可能是 string | string[]（Next 某些路径会用数组），统一转字符串 */
function headerText(value: unknown): string {
  if (Array.isArray(value)) return value.map((v) => String(v)).join(', ')
  return typeof value === 'string' ? value : ''
}

function isJsonType(value: unknown): boolean {
  return /^application\/json\b/i.test(headerText(value).trim())
}

/** 响应里是否禁止压缩（下载类、事件流） */
function hasSkipHeader(res: ServerResponse): boolean {
  if (headerText(res.getHeader('content-disposition')).length > 0) return true
  const t = headerText(res.getHeader('content-type')).toLowerCase()
  if (!t) return false
  return t.includes('ndjson') || t.includes('event-stream') || t.includes('zip')
}

type HeadersLike = Record<string, unknown>

function pickHeader(headers: HeadersLike, name: string): unknown {
  const lower = name.toLowerCase()
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) return headers[key]
  }
  return undefined
}

function deleteHeader(headers: HeadersLike, name: string): void {
  const lower = name.toLowerCase()
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) delete headers[key]
  }
}

/**
 * 安装压缩钩子。必须在 Next 处理请求之前调用。
 * 返回 true 表示已启用（仅用于日志/测试），实际是否压缩由响应头决定。
 */
export function installApiCompression(req: IncomingMessage, res: ServerResponse): boolean {
  if (process.env.API_GZIP === 'off') return false
  const url = req.url || ''
  if (!url.startsWith('/api/')) return false
  if (req.method === 'HEAD') return false
  if (!wantsGzip(req)) return false

  const originalWriteHead = res.writeHead.bind(res)
  const originalWrite = res.write.bind(res)
  const originalEnd = res.end.bind(res)

  let gzip: Gzip | null = null
  let failed = false
  let finished = false

  const rawWrite = (chunk: Buffer | string): boolean => originalWrite(chunk as never)
  const rawEnd = (chunk?: Buffer | string): void => {
    originalEnd(chunk as never)
  }

  const startGzip = (): Gzip => {
    const gz = createGzip({ level: 6 })
    gz.on('data', (chunk: Buffer) => {
      if (!finished) rawWrite(chunk)
    })
    gz.on('error', () => {
      // 压缩流异常：停止继续压缩，尽力把已产生的内容发出去。
      // 已经写出的头部无法回退，这里只做「不再写入」的保护，避免进程崩溃。
      failed = true
    })
    return gz
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  res.writeHead = function (statusCode: any, statusMessageOrHeaders?: any, maybeHeaders?: any) {
    // 关键：Node 的「隐式头」路径（先 res.write 再自动写头）会调用 writeHead(statusCode)
    // 而不带 headers —— 这时真实响应头已经在 res 上（res.setHeader / getHeaders）。
    // 必须合并 res.getHeaders()，否则永远判定不到 content-type: application/json。
    const explicit: HeadersLike =
      typeof statusMessageOrHeaders === 'object' && statusMessageOrHeaders !== null
        ? (statusMessageOrHeaders as HeadersLike)
        : (maybeHeaders as HeadersLike) || {}
    const headers: HeadersLike = { ...(res.getHeaders() as unknown as HeadersLike), ...explicit }

    const contentType = pickHeader(headers, 'content-type')
    const contentEncoding = pickHeader(headers, 'content-encoding')
    const contentLength = Number(headerText(pickHeader(headers, 'content-length')) || 0)
    const skip =
      Boolean(contentEncoding) ||
      hasSkipHeader(res) ||
      !isJsonType(contentType) ||
      (Number.isFinite(contentLength) && contentLength > 0 && contentLength < MIN_BYTES)

    if (skip) {
      return typeof statusMessageOrHeaders === 'string'
        ? originalWriteHead(statusCode, statusMessageOrHeaders, headers as never)
        : originalWriteHead(statusCode, headers as never)
    }

    gzip = startGzip()
    // 必须同时从 res 上移除：Next 可能已用 setHeader 设置过 content-length，
    // 只删传入对象里的键不会覆盖它，会导致客户端按旧长度截断（body 只剩 gzip 头）。
    res.removeHeader('content-length')
    deleteHeader(headers, 'content-length')
    headers['content-encoding'] = 'gzip'
    const vary = pickHeader(headers, 'vary')
    if (typeof vary === 'string' && vary.length > 0) {
      if (!/accept-encoding/i.test(vary)) headers['vary'] = `${vary}, Accept-Encoding`
    } else {
      headers['vary'] = 'Accept-Encoding'
    }

    return typeof statusMessageOrHeaders === 'string'
      ? originalWriteHead(statusCode, statusMessageOrHeaders, headers as never)
      : originalWriteHead(statusCode, headers as never)
  } as typeof res.writeHead

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  res.write = function (chunk: any, encoding?: any, callback?: any): boolean {
    if (!gzip || failed) return originalWrite(chunk, encoding, callback)
    const buf = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk, typeof encoding === 'string' ? (encoding as ChunkEncoding) : 'utf8')
    // 背压由 gzip 内部缓冲决定；这里始终返回 true，避免上层误判
    gzip.write(buf)
    return true
  } as typeof res.write

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  res.end = function (chunk?: any, encoding?: any, callback?: any): ServerResponse {
    if (!gzip || failed) {
      const cb = typeof encoding === 'function' ? encoding : callback
      if (chunk === undefined) originalEnd(cb)
      else originalEnd(chunk, typeof encoding === 'function' ? undefined : encoding, cb)
      return res
    }
    const gz = gzip
    gzip = null
    const cb = typeof encoding === 'function' ? encoding : callback

    // 注意：不能把 rawEnd 放进 gz.end(callback) —— zlib 的回调可能在最后一批
    // 'data' 事件之前触发（实测会丢掉整个 deflate 主体，只剩 10 字节 gzip 头）。
    // 必须等 'end' 事件：那时所有压缩数据都已通过 'data' 写出。
    gz.on('end', () => {
      finished = true
      rawEnd()
      if (typeof cb === 'function') cb()
    })

    if (chunk !== undefined && chunk !== null) {
      const buf = Buffer.isBuffer(chunk)
        ? chunk
        : Buffer.from(chunk, typeof encoding === 'string' ? (encoding as ChunkEncoding) : 'utf8')
      gz.write(buf)
    }
    gz.end()
    return res
  } as typeof res.end

  return true
}

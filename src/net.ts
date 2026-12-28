import * as https from 'node:https'
import type { FetchImpl } from './credits'

const DIRECT_TIMEOUT_MS = 8_000
const PROXY_TIMEOUT_MS = 12_000

function hasProxyEnv(): boolean {
  const e = process.env
  return Boolean(
    e.HTTPS_PROXY ||
      e.https_proxy ||
      e.HTTP_PROXY ||
      e.http_proxy ||
      e.ALL_PROXY ||
      e.all_proxy
  )
}

function normalizeHeaders(headers?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {}
  if (!headers) return out
  if (headers instanceof Headers) {
    headers.forEach((v, k) => {
      out[k] = v
    })
  } else if (Array.isArray(headers)) {
    for (const [k, v] of headers) out[k] = v
  } else {
    for (const [k, v] of Object.entries(headers)) {
      if (v !== undefined) out[k] = String(v)
    }
  }
  return out
}

function directHttpsFetch(
  urlStr: string,
  init: RequestInit | undefined,
  timeoutMs: number
): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const parsed = new URL(urlStr)
    if (parsed.protocol !== 'https:') {
      reject(new Error(`Only https:// is supported, got ${parsed.protocol}`))
      return
    }
    const method = (init?.method || 'GET').toUpperCase()
    const headers = normalizeHeaders(init?.headers)
    const body =
      typeof init?.body === 'string'
        ? Buffer.from(init.body, 'utf8')
        : init?.body instanceof Uint8Array
          ? Buffer.from(init.body)
          : null

    if (body && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
      headers['Content-Length'] = String(body.byteLength)
    }

    let settled = false
    const finishErr = (err: Error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    }

    const req = https.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port ? Number(parsed.port) : 443,
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers,
        timeout: timeoutMs
      },
      (res) => {
        const status = res.statusCode ?? 0
        if (init?.redirect === 'error' && status >= 300 && status < 400) {
          res.resume()
          finishErr(new Error(`意外重定向 (HTTP ${status})`))
          return
        }
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
        })
        res.on('end', () => {
          if (settled) return
          settled = true
          cleanup()
          const buf = Buffer.concat(chunks)
          const resHeaders = new Headers()
          for (const [k, v] of Object.entries(res.headers)) {
            if (Array.isArray(v)) {
              for (const item of v) resHeaders.append(k, item)
            } else if (typeof v === 'string') {
              resHeaders.set(k, v)
            }
          }
          resolve(new Response(buf, { status, headers: resHeaders }))
        })
        res.on('error', (err) => finishErr(err))
      }
    )

    const onAbort = () => {
      req.destroy()
      finishErr(new Error('请求已取消'))
    }

    const timer = setTimeout(() => {
      req.destroy()
      finishErr(new Error(`直连 ${parsed.hostname} 超时`))
    }, timeoutMs)

    const cleanup = () => {
      clearTimeout(timer)
      init?.signal?.removeEventListener('abort', onAbort)
    }

    if (init?.signal) {
      if (init.signal.aborted) {
        onAbort()
        return
      }
      init.signal.addEventListener('abort', onAbort, { once: true })
    }

    req.on('error', (err) => finishErr(err))
    if (body) req.write(body)
    req.end()
  })
}

/**
 * Direct-first HTTPS fetch with automatic proxy fallback.
 * Prevents Bun/Electron workers from hanging when a local HTTPS_PROXY node
 * drops traffic to codebuddy.ai / workbuddy.ai, while still working on
 * proxy-only networks.
 */
export const resilientFetch: FetchImpl = (async (
  input: string | URL | Request,
  init?: RequestInit
): Promise<Response> => {
  const urlStr =
    typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url

  try {
    return await directHttpsFetch(urlStr, init, DIRECT_TIMEOUT_MS)
  } catch (directErr) {
    if (init?.signal?.aborted) throw directErr
    if (!hasProxyEnv()) throw directErr

    // Direct connection failed and a system proxy is configured: fall back to global fetch.
    const fallbackController = new AbortController()
    const onParentAbort = () => fallbackController.abort()
    init?.signal?.addEventListener('abort', onParentAbort, { once: true })
    const timer = setTimeout(() => fallbackController.abort(), PROXY_TIMEOUT_MS)
    try {
      return await fetch(urlStr, { ...init, signal: fallbackController.signal })
    } catch (proxyErr) {
      const host = (() => {
        try {
          return new URL(urlStr).hostname
        } catch {
          return urlStr
        }
      })()
      const msg =
        proxyErr instanceof Error && proxyErr.name === 'AbortError'
          ? `连接 ${host} 超时，请检查网络或代理分流设置`
          : `连接 ${host} 失败：${directErr instanceof Error ? directErr.message : String(directErr)}`
      throw new Error(msg)
    } finally {
      clearTimeout(timer)
      init?.signal?.removeEventListener('abort', onParentAbort)
    }
  }
}) as FetchImpl

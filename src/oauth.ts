import { randomUUID } from 'node:crypto'
import type { FetchImpl } from './credits'
import { resilientFetch } from './net'
import type { WorkBuddySite } from './protocol'

export const CODEBUDDY_LOGIN_ORIGINS: Record<WorkBuddySite, string> = {
  cn: 'https://www.codebuddy.cn',
  intl: 'https://www.codebuddy.ai'
}
export const CODEBUDDY_LOGIN_ORIGIN = CODEBUDDY_LOGIN_ORIGINS.cn
const PLUGIN_PREFIX = '/v2/plugin'
const LOGIN_PLATFORM = 'CLI'
const REQUEST_TIMEOUT_MS = 15_000

const CLI_USER_AGENT = 'CodeBuddy-CLI/1.0.0'

export function loginOriginForSite(site: WorkBuddySite = 'cn'): string {
  return site === 'intl' ? CODEBUDDY_LOGIN_ORIGINS.intl : CODEBUDDY_LOGIN_ORIGINS.cn
}

export function defaultDomainForSite(site: WorkBuddySite = 'cn'): string {
  return site === 'intl' ? 'www.codebuddy.ai' : 'www.codebuddy.cn'
}

const ALLOWED_LOGIN_HOSTS = new Set([
  'www.codebuddy.cn',
  'codebuddy.cn',
  'www.workbuddy.cn',
  'workbuddy.cn',
  'www.workbuddy.ai',
  'workbuddy.ai',
  'www.codebuddy.ai',
  'copilot.tencent.com'
])

export interface OAuthTokenSet {
  accessToken: string
  refreshToken: string | null
  expiresAt: number | null
  refreshExpiresAt: number | null
  domain: string
  tokenType: string | null
  rawToken: Record<string, unknown>
}

export interface OAuthLoginProfile {
  uid: string
  nickname: string | null
  email: string | null
  enterpriseId: string | null
  enterpriseName: string | null
  rawAccount: Record<string, unknown>
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function stringField(data: Record<string, unknown> | null, keys: string[]): string | null {
  if (!data) return null
  for (const key of keys) {
    const v = data[key]
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return null
}

function numField(data: Record<string, unknown> | null, keys: string[]): number | null {
  if (!data) return null
  for (const key of keys) {
    const v = data[key]
    if (typeof v === 'number' && Number.isFinite(v)) return v
    if (typeof v === 'string' && v.trim()) {
      const n = Number(v)
      if (Number.isFinite(n)) return n
    }
  }
  return null
}

function codeOf(body: unknown): number | undefined {
  const rec = asRecord(body)
  if (!rec || !('code' in rec)) return undefined
  const n = numField(rec, ['code'])
  return n === null ? undefined : n
}

function apiMessage(body: unknown): string | null {
  const rec = asRecord(body)
  return stringField(rec, ['message', 'msg', 'error'])
}

function loginHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    Accept: 'application/json',
    'Accept-Language': 'zh',
    'User-Agent': CLI_USER_AGENT,
    ...extra
  }
}

function normalizeLoginDomain(raw: unknown, site: WorkBuddySite = 'cn'): string {
  if (typeof raw === 'string' && raw.trim()) {
    const cleaned = raw.trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '').toLowerCase()
    if (ALLOWED_LOGIN_HOSTS.has(cleaned)) return cleaned
  }
  return defaultDomainForSite(site)
}

function computeExpiryMs(
  data: Record<string, unknown> | null,
  absKeys: string[],
  relKeys: string[],
  now = Date.now()
): number | null {
  const raw = numField(data, absKeys)
  if (raw !== null && raw > 0) return raw < 100_000_000_000 ? raw * 1000 : raw
  const seconds = numField(data, relKeys)
  if (seconds !== null && seconds > 0) return now + seconds * 1000
  return null
}

async function httpJson(
  url: string,
  init: { method: string; headers?: Record<string, string>; body?: string },
  fetchImpl: FetchImpl,
  signal?: AbortSignal
): Promise<{ status: number; body: unknown }> {
  const controller = new AbortController()
  const onAbort = () => controller.abort()
  signal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  try {
    const res = await fetchImpl(url, {
      method: init.method,
      headers: loginHeaders(init.headers),
      body: init.body,
      redirect: 'error',
      signal: controller.signal
    })
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`)
    }
    const body = (await res.json()) as unknown
    return { status: res.status, body }
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError' && !signal?.aborted) {
      const host = (() => {
        try {
          return new URL(url).hostname
        } catch {
          return '登录服务'
        }
      })()
      throw new Error(`连接 ${host} 超时，请检查网络或代理设置`)
    }
    throw err
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

export function buildVerificationUri(
  state: string,
  authUrl: string | null,
  site: WorkBuddySite = 'cn'
): string {
  const origin = loginOriginForSite(site)
  const url = new URL(authUrl?.trim() || `${origin}/login`)
  if (
    url.protocol !== 'https:' ||
    !ALLOWED_LOGIN_HOSTS.has(url.hostname) ||
    url.port ||
    url.username ||
    url.password
  ) {
    throw new Error(`不受信任的登录地址：${url.hostname}`)
  }
  if (!url.searchParams.has('state')) url.searchParams.set('state', state)
  if (!authUrl?.trim()) url.searchParams.set('platform', LOGIN_PLATFORM)
  if (!url.searchParams.has('loginSessionId')) {
    url.searchParams.set('loginSessionId', randomUUID())
  }
  return url.toString()
}

/**
 * Starts the official CodeBuddy CLI OAuth login flow (supports both CN and INTL).
 */
export async function startWorkBuddyOAuth(
  options?: { site?: WorkBuddySite; fetchImpl?: FetchImpl; signal?: AbortSignal }
): Promise<{ state: string; authUrl: string; site: WorkBuddySite }> {
  const site: WorkBuddySite = options?.site === 'intl' ? 'intl' : 'cn'
  const origin = loginOriginForSite(site)
  const fetchImpl = options?.fetchImpl ?? resilientFetch
  const url = `${origin}${PLUGIN_PREFIX}/auth/state?platform=${LOGIN_PLATFORM}`
  const { body } = await httpJson(
    url,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
    fetchImpl,
    options?.signal
  )
  const code = codeOf(body)
  if (code !== undefined && code !== 0 && code !== 200) {
    throw new Error(`创建 CodeBuddy 登录会话失败：${apiMessage(body) ?? `code=${code}`}`)
  }
  const data = asRecord(asRecord(body)?.data)
  const state = stringField(data, ['state'])
  if (!state) {
    throw new Error('登录接口未返回 state，请稍后重试')
  }
  const rawAuthUrl = stringField(data, ['authUrl', 'auth_url', 'url'])
  return {
    state,
    site,
    authUrl: buildVerificationUri(state, rawAuthUrl, site)
  }
}

/** Polls once for browser OAuth completion; returns null while still waiting. */
export async function pollWorkBuddyOAuthToken(
  state: string,
  options?: { site?: WorkBuddySite; fetchImpl?: FetchImpl; signal?: AbortSignal }
): Promise<OAuthTokenSet | null> {
  const site: WorkBuddySite = options?.site === 'intl' ? 'intl' : 'cn'
  const origin = loginOriginForSite(site)
  const fetchImpl = options?.fetchImpl ?? resilientFetch
  const url = `${origin}${PLUGIN_PREFIX}/auth/token?state=${encodeURIComponent(state)}`
  const { body } = await httpJson(url, { method: 'GET' }, fetchImpl, options?.signal)
  const code = codeOf(body)
  if (code !== undefined && code !== 0 && code !== 200) return null
  const data = asRecord(asRecord(body)?.data)
  const accessToken = stringField(data, ['accessToken', 'access_token'])
  if (!accessToken || !data) return null
  const now = Date.now()
  return {
    accessToken,
    refreshToken: stringField(data, ['refreshToken', 'refresh_token']),
    expiresAt: computeExpiryMs(data, ['expiresAt', 'expires_at'], ['expiresIn', 'expires_in'], now),
    refreshExpiresAt: computeExpiryMs(
      data,
      ['refreshExpiresAt', 'refresh_expires_at'],
      ['refreshExpiresIn', 'refresh_expires_in'],
      now
    ),
    domain: normalizeLoginDomain(data.domain, site),
    tokenType: stringField(data, ['tokenType', 'token_type']),
    rawToken: data
  }
}

export async function fetchWorkBuddyLoginProfile(
  _state: string,
  accessToken: string,
  domain: string | null,
  options?: { site?: WorkBuddySite; fetchImpl?: FetchImpl; signal?: AbortSignal }
): Promise<OAuthLoginProfile> {
  const site: WorkBuddySite =
    options?.site ?? (domain && /\.ai$/i.test(domain) ? 'intl' : 'cn')
  const origin = loginOriginForSite(site)
  const fetchImpl = options?.fetchImpl ?? resilientFetch
  const normalizedDomain = normalizeLoginDomain(domain, site)
  const url = `${origin}${PLUGIN_PREFIX}/account`
  const { body } = await httpJson(
    url,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'X-Domain': normalizedDomain
      }
    },
    fetchImpl,
    options?.signal
  )
  const code = codeOf(body)
  if (code !== undefined && code !== 0 && code !== 200) {
    throw new Error(`获取 CodeBuddy 账号资料失败：${apiMessage(body) ?? `code=${code}`}`)
  }
  const data = asRecord(asRecord(body)?.data) ?? {}
  const uid =
    stringField(data, ['uid', 'userId', 'id']) ??
    (typeof data.uid === 'number' && Number.isSafeInteger(data.uid) ? String(data.uid) : null)
  if (!uid) {
    throw new Error('无法确认 CodeBuddy 账号身份，请重新登录')
  }
  const entId =
    stringField(data, ['enterpriseId', 'enterprise_id']) ??
    (typeof data.enterpriseId === 'number' && Number.isSafeInteger(data.enterpriseId)
      ? String(data.enterpriseId)
      : null)
  return {
    uid,
    nickname: stringField(data, ['nickname', 'nickName', 'name']),
    email: stringField(data, ['email', 'mail']),
    enterpriseId: entId,
    enterpriseName: stringField(data, ['enterpriseName', 'enterprise_name']),
    rawAccount: data
  }
}

/**
 * Builds the exact `Tencent-Cloud.coding-copilot.info` session JSON expected by CodeBuddy CLI
 * and Orca's native CodeBuddy Chat agent.
 */
export function buildCodeBuddyCliSession(
  tokenSet: OAuthTokenSet,
  profile: OAuthLoginProfile,
  now = Date.now()
): Record<string, unknown> {
  const auth: Record<string, unknown> = {
    ...tokenSet.rawToken,
    accessToken: tokenSet.accessToken,
    domain: tokenSet.domain,
    lastRefreshTime: now,
    ...(tokenSet.refreshToken ? { refreshToken: tokenSet.refreshToken } : {}),
    ...(tokenSet.expiresAt ? { expiresAt: tokenSet.expiresAt } : {}),
    ...(tokenSet.refreshExpiresAt ? { refreshExpiresAt: tokenSet.refreshExpiresAt } : {})
  }
  const account: Record<string, unknown> = {
    ...profile.rawAccount,
    uid: profile.uid,
    ...(profile.nickname ? { nickname: profile.nickname } : {}),
    ...(profile.email ? { email: profile.email } : {})
  }
  return {
    auth,
    account,
    accounts: [account],
    allAccounts: [account]
  }
}

export async function refreshWorkBuddyOAuthToken(
  accessToken: string,
  refreshToken: string,
  domain: string | null,
  options?: { site?: WorkBuddySite; fetchImpl?: FetchImpl; signal?: AbortSignal; uid?: string | null }
): Promise<OAuthTokenSet> {
  const site: WorkBuddySite =
    options?.site ?? (domain && /\.ai$/i.test(domain) ? 'intl' : 'cn')
  const origin = loginOriginForSite(site)
  const fetchImpl = options?.fetchImpl ?? resilientFetch
  const normalizedDomain = normalizeLoginDomain(domain, site)
  const url = `${origin}${PLUGIN_PREFIX}/auth/token/refresh`
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${accessToken}`,
    'X-Refresh-Token': refreshToken,
    'X-Auth-Refresh-Source': 'plugin',
    'X-Domain': normalizedDomain
  }
  if (options?.uid) headers['X-User-Id'] = options.uid
  const { body } = await httpJson(
    url,
    { method: 'POST', headers, body: '{}' },
    fetchImpl,
    options?.signal
  )
  const code = codeOf(body)
  if (code !== undefined && code !== 0 && code !== 200) {
    throw new Error(`续期 Token 失败：${apiMessage(body) ?? `code=${code}`}`)
  }
  const data = asRecord(asRecord(body)?.data)
  const nextAccess = stringField(data, ['accessToken', 'access_token'])
  if (!nextAccess || !data) {
    throw new Error('续期响应缺少 accessToken')
  }
  const now = Date.now()
  return {
    accessToken: nextAccess,
    refreshToken: stringField(data, ['refreshToken', 'refresh_token']) ?? refreshToken,
    expiresAt: computeExpiryMs(data, ['expiresAt', 'expires_at'], ['expiresIn', 'expires_in'], now),
    refreshExpiresAt: computeExpiryMs(
      data,
      ['refreshExpiresAt', 'refresh_expires_at'],
      ['refreshExpiresIn', 'refresh_expires_in'],
      now
    ),
    domain: normalizeLoginDomain(data.domain ?? normalizedDomain, site),
    tokenType: stringField(data, ['tokenType', 'token_type']),
    rawToken: data
  }
}

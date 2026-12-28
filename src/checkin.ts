import type { FetchImpl } from './credits'
import { resilientFetch } from './net'
import { loginOriginForSite } from './oauth'
import type { WorkBuddySite } from './protocol'

const CHECKIN_STATUS_PATH = '/v2/billing/meter/checkin-activity-status'
const DAILY_CHECKIN_PATH = '/v2/billing/meter/daily-checkin'
const ALREADY_CHECKED_IN_CODE = 10001
const RISK_CONTROL_CODE = 11140
const REQUEST_TIMEOUT_MS = 15_000

export interface CheckinStatusInfo {
  active: boolean
  todayCheckedIn: boolean
  dailyCredit: number
  todayCredit: number
  streakDays: number
}

export interface ManualCheckinOutcome {
  status: 'checked_in' | 'already_checked_in' | 'inactive'
  credit: number
  streakDays: number
  message: string
}

export class CheckinAuthError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CheckinAuthError'
  }
}

export function todayDateKey(now = Date.now()): string {
  const d = new Date(now)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function desktopUserAgent(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') {
    return 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) WorkBuddy/1.0.0 Chrome/120 Electron/30 Safari/537.36'
  }
  if (platform === 'darwin') {
    return 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) WorkBuddy/1.0.0 Chrome/120 Electron/30 Safari/537.36'
  }
  return 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) WorkBuddy/1.0.0 Chrome/120 Electron/30 Safari/537.36'
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

function toNumber(v: unknown, fallback = 0): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.trim()) {
    const n = Number(v)
    if (Number.isFinite(n)) return n
  }
  return fallback
}

async function postCheckinApi(
  token: string,
  site: WorkBuddySite,
  endpointPath: string,
  fetchImpl: FetchImpl
): Promise<{ status: number; ok: boolean; body: Record<string, unknown> | null }> {
  const origin = loginOriginForSite(site)
  const url = `${origin}${endpointPath}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      redirect: 'error',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'Accept-Language': 'zh',
        'User-Agent': desktopUserAgent(),
        Origin: origin,
        Referer: `${origin}/`
      },
      body: '{}',
      signal: controller.signal
    })
    let body: Record<string, unknown> | null = null
    try {
      body = asRecord(await res.json())
    } catch {
      body = null
    }
    if (res.status === 401 || res.status === 403) {
      throw new CheckinAuthError('授权已过期，请先重新登录该账号')
    }
    if (res.status === 429) {
      throw new Error('请求过于频繁，已暂停本次签到，请稍后再试')
    }
    return { status: res.status, ok: res.ok, body }
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('签到请求超时，请检查网络后重试')
    }
    throw err
  } finally {
    clearTimeout(timer)
  }
}

function assertNotRiskBlocked(body: Record<string, unknown> | null): void {
  if (!body) return
  const code = toNumber(body.code, 0)
  const msg = typeof body.msg === 'string' ? body.msg.trim() : ''
  if (code === RISK_CONTROL_CODE || /异常行为|风控|risk/i.test(msg)) {
    throw new Error(`账号触发官方风控提醒${msg ? `（${msg}）` : ''}，已立即停止操作，建议直接在官方客户端使用`)
  }
}

/**
 * Low-risk manual check-in for a single account:
 * 1. Read-only status check first (never double-POSTs if already signed in today).
 * 2. Stops immediately on risk-control / rate-limit responses without retrying.
 * 3. Never performs background/batch check-ins or automated activity/travel bots.
 */
export async function performSafeManualCheckin(
  token: string,
  site: WorkBuddySite,
  options?: { fetchImpl?: FetchImpl }
): Promise<ManualCheckinOutcome> {
  const fetchImpl = options?.fetchImpl ?? resilientFetch

  // Step 1: Read-only check so we never submit a duplicate check-in POST.
  const statusRes = await postCheckinApi(token, site, CHECKIN_STATUS_PATH, fetchImpl)
  assertNotRiskBlocked(statusRes.body)
  if (!statusRes.ok || !statusRes.body || toNumber(statusRes.body.code, -1) !== 0) {
    const code = statusRes.body?.code
    const msg = typeof statusRes.body?.msg === 'string' ? statusRes.body.msg.trim() : ''
    throw new Error(
      `查询签到状态失败${msg ? `：${msg}` : code !== undefined ? ` (code=${String(code)})` : ` (HTTP ${statusRes.status})`}`
    )
  }

  const statusData = asRecord(statusRes.body.data)
  if (!statusData) {
    throw new Error('签到状态响应异常')
  }

  const active = Boolean(statusData.active)
  const todayCheckedIn = Boolean(statusData.today_checked_in)
  const streakFromStatus = Math.max(0, Math.round(toNumber(statusData.streak_days, 0)))

  if (todayCheckedIn) {
    return {
      status: 'already_checked_in',
      credit: 0,
      streakDays: streakFromStatus,
      message:
        streakFromStatus > 0
          ? `今日已签到（已连续 ${streakFromStatus} 天）`
          : '今日已完成签到'
    }
  }

  if (!active) {
    return {
      status: 'inactive',
      credit: 0,
      streakDays: streakFromStatus,
      message: '当前站点暂未开放签到活动'
    }
  }

  // Step 2: Submit single manual daily check-in.
  const submitRes = await postCheckinApi(token, site, DAILY_CHECKIN_PATH, fetchImpl)
  assertNotRiskBlocked(submitRes.body)

  if (submitRes.body && toNumber(submitRes.body.code, -1) === ALREADY_CHECKED_IN_CODE) {
    return {
      status: 'already_checked_in',
      credit: 0,
      streakDays: streakFromStatus,
      message: '今日已完成签到'
    }
  }

  if (!submitRes.ok || !submitRes.body || toNumber(submitRes.body.code, -1) !== 0) {
    const code = submitRes.body?.code
    const msg = typeof submitRes.body?.msg === 'string' ? submitRes.body.msg.trim() : ''
    throw new Error(
      `签到失败${msg ? `：${msg}` : code !== undefined ? ` (code=${String(code)})` : ` (HTTP ${submitRes.status})`}`
    )
  }

  const data = asRecord(submitRes.body.data)
  const credit = toNumber(data?.credit ?? data?.today_credit ?? data?.daily_credit, 0)
  const streakDays = Math.max(
    streakFromStatus,
    Math.round(toNumber(data?.streak_days, streakFromStatus))
  )

  const parts: string[] = []
  if (credit > 0) parts.push(`+${Math.round(credit)} 积分`)
  if (streakDays > 0) parts.push(`连续 ${streakDays} 天`)
  const suffix = parts.length > 0 ? `（${parts.join(' · ')}）` : ''

  return {
    status: 'checked_in',
    credit,
    streakDays,
    message: `签到成功${suffix}`
  }
}

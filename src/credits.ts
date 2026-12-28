import { resilientFetch } from './net'
import type {
  AccountCreditsInfo,
  CreditPackageItem,
  SnapshotAccount,
  SmartSwitchRecommendation,
  SwitchStrategy,
  WorkBuddySite
} from './protocol'

export const WORKBUDDY_SITES: Record<WorkBuddySite, string> = {
  cn: 'https://www.workbuddy.cn',
  intl: 'https://www.workbuddy.ai'
}

const ALLOWED_ORIGINS = new Set<string>(Object.values(WORKBUDDY_SITES))

const BROWSER_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36'

/** Full package code list covering both domestic (workbuddy.cn) and international (workbuddy.ai) plans. */
export const PACKAGE_CODES = [
  'TCACA_code_001_PqouKr6QWV',
  'TCACA_code_002_AkiJS3ZHF5',
  'TCACA_code_003_FAnt7lcmRT',
  'TCACA_code_004_VJ2jTXhRnw',
  'TCACA_code_005_maRGyrHhw1',
  'TCACA_code_006_DbXS0lrypC',
  'TCACA_code_007_nzdH5h4Nl0',
  'TCACA_code_008_cfWoLwvjU4',
  'TCACA_code_009_0XmEQc2xOf',
  'TCACA_code_023_4xbGhMrE6q',
  'TCACA_code_026_BaESVICNoi',
  'TCACA_code_027_0FCGVA6vSa',
  'TCACA_code_028_NtpWi0jzXs',
  'TCACA_code_029_6wCGEWquYy',
  'TCACA_code_030_BjSt89qTvr',
  'TCACA_code_035_ArVxJcGDsm',
  'TCACA_code_036_lupO5WgNdG',
  'TCACA_code_037_WxOD3MpI2o',
  'TCACA_code_038_OhvqZtiPKr',
  'TCACA_code_039_KRcQj7wUat',
  'TCACA_code_040_mi9rCYg46x',
  'TCACA_code_043_6oIkxT7Z0S',
  'TCACA_code_047_cOUsQt7bkX',
  'TCACA_code_048_McosO78aDm',
  'TCACA_code_enterprise'
] as const

export const EXPIRING_SOON_WINDOW_MS = 7 * 24 * 60 * 60 * 1000
const REQUEST_TIMEOUT_MS = 15_000

export type FetchImpl = typeof fetch

export function normalizeSiteOrigin(site: WorkBuddySite): string {
  const origin = WORKBUDDY_SITES[site]
  if (!origin || !ALLOWED_ORIGINS.has(origin)) {
    throw new Error(`不允许的 WorkBuddy 站点: ${String(site)}`)
  }
  return origin
}

export function detectSiteFromEndpoint(endpoint: string | null | undefined): WorkBuddySite {
  if (endpoint && /workbuddy\.ai|codebuddy\.ai/i.test(endpoint)) {
    return 'intl'
  }
  return 'cn'
}

export function cleanBearerToken(raw: string): string {
  return raw
    .trim()
    .replace(/^["']|["']$/g, '')
    .replace(/^Bearer\s+/i, '')
    .trim()
}

export function looksLikeJwt(token: string): boolean {
  return /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)
}

export function parseNumeric(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value)
    return Number.isFinite(n) ? n : null
  }
  return null
}

export function parseDateTimeToEpoch(value: unknown): number | null {
  const numeric = parseNumeric(value)
  if (numeric !== null && numeric > 0) {
    return Math.trunc(numeric < 1_000_000_000_000 ? numeric * 1000 : numeric)
  }
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text) return null
  // Handle "YYYY-MM-DD HH:mm:ss" as Beijing time (+08:00) if no timezone offset is present.
  const hasZone = /([Zz]|[+-]\d{2}:?\d{2})$/.test(text)
  const iso = text.includes('T') ? text : text.replace(' ', 'T')
  const parsed = Date.parse(hasZone ? iso : `${iso}+08:00`)
  return Number.isFinite(parsed) ? parsed : null
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

export function parseBillingResourceResponse(
  body: unknown,
  site: WorkBuddySite,
  now = Date.now()
): AccountCreditsInfo {
  const root = asRecord(body)
  const data = asRecord(root?.data)
  const response = asRecord(data?.Response) ?? asRecord(root?.Response)
  const innerData = asRecord(response?.Data) ?? data
  const rawAccounts = Array.isArray(innerData?.Accounts) ? innerData.Accounts : []

  const packages: CreditPackageItem[] = []
  let remainingTotal = 0
  let capacityTotal = 0

  for (const item of rawAccounts) {
    const rec = asRecord(item)
    if (!rec) continue

    const sliceList = Array.isArray(rec.SlicePeriodUsageDetails)
      ? rec.SlicePeriodUsageDetails
      : null
    const slice =
      parseNumeric(rec.CapacityType) === 4 && sliceList && sliceList.length === 1
        ? asRecord(sliceList[0])
        : null

    const remain =
      parseNumeric(slice?.CycleCapacityRemainPrecise) ??
      parseNumeric(slice?.CapacityRemainPrecise) ??
      parseNumeric(rec.CycleCapacityRemainPrecise) ??
      parseNumeric(rec.CapacityRemainPrecise) ??
      parseNumeric(rec.Remain) ??
      0

    const total =
      parseNumeric(slice?.CycleCapacitySizePrecise) ??
      parseNumeric(slice?.CapacitySizePrecise) ??
      parseNumeric(rec.CycleCapacitySizePrecise) ??
      parseNumeric(rec.CapacitySizePrecise) ??
      parseNumeric(rec.Total) ??
      0

    const expiresAt =
      parseDateTimeToEpoch(slice?.CycleEndTime) ??
      parseDateTimeToEpoch(rec.CycleEndTime) ??
      parseDateTimeToEpoch(rec.ExpiredTime) ??
      parseDateTimeToEpoch(rec.EndTime)

    const packageCode = typeof rec.PackageCode === 'string' ? rec.PackageCode : ''
    const packageName =
      (typeof rec.PackageName === 'string' && rec.PackageName.trim()) ||
      packageCode ||
      '积分套餐'

    const safeRemain = Math.max(0, round2(remain))
    const safeTotal = Math.max(0, round2(total))

    remainingTotal += safeRemain
    capacityTotal += safeTotal

    const expiringSoon =
      safeRemain > 0 &&
      expiresAt !== null &&
      expiresAt > now &&
      expiresAt - now <= EXPIRING_SOON_WINDOW_MS

    packages.push({
      packageCode,
      packageName,
      remain: safeRemain,
      total: safeTotal,
      expiresAt,
      expiringSoon
    })
  }

  // Sort packages: active with earliest expiry first, then highest remaining.
  packages.sort((a, b) => {
    const aHas = a.remain > 0 ? 0 : 1
    const bHas = b.remain > 0 ? 0 : 1
    if (aHas !== bHas) return aHas - bHas
    const aExp = a.expiresAt ?? Number.MAX_SAFE_INTEGER
    const bExp = b.expiresAt ?? Number.MAX_SAFE_INTEGER
    if (aExp !== bExp) return aExp - bExp
    return b.remain - a.remain
  })

  const activeWithExpiry = packages.filter(
    (p) => p.remain > 0 && p.expiresAt !== null && p.expiresAt > now
  )
  const nearest = activeWithExpiry[0] ?? null

  return {
    status: 'ok',
    site,
    remainingCredits: round2(remainingTotal),
    totalCredits: round2(capacityTotal),
    nearestExpiryAt: nearest?.expiresAt ?? null,
    nearestExpiryCredits: nearest?.remain ?? null,
    nearestPackageName: nearest?.packageName ?? null,
    packages,
    fetchedAt: now,
    error: null
  }
}

/**
 * Strictly read-only official billing query. Never triggers check-in, activity bots,
 * travel bots, or lottery endpoints.
 */
export async function fetchAccountCredits(
  token: string,
  site: WorkBuddySite,
  options?: { fetchImpl?: FetchImpl; now?: number }
): Promise<AccountCreditsInfo> {
  const now = options?.now ?? Date.now()
  const cleaned = cleanBearerToken(token)
  if (!cleaned) {
    return {
      status: 'no-token',
      site,
      remainingCredits: null,
      totalCredits: null,
      nearestExpiryAt: null,
      nearestExpiryCredits: null,
      nearestPackageName: null,
      packages: [],
      fetchedAt: now,
      error: '未绑定查余额 Token（新版加密凭据需手动绑定一次只读 JWT）'
    }
  }

  const origin = normalizeSiteOrigin(site)
  const fetchImpl = options?.fetchImpl ?? resilientFetch
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)

  try {
    const res = await fetchImpl(`${origin}/billing/meter/get-user-resource`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${cleaned}`,
        'content-type': 'application/json',
        accept: 'application/json, text/plain, */*',
        origin,
        referer: `${origin}/profile/plans-usage`,
        'x-client-platform': 'web',
        'user-agent': BROWSER_USER_AGENT
      },
      body: JSON.stringify({
        PageNumber: 1,
        PageSize: 200,
        ProductCode: 'p_tcaca',
        Status: [0, 3],
        OnlyValidPeriod: true,
        PackageCodes: [...PACKAGE_CODES],
        NeedInUsage: true
      }),
      redirect: 'error',
      signal: controller.signal
    })

    if (res.status === 401 || res.status === 403) {
      return {
        status: 'auth-expired',
        site,
        remainingCredits: null,
        totalCredits: null,
        nearestExpiryAt: null,
        nearestExpiryCredits: null,
        nearestPackageName: null,
        packages: [],
        fetchedAt: now,
        error: `登录态已过期或无权限（HTTP ${res.status}），请更新该账号的 Token 或重新捕获`
      }
    }

    if (!res.ok) {
      return {
        status: 'error',
        site,
        remainingCredits: null,
        totalCredits: null,
        nearestExpiryAt: null,
        nearestExpiryCredits: null,
        nearestPackageName: null,
        packages: [],
        fetchedAt: now,
        error: `查询积分失败（HTTP ${res.status}）`
      }
    }

    const body = (await res.json()) as unknown
    const parsed = parseBillingResourceResponse(body, site, now)

    // Cross-check authoritative TotalCredits from get-user-resource-summary so newly added
    // package codes (such as check-in / promo packs) are never under-counted.
    if (parsed.status === 'ok' && !options?.fetchImpl) {
      try {
        const summaryOrigin =
          site === 'intl' ? 'https://www.codebuddy.ai' : 'https://www.codebuddy.cn'
        const summaryRes = await fetchImpl(`${summaryOrigin}/billing/meter/get-user-resource-summary`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${cleaned}`,
            'content-type': 'application/json',
            accept: 'application/json',
            origin: summaryOrigin,
            referer: `${summaryOrigin}/`,
            'user-agent': BROWSER_USER_AGENT
          },
          body: '{}',
          redirect: 'error',
          signal: controller.signal
        })
        if (summaryRes.ok) {
          const summaryJson = asRecord(await summaryRes.json())
          const summaryData = asRecord(summaryJson?.data)
          const totalFromSummary = parseNumeric(summaryData?.TotalCredits)
          if (totalFromSummary !== null && totalFromSummary >= 0) {
            const rounded = Math.round(totalFromSummary * 100) / 100
            const prevRemain = parsed.remainingCredits ?? 0
            if (rounded > prevRemain) {
              const diff = Math.round((rounded - prevRemain) * 100) / 100
              parsed.remainingCredits = rounded
              parsed.totalCredits = Math.round(((parsed.totalCredits ?? prevRemain) + diff) * 100) / 100
            }
          }
        }
      } catch {
        // Optional summary cross-check; ignore silently if unavailable.
      }
    }

    return parsed
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return {
      status: 'error',
      site,
      remainingCredits: null,
      totalCredits: null,
      nearestExpiryAt: null,
      nearestExpiryCredits: null,
      nearestPackageName: null,
      packages: [],
      fetchedAt: now,
      error: `请求失败：${msg}`
    }
  } finally {
    clearTimeout(timer)
  }
}

export function formatDaysUntil(expiresAt: number | null, now = Date.now()): string | null {
  if (expiresAt === null) return null
  const diff = expiresAt - now
  if (diff <= 0) return '已过期'
  const hours = Math.floor(diff / (60 * 60 * 1000))
  if (hours < 24) return `${Math.max(1, hours)} 小时后到期`
  const days = Math.ceil(diff / (24 * 60 * 60 * 1000))
  return `${days} 天后到期`
}

/**
 * Recommends the best account to switch to based on package expiry and remaining balance.
 */
export function pickRecommendedAccount(
  accounts: SnapshotAccount[],
  activeAccountId: string | null,
  options: {
    strategy: SwitchStrategy
    lowBalanceThreshold: number
    now?: number
  }
): SmartSwitchRecommendation | null {
  const now = options.now ?? Date.now()
  const active = accounts.find((a) => a.id === activeAccountId) ?? null
  const threshold = Math.max(0, options.lowBalanceThreshold)

  const eligible = accounts.filter((acc) => {
    const c = acc.credits
    if (!c || c.status !== 'ok' || c.remainingCredits === null) return false
    return c.remainingCredits > threshold
  })

  if (eligible.length === 0) return null

  const sorted = [...eligible].sort((a, b) => {
    const ca = a.credits!
    const cb = b.credits!
    if (options.strategy === 'expiring-soonest') {
      const ea = ca.nearestExpiryAt && ca.nearestExpiryAt > now ? ca.nearestExpiryAt : Number.MAX_SAFE_INTEGER
      const eb = cb.nearestExpiryAt && cb.nearestExpiryAt > now ? cb.nearestExpiryAt : Number.MAX_SAFE_INTEGER
      if (ea !== eb) return ea - eb
      return (cb.remainingCredits ?? 0) - (ca.remainingCredits ?? 0)
    }
    // highest-balance
    const diff = (cb.remainingCredits ?? 0) - (ca.remainingCredits ?? 0)
    if (diff !== 0) return diff
    const ea = ca.nearestExpiryAt && ca.nearestExpiryAt > now ? ca.nearestExpiryAt : Number.MAX_SAFE_INTEGER
    const eb = cb.nearestExpiryAt && cb.nearestExpiryAt > now ? cb.nearestExpiryAt : Number.MAX_SAFE_INTEGER
    return ea - eb
  })

  const best = sorted[0]
  if (!best || best.id === activeAccountId) return null

  const activeCredits = active?.credits
  const activeExhaustedOrExpired =
    !active ||
    (activeCredits?.status === 'ok' &&
      activeCredits.remainingCredits !== null &&
      activeCredits.remainingCredits <= threshold) ||
    activeCredits?.status === 'auth-expired'

  if (activeExhaustedOrExpired) {
    const expHint = formatDaysUntil(best.credits?.nearestExpiryAt ?? null, now)
    return {
      targetAccountId: best.id,
      targetLabel: best.label,
      urgency: 'exhausted',
      reason: `当前账号额度不足或已过期，建议切换到「${best.label}」（剩余 ${best.credits?.remainingCredits ?? 0}${expHint ? ` · ${expHint}` : ''}）`
    }
  }

  // If strategy is expiring-soonest, check if `best` has a package expiring sooner than active
  if (options.strategy === 'expiring-soonest') {
    const bestExp = best.credits?.nearestExpiryAt ?? null
    const activeExp = activeCredits?.nearestExpiryAt ?? null
    const bestExpiringSooner =
      bestExp !== null &&
      bestExp > now &&
      (activeExp === null || bestExp < activeExp)
    if (bestExpiringSooner) {
      const expHint = formatDaysUntil(bestExp, now)
      return {
        targetAccountId: best.id,
        targetLabel: best.label,
        urgency: bestExp - now <= EXPIRING_SOON_WINDOW_MS ? 'expiring-soon' : 'better-match',
        reason: `「${best.label}」有 ${best.credits?.nearestExpiryCredits ?? best.credits?.remainingCredits ?? 0} 积分将在 ${expHint}（早于当前账号），建议优先消耗`
      }
    }
  } else {
    const bestBal = best.credits?.remainingCredits ?? 0
    const activeBal = activeCredits?.remainingCredits ?? 0
    if (bestBal > activeBal) {
      return {
        targetAccountId: best.id,
        targetLabel: best.label,
        urgency: 'better-match',
        reason: `「${best.label}」剩余 ${bestBal} 积分，高于当前账号（${activeBal}）`
      }
    }
  }

  return null
}

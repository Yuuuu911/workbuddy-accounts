// Pure formatting & display helpers for the consumer-grade CodeBuddy / WorkBuddy panel.

export const EXPIRING_SOON_MS = 7 * 24 * 60 * 60 * 1000

const AVATAR_COLORS = [
  '#2e8b6e',
  '#3b7ddd',
  '#7c5cd6',
  '#c96a2b',
  '#258ea6',
  '#b84c7d',
  '#4d8a3f',
  '#5d6fd3'
]

export function todayDateKey(now = Date.now()) {
  const d = new Date(now)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

export function isCheckedInToday(acc, refNow = Date.now()) {
  if (!acc?.lastCheckinDate) return false
  return acc.lastCheckinDate === todayDateKey(refNow)
}

export function formatNumber(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '--'
  return Math.round(n).toLocaleString('zh-CN')
}

export function formatDateShort(ts) {
  if (ts === null || ts === undefined) return '长期有效'
  const d = new Date(ts)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

export function formatExpiryCountdown(expiresAt, refNow) {
  if (expiresAt === null || expiresAt === undefined) return null
  const diff = expiresAt - refNow
  if (diff <= 0) return '已过期'
  const hours = Math.floor(diff / (60 * 60 * 1000))
  if (hours < 24) return `${Math.max(1, hours)} 小时后到期`
  const days = Math.ceil(diff / (24 * 60 * 60 * 1000))
  return `${days} 天后到期`
}

export function formatRelativeBrief(ts, refNow) {
  if (!ts) return ''
  const diff = Math.max(0, refNow - ts)
  const mins = Math.floor(diff / 60000)
  if (mins < 1) return '刚刚'
  if (mins < 60) return `${mins} 分钟前`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours} 小时前`
  const days = Math.floor(hours / 24)
  return `${days} 天前`
}

export function isExpiringSoon(expiresAt, refNow) {
  if (expiresAt === null || expiresAt === undefined) return false
  return expiresAt > refNow && expiresAt - refNow <= EXPIRING_SOON_MS
}

export function isExpired(expiresAt, refNow) {
  if (expiresAt === null || expiresAt === undefined) return false
  return expiresAt <= refNow
}

export function calcCreditPercent(remain, total) {
  if (typeof remain !== 'number' || typeof total !== 'number' || total <= 0) return null
  return Math.max(0, Math.min(100, Math.round((remain / total) * 100)))
}

export function getAccountTone(acc, threshold, refNow) {
  const c = acc?.credits
  if (!c || c.status === 'no-token') return 'neutral'
  if (c.status === 'auth-expired') return 'danger'
  if (c.status === 'error' || c.remainingCredits === null) return 'warning'
  if (c.remainingCredits <= threshold || isExpired(c.nearestExpiryAt, refNow)) return 'danger'
  if (isExpiringSoon(c.nearestExpiryAt, refNow)) return 'warning'
  return 'ok'
}

export function getAvatarInitial(label) {
  const clean = String(label || '').trim()
  if (!clean) return 'C'
  const first = Array.from(clean)[0]
  return first ? first.toUpperCase() : 'C'
}

export function getAvatarColor(seed) {
  const str = String(seed || 'default')
  let hash = 0
  for (let i = 0; i < str.length; i++) {
    hash = (hash * 31 + str.charCodeAt(i)) >>> 0
  }
  return AVATAR_COLORS[hash % AVATAR_COLORS.length]
}

export function cleanDisplayLabel(label) {
  const raw = String(label || '').trim()
  if (!raw) return '未命名账号'
  // Collapse redundant "foo (foo)" patterns created by older capture defaults.
  const match = raw.match(/^(.+?)\s*\((.+?)\)$/)
  if (match && match[1].trim().toLowerCase() === match[2].trim().toLowerCase()) {
    return match[1].trim()
  }
  return raw
}

export function friendlySubtitle(acc) {
  const displayLabel = cleanDisplayLabel(acc.label).toLowerCase()
  const containsInLabel = (val) => {
    if (!val) return true
    return displayLabel.includes(String(val).trim().toLowerCase())
  }
  const parts = []
  if (acc.note && !containsInLabel(acc.note)) parts.push(acc.note)
  if (acc.enterprise && !containsInLabel(acc.enterprise)) parts.push(acc.enterprise)
  if (acc.email && !containsInLabel(acc.email)) parts.push(acc.email)
  else if (acc.phone && !containsInLabel(acc.phone)) parts.push(acc.phone)
  else if (acc.nickname && !containsInLabel(acc.nickname)) parts.push(acc.nickname)
  return parts.slice(0, 2).join(' · ')
}

export function getVisiblePackages(packages) {
  const all = Array.isArray(packages) ? packages : []
  const active = all.filter((p) => typeof p?.remain === 'number' && p.remain > 0)
  return active.length > 0 ? active : all.slice(0, 5)
}

export function summarizeTotalCredits(accounts) {
  let total = 0
  let knownCount = 0
  for (const acc of accounts || []) {
    if (acc?.credits?.status === 'ok' && typeof acc.credits.remainingCredits === 'number') {
      total += acc.credits.remainingCredits
      knownCount += 1
    }
  }
  return { total, knownCount }
}

export function sortAccountsForDisplay(accounts, activeAccountId, recommendedId) {
  return [...(accounts || [])].sort((a, b) => {
    if (a.id === activeAccountId) return -1
    if (b.id === activeAccountId) return 1
    if (a.id === recommendedId) return -1
    if (b.id === recommendedId) return 1
    const aRem = a.credits?.status === 'ok' ? (a.credits.remainingCredits ?? -1) : -2
    const bRem = b.credits?.status === 'ok' ? (b.credits.remainingCredits ?? -1) : -2
    if (aRem !== bRem) return bRem - aRem
    return (b.lastUsedAt ?? b.updatedAt ?? 0) - (a.lastUsedAt ?? a.updatedAt ?? 0)
  })
}

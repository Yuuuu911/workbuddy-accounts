import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import type {
  AccountCreditsInfo,
  ActionResult,
  IsolatedProfile,
  PendingOAuthSession,
  SnapshotAccount,
  SnapshotStorageKind,
  SwitchStrategy,
  WorkBuddySite,
  WorkBuddyStateSnapshot
} from './protocol'
import {
  buildCodeBuddyCliSession,
  fetchWorkBuddyLoginProfile,
  pollWorkBuddyOAuthToken,
  refreshWorkBuddyOAuthToken,
  startWorkBuddyOAuth,
  type OAuthLoginProfile,
  type OAuthTokenSet
} from './oauth'
import {
  CheckinAuthError,
  performSafeManualCheckin,
  todayDateKey
} from './checkin'
import {
  cleanBearerToken,
  detectSiteFromEndpoint,
  EXPIRING_SOON_WINDOW_MS,
  fetchAccountCredits,
  formatDaysUntil,
  pickRecommendedAccount,
  type FetchImpl
} from './credits'
import {
  buildDesktopSyncPayload,
  clearAuthFileWithBackup,
  defaultFsEnv,
  deleteLocalFallbackSecret,
  deleteLocalFallbackSnapshot,
  deriveDefaultLabel,
  detectCurrentLogin,
  extractPlaintextAuthDetails,
  inferAuthSourceKind,
  inspectIsolatedProfileAuth,
  isWorkBuddyRunningDefault,
  launchWorkBuddyDefault,
  patchPlaintextAuthSnapshot,
  readAuthFileSnapshot,
  readLocalFallbackSecret,
  readLocalFallbackSnapshot,
  resolveAuthFilePath,
  resolveBinaryPath,
  resolvePrimaryCodeBuddyCliAuthPath,
  resolveProfilesRoot,
  resolveWorkBuddyDesktopSyncPath,
  shouldAdoptDiskAuthOverSnapshot,
  stopWorkBuddyDefault,
  syncCodeBuddyCliEndpoint,
  writeAuthFileAtomically,
  writeLocalFallbackSecret,
  writeLocalFallbackSnapshot,
  type FsEnv
} from './workbuddy-fs'

const STORAGE_ACCOUNTS = 'wb.accounts.v1'
const STORAGE_ACTIVE_ID = 'wb.activeAccountId.v1'
const STORAGE_PROFILES = 'wb.profiles.v1'
const SECRET_SNAPSHOT_PREFIX = 'wb.snapshot.'
const SECRET_TOKEN_PREFIX = 'wb.token.'
const SECRET_REFRESH_PREFIX = 'wb.refresh.'
const OAUTH_TIMEOUT_MS = 5 * 60 * 1000
const OAUTH_POLL_INTERVAL_MS = 2_500
const MANUAL_CHECKIN_COOLDOWN_MS = 5_000

interface StoredProfileRecord {
  id: string
  label: string
  note: string
  profileDir: string
  userDataDir: string
  xdgConfigDir: string
  createdAt: number
  lastLaunchedAt: number | null
}

interface PluginSettings {
  authFilePath: string
  syncWorkBuddyDesktop: boolean
  binaryPath: string
  autoRestartOnSwitch: boolean
  switchStrategy: SwitchStrategy
  lowBalanceThreshold: number
  autoSwitchOnLowOrExpired: boolean
  creditsRefreshMinutes: number
  profilesDir: string
}

type TokenRenewalOutcome =
  | {
      status: 'renewed'
      accessToken: string
      generation: number
      site: WorkBuddySite
      refreshedFromNetwork: boolean
    }
  | { status: 'deleted' }
  | {
      status: 'stale'
      accessToken: string | null
      generation: number
      site: WorkBuddySite
    }
  | { status: 'no-refresh-token' }
  | { status: 'failed'; error: unknown }

let activeFsEnv: FsEnv = defaultFsEnv()
let activeFetchImpl: FetchImpl | null = null
let pollTimer: ReturnType<typeof setInterval> | null = null
let activeOAuth: { session: PendingOAuthSession; abort: AbortController } | null = null
let checkinInFlight = false
let lastManualCheckinAt = 0
let stateLockChain: Promise<void> = Promise.resolve()
const accountGenerations = new Map<string, number>()
const inFlightRefreshes = new Map<string, Promise<TokenRenewalOutcome>>()

function getAccountGeneration(accountId: string): number {
  return accountGenerations.get(accountId) ?? 0
}

function bumpAccountGeneration(accountId: string): number {
  const next = getAccountGeneration(accountId) + 1
  accountGenerations.set(accountId, next)
  return next
}

async function withStateLock<T>(fn: () => Promise<T>): Promise<T> {
  const prev = stateLockChain
  let release!: () => void
  stateLockChain = new Promise<void>((resolve) => {
    release = resolve
  })
  await prev
  try {
    return await fn()
  } finally {
    release()
  }
}

/** Test hooks so unit tests run against isolated temp directories and mocked billing APIs. */
export function setFsEnvForTesting(env: FsEnv | null): void {
  activeFsEnv = env ?? defaultFsEnv()
}

export function setFetchForTesting(fn: FetchImpl | null): void {
  activeFetchImpl = fn
}

export function deactivate(): void {
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
  if (activeOAuth) {
    activeOAuth.abort.abort()
    activeOAuth = null
  }
  checkinInFlight = false
  lastManualCheckinAt = 0
  inFlightRefreshes.clear()
  accountGenerations.clear()
  stateLockChain = Promise.resolve()
}

function asArray<T>(value: JsonValue | null): T[] {
  return Array.isArray(value) ? (value as unknown as T[]) : []
}

function normalizeAccount(raw: SnapshotAccount): SnapshotAccount {
  return {
    ...raw,
    site: raw.site === 'intl' ? 'intl' : 'cn',
    hasQueryToken: Boolean(raw.hasQueryToken),
    lastCheckinDate: typeof raw.lastCheckinDate === 'string' ? raw.lastCheckinDate : null,
    lastCheckinStreak:
      typeof raw.lastCheckinStreak === 'number' && Number.isFinite(raw.lastCheckinStreak)
        ? raw.lastCheckinStreak
        : null,
    credits: raw.credits ?? null
  }
}

async function readSettings(orca: OrcaWorkerApi): Promise<PluginSettings> {
  const all = await orca.settings.get()
  const rawStrategy = all.switchStrategy
  const switchStrategy: SwitchStrategy =
    rawStrategy === 'highest-balance' ? 'highest-balance' : 'expiring-soonest'
  const rawThreshold = typeof all.lowBalanceThreshold === 'number' && Number.isFinite(all.lowBalanceThreshold)
    ? Math.max(0, all.lowBalanceThreshold)
    : 20
  const rawMinutes = typeof all.creditsRefreshMinutes === 'number' && Number.isFinite(all.creditsRefreshMinutes)
    ? Math.max(0, Math.trunc(all.creditsRefreshMinutes))
    : 30
  const creditsRefreshMinutes = rawMinutes === 0 ? 0 : Math.max(15, rawMinutes)

  return {
    authFilePath: typeof all.authFilePath === 'string' ? all.authFilePath : '',
    syncWorkBuddyDesktop:
      typeof all.syncWorkBuddyDesktop === 'boolean' ? all.syncWorkBuddyDesktop : false,
    binaryPath: typeof all.binaryPath === 'string' ? all.binaryPath : '',
    autoRestartOnSwitch: typeof all.autoRestartOnSwitch === 'boolean' ? all.autoRestartOnSwitch : true,
    switchStrategy,
    lowBalanceThreshold: rawThreshold,
    autoSwitchOnLowOrExpired:
      typeof all.autoSwitchOnLowOrExpired === 'boolean' ? all.autoSwitchOnLowOrExpired : false,
    creditsRefreshMinutes,
    profilesDir: typeof all.profilesDir === 'string' ? all.profilesDir : ''
  }
}

async function readAccounts(orca: OrcaWorkerApi): Promise<SnapshotAccount[]> {
  return asArray<SnapshotAccount>(await orca.storage.get(STORAGE_ACCOUNTS)).map(normalizeAccount)
}

async function writeAccounts(orca: OrcaWorkerApi, accounts: SnapshotAccount[]): Promise<void> {
  await orca.storage.set(STORAGE_ACCOUNTS, accounts as unknown as JsonValue)
}

async function readActiveAccountId(orca: OrcaWorkerApi): Promise<string | null> {
  const v = await orca.storage.get(STORAGE_ACTIVE_ID)
  return typeof v === 'string' && v.length > 0 ? v : null
}

async function writeActiveAccountId(orca: OrcaWorkerApi, id: string | null): Promise<void> {
  if (id) {
    await orca.storage.set(STORAGE_ACTIVE_ID, id)
  } else {
    await orca.storage.delete(STORAGE_ACTIVE_ID)
  }
}

async function readStoredProfiles(orca: OrcaWorkerApi): Promise<StoredProfileRecord[]> {
  return asArray<StoredProfileRecord>(await orca.storage.get(STORAGE_PROFILES))
}

async function writeStoredProfiles(orca: OrcaWorkerApi, profiles: StoredProfileRecord[]): Promise<void> {
  await orca.storage.set(STORAGE_PROFILES, profiles as unknown as JsonValue)
}

async function checkSecretProtection(orca: OrcaWorkerApi): Promise<'os-keyring' | 'unavailable'> {
  try {
    const res = await orca.host.call('secrets.protection')
    return res.status === 'os-keyring' ? 'os-keyring' : 'unavailable'
  } catch {
    return 'unavailable'
  }
}

async function saveSnapshotPayload(
  orca: OrcaWorkerApi,
  profilesRoot: string,
  accountId: string,
  rawBase64: string
): Promise<SnapshotStorageKind> {
  const protection = await checkSecretProtection(orca)
  if (protection === 'os-keyring') {
    try {
      await orca.secrets.set(`${SECRET_SNAPSHOT_PREFIX}${accountId}`, rawBase64)
      deleteLocalFallbackSnapshot(profilesRoot, accountId)
      return 'orca-secrets'
    } catch (err) {
      orca.log(`secrets.set failed, falling back to 0600 file: ${String(err)}`)
    }
  }
  writeLocalFallbackSnapshot(profilesRoot, accountId, rawBase64)
  return 'local-file-0600'
}

async function loadSnapshotPayload(
  orca: OrcaWorkerApi,
  profilesRoot: string,
  account: SnapshotAccount
): Promise<string | null> {
  if (account.storageKind === 'orca-secrets') {
    try {
      const secret = await orca.secrets.get(`${SECRET_SNAPSHOT_PREFIX}${account.id}`)
      if (secret) return secret
    } catch (err) {
      orca.log(`secrets.get failed for ${account.id}: ${String(err)}`)
    }
  }
  const fallback = readLocalFallbackSnapshot(profilesRoot, account.id)
  if (fallback) return fallback
  try {
    return await orca.secrets.get(`${SECRET_SNAPSHOT_PREFIX}${account.id}`)
  } catch {
    return null
  }
}

async function deleteSnapshotPayload(
  orca: OrcaWorkerApi,
  profilesRoot: string,
  accountId: string
): Promise<void> {
  deleteLocalFallbackSnapshot(profilesRoot, accountId)
  try {
    await orca.secrets.delete(`${SECRET_SNAPSHOT_PREFIX}${accountId}`)
  } catch {
    // ignore
  }
}

async function saveQueryToken(
  orca: OrcaWorkerApi,
  profilesRoot: string,
  accountId: string,
  token: string
): Promise<void> {
  const key = `${SECRET_TOKEN_PREFIX}${accountId}`
  const protection = await checkSecretProtection(orca)
  if (protection === 'os-keyring') {
    try {
      await orca.secrets.set(key, token)
      deleteLocalFallbackSecret(profilesRoot, key)
      return
    } catch (err) {
      orca.log(`token secrets.set failed, falling back to 0600 file: ${String(err)}`)
    }
  }
  writeLocalFallbackSecret(profilesRoot, key, token)
}

async function loadQueryToken(
  orca: OrcaWorkerApi,
  profilesRoot: string,
  accountId: string
): Promise<string | null> {
  const key = `${SECRET_TOKEN_PREFIX}${accountId}`
  try {
    const secret = await orca.secrets.get(key)
    if (secret && secret.trim()) return secret.trim()
  } catch {
    // fallback below
  }
  return readLocalFallbackSecret(profilesRoot, key)
}

async function deleteQueryToken(
  orca: OrcaWorkerApi,
  profilesRoot: string,
  accountId: string
): Promise<void> {
  const key = `${SECRET_TOKEN_PREFIX}${accountId}`
  deleteLocalFallbackSecret(profilesRoot, key)
  try {
    await orca.secrets.delete(key)
  } catch {
    // ignore
  }
}

async function saveRefreshToken(
  orca: OrcaWorkerApi,
  profilesRoot: string,
  accountId: string,
  refreshToken: string
): Promise<void> {
  const key = `${SECRET_REFRESH_PREFIX}${accountId}`
  const protection = await checkSecretProtection(orca)
  if (protection === 'os-keyring') {
    try {
      await orca.secrets.set(key, refreshToken)
      deleteLocalFallbackSecret(profilesRoot, key)
      return
    } catch {
      // fall back to 0600 file
    }
  }
  writeLocalFallbackSecret(profilesRoot, key, refreshToken)
}

async function loadRefreshToken(
  orca: OrcaWorkerApi,
  profilesRoot: string,
  accountId: string
): Promise<string | null> {
  const key = `${SECRET_REFRESH_PREFIX}${accountId}`
  try {
    const secret = await orca.secrets.get(key)
    if (secret && secret.trim()) return secret.trim()
  } catch {
    // fallback
  }
  return readLocalFallbackSecret(profilesRoot, key)
}

async function deleteRefreshToken(
  orca: OrcaWorkerApi,
  profilesRoot: string,
  accountId: string
): Promise<void> {
  const key = `${SECRET_REFRESH_PREFIX}${accountId}`
  deleteLocalFallbackSecret(profilesRoot, key)
  try {
    await orca.secrets.delete(key)
  } catch {
    // ignore
  }
}

async function buildState(orca: OrcaWorkerApi): Promise<WorkBuddyStateSnapshot> {
  const settings = await readSettings(orca)
  const accounts = await readAccounts(orca)
  const storedActiveId = await readActiveAccountId(orca)
  const profilesRoot = resolveProfilesRoot(activeFsEnv, settings.profilesDir)
  const storedProfiles = await readStoredProfiles(orca)
  const secretProtection = await checkSecretProtection(orca)

  const current = detectCurrentLogin(activeFsEnv, {
    customAuthPath: settings.authFilePath,
    customBinaryPath: settings.binaryPath,
    accounts
  })

  const effectiveActiveId =
    current.matchedAccountId ??
    (storedActiveId && accounts.some((a) => a.id === storedActiveId) ? storedActiveId : null)

  const recommendation = pickRecommendedAccount(accounts, effectiveActiveId, {
    strategy: settings.switchStrategy,
    lowBalanceThreshold: settings.lowBalanceThreshold
  })

  const profiles: IsolatedProfile[] = storedProfiles.map((p) => {
    const inspected = inspectIsolatedProfileAuth(activeFsEnv, p.xdgConfigDir)
    return {
      ...p,
      hasAuthFile: inspected.hasAuthFile,
      detectedMeta: inspected.detectedMeta
    }
  })

  return {
    current,
    accounts,
    activeAccountId: effectiveActiveId,
    recommendation,
    pendingOAuth: activeOAuth ? activeOAuth.session : null,
    profiles,
    profilesRoot,
    secretProtection,
    autoRestartOnSwitch: settings.autoRestartOnSwitch,
    syncWorkBuddyDesktop: settings.syncWorkBuddyDesktop,
    switchStrategy: settings.switchStrategy,
    lowBalanceThreshold: settings.lowBalanceThreshold,
    autoSwitchOnLowOrExpired: settings.autoSwitchOnLowOrExpired,
    creditsRefreshMinutes: settings.creditsRefreshMinutes,
    refreshedAt: Date.now()
  }
}

async function updateStatusBar(orca: OrcaWorkerApi, state: WorkBuddyStateSnapshot): Promise<void> {
  if (!orca.host.has('statusBar.update')) return
  const active = state.accounts.find((a) => a.id === state.activeAccountId) ?? null
  const credits = active?.credits

  let text = '--%'
  const tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' = 'neutral'
  let tooltip: string

  if (active) {
    if (credits?.status === 'ok' && credits.remainingCredits !== null) {
      const rem = credits.remainingCredits
      const total = credits.totalCredits
      const expHint = formatDaysUntil(credits.nearestExpiryAt)
      if (typeof total === 'number' && total > 0) {
        const pct = Math.max(0, Math.min(100, Math.round((rem / total) * 100)))
        text = `${pct}%`
        tooltip = `CodeBuddy · ${active.label} · 剩余 ${Math.round(rem).toLocaleString('zh-CN')} / ${Math.round(total).toLocaleString('zh-CN')} (${pct}%)${expHint ? ` · 最早 ${expHint}` : ''} · 点击刷新`
      } else {
        text = `${Math.round(rem)}`
        tooltip = `CodeBuddy · ${active.label} · 剩余 ${Math.round(rem).toLocaleString('zh-CN')} 积分${expHint ? ` · 最早 ${expHint}` : ''} · 点击刷新`
      }
    } else if (credits?.status === 'auth-expired') {
      text = '--%'
      tooltip = `CodeBuddy · ${active.label} · 授权已过期，请在右侧面板重新登录`
    } else {
      text = '--%'
      tooltip = `CodeBuddy · ${active.label}${active.hasQueryToken ? ' · 点击刷新积分' : ' · 请在右侧面板授权查积分'}`
    }
  } else if (state.current.found) {
    text = '--%'
    tooltip = 'CodeBuddy · 检测到本机已登录账号，请在右侧面板保存'
  } else {
    text = '--%'
    tooltip = 'CodeBuddy · 未登录'
  }

  try {
    await orca.host.call('statusBar.update', {
      id: 'active-account',
      text: text.slice(0, 64),
      tone,
      tooltip: tooltip.slice(0, 256)
    })
  } catch (err) {
    orca.log(`statusBar.update skipped: ${String(err)}`)
  }
}

async function notify(orca: OrcaWorkerApi, title: string, body: string): Promise<void> {
  try {
    await orca.host.call('notifications.show', { title, body })
  } catch {
    // non-fatal
  }
}

async function broadcastState(orca: OrcaWorkerApi): Promise<WorkBuddyStateSnapshot> {
  const state = await buildState(orca)
  await updateStatusBar(orca, state)
  orca.panels.post('wb.state.changed', state)
  return state
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

function makeHostError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string }
  err.code = code
  return err
}

async function syncLiveAuthFileToMatchingAccountUnlocked(
  orca: OrcaWorkerApi,
  settings: PluginSettings,
  profilesRoot: string
): Promise<{ accountId: string; synced: boolean } | null> {
  const auth = resolveAuthFilePath(activeFsEnv, settings.authFilePath)
  if (!auth.exists) return null

  const diskSnap = readAuthFileSnapshot(auth.authFilePath)
  if (
    !diskSnap.exists ||
    !diskSnap.rawBase64 ||
    !diskSnap.contentHash ||
    !diskSnap.authDetails ||
    diskSnap.meta?.encrypted ||
    !diskSnap.plaintextAccessToken
  ) {
    return null
  }

  const accounts = await readAccounts(orca)
  if (accounts.length === 0) return null

  const storedActiveId = await readActiveAccountId(orca)
  let idx = accounts.findIndex((a) => a.contentHash === diskSnap.contentHash)
  if (idx < 0 && diskSnap.meta?.uid) {
    if (storedActiveId) {
      idx = accounts.findIndex((a) => a.id === storedActiveId && a.uid === diskSnap.meta?.uid)
    }
    if (idx < 0) {
      idx = accounts.findIndex((a) => a.uid !== null && a.uid === diskSnap.meta?.uid)
    }
  }
  if (idx < 0) return null

  const acc = accounts[idx]
  if (acc.contentHash === diskSnap.contentHash) {
    // Snapshot already matches disk; backfill refresh/query tokens if missing from secret store.
    if (diskSnap.plaintextRefreshToken) {
      const existingRefresh = await loadRefreshToken(orca, profilesRoot, acc.id)
      if (!existingRefresh) {
        await saveRefreshToken(orca, profilesRoot, acc.id, diskSnap.plaintextRefreshToken)
      }
    }
    if (acc.hasQueryToken) {
      const existingToken = await loadQueryToken(orca, profilesRoot, acc.id)
      if (!existingToken) {
        await saveQueryToken(orca, profilesRoot, acc.id, diskSnap.plaintextAccessToken)
      }
    }
    return { accountId: acc.id, synced: false }
  }

  const storedRaw = await loadSnapshotPayload(orca, profilesRoot, acc)
  const storedDetails = storedRaw
    ? extractPlaintextAuthDetails(Buffer.from(storedRaw, 'base64'))
    : null

  if (
    !shouldAdoptDiskAuthOverSnapshot(diskSnap.authDetails, storedDetails, {
      diskMtimeMs: diskSnap.mtimeMs
    })
  ) {
    return { accountId: acc.id, synced: false }
  }

  const storageKind = await saveSnapshotPayload(orca, profilesRoot, acc.id, diskSnap.rawBase64)
  await saveQueryToken(orca, profilesRoot, acc.id, diskSnap.plaintextAccessToken)
  if (diskSnap.plaintextRefreshToken) {
    await saveRefreshToken(orca, profilesRoot, acc.id, diskSnap.plaintextRefreshToken)
  }

  accounts[idx] = {
    ...acc,
    nickname: diskSnap.meta?.nickname ?? acc.nickname,
    email: diskSnap.meta?.email ?? acc.email,
    phone: diskSnap.meta?.phone ?? acc.phone,
    enterprise: diskSnap.meta?.enterprise ?? acc.enterprise,
    hasQueryToken: true,
    encrypted: false,
    authFilePath: auth.authFilePath,
    contentHash: diskSnap.contentHash,
    storageKind,
    updatedAt: Date.now()
  }
  await writeAccounts(orca, accounts)
  bumpAccountGeneration(acc.id)
  return { accountId: acc.id, synced: true }
}

async function syncLiveAuthFileToMatchingAccount(
  orca: OrcaWorkerApi,
  settings: PluginSettings,
  profilesRoot: string
): Promise<{ accountId: string; synced: boolean } | null> {
  return withStateLock(() => syncLiveAuthFileToMatchingAccountUnlocked(orca, settings, profilesRoot))
}

async function commitAccountCredits(
  orca: OrcaWorkerApi,
  accountId: string,
  expectedGeneration: number,
  patch: { hasQueryToken: boolean; credits: AccountCreditsInfo }
): Promise<boolean> {
  return withStateLock(async () => {
    const accounts = await readAccounts(orca)
    const idx = accounts.findIndex((a) => a.id === accountId)
    if (idx < 0) return false
    if (getAccountGeneration(accountId) !== expectedGeneration) return false
    accounts[idx] = {
      ...accounts[idx],
      hasQueryToken: patch.hasQueryToken,
      credits: patch.credits
    }
    await writeAccounts(orca, accounts)
    return true
  })
}

async function renewAccountToken(
  orca: OrcaWorkerApi,
  accountId: string,
  failedAccessToken: string
): Promise<TokenRenewalOutcome> {
  const existing = inFlightRefreshes.get(accountId)
  if (existing) return existing

  const promise = (async (): Promise<TokenRenewalOutcome> => {
    const settings = await readSettings(orca)
    const profilesRoot = resolveProfilesRoot(activeFsEnv, settings.profilesDir)

    const prep = await withStateLock(async () => {
      await syncLiveAuthFileToMatchingAccountUnlocked(orca, settings, profilesRoot)
      const accounts = await readAccounts(orca)
      const acc = accounts.find((a) => a.id === accountId)
      if (!acc) return { kind: 'deleted' as const }

      const generation = getAccountGeneration(accountId)
      const currentToken = await loadQueryToken(orca, profilesRoot, accountId)
      if (currentToken && currentToken !== failedAccessToken) {
        return {
          kind: 'already-updated' as const,
          accessToken: currentToken,
          generation,
          site: acc.site
        }
      }

      let storedRefresh = await loadRefreshToken(orca, profilesRoot, accountId)
      const rawSnapshot = await loadSnapshotPayload(orca, profilesRoot, acc)
      let snapshotDomain: string | null = null
      if (rawSnapshot) {
        const details = extractPlaintextAuthDetails(Buffer.from(rawSnapshot, 'base64'))
        if (!details.encrypted) {
          snapshotDomain = details.domain
          if (!storedRefresh && details.refreshToken) {
            storedRefresh = details.refreshToken
          }
        }
      }

      if (!storedRefresh) {
        return { kind: 'no-refresh-token' as const }
      }

      return {
        kind: 'ready' as const,
        account: acc,
        generation,
        accessToken: currentToken || failedAccessToken,
        refreshToken: storedRefresh,
        baselineContentHash: acc.contentHash,
        domain: snapshotDomain || (acc.site === 'intl' ? 'www.codebuddy.ai' : 'www.codebuddy.cn')
      }
    })

    if (prep.kind === 'deleted') return { status: 'deleted' }
    if (prep.kind === 'no-refresh-token') return { status: 'no-refresh-token' }
    if (prep.kind === 'already-updated') {
      return {
        status: 'renewed',
        accessToken: prep.accessToken,
        generation: prep.generation,
        site: prep.site,
        refreshedFromNetwork: false
      }
    }

    let renewed: OAuthTokenSet
    try {
      renewed = await refreshWorkBuddyOAuthToken(
        prep.accessToken,
        prep.refreshToken,
        prep.domain,
        {
          site: prep.account.site,
          fetchImpl: activeFetchImpl ?? undefined,
          uid: prep.account.uid
        }
      )
    } catch (error) {
      return { status: 'failed', error }
    }

    return withStateLock(async () => {
      const accounts = await readAccounts(orca)
      const idx = accounts.findIndex((a) => a.id === accountId)
      if (idx < 0) {
        return { status: 'deleted' as const }
      }

      const freshAcc = accounts[idx]
      const currentGen = getAccountGeneration(accountId)
      const currentToken = await loadQueryToken(orca, profilesRoot, accountId)
      const currentRefresh = await loadRefreshToken(orca, profilesRoot, accountId)

      const credentialsChanged =
        currentGen !== prep.generation ||
        freshAcc.contentHash !== prep.baselineContentHash ||
        (currentToken !== null && currentToken !== prep.accessToken) ||
        (currentRefresh !== null && currentRefresh !== prep.refreshToken)

      if (credentialsChanged) {
        return {
          status: 'stale' as const,
          accessToken: currentToken,
          generation: currentGen,
          site: freshAcc.site
        }
      }

      const now = Date.now()
      let nextContentHash = freshAcc.contentHash
      let nextStorageKind = freshAcc.storageKind
      let patchedBase64: string | null = null

      const existingSnapshot = await loadSnapshotPayload(orca, profilesRoot, freshAcc)
      if (existingSnapshot && !freshAcc.encrypted) {
        const patched = patchPlaintextAuthSnapshot(existingSnapshot, {
          accessToken: renewed.accessToken,
          refreshToken: renewed.refreshToken,
          expiresAt: renewed.expiresAt,
          refreshExpiresAt: renewed.refreshExpiresAt,
          domain: renewed.domain,
          tokenType: renewed.tokenType,
          now
        })
        if (patched) {
          nextStorageKind = await saveSnapshotPayload(
            orca,
            profilesRoot,
            accountId,
            patched.rawBase64
          )
          nextContentHash = patched.contentHash
          patchedBase64 = patched.rawBase64
        }
      }

      await saveQueryToken(orca, profilesRoot, accountId, renewed.accessToken)
      if (renewed.refreshToken) {
        await saveRefreshToken(orca, profilesRoot, accountId, renewed.refreshToken)
      }

      accounts[idx] = {
        ...freshAcc,
        hasQueryToken: true,
        contentHash: nextContentHash,
        storageKind: nextStorageKind,
        updatedAt: now
      }
      await writeAccounts(orca, accounts)
      const nextGen = bumpAccountGeneration(accountId)

      if (patchedBase64) {
        const resolved = resolveAuthFilePath(
          activeFsEnv,
          settings.authFilePath || freshAcc.authFilePath
        )
        const candidateAuthPath = settings.authFilePath
          ? resolved.authFilePath
          : freshAcc.authFilePath || resolved.authFilePath
        const liveDisk = readAuthFileSnapshot(candidateAuthPath)
        const matchesActiveOnDisk =
          liveDisk.exists &&
          !liveDisk.meta?.encrypted &&
          (liveDisk.contentHash === prep.baselineContentHash ||
            (freshAcc.uid !== null && liveDisk.meta?.uid === freshAcc.uid))

        if (matchesActiveOnDisk) {
          writeAuthFileAtomically(candidateAuthPath, patchedBase64)
          const isDesktopTarget = inferAuthSourceKind(candidateAuthPath) === 'workbuddy-desktop'
          const desktopSyncPath = resolveWorkBuddyDesktopSyncPath(activeFsEnv)
          if (
            !isDesktopTarget &&
            settings.syncWorkBuddyDesktop &&
            desktopSyncPath !== candidateAuthPath
          ) {
            const sanitized = buildDesktopSyncPayload(patchedBase64)
            if (sanitized) {
              writeAuthFileAtomically(desktopSyncPath, sanitized)
            }
          }
        }
      }

      return {
        status: 'renewed' as const,
        accessToken: renewed.accessToken,
        generation: nextGen,
        site: freshAcc.site,
        refreshedFromNetwork: true
      }
    })
  })()

  inFlightRefreshes.set(accountId, promise)
  void promise.finally(() => {
    if (inFlightRefreshes.get(accountId) === promise) {
      inFlightRefreshes.delete(accountId)
    }
  })
  return promise
}

async function captureCurrentAccount(
  orca: OrcaWorkerApi,
  input?: { label?: string; note?: string; forceNew?: boolean; site?: WorkBuddySite }
): Promise<ActionResult & { account: SnapshotAccount; updatedExisting: boolean }> {
  const settings = await readSettings(orca)
  const auth = resolveAuthFilePath(activeFsEnv, settings.authFilePath)
  const snap = readAuthFileSnapshot(auth.authFilePath)
  if (!snap.exists || !snap.rawBase64 || !snap.contentHash) {
    throw makeHostError(
      'action_failed',
      `未找到 WorkBuddy 登录凭据文件：${auth.authFilePath}。请先启动并登录 WorkBuddy 客户端。`
    )
  }

  const profilesRoot = resolveProfilesRoot(activeFsEnv, settings.profilesDir)
  const trimmedLabel = input?.label?.trim() || ''
  const trimmedNote = input?.note?.trim() ?? ''
  const detectedSite = input?.site ?? detectSiteFromEndpoint(snap.meta?.endpoint)

  const captured = await withStateLock(async () => {
    const accounts = await readAccounts(orca)
    const now = Date.now()
    const existingIndex = input?.forceNew
      ? -1
      : accounts.findIndex(
          (a) =>
            a.contentHash === snap.contentHash ||
            (snap.meta?.uid !== null && snap.meta?.uid !== undefined && a.uid === snap.meta.uid)
        )

    let account: SnapshotAccount
    let updatedExisting = false

    if (existingIndex >= 0) {
      updatedExisting = true
      const prev = accounts[existingIndex]
      const storageKind = await saveSnapshotPayload(orca, profilesRoot, prev.id, snap.rawBase64!)
      let hasQueryToken = prev.hasQueryToken
      if (snap.plaintextAccessToken) {
        await saveQueryToken(orca, profilesRoot, prev.id, snap.plaintextAccessToken)
        hasQueryToken = true
      }
      if (snap.plaintextRefreshToken) {
        await saveRefreshToken(orca, profilesRoot, prev.id, snap.plaintextRefreshToken)
      }
      account = {
        ...prev,
        label: trimmedLabel || prev.label,
        note: input?.note !== undefined ? trimmedNote : prev.note,
        uid: snap.meta?.uid ?? prev.uid,
        nickname: snap.meta?.nickname ?? prev.nickname,
        email: snap.meta?.email ?? prev.email,
        phone: snap.meta?.phone ?? prev.phone,
        enterprise: snap.meta?.enterprise ?? prev.enterprise,
        site: input?.site ?? prev.site ?? detectedSite,
        hasQueryToken,
        encrypted: snap.meta?.encrypted ?? prev.encrypted,
        authFilePath: auth.authFilePath,
        contentHash: snap.contentHash!,
        storageKind,
        updatedAt: now,
        lastUsedAt: now
      }
      accounts[existingIndex] = account
    } else {
      const id = randomUUID()
      const storageKind = await saveSnapshotPayload(orca, profilesRoot, id, snap.rawBase64!)
      let hasQueryToken = false
      if (snap.plaintextAccessToken) {
        await saveQueryToken(orca, profilesRoot, id, snap.plaintextAccessToken)
        hasQueryToken = true
      }
      if (snap.plaintextRefreshToken) {
        await saveRefreshToken(orca, profilesRoot, id, snap.plaintextRefreshToken)
      }
      account = {
        id,
        label: trimmedLabel || deriveDefaultLabel(snap.meta, accounts.length),
        note: trimmedNote,
        uid: snap.meta?.uid ?? null,
        nickname: snap.meta?.nickname ?? null,
        email: snap.meta?.email ?? null,
        phone: snap.meta?.phone ?? null,
        enterprise: snap.meta?.enterprise ?? null,
        site: detectedSite,
        hasQueryToken,
        encrypted: snap.meta?.encrypted ?? false,
        authFilePath: auth.authFilePath,
        contentHash: snap.contentHash!,
        storageKind,
        capturedAt: now,
        updatedAt: now,
        lastUsedAt: now,
        credits: null
      }
      accounts.unshift(account)
    }

    await writeAccounts(orca, accounts)
    await writeActiveAccountId(orca, account.id)
    const generation = bumpAccountGeneration(account.id)
    return { account, updatedExisting, generation }
  })

  let account = captured.account
  // If we automatically extracted a plaintext token, immediately query credits once (read-only).
  if (snap.plaintextAccessToken) {
    const credits = await fetchAccountCredits(snap.plaintextAccessToken, account.site, {
      fetchImpl: activeFetchImpl ?? undefined
    })
    const committed = await commitAccountCredits(orca, account.id, captured.generation, {
      hasQueryToken: true,
      credits
    })
    if (committed) {
      account = { ...account, credits }
    }
  }

  const state = await broadcastState(orca)
  const message = captured.updatedExisting
    ? `已更新账号「${account.label}」的登录快照`
    : `已保存 WorkBuddy 账号「${account.label}」`
  await notify(orca, 'WorkBuddy Accounts', message)
  return { state, message, account, updatedExisting: captured.updatedExisting }
}

async function switchAccount(
  orca: OrcaWorkerApi,
  input: { accountId: string; restart?: boolean }
): Promise<ActionResult & { restarted: boolean; backupPath: string | null }> {
  const settings = await readSettings(orca)
  const profilesRoot = resolveProfilesRoot(activeFsEnv, settings.profilesDir)
  const initialAccounts = await readAccounts(orca)
  const initialTarget = initialAccounts.find((a) => a.id === input.accountId)
  if (!initialTarget) {
    throw makeHostError('invalid_params', '找不到指定的 WorkBuddy 账号快照。')
  }

  const initialResolved = resolveAuthFilePath(
    activeFsEnv,
    settings.authFilePath || initialTarget.authFilePath
  )
  const initialTargetAuthPath = settings.authFilePath
    ? initialResolved.authFilePath
    : initialTarget.authFilePath || initialResolved.authFilePath

  const isDesktopTarget = inferAuthSourceKind(initialTargetAuthPath) === 'workbuddy-desktop'
  const desktopSyncPath = resolveWorkBuddyDesktopSyncPath(activeFsEnv)
  const willSyncDesktop =
    !isDesktopTarget && settings.syncWorkBuddyDesktop && desktopSyncPath !== initialTargetAuthPath
  const shouldRestartDesktop =
    (input.restart ?? settings.autoRestartOnSwitch) && (isDesktopTarget || willSyncDesktop)
  const bin = resolveBinaryPath(activeFsEnv, settings.binaryPath)
  const wasRunning = isWorkBuddyRunningDefault(activeFsEnv, bin.binaryPath)

  if (shouldRestartDesktop && wasRunning) {
    stopWorkBuddyDefault(activeFsEnv, bin.binaryPath)
    if (!activeFsEnv.stopRunningProcess) {
      await sleep(600)
    }
  }

  const switched = await withStateLock(async () => {
    // Always preserve fresher CLI-refreshed credentials of the outgoing active account first.
    await syncLiveAuthFileToMatchingAccountUnlocked(orca, settings, profilesRoot)

    const accounts = await readAccounts(orca)
    const targetIndex = accounts.findIndex((a) => a.id === input.accountId)
    if (targetIndex < 0) {
      throw makeHostError('invalid_params', '找不到指定的 WorkBuddy 账号快照。')
    }

    const target = accounts[targetIndex]
    const rawBase64 = await loadSnapshotPayload(orca, profilesRoot, target)
    if (!rawBase64) {
      throw makeHostError(
        'action_failed',
        `账号「${target.label}」的加密凭据快照丢失，请重新登录该账号后再捕获。`
      )
    }

    const resolved = resolveAuthFilePath(activeFsEnv, settings.authFilePath || target.authFilePath)
    const targetAuthPath = settings.authFilePath
      ? resolved.authFilePath
      : target.authFilePath || resolved.authFilePath
    const targetIsDesktop = inferAuthSourceKind(targetAuthPath) === 'workbuddy-desktop'
    const targetWillSyncDesktop =
      !targetIsDesktop && settings.syncWorkBuddyDesktop && desktopSyncPath !== targetAuthPath

    const { backupPath } = writeAuthFileAtomically(targetAuthPath, rawBase64)
    if (!targetIsDesktop) {
      syncCodeBuddyCliEndpoint(activeFsEnv, target.site)
    }

    let syncedDesktop = false
    if (targetWillSyncDesktop) {
      const sanitized = buildDesktopSyncPayload(rawBase64)
      if (sanitized) {
        writeAuthFileAtomically(desktopSyncPath, sanitized)
        syncedDesktop = true
      }
    }

    accounts[targetIndex] = { ...target, lastUsedAt: Date.now() }
    await writeAccounts(orca, accounts)
    await writeActiveAccountId(orca, target.id)
    return { target, backupPath, syncedDesktop, targetIsDesktop }
  })

  let restarted = false
  if (shouldRestartDesktop && bin.installed && bin.binaryPath) {
    launchWorkBuddyDefault(activeFsEnv, bin.binaryPath)
    restarted = true
  }

  const state = await broadcastState(orca)
  const message = !switched.targetIsDesktop
    ? switched.syncedDesktop
      ? `已切换 Orca 对话 (CodeBuddy CLI) 到「${switched.target.label}」并同步桌面端`
      : `已切换 Orca 对话 (CodeBuddy CLI) 到「${switched.target.label}」（新对话立即生效）`
    : restarted
      ? `已切换到「${switched.target.label}」并重启 WorkBuddy`
      : `已将凭据切换为「${switched.target.label}」（请重启 WorkBuddy 生效）`
  await notify(orca, 'WorkBuddy Accounts', message)
  return { state, message, restarted, backupPath: switched.backupPath }
}

async function refreshCredits(
  orca: OrcaWorkerApi,
  input?: { accountId?: string; allowAutoSwitch?: boolean }
): Promise<ActionResult & { autoSwitchedToLabel: string | null }> {
  const settings = await readSettings(orca)
  const profilesRoot = resolveProfilesRoot(activeFsEnv, settings.profilesDir)

  // Adopt any CLI-refreshed tokens on disk before querying so we don't query/refresh stale tokens.
  await syncLiveAuthFileToMatchingAccount(orca, settings, profilesRoot)

  const initialAccounts = await readAccounts(orca)
  const targetIds = input?.accountId
    ? initialAccounts.filter((a) => a.id === input.accountId).map((a) => a.id)
    : initialAccounts.map((a) => a.id)

  if (input?.accountId && targetIds.length === 0) {
    throw makeHostError('invalid_params', '找不到指定的账号。')
  }

  let queried = 0
  let okCount = 0

  for (let i = 0; i < targetIds.length; i++) {
    const accountId = targetIds[i]
    const currentAccounts = await readAccounts(orca)
    const acc = currentAccounts.find((a) => a.id === accountId)
    if (!acc) continue

    let accountGen = getAccountGeneration(acc.id)
    const token = await loadQueryToken(orca, profilesRoot, acc.id)

    if (!token) {
      await commitAccountCredits(orca, acc.id, accountGen, {
        hasQueryToken: false,
        credits: {
          status: 'no-token',
          site: acc.site,
          remainingCredits: null,
          totalCredits: null,
          nearestExpiryAt: null,
          nearestExpiryCredits: null,
          nearestPackageName: null,
          packages: [],
          fetchedAt: Date.now(),
          error: '未绑定查余额 Token（点击账号上的「查余额 Token」可绑定只读 JWT）'
        }
      })
      continue
    }

    queried += 1
    // Gentle spacing between sequential requests when refreshing multiple accounts (anti-burst).
    if (queried > 1 && !activeFetchImpl) {
      await sleep(350)
    }
    let info = await fetchAccountCredits(token, acc.site, {
      fetchImpl: activeFetchImpl ?? undefined
    })

    // Seamless token renewal on 401/403 with single-flight deduplication and snapshot/disk sync.
    if (info.status === 'auth-expired') {
      const renewal = await renewAccountToken(orca, acc.id, token)
      if (renewal.status === 'deleted') {
        continue
      }
      if (renewal.status === 'renewed' || (renewal.status === 'stale' && renewal.accessToken)) {
        accountGen = renewal.generation
        info = await fetchAccountCredits(renewal.accessToken, renewal.site, {
          fetchImpl: activeFetchImpl ?? undefined
        })
      } else if (renewal.status === 'failed') {
        orca.log(`token auto-refresh failed for ${acc.id}: ${String(renewal.error)}`)
      }
    }

    if (info.status === 'ok') okCount += 1
    await commitAccountCredits(orca, acc.id, accountGen, {
      hasQueryToken: true,
      credits: info
    })
  }

  let state = await broadcastState(orca)
  let autoSwitchedToLabel: string | null = null

  if (
    (input?.allowAutoSwitch ?? true) &&
    settings.autoSwitchOnLowOrExpired &&
    state.recommendation &&
    state.recommendation.urgency === 'exhausted'
  ) {
    const targetId = state.recommendation.targetAccountId
    const targetLabel = state.recommendation.targetLabel
    const switched = await switchAccount(orca, { accountId: targetId })
    state = switched.state
    autoSwitchedToLabel = targetLabel
  }

  const message = autoSwitchedToLabel
    ? `当前账号额度不足/已到期，已自动切换到「${autoSwitchedToLabel}」`
    : queried === 0
      ? '暂无绑定查余额 Token 的账号（新版加密客户端可手动为账号绑定只读 JWT）'
      : `已完成只读积分查询（${okCount}/${queried} 个账号更新成功）`

  return { state, message, autoSwitchedToLabel }
}

async function manualCheckinAccount(
  orca: OrcaWorkerApi,
  accountId: string
): Promise<
  ActionResult & {
    status: 'checked_in' | 'already_checked_in' | 'inactive'
    credit: number
    streakDays: number
  }
> {
  if (checkinInFlight) {
    throw makeHostError('action_failed', '上一个签到请求正在处理中，请稍候。')
  }
  const now = Date.now()
  if (!activeFetchImpl && lastManualCheckinAt > 0 && now - lastManualCheckinAt < MANUAL_CHECKIN_COOLDOWN_MS) {
    const waitSec = Math.ceil((MANUAL_CHECKIN_COOLDOWN_MS - (now - lastManualCheckinAt)) / 1000)
    throw makeHostError('action_failed', `为避免触发风控，请 ${waitSec} 秒后再手动签到下一个账号`)
  }

  const settings = await readSettings(orca)
  const profilesRoot = resolveProfilesRoot(activeFsEnv, settings.profilesDir)
  await syncLiveAuthFileToMatchingAccount(orca, settings, profilesRoot)

  const accounts = await readAccounts(orca)
  const idx = accounts.findIndex((a) => a.id === accountId)
  if (idx < 0) {
    throw makeHostError('invalid_params', '找不到指定的账号。')
  }
  const acc = accounts[idx]
  const today = todayDateKey(now)
  if (acc.lastCheckinDate === today) {
    const state = await buildState(orca)
    return {
      state,
      status: 'already_checked_in',
      credit: 0,
      streakDays: acc.lastCheckinStreak ?? 0,
      message: `「${acc.label}」今日已完成签到`
    }
  }

  let token = await loadQueryToken(orca, profilesRoot, acc.id)
  if (!token) {
    throw makeHostError('action_failed', `「${acc.label}」尚未绑定授权 Token，请先浏览器授权登录`)
  }

  checkinInFlight = true
  try {
    let outcome
    try {
      outcome = await performSafeManualCheckin(token, acc.site, {
        fetchImpl: activeFetchImpl ?? undefined
      })
    } catch (err) {
      if (err instanceof CheckinAuthError) {
        const renewal = await renewAccountToken(orca, acc.id, token)
        if (renewal.status === 'deleted') {
          throw makeHostError('invalid_params', '找不到指定的账号。')
        }
        if (renewal.status === 'no-refresh-token') {
          throw err
        }
        if (renewal.status === 'failed') {
          throw renewal.error
        }
        if (!renewal.accessToken) {
          throw err
        }
        token = renewal.accessToken
        outcome = await performSafeManualCheckin(token, renewal.site, {
          fetchImpl: activeFetchImpl ?? undefined
        })
      } else {
        throw err
      }
    }

    lastManualCheckinAt = Date.now()
    await withStateLock(async () => {
      const freshAccounts = await readAccounts(orca)
      const freshIdx = freshAccounts.findIndex((a) => a.id === accountId)
      if (
        freshIdx >= 0 &&
        (outcome.status === 'checked_in' || outcome.status === 'already_checked_in')
      ) {
        freshAccounts[freshIdx] = {
          ...freshAccounts[freshIdx],
          lastCheckinDate: today,
          lastCheckinStreak: outcome.streakDays || freshAccounts[freshIdx].lastCheckinStreak || null,
          updatedAt: Date.now()
        }
        await writeAccounts(orca, freshAccounts)
      }
    })

    // Refresh only this single account's credits right after a fresh check-in.
    let state: WorkBuddyStateSnapshot
    if (outcome.status === 'checked_in') {
      if (!activeFetchImpl) await sleep(600)
      const refreshed = await refreshCredits(orca, {
        accountId: acc.id,
        allowAutoSwitch: false
      })
      state = refreshed.state
    } else {
      state = await broadcastState(orca)
    }

    return {
      state,
      status: outcome.status,
      credit: outcome.credit,
      streakDays: outcome.streakDays,
      message: `${acc.label}：${outcome.message}`
    }
  } finally {
    checkinInFlight = false
  }
}

async function smartSwitchAccount(
  orca: OrcaWorkerApi,
  input?: { restart?: boolean }
): Promise<ActionResult & { switchedToId: string | null; restarted: boolean }> {
  const state = await buildState(orca)
  const rec = state.recommendation
  if (!rec) {
    return {
      state,
      switchedToId: null,
      restarted: false,
      message: '当前账号已是策略最优选择，或尚未查询到其他可用账号的积分数据。'
    }
  }
  const sw = await switchAccount(orca, {
    accountId: rec.targetAccountId,
    restart: input?.restart
  })
  return {
    state: sw.state,
    switchedToId: rec.targetAccountId,
    restarted: sw.restarted,
    message: `智能切号：${sw.message}`
  }
}

async function finalizeOAuthBinding(
  orca: OrcaWorkerApi,
  session: PendingOAuthSession,
  tokenSet: OAuthTokenSet,
  profile: OAuthLoginProfile
): Promise<void> {
  const settings = await readSettings(orca)
  const profilesRoot = resolveProfilesRoot(activeFsEnv, settings.profilesDir)
  const site: WorkBuddySite =
    session.site === 'intl' ? 'intl' : detectSiteFromEndpoint(tokenSet.domain)
  const now = Date.now()

  // Fetch credits outside the state lock to keep storage commits atomic and fast.
  const credits = await fetchAccountCredits(tokenSet.accessToken, site, {
    fetchImpl: activeFetchImpl ?? undefined
  })

  // Default in Orca: always build and write the official CodeBuddy CLI session so
  // Orca native CodeBuddy Chat works immediately without running `codebuddy` manually!
  const cliAuthPath = resolvePrimaryCodeBuddyCliAuthPath(activeFsEnv)
  const cliSession = buildCodeBuddyCliSession(tokenSet, profile, now)
  const cliBuf = Buffer.from(JSON.stringify(cliSession, null, 2), 'utf8')
  const cliBase64 = cliBuf.toString('base64')
  const cliHash = (await import('node:crypto')).createHash('sha256').update(cliBuf).digest('hex')

  const boundAccount = await withStateLock(async () => {
    // Preserve any CLI-refreshed tokens on disk for the outgoing account before overwriting.
    await syncLiveAuthFileToMatchingAccountUnlocked(orca, settings, profilesRoot)

    writeAuthFileAtomically(cliAuthPath, cliBase64)
    syncCodeBuddyCliEndpoint(activeFsEnv, site)

    if (settings.syncWorkBuddyDesktop) {
      const desktopSyncPath = resolveWorkBuddyDesktopSyncPath(activeFsEnv)
      const sanitized = buildDesktopSyncPayload(cliBase64)
      if (sanitized && desktopSyncPath !== cliAuthPath) {
        writeAuthFileAtomically(desktopSyncPath, sanitized)
      }
    }

    const accounts = await readAccounts(orca)
    // Match explicit targetAccountId first, then existing account by UID.
    let idx = session.targetAccountId
      ? accounts.findIndex((a) => a.id === session.targetAccountId)
      : -1
    if (idx < 0) {
      idx = accounts.findIndex((a) => a.uid && a.uid === profile.uid)
    }

    let bound: SnapshotAccount
    if (idx >= 0) {
      const prev = accounts[idx]
      const storageKind = await saveSnapshotPayload(orca, profilesRoot, prev.id, cliBase64)
      await saveQueryToken(orca, profilesRoot, prev.id, tokenSet.accessToken)
      if (tokenSet.refreshToken) {
        await saveRefreshToken(orca, profilesRoot, prev.id, tokenSet.refreshToken)
      }
      const autoLabel =
        prev.label.startsWith('UID ') || prev.label.startsWith('WorkBuddy 账号')
          ? profile.nickname || profile.email || prev.label
          : prev.label
      bound = {
        ...prev,
        label: autoLabel,
        uid: profile.uid,
        nickname: profile.nickname ?? prev.nickname,
        email: profile.email ?? prev.email,
        enterprise: profile.enterpriseName ?? prev.enterprise,
        site,
        hasQueryToken: true,
        encrypted: false,
        authFilePath: cliAuthPath,
        contentHash: cliHash,
        storageKind,
        credits,
        updatedAt: now,
        lastUsedAt: now
      }
      accounts[idx] = bound
    } else {
      const id = randomUUID()
      const storageKind = await saveSnapshotPayload(orca, profilesRoot, id, cliBase64)
      await saveQueryToken(orca, profilesRoot, id, tokenSet.accessToken)
      if (tokenSet.refreshToken) {
        await saveRefreshToken(orca, profilesRoot, id, tokenSet.refreshToken)
      }

      bound = {
        id,
        label: profile.nickname || profile.email || `UID ${profile.uid.slice(0, 10)}`,
        note: '',
        uid: profile.uid,
        nickname: profile.nickname,
        email: profile.email,
        phone: null,
        enterprise: profile.enterpriseName,
        site,
        hasQueryToken: true,
        encrypted: false,
        authFilePath: cliAuthPath,
        contentHash: cliHash,
        storageKind,
        capturedAt: now,
        updatedAt: now,
        lastUsedAt: now,
        credits
      }
      accounts.unshift(bound)
    }

    await writeAccounts(orca, accounts)
    await writeActiveAccountId(orca, bound.id)
    bumpAccountGeneration(bound.id)
    if (activeOAuth?.session.state === session.state) {
      activeOAuth = null
    }
    return bound
  })

  await broadcastState(orca)
  const creditsHint =
    boundAccount.credits?.status === 'ok'
      ? `，当前剩余 ${boundAccount.credits.remainingCredits} 积分`
      : ''
  await notify(
    orca,
    'WorkBuddy Accounts',
    `CodeBuddy 登录成功：「${boundAccount.label}」${creditsHint}（Orca 对话已就绪）`
  )
}

async function pollOAuthInBackground(
  orca: OrcaWorkerApi,
  session: PendingOAuthSession,
  signal: AbortSignal
): Promise<void> {
  const deadline = session.startedAt + OAUTH_TIMEOUT_MS
  const interval = activeFetchImpl ? 10 : OAUTH_POLL_INTERVAL_MS

  while (!signal.aborted && Date.now() < deadline) {
    await sleep(interval)
    if (signal.aborted) return
    try {
      const tokenSet = await pollWorkBuddyOAuthToken(session.state, {
        site: session.site,
        fetchImpl: activeFetchImpl ?? undefined,
        signal
      })
      if (!tokenSet) continue
      const profile = await fetchWorkBuddyLoginProfile(
        session.state,
        tokenSet.accessToken,
        tokenSet.domain,
        { site: session.site, fetchImpl: activeFetchImpl ?? undefined, signal }
      )
      if (signal.aborted) return
      await finalizeOAuthBinding(orca, session, tokenSet, profile)
      return
    } catch (err) {
      if (signal.aborted) return
      orca.log(`OAuth poll attempt error (will retry): ${String(err)}`)
    }
  }

  if (!signal.aborted && activeOAuth?.session.state === session.state) {
    activeOAuth = null
    await broadcastState(orca)
    await notify(orca, 'WorkBuddy Accounts', '浏览器授权已超时，请重新点击授权按钮。')
  }
}

async function launchOrRestartClient(
  orca: OrcaWorkerApi,
  restart: boolean
): Promise<ActionResult> {
  const settings = await readSettings(orca)
  const bin = resolveBinaryPath(activeFsEnv, settings.binaryPath)
  if (!bin.installed || !bin.binaryPath) {
    throw makeHostError(
      'action_failed',
      '未找到 WorkBuddy 可执行文件，请在插件设置中配置 WorkBuddy Executable Path。'
    )
  }
  const running = isWorkBuddyRunningDefault(activeFsEnv, bin.binaryPath)
  if (restart && running) {
    stopWorkBuddyDefault(activeFsEnv, bin.binaryPath)
    if (!activeFsEnv.stopRunningProcess) {
      await sleep(600)
    }
  }
  launchWorkBuddyDefault(activeFsEnv, bin.binaryPath)
  const state = await broadcastState(orca)
  const message = restart && running ? '已重启 WorkBuddy 客户端' : '已启动 WorkBuddy 客户端'
  return { state, message }
}

async function rescheduleBackgroundRefresh(orca: OrcaWorkerApi): Promise<void> {
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
  const settings = await readSettings(orca)
  if (settings.creditsRefreshMinutes <= 0) return
  const intervalMs = settings.creditsRefreshMinutes * 60 * 1000
  pollTimer = setInterval(() => {
    void refreshCredits(orca, { allowAutoSwitch: true }).catch((err) =>
      orca.log(`scheduled credits refresh failed: ${String(err)}`)
    )
  }, intervalMs)
  pollTimer.unref?.()
}

export default function activate(orca: OrcaWorkerApi): void {
  orca.panels.handle('wb.state', async () => {
    const state = await buildState(orca)
    await updateStatusBar(orca, state)
    return state
  })

  orca.panels.handle('wb.capture', async (input) => captureCurrentAccount(orca, input))

  orca.panels.handle('wb.switch', async (input) => switchAccount(orca, input))

  orca.panels.handle('wb.smartSwitch', async (input) => smartSwitchAccount(orca, input))

  orca.panels.handle('wb.credits.refresh', async (input) =>
    refreshCredits(orca, { accountId: input?.accountId, allowAutoSwitch: true })
  )

  orca.panels.handle('wb.checkin', async ({ accountId }) => manualCheckinAccount(orca, accountId))

  orca.panels.handle('wb.token.set', async ({ accountId, token, site }) => {
    const settings = await readSettings(orca)
    const profilesRoot = resolveProfilesRoot(activeFsEnv, settings.profilesDir)
    const cleaned = cleanBearerToken(token)

    const prepared = await withStateLock(async () => {
      const accounts = await readAccounts(orca)
      const idx = accounts.findIndex((a) => a.id === accountId)
      if (idx < 0) {
        throw makeHostError('invalid_params', '找不到指定的账号。')
      }
      const nextSite: WorkBuddySite =
        site === 'intl' ? 'intl' : site === 'cn' ? 'cn' : accounts[idx].site

      if (!cleaned) {
        await deleteQueryToken(orca, profilesRoot, accountId)
        await deleteRefreshToken(orca, profilesRoot, accountId)
        accounts[idx] = {
          ...accounts[idx],
          site: nextSite,
          hasQueryToken: false,
          credits: null,
          updatedAt: Date.now()
        }
        await writeAccounts(orca, accounts)
        bumpAccountGeneration(accountId)
        return { cleared: true as const, label: accounts[idx].label, nextSite, generation: 0 }
      }

      await saveQueryToken(orca, profilesRoot, accountId, cleaned)
      accounts[idx] = {
        ...accounts[idx],
        site: nextSite,
        hasQueryToken: true,
        updatedAt: Date.now()
      }
      await writeAccounts(orca, accounts)
      const generation = bumpAccountGeneration(accountId)
      return { cleared: false as const, label: accounts[idx].label, nextSite, generation }
    })

    if (prepared.cleared) {
      const state = await broadcastState(orca)
      return { state, message: `已清除「${prepared.label}」的查余额 Token` }
    }

    const info = await fetchAccountCredits(cleaned, prepared.nextSite, {
      fetchImpl: activeFetchImpl ?? undefined
    })
    await commitAccountCredits(orca, accountId, prepared.generation, {
      hasQueryToken: true,
      credits: info
    })
    const state = await broadcastState(orca)
    const message =
      info.status === 'ok'
        ? `已绑定「${prepared.label}」Token，当前剩余 ${info.remainingCredits} 积分`
        : `已保存 Token，但查询返回：${info.error || info.status}`
    return { state, message }
  })

  orca.panels.handle('wb.oauth.start', async (input) => {
    if (activeOAuth) {
      activeOAuth.abort.abort()
      activeOAuth = null
    }
    const accounts = await readAccounts(orca)
    const target = input?.accountId ? accounts.find((a) => a.id === input.accountId) ?? null : null
    const site: WorkBuddySite = input?.site === 'intl' ? 'intl' : input?.site === 'cn' ? 'cn' : target?.site ?? 'cn'

    const { state: stateId, authUrl } = await startWorkBuddyOAuth({
      site,
      fetchImpl: activeFetchImpl ?? undefined
    })
    const session: PendingOAuthSession = {
      state: stateId,
      site,
      authUrl,
      targetAccountId: target?.id ?? null,
      targetLabel: target?.label ?? null,
      startedAt: Date.now()
    }
    const abort = new AbortController()
    activeOAuth = { session, abort }

    void pollOAuthInBackground(orca, session, abort.signal).catch((err) => {
      orca.log(`OAuth background loop failed: ${String(err)}`)
      if (activeOAuth?.session.state === session.state) {
        activeOAuth = null
        void broadcastState(orca)
      }
    })

    const state = await broadcastState(orca)
    const siteLabel = site === 'intl' ? '国际版' : '国内版'
    return {
      state,
      authUrl,
      stateId,
      site,
      message: target
        ? `已生成「${target.label}」CodeBuddy ${siteLabel}登录链接，请在浏览器中完成登录。`
        : `已生成 CodeBuddy ${siteLabel}登录链接，请在浏览器中完成登录。`
    }
  })

  orca.panels.handle('wb.oauth.cancel', async () => {
    if (activeOAuth) {
      activeOAuth.abort.abort()
      activeOAuth = null
    }
    const state = await broadcastState(orca)
    return { state, message: '已取消浏览器授权' }
  })

  orca.panels.handle('wb.rename', async ({ accountId, label, note }) => {
    const trimmed = label.trim()
    if (!trimmed) {
      throw makeHostError('invalid_params', '账号名称不能为空。')
    }
    await withStateLock(async () => {
      const accounts = await readAccounts(orca)
      const idx = accounts.findIndex((a) => a.id === accountId)
      if (idx < 0) {
        throw makeHostError('invalid_params', '找不到指定的账号。')
      }
      accounts[idx] = {
        ...accounts[idx],
        label: trimmed,
        note: note !== undefined ? note.trim() : accounts[idx].note,
        updatedAt: Date.now()
      }
      await writeAccounts(orca, accounts)
    })
    const state = await broadcastState(orca)
    return { state, message: `已更新账号名称为「${trimmed}」` }
  })

  orca.panels.handle('wb.delete', async ({ accountId }) => {
    const settings = await readSettings(orca)
    const profilesRoot = resolveProfilesRoot(activeFsEnv, settings.profilesDir)
    const target = await withStateLock(async () => {
      const accounts = await readAccounts(orca)
      const found = accounts.find((a) => a.id === accountId)
      if (!found) {
        throw makeHostError('invalid_params', '找不到指定的账号。')
      }
      bumpAccountGeneration(accountId)
      const next = accounts.filter((a) => a.id !== accountId)
      await writeAccounts(orca, next)
      await deleteSnapshotPayload(orca, profilesRoot, accountId)
      await deleteQueryToken(orca, profilesRoot, accountId)
      await deleteRefreshToken(orca, profilesRoot, accountId)
      if ((await readActiveAccountId(orca)) === accountId) {
        await writeActiveAccountId(orca, null)
      }
      return found
    })
    const state = await broadcastState(orca)
    return { state, message: `已删除账号快照「${target.label}」` }
  })

  orca.panels.handle('wb.launch', async (input) =>
    launchOrRestartClient(orca, input?.restart ?? false)
  )

  orca.panels.handle('wb.prepareNewLogin', async (input) => {
    const settings = await readSettings(orca)
    const profilesRoot = resolveProfilesRoot(activeFsEnv, settings.profilesDir)
    const auth = resolveAuthFilePath(activeFsEnv, settings.authFilePath)
    const bin = resolveBinaryPath(activeFsEnv, settings.binaryPath)
    if (isWorkBuddyRunningDefault(activeFsEnv, bin.binaryPath)) {
      stopWorkBuddyDefault(activeFsEnv, bin.binaryPath)
      if (!activeFsEnv.stopRunningProcess) {
        await sleep(600)
      }
    }
    const { backupPath } = await withStateLock(async () => {
      await syncLiveAuthFileToMatchingAccountUnlocked(orca, settings, profilesRoot)
      const cleared = clearAuthFileWithBackup(auth.authFilePath)
      await writeActiveAccountId(orca, null)
      return cleared
    })

    if ((input?.launchAfter ?? true) && bin.installed && bin.binaryPath) {
      launchWorkBuddyDefault(activeFsEnv, bin.binaryPath)
    }
    const state = await broadcastState(orca)
    return {
      state,
      backupPath,
      message:
        '已备份并清理当前登录文件。请在新打开的 WorkBuddy 中登录新账号，然后点击「保存当前账号」。'
    }
  })

  orca.panels.handle('wb.profile.create', async ({ label, note, launchNow }) => {
    const trimmed = label.trim()
    if (!trimmed) {
      throw makeHostError('invalid_params', '请输入隔离实例名称。')
    }
    const settings = await readSettings(orca)
    const profilesRoot = resolveProfilesRoot(activeFsEnv, settings.profilesDir)
    const id = randomUUID()
    const slug =
      trimmed
        .toLowerCase()
        .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 32) || 'profile'
    const profileDir = path.join(profilesRoot, `${slug}-${id.slice(0, 8)}`)
    const userDataDir = path.join(profileDir, 'user-data')
    const xdgConfigDir = path.join(profileDir, 'xdg-config')
    const xdgDataDir = path.join(profileDir, 'xdg-data')

    fs.mkdirSync(userDataDir, { recursive: true, mode: 0o700 })
    fs.mkdirSync(xdgConfigDir, { recursive: true, mode: 0o700 })
    fs.mkdirSync(xdgDataDir, { recursive: true, mode: 0o700 })

    const now = Date.now()
    const record: StoredProfileRecord = {
      id,
      label: trimmed,
      note: note?.trim() ?? '',
      profileDir,
      userDataDir,
      xdgConfigDir,
      createdAt: now,
      lastLaunchedAt: null
    }

    let launched = false
    if (launchNow) {
      const bin = resolveBinaryPath(activeFsEnv, settings.binaryPath)
      if (bin.installed && bin.binaryPath) {
        launchWorkBuddyDefault(
          activeFsEnv,
          bin.binaryPath,
          [`--user-data-dir=${userDataDir}`],
          { XDG_CONFIG_HOME: xdgConfigDir, XDG_DATA_HOME: xdgDataDir }
        )
        record.lastLaunchedAt = now
        launched = true
      }
    }

    const stored = await readStoredProfiles(orca)
    stored.unshift(record)
    await writeStoredProfiles(orca, stored)

    const state = await broadcastState(orca)
    const profile = state.profiles.find((p) => p.id === id) ?? {
      ...record,
      hasAuthFile: false,
      detectedMeta: null
    }
    return {
      state,
      profile,
      message: launched
        ? `已创建并启动隔离实例「${trimmed}」`
        : launchNow
          ? `已创建隔离实例「${trimmed}」（未找到 WorkBuddy 可执行文件，未自动启动）`
          : `已创建隔离实例「${trimmed}」`
    }
  })

  orca.panels.handle('wb.profile.launch', async ({ profileId }) => {
    const settings = await readSettings(orca)
    const bin = resolveBinaryPath(activeFsEnv, settings.binaryPath)
    if (!bin.installed || !bin.binaryPath) {
      throw makeHostError('action_failed', '未找到 WorkBuddy 可执行文件，请在设置中指定路径。')
    }
    const stored = await readStoredProfiles(orca)
    const idx = stored.findIndex((p) => p.id === profileId)
    if (idx < 0) {
      throw makeHostError('invalid_params', '找不到指定的隔离实例。')
    }
    const target = stored[idx]
    const xdgDataDir = path.join(target.profileDir, 'xdg-data')
    fs.mkdirSync(target.userDataDir, { recursive: true, mode: 0o700 })
    fs.mkdirSync(target.xdgConfigDir, { recursive: true, mode: 0o700 })
    fs.mkdirSync(xdgDataDir, { recursive: true, mode: 0o700 })

    launchWorkBuddyDefault(
      activeFsEnv,
      bin.binaryPath,
      [`--user-data-dir=${target.userDataDir}`],
      { XDG_CONFIG_HOME: target.xdgConfigDir, XDG_DATA_HOME: xdgDataDir }
    )

    stored[idx] = { ...target, lastLaunchedAt: Date.now() }
    await writeStoredProfiles(orca, stored)
    const state = await broadcastState(orca)
    return { state, message: `已启动隔离实例「${target.label}」` }
  })

  orca.panels.handle('wb.profile.delete', async ({ profileId, removeFiles }) => {
    const stored = await readStoredProfiles(orca)
    const target = stored.find((p) => p.id === profileId)
    if (!target) {
      throw makeHostError('invalid_params', '找不到指定的隔离实例。')
    }
    const next = stored.filter((p) => p.id !== profileId)
    await writeStoredProfiles(orca, next)
    if (removeFiles) {
      fs.rmSync(target.profileDir, { recursive: true, force: true })
    }
    const state = await broadcastState(orca)
    return {
      state,
      message: removeFiles
        ? `已删除隔离实例「${target.label}」及其目录`
        : `已从列表移除隔离实例「${target.label}」（保留本地目录）`
    }
  })

  orca.panels.handle('wb.settings.update', async (input) => {
    if (input.authFilePath !== undefined) {
      await orca.settings.set('authFilePath', input.authFilePath.trim())
    }
    if (input.syncWorkBuddyDesktop !== undefined) {
      await orca.settings.set('syncWorkBuddyDesktop', input.syncWorkBuddyDesktop)
    }
    if (input.binaryPath !== undefined) {
      await orca.settings.set('binaryPath', input.binaryPath.trim())
    }
    if (input.autoRestartOnSwitch !== undefined) {
      await orca.settings.set('autoRestartOnSwitch', input.autoRestartOnSwitch)
    }
    if (input.switchStrategy !== undefined) {
      await orca.settings.set('switchStrategy', input.switchStrategy)
    }
    if (input.lowBalanceThreshold !== undefined) {
      await orca.settings.set('lowBalanceThreshold', Math.max(0, input.lowBalanceThreshold))
    }
    if (input.autoSwitchOnLowOrExpired !== undefined) {
      await orca.settings.set('autoSwitchOnLowOrExpired', input.autoSwitchOnLowOrExpired)
    }
    if (input.creditsRefreshMinutes !== undefined) {
      await orca.settings.set('creditsRefreshMinutes', Math.max(0, Math.trunc(input.creditsRefreshMinutes)))
    }
    if (input.profilesDir !== undefined) {
      await orca.settings.set('profilesDir', input.profilesDir.trim())
    }
    await rescheduleBackgroundRefresh(orca)
    const state = await broadcastState(orca)
    return { state, message: '设置已更新' }
  })

  orca.commands.register('workbuddy.captureCurrent', async () => {
    const res = await captureCurrentAccount(orca)
    return res.message
  })

  orca.commands.register('workbuddy.refreshCredits', async () => {
    const res = await refreshCredits(orca, { allowAutoSwitch: true })
    return res.message
  })

  orca.commands.register('workbuddy.smartSwitch', async () => {
    const res = await smartSwitchAccount(orca)
    return res.message
  })

  orca.commands.register('workbuddy.launch', async () => {
    const res = await launchOrRestartClient(orca, true)
    return res.message
  })

  orca.commands.register('workbuddy.refresh', async () => {
    const state = await broadcastState(orca)
    const active = state.accounts.find((a) => a.id === state.activeAccountId)
    return active
      ? `WorkBuddy 当前账号：${active.label}`
      : state.current.found
        ? '检测到未保存的 WorkBuddy 登录态'
        : '未检测到 WorkBuddy 登录文件'
  })

  orca.settings.onDidChange(() => {
    void rescheduleBackgroundRefresh(orca)
    void broadcastState(orca)
  })

  void buildState(orca)
    .then((state) => updateStatusBar(orca, state))
    .catch((err) => orca.log(`initial state build failed: ${String(err)}`))

  void rescheduleBackgroundRefresh(orca)
}

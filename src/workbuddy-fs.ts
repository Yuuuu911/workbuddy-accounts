import { spawn, execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { AuthSourceKind, CurrentLoginState, ParsedAuthMeta } from './protocol'

export interface FsEnv {
  platform: NodeJS.Platform
  homeDir: string
  env: NodeJS.ProcessEnv
  isProcessRunning?: (binaryPath: string | null) => boolean
  stopRunningProcess?: (binaryPath: string | null) => void
  launchProcess?: (
    binaryPath: string,
    args: string[],
    extraEnv?: Record<string, string>
  ) => void
}

export function defaultFsEnv(): FsEnv {
  return {
    platform: process.platform,
    homeDir: os.homedir(),
    env: process.env
  }
}

export function expandHome(inputPath: string, homeDir: string): string {
  const trimmed = inputPath.trim()
  if (!trimmed) return ''
  if (trimmed === '~') return homeDir
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(homeDir, trimmed.slice(2))
  }
  return trimmed
}

export function inferAuthSourceKind(filePath: string): AuthSourceKind {
  const lower = filePath.toLowerCase()
  if (lower.includes('tencent-cloud.coding-copilot.info') || lower.includes('/.codebuddy/') || lower.includes('\\.codebuddy\\')) {
    return 'codebuddy-cli'
  }
  return 'workbuddy-desktop'
}

export function resolvePrimaryCodeBuddyCliAuthPath(fsEnv: FsEnv): string {
  const { platform, homeDir, env } = fsEnv
  if (platform === 'linux') {
    const xdgData = env.XDG_DATA_HOME
      ? expandHome(env.XDG_DATA_HOME, homeDir)
      : path.join(homeDir, '.local', 'share')
    return path.join(
      xdgData,
      'CodeBuddyExtension',
      'Data',
      'Public',
      'auth',
      'Tencent-Cloud.coding-copilot.info'
    )
  }
  if (platform === 'darwin') {
    return path.join(
      homeDir,
      'Library',
      'Application Support',
      'CodeBuddyExtension',
      'Data',
      'Public',
      'auth',
      'Tencent-Cloud.coding-copilot.info'
    )
  }
  const localAppData = env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local')
  return path.join(
    localAppData,
    'CodeBuddyExtension',
    'Data',
    'Public',
    'auth',
    'Tencent-Cloud.coding-copilot.info'
  )
}

export function getCandidateAuthPaths(fsEnv: FsEnv, customAuthPath?: string): string[] {
  const candidates: string[] = []
  const custom = customAuthPath ? expandHome(customAuthPath, fsEnv.homeDir) : ''
  if (custom) {
    candidates.push(custom)
  }

  const { platform, homeDir, env } = fsEnv
  // Priority 1: Official CodeBuddy CLI auth file (used by Orca native CodeBuddy Chat)
  candidates.push(
    resolvePrimaryCodeBuddyCliAuthPath(fsEnv),
    path.join(homeDir, '.codebuddy', 'auth', 'Tencent-Cloud.coding-copilot.info'),
    path.join(homeDir, '.codebuddy', 'auth', 'workbuddy-desktop.info')
  )

  if (platform === 'linux') {
    const xdgData = env.XDG_DATA_HOME
      ? expandHome(env.XDG_DATA_HOME, homeDir)
      : path.join(homeDir, '.local', 'share')
    const xdgConfig = env.XDG_CONFIG_HOME
      ? expandHome(env.XDG_CONFIG_HOME, homeDir)
      : path.join(homeDir, '.config')
    candidates.push(
      path.join(xdgData, 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'Tencent-Cloud.coding-copilot.info'),
      path.join(xdgData, 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop.info'),
      path.join(xdgData, 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop-ai.info'),
      path.join(xdgConfig, 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'Tencent-Cloud.coding-copilot.info'),
      path.join(xdgConfig, 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop.info'),
      path.join(xdgConfig, 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop-ai.info'),
      path.join(homeDir, '.workbuddy', 'auth', 'workbuddy-desktop.info'),
      path.join(homeDir, '.config', 'WorkBuddy', 'auth', 'workbuddy-desktop.info'),
      path.join(homeDir, '.workbuddy', 'workbuddy-desktop.info')
    )
  } else if (platform === 'darwin') {
    const appSupport = path.join(homeDir, 'Library', 'Application Support')
    candidates.push(
      path.join(appSupport, 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'Tencent-Cloud.coding-copilot.info'),
      path.join(appSupport, 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop.info'),
      path.join(appSupport, 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop-ai.info'),
      path.join(homeDir, '.workbuddy', 'auth', 'workbuddy-desktop.info'),
      path.join(appSupport, 'WorkBuddy', 'auth', 'workbuddy-desktop.info')
    )
  } else if (platform === 'win32') {
    const appData = env.APPDATA || path.join(homeDir, 'AppData', 'Roaming')
    const localAppData = env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local')
    candidates.push(
      path.join(appData, 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'Tencent-Cloud.coding-copilot.info'),
      path.join(appData, 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop.info'),
      path.join(localAppData, 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop.info'),
      path.join(homeDir, '.workbuddy', 'auth', 'workbuddy-desktop.info'),
      path.join(appData, 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop-ai.info')
    )
  }

  return Array.from(new Set(candidates))
}

export function resolveWorkBuddyDesktopSyncPath(fsEnv: FsEnv): string {
  const { platform, homeDir, env } = fsEnv
  const preferred = path.join(homeDir, '.workbuddy', 'auth', 'workbuddy-desktop.info')
  if (fs.existsSync(preferred) || fs.existsSync(path.dirname(preferred))) {
    return preferred
  }
  if (platform === 'linux') {
    const xdgData = env.XDG_DATA_HOME
      ? expandHome(env.XDG_DATA_HOME, homeDir)
      : path.join(homeDir, '.local', 'share')
    const dataExtPath = path.join(xdgData, 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop.info')
    if (fs.existsSync(dataExtPath) || fs.existsSync(path.dirname(dataExtPath))) {
      return dataExtPath
    }
    const xdgConfig = env.XDG_CONFIG_HOME
      ? expandHome(env.XDG_CONFIG_HOME, homeDir)
      : path.join(homeDir, '.config')
    const extPath = path.join(xdgConfig, 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop.info')
    if (fs.existsSync(extPath) || fs.existsSync(path.dirname(extPath))) {
      return extPath
    }
    return preferred
  }
  if (platform === 'darwin') {
    const extPath = path.join(homeDir, 'Library', 'Application Support', 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop.info')
    return fs.existsSync(path.dirname(extPath)) ? extPath : preferred
  }
  const appData = env.APPDATA || path.join(homeDir, 'AppData', 'Roaming')
  const extPath = path.join(appData, 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop.info')
  return fs.existsSync(path.dirname(extPath)) ? extPath : preferred
}

export function resolveCodeBuddyCliPath(fsEnv: FsEnv): { cliPath: string | null; installed: boolean } {
  const { platform, homeDir, env } = fsEnv
  const exe = platform === 'win32' ? 'codebuddy.cmd' : 'codebuddy'
  const pathDirs = (env.PATH || '').split(path.delimiter).filter(Boolean)
  const candidates: string[] = [
    path.join(homeDir, '.local', 'bin', exe),
    ...pathDirs.map((dir) => path.join(dir, exe))
  ]
  if (platform === 'win32') {
    candidates.push(path.join(homeDir, 'AppData', 'Roaming', 'npm', 'codebuddy.cmd'))
  }
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return { cliPath: candidate, installed: true }
      }
    } catch {
      // keep searching
    }
  }
  return { cliPath: null, installed: false }
}

/**
 * Produces a WorkBuddy Desktop compatible copy of a plaintext CLI auth payload,
 * stripping refreshToken so WorkBuddy Desktop does not invalidate the CLI's refresh token.
 */
export function buildDesktopSyncPayload(rawBase64: string): string | null {
  try {
    const parsed = JSON.parse(Buffer.from(rawBase64, 'base64').toString('utf8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const clone = JSON.parse(JSON.stringify(parsed)) as Record<string, unknown>
    const stripRefresh = (obj: unknown) => {
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return
      const rec = obj as Record<string, unknown>
      delete rec.refreshToken
      delete rec.refresh_token
    }
    stripRefresh(clone)
    stripRefresh(clone.auth)
    stripRefresh(clone.account)
    if (clone.account && typeof clone.account === 'object') {
      stripRefresh((clone.account as Record<string, unknown>).auth)
      stripRefresh((clone.account as Record<string, unknown>).token)
    }
    return Buffer.from(JSON.stringify(clone, null, 2), 'utf8').toString('base64')
  } catch {
    return null
  }
}

export function resolveAuthFilePath(fsEnv: FsEnv, customAuthPath?: string): {
  authFilePath: string
  exists: boolean
  candidatePaths: string[]
} {
  const candidatePaths = getCandidateAuthPaths(fsEnv, customAuthPath)
  for (const candidate of candidatePaths) {
    try {
      if (fs.statSync(candidate).isFile()) {
        return { authFilePath: candidate, exists: true, candidatePaths }
      }
    } catch {
      // keep checking next candidate
    }
  }
  return {
    authFilePath: candidatePaths[0] ?? path.join(fsEnv.homeDir, '.config', 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop.info'),
    exists: false,
    candidatePaths
  }
}

export function resolveBinaryPath(fsEnv: FsEnv, customBinaryPath?: string): {
  binaryPath: string | null
  installed: boolean
} {
  const custom = customBinaryPath ? expandHome(customBinaryPath, fsEnv.homeDir) : ''
  const candidates: string[] = []
  if (custom) candidates.push(custom)

  const { platform, homeDir, env } = fsEnv
  if (platform === 'linux') {
    candidates.push(
      '/opt/WorkBuddy/workbuddy',
      '/usr/bin/workbuddy',
      '/usr/local/bin/workbuddy',
      path.join(homeDir, '.local', 'bin', 'workbuddy')
    )
  } else if (platform === 'darwin') {
    candidates.push(
      '/Applications/WorkBuddy.app/Contents/MacOS/WorkBuddy',
      '/Applications/WorkBuddy AI.app/Contents/MacOS/WorkBuddy'
    )
  } else if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local')
    candidates.push(
      path.join(localAppData, 'Programs', 'WorkBuddy', 'WorkBuddy.exe'),
      'C:\\Program Files\\WorkBuddy\\WorkBuddy.exe'
    )
  }

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        return { binaryPath: candidate, installed: true }
      }
    } catch {
      // ignore
    }
  }
  return { binaryPath: candidates[0] ?? null, installed: false }
}

export function resolveProfilesRoot(fsEnv: FsEnv, customProfilesDir?: string): string {
  const custom = customProfilesDir ? expandHome(customProfilesDir, fsEnv.homeDir) : ''
  if (custom) return custom
  if (fsEnv.platform === 'linux') {
    const xdgConfig = fsEnv.env.XDG_CONFIG_HOME
      ? expandHome(fsEnv.env.XDG_CONFIG_HOME, fsEnv.homeDir)
      : path.join(fsEnv.homeDir, '.config')
    return path.join(xdgConfig, 'orca-workbuddy-profiles')
  }
  if (fsEnv.platform === 'darwin') {
    return path.join(fsEnv.homeDir, 'Library', 'Application Support', 'orca-workbuddy-profiles')
  }
  const appData = fsEnv.env.APPDATA || path.join(fsEnv.homeDir, 'AppData', 'Roaming')
  return path.join(appData, 'orca-workbuddy-profiles')
}

export function sha256Buffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value === 'string') {
    const s = value.trim()
    return s.length > 0 ? s : null
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value)
  }
  return null
}

function asTimestampMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? value * 1000 : value
  }
  if (typeof value === 'string' && value.trim()) {
    const num = Number(value)
    if (Number.isFinite(num) && num > 0) {
      return num < 1e12 ? num * 1000 : num
    }
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

function isEncryptedEnvelope(value: unknown, depth = 0): boolean {
  if (depth > 3 || !value || typeof value !== 'object') return false
  if (Array.isArray(value)) {
    return value.some((item) => isEncryptedEnvelope(item, depth + 1))
  }
  const rec = value as Record<string, unknown>
  if ('$wbEncrypted' in rec || ('envelope' in rec && typeof rec.envelope === 'string')) {
    return true
  }
  for (const child of Object.values(rec)) {
    if (isEncryptedEnvelope(child, depth + 1)) return true
  }
  return false
}

function pickString(records: Record<string, unknown>[], keys: string[]): string | null {
  for (const rec of records) {
    for (const key of keys) {
      const val = asNonEmptyString(rec[key])
      if (val && !val.startsWith('{"$wbEncrypted"')) return val
    }
  }
  return null
}

function pickTimestamp(records: Record<string, unknown>[], keys: string[]): number | null {
  for (const rec of records) {
    for (const key of keys) {
      const val = asTimestampMs(rec[key])
      if (val !== null) return val
    }
  }
  return null
}

/**
 * Best-effort parser for WorkBuddy's `workbuddy-desktop.info` JSON.
 * Handles both plaintext JSON (legacy/CLI) and AES-256-GCM `$wbEncrypted` envelopes
 * without ever failing on unknown shapes.
 */
export function parseWorkBuddyAuthBuffer(buf: Buffer): ParsedAuthMeta {
  const empty: ParsedAuthMeta = {
    uid: null,
    nickname: null,
    email: null,
    phone: null,
    enterprise: null,
    endpoint: null,
    encrypted: false,
    expiresAt: null
  }

  const text = buf.toString('utf8').trim()
  if (!text) return empty

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ...empty, encrypted: true }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return empty
  }

  const root = parsed as Record<string, unknown>
  const encrypted = isEncryptedEnvelope(root)
  const records: Record<string, unknown>[] = []

  const maybePush = (v: unknown) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      records.push(v as Record<string, unknown>)
    }
  }

  maybePush(root.account)
  maybePush(root.auth)
  maybePush(root.currentAccount)
  maybePush(root.user)
  maybePush(root.userInfo)
  if (Array.isArray(root.allAccounts) && root.allAccounts.length > 0) {
    maybePush(root.allAccounts[0])
  } else if (root.allAccounts && typeof root.allAccounts === 'object') {
    for (const item of Object.values(root.allAccounts as Record<string, unknown>)) {
      maybePush(item)
    }
  }
  if (root.account && typeof root.account === 'object' && !Array.isArray(root.account)) {
    const acc = root.account as Record<string, unknown>
    maybePush(acc.user)
    maybePush(acc.userInfo)
    maybePush(acc.profile)
    maybePush(acc.token)
  }
  maybePush(root)

  return {
    uid: pickString(records, ['uid', 'userId', 'user_id', 'uin', 'id', 'sub']),
    nickname: pickString(records, ['nickname', 'nickName', 'displayName', 'username', 'userName', 'name']),
    email: pickString(records, ['email', 'mail']),
    phone: pickString(records, ['phone', 'phoneNumber', 'phoneMask', 'phone_mask', 'mobile']),
    enterprise: pickString(records, ['enterpriseName', 'enterprise', 'orgName', 'tenantName', 'company']),
    endpoint: pickString(records, ['endpoint', 'domain', 'baseUrl', 'host']),
    encrypted,
    expiresAt: pickTimestamp(records, ['expiresAt', 'expires_at', 'expireTime', 'tokenExpiresAt'])
  }
}

export function deriveDefaultLabel(meta: ParsedAuthMeta | null, existingCount: number): string {
  if (meta) {
    if (meta.nickname && meta.phone) return `${meta.nickname} (${meta.phone})`
    if (meta.nickname) return meta.nickname
    if (meta.email) return meta.email
    if (meta.phone) return meta.phone
    if (meta.uid) return `UID ${meta.uid.slice(0, 10)}`
  }
  return `WorkBuddy 账号 #${existingCount + 1}`
}

/**
 * Best-effort extraction of a plaintext accessToken from an unencrypted WorkBuddy / CodeBuddy
 * auth file. Returns null when the file uses `$wbEncrypted` envelopes.
 */
export function extractPlaintextAccessToken(buf: Buffer): string | null {
  try {
    const parsed = JSON.parse(buf.toString('utf8').trim()) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const root = parsed as Record<string, unknown>
    const records: Record<string, unknown>[] = []
    const maybePush = (v: unknown) => {
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        records.push(v as Record<string, unknown>)
      }
    }
    maybePush(root.auth)
    maybePush(root.account)
    maybePush(root.currentAccount)
    if (root.account && typeof root.account === 'object' && !Array.isArray(root.account)) {
      const acc = root.account as Record<string, unknown>
      maybePush(acc.auth)
      maybePush(acc.token)
    }
    maybePush(root)
    const token = pickString(records, ['accessToken', 'access_token', 'token'])
    if (!token || token.length < 16) return null
    return token
  } catch {
    return null
  }
}

export function readAuthFileSnapshot(authFilePath: string): {
  exists: boolean
  rawBase64: string | null
  contentHash: string | null
  meta: ParsedAuthMeta | null
  plaintextAccessToken: string | null
} {
  try {
    const buf = fs.readFileSync(authFilePath)
    return {
      exists: true,
      rawBase64: buf.toString('base64'),
      contentHash: sha256Buffer(buf),
      meta: parseWorkBuddyAuthBuffer(buf),
      plaintextAccessToken: extractPlaintextAccessToken(buf)
    }
  } catch {
    return {
      exists: false,
      rawBase64: null,
      contentHash: null,
      meta: null,
      plaintextAccessToken: null
    }
  }
}

/**
 * Atomically writes the auth file with 0o600 permissions, keeping a `.orca-bak` safety copy
 * of the previous file. Never touches `workbuddy.db` or any chat history database.
 */
export function writeAuthFileAtomically(
  authFilePath: string,
  rawBase64: string
): { backupPath: string | null } {
  const dir = path.dirname(authFilePath)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })

  let backupPath: string | null = null
  if (fs.existsSync(authFilePath)) {
    backupPath = `${authFilePath}.orca-bak`
    fs.copyFileSync(authFilePath, backupPath)
    try {
      fs.chmodSync(backupPath, 0o600)
    } catch {
      // ignore chmod failures on Windows
    }
  }

  const tmpPath = `${authFilePath}.orca-tmp-${randomUUID()}`
  const payload = Buffer.from(rawBase64, 'base64')
  fs.writeFileSync(tmpPath, payload, { mode: 0o600 })
  fs.renameSync(tmpPath, authFilePath)
  try {
    fs.chmodSync(authFilePath, 0o600)
  } catch {
    // ignore on platforms without POSIX chmod
  }
  try {
    if (fs.existsSync(`${authFilePath}.logged-out`)) {
      fs.unlinkSync(`${authFilePath}.logged-out`)
    }
  } catch {
    // ignore
  }
  return { backupPath }
}

/**
 * Keeps ~/.codebuddy/settings.json (`endpoint` and `env.CODEBUDDY_INTERNET_ENVIRONMENT`)
 * aligned with the active account site so CodeBuddy CLI (and Orca native CodeBuddy Chat)
 * cleanly routes international accounts to https://www.codebuddy.ai (external) and domestic
 * accounts to https://copilot.tencent.com (internal) without 401 endpoint mismatches.
 */
export function syncCodeBuddyCliEndpoint(env: FsEnv, site: 'cn' | 'intl'): void {
  const settingsPath = path.join(env.homeDir, '.codebuddy', 'settings.json')
  let obj: Record<string, unknown> = {}
  if (fs.existsSync(settingsPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>
      } else {
        return
      }
    } catch {
      // Do not clobber a corrupted/custom user settings file.
      return
    }
  } else if (site === 'cn') {
    return
  }

  const prevEndpoint = typeof obj.endpoint === 'string' ? obj.endpoint.trim() : ''
  const rawEnv =
    obj.env && typeof obj.env === 'object' && !Array.isArray(obj.env)
      ? ({ ...(obj.env as Record<string, unknown>) } as Record<string, unknown>)
      : {}
  const prevNetEnv =
    typeof rawEnv.CODEBUDDY_INTERNET_ENVIRONMENT === 'string'
      ? rawEnv.CODEBUDDY_INTERNET_ENVIRONMENT.trim()
      : ''

  let changed = false
  if (site === 'intl') {
    if (prevEndpoint !== 'https://www.codebuddy.ai') {
      obj.endpoint = 'https://www.codebuddy.ai'
      changed = true
    }
    if (prevNetEnv !== 'external') {
      rawEnv.CODEBUDDY_INTERNET_ENVIRONMENT = 'external'
      obj.env = rawEnv
      changed = true
    }
  } else {
    if (prevEndpoint && /codebuddy\.ai|workbuddy\.ai/i.test(prevEndpoint)) {
      delete obj.endpoint
      changed = true
    }
    if (prevNetEnv !== 'internal') {
      rawEnv.CODEBUDDY_INTERNET_ENVIRONMENT = 'internal'
      obj.env = rawEnv
      changed = true
    }
  }

  if (!changed) return
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true })
  const tmpPath = `${settingsPath}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmpPath, `${JSON.stringify(obj, null, 2)}\n`, 'utf8')
  fs.renameSync(tmpPath, settingsPath)
}

/**
 * Backs up and removes only the current auth file so WorkBuddy opens to its login screen
 * for adding another account. Saved snapshots and chat DB remain untouched.
 */
export function clearAuthFileWithBackup(authFilePath: string): { backupPath: string | null } {
  if (!fs.existsSync(authFilePath)) {
    return { backupPath: null }
  }
  const backupPath = `${authFilePath}.orca-bak`
  fs.copyFileSync(authFilePath, backupPath)
  try {
    fs.chmodSync(backupPath, 0o600)
  } catch {
    // ignore
  }
  fs.unlinkSync(authFilePath)
  return { backupPath }
}

export function localSecretFilePath(profilesRoot: string, key: string): string {
  const safeKey = key.replace(/[^a-zA-Z0-9_.-]/g, '_')
  return path.join(profilesRoot, '.snapshots', `${safeKey}.sec`)
}

export function writeLocalFallbackSecret(profilesRoot: string, key: string, value: string): void {
  const file = localSecretFilePath(profilesRoot, key)
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  fs.writeFileSync(file, value, { encoding: 'utf8', mode: 0o600 })
  try {
    fs.chmodSync(file, 0o600)
  } catch {
    // ignore
  }
}

export function readLocalFallbackSecret(profilesRoot: string, key: string): string | null {
  try {
    return fs.readFileSync(localSecretFilePath(profilesRoot, key), 'utf8').trim() || null
  } catch {
    return null
  }
}

export function deleteLocalFallbackSecret(profilesRoot: string, key: string): void {
  try {
    fs.unlinkSync(localSecretFilePath(profilesRoot, key))
  } catch {
    // ignore if absent
  }
}

export function localSnapshotFilePath(profilesRoot: string, accountId: string): string {
  const safeId = accountId.replace(/[^a-zA-Z0-9_-]/g, '_')
  return path.join(profilesRoot, '.snapshots', `${safeId}.b64`)
}

export function writeLocalFallbackSnapshot(profilesRoot: string, accountId: string, rawBase64: string): void {
  const file = localSnapshotFilePath(profilesRoot, accountId)
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  fs.writeFileSync(file, rawBase64, { encoding: 'utf8', mode: 0o600 })
  try {
    fs.chmodSync(file, 0o600)
  } catch {
    // ignore
  }
}

export function readLocalFallbackSnapshot(profilesRoot: string, accountId: string): string | null {
  try {
    return fs.readFileSync(localSnapshotFilePath(profilesRoot, accountId), 'utf8').trim() || null
  } catch {
    return null
  }
}

export function deleteLocalFallbackSnapshot(profilesRoot: string, accountId: string): void {
  try {
    fs.unlinkSync(localSnapshotFilePath(profilesRoot, accountId))
  } catch {
    // ignore if absent
  }
}

export function isWorkBuddyRunningDefault(fsEnv: FsEnv, binaryPath: string | null): boolean {
  if (fsEnv.isProcessRunning) return fsEnv.isProcessRunning(binaryPath)
  try {
    if (fsEnv.platform === 'linux' || fsEnv.platform === 'darwin') {
      const out = execFileSync('pgrep', ['-f', '/WorkBuddy/workbuddy|WorkBuddy\\.app/Contents/MacOS/WorkBuddy'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore']
      }).trim()
      return out.length > 0
    }
    if (fsEnv.platform === 'win32') {
      const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq WorkBuddy.exe'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore']
      })
      return out.toLowerCase().includes('workbuddy.exe')
    }
  } catch {
    return false
  }
  return false
}

export function stopWorkBuddyDefault(fsEnv: FsEnv, binaryPath: string | null): void {
  if (fsEnv.stopRunningProcess) {
    fsEnv.stopRunningProcess(binaryPath)
    return
  }
  try {
    if (fsEnv.platform === 'linux' || fsEnv.platform === 'darwin') {
      execFileSync('pkill', ['-TERM', '-f', '/WorkBuddy/workbuddy|WorkBuddy\\.app/Contents/MacOS/WorkBuddy'], {
        stdio: 'ignore'
      })
    } else if (fsEnv.platform === 'win32') {
      execFileSync('taskkill', ['/IM', 'WorkBuddy.exe', '/F'], { stdio: 'ignore' })
    }
  } catch {
    // process may already be stopped
  }
}

export function launchWorkBuddyDefault(
  fsEnv: FsEnv,
  binaryPath: string,
  args: string[] = [],
  extraEnv?: Record<string, string>
): void {
  if (fsEnv.launchProcess) {
    fsEnv.launchProcess(binaryPath, args, extraEnv)
    return
  }
  const child = spawn(binaryPath, args, {
    detached: true,
    stdio: 'ignore',
    env: { ...fsEnv.env, ...extraEnv }
  })
  child.unref()
}

export function inspectIsolatedProfileAuth(
  fsEnv: FsEnv,
  xdgConfigDir: string
): { hasAuthFile: boolean; detectedMeta: ParsedAuthMeta | null } {
  const profileDir = path.dirname(xdgConfigDir)
  const xdgDataDir = path.join(profileDir, 'xdg-data')
  const candidates = [
    path.join(xdgDataDir, 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop.info'),
    path.join(xdgDataDir, 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop-ai.info'),
    path.join(xdgConfigDir, 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop.info'),
    path.join(xdgConfigDir, 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop-ai.info')
  ]
  for (const candidate of candidates) {
    const snap = readAuthFileSnapshot(candidate)
    if (snap.exists) {
      return { hasAuthFile: true, detectedMeta: snap.meta }
    }
  }
  return { hasAuthFile: false, detectedMeta: null }
}

export function detectCurrentLogin(
  fsEnv: FsEnv,
  options: {
    customAuthPath?: string
    customBinaryPath?: string
    accounts: { id: string; label: string; contentHash: string; uid: string | null }[]
  }
): CurrentLoginState {
  const auth = resolveAuthFilePath(fsEnv, options.customAuthPath)
  const bin = resolveBinaryPath(fsEnv, options.customBinaryPath)
  const cli = resolveCodeBuddyCliPath(fsEnv)
  const snap = auth.exists ? readAuthFileSnapshot(auth.authFilePath) : { exists: false, contentHash: null, meta: null }

  let matched = snap.contentHash
    ? options.accounts.find((a) => a.contentHash === snap.contentHash) ?? null
    : null
  if (!matched && snap.meta?.uid) {
    matched = options.accounts.find((a) => a.uid && a.uid === snap.meta?.uid) ?? null
  }

  return {
    found: snap.exists,
    authFilePath: auth.authFilePath,
    authSourceKind: inferAuthSourceKind(auth.authFilePath),
    candidatePaths: auth.candidatePaths,
    cliInstalled: cli.installed,
    cliPath: cli.cliPath,
    binaryPath: bin.binaryPath,
    binaryInstalled: bin.installed,
    running: isWorkBuddyRunningDefault(fsEnv, bin.binaryPath),
    contentHash: snap.contentHash,
    meta: snap.meta,
    matchedAccountId: matched?.id ?? null,
    matchedAccountLabel: matched?.label ?? null
  }
}

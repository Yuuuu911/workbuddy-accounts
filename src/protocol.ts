// Shared panel <-> worker contract for WorkBuddy Accounts.

export type SnapshotStorageKind = 'orca-secrets' | 'local-file-0600'
export type WorkBuddySite = 'cn' | 'intl'
export type SwitchStrategy = 'expiring-soonest' | 'highest-balance'
export type AuthSourceKind = 'codebuddy-cli' | 'workbuddy-desktop'

export interface ParsedAuthMeta {
  uid: string | null
  nickname: string | null
  email: string | null
  phone: string | null
  enterprise: string | null
  endpoint: string | null
  encrypted: boolean
  expiresAt: number | null
}

export interface CreditPackageItem {
  packageCode: string
  packageName: string
  remain: number
  total: number
  expiresAt: number | null
  expiringSoon: boolean
}

export interface AccountCreditsInfo {
  status: 'ok' | 'no-token' | 'auth-expired' | 'error'
  site: WorkBuddySite
  remainingCredits: number | null
  totalCredits: number | null
  nearestExpiryAt: number | null
  nearestExpiryCredits: number | null
  nearestPackageName: string | null
  packages: CreditPackageItem[]
  fetchedAt: number
  error: string | null
}

export interface SmartSwitchRecommendation {
  targetAccountId: string
  targetLabel: string
  urgency: 'exhausted' | 'expiring-soon' | 'better-match'
  reason: string
}

export interface SnapshotAccount {
  id: string
  label: string
  note: string
  uid: string | null
  nickname: string | null
  email: string | null
  phone: string | null
  enterprise: string | null
  site: WorkBuddySite
  hasQueryToken: boolean
  encrypted: boolean
  authFilePath: string
  contentHash: string
  storageKind: SnapshotStorageKind
  capturedAt: number
  updatedAt: number
  lastUsedAt: number | null
  lastCheckinDate?: string | null
  lastCheckinStreak?: number | null
  credits: AccountCreditsInfo | null
}

export interface IsolatedProfile {
  id: string
  label: string
  note: string
  profileDir: string
  userDataDir: string
  xdgConfigDir: string
  hasAuthFile: boolean
  detectedMeta: ParsedAuthMeta | null
  createdAt: number
  lastLaunchedAt: number | null
}

export interface CurrentLoginState {
  found: boolean
  authFilePath: string
  authSourceKind: AuthSourceKind
  candidatePaths: string[]
  cliInstalled: boolean
  cliPath: string | null
  binaryPath: string | null
  binaryInstalled: boolean
  running: boolean
  contentHash: string | null
  meta: ParsedAuthMeta | null
  matchedAccountId: string | null
  matchedAccountLabel: string | null
}

export interface PendingOAuthSession {
  state: string
  site: WorkBuddySite
  authUrl: string
  targetAccountId: string | null
  targetLabel: string | null
  startedAt: number
}

export interface WorkBuddyStateSnapshot {
  current: CurrentLoginState
  accounts: SnapshotAccount[]
  activeAccountId: string | null
  recommendation: SmartSwitchRecommendation | null
  pendingOAuth: PendingOAuthSession | null
  profiles: IsolatedProfile[]
  profilesRoot: string
  secretProtection: 'os-keyring' | 'unavailable'
  autoRestartOnSwitch: boolean
  syncWorkBuddyDesktop: boolean
  switchStrategy: SwitchStrategy
  lowBalanceThreshold: number
  autoSwitchOnLowOrExpired: boolean
  creditsRefreshMinutes: number
  refreshedAt: number
}

export interface ActionResult {
  state: WorkBuddyStateSnapshot
  message: string
}

declare module 'orca' {
  interface PluginRequests {
    'wb.state': { output: WorkBuddyStateSnapshot }
    'wb.capture': {
      input?: { label?: string; note?: string; forceNew?: boolean; site?: WorkBuddySite }
      output: ActionResult & { account: SnapshotAccount; updatedExisting: boolean }
    }
    'wb.switch': {
      input: { accountId: string; restart?: boolean }
      output: ActionResult & { restarted: boolean; backupPath: string | null }
    }
    'wb.smartSwitch': {
      input?: { restart?: boolean }
      output: ActionResult & { switchedToId: string | null; restarted: boolean }
    }
    'wb.credits.refresh': {
      input?: { accountId?: string }
      output: ActionResult & { autoSwitchedToLabel: string | null }
    }
    'wb.checkin': {
      input: { accountId: string }
      output: ActionResult & {
        status: 'checked_in' | 'already_checked_in' | 'inactive'
        credit: number
        streakDays: number
      }
    }
    'wb.token.set': {
      input: { accountId: string; token: string; site?: WorkBuddySite }
      output: ActionResult
    }
    'wb.oauth.start': {
      input?: { accountId?: string; site?: WorkBuddySite }
      output: ActionResult & { authUrl: string; stateId: string; site: WorkBuddySite }
    }
    'wb.oauth.cancel': {
      output: ActionResult
    }
    'wb.rename': {
      input: { accountId: string; label: string; note?: string }
      output: ActionResult
    }
    'wb.delete': {
      input: { accountId: string }
      output: ActionResult
    }
    'wb.launch': {
      input?: { restart?: boolean }
      output: ActionResult
    }
    'wb.prepareNewLogin': {
      input?: { launchAfter?: boolean }
      output: ActionResult & { backupPath: string | null }
    }
    'wb.profile.create': {
      input: { label: string; note?: string; launchNow?: boolean }
      output: ActionResult & { profile: IsolatedProfile }
    }
    'wb.profile.launch': {
      input: { profileId: string }
      output: ActionResult
    }
    'wb.profile.delete': {
      input: { profileId: string; removeFiles?: boolean }
      output: ActionResult
    }
    'wb.settings.update': {
      input: {
        authFilePath?: string
        syncWorkBuddyDesktop?: boolean
        binaryPath?: string
        autoRestartOnSwitch?: boolean
        switchStrategy?: SwitchStrategy
        lowBalanceThreshold?: number
        autoSwitchOnLowOrExpired?: boolean
        creditsRefreshMinutes?: number
        profilesDir?: string
      }
      output: ActionResult
    }
  }

  interface PluginPanelEvents {
    'wb.state.changed': WorkBuddyStateSnapshot
  }
}

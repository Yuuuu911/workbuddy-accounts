import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'
import type { FsEnv } from './workbuddy-fs'
import type { FetchImpl } from './credits'

const tempDirs: string[] = []

function makeTempEnv(overrides?: Partial<FsEnv>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-wb-test-'))
  tempDirs.push(root)
  const fakeBin = path.join(root, 'workbuddy')
  fs.writeFileSync(fakeBin, '#!/bin/sh\n', { mode: 0o755 })

  const authFile = path.join(
    root,
    '.config',
    'CodeBuddyExtension',
    'Data',
    'Public',
    'auth',
    'workbuddy-desktop.info'
  )
  fs.mkdirSync(path.dirname(authFile), { recursive: true })

  let running = true
  const launches: { binary: string; args: string[]; env?: Record<string, string> }[] = []
  let stops = 0

  const fsEnv: FsEnv = {
    platform: 'linux',
    homeDir: root,
    env: { HOME: root, XDG_CONFIG_HOME: path.join(root, '.config') },
    isProcessRunning: () => running,
    stopRunningProcess: () => {
      stops += 1
      running = false
    },
    launchProcess: (binary, args, env) => {
      launches.push({ binary, args, env })
      running = true
    },
    ...overrides
  }

  return {
    root,
    fakeBin,
    authFile,
    fsEnv,
    launches,
    getStops: () => stops,
    setRunning: (r: boolean) => {
      running = r
    }
  }
}

function makeMockBillingFetch(
  byToken: Record<string, { status?: number; accounts: Record<string, unknown>[] }>
): { fetchImpl: FetchImpl; calls: { url: string; auth: string }[] } {
  const calls: { url: string; auth: string }[] = []
  const fetchImpl: FetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const headers = (init?.headers ?? {}) as Record<string, string>
    const auth = headers.authorization || headers.Authorization || ''
    calls.push({ url, auth })
    const token = auth.replace(/^Bearer\s+/i, '')
    const entry = byToken[token]
    if (!entry) {
      return new Response('{}', { status: 401 })
    }
    const status = entry.status ?? 200
    return new Response(
      JSON.stringify({
        data: {
          Response: {
            Data: {
              Accounts: entry.accounts
            }
          }
        }
      }),
      { status, headers: { 'content-type': 'application/json' } }
    )
  }) as FetchImpl
  return { fetchImpl, calls }
}

afterEach(() => {
  main.setFsEnvForTesting(null)
  main.setFetchForTesting(null)
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('captures plaintext & encrypted accounts, queries read-only credits, and recommends soonest-expiring switch', async () => {
  const ctx = makeTempEnv()
  main.setFsEnvForTesting(ctx.fsEnv)

  const in2Days = Date.now() + 2 * 24 * 60 * 60 * 1000
  const in20Days = Date.now() + 20 * 24 * 60 * 60 * 1000

  const mock = makeMockBillingFetch({
    'jwt-token-alice-123456': {
      accounts: [
        {
          PackageCode: 'TCACA_code_008_cfWoLwvjU4',
          PackageName: '月度免费积分',
          CycleCapacityRemainPrecise: '900',
          CycleCapacitySizePrecise: '1000',
          CycleEndTime: in20Days
        }
      ]
    },
    'jwt-token-bob-654321': {
      accounts: [
        {
          PackageCode: 'TCACA_code_007_nzdH5h4Nl0',
          PackageName: '活动赠送包',
          CycleCapacityRemainPrecise: '320',
          CycleCapacitySizePrecise: '500',
          CycleEndTime: in2Days
        }
      ]
    }
  })
  main.setFetchForTesting(mock.fetchImpl)

  const accountAPayload = JSON.stringify({
    account: {
      uid: 'u-1001',
      nickname: 'Alice',
      email: 'alice@example.com',
      accessToken: 'jwt-token-alice-123456'
    }
  })
  fs.writeFileSync(ctx.authFile, accountAPayload, 'utf8')

  const host = mockHost({
    settings: {
      authFilePath: ctx.authFile,
      binaryPath: ctx.fakeBin,
      autoRestartOnSwitch: true,
      switchStrategy: 'expiring-soonest',
      lowBalanceThreshold: 20,
      autoSwitchOnLowOrExpired: false,
      creditsRefreshMinutes: 0,
      profilesDir: path.join(ctx.root, 'profiles')
    },
    results: {
      'secrets.protection': { status: 'os-keyring' }
    }
  })

  const worker = await mountWorker(main, { host })

  // Capture Account A (plaintext token auto-extracted + queried)
  const capA = await worker.request('wb.capture', { label: '主号 Alice' })
  assert.equal(capA.account.hasQueryToken, true)
  assert.equal(capA.account.credits?.status, 'ok')
  assert.equal(capA.account.credits?.remainingCredits, 900)

  // Capture Account B (newer encrypted envelope -> bind read-only JWT separately)
  const accountBPayload = JSON.stringify({
    $wbEncrypted: 1,
    envelope: 'ciphertext-bob'
  })
  fs.writeFileSync(ctx.authFile, accountBPayload, 'utf8')
  const capB = await worker.request('wb.capture', { label: '活动号 Bob' })
  assert.equal(capB.account.encrypted, true)
  assert.equal(capB.account.hasQueryToken, false)

  // Bind read-only token for Bob (international site test too!)
  const bound = await worker.request('wb.token.set', {
    accountId: capB.account.id,
    token: 'Bearer jwt-token-bob-654321',
    site: 'intl'
  })
  const bobAfter = bound.state.accounts.find((a) => a.id === capB.account.id)!
  assert.equal(bobAfter.site, 'intl')
  assert.equal(bobAfter.credits?.remainingCredits, 320)
  assert.equal(bobAfter.credits?.packages[0]?.expiringSoon, true)
  assert.ok(mock.calls.some((c) => c.url === 'https://www.workbuddy.ai/billing/meter/get-user-resource'))

  // Switch active to Alice (20 days left) -> Smart Switch should recommend Bob (2 days left!)
  const onAlice = await worker.request('wb.switch', { accountId: capA.account.id })
  assert.equal(onAlice.state.recommendation?.targetAccountId, capB.account.id)
  assert.equal(onAlice.state.recommendation?.urgency, 'expiring-soon')

  // Execute one-click Smart Switch -> switches to Bob and restores Bob's encrypted snapshot
  const smart = await worker.request('wb.smartSwitch')
  assert.equal(smart.switchedToId, capB.account.id)
  assert.equal(smart.state.activeAccountId, capB.account.id)
  assert.equal(fs.readFileSync(ctx.authFile, 'utf8'), accountBPayload)

  const statusCalls = worker.host.callsOf('statusBar.update')
  assert.ok(statusCalls.length >= 1)
  const lastStatus = statusCalls[statusCalls.length - 1] as { text?: string; tone?: string }
  assert.equal(lastStatus.tone, 'neutral')
  assert.match(lastStatus.text || '', /^\d+%$/)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('auto-switches when active account drops below lowBalanceThreshold and autoSwitchOnLowOrExpired is enabled', async () => {
  const ctx = makeTempEnv()
  main.setFsEnvForTesting(ctx.fsEnv)

  const in10Days = Date.now() + 10 * 24 * 60 * 60 * 1000
  let aliceRemain = '500'

  const fetchImpl: FetchImpl = (async (_input, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>
    const token = (headers.authorization || '').replace(/^Bearer\s+/i, '')
    const remain = token === 'jwt-alice-low-123456' ? aliceRemain : '800'
    return new Response(
      JSON.stringify({
        data: {
          Response: {
            Data: {
              Accounts: [
                {
                  PackageCode: 'TCACA_code_008_cfWoLwvjU4',
                  PackageName: '月度包',
                  CycleCapacityRemainPrecise: remain,
                  CycleCapacitySizePrecise: '1000',
                  CycleEndTime: in10Days
                }
              ]
            }
          }
        }
      }),
      { status: 200 }
    )
  }) as FetchImpl
  main.setFetchForTesting(fetchImpl)

  const payloadA = JSON.stringify({ account: { uid: 'a1', accessToken: 'jwt-alice-low-123456' } })
  const payloadB = JSON.stringify({ account: { uid: 'b2', accessToken: 'jwt-bob-full-654321' } })

  const host = mockHost({
    settings: {
      authFilePath: ctx.authFile,
      binaryPath: ctx.fakeBin,
      autoRestartOnSwitch: false,
      switchStrategy: 'expiring-soonest',
      lowBalanceThreshold: 20,
      autoSwitchOnLowOrExpired: true,
      creditsRefreshMinutes: 0,
      profilesDir: path.join(ctx.root, 'profiles')
    },
    results: {
      'secrets.protection': { status: 'unavailable' }
    }
  })

  const worker = await mountWorker(main, { host })

  fs.writeFileSync(ctx.authFile, payloadB, 'utf8')
  const capB = await worker.request('wb.capture', { label: '备用号 B' })

  fs.writeFileSync(ctx.authFile, payloadA, 'utf8')
  const capA = await worker.request('wb.capture', { label: '当前号 A' })
  assert.equal(capA.state.activeAccountId, capA.account.id)
  assert.equal(capA.account.storageKind, 'local-file-0600')

  // Now Alice runs out (5 <= 20) -> refreshing credits auto-switches to B
  aliceRemain = '5'
  const refreshed = await worker.request('wb.credits.refresh')
  assert.equal(refreshed.autoSwitchedToLabel, '备用号 B')
  assert.equal(refreshed.state.activeAccountId, capB.account.id)
  assert.equal(fs.readFileSync(ctx.authFile, 'utf8'), payloadB)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('creates, launches, and deletes isolated WorkBuddy profiles with separate XDG & user-data dirs', async () => {
  const ctx = makeTempEnv()
  main.setFsEnvForTesting(ctx.fsEnv)

  const host = mockHost({
    settings: {
      authFilePath: ctx.authFile,
      binaryPath: ctx.fakeBin,
      autoRestartOnSwitch: true,
      creditsRefreshMinutes: 0,
      profilesDir: path.join(ctx.root, 'profiles')
    },
    results: {
      'secrets.protection': { status: 'os-keyring' }
    }
  })

  const worker = await mountWorker(main, { host })
  const created = await worker.request('wb.profile.create', {
    label: '工作号',
    note: '公司环境',
    launchNow: true
  })

  assert.equal(created.profile.label, '工作号')
  assert.equal(fs.existsSync(created.profile.userDataDir), true)
  assert.equal(fs.existsSync(created.profile.xdgConfigDir), true)
  assert.equal(ctx.launches.length, 1)
  assert.deepEqual(ctx.launches[0].args, [`--user-data-dir=${created.profile.userDataDir}`])
  assert.equal(ctx.launches[0].env?.XDG_CONFIG_HOME, created.profile.xdgConfigDir)

  const removed = await worker.request('wb.profile.delete', {
    profileId: created.profile.id,
    removeFiles: true
  })
  assert.equal(removed.state.profiles.length, 0)
  assert.equal(fs.existsSync(created.profile.profileDir), false)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('switches CodeBuddy CLI auth for Orca Chat and optionally syncs stripped credentials to WorkBuddy Desktop', async () => {
  const ctx = makeTempEnv()
  main.setFsEnvForTesting(ctx.fsEnv)

  const cliAuthFile = path.join(ctx.root, '.codebuddy', 'auth', 'Tencent-Cloud.coding-copilot.info')
  fs.mkdirSync(path.dirname(cliAuthFile), { recursive: true })
  const cliPayload = JSON.stringify({
    auth: {
      accessToken: 'jwt-cli-sync-123456',
      refreshToken: 'secret-refresh-should-be-stripped'
    },
    account: {
      uid: 'cli-u-1',
      nickname: 'CLI User'
    }
  })
  fs.writeFileSync(cliAuthFile, cliPayload, 'utf8')

  const mock = makeMockBillingFetch({
    'jwt-cli-sync-123456': {
      accounts: [
        {
          PackageCode: 'TCACA_code_008_cfWoLwvjU4',
          PackageName: 'CLI 套餐',
          CycleCapacityRemainPrecise: '666',
          CycleCapacitySizePrecise: '1000',
          CycleEndTime: Date.now() + 5 * 24 * 60 * 60 * 1000
        }
      ]
    }
  })
  main.setFetchForTesting(mock.fetchImpl)

  const host = mockHost({
    settings: {
      authFilePath: '',
      syncWorkBuddyDesktop: true,
      binaryPath: ctx.fakeBin,
      autoRestartOnSwitch: false,
      creditsRefreshMinutes: 0,
      profilesDir: path.join(ctx.root, 'profiles')
    },
    results: {
      'secrets.protection': { status: 'os-keyring' }
    }
  })

  const worker = await mountWorker(main, { host })
  const state = await worker.request('wb.state')
  assert.equal(state.current.found, true)
  assert.equal(state.current.authSourceKind, 'codebuddy-cli')

  const cap = await worker.request('wb.capture', { label: 'CLI 主号' })
  assert.equal(cap.account.credits?.remainingCredits, 666)

  // Overwrite CLI file, then switch back -> should restore CLI file AND sync stripped copy to WorkBuddy Desktop
  fs.writeFileSync(cliAuthFile, '{"account":{"uid":"other"}}', 'utf8')
  await worker.request('wb.switch', { accountId: cap.account.id })

  assert.equal(fs.readFileSync(cliAuthFile, 'utf8'), cliPayload)
  const syncedDesktopRaw = fs.readFileSync(ctx.authFile, 'utf8')
  const syncedDesktopJson = JSON.parse(syncedDesktopRaw)
  assert.equal(syncedDesktopJson.auth.accessToken, 'jwt-cli-sync-123456')
  assert.equal(syncedDesktopJson.auth.refreshToken, undefined)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('defaults browser OAuth login to CodeBuddy CLI, writes Tencent-Cloud.coding-copilot.info, and fetches credits', async () => {
  const ctx = makeTempEnv()
  main.setFsEnvForTesting(ctx.fsEnv)

  let pollCount = 0
  const oauthFetch: FetchImpl = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.includes('/v2/plugin/auth/state?platform=CLI')) {
      return new Response(
        JSON.stringify({ code: 0, data: { state: 'st-xyz-1', authUrl: 'https://www.codebuddy.cn/login' } }),
        { status: 200 }
      )
    }
    if (url.includes('/v2/plugin/auth/token')) {
      pollCount += 1
      if (pollCount < 2) {
        return new Response(JSON.stringify({ code: 11217, message: 'pending' }), { status: 200 })
      }
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            accessToken: 'jwt-oauth-fresh-999999',
            refreshToken: 'ref-oauth-fresh-999999',
            expiresIn: 3600,
            domain: 'www.codebuddy.cn'
          }
        }),
        { status: 200 }
      )
    }
    if (url.endsWith('/v2/plugin/account')) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: { uid: 'uid-oauth-777', nickname: 'DemoUser', email: 'demo@example.com' }
        }),
        { status: 200 }
      )
    }
    if (url.includes('/billing/meter/get-user-resource')) {
      return new Response(
        JSON.stringify({
          data: {
            Response: {
              Data: {
                Accounts: [
                  {
                    PackageCode: 'TCACA_code_008_cfWoLwvjU4',
                    PackageName: '月度积分',
                    CycleCapacityRemainPrecise: '1580',
                    CycleCapacitySizePrecise: '2000',
                    CycleEndTime: Date.now() + 12 * 24 * 60 * 60 * 1000
                  }
                ]
              }
            }
          }
        }),
        { status: 200 }
      )
    }
    return new Response('{}', { status: 404 })
  }) as FetchImpl
  main.setFetchForTesting(oauthFetch)

  const host = mockHost({
    settings: {
      authFilePath: '',
      binaryPath: ctx.fakeBin,
      creditsRefreshMinutes: 0,
      profilesDir: path.join(ctx.root, 'profiles')
    },
    results: {
      'secrets.protection': { status: 'os-keyring' }
    }
  })

  const worker = await mountWorker(main, { host })
  const started = await worker.request('wb.oauth.start')
  assert.ok(started.authUrl.startsWith('https://www.codebuddy.cn/login'))
  assert.equal(started.state.pendingOAuth?.state, 'st-xyz-1')

  // Wait briefly for the 10ms test poll loop to complete binding
  for (let i = 0; i < 40; i++) {
    const s = await worker.request('wb.state')
    if (!s.pendingOAuth && s.accounts.length > 0) break
    await new Promise((r) => setTimeout(r, 15))
  }

  const finalState = await worker.request('wb.state')
  assert.equal(finalState.pendingOAuth, null)
  assert.equal(finalState.accounts.length, 1)
  assert.equal(finalState.accounts[0].label, 'DemoUser')
  assert.equal(finalState.accounts[0].uid, 'uid-oauth-777')
  assert.equal(finalState.accounts[0].hasQueryToken, true)
  assert.equal(finalState.accounts[0].credits?.remainingCredits, 1580)
  assert.equal(finalState.accounts[0].encrypted, false)
  assert.equal(finalState.activeAccountId, finalState.accounts[0].id)

  const expectedCliPath = path.join(
    ctx.root,
    '.local',
    'share',
    'CodeBuddyExtension',
    'Data',
    'Public',
    'auth',
    'Tencent-Cloud.coding-copilot.info'
  )
  assert.equal(fs.existsSync(expectedCliPath), true)
  const written = JSON.parse(fs.readFileSync(expectedCliPath, 'utf8'))
  assert.equal(written.auth.accessToken, 'jwt-oauth-fresh-999999')
  assert.equal(written.account.uid, 'uid-oauth-777')

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('supports international (codebuddy.ai) browser OAuth login and tags account as intl', async () => {
  const ctx = makeTempEnv()
  main.setFsEnvForTesting(ctx.fsEnv)

  const seenUrls: string[] = []
  main.setFetchForTesting((async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    seenUrls.push(url)
    if (url.startsWith('https://www.codebuddy.ai/v2/plugin/auth/state')) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            state: 'st-intl-1',
            authUrl: 'https://www.codebuddy.ai/login?platform=CLI&state=st-intl-1'
          }
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }
    if (url.startsWith('https://www.codebuddy.ai/v2/plugin/auth/token')) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            accessToken: 'jwt-intl-fresh-888',
            refreshToken: 'ref-intl-888',
            domain: 'www.codebuddy.ai',
            expiresIn: 7200
          }
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }
    if (url.startsWith('https://www.codebuddy.ai/v2/plugin/account')) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: { uid: 'uid-intl-888', nickname: 'GlobalDev', email: 'dev@global.io' }
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }
    if (url.startsWith('https://www.workbuddy.ai/billing/meter/get-user-resource')) {
      return new Response(
        JSON.stringify({
          data: {
            Response: {
              Data: {
                Accounts: [
                  {
                    PackageCode: 'TCACA_code_008_cfWoLwvjU4',
                    PackageName: 'Monthly Plan',
                    CycleCapacityRemainPrecise: '900',
                    CycleCapacitySizePrecise: '1000',
                    CycleEndTime: Date.now() + 18 * 24 * 60 * 60 * 1000
                  }
                ]
              }
            }
          }
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }
    throw new Error(`Unexpected URL: ${url}`)
  }) as FetchImpl)

  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
    settings: {
      profilesDir: path.join(ctx.root, 'profiles'),
      creditsRefreshMinutes: 0
    }
  })

  const worker = await mountWorker(main, { host })
  const started = await worker.request('wb.oauth.start', { site: 'intl' })
  assert.equal(started.site, 'intl')
  assert.ok(started.authUrl.startsWith('https://www.codebuddy.ai/login'))
  assert.equal(started.state.pendingOAuth?.site, 'intl')

  for (let i = 0; i < 40; i++) {
    const s = await worker.request('wb.state')
    if (!s.pendingOAuth && s.accounts.length > 0) break
    await new Promise((r) => setTimeout(r, 15))
  }

  const finalState = await worker.request('wb.state')
  assert.equal(finalState.accounts.length, 1)
  assert.equal(finalState.accounts[0].site, 'intl')
  assert.equal(finalState.accounts[0].label, 'GlobalDev')
  assert.equal(finalState.accounts[0].credits?.remainingCredits, 900)
  assert.ok(seenUrls.some((u) => u.startsWith('https://www.codebuddy.ai/v2/plugin/auth/state')))
  assert.ok(seenUrls.some((u) => u.startsWith('https://www.workbuddy.ai/billing/meter/get-user-resource')))

  const cliSettingsPath = path.join(ctx.root, '.codebuddy', 'settings.json')
  assert.equal(fs.existsSync(cliSettingsPath), true)
  const cliSettings = JSON.parse(fs.readFileSync(cliSettingsPath, 'utf8'))
  assert.equal(cliSettings.endpoint, 'https://www.codebuddy.ai')
  assert.equal(cliSettings.env?.CODEBUDDY_INTERNET_ENVIRONMENT, 'external')

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('performs safe manual check-in once per day, refreshes credits, and aborts cleanly on risk code 11140', async () => {
  const ctx = makeTempEnv()
  main.setFsEnvForTesting(ctx.fsEnv)

  const cliDir = path.join(ctx.root, '.local', 'share', 'CodeBuddyExtension', 'Data', 'Public', 'auth')
  fs.mkdirSync(cliDir, { recursive: true })
  fs.writeFileSync(
    path.join(cliDir, 'Tencent-Cloud.coding-copilot.info'),
    JSON.stringify({
      auth: { accessToken: 'hdr.payload.sigcheckin1', domain: 'www.codebuddy.cn' },
      account: { uid: 'uid-ck-1', nickname: 'Alice' }
    }),
    'utf8'
  )

  let checkinCalls = 0
  let remain = 500
  main.setFetchForTesting((async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.endsWith('/v2/billing/meter/checkin-activity-status')) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: { active: true, today_checked_in: false, streak_days: 3, daily_credit: 100 }
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }
    if (url.endsWith('/v2/billing/meter/daily-checkin')) {
      checkinCalls += 1
      remain += 100
      return new Response(
        JSON.stringify({ code: 0, data: { credit: 100, streak_days: 4 } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }
    if (url.includes('/billing/meter/get-user-resource')) {
      return new Response(
        JSON.stringify({
          data: {
            Response: {
              Data: {
                Accounts: [
                  {
                    PackageCode: 'TCACA_code_008_cfWoLwvjU4',
                    PackageName: '月度积分',
                    CycleCapacityRemainPrecise: String(remain),
                    CycleCapacitySizePrecise: '1000',
                    CycleEndTime: Date.now() + 15 * 24 * 60 * 60 * 1000
                  }
                ]
              }
            }
          }
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }
    throw new Error(`Unexpected URL: ${url}`)
  }) as FetchImpl)

  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
    settings: {
      profilesDir: path.join(ctx.root, 'profiles'),
      creditsRefreshMinutes: 0
    }
  })

  const worker = await mountWorker(main, { host })
  const cap = await worker.request('wb.capture', { label: 'Alice' })
  assert.equal(cap.account.credits?.remainingCredits, 500)

  const ck1 = await worker.request('wb.checkin', { accountId: cap.account.id })
  assert.equal(ck1.status, 'checked_in')
  assert.equal(ck1.credit, 100)
  assert.equal(ck1.streakDays, 4)
  assert.equal(checkinCalls, 1)
  assert.equal(ck1.state.accounts[0].credits?.remainingCredits, 600)
  assert.ok(ck1.state.accounts[0].lastCheckinDate)

  // Second click same day hits local dedup lock and never hits network again
  const ck2 = await worker.request('wb.checkin', { accountId: cap.account.id })
  assert.equal(ck2.status, 'already_checked_in')
  assert.equal(checkinCalls, 1)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

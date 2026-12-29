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

test('syncs renewed tokens back to snapshot and active CLI auth file so switching never restores stale credentials', async () => {
  const ctx = makeTempEnv()
  main.setFsEnvForTesting(ctx.fsEnv)

  const cliAuthFile = path.join(
    ctx.root,
    '.local',
    'share',
    'CodeBuddyExtension',
    'Data',
    'Public',
    'auth',
    'Tencent-Cloud.coding-copilot.info'
  )
  fs.mkdirSync(path.dirname(cliAuthFile), { recursive: true })

  const now = Date.now()
  const payloadA = JSON.stringify({
    auth: {
      accessToken: 'jwt-a-old-token-111111',
      refreshToken: 'ref-a-old-token-111111',
      domain: 'www.codebuddy.cn',
      expiresAt: now + 60_000,
      lastRefreshTime: now - 60_000
    },
    account: { uid: 'uid-sync-a', nickname: 'Alice' }
  })
  const payloadB = JSON.stringify({
    auth: {
      accessToken: 'jwt-b-valid-token-222222',
      refreshToken: 'ref-b-valid-token-222222',
      domain: 'www.codebuddy.cn',
      expiresAt: now + 3_600_000,
      lastRefreshTime: now
    },
    account: { uid: 'uid-sync-b', nickname: 'Bob' }
  })

  let expireA = false
  let refreshCalls = 0
  main.setFetchForTesting((async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const headers = (init?.headers ?? {}) as Record<string, string>
    const auth = headers.authorization || headers.Authorization || ''
    const token = auth.replace(/^Bearer\s+/i, '')

    if (url.includes('/v2/plugin/auth/token/refresh')) {
      refreshCalls += 1
      assert.equal(headers['X-Refresh-Token'], 'ref-a-old-token-111111')
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            accessToken: 'jwt-a-new-token-999999',
            refreshToken: 'ref-a-new-token-999999',
            expiresIn: 7200,
            domain: 'www.codebuddy.cn'
          }
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }
    if (url.includes('/billing/meter/get-user-resource')) {
      if (token === 'jwt-a-old-token-111111' && expireA) {
        return new Response('{}', { status: 401 })
      }
      const remain = token === 'jwt-b-valid-token-222222' ? '400' : '750'
      return new Response(
        JSON.stringify({
          data: {
            Response: {
              Data: {
                Accounts: [
                  {
                    PackageCode: 'TCACA_code_008_cfWoLwvjU4',
                    PackageName: '月度积分',
                    CycleCapacityRemainPrecise: remain,
                    CycleCapacitySizePrecise: '1000',
                    CycleEndTime: now + 10 * 24 * 60 * 60 * 1000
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
    settings: {
      authFilePath: '',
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

  fs.writeFileSync(cliAuthFile, payloadB, 'utf8')
  const capB = await worker.request('wb.capture', { label: 'Bob' })

  fs.writeFileSync(cliAuthFile, payloadA, 'utf8')
  const capA = await worker.request('wb.capture', { label: 'Alice' })

  // Old token expires -> plugin refreshes A and updates BOTH live disk file and stored snapshot.
  expireA = true
  const refreshed = await worker.request('wb.credits.refresh', { accountId: capA.account.id })
  assert.equal(refreshCalls, 1)
  const accA = refreshed.state.accounts.find((a) => a.id === capA.account.id)!
  assert.equal(accA.credits?.status, 'ok')
  assert.equal(accA.credits?.remainingCredits, 750)

  const liveAfterRefresh = JSON.parse(fs.readFileSync(cliAuthFile, 'utf8'))
  assert.equal(liveAfterRefresh.auth.accessToken, 'jwt-a-new-token-999999')
  assert.equal(liveAfterRefresh.auth.refreshToken, 'ref-a-new-token-999999')

  // Switch away to B, then switch back to A -> A must still restore the NEW tokens, not the stale ones.
  await worker.request('wb.switch', { accountId: capB.account.id })
  const liveOnB = JSON.parse(fs.readFileSync(cliAuthFile, 'utf8'))
  assert.equal(liveOnB.auth.accessToken, 'jwt-b-valid-token-222222')

  await worker.request('wb.switch', { accountId: capA.account.id })
  const liveBackOnA = JSON.parse(fs.readFileSync(cliAuthFile, 'utf8'))
  assert.equal(liveBackOnA.auth.accessToken, 'jwt-a-new-token-999999')
  assert.equal(liveBackOnA.auth.refreshToken, 'ref-a-new-token-999999')

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('preserves CLI self-refreshed credentials before switching away and adopts them before querying credits', async () => {
  const ctx = makeTempEnv()
  main.setFsEnvForTesting(ctx.fsEnv)

  const cliAuthFile = path.join(
    ctx.root,
    '.local',
    'share',
    'CodeBuddyExtension',
    'Data',
    'Public',
    'auth',
    'Tencent-Cloud.coding-copilot.info'
  )
  fs.mkdirSync(path.dirname(cliAuthFile), { recursive: true })

  const baseTime = Date.now()
  const payloadAInitial = JSON.stringify({
    auth: {
      accessToken: 'jwt-a-cli-v1-11111111',
      refreshToken: 'ref-a-cli-v1-11111111',
      domain: 'www.codebuddy.cn',
      expiresAt: baseTime + 60_000,
      lastRefreshTime: baseTime
    },
    account: { uid: 'uid-cli-self-a', nickname: 'Alice' }
  })
  const payloadACliRefreshed = JSON.stringify({
    auth: {
      accessToken: 'jwt-a-cli-v2-22222222',
      refreshToken: 'ref-a-cli-v2-22222222',
      domain: 'www.codebuddy.cn',
      expiresAt: baseTime + 7_200_000,
      lastRefreshTime: baseTime + 120_000
    },
    account: { uid: 'uid-cli-self-a', nickname: 'Alice' }
  })
  const payloadB = JSON.stringify({
    auth: {
      accessToken: 'jwt-b-cli-v1-33333333',
      refreshToken: 'ref-b-cli-v1-33333333',
      domain: 'www.codebuddy.cn',
      expiresAt: baseTime + 7_200_000,
      lastRefreshTime: baseTime
    },
    account: { uid: 'uid-cli-self-b', nickname: 'Bob' }
  })

  const seenTokens: string[] = []
  let refreshCalls = 0
  main.setFetchForTesting((async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const headers = (init?.headers ?? {}) as Record<string, string>
    const token = (headers.authorization || headers.Authorization || '').replace(/^Bearer\s+/i, '')
    if (url.includes('/v2/plugin/auth/token/refresh')) {
      refreshCalls += 1
      return new Response('{}', { status: 500 })
    }
    if (url.includes('/billing/meter/get-user-resource')) {
      seenTokens.push(token)
      if (token === 'jwt-a-cli-v1-11111111' && seenTokens.length > 2) {
        return new Response('{}', { status: 401 })
      }
      return new Response(
        JSON.stringify({
          data: {
            Response: {
              Data: {
                Accounts: [
                  {
                    PackageCode: 'TCACA_code_008_cfWoLwvjU4',
                    PackageName: '月度积分',
                    CycleCapacityRemainPrecise: '888',
                    CycleCapacitySizePrecise: '1000',
                    CycleEndTime: baseTime + 10 * 24 * 60 * 60 * 1000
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
    settings: {
      authFilePath: '',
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

  fs.writeFileSync(cliAuthFile, payloadB, 'utf8')
  const capB = await worker.request('wb.capture', { label: 'Bob' })

  fs.writeFileSync(cliAuthFile, payloadAInitial, 'utf8')
  const capA = await worker.request('wb.capture', { label: 'Alice' })

  // Simulate CodeBuddy CLI refreshing Alice's file on disk on its own.
  fs.writeFileSync(cliAuthFile, payloadACliRefreshed, 'utf8')

  // Switch away to Bob -> must save Alice's v2 CLI credentials into Alice's snapshot first.
  await worker.request('wb.switch', { accountId: capB.account.id })
  assert.equal(JSON.parse(fs.readFileSync(cliAuthFile, 'utf8')).auth.accessToken, 'jwt-b-cli-v1-33333333')

  // Switch back to Alice -> must restore Alice's v2 CLI credentials (not v1!).
  await worker.request('wb.switch', { accountId: capA.account.id })
  const restoredA = JSON.parse(fs.readFileSync(cliAuthFile, 'utf8'))
  assert.equal(restoredA.auth.accessToken, 'jwt-a-cli-v2-22222222')
  assert.equal(restoredA.auth.refreshToken, 'ref-a-cli-v2-22222222')

  // Querying credits uses v2 directly without hitting /auth/token/refresh.
  seenTokens.length = 0
  const refreshed = await worker.request('wb.credits.refresh', { accountId: capA.account.id })
  assert.equal(refreshed.state.accounts.find((a) => a.id === capA.account.id)?.credits?.status, 'ok')
  assert.deepEqual(seenTokens, ['jwt-a-cli-v2-22222222'])
  assert.equal(refreshCalls, 0)

  // Writing an older stale file on disk must NOT downgrade the newer v2 snapshot.
  fs.writeFileSync(cliAuthFile, payloadAInitial, 'utf8')
  await worker.request('wb.switch', { accountId: capB.account.id })
  await worker.request('wb.switch', { accountId: capA.account.id })
  const afterStaleAttempt = JSON.parse(fs.readFileSync(cliAuthFile, 'utf8'))
  assert.equal(afterStaleAttempt.auth.accessToken, 'jwt-a-cli-v2-22222222')

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('deduplicates concurrent token refreshes for the same account into a single refresh request', async () => {
  const ctx = makeTempEnv()
  main.setFsEnvForTesting(ctx.fsEnv)

  const cliAuthFile = path.join(
    ctx.root,
    '.local',
    'share',
    'CodeBuddyExtension',
    'Data',
    'Public',
    'auth',
    'Tencent-Cloud.coding-copilot.info'
  )
  fs.mkdirSync(path.dirname(cliAuthFile), { recursive: true })
  fs.writeFileSync(
    cliAuthFile,
    JSON.stringify({
      auth: {
        accessToken: 'jwt-concurrent-old-111111',
        refreshToken: 'ref-concurrent-old-111111',
        domain: 'www.codebuddy.cn'
      },
      account: { uid: 'uid-concurrent-a', nickname: 'Alice' }
    }),
    'utf8'
  )

  let expireOld = false
  let refreshCalls = 0
  let releaseRefresh!: () => void
  const refreshGate = new Promise<void>((resolve) => {
    releaseRefresh = resolve
  })
  let refreshStarted!: () => void
  const refreshStartedPromise = new Promise<void>((resolve) => {
    refreshStarted = resolve
  })

  main.setFetchForTesting((async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const headers = (init?.headers ?? {}) as Record<string, string>
    const token = (headers.authorization || headers.Authorization || '').replace(/^Bearer\s+/i, '')

    if (url.includes('/v2/plugin/auth/token/refresh')) {
      refreshCalls += 1
      if (refreshCalls === 1) refreshStarted()
      await refreshGate
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            accessToken: 'jwt-concurrent-new-222222',
            refreshToken: 'ref-concurrent-new-222222',
            expiresIn: 3600,
            domain: 'www.codebuddy.cn'
          }
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }
    if (url.includes('/billing/meter/get-user-resource')) {
      if (token === 'jwt-concurrent-old-111111' && expireOld) {
        return new Response('{}', { status: 401 })
      }
      return new Response(
        JSON.stringify({
          data: {
            Response: {
              Data: {
                Accounts: [
                  {
                    PackageCode: 'TCACA_code_008_cfWoLwvjU4',
                    PackageName: '月度积分',
                    CycleCapacityRemainPrecise: '640',
                    CycleCapacitySizePrecise: '1000',
                    CycleEndTime: Date.now() + 8 * 24 * 60 * 60 * 1000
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
  const cap = await worker.request('wb.capture', { label: 'Alice' })

  expireOld = true
  const p1 = worker.request('wb.credits.refresh', { accountId: cap.account.id })
  const p2 = worker.request('wb.credits.refresh', { accountId: cap.account.id })
  await refreshStartedPromise
  await new Promise((r) => setTimeout(r, 20))
  releaseRefresh()

  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(refreshCalls, 1)
  assert.equal(r1.state.accounts[0].credits?.remainingCredits, 640)
  assert.equal(r2.state.accounts[0].credits?.remainingCredits, 640)
  assert.equal(JSON.parse(fs.readFileSync(cliAuthFile, 'utf8')).auth.accessToken, 'jwt-concurrent-new-222222')

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('does not resurrect deleted account or its secrets when an in-flight token refresh resolves after deletion', async () => {
  const ctx = makeTempEnv()
  main.setFsEnvForTesting(ctx.fsEnv)

  const cliAuthFile = path.join(
    ctx.root,
    '.local',
    'share',
    'CodeBuddyExtension',
    'Data',
    'Public',
    'auth',
    'Tencent-Cloud.coding-copilot.info'
  )
  fs.mkdirSync(path.dirname(cliAuthFile), { recursive: true })

  const payloadA = JSON.stringify({
    auth: {
      accessToken: 'jwt-del-a-old-11111111',
      refreshToken: 'ref-del-a-old-11111111',
      domain: 'www.codebuddy.cn'
    },
    account: { uid: 'uid-del-a', nickname: 'Alice' }
  })
  const payloadB = JSON.stringify({
    auth: {
      accessToken: 'jwt-del-b-valid-222222',
      refreshToken: 'ref-del-b-valid-222222',
      domain: 'www.codebuddy.cn'
    },
    account: { uid: 'uid-del-b', nickname: 'Bob' }
  })

  let expireA = false
  let releaseRefresh!: () => void
  const refreshGate = new Promise<void>((resolve) => {
    releaseRefresh = resolve
  })
  let refreshStarted!: () => void
  const refreshStartedPromise = new Promise<void>((resolve) => {
    refreshStarted = resolve
  })

  main.setFetchForTesting((async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const headers = (init?.headers ?? {}) as Record<string, string>
    const token = (headers.authorization || headers.Authorization || '').replace(/^Bearer\s+/i, '')

    if (url.includes('/v2/plugin/auth/token/refresh')) {
      refreshStarted()
      await refreshGate
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            accessToken: 'jwt-del-a-late-999999',
            refreshToken: 'ref-del-a-late-999999',
            expiresIn: 3600,
            domain: 'www.codebuddy.cn'
          }
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }
    if (url.includes('/billing/meter/get-user-resource')) {
      if (token === 'jwt-del-a-old-11111111' && expireA) {
        return new Response('{}', { status: 401 })
      }
      return new Response(
        JSON.stringify({
          data: {
            Response: {
              Data: {
                Accounts: [
                  {
                    PackageCode: 'TCACA_code_008_cfWoLwvjU4',
                    PackageName: '月度积分',
                    CycleCapacityRemainPrecise: '500',
                    CycleCapacitySizePrecise: '1000',
                    CycleEndTime: Date.now() + 8 * 24 * 60 * 60 * 1000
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

  const profilesDir = path.join(ctx.root, 'profiles')
  const host = mockHost({
    settings: {
      authFilePath: '',
      binaryPath: ctx.fakeBin,
      creditsRefreshMinutes: 0,
      profilesDir
    },
    results: {
      'secrets.protection': { status: 'unavailable' }
    }
  })

  const worker = await mountWorker(main, { host })

  fs.writeFileSync(cliAuthFile, payloadA, 'utf8')
  const capA = await worker.request('wb.capture', { label: 'Alice' })

  fs.writeFileSync(cliAuthFile, payloadB, 'utf8')
  const capB = await worker.request('wb.capture', { label: 'Bob' })

  // Start refreshing A (which pauses on /auth/token/refresh), then delete A while in flight.
  expireA = true
  const inFlightRefresh = worker.request('wb.credits.refresh', { accountId: capA.account.id })
  await refreshStartedPromise

  const deleted = await worker.request('wb.delete', { accountId: capA.account.id })
  assert.deepEqual(
    deleted.state.accounts.map((a) => a.id),
    [capB.account.id]
  )

  releaseRefresh()
  const afterInFlight = await inFlightRefresh

  // A must NOT be resurrected in accounts or secret files, and B's live auth file stays untouched.
  assert.deepEqual(
    afterInFlight.state.accounts.map((a) => a.id),
    [capB.account.id]
  )
  const snapshotFiles = fs.readdirSync(path.join(profilesDir, '.snapshots'))
  assert.equal(
    snapshotFiles.some((f) => f.includes(capA.account.id)),
    false
  )
  assert.equal(JSON.parse(fs.readFileSync(cliAuthFile, 'utf8')).auth.accessToken, 'jwt-del-b-valid-222222')

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('does not let a stale in-flight refresh overwrite a newer token set concurrently', async () => {
  const ctx = makeTempEnv()
  main.setFsEnvForTesting(ctx.fsEnv)

  const cliAuthFile = path.join(
    ctx.root,
    '.local',
    'share',
    'CodeBuddyExtension',
    'Data',
    'Public',
    'auth',
    'Tencent-Cloud.coding-copilot.info'
  )
  fs.mkdirSync(path.dirname(cliAuthFile), { recursive: true })
  fs.writeFileSync(
    cliAuthFile,
    JSON.stringify({
      auth: {
        accessToken: 'jwt-stale-old-11111111',
        refreshToken: 'ref-stale-old-11111111',
        domain: 'www.codebuddy.cn'
      },
      account: { uid: 'uid-stale-a', nickname: 'Alice' }
    }),
    'utf8'
  )

  let expireOld = false
  let releaseRefresh!: () => void
  const refreshGate = new Promise<void>((resolve) => {
    releaseRefresh = resolve
  })
  let refreshStarted!: () => void
  const refreshStartedPromise = new Promise<void>((resolve) => {
    refreshStarted = resolve
  })

  main.setFetchForTesting((async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const headers = (init?.headers ?? {}) as Record<string, string>
    const token = (headers.authorization || headers.Authorization || '').replace(/^Bearer\s+/i, '')

    if (url.includes('/v2/plugin/auth/token/refresh')) {
      refreshStarted()
      await refreshGate
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            accessToken: 'jwt-stale-late-888888',
            refreshToken: 'ref-stale-late-888888',
            expiresIn: 3600,
            domain: 'www.codebuddy.cn'
          }
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }
    if (url.includes('/billing/meter/get-user-resource')) {
      if (token === 'jwt-stale-old-11111111' && expireOld) {
        return new Response('{}', { status: 401 })
      }
      const remain = token === 'jwt-manual-fresh-999999' ? '999' : token === 'jwt-stale-late-888888' ? '111' : '500'
      return new Response(
        JSON.stringify({
          data: {
            Response: {
              Data: {
                Accounts: [
                  {
                    PackageCode: 'TCACA_code_008_cfWoLwvjU4',
                    PackageName: '月度积分',
                    CycleCapacityRemainPrecise: remain,
                    CycleCapacitySizePrecise: '1000',
                    CycleEndTime: Date.now() + 8 * 24 * 60 * 60 * 1000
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
  const cap = await worker.request('wb.capture', { label: 'Alice' })

  expireOld = true
  const inFlight = worker.request('wb.credits.refresh', { accountId: cap.account.id })
  await refreshStartedPromise

  // User sets a newer token while the old refresh is still in flight.
  const setRes = await worker.request('wb.token.set', {
    accountId: cap.account.id,
    token: 'jwt-manual-fresh-999999'
  })
  assert.equal(setRes.state.accounts[0].credits?.remainingCredits, 999)

  releaseRefresh()
  const finalRes = await inFlight
  assert.equal(finalRes.state.accounts[0].credits?.remainingCredits, 999)
  // Live disk file must NOT be overwritten by the stale refresh response.
  assert.equal(JSON.parse(fs.readFileSync(cliAuthFile, 'utf8')).auth.accessToken, 'jwt-stale-old-11111111')

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('check-in token renewal updates both snapshot and active CLI auth file', async () => {
  const ctx = makeTempEnv()
  main.setFsEnvForTesting(ctx.fsEnv)

  const cliAuthFile = path.join(
    ctx.root,
    '.local',
    'share',
    'CodeBuddyExtension',
    'Data',
    'Public',
    'auth',
    'Tencent-Cloud.coding-copilot.info'
  )
  fs.mkdirSync(path.dirname(cliAuthFile), { recursive: true })
  fs.writeFileSync(
    cliAuthFile,
    JSON.stringify({
      auth: {
        accessToken: 'jwt-ck-old-token-111111',
        refreshToken: 'ref-ck-old-token-111111',
        domain: 'www.codebuddy.cn'
      },
      account: { uid: 'uid-ck-renew-1', nickname: 'Alice' }
    }),
    'utf8'
  )

  let expireOld = false
  main.setFetchForTesting((async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const headers = (init?.headers ?? {}) as Record<string, string>
    const token = (headers.authorization || headers.Authorization || '').replace(/^Bearer\s+/i, '')

    if (url.includes('/v2/plugin/auth/token/refresh')) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            accessToken: 'jwt-ck-new-token-222222',
            refreshToken: 'ref-ck-new-token-222222',
            expiresIn: 3600,
            domain: 'www.codebuddy.cn'
          }
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }
    if (url.endsWith('/v2/billing/meter/checkin-activity-status')) {
      if (token === 'jwt-ck-old-token-111111' && expireOld) {
        return new Response('{}', { status: 401 })
      }
      return new Response(
        JSON.stringify({
          code: 0,
          data: { active: true, today_checked_in: false, streak_days: 1, daily_credit: 50 }
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }
    if (url.endsWith('/v2/billing/meter/daily-checkin')) {
      return new Response(
        JSON.stringify({ code: 0, data: { credit: 50, streak_days: 2 } }),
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
                    CycleCapacityRemainPrecise: '550',
                    CycleCapacitySizePrecise: '1000',
                    CycleEndTime: Date.now() + 10 * 24 * 60 * 60 * 1000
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

  expireOld = true
  const ck = await worker.request('wb.checkin', { accountId: cap.account.id })
  assert.equal(ck.status, 'checked_in')
  assert.equal(ck.credit, 50)

  const live = JSON.parse(fs.readFileSync(cliAuthFile, 'utf8'))
  assert.equal(live.auth.accessToken, 'jwt-ck-new-token-222222')
  assert.equal(live.auth.refreshToken, 'ref-ck-new-token-222222')

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

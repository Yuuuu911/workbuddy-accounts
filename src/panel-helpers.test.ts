import { assert, test } from 'orca/testing'
import {
  calcCreditPercent,
  cleanDisplayLabel,
  formatExpiryCountdown,
  formatNumber,
  friendlySubtitle,
  getAccountTone,
  getAvatarInitial,
  getVisiblePackages,
  sortAccountsForDisplay,
  summarizeTotalCredits
} from './panel-helpers.js'

const NOW = 1798440000000

test('formats credit numbers, percentages, and expiry countdowns for end users', () => {
  assert.equal(formatNumber(1580), '1,580')
  assert.equal(formatNumber(null), '--')
  assert.equal(calcCreditPercent(420, 500), 84)
  assert.equal(calcCreditPercent(0, 0), null)
  assert.equal(formatExpiryCountdown(NOW + 3 * 24 * 60 * 60 * 1000, NOW), '3 天后到期')
  assert.equal(formatExpiryCountdown(NOW + 5 * 60 * 60 * 1000, NOW), '5 小时后到期')
  assert.equal(formatExpiryCountdown(NOW - 1000, NOW), '已过期')
  assert.equal(getAvatarInitial('测试号'), '测')
  assert.equal(getAvatarInitial('alice'), 'A')
  assert.equal(cleanDisplayLabel('138****0000 (138****0000)'), '138****0000')
  assert.equal(cleanDisplayLabel('主号 (Alice)'), '主号 (Alice)')
})

test('derives friendly subtitles without repeating label or exposing raw UIDs/hashes', () => {
  const sub = friendlySubtitle({
    label: '主号',
    note: '日常使用',
    enterprise: 'Demo Corp',
    email: 'alice@example.com',
    uid: '00000000-0000-4000-8000-000000000001',
    contentHash: 'abcdef1234567890',
    site: 'cn'
  })
  assert.equal(sub, '日常使用 · Demo Corp')
  assert.equal(sub.includes('00000000'), false)
  assert.equal(sub.includes('abcdef'), false)

  const deduped = friendlySubtitle({
    label: '138****0000 (138****0000)',
    phone: '138****0000',
    site: 'cn'
  })
  assert.equal(deduped, '')

  const visiblePkgs = getVisiblePackages([
    { packageName: '有效包', remain: 100, total: 200 },
    { packageName: '已耗尽', remain: 0, total: 200 }
  ])
  assert.equal(visiblePkgs.length, 1)
  assert.equal(visiblePkgs[0].packageName, '有效包')
})

test('computes tones, totals, and display order prioritizing active then recommended accounts', () => {
  const accounts = [
    {
      id: 'acc-low',
      label: '低额号',
      credits: {
        status: 'ok',
        remainingCredits: 10,
        totalCredits: 500,
        nearestExpiryAt: NOW + 20 * 24 * 60 * 60 * 1000
      }
    },
    {
      id: 'acc-rec',
      label: '快到期号',
      credits: {
        status: 'ok',
        remainingCredits: 420,
        totalCredits: 500,
        nearestExpiryAt: NOW + 2 * 24 * 60 * 60 * 1000
      }
    },
    {
      id: 'acc-active',
      label: '主号',
      credits: {
        status: 'ok',
        remainingCredits: 1200,
        totalCredits: 1500,
        nearestExpiryAt: NOW + 25 * 24 * 60 * 60 * 1000
      }
    }
  ]

  assert.equal(getAccountTone(accounts[0], 20, NOW), 'danger')
  assert.equal(getAccountTone(accounts[1], 20, NOW), 'warning')
  assert.equal(getAccountTone(accounts[2], 20, NOW), 'ok')

  const totals = summarizeTotalCredits(accounts)
  assert.equal(totals.total, 1630)
  assert.equal(totals.knownCount, 3)

  const ordered = sortAccountsForDisplay(accounts, 'acc-active', 'acc-rec')
  assert.deepEqual(
    ordered.map((a) => a.id),
    ['acc-active', 'acc-rec', 'acc-low']
  )
})

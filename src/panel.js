import {
  calcCreditPercent,
  cleanDisplayLabel,
  formatDateShort,
  formatExpiryCountdown,
  formatNumber,
  formatRelativeBrief,
  friendlySubtitle,
  getAccountTone,
  getAvatarInitial,
  isCheckedInToday,
  isExpired,
  isExpiringSoon,
  sortAccountsForDisplay,
  summarizeTotalCredits
} from './panel-helpers.js'

const orca = window.orca

const ui = {
  state: null,
  loading: true,
  loadError: null,
  busyAction: null,
  view: 'main', // 'main' | 'settings'
  openMenuId: null,
  addMenuOpen: false,
  toastTimer: null
}

const el = {
  brandDot: document.getElementById('brand-dot'),
  pageTitle: document.getElementById('page-title'),
  topbarSub: document.getElementById('topbar-sub'),
  topbarActionsMain: document.getElementById('topbar-actions-main'),
  topbarActionsSettings: document.getElementById('topbar-actions-settings'),
  btnAddAccount: document.getElementById('btn-add-account'),
  addAccountMenu: document.getElementById('add-account-menu'),
  btnAddCn: document.getElementById('btn-add-cn'),
  btnAddIntl: document.getElementById('btn-add-intl'),
  btnRefresh: document.getElementById('btn-refresh'),
  btnOpenSettings: document.getElementById('btn-open-settings'),
  btnBackMain: document.getElementById('btn-back-main'),

  viewMain: document.getElementById('view-main'),
  viewSettings: document.getElementById('view-settings'),
  loadingSkeleton: document.getElementById('loading-skeleton'),
  errorView: document.getElementById('error-view'),
  errorDesc: document.getElementById('error-desc'),
  btnRetry: document.getElementById('btn-retry'),
  mainContent: document.getElementById('main-content'),

  oauthBanner: document.getElementById('oauth-banner'),
  oauthTitle: document.getElementById('oauth-title'),
  btnOauthOpen: document.getElementById('btn-oauth-open'),
  btnOauthCopy: document.getElementById('btn-oauth-copy'),
  btnOauthCancel: document.getElementById('btn-oauth-cancel'),

  recBanner: document.getElementById('rec-banner'),
  recTitle: document.getElementById('rec-title'),
  recReason: document.getElementById('rec-reason'),
  btnSmartSwitch: document.getElementById('btn-smart-switch'),

  unsavedBanner: document.getElementById('unsaved-banner'),
  unsavedTitle: document.getElementById('unsaved-title'),
  unsavedDesc: document.getElementById('unsaved-desc'),
  btnSaveUnsaved: document.getElementById('btn-save-unsaved'),

  heroSection: document.getElementById('hero-section'),
  welcomeSection: document.getElementById('welcome-section'),
  btnWelcomeLoginCn: document.getElementById('btn-welcome-login-cn'),
  btnWelcomeLoginIntl: document.getElementById('btn-welcome-login-intl'),
  btnWelcomeDesktop: document.getElementById('btn-welcome-desktop'),

  accountsSection: document.getElementById('accounts-section'),
  accountsSectionLabel: document.getElementById('accounts-section-label'),
  accountsSectionMeta: document.getElementById('accounts-section-meta'),
  accountsList: document.getElementById('accounts-list'),

  segExpiring: document.getElementById('seg-expiring'),
  segBalance: document.getElementById('seg-balance'),
  hintAutoSwitch: document.getElementById('hint-auto-switch'),
  toggleAutoSwitch: document.getElementById('toggle-auto-switch'),
  toggleSyncDesktop: document.getElementById('toggle-sync-desktop'),
  toggleAutoRestart: document.getElementById('toggle-auto-restart'),
  btnLaunchDesktop: document.getElementById('btn-launch-desktop'),
  btnCaptureManual: document.getElementById('btn-capture-manual'),
  btnPrepareNew: document.getElementById('btn-prepare-new'),
  btnNewProfile: document.getElementById('btn-new-profile'),
  profilesList: document.getElementById('profiles-list'),
  diagBody: document.getElementById('diag-body'),

  toast: document.getElementById('toast'),
  toastText: document.getElementById('toast-text'),
  toastClose: document.getElementById('toast-close'),

  modalBackdrop: document.getElementById('modal-backdrop'),
  modalTitle: document.getElementById('modal-title'),
  modalBody: document.getElementById('modal-body'),
  modalFooter: document.getElementById('modal-footer'),
  modalClose: document.getElementById('modal-close')
}

function errorMessage(err) {
  if (err && typeof err === 'object' && 'message' in err && err.message) {
    return String(err.message)
  }
  return String(err)
}

function showToast(text, tone = 'success') {
  if (!text) return
  if (ui.toastTimer) {
    clearTimeout(ui.toastTimer)
    ui.toastTimer = null
  }
  el.toast.className = `toast is-${tone}`
  el.toastText.textContent = text
  el.toast.hidden = false
  ui.toastTimer = setTimeout(() => {
    el.toast.hidden = true
    ui.toastTimer = null
  }, tone === 'danger' ? 5000 : 3200)
}

function hideToast() {
  if (ui.toastTimer) {
    clearTimeout(ui.toastTimer)
    ui.toastTimer = null
  }
  el.toast.hidden = true
}

function svgEl(paths, className = '') {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  if (className) svg.setAttribute('class', className)
  for (const item of paths) {
    const node = document.createElementNS(ns, item.tag || 'path')
    for (const [k, v] of Object.entries(item)) {
      if (k !== 'tag') node.setAttribute(k, String(v))
    }
    svg.appendChild(node)
  }
  return svg
}

const ICONS = {
  more: () =>
    svgEl([
      { tag: 'circle', cx: 12, cy: 5, r: 1.5, fill: 'currentColor', stroke: 'none' },
      { tag: 'circle', cx: 12, cy: 12, r: 1.5, fill: 'currentColor', stroke: 'none' },
      { tag: 'circle', cx: 12, cy: 19, r: 1.5, fill: 'currentColor', stroke: 'none' }
    ]),
  calendar: () =>
    svgEl([
      { tag: 'rect', x: 3, y: 4, width: 18, height: 18, rx: 2 },
      { d: 'M16 2v4M8 2v4M3 10h18' }
    ]),
  refresh: () =>
    svgEl([
      { d: 'M21 12a9 9 0 1 1-2.64-6.36' },
      { d: 'M21 3v6h-6' }
    ]),
  globe: () =>
    svgEl([
      { tag: 'circle', cx: 12, cy: 12, r: 10 },
      { d: 'M2 12h20M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z' }
    ]),
  edit: () =>
    svgEl([
      { d: 'M12 20h9' },
      { d: 'M16.5 3.5a2.121 2.121 0 1 1 3 3L7 19l-4 1 1-4 12.5-12.5z' }
    ]),
  key: () =>
    svgEl([
      { tag: 'circle', cx: 7.5, cy: 15.5, r: 4.5 },
      { d: 'M21 2l-9.6 9.6M15.5 7.5l3 3' }
    ]),
  layers: () =>
    svgEl([
      { d: 'M12 2 2 7l10 5 10-5-10-5z' },
      { d: 'M2 17l10 5 10-5' },
      { d: 'M2 12l10 5 10-5' }
    ]),
  trash: () =>
    svgEl([
      { d: 'M3 6h18' },
      { d: 'M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6' },
      { d: 'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2' }
    ]),
  check: () => svgEl([{ d: 'M20 6 9 17l-5-5' }]),
  spark: () =>
    svgEl([
      { d: 'M12 3l1.8 4.8L19 9.5l-4.2 3.2L16 18l-4-2.8L8 18l1.2-5.3L5 9.5l5.2-1.7L12 3z' }
    ]),
  chevronDown: () => svgEl([{ d: 'M6 9l6 6 6-6' }])
}

async function runAction(actionId, fn, onSuccess) {
  if (ui.busyAction) return
  ui.busyAction = actionId
  render()
  try {
    const res = await fn()
    if (onSuccess) onSuccess(res)
  } catch (err) {
    showToast(errorMessage(err), 'danger')
  } finally {
    ui.busyAction = null
    render()
  }
}

async function loadState(silent = false) {
  if (!silent) {
    ui.loading = true
    ui.loadError = null
    render()
  }
  try {
    ui.state = await orca.plugin.request('wb.state')
    ui.loadError = null
  } catch (err) {
    ui.loadError = errorMessage(err)
    if (silent) showToast(`读取状态失败：${ui.loadError}`, 'danger')
  } finally {
    ui.loading = false
    render()
  }
}

async function handleRefreshAll() {
  const hasAnyToken = ui.state?.accounts?.some((a) => a.hasQueryToken)
  if (!hasAnyToken) {
    await runAction(
      'refresh:state',
      () => orca.plugin.request('wb.state'),
      (next) => {
        ui.state = next
        showToast('已刷新本机登录状态', 'neutral')
      }
    )
    return
  }
  await runAction(
    'credits:all',
    () => orca.plugin.request('wb.credits.refresh', {}),
    (res) => {
      ui.state = res.state
      showToast(res.message || '已更新全部积分', 'success')
    }
  )
}

async function handleRefreshOne(accountId) {
  await runAction(
    `credits:${accountId}`,
    () => orca.plugin.request('wb.credits.refresh', { accountId }),
    (res) => {
      ui.state = res.state
      showToast(res.message || '积分已更新', 'success')
    }
  )
}

async function handleStartOAuth(accountId, site) {
  ui.addMenuOpen = false
  const payload = {}
  if (accountId) payload.accountId = accountId
  if (site === 'cn' || site === 'intl') payload.site = site
  await runAction(
    accountId ? `oauth:${accountId}` : `oauth:${site || 'cn'}`,
    () => orca.plugin.request('wb.oauth.start', payload),
    (res) => {
      ui.state = res.state
      const tag = res.site === 'intl' ? '国际版' : '国内版'
      showToast(`正在打开 CodeBuddy ${tag}授权登录…`, 'neutral')
      if (orca.shell?.openExternal) {
        void orca.shell.openExternal(res.authUrl).catch(() => {})
      }
    }
  )
}

async function handleCancelOAuth() {
  await runAction(
    'oauth:cancel',
    () => orca.plugin.request('wb.oauth.cancel'),
    (res) => {
      ui.state = res.state
      showToast('已取消浏览器登录', 'neutral')
    }
  )
}

async function handleSwitch(accountId) {
  await runAction(
    `switch:${accountId}`,
    () => orca.plugin.request('wb.switch', { accountId }),
    (res) => {
      ui.state = res.state
      showToast(res.message || '账号切换成功', 'success')
    }
  )
}

async function handleCheckin(accountId) {
  await runAction(
    `checkin:${accountId}`,
    () => orca.plugin.request('wb.checkin', { accountId }),
    (res) => {
      ui.state = res.state
      showToast(res.message || '签到完成', res.status === 'checked_in' ? 'success' : 'neutral')
    }
  )
}

async function handleSmartSwitch() {
  await runAction(
    'smartSwitch',
    () => orca.plugin.request('wb.smartSwitch', {}),
    (res) => {
      ui.state = res.state
      showToast(res.message, res.switchedToId ? 'success' : 'neutral')
    }
  )
}

async function handleCapture(label = '', note = '', forceNew = false) {
  await runAction(
    'capture',
    () => orca.plugin.request('wb.capture', { label, note, forceNew }),
    (res) => {
      ui.state = res.state
      showToast(res.message || '已保存当前账号', 'success')
    }
  )
}

async function handleUpdateSetting(patch) {
  await runAction(
    'updateSetting',
    () => orca.plugin.request('wb.settings.update', patch),
    (res) => {
      ui.state = res.state
      showToast('设置已保存', 'neutral')
    }
  )
}

async function handleLaunchClient(restart) {
  await runAction(
    'launch',
    () => orca.plugin.request('wb.launch', { restart }),
    (res) => {
      ui.state = res.state
      showToast(res.message, 'success')
    }
  )
}

/* ---------- Modal Helpers ---------- */
function closeModal() {
  el.modalBackdrop.hidden = true
  el.modalBody.textContent = ''
  el.modalFooter.textContent = ''
}

function openModal({ title, buildBody, actions }) {
  el.modalTitle.textContent = title
  el.modalBody.textContent = ''
  el.modalFooter.textContent = ''
  buildBody(el.modalBody)

  for (const act of actions) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = `btn small ${act.variant || ''}`.trim()
    btn.textContent = act.label
    btn.addEventListener('click', () => {
      void act.onClick()
    })
    el.modalFooter.appendChild(btn)
  }

  el.modalBackdrop.hidden = false
  const firstInput = el.modalBody.querySelector('input, select')
  if (firstInput) firstInput.focus()
}

function openRenameModal(acc) {
  let nameInput
  let noteInput
  const submit = async () => {
    const label = nameInput.value.trim()
    if (!label) {
      showToast('请输入账号名称', 'danger')
      return
    }
    const note = noteInput.value.trim()
    closeModal()
    await runAction(
      `rename:${acc.id}`,
      () => orca.plugin.request('wb.rename', { accountId: acc.id, label, note }),
      (res) => {
        ui.state = res.state
        showToast('账号信息已更新', 'success')
      }
    )
  }

  openModal({
    title: '编辑账号信息',
    buildBody: (body) => {
      const f1 = document.createElement('label')
      f1.className = 'field'
      const l1 = document.createElement('span')
      l1.className = 'field-label'
      l1.textContent = '显示名称'
      nameInput = document.createElement('input')
      nameInput.className = 'field-input'
      nameInput.type = 'text'
      nameInput.value = acc.label || ''
      nameInput.placeholder = '例如：主号 / 公司账号'
      nameInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') void submit()
      })
      f1.append(l1, nameInput)

      const f2 = document.createElement('label')
      f2.className = 'field'
      const l2 = document.createElement('span')
      l2.className = 'field-label'
      l2.textContent = '备注（选填）'
      noteInput = document.createElement('input')
      noteInput.className = 'field-input'
      noteInput.type = 'text'
      noteInput.value = acc.note || ''
      noteInput.placeholder = '例如：月度包、活动号'
      noteInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') void submit()
      })
      f2.append(l2, noteInput)

      body.append(f1, f2)
    },
    actions: [
      { label: '取消', variant: 'ghost', onClick: closeModal },
      { label: '保存', variant: 'primary', onClick: submit }
    ]
  })
}

function openTokenModal(acc) {
  let siteSelect
  let tokenInput
  const submit = async (clear = false) => {
    const token = clear ? '' : tokenInput.value.trim()
    if (!clear && !token) {
      showToast('请先粘贴访问 Token', 'danger')
      return
    }
    const site = siteSelect.value === 'intl' ? 'intl' : 'cn'
    closeModal()
    await runAction(
      `token:${acc.id}`,
      () => orca.plugin.request('wb.token.set', { accountId: acc.id, token, site }),
      (res) => {
        ui.state = res.state
        showToast(res.message || 'Token 已更新', 'success')
      }
    )
  }

  const actions = [{ label: '取消', variant: 'ghost', onClick: closeModal }]
  if (acc.hasQueryToken) {
    actions.push({ label: '清除', variant: 'danger', onClick: () => submit(true) })
  }
  actions.push({ label: '保存并查询', variant: 'primary', onClick: () => submit(false) })

  openModal({
    title: `手动绑定积分 Token`,
    buildBody: (body) => {
      const p = document.createElement('p')
      p.className = 'modal-text'
      p.textContent = '一般推荐使用「浏览器授权」自动获取。若使用国际站或需手动配置，可在此填写只读访问 Token。'

      const f1 = document.createElement('label')
      f1.className = 'field'
      const l1 = document.createElement('span')
      l1.className = 'field-label'
      l1.textContent = '账号站点'
      siteSelect = document.createElement('select')
      siteSelect.className = 'field-select'
      const o1 = new Option('国内版 (workbuddy.cn)', 'cn')
      const o2 = new Option('国际版 (workbuddy.ai)', 'intl')
      siteSelect.add(o1)
      siteSelect.add(o2)
      siteSelect.value = acc.site === 'intl' ? 'intl' : 'cn'
      f1.append(l1, siteSelect)

      const f2 = document.createElement('label')
      f2.className = 'field'
      const l2 = document.createElement('span')
      l2.className = 'field-label'
      l2.textContent = '访问 Token'
      tokenInput = document.createElement('input')
      tokenInput.className = 'field-input'
      tokenInput.type = 'password'
      tokenInput.placeholder = '粘贴 Bearer JWT Token'
      tokenInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') void submit(false)
      })
      f2.append(l2, tokenInput)

      body.append(p, f1, f2)
    },
    actions
  })
}

function openDeleteAccountModal(acc) {
  openModal({
    title: '移除账号',
    buildBody: (body) => {
      const p = document.createElement('p')
      p.className = 'modal-text'
      p.textContent = `确定移除「${acc.label}」吗？只会删除保存在插件里的登录凭据，不会影响你的聊天记录和账号本身。`
      body.appendChild(p)
    },
    actions: [
      { label: '取消', variant: 'ghost', onClick: closeModal },
      {
        label: '确认移除',
        variant: 'danger',
        onClick: async () => {
          closeModal()
          await runAction(
            `delete:${acc.id}`,
            () => orca.plugin.request('wb.delete', { accountId: acc.id }),
            (res) => {
              ui.state = res.state
              showToast(`已移除「${acc.label}」`, 'neutral')
            }
          )
        }
      }
    ]
  })
}

function openPrepareNewLoginModal() {
  openModal({
    title: '切出当前桌面端登录',
    buildBody: (body) => {
      const p = document.createElement('p')
      p.className = 'modal-text'
      p.textContent = '将先自动备份当前桌面端凭据，再打开 WorkBuddy 登录页方便登录新账号（不影响本地聊天记录和已保存账号）。'
      body.appendChild(p)
    },
    actions: [
      { label: '取消', variant: 'ghost', onClick: closeModal },
      {
        label: '确认切出',
        variant: 'primary',
        onClick: async () => {
          closeModal()
          await runAction(
            'prepareNewLogin',
            () => orca.plugin.request('wb.prepareNewLogin', { launchAfter: true }),
            (res) => {
              ui.state = res.state
              showToast(res.message, 'success')
            }
          )
        }
      }
    ]
  })
}

function openCreateProfileModal() {
  let nameInput
  let noteInput
  const submit = async () => {
    const label = nameInput.value.trim()
    if (!label) {
      showToast('请输入窗口名称', 'danger')
      return
    }
    const note = noteInput.value.trim()
    closeModal()
    await runAction(
      'createProfile',
      () => orca.plugin.request('wb.profile.create', { label, note, launchNow: true }),
      (res) => {
        ui.state = res.state
        showToast(res.message || `已启动多开窗口「${label}」`, 'success')
      }
    )
  }

  openModal({
    title: '新建独立多开窗口',
    buildBody: (body) => {
      const f1 = document.createElement('label')
      f1.className = 'field'
      const l1 = document.createElement('span')
      l1.className = 'field-label'
      l1.textContent = '窗口名称'
      nameInput = document.createElement('input')
      nameInput.className = 'field-input'
      nameInput.type = 'text'
      nameInput.placeholder = '例如：工作号 / 备用号'
      nameInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') void submit()
      })
      f1.append(l1, nameInput)

      const f2 = document.createElement('label')
      f2.className = 'field'
      const l2 = document.createElement('span')
      l2.className = 'field-label'
      l2.textContent = '备注（选填）'
      noteInput = document.createElement('input')
      noteInput.className = 'field-input'
      noteInput.type = 'text'
      noteInput.placeholder = '用途说明'
      noteInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') void submit()
      })
      f2.append(l2, noteInput)

      body.append(f1, f2)
    },
    actions: [
      { label: '取消', variant: 'ghost', onClick: closeModal },
      { label: '创建并启动', variant: 'primary', onClick: submit }
    ]
  })
}

function openDeleteProfileModal(profile) {
  openModal({
    title: `删除「${profile.label}」`,
    buildBody: (body) => {
      const p = document.createElement('p')
      p.className = 'modal-text'
      p.textContent = '选择仅从列表移除，或同时清理该独立窗口的本地缓存目录。'
      body.appendChild(p)
    },
    actions: [
      { label: '取消', variant: 'ghost', onClick: closeModal },
      {
        label: '仅移出列表',
        onClick: async () => {
          closeModal()
          await runAction(
            `deleteProfile:${profile.id}`,
            () => orca.plugin.request('wb.profile.delete', { profileId: profile.id, removeFiles: false }),
            (res) => {
              ui.state = res.state
              showToast(res.message, 'neutral')
            }
          )
        }
      },
      {
        label: '删除并清目录',
        variant: 'danger',
        onClick: async () => {
          closeModal()
          await runAction(
            `deleteProfile:${profile.id}`,
            () => orca.plugin.request('wb.profile.delete', { profileId: profile.id, removeFiles: true }),
            (res) => {
              ui.state = res.state
              showToast(res.message, 'neutral')
            }
          )
        }
      }
    ]
  })
}

/* ---------- Reusable Component Builders ---------- */
function buildAvatar(label, _seed, small = false) {
  const div = document.createElement('div')
  div.className = small ? 'avatar avatar-sm' : 'avatar'
  div.textContent = getAvatarInitial(label)
  div.setAttribute('aria-hidden', 'true')
  return div
}

function buildCheckinButton(acc, state) {
  if (!acc.hasQueryToken) return null
  const done = isCheckedInToday(acc, state.refreshedAt)
  const isChecking = ui.busyAction === `checkin:${acc.id}`
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = `checkin-btn${done ? ' is-done' : ''}`
  btn.disabled = done || Boolean(ui.busyAction)
  btn.title = done
    ? '今日已完成手动签到'
    : '手动单次签到（先查状态防重签，无后台自动刷量）'

  if (done) {
    btn.append(ICONS.check(), document.createTextNode('已签'))
  } else if (isChecking) {
    btn.textContent = '签到中…'
  } else {
    btn.append(ICONS.spark(), document.createTextNode('签到'))
    btn.addEventListener('click', () => void handleCheckin(acc.id))
  }
  return btn
}

function buildProgressBar(pct, tone, slim = false) {
  const track = document.createElement('div')
  track.className = slim ? 'meter-track is-slim' : 'meter-track'
  const fill = document.createElement('div')
  fill.className = `meter-fill${tone === 'danger' ? ' is-danger' : tone === 'warning' ? ' is-warn' : ''}`
  fill.style.width = `${Math.max(pct === 0 ? 0 : 3, pct)}%`
  track.appendChild(fill)
  return track
}

function buildOverflowMenu(acc, isActive) {
  const wrap = document.createElement('div')
  wrap.className = 'menu-wrap'

  const trigger = document.createElement('button')
  trigger.type = 'button'
  trigger.className = 'icon-btn-sm'
  trigger.setAttribute('aria-label', '更多操作')
  trigger.title = '更多操作'
  trigger.appendChild(ICONS.more())
  trigger.addEventListener('click', (e) => {
    e.stopPropagation()
    ui.addMenuOpen = false
    ui.openMenuId = ui.openMenuId === acc.id ? null : acc.id
    render()
  })
  wrap.appendChild(trigger)

  if (ui.openMenuId === acc.id) {
    const pop = document.createElement('div')
    pop.className = 'menu-popover'
    pop.addEventListener('click', (e) => e.stopPropagation())

    const addItem = (label, iconFn, onClick, opts = {}) => {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = `menu-item${opts.danger ? ' is-danger' : ''}`
      btn.disabled = Boolean(ui.busyAction) || Boolean(opts.disabled)
      btn.append(iconFn(), document.createTextNode(label))
      btn.addEventListener('click', () => {
        ui.openMenuId = null
        render()
        void onClick()
      })
      pop.appendChild(btn)
    }

    const addSep = () => {
      const sep = document.createElement('div')
      sep.className = 'menu-sep'
      pop.appendChild(sep)
    }

    if (acc.hasQueryToken) {
      addItem('刷新此号积分', ICONS.refresh, () => handleRefreshOne(acc.id))
    }

    addItem(
      acc.hasQueryToken ? '重新授权登录' : '浏览器授权查积分',
      ICONS.globe,
      () => handleStartOAuth(acc.id, acc.site)
    )

    if (isActive) {
      addItem('重新应用此账号', ICONS.refresh, () => handleSwitch(acc.id))
    }

    addSep()
    addItem('编辑名称与备注', ICONS.edit, () => openRenameModal(acc))
    addItem('手动填写 Token', ICONS.key, () => openTokenModal(acc))
    addSep()
    addItem('移除此账号', ICONS.trash, () => openDeleteAccountModal(acc), { danger: true })

    wrap.appendChild(pop)
  }

  return wrap
}

/* ---------- Hero Card Renderer ---------- */
function renderHeroCard(acc, state) {
  el.heroSection.textContent = ''
  if (!acc) {
    el.heroSection.hidden = true
    return
  }
  el.heroSection.hidden = false

  const tone = getAccountTone(acc, state.lowBalanceThreshold, state.refreshedAt)
  const card = document.createElement('div')
  card.className = `hero-card${tone === 'danger' ? ' tone-danger' : tone === 'warning' ? ' tone-warning' : ''}`

  // Top Row: Avatar + Name + Current Pill + Menu
  const top = document.createElement('div')
  top.className = 'hero-top'

  const displayLabel = cleanDisplayLabel(acc.label)
  const identity = document.createElement('div')
  identity.className = 'hero-identity'
  identity.appendChild(buildAvatar(displayLabel, acc.uid || acc.id, false))

  const nameCol = document.createElement('div')
  nameCol.className = 'hero-name-col'

  const nameRow = document.createElement('div')
  nameRow.className = 'hero-name-row'
  const nameEl = document.createElement('span')
  nameEl.className = 'hero-name'
  nameEl.textContent = displayLabel
  nameEl.title = displayLabel
  const activePill = document.createElement('span')
  activePill.className = `pill ${tone === 'danger' ? 'pill-danger' : 'pill-ok'}`
  activePill.textContent = '使用中'
  nameRow.append(nameEl, activePill)

  if (acc.site === 'intl') {
    const sitePill = document.createElement('span')
    sitePill.className = 'pill pill-muted'
    sitePill.textContent = '国际版'
    nameRow.appendChild(sitePill)
  }

  nameCol.appendChild(nameRow)

  const subText = friendlySubtitle(acc)
  if (subText) {
    const subEl = document.createElement('div')
    subEl.className = 'hero-sub'
    subEl.textContent = subText
    nameCol.appendChild(subEl)
  }

  identity.appendChild(nameCol)
  top.append(identity, buildOverflowMenu(acc, true))
  card.appendChild(top)

  // Credits Body
  const c = acc.credits
  if (c && c.status === 'ok' && c.remainingCredits !== null) {
    const pct = calcCreditPercent(c.remainingCredits, c.totalCredits)

    const balRow = document.createElement('div')
    balRow.className = 'hero-balance-row'

    const balLeft = document.createElement('div')
    balLeft.className = 'hero-balance-left'

    const num = document.createElement('span')
    num.className = 'hero-number'
    num.textContent = formatNumber(c.remainingCredits)

    const unit = document.createElement('span')
    unit.className = 'hero-unit'
    unit.textContent =
      c.totalCredits && c.totalCredits > 0
        ? `/ ${formatNumber(c.totalCredits)} 积分`
        : '剩余积分'

    balLeft.append(num, unit)
    balRow.appendChild(balLeft)

    if (pct !== null) {
      const pctEl = document.createElement('span')
      pctEl.className = 'hero-pct'
      pctEl.textContent = `${pct}%`
      balRow.appendChild(pctEl)
    }

    card.appendChild(balRow)

    if (pct !== null) {
      card.appendChild(buildProgressBar(pct, tone, false))
    }

    // Footer: Clean expiry countdown on left, subtle manual check-in pill on right
    const foot = document.createElement('div')
    foot.className = 'hero-foot'

    const expiryText = formatExpiryCountdown(c.nearestExpiryAt, state.refreshedAt)
    const expEl = document.createElement('span')
    const expWarn = isExpiringSoon(c.nearestExpiryAt, state.refreshedAt)
    const expDone = isExpired(c.nearestExpiryAt, state.refreshedAt)
    expEl.className = `hero-expiry${expDone ? ' is-danger' : expWarn ? ' is-warn' : ''}`
    expEl.appendChild(ICONS.calendar())

    if (expiryText) {
      expEl.appendChild(
        document.createTextNode(`${expiryText} · ${formatDateShort(c.nearestExpiryAt)}`)
      )
      foot.appendChild(expEl)
    } else if (c.fetchedAt) {
      expEl.appendChild(
        document.createTextNode(`更新于 ${formatRelativeBrief(c.fetchedAt, state.refreshedAt)}`)
      )
      foot.appendChild(expEl)
    } else {
      expEl.appendChild(document.createTextNode('积分有效'))
      foot.appendChild(expEl)
    }

    const checkinBtn = buildCheckinButton(acc, state)
    if (checkinBtn) foot.appendChild(checkinBtn)

    card.appendChild(foot)
  } else {
    // Missing or expired query token
    const box = document.createElement('div')
    box.className = 'hero-no-token'

    const msg = document.createElement('span')
    msg.className = 'hero-no-token-text'
    if (c?.status === 'auth-expired') {
      msg.textContent = '授权已过期，重新登录后恢复显示积分'
    } else if (c?.status === 'error') {
      msg.textContent = c.error || '暂时无法获取积分余额'
    } else {
      msg.textContent = '尚未开启积分余额显示'
    }

    const actionBtn = document.createElement('button')
    actionBtn.type = 'button'
    actionBtn.className = 'btn primary small'
    actionBtn.disabled = Boolean(ui.busyAction)
    actionBtn.textContent = c?.status === 'error' ? '重试查询' : '一键授权'
    actionBtn.addEventListener('click', () => {
      if (c?.status === 'error' && acc.hasQueryToken) {
        void handleRefreshOne(acc.id)
      } else {
        void handleStartOAuth(acc.id, acc.site)
      }
    })

    box.append(msg, actionBtn)
    card.appendChild(box)
  }

  el.heroSection.appendChild(card)
}

/* ---------- Account List Card Renderer ---------- */
function buildAccountCard(acc, isActive, isRecommended, state) {
  const tone = getAccountTone(acc, state.lowBalanceThreshold, state.refreshedAt)
  const card = document.createElement('div')
  card.className = `acc-card${isActive ? ' is-active' : ''}`

  // Top Row
  const top = document.createElement('div')
  top.className = 'acc-top'

  const displayLabel = cleanDisplayLabel(acc.label)
  const left = document.createElement('div')
  left.className = 'acc-left'
  left.appendChild(buildAvatar(displayLabel, acc.uid || acc.id, true))

  const info = document.createElement('div')
  info.className = 'acc-info'

  const titleRow = document.createElement('div')
  titleRow.className = 'acc-title-row'
  const nameEl = document.createElement('span')
  nameEl.className = 'acc-name'
  nameEl.textContent = displayLabel
  nameEl.title = displayLabel
  titleRow.appendChild(nameEl)

  if (isRecommended) {
    const recPill = document.createElement('span')
    recPill.className = 'pill pill-warn'
    recPill.textContent = '优先用'
    titleRow.appendChild(recPill)
  } else if (acc.site === 'intl') {
    const sitePill = document.createElement('span')
    sitePill.className = 'pill pill-muted'
    sitePill.textContent = '国际版'
    titleRow.appendChild(sitePill)
  }
  info.appendChild(titleRow)

  const subText = friendlySubtitle(acc)
  if (subText) {
    const subEl = document.createElement('div')
    subEl.className = 'acc-sub'
    subEl.textContent = subText
    info.appendChild(subEl)
  }

  left.appendChild(info)

  const right = document.createElement('div')
  right.className = 'acc-right'

  const creditsWrap = document.createElement('div')
  creditsWrap.className = 'acc-credits'
  const numEl = document.createElement('span')
  const lblEl = document.createElement('span')
  lblEl.className = 'acc-credits-label'

  const c = acc.credits
  if (c && c.status === 'ok' && c.remainingCredits !== null) {
    numEl.className = `acc-credits-num is-${tone === 'ok' ? 'ok' : tone}`
    numEl.textContent = formatNumber(c.remainingCredits)
    lblEl.textContent = '剩余积分'
  } else if (c?.status === 'auth-expired') {
    numEl.className = 'acc-credits-num is-danger'
    numEl.textContent = '已过期'
    lblEl.textContent = '需重新授权'
  } else if (c?.status === 'error') {
    numEl.className = 'acc-credits-num is-warn'
    numEl.textContent = '查询失败'
    lblEl.textContent = '点击菜单重试'
  } else {
    numEl.className = 'acc-credits-num is-muted'
    numEl.textContent = '未查积分'
    lblEl.textContent = '可授权绑定'
  }
  creditsWrap.append(numEl, lblEl)
  right.append(creditsWrap, buildOverflowMenu(acc, isActive))

  top.append(left, right)
  card.appendChild(top)

  // Slim Progress Bar
  if (c?.status === 'ok') {
    const pct = calcCreditPercent(c.remainingCredits, c.totalCredits)
    if (pct !== null) {
      card.appendChild(buildProgressBar(pct, tone, true))
    }
  }

  // Bottom Row: Expiry + Single Primary Action
  const bottom = document.createElement('div')
  bottom.className = 'acc-bottom'

  const exp = document.createElement('span')
  const expWarn = isExpiringSoon(c?.nearestExpiryAt, state.refreshedAt)
  const expDone = isExpired(c?.nearestExpiryAt, state.refreshedAt)
  exp.className = `acc-expiry${expDone ? ' is-danger' : expWarn ? ' is-warn' : ''}`

  if (c?.status === 'ok' && c.nearestExpiryAt !== null) {
    const cd = formatExpiryCountdown(c.nearestExpiryAt, state.refreshedAt)
    exp.textContent = `${cd} · ${formatDateShort(c.nearestExpiryAt)}`
  } else if (c?.error) {
    exp.textContent = c.error
  } else if (acc.lastUsedAt) {
    exp.textContent = `上次使用 ${formatRelativeBrief(acc.lastUsedAt, state.refreshedAt)}`
  } else {
    exp.textContent = '已保存，点击右侧即可切换'
  }
  bottom.appendChild(exp)

  if (isActive) {
    const tag = document.createElement('span')
    tag.className = 'acc-active-tag'
    tag.textContent = '使用中'
    bottom.appendChild(tag)
  } else {
    const actions = document.createElement('div')
    actions.className = 'acc-actions'
    const checkinBtn = buildCheckinButton(acc, state)
    if (checkinBtn) actions.appendChild(checkinBtn)

    const switchBtn = document.createElement('button')
    switchBtn.type = 'button'
    switchBtn.className = 'acc-switch-btn'
    const isSwitching = ui.busyAction === `switch:${acc.id}`
    switchBtn.disabled = Boolean(ui.busyAction)
    switchBtn.textContent = isSwitching ? '切换中…' : '切换'
    switchBtn.addEventListener('click', () => void handleSwitch(acc.id))
    actions.appendChild(switchBtn)
    bottom.appendChild(actions)
  }

  card.appendChild(bottom)

  return card
}

/* ---------- Settings View Renderer ---------- */
function renderSettingsView(state) {
  const busy = Boolean(ui.busyAction)

  el.segExpiring.classList.toggle('is-selected', state.switchStrategy === 'expiring-soonest')
  el.segBalance.classList.toggle('is-selected', state.switchStrategy === 'highest-balance')
  el.segExpiring.disabled = busy
  el.segBalance.disabled = busy

  el.hintAutoSwitch.textContent = `当前账号剩余积分 ≤ ${state.lowBalanceThreshold} 或过期时自动切换`
  el.toggleAutoSwitch.checked = Boolean(state.autoSwitchOnLowOrExpired)
  el.toggleAutoSwitch.disabled = busy

  el.toggleSyncDesktop.checked = Boolean(state.syncWorkBuddyDesktop)
  el.toggleSyncDesktop.disabled = busy

  el.toggleAutoRestart.checked = Boolean(state.autoRestartOnSwitch)
  el.toggleAutoRestart.disabled = busy

  el.btnLaunchDesktop.textContent = state.current.running ? '重启桌面端' : '启动桌面端'
  el.btnLaunchDesktop.disabled = busy || !state.current.binaryInstalled
  el.btnCaptureManual.disabled = busy || !state.current.found
  el.btnPrepareNew.disabled = busy

  // Profiles list
  el.profilesList.textContent = ''
  if (!state.profiles || state.profiles.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'profile-empty'
    empty.textContent = '暂无多开窗口，点击右上角「+ 新建窗口」即可创建'
    el.profilesList.appendChild(empty)
  } else {
    for (const prof of state.profiles) {
      const item = document.createElement('div')
      item.className = 'profile-item'

      const meta = document.createElement('div')
      meta.className = 'profile-meta'
      const name = document.createElement('div')
      name.className = 'profile-name'
      name.textContent = prof.label

      const sub = document.createElement('div')
      sub.className = 'profile-sub'
      const statusTxt = prof.hasAuthFile ? '已登录' : '待登录'
      const extra = prof.note || prof.detectedMeta?.nickname || ''
      sub.textContent = extra ? `${statusTxt} · ${extra}` : statusTxt
      meta.append(name, sub)

      const btns = document.createElement('div')
      btns.className = 'profile-btns'

      const runBtn = document.createElement('button')
      runBtn.type = 'button'
      runBtn.className = 'btn primary small'
      runBtn.disabled = busy
      runBtn.textContent = '启动'
      runBtn.addEventListener('click', () => {
        void runAction(
          `launchProfile:${prof.id}`,
          () => orca.plugin.request('wb.profile.launch', { profileId: prof.id }),
          (res) => {
            ui.state = res.state
            showToast(res.message, 'success')
          }
        )
      })

      const delBtn = document.createElement('button')
      delBtn.type = 'button'
      delBtn.className = 'icon-btn-sm'
      delBtn.title = '删除窗口'
      delBtn.disabled = busy
      delBtn.appendChild(ICONS.trash())
      delBtn.addEventListener('click', () => openDeleteProfileModal(prof))

      btns.append(runBtn, delBtn)
      item.append(meta, btns)
      el.profilesList.appendChild(item)
    }
  }

  // Diagnostics (tucked inside collapsed <details>)
  el.diagBody.textContent = ''
  const diagRows = [
    [
      'Orca 原生对话 (CodeBuddy CLI)',
      state.current.cliInstalled ? `已就绪 (${state.current.cliPath || 'codebuddy'})` : '未检测到'
    ],
    ['当前凭据文件', state.current.authFilePath || '-'],
    [
      'WorkBuddy 桌面端',
      state.current.binaryInstalled ? state.current.binaryPath || '已安装' : '未检测到'
    ],
    [
      '凭据保护方式',
      state.secretProtection === 'os-keyring'
        ? '系统钥匙串加密'
        : '本机受限文件 (0600)'
    ],
    [
      '后台只读刷新频率',
      state.creditsRefreshMinutes === 0
        ? '仅手动刷新'
        : `每 ${state.creditsRefreshMinutes} 分钟（无刷活跃/签到）`
    ]
  ]
  for (const [k, v] of diagRows) {
    const row = document.createElement('div')
    row.className = 'diag-row'
    const ke = document.createElement('span')
    ke.className = 'diag-key'
    ke.textContent = k
    const ve = document.createElement('span')
    ve.className = 'diag-val'
    ve.textContent = v
    row.append(ke, ve)
    el.diagBody.appendChild(row)
  }
}

/* ---------- Master Render ---------- */
function render() {
  const state = ui.state
  const busy = Boolean(ui.busyAction)
  const isSettings = ui.view === 'settings'

  // Header switching
  el.topbarActionsMain.hidden = isSettings
  el.topbarActionsSettings.hidden = !isSettings
  el.viewMain.hidden = isSettings
  el.viewSettings.hidden = !isSettings

  el.btnAddAccount.disabled = busy
  el.btnAddAccount.setAttribute('aria-expanded', ui.addMenuOpen ? 'true' : 'false')
  el.addAccountMenu.hidden = !ui.addMenuOpen || isSettings
  el.btnRefresh.disabled = busy
  el.btnRefresh.classList.toggle(
    'is-spinning',
    ui.busyAction === 'credits:all' || ui.busyAction === 'refresh:state'
  )

  if (isSettings) {
    el.pageTitle.textContent = '设置与工具'
    el.topbarSub.textContent = '切号偏好 · 桌面端同步 · 独立多开'
    el.brandDot.className = 'brand-dot'
    if (state) renderSettingsView(state)
    return
  }

  el.pageTitle.textContent = 'CodeBuddy'

  // Loading / Error states
  if (ui.loading && !state) {
    el.topbarSub.textContent = '正在读取账号状态…'
    el.brandDot.className = 'brand-dot'
    el.loadingSkeleton.hidden = false
    el.errorView.hidden = true
    el.mainContent.hidden = true
    return
  }

  if (!state) {
    el.topbarSub.textContent = '状态读取异常'
    el.brandDot.className = 'brand-dot is-danger'
    el.loadingSkeleton.hidden = true
    el.errorView.hidden = false
    el.errorDesc.textContent = ui.loadError || '请检查插件服务状态后重试。'
    el.mainContent.hidden = true
    return
  }

  el.loadingSkeleton.hidden = true
  el.errorView.hidden = true
  el.mainContent.hidden = false

  const { accounts, activeAccountId, current, recommendation, pendingOAuth } = state
  const activeAccount = accounts.find((a) => a.id === activeAccountId) || null
  const totals = summarizeTotalCredits(accounts)

  // Header status dot & summary subtitle
  if (activeAccount) {
    const activeTone = getAccountTone(activeAccount, state.lowBalanceThreshold, state.refreshedAt)
    el.brandDot.className = `brand-dot ${activeTone === 'danger' ? 'is-danger' : 'is-online'}`
  } else if (current.found) {
    el.brandDot.className = 'brand-dot is-online'
  } else {
    el.brandDot.className = 'brand-dot'
  }

  if (accounts.length === 0) {
    el.topbarSub.textContent = current.found ? '检测到本机登录，待保存' : '点击右上角登录账号'
  } else if (totals.knownCount > 0) {
    el.topbarSub.textContent = `${accounts.length} 个账号 · 共 ${formatNumber(totals.total)} 积分`
  } else {
    el.topbarSub.textContent = `${accounts.length} 个已保存账号`
  }

  // 1. Pending OAuth Banner
  if (pendingOAuth) {
    el.oauthBanner.hidden = false
    const siteTag = pendingOAuth.site === 'intl' ? '国际版' : '国内版'
    el.oauthTitle.textContent = pendingOAuth.targetLabel
      ? `正在授权「${pendingOAuth.targetLabel}」（${siteTag}）…`
      : `等待浏览器完成登录（${siteTag}）…`
    el.btnOauthCancel.disabled = busy
  } else {
    el.oauthBanner.hidden = true
  }

  // 2. Smart Switch Recommendation Banner
  if (recommendation) {
    el.recBanner.hidden = false
    el.recBanner.className = `banner ${
      recommendation.urgency === 'exhausted'
        ? 'banner-danger'
        : recommendation.urgency === 'expiring-soon'
          ? 'banner-warning'
          : 'banner-accent'
    }`
    el.recTitle.textContent =
      recommendation.urgency === 'exhausted'
        ? '当前账号额度已不足'
        : recommendation.urgency === 'expiring-soon'
          ? '有积分即将到期，建议优先使用'
          : '发现更优可用账号'
    el.recReason.textContent = recommendation.reason
    el.btnSmartSwitch.textContent =
      ui.busyAction === 'smartSwitch' ? '切换中…' : `切到「${recommendation.targetLabel}」`
    el.btnSmartSwitch.disabled = busy
  } else {
    el.recBanner.hidden = true
  }

  // 3. Unsaved Local Login Banner
  if (current.found && !current.matchedAccountId) {
    el.unsavedBanner.hidden = false
    const who = current.meta?.nickname || current.meta?.email || current.meta?.phone || ''
    el.unsavedTitle.textContent = who ? `发现已登录账号「${who}」` : '发现本机已登录账号'
    el.unsavedDesc.textContent = '保存到列表后即可随时切换账号并自动监控剩余积分。'
    el.btnSaveUnsaved.disabled = busy
    el.btnSaveUnsaved.textContent = ui.busyAction === 'capture' ? '保存中…' : '保存账号'
  } else {
    el.unsavedBanner.hidden = true
  }

  // 4. Hero Active Account Card
  renderHeroCard(activeAccount, state)

  // 5. Empty Welcome Card (only when no accounts & not logged in)
  if (accounts.length === 0 && !current.found) {
    el.welcomeSection.hidden = false
    el.btnWelcomeLoginCn.disabled = busy
    el.btnWelcomeLoginIntl.disabled = busy
    el.btnWelcomeDesktop.hidden = !current.binaryInstalled
    el.btnWelcomeDesktop.disabled = busy
  } else {
    el.welcomeSection.hidden = true
  }

  // 6. Accounts List (avoid duplicating active hero account!)
  const sorted = sortAccountsForDisplay(
    accounts,
    activeAccountId,
    recommendation?.targetAccountId ?? null
  )
  const listAccounts = activeAccount ? sorted.filter((a) => a.id !== activeAccount.id) : sorted

  el.accountsList.textContent = ''
  if (listAccounts.length > 0) {
    el.accountsSection.hidden = false
    el.accountsSectionLabel.textContent = activeAccount
      ? `切换其他账号 (${listAccounts.length})`
      : `我的账号 (${listAccounts.length})`
    el.accountsSectionMeta.textContent =
      state.creditsRefreshMinutes > 0 ? `每 ${state.creditsRefreshMinutes} 分钟自动更新` : '手动刷新'

    for (const acc of listAccounts) {
      const isRec = recommendation?.targetAccountId === acc.id
      el.accountsList.appendChild(buildAccountCard(acc, acc.id === activeAccountId, isRec, state))
    }
  } else if (activeAccount) {
    el.accountsSection.hidden = false
    el.accountsSectionLabel.textContent = ''
    el.accountsSectionMeta.textContent = ''
    const tip = document.createElement('div')
    tip.className = 'single-tip'
    tip.textContent = '点击右上角「+ 添加账号」可添加更多账号随时切换'
    el.accountsList.appendChild(tip)
  } else {
    el.accountsSection.hidden = true
  }
}

/* ---------- Static Event Bindings ---------- */
el.btnAddAccount.addEventListener('click', (e) => {
  e.stopPropagation()
  ui.openMenuId = null
  ui.addMenuOpen = !ui.addMenuOpen
  render()
})
el.addAccountMenu.addEventListener('click', (e) => e.stopPropagation())
el.btnAddCn.addEventListener('click', () => void handleStartOAuth(undefined, 'cn'))
el.btnAddIntl.addEventListener('click', () => void handleStartOAuth(undefined, 'intl'))
el.btnRefresh.addEventListener('click', () => void handleRefreshAll())
el.btnOpenSettings.addEventListener('click', () => {
  ui.openMenuId = null
  ui.addMenuOpen = false
  ui.view = 'settings'
  render()
})
el.btnBackMain.addEventListener('click', () => {
  ui.view = 'main'
  render()
})
el.btnRetry.addEventListener('click', () => void loadState(false))

async function copyText(text) {
  if (!text) return false
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Fall back to execCommand inside sandboxed frames where clipboard API may be restricted.
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.focus()
    ta.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    return ok
  } catch {
    return false
  }
}

el.btnOauthOpen.addEventListener('click', () => {
  const url = ui.state?.pendingOAuth?.authUrl
  if (url && orca.shell?.openExternal) {
    void orca.shell.openExternal(url).catch(() => {})
  }
})
el.btnOauthCopy.addEventListener('click', async () => {
  const url = ui.state?.pendingOAuth?.authUrl
  if (!url) return
  const ok = await copyText(url)
  showToast(
    ok
      ? '已复制授权链接，请粘贴到无痕窗口登录，成功后直接关闭窗口（勿点网页退出）'
      : '复制失败，请点击「打开授权页」后手动复制地址栏',
    ok ? 'success' : 'danger'
  )
})
el.btnOauthCancel.addEventListener('click', () => void handleCancelOAuth())
el.btnSmartSwitch.addEventListener('click', () => void handleSmartSwitch())
el.btnSaveUnsaved.addEventListener('click', () => void handleCapture('', '', false))

el.btnWelcomeLoginCn.addEventListener('click', () => void handleStartOAuth(undefined, 'cn'))
el.btnWelcomeLoginIntl.addEventListener('click', () => void handleStartOAuth(undefined, 'intl'))
el.btnWelcomeDesktop.addEventListener('click', () => void handleLaunchClient(false))

el.segExpiring.addEventListener('click', () => {
  if (ui.state?.switchStrategy !== 'expiring-soonest') {
    void handleUpdateSetting({ switchStrategy: 'expiring-soonest' })
  }
})
el.segBalance.addEventListener('click', () => {
  if (ui.state?.switchStrategy !== 'highest-balance') {
    void handleUpdateSetting({ switchStrategy: 'highest-balance' })
  }
})
el.toggleAutoSwitch.addEventListener('change', (e) => {
  void handleUpdateSetting({ autoSwitchOnLowOrExpired: e.target.checked })
})
el.toggleSyncDesktop.addEventListener('change', (e) => {
  void handleUpdateSetting({ syncWorkBuddyDesktop: e.target.checked })
})
el.toggleAutoRestart.addEventListener('change', (e) => {
  void handleUpdateSetting({ autoRestartOnSwitch: e.target.checked })
})
el.btnLaunchDesktop.addEventListener('click', () => {
  void handleLaunchClient(Boolean(ui.state?.current?.running))
})
el.btnCaptureManual.addEventListener('click', () => void handleCapture('', '', false))
el.btnPrepareNew.addEventListener('click', () => openPrepareNewLoginModal())
el.btnNewProfile.addEventListener('click', () => openCreateProfileModal())

el.toastClose.addEventListener('click', hideToast)
el.modalClose.addEventListener('click', closeModal)
el.modalBackdrop.addEventListener('click', (e) => {
  if (e.target === el.modalBackdrop) closeModal()
})

document.addEventListener('click', () => {
  if (ui.openMenuId || ui.addMenuOpen) {
    ui.openMenuId = null
    ui.addMenuOpen = false
    render()
  }
})

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (!el.modalBackdrop.hidden) {
      closeModal()
    } else if (ui.openMenuId || ui.addMenuOpen) {
      ui.openMenuId = null
      ui.addMenuOpen = false
      render()
    }
  }
})

/* ---------- Subscribe to Orca Host Events ---------- */
if (orca?.plugin?.on) {
  orca.plugin.on('wb.state.changed', (next) => {
    ui.state = next
    ui.loading = false
    ui.loadError = null
    render()
  })
}

if (orca?.on) {
  orca.on('theme', () => {
    // CSS custom properties & html.dark/html.light update automatically.
  })
}

void loadState(false)

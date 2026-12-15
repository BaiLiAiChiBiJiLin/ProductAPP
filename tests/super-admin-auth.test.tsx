import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { ConfigProvider } from 'antd'
import { ADMIN_PASSPHRASE_REQUIRED_PREFIX, formatCloudAuthError, isAdminPassphraseRequired } from '../src/services/cloudAuth'

const api = vi.hoisted(() => ({
  register: vi.fn(),
  mode: vi.fn(),
  invoke: vi.fn(),
  exportDiagnostic: vi.fn(),
  profile: vi.fn(),
  logout: vi.fn(),
}))

vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: api.invoke }))
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }))
vi.mock('../src/services/backend', () => ({ storageMode: api.mode, invoke: api.invoke }))
vi.mock('../src/services/cloudAuth', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/services/cloudAuth')>()
  return {
    ...actual,
    getCloudUserProfile: api.profile,
    logoutCloudUser: api.logout,
  }
})
vi.mock('../src/modules/schematic/services/sharedTransferService', () => ({
  initializeSharedUser: api.register,
  validSharedUserName: (name: string) => Boolean(name.trim()),
  currentSharedUser: () => localStorage.getItem('printflow-account-name')?.trim() || '',
  refreshSharedTransfers: vi.fn(),
  sendBatchTransfer: vi.fn(),
  listTransferUsers: vi.fn().mockResolvedValue(['张三', '李四']),
  previewBatchTransfer: vi.fn().mockResolvedValue({ shared: true, assetCount: 2, reviewCount: 0, jobCount: 0 }),
}))
vi.mock('../src/modules', () => ({
  orderModule: { id: 'order', label: '订单' },
  imageEditModule: { id: 'edit', label: '改图' },
  schematicModule: { id: 'schematic', label: '生成示意图' },
  schematicReviewModule: { id: 'schematic-review', label: '示意图审核' },
  impositionModule: { id: 'imposition', label: '生产拼版' },
  acrylicCamModule: { id: 'acrylic-cam', label: '切割在线编程' },
  progressModule: { id: 'progress', label: '进度' },
  SchematicReviewPage: () => null,
  ImpositionPage: () => null,
  AcrylicCamPage: () => null,
}))
vi.mock('../src/modules/schematic/SchematicPage', () => ({
  default: ({ isAdmin }: { isAdmin?: boolean }) => <div>{isAdmin ? '业务页面已加载(超管)' : '业务页面已加载(普通)'}</div>,
}))
vi.mock('../src/modules/settings/SettingsModal', () => ({ default: () => null }))
vi.mock('../src/modules/settings/diagnosticsService', () => ({ exportDiagnosticBundle: api.exportDiagnostic }))
vi.mock('../src/modules/update/UpdateButton', () => ({ default: () => null }))
vi.mock('../src/modules/schematic/services/productConfigService', () => ({ refreshProductConfigs: async () => {} }))
vi.mock('../src/modules/schematic/services/finishService', () => ({ invalidateFinishNames: () => {} }))

import App from '../src/App'
import BatchHistoryPanel from '../src/modules/schematic/history/BatchHistoryPanel'
import WorkDashboardPage from '../src/modules/work-dashboard/WorkDashboardPage'

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  api.mode.mockResolvedValue({ shared: true, environment: 'production', configPath: 'production/config.toml' })
  api.profile.mockResolvedValue({ isAdmin: false })
  api.logout.mockImplementation(async () => {
    localStorage.removeItem('printflow-account-name')
  })
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }),
  })
})
afterEach(cleanup)

describe('cloudAuth helpers', () => {
  test('detects and strips ADMIN_PASSPHRASE_REQUIRED prefix', () => {
    const raw = `${ADMIN_PASSPHRASE_REQUIRED_PREFIX}该账号为超级管理员，请输入管理员口令`
    expect(isAdminPassphraseRequired(raw)).toBe(true)
    expect(formatCloudAuthError(raw)).toBe('该账号为超级管理员，请输入管理员口令')
    expect(isAdminPassphraseRequired('普通错误')).toBe(false)
    expect(formatCloudAuthError(new Error('连接失败'))).toBe('连接失败')
  })
})

describe('App super-admin login and logout flow', () => {
  test('prompts for passphrase when binding an admin account and shows admin badge after verification', async () => {
    api.register.mockImplementation(async (_name: string, passphrase?: string) => {
      if (!passphrase) throw new Error(`${ADMIN_PASSPHRASE_REQUIRED_PREFIX}该账号为超级管理员，请输入管理员口令`)
      if (passphrase !== 'Secret#2026') throw new Error('管理员口令错误')
      return 'shared-root'
    })
    api.profile.mockResolvedValue({ id: '1', name: '老板', isAdmin: true })

    render(<ConfigProvider theme={{ token: { motion: false } }}><App /></ConfigProvider>)
    const userInput = await screen.findByLabelText('首次设置用户名')
    fireEvent.change(userInput, { target: { value: '老板' } })
    fireEvent.click(screen.getByRole('button', { name: '保存用户名' }))

    const passInput = await screen.findByLabelText('管理员口令')
    expect(screen.getByRole('alert').textContent).toContain('请输入管理员口令')
    expect(screen.queryByText('业务页面已加载(超管)')).toBeNull()
    expect(screen.queryByText('工作看板')).toBeNull()

    fireEvent.change(passInput, { target: { value: 'wrong' } })
    fireEvent.click(screen.getByRole('button', { name: /验证并登录/ }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('管理员口令错误'))

    fireEvent.change(passInput, { target: { value: 'Secret#2026' } })
    fireEvent.click(screen.getByRole('button', { name: /验证并登录/ }))

    await screen.findByRole('heading', { name: '工作看板' })
    expect(api.register).toHaveBeenLastCalledWith('老板', 'Secret#2026')
    expect(screen.getByText('超管')).toBeTruthy()
    const nav = within(screen.getByRole('navigation'))
    expect(nav.getAllByRole('button').slice(0, 2).map(button => button.textContent)).toEqual(['工作看板', '订单'])
    expect(nav.getByRole('button', { name: '工作看板' }).classList.contains('active')).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: /拼版完成 · 待导出 PDF/ }))
    const attention = within(screen.getByRole('region', { name: '需要协调' }))
    expect(attention.queryByText('拼版失败')).toBeNull()
    expect(attention.getByText('临近预计发货')).toBeTruthy()

    fireEvent.click(attention.getByRole('button', { name: '查看全部' }))
    expect(attention.getByText('拼版失败')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: /超管/ }))
    fireEvent.click(await screen.findByRole('button', { name: /^退\s*出$/ }))
    await waitFor(() => expect(screen.queryByText('工作看板')).toBeNull())
    expect(api.logout).toHaveBeenCalled()
  })

  test('lets a local user named admin open an unassigned dashboard without administrator access', async () => {
    localStorage.setItem('printflow-account-name', 'admin')
    api.mode.mockResolvedValue({ shared: false })
    api.register.mockResolvedValue('local-root')

    render(<App />)

    await screen.findByText('业务页面已加载(普通)')
    const nav = within(screen.getByRole('navigation'))
    expect(nav.getAllByRole('button').slice(0, 2).map(button => button.textContent)).toEqual(['工作看板', '订单'])
    fireEvent.click(nav.getByRole('button', { name: '工作看板' }))
    expect(screen.getByText('还未分配看板岗位')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '岗位分配' })).toBeNull()
    expect(screen.queryByRole('heading', { name: '各环节积压' })).toBeNull()
  })

  test('loads an employee assignment and picks up a reassignment on refresh', async () => {
    localStorage.setItem('printflow-account-name', '员工')
    localStorage.setItem('printflow-cloud-registration-v2:production:production/config.toml', '员工')
    api.register.mockResolvedValue('shared-root')
    api.profile.mockResolvedValue({ isAdmin: false, dashboardRole: 'schematic' })
    render(<App />)

    await screen.findByText(/我的示意图工作/)
    expect(screen.getByRole('button', { name: /示意图审核.*批/ })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /待导入 DXF.*批/ })).toBeNull()
    api.profile.mockResolvedValue({ isAdmin: false, dashboardRole: 'cutting' })
    fireEvent.click(screen.getByRole('button', { name: /^刷\s*新$/ }))

    await screen.findByText(/我的切割工作/)
    expect(screen.getByRole('button', { name: /待导入 DXF.*批/ })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /示意图审核.*批/ })).toBeNull()
    expect(screen.queryByRole('button', { name: '岗位分配' })).toBeNull()
  })
})

test.each([
  ['image-edit', /我的订单图片编辑工作/, /订单图片编辑.*批/],
  ['schematic', /我的示意图工作/, /生成示意图.*批/],
  ['imposition', /我的拼版工作/, /待导出 PDF.*批/],
  ['cutting', /我的切割工作/, /待导出 NC.*批/],
] as const)('shows the %s employee dashboard and its assigned stages', (scope, description, stage) => {
  render(<WorkDashboardPage scope={scope} />)
  expect(screen.getByText(description)).toBeTruthy()
  expect(screen.getByRole('button', { name: stage })).toBeTruthy()
  expect(screen.queryByText('木屿工作室 · PF-1215-12')).toBeNull()
})

test('lets an administrator assign a shared user to one of the employee dashboards', async () => {
  api.invoke.mockImplementation(async (command: string) => command === 'list_dashboard_users'
    ? [{ id: '12', name: '李四', dashboardRole: null }]
    : undefined)
  render(<ConfigProvider theme={{ token: { motion: false } }}><WorkDashboardPage scope="overall" /></ConfigProvider>)

  fireEvent.click(screen.getByRole('button', { name: '岗位分配' }))
  const dialog = await screen.findByRole('dialog', { name: '分配看板岗位' })
  await waitFor(() => expect(within(dialog).getByRole('combobox', { name: '员工' }).getAttribute('disabled')).toBeNull())
  fireEvent.mouseDown(within(dialog).getByRole('combobox', { name: '员工' }))
  fireEvent.click(await screen.findByText('李四', { selector: '.ant-select-item-option-content' }))
  fireEvent.mouseDown(within(dialog).getByRole('combobox', { name: '岗位' }))
  fireEvent.click(await screen.findByText('切割', { selector: '.ant-select-item-option-content' }))
  fireEvent.click(within(dialog).getByRole('button', { name: /^保\s*存$/ }))

  await within(dialog).findByText('李四的看板岗位已更新')
  expect(api.invoke).toHaveBeenCalledWith('save_dashboard_user_role', { id: '12', dashboardRole: 'cutting' })
})

test('refreshes the work dashboard snapshot without clearing the selected stage or trend date', async () => {
  render(<WorkDashboardPage scope="overall" />)
  const stage = screen.getByRole('button', { name: /拼版完成 · 待导出 PDF/ })
  const trendDay = screen.getByRole('button', { name: /^12\/10 新增/ })
  const refresh = screen.getByRole('button', { name: /^刷\s*新$/ })
  fireEvent.click(stage)
  fireEvent.click(trendDay)

  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    vi.setSystemTime(new Date(2030, 0, 1, 9, 8, 7))
    fireEvent.click(refresh)
    await waitFor(() => expect(screen.getByRole('status', { name: '看板刷新时间' }).textContent).toContain('09:08:07'))
    expect(stage.getAttribute('aria-pressed')).toBe('true')
    expect(trendDay.getAttribute('aria-pressed')).toBe('true')
  } finally {
    vi.useRealTimers()
  }
})

describe('BatchHistoryPanel super-admin view', () => {
  test('displays owner badges and owner filter dropdown for super admin', async () => {
    api.invoke.mockImplementation(async (command: string) => {
      if (command === 'list_batches') {
        return {
          records: [
            { id: 'b1', savedAt: '2026-12-07T00:00:00.000Z', customerName: '客户A', assetCount: 3, ownerName: '张三' },
            { id: 'b2', savedAt: '2026-12-07T00:00:00.000Z', customerName: '客户B', assetCount: 1, ownerName: '李四' },
          ],
          total: 2,
          page: 1,
          pageSize: 12,
          owners: ['张三', '李四'],
        }
      }
      if (command === 'load_batch_thumbnails') return []
      return undefined
    })

    render(
      <BatchHistoryPanel
        active
        openingId={null}
        progress={{ completed: 0, total: 0 }}
        onOpen={() => {}}
        userName="老板"
        isAdmin
      />,
    )

    await screen.findByText('归属：张三')
    expect(screen.getByText('归属：李四')).toBeTruthy()
    expect(screen.getByRole('combobox', { name: '按所属用户筛选' })).toBeTruthy()
  })
})

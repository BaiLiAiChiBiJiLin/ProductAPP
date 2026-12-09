import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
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

    render(<App />)
    const userInput = await screen.findByLabelText('首次设置用户名')
    fireEvent.change(userInput, { target: { value: '老板' } })
    fireEvent.click(screen.getByRole('button', { name: '保存用户名' }))

    const passInput = await screen.findByLabelText('管理员口令')
    expect(screen.getByRole('alert').textContent).toContain('请输入管理员口令')
    expect(screen.queryByText('业务页面已加载(超管)')).toBeNull()

    fireEvent.change(passInput, { target: { value: 'wrong' } })
    fireEvent.click(screen.getByRole('button', { name: /验证并登录/ }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('管理员口令错误'))

    fireEvent.change(passInput, { target: { value: 'Secret#2026' } })
    fireEvent.click(screen.getByRole('button', { name: /验证并登录/ }))

    await screen.findByText('业务页面已加载(超管)')
    expect(api.register).toHaveBeenLastCalledWith('老板', 'Secret#2026')
    expect(screen.getByText('超管')).toBeTruthy()
  })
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

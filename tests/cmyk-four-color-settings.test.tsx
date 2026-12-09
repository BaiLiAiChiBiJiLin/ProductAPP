import { ConfigProvider } from 'antd'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest'
import SettingsModal from '../src/modules/settings/SettingsModal'
import { normalizePublicProductOptions } from '../src/modules/schematic/services/publicProductOptionService'
import { readCmykBackConfig, resetCmykBackConfig } from '../src/modules/imposition/cmykBackConfig'

const api = vi.hoisted(() => ({ invoke: vi.fn(), open: vi.fn(), refresh: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: api.invoke }))
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: api.open }))
vi.mock('../src/services/backend', async () => {
  const core = await import('@tauri-apps/api/core')
  return { invoke: core.invoke, storageMode: async () => ({ shared: false }) }
})
vi.mock('../src/modules/schematic/hooks/usePublicProductConfigs', () => ({
  default: (enabled = true) => ({
    products: enabled ? mockPublicProducts : [],
    loading: false,
    error: '',
    refreshing: false,
    refresh: api.refresh,
  }),
}))

const mockPublicProducts = normalizePublicProductOptions({
  success: true,
  categories: [
    {
      name: 'pins',
      titleZh: '徽章/别针',
      products: [
        { productId: 'P46', titleZh: '透明亚克力别针', options: [] },
        { productId: 'P47', titleZh: '彩窗亚克力别针', options: [] },
      ],
    },
    {
      name: 'keychains',
      titleZh: '钥匙扣',
      products: [
        { productId: 'P31', titleZh: '透明亚克力钥匙扣', options: [] },
      ],
    },
  ],
  uncategorizedProducts: [],
})

beforeAll(() => {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation(query => ({
      matches: false, media: query, addListener: vi.fn(), removeListener: vi.fn(),
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
    })),
  })
  const getComputedStyle = window.getComputedStyle
  vi.spyOn(window, 'getComputedStyle').mockImplementation(element => getComputedStyle(element))
})

beforeEach(() => {
  localStorage.clear()
  resetCmykBackConfig()
  api.invoke.mockReset().mockResolvedValue({
    historyDirectory: 'D:\\PrintFlow\\assets',
    defaultHistoryDirectory: 'D:\\PrintFlow\\assets',
  })
  api.refresh.mockReset().mockResolvedValue(undefined)
})

afterEach(cleanup)

test('settings four-color config lists collapsible public categories and products checked by default and persists toggles', async () => {
  render(<ConfigProvider theme={{ token: { motion: false } }}><SettingsModal open onClose={() => {}}/></ConfigProvider>)
  fireEvent.click(await screen.findByRole('button', { name: '四色配置' }))

  // Collapsed by default
  const expandPins = await screen.findByRole('button', { name: '展开产品大类 徽章/别针' })
  expect(expandPins.getAttribute('aria-expanded')).toBe('false')
  expect(screen.queryByRole('checkbox', { name: '徽章/别针 - 透明亚克力别针' })).toBeNull()
  expect(screen.getByLabelText('四色配置统计').textContent).toContain('带四色 3/3')

  // Expand single category
  fireEvent.click(expandPins)
  const pinCheckbox = (await screen.findByRole('checkbox', { name: '徽章/别针 - 透明亚克力别针' })) as HTMLInputElement
  const coloredPinCheckbox = screen.getByRole('checkbox', { name: '徽章/别针 - 彩窗亚克力别针' }) as HTMLInputElement
  expect(pinCheckbox.checked).toBe(true)
  expect(coloredPinCheckbox.checked).toBe(true)
  expect(screen.queryByRole('checkbox', { name: '钥匙扣 - 透明亚克力钥匙扣' })).toBeNull()

  // Expand all / collapse all
  fireEvent.click(screen.getByRole('button', { name: '全部展开' }))
  const keychainCheckbox = screen.getByRole('checkbox', { name: '钥匙扣 - 透明亚克力钥匙扣' }) as HTMLInputElement
  expect(keychainCheckbox.checked).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: '全部折叠' }))
  expect(screen.queryByRole('checkbox', { name: '钥匙扣 - 透明亚克力钥匙扣' })).toBeNull()

  // Re-expand pins and uncheck single product
  fireEvent.click(screen.getByRole('button', { name: '展开产品大类 徽章/别针' }))
  const pinAgain = screen.getByRole('checkbox', { name: '徽章/别针 - 透明亚克力别针' }) as HTMLInputElement
  fireEvent.click(pinAgain)
  expect(pinAgain.checked).toBe(false)
  expect(readCmykBackConfig().omittedProductIds).toEqual(['public:p46'])
  expect(screen.getByLabelText('四色配置统计').textContent).toContain('已去背面四色 1 项')

  // Filter to omitted products auto-expands matching categories
  fireEvent.click(screen.getByRole('button', { name: '折叠产品大类 徽章/别针' }))
  fireEvent.click(screen.getByText('已去四色 (1)'))
  expect(screen.getByRole('checkbox', { name: '徽章/别针 - 透明亚克力别针' })).toBeTruthy()
  expect(screen.queryByRole('checkbox', { name: '钥匙扣 - 透明亚克力钥匙扣' })).toBeNull()

  // Switch back to all and uncheck whole category directly from header
  fireEvent.click(screen.getByText('全部 (3)'))
  const pinsMaster = screen.getByRole('checkbox', { name: '全选产品大类 徽章/别针' }) as HTMLInputElement
  fireEvent.click(pinsMaster) // indeterminate -> checks all in category
  expect(readCmykBackConfig().omittedProductIds).toEqual([])
  fireEvent.click(pinsMaster) // checked -> unchecks all in category
  expect(readCmykBackConfig().omittedProductIds).toEqual(['public:p46', 'public:p47'])

  // Restore all
  fireEvent.click(screen.getByRole('button', { name: '恢复全部带四色' }))
  await waitFor(() => expect(readCmykBackConfig().omittedProductIds).toEqual([]))
  fireEvent.click(screen.getByRole('button', { name: '展开产品大类 徽章/别针' }))
  expect((screen.getByRole('checkbox', { name: '徽章/别针 - 透明亚克力别针' }) as HTMLInputElement).checked).toBe(true)
})

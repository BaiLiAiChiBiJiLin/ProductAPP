import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'

vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => false, invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }))
vi.mock('@tauri-apps/api/webview', () => ({
  getCurrentWebview: () => ({ onDragDropEvent: async () => () => {} }),
}))
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn(), save: vi.fn() }))
vi.mock('../src/services/backend', () => ({
  invoke: vi.fn(),
  storageMode: async () => ({ shared: false }),
}))
vi.mock('../src/services/localSyncState', async () =>
  (await import('./helpers/localSyncStateMock')).browserLocalSyncStateMock()
)
vi.mock('react-konva', () => ({
  Stage: ({ children }: { children?: React.ReactNode }) => (
    <div data-testid="mock-konva-stage">{children}</div>
  ),
  Layer: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  Group: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  Line: () => null,
  Circle: () => null,
  Rect: () => null,
  Text: () => null,
}))

import App from '../src/App'
import AcrylicCamPage from '../src/modules/acrylic-cam/AcrylicCamPage'
import { SAMPLE_DXF_PRESETS } from '../src/modules/acrylic-cam/cam'

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('printflow-account-name', 'tester')
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn(() => ({
      matches: false,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('AcrylicCAM module integration', () => {
  it('places 切割在线编程 directly after 生产拼版 and before 生产进度 in top navigation', () => {
    render(<App />)
    const navButtons = Array.from(document.querySelectorAll('nav.workflow button')).map(
      (btn) => btn.textContent?.trim()
    )
    const impositionIdx = navButtons.indexOf('生产拼版')
    const camIdx = navButtons.indexOf('切割在线编程')
    const progressIdx = navButtons.indexOf('生产进度')

    expect(impositionIdx).toBeGreaterThan(-1)
    expect(camIdx).toBe(impositionIdx + 1)
    expect(progressIdx).toBe(camIdx + 1)
  })

  it('switches into 切割在线编程 workbench and opens Tool Library and CIMCO backplot modals', () => {
    render(<App />)
    fireEvent.click(screen.getByRole('button', { name: '切割在线编程' }))

    expect(screen.getByRole('button', { name: '导入 DXF' })).toBeTruthy()
    expect(screen.getByText('工艺方案模板')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: /刀库管理/ }))
    expect(screen.getByRole('dialog', { name: '刀库管理' })).toBeTruthy()
    fireEvent.click(screen.getByTitle('关闭'))
    expect(screen.queryByRole('dialog', { name: '刀库管理' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /刀路模拟/ }))
    expect(screen.getByRole('dialog', { name: 'NC 刀路反绘仿真' })).toBeTruthy()
  }, 15_000)

  it('imports a DXF file, computes toolpaths, and opens G-code preview', async () => {
    const { container } = render(<AcrylicCamPage active />)
    const input = container.querySelector('input[type="file"][accept=".dxf"]') as HTMLInputElement
    expect(input).toBeTruthy()

    const sampleDxf = SAMPLE_DXF_PRESETS[0].dxfContent
    const file = new File([sampleDxf], 'sample-keychain.dxf', { type: 'text/plain' })
    Object.defineProperty(file, 'text', { value: async () => sampleDxf })

    fireEvent.change(input, { target: { files: [file] } })

    expect(await screen.findByText('sample-keychain.dxf')).toBeTruthy()
    const previewBtn = screen.getByRole('button', { name: /查看 NC 代码/ }) as HTMLButtonElement
    expect(previewBtn.disabled).toBe(false)

    fireEvent.click(previewBtn)
    expect(screen.getByRole('dialog', { name: 'G 代码预览' })).toBeTruthy()
  })

  it('shows confirmation modal with saved path after exporting JSON backup or NC', async () => {
    const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock')
    const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    try {
      const { container } = render(<AcrylicCamPage active />)

      fireEvent.click(screen.getByRole('button', { name: /导出同步/ }))
      const jsonDialog = await screen.findByRole('dialog')
      expect(within(jsonDialog).getByText('配置同步包导出成功')).toBeTruthy()
      expect(within(jsonDialog).getByText('AcrylicCAM_全量配置同步包.json')).toBeTruthy()
      fireEvent.click(within(jsonDialog).getByRole('button', { name: '知道了' }))

      const input = container.querySelector('input[type="file"][accept=".dxf"]') as HTMLInputElement
      const sampleDxf = SAMPLE_DXF_PRESETS[0].dxfContent
      const file = new File([sampleDxf], 'test-part.dxf', { type: 'text/plain' })
      Object.defineProperty(file, 'text', { value: async () => sampleDxf })
      fireEvent.change(input, { target: { files: [file] } })

      expect(await screen.findByText('test-part.dxf')).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: /一键导出 \.NC/ }))
      const ncDialog = await screen.findByRole('dialog')
      expect(within(ncDialog).getByText('NC 程序导出成功')).toBeTruthy()
    } finally {
      createUrlSpy.mockRestore()
      revokeUrlSpy.mockRestore()
      clickSpy.mockRestore()
    }
  })
})

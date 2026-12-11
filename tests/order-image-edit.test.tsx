import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { ImageEditPage, type ImageEditService } from '../src/modules/image-edit'
import type { ImportedArtwork, ProcessedArtwork } from '../src/modules/image-edit/types'

const original: ImportedArtwork = {
  revision: 1, fileName: '立式亚克力.psd', widthPx: 1200, heightPx: 800,
  thumbnailDataUrl: 'data:image/png;base64,b3JpZ2luYWw=', compressed: true,
}
const second: ImportedArtwork = { ...original, revision: 2, fileName: '第二张.png', widthPx: 400, heightPx: 800 }
const processed: ProcessedArtwork = {
  revision: 10, viewBox: [-2, -2, 64, 44], placement: [0, 0, 60, 40],
  artworkClip: 'M0 0 H60 V40 H0 Z', strokes: [{ path: 'M-2 -2 H62 V42 H-2 Z', color: '#ff0000', width: 0.076 }],
  baseOutline: 'M-2 -2 H62 V42 H-2 Z', baseClip: 'M0 0 H60 V40 H0 Z',
  baseGeometry: [[[[-2, -2], [62, -2], [62, 42], [-2, 42], [-2, -2]]]],
  holes: [{ x: 30, y: -1 }], whiteInkDataUrl: 'data:image/png;base64,aW5r',
}

function mockService(): ImageEditService {
  return {
    available: () => true,
    selectFiles: vi.fn().mockResolvedValue(['first.psd', 'broken.pdf', 'second.png']),
    importArtwork: vi.fn(async (path: string) => {
      if (path === 'broken.pdf') throw new Error('PDF 无法读取')
      return path === 'first.psd' ? original : second
    }),
    loadPreview: vi.fn().mockResolvedValue('data:image/png;base64,bG9hZGVk'),
    removeArtworks: vi.fn().mockResolvedValue(undefined),
    processArtwork: vi.fn().mockResolvedValue(processed),
    exportArtwork: vi.fn().mockResolvedValue(true),
  }
}

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({
    matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {},
  }))
})
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

async function importBatch(service: ImageEditService) {
  render(<ImageEditPage service={service} />)
  fireEvent.click(screen.getByRole('button', { name: '导入图稿' }))
  return screen.findByRole('button', { name: '打开 第二张.png' })
}

async function selectMode(control: string, label: string) {
  const input = screen.getByRole('combobox', { name: control })
  fireEvent.mouseDown(input)
  const popup = await waitFor(() => {
    const list = document.getElementById(input.getAttribute('aria-controls') ?? '')
    if (!list) throw new Error('加工方式下拉列表未打开')
    return list
  })
  fireEvent.click(await within(popup).findByRole('option', { name: label, exact: true }))
}

test('a batch keeps all valid thumbnails, lets users switch sources and releases removed files', async () => {
  const service = mockService()
  const next = await importBatch(service)
  expect(screen.getByRole('button', { name: '打开 立式亚克力.psd' }).getAttribute('aria-pressed')).toBe('true')
  expect(await screen.findByText(/1 张图稿导入失败/)).toBeTruthy()
  fireEvent.click(next)
  await waitFor(() => expect(service.loadPreview).toHaveBeenCalledWith(2))
  expect(screen.queryByRole('spinbutton', { name: '巡边外扩（mm）' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '巡边', exact: true }))
  expect(await screen.findByRole('spinbutton', { name: '巡边外扩（mm）' })).toBeTruthy()
  expect(Number((screen.getByRole('spinbutton', { name: '图稿宽度（mm）' }) as HTMLInputElement).value)).toBe(30)
  fireEvent.click(screen.getByRole('button', { name: '移除 第二张.png' }))
  await waitFor(() => expect(service.removeArtworks).toHaveBeenCalledWith([2]))
  expect(screen.queryByRole('button', { name: '打开 第二张.png' })).toBeNull()
  expect(screen.getByRole('button', { name: '打开 立式亚克力.psd' }).getAttribute('aria-pressed')).toBe('true')
})

test('imports use the current batch default and changing one artwork leaves other modes intact', async () => {
  const service = mockService()
  render(<ImageEditPage service={service} />)
  await selectMode('导入默认加工方式', '巡边+插口')
  fireEvent.click(screen.getByRole('button', { name: '导入图稿' }))
  const secondThumb = await screen.findByRole('button', { name: '打开 第二张.png' })
  await waitFor(() => expect(service.processArtwork).toHaveBeenLastCalledWith(1, expect.objectContaining({ mode: 'standee' })))

  await selectMode('当前图加工方式', '巡边+孔')
  await waitFor(() => expect(service.processArtwork).toHaveBeenLastCalledWith(1, expect.objectContaining({ mode: 'roundHole' })))
  fireEvent.click(secondThumb)
  await waitFor(() => expect(service.processArtwork).toHaveBeenLastCalledWith(2, expect.objectContaining({ mode: 'standee' })))

  await selectMode('导入默认加工方式', '巡边')
  vi.mocked(service.selectFiles).mockResolvedValueOnce(['third.png'])
  vi.mocked(service.importArtwork).mockResolvedValueOnce({ ...second, revision: 3, fileName: '第三张.png' })
  fireEvent.click(screen.getByRole('button', { name: '添加图稿' }))
  fireEvent.click(await screen.findByRole('button', { name: '打开 第三张.png' }))
  await waitFor(() => expect(service.processArtwork).toHaveBeenLastCalledWith(3, expect.objectContaining({ mode: 'outline' })))
  fireEvent.click(screen.getByRole('button', { name: '打开 立式亚克力.psd' }))
  await waitFor(() => expect(service.processArtwork).toHaveBeenLastCalledWith(1, expect.objectContaining({ mode: 'roundHole' })))
})

test('tools switch the inspector and feed the SVG preview without converting artwork again', async () => {
  const service = mockService()
  await importBatch(service)
  const canvas = screen.getByRole('img', { name: '图稿 SVG 画布' })
  await waitFor(() => expect(canvas.querySelector('path[stroke="#ff0000"]')).toBeTruthy())
  fireEvent.click(screen.getByText('孔/插口', { exact: true }))
  expect(screen.getByRole('heading', { name: '孔与插口' })).toBeTruthy()
  expect(screen.getByRole('spinbutton', { name: '台阶高度（mm）' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: /标准圆孔/ }))
  await waitFor(() => expect(service.processArtwork).toHaveBeenCalledWith(1, expect.objectContaining({ mode: 'roundHole', holeOuterDiameterMm: 7 })))
  fireEvent.click(screen.getByRole('button', { name: '重置孔位：顶部' }))
  const handle = screen.getByLabelText('拖动圆孔')
  expect(handle.querySelectorAll('.order-image-attachment-outline')).toHaveLength(2)
  fireEvent.keyDown(handle, { key: 'ArrowRight', shiftKey: true })
  expect(handle.getAttribute('transform')).toBe('translate(31 1.5)')
  expect(service.processArtwork).toHaveBeenCalledTimes(2)
  fireEvent.click(screen.getByRole('button', { name: '完成', exact: true }))
  await waitFor(() => expect(service.processArtwork).toHaveBeenCalledWith(1, expect.objectContaining({
    mode: 'roundHole', widthMm: 60, heightMm: 40, holeDiameterMm: 3.5, holeOuterDiameterMm: 7,
    position: { x: 31, y: 1.5 },
  })))
  await waitFor(() => expect(handle.querySelector('.order-image-attachment-outline')).toBeNull())

  fireEvent.click(screen.getByText('背景', { exact: true }))
  fireEvent.click(screen.getByText('纯色', { exact: true }))
  fireEvent.click(screen.getByRole('button', { name: '背景色 #F8DDEA' }))
  expect(canvas.querySelector('rect[fill="#F8DDEA"]')).toBeTruthy()
  fireEvent.click(screen.getByText('白墨', { exact: true }))
  const white = screen.getByRole('img', { name: '白墨画布' })
  await waitFor(() => expect(white.querySelector('image[opacity="0.38"]')).toBeTruthy())
  fireEvent.click(screen.getByRole('switch', { name: '生成白墨' }))
  expect(white.querySelector('image')).toBeNull()
  await waitFor(() => expect(service.processArtwork).toHaveBeenCalledWith(1, expect.objectContaining({ whiteInk: false })))
  expect(service.importArtwork).toHaveBeenCalledTimes(3)
})

test('a stepped standee snaps along the bottom, ignores vertical keys, and fuses only on Complete', async () => {
  const service = mockService()
  await importBatch(service)
  const canvas = screen.getByRole('img', { name: '图稿 SVG 画布' })
  await waitFor(() => expect(canvas.querySelector('path[stroke]')).toBeTruthy())
  fireEvent.click(screen.getByText('孔/插口', { exact: true }))
  fireEvent.click(screen.getByRole('button', { name: /标准插口/ }))
  const slot = screen.getByLabelText('拖动插口')
  expect(slot.querySelector('path.order-image-attachment-outline')?.getAttribute('d')).toContain('Q')
  expect(slot.getAttribute('transform')).toBe('translate(30 42)')
  fireEvent.keyDown(slot, { key: 'ArrowUp' })
  expect(slot.getAttribute('transform')).toBe('translate(30 42)')
  const position = screen.getByRole<HTMLInputElement>('spinbutton', { name: '位置 X（mm）' })
  fireEvent.focus(position)
  fireEvent.change(position, { target: { value: '99' } })
  expect(slot.getAttribute('transform')).toBe('translate(30 42)')
  fireEvent.blur(position)
  expect(slot.getAttribute('transform')).toBe('translate(52.2 42)')
  vi.stubGlobal('DOMPoint', class {
    constructor(readonly x: number, readonly y: number) {}
    matrixTransform() { return this }
  })
  Object.assign(slot.parentElement!, { getScreenCTM: () => ({ inverse: () => ({}) }) })
  fireEvent.pointerDown(slot, { pointerId: 7, button: 0, clientX: 52, clientY: 42 })
  fireEvent.pointerUp(canvas, { pointerId: 7, button: 0, clientX: 44, clientY: 18 })
  expect(slot.getAttribute('transform')).toBe('translate(44.2 42)')
  expect(service.processArtwork).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('button', { name: '完成', exact: true }))
  await waitFor(() => expect(service.processArtwork).toHaveBeenCalledWith(1, expect.objectContaining({
    mode: 'standee', standeeWidthMm: 15.6, standeeStepHeightMm: 4, position: { x: 44.2, y: 42 },
  })))
})

test('cutline export uses the selected artwork revision and current background', async () => {
  const service = mockService()
  await importBatch(service)
  const canvas = screen.getByRole('img', { name: '图稿 SVG 画布' })
  await waitFor(() => expect(canvas.querySelector('path[stroke="#ff0000"]')).toBeTruthy())
  fireEvent.click(screen.getByText('背景', { exact: true }))
  fireEvent.click(screen.getByText('渐变', { exact: true }))
  fireEvent.click(screen.getByRole('button', { name: '导出', exact: true }))
  fireEvent.click(await screen.findByRole('menuitem', { name: '切割 SVG' }))
  await screen.findByText('图稿已导出')
  expect(service.exportArtwork).toHaveBeenCalledWith(1, 10, 'cutline', original.fileName, expect.objectContaining({ mode: 'gradient' }))

  let completeProcessing: (output: ProcessedArtwork) => void
  vi.mocked(service.processArtwork).mockReturnValueOnce(new Promise(resolve => { completeProcessing = resolve }))
  fireEvent.click(screen.getByText('白墨', { exact: true }))
  fireEvent.click(screen.getByRole('switch', { name: '生成白墨' }))
  fireEvent.click(screen.getByRole('button', { name: '导出', exact: true }))
  await screen.findByRole('menuitem', { name: '图稿 PNG' })
  expect(screen.queryByRole('menuitem', { name: '切割 SVG' })).toBeNull()
  completeProcessing!({ ...processed, revision: 11, whiteInkDataUrl: null })
})

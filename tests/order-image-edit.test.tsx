import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { ImageEditPage, type ImageEditService } from '../src/modules/image-edit'
import {
  applySmoothBrush, contourToSvgPath, deleteVertex, deleteVertices, extractControlNodes,
  fuseContourWithAttachmentsSvgPath, insertVertexOnEdge, moveVertex, removeSmallSelfIntersections,
  simplifyContour, smoothContour,
} from '../src/modules/image-edit/contourEditing'
import { initialOptions } from '../src/modules/image-edit/imageEditSettings'
import type { ArtworkBatch, Contour, ImportedArtwork, ProcessedArtwork } from '../src/modules/image-edit/types'

const original: ImportedArtwork = {
  revision: 1, fileName: '立式亚克力.psd', widthPx: 1200, heightPx: 800,
  thumbnailDataUrl: 'data:image/png;base64,b3JpZ2luYWw=', compressed: true,
}
const second: ImportedArtwork = { ...original, revision: 2, fileName: '第二张.png', widthPx: 400, heightPx: 800 }
const processed: ProcessedArtwork = {
  viewBox: [-2, -2, 64, 44], placement: [0, 0, 60, 40],
  artworkClip: 'M0 0 H60 V40 H0 Z',
  strokes: [{ path: 'M-2 -2 H62 V42 H-2 Z M30 -2.5 A1.5 1.5 0 1 0 30 0.5 Z', color: '#ff0000', width: 0.076 }],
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

async function triggerImport(modeLabel?: '巡边' | '巡边 + 孔' | '巡边 + 插口') {
  fireEvent.click(screen.getByRole('button', { name: '导入图稿' }))
  const dialog = await screen.findByRole('dialog', { name: '选择导入加工类型' })
  if (modeLabel) {
    fireEvent.click(within(dialog).getByRole('radio', { name: modeLabel, exact: true }))
  }
  fireEvent.click(within(dialog).getByRole('button', { name: '选择图稿文件' }))
}

async function importBatch(service: ImageEditService, modeLabel?: '巡边' | '巡边 + 孔' | '巡边 + 插口') {
  render(<ImageEditPage service={service} />)
  await triggerImport(modeLabel)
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
  expect(await screen.findByRole('spinbutton', { name: '巡边外扩（mm）' })).toBeTruthy()
  expect(Number((screen.getByRole('spinbutton', { name: '图稿宽度（mm）' }) as HTMLInputElement).value)).toBe(30)
  fireEvent.click(screen.getByRole('button', { name: '移除 第二张.png' }))
  await waitFor(() => expect(service.removeArtworks).toHaveBeenCalledWith([2]))
  expect(screen.queryByRole('button', { name: '打开 第二张.png' })).toBeNull()
  expect(screen.getByRole('button', { name: '打开 立式亚克力.psd' }).getAttribute('aria-pressed')).toBe('true')
})

test('supports batch drag-and-drop import with processing mode selection', async () => {
  const service = mockService()
  const { container } = render(<ImageEditPage service={service} />)
  const workspace = container.querySelector('.order-image-workspace')!
  const file1 = Object.assign(new File(['a'], 'first.psd'), { path: 'first.psd' })
  const file2 = Object.assign(new File(['b'], 'second.png'), { path: 'second.png' })
  fireEvent.drop(workspace, { dataTransfer: { files: [file1, file2], types: ['Files'] } })

  const dialog = await screen.findByRole('dialog', { name: '选择导入加工类型' })
  expect(within(dialog).getByText(/已拖入 2 张图稿/)).toBeTruthy()
  fireEvent.click(within(dialog).getByRole('radio', { name: '巡边 + 孔', exact: true }))
  fireEvent.click(within(dialog).getByRole('button', { name: '确认导入（2 张）' }))

  await screen.findByRole('button', { name: '打开 第二张.png' })
  expect(service.selectFiles).not.toHaveBeenCalled()
  await waitFor(() => expect(service.processArtwork).toHaveBeenCalledWith(1, expect.objectContaining({
    mode: 'roundHole',
    holeDiameterMm: 3,
    holeOuterDiameterMm: 7,
  })))
})

test('import modal lets users choose processing mode on import and changing one artwork leaves others intact', async () => {
  const service = mockService()
  render(<ImageEditPage service={service} />)
  await triggerImport('巡边 + 插口')
  const secondThumb = await screen.findByRole('button', { name: '打开 第二张.png' })
  await waitFor(() => expect(service.processArtwork).toHaveBeenLastCalledWith(1, expect.objectContaining({ mode: 'standee' })))

  await selectMode('当前图加工方式', '巡边+孔')
  await waitFor(() => expect(service.processArtwork).toHaveBeenLastCalledWith(1, expect.objectContaining({ mode: 'roundHole' })))
  fireEvent.click(secondThumb)
  await waitFor(() => expect(service.processArtwork).toHaveBeenLastCalledWith(2, expect.objectContaining({ mode: 'standee' })))

  vi.mocked(service.selectFiles).mockResolvedValueOnce(['third.png'])
  vi.mocked(service.importArtwork).mockResolvedValueOnce({ ...second, revision: 3, fileName: '第三张.png' })
  await triggerImport('巡边')
  fireEvent.click(await screen.findByRole('button', { name: '打开 第三张.png' }))
  await waitFor(() => expect(service.processArtwork).toHaveBeenLastCalledWith(3, expect.objectContaining({ mode: 'outline' })))
  const count = vi.mocked(service.processArtwork).mock.calls.length
  fireEvent.click(screen.getByRole('button', { name: '打开 立式亚克力.psd' }))
  await screen.findByText(/预览约/)
  expect(service.processArtwork).toHaveBeenCalledTimes(count)
})

test('supports 3/7mm default round holes, omits X/Y coordinate inputs, and allows adding/removing multiple holes', async () => {
  const service = mockService()
  await importBatch(service, '巡边 + 孔')
  const canvas = screen.getByRole('img', { name: '图稿 SVG 画布' })
  await waitFor(() => expect(canvas.querySelector('path[stroke="#ff0000"]')).toBeTruthy())

  fireEvent.click(screen.getByText('孔/插口', { exact: true }))
  expect(screen.queryByRole('spinbutton', { name: '位置 X（mm）' })).toBeNull()
  expect(screen.queryByRole('button', { name: '恢复自动位置' })).toBeNull()
  expect(Number((screen.getByRole('spinbutton', { name: '内径（mm）' }) as HTMLInputElement).value)).toBe(3)
  expect(Number((screen.getByRole('spinbutton', { name: '外径（mm）' }) as HTMLInputElement).value)).toBe(7)

  expect(screen.getByRole('heading', { name: '孔位列表（1）' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '添加孔位' }))
  expect(screen.getByRole('heading', { name: '孔位列表（2）' })).toBeTruthy()
  expect(screen.getByLabelText('拖动圆孔 1')).toBeTruthy()
  expect(screen.getByLabelText('拖动圆孔 2')).toBeTruthy()

  expect(screen.queryByRole('button', { name: '完成', exact: true })).toBeNull()
  await waitFor(() => expect(service.processArtwork).toHaveBeenLastCalledWith(1, expect.objectContaining({
    mode: 'roundHole',
    holes: expect.arrayContaining([
      expect.objectContaining({ id: 'hole-1', diameterMm: 3, outerDiameterMm: 7 }),
      expect.objectContaining({ id: 'hole-2', diameterMm: 3, outerDiameterMm: 7 }),
    ]),
  })))

  fireEvent.click(screen.getByRole('button', { name: '删除孔 2' }))
  expect(screen.getByRole('heading', { name: '孔位列表（1）' })).toBeTruthy()
  fireEvent.change(screen.getByRole('spinbutton', { name: '内径（mm）' }), { target: { value: '4' } })
  await waitFor(() => expect(service.processArtwork).toHaveBeenLastCalledWith(1, expect.objectContaining({
    holes: [expect.objectContaining({ id: 'hole-1', diameterMm: 4 })],
  })))
})

test('places contour toolbar outside artwork stage and keeps holes/standee intact after one-click smooth', async () => {
  const service = mockService()
  const { container } = render(<ImageEditPage service={service} />)
  await triggerImport('巡边 + 孔')
  await screen.findByRole('button', { name: '打开 第二张.png' })
  const canvas = screen.getByRole('img', { name: '图稿 SVG 画布' })
  await waitFor(() => expect(canvas.querySelector('path[stroke="#ff0000"]')).toBeTruthy())

  const toolbar = screen.getByLabelText('巡边画布工具栏')
  const stage = container.querySelector('.order-image-stage')!
  expect(stage.contains(toolbar)).toBe(false)
  expect(screen.queryByRole('button', { name: '推拉线条' })).toBeNull()

  fireEvent.click(screen.getByRole('button', { name: '一键平滑' }))
  await waitFor(() => expect(service.processArtwork).toHaveBeenLastCalledWith(1, expect.objectContaining({
    mode: 'roundHole',
    customOutline: expect.any(Array),
    customOutlineReferenceSize: [60, 40],
  })))
  expect(screen.getByRole('button', { name: '恢复自动巡边' })).toBeTruthy()
  // The rendered SVG cutline must come from backend `output.strokes` (which includes the fused hole `A1.5 1.5`), never overwritten by hole-less customOutline!
  expect(canvas.querySelector('path[stroke="#ff0000"]')?.getAttribute('d')).toContain('A1.5 1.5')

  // Now sweep the Smooth Brush (`平滑`) directly across the top edge and verify the hole stays fused BOTH during pointer drag AND after pointerUp!
  vi.stubGlobal('DOMPoint', class {
    constructor(readonly x: number, readonly y: number) {}
    matrixTransform() { return this }
  })
  const contentGroup = canvas.querySelector('g')!
  Object.assign(contentGroup, { getScreenCTM: () => ({ inverse: () => ({}) }) })
  fireEvent.click(screen.getByRole('button', { name: '平滑笔刷' }))
  fireEvent.pointerDown(canvas, { pointerId: 11, button: 0, clientX: 28, clientY: -2 })
  fireEvent.pointerMove(canvas, { pointerId: 11, button: 0, clientX: 32, clientY: -2 })
  // During active smooth-brush dragging, Clipper2 fuses outer support + inner hole -> 2 closed `Z` subpaths!
  const duringBrushD = canvas.querySelector('path[stroke="#ff0000"]')?.getAttribute('d') ?? ''
  expect((duringBrushD.match(/Z/g) ?? []).length).toBeGreaterThanOrEqual(2)
  fireEvent.pointerUp(canvas, { pointerId: 11, button: 0, clientX: 33, clientY: -2 })
  await waitFor(() => expect(canvas.querySelector('path[stroke="#ff0000"]')?.getAttribute('d')).toContain('A1.5 1.5'))

  fireEvent.click(screen.getByRole('button', { name: '撤销', exact: true }))
  await waitFor(() => {
    const calls = vi.mocked(service.processArtwork).mock.calls
    const lastOptions = calls[calls.length - 1][1]
    expect(lastOptions.customOutline).toBeUndefined()
  })

  fireEvent.click(screen.getByRole('button', { name: '重做', exact: true }))
  await waitFor(() => expect(service.processArtwork).toHaveBeenLastCalledWith(1, expect.objectContaining({
    customOutline: expect.any(Array),
  })))

  fireEvent.click(screen.getByRole('button', { name: '恢复自动巡边' }))
  await waitFor(() => {
    const calls = vi.mocked(service.processArtwork).mock.calls
    const lastOptions = calls[calls.length - 1][1]
    expect(lastOptions.customOutline).toBeUndefined()
  })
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
  await waitFor(() => expect(service.processArtwork).toHaveBeenCalledWith(1, expect.objectContaining({
    mode: 'roundHole', holeDiameterMm: 3, holeOuterDiameterMm: 7,
  })))
  fireEvent.click(screen.getByRole('button', { name: '重置孔位：顶部' }))
  const handle = screen.getByLabelText('拖动圆孔')
  expect(handle.querySelectorAll('.order-image-attachment-outline')).toHaveLength(2)
  fireEvent.keyDown(handle, { key: 'ArrowRight', shiftKey: true })
  expect(handle.getAttribute('transform')).toBe('translate(31 1.5)')
  expect(screen.queryByRole('button', { name: '完成', exact: true })).toBeNull()
  await waitFor(() => expect(service.processArtwork).toHaveBeenCalledWith(1, expect.objectContaining({
    mode: 'roundHole', widthMm: 60, heightMm: 40, holeDiameterMm: 3, holeOuterDiameterMm: 7,
    position: { x: 31, y: 1.5 },
  })))
  expect(handle.querySelector('.order-image-attachment-outline')).toBeTruthy()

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

test('a stepped standee snaps along the bottom, ignores vertical keys, and applies after pointer release', async () => {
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
  fireEvent.keyDown(slot, { key: 'ArrowRight', shiftKey: true })
  expect(slot.getAttribute('transform')).toBe('translate(31 42)')
  vi.stubGlobal('DOMPoint', class {
    constructor(readonly x: number, readonly y: number) {}
    matrixTransform() { return this }
  })
  Object.assign(slot.parentElement!, { getScreenCTM: () => ({ inverse: () => ({}) }) })
  fireEvent.pointerDown(slot, { pointerId: 7, button: 0, clientX: 31, clientY: 42 })
  fireEvent.pointerUp(canvas, { pointerId: 7, button: 0, clientX: 44, clientY: 18 })
  expect(slot.getAttribute('transform')).toBe('translate(44 42)')
  expect(screen.queryByRole('button', { name: '完成', exact: true })).toBeNull()
  await waitFor(() => expect(service.processArtwork).toHaveBeenCalledWith(1, expect.objectContaining({
    mode: 'standee', standeeWidthMm: 15.6, standeeStepHeightMm: 4, position: { x: 44, y: 42 },
  })))
})

test('cutline export uses the selected source, full settings and current background', async () => {
  const service = mockService()
  await importBatch(service)
  const canvas = screen.getByRole('img', { name: '图稿 SVG 画布' })
  await waitFor(() => expect(canvas.querySelector('path[stroke="#ff0000"]')).toBeTruthy())
  const bridgeWidth = screen.getByRole<HTMLInputElement>('spinbutton', { name: '连接桥宽（mm）' })
  expect(Number(bridgeWidth.value)).toBe(5)
  fireEvent.change(bridgeWidth, { target: { value: '0' } })
  await waitFor(() => expect(service.processArtwork).toHaveBeenLastCalledWith(1, expect.objectContaining({ bridgeWidthMm: 0 })))
  fireEvent.click(screen.getByText('背景', { exact: true }))
  fireEvent.click(screen.getByText('渐变', { exact: true }))
  fireEvent.click(screen.getByRole('button', { name: '导出 SVG' }))
  await screen.findByText('图稿已导出')
  expect(service.exportArtwork).toHaveBeenCalledWith(1, expect.objectContaining({ widthMm: 60, whiteInk: true, bridgeWidthMm: 0 }), 'cutline', original.fileName, expect.objectContaining({ mode: 'gradient' }))

  let completeProcessing: (output: ProcessedArtwork) => void
  vi.mocked(service.processArtwork).mockReturnValueOnce(new Promise(resolve => { completeProcessing = resolve }))
  fireEvent.click(screen.getByText('白墨', { exact: true }))
  fireEvent.click(screen.getByRole('switch', { name: '生成白墨' }))
  expect(screen.getByRole<HTMLButtonElement>('button', { name: '导出 SVG' }).disabled).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: '更多导出格式' }))
  await screen.findByRole('menuitem', { name: '图稿 PNG' })
  expect(screen.queryByRole('menuitem', { name: '切割 SVG' })).toBeNull()
  completeProcessing!({ ...processed, whiteInkDataUrl: null })
})

test('batch sends all checked sources, including unvisited ones, and keeps only failures checked', async () => {
  const service = mockService()
  const send = vi.fn(async ({ onResult }: ArtworkBatch) => {
    onResult(1)
    onResult(2, '轮廓为空')
  })
  render(<ImageEditPage service={service} onImportToSchematic={send} />)
  const next = screen.getByRole<HTMLButtonElement>('button', { name: /导入示意图/ })
  expect(next.disabled).toBe(true)
  await triggerImport()
  await screen.findByText(/预览约/)
  fireEvent.change(screen.getByRole('spinbutton', { name: '连接桥宽（mm）' }), { target: { value: '3' } })
  expect(next.textContent).toContain('（2）')
  expect(service.processArtwork).toHaveBeenCalledWith(1, expect.objectContaining({ whiteInk: false }))
  fireEvent.click(screen.getByRole('checkbox', { name: '全选' }))
  expect(next.disabled).toBe(true)
  fireEvent.click(screen.getByRole('checkbox', { name: '选择 立式亚克力.psd' }))
  expect(next.textContent).toContain('（1）')
  fireEvent.click(screen.getByRole('checkbox', { name: '全选' }))
  fireEvent.click(screen.getByText('孔/插口', { exact: true }))
  fireEvent.click(screen.getByRole('button', { name: /标准插口/ }))
  expect(next.disabled).toBe(false)
  fireEvent.click(screen.getByText('背景', { exact: true }))
  fireEvent.click(screen.getByText('图片', { exact: true }))
  expect(next.disabled).toBe(true)
  vi.mocked(service.selectFiles).mockResolvedValueOnce(['background.png'])
  vi.mocked(service.importArtwork).mockResolvedValueOnce({ ...second, revision: 3, fileName: '背景.png' })
  fireEvent.click(screen.getByRole('button', { name: '导入背景图片' }))
  await waitFor(() => expect(next.disabled).toBe(false))
  fireEvent.click(next)
  await screen.findByText(/轮廓为空/)
  expect(send.mock.calls[0][0].items).toMatchObject([
    { sourceRevision: 1, options: { mode: 'standee', widthMm: 60, bridgeWidthMm: 3 }, background: { mode: 'image', imageRevision: 3 } },
    { sourceRevision: 2, options: { mode: 'outline', widthMm: 30, bridgeWidthMm: 5 }, background: { mode: 'none' } },
  ])
  expect(send.mock.calls[0][0].items[0].background).not.toHaveProperty('image')
  expect(next.textContent).toContain('（1）')
  expect(screen.getByRole<HTMLInputElement>('checkbox', { name: '选择 第二张.png' }).checked).toBe(true)
  expect(service.exportArtwork).not.toHaveBeenCalled()
})

test('smoothing reduces jagged edges while keeping the original nodes and major bends', () => {
  // Build a 40x40 rounded shape with dense 0.3mm vertices and a 4mm-wide jagged sawtooth bump on top
  const ring: [number, number][] = []
  for (let i = 0; i <= 60; i += 1) {
    const x = (40 * i) / 60
    const bump = x >= 16 && x <= 24 ? (i % 2 === 0 ? 3.2 : -1.8) : 0
    ring.push([x, bump])
  }
  ring.push([40, 40], [0, 40], ring[0])
  const jagged: Contour = [[ring]]

  let brushed = applySmoothBrush(jagged, { x: 18, y: 0.5 }, 5)
  brushed = applySmoothBrush(brushed, { x: 22, y: 0.5 }, 5)
  const brushedTopMax = Math.max(...brushed[0][0].filter(([x, y]) => x >= 16 && x <= 24 && y < 15).map(([, y]) => Math.abs(y)))
  expect(brushedTopMax).toBeLessThan(3.2)
  expect(brushed[0][0]).toHaveLength(ring.length)
  expect(brushed[0][0][0]).toEqual(ring[0])

  const smoothed = smoothContour(jagged, 1.35)
  const smoothedTopMax = Math.max(...smoothed[0][0].filter(([x, y]) => x >= 16 && x <= 24 && y < 15).map(([, y]) => Math.abs(y)))
  expect(smoothedTopMax).toBeLessThan(1.4)
  expect(smoothed[0][0]).toHaveLength(ring.length)

  const square: Contour = [[[[0, 0], [20, 0], [20, 20], [0, 20], [0, 0]]]]
  const svgPath = contourToSvgPath(smoothed)
  expect(svgPath).toContain('M ')
  expect(svgPath).toContain(' C ')

  const denseCircle: [number, number][] = []
  for (let i = 0; i < 120; i += 1) {
    const a = (Math.PI * 2 * i) / 120
    denseCircle.push([30 + 20 * Math.cos(a), 30 + 20 * Math.sin(a)])
  }
  denseCircle.push(denseCircle[0])
  const sparse = extractControlNodes([[denseCircle]])
  expect(sparse[0][0].length).toBeLessThan(denseCircle.length)
  expect(sparse[0][0].length).toBeGreaterThan(20)

  const dense: Contour = [[[[0, 0], [5, 0.05], [10, 0], [15, -0.04], [20, 0], [20, 20], [0, 20], [0, 0]]]]
  const simplified = simplifyContour(dense, 0.2)
  expect(simplified[0][0].length).toBeLessThan(dense[0][0].length)

  const inserted = insertVertexOnEdge(square, 0, 0, 0, { x: 5, y: 0 })
  expect(inserted[0][0].length).toBe(6)
  const moved = moveVertex(inserted, { polyIndex: 0, ringIndex: 0, vertexIndex: 1 }, { x: 5, y: -3 })
  expect(moved[0][0][1]).toEqual([5, -3])
  const deleted = deleteVertex(moved, { polyIndex: 0, ringIndex: 0, vertexIndex: 1 })
  expect(deleted[0][0].length).toBe(5)

  const spiked: Contour = [[[[0, 0], [8, 0], [10, 6], [12, 0], [20, 0], [20, 20], [0, 20], [0, 0]]]]
  const batchDeleted = deleteVertices(spiked, [
    { polyIndex: 0, ringIndex: 0, vertexIndex: 1 },
    { polyIndex: 0, ringIndex: 0, vertexIndex: 2 },
    { polyIndex: 0, ringIndex: 0, vertexIndex: 3 },
  ])
  expect(batchDeleted[0][0].length).toBe(5)

  const pinchedRing: [number, number][] = [[0, 0], [12, 0], [10, -2], [8, 2], [20, 0], [20, 20], [0, 20], [0, 0]]
  const cleaned = removeSmallSelfIntersections(pinchedRing)
  expect(cleaned.length).toBeLessThan(pinchedRing.length)

  // Verify Clipper2 real-time attachment fusion preserves round holes and standee tabs
  const holeOpts = initialOptions({ widthPx: 600, heightPx: 600 }, 'roundHole')
  const fusedHolePath = fuseContourWithAttachmentsSvgPath(
    square,
    holeOpts,
    [{ id: 'hole-1', x: 10, y: 0, diameterMm: 3, outerDiameterMm: 7, edgeClearanceMm: 2 }],
    { x: 10, y: 20 },
  )
  expect((fusedHolePath.match(/Z/g) ?? []).length).toBe(2)

  const standeeOpts = initialOptions({ widthPx: 600, heightPx: 600 }, 'standee')
  const fusedStandeePath = fuseContourWithAttachmentsSvgPath(
    [[[[0, 0], [40, 0], [40, 40], [0, 40], [0, 0]]]],
    standeeOpts,
    [],
    { x: 20, y: 42 },
  )
  expect((fusedStandeePath.match(/Z/g) ?? []).length).toBe(1)
  // Standee tab extends 4mm below y=40 (down to y=44)
  expect(fusedStandeePath).toContain(' 44')

  // Repeated smoothing must keep both convex and concave features.
  const shapeWithBarrelAndValley: Contour = [[[
    [0, 0], [15, 0], [20, 10], [25, 0], [40, 0],
    [40, 28], [54, 28], [54, 32], [40, 32],
    [40, 40], [0, 40], [0, 0],
  ]]]
  let multiSmoothed = shapeWithBarrelAndValley
  for (let i = 0; i < 12; i += 1) {
    multiSmoothed = smoothContour(multiSmoothed, 1.35, shapeWithBarrelAndValley, 2)
  }
  expect(multiSmoothed[0][0]).toHaveLength(shapeWithBarrelAndValley[0][0].length)
  expect(multiSmoothed[0][0][2]).toEqual([20, 10])
  expect(multiSmoothed[0][0][6]).toEqual([54, 28])
  expect(multiSmoothed[0][0][7]).toEqual([54, 32])

  let multiBrushed = shapeWithBarrelAndValley
  for (let i = 0; i < 25; i += 1) {
    multiBrushed = applySmoothBrush(multiBrushed, { x: 54, y: 30 }, 5, 0.88, shapeWithBarrelAndValley, 2)
  }
  expect(multiBrushed[0][0]).toEqual(shapeWithBarrelAndValley[0][0])

  const narrowTip: Contour = [[[[0, 0], [9, 0], [10, -8], [11, 0], [20, 0], [20, 20], [0, 20], [0, 0]]]]
  expect(smoothContour(narrowTip)[0][0][2]).toEqual([10, -8])
})

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { ImageEditPage, type ImageEditService } from '../src/modules/image-edit'
import {
  applyPushBrush, applySmoothBrush, contourToSvgPath, deleteVertex, deleteVertices, extractControlNodes,
  insertVertexOnEdge, moveVertex, removeSmallSelfIntersections, simplifyContour, smoothContour,
} from '../src/modules/image-edit/contourEditing'
import type { ArtworkBatch, Contour, ImportedArtwork, ProcessedArtwork } from '../src/modules/image-edit/types'

const original: ImportedArtwork = {
  revision: 1, fileName: '立式亚克力.psd', widthPx: 1200, heightPx: 800,
  thumbnailDataUrl: 'data:image/png;base64,b3JpZ2luYWw=', compressed: true,
}
const second: ImportedArtwork = { ...original, revision: 2, fileName: '第二张.png', widthPx: 400, heightPx: 800 }
const processed: ProcessedArtwork = {
  viewBox: [-2, -2, 64, 44], placement: [0, 0, 60, 40],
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

test('supports adding, moving, and removing multiple round holes', async () => {
  const service = mockService()
  await importBatch(service, '巡边 + 孔')
  const canvas = screen.getByRole('img', { name: '图稿 SVG 画布' })
  await waitFor(() => expect(canvas.querySelector('path[stroke="#ff0000"]')).toBeTruthy())

  fireEvent.click(screen.getByText('孔/插口', { exact: true }))
  expect(screen.getByRole('heading', { name: '孔位列表（1）' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '添加孔位' }))
  expect(screen.getByRole('heading', { name: '孔位列表（2）' })).toBeTruthy()
  expect(screen.getByLabelText('拖动圆孔 1')).toBeTruthy()
  expect(screen.getByLabelText('拖动圆孔 2')).toBeTruthy()

  fireEvent.click(screen.getByRole('button', { name: '完成', exact: true }))
  await waitFor(() => expect(service.processArtwork).toHaveBeenLastCalledWith(1, expect.objectContaining({
    mode: 'roundHole',
    holes: expect.arrayContaining([
      expect.objectContaining({ id: 'hole-1' }),
      expect.objectContaining({ id: 'hole-2' }),
    ]),
  })))

  fireEvent.click(screen.getByRole('button', { name: '删除孔 2' }))
  expect(screen.getByRole('heading', { name: '孔位列表（1）' })).toBeTruthy()
})

test('supports interactive contour editing actions with undo, redo, and reset', async () => {
  const service = mockService()
  await importBatch(service)
  const canvas = screen.getByRole('img', { name: '图稿 SVG 画布' })
  await waitFor(() => expect(canvas.querySelector('path[stroke="#ff0000"]')).toBeTruthy())

  fireEvent.click(screen.getByRole('button', { name: '一键平滑' }))
  await waitFor(() => expect(service.processArtwork).toHaveBeenLastCalledWith(1, expect.objectContaining({
    customOutline: expect.any(Array),
    customOutlineReferenceSize: [60, 40],
  })))
  expect(screen.getByRole('button', { name: '恢复自动巡边' })).toBeTruthy()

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

test('cutline export uses the selected source, full settings and current background', async () => {
  const service = mockService()
  await importBatch(service)
  const canvas = screen.getByRole('img', { name: '图稿 SVG 画布' })
  await waitFor(() => expect(canvas.querySelector('path[stroke="#ff0000"]')).toBeTruthy())
  fireEvent.click(screen.getByText('背景', { exact: true }))
  fireEvent.click(screen.getByText('渐变', { exact: true }))
  fireEvent.click(screen.getByRole('button', { name: '导出 SVG' }))
  await screen.findByText('图稿已导出')
  expect(service.exportArtwork).toHaveBeenCalledWith(1, expect.objectContaining({ widthMm: 60, whiteInk: true }), 'cutline', original.fileName, expect.objectContaining({ mode: 'gradient' }))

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
  expect(next.textContent).toContain('（2）')
  expect(service.processArtwork).toHaveBeenCalledWith(1, expect.objectContaining({ whiteInk: false }))
  fireEvent.click(screen.getByRole('checkbox', { name: '全选' }))
  expect(next.disabled).toBe(true)
  fireEvent.click(screen.getByRole('checkbox', { name: '选择 立式亚克力.psd' }))
  expect(next.textContent).toContain('（1）')
  fireEvent.click(screen.getByRole('checkbox', { name: '全选' }))
  fireEvent.click(screen.getByText('孔/插口', { exact: true }))
  fireEvent.click(screen.getByRole('button', { name: /标准插口/ }))
  expect(next.disabled).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: '完成' }))
  await waitFor(() => expect(next.disabled).toBe(false))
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
    { sourceRevision: 1, options: { mode: 'standee', widthMm: 60 }, background: { mode: 'image', imageRevision: 3 } },
    { sourceRevision: 2, options: { mode: 'outline', widthMm: 30 }, background: { mode: 'none' } },
  ])
  expect(send.mock.calls[0][0].items[0].background).not.toHaveProperty('image')
  expect(next.textContent).toContain('（1）')
  expect(screen.getByRole<HTMLInputElement>('checkbox', { name: '选择 第二张.png' }).checked).toBe(true)
  expect(service.exportArtwork).not.toHaveBeenCalled()
})

test('contourEditing geometry operations produce smooth cubic Bezier curves, sparse nodes, and anti-spike push', () => {
  const square: Contour = [[[[0, 0], [10, 0], [20, 0], [20, 20], [0, 20], [0, 0]]]]
  const pushed = applyPushBrush(square, { x: 10, y: 0 }, { x: 10, y: -4 }, 8)
  expect(pushed[0][0].some(([, y]) => y < -1)).toBe(true)
  const svgPath = contourToSvgPath(pushed)
  expect(svgPath).toContain('M ')
  expect(svgPath).toContain(' C ')

  const spiked: Contour = [[[[0, 0], [8, 0], [10, 6], [12, 0], [20, 0], [20, 20], [0, 20], [0, 0]]]]
  const locallySmoothed = applySmoothBrush(spiked, { x: 10, y: 6 }, 5, 0.7)
  expect(locallySmoothed[0][0][2][1]).toBeLessThan(4.5)

  const globallySmoothed = smoothContour(spiked, 2, 0.42)
  expect(globallySmoothed[0][0][2][1]).toBeLessThan(4.5)

  const batchDeleted = deleteVertices(spiked, [
    { polyIndex: 0, ringIndex: 0, vertexIndex: 1 },
    { polyIndex: 0, ringIndex: 0, vertexIndex: 2 },
    { polyIndex: 0, ringIndex: 0, vertexIndex: 3 },
  ])
  expect(batchDeleted[0][0].length).toBe(5)

  // Dense circle (120 points) keeps shape faithfully while removing only redundant micro-vertices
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
  expect(inserted[0][0].length).toBe(7)
  const moved = moveVertex(inserted, { polyIndex: 0, ringIndex: 0, vertexIndex: 1 }, { x: 5, y: -3 })
  expect(moved[0][0][1]).toEqual([5, -3])
  const deleted = deleteVertex(moved, { polyIndex: 0, ringIndex: 0, vertexIndex: 1 })
  expect(deleted[0][0].length).toBe(6)

  const pinchedRing: [number, number][] = [[0, 0], [12, 0], [10, -2], [8, 2], [20, 0], [20, 20], [0, 20], [0, 0]]
  const cleaned = removeSmallSelfIntersections(pinchedRing)
  expect(cleaned.length).toBeLessThan(pinchedRing.length)
})

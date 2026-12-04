import { loadAssetSvg } from '../src/modules/schematic/services/assetSvgService'
vi.mock('../src/services/backend', async () => { const core = await import('@tauri-apps/api/core'); return { invoke: core.invoke, storageMode: async () => ({ shared: false }) } })
vi.mock('../src/services/localSyncState', async () => (await import('./helpers/localSyncStateMock')).browserLocalSyncStateMock())
import type { ComponentProps } from 'react'
import { ConfigProvider } from 'antd'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { artworkBounds, defaultLayoutBounds, GROUP_GAP, HEADER_BLOCK_HEIGHT, type Asset } from '../src/model'
import { paginateAssets } from '../src/modules/schematic/services/paginationService'
import { emptyArrangementDisplayState, restoreArrangementDisplay } from '../src/modules/schematic/services/arrangementDisplayState'
import { createReviewRecord, exportAndRecord, loadReviewRecord, saveReviewRecord, deleteReviewRecord, type SchematicReviewRecord } from '../src/modules/schematic-review/reviewRecords'
import type ArrangePage from '../src/modules/schematic/ArrangePage'

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), save: vi.fn(), exportPdf: vi.fn(), exportPage: vi.fn(), arrange: vi.fn(), autoArrange: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: mocks.invoke }))
vi.mock('@tauri-apps/plugin-dialog', () => ({ save: mocks.save, open: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }))
vi.mock('@tauri-apps/api/webview', () => ({ getCurrentWebview: () => ({ onDragDropEvent: async () => () => {} }) }))
vi.mock('../src/modules/schematic/services/exportService', () => ({ exportPdf: mocks.exportPdf, exportPage: mocks.exportPage }))
vi.mock('../src/modules/schematic/services/productConfigService', () => ({ loadProductConfigs: async () => [], refreshProductConfigs: async () => {}, PRODUCT_CONFIGS_UPDATED_EVENT: 'configs' }))
vi.mock('../src/modules/schematic/services/finishService', () => ({ loadFinishNames: async () => ({}), invalidateFinishNames: () => {} }))
vi.mock('../src/modules/update/UpdateButton', () => ({ default: () => null }))
vi.mock('../src/modules/feature-tour', () => ({ FeatureTour: () => null, listFeatureTours: () => [] }))
vi.mock('../src/modules/schematic/components/UploadPanel', () => ({ default: () => null }))
vi.mock('../src/modules/schematic/services/paginationService', async importOriginal => ({ ...await importOriginal<object>(), autoArrangePages: mocks.autoArrange }))
vi.mock('../src/modules/schematic/ArrangePage', () => ({ default: (props: ComponentProps<typeof ArrangePage>) => {
  mocks.arrange(props)
  return <div>{props.context}<span>恢复的排列页</span><button onClick={() => props.onExport('pdf', props.displayState.dimensionDisplayOverrides)}>导出测试 PDF</button>
    <button onClick={() => props.onExport('png', props.displayState.dimensionDisplayOverrides)}>导出测试 PNG</button>
    <button onClick={() => props.onSave?.()}>保存测试布局</button>
    <button onClick={() => props.onChangeItem({ ...props.pages[0].items[0], x: 123 })}>移动主图</button>
    <button onClick={() => props.onDisplayStateChange(previous => ({ ...previous, visualScales: new Map([[props.pages[0].items[0].id, 2]]) }))}>放大主图</button>
  </div>
} }))
import SchematicPage from '../src/modules/schematic/SchematicPage'
import SchematicReviewPage from '../src/modules/schematic-review/SchematicReviewPage'
import App from '../src/App'

const asset: Asset = { id: 'asset-1', name: 'proof.svg', productId: 'a', width: 42.756, height: 59.789, svg: '<svg/>', previewUrl: '', thumbnailUrl: '', note: '原始备注', attributes: { QT: '0' } }
function fixture() {
  const pages = paginateAssets([asset])
  const item = pages[0].items[0]
  item.x = 77; item.y = 203; item.rulerHeightRange = [0.2, 0.85]; item.rulerUnit = 'cm'
  item.svgLayerIds = ['svg-layer-0', 'svg-layer-1']
  item.backSvg = '<svg><rect fill="red"/><circle fill="blue"/></svg>'
  if (pages[0].imageGroups?.[0].details) pages[0].imageGroups[0].details.note = '双击编辑后的备注'
  const display = emptyArrangementDisplayState()
  display.zoom = 1.4
  display.visualScales.set(item.id, 1.6)
  display.accessoryVisuals.set(`${pages[0].imageGroups![0].id}:accessory`, { scale: 1.2, x: 9, y: -4 })
  display.accessoryVisuals.set(`${pages[0].imageGroups![0].id}:note`, { scale: 0.8, x: -2, y: 7 })
  display.dimensionDisplayOverrides.set(item.id, { decimalPlaces: 0, precision: 'default' })
  return createReviewRecord({ assets: [asset], pages: [...pages, { id: 2, name: '保留空页', items: [] }], activePage: 1,
    metadata: { customerName: '审核客户', drawingDate: '2026-10-06', estimatedShipDate: '', designer: '设计师' },
    layoutBounds: { ...defaultLayoutBounds, left: 13 }, arrangementSort: 'upload', defaultArrangementIds: [asset.id] }, display, 'pdf', 'C:\\proof.pdf')
}
const summary = (record: SchematicReviewRecord) => ({ id: record.id, savedAt: record.savedAt, output: record.output, format: record.format, paymentStatus: record.paymentStatus, customerName: record.metadata.customerName, pageCount: record.pages.length, imageCount: 1 })
const latestArrange = () => mocks.arrange.mock.calls.at(-1)![0] as ComponentProps<typeof ArrangePage>
const layoutPreferenceKey = 'printflow-schematic-layout-bounds'

it('PDF export asks first and overwrites the current review only after successful export', async () => {
  const record = fixture(), onSaved = vi.fn()
  record.paymentStatus = 'paid'
  record.sourceRecordId = 'original-review'
  let complete!: () => void
  mocks.exportPdf.mockReturnValue(new Promise<void>(resolve => { complete = resolve }))
  render(<SchematicPage initialRecord={record} onRecordSaved={onSaved}/>)
  fireEvent.click(screen.getByText('移动主图'))
  fireEvent.click(screen.getByText('导出测试 PDF'))
  expect(await screen.findByText('是否生成新的示意图审核记录？')).toBeTruthy()
  expect(mocks.save).not.toHaveBeenCalled()
  expect(mocks.exportPdf).not.toHaveBeenCalled()
  expect(screen.queryByRole('button', { name: '仅导出 PDF' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '导出 PDF', exact: true }))
  await waitFor(() => expect(mocks.exportPdf).toHaveBeenCalledOnce())
  expect(mocks.invoke.mock.calls.some(([command]) => command === 'save_schematic_review')).toBe(false)
  expect(onSaved).not.toHaveBeenCalled()
  await act(async () => complete())
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce())
  const updated = mocks.invoke.mock.calls.find(([command]) => command === 'save_schematic_review')![1].record as SchematicReviewRecord
  expect(updated).toMatchObject({ id: record.id, paymentStatus: 'paid', sourceRecordId: 'original-review' })
  expect(updated.pages[0].items[0].x).toBe(123)
  expect(updated.display).toEqual(record.display)
  fireEvent.click(screen.getByText('保存测试布局'))
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(2))
  const identities = mocks.invoke.mock.calls.filter(([command]) => command === 'save_schematic_review').map(([,args]) => args.record.id)
  expect(identities).toEqual([record.id,record.id])
})

it('canceling the PDF record question does not write either a file or a review', async () => {
  render(<SchematicPage initialRecord={fixture()}/>)
  fireEvent.click(screen.getByText('导出测试 PDF'))
  const dialog = await screen.findByRole('dialog', { name: '导出 PDF' })
  fireEvent.click(within(dialog).getByRole('button', { name: /^取\s*消$/ }))
  expect(mocks.save).not.toHaveBeenCalled()
  expect(mocks.exportPdf).not.toHaveBeenCalled()
  expect(mocks.invoke.mock.calls.some(([command]) => command === 'save_schematic_review')).toBe(false)
})

it('deleting the active blank page selects a surviving page and persists the shorter page list', async () => {
  render(<SchematicPage initialRecord={{ ...fixture(), activePage: 2 }}/>)
  act(() => latestArrange().onDeletePage?.(2))
  expect(latestArrange().activePage).toBe(1)
  expect(latestArrange().pages.map(page => page.id)).toEqual([1])
  act(() => fireEvent.keyDown(window, { key: 'z', ctrlKey: true }))
  expect(latestArrange().pages.map(page => page.id)).toEqual([1, 2])
  expect(latestArrange().activePage).toBe(2)
  act(() => latestArrange().onDeletePage?.(2))
  fireEvent.click(screen.getByText('保存测试布局'))
  await waitFor(() => expect(mocks.invoke.mock.calls.some(([command]) => command === 'save_schematic_review')).toBe(true))
  expect(mocks.invoke.mock.calls.find(([command]) => command === 'save_schematic_review')![1].record.pages).toHaveLength(1)
})

it('pool deletion removes every placement of the asset and retains unrelated assets', async () => {
  const record = fixture()
  record.sourceBatchId = 'another-users-private-batch'
  record.assets.push({ ...asset, id: 'keep-unused', name: '保留的图片' })
  render(<SchematicPage initialRecord={record}/>)
  await act(async () => { await latestArrange().onDeleteAsset?.(asset.id) })
  expect(latestArrange().assets.map(asset => asset.id)).toEqual(['keep-unused'])
  expect(latestArrange().pages.flatMap(page => page.items)).toHaveLength(0)
  expect(latestArrange().pages.flatMap(page => page.imageGroups ?? [])).toHaveLength(0)
  act(() => fireEvent.keyDown(window, { key: 'z', ctrlKey: true }))
  expect(latestArrange().pages.flatMap(page => page.items)).toHaveLength(0)
  expect(mocks.invoke.mock.calls.some(([command]) => ['delete_asset', 'delete_batch', 'save_batch'].includes(command))).toBe(false)
  fireEvent.click(screen.getByText('保存测试布局'))
  await waitFor(() => expect(mocks.invoke.mock.calls.some(([command]) => command === 'save_schematic_review')).toBe(true))
  expect(mocks.invoke.mock.calls.find(([command]) => command === 'save_schematic_review')![1].record.assets.map((asset: Asset) => asset.id)).toEqual(['keep-unused'])
})

it('re-exporting a review refreshes a reused resource ID instead of restoring cached old artwork', async () => {
  const record = fixture()
  record.assets[0].svg = 'printflow-review:r1'
  let artwork = '<svg>old artwork</svg>'
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === 'load_schematic_review') return record
    if (command === 'load_schematic_review_resource') return new TextEncoder().encode(artwork).buffer
    if (command === 'save_schematic_review') artwork = '<svg>new artwork</svg>'
  })
  expect(await loadAssetSvg((await loadReviewRecord(record.id)).assets[0])).toBe('<svg>old artwork</svg>')
  await saveReviewRecord({ ...record, assets: [{ ...record.assets[0], svg: '<svg>new artwork</svg>' }] })
  expect(await loadAssetSvg((await loadReviewRecord(record.id)).assets[0])).toBe('<svg>new artwork</svg>')
})

it('an old resource read cannot contaminate a review after a newer save completes', async () => {
  const record = fixture()
  record.assets[0].svg = 'printflow-review:r1'
  let finishOld!: (value: ArrayBuffer) => void
  let resourceReads = 0
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === 'load_schematic_review') return record
    if (command === 'load_schematic_review_resource') {
      resourceReads++
      if (resourceReads === 1) return new Promise<ArrayBuffer>(resolve => { finishOld = resolve })
      return new TextEncoder().encode('<svg>new artwork</svg>').buffer
    }
  })
  const oldLoad = loadReviewRecord(record.id).then(record => loadAssetSvg(record.assets[0]))
  await waitFor(() => expect(resourceReads).toBe(1))
  await saveReviewRecord(record)
  const newLoad = loadReviewRecord(record.id).then(record => loadAssetSvg(record.assets[0]))
  finishOld(new TextEncoder().encode('<svg>old artwork</svg>').buffer)
  await oldLoad
  expect(await newLoad).toBe('<svg>new artwork</svg>')
  expect(await loadAssetSvg((await loadReviewRecord(record.id)).assets[0])).toBe('<svg>new artwork</svg>')
})

it('a refreshed review revision uses new resources and deletion invalidates its cached artwork', async () => {
  let record = fixture()
  record.assets[0].svg = 'printflow-review:r1'
  let artwork = '<svg>old artwork</svg>'
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === 'load_schematic_review') return record
    if (command === 'load_schematic_review_resource') return new TextEncoder().encode(artwork).buffer
  })
  await loadReviewRecord(record.id)
  record = { ...record, savedAt: '2026-11-02T12:00:00Z' }
  artwork = '<svg>remote update</svg>'
  expect(await loadAssetSvg((await loadReviewRecord(record.id)).assets[0])).toBe(artwork)
  await deleteReviewRecord(record.id)
  artwork = '<svg>recreated record</svg>'
  expect(await loadAssetSvg((await loadReviewRecord(record.id)).assets[0])).toBe(artwork)
})

it('leaving review while an edit is loading prevents its old response from replacing the current workspace', async () => {
  const record = fixture()
  const edit = vi.fn()
  let finish!: (value: SchematicReviewRecord) => void
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === 'list_schematic_reviews') return { records: [summary(record)], total: 1, page: 1, pageSize: 20 }
    if (command === 'load_schematic_review') return new Promise<SchematicReviewRecord>(resolve => { finish = resolve })
  })
  const view = render(<SchematicReviewPage active revision={0} onEdit={edit}/>)
  fireEvent.click(await screen.findByRole('button', { name: '编辑' }))
  await waitFor(() => expect(finish).toBeDefined())
  view.rerender(<SchematicReviewPage active={false} revision={0} onEdit={edit}/>)
  view.rerender(<SchematicReviewPage active revision={0} onEdit={edit}/>)
  await act(async () => finish(record))
  expect(edit).not.toHaveBeenCalled()
})

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.setItem('printflow-account-name', '审核测试用户')
  localStorage.removeItem(layoutPreferenceKey)
  mocks.autoArrange.mockReset().mockImplementation(pages => pages)
  mocks.save.mockResolvedValue('C:\\new-proof.pdf')
  mocks.exportPdf.mockResolvedValue(undefined)
  mocks.exportPage.mockResolvedValue(undefined)
  mocks.invoke.mockImplementation(async (command: string) => command === 'list_batches' ? { records: [], total: 0, page: 1, pageSize: 12 } : command === 'list_schematic_reviews' ? { records: [], total: 0, page: 1, pageSize: 20 } : undefined)
  Object.defineProperty(window, 'matchMedia', { writable: true, value: vi.fn(() => ({ matches: false, addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn() })) })
  // jsdom does not support pseudo-element styles used by the table scrollbar probe.
  const getStyle = window.getComputedStyle.bind(window)
  vi.spyOn(window, 'getComputedStyle').mockImplementation(element => getStyle(element))
})
afterEach(() => { cleanup(); vi.restoreAllMocks(); localStorage.removeItem(layoutPreferenceKey); localStorage.removeItem('printflow-account-name') })

function mockPreferenceBatch() {
  const previous = mocks.invoke.getMockImplementation()!
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === 'list_batches') return { records: [{ id: 'preference-batch', savedAt: '2026-10-15T00:00:00Z', customerName: '边距测试批次', assetCount: 1 }], total: 1, page: 1, pageSize: 12 }
    if (command === 'load_batch') return { id: 'preference-batch', savedAt: '2026-10-15T00:00:00Z', assets: [asset] }
    if (command === 'load_batch_asset_svg') return new TextEncoder().encode(asset.svg).buffer
    if (command === 'save_batch') return { batchId: 'preference-batch', assets: [asset], metadata: args.metadata }
    return previous(command, args)
  })
}

async function openPreferenceBatch() {
  fireEvent.click(await screen.findByRole('button', { name: '打开批次 边距测试批次' }))
  await screen.findByRole('heading', { name: '当前批次图片' })
  fireEvent.click(screen.getByRole('button', { name: '生成示意图' }))
  fireEvent.click(await screen.findByRole('button', { name: '确认并生成' }))
  await screen.findByText('恢复的排列页')
}

it('persists all applied page margins and inner padding after returning to history and reopening a batch', async () => {
  const record = fixture()
  const bounds = { top: 102, left: 21, right: 28, bottom: 33, paddingLeft: 5, paddingRight: 7 }
  mockPreferenceBatch()
  render(<SchematicPage initialRecord={record}/> )
  await screen.findByText('恢复的排列页')
  act(() => latestArrange().onBoundsChange(bounds))
  expect(latestArrange().layoutBounds).toEqual(bounds)
  expect(mocks.autoArrange.mock.calls[0][3]).toEqual(bounds)
  expect(JSON.parse(localStorage.getItem(layoutPreferenceKey)!)).toEqual(bounds)
  act(() => latestArrange().onBackToHistory?.())
  await openPreferenceBatch()
  expect(latestArrange().layoutBounds).toEqual({ ...defaultLayoutBounds, ...bounds })
  expect(JSON.parse(localStorage.getItem(layoutPreferenceKey)!)).toEqual(bounds)
})

it('Ctrl+Z restores the previous arrangement edit without affecting the source asset', async () => {
  const record = fixture()
  const originalX = record.pages[0].items[0].x
  render(<SchematicPage initialRecord={record}/> )
  await screen.findByText('恢复的排列页')
  fireEvent.click(screen.getByRole('button', { name: '移动主图' }))
  expect(latestArrange().pages[0].items[0].x).toBe(123)
  act(() => fireEvent.keyDown(window, { key: 'z', ctrlKey: true }))
  await waitFor(() => expect(latestArrange().pages[0].items[0].x).toBe(originalX))
  expect(latestArrange().assets[0]).toEqual(asset)
})

it('showing a back preserves current scale through export and undoes the added placement in one step', async () => {
  const record = fixture()
  record.assets[0].svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><image id="f" width="100" height="100" href="front.png"/><image id="b" width="100" height="100" href="back.png"/><image id="w" width="100" height="100" href="window.png"/></svg>'
  record.assets[0].sourceImages = (['front', 'back', 'window'] as const).map((layerRole, index) => ({ nodeId: ['f', 'b', 'w'][index], layerRole, widthPx: 100, heightPx: 100, format: 'png' }))
  const source = record.pages[0].items[0]
  source.w = 30; source.h = 40
  source.svgLayerIds = ['svg-layer-0', 'svg-layer-2']
  const before = structuredClone(record.pages)
  render(<SchematicPage initialRecord={record}/> )
  await screen.findByText('恢复的排列页')
  act(() => latestArrange().onShowBack?.(source.id))
  const result = latestArrange()
  const back = result.pages.flatMap(page => page.items).find(item => item.manualBack)!
  expect(back).toBeTruthy()
  expect(back).toMatchObject({ w: source.w, h: source.h, derivedFrom: source.id, mirrorX: true })
  expect(back.backSvg).toContain('back.png')
  expect(back.backSvg).toContain('window.png')
  expect(back.backSvg).not.toContain('front.png')
  expect(result.displayState.visualScales.get(back.id)).toBe(1.6)
  expect(result.selectedItem).toBe(back.id)
  act(() => latestArrange().onShowBack?.(source.id))
  expect(latestArrange().pages.flatMap(page => page.items).filter(item => item.manualBack)).toHaveLength(1)
  fireEvent.click(screen.getByRole('button', { name: '导出测试 PDF' }))
  fireEvent.click(await screen.findByRole('button', { name: '生成新记录并导出' }))
  await waitFor(() => expect(mocks.exportPdf).toHaveBeenCalledOnce())
  expect(mocks.exportPdf.mock.calls[0][0].flatMap((page: { items: unknown[] }) => page.items)).toContainEqual(back)
  expect(mocks.exportPdf.mock.calls[0][8].get(back.id)).toBe(1.6)
  await waitFor(() => expect(latestArrange().exporting).toBe(false))
  act(() => fireEvent.keyDown(window, { key: 'z', ctrlKey: true }))
  expect(latestArrange().pages).toEqual(before)
  expect(latestArrange().displayState.visualScales.has(back.id)).toBe(false)
  expect(mocks.autoArrange).not.toHaveBeenCalled()
})

it('refresh fills deleted rows using existing blocks, exports the result and undoes as one step', async () => {
  const record = fixture()
  const source = record.pages[0]
  const prototype = source.imageGroups![0]
  const bounds = artworkBounds(record.layoutBounds)
  const top = bounds.top + HEADER_BLOCK_HEIGHT + GROUP_GAP * 2
  const headers = source.headerBlocks!.map(header => ({ ...header, x: bounds.left, y: bounds.top + GROUP_GAP, width: prototype.width }))
  const makeGroup = (id: string, y: number) => ({ ...prototype, id: `group-${id}`, itemIds: [id], x: bounds.left, y, height: 170,
    backgroundHeight: 170, details: { ...prototype.details!, size: '自定义 Size', note: '保留备注', textOverrides: { qt: { text: 'QT: 123', color: '#123456', fontSize: 16 } } } })
  const makeItem = (id: string, y: number) => ({ ...source.items[0], id, x: bounds.left + 60, y: y + 70, w: 48, h: 70 })
  record.pages = [
    { ...source, headerBlocks: headers, imageGroups: [makeGroup('deleted', top), makeGroup('remaining', top + 240)], items: [makeItem('deleted', top), makeItem('remaining', top + 240)],
      annotations: [{ id: 'manual-ruler', kind: 'ruler', x: bounds.left + 10, y: top + 260, x2: bounds.left + 10, y2: top + 350, measuredMm: 52, color: '#2f6fa3', sourceItemId: 'remaining', extensionOffset: -12 }] },
    { ...source, id: 2, name: '后续页', headerBlocks: headers, imageGroups: [makeGroup('later', top)], items: [makeItem('later', top)] },
  ]
  record.display.visualScales = [['remaining', 1.2], ['later', .8]]
  record.display.accessoryVisuals = [['group-remaining:note', { scale: 1.3, x: 9, y: -6 }]]
  record.display.dimensionDisplayOverrides = [['remaining', { decimalPlaces: 2, precision: 'default' }]]
  const original = structuredClone(record.pages)
  render(<SchematicPage initialRecord={record}/> )
  await screen.findByText('恢复的排列页')
  act(() => latestArrange().onDeleteGroups(['group-deleted']))
  const afterDelete = structuredClone(latestArrange().pages)
  act(() => latestArrange().onRefresh())
  const refreshed = latestArrange().pages
  expect(refreshed).toHaveLength(1)
  expect(refreshed[0].items.map(item => item.id)).toEqual(['remaining', 'later'])
  expect(refreshed[0].imageGroups![0].y).toBeCloseTo(top)
  for (const group of refreshed[0].imageGroups!) {
    const before = original.flatMap(page => page.imageGroups!).find(value => value.id === group.id)!
    const oldItem = original.flatMap(page => page.items).find(item => item.id === group.itemIds[0])!
    const newItem = refreshed[0].items.find(item => item.id === oldItem.id)!
    expect(newItem).toEqual({ ...oldItem, x: oldItem.x + group.x - before.x, y: oldItem.y + group.y - before.y })
    expect(group.details).toEqual(before.details)
    expect(group.width).toBe(before.width)
    expect(group.height).toBe(before.height)
  }
  expect(refreshed[0].annotations![0]).toMatchObject({ id: 'manual-ruler', y: top + 20, y2: top + 110, measuredMm: 52, extensionOffset: -12 })
  expect(latestArrange().displayState).toEqual(restoreArrangementDisplay(record.display))
  expect(latestArrange().assets).toEqual(record.assets)
  expect(mocks.autoArrange).not.toHaveBeenCalled()

  fireEvent.click(screen.getByText('导出测试 PDF'))
  fireEvent.click(await screen.findByRole('button', { name: '生成新记录并导出' }))
  await waitFor(() => expect(mocks.invoke.mock.calls.some(([command]) => command === 'save_schematic_review')).toBe(true))
  const saved = mocks.invoke.mock.calls.find(([command]) => command === 'save_schematic_review')![1].record as SchematicReviewRecord
  expect(saved.pages).toEqual(refreshed)
  expect(saved.display).toEqual(record.display)
  expect(saved.arrangementSort).toBe('upload')
  expect(mocks.exportPdf.mock.calls[0][0]).toEqual(refreshed)
  await waitFor(() => expect(latestArrange().exporting).toBe(false))
  act(() => fireEvent.keyDown(window, { key: 'z', ctrlKey: true }))
  expect(latestArrange().pages).toEqual(afterDelete)
  act(() => fireEvent.keyDown(window, { key: 'z', ctrlKey: true }))
  expect(latestArrange().pages).toEqual(original)
})

it('opening an unchanged review uses its own margins without replacing the preference for the next batch', async () => {
  const bounds = { top: 110, left: 22, right: 31, bottom: 29 }
  localStorage.setItem(layoutPreferenceKey, JSON.stringify(bounds))
  const record = fixture()
  mockPreferenceBatch()
  render(<SchematicPage initialRecord={record}/> )
  await screen.findByText('恢复的排列页')
  expect(latestArrange().layoutBounds).toEqual(record.layoutBounds)
  expect(JSON.parse(localStorage.getItem(layoutPreferenceKey)!)).toEqual(bounds)
  act(() => latestArrange().onBackToHistory?.())
  await openPreferenceBatch()
  expect(latestArrange().layoutBounds).toEqual({ ...defaultLayoutBounds, ...bounds })
  expect(JSON.parse(localStorage.getItem(layoutPreferenceKey)!)).toEqual(bounds)
})

it('keeps a valid active page and allows export when changed bounds reduce the page count', async () => {
  const record = fixture()
  record.activePage = 2
  mocks.autoArrange.mockImplementationOnce(pages => pages.slice(0, 1))
  render(<SchematicPage initialRecord={record}/> )
  await screen.findByText('恢复的排列页')
  act(() => latestArrange().onSelectItem(record.pages[0].items[0].id))
  act(() => latestArrange().onBoundsChange({ ...record.layoutBounds, paddingLeft: 0, paddingRight: 0 }))
  expect(latestArrange().pages).toHaveLength(1)
  expect(latestArrange().activePage).toBe(1)
  expect(latestArrange().selectedItem).toBeNull()
  expect(latestArrange().selectedGroupIds).toEqual([])
  fireEvent.click(screen.getByRole('button', { name: '导出测试 PDF' }))
  fireEvent.click(await screen.findByRole('button', { name: '生成新记录并导出' }))
  await waitFor(() => expect(mocks.exportPdf).toHaveBeenCalledOnce())
})

it('a failed rearrangement leaves both the current layout and saved margins intact', async () => {
  const record = fixture()
  const saved = { top: 110, left: 22, right: 31, bottom: 29 }
  localStorage.setItem(layoutPreferenceKey, JSON.stringify(saved))
  mocks.autoArrange.mockImplementationOnce(() => { throw new Error('排列区域不足') })
  render(<SchematicPage initialRecord={record}/> )
  await screen.findByText('恢复的排列页')
  act(() => latestArrange().onBoundsChange({ top: 500, left: 210, right: 210, bottom: 100 }))
  await screen.findByText('Error: 排列区域不足')
  expect(latestArrange().layoutBounds).toEqual(record.layoutBounds)
  expect(latestArrange().pages).toEqual(record.pages)
  expect(JSON.parse(localStorage.getItem(layoutPreferenceKey)!)).toEqual(saved)
})

it('a storage write failure keeps the applied arrangement and tells the user persistence failed', async () => {
  const record = fixture()
  const bounds = { top: 102, left: 21, right: 28, bottom: 33, paddingLeft: 5, paddingRight: 7 }
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('存储空间不足') })
  render(<SchematicPage initialRecord={record}/> )
  await screen.findByText('恢复的排列页')
  act(() => latestArrange().onBoundsChange(bounds))
  await screen.findByText(/排列区域已应用，但未能保存到本机/)
  expect(latestArrange().layoutBounds).toEqual(bounds)
  expect(localStorage.getItem(layoutPreferenceKey)).toBeNull()
})

it('freezes every page and map without changing source dimensions or sharing edits', () => {
  const record = fixture()
  const saved = JSON.parse(JSON.stringify(record)) as SchematicReviewRecord
  expect(saved.pages).toEqual(record.pages)
  expect(saved.pages[0].items[0].svgLayerIds).toEqual(['svg-layer-0', 'svg-layer-1'])
  saved.pages[0].items[0].svgLayerIds!.pop()
  expect(record.pages[0].items[0].svgLayerIds).toEqual(['svg-layer-0', 'svg-layer-1'])
  expect(saved.assets[0].width).toBe(42.756)
  const display = restoreArrangementDisplay(saved.display)
  expect([...display.dimensionDisplayOverrides.values()][0].decimalPlaces).toBe(0)
  expect([...display.accessoryVisuals.values()]).toEqual([{ scale: 1.2, x: 9, y: -4 }, { scale: 0.8, x: -2, y: 7 }])
  saved.assets[0].note = '改动'
  expect(asset.note).toBe('原始备注')
})

it('restores exact arrangement, text, rulers and independent visuals without auto arrangement', async () => {
  const record = fixture()
  render(<SchematicPage initialRecord={record}/> )
  await screen.findByText('恢复的排列页')
  const props = latestArrange()
  expect(props.pages).toEqual(record.pages)
  expect(props.pages[0].items[0]).toMatchObject({ svgLayerIds: ['svg-layer-0', 'svg-layer-1'], backSvg: record.pages[0].items[0].backSvg })
  expect(props.assets).toEqual(record.assets)
  expect(props.metadata).toEqual(record.metadata)
  expect(props.layoutBounds).toEqual(record.layoutBounds)
  expect(props.displayState).toEqual(restoreArrangementDisplay(record.display))
  expect(mocks.autoArrange).not.toHaveBeenCalled()
})

it('saves and restores editor annotations, deleted captions, colors, horizontal layout and reordered pages', async () => {
  const record = fixture()
  const onSaved = vi.fn()
  const view = render(<SchematicPage initialRecord={record} onRecordSaved={onSaved}/>)
  await screen.findByText('恢复的排列页')
  expect(latestArrange().onChangePage).toBeTypeOf('function')
  expect(latestArrange().onReorderPages).toBeTypeOf('function')
  const edited = structuredClone(latestArrange().pages[0])
  edited.annotations = [
    { id: 'custom-label', kind: 'text', x: 91, y: 177, text: '制作说明\n保留第二行', color: '#245678', fontSize: 16 },
    { id: 'manual-ruler', kind: 'ruler', x: 70, y: 212, x2: 190, y2: 248, color: '#987654', measuredMm: 53.28, sourceItemId: edited.items[0].id },
  ]
  edited.backgroundColor = '#f7f2ee'
  edited.items[0].caption = 'Front'
  edited.items[0].captionHidden = true
  edited.items[0].captionColor = '#123456'
  edited.items[0].rulerHeightMm = 82.5
  edited.imageGroups![0].backgroundColor = '#aabbcc'
  edited.imageGroups![0].layoutMode = 'horizontal'
  edited.imageGroups![0].imageCells = [{ itemId: 'empty-example', x: 10, y: 20, width: 40, height: 60 }]
  act(() => latestArrange().onChangePage!(edited))
  act(() => latestArrange().onReorderPages!(2, 1))
  expect(latestArrange().pages.map(page => page.id)).toEqual([2, 1])
  expect(latestArrange().activePage).toBe(1)
  fireEvent.click(screen.getByText('导出测试 PDF'))
  fireEvent.click(await screen.findByRole('button', { name: '生成新记录并导出' }))
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce())
  const saved = mocks.invoke.mock.calls.find(([command]) => command === 'save_schematic_review')![1].record as SchematicReviewRecord
  expect(saved.id).not.toBe(record.id)
  expect(saved.pages.map(page => page.id)).toEqual([2, 1])
  expect(saved.pages[1]).toEqual(edited)
  expect(mocks.exportPdf.mock.calls[0][0]).toEqual(saved.pages)

  act(() => latestArrange().onChangePage!({ ...edited, annotations: [] }))
  expect(saved.pages[1].annotations).toHaveLength(2)
  view.unmount()
  mocks.invoke.mockImplementation(async command => command === 'load_schematic_review' ? saved : undefined)
  const restored = await loadReviewRecord(saved.id)
  render(<SchematicPage initialRecord={restored}/>)
  await screen.findByText('恢复的排列页')
  expect(latestArrange().pages).toEqual(saved.pages)
  expect(latestArrange().activePage).toBe(1)
  expect(latestArrange().pages[1].annotations).toEqual(edited.annotations)
  expect(latestArrange().pages[1].items[0].captionHidden).toBe(true)
  expect(latestArrange().pages[1].imageGroups![0].imageCells![0].label).toBeUndefined()
  expect(mocks.autoArrange).not.toHaveBeenCalled()
})

it('save button records the current arrangement without exporting a file', async () => {
  const record = fixture()
  const saved = vi.fn()
  render(<SchematicPage initialRecord={record} onRecordSaved={saved}/> )
  await screen.findByText('恢复的排列页')
  fireEvent.click(screen.getByRole('button', { name: '移动主图' }))
  fireEvent.click(screen.getByRole('button', { name: '保存测试布局' }))
  await waitFor(() => expect(saved).toHaveBeenCalledOnce())
  expect(mocks.exportPdf).not.toHaveBeenCalled()
  const persisted = mocks.invoke.mock.calls.find(([command]) => command === 'save_schematic_review')![1].record as SchematicReviewRecord
  expect(persisted.id).toBe(record.id)
  expect(persisted.pages[0].items[0].x).toBe(123)
  expect(persisted.output).toBe(record.output)
})

it('moving or switching either artwork preserves custom Size text and the other side', async () => {
  const record = fixture()
  const page = record.pages[0]
  const main = page.items[0]
  const group = page.imageGroups![0]
  const back = { ...main, id: `${main.id}-back`, derivedFrom: main.id, suppressRuler: true, svgLayerIds: undefined, backSvg: '<svg>back</svg>' }
  page.items.push(back)
  group.itemIds.push(back.id)
  group.details!.size = 'custom Size'
  group.detailGroups = [{ itemIds: [main.id, back.id], details: { ...group.details! } }]
  const originalDetails = structuredClone(page.imageGroups)
  render(<SchematicPage initialRecord={record}/> )
  await screen.findByText('恢复的排列页')
  act(() => latestArrange().onChangeItem({ ...latestArrange().pages[0].items[0], x: 124 }))
  act(() => latestArrange().onChangeItem({ ...latestArrange().pages[0].items[0], svgLayerId: undefined, svgLayerIds: ['front-layer', 'front-overlay'], backSvg: '<svg>front and overlay</svg>' }))
  act(() => latestArrange().onChangeItem({ ...latestArrange().pages[0].items[1], svgLayerId: 'back-layer', backSvg: '<svg>new back</svg>', rulerWidth: true }))
  expect(latestArrange().pages[0].imageGroups).toEqual(originalDetails)
  expect(latestArrange().pages[0].items[0].x).toBe(124)
  expect(latestArrange().pages[0].items[0].backSvg).toBe('<svg>front and overlay</svg>')
  expect(latestArrange().pages[0].items[0].svgLayerIds).toEqual(['front-layer', 'front-overlay'])
  expect(latestArrange().pages[0].items[1].backSvg).toBe('<svg>new back</svg>')
  expect(latestArrange().pages[0].items[1].svgLayerIds).toBeUndefined()
})

it('only ruler changes update their own Size using the saved precision and panel ownership', async () => {
  const record = fixture()
  Object.assign(record.assets[0], { width: 30, height: 60, attributes: { Size: '60 mm' } })
  const page = record.pages[0]
  const main = page.items[0]
  const second = { ...main, id: 'other-image' }
  page.items.push(second)
  const group = page.imageGroups![0]
  group.itemIds.push(second.id)
  group.details!.size = 'custom primary Size'
  group.details!.sizes = [{ itemId: main.id, label: 'custom primary Size' }, { itemId: second.id, label: 'custom other Size' }]
  group.detailGroups = [main, second].map(item => ({ itemIds: [item.id], details: { size: `custom ${item.id}`, qt: '', finish: '' } }))
  render(<SchematicPage initialRecord={record}/> )
  await screen.findByText('恢复的排列页')
  act(() => latestArrange().onChangeItem({ ...latestArrange().pages[0].items[1], rulerWidth: true, rulerHeight: false }))
  let details = latestArrange().pages[0].imageGroups![0]
  expect(details.details!.size).toBe('custom primary Size')
  expect(details.details!.sizes!.map(value => value.label)).toEqual(['custom primary Size', '3.0 cm'])
  expect(details.detailGroups!.map(panel => panel.details.size)).toEqual([`custom ${main.id}`, '3.0 cm'])
  act(() => latestArrange().onChangeItem({ ...latestArrange().pages[0].items[0], rulerWidth: true, rulerHeight: false }))
  details = latestArrange().pages[0].imageGroups![0]
  expect(details.details!.size).toBe('3 cm')
  expect(details.details!.sizes!.map(value => value.label)).toEqual(['3 cm', '3.0 cm'])
  expect(details.detailGroups!.map(panel => panel.details.size)).toEqual(['3 cm', '3.0 cm'])
  act(() => latestArrange().onDisplayStateChange(previous => ({ ...previous,
    dimensionDisplayOverrides: new Map([[main.id, { decimalPlaces: 2, precision: 'default' }]]),
  })))
  act(() => latestArrange().onChangeItem({ ...latestArrange().pages[0].items[0], rulerHeight: true, sizeAxis: 'height' }))
  expect(latestArrange().pages[0].imageGroups![0].details!.size).toBe('6.00 cm')
})

it('updates the restored review only after successful export and keeps later edits on the same record', async () => {
  const record = fixture()
  record.paymentStatus = 'paid'
  record.sourceRecordId = 'original-review'
  const saved = vi.fn()
  let complete!: () => void
  mocks.exportPdf.mockReturnValue(new Promise<void>(resolve => { complete = resolve }))
  render(<SchematicPage initialRecord={record} onRecordSaved={saved}/> )
  fireEvent.click(await screen.findByText('导出测试 PDF'))
  fireEvent.click(await screen.findByRole('button', { name: '生成新记录并导出' }))
  await waitFor(() => expect(mocks.exportPdf).toHaveBeenCalledOnce())
  expect(mocks.exportPdf.mock.calls[0][0][0].items[0]).toMatchObject({ svgLayerIds: ['svg-layer-0', 'svg-layer-1'], backSvg: record.pages[0].items[0].backSvg })
  expect(mocks.exportPdf.mock.calls[0][7]).toEqual(restoreArrangementDisplay(record.display).accessoryVisuals)
  expect(mocks.invoke.mock.calls.filter(call => call[0] === 'save_schematic_review')).toHaveLength(0)
  await act(async () => complete())
  await waitFor(() => expect(saved).toHaveBeenCalledOnce())
  const first = mocks.invoke.mock.calls.find(call => call[0] === 'save_schematic_review')![1].record as SchematicReviewRecord
  expect(first.pages).toEqual(record.pages)
  expect(first.pages[0].items[0].svgLayerIds).toEqual(['svg-layer-0', 'svg-layer-1'])
  expect(first.display).toEqual(record.display)
  expect(first.sourceRecordId).toBeUndefined()
  expect(first.paymentStatus).toBe('unpaid')
  expect(first.id).not.toBe(record.id)
  fireEvent.click(screen.getByText('移动主图'))
  fireEvent.click(screen.getByText('放大主图'))
  act(() => latestArrange().onChangeItem({ ...latestArrange().pages[0].items[0], svgLayerIds: ['svg-layer-1', 'svg-layer-2'], backSvg: '<svg><circle fill="blue"/><path fill="green"/></svg>' }))
  fireEvent.click(screen.getByText('导出测试 PNG'))
  await waitFor(() => expect(saved).toHaveBeenCalledTimes(2))
  expect(mocks.exportPage.mock.calls[0][8]).toEqual(latestArrange().displayState.accessoryVisuals)
  expect(mocks.exportPage.mock.calls[0][0].items[0].svgLayerIds).toEqual(['svg-layer-1', 'svg-layer-2'])
  const second = mocks.invoke.mock.calls.filter(call => call[0] === 'save_schematic_review')[1][1].record as SchematicReviewRecord
  expect(second.pages[0].items[0].x).toBe(123)
  expect(second.pages[0].items[0].svgLayerIds).toEqual(['svg-layer-1', 'svg-layer-2'])
  expect(second.pages[0].items[0].backSvg).toBe('<svg><circle fill="blue"/><path fill="green"/></svg>')
  expect(second.display.visualScales[0][1]).toBe(2)
  expect(first.pages[0].items[0].x).toBe(77)
  expect(first.pages[0].items[0].svgLayerIds).toEqual(['svg-layer-0', 'svg-layer-1'])
  expect(second.id).toBe(first.id)
  expect(second.assets[0].width).toBe(42.756)
})

it('regular PDF export creates its first review and reuses that identity for later exports', async () => {
  mockPreferenceBatch()
  const saved = vi.fn()
  render(<SchematicPage onRecordSaved={saved}/> )
  await openPreferenceBatch()
  fireEvent.click(screen.getByText('导出测试 PDF'))
  fireEvent.click(await screen.findByRole('button', { name: '导出 PDF', exact: true }))
  await waitFor(() => expect(saved).toHaveBeenCalledOnce())
  const first = mocks.invoke.mock.calls.find(([command]) => command === 'save_schematic_review')![1].record as SchematicReviewRecord
  expect(first.id).toBeTruthy()
  fireEvent.click(screen.getByText('移动主图'))
  fireEvent.click(screen.getByText('放大主图'))
  fireEvent.click(screen.getByText('导出测试 PDF'))
  fireEvent.click(await screen.findByRole('button', { name: '导出 PDF', exact: true }))
  await waitFor(() => expect(saved).toHaveBeenCalledTimes(2))
  const second = mocks.invoke.mock.calls.filter(([command]) => command === 'save_schematic_review')[1][1].record as SchematicReviewRecord
  expect(second.id).toBe(first.id)
  expect(second.pages[0].items[0].x).toBe(123)
  expect(second.display.visualScales[0][1]).toBe(2)
})

it('PDF exports create distinct records when the user chooses a new record each time', async () => {
  mockPreferenceBatch()
  const saved = vi.fn()
  render(<SchematicPage onRecordSaved={saved}/> )
  await openPreferenceBatch()
  fireEvent.click(screen.getByText('导出测试 PDF'))
  fireEvent.click(await screen.findByRole('button', { name: '生成新记录并导出' }))
  await waitFor(() => expect(saved).toHaveBeenCalledOnce())
  const first = mocks.invoke.mock.calls.find(call => call[0] === 'save_schematic_review')![1].record as SchematicReviewRecord
  fireEvent.click(screen.getByText('移动主图'))
  fireEvent.click(screen.getByText('放大主图'))
  mocks.save.mockResolvedValueOnce('C:\\updated-proof.pdf')
  fireEvent.click(screen.getByText('导出测试 PDF'))
  fireEvent.click(await screen.findByRole('button', { name: '生成新记录并导出' }))
  await waitFor(() => expect(saved).toHaveBeenCalledTimes(2))
  const records = mocks.invoke.mock.calls.filter(call => call[0] === 'save_schematic_review').map(call => call[1].record as SchematicReviewRecord)
  expect(new Set(records.map(record => record.id)).size).toBe(2)
  expect(records[1].output).toBe('C:\\updated-proof.pdf')
  expect(records[1].pages[0].items[0].x).toBe(123)
  expect(records[1].display.visualScales[0][1]).toBe(2)
  expect(records[1].sourceRecordId).toBeUndefined()
  expect(first.pages[0].items[0].x).not.toBe(123)

  act(() => latestArrange().onBackToHistory?.())
  await openPreferenceBatch()
  fireEvent.click(screen.getByText('导出测试 PDF'))
  fireEvent.click(await screen.findByRole('button', { name: '生成新记录并导出' }))
  await waitFor(() => expect(saved).toHaveBeenCalledTimes(3))
  const next = mocks.invoke.mock.calls.filter(call => call[0] === 'save_schematic_review')[2][1].record as SchematicReviewRecord
  expect(next.id).not.toBe(first.id)
})

it('another PDF export can create a new record after a save failure and removes its stale retry action', async () => {
  mockPreferenceBatch()
  const previous = mocks.invoke.getMockImplementation()!
  let attempts = 0
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === 'save_schematic_review' && attempts++ === 0) throw new Error('数据库暂时不可写')
    return previous(command, args)
  })
  render(<ConfigProvider theme={{ token: { motion: false } }}><SchematicPage/></ConfigProvider>)
  await openPreferenceBatch()
  fireEvent.click(screen.getByText('导出测试 PDF'))
  fireEvent.click(await screen.findByRole('button', { name: '生成新记录并导出' }))
  await screen.findByRole('button', { name: '重试保存记录' })
  fireEvent.click(screen.getByText('移动主图'))
  fireEvent.click(screen.getByText('导出测试 PDF'))
  fireEvent.click(await screen.findByRole('button', { name: '生成新记录并导出' }))
  await waitFor(() => expect(attempts).toBe(2))
  await waitFor(() => expect(screen.queryByRole('button', { name: '重试保存记录' })).toBeNull())
  const records = mocks.invoke.mock.calls.filter(call => call[0] === 'save_schematic_review').map(call => call[1].record as SchematicReviewRecord)
  expect(records[1].id).not.toBe(records[0].id)
  expect(records[1].pages[0].items[0].x).toBe(123)
})

it.each(['导出 PDF', '生成新记录并导出'])('cancel and export failure with %s never change a review record', async button => {
  mocks.save.mockResolvedValueOnce(null)
  mocks.exportPdf.mockRejectedValueOnce(new Error('磁盘已满'))
  render(<SchematicPage initialRecord={fixture()}/> )
  fireEvent.click(await screen.findByText('导出测试 PDF'))
  fireEvent.click(await screen.findByRole('button', { name: button, exact: true }))
  await waitFor(() => expect(latestArrange().exporting).toBe(false))
  expect(mocks.exportPdf).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('导出测试 PDF'))
  fireEvent.click(await screen.findByRole('button', { name: button, exact: true }))
  await screen.findByText('Error: 磁盘已满')
  expect(mocks.invoke.mock.calls.filter(call => call[0] === 'save_schematic_review')).toHaveLength(0)
})

it('reports record failure independently from file export and permits retrying the same revision', async () => {
  const record = fixture()
  const exporter = vi.fn().mockResolvedValue(undefined)
  mocks.invoke.mockRejectedValueOnce(new Error('数据库不可写'))
  const result = await exportAndRecord(record, exporter)
  expect(exporter).toHaveBeenCalledOnce()
  expect(result.saved).toBe(false)
  expect(String(result.error)).toContain('数据库不可写')
})

it('a failed review save retains the same staged manifest for retry and cleans it only after confirmation', async () => {
  const record = fixture()
  record.assets[0].svg = `<svg><!--${'x'.repeat(100_000)}--></svg>`
  let saves = 0
  mocks.invoke.mockImplementation(async command => { if (command === 'save_schematic_review' && ++saves===1) throw new Error('读取共享图片失败') })
  await expect(saveReviewRecord(record)).rejects.toThrow('读取共享图片失败')
  const first = mocks.invoke.mock.calls.find(([command])=>command==='save_schematic_review')![1].record
  expect(first.assets[0].svg).toMatch(/^printflow-export:/)
  const writes = mocks.invoke.mock.calls.filter(([command])=>command==='write_export_resource_chunk').length
  expect(mocks.invoke.mock.calls.some(([command])=>command==='clear_pdf_pages')).toBe(false)
  await saveReviewRecord(record)
  const second = mocks.invoke.mock.calls.filter(([command])=>command==='save_schematic_review')[1][1].record
  expect(second).toEqual(first)
  expect(mocks.invoke.mock.calls.filter(([command])=>command==='write_export_resource_chunk')).toHaveLength(writes)
  expect(mocks.invoke.mock.calls.some(([command])=>command==='clear_pdf_pages')).toBe(true)
  expect(mocks.exportPdf).not.toHaveBeenCalled()
})

it('saving current edits after a failed export save dismisses the obsolete retry snapshot', async () => {
  let attempts = 0
  mocks.invoke.mockImplementation(async command => {
    if (command === 'save_schematic_review' && attempts++ === 0) throw new Error('读取共享图片失败')
  })
  const saved = vi.fn()
  render(<ConfigProvider theme={{ token: { motion: false } }}><SchematicPage initialRecord={fixture()} onRecordSaved={saved}/></ConfigProvider>)
  fireEvent.click(screen.getByText('导出测试 PDF'))
  fireEvent.click(await screen.findByRole('button', { name: '生成新记录并导出' }))
  await screen.findByRole('button', { name: '重试保存记录' })
  fireEvent.click(screen.getByText('移动主图'))
  fireEvent.click(screen.getByText('保存测试布局'))
  await waitFor(() => expect(saved).toHaveBeenCalledOnce())
  await waitFor(() => expect(screen.queryByRole('button', { name: '重试保存记录' })).toBeNull())
  const records = mocks.invoke.mock.calls.filter(([command]) => command === 'save_schematic_review').map(([, args]) => args.record)
  expect(records[1].id).toBe(records[0].id)
  expect(records[1].pages[0].items[0].x).toBe(123)
  expect(mocks.exportPdf).toHaveBeenCalledOnce()
})

it('retries record persistence without exporting the file again', async () => {
  let attempts = 0
  let complete!: () => void
  mocks.invoke.mockImplementation(async command => {
    if (command === 'list_batches') return { records: [], total: 0, page: 1, pageSize: 12 }
    if (command === 'save_schematic_review' && attempts++ === 0) throw new Error('数据库暂时不可写')
    if (command === 'save_schematic_review') await new Promise<void>(resolve => { complete = resolve })
  })
  const onRecordSaved = vi.fn()
  render(<SchematicPage initialRecord={fixture()} onRecordSaved={onRecordSaved}/> )
  fireEvent.click(await screen.findByText('导出测试 PDF'))
  fireEvent.click(await screen.findByRole('button', { name: '生成新记录并导出' }))
  fireEvent.click(await screen.findByRole('button', { name: '重试保存记录' }))
  await waitFor(() => expect(complete).toBeDefined())
  expect(latestArrange().exporting).toBe(false)
  expect(latestArrange().savingReview).toBe(true)
  expect(mocks.save).toHaveBeenCalledOnce()
  await act(async () => complete())
  await waitFor(() => expect(onRecordSaved).toHaveBeenCalledOnce())
  expect(mocks.exportPdf).toHaveBeenCalledOnce()
  const records = mocks.invoke.mock.calls.filter(call => call[0] === 'save_schematic_review')
  expect(records).toHaveLength(2)
  expect(records[1][1].record).toEqual(records[0][1].record)
})

it('review list loads lightweight summaries, searches and opens the selected record', async () => {
  const record = fixture()
  mocks.invoke.mockImplementation(async (command, args) => command === 'list_schematic_reviews' ? { records: args.query.search === '不存在' ? [] : [summary(record)], total: args.query.search === '不存在' ? 0 : 1, page: 1, pageSize: 20 } : record)
  const onEdit = vi.fn()
  const view = render(<SchematicReviewPage active revision={0} onEdit={onEdit}/> )
  await screen.findByText('审核客户')
  expect(mocks.invoke).not.toHaveBeenCalledWith('load_schematic_review', expect.anything())
  fireEvent.change(screen.getByLabelText('搜索审核记录'), { target: { value: '不存在' } })
  await screen.findByText('没有匹配的记录')
  fireEvent.change(screen.getByLabelText('搜索审核记录'), { target: { value: 'proof' } })
  fireEvent.click(await screen.findByRole('button', { name: /^编\s*辑$/ }))
  await waitFor(() => expect(onEdit).toHaveBeenCalledWith(record))
  view.rerender(<SchematicReviewPage active revision={1} onEdit={onEdit}/> )
  await waitFor(() => expect(mocks.invoke.mock.calls.filter(call => call[0] === 'list_schematic_reviews')).toHaveLength(4))
})

it('App edit routing restores the record again after returning to the list', async () => {
  const record = fixture()
  mocks.invoke.mockImplementation(async command => command === 'list_schematic_reviews' ? { records: [summary(record)], total: 1, page: 1, pageSize: 20 } : command === 'load_schematic_review' ? structuredClone(record) : command === 'list_batches' ? { records: [], total: 0, page: 1, pageSize: 12 } : undefined)
  render(<App/> )
  await waitFor(() => expect(document.querySelector('.module-view.is-active')).not.toBeNull(), { timeout: 5000 })
  fireEvent.click(screen.getByRole('button', { name: '示意图审核' }))
  fireEvent.click(await screen.findByRole('button', { name: /^编\s*辑$/ }))
  await screen.findByText('恢复的排列页')
  expect(latestArrange().pages).toEqual(record.pages)
  fireEvent.click(screen.getByText('移动主图'))
  expect(latestArrange().pages[0].items[0].x).toBe(123)
  fireEvent.click(screen.getByRole('button', { name: '示意图审核' }))
  await waitFor(() => expect(document.querySelector('.schematic-review-page')?.textContent).toContain('审核客户'))
  fireEvent.click(await screen.findByRole('button', { name: /^编\s*辑$/ }))
  await waitFor(() => expect(latestArrange().pages[0].items[0].x).toBe(77))
})

it('unsupported saved schema fails without opening the editor', async () => {
  mocks.invoke.mockResolvedValue({ ...fixture(), schemaVersion: 999 })
  await expect(loadReviewRecord('old')).rejects.toThrow('版本暂不支持')
})

it('requests only the selected page and requires confirmation before deleting the last row on it', async () => {
  let rows = Array.from({ length: 21 }, (_, index) => ({ ...summary(fixture()), id: `row-${index}`, customerName: `分页客户${index}` }))
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === 'list_schematic_reviews') {
      const page = Math.min(args.query.page, Math.max(1, Math.ceil(rows.length / args.query.pageSize)))
      return { records: rows.slice((page - 1) * args.query.pageSize, page * args.query.pageSize), total: rows.length, page, pageSize: args.query.pageSize }
    }
    if (command === 'delete_schematic_review') rows = rows.filter(row => row.id !== args.id)
  })
  render(<ConfigProvider theme={{ token: { motion: false } }}><SchematicReviewPage active revision={0} onEdit={vi.fn()}/></ConfigProvider>)
  await screen.findByText('分页客户0')
  expect(screen.queryByText('分页客户20')).toBeNull()
  expect(mocks.invoke).toHaveBeenCalledWith('list_schematic_reviews', { query: expect.objectContaining({ page: 1, pageSize: 20 }) })
  fireEvent.click(screen.getByTitle('2'))
  await screen.findByText('分页客户20')
  expect(screen.queryByText('分页客户0')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '删除' }))
  let dialog = await screen.findByRole('dialog')
  expect(dialog.textContent).toContain('删除这条审核记录？')
  expect(mocks.invoke.mock.calls.filter(call => call[0] === 'delete_schematic_review')).toHaveLength(0)
  fireEvent.click(within(dialog).getByRole('button', { name: /取\s*消/ }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(screen.getByText('分页客户20')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '删除' }))
  dialog = await screen.findByRole('dialog')
  fireEvent.click(within(dialog).getByRole('button', { name: /删\s*除/ }))
  await screen.findByText('分页客户0')
  expect(mocks.invoke).toHaveBeenCalledWith('delete_schematic_review', { id: 'row-20' })
  expect(screen.getByText('共 20 条记录')).toBeTruthy()
  expect(document.querySelector('.ant-pagination-item-active')?.getAttribute('title')).toBe('1')
  await waitFor(() => expect(mocks.invoke).toHaveBeenLastCalledWith('list_schematic_reviews', { query: expect.objectContaining({ page: 1, pageSize: 20 }) }))
})

it('App stays in review after transfer and refreshes the pending table when explicitly opened', async () => {
  const record = fixture()
  let transferred = false
  const job = { id: 'new-job', sourceReviewId: record.id, customerName: '审核客户', output: record.output, submittedAt: record.savedAt, paymentStatus: 'unpaid', status: 'pending', imageCount: 1 }
  mocks.invoke.mockImplementation(async command => {
    if (command === 'list_batches') return { records: [], total: 0, page: 1, pageSize: 12 }
    if (command === 'list_schematic_reviews') return { records: [{ ...summary(record), impositionJobId: transferred ? job.id : undefined }], total: 1, page: 1, pageSize: 20 }
    if (command === 'submit_schematic_review_to_imposition') { transferred = true; return job }
    if (command === 'list_pending_impositions') return { records: transferred ? [job] : [], total: transferred ? 1 : 0, page: 1, pageSize: 20 }
  })
  render(<ConfigProvider theme={{ token: { motion: false } }}><App/></ConfigProvider>)
  await waitFor(() => expect(document.querySelector('.module-view.is-active')).not.toBeNull(), { timeout: 5000 })
  fireEvent.click(screen.getByRole('button', { name: '生产拼版' }))
  await screen.findByText('共 0 条待拼版记录')
  fireEvent.click(screen.getByRole('button', { name: '示意图审核' }))
  fireEvent.click(await screen.findByRole('button', { name: '拼版' }))
  fireEvent.click(await screen.findByRole('menuitem', { name: '未付款拼版' }))
  await screen.findByRole('button', { name: '查看拼版' })
  expect(document.querySelector('.workflow button.active')?.textContent).toBe('示意图审核')
  expect(mocks.invoke.mock.calls.filter(call => call[0] === 'list_pending_impositions' && (call[1] as { query?: { pageSize?: number } })?.query?.pageSize === 20)).toHaveLength(1)
  expect(screen.queryByRole('button', { name: '编辑' })).toBeNull()
  expect(screen.queryByRole('button', { name: '删除' })).toBeNull()
  await waitFor(() => expect(screen.getByRole('button', { name: '查看拼版' }).hasAttribute('disabled')).toBe(false))
  fireEvent.click(screen.getByRole('button', { name: '查看拼版' }))
  await screen.findByRole('heading', { name: '待拼版' })
  await screen.findByText('共 1 条待拼版记录')
  expect(mocks.invoke).toHaveBeenCalledWith('list_pending_impositions', { query: { page: 1, pageSize: 20, search: '' } })
  fireEvent.click(screen.getByRole('button', { name: '示意图审核' }))
  await screen.findByRole('button', { name: '查看拼版' })
  expect(screen.queryByRole('button', { name: '编辑' })).toBeNull()
  expect(screen.queryByRole('button', { name: '删除' })).toBeNull()
  expect(document.querySelector('.review-imposition-unpaid')).toBeTruthy()
})

it('transfers paid and unpaid rows, hides editing/deletion and preserves three distinct states after refresh', async () => {
  let rows = [{ ...summary(fixture()), id: 'first', customerName: '首条客户', impositionJobId: undefined as string | undefined }, { ...summary(fixture()), id: 'second', customerName: '第二客户', impositionJobId: undefined as string | undefined }, { ...summary(fixture()), id: 'third', customerName: '第三客户', impositionJobId: undefined as string | undefined }]
  const onImposition = vi.fn()
  const onImpositionSubmitted = vi.fn()
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === 'list_schematic_reviews') return { records: structuredClone(rows), total: 3, page: 1, pageSize: 20 }
    if (command === 'submit_schematic_review_to_imposition') {
      rows = rows.map(row => row.id === args.id ? { ...row, paymentStatus: args.paymentStatus, impositionJobId: `job-${args.id}` } : row)
      return { id: `job-${args.id}`, paymentStatus: args.paymentStatus }
    }
  })
  render(<ConfigProvider theme={{ token: { motion: false } }}><SchematicReviewPage active revision={0} onEdit={vi.fn()} onImpositionSubmitted={onImpositionSubmitted} onImposition={onImposition}/></ConfigProvider>)
  const row = () => screen.getByText('首条客户').closest('tr')!
  await screen.findByText('首条客户')
  const headers = screen.getAllByRole('columnheader').map(header => header.textContent)
  expect(headers.slice(-2)).toEqual(['状态', '操作'])
  expect(within(row()).getByText('未付款')).toBeTruthy()
  expect(row().classList.contains('review-payment-unpaid')).toBe(true)
  expect(within(row()).getAllByRole('button').map(button => button.getAttribute('aria-label'))).toEqual(['编辑', '拼版', '删除'])
  fireEvent.click(within(row()).getByRole('button', { name: '拼版' }))
  fireEvent.click(await screen.findByRole('menuitem', { name: '已付款拼版' }))
  await waitFor(() => expect(within(row()).getByText('付款 · 待拼版')).toBeTruthy())
  expect(row().classList.contains('review-payment-paid')).toBe(true)
  expect(screen.getByText('第二客户').closest('tr')!.classList.contains('review-payment-unpaid')).toBe(true)
  expect(mocks.invoke).toHaveBeenCalledWith('submit_schematic_review_to_imposition', { id: 'first', paymentStatus: 'paid' })
  expect(onImpositionSubmitted).toHaveBeenCalledOnce()
  expect(onImposition).not.toHaveBeenCalled()
  expect(within(row()).queryByRole('button', { name: '编辑' })).toBeNull()
  expect(within(row()).queryByRole('button', { name: '删除' })).toBeNull()
  expect(within(row()).queryByRole('button', { name: '拼版' })).toBeNull()
  await waitFor(() => expect(mocks.invoke.mock.calls.filter(call => call[0] === 'list_schematic_reviews')).toHaveLength(2))
  fireEvent.click(screen.getByRole('button', { name: /刷新/ }))
  await waitFor(() => expect(mocks.invoke.mock.calls.filter(call => call[0] === 'list_schematic_reviews')).toHaveLength(3))
  const second = () => screen.getByText('第二客户').closest('tr')!
  await waitFor(() => expect(within(second()).getByRole('button', { name: '拼版' }).hasAttribute('disabled')).toBe(false))
  expect(within(row()).getByText('付款 · 待拼版')).toBeTruthy()
  fireEvent.click(within(second()).getByRole('button', { name: '拼版' }))
  fireEvent.click(await screen.findByRole('menuitem', { name: '未付款拼版' }))
  await waitFor(() => expect(within(second()).getByText('未付款 · 待拼版')).toBeTruthy())
  expect(second().classList.contains('review-imposition-unpaid')).toBe(true)
  expect(within(second()).queryByRole('button', { name: '编辑' })).toBeNull()
  expect(within(second()).queryByRole('button', { name: '删除' })).toBeNull()
  expect(screen.getByText('第三客户').closest('tr')!.classList.contains('review-payment-unpaid')).toBe(true)
  expect(mocks.invoke).toHaveBeenCalledWith('submit_schematic_review_to_imposition', { id: 'second', paymentStatus: 'unpaid' })
  expect(onImpositionSubmitted).toHaveBeenCalledTimes(2)
  expect(onImposition).not.toHaveBeenCalled()
  expect(mocks.invoke.mock.calls.some(call => call[0] === 'load_schematic_review')).toBe(false)
})

it('keeps the original status while saving or when persistence fails', async () => {
  let reject!: (reason: Error) => void
  mocks.invoke.mockImplementation(async command => {
    if (command === 'list_schematic_reviews') return { records: [summary(fixture())], total: 1, page: 1, pageSize: 20 }
    if (command === 'submit_schematic_review_to_imposition') return new Promise<void>((_, rejectSave) => { reject = rejectSave })
  })
  render(<ConfigProvider theme={{ token: { motion: false } }}><SchematicReviewPage active revision={0} onEdit={vi.fn()}/></ConfigProvider>)
  await screen.findByText('审核客户')
  fireEvent.click(screen.getByRole('button', { name: '拼版' }))
  fireEvent.click(await screen.findByRole('menuitem', { name: '已付款拼版' }))
  await waitFor(() => expect(screen.getByRole('button', { name: '编辑' }).hasAttribute('disabled')).toBe(true))
  expect(screen.getByText('未付款')).toBeTruthy()
  await act(async () => reject(new Error('数据库不可写')))
  await screen.findByText('进入生产拼版失败：Error: 数据库不可写')
  expect(screen.getByText('未付款').closest('tr')!.classList.contains('review-payment-unpaid')).toBe(true)
  expect(screen.getByRole('button', { name: '拼版' }).hasAttribute('disabled')).toBe(false)
})


it('returns a pending order to review and allows paid or unpaid imposition again', async () => {
  const record = fixture()
  let pending = true
  let returned = false
  let paymentStatus = 'paid'
  const job = () => ({ id: 'return-job', sourceReviewId: record.id, customerName: '审核客户', output: record.output, submittedAt: record.savedAt, paymentStatus, status: 'pending', imageCount: 1 })
  mocks.invoke.mockImplementation(async (command, args) => {
    if (command === 'list_batches') return { records: [], total: 0, page: 1, pageSize: 12 }
    if (command === 'list_schematic_reviews') return { records: [{ ...summary(record), paymentStatus, returned, impositionJobId: pending ? 'return-job' : undefined }], total: 1, page: 1, pageSize: 20 }
    if (command === 'list_pending_impositions') return { records: pending ? [job()] : [], total: pending ? 1 : 0, page: 1, pageSize: 20 }
    if (command === 'return_imposition_to_review') { pending = false; returned = true }
    if (command === 'submit_schematic_review_to_imposition') { pending = true; returned = false; paymentStatus = args.paymentStatus; return job() }
  })
  render(<ConfigProvider theme={{ token: { motion: false } }}><App/></ConfigProvider>)
  await waitFor(() => expect(document.querySelector('.module-view.is-active')).not.toBeNull(), { timeout: 5000 })
  fireEvent.click(screen.getByRole('button', { name: '示意图审核' }))
  await screen.findByRole('button', { name: '查看拼版' })
  fireEvent.click(screen.getByRole('button', { name: '生产拼版' }))
  fireEvent.click(await screen.findByRole('button', { name: '回退' }))
  fireEvent.click(within(await screen.findByRole('tooltip')).getByRole('button', { name: /回\s*退/ }))
  await screen.findByText('共 0 条待拼版记录')
  expect(mocks.invoke).toHaveBeenCalledWith('return_imposition_to_review', { id: 'return-job' })
  fireEvent.click(screen.getByRole('button', { name: '示意图审核' }))
  await screen.findByText('被退回')
  expect(screen.getByRole('button', { name: '编辑' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '拼版' }))
  expect(await screen.findByRole('menuitem', { name: '已付款拼版' })).toBeTruthy()
  fireEvent.click(screen.getByRole('menuitem', { name: '未付款拼版' }))
  await screen.findByText('未付款 · 待拼版')
  expect(screen.queryByText('被退回')).toBeNull()
  expect(mocks.invoke).toHaveBeenCalledWith('submit_schematic_review_to_imposition', { id: record.id, paymentStatus: 'unpaid' })
  fireEvent.click(screen.getByRole('button', { name: '生产拼版' }))
  await screen.findByText('共 1 条待拼版记录')
})

it('renders synced imposition stage badges for pending, imposing, completed, and returned reviews', async () => {
  const base = summary(fixture())
  const rows = [
    { ...base, id: 'rev-pending', customerName: '待拼版客户', paymentStatus: 'paid' as const, impositionJobId: 'job-1', impositionStatus: 'pending' as const },
    { ...base, id: 'rev-imposing', customerName: '拼版中客户', paymentStatus: 'paid' as const, impositionJobId: 'job-2', impositionStatus: 'imposing' as const },
    { ...base, id: 'rev-completed', customerName: '已完成客户', paymentStatus: 'paid' as const, impositionJobId: 'job-3', impositionStatus: 'completed' as const },
    { ...base, id: 'rev-unpaid-done', customerName: '未付完成客户', paymentStatus: 'unpaid' as const, impositionJobId: 'job-4', impositionStatus: 'completed' as const },
    { ...base, id: 'rev-returned', customerName: '退回客户', paymentStatus: 'paid' as const, returned: true },
  ]
  mocks.invoke.mockImplementation(async command => {
    if (command === 'list_schematic_reviews') return { records: rows, total: rows.length, page: 1, pageSize: 20 }
  })
  render(<ConfigProvider theme={{ token: { motion: false } }}><SchematicReviewPage active revision={0} onEdit={vi.fn()}/></ConfigProvider>)
  expect(within((await screen.findByText('待拼版客户')).closest('tr')!).getByText('付款 · 待拼版')).toBeTruthy()
  expect(within(screen.getByText('拼版中客户').closest('tr')!).getByText('付款 · 拼版中')).toBeTruthy()
  expect(within(screen.getByText('已完成客户').closest('tr')!).getByText('付款 · 拼版完成')).toBeTruthy()
  expect(within(screen.getByText('未付完成客户').closest('tr')!).getByText('未付款 · 拼版完成')).toBeTruthy()
  expect(within(screen.getByText('退回客户').closest('tr')!).getByText('被退回')).toBeTruthy()
})

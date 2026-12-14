import { beforeEach, expect, test, vi } from 'vitest'
const mocks = vi.hoisted(() => ({ invoke: vi.fn(), handlers: new Map<string, (event: { payload: unknown }) => void>(), stop: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: mocks.invoke }))
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: async (name: string, handler: (event: { payload: unknown }) => void) => { mocks.handlers.set(name, handler); return mocks.stop } }))
import { importAssets } from '../src/modules/schematic/services/uploadService'
import { initialBackground, initialOptions } from '../src/modules/image-edit/imageEditSettings'
beforeEach(() => { vi.clearAllMocks(); mocks.handlers.clear(); vi.stubGlobal('window', { setTimeout }) })
test('compact completion waits for streamed SVG and keeps the original resources', async () => {
  const svg = '<svg width="20mm" height="30mm"/>'
  const onAssets = vi.fn()
  mocks.invoke.mockImplementation(async (_command, args) => {
    setTimeout(() => mocks.handlers.get('import-asset-batch')!({ payload: { requestId: args.requestId, assets: [{ id: 'one', svg }] } }), 10)
    return [{ id: 'one', svg: '' }]
  })
  const result = await importAssets(undefined, onAssets, 'ds.svg')
  expect(result).toEqual([{ id: 'one', svg }])
  expect(result[0]).toBe(onAssets.mock.calls[0][0][0])
  expect(mocks.stop).toHaveBeenCalledTimes(2)
})

test('full-size batch import keeps order, skips failures and returns progress without SVG events', async () => {
  const options = initialOptions({ widthPx: 2400, heightPx: 1200 })
  const items = [7, 8, 9].map(sourceRevision => ({ sourceRevision, options, background: initialBackground }))
  const onResult = vi.fn()
  const progress = vi.fn()
  mocks.invoke.mockResolvedValueOnce([{ id: 'one', storagePath: 'temp-assets/one.svg' }])
    .mockRejectedValueOnce('巡边失败')
    .mockResolvedValueOnce([{ id: 'three', storagePath: 'temp-assets/three.svg' }])
  const result = await importAssets(progress, undefined, { items, onResult })
  expect(result.map(asset => asset.id)).toEqual(['one', 'three'])
  expect(mocks.invoke).toHaveBeenCalledWith('import_order_artwork_svg', { ...items[0], requestId: expect.any(String) })
  expect(new Set(mocks.invoke.mock.calls.map(([, args]) => args.requestId)).size).toBe(3)
  expect(onResult.mock.calls).toEqual([[7, undefined], [8, '巡边失败'], [9, undefined]])
  expect(progress.mock.calls.map(([value]) => value.completed)).toEqual([0, 1, 2, 3])
  expect(mocks.handlers.size).toBe(0)
})

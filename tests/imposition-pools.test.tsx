import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { ConfigProvider } from 'antd'
import ImpositionPools from '../src/modules/imposition/ImpositionPools'
import PoolCustomerPie from '../src/modules/imposition/PoolCustomerPie'
import ImpositionPage from '../src/modules/imposition/ImpositionPage'
import { autoClassifySubmittedJob, getPoolDescendantIds, loadPoolRecords, orderPoolsChildrenFirst, poolImages, poolCustomers, readPools, recordsForPool, replacePoolImages, poolStorageKey, type ImpositionPool } from '../src/modules/imposition/impositionPoolStore'
import { loadAutoPoolBatches } from '../src/modules/imposition/autoImpositionPools'
import { autoClassifyPools, collectRuleFieldCatalog, movePoolPriority, summarizePoolRule, type PoolClassificationRule } from '../src/modules/imposition/impositionPoolRules'
import { normalizePublicProductOptions } from '../src/modules/schematic/services/publicProductOptionService'
import type { ImpositionRecord } from '../src/modules/imposition/impositionRecords'

const invoke = vi.hoisted(() => vi.fn())
const storageMode = vi.hoisted(() => vi.fn())
const loadPublicProductConfigs = vi.hoisted(() => vi.fn())
vi.mock('../src/services/backend', () => ({ invoke, storageMode }))
vi.mock('../src/modules/schematic/services/publicProductOptionService', async importOriginal => ({
  ...await importOriginal<typeof import('../src/modules/schematic/services/publicProductOptionService')>(),
  loadPublicProductConfigs,
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke, isTauri: () => false }))
vi.mock('../src/modules/imposition/ImpositionKonvaCanvas', () => ({ default: () => null }))
const records: ImpositionRecord[] = ['one', 'two'].map((id, index) => ({ id, sourceReviewId: id, customerName: index ? '客户乙' : '客户甲', output: `${id}.pdf`, submittedAt: '2026-10-19T01:00:00Z', paymentStatus: 'paid', status: 'pending', imageCount: 2, images: ['same-asset', 'other'].map(asset => ({ id: asset, name: `${id}-${asset}.svg`, sourceFileName: `${asset}.svg`, filePath: `D:/assets/${id}-${asset}.svg`, widthMm: 30, heightMm: 40, productId: 'product', productName: '照片夹', attributes: { QT: '8', Finish: 'Epoxy' }, attributeImages: {}, note: '', noteImage: null, productGroupId: '', productGroupLeaderId: '', productGroupPosition: 0 })) }))

beforeEach(() => {
  localStorage.clear()
  storageMode.mockResolvedValue({ shared: false })
  loadPublicProductConfigs.mockReset().mockResolvedValue([])
  Object.defineProperty(window, 'matchMedia', { configurable: true, value: () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }) })
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  invoke.mockImplementation(async (command, args) => {
    if (command === 'list_pending_impositions') return { records, total: 2, page: 1, pageSize: 100 }
    if (command === 'load_imposition_job') return records.find(record => record.id === args.id)
    if (command === 'load_imposition_thumbnail') return 'data:image/png;base64,aGVsbG8='
  })
})
afterEach(() => { cleanup(); vi.clearAllMocks() })

it('opens only the clicked customer images without an inline pool preview', async () => {
  localStorage.setItem(poolStorageKey(), JSON.stringify(replacePoolImages(readPools(), 'pool-blue', poolImages(records).map(item => item.key))))
  render(<ConfigProvider theme={{ token: { motion: false } }}><ImpositionPools active revision={0} onBack={() => {}} onStart={() => {}}/></ConfigProvider>)
  await screen.findByRole('img', { name: '客户图片占比饼图，共 4 张图片，2 位客户' })
  expect(screen.queryByText('池内图片预览')).toBeNull()
  fireEvent.click(screen.getByTitle('查看客户甲的图片'))
  const dialog = await screen.findByRole('dialog', { name: '客户甲 · 图片缩略图（2 张）' })
  expect(within(dialog).getByText('one-same-asset.svg')).toBeTruthy()
  expect(within(dialog).getByText('one-other.svg')).toBeTruthy()
  expect(within(dialog).queryByText('two-same-asset.svg')).toBeNull()
})

it('maps pie sectors to customers and ignores clicks outside the circle', () => {
  const onSelect = vi.fn()
  render(<PoolCustomerPie customers={[{ name: '客户甲', count: 3 }, { name: '客户乙', count: 1 }]} onSelect={onSelect}/>)
  const canvas = screen.getByRole('img')
  vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 300))
  fireEvent.click(canvas, { clientX: 180, clientY: 150 })
  expect(onSelect).toHaveBeenLastCalledWith('客户甲')
  fireEvent.click(canvas, { clientX: 130, clientY: 130 })
  expect(onSelect).toHaveBeenLastCalledWith('客户乙')
  fireEvent.click(canvas, { clientX: 0, clientY: 0 })
  fireEvent.click(canvas, { clientX: 150, clientY: 150 })
  expect(onSelect).toHaveBeenCalledTimes(2)
})

it('keeps repeated asset ids in different orders distinct and only packs selected pool images', () => {
  const images = poolImages(records)
  expect(new Set(images.map(image => image.key)).size).toBe(4)
  const pools = replacePoolImages(readPools(), 'pool-blue', [images[0].key, images[2].key])
  const moved = replacePoolImages(pools, 'pool-teal', [images[0].key])
  expect(moved[0].imageKeys).toEqual([images[2].key])
  expect(moved[1].imageKeys).toEqual([images[0].key])
  expect(poolCustomers([images[0], images[2]])).toHaveLength(2)
  const selected = recordsForPool(records, [images[0]])
  expect(selected).toHaveLength(1)
  expect(selected[0].images).toHaveLength(1)
  expect(records[0].images).toHaveLength(2)
})

it('reads every page even when the production list only shows the first page', async () => {
  invoke.mockImplementation(async (command, args) => {
    if (command === 'list_pending_impositions') return { records: [records[args.query.page - 1]], total: 2, page: args.query.page, pageSize: 1 }
    if (command === 'load_imposition_job') return records.find(record => record.id === args.id)
  })
  expect(await loadPoolRecords(new AbortController().signal)).toHaveLength(2)
  expect(invoke.mock.calls.filter(call => call[0] === 'list_pending_impositions')).toHaveLength(2)
})

it('shows actual thumbnail paths and persists manual membership before launching the pool', async () => {
  const onStart = vi.fn()
  render(<ConfigProvider theme={{ token: { motion: false } }}><ImpositionPools active revision={0} onBack={() => {}} onStart={onStart}/></ConfigProvider>)
  const manageButton = await screen.findByRole<HTMLButtonElement>('button', { name: '管理图片' })
  await waitFor(() => expect(manageButton.disabled).toBe(false))
  fireEvent.click(manageButton)
  const dialog = await screen.findByRole('dialog')
  await within(dialog).findByText('one-same-asset.svg')
  fireEvent.click(within(dialog).getAllByRole('checkbox')[1])
  fireEvent.click(within(dialog).getByRole('button', { name: /保存所选图片/ }))
  await waitFor(() => expect(JSON.parse(localStorage.getItem(poolStorageKey())!)[0].imageKeys).toEqual(['one::same-asset']))
  await waitFor(() => expect(screen.getAllByRole('img', { name: 'one-same-asset.svg' }).some(image => image.getAttribute('src') === 'data:image/png;base64,aGVsbG8=')).toBe(true))
  fireEvent.click(screen.getByRole('button', { name: '开始拼版' }))
  expect(onStart.mock.calls[0][0][0].images.map((image: { id: string }) => image.id)).toEqual(['same-asset'])
  expect(onStart.mock.calls[0][0]).toHaveLength(1)
})

it('does not overwrite unreadable saved configuration', async () => {
  localStorage.setItem(poolStorageKey(), '{broken')
  render(<ImpositionPools active revision={0} onBack={() => {}} onStart={() => {}}/>)
  await screen.findByText(/读取拼版池配置失败/)
  expect(localStorage.getItem(poolStorageKey())).toBe('{broken')
  expect((screen.getByRole('button', { name: /^新建池子/ }) as HTMLButtonElement).disabled).toBe(true)
})

it('retains the pool boundary when the workspace saves QT using a full job response', async () => {
  localStorage.setItem(poolStorageKey(), JSON.stringify(replacePoolImages(readPools(), 'pool-blue', ['one::same-asset'])))
  const original = invoke.getMockImplementation()!
  invoke.mockImplementation(async (command, args) => {
    if (command === 'update_imposition_image_quantity') return { ...records[0], images: records[0].images.map(image => image.id === args.imageId ? { ...image, attributes: { ...image.attributes, QT: String(args.quantity) } } : image) }
    return original(command, args)
  })
  render(<ConfigProvider theme={{ token: { motion: false } }}><ImpositionPage active revision={0}/></ConfigProvider>)
  fireEvent.click(await screen.findByRole('button', { name: '拼版池' }))
  await waitFor(() => expect((screen.getByRole('button', { name: '开始拼版' }) as HTMLButtonElement).disabled).toBe(false))
  fireEvent.click(screen.getByRole('button', { name: '开始拼版' }))
  fireEvent.click(await screen.findByRole('button', { name: '选择 客户甲 的拼版图片' }))
  const quantity = await screen.findByRole('spinbutton', { name: 'QT one-same-asset.svg' })
  fireEvent.change(quantity, { target: { value: '9' } })
  fireEvent.blur(quantity)
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('update_imposition_image_quantity', { jobId: 'one', imageId: 'same-asset', quantity: 9 }))
  fireEvent.mouseOver(screen.getByRole('switch', { name: '底座混排' }).closest('label')!)
  await screen.findByText('已选 1 张图片 · QT 9 份 · 间距 3 mm')
  expect(screen.queryByRole('spinbutton', { name: 'QT one-other.svg' })).toBeNull()
  expect(screen.queryByRole('spinbutton', { name: 'QT two-same-asset.svg' })).toBeNull()
})

it('keeps newly saved shared pool membership when an older refresh returns last', async () => {
  storageMode.mockResolvedValue({ shared: true })
  const pools = readPools()
  let finishSave!: () => void
  let finishRead!: (value: unknown) => void
  let reads = 0
  const original = invoke.getMockImplementation()!
  invoke.mockImplementation(async (command, args) => {
    if (command === 'load_cloud_pools') {
      if (++reads === 1) return { pools }
      return new Promise(resolve => { finishRead = resolve })
    }
    if (command === 'save_cloud_pools') return new Promise<void>(resolve => { finishSave = resolve })
    return original(command, args)
  })
  const props = { active: true, revision: 0, onBack: () => {}, onStart: () => {} }
  const view = render(<ImpositionPools {...props}/>)
  await waitFor(() => expect((screen.getByRole('button', { name: /^新建池子/ }) as HTMLButtonElement).disabled).toBe(false))
  fireEvent.click(screen.getByRole('button', { name: /^新建池子/ }))
  const dialog = await screen.findByRole('dialog')
  fireEvent.change(within(dialog).getByLabelText('池子名称'), { target: { value: '刚保存的池子' } })
  fireEvent.click(within(dialog).getByRole('button', { name: /保\s*存/ }))
  await waitFor(() => expect(finishSave).toBeTypeOf('function'))
  view.rerender(<ImpositionPools {...props} revision={1}/>)
  await waitFor(() => expect(finishRead).toBeTypeOf('function'))
  await act(async () => finishSave())
  await screen.findByRole('button', { name: '查看刚保存的池子' })
  await act(async () => finishRead({ pools }))
  expect(screen.queryByRole('button', { name: '查看刚保存的池子' })).not.toBeNull()
})

it('filters out non-pending (imposing / completed) jobs in loadPoolRecords', async () => {
  const imposingJob: ImpositionRecord = { ...records[0], id: 'job-imposing', status: 'imposing' }
  const completedJob: ImpositionRecord = { ...records[1], id: 'job-completed', status: 'completed' }
  invoke.mockImplementation(async (command, args) => {
    if (command === 'list_pending_impositions') {
      return { records: [records[0], imposingJob, completedJob], total: 3, page: 1, pageSize: 100 }
    }
    if (command === 'load_imposition_job') {
      return [records[0], imposingJob, completedJob].find(item => item.id === args.id)
    }
  })
  const loaded = await loadPoolRecords(new AbortController().signal)
  expect(loaded.map(item => item.id)).toEqual(['one'])
})

it('supports AND/OR multi-condition rules, priority order, manual override protection, and full reclassification', () => {
  const richRecords: ImpositionRecord[] = [
    {
      ...records[0],
      id: 'ord-1',
      customerName: 'Alice',
      paymentStatus: 'paid',
      images: [
        { ...records[0].images[0], id: 'img-epoxy', productName: '亚克力立牌', attributes: { QT: '5', Finish: 'Epoxy / Glossy', Thickness: '3mm' } },
        { ...records[0].images[1], id: 'img-holo', productName: '钥匙扣', attributes: { QT: '10', Finish: 'Holographic', Thickness: '4mm' } },
      ],
    },
    {
      ...records[1],
      id: 'ord-2',
      customerName: 'Bob',
      paymentStatus: 'unpaid',
      images: [
        { ...records[1].images[0], id: 'img-plain', productName: '亚克力立牌', attributes: { QT: '2', Finish: 'Clear', Thickness: '3mm' } },
      ],
    },
  ]
  const images = poolImages(richRecords)
  const ruleA: PoolClassificationRule = {
    enabled: true,
    logic: 'all',
    conditions: [
      { id: 'c1', fieldType: 'productName', operator: 'contains', value: '立牌' },
      { id: 'c2', fieldType: 'attribute', attributeKey: 'Finish', operator: 'in', values: ['Epoxy'] },
    ],
  }
  const ruleB: PoolClassificationRule = {
    enabled: true,
    logic: 'any',
    conditions: [
      { id: 'c3', fieldType: 'paymentStatus', operator: 'eq', value: 'unpaid' },
      { id: 'c4', fieldType: 'attribute', attributeKey: 'Thickness', operator: 'eq', value: '4mm' },
    ],
  }
  const initial: ImpositionPool[] = [
    { id: 'p1', name: '滴胶立牌池', color: 'blue', imageKeys: [], rule: ruleA },
    { id: 'p2', name: '常规/未付池', color: 'teal', imageKeys: [], rule: ruleB },
  ]

  expect(summarizePoolRule(ruleA)).toContain('产品 含 立牌')
  expect(summarizePoolRule(ruleA)).toContain('Finish ∈ [Epoxy]')

  // Auto-classify unassigned images in priority order
  const firstRun = autoClassifyPools(initial, images, { mode: 'unassigned' })
  expect(firstRun.assignedCount).toBe(3)
  expect(firstRun.pools[0].imageKeys).toEqual(['ord-1::img-epoxy'])
  expect(firstRun.pools[1].imageKeys).toEqual(['ord-1::img-holo', 'ord-2::img-plain'])

  // Manually remove ord-1::img-epoxy back to unassigned -> protected from auto-classify
  const manuallyRemoved = replacePoolImages(firstRun.pools, 'p1', [], { trackManualExclusions: true })
  expect(manuallyRemoved[0].manualExcludedKeys).toEqual(['ord-1::img-epoxy'])
  const secondRun = autoClassifyPools(manuallyRemoved, images, { mode: 'unassigned' })
  expect(secondRun.changed).toBe(false)
  expect(secondRun.pools[0].imageKeys).toEqual([])

  // Explicit full reclassification overrides manual exclusion
  const fullRun = autoClassifyPools(manuallyRemoved, images, { mode: 'all' })
  expect(fullRun.pools[0].imageKeys).toEqual(['ord-1::img-epoxy'])
  expect(fullRun.pools[0].manualExcludedKeys).toBeUndefined()

  // Priority reordering swaps first-match winner when rules overlap
  const overlapping: ImpositionPool[] = [
    { id: 'p1', name: '池1', color: 'blue', imageKeys: [], rule: { enabled: true, logic: 'all', conditions: [{ id: 'a', fieldType: 'productName', operator: 'contains', value: '立牌' }] } },
    { id: 'p2', name: '池2', color: 'teal', imageKeys: [], rule: { enabled: true, logic: 'all', conditions: [{ id: 'b', fieldType: 'paymentStatus', operator: 'eq', value: 'paid' }] } },
  ]
  const promoted = movePoolPriority(overlapping, 'p2', 'up')
  expect(promoted.map(p => p.id)).toEqual(['p2', 'p1'])
  const overlapResult = autoClassifyPools(promoted, images, { mode: 'all' })
  expect(overlapResult.pools[0].imageKeys).toEqual(['ord-1::img-epoxy', 'ord-1::img-holo'])
  expect(overlapResult.pools[1].imageKeys).toEqual(['ord-2::img-plain'])
})

it('configures classification rule in drawer, auto-assigns pending images, and supports post-submit background auto-pooling', async () => {
  render(<ConfigProvider theme={{ token: { motion: false } }}><ImpositionPools active revision={0} onBack={() => {}} onStart={() => {}}/></ConfigProvider>)
  await waitFor(() => expect((screen.getByRole('button', { name: '管理图片' }) as HTMLButtonElement).disabled).toBe(false))

  // Open rule drawer for first pool (生产池 A)
  fireEvent.click(screen.getAllByRole('button', { name: /设置分类/ })[0])
  const drawer = await screen.findByRole('dialog')
  expect(within(drawer).getByText('生产池 A · 自动分类规则')).toBeTruthy()

  // Default first condition uses attribute 'Finish'; fill value 'Epoxy' and save
  const valueInput = within(drawer).getByLabelText('条件 1 匹配值')
  fireEvent.change(valueInput, { target: { value: 'Epoxy' } })
  await within(drawer).findByText(/预计可自动归入/)
  fireEvent.click(within(drawer).getByRole('button', { name: '保存并自动归池' }))

  await waitFor(() => {
    const savedPools = JSON.parse(localStorage.getItem(poolStorageKey())!) as ImpositionPool[]
    expect(savedPools[0].rule?.enabled).toBe(true)
    expect(savedPools[0].imageKeys).toHaveLength(4)
  })
  expect(screen.getByText(/Finish = Epoxy/)).toBeTruthy()

  // Simulate a brand-new order submitted from SchematicReview -> background autoClassifySubmittedJob assigns it
  const newOrder: ImpositionRecord = {
    ...records[0],
    id: 'ord-new',
    customerName: '新客户',
    images: [{ ...records[0].images[0], id: 'new-img', attributes: { QT: '4', Finish: 'Epoxy' } }],
  }
  const originalImpl = invoke.getMockImplementation()!
  invoke.mockImplementation(async (command, args) => {
    if (command === 'load_imposition_job' && args.id === 'ord-new') return newOrder
    return originalImpl(command, args)
  })
  const assigned = await autoClassifySubmittedJob('ord-new')
  expect(assigned).toBe(1)
  const afterSubmit = JSON.parse(localStorage.getItem(poolStorageKey())!) as ImpositionPool[]
  expect(afterSubmit[0].imageKeys).toContain('ord-new::new-img')
})

it('offers public catalog attributes for empty pools and routes a submitted image with combined catalog rules', async () => {
  const products = normalizePublicProductOptions({ categories: [{
    name: 'acrylic',
    titleZh: '亚克力',
    products: [{
      productId: 'standee',
      titleZh: '立牌',
      options: [
        { name: 'Print Option', labelZh: '印刷选项', values: [{ name: 'Clear', labelZh: '透明' }] },
        { name: 'Finish', values: [{ name: 'Epoxy', labelZh: '滴胶' }] },
      ],
    }],
  }] })
  const catalog = collectRuleFieldCatalog([], products)
  expect(catalog.categories.get('acrylic')).toBe('亚克力')
  expect(catalog.products.get('public:standee')).toBe('立牌')
  expect(catalog.attributeValueLabels.get('Print Option')?.get('Clear')).toBe('透明')
  expect(catalog.attributeValueLabels.get('工艺')?.get('Epoxy')).toBe('滴胶')

  const rule: PoolClassificationRule = {
    enabled: true,
    logic: 'all',
    conditions: [
      { id: 'category', fieldType: 'productCategory', operator: 'eq', value: 'acrylic' },
      { id: 'product', fieldType: 'productId', operator: 'eq', value: 'public:standee' },
      { id: 'print', fieldType: 'attribute', attributeKey: 'Print Option', operator: 'eq', value: 'Clear' },
      { id: 'finish', fieldType: 'attribute', attributeKey: '工艺', operator: 'in', values: ['Epoxy'] },
    ],
  }
  const [target, ...otherPools] = readPools()
  localStorage.setItem(poolStorageKey(), JSON.stringify([{ ...target, rule }, ...otherPools]))
  const image = { ...records[0].images[0], productId: 'public:standee', productName: '新版立牌' }
  const job = {
    ...records[0],
    id: 'public-catalog-submission',
    images: [
      { ...image, id: 'match', attributes: { 'Print Option': 'Clear', 工艺: 'Epoxy' } },
      { ...image, id: 'legacy', attributes: { 'Print Option': 'Clear', Finish: 'Epoxy / Holographic' } },
      { ...image, id: 'different-print', attributes: { 'Print Option': 'Opaque', 工艺: 'Epoxy' } },
    ],
  }
  const original = invoke.getMockImplementation()!
  invoke.mockImplementation((command, args) => command === 'load_imposition_job' && args.id === job.id
    ? Promise.resolve(job)
    : original(command, args))
  loadPublicProductConfigs.mockResolvedValue(products)
  const assigned = await autoClassifySubmittedJob(job.id)
  expect(loadPublicProductConfigs).toHaveBeenCalled()
  expect(invoke).toHaveBeenCalledWith('load_imposition_job', { id: job.id })
  expect(assigned).toBe(2)
  expect(readPools()[0].imageKeys).toEqual([`${job.id}::match`, `${job.id}::legacy`])
})

it('classifies into deepest matching sub-pool first, falls back to parent, and orders tasks children-first', async () => {
  const hierarchicalPools: ImpositionPool[] = [
    {
      id: 'parent',
      name: '亚克力大池',
      color: 'blue',
      imageKeys: [],
      rule: {
        enabled: true,
        logic: 'all',
        conditions: [{ id: 'c1', fieldType: 'productName', operator: 'eq', value: '照片夹' }],
      },
    },
    {
      id: 'child-epoxy',
      name: '滴胶子池',
      color: 'teal',
      parentId: 'parent',
      imageKeys: [],
      rule: {
        enabled: true,
        logic: 'all',
        conditions: [{ id: 'c2', fieldType: 'attribute', attributeKey: 'Finish', operator: 'eq', value: 'Epoxy' }],
      },
    },
    {
      id: 'grandchild-vip',
      name: '客户甲加急子池',
      color: 'violet',
      parentId: 'child-epoxy',
      imageKeys: [],
      rule: {
        enabled: true,
        logic: 'all',
        conditions: [{ id: 'c3', fieldType: 'customerName', operator: 'eq', value: '客户甲' }],
      },
    },
  ]

  const sampleRecords: ImpositionRecord[] = [
    {
      ...records[0],
      id: 'job-a',
      customerName: '客户甲',
      images: [
        { ...records[0].images[0], id: 'img-vip', productName: '照片夹', attributes: { Finish: 'Epoxy' } },
        { ...records[0].images[0], id: 'img-parent-only', productName: '照片夹', attributes: { Finish: 'Clear' } },
      ],
    },
    {
      ...records[1],
      id: 'job-b',
      customerName: '客户乙',
      images: [
        { ...records[1].images[0], id: 'img-epoxy', productName: '照片夹', attributes: { Finish: 'Epoxy' } },
      ],
    },
  ]

  const classified = autoClassifyPools(hierarchicalPools, poolImages(sampleRecords), { mode: 'all' })
  expect(classified.pools.find(p => p.id === 'grandchild-vip')?.imageKeys).toEqual(['job-a::img-vip'])
  expect(classified.pools.find(p => p.id === 'child-epoxy')?.imageKeys).toEqual(['job-b::img-epoxy'])
  expect(classified.pools.find(p => p.id === 'parent')?.imageKeys).toEqual(['job-a::img-parent-only'])

  expect(getPoolDescendantIds(classified.pools, 'parent')).toEqual(['grandchild-vip', 'child-epoxy'])
  expect(orderPoolsChildrenFirst(classified.pools).map(p => p.id)).toEqual(['grandchild-vip', 'child-epoxy', 'parent'])

  localStorage.setItem(poolStorageKey(), JSON.stringify(classified.pools))
  const original = invoke.getMockImplementation()!
  invoke.mockImplementation(async (command, args) => {
    if (command === 'load_imposition_job') return sampleRecords.find(r => r.id === args.id)
    return original(command, args)
  })

  const batches = await loadAutoPoolBatches(new Set())
  expect(batches.map(batch => batch[0].poolId)).toEqual(['grandchild-vip', 'child-epoxy', 'parent'])
  expect(batches[0][0].poolName).toBe('亚克力大池 / 滴胶子池 / 客户甲加急子池')
})

it('supports manually combining a parent pool and all its sub-pools for imposition', async () => {
  const pools: ImpositionPool[] = [
    { id: 'root-pool', name: '立牌大池', color: 'blue', imageKeys: ['one::same-asset'] },
    { id: 'sub-pool', name: '立牌子池', color: 'teal', parentId: 'root-pool', imageKeys: ['two::other'] },
  ]
  localStorage.setItem(poolStorageKey(), JSON.stringify(pools))
  const onStart = vi.fn()
  render(<ConfigProvider theme={{ token: { motion: false } }}><ImpositionPools active revision={0} onBack={() => {}} onStart={onStart}/></ConfigProvider>)

  const combineBtn = await screen.findByRole<HTMLButtonElement>('button', { name: '合并子池拼版（2）' })
  await waitFor(() => expect(combineBtn.disabled).toBe(false))
  fireEvent.click(combineBtn)
  expect(onStart).toHaveBeenCalledTimes(1)
  expect(onStart.mock.calls[0][0].map((r: ImpositionRecord) => `${r.id}:${r.images.map(i => i.id).join(',')}`)).toEqual([
    'one:same-asset',
    'two:other',
  ])
})

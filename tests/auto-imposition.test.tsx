vi.mock('../src/services/backend', async () => {
  const core = await import('@tauri-apps/api/core')
  return { invoke: core.invoke, storageMode: async () => ({ shared: false }) }
})
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { StrictMode } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ConfigProvider } from 'antd'
import ImpositionPage from '../src/modules/imposition/ImpositionPage'
import AutoImpositionOverlay from '../src/modules/imposition/AutoImpositionOverlay'
import {
  APPEND_FULL_BOARD_UTILIZATION_THRESHOLD,
  mergeAppendPackingPlans,
  partitionBoardsForAppend,
  repackAppendTail,
} from '../src/modules/imposition/autoImpositionAppend'
import {
  getAutoImpositionSnapshot,
  resetAutoImpositionStore,
  resolvePendingAlert,
  setAppendUtilizationThresholdPercent,
  setAutoImpositionDebounceMs,
  setAutoImpositionEnabled,
  syncAutoImpositionOrders,
  updateCompletedTaskPlan,
} from '../src/modules/imposition/autoImpositionStore'
import {
  hydrateTaskDetailSnapshot,
  serializeTaskDetailSnapshot,
  type ImpositionTaskSummaryDto,
} from '../src/modules/imposition/impositionTaskApi'
import {
  IMPOSITION_CANCELLED_ERROR,
  expandImpositionImages,
  type ImpositionJob,
  type ImpositionRecord,
  type NestRequest,
  type NestResult,
  type ProductionImage,
} from '../src/modules/imposition/impositionRecords'
import { poolStorageKey } from '../src/modules/imposition/impositionPoolStore'
import { DEFAULT_LAYOUT, DEFAULT_LAYOUT_PRESETS } from '../src/modules/imposition/layoutPresetStore'
import type { PackedImpositionItem } from '../src/modules/imposition/ImpositionKonvaCanvas'
import type { PackingEdit } from '../src/modules/imposition/packingEdits'
import { summarizePackingResult, type PackingPlan } from '../src/modules/imposition/packingAlgorithms'

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  canvas: vi.fn((_props: { pages: PackedImpositionItem[][]; onEdit?: (pages: PackedImpositionItem[][], edit: PackingEdit) => void }) => null),
}))

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke, isTauri: () => false }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }))
vi.mock('../src/modules/imposition/layoutPresetStore', async importOriginal => ({
  ...await importOriginal<typeof import('../src/modules/imposition/layoutPresetStore')>(),
  listLayoutPresets: async () => ({ presets: DEFAULT_LAYOUT_PRESETS, canManage: true }),
}))
vi.mock('../src/modules/imposition/ImpositionKonvaCanvas', () => ({ default: mocks.canvas }))

function makeImage(id: string, widthMm: number, heightMm: number, qt = 1): ProductionImage {
  return {
    id,
    name: `${id}.svg`,
    sourceFileName: `${id}.svg`,
    filePath: `C:/assets/${id}.svg`,
    widthMm,
    heightMm,
    productId: 'p1',
    productName: '立牌',
    attributes: { QT: String(qt) },
    attributeImages: {},
    note: '',
    noteImage: null,
    productGroupId: 'g1',
    productGroupLeaderId: id,
    productGroupPosition: 1,
  }
}

function makeJob(id: string, customerName: string, paymentStatus: 'paid' | 'unpaid' = 'paid', imageCount = 1): ImpositionJob {
  return {
    id,
    sourceReviewId: `rev-${id}`,
    customerName,
    output: `C:/out/${id}.pdf`,
    submittedAt: '2026-12-03T08:00:00Z',
    paymentStatus,
    status: 'pending',
    imageCount,
  }
}

function rectPolygon(w: number, h: number): Array<[number, number]> {
  return [[0, 0], [w, 0], [w, h], [0, h]]
}

describe('autoImpositionAppend', () => {
  it('preserves exact QT identities and leaves the least utilized rebuilt board last', async () => {
    const old = makeImage('old-order::image', 25, 40, 3)
    const fresh = makeImage('new-order::image', 50, 50, 2)
    const oldCopies = expandImpositionImages([old])
    const newCopies = expandImpositionImages([fresh])
    const layout = { ...DEFAULT_LAYOUT, plateWidth: 100, plateHeight: 100, effectiveRight: 0, effectiveWidth: 100, effectiveHeight: 100 }
    const polygons = { [old.id]: rectPolygon(25, 40), [fresh.id]: rectPolygon(50, 50) }
    const place = (id: string, sheetIndex: number, xMm: number, widthMm: number, heightMm: number, rotationDeg = 0) => ({
      id, sheetIndex, xMm, yMm: 5, widthMm, heightMm, rotationDeg,
    })
    const parent = summarizePackingResult({ placements: [place(oldCopies[1].id, 0, 12, 25, 40, 90), place(oldCopies[2].id, 1, 40, 25, 40)],
      unplaced: [old.id], sheetsUsed: 2, utilization: .1, algorithm: 'test' }, oldCopies, polygons)
    const solve = vi.fn(async (_request: NestRequest): Promise<NestResult> => ({
      placements: [place(fresh.id, 0, 4, 50, 50), place(old.id, 1, 8, 25, 40, 180), place(newCopies[1].id, 1, 36, 50, 50)],
      unplaced: [], sheetsUsed: 2, utilization: .3, algorithm: 'test',
    }))
    const result = await repackAppendTail({ parent, request: {
      plateWidthMm: 100, plateHeightMm: 100, effectiveWidthMm: 100, effectiveHeightMm: 100, effectiveRightMm: 0,
      spacingMm: 3, objective: 'combined', allowBaseMixing: true, items: [old, fresh].map(image => ({ id: image.id, widthMm: image.widthMm, heightMm: image.heightMm })),
    }, lineOnlyBySource: new Map(), newCopies, allCopies: [...oldCopies, ...newCopies], polygons, layout, threshold: .3, solve })
    expect(solve).toHaveBeenCalledOnce()
    expect(solve.mock.calls[0][0].items.map(item => [item.id, item.quantity])).toEqual([[old.id, 1], [fresh.id, 2]])
    expect(result.plan.pages[0]).toBe(parent.pages[0])
    expect(result.plan.pages[1][0]).toMatchObject({ image: oldCopies[2], x: 8, rotation: 180 })
    expect(result.plan.pages[1][0].image).toBe(oldCopies[2])
    expect(result.plan.unplacedIds).toEqual([old.id])
    expect(result.plan.placedCount).toBe(4)
    expect(result.tails[0]).toMatchObject({ index: 2, utilization: .25 })
    expect(result.plan.utilization).toBeCloseTo(.7 / 3)
  })

  it('puts full repeat boards ahead of the sparse rebuilt subject tail and reuses that tail next time', async () => {
    const [old, repeat, base, next] = [makeImage('old', 26, 100), makeImage('repeat', 70, 100, 3),
      makeImage('base', 80, 100), makeImage('next', 10, 100, 2)]
    const repeats = expandImpositionImages([repeat])
    const nextCopies = expandImpositionImages([next])
    const layout = { ...DEFAULT_LAYOUT, plateWidth: 100, plateHeight: 100, effectiveRight: 0, effectiveWidth: 100, effectiveHeight: 100 }
    const items = [old, repeat, base, next].map(image => ({ id: image.id, widthMm: image.widthMm, heightMm: image.heightMm, lineOnly: image === base }))
    const lineOnlyBySource = new Map(items.map(item => [item.id, item.lineOnly]))
    const polygons = Object.fromEntries(items.map(item => [item.id, rectPolygon(item.widthMm, item.heightMm)]))
    const place = (id: string, sheetIndex: number, widthMm: number, xMm = 0) => ({ id, sheetIndex, widthMm, heightMm: 100, xMm, yMm: 0, rotationDeg: 0 })
    const resultFor = (placements: NestResult['placements'], sheetsUsed: number): NestResult => ({ placements, sheetsUsed, unplaced: [], utilization: .5, algorithm: 'test' })
    const parent = summarizePackingResult(resultFor([place(old.id, 0, 26), place(base.id, 1, 80)], 2), [old, base], polygons)
    const request = { plateWidthMm: 100, plateHeightMm: 100, effectiveWidthMm: 100, effectiveHeightMm: 100, effectiveRightMm: 0,
      spacingMm: 3, objective: 'combined', allowBaseMixing: false, items }
    const solve = vi.fn(async (_request: NestRequest) => resultFor([place(old.id, 0, 26), ...repeats.map((image, i) => place(image.id, i + 1, 70))], 4))
    const first = await repackAppendTail({ parent, request, lineOnlyBySource, newCopies: repeats, allCopies: [old, ...repeats, base], polygons, layout, threshold: .6, solve })
    expect(first.plan.pages.map(page => page[0].image.id)).toEqual([...repeats.map(image => image.id), old.id, base.id])
    expect(first.tails[0]).toMatchObject({ index: 3, utilization: .26 })

    const mixed = [place(old.id, 0, 26), place(next.id, 0, 10, 30)]
    solve.mockResolvedValueOnce(resultFor([...mixed, place(nextCopies[1].id, 1, 10)], 2))
    solve.mockResolvedValueOnce(resultFor([...mixed, place(nextCopies[1].id, 0, 10, 44)], 1))
    const second = await repackAppendTail({ parent: first.plan, request, lineOnlyBySource, newCopies: nextCopies, allCopies: [old, ...repeats, base, ...nextCopies], polygons, layout, threshold: .6, solve })
    expect(solve.mock.calls[2][0].items.map(item => item.id)).toEqual([old.id, next.id])
    expect(solve.mock.calls[3][0].appendBoards?.[0].map(slot => slot.sourceId)).toEqual([old.id, next.id])
    expect(second.plan.pages[0]).toBe(first.plan.pages[0])
    expect(second.plan.pages[3].map(item => item.image.id)).toEqual([old.id, ...nextCopies.map(image => image.id)])
    expect(second.plan.pages[4]).toBe(parent.pages[1])
  })

  it.each([
    { label: '主体追加跳过两块底座', mix: false, parentIds: ['subject-tail', 'base-first', 'base-tail'], newIds: ['new-subject'], calls: [['subject-tail', 'new-subject']], order: [['subject-tail', 'new-subject'], ['base-first'], ['base-tail']] },
    { label: '底座追加保留主体与前置底座', mix: false, parentIds: ['subject-first', 'subject-tail', 'base-first', 'base-tail'], newIds: ['new-base'], calls: [['base-tail', 'new-base']], order: [['subject-first'], ['subject-tail'], ['base-first'], ['base-tail', 'new-base']] },
    { label: '两类同时追加各自重排', mix: false, parentIds: ['subject-first', 'subject-tail', 'base-first', 'base-tail'], newIds: ['new-subject', 'new-base'], calls: [['subject-tail', 'new-subject'], ['base-tail', 'new-base']], order: [['subject-first'], ['subject-tail', 'new-subject'], ['base-first'], ['base-tail', 'new-base']] },
    { label: '缺少同类板时新开主体板', mix: false, parentIds: ['base-first', 'base-tail'], newIds: ['new-subject'], calls: [['new-subject']], order: [['new-subject'], ['base-first'], ['base-tail']] },
    { label: '缺少同类板时新开底座板', mix: false, parentIds: ['subject-first', 'subject-tail'], newIds: ['new-base'], calls: [['new-base']], order: [['subject-first'], ['subject-tail'], ['new-base']] },
    { label: '最后的主体板达标时直接开新板，前方稀疏主体板保持锁定', mix: false, parentIds: ['subject-tail', 'subject-first', 'base-first', 'base-tail'], newIds: ['new-subject'], calls: [['new-subject']], order: [['subject-tail'], ['subject-first'], ['new-subject'], ['base-first'], ['base-tail']] },
    { label: '有多块稀疏主体板时只重排最后一块，溢出新板排在底座前', mix: false, overflow: true, parentIds: ['subject-early', 'subject-tail', 'base-tail'], newIds: ['new-subject'], calls: [['subject-tail', 'new-subject'], ['subject-tail', 'new-subject']], order: [['subject-early'], ['subject-tail'], ['new-subject'], ['base-tail']] },
    { label: '全部主体板达标时只为新增图元开板', mix: false, parentIds: ['subject-first', 'base-tail'], newIds: ['new-subject'], calls: [['new-subject']], order: [['subject-first'], ['new-subject'], ['base-tail']] },
    { label: '混排只重排全局尾板', mix: true, parentIds: ['subject-tail', 'base-first', 'base-tail'], newIds: ['new-subject'], calls: [['base-tail', 'new-subject']], order: [['subject-tail'], ['base-first'], ['base-tail', 'new-subject']] },
  ])('$label', async ({ mix, overflow, parentIds, newIds, calls, order }) => {
    const parentCopies = parentIds.map(id => makeImage(id, 20, 20))
    const newCopies = newIds.map(id => makeImage(id, 20, 20))
    const allCopies = [...parentCopies, ...newCopies]
    const lineOnlyBySource = new Map(allCopies.map(image => [image.id, image.id.includes('base')]))
    const polygons = Object.fromEntries(allCopies.map(image => [image.id, rectPolygon(20, 20)]))
    for (const id of parentIds.filter(id => id.endsWith('-first'))) polygons[id] = rectPolygon(DEFAULT_LAYOUT.effectiveWidth, DEFAULT_LAYOUT.effectiveHeight * .6)
    const place = (id: string, sheetIndex: number, xMm: number, rotationDeg: number) => ({ id, sheetIndex, xMm, yMm: 15, widthMm: 20, heightMm: 20, rotationDeg })
    const parent = summarizePackingResult({ placements: parentIds.map((id, index) => place(id, index, 22, 0)),
      unplaced: [], sheetsUsed: parentIds.length, utilization: .1, algorithm: 'test' }, parentCopies, polygons)
    const solve = vi.fn(async (request: NestRequest): Promise<NestResult> => ({
      placements: request.items.map((item, index) => place(item.id, overflow ? index : 0, 42 + index * 25, 90)),
      unplaced: [], sheetsUsed: overflow ? request.items.length : 1, utilization: .3, algorithm: 'test',
    }))
    const result = await repackAppendTail({ parent, request: {
      plateWidthMm: 300, plateHeightMm: 464, effectiveWidthMm: 277, effectiveHeightMm: 440, effectiveRightMm: 13,
      spacingMm: 3, objective: 'combined', allowBaseMixing: mix,
      items: allCopies.map(image => ({ id: image.id, widthMm: 20, heightMm: 20, lineOnly: lineOnlyBySource.get(image.id) })),
    }, lineOnlyBySource, newCopies, allCopies, polygons, layout: DEFAULT_LAYOUT, threshold: .6, solve })
    expect(solve.mock.calls.map(([request]) => request.items.map(item => item.id))).toEqual(calls)
    expect(result.plan.pages.map(page => page.map(item => item.image.id))).toEqual(order)
    for (const page of parent.pages) {
      const updated = result.plan.pages.find(candidate => candidate.some(item => item.image.id === page[0].image.id))!
      if (updated.length > 1) expect(updated[0]).toMatchObject({ image: page[0].image, x: 42, rotation: 90 })
      else if (!calls.flat().includes(page[0].image.id)) expect(updated).toBe(page)
    }
    if (!mix) expect(result.plan.pages.every(page => new Set(page.map(item => lineOnlyBySource.get(item.image.id))).size === 1)).toBe(true)
    expect(result.plan.placedCount).toBe(allCopies.length)
    expect(result.plan.unplacedIds).toEqual([])
  })
  it('locks repeated master boards and >=75% boards while extracting <75% tail boards and conserving QT', () => {
    // Effective area: 285 x 440 = 125,400 mm^2. 75% threshold = 94,050 mm^2.
    const imgFull = makeImage('job1::full', 280, 360, 1) // 100,800 mm^2 (~80.4%)
    const imgTail = makeImage('job1::tail', 100, 100, 2) // 10,000 mm^2 each (~15.9% total on tail board)
    const imgNew = makeImage('job2::fresh', 120, 120, 1)

    const polygons: Record<string, Array<[number, number]>> = {
      'job1::full': rectPolygon(280, 360),
      'job1::tail': rectPolygon(100, 100),
      'job2::fresh': rectPolygon(120, 120),
    }

    const parentPlan: PackingPlan = {
      pages: [
        [{ image: imgFull, x: 10, y: 12, width: 280, height: 360, rotation: 0 }],
        [
          { image: imgTail, x: 10, y: 12, width: 100, height: 100, rotation: 0 },
          { image: { ...imgTail, id: 'job1::tail#qt-2', sourceImageId: 'job1::tail', quantityIndex: 2 }, x: 120, y: 12, width: 100, height: 100, rotation: 0 },
        ],
      ],
      sheetsUsed: 2,
      placedCount: 3,
      utilization: 0.48,
      cuttingLines: 2,
      unplacedCount: 0,
      unplacedIds: [],
      excludedItems: [],
      warnings: [],
      algorithm: 'tools/local',
    }

    const partition = partitionBoardsForAppend(parentPlan, DEFAULT_LAYOUT, polygons, APPEND_FULL_BOARD_UTILIZATION_THRESHOLD)
    expect(partition.keptBoardCount).toBe(1)
    expect(partition.extractedBoardCount).toBe(1)
    expect(partition.extractedQuantities.get('job1::tail')).toBe(2)
    expect(partition.extractedQuantities.has('job1::full')).toBe(false)

    // Solver packs the 2 tail copies + 1 new image onto 1 combined board (sheetIndex 0).
    const repackedResult: NestResult = {
      placements: [
        { id: 'job1::tail', sheetIndex: 0, xMm: 10, yMm: 12, widthMm: 100, heightMm: 100, rotationDeg: 0 },
        { id: 'job1::tail#qt-2', sheetIndex: 0, xMm: 120, yMm: 12, widthMm: 100, heightMm: 100, rotationDeg: 0 },
        { id: 'job2::fresh', sheetIndex: 0, xMm: 10, yMm: 122, widthMm: 120, heightMm: 120, rotationDeg: 0 },
      ],
      unplaced: [],
      sheetsUsed: 1,
      utilization: 0.27,
      algorithm: 'tools/local',
    }

    const merged = mergeAppendPackingPlans({
      keptPages: partition.keptPages,
      repackedResult,
      combinedBaseImages: [imgFull, imgTail, imgNew],
      combinedPolygons: polygons,
      layout: DEFAULT_LAYOUT,
    })

    expect(merged.sheetsUsed).toBe(2)
    expect(merged.placedCount).toBe(4)
    expect(merged.unplacedCount).toBe(0)
    expect(merged.pages[0]).toHaveLength(1)
    expect(merged.pages[0][0].image.id).toBe('job1::full')
    expect(merged.pages[1]).toHaveLength(3)
    const ids = merged.pages.flat().map(item => item.image.id)
    expect(new Set(ids).size).toBe(4)
  })

  it('always locks repeated master boards even when utilization is under 75%', () => {
    const imgRepeat = makeImage('job1::rep', 100, 100, 2)
    const polygons = { 'job1::rep': rectPolygon(100, 100) }
    const plan: PackingPlan = {
      pages: [
        [{ image: imgRepeat, x: 10, y: 12, width: 100, height: 100, rotation: 0 }],
        [{ image: { ...imgRepeat, id: 'job1::rep#qt-2', sourceImageId: 'job1::rep', quantityIndex: 2 }, x: 10, y: 12, width: 100, height: 100, rotation: 0 }],
      ],
      sheetsUsed: 2,
      placedCount: 2,
      utilization: 0.08,
      cuttingLines: 1,
      unplacedCount: 0,
      unplacedIds: [],
      excludedItems: [],
      warnings: [],
      algorithm: 'tools/local',
    }

    const partition = partitionBoardsForAppend(plan, DEFAULT_LAYOUT, polygons)
    expect(partition.keptBoardCount).toBe(2)
    expect(partition.extractedBoardCount).toBe(0)
    expect(partition.extractedQuantities.size).toBe(0)
  })
})

function setTestPools(...groups: string[][]) {
  localStorage.setItem(poolStorageKey(), JSON.stringify(groups.map((imageKeys, index) => ({
    id: 'pool-' + index, name: '测试池' + index, color: 'blue', imageKeys,
  }))))
}

function assignJobs(jobs: ImpositionJob[], records: Record<string, ImpositionRecord>) {
  setTestPools(jobs.flatMap(job => records[job.id].images.map(image => job.id + '::' + image.id)))
}

describe('autoImpositionStore and UI workflow', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    resetAutoImpositionStore()
    setAutoImpositionDebounceMs(0)
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation(query => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    })
    if (typeof window.ResizeObserver === 'undefined') {
      window.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    }
  })

  afterEach(() => {
    cleanup()
    resetAutoImpositionStore()
  })

  it('only queues pool members, splits one order across pools and skips unassigned images', async () => {
    const job = makeJob('split', '同一客户', 'unpaid', 3)
    const record = { ...job, images: ['clear', 'glue', 'unassigned'].map(id => makeImage(id, 30, 30)) }
    const solves: string[][] = []
    mocks.invoke.mockImplementation(async (command: string, args: Record<string, unknown>) => {
      if (command === 'load_imposition_job') return record
      if (command === 'load_imposition_geometry') return { polygon: rectPolygon(30, 30), lineOnly: false }
      if (command === 'pack_imposition_irregular') {
        const ids = (args.request as NestRequest).items.map(image => image.id)
        solves.push(ids)
        return {
          placements: ids.map(id => ({ id, sheetIndex: 0, xMm: 10, yMm: 10, widthMm: 30, heightMm: 30, rotationDeg: 0 })),
          unplaced: [], sheetsUsed: 1, utilization: 0.01, algorithm: 'tools/local',
        }
      }
    })
    await syncAutoImpositionOrders({ immediate: true })
    expect(getAutoImpositionSnapshot().tasks).toHaveLength(0)
    setTestPools(['split::glue'], [], ['split::clear'])
    await syncAutoImpositionOrders({ immediate: true })
    await waitFor(() => expect(getAutoImpositionSnapshot().tasks.map(task => task.stage)).toEqual(['completed', 'completed']))
    expect(solves).toEqual([['split::glue'], ['split::glue'], ['split::glue'], ['split::clear'], ['split::clear'], ['split::clear']])
    const tasks = getAutoImpositionSnapshot().tasks
    expect(tasks.map(task => task.jobs[0].poolName)).toEqual(['测试池0', '测试池2'])
    expect(tasks.map(task => task.records.split.images.map(image => image.id))).toEqual([['glue'], ['clear']])
    await syncAutoImpositionOrders({ immediate: true })
    expect(getAutoImpositionSnapshot().tasks).toHaveLength(2)
    expect(mocks.invoke.mock.calls.some(([command]) => command === 'list_pending_impositions')).toBe(false)
  })

  it('resumes a partially claimed order after reload and only admits its newly pooled image', async () => {
    const job = makeJob('partial', '分池客户', 'paid', 3)
    const created: ImpositionJob[][] = []
    setTestPools(['partial::done'], ['partial::new'])
    mocks.invoke.mockImplementation(async (command: string, args: Record<string, unknown>) => {
      if (command === 'list_imposition_tasks') return {
        records: [], total: 0, page: 1, pageSize: 20, runningCount: 0, queuedCount: 0, completedCount: 0,
        claimedJobIds: [job.id], partialClaims: { partial: ['done'] },
      }
      if (command === 'load_imposition_job') return { ...job, images: ['done', 'new', 'outside'].map(id => makeImage(id, 30, 30)) }
      if (command === 'create_imposition_task') {
        created.push((args.input as { jobs: ImpositionJob[] }).jobs)
        return { created: false, cancelledTaskIds: [] }
      }
    })
    await syncAutoImpositionOrders({ immediate: true })
    expect(created).toEqual([[expect.objectContaining({
      id: 'partial', poolId: 'pool-1', poolImageIds: ['new'], sourceImageCount: 3, imageCount: 1,
    })]])
  })

  it('queues a different pool without offering cross-pool append and rechecks membership before solving', async () => {
    const job = makeJob('moved', '分池客户', 'paid', 2)
    const solves: Array<(result: NestResult) => void> = []
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === 'load_imposition_job') return { ...job, images: ['a', 'b'].map(id => makeImage(id, 30, 30)) }
      if (command === 'load_imposition_geometry') return { polygon: rectPolygon(30, 30), lineOnly: false }
      if (command === 'pack_imposition_irregular') return new Promise<NestResult>(resolve => solves.push(resolve))
    })
    setTestPools(['moved::a'])
    await syncAutoImpositionOrders({ immediate: true })
    await waitFor(() => expect(solves).toHaveLength(1))
    setTestPools(['moved::a'], ['moved::b'])
    await syncAutoImpositionOrders({ immediate: true })
    expect(getAutoImpositionSnapshot().pendingAlert).toBeUndefined()
    expect(getAutoImpositionSnapshot().tasks[1].stage).toBe('queued')
    setTestPools(['moved::a'], [])
    for (let i = 0; i < 3; i++) {
      await waitFor(() => expect(solves).toHaveLength(i + 1))
      solves[i]({
        placements: [{ id: 'moved::a', sheetIndex: 0, xMm: 10, yMm: 10, widthMm: 30, heightMm: 30, rotationDeg: 0 }],
        unplaced: [], sheetsUsed: 1, utilization: 0.01, algorithm: 'tools/local',
      })
    }
    await waitFor(() => expect(getAutoImpositionSnapshot().tasks[1].stage).toBe('cancelled'))
    expect(solves).toHaveLength(3)
  })

  it('uses pooled paid and unpaid images, ignores non-pending jobs, preserves paymentStatus, and echoes detail workspace with edit write-back', async () => {
    const paidJob1 = makeJob('job-1', '客户甲', 'paid', 1)
    const completedJob: ImpositionJob = { ...makeJob('job-done', '已完成客户', 'paid', 1), status: 'completed' }
    const unpaidJob2 = makeJob('job-2', '客户乙', 'unpaid', 1)

    const records: Record<string, ImpositionRecord> = {
      'job-1': { ...paidJob1, images: [makeImage('img-a', 80, 80, 2)] },
      'job-2': { ...unpaidJob2, images: [makeImage('img-b', 60, 60, 1)] },
    }
    setTestPools(['job-1::img-a', 'job-2::img-b', 'job-done::old'])
    records['job-done'] = { ...completedJob, images: [makeImage('old', 50, 50)] }
    const solverCalls: NestRequest[] = []

    mocks.invoke.mockImplementation(async (command: string, args: Record<string, unknown>) => {
      if (command === 'list_pending_impositions') {
        const query = (args?.query ?? {}) as { page?: number; pageSize?: number }
        if (query.page === 1) {
          return { records: [paidJob1, completedJob], total: 101, page: 1, pageSize: 100 }
        }
        return { records: [unpaidJob2], total: 101, page: 2, pageSize: 100 }
      }
      if (command === 'load_imposition_job') return records[String(args.id)]
      if (command === 'load_imposition_geometry') {
        const w = Number(args.widthMm)
        const h = Number(args.heightMm)
        return { polygon: rectPolygon(w, h), lineOnly: false }
      }
      if (command === 'pack_imposition_irregular') {
        const req = args.request as NestRequest
        solverCalls.push(req)
        return {
          placements: [
            { id: 'job-1::img-a', sheetIndex: 0, xMm: 10, yMm: 12, widthMm: 80, heightMm: 80, rotationDeg: 0 },
            { id: 'job-1::img-a#qt-2', sheetIndex: 0, xMm: 95, yMm: 12, widthMm: 80, heightMm: 80, rotationDeg: 0 },
            { id: 'job-2::img-b', sheetIndex: 0, xMm: 10, yMm: 96, widthMm: 60, heightMm: 60, rotationDeg: 0 },
          ],
          unplaced: [],
          sheetsUsed: 1,
          utilization: 0.13,
          algorithm: 'tools/local',
        }
      }
    })

    await syncAutoImpositionOrders({ immediate: true })
    await waitFor(() => {
      const snap = getAutoImpositionSnapshot()
      expect(snap.tasks).toHaveLength(1)
      expect(snap.tasks[0].stage).toBe('completed')
    })

    const task = getAutoImpositionSnapshot().tasks[0]
    expect(task.jobIds).toEqual(['job-1', 'job-2'])
    expect(task.jobs.map(job => [job.id, job.paymentStatus])).toEqual([
      ['job-1', 'paid'],
      ['job-2', 'unpaid'],
    ])
    expect(task.baseImageCount).toBe(2)
    expect(task.totalQuantityCount).toBe(3)
    expect(solverCalls).toHaveLength(3)
    expect(solverCalls.map(call => call.objective)).toEqual(['least-cutting', 'least-material', 'combined'])
    expect(task.objective).toBe('combined')
    expect(task.choices).toHaveLength(3)

    // Render ImpositionPage inside StrictMode (matches dev mode double-mount): verify 3 strategies switch cleanly!
    render(<StrictMode><ConfigProvider theme={{ token: { motion: false } }}><ImpositionPage active revision={0} /></ConfigProvider></StrictMode>)
    const tasksBtn = await screen.findByRole('button', { name: /拼版任务/ })
    const startBtn = screen.getByRole('button', { name: '开始拼版' })
    expect(tasksBtn.compareDocumentPosition(startBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    fireEvent.click(tasksBtn)
    await screen.findByText('#1')
    const customerTrigger = screen.getByRole('button', { name: '查看任务 #1 的客户列表' })
    expect(customerTrigger.textContent).toContain('2 位客户')
    expect(customerTrigger.textContent).toContain('客户甲、客户乙')
    fireEvent.click(customerTrigger)
    await screen.findByText('拼版任务 #1 · 客户列表（共 2 位客户 / 2 个订单）')
    fireEvent.click(screen.getByRole('button', { name: '关 闭' }))
    expect(screen.getByText('2 单 · 2 图 / 3 件')).toBeTruthy()
    expect(screen.getByText('1 板 · 1 套切割线')).toBeTruthy()
    expect(screen.getByText('已完成')).toBeTruthy()

    const detailBtn = screen.getByRole('button', { name: /查看拼版详情/ })
    fireEvent.click(detailBtn)

    // Workspace renders the task jobs checked, all 3 strategy comparison buttons hydrated (combined active by default), and no re-solve!
    await screen.findByRole('button', { name: '返回拼版任务' })
    const cb1 = await screen.findByRole('checkbox', { name: '选择任务 客户甲' }) as HTMLInputElement
    const cb2 = await screen.findByRole('checkbox', { name: '选择任务 客户乙' }) as HTMLInputElement
    expect(cb1.checked).toBe(true)
    expect(cb2.checked).toBe(true)
    const cuttingChoice = screen.getByRole('button', { name: /切割方案优先/ })
    const materialChoice = screen.getByRole('button', { name: /节省板材/ })
    const combinedChoice = screen.getByRole('button', { name: /综合最少/ })
    expect(combinedChoice.getAttribute('aria-pressed')).toBe('true')
    expect(cuttingChoice.getAttribute('aria-pressed')).toBe('false')
    // Switching between the 3 hydrated strategies works instantaneously without calling the solver again
    fireEvent.click(materialChoice)
    expect(materialChoice.getAttribute('aria-pressed')).toBe('true')
    await waitFor(() => expect(getAutoImpositionSnapshot().tasks[0].objective).toBe('least-material'))
    expect(solverCalls).toHaveLength(3)

    // Simulate manual canvas edit and confirm it writes back into the task record.
    const lastCanvasProps = mocks.canvas.mock.calls.at(-1)?.[0]
    expect(lastCanvasProps?.pages).toHaveLength(1)
    const editedPages = lastCanvasProps!.pages.map(page => page.map((item, idx) => idx === 0 ? { ...item, x: 42 } : item))
    act(() => {
      lastCanvasProps!.onEdit?.(editedPages, { crossBoard: false, repeatedBoards: 1 } as PackingEdit)
    })
    await waitFor(() => expect(getAutoImpositionSnapshot().tasks[0].plan?.pages[0][0].x).toBe(42))

    // Also verify updateCompletedTaskPlan helper works directly.
    updateCompletedTaskPlan(task.id, { ...getAutoImpositionSnapshot().tasks[0].plan!, sheetsUsed: 2 })
    expect(getAutoImpositionSnapshot().tasks[0].plan?.sheetsUsed).toBe(2)
  }, 15_000)

  it('handles restart, continue (serial queue), and append (keep >=75% board, repack <75% tail board + new orders)', async () => {
    const job1 = makeJob('j1', '订单1', 'paid', 2)
    const job2 = makeJob('j2', '订单2', 'paid', 1)
    const job3 = makeJob('j3', '订单3', 'paid', 1)

    let availableJobs: ImpositionJob[] = [job1]
    const records: Record<string, ImpositionRecord> = {
      j1: { ...job1, images: [makeImage('full', 280, 360, 1), makeImage('tail', 90, 90, 1)] },
      j2: { ...job2, images: [makeImage('new2', 90, 90, 1)] },
      j3: { ...job3, images: [makeImage('new3', 80, 80, 1)] },
    }

    const deferredSolves: Array<{ request: NestRequest; resolve: (r: NestResult) => void; reject: (e: Error) => void }> = []
    const cancelledRequestIds: string[] = []

    mocks.invoke.mockImplementation(async (command: string, args: Record<string, unknown>) => {
      if (command === 'list_pending_impositions') {
        return { records: availableJobs, total: availableJobs.length, page: 1, pageSize: 100 }
      }
      if (command === 'load_imposition_job') return records[String(args.id)]
      if (command === 'load_imposition_geometry') {
        return { polygon: rectPolygon(Number(args.widthMm), Number(args.heightMm)), lineOnly: false }
      }
      if (command === 'cancel_imposition_irregular') {
        cancelledRequestIds.push(String(args.requestId))
        const match = deferredSolves.find(entry => entry.request.requestId === args.requestId)
        match?.reject(new Error(IMPOSITION_CANCELLED_ERROR))
        return true
      }
      if (command === 'pack_imposition_irregular') {
        const request = args.request as NestRequest
        return new Promise<NestResult>((resolve, reject) => {
          deferredSolves.push({ request, resolve, reject })
        })
      }
    })

    // 1) Start task #1 with job1 (running)
    assignJobs(availableJobs, records)
    await syncAutoImpositionOrders({ immediate: true })
    await waitFor(() => expect(deferredSolves).toHaveLength(1))
    expect(getAutoImpositionSnapshot().tasks[0].stage).toBe('running')

    // 2) While #1 is running, job2 arrives -> pending alert opens (overlay displays 3 decisions)
    availableJobs = [job1, job2]
    assignJobs(availableJobs, records)
    await syncAutoImpositionOrders({ immediate: true })
    expect(getAutoImpositionSnapshot().pendingAlert?.jobs.map(j => j.id)).toEqual(['j2'])

    render(<AutoImpositionOverlay onOpenTasks={() => {}} onOpenTaskDetail={() => {}} />)
    expect(screen.getByText('测试池0 · 新增 1 个订单')).toBeTruthy()
    expect(screen.getByRole('button', { name: '重新开始' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '继续排队' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '追加到 #1' })).toBeTruthy()

    // 3) Choose APPEND -> #2 queued as waiting append自 #1
    fireEvent.click(screen.getByRole('button', { name: '追加到 #1' }))
    await waitFor(() => expect(getAutoImpositionSnapshot().tasks).toHaveLength(2))
    expect(getAutoImpositionSnapshot().tasks[1].stage).toBe('queued')
    expect(getAutoImpositionSnapshot().tasks[1].mode).toBe('append')
    expect(getAutoImpositionSnapshot().tasks[1].sourceQueueNumber).toBe(1)

    // 4) While #1 is STILL running, job3 arrives and user clicks APPEND again -> merges into #2!
    availableJobs = [job1, job2, job3]
    assignJobs(availableJobs, records)
    await syncAutoImpositionOrders({ immediate: true })
    act(() => resolvePendingAlert('append'))
    expect(getAutoImpositionSnapshot().tasks).toHaveLength(2)
    expect(getAutoImpositionSnapshot().tasks[1].newJobIds).toEqual(['j2', 'j3'])

    // 5) Complete all 3 strategies of #1 with 1 full board (>=75%) + 1 tail board (<75%)
    const task1Result: NestResult = {
      placements: [
        { id: 'j1::full', sheetIndex: 0, xMm: 10, yMm: 12, widthMm: 280, heightMm: 360, rotationDeg: 0 },
        { id: 'j1::tail', sheetIndex: 1, xMm: 10, yMm: 12, widthMm: 90, heightMm: 90, rotationDeg: 0 },
      ],
      unplaced: [],
      sheetsUsed: 2,
      utilization: 0.43,
      algorithm: 'tools/local',
    }
    for (let s = 0; s < 3; s++) {
      await waitFor(() => expect(deferredSolves).toHaveLength(s + 1))
      act(() => { deferredSolves[s].resolve(task1Result) })
    }

    // #2 automatically starts (call index 3) and ONLY sends tail + j2 + j3 (NOT locked j1::full!)
    await waitFor(() => expect(deferredSolves).toHaveLength(4))
    const appendItemIds = deferredSolves[3].request.items.map(item => item.id).sort()
    expect(appendItemIds).toEqual(['j1::tail', 'j2::new2', 'j3::new3'])

    // Resolve all 3 strategies of #2 repack into 1 sheet -> combined plan has 2 sheets (locked board 0 + repacked board 1)
    const task2Result: NestResult = {
      placements: [
        { id: 'j1::tail', sheetIndex: 0, xMm: 10, yMm: 12, widthMm: 90, heightMm: 90, rotationDeg: 0 },
        { id: 'j2::new2', sheetIndex: 0, xMm: 105, yMm: 12, widthMm: 90, heightMm: 90, rotationDeg: 0 },
        { id: 'j3::new3', sheetIndex: 0, xMm: 10, yMm: 108, widthMm: 80, heightMm: 80, rotationDeg: 0 },
      ],
      unplaced: [],
      sheetsUsed: 1,
      utilization: 0.18,
      algorithm: 'tools/local',
    }
    for (let s = 0; s < 3; s++) {
      await waitFor(() => expect(deferredSolves).toHaveLength(4 + s))
      act(() => { deferredSolves[3 + s].resolve(task2Result) })
    }

    await waitFor(() => expect(getAutoImpositionSnapshot().tasks[1].stage).toBe('completed'))
    expect(getAutoImpositionSnapshot().tasks[0].appendedByQueueNumber).toBe(2)
    expect(getAutoImpositionSnapshot().tasks[1].plan?.sheetsUsed).toBe(2)
    expect(getAutoImpositionSnapshot().tasks[1].plan?.placedCount).toBe(4)
    expect(getAutoImpositionSnapshot().tasks[1].choices).toHaveLength(3)

    // 6) Verify RESTART flow: start a new running task #3 (call index 6), then trigger restart with j5
    const job4 = makeJob('j4', '订单4', 'paid', 1)
    const job5 = makeJob('j5', '订单5', 'paid', 1)
    records.j4 = { ...job4, images: [makeImage('img4', 70, 70, 1)] }
    records.j5 = { ...job5, images: [makeImage('img5', 70, 70, 1)] }
    availableJobs = [job1, job2, job3, job4]
    assignJobs(availableJobs, records)
    await syncAutoImpositionOrders({ immediate: true })
    await waitFor(() => expect(deferredSolves).toHaveLength(7))

    availableJobs = [job1, job2, job3, job4, job5]
    assignJobs(availableJobs, records)
    await syncAutoImpositionOrders({ immediate: true })
    act(() => resolvePendingAlert('restart'))

    await waitFor(() => expect(deferredSolves).toHaveLength(8))
    expect(cancelledRequestIds).toHaveLength(1)
    expect(getAutoImpositionSnapshot().tasks[2].stage).toBe('cancelled')
    expect(getAutoImpositionSnapshot().tasks[3].mode).toBe('restart')
    expect(deferredSolves[7].request.items.map(i => i.id).sort()).toEqual(['j4::img4', 'j5::img5'])
  })

  it('queues continue tasks serially and falls back cleanly when parent completes right before clicking append', async () => {
    const job1 = makeJob('c1', '串行1', 'paid', 1)
    const job2 = makeJob('c2', '串行2', 'paid', 1)
    const job3 = makeJob('c3', '临界3', 'paid', 1)
    let availableJobs: ImpositionJob[] = [job1]
    const records: Record<string, ImpositionRecord> = {
      c1: { ...job1, images: [makeImage('i1', 60, 60, 1)] },
      c2: { ...job2, images: [makeImage('i2', 60, 60, 1)] },
      c3: { ...job3, images: [makeImage('i3', 60, 60, 1)] },
    }
    const solves: Array<{ request: NestRequest; resolve: (r: NestResult) => void }> = []

    mocks.invoke.mockImplementation(async (command: string, args: Record<string, unknown>) => {
      if (command === 'list_pending_impositions') return { records: availableJobs, total: availableJobs.length, page: 1, pageSize: 100 }
      if (command === 'load_imposition_job') return records[String(args.id)]
      if (command === 'load_imposition_geometry') return { polygon: rectPolygon(60, 60), lineOnly: false }
      if (command === 'pack_imposition_irregular') {
        const request = args.request as NestRequest
        return new Promise<NestResult>(resolve => { solves.push({ request, resolve }) })
      }
    })

    // Start #1
    assignJobs(availableJobs, records)
    await syncAutoImpositionOrders({ immediate: true })
    await waitFor(() => expect(solves).toHaveLength(1))

    // Arrive c2 -> continue (serial queue)
    availableJobs = [job1, job2]
    assignJobs(availableJobs, records)
    await syncAutoImpositionOrders({ immediate: true })
    act(() => resolvePendingAlert('continue'))
    await waitFor(() => expect(getAutoImpositionSnapshot().tasks).toHaveLength(2))
    expect(getAutoImpositionSnapshot().tasks[1].stage).toBe('queued')
    expect(solves).toHaveLength(1) // Strictly serial: #2 has not started yet

    // Finish all 3 strategies of #1 -> #2 automatically starts
    for (let s = 0; s < 3; s++) {
      await waitFor(() => expect(solves).toHaveLength(s + 1))
      act(() => {
        solves[s].resolve({
          placements: [{ id: 'c1::i1', sheetIndex: 0, xMm: 10, yMm: 12, widthMm: 60, heightMm: 60, rotationDeg: 0 }],
          unplaced: [], sheetsUsed: 1, utilization: 0.03, algorithm: 'tools/local',
        })
      })
    }
    await waitFor(() => expect(solves).toHaveLength(4))
    expect(getAutoImpositionSnapshot().tasks[1].stage).toBe('running')

    // Arrive c3 while #2 running -> pending alert opens; then #2 finishes right before user clicks 'append'
    availableJobs = [job1, job2, job3]
    assignJobs(availableJobs, records)
    await syncAutoImpositionOrders({ immediate: true })
    expect(getAutoImpositionSnapshot().pendingAlert?.targetRunningQueueNumber).toBe(2)

    for (let s = 0; s < 3; s++) {
      await waitFor(() => expect(solves).toHaveLength(4 + s))
      act(() => {
        solves[3 + s].resolve({
          placements: [{ id: 'c2::i2', sheetIndex: 0, xMm: 10, yMm: 12, widthMm: 60, heightMm: 60, rotationDeg: 0 }],
          unplaced: [], sheetsUsed: 1, utilization: 0.03, algorithm: 'tools/local',
        })
      })
    }
    await waitFor(() => expect(getAutoImpositionSnapshot().tasks[1].stage).toBe('completed'))
    expect(getAutoImpositionSnapshot().pendingAlert?.targetRunningTaskId).toBeUndefined()

    // Clicking 'append' now gracefully falls back to a standalone queue with a warning notification
    act(() => resolvePendingAlert('append'))
    await waitFor(() => expect(solves).toHaveLength(7))
    expect(getAutoImpositionSnapshot().tasks[2].mode).toBe('continue')
    expect(getAutoImpositionSnapshot().notifications.some(n => n.kind === 'warning')).toBe(true)
  })

  it('persists compact snapshots, loads detail on demand, supports manual 保存修改 with popup confirmation, and respects 本机自动拼版 toggle', async () => {
    const job1 = makeJob('p1', '持久化客户', 'paid', 1)
    const img1 = makeImage('asset1', 80, 80, 3)
    const record1: ImpositionRecord = { ...job1, images: [img1] }
    const polygons = { 'p1::asset1': rectPolygon(80, 80) }

    const snapshot = serializeTaskDetailSnapshot({
      layoutPresetId: 'large',
      layoutPresetName: '大版',
      layout: DEFAULT_LAYOUT,
      allowBaseMixing: true,
      activeObjective: 'combined',
      jobs: [job1],
      records: { p1: record1 },
      selectedByJob: { p1: ['asset1'] },
      choices: [
        { objective: 'least-cutting', status: 'ready', sheetsUsed: 1, cuttingLines: 1, unplacedCount: 0 },
        { objective: 'least-material', status: 'ready', sheetsUsed: 1, cuttingLines: 1, unplacedCount: 0 },
        { objective: 'combined', status: 'ready', sheetsUsed: 1, cuttingLines: 1, unplacedCount: 0 },
      ],
      plansByObjective: {
        combined: {
          pages: [[
            { image: { ...img1, id: 'p1::asset1' }, x: 10, y: 12, width: 80, height: 80, rotation: 0 },
            { image: { ...img1, id: 'p1::asset1#qt-2', sourceImageId: 'p1::asset1', quantityIndex: 2 }, x: 95, y: 12, width: 80, height: 80, rotation: 0 },
            { image: { ...img1, id: 'p1::asset1#qt-3', sourceImageId: 'p1::asset1', quantityIndex: 3 }, x: 180, y: 12, width: 80, height: 80, rotation: 0 },
          ]],
          sheetsUsed: 1, placedCount: 3, utilization: 0.15, cuttingLines: 1, unplacedCount: 0, unplacedIds: [], excludedItems: [], warnings: [], algorithm: 'tools/local',
        },
      },
      polygons,
      invalidOutlineIds: [],
    })

    // Compact snapshot stores only lightweight placement coordinates, not duplicated ProductionImage objects
    expect(snapshot.plansByObjective.combined?.placements).toHaveLength(3)
    expect('image' in (snapshot.plansByObjective.combined!.placements[0] as unknown as Record<string, unknown>)).toBe(false)
    const hydrated = hydrateTaskDetailSnapshot(snapshot)
    expect(hydrated.activePlan?.placedCount).toBe(3)
    expect(hydrated.activePlan?.pages[0]).toHaveLength(3)

    let persistedSummary: ImpositionTaskSummaryDto = {
      id: 7,
      queueNumber: 7,
      mode: 'normal',
      stage: 'completed',
      ownerUser: 'xd',
      workerId: 'pc-1',
      customerCount: 1,
      jobCount: 1,
      baseImageCount: 1,
      totalQuantity: 3,
      sheetsUsed: 1,
      cuttingLines: 1,
      activeObjective: 'combined',
      choices: snapshot.choices,
      jobs: [job1],
      jobIds: ['p1'],
      newJobIds: [],
      detailRelativePath: 'imposition-tasks/2026-12/task_7/snapshot.v2.json.gz',
      detailSha256: 'abc',
      version: 2,
      createdAt: '2026-12-03T10:00:00Z',
      startedAt: '2026-12-03T10:00:01Z',
      finishedAt: '2026-12-03T10:00:10Z',
      durationMs: 9000,
    }
    let savedCallCount = 0
    let savedExpectedVersion: number | undefined

    mocks.invoke.mockImplementation(async (command: string, args: Record<string, unknown>) => {
      if (command === 'list_pending_impositions') return { records: [job1], total: 1, page: 1, pageSize: 100 }
      if (command === 'list_imposition_tasks') {
        return { records: [persistedSummary], total: 1, page: 1, pageSize: 20, claimedJobIds: ['p1'], runningCount: 0, queuedCount: 0, completedCount: 1 }
      }
      if (command === 'load_imposition_task_detail') {
        return { task: persistedSummary, snapshot }
      }
      if (command === 'save_imposition_task_detail') {
        const input = args.input as { expectedVersion: number }
        savedCallCount += 1
        savedExpectedVersion = input.expectedVersion
        persistedSummary = { ...persistedSummary, version: persistedSummary.version + 1 }
        return persistedSummary
      }
    })

    // Turning off 本机自动拼版 prevents auto-triggering new tasks
    setAutoImpositionEnabled(false)
    expect(getAutoImpositionSnapshot().autoEnabled).toBe(false)
    expect(getAutoImpositionSnapshot().appendThresholdPercent).toBe(60)
    setAppendUtilizationThresholdPercent(65)
    expect(getAutoImpositionSnapshot().appendThresholdPercent).toBe(65)

    // Render list with dynamic stages (待拼版 / 拼版中 / 拼版完成)
    const jobImposing: ImpositionJob = { ...job1, id: 'p2', customerName: '拼版中客户', status: 'imposing' }
    const jobDone: ImpositionJob = { ...job1, id: 'p3', customerName: '完成客户', status: 'completed' }
    const origImpl = mocks.invoke.getMockImplementation()!
    mocks.invoke.mockImplementation(async (command: string, args: Record<string, unknown>) => {
      if (command === 'list_pending_impositions') {
        return { records: [job1, jobImposing, jobDone], total: 3, page: 1, pageSize: 20 }
      }
      return origImpl(command, args)
    })

    render(<ConfigProvider theme={{ token: { motion: false } }}><ImpositionPage active revision={0} /></ConfigProvider>)
    await screen.findByText('拼版中')
    expect(screen.getByText('拼版完成')).toBeTruthy()
    expect(screen.getByText('待拼版', { selector: '.ant-tag' })).toBeTruthy()

    fireEvent.click(await screen.findByRole('button', { name: /拼版任务/ }))
    await screen.findByText('#7')
    const toggle = screen.getByRole('switch', { name: '本机自动拼版' })
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    expect(screen.getByRole('img', { name: '追加拆板阈值说明' })).toBeTruthy()
    const thresholdInput = screen.getByRole('spinbutton', { name: '追加拆板阈值' }) as HTMLInputElement
    expect(thresholdInput.value).toBe('65')

    // Click 查看拼版详情 -> loads snapshot on demand -> shows explicit 保存修改 button
    fireEvent.click(screen.getByRole('button', { name: /查看拼版详情/ }))
    const saveBtn = await screen.findByRole('button', { name: /保存修改/ })
    fireEvent.click(saveBtn)

    await waitFor(() => expect(savedCallCount).toBe(1))
    expect(savedExpectedVersion).toBe(2)
    await screen.findByText('保存成功')
    fireEvent.click(screen.getByRole('button', { name: '知道了' }))
  })
})

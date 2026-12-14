import { expandImpositionImages, type NestExcludedItem, type NestRequest, type NestResult, type ProductionImage } from './impositionRecords'
import { groupRepeatedPackingPages, summarizePackingResult, type PackedItem, type PackingLayout, type PackingPlan } from './packingAlgorithms'

/**
 * Default full-board utilization threshold for append-repack (60%).
 * Repeated master layouts (repeatCount > 1) or single boards with utilization
 * >= threshold are locked and kept; single-occurrence tail boards below the
 * threshold are unpacked and re-nested together with newly arrived paid orders.
 * Configurable dynamically via `setAppendUtilizationThresholdPercent` in the UI.
 */
export const APPEND_FULL_BOARD_UTILIZATION_THRESHOLD = 0.60
export const DEFAULT_APPEND_THRESHOLD_PERCENT = 60
export const MIN_APPEND_THRESHOLD_PERCENT = 10
export const MAX_APPEND_THRESHOLD_PERCENT = 95

export function baseImageId(id: string): string {
  return id.split('#qt-')[0]
}

export function polygonAreaMm2(polygon: Array<[number, number]> | undefined, widthMm: number, heightMm: number): number {
  if (!polygon || polygon.length < 3) return Math.max(0, widthMm * heightMm)
  let sum = 0
  for (let index = 0; index < polygon.length; index++) {
    const [x1, y1] = polygon[index]
    const [x2, y2] = polygon[(index + 1) % polygon.length]
    sum += x1 * y2 - x2 * y1
  }
  const area = Math.abs(sum) / 2
  return Number.isFinite(area) && area > 0 ? area : Math.max(0, widthMm * heightMm)
}

export function computeBoardUtilization(
  page: PackedItem[],
  effectiveWidthMm: number,
  effectiveHeightMm: number,
  polygons: Record<string, Array<[number, number]>>,
): number {
  const boardArea = Math.max(1e-6, effectiveWidthMm * effectiveHeightMm)
  let occupiedArea = 0
  for (const item of page) {
    const sourceId = item.image.sourceImageId ?? baseImageId(item.image.id)
    occupiedArea += polygonAreaMm2(polygons[sourceId], item.width, item.height)
  }
  return Math.max(0, Math.min(1, occupiedArea / boardArea))
}

export type AppendBoardPartition = {
  keptPages: PackedItem[][]
  keptPageIndices: number[]
  extractedPageIndices: number[]
  /** Number of QT copies per qualified base image ID (`jobId::imageId`) to re-nest. */
  extractedQuantities: Map<string, number>
  keptBoardCount: number
  extractedBoardCount: number
}

/**
 * Splits a completed parent plan into locked full/master boards and unpacked
 * low-utilization tail boards for an append task.
 */
export function partitionBoardsForAppend(
  plan: PackingPlan,
  layout: PackingLayout,
  polygons: Record<string, Array<[number, number]>>,
  threshold = APPEND_FULL_BOARD_UTILIZATION_THRESHOLD,
): AppendBoardPartition {
  const effectiveWidth = Math.max(1, Math.min(layout.effectiveWidth, layout.plateWidth - layout.effectiveRight))
  const effectiveHeight = Math.max(1, layout.effectiveHeight)
  const keptIndexSet = new Set<number>()
  const groups = groupRepeatedPackingPages(plan.pages)

  for (const group of groups) {
    if (group.repeatCount > 1) {
      group.pageIndices.forEach(index => keptIndexSet.add(index))
      continue
    }
    const pageIndex = group.pageIndices[0]
    const utilization = computeBoardUtilization(group.page, effectiveWidth, effectiveHeight, polygons)
    if (utilization >= threshold) {
      keptIndexSet.add(pageIndex)
    }
  }

  const keptPages: PackedItem[][] = []
  const keptPageIndices: number[] = []
  const extractedPageIndices: number[] = []
  const extractedQuantities = new Map<string, number>()

  plan.pages.forEach((page, index) => {
    if (keptIndexSet.has(index)) {
      keptPageIndices.push(index)
      keptPages.push(page)
      return
    }
    extractedPageIndices.push(index)
    for (const item of page) {
      const sourceId = item.image.sourceImageId ?? baseImageId(item.image.id)
      extractedQuantities.set(sourceId, (extractedQuantities.get(sourceId) ?? 0) + 1)
    }
  })

  // Carry over any non-excluded unplaced copies from the parent plan so they get
  // another chance in the combined repack and total QT remains conserved.
  const excludedSourceIds = new Set(plan.excludedItems.map(item => baseImageId(item.id)))
  for (const unplacedId of plan.unplacedIds) {
    const sourceId = baseImageId(unplacedId)
    if (excludedSourceIds.has(sourceId)) continue
    extractedQuantities.set(sourceId, (extractedQuantities.get(sourceId) ?? 0) + 1)
  }

  return {
    keptPages,
    keptPageIndices,
    extractedPageIndices,
    extractedQuantities,
    keptBoardCount: keptPages.length,
    extractedBoardCount: extractedPageIndices.length,
  }
}

export function mergeAppendPackingPlans(params: {
  keptPages: PackedItem[][]
  repackedResult: NestResult
  combinedBaseImages: ProductionImage[]
  combinedPolygons: Record<string, Array<[number, number]>>
  parentExcludedItems?: NestExcludedItem[]
  parentWarnings?: string[]
  layout: PackingLayout
}): PackingPlan {
  const {
    keptPages,
    repackedResult,
    combinedBaseImages,
    combinedPolygons,
    parentExcludedItems = [],
    parentWarnings = [],
    layout,
  } = params

  const expandedImages = expandImpositionImages(combinedBaseImages)
  const copyPools = new Map<string, string[]>()
  for (const image of expandedImages) {
    const sourceId = image.sourceImageId ?? baseImageId(image.id)
    const pool = copyPools.get(sourceId) ?? []
    pool.push(image.id)
    copyPools.set(sourceId, pool)
  }
  const copyCursors = new Map<string, number>()
  const nextUniqueId = (rawId: string): string | undefined => {
    const sourceId = baseImageId(rawId)
    const pool = copyPools.get(sourceId)
    if (!pool?.length) return undefined
    const cursor = copyCursors.get(sourceId) ?? 0
    if (cursor >= pool.length) return undefined
    copyCursors.set(sourceId, cursor + 1)
    return pool[cursor]
  }

  const placements: NestResult['placements'] = []
  let nextSheetIndex = 0

  for (const page of keptPages) {
    if (!page.length) continue
    const sheetIndex = nextSheetIndex++
    for (const item of page) {
      const id = nextUniqueId(item.image.sourceImageId ?? item.image.id)
      if (!id) continue
      placements.push({
        id,
        sheetIndex,
        xMm: item.x,
        yMm: item.y,
        widthMm: item.width,
        heightMm: item.height,
        rotationDeg: item.rotation ?? 0,
      })
    }
  }

  const repackSheetMap = new Map<number, number>()
  const sortedRepackPlacements = [...repackedResult.placements].sort((left, right) => left.sheetIndex - right.sheetIndex)
  for (const placement of sortedRepackPlacements) {
    let sheetIndex = repackSheetMap.get(placement.sheetIndex)
    if (sheetIndex === undefined) {
      sheetIndex = nextSheetIndex++
      repackSheetMap.set(placement.sheetIndex, sheetIndex)
    }
    const id = nextUniqueId(placement.id)
    if (!id) continue
    placements.push({
      id,
      sheetIndex,
      xMm: placement.xMm,
      yMm: placement.yMm,
      widthMm: placement.widthMm,
      heightMm: placement.heightMm,
      rotationDeg: placement.rotationDeg,
    })
  }

  const mergedExcluded = new Map<string, NestExcludedItem>()
  for (const item of [...parentExcludedItems, ...(repackedResult.excludedItems ?? [])]) {
    const id = baseImageId(item.id)
    if (!mergedExcluded.has(id)) mergedExcluded.set(id, { id, reason: item.reason })
  }
  const mergedWarnings = [...new Set([...parentWarnings, ...(repackedResult.warnings ?? [])])]

  const provisional: NestResult = {
    placements,
    unplaced: [],
    sheetsUsed: nextSheetIndex,
    utilization: 0,
    algorithm: repackedResult.algorithm || 'tools/local',
    excludedItems: [...mergedExcluded.values()],
    warnings: mergedWarnings,
  }
  return summarizeAppendPlacements(provisional, expandedImages, combinedPolygons, layout)
}

function summarizeAppendPlacements(result: NestResult, images: ProductionImage[], polygons: Record<string, Array<[number, number]>>, layout: PackingLayout): PackingPlan {
  const summary = summarizePackingResult(result, images, polygons)
  const effectiveWidth = Math.max(1, Math.min(layout.effectiveWidth, layout.plateWidth - layout.effectiveRight))
  const effectiveHeight = Math.max(1, layout.effectiveHeight)
  const avgUtilization = summary.pages.length
    ? summary.pages.reduce((sum, page) => sum + computeBoardUtilization(page, effectiveWidth, effectiveHeight, polygons), 0) / summary.pages.length
    : 0

  return {
    ...summary,
    utilization: avgUtilization,
  }
}

function getTailRepackCopies(tail: PackedItem[], newCopies: ProductionImage[]) {
  const pools = new Map<string, ProductionImage[]>()
  for (const image of [...tail.map(item => item.image), ...newCopies]) {
    const sourceId = image.sourceImageId ?? baseImageId(image.id)
    const copies = pools.get(sourceId) ?? []
    copies.push(image)
    pools.set(sourceId, copies)
  }
  return pools
}

async function solveTailPool(
  request: NestRequest, pools: Map<string, ProductionImage[]>,
  polygons: Record<string, Array<[number, number]>>, solve: (request: NestRequest) => Promise<NestResult>,
) {
  const bySolverId = new Map<string, ProductionImage>()
  const items = request.items.flatMap(item => {
    const copies = pools.get(item.id)
    if (!copies?.length) return []
    copies.forEach((copy, index) => bySolverId.set(index ? `${item.id}#qt-${index + 1}` : item.id, copy))
    return [{ ...item, quantity: copies.length }]
  })
  if (!items.length) return undefined
  const result = await solve({ ...request, items })
  const seen = new Set<string>()
  function claim(id: string) {
    const copy = bySolverId.get(id)
    if (!copy || seen.has(id)) throw new Error('尾板重排返回了未知或重复的图片副本')
    seen.add(id)
    return copy.id
  }
  const placements = result.placements.map(placement => {
    if (!Number.isSafeInteger(placement.sheetIndex) || placement.sheetIndex < 0
      || ![placement.xMm, placement.yMm, placement.widthMm, placement.heightMm, placement.rotationDeg].every(Number.isFinite)) {
      throw new Error('尾板重排返回了无效的版号或图片坐标')
    }
    return { ...placement, id: claim(placement.id) }
  })
  result.unplaced.forEach(claim)
  if (seen.size !== bySolverId.size) throw new Error('尾板重排返回的图片数量不完整')
  return summarizePackingResult({ ...result, placements }, [...bySolverId.values()], polygons)
}

type TailSearch = {
  pages: PackedItem[][]
  tailIndex: number
  newCopies: ProductionImage[]
  lineOnly?: boolean
}

type AppendTailParams = {
  parent: PackingPlan
  request: NestRequest
  lineOnlyBySource: ReadonlyMap<string, boolean>
  newCopies: ProductionImage[]
  allCopies: ProductionImage[]
  polygons: Record<string, Array<[number, number]>>
  layout: PackingLayout
  threshold: number
  solve: (request: NestRequest) => Promise<NestResult>
}

function getTailSearches({ parent, request, newCopies, lineOnlyBySource }: AppendTailParams): TailSearch[] {
  if (request.allowBaseMixing) return [{ pages: parent.pages, tailIndex: parent.pages.length - 1, newCopies }]

  const subjects: TailSearch = { pages: [], tailIndex: -1, newCopies: [], lineOnly: false }
  const bases: TailSearch = { pages: [], tailIndex: -1, newCopies: [], lineOnly: true }
  const classify = (image: ProductionImage) => lineOnlyBySource.get(image.sourceImageId ?? baseImageId(image.id))
  let group = subjects
  for (const page of parent.pages) {
    if (page.length) {
      const lineOnly = classify(page[0].image)
      if (lineOnly === undefined || page.some(item => classify(item.image) !== lineOnly)) {
        throw new Error('原版面含混排或分类未知的图片，请先在关闭底座混排时重新拼版')
      }
      group = lineOnly ? bases : subjects
      group.tailIndex = group.pages.length
    }
    group.pages.push(page)
  }

  const requestedSources = new Set(request.items.map(item => item.id))
  for (const image of newCopies) {
    // Images with invalid contours remain in the overall unplaced count.
    if (!requestedSources.has(image.sourceImageId ?? baseImageId(image.id))) continue
    const lineOnly = classify(image)
    if (lineOnly === undefined) throw new Error('新增图片的底座分类未知，请重新读取轮廓')
    const target = lineOnly ? bases : subjects
    target.newCopies.push(image)
  }
  return [subjects, bases]
}

function orderRepackedPages(pages: PackedItem[][], utilization: (page: PackedItem[]) => number) {
  return pages.map(page => ({ page, used: utilization(page) }))
    .sort((left, right) => right.used - left.used)
    .map(({ page }) => page)
}

async function repackTailGroup(
  group: TailSearch, { request, polygons, threshold, solve }: AppendTailParams,
  utilization: (page: PackedItem[]) => number,
) {
  const { pages: originalPages, tailIndex, newCopies } = group
  const tail = originalPages[tailIndex] ?? []
  const newIds = new Set(newCopies.map(image => image.id))
  const oldIds = new Set(tail.map(item => item.image.id))
  const newPools = getTailRepackCopies([], newCopies)
  const hasNewDemand = request.items.some(item => newPools.has(item.id))
  const joint = hasNewDemand ? await solveTailPool(request, getTailRepackCopies(tail, newCopies), polygons, solve) : undefined

  // A complete single-sheet result takes priority. On overflow, open the old
  // tail for repacking only if a mixed sheet meets the utilization floor.
  const jointPlacedIds = new Set(joint?.pages.flatMap(page => page.map(item => item.image.id)))
  const floor = tail.length && (joint?.pages.length ?? 0) > 1 ? Math.max(threshold, utilization(tail)) : 0
  const repacked = joint !== undefined && [...oldIds].every(id => jointPlacedIds.has(id)) && joint.pages.some(page =>
    page.some(item => newIds.has(item.image.id))
    && (!tail.length || page.some(item => oldIds.has(item.image.id))) && utilization(page) >= floor)
  const result = repacked || !tail.length ? joint : hasNewDemand ? await solveTailPool(request, newPools, polygons, solve) : undefined
  const pages = [...originalPages]
  const ordered = orderRepackedPages(result?.pages ?? [], utilization)
  if (repacked && tailIndex >= 0) {
    pages[tailIndex] = ordered[0]
    pages.push(...ordered.slice(1))
  } else {
    pages.push(...ordered)
  }
  const targetIndex = ordered.length === 1 && repacked && tailIndex >= 0 ? tailIndex : pages.length - 1
  return {
    pages, result,
    tail: ordered.length ? {
      index: targetIndex,
      lineOnly: group.lineOnly,
      repacked: repacked && tailIndex >= 0,
      addedToTail: pages[targetIndex].filter(item => newIds.has(item.image.id)).length,
      utilization: utilization(pages[targetIndex]),
    } : undefined,
  }
}

async function repackSplitGroup(
  group: TailSearch, { request, polygons, threshold, solve }: AppendTailParams,
  utilization: (page: PackedItem[]) => number,
) {
  const { pages, tailIndex, newCopies, lineOnly } = group
  if (!newCopies.length) return { pages, result: undefined, tail: undefined }
  const lastBoard = pages[tailIndex]
  const oldCopies = lastBoard && utilization(lastBoard) < threshold ? lastBoard : []
  const pools = getTailRepackCopies(oldCopies, newCopies)
  let result = await solveTailPool(request, pools, polygons, solve)
  if (!result) return { pages, result, tail: undefined }
  const placed = new Set(result.pages.flatMap(page => page.map(item => item.image.id)))
  if (oldCopies.some(item => !placed.has(item.image.id))) throw new Error('追加重排未保留原有图元')

  const newIds = new Set(newCopies.map(image => image.id))
  const oldIds = new Set(oldCopies.map(item => item.image.id))
  const hasMixedPage = result.pages.some(page => page.some(item => oldIds.has(item.image.id))
    && page.some(item => newIds.has(item.image.id)))
  if (oldCopies.length && result.pages.length > 1) {
    // Probe the occupied board even when the joint solve already mixed the artwork.
    const seed = hasMixedPage ? orderRepackedPages(result.pages, utilization)[0] : oldCopies
    const fixed = seed.map(item => ({
      sourceId: item.image.sourceImageId ?? baseImageId(item.image.id),
      xMm: item.x, yMm: item.y, rotationDeg: item.rotation ?? 0,
    }))
    try {
      const filled = await solveTailPool({ ...request, appendBoards: [fixed] }, pools, polygons, solve)
      const filledIds = new Set(filled?.pages.flatMap(page => page.map(item => item.image.id)))
      if (filled && filled.pages.length <= result.pages.length
        && result.pages.every(page => page.every(item => filledIds.has(item.image.id)))
        && (filled.pages[0]?.length ?? 0) > seed.length) {
        result = filled
      }
    } catch {
      // Seeded search is optional. Keep the validated joint plan on failure.
    }
  }
  const ordered = orderRepackedPages(result.pages, utilization)
  const repacked = oldCopies.length > 0
  const updated = [...pages]
  if (repacked) updated[tailIndex] = ordered[0]
  updated.push(...(repacked ? ordered.slice(1) : ordered))
  const index = repacked && ordered.length === 1 ? tailIndex : updated.length - 1
  const target = updated[index]
  return { pages: updated, result, tail: ordered.length ? {
    index, lineOnly, repacked,
    addedToTail: target.filter(item => newIds.has(item.image.id)).length,
    utilization: utilization(target),
  } : undefined }
}

export async function repackAppendTail(params: AppendTailParams) {
  const { parent, newCopies, allCopies, polygons, layout } = params
  const effectiveWidth = Math.min(layout.effectiveWidth, layout.plateWidth - layout.effectiveRight)
  const utilization = (page: PackedItem[]) => computeBoardUtilization(page, effectiveWidth, layout.effectiveHeight, polygons)
  const pages: PackedItem[][] = []
  const tails = []
  const excludedItems = [...parent.excludedItems]
  const warnings = new Set(parent.warnings)
  let algorithm = parent.algorithm
  // Use the same ordering as the native split solver. Finish both categories
  // before returning a plan so selection and canvas can be committed together.
  for (const group of getTailSearches(params)) {
    const { pages: groupPages, result, tail } = params.request.allowBaseMixing
      ? await repackTailGroup(group, params, utilization)
      : await repackSplitGroup(group, params, utilization)
    if (tail) tails.push({ ...tail, index: pages.length + tail.index })
    pages.push(...groupPages)
    if (result) {
      algorithm = result.algorithm
      excludedItems.push(...result.excludedItems)
      result.warnings.forEach(warning => warnings.add(warning))
    }
  }
  const placements = pages.flatMap((page, sheetIndex) => page.map(item => ({
    id: item.image.id, sheetIndex, xMm: item.x, yMm: item.y, widthMm: item.width, heightMm: item.height, rotationDeg: item.rotation ?? 0,
  })))
  const plan = summarizeAppendPlacements({
    placements, unplaced: [], sheetsUsed: 0, utilization: 0,
    algorithm, excludedItems, warnings: [...warnings],
  }, allCopies, polygons, layout)
  if (plan.placedCount !== placements.length) throw new Error('追加拼版的版面与勾选数量不一致')
  const newIds = new Set(newCopies.map(image => image.id))
  return {
    plan: { ...plan, pages },
    tails,
    newBoardCount: Math.max(0, pages.length - parent.pages.length),
    newUnplacedCount: plan.unplacedIds.filter(id => newIds.has(id)).length,
  }
}

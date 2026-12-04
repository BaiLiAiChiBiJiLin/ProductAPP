import { expandImpositionImages, type NestExcludedItem, type NestResult, type ProductionImage } from './impositionRecords'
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
  const summary = summarizePackingResult(provisional, expandedImages, combinedPolygons)
  const effectiveWidth = Math.max(1, Math.min(layout.effectiveWidth, layout.plateWidth - layout.effectiveRight))
  const effectiveHeight = Math.max(1, layout.effectiveHeight)
  const avgUtilization = summary.pages.length
    ? summary.pages.reduce((sum, page) => sum + computeBoardUtilization(page, effectiveWidth, effectiveHeight, combinedPolygons), 0) / summary.pages.length
    : 0

  return {
    ...summary,
    utilization: avgUtilization,
  }
}

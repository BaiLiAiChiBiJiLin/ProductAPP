import { invoke } from '../../services/backend'
import {
  expandImpositionImages,
  impositionImageId,
  type ImpositionJob,
  type ImpositionRecord,
  type NestExcludedItem,
  type NestResult,
  type ProductionImage,
} from './impositionRecords'
import type { LayoutConfig } from './layoutPresetStore'
import { summarizePackingResult, type PackingObjective, type PackingPlan } from './packingAlgorithms'
import type { PackingChoice } from './packingComparison'

export type PersistedTaskStage = 'queued' | 'running' | 'completed' | 'cancelled' | 'failed'
export type PersistedTaskMode = 'normal' | 'restart' | 'continue' | 'append'

export type ImpositionTaskSummaryDto = {
  id: number
  queueNumber: number
  mode: PersistedTaskMode
  stage: PersistedTaskStage
  sourceTaskId?: number
  appendedByTaskId?: number
  ownerUser: string
  workerId: string
  customerCount: number
  jobCount: number
  baseImageCount: number
  totalQuantity?: number
  sheetsUsed?: number
  cuttingLines?: number
  activeObjective: PackingObjective
  choices?: PackingChoice[]
  jobs: ImpositionJob[]
  jobIds: string[]
  newJobIds: string[]
  detailRelativePath?: string
  detailSha256?: string
  version: number
  createdAt: string
  startedAt?: string
  finishedAt?: string
  durationMs?: number
  errorMessage?: string
  notice?: string
}

export type ListImpositionTasksResult = {
  records: ImpositionTaskSummaryDto[]
  total: number
  page: number
  pageSize: number
  claimedJobIds: string[]
  partialClaims?: Record<string, string[]>
  runningCount: number
  queuedCount: number
  completedCount: number
}

export type CreateImpositionTaskResult = {
  created: boolean
  task?: ImpositionTaskSummaryDto
  cancelledTaskIds: number[]
}

export type SerializedObjectivePlan = {
  placements: NestResult['placements']
  sheetsUsed: number
  utilization: number
  algorithm: string
  excludedItems: NestExcludedItem[]
  warnings: string[]
}

/**
 * Compact normalized detail snapshot stored as `.json.gz` on the SMB share (or
 * local project data dir in local mode). Original SVG files are never duplicated:
 * records keep only image metadata and asset references, while plans store only
 * lightweight millimetre placement coordinates and base polygons.
 */
export type ImpositionTaskDetailSnapshot = {
  schemaVersion: 1
  savedAt: string
  layoutPresetId?: string
  layoutPresetName?: string
  layout: LayoutConfig
  allowBaseMixing: boolean
  activeObjective: PackingObjective
  jobs: ImpositionJob[]
  records: Record<string, ImpositionRecord>
  selectedByJob: Record<string, string[]>
  choices: PackingChoice[]
  plansByObjective: Partial<Record<PackingObjective, SerializedObjectivePlan>>
  polygons: Record<string, Array<[number, number]>>
  excludedBlackRefIds?: string[]
  invalidOutlineIds: string[]
}

export type LoadedImpositionTaskDetailDto = {
  task: ImpositionTaskSummaryDto
  snapshot: ImpositionTaskDetailSnapshot
}

export function serializePackingPlan(plan: PackingPlan): SerializedObjectivePlan {
  const placements: NestResult['placements'] = []
  plan.pages.forEach((page, sheetIndex) => {
    for (const item of page) {
      placements.push({
        id: item.image.id,
        sheetIndex,
        xMm: item.x,
        yMm: item.y,
        widthMm: item.width,
        heightMm: item.height,
        rotationDeg: item.rotation ?? 0,
      })
    }
  })
  return {
    placements,
    sheetsUsed: plan.sheetsUsed,
    utilization: plan.utilization,
    algorithm: plan.algorithm,
    excludedItems: plan.excludedItems,
    warnings: plan.warnings,
  }
}

export function serializeTaskDetailSnapshot(params: {
  layoutPresetId?: string
  layoutPresetName?: string
  layout: LayoutConfig
  allowBaseMixing: boolean
  activeObjective: PackingObjective
  jobs: ImpositionJob[]
  records: Record<string, ImpositionRecord>
  selectedByJob: Record<string, string[]>
  choices: PackingChoice[]
  plansByObjective: Partial<Record<PackingObjective, PackingPlan>>
  polygons: Record<string, Array<[number, number]>>
  excludedBlackRefIds?: string[]
  invalidOutlineIds: string[]
}): ImpositionTaskDetailSnapshot {
  const serializedPlans: Partial<Record<PackingObjective, SerializedObjectivePlan>> = {}
  for (const [objective, plan] of Object.entries(params.plansByObjective) as Array<[PackingObjective, PackingPlan | undefined]>) {
    if (plan) serializedPlans[objective] = serializePackingPlan(plan)
  }
  return {
    schemaVersion: 1,
    savedAt: new Date().toISOString(),
    layoutPresetId: params.layoutPresetId,
    layoutPresetName: params.layoutPresetName,
    layout: params.layout,
    allowBaseMixing: params.allowBaseMixing,
    activeObjective: params.activeObjective,
    jobs: params.jobs,
    records: params.records,
    selectedByJob: params.selectedByJob,
    choices: params.choices,
    plansByObjective: serializedPlans,
    polygons: params.polygons,
    ...(params.excludedBlackRefIds?.length ? { excludedBlackRefIds: params.excludedBlackRefIds } : {}),
    invalidOutlineIds: params.invalidOutlineIds,
  }
}

export function hydrateTaskDetailSnapshot(snapshot: ImpositionTaskDetailSnapshot): {
  plansByObjective: Partial<Record<PackingObjective, PackingPlan>>
  activePlan?: PackingPlan
} {
  const selectedBaseImages: ProductionImage[] = snapshot.jobs.flatMap(job => {
    const record = snapshot.records[job.id]
    if (!record) return []
    const selectedSet = new Set(snapshot.selectedByJob[job.id] ?? record.images.map(image => image.id))
    return record.images
      .filter(image => selectedSet.has(image.id))
      .map(image => ({ ...image, id: impositionImageId(job.id, image.id) }))
  })
  const expandedImages = expandImpositionImages(selectedBaseImages)
  const plansByObjective: Partial<Record<PackingObjective, PackingPlan>> = {}
  for (const [objective, raw] of Object.entries(snapshot.plansByObjective ?? {}) as Array<[PackingObjective, SerializedObjectivePlan | undefined]>) {
    if (!raw) continue
    plansByObjective[objective] = summarizePackingResult(
      {
        placements: raw.placements ?? [],
        unplaced: [],
        sheetsUsed: raw.sheetsUsed ?? 0,
        utilization: raw.utilization ?? 0,
        algorithm: raw.algorithm ?? 'tools/local',
        excludedItems: raw.excludedItems ?? [],
        warnings: raw.warnings ?? [],
      },
      expandedImages,
      snapshot.polygons ?? {},
    )
  }
  const activePlan = plansByObjective[snapshot.activeObjective]
    ?? Object.values(plansByObjective)[0]
  return { plansByObjective, activePlan }
}

export const listPersistedImpositionTasks = (query?: { page?: number; pageSize?: number }) =>
  invoke<ListImpositionTasksResult>('list_imposition_tasks', { query: query ?? {} })

export const createPersistedImpositionTask = (input: {
  mode: PersistedTaskMode
  sourceTaskId?: number
  ownerUser: string
  workerId: string
  jobs: ImpositionJob[]
  jobIds: string[]
  newJobIds?: string[]
  baseImageCount: number
  activeObjective: PackingObjective
  cancelTaskIds?: number[]
  cancelNotice?: string
}) => invoke<CreateImpositionTaskResult>('create_imposition_task', { input })

export const mergePersistedAppendTask = (input: {
  taskId: number
  jobs: ImpositionJob[]
  newJobIds: string[]
  baseImageCount: number
}) => invoke<ImpositionTaskSummaryDto>('merge_append_imposition_task', { input })

export const updatePersistedTaskStatus = (input: {
  taskId: number
  stage: PersistedTaskStage
  workerId?: string
  startedAt?: string
  finishedAt?: string
  durationMs?: number
  baseImageCount?: number
  totalQuantity?: number
  jobs?: ImpositionJob[]
  jobIds?: string[]
  errorMessage?: string
  notice?: string
  clearError?: boolean
  clearTiming?: boolean
}) => invoke<ImpositionTaskSummaryDto>('update_imposition_task_status', { input })

export const completePersistedImpositionTask = (input: {
  taskId: number
  finishedAt: string
  durationMs: number
  baseImageCount: number
  totalQuantity: number
  sheetsUsed: number
  cuttingLines: number
  activeObjective: PackingObjective
  choices: PackingChoice[]
  jobs: ImpositionJob[]
  jobIds: string[]
  sourceTaskId?: number
  notice?: string
  snapshot: ImpositionTaskDetailSnapshot
}) => invoke<ImpositionTaskSummaryDto>('complete_imposition_task', { input })

export const loadPersistedImpositionTaskDetail = (taskId: number) =>
  invoke<LoadedImpositionTaskDetailDto>('load_imposition_task_detail', { taskId })

export const savePersistedImpositionTaskDetail = (input: {
  taskId: number
  expectedVersion: number
  sheetsUsed: number
  cuttingLines: number
  activeObjective: PackingObjective
  choices: PackingChoice[]
  snapshot: ImpositionTaskDetailSnapshot
}) => invoke<ImpositionTaskSummaryDto>('save_imposition_task_detail', { input })

export const recoverStaleImpositionTasks = (workerId: string) =>
  invoke<number>('recover_stale_imposition_tasks', { workerId })

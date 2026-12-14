import { useSyncExternalStore } from 'react'
import { isTauri } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { claimJobs, loadAutoPoolBatches, taskPoolId, unclaimedJobs } from './autoImpositionPools'
import { loadConfiguredPools } from './impositionPoolStore'
import { storageMode } from '../../services/backend'
import {
  cancelImpositionIrregular,
  expandImpositionImages,
  getImpositionQuantity,
  impositionImageId,
  isImpositionCancelledError,
  loadImpositionGeometry,
  loadImpositionJob,
  packImpositionIrregular,
  type ImpositionJob,
  type ImpositionRecord,
  type NestRequest,
  type ProductionImage,
} from './impositionRecords'
import {
  DEFAULT_IMPOSITION_SPACING,
  DEFAULT_LAYOUT,
  IMPOSITION_SPACING_STORAGE_KEY,
  LAYOUT_PRESET_STORAGE_KEY,
  listLayoutPresets,
  pickDefaultLayoutPreset,
  type LayoutConfig,
} from './layoutPresetStore'
import { summarizePackingResult, type PackingObjective, type PackingPlan } from './packingAlgorithms'
import { comparePackingStrategies, PACKING_STRATEGIES, type PackingChoice } from './packingComparison'
import {
  DEFAULT_APPEND_THRESHOLD_PERCENT,
  MAX_APPEND_THRESHOLD_PERCENT,
  MIN_APPEND_THRESHOLD_PERCENT,
  mergeAppendPackingPlans,
  partitionBoardsForAppend,
} from './autoImpositionAppend'
import {
  completePersistedImpositionTask,
  createPersistedImpositionTask,
  hydrateTaskDetailSnapshot,
  listPersistedImpositionTasks,
  loadPersistedImpositionTaskDetail,
  mergePersistedAppendTask,
  recoverStaleImpositionTasks,
  savePersistedImpositionTaskDetail,
  serializeTaskDetailSnapshot,
  updatePersistedTaskStatus,
  type ImpositionTaskSummaryDto,
} from './impositionTaskApi'

export const IMPOSITION_BASE_MIXING_STORAGE_KEY = 'printflow.imposition.base-mixing.v1'
export const AUTO_IMPOSITION_ENABLED_STORAGE_KEY = 'printflow.imposition.auto-enabled.v1'
export const AUTO_IMPOSITION_WORKER_ID_STORAGE_KEY = 'printflow.imposition.worker-id.v1'
export const AUTO_IMPOSITION_APPEND_THRESHOLD_STORAGE_KEY = 'printflow.imposition.append-threshold.v1'
export const AUTO_IMPOSITION_DEFAULT_OBJECTIVE: PackingObjective = 'combined'
export const AUTO_IMPOSITION_POLL_INTERVAL_MS = 25_000

export type AutoImpositionTaskStage = 'queued' | 'running' | 'completed' | 'cancelled' | 'failed'
export type AutoImpositionTaskMode = 'normal' | 'restart' | 'continue' | 'append'

export type AutoImpositionProgress = {
  stage: string
  detail: string
  percent: number
}

export type AutoImpositionTask = {
  id: string
  dbId?: number
  version: number
  queueNumber: number
  mode: AutoImpositionTaskMode
  sourceTaskId?: string
  sourceQueueNumber?: number
  appendedByQueueNumber?: number
  ownerUser: string
  workerId: string
  stage: AutoImpositionTaskStage
  createdAt: string
  startedAt?: string
  finishedAt?: string
  durationMs?: number
  requestId?: string
  offPage?: boolean
  jobIds: string[]
  newJobIds?: string[]
  jobs: ImpositionJob[]
  records: Record<string, ImpositionRecord>
  selectedByJob: Record<string, string[]>
  baseImageCount: number
  totalQuantityCount?: number
  sheetsUsed?: number
  cuttingLines?: number
  detailRelativePath?: string
  layoutPresetId?: string
  layoutPresetName?: string
  layout: LayoutConfig
  allowBaseMixing: boolean
  objective: PackingObjective
  plan?: PackingPlan
  choices?: PackingChoice[]
  plansByObjective?: Partial<Record<PackingObjective, PackingPlan>>
  polygons?: Record<string, Array<[number, number]>>
  excludedBlackRefIds?: string[]
  invalidOutlineIds?: string[]
  progress?: AutoImpositionProgress
  error?: string
  notice?: string
}

export type PendingNewOrdersAlert = {
  jobs: ImpositionJob[]
  detectedAt: number
  dismissed: boolean
  targetRunningTaskId?: string
  targetRunningQueueNumber?: number
}

export type AutoImpositionNotification = {
  id: string
  kind: 'info' | 'success' | 'warning' | 'error'
  title: string
  detail: string
  taskId?: string
  createdAt: number
}

export type AutoImpositionPagination = {
  page: number
  pageSize: number
  total: number
  runningCount: number
  queuedCount: number
  completedCount: number
}

export type AutoImpositionSnapshot = {
  tasks: AutoImpositionTask[]
  pagination: AutoImpositionPagination
  loadingTasks: boolean
  storageError?: string
  sharedMode: boolean
  autoEnabled: boolean
  appendThresholdPercent: number
  workerId: string
  pendingAlert?: PendingNewOrdersAlert
  notifications: AutoImpositionNotification[]
}

export type PendingAlertAction = 'restart' | 'continue' | 'append' | 'start'

const listeners = new Set<() => void>()
let nextLocalQueueNumber = 1
let nextNotificationId = 1
let debounceMs = 3_500
let debounceTimer: ReturnType<typeof setTimeout> | undefined
let syncInFlight: Promise<void> | undefined
let pendingResync = false
let initialized = false
let persistedClaims = new Set<string>()
let refreshGeneration = 0
let activeExecutionTaskId: string | undefined
let activeExecutionRunToken: string | undefined
const detailCache = new Map<string, Partial<AutoImpositionTask>>()

function getOrCreateWorkerId(): string {
  try {
    const existing = localStorage.getItem(AUTO_IMPOSITION_WORKER_ID_STORAGE_KEY)?.trim()
    if (existing) return existing
    const generated = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? `pc-${crypto.randomUUID().slice(0, 12)}`
      : `pc-${Date.now().toString(36)}`
    localStorage.setItem(AUTO_IMPOSITION_WORKER_ID_STORAGE_KEY, generated)
    return generated
  } catch {
    return 'pc-local'
  }
}

function readStoredAutoEnabled(): boolean | undefined {
  try {
    const raw = localStorage.getItem(AUTO_IMPOSITION_ENABLED_STORAGE_KEY)
    if (raw === 'true') return true
    if (raw === 'false') return false
  } catch { /* ignore */ }
  return undefined
}

function getCurrentOwnerUser(): string {
  try {
    return localStorage.getItem('printflow-account-name')?.trim() || ''
  } catch {
    return ''
  }
}

function readStoredAppendThresholdPercent(): number {
  try {
    const raw = localStorage.getItem(AUTO_IMPOSITION_APPEND_THRESHOLD_STORAGE_KEY)
    const parsed = raw?.trim() ? Number(raw) : NaN
    if (Number.isFinite(parsed)) {
      return Math.max(MIN_APPEND_THRESHOLD_PERCENT, Math.min(MAX_APPEND_THRESHOLD_PERCENT, Math.round(parsed)))
    }
  } catch { /* ignore */ }
  return DEFAULT_APPEND_THRESHOLD_PERCENT
}

let state: AutoImpositionSnapshot = {
  tasks: [],
  pagination: { page: 1, pageSize: 20, total: 0, runningCount: 0, queuedCount: 0, completedCount: 0 },
  loadingTasks: false,
  storageError: undefined,
  sharedMode: false,
  autoEnabled: readStoredAutoEnabled() ?? true,
  appendThresholdPercent: readStoredAppendThresholdPercent(),
  workerId: getOrCreateWorkerId(),
  pendingAlert: undefined,
  notifications: [],
}

function emit() {
  listeners.forEach(listener => listener())
}

function setState(updater: (current: AutoImpositionSnapshot) => AutoImpositionSnapshot) {
  state = updater(state)
  emit()
}

export function getAutoImpositionSnapshot(): AutoImpositionSnapshot {
  return state
}

export function subscribeAutoImposition(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function useAutoImpositionState(): AutoImpositionSnapshot {
  return useSyncExternalStore(subscribeAutoImposition, getAutoImpositionSnapshot, getAutoImpositionSnapshot)
}

export function setAutoImpositionDebounceMs(ms: number) {
  debounceMs = Math.max(0, ms)
}

export function setAutoImpositionEnabled(enabled: boolean) {
  try { localStorage.setItem(AUTO_IMPOSITION_ENABLED_STORAGE_KEY, String(enabled)) } catch { /* ignore */ }
  setState(current => ({
    ...current,
    autoEnabled: enabled,
    pendingAlert: enabled ? current.pendingAlert : undefined,
  }))
  if (enabled) {
    void syncAutoImpositionOrders({ immediate: true })
  } else if (debounceTimer !== undefined) {
    clearTimeout(debounceTimer)
    debounceTimer = undefined
  }
}

export function setAppendUtilizationThresholdPercent(percent: number) {
  if (!Number.isFinite(percent)) return
  const clamped = Math.max(MIN_APPEND_THRESHOLD_PERCENT, Math.min(MAX_APPEND_THRESHOLD_PERCENT, Math.round(percent)))
  try { localStorage.setItem(AUTO_IMPOSITION_APPEND_THRESHOLD_STORAGE_KEY, String(clamped)) } catch { /* ignore */ }
  setState(current => ({ ...current, appendThresholdPercent: clamped }))
}

export function resetAutoImpositionStore() {
  if (debounceTimer !== undefined) {
    clearTimeout(debounceTimer)
    debounceTimer = undefined
  }
  nextLocalQueueNumber = 1
  nextNotificationId = 1
  syncInFlight = undefined
  pendingResync = false
  initialized = false
  persistedClaims = new Set()
  refreshGeneration++
  activeExecutionTaskId = undefined
  activeExecutionRunToken = undefined
  detailCache.clear()
  state = {
    tasks: [],
    pagination: { page: 1, pageSize: 20, total: 0, runningCount: 0, queuedCount: 0, completedCount: 0 },
    loadingTasks: false,
    storageError: undefined,
    sharedMode: false,
    autoEnabled: readStoredAutoEnabled() ?? true,
    appendThresholdPercent: readStoredAppendThresholdPercent(),
    workerId: getOrCreateWorkerId(),
    pendingAlert: undefined,
    notifications: [],
  }
  emit()
}

function pushNotification(input: Omit<AutoImpositionNotification, 'id' | 'createdAt'>) {
  const entry: AutoImpositionNotification = {
    ...input,
    id: `auto-notice-${nextNotificationId++}`,
    createdAt: Date.now(),
  }
  setState(current => ({
    ...current,
    notifications: [entry, ...current.notifications].slice(0, 6),
  }))
}

export function dismissAutoImpositionNotification(id: string) {
  setState(current => ({
    ...current,
    notifications: current.notifications.filter(item => item.id !== id),
  }))
}

export function dismissPendingAlert() {
  setState(current => current.pendingAlert
    ? { ...current, pendingAlert: { ...current.pendingAlert, dismissed: true } }
    : current)
}

export function reopenPendingAlert() {
  setState(current => current.pendingAlert
    ? { ...current, pendingAlert: { ...current.pendingAlert, dismissed: false } }
    : current)
}

export function getRunningAutoImpositionTask(): AutoImpositionTask | undefined {
  return state.tasks.find(task => task.stage === 'running')
}

export function getTaskClaims(tasks = state.tasks): Set<string> {
  const claimed = new Set<string>(persistedClaims)
  for (const task of tasks) {
    if (task.stage === 'queued' || task.stage === 'running' || task.stage === 'completed') {
      claimJobs(claimed, task.jobs)
    }
  }
  return claimed
}

export function readDefaultAllowBaseMixing(): boolean {
  try {
    const raw = localStorage.getItem(IMPOSITION_BASE_MIXING_STORAGE_KEY)
    if (raw === 'false') return false
    if (raw === 'true') return true
  } catch { /* ignore */ }
  return true
}

export function writeDefaultAllowBaseMixing(value: boolean) {
  try { localStorage.setItem(IMPOSITION_BASE_MIXING_STORAGE_KEY, String(value)) } catch { /* ignore */ }
}

function readDefaultSpacing(): number {
  try {
    const raw = localStorage.getItem(IMPOSITION_SPACING_STORAGE_KEY)
    const parsed = raw?.trim() ? Number(raw) : NaN
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_IMPOSITION_SPACING
  } catch {
    return DEFAULT_IMPOSITION_SPACING
  }
}

async function resolveDefaultLayout(): Promise<{ layout: LayoutConfig; presetId?: string; presetName?: string }> {
  const spacing = readDefaultSpacing()
  try {
    const rememberedId = (() => {
      try { return localStorage.getItem(LAYOUT_PRESET_STORAGE_KEY) ?? undefined } catch { return undefined }
    })()
    const snapshot = await listLayoutPresets()
    const presets = snapshot.presets ?? []
    const selected = pickDefaultLayoutPreset(presets, rememberedId)
    if (selected) {
      return {
        layout: { ...selected.config, spacing },
        presetId: selected.id,
        presetName: selected.name,
      }
    }
  } catch {
    // Fall back to default layout when preset service is unavailable.
  }
  return { layout: { ...DEFAULT_LAYOUT, spacing } }
}

function taskIdFromDb(dbId: number): string {
  return `db-task-${dbId}`
}

function dtoToTask(dto: ImpositionTaskSummaryDto, existing?: AutoImpositionTask): AutoImpositionTask {
  const id = taskIdFromDb(dto.id)
  const cached = detailCache.get(id)
  const preserveLocalProgress = existing?.stage === 'running' && dto.stage === 'running' ? existing.progress : undefined
  return {
    id,
    dbId: dto.id,
    version: dto.version,
    queueNumber: dto.queueNumber,
    mode: dto.mode,
    sourceTaskId: dto.sourceTaskId ? taskIdFromDb(dto.sourceTaskId) : undefined,
    sourceQueueNumber: dto.sourceTaskId,
    appendedByQueueNumber: dto.appendedByTaskId,
    ownerUser: dto.ownerUser,
    workerId: dto.workerId,
    stage: dto.stage,
    createdAt: dto.createdAt,
    startedAt: dto.startedAt,
    finishedAt: dto.finishedAt,
    durationMs: dto.durationMs,
    requestId: existing?.requestId,
    jobIds: dto.jobIds,
    newJobIds: dto.newJobIds.length ? dto.newJobIds : undefined,
    jobs: dto.jobs,
    records: cached?.records ?? existing?.records ?? {},
    selectedByJob: cached?.selectedByJob ?? existing?.selectedByJob ?? {},
    baseImageCount: dto.baseImageCount,
    totalQuantityCount: dto.totalQuantity,
    sheetsUsed: dto.sheetsUsed,
    cuttingLines: dto.cuttingLines,
    detailRelativePath: dto.detailRelativePath,
    layoutPresetId: cached?.layoutPresetId ?? existing?.layoutPresetId,
    layoutPresetName: cached?.layoutPresetName ?? existing?.layoutPresetName,
    layout: cached?.layout ?? existing?.layout ?? { ...DEFAULT_LAYOUT, spacing: readDefaultSpacing() },
    allowBaseMixing: cached?.allowBaseMixing ?? existing?.allowBaseMixing ?? readDefaultAllowBaseMixing(),
    objective: dto.activeObjective || 'combined',
    plan: cached?.plan ?? existing?.plan,
    choices: dto.choices ?? cached?.choices ?? existing?.choices,
    plansByObjective: cached?.plansByObjective ?? existing?.plansByObjective,
    polygons: cached?.polygons ?? existing?.polygons,
    excludedBlackRefIds: cached?.excludedBlackRefIds ?? existing?.excludedBlackRefIds,
    invalidOutlineIds: cached?.invalidOutlineIds ?? existing?.invalidOutlineIds,
    progress: preserveLocalProgress,
    error: dto.errorMessage,
    notice: dto.notice,
  }
}

function recomputeLocalPagination(tasks: AutoImpositionTask[], current: AutoImpositionPagination): AutoImpositionPagination {
  const hasDb = tasks.some(task => task.dbId != null)
  if (hasDb && current.total >= tasks.length) {
    return {
      ...current,
      runningCount: tasks.filter(task => task.stage === 'running').length,
      queuedCount: tasks.filter(task => task.stage === 'queued').length,
      completedCount: Math.max(current.completedCount, tasks.filter(task => task.stage === 'completed').length),
    }
  }
  return {
    ...current,
    total: tasks.length,
    runningCount: tasks.filter(task => task.stage === 'running').length,
    queuedCount: tasks.filter(task => task.stage === 'queued').length,
    completedCount: tasks.filter(task => task.stage === 'completed').length,
  }
}

function sumJobImageCount(jobs: ImpositionJob[]): number {
  return jobs.reduce((sum, job) => sum + Math.max(0, job.imageCount || 0), 0)
}

function buildSelectedImages(jobs: ImpositionJob[], records: Record<string, ImpositionRecord>, selectedByJob: Record<string, string[]>): ProductionImage[] {
  return jobs.flatMap(job => {
    const record = records[job.id]
    if (!record) return []
    const selectedSet = new Set(selectedByJob[job.id] ?? record.images.map(image => image.id))
    return record.images
      .filter(image => selectedSet.has(image.id))
      .map(image => ({ ...image, id: impositionImageId(job.id, image.id) }))
  })
}

function dedupeJobs(jobs: ImpositionJob[]): ImpositionJob[] {
  const map = new Map<string, ImpositionJob>()
  for (const job of jobs) {
    const previous = map.get(job.id)
    if (previous?.poolImageIds && job.poolImageIds) {
      const poolImageIds = [...new Set([...previous.poolImageIds, ...job.poolImageIds])]
      map.set(job.id, { ...job, poolImageIds, imageCount: poolImageIds.length })
    } else {
      map.set(job.id, job)
    }
  }
  return [...map.values()]
}

function createLocalTaskObject(params: {
  mode: AutoImpositionTaskMode
  jobs: ImpositionJob[]
  layout?: LayoutConfig
  sourceTaskId?: string
  sourceQueueNumber?: number
  newJobIds?: string[]
}): AutoImpositionTask {
  const queueNumber = nextLocalQueueNumber++
  const deduped = dedupeJobs(params.jobs)
  return {
    id: `auto-task-${queueNumber}-${Date.now()}`,
    version: 1,
    queueNumber,
    mode: params.mode,
    sourceTaskId: params.sourceTaskId,
    sourceQueueNumber: params.sourceQueueNumber,
    ownerUser: getCurrentOwnerUser(),
    workerId: state.workerId,
    stage: 'queued',
    createdAt: new Date().toISOString(),
    jobIds: deduped.map(job => job.id),
    newJobIds: params.newJobIds ? [...new Set(params.newJobIds)] : undefined,
    jobs: deduped,
    records: {},
    selectedByJob: {},
    baseImageCount: sumJobImageCount(deduped),
    layout: params.layout ?? { ...DEFAULT_LAYOUT, spacing: readDefaultSpacing() },
    allowBaseMixing: readDefaultAllowBaseMixing(),
    objective: AUTO_IMPOSITION_DEFAULT_OBJECTIVE,
  }
}

function updateTask(taskId: string, updater: (task: AutoImpositionTask) => AutoImpositionTask) {
  setState(current => {
    const tasks = current.tasks.map(task => task.id === taskId ? updater(task) : task)
    return {
      ...current,
      tasks,
      pagination: recomputeLocalPagination(tasks, current.pagination),
    }
  })
}

function upsertTaskFromDto(dto: ImpositionTaskSummaryDto) {
  const id = taskIdFromDb(dto.id)
  setState(current => {
    const existing = current.tasks.find(task => task.id === id)
    const mapped = dtoToTask(dto, existing)
    const tasks = existing
      ? current.tasks.map(task => task.id === id ? mapped : task)
      : [mapped, ...current.tasks]
    if (mapped.stage === 'queued' || mapped.stage === 'running' || mapped.stage === 'completed') {
      claimJobs(persistedClaims, mapped.jobs)
    }
    return {
      ...current,
      tasks,
      pagination: recomputeLocalPagination(tasks, current.pagination),
    }
  })
}

function refreshPendingAlertTarget() {
  setState(current => {
    if (!current.pendingAlert) return current
    const running = current.tasks.find(task => task.stage === 'running' && task.id === current.pendingAlert?.targetRunningTaskId)
    const claimed = getTaskClaims(current.tasks)
    const remaining = unclaimedJobs(current.pendingAlert.jobs, claimed)
    if (!remaining.length) {
      return { ...current, pendingAlert: undefined }
    }
    return {
      ...current,
      pendingAlert: {
        ...current.pendingAlert,
        jobs: remaining,
        targetRunningTaskId: running?.id,
        targetRunningQueueNumber: running?.queueNumber,
      },
    }
  })
}

/**
 * Loads one page of persisted tasks from MySQL (shared) or SQLite (local) along
 * with the global claimed-job set across all pages.
 */
export async function refreshImpositionTasksPage(page = state.pagination.page, pageSize = state.pagination.pageSize): Promise<boolean> {
  const generation = ++refreshGeneration
  setState(current => ({ ...current, loadingTasks: true }))
  try {
    const result = await listPersistedImpositionTasks({ page, pageSize })
    if (generation !== refreshGeneration) return false
    if (!result || !Array.isArray(result.records)) {
      setState(current => ({ ...current, loadingTasks: false }))
      return false
    }
    // Queue execution must survive page changes and more pools than one page.
    const queued = result.records.filter(task => task.stage === 'queued')
    const extra: ImpositionTaskSummaryDto[] = []
    for (let index = 1; queued.length < result.queuedCount && index <= Math.ceil(result.total / result.pageSize); index++) {
      if (index === result.page) continue
      const other = await listPersistedImpositionTasks({ page: index, pageSize: result.pageSize })
      if (generation !== refreshGeneration) return false
      for (const task of other.records) {
        if (task.stage !== 'queued') continue
        queued.push(task)
        if (task.workerId === state.workerId) extra.push(task)
      }
    }
    persistedClaims = new Set(result.claimedJobIds ?? [])
    for (const [jobId, imageIds] of Object.entries(result.partialClaims ?? {})) {
      persistedClaims.delete(jobId)
      for (const id of imageIds) persistedClaims.add(impositionImageId(jobId, id))
    }
    setState(current => {
      const existingById = new Map(current.tasks.map(task => [task.id, task]))
      const mapped = result.records.map(dto => dtoToTask(dto, existingById.get(taskIdFromDb(dto.id))))
      for (const dto of extra) {
        if (!mapped.some(task => task.dbId === dto.id)) mapped.push({ ...dtoToTask(dto), offPage: true })
      }
      const localRunning = activeExecutionTaskId ? existingById.get(activeExecutionTaskId) : undefined
      if (localRunning && !mapped.some(item => item.id === localRunning.id)) {
        mapped.unshift({ ...localRunning, offPage: true })
      }
      return {
        ...current,
        tasks: mapped,
        loadingTasks: false,
        storageError: undefined,
        pagination: {
          page: result.page,
          pageSize: result.pageSize,
          total: result.total,
          runningCount: result.runningCount,
          queuedCount: result.queuedCount,
          completedCount: result.completedCount,
        },
      }
    })
    refreshPendingAlertTarget()
    return true
  } catch (reason) {
    if (generation !== refreshGeneration) return false
    const message = reason instanceof Error ? reason.message : String(reason)
    setState(current => ({
      ...current,
      loadingTasks: false,
      storageError: isTauri() ? `读取拼版任务数据库失败：${message}` : current.storageError,
    }))
    return false
  }
}

/**
 * One-time startup bootstrap: detects shared vs local mode, recovers any
 * orphaned `running` tasks from a previous crash of THIS PC, and loads page 1.
 */
export async function initializeAutoImpositionStore(): Promise<void> {
  if (initialized) return
  initialized = true
  try {
    const mode = await storageMode()
    const stored = readStoredAutoEnabled()
    const autoEnabled = stored !== undefined ? stored : !mode.shared
    setState(current => ({
      ...current,
      sharedMode: Boolean(mode.shared),
      autoEnabled,
    }))
  } catch {
    // Keep defaults if storage_mode is unavailable in preview/tests.
  }

  try {
    const recovered = await recoverStaleImpositionTasks(state.workerId)
    if (typeof recovered === 'number' && recovered > 0) {
      pushNotification({
        kind: 'warning',
        title: `已恢复 ${recovered} 个异常中断的拼版任务`,
        detail: '上次应用关闭时未完成的任务已标记为「已失败」，可在拼版任务中点击重试。',
      })
    }
  } catch {
    // Ignore when backend command isn't mocked in pure unit tests.
  }

  await refreshImpositionTasksPage(1, state.pagination.pageSize)
  if (state.autoEnabled) pumpQueue()
}

async function extractGeometries(
  candidates: ProductionImage[],
  isAborted: () => boolean,
  onProgress: (completed: number, total: number) => void,
): Promise<{
  polygons: Record<string, Array<[number, number]>>
  lineOnlyIds: Set<string>
  excludedBlackRefIds: Set<string>
  invalidIds: Set<string>
}> {
  const polygons: Record<string, Array<[number, number]>> = {}
  const lineOnlyIds = new Set<string>()
  const excludedBlackRefIds = new Set<string>()
  const invalidIds = new Set<string>()
  let cursor = 0
  let completed = 0
  await Promise.all(Array.from({ length: Math.min(4, candidates.length) }, async () => {
    while (cursor < candidates.length && !isAborted()) {
      const image = candidates[cursor++]
      try {
        const geometry = await loadImpositionGeometry(image.filePath, image.widthMm, image.heightMm)
        polygons[image.id] = geometry.polygon
        if (geometry.lineOnly) lineOnlyIds.add(image.id)
        if (geometry.excludedBlackRef) excludedBlackRefIds.add(image.id)
      } catch {
        invalidIds.add(image.id)
      }
      completed++
      if (!isAborted()) onProgress(completed, candidates.length)
    }
  }))
  return { polygons, lineOnlyIds, excludedBlackRefIds, invalidIds }
}

function pumpQueue() {
  if (activeExecutionTaskId || !state.autoEnabled) return
  const ownWorker = state.workerId
  const candidates = state.tasks.filter(
    task => task.stage === 'queued' && (!task.workerId || task.workerId === ownWorker),
  )
  const nextTask = candidates.find(task => task.mode === 'restart')
    ?? [...candidates].sort((a, b) => a.queueNumber - b.queueNumber)[0]
  if (!nextTask) {
    refreshPendingAlertTarget()
    return
  }
  if (!taskPoolId(nextTask.jobs)) {
    // Release legacy queued whole-order claims without ever sending them to the solver.
    cancelAutoImpositionTask(nextTask.id)
    queueMicrotask(pumpQueue)
    return
  }
  void executeTask(nextTask.id)
}

async function loadParentHydratedTask(sourceTaskId: string): Promise<AutoImpositionTask | undefined> {
  const inMemory = state.tasks.find(task => task.id === sourceTaskId)
  if (inMemory?.plan && Object.keys(inMemory.records).length > 0) return inMemory
  const dbId = inMemory?.dbId ?? Number(sourceTaskId.replace(/^db-task-/, ''))
  if (!Number.isFinite(dbId) || dbId <= 0) return inMemory
  try {
    const loaded = await loadAutoImpositionTaskDetail(taskIdFromDb(dbId))
    return loaded
  } catch {
    return inMemory
  }
}

async function executeTask(taskId: string) {
  const initialTask = state.tasks.find(task => task.id === taskId)
  if (!initialTask || initialTask.stage !== 'queued') return

  const requestId = `auto-req-${initialTask.queueNumber}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  activeExecutionTaskId = taskId
  activeExecutionRunToken = requestId

  const isStaleOrCancelled = () => {
    const current = state.tasks.find(task => task.id === taskId)
    return activeExecutionRunToken !== requestId || !current || current.stage === 'cancelled'
  }

  let unlistenProgress = () => {}
  const startedAtIso = new Date().toISOString()
  const startedAtMs = Date.now()

  try {
    const { layout, presetId, presetName } = await resolveDefaultLayout()
    if (isStaleOrCancelled()) return
    const allowBaseMixing = readDefaultAllowBaseMixing()

    updateTask(taskId, task => ({
      ...task,
      stage: 'running',
      startedAt: startedAtIso,
      finishedAt: undefined,
      error: undefined,
      requestId,
      layout,
      layoutPresetId: presetId,
      layoutPresetName: presetName,
      allowBaseMixing,
      progress: { stage: 'prepare', detail: '正在加载订单图片数据…', percent: 5 },
    }))
    if (initialTask.dbId != null) {
      try {
        const updated = await updatePersistedTaskStatus({
          taskId: initialTask.dbId,
          stage: 'running',
          workerId: state.workerId,
          startedAt: startedAtIso,
          clearError: true,
        })
        if (updated) upsertTaskFromDto(updated)
      } catch (reason) {
        if (isTauri()) throw reason
      }
    }
    refreshPendingAlertTarget()

    // Subscribe to backend progress events while this background task runs.
    try {
      const unlisten = await listen<{ phase?: string; detail?: string; percent?: number; algorithm?: string }>('imposition-progress', event => {
        if (isStaleOrCancelled()) return
        const payload = event.payload
        if (payload.algorithm && payload.algorithm !== 'local-tools') return
        const reported = Number(payload.percent)
        const percent = Number.isFinite(reported)
          ? Math.max(25, Math.min(99, Math.round(25 + reported * 0.74)))
          : undefined
        updateTask(taskId, task => ({
          ...task,
          progress: {
            stage: payload.phase || task.progress?.stage || 'search',
            detail: payload.detail || task.progress?.detail || '正在智能拼版…',
            percent: percent ?? task.progress?.percent ?? 45,
          },
        }))
      })
      if (isStaleOrCancelled()) {
        unlisten()
        return
      }
      unlistenProgress = unlisten
    } catch {
      // Non-Tauri environment (browser preview / Vitest).
    }

    const runningSnapshot = state.tasks.find(task => task.id === taskId)
    if (!runningSnapshot || isStaleOrCancelled()) return

    // Check if this is an append task with a completed parent task.
    const parentTask = runningSnapshot.mode === 'append' && runningSnapshot.sourceTaskId
      ? await loadParentHydratedTask(runningSnapshot.sourceTaskId)
      : undefined
    const parentBasePlan = parentTask?.plansByObjective?.[AUTO_IMPOSITION_DEFAULT_OBJECTIVE] ?? parentTask?.plan
    const canAppendFromParent = Boolean(parentTask && parentTask.stage === 'completed' && parentBasePlan
      && taskPoolId(parentTask.jobs) === taskPoolId(runningSnapshot.jobs))

    const targetJobsToLoad = canAppendFromParent && runningSnapshot.newJobIds?.length
      ? runningSnapshot.jobs.filter(job => runningSnapshot.newJobIds!.includes(job.id))
      : runningSnapshot.jobs

    // Pool membership can change while this task waits behind another pool.
    const pools = await loadConfiguredPools((await storageMode()).shared)
    const poolId = taskPoolId(runningSnapshot.jobs)
    const pool = pools.find(item => item.id === poolId)
    const currentKeys = new Set(pool?.imageKeys)
    const loadedRecords: Record<string, ImpositionRecord> = {}
    const validNewJobs: ImpositionJob[] = []
    for (const job of targetJobsToLoad) {
      if (isStaleOrCancelled()) return
      try {
        const record = await loadImpositionJob(job.id)
        if (record.status === 'pending' || record.status === 'imposing') {
          const ids = new Set(job.poolImageIds)
          const images = record.images.filter(image =>
            ids.has(image.id) && currentKeys.has(impositionImageId(job.id, image.id)),
          )
          if (!images.length) continue
          const { images: allImages, ...summary } = record
          loadedRecords[job.id] = { ...summary, images, imageCount: images.length }
          validNewJobs.push({
            ...summary,
            poolId: job.poolId,
            poolName: job.poolName,
            poolImageIds: images.map(image => image.id),
            sourceImageCount: allImages.length,
            imageCount: images.length,
          })
        }
      } catch (reason) {
        // A read failure must not turn an incomplete selection into a successful task.
        throw new Error(`读取池内订单 ${job.id} 失败：${String(reason)}`)
      }
    }

    if (isStaleOrCancelled()) return

    if (!validNewJobs.length) {
      const finishedAt = new Date().toISOString()
      const durationMs = Math.max(0, Date.now() - startedAtMs)
      const notice = '原拼版池已无本次可用图片，任务自动取消'
      updateTask(taskId, task => ({
        ...task,
        stage: 'cancelled',
        finishedAt,
        durationMs,
        notice,
        progress: undefined,
      }))
      if (runningSnapshot.dbId != null) {
        await updatePersistedTaskStatus({
          taskId: runningSnapshot.dbId,
          stage: 'cancelled',
          finishedAt,
          durationMs,
          notice,
        }).catch(() => {})
        void refreshImpositionTasksPage()
      }
      return
    }

    if (canAppendFromParent && parentTask && parentBasePlan) {
      const effectiveLayout = parentTask.layout
      const effectiveAllowBaseMixing = parentTask.allowBaseMixing
      const parentPolygons = parentTask.polygons ?? {}
      const thresholdRatio = state.appendThresholdPercent / 100
      const partition = partitionBoardsForAppend(
        parentBasePlan,
        effectiveLayout,
        parentPolygons,
        thresholdRatio,
      )

      const mergedRecords: Record<string, ImpositionRecord> = { ...parentTask.records, ...loadedRecords }
      const mergedJobs = dedupeJobs([...parentTask.jobs, ...validNewJobs])
      const mergedSelectedByJob: Record<string, string[]> = { ...parentTask.selectedByJob }
      for (const job of validNewJobs) {
        const previous = parentTask.records[job.id]?.images ?? []
        const images = [...previous, ...loadedRecords[job.id].images]
        mergedRecords[job.id] = { ...loadedRecords[job.id], images, imageCount: images.length }
        mergedSelectedByJob[job.id] = images.map(image => image.id)
      }

      const combinedBaseImages = buildSelectedImages(mergedJobs, mergedRecords, mergedSelectedByJob)
      const combinedExpanded = expandImpositionImages(combinedBaseImages)

      updateTask(taskId, task => ({
        ...task,
        jobIds: mergedJobs.map(job => job.id),
        jobs: mergedJobs,
        records: mergedRecords,
        selectedByJob: mergedSelectedByJob,
        baseImageCount: combinedBaseImages.length,
        totalQuantityCount: combinedExpanded.length,
        layout: effectiveLayout,
        layoutPresetId: parentTask.layoutPresetId,
        layoutPresetName: parentTask.layoutPresetName,
        allowBaseMixing: effectiveAllowBaseMixing,
        progress: { stage: 'outline', detail: '正在提取追加订单 SVG 轮廓…', percent: 12 },
      }))

      const baseById = new Map(combinedBaseImages.map(image => [image.id, image]))
      const repackQuantities = new Map<string, number>(partition.extractedQuantities)
      for (const job of validNewJobs) {
        const record = loadedRecords[job.id]
        if (!record) continue
        for (const image of record.images) {
          const qt = getImpositionQuantity(image)
          if (qt <= 0) continue
          const qid = impositionImageId(job.id, image.id)
          repackQuantities.set(qid, (repackQuantities.get(qid) ?? 0) + qt)
        }
      }

      const repackCandidates = [...repackQuantities.keys()]
        .map(id => baseById.get(id))
        .filter((image): image is ProductionImage => Boolean(image))

      const extracted = await extractGeometries(repackCandidates, isStaleOrCancelled, (completed, total) => {
        updateTask(taskId, task => ({
          ...task,
          progress: {
            stage: 'outline',
            detail: `正在提取轮廓 (${completed}/${total})…`,
            percent: total ? Math.round(10 + 15 * (completed / total)) : 25,
          },
        }))
      })
      if (isStaleOrCancelled()) return

      const combinedPolygons: Record<string, Array<[number, number]>> = {
        ...parentPolygons,
        ...extracted.polygons,
      }
      const combinedInvalidIds = [...new Set<string>([
        ...(parentTask.invalidOutlineIds ?? []),
        ...extracted.invalidIds,
      ])]
      const combinedExcludedBlackRefIds = [...new Set<string>([
        ...(parentTask.excludedBlackRefIds ?? []),
        ...extracted.excludedBlackRefIds,
      ])]

      const solverItems: NestRequest['items'] = repackCandidates
        .filter(image => !extracted.invalidIds.has(image.id))
        .map(image => ({
          id: image.id,
          widthMm: image.widthMm,
          heightMm: image.heightMm,
          quantity: repackQuantities.get(image.id) ?? 0,
          polygon: combinedPolygons[image.id],
          lineOnly: extracted.lineOnlyIds.has(image.id),
          ...(extracted.excludedBlackRefIds.has(image.id) ? { excludedBlackRef: true } : {}),
        }))
        .filter(item => (item.quantity ?? 0) > 0)

      const baseRequest: NestRequest = {
        plateWidthMm: effectiveLayout.plateWidth,
        plateHeightMm: effectiveLayout.plateHeight,
        effectiveWidthMm: effectiveLayout.effectiveWidth,
        effectiveHeightMm: effectiveLayout.effectiveHeight,
        effectiveRightMm: effectiveLayout.effectiveRight,
        spacingMm: effectiveLayout.spacing,
        allowBaseMixing: effectiveAllowBaseMixing,
        objective: AUTO_IMPOSITION_DEFAULT_OBJECTIVE,
        irregularAlgorithm: 'local-tools',
        requestId,
        items: solverItems,
      }

      const plansByObjective: Partial<Record<PackingObjective, PackingPlan>> = {}
      const choices: PackingChoice[] = PACKING_STRATEGIES.map(strategy => ({ objective: strategy.value, status: 'waiting' }))
      let cancelledDuringCompare = false

      await comparePackingStrategies(baseRequest, {
        solve: async req => {
          if (isStaleOrCancelled()) {
            cancelledDuringCompare = true
            throw new Error('IMPOSITION_CANCELLED')
          }
          try {
            return await packImpositionIrregular(req)
          } catch (reason) {
            if (isImpositionCancelledError(reason)) cancelledDuringCompare = true
            throw reason
          }
        },
        summarize: result => {
          const merged = mergeAppendPackingPlans({
            keptPages: partition.keptPages,
            repackedResult: result,
            combinedBaseImages,
            combinedPolygons,
            parentExcludedItems: parentBasePlan.excludedItems,
            parentWarnings: parentBasePlan.warnings,
            layout: effectiveLayout,
          })
          return { sheetsUsed: merged.sheetsUsed, cuttingLines: merged.cuttingLines, unplacedCount: merged.unplacedCount }
        },
        active: () => !isStaleOrCancelled() && !cancelledDuringCompare,
        onStart: (objective, index) => {
          const label = PACKING_STRATEGIES.find(strategy => strategy.value === objective)!.label
          choices[index] = { objective, status: 'running' }
          updateTask(taskId, task => ({
            ...task,
            progress: {
              stage: 'search',
              detail: partition.extractedBoardCount > 0
                ? `第 ${index + 1}/${PACKING_STRATEGIES.length} 项 · ${label}（保留 #${parentTask.queueNumber} 的 ${partition.keptBoardCount} 块满板，重拼 ${partition.extractedBoardCount} 块尾板）`
                : `第 ${index + 1}/${PACKING_STRATEGIES.length} 项 · ${label}（#${parentTask.queueNumber} 已满载，为新订单开板）`,
              percent: 25 + Math.round(70 * index / PACKING_STRATEGIES.length),
            },
          }))
        },
        onResult: (choice, result) => {
          const idx = choices.findIndex(item => item.objective === choice.objective)
          if (idx >= 0) choices[idx] = choice
          if (result && choice.status === 'ready') {
            plansByObjective[choice.objective] = mergeAppendPackingPlans({
              keptPages: partition.keptPages,
              repackedResult: result,
              combinedBaseImages,
              combinedPolygons,
              parentExcludedItems: parentBasePlan.excludedItems,
              parentWarnings: parentBasePlan.warnings,
              layout: effectiveLayout,
            })
          }
        },
      })

      if (isStaleOrCancelled() || cancelledDuringCompare) return

      const defaultObjective: PackingObjective = plansByObjective[AUTO_IMPOSITION_DEFAULT_OBJECTIVE]
        ? AUTO_IMPOSITION_DEFAULT_OBJECTIVE
        : (PACKING_STRATEGIES.find(strategy => Boolean(plansByObjective[strategy.value]))?.value ?? AUTO_IMPOSITION_DEFAULT_OBJECTIVE)
      const mergedPlan = plansByObjective[defaultObjective]
      if (!mergedPlan) {
        const firstError = choices.find(choice => choice.error)?.error ?? '所有拼版策略均计算失败'
        throw new Error(firstError)
      }

      const notice = partition.extractedBoardCount > 0
        ? `已保留 #${parentTask.queueNumber} 的 ${partition.keptBoardCount} 块满板，拆出 ${partition.extractedBoardCount} 块尾板与新订单合拼`
        : `#${parentTask.queueNumber} 的板材已满载，已保留原板材并为新订单新增板材合并输出`
      const finishedAt = new Date().toISOString()
      const durationMs = Math.max(0, Date.now() - startedAtMs)

      detailCache.set(taskId, {
        records: mergedRecords,
        selectedByJob: mergedSelectedByJob,
        layoutPresetId: parentTask.layoutPresetId,
        layoutPresetName: parentTask.layoutPresetName,
        layout: effectiveLayout,
        allowBaseMixing: effectiveAllowBaseMixing,
        plan: mergedPlan,
        choices,
        plansByObjective,
        polygons: combinedPolygons,
        excludedBlackRefIds: combinedExcludedBlackRefIds,
        invalidOutlineIds: combinedInvalidIds,
      })

      if (runningSnapshot.dbId != null) {
        const snapshot = serializeTaskDetailSnapshot({
          layoutPresetId: parentTask.layoutPresetId,
          layoutPresetName: parentTask.layoutPresetName,
          layout: effectiveLayout,
          allowBaseMixing: effectiveAllowBaseMixing,
          activeObjective: defaultObjective,
          jobs: mergedJobs,
          records: mergedRecords,
          selectedByJob: mergedSelectedByJob,
          choices,
          plansByObjective,
          polygons: combinedPolygons,
          excludedBlackRefIds: combinedExcludedBlackRefIds,
          invalidOutlineIds: combinedInvalidIds,
        })
        const completedDto = await completePersistedImpositionTask({
          taskId: runningSnapshot.dbId,
          finishedAt,
          durationMs,
          baseImageCount: combinedBaseImages.length,
          totalQuantity: combinedExpanded.length,
          sheetsUsed: mergedPlan.sheetsUsed,
          cuttingLines: mergedPlan.cuttingLines,
          activeObjective: defaultObjective,
          choices,
          jobs: mergedJobs,
          jobIds: mergedJobs.map(job => job.id),
          sourceTaskId: parentTask.dbId,
          notice,
          snapshot,
        })
        if (completedDto) upsertTaskFromDto(completedDto)
        void refreshImpositionTasksPage()
      }

      updateTask(parentTask.id, task => ({ ...task, appendedByQueueNumber: runningSnapshot.queueNumber }))
      updateTask(taskId, task => ({
        ...task,
        stage: 'completed',
        finishedAt,
        durationMs,
        objective: defaultObjective,
        sheetsUsed: mergedPlan.sheetsUsed,
        cuttingLines: mergedPlan.cuttingLines,
        plan: mergedPlan,
        choices,
        plansByObjective,
        polygons: combinedPolygons,
        excludedBlackRefIds: combinedExcludedBlackRefIds,
        invalidOutlineIds: combinedInvalidIds,
        notice,
        progress: { stage: 'completed', detail: '追加智能拼版完成', percent: 100 },
      }))

      pushNotification({
        kind: 'success',
        title: `拼版任务 #${runningSnapshot.queueNumber} 已完成（追加自 #${parentTask.queueNumber}）`,
        detail: `${mergedPlan.sheetsUsed} 块板材 · ${mergedPlan.cuttingLines} 套切割线 · ${mergedJobs.length} 个订单`,
        taskId,
      })
      return
    }

    // STANDARD / RESTART / CONTINUE EXECUTION
    const selectedByJob: Record<string, string[]> = Object.fromEntries(
      validNewJobs.map(job => [job.id, (loadedRecords[job.id]?.images ?? []).map(image => image.id)]),
    )
    const baseImages = buildSelectedImages(validNewJobs, loadedRecords, selectedByJob)
    const expandedImages = expandImpositionImages(baseImages)

    const fallbackNotice = runningSnapshot.mode === 'append' && parentTask && parentTask.stage !== 'completed'
      ? `前置任务 #${parentTask.queueNumber} 未完成，已按独立队列完成拼版`
      : undefined

    updateTask(taskId, task => ({
      ...task,
      jobIds: validNewJobs.map(job => job.id),
      jobs: validNewJobs,
      records: loadedRecords,
      selectedByJob,
      baseImageCount: baseImages.length,
      totalQuantityCount: expandedImages.length,
      progress: { stage: 'outline', detail: '正在提取 SVG 轮廓…', percent: 10 },
    }))

    const candidates = baseImages.filter(image => getImpositionQuantity(image) > 0)
    const { polygons, lineOnlyIds, excludedBlackRefIds, invalidIds } = await extractGeometries(candidates, isStaleOrCancelled, (completed, total) => {
      updateTask(taskId, task => ({
        ...task,
        progress: {
          stage: 'outline',
          detail: `正在提取轮廓 (${completed}/${total})…`,
          percent: total ? Math.round(10 + 15 * (completed / total)) : 25,
        },
      }))
    })
    if (isStaleOrCancelled()) return

    const validCandidates = candidates.filter(image => !invalidIds.has(image.id))
    if (!validCandidates.length) {
      throw new Error('所选订单中没有有效的可拼版 SVG 轮廓图片')
    }

    const baseRequest: NestRequest = {
      plateWidthMm: layout.plateWidth,
      plateHeightMm: layout.plateHeight,
      effectiveWidthMm: layout.effectiveWidth,
      effectiveHeightMm: layout.effectiveHeight,
      effectiveRightMm: layout.effectiveRight,
      spacingMm: layout.spacing,
      allowBaseMixing,
      objective: AUTO_IMPOSITION_DEFAULT_OBJECTIVE,
      irregularAlgorithm: 'local-tools',
      requestId,
      items: validCandidates.map(image => ({
        id: image.id,
        widthMm: image.widthMm,
        heightMm: image.heightMm,
        quantity: getImpositionQuantity(image),
        polygon: polygons[image.id],
        lineOnly: lineOnlyIds.has(image.id),
        ...(excludedBlackRefIds.has(image.id) ? { excludedBlackRef: true } : {}),
      })),
    }

    const plansByObjective: Partial<Record<PackingObjective, PackingPlan>> = {}
    const choices: PackingChoice[] = PACKING_STRATEGIES.map(strategy => ({ objective: strategy.value, status: 'waiting' }))
    let cancelledDuringCompare = false

    await comparePackingStrategies(baseRequest, {
      solve: async req => {
        if (isStaleOrCancelled()) {
          cancelledDuringCompare = true
          throw new Error('IMPOSITION_CANCELLED')
        }
        try {
          return await packImpositionIrregular(req)
        } catch (reason) {
          if (isImpositionCancelledError(reason)) cancelledDuringCompare = true
          throw reason
        }
      },
      summarize: result => {
        const summarized = summarizePackingResult(result, expandedImages, polygons)
        return { sheetsUsed: summarized.sheetsUsed, cuttingLines: summarized.cuttingLines, unplacedCount: summarized.unplacedCount }
      },
      active: () => !isStaleOrCancelled() && !cancelledDuringCompare,
      onStart: (objective, index) => {
        const label = PACKING_STRATEGIES.find(strategy => strategy.value === objective)!.label
        choices[index] = { objective, status: 'running' }
        updateTask(taskId, task => ({
          ...task,
          progress: {
            stage: 'search',
            detail: `第 ${index + 1}/${PACKING_STRATEGIES.length} 项 · ${label}`,
            percent: 25 + Math.round(70 * index / PACKING_STRATEGIES.length),
          },
        }))
      },
      onResult: (choice, result) => {
        const idx = choices.findIndex(item => item.objective === choice.objective)
        if (idx >= 0) choices[idx] = choice
        if (result && choice.status === 'ready') {
          plansByObjective[choice.objective] = summarizePackingResult(result, expandedImages, polygons)
        }
      },
    })

    if (isStaleOrCancelled() || cancelledDuringCompare) return

    const defaultObjective: PackingObjective = plansByObjective[AUTO_IMPOSITION_DEFAULT_OBJECTIVE]
      ? AUTO_IMPOSITION_DEFAULT_OBJECTIVE
      : (PACKING_STRATEGIES.find(strategy => Boolean(plansByObjective[strategy.value]))?.value ?? AUTO_IMPOSITION_DEFAULT_OBJECTIVE)
    const plan = plansByObjective[defaultObjective]
    if (!plan) {
      const firstError = choices.find(choice => choice.error)?.error ?? '所有拼版策略均计算失败'
      throw new Error(firstError)
    }

    const finishedAt = new Date().toISOString()
    const durationMs = Math.max(0, Date.now() - startedAtMs)
    const invalidIdList = [...invalidIds]
    const excludedBlackRefIdList = [...excludedBlackRefIds]

    detailCache.set(taskId, {
      records: loadedRecords,
      selectedByJob,
      layoutPresetId: presetId,
      layoutPresetName: presetName,
      layout,
      allowBaseMixing,
      plan,
      choices,
      plansByObjective,
      polygons,
      excludedBlackRefIds: excludedBlackRefIdList,
      invalidOutlineIds: invalidIdList,
    })

    if (runningSnapshot.dbId != null) {
      const snapshot = serializeTaskDetailSnapshot({
        layoutPresetId: presetId,
        layoutPresetName: presetName,
        layout,
        allowBaseMixing,
        activeObjective: defaultObjective,
        jobs: validNewJobs,
        records: loadedRecords,
        selectedByJob,
        choices,
        plansByObjective,
        polygons,
        excludedBlackRefIds: excludedBlackRefIdList,
        invalidOutlineIds: invalidIdList,
      })
      const completedDto = await completePersistedImpositionTask({
        taskId: runningSnapshot.dbId,
        finishedAt,
        durationMs,
        baseImageCount: baseImages.length,
        totalQuantity: expandedImages.length,
        sheetsUsed: plan.sheetsUsed,
        cuttingLines: plan.cuttingLines,
        activeObjective: defaultObjective,
        choices,
        jobs: validNewJobs,
        jobIds: validNewJobs.map(job => job.id),
        notice: fallbackNotice ?? runningSnapshot.notice,
        snapshot,
      })
      if (completedDto) upsertTaskFromDto(completedDto)
      void refreshImpositionTasksPage()
    }

    updateTask(taskId, task => ({
      ...task,
      stage: 'completed',
      finishedAt,
      durationMs,
      objective: defaultObjective,
      sheetsUsed: plan.sheetsUsed,
      cuttingLines: plan.cuttingLines,
      plan,
      choices,
      plansByObjective,
      polygons,
      invalidOutlineIds: invalidIdList,
      notice: fallbackNotice ?? task.notice,
      progress: { stage: 'completed', detail: '智能拼版完成', percent: 100 },
    }))

    pushNotification({
      kind: 'success',
      title: `拼版任务 #${runningSnapshot.queueNumber} 已完成`,
      detail: `${plan.sheetsUsed} 块板材 · ${plan.cuttingLines} 套切割线 · ${validNewJobs.length} 个订单`,
      taskId,
    })
  } catch (reason) {
    if (isStaleOrCancelled() || isImpositionCancelledError(reason)) {
      const current = state.tasks.find(task => task.id === taskId)
      if (current && current.stage !== 'cancelled') {
        const finishedAt = new Date().toISOString()
        const durationMs = Math.max(0, Date.now() - startedAtMs)
        updateTask(taskId, task => ({
          ...task,
          stage: 'cancelled',
          finishedAt,
          durationMs,
          progress: undefined,
        }))
        if (current.dbId != null) {
          await updatePersistedTaskStatus({
            taskId: current.dbId,
            stage: 'cancelled',
            finishedAt,
            durationMs,
          }).catch(() => {})
          void refreshImpositionTasksPage()
        }
      }
      return
    }
    const message = reason instanceof Error ? reason.message : String(reason)
    const finishedAt = new Date().toISOString()
    const durationMs = Math.max(0, Date.now() - startedAtMs)
    const current = state.tasks.find(task => task.id === taskId)
    updateTask(taskId, task => ({
      ...task,
      stage: 'failed',
      finishedAt,
      durationMs,
      error: message,
      progress: undefined,
    }))
    if (current?.dbId != null) {
      await updatePersistedTaskStatus({
        taskId: current.dbId,
        stage: 'failed',
        finishedAt,
        durationMs,
        errorMessage: message,
      }).catch(() => {})
      void refreshImpositionTasksPage()
    }
    pushNotification({
      kind: 'error',
      title: `拼版任务 #${initialTask.queueNumber} 失败`,
      detail: message,
      taskId,
    })
  } finally {
    unlistenProgress()
    if (activeExecutionRunToken === requestId) {
      activeExecutionTaskId = undefined
      activeExecutionRunToken = undefined
      refreshPendingAlertTarget()
      pumpQueue()
    }
  }
}

async function createAndEnqueueTask(params: {
  mode: AutoImpositionTaskMode
  jobs: ImpositionJob[]
  sourceTaskId?: string
  sourceQueueNumber?: number
  sourceDbId?: number
  newJobIds?: string[]
  cancelTaskIds?: number[]
  cancelNotice?: string
}): Promise<AutoImpositionTask | undefined> {
  if (!taskPoolId(params.jobs)) return undefined
  const deduped = dedupeJobs(params.jobs)
  const jobIds = deduped.map(job => job.id)
  try {
    const persisted = await createPersistedImpositionTask({
      mode: params.mode,
      sourceTaskId: params.sourceDbId,
      ownerUser: getCurrentOwnerUser(),
      workerId: state.workerId,
      jobs: deduped,
      jobIds,
      newJobIds: params.newJobIds,
      baseImageCount: sumJobImageCount(deduped),
      activeObjective: AUTO_IMPOSITION_DEFAULT_OBJECTIVE,
      cancelTaskIds: params.cancelTaskIds,
      cancelNotice: params.cancelNotice,
    })
    if (persisted && typeof persisted.created === 'boolean') {
      if (!persisted.created || !persisted.task) {
        // Another workstation already claimed these orders in MySQL; refresh list cleanly.
        void refreshImpositionTasksPage()
        return undefined
      }
      upsertTaskFromDto(persisted.task)
      const mapped = state.tasks.find(task => task.id === taskIdFromDb(persisted.task!.id))
      pumpQueue()
      return mapped
    }
  } catch (reason) {
    if (isTauri()) {
      const message = reason instanceof Error ? reason.message : String(reason)
      setState(current => ({ ...current, storageError: `创建拼版任务失败：${message}` }))
      pushNotification({ kind: 'error', title: '创建拼版任务失败', detail: message })
      return undefined
    }
    // Pure unit tests without create_imposition_task mock fall through to in-memory task.
  }

  const localTask = createLocalTaskObject({
    mode: params.mode,
    jobs: deduped,
    sourceTaskId: params.sourceTaskId,
    sourceQueueNumber: params.sourceQueueNumber,
    newJobIds: params.newJobIds,
  })
  setState(current => {
    const tasks = [...current.tasks, localTask]
    return { ...current, tasks, pagination: recomputeLocalPagination(tasks, current.pagination) }
  })
  pumpQueue()
  return localTask
}

async function dispatchPoolBatches(batches: ImpositionJob[][]) {
  if (!state.autoEnabled) return
  pumpQueue()
  const running = state.tasks.find(task => task.id === activeExecutionTaskId && task.stage === 'running')
  const previous = state.pendingAlert
  let alert: PendingNewOrdersAlert | undefined
  for (const batch of batches) {
    if (!state.autoEnabled) return
    const jobs = unclaimedJobs(batch, getTaskClaims())
    if (!jobs.length) continue
    const samePool = running && taskPoolId(running.jobs) === jobs[0].poolId
    const existing = previous?.jobs[0]?.poolId === jobs[0].poolId ? previous : undefined
    // A second slice of the same order must queue separately from its parent.
    const overlaps = running?.jobs.some(parent => jobs.some(job => job.id === parent.id))
    if ((samePool && !overlaps) || (existing && !running)) {
      alert = {
        jobs,
        detectedAt: existing?.detectedAt ?? Date.now(),
        dismissed: Boolean(existing?.dismissed && jobs.every(job => existing.jobs.some(old => old.id === job.id))),
        targetRunningTaskId: running?.id,
        targetRunningQueueNumber: running?.queueNumber,
      }
      continue
    }
    const task = await createAndEnqueueTask({ mode: 'normal', jobs })
    if (task) pushNotification({
      kind: 'info',
      title: `已加入拼版任务 #${task.queueNumber}`,
      detail: `${jobs[0].poolName} · ${task.baseImageCount} 张图片`,
      taskId: task.id,
    })
  }
  if (state.autoEnabled) {
    setState(current => ({ ...current, pendingAlert: alert }))
    refreshPendingAlertTarget()
  }
}

export async function syncAutoImpositionOrders(options?: { immediate?: boolean }): Promise<void> {
  if (syncInFlight) {
    pendingResync = true
    return syncInFlight
  }
  if (debounceTimer !== undefined) clearTimeout(debounceTimer)
  if (state.autoEnabled && !options?.immediate && debounceMs > 0) {
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined
      void syncAutoImpositionOrders({ immediate: true })
    }, debounceMs)
    return
  }
  syncInFlight = (async () => {
    try {
      const refreshed = await refreshImpositionTasksPage(state.pagination.page, state.pagination.pageSize)
      if (!state.autoEnabled || (!refreshed && isTauri())) return
      const batches = await loadAutoPoolBatches(getTaskClaims())
      await dispatchPoolBatches(batches)
    } catch (reason) {
      setState(current => ({ ...current, storageError: `读取拼版池失败：${String(reason)}` }))
    } finally {
      syncInFlight = undefined
      if (pendingResync) {
        pendingResync = false
        void syncAutoImpositionOrders()
      }
    }
  })()
  return syncInFlight
}

export function resolvePendingAlert(action: PendingAlertAction) {
  const alert = state.pendingAlert
  if (!alert || !alert.jobs.length) return

  const runningTask = state.tasks.find(task => task.stage === 'running' && task.id === alert.targetRunningTaskId
    && taskPoolId(task.jobs) === taskPoolId(alert.jobs))
  const incomingJobs = unclaimedJobs(alert.jobs, getTaskClaims())
  if (!incomingJobs.length || !state.autoEnabled) return

  if (action === 'start' || (!runningTask && action === 'continue')) {
    setState(current => ({ ...current, pendingAlert: undefined }))
    void createAndEnqueueTask({ mode: action === 'start' ? 'normal' : 'continue', jobs: incomingJobs })
    return
  }

  if (action === 'continue') {
    setState(current => ({ ...current, pendingAlert: undefined }))
    void createAndEnqueueTask({ mode: 'continue', jobs: incomingJobs }).then(task => {
      if (!task) return
      pushNotification({
        kind: 'info',
        title: `已加入排队：拼版任务 #${task.queueNumber}`,
        detail: `将在当前任务 #${runningTask!.queueNumber} 完成后自动开始（${incomingJobs.length} 个订单）`,
        taskId: task.id,
      })
    })
    return
  }

  if (action === 'append') {
    if (!runningTask) {
      const finishedNum = alert.targetRunningQueueNumber
      setState(current => ({ ...current, pendingAlert: undefined }))
      void createAndEnqueueTask({ mode: 'continue', jobs: incomingJobs }).then(task => {
        if (!task) return
        pushNotification({
          kind: 'warning',
          title: finishedNum ? `队列 #${finishedNum} 已完成，已为您开启新队列拼版` : '前置任务已完成，已开启新队列拼版',
          detail: `已创建拼版任务 #${task.queueNumber}（${incomingJobs.length} 个订单）`,
          taskId: task.id,
        })
      })
      return
    }

    const existingWaitingAppend = state.tasks.find(
      task => task.stage === 'queued' && task.mode === 'append' && task.sourceTaskId === runningTask.id,
    )
    if (existingWaitingAppend) {
      const mergedJobs = dedupeJobs([...existingWaitingAppend.jobs, ...incomingJobs])
      const mergedIds = mergedJobs.map(job => job.id)
      const mergedBaseCount = sumJobImageCount(mergedJobs)
      setState(current => ({ ...current, pendingAlert: undefined }))
      if (existingWaitingAppend.dbId != null) {
        void mergePersistedAppendTask({
          taskId: existingWaitingAppend.dbId,
          jobs: mergedJobs,
          newJobIds: mergedIds,
          baseImageCount: mergedBaseCount,
        }).then(dto => {
          if (dto) upsertTaskFromDto(dto)
        }).catch(reason => {
          pushNotification({ kind: 'error', title: '追加拼版池图片失败', detail: String(reason) })
          void syncAutoImpositionOrders()
        })
        return
      }
      updateTask(existingWaitingAppend.id, task => ({
        ...task, jobs: mergedJobs, jobIds: mergedIds, newJobIds: mergedIds, baseImageCount: mergedBaseCount,
      }))
      pushNotification({
        kind: 'info',
        title: `已合并入等待追加任务 #${existingWaitingAppend.queueNumber}`,
        detail: `将在 #${runningTask.queueNumber} 完成后合并重拼（当前共 ${mergedJobs.length} 个新订单）`,
        taskId: existingWaitingAppend.id,
      })
      return
    }

    setState(current => ({ ...current, pendingAlert: undefined }))
    void createAndEnqueueTask({
      mode: 'append',
      jobs: incomingJobs,
      sourceTaskId: runningTask.id,
      sourceQueueNumber: runningTask.queueNumber,
      sourceDbId: runningTask.dbId,
      newJobIds: incomingJobs.map(job => job.id),
    }).then(task => {
      if (!task) return
      pushNotification({
        kind: 'info',
        title: `已登记追加任务 #${task.queueNumber}（等待追加 #${runningTask.queueNumber}）`,
        detail: `待 #${runningTask.queueNumber} 完成后，保留满板并拆尾板与 ${incomingJobs.length} 个新订单合拼`,
        taskId: task.id,
      })
    })
    return
  }

  // action === 'restart'
  if (!runningTask) {
    setState(current => ({ ...current, pendingAlert: undefined }))
    void createAndEnqueueTask({ mode: 'normal', jobs: incomingJobs })
    return
  }

  const dependentAppends = state.tasks.filter(
    task => task.stage === 'queued' && task.mode === 'append' && task.sourceTaskId === runningTask.id,
  )
  const cancelledIds = new Set([runningTask.id, ...dependentAppends.map(task => task.id)])
  const cancelledDbIds = [runningTask, ...dependentAppends]
    .map(task => task.dbId)
    .filter((id): id is number => id != null)
  const nowIso = new Date().toISOString()

  if (runningTask.requestId) {
    void cancelImpositionIrregular(runningTask.requestId).catch(() => {})
  }
  activeExecutionTaskId = undefined
  activeExecutionRunToken = undefined

  const combinedJobs = dedupeJobs([
    ...runningTask.jobs,
    ...dependentAppends.flatMap(task => task.jobs),
    ...incomingJobs,
  ])

  // Optimistically mark cancelled locally and release their jobIds immediately.
  for (const job of [...runningTask.jobs, ...dependentAppends.flatMap(t => t.jobs)]) {
    for (const id of job.poolImageIds ?? []) persistedClaims.delete(impositionImageId(job.id, id))
  }
  setState(current => ({
    ...current,
    pendingAlert: undefined,
    tasks: current.tasks.map(task => cancelledIds.has(task.id)
      ? {
        ...task,
        stage: 'cancelled' as const,
        finishedAt: nowIso,
        progress: undefined,
        notice: '已被重新开始中断',
      }
      : task),
  }))

  void createAndEnqueueTask({
    mode: 'restart',
    jobs: combinedJobs,
    cancelTaskIds: cancelledDbIds,
    cancelNotice: '已被重新开始中断，订单已并入新任务',
  }).then(restartedTask => {
    if (!restartedTask) return
    pushNotification({
      kind: 'info',
      title: `已中断 #${runningTask.queueNumber} 并重新开始 #${restartedTask.queueNumber}`,
      detail: `合并全部 ${combinedJobs.length} 个待拼版订单重新拼版`,
      taskId: restartedTask.id,
    })
  })
}

export function cancelAutoImpositionTask(taskId: string) {
  const target = state.tasks.find(task => task.id === taskId)
  if (!target || (target.stage !== 'queued' && target.stage !== 'running')) return
  const nowIso = new Date().toISOString()
  const wasRunning = target.stage === 'running'
  const durationMs = target.startedAt ? Math.max(0, Date.now() - new Date(target.startedAt).getTime()) : undefined

  if (wasRunning && target.requestId) {
    void cancelImpositionIrregular(target.requestId).catch(() => {})
  }
  if (activeExecutionTaskId === taskId) {
    activeExecutionTaskId = undefined
    activeExecutionRunToken = undefined
  }
  const released = new Set<string>()
  claimJobs(released, target.jobs)
  released.forEach(key => persistedClaims.delete(key))

  updateTask(taskId, task => ({
    ...task,
    stage: 'cancelled',
    finishedAt: nowIso,
    durationMs,
    progress: undefined,
    notice: '用户手动取消',
  }))
  if (target.dbId != null) {
    void updatePersistedTaskStatus({
      taskId: target.dbId,
      stage: 'cancelled',
      finishedAt: nowIso,
      durationMs,
      notice: '用户手动取消',
    }).then(dto => { if (dto) upsertTaskFromDto(dto); void refreshImpositionTasksPage() }).catch(() => {})
  }
  refreshPendingAlertTarget()
  if (wasRunning) pumpQueue()
}

export function retryAutoImpositionTask(taskId: string) {
  const target = state.tasks.find(task => task.id === taskId)
  if (!target || target.stage !== 'failed' || !taskPoolId(target.jobs)) return
  if (target.dbId != null) {
    void updatePersistedTaskStatus({
      taskId: target.dbId,
      stage: 'queued',
      workerId: state.workerId,
      clearError: true,
      clearTiming: true,
    }).then(dto => {
      if (dto) upsertTaskFromDto(dto)
      pumpQueue()
    }).catch(reason => {
      pushNotification({ kind: 'error', title: '重试拼版任务失败', detail: String(reason) })
      void refreshImpositionTasksPage()
    })
    return
  }
  updateTask(taskId, task => ({
    ...task,
    workerId: state.workerId,
    stage: 'queued',
    startedAt: undefined,
    finishedAt: undefined,
    durationMs: undefined,
    error: undefined,
    progress: undefined,
  }))
  pumpQueue()
}

/**
 * Loads a completed task's full detail snapshot from the SMB file server (or
 * local project data dir) and hydrates it into the workspace-ready structure.
 */
export async function loadAutoImpositionTaskDetail(taskId: string): Promise<AutoImpositionTask> {
  const existing = state.tasks.find(task => task.id === taskId)
  if (existing && existing.dbId == null && existing.plan) {
    return existing
  }
  const dbId = existing?.dbId ?? Number(taskId.replace(/^db-task-/, ''))
  if (!Number.isFinite(dbId) || dbId <= 0) {
    if (existing?.plan) return existing
    throw new Error('找不到对应的拼版任务记录')
  }
  const loaded = await loadPersistedImpositionTaskDetail(dbId)
  const { plansByObjective, activePlan } = hydrateTaskDetailSnapshot(loaded.snapshot)
  const id = taskIdFromDb(loaded.task.id)
  const hydratedFields: Partial<AutoImpositionTask> = {
    records: loaded.snapshot.records,
    selectedByJob: loaded.snapshot.selectedByJob,
    layoutPresetId: loaded.snapshot.layoutPresetId,
    layoutPresetName: loaded.snapshot.layoutPresetName,
    layout: loaded.snapshot.layout,
    allowBaseMixing: loaded.snapshot.allowBaseMixing,
    objective: loaded.snapshot.activeObjective,
    plan: activePlan,
    choices: loaded.snapshot.choices,
    plansByObjective,
    polygons: loaded.snapshot.polygons,
    excludedBlackRefIds: loaded.snapshot.excludedBlackRefIds,
    invalidOutlineIds: loaded.snapshot.invalidOutlineIds,
  }
  detailCache.set(id, hydratedFields)
  const fullTask: AutoImpositionTask = {
    ...dtoToTask(loaded.task, existing),
    ...hydratedFields,
  }
  setState(current => ({
    ...current,
    tasks: current.tasks.some(t => t.id === id)
      ? current.tasks.map(t => t.id === id ? fullTask : t)
      : [fullTask, ...current.tasks],
  }))
  return fullTask
}

/**
 * Updates in-memory task plan immediately (for snappy UI) and persists the
 * updated gzip snapshot to the file server + DB with optimistic version locking.
 */
export async function saveCompletedTaskPlan(
  taskId: string,
  plan: PackingPlan,
  polygons?: Record<string, Array<[number, number]>>,
  invalidOutlineIds?: string[],
  options?: {
    objective?: PackingObjective
    choices?: PackingChoice[]
    plansByObjective?: Partial<Record<PackingObjective, PackingPlan>>
  },
): Promise<AutoImpositionTask | undefined> {
  const target = state.tasks.find(task => task.id === taskId)
  if (!target || target.stage !== 'completed') return undefined

  const activeObj = options?.objective ?? target.objective
  const nextPlansByObjective: Partial<Record<PackingObjective, PackingPlan>> = {
    ...(target.plansByObjective ?? {}),
    ...(options?.plansByObjective ?? {}),
    [activeObj]: plan,
  }
  const baseChoices = options?.choices ?? target.choices ?? []
  const nextChoices = baseChoices.map(choice => choice.objective === activeObj
    ? {
      ...choice,
      status: 'ready' as const,
      sheetsUsed: plan.sheetsUsed,
      cuttingLines: plan.cuttingLines,
      unplacedCount: plan.unplacedCount,
      error: undefined,
    }
    : choice)
  const nextPolygons = polygons ?? target.polygons ?? {}
  const nextInvalid = invalidOutlineIds ?? target.invalidOutlineIds ?? []

  // Update in-memory immediately
  detailCache.set(taskId, {
    ...(detailCache.get(taskId) ?? {}),
    records: target.records,
    selectedByJob: target.selectedByJob,
    layoutPresetId: target.layoutPresetId,
    layoutPresetName: target.layoutPresetName,
    layout: target.layout,
    allowBaseMixing: target.allowBaseMixing,
    objective: activeObj,
    plan,
    choices: nextChoices,
    plansByObjective: nextPlansByObjective,
    polygons: nextPolygons,
    excludedBlackRefIds: target.excludedBlackRefIds,
    invalidOutlineIds: nextInvalid,
  })
  updateTask(taskId, task => ({
    ...task,
    objective: activeObj,
    sheetsUsed: plan.sheetsUsed,
    cuttingLines: plan.cuttingLines,
    plan,
    choices: nextChoices,
    plansByObjective: nextPlansByObjective,
    polygons: nextPolygons,
    invalidOutlineIds: nextInvalid,
  }))

  if (target.dbId == null) {
    return state.tasks.find(task => task.id === taskId)
  }

  const snapshot = serializeTaskDetailSnapshot({
    layoutPresetId: target.layoutPresetId,
    layoutPresetName: target.layoutPresetName,
    layout: target.layout,
    allowBaseMixing: target.allowBaseMixing,
    activeObjective: activeObj,
    jobs: target.jobs,
    records: target.records,
    selectedByJob: target.selectedByJob,
    choices: nextChoices,
    plansByObjective: nextPlansByObjective,
    polygons: nextPolygons,
    excludedBlackRefIds: target.excludedBlackRefIds,
    invalidOutlineIds: nextInvalid,
  })

  const savedDto = await savePersistedImpositionTaskDetail({
    taskId: target.dbId,
    expectedVersion: target.version,
    sheetsUsed: plan.sheetsUsed,
    cuttingLines: plan.cuttingLines,
    activeObjective: activeObj,
    choices: nextChoices,
    snapshot,
  })
  if (savedDto) upsertTaskFromDto(savedDto)
  return state.tasks.find(task => task.id === taskId)
}

export function updateCompletedTaskPlan(
  taskId: string,
  plan: PackingPlan,
  polygons?: Record<string, Array<[number, number]>>,
  invalidOutlineIds?: string[],
  options?: {
    objective?: PackingObjective
    choices?: PackingChoice[]
    plansByObjective?: Partial<Record<PackingObjective, PackingPlan>>
  },
) {
  void saveCompletedTaskPlan(taskId, plan, polygons, invalidOutlineIds, options).catch(() => {})
}

export function getAutoImpositionTask(taskId: string): AutoImpositionTask | undefined {
  return state.tasks.find(task => task.id === taskId)
}

export function formatDurationMs(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000))
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) return `${hours} 时 ${minutes} 分 ${seconds} 秒`
  if (minutes > 0) return `${minutes} 分 ${seconds} 秒`
  return `${seconds} 秒`
}

import { useEffect, useMemo, useRef, useState } from 'react'
import { Alert, Badge, Button, Checkbox, ConfigProvider, Drawer, Dropdown, Input, InputNumber, Modal, Pagination, Popconfirm, Popover, Select, Switch, Table, Tag, Tooltip, message, theme } from 'antd'
import type { CSSProperties, PointerEvent as ReactPointerEvent, WheelEvent as ReactWheelEvent } from 'react'
import { listen } from '@tauri-apps/api/event'
import zhCN from 'antd/es/locale/zh_CN'
import { ArrowLeft, Download, ChevronDown, Hand, Layers, ListChecks, MousePointer2, RefreshCw, Save, SlidersHorizontal, ZoomIn, ZoomOut } from 'lucide-react'
import { deleteImpositionImport, forgetImpositionGeometry, expandImpositionImages, getImpositionQuantity, impositionImageId, listPendingImpositions, loadImpositionGeometry, loadImpositionJob, packImpositionIrregular, returnImpositionToReview, updateImpositionImageQuantity, updateImpositionImageQuantities, type ImpositionJob, type ImpositionListResult, type ImpositionRecord, type ProductionImage } from './impositionRecords'
import ImpositionKonvaCanvas, { type PackedImpositionItem } from './ImpositionKonvaCanvas'
import ImpositionPdfExportModal from './ImpositionPdfExportModal'
import ImpositionUpload from './ImpositionUpload'
import ImpositionLayoutPresets from './ImpositionLayoutPresets'
import { useImpositionLayoutPresets } from './useImpositionLayoutPresets'
import ImpositionImagePickerModal from './ImpositionImagePickerModal'
import ImpositionPools from './ImpositionPools'
import ImpositionTasksPage from './ImpositionTasksPage'
import { getAutoImpositionSnapshot, getAutoImpositionTask, getRunningAutoImpositionTask, loadAutoImpositionTaskDetail, saveCompletedTaskPlan, syncAutoImpositionOrders, useAutoImpositionState, type AutoImpositionTask } from './autoImpositionStore'
import { MAX_APPEND_THRESHOLD_PERCENT, MIN_APPEND_THRESHOLD_PERCENT, repackAppendTail } from './autoImpositionAppend'
import { poolStorageKey } from './impositionPoolStore'
import { useImpositionThreads } from './useImpositionThreads'
import { zoomAtPointer } from './zoomAtPointer'
import { groupRepeatedPackingPages, summarizePackingResult, type PackingObjective, type PackingPlan } from './packingAlgorithms'
import type { PackingEdit } from './packingEdits'
import { repackTemplatePlan } from './templatePlanRepack'
import { comparePackingObjectives, comparePackingStrategies, PACKING_STRATEGIES, type PackingChoice } from './packingComparison'
import type { NestResult, NestTemplateRepack } from './impositionRecords'
import ModulePage from '../../components/ModulePage'
import Loading from '../../components/Loading'
import './imposition.css'

type AutoTaskSaveOptions = { objective?: PackingObjective; choices?: PackingChoice[]; plansByObjective?: Partial<Record<PackingObjective, PackingPlan>> }
type WorkspaceProps = { active: boolean; jobs: ImpositionJob[]; initialPoolRecords?: ImpositionRecord[]; initialAutoTask?: AutoImpositionTask; onSaveAutoTaskPlan?: (taskId: string, plan: PackingPlan, polygons: Record<string, Array<[number, number]>>, invalidOutlineIds?: string[], options?: AutoTaskSaveOptions) => Promise<AutoImpositionTask | undefined>; temporaryRecords: ImpositionRecord[]; onImported: (record: ImpositionRecord) => void; onRemoveImported: (id: string) => void; activeJobId?: string; onBack: () => void; onSelectJob: (id: string) => void; onReturn: (id: string) => void; returningId?: string; loading: boolean }
const EMPTY_IMPOSITION_IMAGES: ProductionImage[] = []
const EMPTY_PACKED_PAGES: PackingPlan['pages'] = []
type PackingProgressStage = 'outline' | 'prepare' | 'search' | 'validate' | 'render'
const PACKING_PROGRESS_COPY: Record<PackingProgressStage, { title: string; detail: string; progress: number }> = {
  outline: { title: '提取轮廓并识别线条 SVG', detail: '正在提取 SVG 轮廓，只有线条的 SVG 将单独开版拼版…', progress: 12 },
  prepare: { title: '准备异形排版数据', detail: '正在合并 QT 数量、间距和板材有效区域…', progress: 25 },
  search: { title: '搜索异形排版方案', detail: '正在尝试旋转、碰撞检测和空隙填充；复杂任务会继续计算，不会因固定时限停止…', progress: 46 },
  validate: { title: '校验排版结果', detail: '正在检查边界、图片间距和未放置图片…', progress: 88 },
  render: { title: '加载排版预览', detail: '正在加载已放置的原图并准备画布…', progress: 96 },
}
function ImpositionWorkspace({ active, jobs, initialPoolRecords, initialAutoTask, onSaveAutoTaskPlan, temporaryRecords, onImported, onRemoveImported, activeJobId, onBack, onSelectJob, onReturn, returningId, loading }: WorkspaceProps) {
  const { token } = theme.useToken()
  const isDevelopment = import.meta.env.DEV
  const [details, setDetails] = useState<Record<string, ImpositionRecord>>(() => initialAutoTask
    ? { ...initialAutoTask.records }
    : Object.fromEntries((initialPoolRecords ?? []).map(record => [record.id, record])))
  const [imagePolygons, setImagePolygons] = useState<Record<string, Array<[number, number]>>>(() => initialAutoTask?.polygons ? { ...initialAutoTask.polygons } : {})
  const [excludedBlackRefIds, setExcludedBlackRefIds] = useState<Record<string, boolean>>(() => Object.fromEntries((initialAutoTask?.excludedBlackRefIds ?? []).map(id => [id, true])))
  const [invalidOutlineIds, setInvalidOutlineIds] = useState<Set<string>>(() => new Set(initialAutoTask?.invalidOutlineIds ?? []))
  const [selectedByJob, setSelectedByJob] = useState<Record<string, string[]>>(() => initialAutoTask
    ? { ...initialAutoTask.selectedByJob }
    : Object.fromEntries((initialPoolRecords ?? []).map(record => [record.id, record.images.map(image => image.id)])))
  const [imagePickerJobId, setImagePickerJobId] = useState<string>()
  const [pendingSelection, setPendingSelection] = useState<Record<string, string[]>>()
  const [appendThreshold, setAppendThreshold] = useState<number | null>(null)
  const [decisionError, setDecisionError] = useState('')
  const validAppendThreshold = appendThreshold !== null && Number.isInteger(appendThreshold)
    && appendThreshold >= MIN_APPEND_THRESHOLD_PERCENT && appendThreshold <= MAX_APPEND_THRESHOLD_PERCENT
  const [loadingJobIds, setLoadingJobIds] = useState<Set<string>>(() => new Set())
  const [uploading, setUploading] = useState(false)
  const recordRequests = useRef(new Map<string, Promise<ImpositionRecord>>())
  const [deletingJobId, setDeletingJobId] = useState<string>()
  const deleteLock = useRef(false)
  const selectionLoadLock = useRef(false)
  const calculateLock = useRef(false)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    if (initialAutoTask?.plansByObjective && comparisonResults.current.size === 0 && packingChoices.length > 0) {
      for (const [objective, plan] of Object.entries(initialAutoTask.plansByObjective) as Array<[PackingObjective, PackingPlan | undefined]>) {
        if (plan) comparisonResults.current.set(objective, plan)
      }
    }
    return () => { mounted.current = false; comparisonResults.current.clear() }
  }, [])
  const [outlineErrorCount, setOutlineErrorCount] = useState(() => initialAutoTask?.invalidOutlineIds?.length ?? 0)
  const [detailError, setDetailError] = useState('')
  const [quantityDrafts, setQuantityDrafts] = useState<Record<string, number>>({})
  const [quantitySavingId, setQuantitySavingId] = useState<string>()
  const quantityLock = useRef(false)
  const [zoom, setZoom] = useState(1)
  const [selectedImageId, setSelectedImageId] = useState<string>()
  const committedPages = useRef<PackedImpositionItem[][] | undefined>(initialAutoTask?.plan?.pages)
  const [interactionHint, setInteractionHint] = useState('')
  const [exportSnapshot, setExportSnapshot] = useState<{ pages: PackingPlan['pages']; sources: Record<string, string>; geometry: { polygons: typeof imagePolygons; excludedBlackRefIds?: Record<string, boolean>; region: { left: number; top: number; right: number; bottom: number }; spacing: number } }>()
  const [panMode, setPanMode] = useState(false)
  const [spacePressed, setSpacePressed] = useState(false)
  const [panOffset, setPanOffset] = useState({ x: 0, y: 0 })
  const [sortMode, setSortMode] = useState<'customer' | 'time'>('customer')
  const layoutPresets = useImpositionLayoutPresets()
  const syncedAutoPreset = useRef(false)
  useEffect(() => {
    if (!initialAutoTask || !layoutPresets.ready || syncedAutoPreset.current) return
    syncedAutoPreset.current = true
    if (initialAutoTask.layoutPresetId) layoutPresets.select(initialAutoTask.layoutPresetId, false)
    layoutPresets.setSpacing(initialAutoTask.layout.spacing)
  }, [initialAutoTask, layoutPresets.ready])
  const layout = initialAutoTask && !layoutPresets.ready ? initialAutoTask.layout : layoutPresets.layout
  const [allowBaseMixing, setAllowBaseMixing] = useState(() => initialAutoTask ? initialAutoTask.allowBaseMixing : true)
  const committedLineOnlyBySource = useRef(new Map<string, boolean>())
  const [debugSettingsOpen, setDebugSettingsOpen] = useState(false)
  const [packingObjective, setPackingObjective] = useState<PackingObjective | 'all'>('all')
  const [activeObjective, setActiveObjective] = useState<PackingObjective>(() => initialAutoTask?.objective ?? 'least-cutting')
  const previewObjective = useRef(activeObjective)
  const [packingChoices, setPackingChoices] = useState<PackingChoice[]>(() => initialAutoTask?.choices ? [...initialAutoTask.choices] : [])
  // Unopened choices retain lightweight solver coordinates. Only a selected
  // choice expands into canvas pages; retain its edits when switching away.
  const comparisonResults = useRef(new Map<PackingObjective, NestResult | PackingPlan>(
    initialAutoTask
      ? (Object.entries(initialAutoTask.plansByObjective ?? {}) as Array<[PackingObjective, PackingPlan | undefined]>)
        .filter((entry): entry is [PackingObjective, PackingPlan] => Boolean(entry[1]))
      : [],
  ))
  const comparisonBatch = useRef({ index: 0, total: 1 })
  const [comparisonStep, setComparisonStep] = useState('')
  const computeThreads = useImpositionThreads(!isDevelopment)
  const [allSheetsExpanded, setAllSheetsExpanded] = useState(false)
  const [packingLoading, setPackingLoading] = useState(false)
  const [savingTaskDetail, setSavingTaskDetail] = useState(false)
  const [saveResultModal, setSaveResultModal] = useState<{ kind: 'success' | 'error'; title: string; content: string }>()
  const [toastApi, toastContextHolder] = message.useMessage()
  const autoSaveTimerRef = useRef<number | undefined>(undefined)
  const saveTailRef = useRef<Promise<unknown>>(Promise.resolve())
  const pendingSavePayloadRef = useRef<{ plan: PackingPlan; polygons: Record<string, Array<[number, number]>>; invalidIds: string[]; options?: AutoTaskSaveOptions } | undefined>(undefined)
  useEffect(() => () => {
    if (autoSaveTimerRef.current !== undefined) window.clearTimeout(autoSaveTimerRef.current)
  }, [])
  const persistAutoTaskDetail = (
    payload: { plan: PackingPlan; polygons: Record<string, Array<[number, number]>>; invalidIds: string[]; options?: AutoTaskSaveOptions },
    manual: boolean,
  ) => {
    if (!initialAutoTask || !onSaveAutoTaskPlan) return Promise.resolve()
    if (autoSaveTimerRef.current !== undefined) {
      window.clearTimeout(autoSaveTimerRef.current)
      autoSaveTimerRef.current = undefined
    }
    pendingSavePayloadRef.current = undefined
    const run = saveTailRef.current.catch(() => {}).then(async () => {
      if (mounted.current) setSavingTaskDetail(true)
      try {
        await onSaveAutoTaskPlan(initialAutoTask.id, payload.plan, payload.polygons, payload.invalidIds, payload.options)
        if (!mounted.current) return
        if (manual) {
          setSaveResultModal({
            kind: 'success',
            title: '保存成功',
            content: '拼版详情修改已保存到文件服务器与数据库。',
          })
        } else if (initialAutoTask.dbId != null) {
          toastApi.success('拼版修改已自动保存')
        }
      } catch (reason) {
        const text = reason instanceof Error ? reason.message : String(reason)
        if (mounted.current) {
          setDetailError(`保存拼版修改失败：${text}`)
          setSaveResultModal({
            kind: 'error',
            title: '保存修改失败',
            content: text,
          })
        }
      } finally {
        if (mounted.current) setSavingTaskDetail(false)
      }
    })
    saveTailRef.current = run
    return run
  }
  const scheduleAutoTaskSave = (
    plan: PackingPlan,
    polygons: Record<string, Array<[number, number]>>,
    invalidIds: string[],
    options?: AutoTaskSaveOptions,
  ) => {
    if (!initialAutoTask || !onSaveAutoTaskPlan) return
    const payload = { plan, polygons, invalidIds, options }
    if (initialAutoTask.dbId == null) {
      void persistAutoTaskDetail(payload, false)
      return
    }
    pendingSavePayloadRef.current = payload
    if (autoSaveTimerRef.current !== undefined) window.clearTimeout(autoSaveTimerRef.current)
    autoSaveTimerRef.current = window.setTimeout(() => {
      const next = pendingSavePayloadRef.current
      if (next) void persistAutoTaskDetail(next, false)
    }, 900)
  }
  const handleManualSaveTaskDetail = () => {
    if (!initialAutoTask || !backendPlanRef.current) return
    const payload = pendingSavePayloadRef.current ?? {
      plan: backendPlanRef.current,
      polygons: imagePolygons,
      invalidIds: [...invalidOutlineIds],
      options: {
        objective: activeObjective,
        choices: packingChoices,
      },
    }
    void persistAutoTaskDetail(payload, true)
  }
  const handleBackClick = () => {
    if (pendingSavePayloadRef.current) {
      void persistAutoTaskDetail(pendingSavePayloadRef.current, false)
    }
    onBack()
  }
  const [packingProgressStage, setPackingProgressStage] = useState<PackingProgressStage>('outline')
  const [packingProgress, setPackingProgress] = useState(0)
  const [packingElapsedMs, setPackingElapsedMs] = useState(0)
  const [packingProgressDetail, setPackingProgressDetail] = useState('')
  const [packingProgressCounts, setPackingProgressCounts] = useState({ completed: 0, total: 0 })
  const progressEventAtRef = useRef(0)
  const packingProgressStageRef = useRef<PackingProgressStage>('outline')
  const panRef = useRef<{ x: number; y: number; offsetX: number; offsetY: number } | undefined>(undefined)
  const canvasRef = useRef<HTMLDivElement>(null)
  const pointerRef = useRef<{ x: number; y: number } | undefined>(undefined)
  const displayJobs = useMemo(() => [...jobs].sort((left, right) => sortMode === 'customer' ? (left.customerName || '').localeCompare(right.customerName || '') : new Date(right.submittedAt).getTime() - new Date(left.submittedAt).getTime()), [jobs, sortMode])
  const activeJob = displayJobs.find(job => job.id === activeJobId) ?? displayJobs[0]
  const ensureRecord = (id: string): Promise<ImpositionRecord> => {
    const existing = details[id] ?? temporaryRecords.find(record => record.id === id)
    if (existing) return Promise.resolve(existing)
    const pending = recordRequests.current.get(id)
    if (pending) return pending
    setLoadingJobIds(current => new Set([...current, id]))
    const request = loadImpositionJob(id).then(record => {
      if (mounted.current) setDetails(current => ({ ...current, [record.id]: record }))
      return record
    }).finally(() => {
      recordRequests.current.delete(id)
      if (mounted.current) setLoadingJobIds(current => { const next = new Set(current); next.delete(id); return next })
    })
    recordRequests.current.set(id, request)
    return request
  }
  useEffect(() => {
    setDetails(current => ({ ...current, ...Object.fromEntries(temporaryRecords.map(record => [record.id, record])) }))
  }, [temporaryRecords])
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => { if (event.code === 'Space' && !event.repeat && !(event.target instanceof HTMLElement && event.target.closest('input, textarea, select, [contenteditable=true], [role=dialog]'))) { event.preventDefault(); setSpacePressed(true) } }
    const onKeyUp = (event: KeyboardEvent) => { if (event.code === 'Space') setSpacePressed(false) }
    window.addEventListener('keydown', onKeyDown); window.addEventListener('keyup', onKeyUp)
    return () => { window.removeEventListener('keydown', onKeyDown); window.removeEventListener('keyup', onKeyUp) }
  }, [])
  const updateZoom = (delta: number, pointer = pointerRef.current) => {
    const nextZoom = Math.max(.6, Math.min(5, Number((zoom + delta).toFixed(1))))
    const canvas = canvasRef.current
    if (!canvas || nextZoom === zoom) return
    const viewport = { width: canvas.clientWidth, height: canvas.clientHeight }
    const scene = { width: 4 * boardWidth * boardScale + 3 * 24, height: Math.max(1, Math.ceil(displayedSheetCount / 4)) * (boardHeight * boardScale + 24) - 24 }
    setPanOffset(zoomAtPointer(pointer ?? { x: viewport.width / 2, y: viewport.height / 2 }, panOffset, zoom, nextZoom, viewport, scene))
    setZoom(nextZoom)
  }
  const onCanvasWheel = (event: ReactWheelEvent<HTMLDivElement>) => { if (!event.ctrlKey) return; event.preventDefault(); const rect = event.currentTarget.getBoundingClientRect(); const pointer = { x: event.clientX - rect.left, y: event.clientY - rect.top }; pointerRef.current = pointer; updateZoom(event.deltaY > 0 ? -.1 : .1, pointer) }
  const onCanvasPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => { if (!(panMode || spacePressed)) return; event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); panRef.current = { x: event.clientX, y: event.clientY, offsetX: panOffset.x, offsetY: panOffset.y } }
  const onCanvasPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => { const rect = event.currentTarget.getBoundingClientRect(); pointerRef.current = { x: event.clientX - rect.left, y: event.clientY - rect.top }; if (!panRef.current) return; event.preventDefault(); setPanOffset({ x: panRef.current.offsetX + event.clientX - panRef.current.x, y: panRef.current.offsetY + event.clientY - panRef.current.y }) }
  const onCanvasPointerUp = () => { panRef.current = undefined }

  useEffect(() => {
    if (!activeJob || details[activeJob.id]) return
    void ensureRecord(activeJob.id).catch(reason => { if (mounted.current) setDetailError(`加载拼版图片失败：${String(reason)}`) })
  }, [activeJob?.id])
  const changeSelection = (jobId: string, imageIds: string[], checked: boolean) => {
    if (calculateLock.current || uploading || deleteLock.current || quantityLock.current || selectionLoadLock.current || pendingSelection) return
    if (initialAutoTask || initialPoolRecords || !backendPlanRef.current?.placedCount) {
      setSelectedByJob(current => {
        const next = new Set(current[jobId] ?? [])
        imageIds.forEach(imageId => checked ? next.add(imageId) : next.delete(imageId))
        return { ...current, [jobId]: [...next] }
      })
      return
    }
    const current = selectedByJob[jobId] ?? []
    if (!checked) {
      if (imageIds.some(id => current.includes(id))) {
        void toastApi.warning('当前拼版结果仍使用这批勾选。请先清空拼版结果，再取消勾选。')
      }
      return
    }
    const next = [...new Set([...current, ...imageIds])]
    if (next.length === current.length) return
    setAppendThreshold(getAutoImpositionSnapshot().appendThresholdPercent)
    setDecisionError('')
    setPendingSelection({ ...selectedByJob, [jobId]: next })
  }
  const openImagePicker = (id: string) => {
    if (packingLoading || uploading || deleteLock.current) return
    setDetailError('')
    onSelectJob(id)
    setImagePickerJobId(id)
    void ensureRecord(id).catch(reason => setDetailError(`加载拼版图片失败：${String(reason)}`))
  }
  const selectJob = async (id: string, checked: boolean) => {
    if (packingLoading || uploading || deleteLock.current || selectionLoadLock.current || pendingSelection) return
    selectionLoadLock.current = true
    try {
      const record = details[id] ?? await ensureRecord(id)
      selectionLoadLock.current = false
      if (!mounted.current) return
      changeSelection(id, record.images.map(image => image.id), checked)
    } catch (reason) { setDetailError(`加载拼版图片失败：${String(reason)}`) }
    finally { selectionLoadLock.current = false }
  }
  const qualifiedImages = useRef(new Map<string, { original: ProductionImage; qualified: ProductionImage }>())
  const selectedImagesRef = useRef<ProductionImage[]>(EMPTY_IMPOSITION_IMAGES)
  const buildSelectedImages = (selection: Record<string, string[]>) => jobs.flatMap(job => (details[job.id]?.images ?? EMPTY_IMPOSITION_IMAGES)
      .filter(image => selection[job.id]?.includes(image.id))
      .map(image => {
        const id = impositionImageId(job.id, image.id)
        const cached = qualifiedImages.current.get(id)
        if (cached?.original === image) return cached.qualified
        const qualified = { ...image, id }
        qualifiedImages.current.set(id, { original: image, qualified })
        return qualified
      }))
  const images = useMemo(() => {
    const next = buildSelectedImages(selectedByJob)
    const previous = selectedImagesRef.current
    if (next.length === previous.length && next.every((image, index) => image === previous[index])) return previous
    selectedImagesRef.current = next
    return next
  }, [jobs, details, selectedByJob])
  const packingImages = useMemo(() => expandImpositionImages(images), [images])
  const [backendPlan, setBackendPlan] = useState<PackingPlan | undefined>(() => initialAutoTask?.plan)
  const backendPlanRef = useRef<PackingPlan | undefined>(backendPlan)
  backendPlanRef.current = backendPlan
  useEffect(() => {
    packingProgressStageRef.current = packingProgressStage
  }, [packingProgressStage])
  useEffect(() => {
    if (!packingLoading) return
    const startedAt = Date.now()
    const timer = window.setInterval(() => {
      const elapsed = Date.now() - startedAt
      setPackingElapsedMs(elapsed)
      // Once the engine reports real work, keep that measured progress while
      // the next contour/template is computing instead of racing to 86%.
      if (progressEventAtRef.current > 0) return
      const stage = PACKING_PROGRESS_COPY[packingProgressStageRef.current]
      const dynamicProgress = packingProgressStageRef.current === 'search'
        ? Math.min(86, stage.progress + elapsed / 1000 * 1.4)
        : stage.progress
      const { index, total } = comparisonBatch.current
      setPackingProgress(total > 1 ? 25 + Math.round(75 * (index + Math.min(95, dynamicProgress) / 100) / total) : Math.max(1, Math.round(dynamicProgress)))
    }, 200)
    return () => window.clearInterval(timer)
  }, [packingLoading])
  useEffect(() => {
    if (!packingLoading) return
    let cancelled = false
    let unlisten = () => {}
    const stageForPhase: Record<string, PackingProgressStage> = {
      starting: 'prepare', validating: 'outline', nesting: 'search', finalizing: 'validate', completed: 'render', failed: 'validate',
      geometry: 'outline', search: 'search', validation: 'validate',
    }
    void listen<{ phase: string; detail: string; percent: number; completed: number; total: number; algorithm: string }>('imposition-progress', event => {
      if (cancelled) return
      const payload = event.payload
      if (payload.algorithm && payload.algorithm !== 'local-tools') return
      progressEventAtRef.current = Date.now()
      const stage = stageForPhase[payload.phase]
      if (stage) setPackingProgressStage(stage)
      if (payload.detail) setPackingProgressDetail(payload.detail)
      if (Number.isFinite(payload.completed) && Number.isFinite(payload.total)) setPackingProgressCounts({ completed: payload.completed, total: payload.total })
      const reported = Number(payload.percent)
      if (Number.isFinite(reported)) {
        const ranges: Record<PackingProgressStage, [number, number]> = { outline: [8, 25], prepare: [25, 34], search: [34, 82], validate: [82, 94], render: [94, 99] }
        const [start, end] = ranges[stage ?? packingProgressStageRef.current]
        setPackingProgress(payload.algorithm === 'local-tools'
          ? Math.round(Math.max(0, Math.min(100, reported)))
          : Math.round(start + (end - start) * Math.max(0, Math.min(100, reported)) / 100))
      }
      if (Number.isFinite(reported) && comparisonBatch.current.total > 1) { const { index, total } = comparisonBatch.current; setPackingProgress(25 + Math.round(75 * (index + Math.max(0, Math.min(100, reported)) / 100) / total)) }
      else if (payload.phase === 'completed') setPackingProgress(100)
    }).then(next => { if (cancelled) next(); else unlisten = next }).catch(() => {})
    return () => { cancelled = true; unlisten() }
  }, [packingLoading])
  const getInvalidationSignature = (selectedImages: ProductionImage[]) => JSON.stringify({
    images: selectedImages.map(image => [image.id, getImpositionQuantity(image)]),
    layout: [layout.plateWidth, layout.plateHeight, layout.effectiveWidth, layout.effectiveHeight, layout.effectiveRight, layout.spacing],
    preset: layoutPresets.selected?.id ?? null,
    allowBaseMixing,
  })
  const invalidationSignature = useMemo(() => getInvalidationSignature(images), [images, layout, layoutPresets.selected?.id, allowBaseMixing])
  const lastInvalidationSig = useRef<string | undefined>(undefined)
  const initialAutoLayoutSig = useMemo(() => initialAutoTask ? JSON.stringify([
    initialAutoTask.layout.plateWidth,
    initialAutoTask.layout.plateHeight,
    initialAutoTask.layout.effectiveWidth,
    initialAutoTask.layout.effectiveHeight,
    initialAutoTask.layout.effectiveRight,
    initialAutoTask.layout.spacing,
  ]) : undefined, [initialAutoTask])
  const initialAutoImagesSig = useMemo(() => initialAutoTask
    ? JSON.stringify(initialAutoTask.jobs.flatMap(job => (initialAutoTask.records[job.id]?.images ?? [])
      .filter(image => (initialAutoTask.selectedByJob[job.id] ?? []).includes(image.id))
      .map(image => [impositionImageId(job.id, image.id), getImpositionQuantity(image)])))
    : undefined, [initialAutoTask])
  useEffect(() => {
    // Editing selection, QT or settings invalidates the result, but never starts
    // a solver. Preserve hydrated auto-imposition results while layout presets
    // finish loading with matching parameters.
    if (lastInvalidationSig.current === undefined) {
      lastInvalidationSig.current = invalidationSignature
      return
    }
    if (initialAutoTask && initialAutoLayoutSig && initialAutoImagesSig) {
      const currentLayoutSig = JSON.stringify([layout.plateWidth, layout.plateHeight, layout.effectiveWidth, layout.effectiveHeight, layout.effectiveRight, layout.spacing])
      const currentImagesSig = JSON.stringify(images.map(image => [image.id, getImpositionQuantity(image)]))
      if (currentLayoutSig === initialAutoLayoutSig && currentImagesSig === initialAutoImagesSig && allowBaseMixing === initialAutoTask.allowBaseMixing) {
        lastInvalidationSig.current = invalidationSignature
        return
      }
    }
    if (lastInvalidationSig.current === invalidationSignature) return
    lastInvalidationSig.current = invalidationSignature
    setPendingSelection(undefined)
    clearPackingResult()
  }, [invalidationSignature, initialAutoTask, initialAutoLayoutSig, initialAutoImagesSig, images, layout, allowBaseMixing])
  function clearPackingResult() {
    setBackendPlan(undefined)
    setPackingChoices([]); comparisonResults.current.clear()
    committedPages.current = undefined
    setInteractionHint('')
    setSelectedImageId(undefined)
    setImagePolygons({})
    setExcludedBlackRefIds({})
    setInvalidOutlineIds(new Set())
    setOutlineErrorCount(0)
  }
  const resetWorkspaceResult = () => {
    clearPackingResult()
    setDetailError('')
    setZoom(1)
    setPanOffset({ x: 0, y: 0 })
    setPanMode(false)
    setAllSheetsExpanded(false)
  }
  const lastPackingObjective = useRef(packingObjective)
  useEffect(() => {
    if (lastPackingObjective.current === packingObjective) return
    lastPackingObjective.current = packingObjective
    setBackendPlan(undefined)
    setPackingChoices([]); comparisonResults.current.clear()
    committedPages.current = undefined
    setSelectedImageId(undefined)
    setInteractionHint('')
  }, [packingObjective])
  // Gently pre-warm SVG outlines in the background while the user selects orders
  // and reviews settings. Shares `loadImpositionGeometry`'s in-flight/disk cache,
  // so clicking "智能拼版" immediately reuses already-extracted or in-flight work.
  useEffect(() => {
    if (!active || packingLoading) return
    const candidates = images.filter(image => getImpositionQuantity(image) > 0 && Boolean(image.filePath))
    if (!candidates.length) return
    let cancelled = false
    const timer = window.setTimeout(() => {
      if (cancelled || calculateLock.current) return
      let cursor = 0
      const workers = Math.min(2, candidates.length)
      for (let w = 0; w < workers; w++) {
        void (async () => {
          while (!cancelled && !calculateLock.current && cursor < candidates.length) {
            const image = candidates[cursor++]
            try { await loadImpositionGeometry(image.filePath, image.widthMm, image.heightMm) }
            catch { /* Ignore here; explicit calculate() surfaces invalid outlines. */ }
          }
        })()
      }
    }, 400)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [active, packingLoading, images])
  async function calculate(templateRepack?: NestTemplateRepack, decision?: 'reimpose' | 'append') {
    const calculationImages = decision && pendingSelection ? buildSelectedImages(pendingSelection) : images
    const calculationCopies = decision ? expandImpositionImages(calculationImages) : packingImages
    const parent = decision === 'append' ? backendPlanRef.current : undefined
    if (decision && (!pendingSelection || (decision === 'append' && (!parent || !validAppendThreshold)))) return
    if (quantityLock.current || !layoutPresets.ready) return
    if (calculateLock.current || deleteLock.current || uploading || quantitySavingId || loadingJobIds.size || !calculationCopies.length) return
    const backgroundRunning = getRunningAutoImpositionTask()
    if (backgroundRunning) {
      const error = `后台拼版任务 #${backgroundRunning.queueNumber} 正在计算中，请稍候或在拼版任务中管理`
      if (decision) setDecisionError(error)
      else setDetailError(error)
      return
    }
    calculateLock.current = true
    if (decision === 'reimpose' && pendingSelection) {
      lastInvalidationSig.current = getInvalidationSignature(calculationImages)
      setSelectedByJob(pendingSelection)
      setPendingSelection(undefined)
      setImagePickerJobId(undefined)
      clearPackingResult()
    }
    const previousIds = new Set(images.map(image => image.id))
    const newCopies = parent ? expandImpositionImages(calculationImages.filter(image => !previousIds.has(image.id))) : []
    setPackingLoading(true); setDetailError(''); setInteractionHint('')
    setDecisionError('')
    if (!templateRepack && !parent) { setBackendPlan(undefined); committedPages.current = undefined; setPackingChoices([]); comparisonResults.current.clear() }
    comparisonBatch.current = { index: 0, total: 1 }; setComparisonStep('')
    if (!parent) { setInvalidOutlineIds(new Set()); setOutlineErrorCount(0) }
    setPackingProgressStage('outline'); setPackingProgress(0); setPackingElapsedMs(0)
    setPackingProgressDetail(allowBaseMixing ? '正在提取 SVG 轮廓，底座将与其他图片共同搜索排版…' : PACKING_PROGRESS_COPY.outline.detail)
    setPackingProgressCounts({ completed: 0, total: calculationImages.length })
    progressEventAtRef.current = 0
    try {
      // Let the progress card paint before extracting any contours.
      await new Promise(resolve => window.setTimeout(resolve, 30))
      const candidates = calculationImages.filter(image => getImpositionQuantity(image) > 0)
      const outlineCandidates = parent ? candidates.filter(image => !previousIds.has(image.id)) : candidates
      const polygons: Record<string, Array<[number, number]>> = parent ? { ...imagePolygons } : {}
      const lineOnlyBySource = new Map(parent ? committedLineOnlyBySource.current : undefined)
      const excludedBlackRefs: Record<string, boolean> = parent ? { ...excludedBlackRefIds } : {}
      const invalid = new Set<string>(parent ? invalidOutlineIds : [])
      let cursor = 0; let completed = 0
      await Promise.all(Array.from({ length: Math.min(4, outlineCandidates.length) }, async () => {
        while (cursor < outlineCandidates.length && mounted.current) {
          const image = outlineCandidates[cursor++]
          try {
            const geometry = await loadImpositionGeometry(image.filePath, image.widthMm, image.heightMm)
            polygons[image.id] = geometry.polygon
            lineOnlyBySource.set(image.id, geometry.lineOnly === true)
            if (geometry.excludedBlackRef) excludedBlackRefs[image.id] = true
          }
          catch { invalid.add(image.id) }
          completed++
          if (mounted.current) { setPackingProgressCounts({ completed, total: outlineCandidates.length }); setPackingProgress(Math.round(25 * completed / outlineCandidates.length)) }
        }
      }))
      if (!mounted.current) return
      if (!parent) {
        committedLineOnlyBySource.current = lineOnlyBySource
        setImagePolygons(polygons); setExcludedBlackRefIds(excludedBlackRefs); setInvalidOutlineIds(invalid); setOutlineErrorCount(invalid.size)
      }
      setPackingProgressStage('prepare'); setPackingProgress(25)
      const requestData = { plateWidthMm: layout.plateWidth, plateHeightMm: layout.plateHeight, effectiveWidthMm: layout.effectiveWidth, effectiveHeightMm: layout.effectiveHeight, effectiveRightMm: layout.effectiveRight, spacingMm: layout.spacing, allowBaseMixing, objective: templateRepack ? activeObjective : packingObjective === 'all' ? PACKING_STRATEGIES[0].value : packingObjective, irregularAlgorithm: 'local-tools' as const, threadCount: computeThreads.threadCount, items: candidates.filter(image => !invalid.has(image.id)).map(image => ({ id: image.id, widthMm: image.widthMm, heightMm: image.heightMm, quantity: getImpositionQuantity(image), polygon: polygons[image.id], lineOnly: lineOnlyBySource.get(image.id) === true, ...(excludedBlackRefs[image.id] ? { excludedBlackRef: true } : {}) })) }
      setPackingProgressStage('search')
      if (parent && pendingSelection && appendThreshold !== null) {
        const appendPlans = new Map<PackingObjective, Awaited<ReturnType<typeof repackAppendTail>>>()
        const appendChoices: PackingChoice[] = []
        await comparePackingObjectives({
          solve: objective => repackAppendTail({ parent, request: { ...requestData, objective }, lineOnlyBySource,
            newCopies, allCopies: calculationCopies, polygons, layout, threshold: appendThreshold / 100, solve: packImpositionIrregular }),
          summarize: ({ plan: { sheetsUsed, cuttingLines, unplacedCount } }) => ({ sheetsUsed, cuttingLines, unplacedCount }),
          active: () => mounted.current && backendPlanRef.current === parent,
          onStart: (_objective, index) => {
            comparisonBatch.current = { index, total: PACKING_STRATEGIES.length }
            progressEventAtRef.current = 0
            const label = PACKING_STRATEGIES[index].label
            setPackingProgressDetail(`第 ${index + 1}/${PACKING_STRATEGIES.length} 项 · 正在计算${label}`)
            setPackingProgress(25 + Math.round(75 * index / PACKING_STRATEGIES.length))
          },
          onResult: (choice, result) => {
            appendChoices.push(choice)
            if (result) appendPlans.set(choice.objective, result)
          },
        })
        if (!mounted.current) return
        if (backendPlanRef.current !== parent) throw new Error('追加期间当前版面已更新，请重新勾选后再试')
        const objective = appendPlans.has(activeObjective) ? activeObjective : appendPlans.keys().next().value
        const appended = objective && appendPlans.get(objective)
        if (!appended) throw new Error(appendChoices[0]?.error ?? '三个追加方案均未返回结果')
        committedLineOnlyBySource.current = lineOnlyBySource
        lastInvalidationSig.current = getInvalidationSignature(calculationImages)
        setSelectedByJob(pendingSelection)
        setPendingSelection(undefined)
        setImagePickerJobId(undefined)
        setImagePolygons(polygons); setExcludedBlackRefIds(excludedBlackRefs); setInvalidOutlineIds(invalid); setOutlineErrorCount(invalid.size)
        comparisonResults.current.clear()
        for (const [key, result] of appendPlans) comparisonResults.current.set(key, result.plan)
        setPackingChoices(appendChoices)
        setActiveObjective(objective)
        setBackendPlan(appended.plan); committedPages.current = appended.plan.pages
        const tailStatuses = appended.tails.map(tail => {
          const label = tail.lineOnly === undefined ? '尾板' : tail.lineOnly ? '底座尾板' : '主体尾板'
          const status = tail.repacked ? `重排并纳入 ${tail.addedToTail} 张` : tail.addedToTail ? '新增版面' : '保留原版面'
          return `${label}${status}（第 ${tail.index + 1} 块板，利用率 ${Math.round(tail.utilization * 100)}%）`
        })
        setInteractionHint([...tailStatuses, `新开 ${appended.newBoardCount} 块板`, `本轮未放置 ${appended.newUnplacedCount} 张`].join(' · '))
        setPackingProgressStage('render'); setPackingProgress(100)
        return
      }
      const initialRequest = !decision && !templateRepack && !initialAutoTask
        ? { ...requestData, initialTailThresholdPercent: getAutoImpositionSnapshot().appendThresholdPercent }
        : requestData
      if (!templateRepack && packingObjective === 'all') {
        const collectedChoices: PackingChoice[] = PACKING_STRATEGIES.map(strategy => ({ objective: strategy.value, status: 'waiting' }))
        const collectedPlans: Partial<Record<PackingObjective, PackingPlan>> = {}
        const summarizedByResult = new WeakMap<NestResult, PackingPlan>()
        const getSummaryPlan = (result: NestResult) => {
          let plan = summarizedByResult.get(result)
          if (!plan) {
            plan = summarizePackingResult(result, calculationCopies, polygons)
            summarizedByResult.set(result, plan)
          }
          return plan
        }
        setPackingChoices(collectedChoices.map(choice => ({ ...choice })))
        await comparePackingStrategies(initialRequest, {
          solve: packImpositionIrregular,
          summarize: result => {
            const { sheetsUsed, cuttingLines, unplacedCount } = getSummaryPlan(result)
            return { sheetsUsed, cuttingLines, unplacedCount }
          },
          active: () => mounted.current,
          onStart: (objective, index) => {
            comparisonBatch.current = { index, total: PACKING_STRATEGIES.length }
            progressEventAtRef.current = 0
            const label = PACKING_STRATEGIES.find(strategy => strategy.value === objective)!.label
            setComparisonStep(`第 ${index + 1}/${PACKING_STRATEGIES.length} 项 · ${label}`)
            setPackingProgressStage('search'); setPackingProgressDetail(`正在计算${label}，其余方案依次等待…`)
            setPackingProgress(25 + Math.round(75 * index / PACKING_STRATEGIES.length))
            collectedChoices[index] = { objective, status: 'running' }
            setPackingChoices(current => current.map(choice => choice.objective === objective ? { ...choice, status: 'running' } : choice))
          },
          onResult: (choice, result) => {
            const idx = collectedChoices.findIndex(item => item.objective === choice.objective)
            if (idx >= 0) collectedChoices[idx] = choice
            if (result) {
              comparisonResults.current.set(choice.objective, result)
              if (initialAutoTask && choice.status === 'ready') {
                collectedPlans[choice.objective] = getSummaryPlan(result)
              }
            }
            if (result && choice.objective === 'least-cutting') {
              // Use this calculation's contours rather than the previous render's
              // state. Later strategies only update their own cached choices.
              const preview = collectedPlans[choice.objective] ?? getSummaryPlan(result)
              comparisonResults.current.set(choice.objective, preview)
              previewObjective.current = choice.objective
              setActiveObjective(choice.objective)
              setBackendPlan(preview); committedPages.current = preview.pages
              setSelectedImageId(undefined); setAllSheetsExpanded(false); setInteractionHint('')
            }
            setPackingChoices(current => current.map(value => value.objective === choice.objective ? choice : value))
          },
        })
        if (mounted.current) {
          setPackingProgress(100); setComparisonStep('')
          if (!initialAutoTask && !initialPoolRecords) {
            const material = collectedChoices.find(choice => choice.objective === 'least-material')
            if (material?.status === 'ready') {
              const best = collectedChoices.reduce((current, candidate) => {
                if (candidate.status !== 'ready') return current
                const difference = candidate.unplacedCount! - current.unplacedCount!
                  || candidate.sheetsUsed! - current.sheetsUsed!
                  || candidate.cuttingLines! - current.cuttingLines!
                return difference < 0 ? candidate : current
              }, material)
              const result = comparisonResults.current.get(best.objective)
              if (result && best !== material) {
                const plan = 'pages' in result ? result : getSummaryPlan(result)
                comparisonResults.current.set('least-material', plan)
                setPackingChoices(current => current.map(choice => choice.objective === 'least-material'
                  ? { ...best, objective: 'least-material' } : choice))
                if (previewObjective.current === 'least-material') {
                  setBackendPlan(plan); committedPages.current = plan.pages
                  setSelectedImageId(undefined); setInteractionHint('')
                }
              }
            }
          }
          if (initialAutoTask) {
            const activePlanObj: PackingObjective = collectedPlans['least-cutting'] ? 'least-cutting' : (PACKING_STRATEGIES.find(s => Boolean(collectedPlans[s.value]))?.value ?? 'combined')
            const chosenPlan = collectedPlans[activePlanObj]
            if (chosenPlan) {
              scheduleAutoTaskSave(chosenPlan, polygons, [...invalid], {
                objective: activePlanObj,
                choices: collectedChoices,
                plansByObjective: collectedPlans,
              })
            }
          }
        }
        return
      }
      let next: PackingPlan
      if (templateRepack) {
        setPackingProgressDetail('正在重算来源与目标方案的生产份数，剩余图片将继续补入其他方案…')
        // Assets already excluded by the original run (for example, too large
        // at every angle) do not enter a valid template edit. Keep their red
        // rows and original unplaced demand, without blocking all other art.
        const priorExcluded = backendPlan?.excludedItems ?? []
        const excludedIds = new Set(priorExcluded.map(item => item.id))
        next = await repackTemplatePlan({ ...requestData, items: requestData.items.filter(item => !excludedIds.has(item.id)), templateRepack }, packingImages, polygons, packImpositionIrregular)
        next.excludedItems = [...priorExcluded, ...next.excludedItems]
      } else {
        const result = initialRequest.items.length ? await packImpositionIrregular(initialRequest) : { placements: [], unplaced: [], sheetsUsed: 0, utilization: 0, algorithm: '所选图片均无有效轮廓' }
        if (!result) throw new Error('拼版未返回结果')
        next = summarizePackingResult(result, calculationCopies, polygons)
      }
      if (!mounted.current) return
      setPackingProgressStage('validate')
      const nextObjective = templateRepack ? activeObjective : packingObjective === 'all' ? 'least-cutting' : packingObjective
      setActiveObjective(nextObjective)
      setBackendPlan(next)
      committedPages.current = next.pages
      if (initialAutoTask) scheduleAutoTaskSave(next, polygons, [...invalid], { objective: nextObjective })
      setSelectedImageId(undefined)
      if (templateRepack) setInteractionHint(`跨方案重算完成：${next.sheetsUsed} 块板材、${groupRepeatedPackingPages(next.pages).length} 种版式；各图片 QT 数量不变`)
      setAllSheetsExpanded(false)
      setPackingProgressStage('render'); setPackingProgress(100)
    } catch (reason) {
      if (!mounted.current) return
      if (parent) setDecisionError(`追加拼版失败，已保留原方案：${String(reason)}`)
      else setDetailError(`${templateRepack ? '跨方案重算失败，已保留原方案' : '异形拼版计算失败'}：${String(reason)}`)
    }
    finally { calculateLock.current = false; if (mounted.current) setPackingLoading(false) }
  }
  const choicesLocked = packingLoading && (Boolean(pendingSelection) || comparisonBatch.current.total === 1)
  const choosePackingPlan = (objective: PackingObjective) => {
    // Completed choices can be previewed while the next strategy is solving.
    // The input snapshot and canvas edits stay locked until all searches end.
    if (choicesLocked) return
    if (backendPlan && activeObjective === objective) return
    const result = comparisonResults.current.get(objective)
      ?? (packingChoices.some(choice => choice.objective === objective && choice.status === 'ready') ? initialAutoTask?.plansByObjective?.[objective] : undefined)
    if (!result) return
    const next = 'pages' in result ? result : summarizePackingResult(result, packingImages, imagePolygons)
    comparisonResults.current.set(objective, next)
    previewObjective.current = objective
    setActiveObjective(objective)
    setBackendPlan(next); committedPages.current = next.pages
    if (initialAutoTask) scheduleAutoTaskSave(next, imagePolygons, [...invalidOutlineIds], { objective })
    setSelectedImageId(undefined); setAllSheetsExpanded(false); setInteractionHint('')
  }
  useEffect(() => {
    if (!backendPlan || !comparisonResults.current.has(activeObjective)) return
    comparisonResults.current.set(activeObjective, backendPlan)
    setPackingChoices(current => current.map(choice => choice.objective === activeObjective ? {
      ...choice, sheetsUsed: backendPlan.sheetsUsed, cuttingLines: backendPlan.cuttingLines, unplacedCount: backendPlan.unplacedCount,
    } : choice))
  }, [backendPlan, activeObjective])
  const activePlan: PackingPlan = backendPlan ?? { pages: EMPTY_PACKED_PAGES, sheetsUsed: 0, placedCount: 0, utilization: 0, cuttingLines: 0, unplacedCount: packingImages.length, unplacedIds: [], excludedItems: [], warnings: [], algorithm: '等待异形拼版结果' }
  const packedPages = activePlan.pages
  const recordEdit = (pages: PackedImpositionItem[][], edit: PackingEdit) => {
    if (edit.crossBoard) {
      if (!edit.templateRepack || calculateLock.current) return
      void calculate(edit.templateRepack)
      return
    }
    committedPages.current = pages
    const current = backendPlanRef.current
    if (current) {
      const occupiedSheets = pages.filter(page => page.length).length
      const summary = summarizePackingResult({
        placements: pages.flatMap((page, sheetIndex) => page.map(item => ({ id: item.image.id, sheetIndex, xMm: item.x, yMm: item.y, widthMm: item.width, heightMm: item.height, rotationDeg: item.rotation ?? 0 }))),
        unplaced: [], sheetsUsed: occupiedSheets, utilization: current.utilization * current.sheetsUsed / Math.max(1, occupiedSheets), algorithm: current.algorithm, excludedItems: current.excludedItems, warnings: current.warnings,
      }, packingImages, imagePolygons)
      // Keep physical indices (including a newly empty board) until re-solving.
      const nextPlan: PackingPlan = { ...summary, pages: pages.map(page => page.map(item => ({ ...item, rotation: item.rotation ?? 0 }))) }
      setBackendPlan(nextPlan)
      if (initialAutoTask) scheduleAutoTaskSave(nextPlan, imagePolygons, [...invalidOutlineIds], { objective: activeObjective })
    }
    setInteractionHint(edit.repeatedBoards > 1 ? `已应用到此方案的 ${edit.repeatedBoards} 块板材` : '已保存图片位置与角度')
  }
  const repeatedLayouts = useMemo(() => groupRepeatedPackingPages(packedPages), [packedPages])
  const collapseRepeatedLayouts = activeObjective !== 'least-material' && !allSheetsExpanded
  const displayedSheetCount = collapseRepeatedLayouts ? repeatedLayouts.length : packedPages.length
  useEffect(() => {
    setAllSheetsExpanded(false)
  }, [packingObjective])
  // Only file references reach the canvas. Visible artwork requests bounded
  // native previews; original SVGs are loaded separately by the PDF dialog.
  const imagePaths = useMemo(() => Object.fromEntries(images.map(image => [image.id, image.filePath])), [images])
  const customerNamesBySource = useMemo(() => {
    const names = new Map<string, string>()
    for (const record of Object.values(details)) {
      const name = record.customerName?.replace(/\s+/gu, ' ').trim()
      if (!name) continue
      for (const image of record.images) names.set(impositionImageId(record.id, image.id), name)
    }
    return names
  }, [details])
  const boardWidth = Math.max(1, layout.plateWidth)
  const boardHeight = Math.max(1, layout.plateHeight)
  const boardScale = Math.min(1.6, Math.max(.7, 520 / boardHeight))
  const effectiveX = Math.max(0, boardWidth - layout.effectiveRight - layout.effectiveWidth)
  const effectiveY = Math.max(0, (boardHeight - layout.effectiveHeight) / 2)
  const effectiveDisplayWidth = Math.min(layout.effectiveWidth, boardWidth - layout.effectiveRight)
  const invalidOutlineLabels = images.filter(image => invalidOutlineIds.has(image.id)).map(image => image.name || image.id)
  const unplacedAssetIds = new Set(activePlan.unplacedIds.map(id => id.split('#qt-')[0]))
  const excludedReasons = new Map(activePlan.excludedItems.map(item => [item.id.split('#qt-')[0], item.reason]))
  // An aggregate contour warning identifies the largest source outline while
  // the solver continues with batches. Keep that source row visible in red;
  // it is a diagnostic marker, not an excluded placement.
  const complexityWarningIds = new Set(activePlan.warnings
    .filter(warning => warning.includes('最大轮廓图片：'))
    .flatMap(warning => (warning.split('最大轮廓图片：')[1] ?? '').split(/[，,]/).map(id => id.trim()).filter(Boolean)))
  const complexityWarningReasons = new Map([...complexityWarningIds].map(id => [id, '轮廓总复杂度过高，已分批计算；图片仍会继续参与拼版']))
  const complexityWarningLabels = images.filter(image => complexityWarningIds.has(image.id)).map(image => image.name || image.id)
  const excludedLabels = images.filter(image => excludedReasons.has(image.id)).map(image => image.name || image.id)
  const outlineStatus = outlineErrorCount ? `${outlineErrorCount} 张轮廓无效，已剔除：${invalidOutlineLabels.slice(0, 2).join('、')}${invalidOutlineLabels.length > 2 ? '…' : ''}`
    : excludedLabels.length ? `${excludedLabels.length} 张图片未参与异形拼版：${excludedLabels.slice(0, 2).join('、')}${excludedLabels.length > 2 ? '…' : ''}`
    : complexityWarningLabels.length ? `轮廓复杂度过高，已分批计算：${complexityWarningLabels.slice(0, 2).join('、')}${complexityWarningLabels.length > 2 ? '…' : ''}`
    : `已选 ${images.length} 张图片 · QT ${packingImages.length} 份 · 间距 ${layout.spacing} mm`
  const updateQuantity = async (jobId: string, imageId: string, rawQuantity: number) => {
    if (packingLoading || deleteLock.current || quantityLock.current) return
    const quantity = Math.max(0, Math.min(10_000, Math.floor(rawQuantity)))
    const key = `${jobId}:${imageId}`
    setQuantityDrafts(current => ({ ...current, [key]: quantity }))
    const savedImage = details[jobId]?.images.find(image => image.id === imageId)
    if (savedImage && getImpositionQuantity(savedImage) === quantity) return
    if (quantitySavingId === key) return
    quantityLock.current = true
    setQuantitySavingId(key)
    try {
      const currentRecord = details[jobId]
      const savedRecord = currentRecord?.temporary
        ? { ...currentRecord, images: currentRecord.images.map(image => image.id === imageId ? { ...image, attributes: { ...image.attributes, QT: String(quantity) } } : image) }
        : await updateImpositionImageQuantity(jobId, imageId, quantity)
      const poolRecord = initialPoolRecords?.find(item => item.id === jobId)
      const record = poolRecord ? { ...savedRecord, images: savedRecord.images.filter(image => poolRecord.images.some(item => item.id === image.id)), imageCount: poolRecord.images.length } : savedRecord
      if (record.temporary) onImported(record)
      setDetails(current => ({ ...current, [record.id]: record }))
      setDetailError('')
    } catch (reason) {
      setDetailError(`保存 QT 数量失败：${String(reason)}`)
    } finally {
      quantityLock.current = false
      setQuantityDrafts(current => { const next = { ...current }; delete next[key]; return next })
      setQuantitySavingId(current => current === key ? undefined : current)
    }
  }
  const updateBatchQuantity = async (jobId: string, imageIds: string[], quantity: number) => {
    if (packingLoading || deleteLock.current || quantityLock.current) throw new Error('正在处理其他任务，请稍后重试')
    const currentRecord = details[jobId]
    const ids = new Set(imageIds)
    if (!currentRecord || !ids.size || imageIds.some(id => !currentRecord.images.some(image => image.id === id))) throw new Error('请选择当前任务的图片')
    if (!Number.isInteger(quantity) || quantity < 0 || quantity > 10000) throw new Error('QT 数量必须在 0 至 10000 之间')
    quantityLock.current = true
    setQuantitySavingId(`${jobId}:batch`)
    try {
      const savedRecord = currentRecord.temporary
        ? { ...currentRecord, images: currentRecord.images.map(image => ids.has(image.id) ? { ...image, attributes: { ...image.attributes, QT: String(quantity) } } : image) }
        : await updateImpositionImageQuantities(jobId, [...ids], quantity)
      const poolRecord = initialPoolRecords?.find(item => item.id === jobId)
      const record = poolRecord ? { ...savedRecord, images: savedRecord.images.filter(image => poolRecord.images.some(item => item.id === image.id)), imageCount: poolRecord.images.length } : savedRecord
      if (record.temporary) onImported(record)
      setDetails(current => ({ ...current, [record.id]: record }))
      setQuantityDrafts(current => Object.fromEntries(Object.entries(current).filter(([key]) => !imageIds.some(id => key === `${jobId}:${id}`))))
      setDetailError('')
    } finally { quantityLock.current = false; setQuantitySavingId(undefined) }
  }
  async function deleteTemporaryJob(job: ImpositionJob) {
    if (!job.temporary || deleteLock.current || calculateLock.current || uploading || quantitySavingId || loadingJobIds.size) return
    deleteLock.current = true
    setDeletingJobId(job.id); setDetailError('')
    try {
      await deleteImpositionImport(job.id)
      if (!mounted.current) return
      const record = details[job.id] ?? temporaryRecords.find(item => item.id === job.id)
      forgetImpositionGeometry(record?.images.map(image => image.filePath) ?? [])
      for (const id of qualifiedImages.current.keys()) {
        if (id.startsWith(`${job.id}::`)) qualifiedImages.current.delete(id)
      }
      setDetails(current => { const next = { ...current }; delete next[job.id]; return next })
      setSelectedByJob(current => { const next = { ...current }; delete next[job.id]; return next })
      setQuantityDrafts(current => Object.fromEntries(Object.entries(current).filter(([key]) => !key.startsWith(`${job.id}:`))))
      if (imagePickerJobId === job.id) setImagePickerJobId(undefined)
      onRemoveImported(job.id)
    } catch (reason) {
      if (mounted.current) setDetailError(`删除临时文件失败：${String(reason)}`)
    } finally {
      deleteLock.current = false
      if (mounted.current) setDeletingJobId(undefined)
    }
  }
  const imagePickerJob = imagePickerJobId ? jobs.find(job => job.id === imagePickerJobId) : undefined
  const imagePickerRecord = imagePickerJobId ? details[imagePickerJobId] ?? temporaryRecords.find(record => record.id === imagePickerJobId) : undefined
  const imageIssueReason = (jobId: string, image: ProductionImage) => {
    const sourceId = impositionImageId(jobId, image.id)
    return excludedReasons.get(sourceId)
      ?? complexityWarningReasons.get(sourceId)
      ?? (invalidOutlineIds.has(sourceId)
        ? 'SVG 轮廓无效，已跳过此图片'
        : unplacedAssetIds.has(sourceId) ? '本次排版未放置此图片（有效区域不足或无可行位置）' : '')
  }
  const backLabel = initialAutoTask ? '返回拼版任务' : initialPoolRecords ? '返回拼版池' : '返回待拼版'
  return <div className={`imposition-workspace${isDevelopment ? "" : " is-production"}`}>
    {toastContextHolder}
    <Modal
      open={Boolean(saveResultModal)}
      title={saveResultModal?.title}
      onCancel={() => setSaveResultModal(undefined)}
      footer={<Button type="primary" onClick={() => setSaveResultModal(undefined)}>知道了</Button>}
    >
      <p style={{ margin: 0, color: saveResultModal?.kind === 'error' ? '#dc2626' : '#0f172a' }}>{saveResultModal?.content}</p>
    </Modal>
    <header className="imposition-workspace-header">
      <div className="imposition-header-tools">
        <Button aria-label={backLabel} className="imposition-back-button" type="primary" icon={<ArrowLeft size={16}/>} disabled={packingLoading || Boolean(deletingJobId)} title={packingLoading ? '正在计算，完成后可返回' : backLabel} onClick={handleBackClick}>{backLabel}</Button>
        <ImpositionLayoutPresets state={layoutPresets} disabled={packingLoading || !!deletingJobId || !!exportSnapshot}/>
        <section className="imposition-packing-settings" aria-label="拼版设置">
          <div className="imposition-packing-options">
            <Tooltip title={outlineStatus}><label className="imposition-base-mixing" title="开启后允许纯线条底座与其他图片同版拼排"><span>底座混排</span><Switch size="small" aria-label="底座混排" checked={allowBaseMixing} disabled={packingLoading} onChange={setAllowBaseMixing}/></label></Tooltip>
            {isDevelopment && <Popover trigger="click" open={debugSettingsOpen} onOpenChange={setDebugSettingsOpen} placement="bottomLeft" destroyOnHidden content={<section className="imposition-debug-settings" aria-label="开发拼版设置">
              <strong>调试设置</strong>
              <div className="imposition-dev-controls"><Select disabled={packingLoading} className="imposition-objective-select" aria-label="拼版策略" popupMatchSelectWidth={280} size="small" value={packingObjective} onChange={value => setPackingObjective(value)} options={[{ label: '全部', value: 'all' }, { label: '切割方案优先（重复统一版式）', value: 'least-cutting' }, { label: '节省板材（单板尽量多放）', value: 'least-material' }, { label: '综合最少（权重 60:40）', value: 'combined' }]}/><Select id="imposition-thread-count" aria-label="使用核心数" aria-describedby="imposition-thread-hint" className="imposition-thread-select" size="small" loading={!computeThreads.info && !computeThreads.failed} disabled={packingLoading || !computeThreads.info} value={computeThreads.preference} onChange={computeThreads.changePreference} options={[{ label: computeThreads.info ? `自动（全部 ${computeThreads.info.logicalCores} 核）` : computeThreads.failed ? '自动（计算时检测）' : '读取 CPU 核心数…', value: 'auto' }, ...Array.from({ length: computeThreads.info?.logicalCores ?? 0 }, (_, index) => ({ label: `${index + 1} 核`, value: index + 1 }))]}/></div>
              <p id="imposition-thread-hint" className="imposition-thread-hint" aria-live="polite">{computeThreads.info ? `检测到 ${computeThreads.info.logicalCores} 个逻辑核心，默认全部使用；内存不足时自动降低并行数。` : computeThreads.failed ? <>未能读取 CPU 核心数，计算时由系统自动分配。<Button type="link" size="small" disabled={packingLoading} onClick={computeThreads.retry}>重试</Button></> : '正在读取本机可用的逻辑核心数…'}</p>
            </section>}><Button type="text" size="small" className="imposition-debug-toggle" icon={<SlidersHorizontal size={13}/>} aria-label="打开调试设置" aria-expanded={debugSettingsOpen} disabled={packingLoading}>调试设置</Button></Popover>}
          </div>
          <div className="imposition-packing-plan">
            <div className="imposition-packing-actions">
              {!!packingChoices.length && <div className="imposition-packing-choices" aria-label="拼版方案比较">{packingChoices.map(choice => <button key={choice.objective} type="button" disabled={choice.status !== 'ready' || choicesLocked} onClick={() => choosePackingPlan(choice.objective)} aria-pressed={!!backendPlan && activeObjective === choice.objective} title={choice.error} className={choice.status === 'failed' ? 'has-error' : ''}><strong>{PACKING_STRATEGIES.find(strategy => strategy.value === choice.objective)!.label}</strong>{choice.status === 'ready' ? <span>版面 <b>{choice.sheetsUsed}</b> · 切割线 <b>{choice.cuttingLines}</b>{!!choice.unplacedCount && <small>未放置 {choice.unplacedCount} 张</small>}</span> : <span>{choice.status === 'running' ? '正在计算…' : choice.status === 'failed' ? `计算失败：${choice.error}` : '等待计算'}</span>}</button>)}</div>}
              <Button className="imposition-smart-pack" type="primary" loading={packingLoading} disabled={packingLoading || !layoutPresets.ready || uploading || !!deletingJobId || !!quantitySavingId || !!loadingJobIds.size || !packingImages.length} onClick={() => void calculate()}>智能拼版</Button>
              {!initialAutoTask && !initialPoolRecords && !!backendPlan?.placedCount && <Button disabled={packingLoading || !!loadingJobIds.size || !!quantitySavingId} onClick={resetWorkspaceResult}>清空拼版结果</Button>}
            </div>
            {backendPlan && <div className="imposition-packing-status">
              <div className="imposition-packing-results"><span>本次版面 <strong>{activePlan.sheetsUsed}</strong></span><span>切割线 <strong>{activePlan.cuttingLines}</strong></span>{!initialAutoTask && !initialPoolRecords && <span>总利用率 <strong>{Math.round(activePlan.utilization * 100)}%</strong></span>}</div>
              <small title={PACKING_STRATEGIES.find(strategy => strategy.value === activeObjective)!.label}>已放置 {activePlan.placedCount}/{packingImages.length} 张 · 未放置 {activePlan.unplacedCount} 张</small>
            </div>}
          </div>
        </section>
        <div className="imposition-header-export" style={{ display: 'flex', gap: 8 }}>{initialAutoTask && <Button icon={<Save size={15}/>} loading={savingTaskDetail} disabled={!backendPlan || packingLoading || !!deletingJobId} onClick={handleManualSaveTaskDetail}>保存修改</Button>}<Button type="primary" icon={<Download size={15}/>} disabled={!layoutPresets.ready || packingLoading || !!deletingJobId || !activePlan.placedCount} onClick={() => setExportSnapshot({ pages: (committedPages.current ?? packedPages).map(page => page.map(item => ({ ...item, rotation: item.rotation ?? 0 }))), sources: {}, geometry: { polygons: imagePolygons, excludedBlackRefIds, region: { left: effectiveX, top: effectiveY, right: effectiveX + effectiveDisplayWidth, bottom: effectiveY + layout.effectiveHeight }, spacing: layout.spacing } })}>导出 PDF</Button></div>
      </div>
      <div className="imposition-header-import"><ImpositionUpload disabled={!active || packingLoading || !!deletingJobId} onBusyChange={setUploading} onError={setDetailError} onImported={record => { onImported(record); setDetails(current => ({ ...current, [record.id]: record })); onSelectJob(record.id) }}/></div>
    </header>
    <div className="imposition-workspace-body">
    <main className="imposition-canvas-region">{packingLoading && <div className="imposition-calculating-overlay" role="status" aria-live="polite"><div className="imposition-calculating-dialog"><div className="imposition-calculating-heading"><Loading size="small" inline/><strong>{comparisonStep || PACKING_PROGRESS_COPY[packingProgressStage].title}</strong></div><span>{packingProgressDetail || PACKING_PROGRESS_COPY[packingProgressStage].detail}</span><div className="imposition-progress-track" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={packingProgress} aria-label={PACKING_PROGRESS_COPY[packingProgressStage].title}><div className="imposition-progress-value" style={{ width: `${packingProgress}%` }}/></div><small>{packingProgress}% · 已运行 {Math.floor(packingElapsedMs / 1000)} 秒 · {packingProgressCounts.total ? `已处理 ${packingProgressCounts.completed}/${packingProgressCounts.total} 项 · ` : ''}{images.length} 个基础图片 / {packingImages.length} 个数量</small></div></div>}{detailError && <Alert type="error" message={detailError} showIcon/>}{interactionHint && <div className="imposition-interaction-hint" role="status">{interactionHint}</div>}<div ref={canvasRef} className={`imposition-canvas-scroll ${panMode || spacePressed ? 'is-pan-mode' : ''}`} onWheel={onCanvasWheel} onPointerDown={onCanvasPointerDown} onPointerMove={onCanvasPointerMove} onPointerUp={onCanvasPointerUp}>{!backendPlan && (!packingLoading || packingChoices.some(choice => choice.status === 'ready')) && <div className="imposition-empty-canvas">{packingChoices.length ? '选择上方方案以查看拼版结果' : '勾选右侧图片，点击“智能拼版”生成拼版'}</div>}<ImpositionKonvaCanvas customerNamesBySource={customerNamesBySource} numberRepeatedLayouts={activeObjective !== 'least-material'} collapseRepeatedLayouts={collapseRepeatedLayouts} onInteractionHint={setInteractionHint} onEdit={recordEdit} pages={packedPages} imagePaths={imagePaths} polygons={imagePolygons} excludedBlackRefIds={excludedBlackRefIds} boardWidth={boardWidth} boardHeight={boardHeight} boardScale={boardScale} effectiveX={effectiveX} effectiveY={effectiveY} effectiveWidth={effectiveDisplayWidth} effectiveHeight={layout.effectiveHeight} spacing={layout.spacing} holeCount={layout.holeCount} holeSize={layout.holeSize} holeLeft={layout.holeLeft} holeGap={layout.holeGap} zoom={zoom} panOffset={panOffset} panMode={panMode || spacePressed || packingLoading} selectedImageId={selectedImageId} onSelectImage={setSelectedImageId} onPagesChange={pages => { committedPages.current = pages }}/></div><footer className="imposition-canvas-footer"><div className="imposition-mode"><Button type="text" className={!panMode ? 'active' : ''} icon={<MousePointer2 size={14}/>} onClick={() => setPanMode(false)}>选择</Button><Button type="text" className={panMode ? 'active' : ''} icon={<Hand size={14}/>} onClick={() => setPanMode(value => !value)}>平移</Button><span className="imposition-shortcut">空格：平移 · Ctrl + 滚轮：缩放</span></div><div className="imposition-workspace-actions">{activeObjective !== 'least-material' && backendPlan && <Button onClick={() => { setAllSheetsExpanded(value => !value); setSelectedImageId(undefined) }}>{collapseRepeatedLayouts ? '展开全部板材' : '折叠重复方案'}</Button>}<Button aria-label="缩小" icon={<ZoomOut size={15}/>} onClick={() => updateZoom(-.1)} >缩小</Button><span>{Math.round(zoom * 100)}%</span><Button aria-label="放大" icon={<ZoomIn size={15}/>} onClick={() => updateZoom(.1)}>放大</Button><span>{collapseRepeatedLayouts ? `${displayedSheetCount} 种版式 · 共 ${activePlan.sheetsUsed} 块板材` : `${packedPages.length} 个版面`} · 选中 {selectedImageId ? 1 : 0} 张图片</span></div></footer></main>
      <aside className="imposition-job-sidebar">
        <div className="imposition-sidebar-heading"><div><strong>待拼版</strong><span>{jobs.length} 个任务 · 已选 {images.length} 张图片</span></div><Dropdown trigger={['click']} menu={{ items: [{ key: 'customer', label: '按客户' }, { key: 'time', label: '按时间' }], onClick: ({ key }) => setSortMode(key as 'customer' | 'time') }}><Button size="small" className="imposition-sort-button">{sortMode === 'customer' ? '按客户' : '按时间'} <ChevronDown size={13}/></Button></Dropdown></div>
        <div className="imposition-job-list">{displayJobs.map(job => {
          const record = details[job.id]
          const selected = (pendingSelection ?? selectedByJob)[job.id] ?? []
          const selectedCount = record?.images.filter(image => selected.includes(image.id)).length ?? 0
          const count = record?.images.length ?? job.imageCount
          return <section className={`imposition-job-card ${activeJob?.id === job.id ? 'selected' : ''}`} key={job.id}>
            <button type="button" className="imposition-job-open" aria-label={`选择 ${job.customerName || '未填写客户'} 的拼版图片`} aria-haspopup="dialog" disabled={packingLoading || uploading || !!deletingJobId} onClick={() => openImagePicker(job.id)}/>
            <div className="imposition-job-summary"><span><strong>{job.customerName || '未填写客户'}</strong><small>{new Date(job.submittedAt).toLocaleString()} · {count} 张图片</small></span>{job.temporary ? <Tag>临时文件</Tag> : <Tag color={job.paymentStatus === 'paid' ? 'success' : 'orange'}>{job.paymentStatus === 'paid' ? '付款' : '未付款'}</Tag>}</div>
            <div className="imposition-job-card-footer"><Checkbox aria-label={`选择任务 ${job.customerName || '未填写客户'}`} checked={count > 0 && selectedCount === count} indeterminate={selectedCount > 0 && selectedCount < count} disabled={packingLoading || uploading || !!deletingJobId || loadingJobIds.has(job.id)} onChange={event => void selectJob(job.id, event.target.checked)}>已选 {selectedCount}/{count} 张图片</Checkbox>{job.temporary ? <span className="imposition-job-return-action"><Popconfirm title="删除此临时文件？" description="将移除此批图片及其暂存文件，原始 SVG 保留。" okText="删除" okButtonProps={{ danger: true }} cancelText="取消" disabled={packingLoading || uploading || !!deletingJobId || !!quantitySavingId || !!loadingJobIds.size} onConfirm={() => deleteTemporaryJob(job)}><Button type="link" danger aria-label={`删除临时文件 ${job.customerName}`} loading={deletingJobId === job.id} disabled={packingLoading || uploading || !!deletingJobId || !!quantitySavingId || !!loadingJobIds.size}>删除</Button></Popconfirm></span> : <span className="imposition-job-return-action"><Popconfirm title="回退到示意图审核？" description="回退后可重新发起拼版。" okText="回退" cancelText="取消" onConfirm={() => onReturn(job.id)}><Button type="link" danger loading={returningId === job.id} disabled={loading || packingLoading || Boolean(returningId)}>回退</Button></Popconfirm></span>}</div>
          </section>
        })}</div>
        <div className="imposition-sidebar-tip">点击任务卡片选择图片，再点击“智能拼版”。</div>
      </aside>
    </div>
    {exportSnapshot && <ImpositionPdfExportModal pages={exportSnapshot.pages} geometry={exportSnapshot.geometry} imageSources={exportSnapshot.sources} widthMm={boardWidth} heightMm={boardHeight} holes={{ count: layout.holeCount, sizeMm: layout.holeSize, gapMm: layout.holeGap, leftMm: layout.holeLeft }} onClose={() => setExportSnapshot(undefined)}/>}
    {imagePickerJobId && <ImpositionImagePickerModal
      key={imagePickerJobId}
      open={Boolean(imagePickerJobId)}
      title={`${imagePickerJob?.customerName || '未填写客户'} · 选择参与拼版图片`}
      record={imagePickerRecord}
      selectedIds={(pendingSelection ?? selectedByJob)[imagePickerJobId] ?? []}
      preserveSelectionOnClick={!initialAutoTask && !initialPoolRecords && !!backendPlan?.placedCount}
      disabled={packingLoading || uploading || !!deletingJobId}
      quantitySaving={Boolean(quantitySavingId)}
      error={detailError}
      onRetry={() => { if (imagePickerJobId) openImagePicker(imagePickerJobId) }}
      loading={Boolean(imagePickerJobId && loadingJobIds.has(imagePickerJobId))}
      issueReason={image => imagePickerJobId ? imageIssueReason(imagePickerJobId, image) : ''}
      onClose={() => setImagePickerJobId(undefined)}
      onToggle={(imageId, checked) => changeSelection(imagePickerJobId, [imageId], checked)}
      onToggleMany={(imageIds, checked) => changeSelection(imagePickerJobId, imageIds, checked)}
      onQuantityChange={(image, value) => { if (!imagePickerJobId) return; const key = `${imagePickerJobId}:${image.id}`; setQuantityDrafts(current => ({ ...current, [key]: value })) }}
      onQuantityCommit={image => { if (!imagePickerJobId) return; const key = `${imagePickerJobId}:${image.id}`; void updateQuantity(imagePickerJobId, image.id, quantityDrafts[key] ?? getImpositionQuantity(image)) }}
      onBatchQuantityCommit={(imageIds, quantity) => imagePickerJobId ? updateBatchQuantity(imagePickerJobId, imageIds, quantity) : Promise.reject(new Error('拼版任务已关闭'))}
      quantityValue={image => imagePickerJobId ? quantityDrafts[`${imagePickerJobId}:${image.id}`] ?? getImpositionQuantity(image) : getImpositionQuantity(image)}
    />}
    <Modal
      open={Boolean(pendingSelection)}
      zIndex={token.zIndexPopupBase + 10}
      title="如何处理新增勾选项？"
      maskClosable={false}
      closable={!packingLoading}
      keyboard={!packingLoading}
      onCancel={() => { if (!calculateLock.current) setPendingSelection(undefined) }}
      footer={[
        <Button key="cancel" disabled={packingLoading} onClick={() => setPendingSelection(undefined)}>取消</Button>,
        <Button key="reset" disabled={packingLoading} onClick={() => {
          if (!pendingSelection || calculateLock.current) return
          setSelectedByJob(pendingSelection)
          resetWorkspaceResult()
          setPendingSelection(undefined)
          setImagePickerJobId(undefined)
        }}>初始化</Button>,
        <Button key="reimpose" disabled={packingLoading} onClick={() => void calculate(undefined, 'reimpose')}>重新拼版</Button>,
        <Button key="append" type="primary" disabled={!validAppendThreshold} loading={packingLoading} onClick={() => void calculate(undefined, 'append')}>追加拼版</Button>,
      ]}
    >
      <p>初始化会清空版面并保留勾选。重新拼版会使用全部勾选项重新计算。{allowBaseMixing ? '追加拼版会将最后一块板与新增图片合并重排。' : '追加拼版会将新增图片与同类尾板分别重排，主体和底座独立出板。'}</p>
      <label htmlFor="workspace-append-threshold">追加拆板阈值</label>{' '}
      <InputNumber id="workspace-append-threshold" value={appendThreshold} onChange={setAppendThreshold} addonAfter="%" status={validAppendThreshold ? undefined : 'error'} disabled={packingLoading} aria-describedby="workspace-append-threshold-help" />
      <p id="workspace-append-threshold-help">请输入 {MIN_APPEND_THRESHOLD_PERCENT}–{MAX_APPEND_THRESHOLD_PERCENT} 的整数。{allowBaseMixing ? '需要开新板时，重排后的尾板须达到此利用率。' : '只检查同品类的最后一块板。低于阈值时合并重排，达到阈值时直接开新板。'}</p>
      {packingLoading && <p role="status">{packingProgressDetail}（{packingProgress}%）</p>}
      {decisionError && <Alert type="error" message={decisionError} showIcon />}
    </Modal>
  </div>
}


export type ImpositionNavigationRequest = { token: number; screen: 'tasks' | 'task-detail'; taskId?: string }

export default function ImpositionPage({ active, revision, onReturned, navigationRequest }: { active: boolean; revision: number; onReturned?: () => void; navigationRequest?: ImpositionNavigationRequest }) {
  const [result, setResult] = useState<ImpositionListResult>({ records: [], total: 0, page: 1, pageSize: 20 })
  const [pagination, setPagination] = useState({ page: 1, pageSize: 20 })
  const [query, setQuery] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [returningId, setReturningId] = useState<string>()
  const [returnError, setReturnError] = useState('')
  const operationLock = useRef(false)
  const returningJob = useRef<string | undefined>(undefined)
  const listGeneration = useRef(0)
  const [detailId, setDetailId] = useState<string>()
  const [detail, setDetail] = useState<ImpositionRecord>()
  const [detailError, setDetailError] = useState('')
  const [screen, setScreen] = useState<'list' | 'workspace' | 'pools' | 'tasks'>('list')
  const [poolRecords, setPoolRecords] = useState<ImpositionRecord[]>()
  const [activeAutoTaskId, setActiveAutoTaskId] = useState<string>()
  const [temporaryRecords, setTemporaryRecords] = useState<ImpositionRecord[]>([])
  const [workspaceJobId, setWorkspaceJobId] = useState<string>()
  const autoImposition = useAutoImpositionState()
  const activeAutoTask = activeAutoTaskId ? autoImposition.tasks.find(task => task.id === activeAutoTaskId) : undefined
  const taskBadgeCount = autoImposition.pagination.runningCount + autoImposition.pagination.queuedCount + (autoImposition.pendingAlert ? 1 : 0)
  const workspaceJobs = useMemo(
    () => [...temporaryRecords, ...(activeAutoTask ? activeAutoTask.jobs : (poolRecords ?? result.records))],
    [temporaryRecords, activeAutoTask, result.records, poolRecords],
  )
  const lastNavToken = useRef<number | undefined>(undefined)
  useEffect(() => {
    if (!navigationRequest || navigationRequest.token === lastNavToken.current) return
    lastNavToken.current = navigationRequest.token
    if (navigationRequest.screen === 'tasks') {
      setPoolRecords(undefined)
      setActiveAutoTaskId(undefined)
      setScreen('tasks')
      return
    }
    if (navigationRequest.screen === 'task-detail' && navigationRequest.taskId) {
      const targetId = navigationRequest.taskId
      void loadAutoImpositionTaskDetail(targetId).then(loaded => {
        if (loaded.stage === 'completed') {
          setPoolRecords(undefined)
          setActiveAutoTaskId(loaded.id)
          setWorkspaceJobId(loaded.jobs[0]?.id)
          setScreen('workspace')
        } else {
          setPoolRecords(undefined)
          setActiveAutoTaskId(undefined)
          setScreen('tasks')
        }
      }).catch(() => {
        setPoolRecords(undefined)
        setActiveAutoTaskId(undefined)
        setScreen('tasks')
      })
    }
  }, [navigationRequest])
  const taskStageSignature = useMemo(
    () => autoImposition.tasks.map(task => `${task.id}:${task.stage}`).join('|'),
    [autoImposition.tasks],
  )
  const lastTaskStageSignature = useRef(taskStageSignature)
  useEffect(() => {
    if (lastTaskStageSignature.current === taskStageSignature) return
    lastTaskStageSignature.current = taskStageSignature
    if (active && screen === 'list') setRefresh(value => value + 1)
  }, [active, screen, taskStageSignature])
  const { token } = theme.useToken()
  const colors = { '--imposition-paid-bg': token.colorSuccessBg, '--imposition-unpaid-bg': token.orange1 } as CSSProperties
  const search = query.trim()
  useEffect(() => {
    if (!active) return
    let cancelled = false
    const generation = listGeneration.current
    setLoading(true)
    setError('')
    void listPendingImpositions({ ...pagination, search }).then(next => {
      if (cancelled || generation !== listGeneration.current) return
      const records = next.records.filter(record => record.id !== returningJob.current)
      setResult({ ...next, records, total: Math.max(0, next.total - (next.records.length - records.length)) })
      if (next.page !== pagination.page || next.pageSize !== pagination.pageSize) setPagination({ page: next.page, pageSize: next.pageSize })
    }).catch(reason => { if (!cancelled && generation === listGeneration.current) setError(`加载待拼版记录失败：${String(reason)}`) })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [active, revision, refresh, pagination, search])
  useEffect(() => {
    if (!active || !detailId) return
    let cancelled = false
    setDetail(undefined)
    setDetailError('')
    void loadImpositionJob(detailId).then(record => { if (!cancelled) setDetail(record) })
      .catch(reason => { if (!cancelled) setDetailError(`加载图片明细失败：${String(reason)}`) })
    return () => { cancelled = true }
  }, [active, detailId])
  const returnToReview = async (id: string) => {
    if (operationLock.current || loading) return
    operationLock.current = true
    returningJob.current = id
    listGeneration.current++
    setReturningId(id)
    setError('')
    setReturnError('')
    // Remove the row immediately; the cloud transition remains authoritative
    // and is confirmed in the background so the workspace stays responsive.
    setPoolRecords(current => current?.filter(record => record.id !== id))
    setResult(current => ({ ...current, records: current.records.filter(record => record.id !== id), total: Math.max(0, current.total - 1) }))
    if (detailId === id) setDetailId(undefined)
    void returnImpositionToReview(id).then(() => {
      onReturned?.()
      if (autoImposition.autoEnabled || autoImposition.pendingAlert) {
        void syncAutoImpositionOrders()
      }
    }).catch(reason => {
      setReturnError(`回退到示意图审核失败：${String(reason)}`)
    }).finally(() => {
      // Reads started before this mutation settled may still contain the row.
      listGeneration.current++
      returningJob.current = undefined
      operationLock.current = false
      setReturningId(undefined)
      setRefresh(value => value + 1)
    })
  }
  if (screen === 'tasks') return <ConfigProvider locale={zhCN}><ImpositionTasksPage onBack={() => { setScreen('list'); setRefresh(value => value + 1) }} onViewDetail={taskId => { const target = getAutoImpositionTask(taskId); if (!target || target.stage !== 'completed') return; setPoolRecords(undefined); setActiveAutoTaskId(target.id); setWorkspaceJobId(target.jobs[0]?.id); setScreen('workspace') }}/></ConfigProvider>
  if (screen === 'pools') return <ConfigProvider locale={zhCN}><ImpositionPools key={poolStorageKey()} active={active} revision={revision + refresh} onBack={() => { setScreen('list'); setRefresh(value => value + 1) }} onStart={records => { setActiveAutoTaskId(undefined); setPoolRecords(records); setWorkspaceJobId(records[0]?.id); setScreen('workspace') }}/></ConfigProvider>
  if (screen === 'workspace') return <ConfigProvider locale={zhCN}><ImpositionWorkspace key={activeAutoTask ? `auto-${activeAutoTask.id}` : poolRecords ? 'pool' : 'manual'} active={active} jobs={workspaceJobs} initialPoolRecords={poolRecords} initialAutoTask={activeAutoTask} onSaveAutoTaskPlan={saveCompletedTaskPlan} temporaryRecords={temporaryRecords} onImported={record => setTemporaryRecords(current => [...current.filter(item => item.id !== record.id), record])} onRemoveImported={id => { setTemporaryRecords(current => current.filter(record => record.id !== id)); setWorkspaceJobId(current => current === id ? undefined : current) }} activeJobId={workspaceJobId} onBack={() => { if (activeAutoTask) { setActiveAutoTaskId(undefined); setScreen('tasks'); return } setScreen(poolRecords ? 'pools' : 'list'); if (!poolRecords) setRefresh(value => value + 1) }} onSelectJob={setWorkspaceJobId} onReturn={returnToReview} returningId={returningId} loading={loading}/></ConfigProvider>
  return <ConfigProvider locale={zhCN}>
    <ModulePage className="imposition-page" style={colors} title="生产拼版" description="示意图审核转入的记录在这里等待拼版。"
      actions={<div className="imposition-list-actions"><Button icon={<RefreshCw size={15}/>} loading={loading} onClick={() => setRefresh(value => value + 1)}>刷新</Button><Badge count={taskBadgeCount} size="small" offset={[-2, 2]}><Button icon={<ListChecks size={15}/>} onClick={() => setScreen('tasks')}>拼版任务</Button></Badge><Button type="primary" onClick={() => { setPoolRecords(undefined); setActiveAutoTaskId(undefined); setWorkspaceJobId(result.records[0]?.id); setScreen('workspace') }}>开始拼版</Button><Button icon={<Layers size={15}/>} onClick={() => setScreen('pools')}>拼版池</Button></div>}
      notice={(returnError || error) && <Alert type="error" message={returnError || error} showIcon/>}
      toolbar={<><h2>待拼版</h2><Input aria-label="搜索待拼版记录" placeholder="搜索客户或导出文件名" allowClear value={query} onChange={event => { setQuery(event.target.value); setPagination(current => ({ ...current, page: 1 })) }}/></>}
      footer={<><span>共 {result.total} 条待拼版记录</span><Pagination current={result.page} pageSize={result.pageSize} total={result.total} disabled={loading} showSizeChanger pageSizeOptions={[20, 50, 100]} showQuickJumper onChange={(page, pageSize) => setPagination({ page: pageSize === pagination.pageSize ? page : 1, pageSize })}/></>}>
      <div className="module-page-table imposition-table"><Table<ImpositionJob> rowKey="id" dataSource={result.records} loading={loading} pagination={false} scroll={{ x: 950 }} rowClassName={record => record.paymentStatus === 'paid' ? 'imposition-paid' : 'imposition-unpaid'} locale={{ emptyText: search ? '没有匹配的待拼版记录' : '暂无待拼版记录，请在示意图审核中选择拼版' }} columns={[
        { title: '客户', dataIndex: 'customerName', width: 180, render: value => value || '未填写客户' },
        { title: '导出文件', dataIndex: 'output', render: (value: string) => <span title={value}>{value.split(/[\\/]/).pop()}</span> },
        { title: '转入时间', dataIndex: 'submittedAt', width: 200, render: (value: string) => new Date(value).toLocaleString() },
        { title: '图片数', dataIndex: 'imageCount', width: 85 },
        { title: '付款状态', dataIndex: 'paymentStatus', width: 110, render: value => <Tag color={value === 'paid' ? 'success' : 'orange'}>{value === 'paid' ? '付款' : '未付款'}</Tag> },
        { title: '阶段', dataIndex: 'status', key: 'stage', width: 105, render: (value?: ImpositionJob['status']) => value === 'imposing' ? <Tag color="warning">拼版中</Tag> : value === 'completed' ? <Tag color="success">拼版完成</Tag> : <Tag color="processing">待拼版</Tag> },
        { title: '操作', key: 'actions', width: 190, fixed: 'right', render: (_, record) => {
          const canReturn = !record.status || record.status === 'pending'
          return <div style={{ display: 'flex' }}><Button type="link" onClick={() => setDetailId(record.id)}>图片明细</Button>{canReturn ? <Popconfirm title="回退到示意图审核？" description="回退后状态为“被退回”，可在示意图审核中再次发起拼版。" okText="回退" cancelText="取消" disabled={loading || Boolean(returningId)} onConfirm={() => returnToReview(record.id)}><Button type="link" danger loading={returningId === record.id} disabled={loading || Boolean(returningId)}>回退</Button></Popconfirm> : <Tooltip title="订单处于拼版中或已拼版完成，请先取消拼版任务后再回退"><Button type="link" danger disabled>回退</Button></Tooltip>}</div>
        } },
      ]}/></div>
    </ModulePage>
    <Drawer title={detail ? `${detail.customerName || '未填写客户'} · 图片明细` : '图片明细'} open={active && Boolean(detailId)} onClose={() => setDetailId(undefined)} width="min(1100px, 95vw)" destroyOnHidden>
      {detailError && <Alert type="error" message={detailError} showIcon/>}
      <Table<ProductionImage> rowKey="id" dataSource={detail?.images ?? []} loading={!detail && !detailError} pagination={{ pageSize: 20, showSizeChanger: true, pageSizeOptions: [20, 50, 100] }} scroll={{ x: 1000 }} columns={[
        { title: '图片', dataIndex: 'name', width: 160 },
        { title: '文件路径', dataIndex: 'filePath', width: 280, render: (value: string) => <span className="imposition-file-path" title={value}>{value}</span> },
        { title: '真实尺寸（mm）', key: 'dimensions', width: 230, render: (_, image) => `${image.widthMm} × ${image.heightMm}` },
        { title: '产品', dataIndex: 'productName', width: 150, render: (value, image) => value || image.productId || '未设置产品' },
        { title: '产品属性', key: 'attributes', width: 240, render: (_, image) => <div className="imposition-attributes">{Object.entries(image.attributes).map(([key, value]) => <div key={key}><strong>{key}：</strong>{value}</div>)}{image.note && <div><strong>备注：</strong>{image.note}</div>}</div> },
      ]}/>
    </Drawer>
  </ConfigProvider>
}
